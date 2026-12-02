'use strict';
// "Automatische Untertitel": speech recognition with whisper.cpp (bundled whisper-cli.exe), offline.
//
// 1. The chosen speech model is downloaded once into %APPDATA%\Schnitt\whisper.
// 2. The project's speech tracks are mixed down to 16 kHz mono – the timeline's own export path, so
//    the timestamps already account for cuts, gaps and speed changes.
// 3. whisper-cli writes one JSON segment per word (--max-len 1 --split-on-word) with ms offsets.
// A voice-activity model (Silero, < 1 MB) skips music and silence, where whisper tends to invent text.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn } = require('child_process');
const { app } = require('electron');
const exporter = require('./export');
const { ffmpegPath } = require('./media');
const { ensureDir } = require('./fsutil');

const HF = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/';
const MODELS = {
  fast: { label: 'Schnell', file: 'ggml-base-q5_1.bin', size: 59707625 },
  good: { label: 'Genau', file: 'ggml-small-q5_1.bin', size: 190085487 },
  best: { label: 'Sehr genau', file: 'ggml-large-v3-turbo-q5_0.bin', size: 574041195 },
};
const VAD = { file: 'ggml-silero-v5.1.2.bin', size: 885098, url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin' };

const cliDir = () => (app.isPackaged ? path.join(process.resourcesPath, 'whisper') : path.join(__dirname, '..', '..', 'vendor', 'whisper'));
const modelsDir = () => path.join(app.getPath('userData'), 'whisper');
const has = (f, size) => { try { return fs.statSync(path.join(modelsDir(), f)).size === size; } catch { return false; } };

function status() {
  const installed = {};
  for (const [id, m] of Object.entries(MODELS)) installed[id] = has(m.file, m.size);
  return { cli: fs.existsSync(path.join(cliDir(), 'whisper-cli.exe')), installed, models: MODELS };
}

let current = null;
const canceledError = () => Object.assign(new Error('Abgebrochen'), { canceled: true });

// Downloads url → file (via a .part file), following redirects; progress as bytes.
function download(url, file, state, onBytes, hops = 0) {
  return new Promise((resolve, reject) => {
    if (state.canceled) return reject(canceledError());
    const req = https.get(url, { headers: { 'User-Agent': 'Schnitt' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (hops > 6) return reject(new Error('Zu viele Weiterleitungen beim Download.'));
        return resolve(download(new URL(res.headers.location, url).toString(), file, state, onBytes, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('Download fehlgeschlagen (HTTP ' + res.statusCode + ').')); }
      const part = file + '.part';
      const out = fs.createWriteStream(part);
      let got = 0;
      res.on('data', (d) => { got += d.length; onBytes(got); });
      res.on('error', reject);
      res.pipe(out);
      out.on('error', reject);
      out.on('finish', () => out.close(async () => {
        try { await fsp.rename(part, file); resolve(got); } catch (e) { reject(e); }
      }));
    });
    req.on('error', (e) => reject(state.canceled ? canceledError() : new Error('Download fehlgeschlagen – bist du online? (' + e.message + ')')));
    state.req = req;
  });
}

async function ensureModels(modelId, state, onProgress) {
  const m = MODELS[modelId] || MODELS.good;
  await ensureDir(modelsDir());
  const todo = [];
  if (!has(m.file, m.size)) todo.push({ url: HF + m.file, file: m.file, size: m.size });
  if (!has(VAD.file, VAD.size)) todo.push({ url: VAD.url, file: VAD.file, size: VAD.size });
  const total = todo.reduce((s, x) => s + x.size, 0);
  let before = 0;
  for (const x of todo) {
    await download(x.url, path.join(modelsDir(), x.file), state, (got) => onProgress({ stage: 'download', p: (before + got) / total, mb: Math.round(total / 1e6) }));
    if (!has(x.file, x.size)) throw new Error('Das Sprachmodell wurde unvollständig geladen. Bitte noch einmal versuchen.');
    before += x.size;
  }
  return { model: path.join(modelsDir(), m.file), vad: path.join(modelsDir(), VAD.file) };
}

function run(bin, args, cwd, state, onErrLine, onOutLine) {
  return new Promise((resolve, reject) => {
    if (state.canceled) return reject(canceledError());
    const proc = spawn(bin, args, { cwd, windowsHide: true });
    state.proc = proc;
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    let err = '', eb = '', ob = '';
    const lines = (buf, chunk, fn) => { buf += chunk; const l = buf.split(/\r?\n|\r/); buf = l.pop(); if (fn) l.forEach(fn); return buf; };
    proc.stdout.on('data', (d) => { ob = lines(ob, d.toString(), onOutLine); });
    proc.stderr.on('data', (d) => { const s = d.toString(); err = (err + s).slice(-40000); eb = lines(eb, s, onErrLine); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      state.proc = null;
      if (state.canceled) return reject(canceledError());
      if (code !== 0) return reject(Object.assign(new Error('code ' + code), { code, stderr: err }));
      resolve(err);
    });
  });
}

// job: { project (only the speech tracks live), lang: 'auto' | 'de' | 'en', model: 'fast' | 'good' | 'best' }
async function start(job, onProgress) {
  if (current) throw new Error('Es werden bereits Untertitel erstellt.');
  const state = { canceled: false, proc: null, req: null };
  current = state;
  let tmp = null;
  const t0 = Date.now();
  try {
    const cli = path.join(cliDir(), 'whisper-cli.exe');
    if (!fs.existsSync(cli)) throw new Error('Die Spracherkennung fehlt in dieser Installation (whisper-cli.exe).');
    const files = await ensureModels(job.model, state, onProgress);

    // speech of the timeline → 16 kHz mono WAV
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'schnitt-subs-'));
    onProgress({ stage: 'audio', p: 0 });
    const wav = path.join(tmp, 'audio.wav');
    const { args, DUR } = await exporter.build({ project: job.project, fmt: 'wav', width: 2, height: 2, fps: 25, outPath: wav, sampleRate: 16000, mono: true }, tmp);
    await run(ffmpegPath(), args, tmp, state, null, (line) => {
      const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
      if (m) onProgress({ stage: 'audio', p: Math.min(1, +m[1] / 1e6 / DUR) });
    });

    // Songs (rap etc.): take the beat out – kick and bass below 150 Hz, hi-hats above 7 kHz, steady noise –
    // and even out the vocal level. Tested on rap over a loud beat: the lyrics come through nearly word for word.
    let input = 'audio.wav';
    if (job.music) {
      await run(ffmpegPath(), ['-hide_banner', '-y', '-i', 'audio.wav', '-af', 'highpass=f=150,lowpass=f=7000,afftdn=nf=-25,dynaudnorm=f=150:g=15',
        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', 'voice.wav'], tmp, state);
      input = 'voice.wav';
    }

    // recognition. Paths relative to the work folder: whisper-cli opens files with narrow-char APIs, and
    // a user name with umlauts in an absolute path would break it.
    const rel = (p) => path.relative(tmp, p);
    const threads = Math.max(2, Math.min(8, os.cpus().length - 2));
    const wargs = ['--model', rel(files.model), '--file', input, '--language', job.lang || 'auto', '--threads', String(threads),
      '--max-len', '1', '--split-on-word', '--output-json', '--output-file', 'out', '--print-progress',
      // Speech: skip silence and music (voice activity detection). Songs: the detector would cut sung
      // lines over the beat, so all of it is heard – and without carried-over context, which keeps whisper
      // from looping on repeated hooks.
      ...(job.music ? ['--max-context', '0'] : ['--vad', '--vad-model', rel(files.vad)])];
    let detected = null;
    onProgress({ stage: 'recognize', p: 0, duration: DUR });
    try {
      await run(cli, wargs, tmp, state, (line) => {
        const p = /progress\s*=\s*(\d+)%/.exec(line);
        if (p) onProgress({ stage: 'recognize', p: Math.min(1, +p[1] / 100), duration: DUR, language: detected });
        const l = /auto-detected language:\s*([a-z]{2,3})/.exec(line);
        if (l) detected = l[1];
      });
    } catch (e) {
      if (e.canceled) throw e;
      // 0xC0000135: a DLL is missing – nearly always the Visual C++ runtime
      if (e.code === 3221225781 || e.code === -1073741515) {
        throw new Error('Für die Spracherkennung fehlt die „Microsoft Visual C++ Runtime“. Installiere sie von https://aka.ms/vs/17/release/vc_redist.x64.exe und versuche es dann noch einmal.');
      }
      const tail = String(e.stderr || '').trim().split(/\r?\n/).filter((l) => !/progress\s*=/.test(l)).slice(-8).join('\n');
      throw new Error('Die Spracherkennung meldet einen Fehler (' + e.message + '):\n' + tail);
    }

    const j = JSON.parse(await fsp.readFile(path.join(tmp, 'out.json'), 'utf8'));
    const words = (j.transcription || []).map((s) => ({ text: s.text, start: (s.offsets && s.offsets.from) / 1000, end: (s.offsets && s.offsets.to) / 1000 }))
      .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end));
    const language = (j.result && j.result.language) || detected || job.lang;
    return { words, language, seconds: (Date.now() - t0) / 1000, duration: DUR };
  } finally {
    current = null;
    if (tmp) fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function cancel() {
  if (!current) return;
  current.canceled = true;
  if (current.proc) current.proc.kill();
  if (current.req) current.req.destroy();
}

module.exports = { status, start, cancel, running: () => !!current, MODELS };
