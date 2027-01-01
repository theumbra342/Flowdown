'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { net } = require('electron');
const { imageURL } = require('./browser-image-capture');
const fsp = fs.promises;
const MAX_BYTES = 128 * 1024 * 1024;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const INVALID = /[<>:"/\\|?*\x00-\x1f]/g;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');
const ACTIVE_MARKER = '.akis-image-active';

async function createFolder(downloads, value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 80 || /[<>:"/\\|?*\x00-\x1f]/.test(name) ||
      name.endsWith('.') || RESERVED.test(name)) {
    throw Error('Windows’ta geçerli bir klasör adı yaz.');
  }
  await fsp.mkdir(downloads, { recursive: true });
  const parent = await fsp.realpath(downloads);
  const base = path.join(parent, 'AkışGörsel');
  await fsp.mkdir(base, { recursive: true });
  const stat = await fsp.lstat(base);
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.dirname(await fsp.realpath(base)) !== parent)
    throw Error('AkışGörsel klasörü İndirilenler’in dışında bir konuma yönleniyor.');
  for (let i = 1; i <= 1000; i++) {
    const directory = path.join(base, i === 1 ? name : `${name} (${i})`);
    try {
      await fsp.mkdir(directory);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      continue;
    }
    try {
      await fsp.writeFile(path.join(directory, ACTIVE_MARKER), '', { flag: 'wx' });
      return directory;
    } catch (error) {
      await fsp.rmdir(directory).catch(() => {});
      throw error;
    }
  }
  throw Error('Bu adla yeni klasör oluşturulamadı.');
}

async function releaseFolder(directory, removeIfEmpty) {
  await fsp.unlink(path.join(directory, ACTIVE_MARKER)).catch(() => {});
  if (removeIfEmpty) await fsp.rmdir(directory).catch(() => {});
}

async function folderIdentity(directory) {
  const stat = await fsp.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fsp.realpath(directory) !== directory)
    throw Error('İndirme klasörünün konumu değişti.');
  return `${stat.dev}:${stat.ino}`;
}

async function lockRetryFolder(directory, identity) {
  const changed = 'İndirme klasörü taşındı veya silindi. Görselleri yeni bir klasöre indir.';
  if (await folderIdentity(directory).catch(() => null) !== identity) throw Error(changed);
  const marker = path.join(directory, ACTIVE_MARKER);
  await fsp.writeFile(marker, '', { flag: 'wx' });
  if (await folderIdentity(directory).catch(() => null) !== identity) {
    await fsp.unlink(marker).catch(() => {});
    throw Error(changed);
  }
}

function imageTitle(url) {
  const name = new URL(url).pathname.split('/').at(-1);
  try { return decodeURIComponent(name).slice(0, 120) || 'Görsel'; }
  catch { return name.slice(0, 120) || 'Görsel'; }
}

function imageExtension(bytes) {
  if (bytes.subarray(0, 8).equals(PNG)) return '.png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg';
  const prefix = bytes.toString('latin1', 0, 12);
  if (/^GIF8[79]a/.test(prefix)) return '.gif';
  if (prefix.startsWith('RIFF') && prefix.slice(8) === 'WEBP') return '.webp';
  if (/^BM/.test(prefix)) return '.bmp';
  if (/^(?:II\x2a\0|MM\0\x2a)/.test(prefix)) return '.tif';
  if (prefix.startsWith('\0\0\x01\0')) return '.ico';
  if (prefix.startsWith('\xff\x0a') || prefix.startsWith('\0\0\0\x0cJXL ')) return '.jxl';
  if (prefix.slice(4, 8) === 'ftyp' && /avif|avis/.test(bytes.toString('latin1', 8, 64))) return '.avif';
  const text = bytes.toString('utf8').trimStart();
  if (/^\s*(?:<\?xml[^]*?\?>\s*)?(?:<!--[^]*?-->\s*)*<svg(?:\s|>)/i.test(text)) return '.svg';
  throw Error('Sunucunun yanıtı desteklenen bir görsel değil.');
}

function safeStem(url) {
  let name = new URL(url).pathname.split('/').at(-1);
  try { name = decodeURIComponent(name); } catch {}
  const stem = name.replace(/\.[a-z0-9]{1,8}$/i, '').replace(INVALID, '_')
    .trim().slice(0, 90).replace(/[. ]+$/, '');
  return !stem ? 'Görsel' : RESERVED.test(stem) ? '_' + stem : stem;
}

function requestHop(session, url, headers, credentials, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = net.request({ session, url, credentials, redirect: 'manual', referrerPolicy: 'unsafe-url' });
    for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
    const cancel = () => request.abort();
    const onAbort = () => {
      reject(signal.reason);
      cancel();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    request.once('close', () => signal.removeEventListener('abort', onAbort));
    request.once('error', reject);
    request.once('redirect', (_status, _method, location) => {
      resolve({ location });
      cancel();
    });
    request.once('response', (body) => resolve({ body, cancel }));
    request.end();
  });
}

