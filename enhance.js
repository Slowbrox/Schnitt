'use strict';
// "Clip verbessern": renders an improved copy of a video file – upscaled, motion-interpolated to a higher
// frame rate, cleaned up and sharpened. The original file is never touched.
//
// ffmpeg's minterpolate runs on a single thread and is memory-bound, so interpolation happens in segments
// that render in parallel at the source size. Segment boundaries sit on frames that exist in both the
// source and the output frame grid; each segment decodes a short pre-roll (so the temporal denoiser and
// the motion search are warmed up) and trims back to its exact output frames. A single final pass then
// joins the segments, upscales, sharpens, encodes and adds the original sound.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const enh = require('../shared/enhance');
const { ensureDir, canWrite, friendly } = require('./fsutil');

const n6 = (v) => (Math.round(v * 1e6) / 1e6).toFixed(6);
const COPY_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac']);
const MIN_SEGMENT = 3; // seconds; shorter segments waste too much time on pre-roll

// Parallel interpolation renders that fit this machine. minterpolate keeps 32 motion candidates of
// 9 bytes per source pixel, plus decoder and intermediate encoder.
function workerCount(p, m) {
  if (!p.interpolate) return 1;
  const perWorker = m.width * m.height * 330 + 150e6;
  const byMem = Math.floor((os.freemem() * 0.7) / perWorker);
  const byCpu = Math.floor(os.cpus().length / 4);
  return Math.max(1, Math.min(6, byCpu, byMem));
}

// Splits the (optionally partial) source range into segments. Source frames are counted from the range
// start; with an output/source frame ratio of a/b, boundaries are multiples of b source frames, so every
// boundary is also an exact output frame and the joined result has no doubled or missing frames.
function layout(p, m, range, workers) {
  const fps = m.fps;
  const start = range ? Math.floor(range.start * fps + 1e-6) / fps : 0;
  const end = range ? Math.min(m.duration, range.end) : m.duration;
  const N = Math.max(1, Math.floor((end - start) * fps + 1e-6));
  const sr = enh.rational(fps);
  let a = 1, b = 1, exact = false;
  if (p.interpolate && sr) {
    const num = p.fpsNum * sr.den, den = p.fpsDen * sr.num, g = enh.gcd(num, den);
    a = num / g; b = den / g; exact = true;
  }
  let K = 1;
  if (exact && workers > 1) K = Math.max(1, Math.min(workers * 2, Math.floor(N / (MIN_SEGMENT * fps)), Math.floor(N / b)));
  const B = [0];
  for (let k = 1; k < K; k++) {
    const x = Math.round((k * N) / K / b) * b;
    if (x > B[B.length - 1] && x < N) B.push(x);
  }
  B.push(N);
  const R = exact ? Math.ceil(Math.max(2, Math.round(0.25 * fps)) / b) * b : 0; // pre-roll, source frames
  const segs = [];
  for (let k = 0; k < B.length - 1; k++) {
    const S = k ? Math.max(0, B[k] - R) : 0;
    const last = k === B.length - 2;
    segs.push({
      index: k,
      seek: start + S / fps, // time of the first decoded frame
      trimStart: exact ? ((B[k] - S) * a) / b : 0,
      // Every segment ends on an exact output frame – the last one too: minterpolate drops the final
      // source frame at the end of the stream, so the last segment pads a few cloned frames (`pad`) and
      // trims back to exactly N·a/b frames. Picture and sound then end together.
      trimEnd: exact ? ((B[k + 1] - S) * a) / b : null,
      pad: last,
      seconds: (B[k + 1] - B[k]) / fps,
    });
  }
  return { start, end, exact, segs };
}

let current = null;
const canceledError = () => Object.assign(new Error('Verbesserung abgebrochen'), { canceled: true });
const tail = (s) => s.trim().split(/\r?\n/).filter((l) => !/^\s*(frame|fps|stream_|bitrate|total_size|out_time|dup_|drop_|speed|progress)=/.test(l)).slice(-12).join('\n');

