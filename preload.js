'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);

contextBridge.exposeInMainWorld('schnitt', {
  appInfo: invoke('app:info'),
  closeAck: invoke('app:closeAck'),
  closeReady: invoke('app:closeReady'),
  cancelClose: invoke('app:cancelClose'),
  setOverlay: invoke('window:overlay'),
  clearCache: invoke('cache:clear'),
  capture: invoke('capture'),

  getSettings: invoke('settings:get'),
  setSettings: invoke('settings:set'),

  listProjects: invoke('projects:list'),
  createProject: invoke('projects:create'),
  openProject: invoke('projects:open'),
  saveProject: invoke('projects:save'),
  renameProject: invoke('projects:rename'),
  duplicateProject: invoke('projects:duplicate'),
  trashProject: invoke('projects:trash'),
  restoreProject: invoke('projects:restore'),
  deleteProject: invoke('projects:delete'),
  emptyTrash: invoke('projects:emptyTrash'),
  revealProject: invoke('projects:reveal'),
  createDemo: invoke('projects:createDemo'),

  pickMedia: invoke('media:pick'),
  pickFolder: invoke('dialog:folder'),
  reveal: invoke('shell:reveal'),
  openPath: invoke('shell:open'),
  copyText: invoke('clipboard:text'),
  exists: invoke('fs:exists'),
  pathInfo: invoke('path:info'),
  importMedia: invoke('media:import'),
  peaks: invoke('media:peaks'),
  thumb: invoke('media:thumb'),
  proxy: invoke('media:proxy'),
  saveSticker: invoke('sticker:save'),
  copySticker: invoke('sticker:copy'),
  listMyStickers: invoke('mysticker:list'),
  addMySticker: invoke('mysticker:add'),
  renameMySticker: invoke('mysticker:rename'),
  removeMySticker: invoke('mysticker:remove'),
  frameAt: invoke('media:frame'),
  imageData: invoke('file:imageData'),

  exportStart: invoke('export:start'),
  exportCancel: invoke('export:cancel'),
  exportRunning: invoke('export:running'),

  enhanceStart: invoke('enhance:start'),
  enhanceCancel: invoke('enhance:cancel'),
  enhanceRunning: invoke('enhance:running'),

  subtitleStatus: invoke('subtitles:status'),
  subtitleStart: invoke('subtitles:start'),
  subtitleCancel: invoke('subtitles:cancel'),
  marketingScan: invoke('marketing:scan'),
  marketingCancel: invoke('marketing:cancel'),

  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  on: (channel, cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
});
