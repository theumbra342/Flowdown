// Bounded SABR controller. Only protobuf codecs are imported; media stays off the JS heap.
import { createHash } from 'node:crypto';
import { createUmpReader, integer } from './ump-reader.js';
import {
  MediaHeader,
  FormatInitializationMetadata,
  VideoPlaybackAbrRequest,
  NextRequestPolicy,
  PlaybackCookie,
  SabrContextUpdate,
  SabrContextSendingPolicy,
  StreamProtectionStatus,
  SabrRedirect,
} from 'googlevideo/protos';

export function endpoint(value) {
  const u = new URL(value);
  if (
    u.protocol !== 'https:' ||
    !u.hostname.endsWith('.googlevideo.com') ||
    (u.port && u.port !== '443') ||
    u.username ||
    u.password
  )
    throw Error('SABR sunucusu doğrulanamadı.');
  return u;
}
const formatId = (t) => ({
  itag: t.itag,
  lastModified: String(t.lastModified),
  xtags: t.xtags || '',
});
const key = (f) => `${f?.itag}:${f?.lastModified}:${f?.xtags || ''}`;
async function networkWait(operation, controller) {
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    return await operation();
  } finally {
    clearTimeout(timer);
  }
}
function number(value, maximum = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > maximum)
    throw Error('SABR sayısal alanı geçersiz.');
  return n;
}

