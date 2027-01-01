'use strict';
const MAX_HOSTS = 64;

function mergeTargets(...lists) {
  const targets = new Map();
  for (const raw of lists.flat()) {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password)
      throw Error('Geçersiz aktarım oturum adresi.');
    targets.set(url.hostname, targets.get(url.hostname) || url.href);
    if (targets.size > MAX_HOSTS) throw Error('Yayının oturum alan adı sınırı aşıldı.');
  }
  return [...targets.values()];
}

// This discovers credential scope only; the download parser still validates the manifest.
function hlsTargets(text, base) {
  const targets = [base];
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    if (!value.startsWith('#')) targets.push(new URL(value, base).href);
    else {
      const uri = value.match(/(?:[:,])URI="([^"\r\n]+)"/);
      if (uri) targets.push(new URL(uri[1], base).href);
    }
  }
  return mergeTargets(targets);
}

function matches(cookie, host) {
  const domain = cookie.domain.replace(/^\./, '').toLowerCase();
  return host === domain || (!cookie.hostOnly && host.endsWith('.' + domain));
}

async function collectCookies(session, targets) {
  const hosts = mergeTargets(targets).map((value) => new URL(value).hostname);
  const domains = new Set();
  for (const host of hosts) {
    domains.add(host);
    // Include parent Domain cookies; never query a single-label public suffix.
    if (!/^[\d.]+$/.test(host)) {
      const labels = host.split('.');
      for (let i = 1; i < labels.length - 1; i++) domains.add(labels.slice(i).join('.'));
    }
  }
  const cookies = new Map();
  for (const domain of domains) {
    for (const cookie of await session.cookies.get({ domain })) {
      if (cookie.partitionKey || !hosts.some((host) => matches(cookie, host))) continue;
      cookies.set(JSON.stringify([cookie.domain, cookie.path, cookie.name]), cookie);
    }
  }
  const result = [...cookies.values()];
  if (result.length > 1000 || Buffer.byteLength(JSON.stringify(result)) > 512 * 1024)
    throw Error('Aktarım için gereken çerezler çok büyük.');
  return result;
}

async function prepareTransferSession(tab, analysis, index, options = {}) {
  const selectedManifests = analysis.sessionManifests?.[index] || [];
  if (!analysis.withSession && !selectedManifests.length)
    return { withSession: false, cookies: [], sessionTargets: [] };
  const manifestText = options.manifestText || require('./stream-probe').manifestText;
  let targets = mergeTargets(
    [analysis.context.url],
    analysis.sessionTargetsByChoice?.[index] ?? analysis.sessionTargets ?? [],
  );
  // Refresh only the chosen playlists. This also captures new Set-Cookie and redirect hosts.
  for (const source of selectedManifests) {
    const expected = analysis.sessionManifestHashes?.[source];
    let result;
    try {
      result = await manifestText(
        tab,
        {
          kind: 'HLS',
          url: source,
          referer: analysis.context.referer,
          userAgent: analysis.context.userAgent,
          origin: analysis.context.origin,
        },
        analysis.withSession === true,
        { signal: options.signal, refresh: true },
      );
    } catch (error) {
      // Some one-use addresses reject a replay. Only a consented, current-frame
      // response identical to the analyzed finite playlist can replace that 410.
      if (!analysis.withSession || error.code !== 'SOURCE_GONE' || !expected) throw error;
      result = options.observedManifest?.(source);
      if (
        !result?.text
          ?.replace(/^\uFEFF/, '')
          .trimStart()
          .startsWith('#EXTM3U')
      )
        throw error;
    }
    if (!result) throw Error('Seçilen yayın listesi okunamadı. Oturumla yeniden incele.');
    if (expected) {
      const actual = require('node:crypto')
        .createHash('sha256')
        .update(result.text.replace(/^\uFEFF/, ''), 'utf8')
        .digest('hex');
      if (actual !== expected)
        throw Error(
          'Yayın listesi analizden sonra değişti; eski kalite kullanılmadı. Yeniden incele.',
        );
    }
    targets = mergeTargets(targets, [source], hlsTargets(result.text, result.url));
    for (const document of result.documents || [])
      targets = mergeTargets(targets, hlsTargets(document.text, document.url));
  }
  if (!analysis.withSession) return { withSession: false, cookies: [], sessionTargets: [] };
  return {
    withSession: true,
    sessionTargets: targets,
    cookies: await collectCookies(tab.session, targets),
  };
}

module.exports = { mergeTargets, hlsTargets, collectCookies, prepareTransferSession };
