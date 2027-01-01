'use strict';
const { matches } = require('./manifest-match');
const failures = require('./capture-failures');

// Manifest membership is a graph relation, not URL-prefix/CDN similarity.
function manifestContains(root, url, byURL) {
  const pending = [{ item: root, depth: 0 }],
    seen = new Set();
  while (pending.length && seen.size < 32) {
    const { item, depth } = pending.pop();
    if (!item || seen.has(item.url) || depth > 4) continue;
    seen.add(item.url);
    if (
      item.url === url ||
      item.children?.includes(url) ||
      item.segments?.includes(url) ||
      matches(item, url)
    )
      return true;
    for (const child of item.children || []) {
      if (byURL.has(child)) pending.push({ item: byURL.get(child), depth: depth + 1 });
    }
  }
  return false;
}

function createEvidenceIndex(state, frameId, documentId = '') {
  const items = state.items.filter(
    (item) =>
      item.frameId === frameId &&
      !item.invalidAt &&
      !item.pageSource &&
      (!documentId || !item.documentId || item.documentId === documentId),
  );
  const children = new Set(items.flatMap((item) => item.children || []));
  const byURL = new Map(items.map((item) => [item.url, item]));
  const redirected = new Set();
  for (const item of items)
    for (const alias of item.aliases || []) {
      byURL.set(alias, item);
      redirected.add(alias);
    }
  const roots = items.filter(
    (item) =>
      !children.has(item.url) &&
      !redirected.has(item.url) &&
      !(item.aliases || []).some((url) => children.has(url)),
  );
  // One public-list computation shares this bounded index across its players.
  const membership = new Map();
  return {
    frameId,
    roots,
    sources(url) {
      if (membership.has(url)) return membership.get(url);
      const found = roots.filter((item) => manifestContains(item, url, byURL));
      if (membership.size < 256) membership.set(url, found);
      return found;
    },
  };
}

function decidePlayer(
  state,
  player,
  index = createEvidenceIndex(state, player?.frameId, player?.documentId),
) {
  const result = (status, reason, items = [], source = '', details = []) =>
    Object.freeze({
      status,
      strength: status === 'verified' ? 'strong' : status === 'hint' ? 'supporting' : 'none',
      reason,
      details: Object.freeze(failures.clean(details)),
      source,
      itemId: status === 'verified' ? items[0].id : null,
      candidateIds: Object.freeze(items.map((item) => item.id)),
      hints: Object.freeze(
        items.some(
          (item) =>
            item.documentProof &&
            (!player.documentId || item.documentProof.documentId === player.documentId),
        )
          ? ['verified-document']
          : [],
      ),
    });
  if (!player || player.eligible === false || !player.src || index.frameId !== player.frameId)
    return result('unknown', 'no-current-player');
  const compatible = (item) =>
    !item.documentId || !player.documentId || item.documentId === player.documentId;
  const sources = (url) => index.sources(url).filter(compatible);
  if (/^https?:/.test(player.src)) {
    const direct = sources(player.src);
    if (direct.length === 1) return result('verified', 'exact-source', direct, 'direct');
    return result(
      direct.length ? 'conflict' : 'unknown',
      direct.length ? 'shared-source' : 'source-unobserved',
      direct,
    );
  }
  const binding = state.bindings?.find(
    (row) => row.frameId === player.frameId && row.playerSrc === player.src,
  );
  if (
    binding &&
    (!binding.documentId || !player.documentId || binding.documentId === player.documentId)
  ) {
    if (binding.workerPending) return result('unknown', 'unverified-worker-transfer');
    if (binding.incomplete)
      return result('unknown', 'untracked-byte-transform', [], '', binding.failureDetails);
    const observations = binding.urls.map((url) => [
      ...new Map(
        [url, ...(binding.originAliases?.[url] || [])]
          .flatMap(sources)
          .map((item) => [item.id, item]),
      ).values(),
    ]);
    if (observations.some((rows) => !rows.length))
      return result('unknown', 'unresolved-byte-origin');
    if (observations.length) {
      let possible = new Set(observations[0].map((item) => item.id));
      for (const rows of observations.slice(1)) {
        const ids = new Set(rows.map((item) => item.id));
        possible = new Set([...possible].filter((id) => ids.has(id)));
      }
      const candidates = index.roots.filter((item) => possible.has(item.id));
      if (candidates.length === 1)
        return result('verified', 'byte-origin-and-membership', candidates, 'mse');
      const competing = [...new Map(observations.flat().map((item) => [item.id, item])).values()];
      return result(
        'conflict',
        candidates.length ? 'shared-segment' : 'inconsistent-byte-origins',
        competing,
      );
    }
  }
  const hints = index.roots.filter(compatible);
  return result(
    hints.length ? 'hint' : 'unknown',
    hints.length ? 'no-player-proof' : 'source-unobserved',
    hints,
  );
}

module.exports = { createEvidenceIndex, decidePlayer, manifestContains };
