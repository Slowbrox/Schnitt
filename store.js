'use strict';
// Settings, project registry and project files.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { app } = require('electron');
const model = require('../shared/model');
const { ensureDir, canWrite } = require('./fsutil');

const PROJECT_FILE = 'projekt.schnitt.json';

const userFile = (name) => path.join(app.getPath('userData'), name);

async function readJson(file, fallback) {
  try { return JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^﻿/, '')); } catch { return fallback; }
}
async function writeJson(file, data) {
  await ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(data, null, 1), 'utf8');
  await fsp.rename(tmp, file);
}

function defaultSettings() {
  const videos = app.getPath('videos');
  return {
    accent: '#7AA2FF',
    projectsDir: path.join(videos, 'Schnitt-Projekte'),
    exportDir: path.join(videos, 'Exporte'),
    defaultRes: '1080',
    defaultFps: 25,
  };
}

let settingsCache = null;
async function getSettings() {
  if (settingsCache) return settingsCache;
  const saved = await readJson(userFile('settings.json'), null);
  if (saved) {
    settingsCache = { ...defaultSettings(), ...saved };
    return settingsCache;
  }
  // First start: use Videos if it is writable. Windows "Controlled Folder Access" protects Videos
  // against unknown apps, in which case we fall back to a folder in the user's home directory.
  const s = defaultSettings();
  const fallback = path.join(app.getPath('home'), 'Schnitt');
  if (!(await canWrite(s.projectsDir))) { s.projectsDir = path.join(fallback, 'Projekte'); s.notice = 'protected'; }
  if (!(await canWrite(s.exportDir))) { s.exportDir = path.join(fallback, 'Exporte'); s.notice = 'protected'; }
  settingsCache = s;
  await writeJson(userFile('settings.json'), s);
  return s;
}
async function setSettings(patch) {
  settingsCache = { ...(await getSettings()), ...patch };
  await writeJson(userFile('settings.json'), settingsCache);
  return settingsCache;
}

// Registry: which project folders the app knows about.
async function readRegistry() {
  const r = await readJson(userFile('library.json'), null);
  return r && Array.isArray(r.projects) ? r : { projects: [] };
}
const writeRegistry = (r) => writeJson(userFile('library.json'), r);

function safeName(name) {
  const s = String(name || 'Projekt').replace(/[<>:"/\\|?*\x00-\x1F]/g, '').replace(/[. ]+$/, '').trim();
  return s.slice(0, 80) || 'Projekt';
}
async function uniqueDir(parent, name) {
  const base = path.join(parent, safeName(name));
  let dir = base, n = 2;
  while (fs.existsSync(dir)) dir = `${base} (${n++})`;
  return dir;
}

function summarize(entry, p) {
  const first = [...p.clips]
    .filter((c) => (c.type === 'video' || c.type === 'image'))
    .sort((a, b) => a.start - b.start)[0];
  const coverMedia = first ? p.media.find((m) => m.id === first.mediaId) : null;
  return {
    id: p.id,
    dir: entry.dir,
    name: p.name,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    settings: p.settings,
    duration: model.projectDuration(p),
    clipCount: p.clips.length,
    cover: coverMedia ? coverMedia.thumb || null : null,
    trashed: !!entry.trashed,
    trashedAt: entry.trashedAt || null,
    media: p.media.map((m) => ({ path: m.path, name: m.name, kind: m.kind, duration: m.duration, width: m.width, height: m.height, thumb: m.thumb || null })),
  };
}

async function listProjects() {
  const reg = await readRegistry();
  const out = [];
  for (const e of reg.projects) {
    const p = await readJson(path.join(e.dir, PROJECT_FILE), null);
    if (!p) { out.push({ id: e.id, dir: e.dir, name: path.basename(e.dir), missing: true, trashed: !!e.trashed, updatedAt: 0, duration: 0, settings: null, media: [] }); continue; }
    out.push(summarize(e, p));
  }
  return out;
}

async function entryFor(id) {
  const reg = await readRegistry();
  const e = reg.projects.find((x) => x.id === id);
  if (!e) throw new Error('Projekt nicht gefunden');
  return { reg, e };
}

async function createProject(data) {
  const settings = await getSettings();
  const p = data.project || model.newProject(data);
  const dir = await uniqueDir(data.location || settings.projectsDir, p.name);
  await ensureDir(dir);
  await writeJson(path.join(dir, PROJECT_FILE), p);
  const reg = await readRegistry();
  reg.projects.unshift({ id: p.id, dir });
  await writeRegistry(reg);
  return { project: p, dir };
}

async function openProject(id) {
  const { e } = await entryFor(id);
  const p = await readJson(path.join(e.dir, PROJECT_FILE), null);
  if (!p) throw new Error('Die Projektdatei konnte nicht gelesen werden.');
  return { project: p, dir: e.dir };
}

async function saveProject(p) {
  const { e } = await entryFor(p.id);
  p.updatedAt = Date.now();
  await writeJson(path.join(e.dir, PROJECT_FILE), p);
  return { updatedAt: p.updatedAt };
}

async function renameProject(id, name) {
  const { project } = await openProject(id);
  project.name = String(name).trim() || project.name;
  await saveProject(project);
  return project.name;
}

async function duplicateProject(id) {
  const { project } = await openProject(id);
  const copy = JSON.parse(JSON.stringify(project));
  copy.id = model.uid('p');
  copy.name = project.name + ' (Kopie)';
  copy.createdAt = copy.updatedAt = Date.now();
  const { e } = await entryFor(id);
  return createProject({ project: copy, location: path.dirname(e.dir) });
}

async function setTrashed(id, trashed) {
  const { reg, e } = await entryFor(id);
  e.trashed = trashed;
  e.trashedAt = trashed ? Date.now() : null;
  await writeRegistry(reg);
}

// Removes only the files this app created; the user's media is never touched.
async function deleteProject(id) {
  const reg = await readRegistry();
  const e = reg.projects.find((x) => x.id === id);
  if (!e) return;
  try { await fsp.unlink(path.join(e.dir, PROJECT_FILE)); } catch {}
  try { await fsp.rm(path.join(e.dir, '.schnitt'), { recursive: true, force: true }); } catch {}
  try { await fsp.rmdir(e.dir); } catch {}
  reg.projects = reg.projects.filter((x) => x.id !== id);
  await writeRegistry(reg);
}

async function emptyTrash() {
  const reg = await readRegistry();
  for (const e of reg.projects.filter((x) => x.trashed)) await deleteProject(e.id);
}

async function projectDir(id) {
  const { e } = await entryFor(id);
  return e.dir;
}

module.exports = {
  getSettings, setSettings, listProjects, createProject, openProject, saveProject, renameProject,
  duplicateProject, setTrashed, deleteProject, emptyTrash, projectDir, PROJECT_FILE,
};
