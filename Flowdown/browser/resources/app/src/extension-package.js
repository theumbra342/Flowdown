'use strict';
const crypto = require('node:crypto'),
  https = require('node:https');
const MAX = 200 * 1024 * 1024;
function extensionId(input) {
  const value = String(input || '').trim();
  if (/^[a-p]{32}$/.test(value)) return value;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error('Chrome Web Mağazası bağlantısını veya 32 harfli eklenti kimliğini gir.');
  }
  const valid =
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    ((url.hostname === 'chromewebstore.google.com' && url.pathname.startsWith('/detail/')) ||
      (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore/detail/')));
  const id = url.pathname.replace(/\/$/, '').split('/').pop();
  if (!valid || !/^[a-p]{32}$/.test(id || ''))
    throw Error('Geçerli bir Chrome Web Mağazası eklenti sayfası gir.');
  return id;
}
function storeId(input) {
  try {
    return extensionId(input);
  } catch {
    return '';
  }
}
function fields(buffer) {
  let offset = 0,
    count = 0;
  const map = new Map();
  function varint() {
    let n = 0,
      factor = 1;
    for (let i = 0; i < 8; i++) {
      if (offset >= buffer.length) throw Error('Eksik CRX başlığı.');
      const b = buffer[offset++];
      n += (b & 127) * factor;
      if (!Number.isSafeInteger(n)) throw Error('Geçersiz CRX sayısı.');
      if (!(b & 128)) return n;
      factor *= 128;
    }
    throw Error('Geçersiz CRX sayısı.');
  }
  while (offset < buffer.length) {
    if (++count > 10000) throw Error('CRX başlığı çok karmaşık.');
    const tag = varint(),
      field = Math.floor(tag / 8),
      wire = tag % 8;
    if (!field) throw Error('Geçersiz CRX alanı.');
    let value;
    if (wire === 2) {
      const size = varint();
      if (size > buffer.length - offset) throw Error('Eksik CRX alanı.');
      value = buffer.subarray(offset, offset + size);
      offset += size;
    } else if (wire === 0) value = varint();
    else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > buffer.length) throw Error('Eksik CRX alanı.');
      continue;
    } else throw Error('Desteklenmeyen CRX alanı.');
    const values = map.get(field) || [];
    values.push(value);
    map.set(field, values);
  }
  return map;
}
const one = (map, key) => {
  const values = map.get(key);
  if (values?.length !== 1 || !Buffer.isBuffer(values[0])) throw Error('Geçersiz CRX imza alanı.');
  return values[0];
};
const idFor = (bytes) =>
  Buffer.from(bytes)
    .toString('hex')
    .replace(/[0-9a-f]/g, (n) => String.fromCharCode(97 + parseInt(n, 16)));
