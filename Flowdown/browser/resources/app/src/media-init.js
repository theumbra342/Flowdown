// Bounded container metadata reader. No codec decoding, network access or media recording.
function installMediaInit() {
  if (globalThis.__akisMediaInit) return;
  const LIMIT = 262144,
    MAX_BOXES = 2048,
    MAX_TRACKS = 16;
  const text = (a, start, count) => String.fromCharCode(...a.subarray(start, start + count));
  function need(a, p, n) {
    if (p < 0 || p + n > a.length) throw Error('truncated-field');
  }
  function u32(a, p) {
    need(a, p, 4);
    return a[p] * 16777216 + (a[p + 1] << 16) + (a[p + 2] << 8) + a[p + 3];
  }
  function u64(a, p) {
    const n = u32(a, p) * 4294967296 + u32(a, p + 4);
    if (!Number.isSafeInteger(n)) throw Error('unsafe-integer');
    return n;
  }
  function boxes(a, start = 0, end = a.length) {
    const result = [];
    for (let p = start; p < end; ) {
      need(a, p, 8);
      let size = u32(a, p),
        header = 8;
      if (size === 1) {
        size = u64(a, p + 8);
        header = 16;
      }
      if (!size) size = end - p;
      if (size < header || p + size > end || result.length >= MAX_BOXES) throw Error('invalid-box');
      result.push({ type: text(a, p + 4, 4), data: a.subarray(p + header, p + size) });
      p += size;
    }
    return result;
  }
  const child = (a, type) => boxes(a).find((b) => b.type === type)?.data;
  function mp4Init(a) {
    const tracks = [],
      defaults = {};
    const entries = boxes(a);
    for (const box of entries.filter((b) => b.type === 'trak')) {
      if (tracks.length >= MAX_TRACKS) throw Error('track-limit');
      const tk = child(box.data, 'tkhd'),
        mdia = child(box.data, 'mdia');
      if (!tk || !mdia) throw Error('missing-track');
      const md = child(mdia, 'mdhd'),
        hd = child(mdia, 'hdlr'),
        minf = child(mdia, 'minf');
      if (!md || !hd || !minf || tk[0] > 1 || md[0] > 1) throw Error('unsupported-track');
      const id = u32(tk, tk[0] ? 20 : 12),
        timescale = u32(md, md[0] ? 20 : 12);
      const kind = text(hd, 8, 4),
        stbl = child(minf, 'stbl');
      const stsd = stbl && child(stbl, 'stsd');
      if (!stsd || !timescale || !id || tracks.some((t) => t.id === id))
        throw Error('invalid-track');
      const count = u32(stsd, 4),
        samples = boxes(stsd, 8);
      if (!count || count > 16 || samples.length !== count) throw Error('sample-entry-limit');
      const sample = samples[0];
      const video = kind === 'vide',
        audio = kind === 'soun';
      const track = {
        id,
        type: video ? 'video' : audio ? 'audio' : 'other',
        codec: sample.type,
        timescale,
        protected: ['encv', 'enca'].includes(sample.type),
        width: 0,
        height: 0,
      };
      if (video) {
        need(sample.data, 24, 4);
        const d = new DataView(sample.data.buffer, sample.data.byteOffset, sample.data.byteLength);
        track.width = d.getUint16(24);
        track.height = d.getUint16(26);
      }
      if (audio) {
        need(sample.data, 16, 12);
        track.channels = new DataView(
          sample.data.buffer,
          sample.data.byteOffset,
          sample.data.byteLength,
        ).getUint16(16);
        track.sampleRate = u32(sample.data, 24) / 65536;
      }
      tracks.push(track);
    }
    const mvex = entries.find((b) => b.type === 'mvex');
    if (mvex)
      for (const b of boxes(mvex.data).filter((b) => b.type === 'trex'))
        defaults[u32(b.data, 4)] = u32(b.data, 12);
    if (!tracks.length) throw Error('missing-tracks');
    return { tracks, defaults };
  }
  function fragments(a, tracks, defaults) {
    const results = [],
      list = boxes(a),
      seq = list.find((b) => b.type === 'mfhd');
    for (const traf of list.filter((b) => b.type === 'traf')) {
      const parts = boxes(traf.data),
        head = parts.find((b) => b.type === 'tfhd')?.data;
      const decode = parts.find((b) => b.type === 'tfdt')?.data;
      if (!head || !decode) continue;
      const id = u32(head, 4),
        track = tracks.find((t) => t.id === id);
      if (!track || decode[0] > 1) continue;
      const flags = u32(head, 0) & 0xffffff;
      let p = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
      const duration = flags & 8 ? u32(head, p) : defaults[id];
      let total = 0,
        known = true;
      for (const run of parts.filter((b) => b.type === 'trun')) {
        const f = u32(run.data, 0) & 0xffffff,
          count = u32(run.data, 4);
        if (count > 16384) throw Error('sample-limit');
        p = 8 + (f & 1 ? 4 : 0) + (f & 4 ? 4 : 0);
        const stride =
          ((f & 256 ? 1 : 0) + (f & 512 ? 1 : 0) + (f & 1024 ? 1 : 0) + (f & 2048 ? 1 : 0)) * 4;
        need(run.data, p, count * stride);
        if (!(f & 256)) {
          if (!duration) known = false;
          else total += duration * count;
        } else for (let i = 0; i < count; i++) total += u32(run.data, p + i * stride);
      }
      const start = decode[0] ? u64(decode, 4) : u32(decode, 4);
      if (known && total && Number.isSafeInteger(start + total))
        results.push({
          id,
          start: start / track.timescale,
          end: (start + total) / track.timescale,
          sequence: seq ? u32(seq.data, 4) : null,
          clock: 'decode',
        });
    }
    return results;
  }
  function vint(a, p, id = false) {
    if (p >= a.length) return null;
    const first = a[p];
    let n = 1,
      mask = 128;
    while (n <= 8 && !(first & mask)) {
      n++;
      mask >>= 1;
    }
    if (n > (id ? 4 : 8)) throw Error('invalid-vint');
    if (p + n > a.length) return null;
    let value = id ? first : first & (mask - 1),
      unknown = !id && value === mask - 1;
    for (let i = 1; i < n; i++) {
      value = value * 256 + a[p + i];
      unknown &&= a[p + i] === 255;
    }
    if (!unknown && !Number.isSafeInteger(value)) throw Error('unsafe-vint');
    return { value, n, unknown };
  }
  function ebmlHeader(a, p = 0) {
    const id = vint(a, p, true);
    if (!id) return null;
    const size = vint(a, p + id.n);
    if (!size) return null;
    return { type: id.value, size: size.value, unknown: size.unknown, header: id.n + size.n };
  }
  function elements(a) {
    const result = [];
    for (let p = 0; p < a.length; ) {
      const e = ebmlHeader(a, p);
      if (!e || e.unknown || p + e.header + e.size > a.length || result.length >= MAX_BOXES)
        throw Error('invalid-ebml');
      result.push({ type: e.type, data: a.subarray(p + e.header, p + e.header + e.size) });
      p += e.header + e.size;
    }
    return result;
  }
  function uint(a) {
    if (!a?.length || a.length > 8) throw Error('invalid-uint');
    let n = 0;
    for (const b of a) n = n * 256 + b;
    if (!Number.isSafeInteger(n)) throw Error('unsafe-integer');
    return n;
  }
  function webmTracks(a, scale) {
    const tracks = [];
    for (const entry of elements(a).filter((e) => e.type === 0xae)) {
      const list = elements(entry.data),
        get = (id) => list.find((e) => e.type === id)?.data;
      const id = uint(get(0xd7)),
        type = uint(get(0x83)),
        codec = get(0x86);
      if (
        !id ||
        tracks.some((t) => t.id === id) ||
        tracks.length >= MAX_TRACKS ||
        !codec ||
        codec.length > 80
      )
        throw Error('invalid-webm-track');
      const t = {
        id,
        type: type === 1 ? 'video' : type === 2 ? 'audio' : 'other',
        codec: text(codec, 0, codec.length),
        timescale: 1e9 / scale,
        width: 0,
        height: 0,
        protected: !!get(0x6d80),
      };
      const video = get(0xe0),
        audio = get(0xe1);
      if (video)
        for (const e of elements(video)) {
          if (e.type === 0xb0) t.width = uint(e.data);
          if (e.type === 0xba) t.height = uint(e.data);
        }
      if (audio)
        for (const e of elements(audio)) {
          if (e.type === 0x9f) t.channels = uint(e.data);
          if (e.type === 0xb5) {
            const d = new DataView(e.data.buffer, e.data.byteOffset, e.data.byteLength);
            t.sampleRate =
              e.data.length === 4 ? d.getFloat32(0) : e.data.length === 8 ? d.getFloat64(0) : 0;
            if (!Number.isFinite(t.sampleRate) || t.sampleRate < 0) throw Error('invalid-rate');
          }
        }
      tracks.push(t);
    }
    if (!tracks.length) throw Error('missing-tracks');
    return tracks;
  }
  function create({ retainInit = false } = {}) {
    let initialization = null;
    let format = '',
      status = 'pending',
      reason = '',
      tracks = [],
      defaults = {},
      scale = 1e6;
    let header = new Uint8Array(16),
      have = 0,
      body = null,
      filled = 0,
      remaining = 0,
      type = null;
    let generation = 0,
      visited = 0,
      peak = 16;
    function reset() {
      initialization = null;
      format = '';
      status = 'pending';
      reason = '';
      tracks = [];
      defaults = {};
      scale = 1e6;
      have = 0;
      body = null;
      filled = 0;
      remaining = 0;
      type = null;
      visited = 0;
    }
    function fail(message) {
      initialization = null;
      status = 'unsupported';
      reason = message;
      body = null;
      have = 0;
      remaining = 0;
    }
    function snapshot() {
      return {
        format,
        status,
        reason,
        generation,
        tracks: tracks.map((t) => ({ ...t })),
        retainedBytes:
          (body?.length || 0) +
          (initialization && initialization !== body ? initialization.length : 0) +
          16,
        peakBytes: peak,
      };
    }
    function complete(events) {
      if (format === 'mp4' && type === 'moov') {
        const parsed = mp4Init(body);
        if (retainInit && body.length <= LIMIT - 8) initialization = body;
        tracks = parsed.tracks;
        defaults = parsed.defaults;
        status = 'ready';
        reason = '';
        generation++;
        events.push({ kind: 'init', generation, format, tracks: tracks.map((t) => ({ ...t })) });
      } else if (format === 'mp4' && type === 'moof') {
        events.push({ kind: 'media', generation, tracks: fragments(body, tracks, defaults) });
      } else if (format === 'webm' && type === 0x1549a966) {
        const value = elements(body).find((e) => e.type === 0x2ad7b1);
        if (value) {
          scale = uint(value.data);
          if (!scale) throw Error('invalid-timescale');
        }
      } else if (format === 'webm' && type === 0x1654ae6b) {
        tracks = webmTracks(body, scale);
        status = 'ready';
        reason = '';
        generation++;
        events.push({ kind: 'init', generation, format, tracks: tracks.map((t) => ({ ...t })) });
      } else if (format === 'webm' && type === 0x1a45dfa3) {
        const doc = elements(body).find((e) => e.type === 0x4282)?.data;
        if (!doc || text(doc, 0, doc.length) !== 'webm') throw Error('unsupported-ebml-doctype');
      }
      body = null;
      filled = 0;
      type = null;
    }
    function push(value) {
      const events = [];
      if (status === 'unsupported') return { ...snapshot(), events };
      try {
        let a;
        if (value instanceof ArrayBuffer) a = new Uint8Array(value);
        else if (
          ArrayBuffer.isView(value) &&
          !(typeof SharedArrayBuffer !== 'undefined' && value.buffer instanceof SharedArrayBuffer)
        )
          a = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        else throw Error('unsupported-buffer');
        let p = 0;
        visited = 0;
        while (p < a.length) {
          if (remaining) {
            const count = Math.min(remaining, a.length - p);
            if (body) {
              body.set(a.subarray(p, p + count), filled);
              filled += count;
            }
            remaining -= count;
            p += count;
            if (!remaining) complete(events);
            continue;
          }
          header[have++] = a[p++];
          if (!format && have >= 4) {
            if (u32(header, 0) === 0x1a45dfa3) format = 'webm';
            else if (have >= 8)
              format = [
                'ftyp',
                'styp',
                'moov',
                'moof',
                'mdat',
                'free',
                'skip',
                'wide',
                'sidx',
              ].includes(text(header, 4, 4))
                ? 'mp4'
                : '';
            if (!format && have >= 8) throw Error('unknown-container');
          }
          if (!format) continue;
          let size, n;
          if (format === 'mp4') {
            if (have < 8) continue;
            size = u32(header, 0);
            n = size === 1 ? 16 : 8;
            if (have < n) continue;
            if (size === 1) size = u64(header, 8);
            type = text(header, 4, 4);
            if (!size) throw Error('unbounded-box');
          } else {
            const e = ebmlHeader(header.subarray(0, have));
            if (!e) continue;
            n = e.header;
            size = n + e.size;
            type = e.type;
            if (type === 0x18538067) {
              have = 0;
              continue;
            } // Segment is a container, often unknown length.
            if (e.unknown) throw Error('unbounded-ebml-element');
          }
          if (++visited > MAX_BOXES || size < n) throw Error('invalid-size');
          const capture =
            format === 'mp4'
              ? ['moov', 'moof'].includes(type)
              : [0x1a45dfa3, 0x1549a966, 0x1654ae6b].includes(type);
          if (capture && size - n > LIMIT) throw Error('metadata-limit');
          if (type === 'moov' || type === 0x1654ae6b) events.push({ kind: 'init-start' });
          remaining = size - n;
          if (
            type === 'moov' ||
            (initialization && initialization.length + (capture ? remaining : 0) > LIMIT)
          )
            initialization = null;
          body = capture ? new Uint8Array(remaining) : null;
          filled = 0;
          peak = Math.max(peak, (body?.length || 0) + (initialization?.length || 0) + 16);
          have = 0;
          if (!remaining) complete(events);
        }
      } catch (error) {
        fail(error.message);
        events.length = 0;
      }
      return { ...snapshot(), events };
    }
    return {
      push,
      initialization() {
        if (!initialization || format !== 'mp4' || status !== 'ready') return null;
        const bytes = new Uint8Array(initialization.length + 8);
        new DataView(bytes.buffer).setUint32(0, bytes.length);
        bytes.set([109, 111, 111, 118], 4); // The bounded moov already parsed and accepted by Chromium.
        bytes.set(initialization, 8);
        return bytes;
      },
      snapshot,
      reset,
      finish() {
        if (have || remaining) {
          status = 'pending';
          reason = 'incomplete-container';
        }
        return snapshot();
      },
    };
  }
  globalThis.__akisMediaInit = Object.freeze({ create, limit: LIMIT, maxTracks: MAX_TRACKS });
}
if (typeof module !== 'undefined') module.exports = { installMediaInit };
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({ func: installMediaInit });
  } catch {}
} else installMediaInit();
