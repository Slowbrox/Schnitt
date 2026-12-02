'use strict';
// Marketing-Tool scan: what is in the picture and in the sound – offline.
//  · Picture: up to 12 frames from the video / image clips, classified with CLIP (zero-shot, transformers.js
//    on onnxruntime-node) against one description per topic. The model (~150 MB) is downloaded once.
//  · Sound: the timeline's audio mixed to 16 kHz mono; tempo (BPM), beat strength, loudness and bass share
//    give a music / genre / mood estimate.
//  · Words: whisper.cpp (transcribe.js) reads what is said or rapped, also without subtitles.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { app } = require('electron');
const model = require('../shared/model');
const mk = require('../shared/marketing');
const exporter = require('./export');
const transcriber = require('./transcribe');
const { ffmpegPath } = require('./media');

// Descriptions that match no topic, so unrelated frames don't get forced onto one.
const NEUTRAL = ['abstract colorful graphics', 'a TV test pattern with color bars', 'text on a plain background', 'a dark or black screen', 'an everyday indoor scene'];

let state = null;
const canceled = () => Object.assign(new Error('Abgebrochen'), { canceled: true });

function ff(args, cwd) {
  return new Promise((resolve, reject) => {
    if (state && state.canceled) return reject(canceled());
    const p = spawn(ffmpegPath(), args, { cwd, windowsHide: true });
    if (state) state.proc = p;
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', reject);
    p.on('close', (code) => { if (state) state.proc = null; if (state && state.canceled) return reject(canceled()); code === 0 ? resolve() : reject(new Error('ffmpeg: ' + err.split('\n').slice(-3).join(' '))); });
  });
}

// Evenly spread timeline moments over the visible video / image clips (stickers and titles don't count).
function samplePoints(project, n) {
  const hidden = new Set(project.tracks.filter((t) => t.hidden).map((t) => t.id));
  const segs = project.clips.filter((c) => !hidden.has(c.track) && (c.type === 'video' || c.type === 'image')).map((c) => ({ c, m: model.mediaOf(project, c.mediaId) }))
    .filter((x) => x.m && !x.m.sticker && fs.existsSync(x.m.path)).map((x) => ({ ...x, a: x.c.start, b: model.clipEnd(x.c) }));
  const total = segs.reduce((s, x) => s + (x.b - x.a), 0);
  if (!total) return [];
  const out = [];
  for (let i = 0; i < n; i++) {
    let at = ((i + 0.5) / n) * total;
    for (const s of segs) {
      const len = s.b - s.a;
      if (at <= len) { out.push({ m: s.m, kind: s.c.type, src: s.c.type === 'video' ? s.c.in + at * (s.c.speed || 1) : 0 }); break; }
      at -= len;
    }
  }
  return out;
}

let clipPipe = null;
async function vision(project, tmp, onProgress) {
  const pts = samplePoints(project, 12);
  if (!pts.length) return null;
  const files = [];
  for (let i = 0; i < pts.length; i++) {
    const f = path.join(tmp, `f${i}.jpg`);
    const p = pts[i];
    await ff(['-hide_banner', '-y', ...(p.kind === 'video' ? ['-ss', p.src.toFixed(3)] : []), '-i', p.m.path, '-frames:v', '1', '-vf', 'scale=336:-2', '-q:v', '3', f], tmp);
    files.push(f);
    onProgress({ stage: 'frames', p: (i + 1) / pts.length });
  }
  if (!clipPipe) {
    const tf = require('@huggingface/transformers');
    tf.env.cacheDir = path.join(app.getPath('userData'), 'models');
    const seen = {};
    clipPipe = await tf.pipeline('zero-shot-image-classification', 'Xenova/clip-vit-base-patch32', {
      dtype: 'q8',
      progress_callback: (e) => {
        if (e.status === 'progress' && e.total > 1e6) { seen[e.file] = e; const all = Object.values(seen); onProgress({ stage: 'model', p: all.reduce((s, x) => s + x.loaded, 0) / all.reduce((s, x) => s + x.total, 0), mb: Math.round(all.reduce((s, x) => s + x.total, 0) / 1e6) }); }
      },
    });
  }
  const topics = mk.TOPICS.filter((t) => t.visual);
  const labels = [...topics.map((t) => t.visual), ...NEUTRAL];
  const sum = new Array(labels.length).fill(0);
  for (let i = 0; i < files.length; i++) {
    if (state && state.canceled) throw canceled();
    const r = await clipPipe(files[i], labels);
    for (const x of r) sum[labels.indexOf(x.label)] += x.score;
    onProgress({ stage: 'vision', p: (i + 1) / files.length });
  }
  const scores = {};
  topics.forEach((t, i) => { scores[t.id] = sum[i] / files.length; });
  const neutral = NEUTRAL.reduce((s, _, i) => s + sum[topics.length + i], 0) / files.length;
  return { frames: files.length, scores, neutral };
}

