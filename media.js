'use strict';
// Media probing, thumbnails, waveform peaks and preview proxies via the bundled ffmpeg.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { app } = require('electron');
const model = require('../shared/model');
const { ensureDir } = require('./fsutil');

function ffmpegPath() {
  let p = require('ffmpeg-static');
  if (app.isPackaged) p = p.replace('app.asar', 'app.asar.unpacked');
  return p;
}

function run(args, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath(), args, { windowsHide: true });
    let err = '';
    const chunks = [];
    proc.stdout.on('data', (d) => (opts.onStdout ? opts.onStdout(d) : opts.collect && chunks.push(d)));
    proc.stderr.on('data', (d) => {
      err += d.toString();
      if (err.length > 200000) err = err.slice(-100000);
      if (opts.onStderr) opts.onStderr(d.toString());
    });
    proc.on('error', reject);
    proc.on('close', (code) => resolve({ code, stderr: err, stdout: opts.collect ? Buffer.concat(chunks) : null }));
    if (opts.onSpawn) opts.onSpawn(proc);
  });
}

const cacheDir = (sub) => path.join(app.getPath('userData'), 'cache', sub);

async function fileKey(p) {
  const st = await fsp.stat(p);
  return crypto.createHash('sha1').update(p + '|' + st.size + '|' + st.mtimeMs).digest('hex').slice(0, 20);
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);
const PREVIEW_VCODECS = new Set(['h264', 'vp8', 'vp9', 'av1', 'hevc']);
const PREVIEW_ACODECS = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_s24le', 'pcm_f32le', 'pcm_u8']);
const PREVIEW_CONTAINERS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac']);

function parseProbe(text, file) {
  const ext = path.extname(file).toLowerCase();
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  const duration = dur ? +dur[1] * 3600 + +dur[2] * 60 + +dur[3] : 0;
  const vm = /Stream #\d+:\d+[^\n]*?: Video: ([a-z0-9_]+)([^\n]*)/i.exec(text);
  const am = /Stream #\d+:\d+[^\n]*?: Audio: ([a-z0-9_]+)([^\n]*)/i.exec(text);
  const info = { duration, hasVideo: false, hasAudio: !!am, vcodec: null, acodec: am ? am[1] : null };
  if (vm && !/attached pic/.test(vm[2])) {
    const size = /,\s*(\d{2,5})x(\d{2,5})/.exec(vm[2]);
    const fps = /,\s*(\d+(?:\.\d+)?)\s*fps/.exec(vm[2]) || /,\s*(\d+(?:\.\d+)?)\s*tbr/.exec(vm[2]);
    const pix = /\(\s*[^)]*\)\s*,\s*([a-z0-9]+)\(/i.exec(vm[2]) || /,\s*(yuv[a-z0-9]+|rgb[a-z0-9]*|gbr[a-z0-9]*|nv12|p010le)/i.exec(vm[2]);
    info.hasVideo = true;
    info.vcodec = vm[1];
    info.width = size ? +size[1] : 0;
    info.height = size ? +size[2] : 0;
    info.fps = fps ? Math.round(+fps[1] * 100) / 100 : 0;
    info.pix = pix ? pix[1] : '';
    const rot = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(text) || /rotate\s*:\s*(-?\d+)/.exec(text);
    if (rot && Math.abs(Math.round(+rot[1])) % 180 === 90) [info.width, info.height] = [info.height, info.width];
  }
  let kind = null;
  if (IMAGE_EXT.has(ext) && info.hasVideo) kind = 'image';
  else if (info.hasVideo) kind = 'video';
  else if (info.hasAudio) kind = 'audio';
  info.kind = kind;
  let needsProxy = false;
  if (kind === 'video') {
    needsProxy = !PREVIEW_CONTAINERS.has(ext) || !PREVIEW_VCODECS.has(info.vcodec) || /422|444|12le/.test(info.pix || '')
      || (info.vcodec === 'h264' && /10le/.test(info.pix || '')) || (info.hasAudio && !PREVIEW_ACODECS.has(info.acodec));
  } else if (kind === 'audio') {
    needsProxy = !PREVIEW_CONTAINERS.has(ext) || !PREVIEW_ACODECS.has(info.acodec);
  }
  info.needsProxy = needsProxy;
  return info;
}

