'use strict';
const { session, dialog } = require('electron'),
  crypto = require('node:crypto'),
  fs = require('node:fs/promises'),
  os = require('node:os'),
  path = require('node:path');
const { BrowserLibrary } = require('./browser-library'),
  { BrowserPermissions } = require('./browser-permissions'),
  { BrowserCookies } = require('./browser-cookies');
function createPrivateTab(tab, preload, getWin, changed) {
  const ses = session.fromPartition('akis-private-' + crypto.randomUUID(), { cache: true });
  require('./media-preloads').installMediaPreloads(ses, path.dirname(preload), preload);
  const library = new BrowserLibrary({}),
    permissions = new BrowserPermissions(library, {
      tabs: () => [tab],
      changed,
      prompt: async (request) => {
        const answer = await dialog.showMessageBox(getWin(), {
          type: 'question',
          title: 'Gizli sekme · Site izni',
          message: request.site + ' · ' + request.labels.join(', '),
          buttons: ['İzin ver', 'Engelle'],
          defaultId: 1,
          cancelId: 1,
        });
        return { allow: answer.response === 0, remember: false };
      },
    });
  permissions.install(ses);
  const cookies = Object.create(BrowserCookies.prototype);
  cookies.session = ses;
  cookies.save = async () => {};
  let analysisDir = null,
    directoryPromise = null;
  async function directory() {
    if (!directoryPromise)
      directoryPromise = fs
        .mkdtemp(path.join(os.tmpdir(), 'akisindir-private-tab-'))
        .then((value) => (analysisDir = value));
    return directoryPromise;
  }
  async function clear() {
    if (directoryPromise) await directoryPromise;
    await ses.clearStorageData();
    await ses.clearCache();
    await ses.clearAuthCache();
    if (analysisDir) {
      const target = analysisDir;
      if (
        path.dirname(target) !== os.tmpdir() ||
        !path.basename(target).startsWith('akisindir-private-tab-')
      )
        throw Error('Geçersiz geçici klasör.');
      await fs.rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      analysisDir = null;
      directoryPromise = null;
    }
  }
  return { session: ses, library, permissions, cookies, clear, directory };
}
module.exports = { createPrivateTab };
