'use strict';
// YP10 extension v1: bounded, SHA-256 verified chunks; operations 1..6 stay unchanged.
const fs = require('node:fs/promises'),
  path = require('node:path'),
  crypto = require('node:crypto');
const CHUNK = 1048576,
  TTL = 7 * 86400000;
const digest = (b) => crypto.createHash('sha256').update(b).digest();
function token(value) {
  if (!/^[a-f0-9]{32}$/.test(value)) throw Error('Geçersiz aktarım kimliği.');
  return value;
}
function stamp(s) {
  return [s.size, s.mtimeMs, s.ctimeMs, s.ino].join(':');
}
async function hashFile(file, check = () => {}) {
  const hash = crypto.createHash('sha256');
  const stream =
    typeof file === 'object'
      ? file.createReadStream({ autoClose: false, start: 0 })
      : require('node:fs').createReadStream(file);
  for await (const b of stream) {
    check();
    hash.update(b);
  }
  return hash.digest('hex');
}
async function verifySource(h, entry) {
  const current = await h.stat();
  if (current.size === entry.size && stamp(current) === entry.stamp) return;
  // Timestamps/attributes can change without changing bytes. Recheck the manifest hash
  // only then; never combine chunks from a file whose content actually changed.
  if (
    current.size !== entry.size ||
    (await hashFile(h)) !== entry.sha ||
    stamp(await h.stat()) !== stamp(current)
  )
    throw Error('Kaynak dosya değişti; yeniden başlat.');
  entry.stamp = stamp(current);
}
class ResumeShare {
  constructor(owner, wire) {
    this.owner = owner;
    this.wire = wire;
    this.sessions = new Map();
    this.locks = new Set();
    this.cancelled = new Set();
  }
  get root() {
    return path.join(this.owner.folder, '.yakin-chunks');
  }
  async clean() {
    await fs.mkdir(this.root, { recursive: true });
    for (const e of await fs.readdir(this.root, { withFileTypes: true })) {
      if (!e.isDirectory() || !/^[a-f0-9]{32}$/.test(e.name) || this.locks.has(e.name)) continue;
      const p = path.join(this.root, e.name);
      if (Date.now() - (await fs.stat(p)).mtimeMs > TTL)
        await fs.rm(p, { recursive: true, force: true });
    }
  }
  async save(s) {
    const dir = path.join(this.root, s.token);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'meta.tmp'), JSON.stringify(s));
    await fs.rename(path.join(dir, 'meta.tmp'), path.join(dir, 'meta.json'));
  }
  async load(id) {
    let s = this.sessions.get(id);
    if (!s) {
      try {
        s = JSON.parse(await fs.readFile(path.join(this.root, id, 'meta.json'), 'utf8'));
      } catch {
        throw Error('Yarım aktarım bulunamadı; yeniden başlat.');
      }
      if (s.token !== id || s.direction !== 'receive') throw Error('Geçersiz aktarım kaydı.');
      this.sessions.set(id, s);
    }
    return s;
  }
  job(s, socket) {
    let job = this.owner.transfers.find((j) => j.resumeToken === s.token);
    if (!job) {
      job = {
        id: crypto.randomUUID(),
        resumeToken: s.token,
        resumable: true,
        chunked: true,
        direction: s.direction,
        name: s.name,
        done: 0,
        total: s.total,
        status: 'running',
      };
      this.owner.transfers.push(job);
    }
    job.socket = socket;
    job.lastActivity = Date.now();
    job.status = 'running';
    job.error = '';
    this.owner.changed();
    return job;
  }
  pause(id) {
    const j = this.owner.transfers.find((j) => j.id === id && j.resumable);
    if (!j || j.status === 'complete') return;
    const s = this.sessions.get(j.resumeToken);
    if (s) s.paused = true;
    j.status = 'paused';
    j.socket?.destroy();
    this.owner.changed();
  }
  resume(id) {
    const j = this.owner.transfers.find((j) => j.id === id && j.resumable);
    const s = j && this.sessions.get(j.resumeToken);
    if (s) {
      s.paused = false;
      j.status = 'waiting';
      this.owner.changed();
    }
  }
  async cancel(id) {
    const j = this.owner.transfers.find((j) => j.id === id && j.resumable);
    if (!j) return;
    this.cancelled.add(j.resumeToken);
    j.status = 'cancelled';
    j.cancelled = true;
    j.socket?.destroy();
    if (!this.locks.has(j.resumeToken)) await this.discard(j.resumeToken);
    this.owner.changed();
  }
  async discard(id) {
    this.sessions.delete(id);
    await fs.rm(path.join(this.root, id), { recursive: true, force: true });
  }
  async manifest(reader) {
    const { part, relative } = this.wire,
      name = part(await reader.text()),
      folder = await reader.byte(),
      count = await reader.int();
    if (folder > 1 || count < 0 || count > 10000 || (!folder && count !== 1))
      throw Error('Geçersiz aktarım listesi.');
    let total = 0;
    const seen = new Set(),
      entries = [];
    for (let i = 0; i < count; i++) {
      const kind = await reader.byte(),
        rel = relative(await reader.text()),
        size = await reader.long(),
        sha = await reader.text();
      if (
        kind > 1 ||
        seen.has(rel.toLowerCase()) ||
        (kind ? size !== 0 || sha !== '' : !/^[a-f0-9]{64}$/.test(sha))
      )
        throw Error('Geçersiz veya tekrarlı dosya.');
      seen.add(rel.toLowerCase());
      total += size;
      if (total > 1099511627776) throw Error('Aktarım çok büyük.');
      entries.push({ kind, relative: rel, size, sha });
    }
    if (!folder && (entries[0].kind || entries[0].relative !== name))
      throw Error('Geçersiz dosya.');
    for (const e of entries) {
      let p = path.posix.dirname(e.relative);
      while (p !== '.') {
        const parent = entries.find((x) => x.relative.toLowerCase() === p.toLowerCase());
        if (parent && !parent.kind) throw Error('Dosya klasör olarak kullanılamaz.');
        p = path.posix.dirname(p);
      }
    }
    return { name, folder: !!folder, total, entries };
  }
  async sendManifest(socket, s) {
    const { write, text, i32, i64 } = this.wire;
    await write(
      socket,
      Buffer.concat([text(s.name), Buffer.from([s.folder ? 1 : 0]), i32(s.entries.length)]),
    );
    for (const e of s.entries)
      await write(
        socket,
        Buffer.concat([Buffer.from([e.kind]), text(e.relative), i64(e.size), text(e.sha)]),
      );
  }
  async handle(socket, reader, op) {
    const { write, text, i32, i64, snapshot } = this.wire;
    if (op === 7) {
      await write(socket, i32(1));
      return;
    }
    for (const [key, value] of this.sessions)
      if (
        !this.locks.has(key) &&
        (value.complete || Date.now() - (value.touched || Date.now()) > TTL)
      )
        this.sessions.delete(key);
    const id = token(await reader.text());
    if (this.locks.has(id)) {
      await write(socket, Buffer.from([2]));
      return;
    }
    this.locks.add(id);
    let s, job;
    try {
      if (this.cancelled.has(id)) throw Error('Aktarım iptal edildi.');
      if (op === 8) {
        const itemId = await reader.text();
        s = this.sessions.get(id);
        if (s && (s.direction !== 'send' || s.itemId !== itemId))
          throw Error('Aktarım kimliği zaten kullanılıyor.');
        if (!s) {
          if (this.sessions.size >= 100) throw Error('Aktarım oturumu sınırı aşıldı.');
          const item = this.owner.items.find((i) => i.id === itemId);
          if (!item) throw Error('Paylaşım bulunamadı.');
          const snap = await snapshot(item.path);
          s = {
            token: id,
            itemId,
            touched: Date.now(),
            direction: 'send',
            name: snap.name,
            folder: snap.kind === 'folder',
            total: snap.size,
            entries:
              snap.kind === 'folder'
                ? snap.entries
                : [{ kind: 0, relative: snap.name, path: snap.path, size: snap.size }],
          };
          for (const e of s.entries) {
            e.sha = '';
            if (!e.kind) {
              const safe = await this.owner.safeFile(e.path, snap.path);
              try {
                if (safe.size !== e.size) throw Error('Kaynak dosya değişti.');
                e.stamp = stamp(await safe.h.stat());
                e.sha = await hashFile(safe.h, () => {
                  if (socket.destroyed) throw Error('Aktarım yarıda kesildi.');
                });
                if (stamp(await safe.h.stat()) !== e.stamp) throw Error('Kaynak dosya değişti.');
              } finally {
                await safe.h.close();
              }
            }
          }
          this.sessions.set(id, s);
        }
        await write(socket, Buffer.from([1]));
        await this.sendManifest(socket, s);
        return;
      }
      if (op === 10) {
        const m = await this.manifest(reader);
        await this.clean();
        try {
          s = await this.load(id);
        } catch {
          if (this.sessions.size >= 100) throw Error('Aktarım oturumu sınırı aşıldı.');
          await this.owner.space(m.total * 2);
          s = { token: id, direction: 'receive', ...m };
          await this.save(s);
          this.sessions.set(id, s);
        }
        if (
          JSON.stringify({ name: s.name, folder: s.folder, total: s.total, entries: s.entries }) !==
          JSON.stringify(m)
        )
          throw Error('Kaynak değişti; yeni aktarım başlat.');
        await write(socket, Buffer.from([1]));
        await write(socket, Buffer.from([s.complete ? 1 : 0]));
        return;
      }
      s = await this.load(id);
      s.touched = Date.now();
      if (op === 13) {
        this.cancelled.add(id);
        const existing = this.owner.transfers.find((j) => j.resumeToken === id);
        if (existing) {
          existing.status = 'cancelled';
          existing.cancelled = true;
          this.owner.changed();
        }
        await this.discard(id);
        await write(socket, Buffer.from([1]));
        return;
      }
      if (s.paused) {
        await write(socket, Buffer.from([2]));
        return;
      }
      if (s.complete && op !== 12) throw Error('Aktarım zaten tamamlandı.');
      job = this.job(s, socket);
      if (op === 9) {
        if (s.direction !== 'send') throw Error('Aktarım yönü yanlış.');
        const index = await reader.int(),
          offset = await reader.long(),
          length = await reader.int(),
          e = s.entries[index];
        if (!e || e.kind || length < 0 || length > CHUNK || offset + length > e.size)
          throw Error('Geçersiz parça.');
        const { h } = await this.owner.safeFile(e.path);
        let b = Buffer.alloc(length);
        try {
          await verifySource(h, e);
          let at = 0;
          while (at < length) {
            const r = await h.read(b, at, length - at, offset + at);
            if (!r.bytesRead) throw Error('Kaynak dosya kısaldı.');
            at += r.bytesRead;
          }
          await verifySource(h, e);
        } finally {
          await h.close();
        }
        await write(socket, Buffer.concat([Buffer.from([1]), b, digest(b)]));
        job.done = s.entries.slice(0, index).reduce((n, x) => n + x.size, 0) + offset + length;
        job.status = 'waiting';
      } else if (op === 11) {
        if (s.direction !== 'receive') throw Error('Aktarım yönü yanlış.');
        const index = await reader.int(),
          offset = await reader.long(),
          length = await reader.int(),
          e = s.entries[index];
        if (!e || e.kind || length < 0 || length > CHUNK || offset + length > e.size)
          throw Error('Geçersiz parça.');
        const file = path.join(this.root, id, String(index) + '.part');
        let actual = 0;
        try {
          actual = (await fs.stat(file)).size;
        } catch {}
        if (offset !== actual) {
          await write(socket, Buffer.from([3]));
          await write(socket, i64(actual));
          return;
        }
        await write(socket, Buffer.from([1]));
        const b = await reader.exact(length),
          sha = await reader.exact(32);
        if (!crypto.timingSafeEqual(sha, digest(b)))
          throw Error('Parça SHA-256 doğrulaması başarısız.');
        const h = await fs.open(file, 'a');
        try {
          await h.writeFile(b);
          await h.sync();
        } catch (e) {
          await h.truncate(offset);
          throw e;
        } finally {
          await h.close();
        }
        await write(socket, Buffer.from([1]));
        job.done = s.entries.slice(0, index).reduce((n, x) => n + x.size, 0) + offset + length;
        job.status = 'waiting';
      } else if (op === 12) {
        if (s.direction === 'receive' && !s.complete) {
          await this.owner.space(s.total);
          const dir = path.join(this.root, id, 'publish');
          await fs.rm(dir, { recursive: true, force: true });
          await fs.mkdir(dir);
          for (let i = 0; i < s.entries.length; i++) {
            const e = s.entries[i],
              dest = path.join(dir, ...e.relative.split('/'));
            if (e.kind) {
              await fs.mkdir(dest, { recursive: true });
              continue;
            }
            const file = path.join(this.root, id, i + '.part');
            if (e.size === 0) await fs.writeFile(file, Buffer.alloc(0), { flag: 'a' });
            if ((await fs.stat(file)).size !== e.size || (await hashFile(file)) !== e.sha)
              throw Error('Dosya SHA-256 doğrulaması başarısız.');
            await fs.mkdir(path.dirname(dest), { recursive: true });
            await fs.copyFile(file, dest);
          }
          s.path = await this.owner.publish(
            s.folder ? dir : path.join(dir, s.name),
            s.name,
            s.folder,
          );
          s.complete = true;
          await this.save(s);
          for (let i = 0; i < s.entries.length; i++)
            await fs.rm(path.join(this.root, id, i + '.part'), { force: true });
        }
        job.status = 'complete';
        job.done = s.total;
        if (s.direction === 'send') {
          s.complete = true;
        }
        job.path = s.path;
        await write(socket, Buffer.from([1]));
      } else throw Error('Desteklenmeyen devam işlemi.');
      this.owner.changed();
    } catch (e) {
      if (job) {
        job.status = this.cancelled.has(id) ? 'cancelled' : s?.paused ? 'paused' : 'waiting';
        job.error = e.message;
        this.owner.changed();
      }
      if (!socket.destroyed)
        await write(socket, Buffer.concat([Buffer.from([0]), text(e.message)])).catch(() => {});
    } finally {
      this.locks.delete(id);
      if (this.cancelled.has(id)) await this.discard(id);
    }
  }
}
module.exports = { ResumeShare, CHUNK, hashFile };