// EXIF orientation of a JPEG (1 = normal). ffmpeg rotates such images while decoding but probes the
// stored size, so 90°-rotated photos need their width/height swapped.
async function jpegOrientation(file) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(131072);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
    let o = 2;
    while (o + 4 < bytesRead) {
      if (buf[o] !== 0xff) return 1;
      const marker = buf[o + 1];
      const len = buf.readUInt16BE(o + 2);
      if (marker === 0xda) return 1;
      if (marker === 0xe1 && buf.toString('binary', o + 4, o + 10) === 'Exif\0\0') {
        const t = o + 10;
        const le = buf.toString('binary', t, t + 2) === 'II';
        const u16 = (p) => (le ? buf.readUInt16LE(p) : buf.readUInt16BE(p));
        const u32 = (p) => (le ? buf.readUInt32LE(p) : buf.readUInt32BE(p));
        const ifd = t + u32(t + 4);
        const n = u16(ifd);
        for (let i = 0; i < n; i++) {
          const e = ifd + 2 + i * 12;
          if (e + 12 > bytesRead) break;
          if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : 1; }
        }
        return 1;
      }
      o += 2 + len;
    }
  } catch {} finally { if (fh) await fh.close(); }
  return 1;
}

async function probe(file) {
  const st = await fsp.stat(file);
  const r = await run(['-hide_banner', '-i', file]);
  const info = parseProbe(r.stderr, file);
  if (info.kind === 'image' && /\.jpe?g$/i.test(file) && (await jpegOrientation(file)) >= 5) [info.width, info.height] = [info.height, info.width];
  if (!info.kind) throw new Error('Kein unterstütztes Video-, Audio- oder Bildformat: ' + path.basename(file));
  if (info.kind !== 'image' && !(info.duration > 0)) throw new Error('Die Dauer von ' + path.basename(file) + ' konnte nicht gelesen werden.');
  return {
    id: model.uid('m'),
    path: file,
    name: path.basename(file),
    kind: info.kind,
    duration: info.kind === 'image' ? 0 : info.duration,
    width: info.width || 0,
    height: info.height || 0,
    fps: info.fps || 0,
    hasAudio: info.kind === 'audio' ? true : !!info.hasAudio && info.kind === 'video',
    vcodec: info.vcodec,
    acodec: info.acodec,
    size: st.size,
    needsProxy: info.needsProxy,
  };
}

async function thumbnail(m) {
  if (m.kind === 'audio') return null;
  const key = await fileKey(m.path);
  const out = path.join(cacheDir('thumbs'), key + '.jpg');
  if (fs.existsSync(out)) return out;
  await ensureDir(path.dirname(out));
  const args = ['-hide_banner', '-y'];
  if (m.kind === 'video') args.push('-ss', String(Math.min(1, (m.duration || 0) * 0.1)));
  args.push('-i', m.path, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '4', out);
  const r = await run(args);
  if (r.code !== 0 || !fs.existsSync(out)) return null;
  return out;
}

const PEAKS_PER_SEC = 50;
async function peaks(m) {
  if (!m.hasAudio) return null;
  const key = await fileKey(m.path);
  const out = path.join(cacheDir('peaks'), key + '.json');
  try { return JSON.parse(await fsp.readFile(out, 'utf8')); } catch {}
  const rate = 4000, win = rate / PEAKS_PER_SEC;
  const values = [];
  let cur = 0, n = 0, carry = null;
  await run(['-hide_banner', '-i', m.path, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'], {
    onStdout: (buf) => {
      if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
      const len = buf.length - (buf.length % 2);
      if (len < buf.length) carry = buf.subarray(len);
      for (let i = 0; i < len; i += 2) {
        const v = Math.abs(buf.readInt16LE(i));
        if (v > cur) cur = v;
        if (++n >= win) { values.push(cur); cur = 0; n = 0; }
      }
    },
  });
  if (n) values.push(cur);
  let max = 1;
  for (const v of values) if (v > max) max = v;
  // Normalise loosely so quiet recordings are still visible, then quantise to 0..100.
  const norm = Math.max(max, 8000);
  const data = { rate: PEAKS_PER_SEC, values: values.map((v) => Math.round((v / norm) * 100)) };
  await ensureDir(path.dirname(out));
  await fsp.writeFile(out, JSON.stringify(data));
  return data;
}