export function cookieHeader(cookies, url, now = Date.now() / 1000) {
  const u = endpoint(url);
  const header = cookies
    .filter((c) => {
      const domain = String(c.domain || '')
        .replace(/^\./, '')
        .toLowerCase();
      return (
        domain &&
        (u.hostname === domain ||
          (c.includeSubdomains && u.hostname.endsWith('.' + domain))) &&
        (!c.expires || c.expires > now) &&
        !c.partitioned &&
        (u.pathname === c.path ||
          u.pathname.startsWith((c.path || '/').replace(/\/$/, '') + '/')) &&
        /^[!#$%&'*+.^_`|~\w-]+$/.test(c.name) &&
        typeof c.value === 'string' &&
        !/[;\r\n\x00-\x1f\x7f]/.test(c.value)
      );
    })
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
  if (header.length > 8192) throw Error('SABR çerez başlığı çok büyük.');
  return header;
}

export async function runSabr(
  plan,
  secret,
  {
    fetch: request = fetch,
    write,
    progress = () => {},
    cookies = [],
    userAgent = '',
    referer = '',
    rate = 0,
  } = {},
) {
  if (plan.version !== 5 || plan.kind !== 'SABR' || !/^[\w-]{11}$/.test(plan.videoId))
    throw Error('SABR planı geçersiz.');
  const duration = number(Math.round(plan.duration * 1000), 86400000);
  const tracks = plan.formats.map((t) => ({
    ...t,
    cursor: 0,
    initialized: false,
    firstSequence: null,
    lastSequence: null,
    recent: new Map(),
    bytes: 0,
  }));
  if (
    !duration ||
    tracks.length < 1 ||
    tracks.length > 2 ||
    new Set(tracks.map((t) => t.type)).size !== tracks.length ||
    tracks.some((t) => !['audio', 'video'].includes(t.type))
  )
    throw Error('SABR iz seçimi geçersiz.');
  const chosen = new Map(tracks.map((t) => [key(formatId(t)), t]));
  if (chosen.size !== tracks.length) throw Error('SABR iz kimlikleri belirsiz.');
  const config = Buffer.from(secret.config || '', 'base64');
  if (!config.length || config.length > 49152 || !secret.clientInfo?.clientVersion)
    throw Error('SABR oturum yapılandırması eksik.');
  const headers = new Map(),
    contexts = new Map(),
    active = new Set(),
    identities = new Set();
  let url = endpoint(plan.url),
    policy,
    downloaded = 0,
    idle = 0,
    redirects = 0,
    lastProgress = 0;
  const started = Date.now();
  const done = () => tracks.every((t) => t.initialized && t.cursor >= duration - 350);
  const identity = (id) => {
    if (id && id !== plan.videoId) throw Error('SABR başka video döndürdü.');
  };
  function header(data) {
    identity(data.videoId);
    const id = data.formatId || { itag: data.itag, lastModified: data.lmt, xtags: data.xtags };
    const track = chosen.get(key(id));
    const headerId = number(data.headerId, 0xffffffff);
    if (headers.has(headerId) || headers.size >= 32)
      throw Error('SABR açık parça sınırı/kimliği geçersiz.');
    if (!data.videoId && !identities.has(key(id)))
      throw Error('SABR medya kimliği doğrulanamadı.');
    if (data.compressionAlgorithm)
      throw Error('SABR sıkıştırılmış parça henüz desteklenmiyor.');
    const init = data.isInitSeg === true;
    const sequence = number(data.sequenceNumber, 0x7fffffff);
    const start = number(data.startMs),
      length = number(data.durationMs);
    const expected = number(data.contentLength, 64 * 1024 * 1024);
    const signature = init ? 'init' : `${sequence}:${start}:${length}`;
    const duplicate = track?.recent.get(signature);
    if (track && [...headers.values()].some((h) => h.track === track))
      throw Error('SABR aynı izde örtüşen parça gönderdi.');
    if (
      track &&
      !init &&
      !duplicate &&
      (!track.initialized ||
        Math.abs(start - track.cursor) > 100 ||
        !length ||
        length > 300000 ||
        (track.lastSequence !== null && sequence <= track.lastSequence))
    )
      throw Error('SABR parça sırasında boşluk/değişiklik var; eksik dosya tamamlanmadı.');
    if (track?.initialized && init && !duplicate)
      throw Error('SABR başlangıç parçası değişti.');
    headers.set(headerId, {
      track,
      init,
      sequence,
      start,
      length,
      expected,
      signature,
      duplicate,
      size: 0,
      hash: createHash('sha256'),
    });
  }
  async function media(h, bytes) {
    if (!h) throw Error('UMP medya başlığı eksik.');
    h.size += bytes.length;
    if (h.size > 64 * 1024 * 1024 || (h.expected && h.size > h.expected))
      throw Error('SABR parça boyutu tutarsız.');
    h.hash.update(bytes);
    if (h.track && !h.duplicate) {
      await write(h.track.id, bytes);
      h.track.bytes += bytes.length;
      downloaded += bytes.length;
      if (rate > 0) {
        const wait = (downloaded / rate) * 1000 - (Date.now() - started);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      }
      if (Date.now() - lastProgress >= 250) {
        progress({
          downloaded,
          speed: (downloaded * 1000) / Math.max(1, Date.now() - started),
          percent: Math.min(95, (Math.min(...tracks.map((t) => t.cursor)) / duration) * 95),
        });
        lastProgress = Date.now();
      }
    }
  }
  function end(bytes) {
    const id = integer(bytes);
    if (!id || id.length !== bytes.length) throw Error('UMP bitiş kimliği geçersiz.');
    const h = headers.get(id.value);
    if (!h || !h.size || (h.expected && h.size !== h.expected))
      throw Error('SABR parçası eksik.');
    const digest = h.hash.digest('hex');
    if (h.duplicate && h.duplicate !== digest)
      throw Error('SABR tekrar parçasının içeriği değişti.');
    if (h.track && !h.duplicate) {
      h.track.initialized = true;
      if (!h.init) {
        h.track.cursor = h.start + h.length;
        h.track.firstSequence ??= h.sequence;
        h.track.lastSequence = h.sequence;
      }
      h.track.recent.set(h.signature, digest);
      // Retain init identity plus a bounded replay window, never the whole download history.
      if (h.track.recent.size > 65)
        h.track.recent.delete([...h.track.recent.keys()].find((k) => k !== 'init'));
    }
    headers.delete(id.value);
  }
  function control(type, bytes) {
    if (type === 20) return header(MediaHeader.decode(bytes));
    if (type === 22) return end(bytes);
    if (type === 42) {
      const m = FormatInitializationMetadata.decode(bytes);
      identity(m.videoId);
      if (chosen.has(key(m.formatId))) {
        if (m.videoId !== plan.videoId) throw Error('SABR format kimliği eksik.');
        if (m.endTimeMs && Math.abs(number(m.endTimeMs) - duration) > 500)
          throw Error('SABR format süresi seçilen videoyla eşleşmiyor.');
        identities.add(key(m.formatId));
      }
    } else if (type === 35) {
      policy = NextRequestPolicy.decode(bytes);
      identity(policy.videoId);
    } else if (type === 43) {
      if (++redirects > 4) throw Error('SABR yönlendirme sınırı aşıldı.');
      url = endpoint(SabrRedirect.decode(bytes).url);
    } else if (type === 57) {
      const c = SabrContextUpdate.decode(bytes);
      if (c.writePolicy !== 2 || !contexts.has(c.type)) contexts.set(c.type, c);
      if (
        contexts.size > 32 ||
        [...contexts.values()].reduce((n, v) => n + v.value.length, 0) > 262144
      )
        throw Error('SABR bağlam sınırı aşıldı.');
      if (c.sendByDefault) active.add(c.type);
    } else if (type === 59) {
      const p = SabrContextSendingPolicy.decode(bytes);
      p.startPolicy.forEach((t) => active.add(t));
      p.stopPolicy.forEach((t) => active.delete(t));
      p.discardPolicy.forEach((t) => {
        contexts.delete(t);
        active.delete(t);
      });
      if (active.size > 64) throw Error('SABR bağlam ilkesi sınırı aşıldı.');
    } else if (type === 58) {
      if (StreamProtectionStatus.decode(bytes).status >= 2)
        throw Error(
          'SABR sunucusu oynatma doğrulaması/PO token istiyor; bu oturum yerel olarak indirilemiyor. yt-dlp yöntemini dene.',
        );
    } else if ([10, 11, 12, 44, 45, 46].includes(type))
      throw Error(
        'SABR sunucusu desteklenmeyen/korumalı yanıt verdi; videoyu yeniden yakala veya yt-dlp kullan.',
      );
  }
  function body() {
    return VideoPlaybackAbrRequest.encode({
      clientAbrState: {
        playerTimeMs: String(Math.min(...tracks.map((t) => t.cursor))),
        enabledTrackTypesBitfield: tracks.some((t) => t.type === 'video') ? 0 : 1,
        playbackRate: 1,
        bandwidthEstimate: '10000000',
        clientViewportWidth: tracks.find((t) => t.type === 'video')?.width || 0,
        clientViewportHeight: tracks.find((t) => t.type === 'video')?.height || 0,
      },
      preferredAudioFormatIds: tracks.filter((t) => t.type === 'audio').map(formatId),
      preferredVideoFormatIds: tracks.filter((t) => t.type === 'video').map(formatId),
      preferredSubtitleFormatIds: [],
      field1000: [],
      selectedFormatIds: tracks.filter((t) => identities.has(key(formatId(t)))).map(formatId),
      videoPlaybackUstreamerConfig: config,
      streamerContext: {
        clientInfo: secret.clientInfo,
        playbackCookie:
          policy?.playbackCookie && PlaybackCookie.encode(policy.playbackCookie).finish(),
        sabrContexts: [...contexts.values()].filter((c) => active.has(c.type)),
        unsentSabrContexts: [...contexts.keys()].filter((t) => !active.has(t)),
      },
      bufferedRanges: tracks
        .filter((t) => t.cursor)
        .map((t) => ({
          formatId: formatId(t),
          startTimeMs: '0',
          durationMs: String(t.cursor),
          startSegmentIndex: t.firstSequence,
          endSegmentIndex: t.lastSequence,
          timeRange: { startTicks: '0', durationTicks: String(t.cursor), timescale: 1000 },
        })),
    }).finish();
  }
  for (let rn = 0; !done() && rn < 10000; rn++) {
    const before = tracks.reduce((n, t) => n + t.cursor, 0);
    const target = new URL(url);
    target.searchParams.set('rn', String(rn));
    const cookie = cookieHeader(cookies, target.href);
    const requestHeaders = {
      'content-type': 'application/x-protobuf',
      accept: 'application/vnd.yt-ump',
      'accept-encoding': 'identity',
    };
    if (cookie) requestHeaders.cookie = cookie;
    if (userAgent && !/[\r\n]/.test(userAgent)) requestHeaders['user-agent'] = userAgent;
    if (
      referer &&
      /^https:\/\/([\w-]+\.)*youtube\.com\//.test(referer) &&
      !/[\r\n]/.test(referer)
    ) {
      requestHeaders.referer = referer;
      requestHeaders.origin = new URL(referer).origin;
    }
    if (
      typeof secret.visitorData === 'string' &&
      /^[A-Za-z0-9_%+/=-]{1,8192}$/.test(secret.visitorData)
    )
      requestHeaders['x-goog-visitor-id'] = secret.visitorData;
    const controller = new AbortController();
    const response = await networkWait(
      () =>
        request(target.href, {
          method: 'POST',
          headers: requestHeaders,
          body: body(),
          redirect: 'manual',
          signal: controller.signal,
        }),
      controller,
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      if (++redirects > 4) throw Error('SABR yönlendirme sınırı aşıldı.');
      url = endpoint(new URL(response.headers.get('location'), target).href);
      continue;
    }
    if (
      !response.ok ||
      !/^application\/(?:vnd\.yt-ump|octet-stream)(?:;|$)/i.test(
        response.headers.get('content-type') || '',
      )
    ) {
      await response.body?.cancel();
      if (response.status === 403)
        throw Error(
          'SABR sunucusu aktarım iznini reddetti (403). Bu oturumda ek oynatma doğrulaması gerekebilir; yt-dlp yöntemini dene.',
        );
      throw Error(
        `SABR aktarımı başarısız (HTTP ${response.status}). Videoyu yeniden yakala.`,
      );
    }
    let metadata = [],
      size = 0,
      prefix = [],
      mediaHeader,
      responseBytes = 0;
    const reader = createUmpReader(
      async (type, chunk, first, final) => {
        if (first) {
          metadata = [];
          size = 0;
          prefix = [];
          mediaHeader = undefined;
        }
        if (type === 21) {
          let offset = 0;
          while (mediaHeader === undefined && offset < chunk.length) {
            prefix.push(chunk[offset++]);
            const id = integer(prefix);
            if (id) {
              mediaHeader = headers.get(id.value);
              if (!mediaHeader) throw Error('UMP medya kimliği bilinmiyor.');
            }
          }
          if (mediaHeader !== undefined) await media(mediaHeader, chunk.subarray(offset));
          if (final && mediaHeader === undefined) throw Error('UMP medya kimliği eksik.');
        } else if ([20, 22, 35, 42, 43, 57, 58, 59, 10, 11, 12, 44, 45, 46].includes(type)) {
          size += chunk.length;
          if (size > 65536) throw Error('SABR kontrol verisi çok büyük.');
          metadata.push(Buffer.from(chunk));
          if (final) control(type, Buffer.concat(metadata, size));
        }
      },
      { maxPart: 64 * 1024 * 1024 },
    );
    const stream = response.body?.getReader();
    if (!stream) throw Error('SABR yanıt gövdesi eksik.');
    try {
      for (;;) {
        const { value, done: ended } = await networkWait(() => stream.read(), controller);
        if (ended) break;
        responseBytes += value.length;
        if (responseBytes > 128 * 1024 * 1024) throw Error('SABR yanıt sınırı aşıldı.');
        await reader.push(value);
      }
      reader.finish();
      if (headers.size) throw Error('SABR yanıtında tamamlanmamış medya var.');
    } finally {
      await stream.cancel().catch(() => {});
      stream.releaseLock();
    }
    if (tracks.reduce((n, t) => n + t.cursor, 0) === before) idle++;
    else idle = 0;
    if (idle >= 3) throw Error('SABR sunucusundan yeni parça alınamadı.');
    if (!done() && policy?.backoffTimeMs)
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(number(policy.backoffTimeMs), 10000)),
      );
  }
  if (!done()) throw Error('SABR istek sınırı aşıldı; kayıt tamamlanmadı.');
  progress({ downloaded, percent: 95, speed: 0 });
  return tracks.map((t) => ({ id: t.id, bytes: t.bytes, durationMs: t.cursor }));
}