async function request(session, firstURL, referer, userAgent, signal) {
  const page = new URL(referer);
  let url = firstURL;
  for (let hop = 0; hop <= 8; hop++) {
    const target = new URL(url);
    const headers = { Accept: 'image/*, */*;q=0.5', 'User-Agent': userAgent };
    if (page.origin === target.origin) headers.Referer = page.href;
    else if (page.protocol !== 'https:' || target.protocol === 'https:') headers.Referer = page.origin + '/';
    const hopResult = await requestHop(session, url, headers,
      page.origin === target.origin ? 'include' : 'omit', signal);
    if (hopResult.body) return { ...hopResult, url };
    url = imageURL(hopResult.location, url);
    if (!url) throw Error('Görsel yönlendirmesi geçersiz.');
  }
  throw Error('Görsel yönlendirme sınırı aşıldı.');
}

async function saveImage(entry, directory, options, seen, number) {
  const { url, referer, userAgent } = entry;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(60_000)]);
  const { body, cancel, url: finalURL } = await request(options.session, url, referer, userAgent, signal);
  if (body.statusCode !== 200 || Number(body.headers['content-length']) > MAX_BYTES) {
    cancel();
    if (body.statusCode !== 200) throw Error('Sunucu HTTP ' + body.statusCode + ' döndürdü.');
    throw Error('Görsel boş veya 128 MB sınırını aşıyor.');
  }
  const partial = path.join(directory, randomUUID() + '.part');
  const hash = seen && createHash('sha256');
  let size = 0, head = Buffer.alloc(0), pngTail = Buffer.alloc(0), ext;
  try {
    await pipeline(body, async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > MAX_BYTES) throw Error('Görsel 128 MB sınırını aşıyor.');
        if (head.length < 4096) head = Buffer.concat([head, Buffer.from(chunk.subarray(0, 4096 - head.length))]);
        if (head.length === 4096 && !ext) ext = imageExtension(head);
        if (head.subarray(0, 8).equals(PNG))
          pngTail = Buffer.concat([pngTail, chunk.subarray(-64)]).subarray(-64);
        hash?.update(chunk);
        yield chunk;
      }
    }, fs.createWriteStream(partial, { flags: 'wx' }), { signal });
    ext ||= imageExtension(head);
    if (ext === '.png' && (size < 45 || head.toString('ascii', 12, 16) !== 'IHDR' || !pngTail.includes(PNG_END)))
      throw Error('PNG dosyası eksik veya bozuk.');
    const stem = safeStem(finalURL);
    const fingerprint = hash && JSON.stringify([stem.toLowerCase() + ext, size, hash.digest('hex')]);
    if (seen?.has(fingerprint)) return false;
    signal.throwIfAborted();
    const prefix = seen ? String(number).padStart(4, '0') + ' - ' : '';
    for (let i = 1; i <= 1000; i++) {
      const name = prefix + (i === 1 ? stem : `${stem} (${i})`) + ext;
      try {
        await fsp.copyFile(partial, path.join(directory, name), fs.constants.COPYFILE_EXCL);
        seen?.add(fingerprint);
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    throw Error('Görsele uygun bir dosya adı bulunamadı.');
  } finally {
    if (!body.readableEnded) cancel();
    await fsp.unlink(partial).catch(() => {});
  }
}

async function downloadImages(entries, directory, options) {
  let next = 0, saved = 0, duplicates = 0, failedCount = 0, order = 1;
  const { seen, signal } = options;
  const outcomes = [];
  const marker = path.join(directory, ACTIVE_MARKER);
  async function run() {
    while (next < entries.length && !signal.aborted) {
      const index = next++;
      const entry = entries[index];
      const number = entry.order || order;
      try {
        if (await saveImage(entry, directory, options, seen, number)) {
          saved++;
          order++;
        } else {
          duplicates++;
        }
        outcomes[index] = true;
      } catch (error) {
        if (!signal.aborted) {
          const reason = error.name === 'TimeoutError' ? 'İstek zaman aşımına uğradı.'
            : error.code ? 'Görsel aktarımı tamamlanamadı.' : error.message;
          failedCount++;
          outcomes[index] = { ...entry, reason, order: seen ? number : undefined };
          order++;
        }
      }
      options.onProgress?.({ saved, duplicates, failed: failedCount });
      const now = new Date();
      await fsp.utimes(marker, now, now).catch(() => {});
    }
  }
  // Only collections publish in selection order. Keep direct downloads concurrent.
  await Promise.all(Array.from({ length: Math.min(seen ? 1 : 3, entries.length) }, run));
  return {
    saved, duplicates,
    failed: outcomes.filter((result) => result && result !== true),
    remaining: entries.flatMap((entry, index) => outcomes[index] === true ? [] : [outcomes[index] || entry]),
  };
}

module.exports = { createFolder, folderIdentity, lockRetryFolder, downloadImages, releaseFolder, imageTitle };
