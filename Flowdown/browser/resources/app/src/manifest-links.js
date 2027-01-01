'use strict';
// Pure bounded manifest facts, shared by page observation and isolated CDP evaluation.
function inspectManifest(raw, body) {
  const absolute = (raw, base) => {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 16384) return null;
    try {
      const url = new URL(raw, base);
      return /^https?:$/.test(url.protocol) &&
        !url.username &&
        !url.password &&
        url.href.length <= 16384
        ? url.href
        : null;
    } catch {
      return null;
    }
  };

  const url = absolute(raw);
  if (!url || typeof body !== 'string' || body.length > 524288) return null;
  const children = [],
    segments = [],
    templates = [];
  if (body.trimStart().startsWith('#EXTM3U')) {
    const lines = body.split(/\r?\n/);
    let variant = false;
    let segment = false;
    for (const line of lines) {
      const value = line.trim();
      if (value.startsWith('#EXT-X-STREAM-INF:')) variant = true;
      else if (value.startsWith('#EXT-X-MEDIA:')) {
        const match = value.match(/URI="([^"]+)"/);
        if (match) {
          const child = absolute(match[1], url);
          if (child && children.length < 80) children.push(child);
        }
      } else if (value.startsWith('#EXT-X-MAP:')) {
        const match = value.match(/URI="([^"]+)"/);
        if (match) {
          const part = absolute(match[1], url);
          if (part && segments.length < 80) segments.push(part);
        }
      } else if (value.startsWith('#EXTINF:')) segment = true;
      else if (value && !value.startsWith('#')) {
        const child = absolute(value, url);
        if (child) {
          if (variant && children.length < 80) children.push(child);
          else if (segment && segments.length < 80) segments.push(child);
        }
        variant = false;
        segment = false;
      }
    }
    return {
      url,
      confirmed: true,
      observedAt: Date.now(),
      kind: 'HLS',
      children: children.slice(0, 80),
      segments: segments.slice(0, 80),
    };
  } else if (/<(?:(?:[\w.-]+):)?MPD\b/.test(body)) {
    try {
      if (/<!\s*(DOCTYPE|ENTITY)/i.test(body)) return null;
      const xml = new DOMParser().parseFromString(body, 'application/xml');
      if (xml.querySelector('parsererror') || xml.documentElement.localName !== 'MPD') return null;
      let visited = 0;
      function walk(node, base, inherited = {}, depth = 0) {
        if (++visited > 4096 || depth > 32 || templates.length >= 160) return;
        const nodes = [...node.children],
          baseNode = nodes.find((n) => n.localName === 'BaseURL');
        const resolved = baseNode ? absolute(baseNode.textContent.trim(), base) || base : base;
        let spec = { ...inherited };
        const part = nodes.find((n) => n.localName === 'SegmentTemplate');
        if (part) for (const attr of part.attributes) spec[attr.name] = attr.value;
        if (node.localName === 'Representation') {
          const rep = node.getAttribute('id') || '',
            bandwidth = node.getAttribute('bandwidth') || '';
          if (!spec.media && baseNode && !resolved.endsWith('/') && children.length < 80)
            children.push(resolved);
          for (const value of [spec.media, spec.initialization])
            if (value && !value.includes('$$')) {
              const pattern = value.replace(
                /\$(RepresentationID|Bandwidth)(?:%0(\d{1,2})d)?\$/g,
                (_m, key, width) => {
                  const raw = key === 'RepresentationID' ? rep : bandwidth;
                  return width && key === 'Bandwidth'
                    ? raw.padStart(Math.min(20, Number(width)), '0')
                    : raw;
                },
              );
              const target = absolute(pattern, resolved);
              if (target) templates.push(target);
            }
        }
        if (node.localName === 'SegmentURL') {
          const target = absolute(node.getAttribute('media'), base);
          if (target && segments.length < 80) segments.push(target);
        }
        if (node.localName === 'Initialization') {
          const target = absolute(node.getAttribute('sourceURL'), base);
          if (target && segments.length < 80) segments.push(target);
        }
        for (const child of nodes)
          if (child.localName !== 'BaseURL') walk(child, resolved, spec, depth + 1);
      }
      walk(xml.documentElement, url);
    } catch {
      return null;
    }
    return {
      url,
      confirmed: true,
      observedAt: Date.now(),
      kind: 'DASH',
      children: children.slice(0, 80),
      segments: segments.slice(0, 80),
      templates: templates.slice(0, 160),
    };
  }
  return null;
}

if (typeof module === 'object') module.exports = { inspectManifest };
if (typeof process === 'object' && process.type === 'renderer') {
  // No I/O or application commands: callers receive only facts about supplied text.
  require('electron').contextBridge.exposeInMainWorld('__akisManifestFacts', {
    inspect: inspectManifest,
  });
}
