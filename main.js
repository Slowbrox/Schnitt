'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu, screen, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const store = require('./store');
const media = require('./media');
const exporter = require('./export');
const enhancer = require('./enhance');
const { ensureDir, friendly } = require('./fsutil');
const mine = require('./mystickers');
const transcriber = require('./transcribe');
const analyzer = require('./analyze');
const model = require('../shared/model');
const { makeTitle } = require('../shared/titles');

app.setName('Schnitt');
if (!app.isPackaged && process.env.SCHNITT_USERDATA) app.setPath('userData', path.resolve(process.env.SCHNITT_USERDATA));
if (process.platform === 'win32') app.setAppUserModelId('de.schnitt.app');
nativeTheme.themeSource = 'dark';

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let allowClose = false;
let closeTimer = null;

function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: Math.min(1440, area.width),
    height: Math.min(900, area.height),
    minWidth: 1100,
    minHeight: 680,
    show: false,
    title: 'Schnitt',
    backgroundColor: '#0B0B0D',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0B0B0D', symbolColor: '#A1A1AA', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false, // keep playback and export progress running while the window is covered
    },
  });
  if (area.width <= 1500 || area.height <= 940) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) {
      win.webContents.toggleDevTools();
      e.preventDefault();
    }
  });

  win.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    win.webContents.send('app:beforeClose');
    // Fallback in case the renderer is unresponsive (it acknowledges right away otherwise).
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => { if (win && !win.isDestroyed()) { allowClose = true; win.close(); } }, 3000);
  });
  win.on('closed', () => { win = null; });

  if (!app.isPackaged && process.env.SCHNITT_AUTOMATE) {
    try { require(path.resolve(process.env.SCHNITT_AUTOMATE))(win, app); } catch (e) { console.error(e); }
  }
}

app.on('second-instance', () => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createWindow();
  enhancer.cleanupStale();
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { enhancer.cancel(); transcriber.cancel(); analyzer.cancel(); }); // don't leave renders running in the background

const handle = (ch, fn) => ipcMain.handle(ch, async (_e, ...args) => fn(...args));
const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };

// ---- app / window
handle('app:info', async () => ({ version: app.getVersion(), ffmpeg: await media.ffmpegVersion(), cache: await media.cacheSize(), userData: app.getPath('userData') }));
handle('app:closeAck', async () => { clearTimeout(closeTimer); });
handle('app:closeReady', async () => { clearTimeout(closeTimer); allowClose = true; if (win) win.close(); });
handle('app:cancelClose', async () => { clearTimeout(closeTimer); allowClose = false; });
handle('window:overlay', async (o) => { try { win.setTitleBarOverlay({ color: o.color || '#0B0B0D', symbolColor: '#A1A1AA', height: o.height || 40 }); } catch {} });
handle('cache:clear', async () => { await media.clearCache(); return media.cacheSize(); });
handle('capture', async (r) => {
  const img = await win.webContents.capturePage({ x: Math.round(r.x), y: Math.round(r.y), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) });
  const sized = img.getSize().width > 640 ? img.resize({ width: 640 }) : img;
  return sized.toDataURL();
});

// ---- settings
handle('settings:get', () => store.getSettings());
handle('settings:set', (patch) => store.setSettings(patch));

// ---- projects
handle('projects:list', () => store.listProjects());
handle('projects:create', (data) => store.createProject(data));
handle('projects:open', (id) => store.openProject(id));
handle('projects:save', (p) => store.saveProject(p));
handle('projects:rename', (id, name) => store.renameProject(id, name));
handle('projects:duplicate', (id) => store.duplicateProject(id));
handle('projects:trash', (id) => store.setTrashed(id, true));
handle('projects:restore', (id) => store.setTrashed(id, false));
handle('projects:delete', (id) => store.deleteProject(id));
handle('projects:emptyTrash', () => store.emptyTrash());
handle('projects:reveal', async (id) => {
  const dir = await store.projectDir(id);
  shell.showItemInFolder(path.join(dir, store.PROJECT_FILE));
});

