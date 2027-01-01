'use strict';
const net = require('node:net'),
  fs = require('node:fs'),
  fsp = fs.promises,
  path = require('node:path'),
  os = require('node:os'),
  crypto = require('node:crypto');
const MAGIC = 0x59503130,
  MAX_SIZE = 1099511627776,
  MAX_ENTRIES = 10000;
function part(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    Buffer.byteLength(name) > 220 ||
    name === '.' ||
    name === '..' ||
    /[\\/:*?"<>|\x00-\x1f]/.test(name) ||
    /[. ]$/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(name)
  )
    throw Error('Geçersiz dosya veya klasör adı.');
  return name;
}
function relative(name) {
  if (!name || name.length > 4096 || name.includes('\\')) throw Error('Geçersiz göreli yol.');
  const parts = name.split('/');
  if (parts.length > 64) throw Error('Klasör çok derin.');
  parts.forEach(part);
  return parts.join('/');
}
function i32(n) {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
}
function i64(n) {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(BigInt(n));
  return b;
}
function text(s) {
  const b = Buffer.from(s);
  if (b.length > 8192) throw Error('Metin çok uzun.');
  return Buffer.concat([i32(b.length), b]);
}
async function write(socket, b) {
  if (socket.destroyed) throw Error('Bağlantı kapandı.');
  await new Promise((resolve, reject) => socket.write(b, (e) => (e ? reject(e) : resolve())));
}
class Reader {
  constructor(socket) {
    this.iterator = socket[Symbol.asyncIterator]();
    this.pending = Buffer.alloc(0);
  }
  async exact(n) {
    const out = Buffer.alloc(n);
    let at = 0;
    while (at < n) {
      if (!this.pending.length) {
        const next = await this.iterator.next();
        if (next.done) throw Error('Aktarım yarıda kesildi.');
        this.pending = next.value;
      }
      const amount = Math.min(n - at, this.pending.length);
      this.pending.copy(out, at, 0, amount);
      this.pending = this.pending.subarray(amount);
      at += amount;
    }
    return out;
  }
  async int() {
    return (await this.exact(4)).readInt32BE();
  }
  async long() {
    const n = (await this.exact(8)).readBigInt64BE();
    if (n > BigInt(MAX_SIZE) || n < 0n) throw Error('Geçersiz dosya boyutu.');
    return Number(n);
  }
  async text() {
    const n = await this.int();
    if (n < 0 || n > 8192) throw Error('Geçersiz metin.');
    return (await this.exact(n)).toString('utf8');
  }
  async byte() {
    return (await this.exact(1))[0];
  }
}
async function snapshot(source) {
  const stat = await fsp.lstat(source);
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
    throw Error('Normal dosya veya klasör seç.');
  const root = await fsp.realpath(source),
    entries = [];
  let size = 0;
  const walk = async (dir, prefix = '') => {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink() || ['.yakin-resume', '.yakin-chunks'].includes(e.name)) continue;
      const rel = relative(prefix + e.name),
        full = path.join(dir, e.name);
      if (entries.length >= MAX_ENTRIES) throw Error('Klasör en fazla 10.000 öğe içerebilir.');
      if (e.isDirectory()) {
        entries.push({ kind: 1, relative: rel, path: full, size: 0 });
        await walk(full, rel + '/');
      } else if (e.isFile()) {
        const st = await fsp.stat(full);
        size += st.size;
        if (size > MAX_SIZE) throw Error('Klasör boyutu sınırı aşıldı.');
        entries.push({ kind: 0, relative: rel, path: full, size: st.size });
      }
    }
  };
  part(path.basename(root));
  if (stat.isDirectory()) await walk(root);
  else {
    size = stat.size;
    if (size > MAX_SIZE) throw Error('Dosya çok büyük.');
  }
  return {
    id: crypto.randomUUID().replaceAll('-', ''),
    path: root,
    name: path.basename(root),
    kind: stat.isDirectory() ? 'folder' : 'file',
    size,
    entries,
  };
}
function addresses() {
  try {
    return [
      ...new Set(
        Object.values(os.networkInterfaces())
          .flat()
          .filter((i) => i.family === 'IPv4' && !i.internal)
          .map((i) => i.address),
      ),
    ];
  } catch {
    return [];
  }
}
class LocalShare {
  constructor(folder, onChange = () => {}, label = 'CloseShare') {
    this.label = label;
    this.folder = folder;
    this.changed = onChange;
    this.server = null;
    this.code = '';
    this.items = [];
    this.transfers = [];
    this.connections = new Set();
    this.attempts = new Map();
    this.port = 47821;
    this.error = '';
    this.resume = new (require('./share-resume').ResumeShare)(this);
    this.chunkShare = new (require('./share-chunks').ResumeShare)(this, module.exports);
  }
  state() {
    const ips = addresses();
    return {
      connections: this.connections.size,
      name: this.label,
      resumeVersion: 2,
      pairings: this.server
        ? ips.map((host) => ({
            host,
            uri: require('./share-pairing').encode({ host, port: this.port, code: this.code }),
          }))
        : [],
      running: !!this.server,
      port: this.port,
      code: this.server ? this.code : '',
      addresses: ips,
      folder: this.folder,
      error: this.error,
      items: this.items.map(({ entries, path, ...i }) => ({ ...i, count: entries.length })),
      transfers: this.transfers.slice(-100).map(({ socket, resumeToken, ...t }) => t),
    };
  }
  async add(paths) {
    let added = 0;
    for (const p of paths) {
      if (this.items.some((i) => i.path === path.resolve(p))) continue;
      if (this.items.length >= 200) throw Error('En fazla 200 paylaşım öğesi.');
      const item = await snapshot(p);
      if (!this.items.some((i) => i.path === item.path)) {
        this.items.push(item);
        added++;
      }
    }
    this.changed();
    return added;
  }
  remove(id) {
    this.items = this.items.filter((i) => i.id !== id);
    this.changed();
  }
  clear() {
    this.items = [];
    this.changed();
  }
  async start(port = 47821, host = '0.0.0.0') {
    if (this.server) return;
    await fsp.mkdir(this.folder, { recursive: true });
    this.code = String(crypto.randomInt(100000000)).padStart(8, '0');
    this.attempts.clear();
    this.error = '';
    const server = net.createServer((s) => {
      s.on('error', () => {});
      if (this.connections.size >= 4) {
        s.destroy();
        return;
      }
      this.connections.add(s);
      this.changed();
      s.setTimeout(300000, () => s.destroy(Error('Bağlantı zaman aşımı.')));
      this.serve(s)
        .catch((e) => {
          this.error = e.message;
          this.changed();
          s.destroy();
        })
        .finally(() => {
          this.connections.delete(s);
          this.changed();
          s.end(() => s.destroy());
        });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    server.on('error', (e) => {
      this.error = e.message;
      this.changed();
    });
    this.server = server;
    this.port = server.address().port;
    this.changed();
  }
  async stop() {
    const server = this.server;
    this.server = null;
    this.code = '';
    for (const t of this.transfers)
      if (t.status === 'running') {
        if (t.resumable) t.status = 'paused';
        else t.cancelled = true;
      }
    for (const s of this.connections) s.destroy();
    if (server) await new Promise((r) => server.close(r));
    this.changed();
  }
  pauseTransfer(id) {
    if (this.transfers.some((t) => t.id === id && t.chunked)) this.chunkShare.pause(id);
    else this.resume.pause(id);
  }
  pause(id) {
    this.pauseTransfer(id);
  }
  resumeTransfer(id) {
    if (this.transfers.some((t) => t.id === id && t.chunked)) this.chunkShare.resume(id);
    else this.resume.continue(id);
  }
  cancel(id) {
    if (this.transfers.some((t) => t.id === id && t.chunked)) {
      this.chunkShare.cancel(id).catch((e) => {
        this.error = e.message;
        this.changed();
      });
      return;
    }
    const t = this.transfers.find((t) => t.id === id);
    if (t?.resumable) {
      this.resume.cancel(t).catch((e) => {
        this.error = e.message;
        this.changed();
      });
      return;
    }
    if (t?.status === 'running') {
      t.cancelled = true;
      t.socket.destroy();
    }
  }
  allowed(ip, code) {
    const now = Date.now(),
      a = (this.attempts.get(ip) || []).filter((t) => now - t < 60000);
    if (a.length >= 10) return false;
    const supplied = Buffer.from(code),
      expected = Buffer.from(this.code);
    const ok = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
    if (!ok) a.push(now);
    if (this.attempts.size > 1024) this.attempts.clear();
    this.attempts.set(ip, a);
    return ok;
  }
  async safeFile(file, root) {
    const real = await fsp.realpath(file);
    if (real !== file || (root && real !== root && !real.startsWith(root + path.sep)))
      throw Error('Paylaşılan dosyanın konumu değişmiş.');
    const h = await fsp.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = await h.stat();
    if (!stat.isFile()) {
      await h.close();
      throw Error('Normal dosya değil.');
    }
    return { h, size: stat.size };
  }
  async sendFile(socket, file, root, size, job) {
    const { h, size: actual } = await this.safeFile(file, root);
    try {
      if (actual !== size) throw Error('Dosya değişmiş; paylaşım listesine yeniden ekle.');
      const hash = crypto.createHash('sha256'),
        buffer = Buffer.alloc(262144);
      let at = 0;
      while (at < size) {
        const { bytesRead: n } = await h.read(buffer, 0, Math.min(buffer.length, size - at), at);
        if (!n) throw Error('Kaynak dosya kısaldı.');
        const b = buffer.subarray(0, n);
        hash.update(b);
        await write(socket, b);
        at += n;
        job.done += n;
        this.progress(job);
      }
      await write(socket, hash.digest());
    } finally {
      await h.close();
    }
  }
  progress(job) {
    if (!job.last || Date.now() - job.last > 200) {
      job.last = Date.now();
      this.changed();
    }
  }
  async space(size) {
    const st = await fsp.statfs(this.folder);
    if (st.bavail * st.bsize < size) throw Error('Gelen dosyalar için boş alan yetersiz.');
  }
  async receiveFile(reader, target, size, job) {
    await this.space(size);
    const h = await fsp.open(target, 'wx');
    const hash = crypto.createHash('sha256');
    try {
      let remaining = size;
      while (remaining) {
        const b = await reader.exact(Math.min(262144, remaining));
        hash.update(b);
        let at = 0;
        while (at < b.length) {
          const r = await h.write(b, at, b.length - at);
          at += r.bytesWritten;
        }
        remaining -= b.length;
        job.done += b.length;
        this.progress(job);
      }
      if (!crypto.timingSafeEqual(await reader.exact(32), hash.digest()))
        throw Error('SHA-256 doğrulaması başarısız.');
      await h.sync();
    } finally {
      await h.close();
    }
  }
  async publish(temp, name, isFolder) {
    for (let n = 0; n < 10000; n++) {
      const ext = isFolder ? '' : path.extname(name),
        base = ext ? name.slice(0, -ext.length) : name,
        target = path.join(this.folder, n ? base + ' (' + n + ')' + ext : name);
      try {
        if (isFolder) {
          await fsp.mkdir(target);
          try {
            for (const child of await fsp.readdir(temp))
              await fsp.rename(path.join(temp, child), path.join(target, child));
            await fsp.rmdir(temp);
          } catch (e) {
            await fsp.rm(target, { recursive: true, force: true });
            throw e;
          }
        } else {
          await fsp.copyFile(temp, target, fs.constants.COPYFILE_EXCL);
          await fsp.unlink(temp);
        }
        return target;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    throw Error('Uygun dosya adı bulunamadı.');
  }
  async serve(socket) {
    const reader = new Reader(socket);
    let job, temp;
    try {
      if ((await reader.int()) !== MAGIC) throw Error('Geçersiz protokol.');
      const ok = this.allowed(socket.remoteAddress, await reader.text());
      await write(socket, Buffer.from([ok ? 1 : 0]));
      if (!ok) return;
      const op = await reader.byte();
      if (op === 7) {
        await write(
          socket,
          text(
            JSON.stringify({
              protocol: 2,
              resume: true,
              chunkSize: 262144,
              name: this.label,
              chunkResumeVersion: 1,
              chunkResumeBase: 33,
            }),
          ),
        );
        return;
      }
      if (op >= 40 && op <= 46) return await this.chunkShare.handle(socket, reader, op - 33);
      if (op >= 7) return await this.resume.serve(socket, reader, op);
      if (op === 1 || op === 4) {
        const list = op === 1 ? this.items.filter((i) => i.kind === 'file') : this.items;
        await write(socket, i32(list.length));
        for (const i of list) {
          await write(socket, text(i.id));
          await write(socket, text(i.name));
          await write(socket, i64(i.size));
          if (op === 4) {
            await write(socket, Buffer.from([i.kind === 'folder' ? 1 : 0]));
            await write(socket, i32(i.entries.length));
          }
        }
        return;
      }
      job = {
        id: crypto.randomUUID(),
        socket,
        direction: op === 2 || op === 5 ? 'send' : 'receive',
        name: 'Hazırlanıyor',
        done: 0,
        total: 0,
        status: 'running',
      };
      this.transfers = this.transfers
        .filter((t) => ['running', 'paused', 'waiting'].includes(t.status))
        .concat(
          this.transfers
            .filter((t) => !['running', 'paused', 'waiting'].includes(t.status))
            .slice(-99),
        );
      this.transfers.push(job);
      this.changed();
      if (op === 2 || op === 5) {
        const id = await reader.text(),
          item = this.items.find((i) => i.id === id);
        if (!item || item.kind !== (op === 2 ? 'file' : 'folder')) {
          await write(socket, op === 2 ? i64(-1) : i32(-1));
          throw Error('Paylaşım listesinde bulunamadı.');
        }
        job.name = item.name;
        job.total = item.size;
        this.changed();
        if (op === 2) {
          await write(socket, i64(item.size));
          await this.sendFile(socket, item.path, null, item.size, job);
        } else {
          const fresh = await snapshot(item.path);
          job.total = fresh.size;
          await write(socket, i32(fresh.entries.length));
          await write(socket, text(fresh.name));
          await write(socket, i64(fresh.size));
          for (const e of fresh.entries) {
            await write(socket, Buffer.from([e.kind]));
            await write(socket, text(e.relative));
            if (!e.kind) {
              await write(socket, i64(e.size));
              await this.sendFile(socket, e.path, fresh.path, e.size, job);
            }
          }
          if ((await reader.byte()) !== 1) throw Error('Alıcı klasörü doğrulamadı.');
        }
      } else if (op === 3) {
        const name = part(await reader.text()),
          size = await reader.long();
        job.name = name;
        job.total = size;
        temp = path.join(this.folder, '.yakin-' + crypto.randomUUID() + '.part');
        await this.receiveFile(reader, temp, size, job);
        if (socket.destroyed) throw Error('İptal edildi.');
        job.path = await this.publish(temp, name, false);
        temp = null;
        await write(socket, Buffer.from([1]));
      } else if (op === 6) {
        const name = part(await reader.text()),
          count = await reader.int(),
          total = await reader.long();
        if (count < 0 || count > MAX_ENTRIES) throw Error('Klasör öğe sınırı aşıldı.');
        await this.space(total);
        job.name = name;
        job.total = total;
        temp = await fsp.mkdtemp(path.join(this.folder, '.yakin-folder-'));
        const seen = new Set();
        let sum = 0;
        for (let n = 0; n < count; n++) {
          const kind = await reader.byte(),
            rel = relative(await reader.text()),
            key = rel.toLowerCase();
          if (seen.has(key) || ![0, 1].includes(kind))
            throw Error('Tekrarlı veya geçersiz klasör öğesi.');
          seen.add(key);
          const target = path.join(temp, ...rel.split('/'));
          if (kind) await fsp.mkdir(target, { recursive: true });
          else {
            const size = await reader.long();
            sum += size;
            if (sum > total) throw Error('Klasör boyutu uyuşmuyor.');
            await fsp.mkdir(path.dirname(target), { recursive: true });
            await this.receiveFile(reader, target, size, job);
          }
        }
        if (sum !== total) throw Error('Klasör boyutu uyuşmuyor.');
        if (socket.destroyed) throw Error('İptal edildi.');
        job.path = await this.publish(temp, name, true);
        temp = null;
        await write(socket, Buffer.from([1]));
      } else throw Error('Desteklenmeyen işlem.');
      job.status = 'complete';
      this.changed();
    } catch (e) {
      if (job) {
        job.status = job.cancelled ? 'cancelled' : 'failed';
        job.error = e.message;
        this.changed();
      }
      throw e;
    } finally {
      if (temp) await fsp.rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  }
}
module.exports = { LocalShare, Reader, write, text, i32, i64, MAGIC, part, relative, snapshot };
