'use strict';
const { pool, kind } = require('./stream-probe');
const { accessError, requestOrigin } = require('./media-access');
const LIMIT = 32768;

function signature(bytes) {
  const text = bytes.toString('utf8');
  const manifest = kind(text);
  if (manifest)
    return {
      kind: manifest,
      mime: manifest === 'HLS' ? 'application/vnd.apple.mpegurl' : 'application/dash+xml',
    };
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 4, 8) === 'ftyp' &&
    bytes.readUInt32BE(0) >= 12 &&
    !/^(avif|avis|heic|heix|mif1|msf1)$/.test(bytes.toString('ascii', 8, 12))
  )
    return { kind: 'Dosya', mime: 'video/mp4' };
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3)
    return {
      kind: 'Dosya',
      mime: text.includes('matroska') ? 'video/x-matroska' : 'video/webm',
    };
  if (bytes.toString('ascii', 0, 4) === 'OggS') return { kind: 'Dosya', mime: 'audio/ogg' };
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WAVE'
  )
    return { kind: 'Dosya', mime: 'audio/wav' };
  if (
    bytes.toString('ascii', 0, 3) === 'ID3' ||
    (bytes.length >= 3 &&
      bytes[0] === 255 &&
      (bytes[1] & 0xe0) === 0xe0 &&
      (bytes[1] & 6) !== 0)
  )
    return { kind: 'Dosya', mime: 'audio/mpeg' };
  return null;
}

async function probeOpaque(
  tab,
  item,
  withSession,
  { signal, request = (options) => require('electron').net.request(options) } = {},
) {
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason || Error('Doğrulama iptal edildi.'));
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(
    () => controller.abort(Error('Kaynak doğrulaması zaman aşımına uğradı.')),
    8000,
  );
  if (signal?.aborted) cancel();
  try {
    return await pool.run(
      item.url,
      () =>
        new Promise((resolve, reject) => {
          let active,
            settled = false;
          const finish = (error, value) => {
            if (settled) return;
            settled = true;
            controller.signal.removeEventListener('abort', abort);
            error ? reject(error) : resolve(value);
            if (error) active?.abort();
          };
          const abort = () => {
            finish(controller.signal.reason || Error('Doğrulama iptal edildi.'));
            active?.abort();
          };
          controller.signal.addEventListener('abort', abort, { once: true });
          async function at(value, redirects = 0) {
            const url = new URL(value);
            if (
              !/^https?:$/.test(url.protocol) ||
              url.username ||
              url.password ||
              url.href.length > 16384
            )
              throw Error('Kaynak adresi geçersiz.');
            const cookies = withSession
              ? await tab.session.cookies.get({ url: url.href })
              : [];
            if (settled || controller.signal.aborted) return;
            const req = request({
              url: url.href,
              session: tab.session,
              credentials: withSession ? 'include' : 'omit',
              redirect: 'manual',
              referrerPolicy: 'unsafe-url',
            });
            active = req;
            req.setHeader('Range', 'bytes=0-' + (LIMIT - 1));
            req.setHeader('Accept-Encoding', 'identity');
            if (item.userAgent) req.setHeader('User-Agent', item.userAgent);
            if (item.referer) req.setHeader('Referer', item.referer);
            const origin = requestOrigin(item.origin);
            if (origin) req.setHeader('Origin', origin);
            const scoped = cookies
              .filter((c) => !c.partitionKey)
              .sort((a, b) => b.path.length - a.path.length);
            if (scoped.length)
              req.setHeader('Cookie', scoped.map((c) => c.name + '=' + c.value).join('; '));
            let redirected = false;
            req.on('redirect', (_status, _method, destination) => {
              try {
                const next = new URL(destination, url);
                if (
                  redirects >= 4 ||
                  (url.protocol === 'https:' && next.protocol !== 'https:')
                )
                  throw Error('Kaynak yönlendirmesi doğrulanamadı.');
                redirected = true;
                req.abort();
                at(next.href, redirects + 1).catch(finish);
              } catch (error) {
                finish(error);
                req.abort();
              }
            });
            req.on('error', () => {
              if (!redirected)
                finish(Error('Uzantısız kaynak okunamadı; sayfayı yeniden oynatıp dene.'));
            });
            req.on('login', (_info, callback) => callback());
            req.on('response', (response) => {
              const header = (name) => {
                const value = response.headers[name];
                return String(Array.isArray(value) ? value[0] || '' : value || '');
              };
              response.on('error', () => finish(Error('Kaynak yanıtı okunamadı.')));
              response.on('aborted', () => {
                if (!settled && !redirected) finish(Error('Kaynak yanıtı yarım kaldı.'));
              });
              if ([401, 403, 410].includes(response.statusCode)) {
                finish(accessError(response.statusCode, withSession));
                req.abort();
                return;
              }
              if (![200, 206].includes(response.statusCode)) {
                finish(Error('Kaynak doğrulaması başarısız: HTTP ' + response.statusCode));
                req.abort();
                return;
              }
              const range = /^bytes 0-\d+\/(\d+)$/.exec(header('content-range'));
              if (response.statusCode === 206 && !range) {
                finish(Error('Kaynak başlangıç aralığını döndürmedi.'));
                req.abort();
                return;
              }
              const chunks = [];
              let size = 0;
              function complete() {
                if (settled) return;
                const detected = signature(Buffer.concat(chunks, size));
                if (!detected)
                  finish(Error('Kaynağın medya türü doğrulanamadı; başka dosya indirilmedi.'));
                else {
                  const total = Number(range?.[1] || header('content-length'));
                  const validator = (name) => {
                    const v = header(name);
                    return v.length <= 512 && !/[\r\n]/.test(v) ? v : '';
                  };
                  finish(null, {
                    ...detected,
                    size: Number.isSafeInteger(total) && total > 0 ? total : null,
                    etag: validator('etag'),
                    modified: validator('last-modified'),
                    responseURL: url.href,
                  });
                }
              }
              response.on('data', (chunk) => {
                if (settled) return;
                const part = chunk.subarray(0, LIMIT - size);
                chunks.push(Buffer.from(part));
                size += part.length;
                if (size === LIMIT) {
                  complete();
                  req.abort();
                }
              });
              response.on('end', complete);
            });
            req.end();
          }
          if (controller.signal.aborted) abort();
          else at(item.url).catch(finish);
        }),
      { signal: controller.signal, priority: 10 },
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}
module.exports = { signature, probeOpaque, LIMIT };
