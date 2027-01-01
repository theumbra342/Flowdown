'use strict';
const fs = require('node:fs/promises'),
  path = require('node:path'),
  crypto = require('node:crypto');
const id = (c) =>
  crypto.createHash('sha256').update([c.domain, c.path, c.name, c.secure].join('\0')).digest('hex');
function cookieURL(c) {
  return (c.secure ? 'https://' : 'http://') + c.domain.replace(/^\./, '') + (c.path || '/');
}
class BrowserCookies {
  constructor(session, library, folder, safeStorage) {
    this.session = session;
    this.library = library;
    this.file = path.join(folder, 'browser-session-cookies.bin');
    this.safe = safeStorage;
    this.queue = Promise.resolve();
    this.timer = null;
    this.closed = false;
    this.listener = () => this.schedule();
    session.cookies.on('changed', this.listener);
  }
  async restore() {
    if (!this.library.data.rememberCookies) {
      await this.session.clearStorageData({ storages: ['cookies'] });
      await fs.rm(this.file, { force: true });
      return;
    }
    if (!this.safe.isEncryptionAvailable()) return;
    let cookies;
    try {
      cookies = JSON.parse(this.safe.decryptString(await fs.readFile(this.file)));
    } catch {
      return;
    }
    if (!Array.isArray(cookies)) return;
    for (const c of cookies.slice(0, 10000))
      try {
        if (
          typeof c.domain !== 'string' ||
          typeof c.name !== 'string' ||
          typeof c.value !== 'string' ||
          !['string', 'undefined'].includes(typeof c.path)
        )
          continue;
        await this.session.cookies.set({
          url: cookieURL(c),
          name: c.name,
          value: c.value,
          ...(!c.hostOnly ? { domain: c.domain } : {}),
          path: c.path || '/',
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          sameSite: c.sameSite || 'unspecified',
        });
      } catch {}
  }
  schedule() {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.save().catch(() => {}), 350);
    this.timer.unref?.();
  }
  save() {
    clearTimeout(this.timer);
    this.queue = this.queue
      .catch(() => {})
      .then(async () => {
        await this.session.cookies.flushStore();
        if (!this.library.data.rememberCookies || !this.safe.isEncryptionAvailable()) {
          await fs.rm(this.file, { force: true });
          return;
        }
        const cookies = (await this.session.cookies.get({})).filter((c) => c.session);
        if (!cookies.length) {
          await fs.rm(this.file, { force: true });
          return;
        }
        const bytes = this.safe.encryptString(JSON.stringify(cookies));
        await fs.writeFile(this.file + '.tmp', bytes);
        await fs.rename(this.file + '.tmp', this.file);
      });
    return this.queue;
  }
  async list(search = '') {
    const q = String(search).toLowerCase(),
      all = await this.session.cookies.get({});
    return {
      total: all.length,
      items: all
        .filter((c) => (c.domain + ' ' + c.name).toLowerCase().includes(q))
        .slice(0, 500)
        .map((c) => ({
          id: id(c),
          name: c.name,
          domain: c.domain,
          path: c.path,
          session: c.session,
          secure: c.secure,
          httpOnly: c.httpOnly,
          expirationDate: c.expirationDate,
        })),
    };
  }
  async remove(key) {
    const all = await this.session.cookies.get({}),
      match = all.find((c) => id(c) === key);
    if (!match) throw Error('Çerez artık bulunamıyor.');
    await this.session.cookies.remove(cookieURL(match), match.name);
    await this.save();
  }
  async clear(site) {
    if (site) {
      let hostname;
      try {
        hostname = new URL(site).hostname;
      } catch {
        throw Error('Geçerli bir site seç.');
      }
      for (const c of await this.session.cookies.get({})) {
        const domain = c.domain.replace(/^\./, '');
        if (hostname === domain || hostname.endsWith('.' + domain))
          await this.session.cookies.remove(cookieURL(c), c.name);
      }
    } else await this.session.clearStorageData({ storages: ['cookies'] });
    await this.save();
  }
  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.session.cookies.removeListener('changed', this.listener);
    if (!this.library.data.rememberCookies) await this.clear();
    else await this.save();
  }
}
module.exports = { BrowserCookies, cookieURL, id };
