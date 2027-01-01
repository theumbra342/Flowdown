'use strict';
// Additive YP10 operations 7–15. Verified 256 KiB chunks survive disconnects.
const fs = require('node:fs'),
  fsp = fs.promises,
  path = require('node:path'),
  crypto = require('node:crypto');
const LIMIT = 262144,
  validId = (id) => /^[a-f0-9]{32}$/.test(id),
  validHash = (h) => /^[a-f0-9]{64}$/.test(h);
async function digest(file, cancelled = () => false) {
  const hash = crypto.createHash('sha256');
  for await (const b of fs.createReadStream(file)) {
    if (cancelled()) throw Error('Aktarım iptal edildi.');
    hash.update(b);
  }
  return hash.digest('hex');
}
class ResumeShare {
  constructor(owner) {
    this.owner = owner;
    this.api = require('./local-share');
    this.locks = new Set();
    this.cache = new Map();
    this.jobs = new Map();
  }
  get base() {
    return path.join(this.owner.folder, '.yakin-resume');
  }
  async init() {
    await fsp.mkdir(this.base, { recursive: true });
  }
  async save(meta) {
    await this.init();
    const target = path.join(this.base, meta.id + '.json'),
      temp = target + '.new';
    const h = await fsp.open(temp, 'w');
    try {
      await h.writeFile(JSON.stringify(meta));
      await h.sync();
    } finally {
      await h.close();
    }
    await fsp.rename(temp, target);
  }
  async load(id) {
    if (!validId(id)) throw Error('Geçersiz aktarım kimliği.');
    const m = JSON.parse(await fsp.readFile(path.join(this.base, id + '.json'), 'utf8'));
    if (
      m.id !== id ||
      !validHash(m.hash) ||
      !Number.isSafeInteger(m.size) ||
      m.size < 0 ||
      m.size > 1099511627776 ||
      !Number.isSafeInteger(m.offset) ||
      m.offset < 0 ||
      m.offset > m.size
    )
      throw Error('Aktarım kaydı geçersiz.');
    this.api.part(m.name);
    return m;
  }
  partial(id) {
    if (!validId(id)) throw Error('Geçersiz aktarım kimliği.');
    return path.join(this.base, id + '.part');
  }
  job(m, direction = 'receive') {
    let job = this.jobs.get(m.id);
    if (!job) {
      job = {
        id: m.id,
        resumable: true,
        direction,
        name: m.name,
        done: m.offset || 0,
        total: m.size,
        status: 'paused',
      };
      this.jobs.set(m.id, job);
      this.owner.transfers.push(job);
    }
    return job;
  }
  pause(id) {
    const job = this.jobs.get(id);
    if (job && ['running', 'waiting'].includes(job.status)) {
      job.userPaused = true;
      job.status = 'paused';
      this.owner.changed();
    }
  }
  continue(id) {
    const job = this.jobs.get(id);
    if (job?.status === 'paused') {
      job.userPaused = false;
      job.status = 'waiting';
      job.error = '';
      this.owner.changed();
    }
  }
  async hash(file) {
    const st = await fsp.stat(file),
      key = file + '|' + st.size + '|' + st.mtimeMs + '|' + st.ctimeMs;
    let hash = this.cache.get(key);
    if (!hash) {
      hash = await digest(file);
      if (this.cache.size > 10000) this.cache.clear();
      this.cache.set(key, hash);
    }
    return hash;
  }
  async finish(m, job) {
    if (m.status === 'complete') return;
    if (m.status === 'publishing' && m.published) {
      const target = path.join(this.owner.folder, this.api.part(m.published));
      try {
        if ((await fsp.stat(target)).size === m.size && (await digest(target)) === m.hash) {
          m.status = 'complete';
          await this.save(m);
          job.path = target;
          await fsp.rm(this.partial(m.id), { force: true });
          return;
        }
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    if (m.offset !== m.size || (await digest(this.partial(m.id), () => job.cancelled)) !== m.hash)
      throw Error('Dosya SHA-256 doğrulanamadı.');
    for (let n = 0; n < 10000; n++) {
      if (job.cancelled) throw Error('Aktarım iptal edildi.');
      const ext = path.extname(m.name),
        base = ext ? m.name.slice(0, -ext.length) : m.name,
        name = n ? base + ' (' + n + ')' + ext : m.name,
        target = path.join(this.owner.folder, name);
      try {
        await fsp.lstat(target);
        continue;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      m.status = 'publishing';
      m.published = name;
      await this.save(m);
      try {
        try {
          await fsp.link(this.partial(m.id), target);
        } catch (e) {
          if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(e.code)) throw e;
          await fsp.copyFile(this.partial(m.id), target, fs.constants.COPYFILE_EXCL);
        }
        m.status = 'complete';
        await this.save(m);
        job.path = target;
        await fsp.rm(this.partial(m.id), { force: true });
        return;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    throw Error('Uygun dosya adı bulunamadı.');
  }
  async manifest(id) {
    const item = this.owner.items.find((i) => i.id === id);
    if (!item) throw Error('Paylaşım kaldırılmış.');
    const fresh = await this.api.snapshot(item.path),
      entries =
        fresh.kind === 'file'
          ? [{ kind: 0, relative: '', path: fresh.path, size: fresh.size }]
          : fresh.entries;
    for (const e of entries) if (!e.kind) e.hash = await this.hash(e.path);
    return { name: fresh.name, kind: fresh.kind, size: fresh.size, entries };
  }
  async serve(socket, r, op) {
    const { write, text, i32, i64, part, relative } = this.api,
      o = this.owner;
    let job, id;
    try {
      if (op === 7) {
        await write(
          socket,
          text(JSON.stringify({ protocol: 2, resume: true, chunkSize: LIMIT, name: o.label })),
        );
        return;
      }
      if (op === 11) {
        const m = await this.manifest(await r.text());
        await write(socket, i32(m.entries.length));
        await write(socket, text(m.name));
        await write(socket, Buffer.from([m.kind === 'folder' ? 1 : 0]));
        await write(socket, i64(m.size));
        for (const e of m.entries) {
          await write(socket, Buffer.from([e.kind]));
          await write(socket, text(e.relative));
          if (!e.kind) {
            await write(socket, i64(e.size));
            await write(socket, text(e.hash));
          }
        }
        return;
      }
      if (op === 12) {
        id = await r.text();
        if (!validId(id)) throw Error('Geçersiz aktarım kimliği.');
        job = this.jobs.get(id);
        if (job?.userPaused) throw Error('Aktarım bilgisayardan duraklatıldı.');
        const itemId = await r.text(),
          rel = await r.text(),
          hash = await r.text(),
          offset = await r.long(),
          length = await r.int();
        if (rel) relative(rel);
        if (!validHash(hash) || length < 1 || length > LIMIT) throw Error('Geçersiz parça.');
        const item = o.items.find((i) => i.id === itemId);
        if (!item) throw Error('Paylaşım kaldırılmış.');
        const file = rel ? path.join(item.path, ...rel.split('/')) : item.path;
        if (rel && item.kind !== 'folder') throw Error('Geçersiz kaynak.');
        const { h, size } = await o.safeFile(file, item.kind === 'folder' ? item.path : null);
        try {
          if (offset > size || (await this.hash(file)) !== hash)
            throw Error('Kaynak değişmiş; yeniden listele.');
          const buffer = Buffer.alloc(Math.min(length, size - offset)),
            result = await h.read(buffer, 0, buffer.length, offset),
            b = buffer.subarray(0, result.bytesRead);
          job = this.job({ id, name: item.name, size: item.size, offset: 0 }, 'send');
          job.status = 'running';
          job.done = Math.min(job.total, Math.max(job.done, offset + b.length));
          o.changed();
          await write(socket, i32(b.length));
          await write(socket, b);
          await write(socket, crypto.createHash('sha256').update(b).digest());
        } finally {
          await h.close();
        }
        return;
      }
      if (op === 15) {
        id = await r.text();
        const state = await r.byte();
        job = this.jobs.get(id);
        if (job) {
          job.status = state === 1 ? 'complete' : state === 2 ? 'cancelled' : 'paused';
          if (state === 1) job.done = job.total;
          o.changed();
        }
        await write(socket, Buffer.from([1]));
        return;
      }
      id = await r.text();
      job = this.jobs.get(id);
      if (job?.userPaused && [8, 9, 10].includes(op))
        throw Error('Aktarım bilgisayardan duraklatıldı.');
      if (!validId(id) || this.locks.has(id)) throw Error('Aktarım meşgul veya kimlik geçersiz.');
      this.locks.add(id);
      try {
        if (op === 8) {
          const name = part(await r.text()),
            size = await r.long(),
            hash = await r.text();
          if (!validHash(hash)) throw Error('Geçersiz dosya özeti.');
          let m;
          try {
            m = await this.load(id);
          } catch (e) {
            if (e.code !== 'ENOENT') throw e;
            await o.space(size);
            m = { id, name, size, hash, offset: 0, status: 'paused' };
            await this.init();
            const h = await fsp.open(this.partial(id), 'w');
            await h.close();
            await this.save(m);
          }
          if (m.name !== name || m.size !== size || m.hash !== hash)
            throw Error('Kaynak değişmiş; yeni aktarım başlat.');
          if (m.status === 'cancelled') throw Error('Aktarım iptal edilmiş.');
          if (m.status === 'publishing') await this.finish(m, this.job(m));
          if (m.status === 'complete') {
            await write(socket, Buffer.from([2]));
            await write(socket, i64(size));
            return;
          }
          await fsp.truncate(this.partial(id), m.offset);
          job = this.job(m);
          job.status = 'running';
          job.cancelled = false;
          job.error = '';
          o.changed();
          await write(socket, Buffer.from([1]));
          await write(socket, i64(m.offset));
          return;
        }
        const m = await this.load(id);
        job = this.job(m);
        if (op === 9) {
          const offset = await r.long(),
            length = await r.int();
          if (
            m.status === 'complete' ||
            offset !== m.offset ||
            length < 1 ||
            length > LIMIT ||
            length > m.size - offset
          )
            throw Error('Parça konumu geçersiz.');
          const b = await r.exact(length),
            expected = await r.exact(32);
          if (!crypto.timingSafeEqual(expected, crypto.createHash('sha256').update(b).digest()))
            throw Error('Parça SHA-256 doğrulanamadı.');
          const h = await fsp.open(this.partial(id), 'r+');
          try {
            let at = 0;
            while (at < b.length) {
              const result = await h.write(b, at, b.length - at, offset + at);
              at += result.bytesWritten;
            }
            await h.sync();
          } finally {
            await h.close();
          }
          if (job.cancelled) throw Error('Aktarım iptal edildi.');
          m.offset += length;
          m.status = 'paused';
          await this.save(m);
          job.done = m.offset;
          job.status = 'running';
          o.progress(job);
          await write(socket, Buffer.from([1]));
          await write(socket, i64(m.offset));
          return;
        }
        if (op === 10) {
          await this.finish(m, job);
          job.status = 'complete';
          job.done = m.size;
          o.changed();
          await write(socket, Buffer.from([1]));
          return;
        }
        if (op === 13) {
          job.cancelled = true;
          job.status = 'cancelled';
          await fsp.rm(this.partial(id), { force: true });
          m.status = 'cancelled';
          await this.save(m);
          o.changed();
          await write(socket, Buffer.from([1]));
          return;
        }
        if (op === 14) {
          job.status = 'paused';
          o.changed();
          await write(socket, Buffer.from([1]));
          return;
        }
        throw Error('Desteklenmeyen devam işlemi.');
      } finally {
        this.locks.delete(id);
      }
    } catch (e) {
      if (job && job.status !== 'complete') {
        job.status = job.cancelled ? 'cancelled' : 'paused';
        job.error = e.message;
        o.changed();
      }
      throw e;
    } finally {
      if (job?.status === 'running') {
        job.status = 'waiting';
        o.changed();
      }
    }
  }
  async cancel(job) {
    job.cancelled = true;
    job.status = 'cancelled';
    this.owner.changed();
    while (this.locks.has(job.id)) await new Promise((r) => setTimeout(r, 10));
    if (job.direction === 'receive') {
      const m = await this.load(job.id);
      if (m.status === 'complete') return;
      m.status = 'cancelled';
      await this.save(m);
      await fsp.rm(this.partial(job.id), { force: true });
    }
    this.owner.changed();
  }
}
module.exports = { ResumeShare, digest, LIMIT };