function runFF(bin, args, cwd, state, onLine) {
  return new Promise((resolve, reject) => {
    if (state.canceled) return reject(canceledError());
    const proc = spawn(bin, args, { cwd, windowsHide: true });
    state.procs.add(proc);
    // Keep the PC responsive while several renders run.
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    let err = '', buf = '';
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      if (onLine) lines.forEach(onLine);
    });
    proc.stderr.on('data', (d) => { err += d.toString(); if (err.length > 60000) err = err.slice(-30000); });
    proc.on('error', (e) => { state.procs.delete(proc); reject(e); });
    proc.on('close', (code) => {
      state.procs.delete(proc);
      if (state.canceled) return reject(canceledError());
      if (code !== 0) {
        if (/Permission denied/i.test(err)) return reject(friendly({ code: 'EPERM' }, cwd));
        return reject(Object.assign(new Error('ffmpeg meldet einen Fehler (Code ' + code + '):\n' + tail(err)), { stderr: err }));
      }
      resolve();
    });
  });
}

async function uniquePath(dir, base, ext) {
  let p = path.join(dir, base + ext), n = 2;
  while (fs.existsSync(p)) p = path.join(dir, `${base} (${n++})${ext}`);
  return p;
}

async function moveFile(from, to) {
  try { await fsp.rename(from, to); } catch (e) {
    if (e.code !== 'EXDEV') throw friendly(e, path.dirname(to));
    await fsp.copyFile(from, to);
    await fsp.unlink(from);
  }
}

const progressTime = (line) => { const mm = /^out_time_(?:us|ms)=(\d+)/.exec(line); return mm ? +mm[1] / 1e6 : null; };

