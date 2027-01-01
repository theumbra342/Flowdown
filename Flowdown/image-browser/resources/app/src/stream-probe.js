'use strict';
const { ManifestPool } = require('./manifest-pool');
const { accessError, requestOrigin } = require('./media-access');
const pool = new ManifestPool();
const MAX_ROOT = 512 * 1024,
  MAX_CHILD = 256 * 1024,
  MAX_TOTAL = 1024 * 1024;
function nativeText(tab, url, headers, withSession, signal, limit, consume) {
  return new Promise((resolve, reject) => {
    let activeRequest,
      settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      error ? reject(error) : resolve(value);
    };
    const abort = () => {
      finish(signal.reason || Error('Analiz iptal edildi.'));
      activeRequest?.abort();
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });

    async function requestAt(current, redirects = 0) {
      // Each hop gets only its own URL-scoped cookies. Never reuse a Cookie header after redirect.
      const cookies = withSession ? await tab.session.cookies.get({ url: current }) : [];
      if (settled || signal.aborted) return;
      const request = require('electron').net.request({
        url: current,
        session: tab.session,
        credentials: withSession ? 'include' : 'omit',
        redirect: 'manual',
        // The explicitly supplied player Referer must survive a CDN redirect.
        referrerPolicy: 'unsafe-url',
      });
      activeRequest = request;
      let redirecting = false;
      for (const [key, value] of Object.entries(headers)) request.setHeader(key, value);
      if (cookies.length)
        request.setHeader(
          'Cookie',
          cookies
            .filter((c) => !c.partitionKey)
            .sort((a, b) => b.path.length - a.path.length)
            .map((c) => c.name + '=' + c.value)
            .join('; '),
        );
      request.on('redirect', (_status, _method, target) => {
        try {
          const destination = new URL(target, current);
          if (
            redirects >= 8 ||
            !/^https?:$/.test(destination.protocol) ||
            destination.username ||
            destination.password
          )
            throw Error('Manifest yönlendirmesi geçersiz.');
          redirecting = true;
          request.abort();
          requestAt(destination.href, redirects + 1).catch(finish);
        } catch (error) {
          finish(error);
          request.abort();
        }
      });
      request.on('error', (error) => {
        if (!redirecting) finish(error);
      });
      request.on('login', (_info, callback) => callback());
      request.on('response', (response) => {
        response.on('error', (error) => finish(error));
        response.on('aborted', () => {
          if (!redirecting) finish(Error('Manifest isteği iptal edildi.'));
        });
        if ([401, 403].includes(response.statusCode)) {
          finish(accessError(response.statusCode, withSession));
          request.abort();
          return;
        }
        if (response.statusCode === 410) {
          finish(accessError(410, withSession));
          request.abort();
          return;
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          finish(null, null);
          request.abort();
          return;
        }
        let size = 0;
        const chunks = [];
        response.on('data', (data) => {
          if (settled) return;
          size += data.length;
          if (size > limit || !consume(data.length)) {
            finish(null, null);
            request.abort();
            return;
          }
          chunks.push(data);
        });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(null, kind(text) ? { text, url: current, requestURL: url } : null);
        });
      });
      request.end();
    }
    requestAt(url).catch(finish);
  });
}
function kind(text) {
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  if (trimmed.startsWith('#EXTM3U')) return 'HLS';
  const xml = trimmed.replace(/^(?:(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->)\s*)+/, '');
  return /^<(?:(?:[\w.-]+):)?MPD\b/.test(xml) ? 'DASH' : null;
}
function childURLs(text, base) {
  const urls = [],
    renditions = [];
  let variant = false;
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (value.startsWith('#EXT-X-STREAM-INF:')) variant = true;
    else if (value.startsWith('#EXT-X-MEDIA:')) {
      const uri = value.match(/(?:[:,])URI="([^"]+)"/);
      if (uri) renditions.push(uri[1]);
    } else if (value && !value.startsWith('#')) {
      if (variant) urls.push(value);
      variant = false;
    }
  }
  return [
    ...new Set(
      [...urls, ...renditions]
        .map((value) => {
          try {
            const u = new URL(value, base);
            return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : null;
          } catch {
            return null;
          }
        })
        .filter(Boolean),
    ),
  ].slice(0, 80);
}
async function manifestText(
  tab,
  item,
  withSession,
  { signal, observedManifest, refresh = false } = {},
) {
  if (!['HLS', 'DASH'].includes(item.kind)) return null;
  const controller = new AbortController(),
    timeout = setTimeout(() => controller.abort(Error('Manifest zaman aşımı.')), 8000);
  const cancel = () => controller.abort(signal.reason || Error('Analiz iptal edildi.'));
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  const local = new Map();
  let consumed = 0;
  function fetchText(url, limit, priority) {
    if (local.has(url)) return local.get(url);
    const pending = pool.run(
      url,
      async () => {
        // Reuse only the exact current frame's response, and only with session consent.
        const observed = withSession && !refresh ? observedManifest?.(url) : null;
        if (observed && kind(observed.text)) {
          const size = Buffer.byteLength(observed.text, 'utf8');
          if (size <= limit && consumed + size <= MAX_TOTAL) {
            consumed += size;
            return observed;
          }
        }
        const headers = {
          Referer: item.referer || tab.url,
          'User-Agent': item.userAgent || tab.view.webContents.getUserAgent(),
          ...(requestOrigin(item.origin) ? { Origin: requestOrigin(item.origin) } : {}),
          ...(refresh ? { 'Cache-Control': 'no-cache' } : {}),
        };
        if (process.versions.electron)
          return nativeText(tab, url, headers, withSession, controller.signal, limit, (n) => {
            consumed += n;
            return consumed <= MAX_TOTAL;
          });
        let current = url,
          response;
        // Electron's Response.url can retain the initial URL. Resolve redirects explicitly.
        for (let redirects = 0; redirects <= 8; redirects++) {
          response = await tab.session.fetch(current, {
            redirect: 'manual',
            credentials: withSession ? 'include' : 'omit',
            headers,
            signal: controller.signal,
          });
          if (![301, 302, 303, 307, 308].includes(response.status)) break;
          const location = response.headers.get('location');
          await response.body?.cancel();
          if (!location || redirects === 8) return null;
          const destination = new URL(location, current);
          if (
            !/^https?:$/.test(destination.protocol) ||
            destination.username ||
            destination.password
          )
            return null;
          current = destination.href;
        }
        if ([401, 403].includes(response.status)) throw accessError(response.status, withSession);
        if (response.status === 410) throw accessError(410, withSession);
        if (!response.ok || !response.body) return null;
        const reader = response.body.getReader(),
          chunks = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            consumed += value.byteLength;
            if (size > limit || consumed > MAX_TOTAL) {
              await reader.cancel();
              return null;
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock();
        }
        const text = Buffer.concat(chunks).toString('utf8');
        return kind(text) ? { text, url: current, requestURL: url } : null;
      },
      { signal: controller.signal, priority },
    );
    local.set(url, pending);
    return pending;
  }
  try {
    const root = await fetchText(item.url, MAX_ROOT, 10);
    if (!root) return null;
    const documents = [];
    if (kind(root.text) === 'HLS') {
      // Follow nested masters without cycles or an unbounded request fan-out.
      const seen = new Set([root.requestURL, root.url]);
      let pending = childURLs(root.text, root.url).map((url) => ({ url, depth: 1 }));
      let fetched = 0;
      while (pending.length && fetched < 32 && consumed < MAX_TOTAL && !controller.signal.aborted) {
        const batch = pending.splice(0, Math.min(4, 32 - fetched));
        const jobs = batch.filter((entry) => {
          if (seen.has(entry.url) || entry.depth > 4) return false;
          seen.add(entry.url);
          fetched++;
          return true;
        });
        const results = await Promise.allSettled(
          jobs.map((entry) => fetchText(entry.url, MAX_CHILD, 1)),
        );
        for (let index = 0; index < results.length; index++) {
          const result = results[index];
          if (result.status !== 'fulfilled' || !result.value) continue;
          const document = result.value;
          documents.push(document);
          const children = childURLs(document.text, document.url);
          pending.push(...children.map((url) => ({ url, depth: jobs[index].depth + 1 })));
        }
        // One level of leaf variants needs no further probing for metadata.
        if (
          documents.some((doc) => doc.text.includes('#EXT-X-ENDLIST')) &&
          !pending.some((entry) => entry.depth > 1)
        )
          break;
      }
    }
    if (signal?.aborted) throw signal.reason || Error('Analiz iptal edildi.');
    return { ...root, documents };
  } catch (error) {
    if (['SOURCE_GONE', 'SESSION_REQUIRED'].includes(error.code) || signal?.aborted) throw error;
    return null;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}
module.exports = { manifestText, childURLs, kind, pool };