// ---- sound
function readWav(buf) {
  let o = 12, data = null, rate = 16000;
  while (o + 8 <= buf.length) {
    const id = buf.toString('ascii', o, o + 4), size = buf.readUInt32LE(o + 4);
    if (id === 'fmt ') rate = buf.readUInt32LE(o + 12);
    if (id === 'data') { data = buf.subarray(o + 8, Math.min(buf.length, o + 8 + size)); break; }
    o += 8 + size + (size & 1);
  }
  if (!data) return { samples: new Float32Array(0), rate };
  const n = data.length >> 1, s = new Float32Array(n);
  for (let i = 0; i < n; i++) s[i] = data.readInt16LE(i * 2) / 32768;
  return { samples: s, rate };
}

// Tempo from the autocorrelation of the onset envelope, beat strength = how regular it is, loudness of
// the audible part and the share of energy below ~150 Hz (bass, kick).
function soundFeatures(samples, rate) {
  const hop = 512, fr = rate / hop, n = Math.floor(samples.length / hop);
  if (n < fr * 2) return null;
  const e = new Float32Array(n), lowE = new Float32Array(n);
  const a = Math.exp((-2 * Math.PI * 150) / rate);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    let s2 = 0, l2 = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) { const x = samples[j]; lp = (1 - a) * x + a * lp; s2 += x * x; l2 += lp * lp; }
    e[i] = Math.sqrt(s2 / hop); lowE[i] = Math.sqrt(l2 / hop);
  }
  const db = (v) => 20 * Math.log10(v + 1e-9);
  const audible = [...e].filter((v) => db(v) > -45);
  const activity = audible.length / n;
  const loud = audible.length ? db(Math.sqrt(audible.reduce((s, v) => s + v * v, 0) / audible.length)) : -90;
  const bass = audible.length ? lowE.reduce((s, v) => s + v * v, 0) / Math.max(1e-9, e.reduce((s, v) => s + v * v, 0)) : 0;
  const on = new Float32Array(n);
  for (let i = 1; i < n; i++) on[i] = Math.max(0, Math.log(e[i] + 1e-4) - Math.log(e[i - 1] + 1e-4));
  const mean = on.reduce((s, v) => s + v, 0) / n; // how hard the sound "hits" – near 0 for a steady tone
  for (let i = 0; i < n; i++) on[i] -= mean;
  const ac = (lag) => { let s = 0; for (let i = lag; i < n; i++) s += on[i] * on[i - lag]; return s / (n - lag); };
  const a0 = ac(0) || 1e-9;
  let best = 0, bestLag = 0;
  for (let lag = Math.round((60 * fr) / 190); lag <= Math.round((60 * fr) / 60); lag++) {
    const v = ac(lag) / a0;
    if (v > best) { best = v; bestLag = lag; }
  }
  let bpm = bestLag ? (60 * fr) / bestLag : 0;
  while (bpm && bpm < 70) bpm *= 2;
  while (bpm > 180) bpm /= 2;
  return { bpm: Math.round(bpm), beat: Math.round(best * 100) / 100, hits: Math.round(mean * 1000) / 1000, loud: Math.round(loud), bass: Math.round(bass * 100) / 100, activity: Math.round(activity * 100) / 100, seconds: samples.length / rate };
}