// job: { media, opts, project?, outDir, ffmpeg?, workers? } → { path, size, seconds, offset, duration, … }
async function start(job, onProgress) {
  if (current) throw new Error('Es wird bereits ein Clip verbessert.');
  const state = { procs: new Set(), canceled: false };
  current = state;
  const m = job.media;
  const bin = job.ffmpeg || require('./media').ffmpegPath();
  let tmp = null;
  try {
    if (!m || m.kind !== 'video') throw new Error('Nur Videoclips können verbessert werden.');
    if (!fs.existsSync(m.path)) throw new Error('Datei nicht gefunden: ' + m.path);
    const p = enh.plan(m, job.opts, job.project);
    if (p.nothing) throw new Error('An diesem Clip gibt es mit diesen Einstellungen nichts zu verbessern.');
    await ensureDir(job.outDir);
    if (!(await canWrite(job.outDir))) throw friendly({ code: 'EPERM' }, job.outDir);
    // ffmpeg writes to the temp folder: Windows' Controlled Folder Access may block ffmpeg.exe (but not
    // Schnitt itself) from writing into protected folders such as Videos.
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'schnitt-enhance-'));

    const workers = job.workers || workerCount(p, m);
    const L = layout(p, m, p.range, workers);
    const parallel = Math.min(workers, L.segs.length);
    const f = enh.filters(p);
    const length = L.segs.reduce((s, x) => s + x.seconds, 0);
    // Progress weights: interpolation dominates; the final pass is mostly the encode at the target size.
    const w1 = p.interpolate ? (p.upscale ? 0.8 : 0.9) : 0;
    const done = new Array(L.segs.length).fill(0);
    let final = 0;
    const t0 = Date.now();
    let lastSent = 0;
    const report = (stage, force) => {
      const now = Date.now();
      if (!force && now - lastSent < 250) return;
      lastSent = now;
      const p1 = done.reduce((s, x) => s + x, 0) / length;
      const pr = Math.min(0.99, w1 * p1 + (1 - w1) * (final / length));
      const el = (now - t0) / 1000;
      onProgress({ p: pr, eta: pr > 0.02 ? (el / pr) * (1 - pr) : null, stage, workers: parallel });
    };
    report(p.interpolate ? 'interpolate' : 'render', true);

    // ---- stage 1: interpolate segments in parallel at the source size (near-lossless intermediates)
    const interpolateSegment = async (seg) => {
      const args = ['-hide_banner', '-y', '-threads', '2']; // decoding is cheap; leave the cores to minterpolate
      // Seek half a frame early so the wanted frame is the first one kept, then make it t = 0 exactly.
      const ss = seg.seek > 0 ? seg.seek - 0.5 / m.fps : 0;
      if (ss > 0) args.push('-ss', n6(ss));
      if (p.range && !L.exact) args.push('-t', n6(L.end - L.start + 0.2));
      args.push('-i', m.path);
      const vf = ['setpts=PTS-STARTPTS', ...f.pre, ...(seg.pad ? ['tpad=stop_mode=clone:stop=4'] : []), f.interp];
      const trim = [seg.trimStart ? 'start_pts=' + seg.trimStart : '', seg.trimEnd != null ? 'end_pts=' + seg.trimEnd : ''].filter(Boolean);
      if (trim.length) vf.push('trim=' + trim.join(':'), 'setpts=PTS-STARTPTS');
      seg.file = `seg_${String(seg.index).padStart(3, '0')}.mp4`;
      args.push('-map', '0:v:0', '-vf', vf.join(','), '-an', '-sn', '-dn', '-threads', '2',
        '-c:v', 'libx264', '-preset', 'superfast', '-crf', '8', '-pix_fmt', 'yuv420p',
        '-progress', 'pipe:1', '-nostats', seg.file);
      await runFF(bin, args, tmp, state, (line) => {
        const t = progressTime(line);
        if (t != null) { done[seg.index] = Math.min(seg.seconds, t); report('interpolate'); }
      });
      done[seg.index] = seg.seconds;
      report('interpolate', true);
    };
    if (p.interpolate) {
      let next = 0, failure = null;
      await Promise.all(Array.from({ length: parallel }, async () => {
        while (next < L.segs.length && !failure) {
          const seg = L.segs[next++];
          try { await interpolateSegment(seg); } catch (e) {
            if (!failure) failure = e;
            state.canceled = true; // stop the other renders; `failure` keeps the real reason
            for (const pr of state.procs) pr.kill();
          }
        }
      }));
      if (failure) throw failure;
      await fsp.writeFile(path.join(tmp, 'list.txt'), L.segs.map((s) => `file '${s.file}'`).join('\n') + '\n', 'utf8');
    }

    // ---- stage 2: upscale, sharpen and encode once, with the original sound
    const outTmp = path.join(tmp, 'out.mp4');
    const encode = (copyAudio) => {
      const args = ['-hide_banner', '-y'];
      const trimSource = p.range ? ['-ss', n6(Math.max(0, L.start - (p.interpolate ? 0 : 0.5 / m.fps))), '-t', n6(L.end - L.start)] : [];
      let ai = 0;
      if (p.interpolate) {
        args.push('-f', 'concat', '-safe', '0', '-i', 'list.txt');
        if (m.hasAudio) { args.push(...(p.range ? ['-ss', n6(L.start), '-t', n6(L.end - L.start)] : []), '-i', m.path); ai = 1; }
      } else args.push(...trimSource, '-i', m.path);
      const vf = p.interpolate ? f.post : ['setpts=PTS-STARTPTS', ...f.pre, ...f.post];
      args.push('-map', '0:v:0', '-vf', vf.join(','));
      if (p.interpolate && !L.exact) args.push('-t', n6(L.end - L.start)); // odd rates: drop the padded tail
      if (m.hasAudio) args.push('-map', ai + ':a?', ...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '320k']));
      args.push('-sn', '-dn',
        // An intermediate for editing: spend bits rather than CPU time.
        '-c:v', 'libx264', '-preset', 'faster', '-crf', '16', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-g', String(Math.max(1, Math.round(p.fps))), '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', outTmp);
      return runFF(bin, args, tmp, state, (line) => {
        const t = progressTime(line);
        if (t != null) { final = Math.min(length, t); report('encode'); }
      });
    };
    report('encode', true);
    // A partial range re-encodes the sound so it starts on the exact sample, not the nearest packet.
    const copy = !p.range && COPY_AUDIO.has(String(m.acodec || '').toLowerCase());
    try { await encode(copy); } catch (e) { if (e.canceled || !copy) throw e; final = 0; await encode(false); }

    const base = path.parse(m.path).name + '_' + p.tag;
    const finalPath = await uniquePath(job.outDir, base, '.mp4');
    await moveFile(outTmp, finalPath);
    const st = await fsp.stat(finalPath);
    return { path: finalPath, size: st.size, seconds: (Date.now() - t0) / 1000, offset: L.start, duration: L.end - L.start, workers: parallel, segments: L.segs.length };
  } finally {
    current = null;
    if (tmp) fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function cancel() {
  if (!current) return;
  current.canceled = true;
  for (const pr of current.procs) pr.kill();
}

const running = () => !!current;

// Intermediates of renders that were cut short (app killed, PC shut down) can take gigabytes.
// Only one Schnitt runs at a time, so at startup every leftover folder is stale.
async function cleanupStale() {
  try {
    const names = await fsp.readdir(os.tmpdir());
    await Promise.all(names.filter((n) => n.startsWith('schnitt-enhance-'))
      .map((n) => fsp.rm(path.join(os.tmpdir(), n), { recursive: true, force: true }).catch(() => {})));
  } catch {}
}

module.exports = { start, cancel, running, cleanupStale, layout, workerCount };