// ---- dialogs / shell
const MEDIA_FILTERS = [
  { name: 'Medien', extensions: ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mts', 'm2ts', 'mxf', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aif', 'aiff', 'png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff'] },
  { name: 'Alle Dateien', extensions: ['*'] },
];
handle('media:pick', async (opts) => {
  const r = await dialog.showOpenDialog(win, {
    title: (opts && opts.title) || 'Medien importieren',
    properties: (opts && opts.single) ? ['openFile'] : ['openFile', 'multiSelections'],
    filters: opts && opts.images ? [{ name: 'Bilder', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }] : MEDIA_FILTERS,
  });
  return r.canceled ? [] : r.filePaths;
});
handle('dialog:folder', async (defaultPath) => {
  const r = await dialog.showOpenDialog(win, { title: 'Ordner wählen', defaultPath, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('shell:reveal', async (p) => { if (fs.existsSync(p)) shell.showItemInFolder(p); else if (fs.existsSync(path.dirname(p))) shell.openPath(path.dirname(p)); });
handle('shell:open', async (p) => shell.openPath(p));
handle('clipboard:text', async (s) => clipboard.writeText(String(s || '')));
handle('fs:exists', async (paths) => paths.map((p) => fs.existsSync(p)));
handle('path:info', async () => ({ videos: app.getPath('videos'), documents: app.getPath('documents'), home: app.getPath('home'), sep: path.sep }));

// ---- media
async function importOne(p) {
  const m = await media.probe(p);
  try { m.thumb = await media.thumbnail(m); } catch { m.thumb = null; }
  return m;
}
handle('media:import', async (paths) => {
  const ok = [], failed = [];
  for (const p of paths) {
    try {
      const st = await fsp.stat(p);
      if (st.isDirectory()) continue;
      ok.push(await importOne(p));
    } catch (e) { failed.push({ path: p, error: e.code === 'ENOENT' ? 'Datei nicht gefunden: ' + path.basename(p) : e.message }); }
  }
  return { media: ok, failed };
});
// Built-in stickers arrive as PNGs rasterised by the renderer and are stored with the project, so the
// project stays complete when it is moved or opened on another PC.
handle('sticker:save', async ({ projectId, file, png }) => {
  const dir = path.join(await store.projectDir(projectId), 'Sticker');
  await ensureDir(dir);
  const p = path.join(dir, path.basename(String(file)));
  try { await fsp.writeFile(p, Buffer.from(png, 'base64')); } catch (e) { throw friendly(e, dir); }
  const m = await media.probe(p);
  m.thumb = p; // transparent PNG: the sticker itself is the best thumbnail
  return m;
});
// The user's own stickers ("Meine Sticker") and the helpers for making them.
handle('mysticker:list', () => mine.list());
handle('mysticker:add', (d) => mine.add(d));
handle('mysticker:rename', (id, name) => mine.rename(id, name));
handle('mysticker:remove', (id) => mine.remove(id));
handle('sticker:copy', async ({ projectId, src, file }) => {
  const dir = path.join(await store.projectDir(projectId), 'Sticker');
  await ensureDir(dir);
  const p = path.join(dir, path.basename(String(file)));
  try { await fsp.copyFile(src, p); } catch (e) { throw e.code === 'ENOENT' ? new Error('Die Sticker-Datei wurde nicht gefunden.') : friendly(e, dir); }
  const m = await media.probe(p);
  m.thumb = p;
  return m;
});
handle('media:frame', ({ path: p, time }) => media.frameAt(p, time));
// Images for the sticker maker go to the renderer as data URLs: canvases drawn from file:// URLs are
// "tainted" and could not be turned back into PNGs.
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp' };
handle('file:imageData', async (p) => {
  const mime = IMAGE_MIME[path.extname(p).toLowerCase()];
  if (!mime) throw new Error('Kein unterstütztes Bildformat: ' + path.basename(p));
  const st = await fsp.stat(p);
  if (st.size > 40e6) throw new Error('Das Bild ist zu groß (höchstens 40 MB): ' + path.basename(p));
  return `data:${mime};base64,` + (await fsp.readFile(p)).toString('base64');
});
handle('media:peaks', (m) => media.peaks(m));
handle('media:thumb', (m) => media.thumbnail(m));
handle('media:proxy', (m) => media.proxy(m, (p) => send('media:proxyProgress', { path: m.path, p })));

// ---- sample project
handle('projects:createDemo', async () => {
  const settings = await store.getSettings();
  const p = model.newProject({ name: 'Beispielprojekt', aspect: '16:9', res: '1080', fps: 25 });
  const { dir } = await store.createProject({ project: p, location: settings.projectsDir });
  const files = await media.generateDemoMedia(path.join(dir, '.schnitt'));
  const items = [];
  for (const f of files) items.push(await importOne(f));
  p.media = items;
  const [grad, test, mandel, amb] = items;
  let clips = [];
  let t = 0;
  for (const m of [grad, test, mandel]) {
    clips = clips.concat(model.clipsForMedia(p, m, 'V1', 'A1', t));
    t += m.duration;
  }
  const v = clips.filter((c) => c.track === 'V1');
  v[0].transIn = { type: 'black', dur: 1 };
  v[1].transIn = { type: 'wipe', dur: 0.6 };
  v[2].transIn = { type: 'fade', dur: 0.8 };
  v[2].transOut = { type: 'black', dur: 1.5 };
  v[2].props.lut = 'warm';
  for (const c of clips.filter((c) => c.track === 'A1')) c.props.vol = -6;
  const music = model.clipsForMedia(p, amb, 'V1', 'A2', 0)[0];
  music.props = { ...music.props, vol: -4, fin: 1.5, fout: 2.5 };
  if (model.clipEnd(music) > t) music.out = t;
  clips.push(music);
  const title = (preset, start, dur, over, props) => ({
    id: model.uid('c'), track: 'V2', type: 'title', start, in: 0, out: dur, speed: 1,
    props: { ...model.DEFAULT_PROPS, ...(props || {}) }, fx: [], transIn: { type: 'fade', dur: 0.5 }, transOut: { type: 'fade', dur: 0.5 }, linkId: null,
    title: makeTitle(preset, over),
  });
  clips.push(title('simple', 0.6, 5, { text: 'Willkommen bei Schnitt', sub: 'Ein Beispielprojekt' }));
  clips.push(title('lower', 9, 4.4, { text: 'Testbild', sub: 'Erzeugt mit ffmpeg' }));
  clips.push(title('chapter', 15.2, 3.6, { text: 'KAPITEL 2', sub: 'Mandelbrot' }));
  p.clips = clips;
  await store.saveProject(p);
  return { project: p, dir };
});

// ---- export
handle('export:start', async (job) => {
  try {
    const r = await exporter.start(job, (pr) => send('export:progress', pr));
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, canceled: !!e.canceled, error: e.message };
  }
});
handle('export:cancel', async () => exporter.cancel());
handle('export:running', async () => exporter.running());

// ---- clip enhancement (upscale, frame interpolation, look); results go to <project>/Verbessert
handle('enhance:start', async (job) => {
  try {
    const outDir = path.join(await store.projectDir(job.projectId), 'Verbessert');
    const r = await enhancer.start({ media: job.media, opts: job.opts, project: job.project, outDir }, (pr) => send('enhance:progress', pr));
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, canceled: !!e.canceled, error: e.message };
  }
});
handle('enhance:cancel', async () => enhancer.cancel());
handle('enhance:running', async () => enhancer.running());

// ---- automatic subtitles (whisper.cpp)
handle('subtitles:status', async () => transcriber.status());
handle('subtitles:start', async (job) => {
  try {
    const r = await transcriber.start(job, (pr) => send('subtitles:progress', pr));
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, canceled: !!e.canceled, error: e.message };
  }
});
handle('subtitles:cancel', async () => transcriber.cancel());

// ---- Marketing-Tool: picture (CLIP), sound and words of the video
handle('marketing:scan', async (project, options) => {
  try {
    return { ok: true, ...(await analyzer.scan(project, options, (pr) => send('marketing:progress', pr))) };
  } catch (e) {
    return { ok: false, canceled: !!e.canceled, error: e.message };
  }
});
handle('marketing:cancel', async () => analyzer.cancel());
