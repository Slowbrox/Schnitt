'use strict';
// Renders a project to a file by translating the timeline into one ffmpeg filter graph.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const model = require('../shared/model');
const fx = require('../shared/fx');
const anim = require('../shared/anim');
const spec = require('../shared/exportspec');
const { ffmpegPath } = require('./media');
const { ensureDir, canWrite, friendly } = require('./fsutil');

const n3 = (v) => String(Math.round(v * 1000) / 1000);
const even = (v) => Math.max(2, Math.round(v / 2) * 2);

function atempoChain(speed) {
  const parts = [];
  let s = speed || 1;
  while (s > 2.0001) { parts.push('atempo=2'); s /= 2; }
  while (s < 0.4999) { parts.push('atempo=0.5'); s /= 0.5; }
  if (Math.abs(s - 1) > 1e-4) parts.push('atempo=' + n3(s));
  return parts;
}

const BLEND = { multiply: ['multiply', 'white'], screen: ['screen', 'black'], overlay: ['overlay', '0x808080'], soft: ['softlight', '0x808080'] };

async function build(job, tmp) {
  const P = job.project;
  const W0 = P.settings.width, H0 = P.settings.height;
  const fps = Number(job.fps) || P.settings.fps || 25;
  const audioOnly = job.fmt === 'wav';
  const DUR = model.projectDuration(P, { visibleOnly: true });
  if (!(DUR > 0)) throw new Error('Die Timeline ist leer – es gibt nichts zu exportieren.');
  const W = even(job.width), H = even(job.height);
  const canvas = spec.exportCanvas(P.settings, W, H);
  const CW = canvas.width, CH = canvas.height;
  const k = CH / H0;
  const halfFrame = 0.5 / fps;

  const inputs = [];
  const graph = [];
  const addInput = (args) => { inputs.push(args); return inputs.length - 1; };
  const need = (p) => { if (!fs.existsSync(p)) throw new Error('Datei nicht gefunden: ' + p); };

  if (!audioOnly) {
    graph.push(`color=c=black:s=${CW}x${CH}:r=${fps}:d=${n3(DUR)},format=rgba[base0]`);
    let base = 'base0', li = 0;
    const vtracks = P.tracks.filter((t) => t.kind === 'video' && !t.hidden).reverse(); // bottom → top
    for (const tr of vtracks) {
      const clips = P.clips.filter((c) => c.track === tr.id && c.type !== 'audio').sort((a, b) => a.start - b.start);
      for (const c of clips) {
        const dur = model.clipDur(c);
        if (!(dur > 0)) continue;
        li++;
        const start = c.start, end = start + dur;
        const pr = { ...model.DEFAULT_PROPS, ...(c.props || {}) };
        const m = c.mediaId ? model.mediaOf(P, c.mediaId) : null;
        const s = (pr.scale || 100) / 100;
        const pre = [];
        let idx, bw, bh, roll = false;
        let offX = 0, offY = 0; // visible (cropped) centre relative to the uncropped box centre, canvas px

        if (c.type === 'title') {
          const t = job.titles && job.titles[c.id];
          if (!t) throw new Error('Ein Titel konnte nicht gerendert werden.');
          const png = path.join(tmp, `title_${li}.png`);
          await fsp.writeFile(png, Buffer.from(t.png, 'base64'));
          idx = addInput(['-loop', '1', '-framerate', String(fps), '-t', n3(dur), '-i', png]);
          roll = !!t.roll;
          if (roll) { bw = even(t.w); bh = even(t.h); } else { bw = even(CW * s); bh = even(CH * s); }
          pre.push('setpts=PTS-STARTPTS', `scale=${bw}:${bh}`, 'setsar=1');
        } else {
          if (!m) continue;
          need(m.path);
          const mw = m.width || W0, mh = m.height || H0;
          const fit = Math.min(W0 / mw, H0 / mh);
          const fullW = mw * fit * k * s, fullH = mh * fit * k * s;
          const cr = model.cropOf(pr);
          const wf = 1 - cr.l - cr.r, hf = 1 - cr.t - cr.b;
          bw = even(fullW * wf);
          bh = even(fullH * hf);
          if (c.type === 'image') {
            idx = addInput(['-loop', '1', '-framerate', String(fps), '-t', n3(dur), '-i', m.path]);
            pre.push('setpts=PTS-STARTPTS');
          } else {
            idx = addInput(['-ss', n3(c.in), '-t', n3(c.out - c.in), '-i', m.path]);
            pre.push(`setpts=(PTS-STARTPTS)/${n3(c.speed || 1)}`, `fps=${fps}`, `trim=duration=${n3(dur)}`);
          }
          if (cr.l || cr.r || cr.t || cr.b) {
            const f5 = (v) => v.toFixed(5);
            pre.push(`crop=w='max(2,trunc(iw*${f5(wf)}))':h='max(2,trunc(ih*${f5(hf)}))':x='trunc(iw*${f5(cr.l)})':y='trunc(ih*${f5(cr.t)})'`);
            const dx = ((cr.l - cr.r) / 2) * fullW, dy = ((cr.t - cr.b) / 2) * fullH;
            const a = (pr.rot * Math.PI) / 180;
            offX = dx * Math.cos(a) - dy * Math.sin(a);
            offY = dx * Math.sin(a) + dy * Math.cos(a);
          }
          pre.push(`scale=${bw}:${bh}`, 'setsar=1');
        }

        const ti = c.transIn && c.transIn.dur > 0 ? c.transIn : null;
        const to = c.transOut && c.transOut.dur > 0 ? c.transOut : null;
        if (ti && ti.type === 'zoom') {
          const D = n3(Math.min(ti.dur, dur)), ZF = fx.ZOOM_FROM;
          pre.push(`zoompan=z='if(lt(on/${fps},${D}),${ZF}-${n3(ZF - 1)}*on/${fps}/${D},1)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${bw}x${bh}:fps=${fps}`);
        }

        // Effects and colour run in alpha-carrying formats so titles / transparent images keep their alpha.
        let chain = pre;
        let cur = `${idx}:v`;
        let seg = 0;
        const flush = () => {
          const o = `s${li}_${seg++}`;
          graph.push(`[${cur}]${chain.join(',')}[${o}]`);
          cur = o;
          chain = [];
        };
        const alphaClip = c.type === 'title' || c.type === 'image';
        if ((c.fx || []).length) chain.push('format=yuva444p');
        for (const e of c.fx || []) {
          if (e.type === 'blur') chain.push(`gblur=sigma=${n3(e.amount * k)}`);
          else if (e.type === 'sharpen') chain.push(`unsharp=5:5:${n3((e.amount / 100) * 1.5)}:5:5:0`);
          else if (e.type === 'grain') chain.push(`noise=c0s=${Math.round((e.amount / 100) * 40)}:c0f=t+u`); // luma only – never the alpha plane
          else if (e.type === 'vignette') {
            const v = `vignette=angle=${n3(0.2 + (e.amount / 100) * 0.6)}`;
            if (!alphaClip) chain.push(v, 'format=yuva444p');
            else {
              // vignette has no alpha support: process colour, then restore the original alpha
              flush();
              const o = `s${li}_${seg++}`;
              graph.push(`[${cur}]split[${o}a][${o}b]`, `[${o}a]${v},format=yuva444p[${o}v]`, `[${o}b]alphaextract[${o}m]`, `[${o}v][${o}m]alphamerge,format=yuva444p[${o}]`);
              cur = o;
            }
          }
        }
        if (fx.hasTone(pr)) {
          await fsp.writeFile(path.join(tmp, `c${li}.cube`), fx.cubeFile(pr));
          chain.push('format=gbrap', `lut1d=file=c${li}.cube`);
        }
        if (fx.hasSat(pr)) {
          const mx = fx.satMatrix(pr).map(n3);
          chain.push('format=gbrap', `colorchannelmixer=rr=${mx[0]}:rg=${mx[1]}:rb=${mx[2]}:gr=${mx[3]}:gg=${mx[4]}:gb=${mx[5]}:br=${mx[6]}:bg=${mx[7]}:bb=${mx[8]}`);
        }
        chain.push('format=rgba');
        flush();

        if (ti && ti.type === 'wipe') {
          const D = n3(Math.min(ti.dur, dur));
          graph.push(`color=c=black:s=${bw}x${bh}:r=${fps}:d=${n3(dur)}[wb${li}]`);
          graph.push(`color=c=white:s=${bw}x${bh}:r=${fps}:d=${n3(dur)}[ww${li}]`);
          graph.push(`[wb${li}][ww${li}]overlay=x='-w+w*min(1,t/${D})':y=0,format=gray[wm${li}]`);
          graph.push(`[${cur}][wm${li}]alphamerge[cw${li}]`);
          cur = `cw${li}`;
        }

        // Animations (shared/anim.js). Up to the setpts below, t is clip time; in the overlay it is timeline time.
        const an = roll ? null : anim.exprs(pr);
        const A = CW / CH;
        const post = [];
        if (an && an.rot) {
          // A square box of the diagonal keeps every angle inside the frame, and the size constant.
          post.push(`rotate=a='(${n3(pr.rot || 0)}+${anim.ff(an.rot, dur, 0, A)})*PI/180':c=none:ow='hypot(iw,ih)':oh='ow'`);
        } else if (pr.rot && !roll) {
          const a = n3((pr.rot * Math.PI) / 180);
          post.push(`rotate=a=${a}:c=none:ow='rotw(${a})':oh='roth(${a})'`);
        }
        if (pr.opacity < 100) post.push(`colorchannelmixer=aa=${n3(pr.opacity / 100)}`);
        if (an && an.op) {
          // Animated opacity: per pixel, so only while it differs from 1 (timeline `enable`).
          const w = an.opWin;
          const en = w ? [w.in > 0 ? `lte(t,${n3(w.in)})` : '', w.out > 0 ? `gte(t,${n3(Math.max(0, dur - w.out))})` : ''].filter(Boolean).join('+') : '';
          post.push(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip(${anim.ff(an.op, dur, 0, A).replace(/\bt\b/g, 'T')},0,1)'${en ? `:enable='${en}'` : ''}`);
        }
        if (ti && (ti.type === 'fade' || ti.type === 'zoom')) post.push(`fade=t=in:st=0:d=${n3(Math.min(ti.dur, dur))}:alpha=1`);
        if (ti && ti.type === 'black') post.push(`fade=t=in:st=0:d=${n3(Math.min(ti.dur, dur))}`);
        if (ti && ti.type === 'flash') post.push(`fade=t=in:st=0:d=${n3(Math.min(ti.dur, dur))}:color=white`);
        if (to) {
          const D = Math.min(to.dur, dur);
          post.push(`fade=t=out:st=${n3(dur - D)}:d=${n3(D)}${to.type === 'fade' ? ':alpha=1' : to.type === 'flash' ? ':color=white' : ''}`);
        }
        // Per-frame size changes come last: only the overlay below has to cope with them.
        if (an && (an.s || an.sx || an.sy)) {
          const f = (key) => (an[key] ? `*(${anim.ff(an[key], dur, 0, A)})` : '');
          post.push(`scale=w='max(2,iw${f('s')}${f('sx')})':h='max(2,ih${f('s')}${f('sy')})':eval=frame`);
        }
        post.push(`setpts=PTS+${n3(start)}/TB`);
        graph.push(`[${cur}]${post.join(',')}[L${li}]`);

        const cx = CW / 2 + pr.x * k + offX, cy = CH / 2 + pr.y * k + offY;
        const u = n3(CH / 1080); // animation offsets are px of a 1080 px high frame
        let adx = an && an.dx ? `+(${anim.ff(an.dx, dur, start, A)})*${u}` : '';
        let ady = an && an.dy ? `+(${anim.ff(an.dy, dur, start, A)})*${u}` : '';
        // Titles animate around their text, not around the middle of the frame.
        const tp = c.type === 'title' && job.titles && job.titles[c.id] && job.titles[c.id].pivot;
        if (an && tp) {
          const a0 = ((pr.rot || 0) * Math.PI) / 180, px = tp.x * s, py = tp.y * s;
          const pv = anim.pivotFF(an, { x: px * Math.cos(a0) - py * Math.sin(a0), y: px * Math.sin(a0) + py * Math.cos(a0) }, dur, start, A);
          if (pv) { adx += `+(${pv.dx})`; ady += `+(${pv.dy})`; }
        }
        const ox = `${n3(cx)}${adx}-w/2`;
        const oy = roll ? `${CH}-(t-${n3(start)})/${n3(dur)}*(${CH}+h)` : `${n3(cy)}${ady}-h/2`;
        const ov = `overlay=x='${ox}':y='${oy}':eof_action=pass:format=rgb:enable='between(t,${n3(start)},${n3(end - halfFrame)})'`;
        const blend = BLEND[pr.blend];
        if (!blend) {
          graph.push(`[${base}][L${li}]${ov}[base${li}]`);
        } else {
          graph.push(`color=c=${blend[1]}:s=${CW}x${CH}:r=${fps}:d=${n3(DUR)},format=rgba[nb${li}]`);
          graph.push(`[nb${li}][L${li}]${ov},format=gbrp[bl${li}]`);
          graph.push(`[${base}]format=gbrp[bb${li}]`);
          graph.push(`[bb${li}][bl${li}]blend=all_mode=${blend[0]},format=rgba[base${li}]`);
        }
        base = `base${li}`;
      }
    }
    const fin = [];
    if (CW !== W || CH !== H) fin.push(`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`);
    fin.push('setsar=1', `format=${job.fmt === 'prores' ? 'yuv422p10le' : 'yuv420p'}`);
    graph.push(`[${base}]${fin.join(',')}[vout]`);
  }

  // ---- audio
  const atracks = P.tracks.filter((t) => t.kind === 'audio' && !t.hidden);
  const anySolo = atracks.some((t) => t.solo);
  const live = new Set(atracks.filter((t) => (anySolo ? t.solo : !t.muted)).map((t) => t.id));
  const labels = [];
  for (const c of P.clips) {
    if (c.type !== 'audio' || !live.has(c.track)) continue;
    const m = model.mediaOf(P, c.mediaId);
    if (!m) continue;
    need(m.path);
    const dur = model.clipDur(c);
    if (!(dur > 0)) continue;
    const pr = { ...model.DEFAULT_PROPS, ...(c.props || {}) };
    const idx = addInput(['-ss', n3(c.in), '-t', n3(c.out - c.in), '-i', m.path]);
    const a = ['asetpts=PTS-STARTPTS', 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo', ...atempoChain(c.speed)];
    if (pr.denoise) a.push('afftdn=nf=-25');
    if (pr.norm) a.push('loudnorm=I=-16:TP=-1.5:LRA=11', 'aresample=48000');
    if (pr.vol) a.push(`volume=${n3(pr.vol)}dB`);
    if (pr.pan) {
      const l = pr.pan > 0 ? 1 - pr.pan / 100 : 1, r = pr.pan < 0 ? 1 + pr.pan / 100 : 1;
      a.push(`pan=stereo|c0=${n3(l)}*c0|c1=${n3(r)}*c1`);
    }
    if (pr.fin > 0) a.push(`afade=t=in:st=0:d=${n3(Math.min(pr.fin, dur))}`);
    if (pr.fout > 0) a.push(`afade=t=out:st=${n3(Math.max(0, dur - pr.fout))}:d=${n3(Math.min(pr.fout, dur))}`);
    a.push(`atrim=duration=${n3(dur)}`);
    const ms = Math.round(c.start * 1000);
    if (ms > 0) a.push(`adelay=delays=${ms}:all=1`);
    graph.push(`[${idx}:a]${a.join(',')}[a${labels.length}]`);
    labels.push(`[a${labels.length}]`);
  }
  if (!labels.length) graph.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${n3(DUR)}[aout]`);
  else graph.push(`${labels.join('')}${labels.length > 1 ? `amix=inputs=${labels.length}:duration=longest:normalize=0,` : ''}apad=whole_dur=${n3(DUR)},atrim=duration=${n3(DUR)}[aout]`);

  await fsp.writeFile(path.join(tmp, 'graph.txt'), graph.join(';\n'), 'utf8');

  const r = spec.rates({ fmt: job.fmt, width: W, height: H, fps, quality: job.quality });
  const mb = (v) => v.toFixed(2) + 'M';
  let codec;
  if (job.fmt === 'h264') codec = ['-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'high', '-b:v', mb(r.video), '-maxrate', mb(r.video * 1.5), '-bufsize', mb(r.video * 2), '-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart'];
  else if (job.fmt === 'hevc') codec = ['-c:v', 'libx265', '-preset', 'medium', '-b:v', mb(r.video), '-tag:v', 'hvc1', '-x265-params', 'log-level=error', '-c:a', 'aac', '-b:a', '320k', '-movflags', '+faststart'];
  else if (job.fmt === 'prores') codec = ['-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-c:a', 'pcm_s24le'];
  else codec = job.mono ? ['-ac', '1', '-c:a', 'pcm_s16le'] : ['-c:a', 'pcm_s24le']; // mono 16 bit: speech recognition

  const args = ['-hide_banner', '-y', ...inputs.flat(), '-filter_complex_script', 'graph.txt'];
  if (!audioOnly) args.push('-map', '[vout]', '-r', String(fps));
  args.push('-map', '[aout]', '-ar', String(job.sampleRate || 48000), ...codec, '-t', n3(DUR), '-progress', 'pipe:1', '-nostats', job.outPath);
  return { args, DUR };
}

let current = null;

async function start(job, onProgress) {
  if (current) throw new Error('Es läuft bereits ein Export.');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'schnitt-export-'));
  const state = { proc: null, canceled: false };
  current = state;
  try {
    await ensureDir(path.dirname(job.outPath));
    if (!(await canWrite(path.dirname(job.outPath)))) throw friendly({ code: 'EPERM' }, path.dirname(job.outPath));
    const { args, DUR } = await build(job, tmp);
    const t0 = Date.now();
    const result = await new Promise((resolve, reject) => {
      const proc = spawn(ffmpegPath(), args, { cwd: tmp, windowsHide: true });
      state.proc = proc;
      let err = '';
      let buf = '';
      proc.stdout.on('data', (d) => {
        buf += d.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const line of lines) {
          const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
          if (m) {
            const p = Math.max(0, Math.min(1, +m[1] / 1e6 / DUR));
            const el = (Date.now() - t0) / 1000;
            onProgress({ p, eta: p > 0.01 ? (el / p) * (1 - p) : null });
          }
        }
      });
      proc.stderr.on('data', (d) => { err += d.toString(); if (err.length > 60000) err = err.slice(-30000); });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (state.canceled) return reject(Object.assign(new Error('Export abgebrochen'), { canceled: true }));
        if (code !== 0) {
          if (/Permission denied/i.test(err)) return reject(friendly({ code: 'EPERM' }, path.dirname(job.outPath)));
          const tail = err.trim().split(/\r?\n/).slice(-14).join('\n');
          return reject(new Error('ffmpeg meldet einen Fehler (Code ' + code + '):\n' + tail));
        }
        resolve();
      });
    });
    void result;
    const st = await fsp.stat(job.outPath);
    return { path: job.outPath, size: st.size, seconds: (Date.now() - t0) / 1000 };
  } catch (e) {
    // Only remove the output if ffmpeg had started writing it (never a pre-existing file otherwise).
    if (state.proc) { try { await fsp.unlink(job.outPath); } catch {} }
    throw e;
  } finally {
    current = null;
    fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function cancel() {
  if (current && current.proc) {
    current.canceled = true;
    current.proc.kill();
  } else if (current) current.canceled = true;
}

const running = () => !!current;

module.exports = { start, cancel, running, build };
