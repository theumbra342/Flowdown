'use strict';

// The window that launches each browser passes the path to its own edition's preferences.
// Only the language code and the built-in catalogue reach the isolated UI.
const fs = require('node:fs');
const path = require('node:path');
const english = require('./ui-strings.json');
const windows = new Set();
const sessions = new Set();
let prefFile;
let language = 'en';

function readLanguage() {
  try {
    return JSON.parse(fs.readFileSync(prefFile, 'utf8')).language === 'tr' ? 'tr' : 'en';
  } catch (error) {
    return error.code === 'ENOENT' ? 'en' : language;
  }
}

function text(label) {
  if (language !== 'en' || typeof label !== 'string') return label;
  return Object.hasOwn(english, label) ? english[label] : label;
}

function menu(items) {
  if (!Array.isArray(items) || language === 'tr') return items;
  return items.map((item) => {
    const copy = { ...item };
    if (item.label) copy.label = text(item.label);
    if (Array.isArray(item.submenu)) copy.submenu = menu(item.submenu);
    return copy;
  });
}

function update(win) {
  if (win.isDestroyed()) return;
  win.webContents.send('flowdown:language', language, english);
}

function adjust(session) {
  const languages = language === 'tr' ? 'tr-TR,tr,en' : 'en-US,en';
  session.setUserAgent(session.getUserAgent(), languages);
}

function change() {
  const next = readLanguage();
  if (next === language) return;
  language = next;
  for (const session of sessions) adjust(session);
  for (const win of windows) update(win);
}

function start(app, stateDir) {
  prefFile = path.join(process.env.FLOWDOWN_UI_STATE || stateDir, 'settings.json');
  language = readLanguage();
  app.commandLine.appendSwitch('lang', language === 'tr' ? 'tr-TR' : 'en-US');
  fs.watchFile(prefFile, { interval: 700, persistent: false }, change);
  app.once('will-quit', () => fs.unwatchFile(prefFile, change));
}

function connect(win) {
  if (!windows.has(win)) {
    windows.add(win);
    win.once('closed', () => windows.delete(win));
  }
  update(win);
}

function attachSession(session) {
  sessions.add(session);
  adjust(session);
}

function buildMenu(Menu, items) {
  return Menu.buildFromTemplate(menu(items));
}

module.exports = { start, connect, attachSession, text, menu, buildMenu };
