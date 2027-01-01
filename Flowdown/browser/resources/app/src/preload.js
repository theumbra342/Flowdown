'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('akis', {
  onLanguage: (callback) => ipcRenderer.on('flowdown:language', (_event, locale, messages) => callback(locale, messages)),
  command: (name, data) => ipcRenderer.invoke('akis:command', name, data),
  onFind: (callback) => ipcRenderer.on('akis:find-focus', () => callback()),
  onMedia: (callback) => ipcRenderer.on('akis:media-open', (_event, data) => callback(data)),
  onState: (callback) => ipcRenderer.on('akis:state', (_event, state) => callback(state)),
  onBrowser: (callback) => ipcRenderer.on('akis:browser', () => callback()),
});
