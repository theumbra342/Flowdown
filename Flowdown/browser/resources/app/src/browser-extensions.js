'use strict';
const fs = require('node:fs'),
  fsp = fs.promises,
  path = require('node:path'),
  crypto = require('node:crypto'),
  yauzl = require('yauzl');
const MAX = 200 * 1024 * 1024;
function relative(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    name.includes('\\') ||
    name.length > 4096 ||
    name
      .split('/')
      .some(
        (p) =>
          !p ||
          p === '.' ||
          p === '..' ||
          /[\x00-\x1f:*?"<>|]/.test(p) ||
          /[. ]$/.test(p) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  )
    throw Error('Eklentide geçersiz dosya yolu.');
  return name;
}
async function tree(source, target) {
  let count = 0,
    total = 0;
  async function walk(dir, to) {
    await fsp.mkdir(to, { recursive: true });
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      relative(entry.name);
      const a = path.join(dir, entry.name),
        b = path.join(to, entry.name),
        st = await fsp.lstat(a);
      if (st.isSymbolicLink()) throw Error('Eklenti klasöründe sembolik bağlantı kullanılamaz.');
      if (++count > 10000) throw Error('Eklenti en fazla 10.000 dosya içerebilir.');
      if (st.isDirectory()) await walk(a, b);
      else if (st.isFile()) {
        total += st.size;
        if (total > MAX) throw Error('Eklenti en fazla 200 MB olabilir.');
        await fsp.copyFile(a, b);
      } else throw Error('Normal bir eklenti klasörü seç.');
    }
  }
  await walk(source, target);
}
async function unzip(source, target) {
  await new Promise((resolve, reject) => {
    yauzl.open(source, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(Error('ZIP açılamadı.'));
      let total = 0,
        count = 0,
        settled = false;
      const names = new Set();
      function fail(error) {
        if (settled) return;
        settled = true;
        zip.close();
        reject(error);
      }
      zip.on('error', fail);
      zip.on('end', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      zip.on('entry', (entry) => {
        try {
          const name = entry.fileName.replace(/\/$/, ''),
            rel = relative(name),
            key = rel.toLowerCase();
          if (names.has(key)) throw Error('ZIP içinde tekrarlı dosya yolu.');
          names.add(key);
          if (((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000)
            throw Error('ZIP sembolik bağlantı içeriyor.');
          total += entry.uncompressedSize;
          if (++count > 10000 || total > MAX) throw Error('Eklenti boyut sınırı aşıldı.');
          const file = path.join(target, ...rel.split('/'));
          if (entry.fileName.endsWith('/')) {
            fsp.mkdir(file, { recursive: true }).then(() => zip.readEntry(), fail);
            return;
          }
          zip.openReadStream(entry, (error, input) => {
            if (error) return fail(error);
            fsp.mkdir(path.dirname(file), { recursive: true }).then(() => {
              const output = fs.createWriteStream(file, { flags: 'wx' });
              input.on('error', fail);
              output.on('error', fail);
              output.on('close', () => {
                if (!settled) zip.readEntry();
              });
              input.pipe(output);
            }, fail);
          });
        } catch (error) {
          fail(error);
        }
      });
      zip.readEntry();
    });
  });
}
class BrowserExtensions {
  constructor(session, library, root) {
    this.api = session.extensions || session;
    this.library = library;
    this.root = path.join(root, 'browser-extensions');
    this.pending = null;
    this.loaded = new Map();
    this.busy = false;
  }
  folder(key) {
    if (!/^[a-f0-9]{32}$/.test(key)) throw Error('Geçersiz eklenti.');
    return path.join(this.root, key);
  }
  async prepare(source, expectedId = '') {
    if (this.busy) throw Error('Eklenti işlemi sürüyor.');
    this.busy = true;
    try {
      await this.discard();
      await fsp.mkdir(this.root, { recursive: true });
      const key = crypto.randomBytes(16).toString('hex'),
        stage = this.folder(key);
      let crx = null,
        zipTemp = null;
      try {
        const st = await fsp.lstat(source);
        if (st.isSymbolicLink()) throw Error('Normal bir klasör veya ZIP seç.');
        if (st.isDirectory()) {
          const real = await fsp.realpath(source);
          if (stage.toLowerCase().startsWith(real.toLowerCase() + path.sep))
            throw Error('Eklentinin kaynak klasörü uygulama profilini içeremez.');
          await tree(source, stage);
        } else if (st.isFile() && path.extname(source).toLowerCase() === '.zip') {
          await fsp.mkdir(stage);
          await unzip(source, stage);
        } else if (st.isFile() && path.extname(source).toLowerCase() === '.crx') {
          if (st.size > MAX) throw Error('Eklenti çok büyük.');
          crx = require('./extension-package').verifyCRX(await fsp.readFile(source), expectedId);
          zipTemp = path.join(this.root, key + '-package.zip');
          await fsp.writeFile(zipTemp, crx.zip, { flag: 'wx' });
          await fsp.mkdir(stage);
          try {
            await unzip(zipTemp, stage);
          } finally {
            await fsp.rm(zipTemp, { force: true });
            zipTemp = null;
          }
        } else throw Error('Eklenti klasörü, ZIP veya imzalı CRX3 dosyası seç.');
        let location = stage;
        if (!fs.existsSync(path.join(location, 'manifest.json'))) {
          const dirs = await fsp.readdir(stage, { withFileTypes: true });
          if (dirs.length === 1 && dirs[0].isDirectory()) location = path.join(stage, dirs[0].name);
        }
        if ((await fsp.stat(path.join(location, 'manifest.json'))).size > 1048576)
          throw Error('Manifest çok büyük.');
        const raw = await fsp.readFile(path.join(location, 'manifest.json'), 'utf8');
        if (Buffer.byteLength(raw) > 1048576) throw Error('Manifest çok büyük.');
        const manifest = JSON.parse(raw);
        if (crx) {
          manifest.key = crx.publicKey;
          await fsp.writeFile(
            path.join(location, 'manifest.json'),
            JSON.stringify(manifest, null, 2),
          );
        }
        if (manifest.app) throw Error('Chrome uygulamaları yüklenemez; bir tarayıcı uzantısı seç.');
        if (
          ![2, 3].includes(manifest.manifest_version) ||
          typeof manifest.name !== 'string' ||
          !manifest.name ||
          typeof manifest.version !== 'string'
        )
          throw Error('Geçerli bir eklenti manifesti bulunamadı.');
        let displayName = manifest.name;
        const translated = manifest.name.match(/^__MSG_(.+)__$/i);
        if (translated && /^[a-z0-9_-]{1,30}$/i.test(manifest.default_locale || '')) {
          try {
            const messages = JSON.parse(
              await fsp.readFile(
                path.join(location, '_locales', manifest.default_locale, 'messages.json'),
                'utf8',
              ),
            );
            const name = Object.keys(messages).find(
              (k) => k.toLowerCase() === translated[1].toLowerCase(),
            );
            if (typeof messages[name]?.message === 'string') displayName = messages[name].message;
          } catch {}
        }
        const permissions = [
          ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
          ...(Array.isArray(manifest.host_permissions) ? manifest.host_permissions : []),
        ].filter((x) => typeof x === 'string');
        if (manifest.content_scripts)
          for (const script of manifest.content_scripts)
            permissions.push(
              ...(Array.isArray(script.matches)
                ? script.matches.filter((x) => typeof x === 'string')
                : []),
            );
        const popup =
          manifest.action?.default_popup || manifest.browser_action?.default_popup || '';
        if (popup) relative(popup);
        this.pending = {
          key,
          stage,
          subdir: path.relative(stage, location),
          name: displayName.slice(0, 200),
          source: expectedId ? 'store' : crx ? 'crx' : 'local',
          storeId: crx?.id || '',
          manifestVersion: manifest.manifest_version,
          version: manifest.version.slice(0, 100),
          permissions: [...new Set(permissions)].slice(0, 100),
          popup,
        };
        return this.preview();
      } catch (error) {
        if (zipTemp) await fsp.rm(zipTemp, { force: true });
        await fsp.rm(stage, { recursive: true, force: true, maxRetries: 3 });
        throw Error('Eklenti hazırlanamadı: ' + error.message);
      }
    } finally {
      this.busy = false;
    }
  }
  async prepareStore(input) {
    if (this.busy) throw Error('Eklenti işlemi sürüyor.');
    const { extensionId, fetchPackage } = require('./extension-package'),
      id = extensionId(input);
    this.busy = true;
    let temporary;
    try {
      await fsp.mkdir(this.root, { recursive: true });
      temporary = await fsp.mkdtemp(path.join(this.root, 'download-'));
      const data = await fetchPackage(id);
      const file = path.join(temporary, 'extension.crx');
      await fsp.writeFile(file, data);
      this.busy = false;
      return await this.prepare(file, id);
    } finally {
      this.busy = false;
      if (temporary) await fsp.rm(temporary, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  preview() {
    if (!this.pending) return null;
    const { key, name, version, permissions, source, storeId, manifestVersion } = this.pending;
    return {
      key,
      name,
      version,
      permissions,
      source,
      storeId,
      manifestVersion,
      warnings: [
        'Bu tarayıcı Chrome uzantı API’lerinin bir bölümünü destekler; bazı uzantılar kısmen çalışabilir veya çalışmayabilir.',
      ],
    };
  }
  async discard() {
    if (this.pending) {
      await fsp.rm(this.pending.stage, { recursive: true, force: true, maxRetries: 3 });
      this.pending = null;
    }
  }
  async confirm(key) {
    if (!this.pending || this.pending.key !== key)
      throw Error('Kurulum isteği artık geçerli değil.');
    const entry = { ...this.pending, enabled: true };
    delete entry.stage;
    let extension;
    try {
      if (
        entry.storeId &&
        this.library.data.extensions.some(
          (e) => e.storeId === entry.storeId || e.id === entry.storeId,
        )
      )
        throw Error('Bu uzantı zaten yüklü. Değiştirmek için önce mevcut uzantıyı kaldır.');
      extension = await this.api.loadExtension(path.join(this.folder(key), entry.subdir), {
        allowFileAccess: false,
      });
      if (entry.storeId && extension.id !== entry.storeId) {
        this.api.removeExtension(extension.id);
        throw Error('Eklenti kimliği korunamadı.');
      }
    } catch (error) {
      await this.discard();
      throw Error('Eklenti bu tarayıcıda yüklenemedi: ' + error.message);
    }
    entry.id = extension.id;
    entry.name = extension.name || entry.name;
    this.loaded.set(key, extension);
    this.library.data.extensions.push(entry);
    this.pending = null;
    this.library.changed();
    return entry.id;
  }
  async restore() {
    for (const entry of this.library.data.extensions) {
      if (entry.enabled === false) continue;
      try {
        if (
          typeof entry.subdir !== 'string' ||
          (entry.subdir && relative(entry.subdir.replaceAll('\\', '/'))) !==
            entry.subdir.replaceAll('\\', '/')
        )
          throw Error('Geçersiz eklenti konumu.');
        const extension = await this.api.loadExtension(
          path.join(this.folder(entry.key), entry.subdir),
          { allowFileAccess: false },
        );
        entry.id = extension.id;
        entry.error = '';
        this.loaded.set(entry.key, extension);
      } catch (error) {
        entry.error = error.message;
      }
    }
  }
  async toggle(key, enabled) {
    const entry = this.library.data.extensions.find((e) => e.key === key);
    if (!entry) throw Error('Eklenti bulunamadı.');
    if (enabled) {
      try {
        const e = await this.api.loadExtension(path.join(this.folder(key), entry.subdir), {
          allowFileAccess: false,
        });
        entry.id = e.id;
        this.loaded.set(key, e);
        entry.error = '';
        entry.enabled = true;
      } catch (error) {
        entry.error = error.message;
        throw Error('Eklenti açılamadı: ' + error.message);
      }
    } else {
      const loaded = this.loaded.get(key);
      if (loaded) this.api.removeExtension(loaded.id);
      this.loaded.delete(key);
      entry.enabled = false;
    }
    this.library.changed();
  }
  async remove(key) {
    const entry = this.library.data.extensions.find((e) => e.key === key);
    if (!entry) return;
    const loaded = this.loaded.get(key);
    if (loaded) this.api.removeExtension(loaded.id);
    this.loaded.delete(key);
    await fsp.rm(this.folder(key), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    this.library.data.extensions = this.library.data.extensions.filter((e) => e.key !== key);
    this.library.changed();
  }
  popup(key) {
    const entry = this.library.data.extensions.find((e) => e.key === key);
    if (!entry || !entry.enabled || !entry.popup || !this.loaded.has(key))
      throw Error('Bu eklentinin açılabilir bir menüsü yok.');
    return 'chrome-extension://' + entry.id + '/' + relative(entry.popup);
  }
}
module.exports = { BrowserExtensions, relative, tree, unzip };