const proxyJobs = new Map();
function proxy(m, onProgress) {
  if (proxyJobs.has(m.path)) return proxyJobs.get(m.path);
  const job = (async () => {
    const key = await fileKey(m.path);
    const isAudio = m.kind === 'audio';
    const out = path.join(cacheDir('proxies'), key + (isAudio ? '.m4a' : '.mp4'));
    if (fs.existsSync(out)) return out;
    await ensureDir(path.dirname(out));
    const tmp = out + '.part' + (isAudio ? '.m4a' : '.mp4');
    const args = ['-hide_banner', '-y', '-i', m.path];
    if (isAudio) args.push('-vn', '-c:a', 'aac', '-b:a', '192k');
    else {
      args.push('-vf', "scale=-2:'min(720,ih)'", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-g', '25');
      if (m.hasAudio) args.push('-c:a', 'aac', '-b:a', '160k'); else args.push('-an');
      args.push('-movflags', '+faststart');
    }
    args.push('-progress', 'pipe:1', '-nostats', tmp);
    const r = await run(args, {
      onStdout: (d) => {
        const mm = /out_time_us=(\d+)/.exec(d.toString());
        if (mm && m.duration && onProgress) onProgress(Math.min(1, +mm[1] / 1e6 / m.duration));
      },
    });
    if (r.code !== 0) { try { await fsp.unlink(tmp); } catch {} throw new Error('Proxy konnte nicht erstellt werden.'); }
    await fsp.rename(tmp, out);
    return out;
  })();
  proxyJobs.set(m.path, job);
  job.finally(() => proxyJobs.delete(m.path));
  return job;
}

async function cacheSize() {
  let total = 0;
  const walk = async (d) => {
    let entries = [];
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p); else { try { total += (await fsp.stat(p)).size; } catch {} }
    }
  };
  await walk(path.join(app.getPath('userData'), 'cache'));
  return total;
}
async function clearCache(sub) {
  await fsp.rm(path.join(app.getPath('userData'), 'cache', sub || ''), { recursive: true, force: true });
}

async function ffmpegVersion() {
  const r = await run(['-hide_banner', '-version'], { collect: true });
  const text = (r.stdout ? r.stdout.toString() : '') + r.stderr;
  return (/ffmpeg version (\S+)/.exec(text) || [])[1] || 'unbekannt';
}

// Generates a few short clips with ffmpeg's built-in sources for the sample project.
async function generateDemoMedia(dir) {
  const media = path.join(dir, 'Beispielmedien');
  await ensureDir(media);
  const enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
  const jobs = [
    { name: 'Farbverlauf.mp4', args: ['-f', 'lavfi', '-i', 'gradients=s=1280x720:r=25:d=8:speed=0.015:c0=0x3A5070:c1=0x6A4A42:c2=0x22324A:nb_colors=3', '-f', 'lavfi', '-i', "aevalsrc='0.12*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*0.5*t))|0.12*sin(2*PI*221*t)*(0.6+0.4*sin(2*PI*0.5*t))':s=48000:d=8", ...enc, '-c:a', 'aac', '-shortest'] },
    { name: 'Testbild.mp4', args: ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=6', '-f', 'lavfi', '-i', 'sine=f=440:d=6:sample_rate=48000,volume=0.15', ...enc, '-c:a', 'aac', '-shortest'] },
    { name: 'Mandelbrot.mp4', args: ['-f', 'lavfi', '-i', 'mandelbrot=s=1280x720:r=25,trim=duration=7', ...enc, '-an'] },
    { name: 'Ambient.wav', args: ['-f', 'lavfi', '-i', "aevalsrc='0.08*sin(2*PI*110*t)+0.06*sin(2*PI*165*t)*(0.5+0.5*sin(2*PI*0.25*t))+0.04*sin(2*PI*220*t)|0.08*sin(2*PI*110.5*t)+0.06*sin(2*PI*164.5*t)*(0.5+0.5*sin(2*PI*0.25*t))+0.04*sin(2*PI*220.5*t)':s=48000:d=21", '-c:a', 'pcm_s16le'] },
  ];
  const files = [];
  for (const j of jobs) {
    const out = path.join(media, j.name);
    if (!fs.existsSync(out)) {
      const r = await run(['-hide_banner', '-y', ...j.args, out]);
      if (r.code !== 0) throw new Error('Beispielmedien konnten nicht erzeugt werden.\n' + r.stderr.slice(-800));
    }
    files.push(out);
  }
  return files;
}

// One full-size frame of a video as PNG (for "Standbild als Sticker"). Input seeking is frame-exact.
async function frameAt(file, t) {
  const key = crypto.createHash('sha1').update(file + '|' + Number(t).toFixed(3) + '|' + Date.now()).digest('hex').slice(0, 16);
  const out = path.join(cacheDir('frames'), key + '.png');
  await ensureDir(path.dirname(out));
  const r = await run(['-hide_banner', '-y', '-ss', Math.max(0, Number(t) || 0).toFixed(3), '-i', file, '-map', '0:v:0', '-frames:v', '1', out]);
  if (r.code !== 0 || !fs.existsSync(out)) throw new Error('Das Standbild konnte nicht gelesen werden.');
  return out;
}

module.exports = { ffmpegPath, run, probe, thumbnail, frameAt, peaks, proxy, cacheSize, clearCache, ffmpegVersion, generateDemoMedia, PEAKS_PER_SEC };
