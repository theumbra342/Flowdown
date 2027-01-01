'use strict';
const fs = require('node:fs/promises'),
  path = require('node:path');
const crypto = require('node:crypto');
const LIMITS = Object.freeze({
  chunk: 4 * 1024 * 1024,
  queued: 2,
  disk: 512 * 1024 * 1024,
  parts: 4096,
  files: 32,
});
// One bounded disk owner. Renderer data never supplies a filesystem path.
async function createByteJournal(root, { limits = LIMITS, io = fs } = {}) {
  await io.mkdir(root, { recursive: true });
  const folder = await io.mkdtemp(path.join(path.resolve(root), 'capture-'));
  await io.writeFile(
    path.join(folder, 'owner.json'),
    JSON.stringify({ kind: 'akis-byte-journal', schema: 1 }),
    { flag: 'wx' },
  );
  const files = new Map(),
    entries = [];
  let state = 'recording',
    reason = '',
    bytes = 0,
    reserved = 0,
    queued = 0,
    tail = Promise.resolve();
  const info = () => ({ state, reason, bytes, parts: entries.length, queued, reserved });
  async function discard(message = 'Kayıt iptal edildi.') {
    if (state === 'discarded') return;
    state = 'discarded';
    reason = message;
    await tail.catch(() => {});
    await Promise.all([...files.values()].map((f) => f.handle?.close().catch(() => {})));
    files.clear();
    entries.length = 0;
    if (
      path.dirname(folder) !== path.resolve(root) ||
      !path.basename(folder).startsWith('capture-')
    )
      throw Error('Geçersiz kayıt yolu.');
    await io.rm(folder, { recursive: true, force: true });
  }
  function append(packet) {
    if (state !== 'recording') return Promise.reject(Error(reason || 'Kayıt kapalı.'));
    const data = packet?.bytes;
    const types = packet?.types || [],
      fragments = packet?.fragments || [];
    const timing = packet?.settings || {
      timestampOffset: 0,
      appendWindowStart: 0,
      appendWindowEnd: null,
      mode: 'segments',
    };
    const finite = (n) => Number.isFinite(n) && Math.abs(n) <= 1e12;
    const size = data instanceof ArrayBuffer ? data.byteLength : 0;
    const valid =
      size > 0 &&
      size <= limits.chunk &&
      Array.isArray(types) &&
      types.length <= 2 &&
      types.every((t) => ['audio', 'video'].includes(t)) &&
      Array.isArray(fragments) &&
      fragments.length <= 32 &&
      fragments.every(
        (f) =>
          Number.isSafeInteger(f?.id) &&
          f.id > 0 &&
          Number.isFinite(f.start) &&
          Number.isFinite(f.end) &&
          f.start < f.end &&
          f.clock === 'decode',
      ) &&
      /^(buffer:\d{1,12}|blob:1)$/.test(packet?.bufferId) &&
      Number.isSafeInteger(packet?.generation) &&
      packet.generation >= 0 &&
      packet.generation <= 1e6 &&
      Number.isSafeInteger(packet?.sequence) &&
      packet.sequence === entries.length + queued + 1 &&
      ['mp4', 'webm'].includes(packet?.format) &&
      finite(timing.timestampOffset) &&
      finite(timing.appendWindowStart) &&
      timing.appendWindowStart >= 0 &&
      (timing.appendWindowEnd === null ||
        (finite(timing.appendWindowEnd) && timing.appendWindowEnd > timing.appendWindowStart)) &&
      ['segments', 'sequence'].includes(timing.mode) &&
      typeof packet.init === 'boolean';
    if (
      !valid ||
      queued >= limits.queued ||
      bytes + reserved + size > limits.disk ||
      entries.length + queued >= limits.parts
    ) {
      state = 'error';
      reason = !valid
        ? 'Kayıt paketi veya sırası geçersiz.'
        : 'Kayıt kuyruğu/disk sınırına ulaşıldı; eksik kayıt tamamlanmış sayılmadı.';
      return Promise.reject(Error(reason));
    }
    const key = packet.bufferId + ':' + packet.generation;
    if (!files.has(key)) {
      if (!packet.init || files.size >= limits.files) {
        state = 'error';
        reason = 'Başlangıç verisi eksik veya iz sınırı aşıldı.';
        return Promise.reject(Error(reason));
      }
      files.set(key, {
        name: 'track-' + files.size + '.' + packet.format,
        handle: null,
        offset: 0,
        format: packet.format,
      });
    }
    const track = files.get(key);
    if (track.format !== packet.format) {
      state = 'error';
      reason = 'İz biçimi değişti.';
      return Promise.reject(Error(reason));
    }
    queued++;
    reserved += size;
    const task = tail
      .then(async () => {
        if (state !== 'recording' && state !== 'stopping')
          throw Error(reason || 'Kayıt iptal edildi.');
        if (!track.handle) track.handle = await io.open(path.join(folder, track.name), 'wx');
        const buffer = Buffer.from(data);
        let written = 0;
        while (written < size) {
          const result = await track.handle.write(
            buffer,
            written,
            size - written,
            track.offset + written,
          );
          if (!result.bytesWritten) throw Error('Disk yazımı tamamlanamadı.');
          written += result.bytesWritten;
        }
        entries.push({
          sequence: packet.sequence,
          file: track.name,
          offset: track.offset,
          bytes: size,
          sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
          bufferId: packet.bufferId,
          generation: packet.generation,
          init: packet.init,
          format: packet.format,
          types: [...types],
          fragments: fragments.map((f) => ({
            id: f.id,
            type: f.type,
            start: f.start,
            end: f.end,
            clock: f.clock,
          })),
          settings: {
            timestampOffset: timing.timestampOffset,
            appendWindowStart: timing.appendWindowStart,
            appendWindowEnd: timing.appendWindowEnd,
            mode: timing.mode,
          },
        });
        track.offset += size;
        bytes += size;
        return info();
      })
      .catch((error) => {
        if (state !== 'discarded') {
          state = 'error';
          reason = 'Kayıt diske yazılamadı veya kesildi.';
        }
        throw error;
      })
      .finally(() => {
        queued--;
        reserved -= size;
      });
    tail = task.catch(() => {});
    return task;
  }
  async function finish() {
    if (state !== 'recording') throw Error(reason || 'Kayıt kapalı.');
    state = 'stopping';
    await tail;
    if (state !== 'stopping' || !entries.length)
      throw Error(reason || 'Başlangıcıyla kaydedilmiş medya parçası yok.');
    await Promise.all(
      [...files.values()].map(async (f) => {
        await f.handle.sync();
        await f.handle.close();
        f.handle = null;
      }),
    );
    state = 'staged';
    return { folder, entries: entries.map((e) => ({ ...e })), ...info() };
  }
  return Object.freeze({ append, finish, discard, info });
}
async function cleanupByteJournals(root) {
  const base = path.resolve(root);
  const stat = await fs.lstat(base).catch(() => null);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return;
  for (const entry of (await fs.readdir(base, { withFileTypes: true })).slice(0, 128)) {
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      !/^capture-[A-Za-z0-9]{6}$/.test(entry.name)
    )
      continue;
    const folder = path.resolve(base, entry.name),
      owner = path.join(folder, 'owner.json');
    if (path.dirname(folder) !== base) continue;
    const marker = await fs.lstat(owner).catch(() => null);
    if (!marker?.isFile() || marker.isSymbolicLink() || marker.size > 128) continue;
    let info;
    try {
      info = JSON.parse(await fs.readFile(owner, 'utf8'));
    } catch {
      continue;
    }
    if (info.kind === 'akis-byte-journal' && info.schema === 1)
      await fs.rm(folder, { recursive: true, force: true });
  }
}
module.exports = { createByteJournal, cleanupByteJournals, LIMITS };
