'use strict';
const { randomUUID } = require('node:crypto');

// Read only the isolated preload's native challenge. URL or timing similarity is not proof.
const PROOF = `(()=>{const p=globalThis.__akisNativeFrameProof;return p&&typeof p.nonce==='string'&&p.nonce.length<=64&&typeof p.documentId==='string'&&p.documentId.length<=100?{nonce:p.nonce,documentId:p.documentId}:null})()`;

function createFrameProofs({
  connection,
  contexts,
  frames,
  nativeRecords,
  nativeRecord,
  epoch,
  sessionHandle,
}) {
  const lease = connection.snapshot().connectionId;
  const challenges = new Map();
  const links = new Map();
  const counters = { proofs: 0, rejected: 0 };

  function forget(frameId) {
    const link = links.get(frameId);
    if (link) challenges.delete(link.nativeFrameId);
    links.delete(frameId);
  }
  function clear() {
    challenges.clear();
    links.clear();
  }
  function ack(frame, report) {
    const challenge = challenges.get(frame.frameTreeNodeId);
    if (
      !challenge ||
      challenge.nonce !== report.nonce ||
      challenge.documentId !== report.documentId ||
      challenge.epoch !== epoch() ||
      challenge.processId !== frame.processId ||
      challenge.routingId !== frame.routingId
    ) {
      counters.rejected++;
      return false;
    }
    challenge.ack = true;
    return true;
  }
  function challengeFrames(natives, byId) {
    for (const [nativeId, challenge] of challenges) {
      const native = byId.get(nativeId);
      if (!native || native.documentId !== challenge.documentId || native.epoch !== challenge.epoch)
        challenges.delete(nativeId);
    }
    for (const native of natives) {
      if (challenges.has(native.frameId)) continue;
      const challenge = { ...native, frame: undefined, nonce: randomUUID(), ack: false };
      challenges.set(native.frameId, challenge);
      try {
        native.frame.send('akis:frame-proof', { nonce: challenge.nonce });
      } catch {
        challenges.delete(native.frameId);
      }
    }
  }
  function revokeStaleContexts() {
    for (const [frameId, link] of links) if (!contexts.current(link.context)) forget(frameId);
  }
  function prune(byId) {
    for (const [frameId, link] of links) {
      const native = byId.get(link.nativeFrameId);
      if (
        !native ||
        native.documentId !== link.documentId ||
        native.epoch !== link.epoch ||
        !contexts.current(link.context)
      )
        links.delete(frameId);
    }
  }
  async function prove(context, byNonce, byId, current) {
    const target = contexts.command(context);
    if (!target || !current()) return;
    const handle = sessionHandle(context.sessionId);
    if (handle === undefined) return;
    const result = await connection.send(
      'Runtime.evaluate',
      {
        expression: PROOF,
        returnByValue: true,
        silent: true,
        ...target,
      },
      { connectionId: lease, session: handle },
    );
    if (!current() || !contexts.current(context)) return;
    const proof = result.result?.value;
    if (!proof) return;
    const candidate = byNonce.get(proof.nonce);
    const match = candidate?.documentId === proof.documentId ? candidate : null;
    const frame = frames.get(context.cdpFrameId);
    const native = match && byId.get(match.frameId);
    if (
      !native ||
      !frame?.loaderId ||
      frame.sessionId !== context.sessionId ||
      native.documentId !== match.documentId ||
      native.epoch !== epoch()
    )
      return;
    links.set(context.cdpFrameId, {
      nativeFrameId: native.frameId,
      documentId: native.documentId,
      epoch: native.epoch,
      processId: native.processId,
      routingId: native.routingId,
      loaderId: frame.loaderId,
      frameGeneration: frame.generation,
      contextId: context.contextId,
      context,
    });
    counters.proofs++;
  }
  async function refresh(current) {
    const natives = nativeRecords().slice(0, 256);
    const byId = new Map(natives.map((row) => [row.frameId, row]));
    challengeFrames(natives, byId);
    const byNonce = new Map([...challenges.values()].filter((c) => c.ack).map((c) => [c.nonce, c]));
    const candidates = contexts
      .records()
      .filter(
        (ctx) =>
          ctx.world === 'isolated' &&
          ctx.cdpFrameId &&
          contexts.command(ctx) &&
          !links.has(ctx.cdpFrameId),
      );
    for (let i = 0; i < candidates.length; i += 2) {
      await Promise.all(
        candidates.slice(i, i + 2).map((context) => prove(context, byNonce, byId, current)),
      );
      if (!current()) break;
    }
    prune(byId);
  }
  function resolve(frameId, loaderId, sessionId = null) {
    const frame = frames.get(frameId);
    const link = links.get(frameId);
    if (
      !frame ||
      frame.sessionId !== sessionId ||
      !link ||
      !loaderId ||
      loaderId !== frame.loaderId ||
      link.loaderId !== loaderId ||
      link.epoch !== epoch() ||
      link.frameGeneration !== frame.generation ||
      !contexts.current(link.context)
    )
      return null;
    const native = nativeRecord
      ? nativeRecord(link.nativeFrameId)
      : nativeRecords().find((row) => row.frameId === link.nativeFrameId);
    if (
      native?.documentId !== link.documentId ||
      native.processId !== link.processId ||
      native.routingId !== link.routingId
    )
      return null;
    const { context, ...proof } = link;
    return Object.freeze({
      ...proof,
      uniqueContextId: context.uniqueContextId,
      contextGeneration: context.contextGeneration,
      connectionId: lease,
      cdpFrameId: frameId,
      cdpSessionId: context.sessionId,
      targetId: context.targetId,
    });
  }
  return Object.freeze({
    ack,
    clear,
    forget,
    refresh,
    revokeStaleContexts,
    resolve,
    has: (frameId) => {
      const link = links.get(frameId);
      return !!link && contexts.current(link.context) && link.epoch === epoch();
    },
    findNative: (processId, routingId) =>
      [...links].find(
        ([, link]) => link.processId === processId && link.routingId === routingId,
      )?.[0],
    snapshot: () => ({ challenges: challenges.size, links: links.size, counters: { ...counters } }),
  });
}
module.exports = { createFrameProofs };