function verifyCRX(buffer, expectedId = '') {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length < 16 ||
    buffer.length > MAX ||
    buffer.toString('ascii', 0, 4) !== 'Cr24'
  )
    throw Error('Geçerli bir CRX paketi değil.');
  if (buffer.readUInt32LE(4) !== 3) throw Error('Yalnız imzalı CRX3 paketleri destekleniyor.');
  const length = buffer.readUInt32LE(8);
  if (length > 4 * 1024 * 1024 || length > buffer.length - 16)
    throw Error('Geçersiz CRX başlık boyutu.');
  const header = fields(buffer.subarray(12, 12 + length)),
    signed = one(header, 10000),
    rawId = one(fields(signed), 1);
  if (rawId.length !== 16) throw Error('Geçersiz eklenti kimliği.');
  const id = idFor(rawId);
  if (expectedId && id !== expectedId)
    throw Error('İndirilen paket seçtiğin eklentiyle eşleşmiyor.');
  const zip = buffer.subarray(12 + length);
  if (zip.readUInt32LE(0) !== 0x04034b50) throw Error('CRX içinde ZIP arşivi yok.');
  const size = Buffer.alloc(4);
  size.writeUInt32LE(signed.length);
  const prefix = Buffer.from('CRX3 SignedData\0');
  let publicKey = null;
  for (const type of [2, 3]) {
    const proofs = header.get(type) || [];
    if (proofs.length > 20) throw Error('Çok fazla CRX imzası.');
    for (const proof of proofs) {
      const data = fields(proof),
        key = one(data, 1),
        signature = one(data, 2);
      if (!crypto.createHash('sha256').update(key).digest().subarray(0, 16).equals(rawId)) continue;
      try {
        const parsed = crypto.createPublicKey({ key, format: 'der', type: 'spki' });
        if (parsed.asymmetricKeyType !== (type === 2 ? 'rsa' : 'ec')) continue;
        const verifier = crypto.createVerify('sha256');
        verifier.update(prefix);
        verifier.update(size);
        verifier.update(signed);
        verifier.update(zip);
        if (
          verifier.verify(
            { key: parsed, ...(type === 2 ? { padding: crypto.constants.RSA_PKCS1_PADDING } : {}) },
            signature,
          )
        )
          publicKey = key.toString('base64');
      } catch {}
    }
  }
  if (!publicKey) throw Error('CRX imzası doğrulanamadı; paket bozuk veya değiştirilmiş.');
  return { id, publicKey, zip };
}
function allowedDownload(url) {
  try {
    const value = new URL(url);
    return (
      value.protocol === 'https:' &&
      !value.username &&
      !value.password &&
      !value.port &&
      ['google.com', 'googleusercontent.com', 'gvt1.com', 'gvt2.com'].some(
        (host) => value.hostname === host || value.hostname.endsWith('.' + host),
      )
    );
  } catch {
    return false;
  }
}
function fetchPackage(id, version = process.versions.chrome || '145.0.0.0') {
  if (!/^[a-p]{32}$/.test(id)) return Promise.reject(Error('Geçersiz eklenti kimliği.'));
  const url = new URL('https://clients2.google.com/service/update2/crx');
  url.searchParams.set('response', 'redirect');
  url.searchParams.set('prodversion', version);
  url.searchParams.set('acceptformat', 'crx3');
  url.searchParams.set('x', 'id=' + id + '&installsource=ondemand&uc');
  return new Promise((resolve, reject) => {
    let current,
      settled = false;
    const timeout = setTimeout(
      () => finish(Error('Mağaza indirmesi zaman aşımına uğradı.')),
      90000,
    );
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) current?.destroy();
      error ? reject(error) : resolve(value);
    }
    function get(address, redirects = 0) {
      if (!allowedDownload(address) || redirects > 5) {
        finish(Error('Mağaza güvenli olmayan bir indirme adresi döndürdü.'));
        return;
      }
      current = https.get(
        address,
        { timeout: 20000, headers: { 'User-Agent': 'AkisIndir/1.27 extension-installer' } },
        (response) => {
          if (
            [301, 302, 303, 307, 308].includes(response.statusCode) &&
            response.headers.location
          ) {
            response.resume();
            get(new URL(response.headers.location, address).href, redirects + 1);
            return;
          }
          if (response.statusCode !== 200) {
            response.resume();
            finish(
              Error(
                response.statusCode === 204
                  ? 'Bu eklenti indirilemiyor; kaldırılmış, ücretli veya tarayıcı sürümüyle uyumsuz olabilir.'
                  : 'Mağaza indirme hatası: HTTP ' + response.statusCode,
              ),
            );
            return;
          }
          const chunks = [];
          let size = 0;
          response.on('data', (data) => {
            size += data.length;
            if (size > MAX) {
              finish(Error('Eklenti 200 MB sınırını aşıyor.'));
              return;
            }
            chunks.push(data);
          });
          response.on('end', () => finish(null, Buffer.concat(chunks)));
          response.on('error', finish);
        },
      );
      current.on('timeout', () => finish(Error('Mağaza sunucusu yanıt vermedi.')));
      current.on('error', finish);
    }
    get(url.href);
  });
}
module.exports = { extensionId, storeId, verifyCRX, fetchPackage, allowedDownload };
