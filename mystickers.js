'use strict';
// "Meine Sticker": the user's own image stickers. They live in the app data folder (%APPDATA%\Schnitt\
// Meine Sticker) so they are available in every project; a project gets its own copy when one is used.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { app } = require('electron');
const { ensureDir, friendly } = require('./fsutil');
const model = require('../shared/model');

const dir = () => path.join(app.getPath('userData'), 'Meine Sticker');
const indexFile = () => path.join(dir(), 'index.json');

async function read() {
  try {
    const j = JSON.parse(await fsp.readFile(indexFile(), 'utf8'));
    return Array.isArray(j.items) ? j.items : [];
  } catch { return []; }
}
async function write(items) {
  await ensureDir(dir());
  const tmp = indexFile() + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify({ items }, null, 1), 'utf8');
  await fsp.rename(tmp, indexFile());
}
const withPath = (e) => ({ ...e, path: path.join(dir(), e.file) });
const cleanName = (n) => String(n || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60) || 'Sticker';

// Newest first; entries whose file was deleted by hand are skipped.
async function list() {
  return (await read()).filter((e) => fs.existsSync(path.join(dir(), e.file))).map(withPath);
}

async function add({ name, png }) {
  await ensureDir(dir());
  const id = model.uid('s');
  const file = id + '.png';
  try { await fsp.writeFile(path.join(dir(), file), Buffer.from(png, 'base64')); } catch (e) { throw friendly(e, dir()); }
  const e = { id, name: cleanName(name), file, createdAt: Date.now() };
  await write([e, ...(await read())]);
  return withPath(e);
}

async function rename(id, name) {
  const items = await read();
  await write(items.map((e) => (e.id === id ? { ...e, name: cleanName(name) } : e)));
}

// Projects that use the sticker keep their own copy, so removing it here breaks nothing.
async function remove(id) {
  const items = await read();
  const e = items.find((x) => x.id === id);
  if (!e) return;
  await write(items.filter((x) => x.id !== id));
  await fsp.unlink(path.join(dir(), path.basename(e.file))).catch(() => {});
}

module.exports = { list, add, rename, remove };
