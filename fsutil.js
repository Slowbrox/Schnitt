'use strict';
// Directory helpers that fail cleanly.
// fs.mkdir({ recursive: true }) can spin forever on Windows when a folder is protected
// (e.g. by Controlled Folder Access / "Überwachter Ordnerzugriff"), so we create one level at a time.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

function friendly(e, dir) {
  if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
    const err = new Error('Kein Schreibzugriff auf „' + dir + '“. Möglicherweise blockiert der Windows-Ordnerschutz (Überwachter Ordnerzugriff) diesen Ordner. Wähle in den Einstellungen einen anderen Speicherort oder erlaube Schnitt in der Windows-Sicherheit.');
    err.code = e.code;
    return err;
  }
  return e;
}

async function ensureDir(dir) {
  dir = path.resolve(dir);
  const parts = [];
  let cur = dir;
  while (!fs.existsSync(cur)) {
    parts.unshift(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const p of parts) {
    try {
      await fsp.mkdir(p);
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      // Controlled Folder Access reports a blocked mkdir as ENOENT although the parent exists.
      if (e.code === 'ENOENT' && fs.existsSync(path.dirname(p))) throw friendly({ code: 'EPERM' }, dir);
      throw friendly(e, dir);
    }
  }
  return dir;
}

const withTimeout = (promise, ms) => Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

// True if files can be created in dir (creating it if needed).
async function canWrite(dir) {
  try {
    await withTimeout((async () => {
      await ensureDir(dir);
      const probe = path.join(dir, '.schnitt-schreibtest-' + process.pid);
      await fsp.writeFile(probe, 'ok');
      await fsp.unlink(probe);
    })(), 4000);
    return true;
  } catch {
    return false;
  }
}

module.exports = { ensureDir, canWrite, friendly };