// music = a regular beat (speech is irregular, < 0.3) that really hits (a steady tone doesn't)
const isMusic = (f) => !!f && f.beat >= 0.35 && f.hits >= 0.03 && f.activity > 0.5;

function genreOf(f, wordsPerSec) {
  if (!f || f.activity < 0.15) return { music: false, genre: 'Kaum Ton', mood: 'ruhig' };
  const music = isMusic(f);
  const mood = f.loud > -18 ? 'energiegeladen' : f.loud < -27 ? 'ruhig' : 'locker';
  let genre;
  if (!music) genre = wordsPerSec > 0.8 ? 'Gesprochen (Talk, Vlog, Kommentar)' : f.hits < 0.03 && f.activity > 0.8 ? 'Dauerton / Klangfläche' : 'Geräusche / Atmo';
  else if (wordsPerSec >= 1.1) genre = f.bass >= 0.25 ? 'Rap / Hip-Hop' : 'Song mit Gesang';
  else if (f.bpm >= 115 && f.bpm <= 135 && f.loud > -20) genre = 'Dance / EDM';
  else if (f.loud < -24 || f.bpm < 90) genre = 'Chill / Lo-Fi';
  else genre = 'Instrumental / Beat';
  return { music, genre, mood };
}

// project → { vision, sound, words, language }. options.words: read the words with whisper.
async function scan(project, options, onProgress) {
  if (state) throw new Error('Der Scan läuft bereits.');
  state = { canceled: false, proc: null };
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'schnitt-scan-'));
  const t0 = Date.now();
  try {
    const out = { vision: null, sound: null, words: '', wordCount: 0, language: null, errors: [] };
    try { out.vision = await vision(project, tmp, onProgress); } catch (e) { if (e.canceled) throw e; out.errors.push('Bild: ' + e.message); }

    const audible = { ...project, tracks: project.tracks.map((t) => (t.kind === 'audio' ? { ...t, hidden: false } : t)) };
    const hasAudio = audible.clips.some((c) => c.type === 'audio');
    let feats = null;
    if (hasAudio) {
      onProgress({ stage: 'sound', p: 0 });
      try {
        const wav = path.join(tmp, 'mix.wav');
        const { args } = await exporter.build({ project: audible, fmt: 'wav', width: 2, height: 2, fps: 25, outPath: wav, sampleRate: 16000, mono: true }, tmp);
        await ff(args, tmp);
        const { samples, rate } = readWav(await fsp.readFile(wav));
        feats = soundFeatures(samples, rate);
      } catch (e) { if (e.canceled) throw e; out.errors.push('Ton: ' + e.message); }
      onProgress({ stage: 'sound', p: 1 });

      if (options && options.words && !transcriber.running()) {
        const st = transcriber.status();
        const preMusic = isMusic(feats);
        const job = { project: audible, lang: 'auto', model: st.installed.good ? 'good' : 'fast', music: preMusic };
        try {
          const r = await new Promise((resolve, reject) => {
            state.sub = true;
            transcriber.start(job, (pr) => onProgress({ stage: pr.stage === 'download' ? 'speech-model' : 'speech', p: pr.p, mb: pr.mb })).then(resolve, reject);
          });
          out.words = (r.words || []).map((w) => String(w.text || '').trim()).filter(Boolean).join(' ');
          out.wordCount = (r.words || []).filter((w) => String(w.text || '').trim()).length;
          out.language = r.language;
        } catch (e) { if (e.canceled || (state && state.canceled)) throw canceled(); out.errors.push('Sprache: ' + e.message); }
      }
    }
    const wps = feats ? out.wordCount / Math.max(1, feats.seconds * feats.activity) : 0;
    out.sound = feats ? { ...feats, ...genreOf(feats, wps), wordsPerSec: Math.round(wps * 10) / 10 } : null;
    out.seconds = (Date.now() - t0) / 1000;
    return out;
  } finally {
    state = null;
    fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function cancel() {
  if (!state) return;
  state.canceled = true;
  if (state.proc) state.proc.kill();
  if (state.sub) transcriber.cancel();
}

module.exports = { scan, cancel, soundFeatures, readWav, genreOf };
