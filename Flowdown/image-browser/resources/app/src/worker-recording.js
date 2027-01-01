'use strict';
// A single explicit native lease. Binary data uses the enrolled worker binding;
// it never trusts a page URL, renderer path or a different worker's packet.
function createWorkerRecording({ connection, options, valid }) {
  let active = null;
  async function control(s, command) {
    if (!valid(s.worker)) return false;
    const w = s.worker;
    const result = await connection.send(
      'Runtime.evaluate',
      {
        expression:
          'globalThis[' +
          JSON.stringify(w.binding + 'Control') +
          '](' +
          JSON.stringify(w.nonce) +
          ',' +
          JSON.stringify({ ...command, token: s.token }) +
          ')',
        uniqueContextId: w.context.uniqueContextId,
        returnByValue: true,
        silent: true,
      },
      options(w.entry),
    );
    return !result.exceptionDetails && result.result?.value === true;
  }
  function stop(s = active) {
    if (!s || active !== s) return;
    active = null;
    void control(s, { op: 'stop' }).catch(() => {});
  }
  function fail(s) {
    if (active !== s) return;
    stop(s);
    void s.sink({ op: 'error' }).catch(() => {});
  }
  return {
    owns: (w) => active?.worker === w,
    async start(worker, sourceId, token, sink) {
      if (active || !valid(worker)) throw Error('Worker kayıt bağlamı hazır değil.');
      const s = { worker, token, sink, pending: 0, sequence: 0, bytes: 0, started: false };
      active = s;
      try {
        if (!(await control(s, { op: 'start', sourceId })) || active !== s)
          throw Error('Worker kayıt gözlemcisi başlamadı.');
        return () => stop(s);
      } catch (error) {
        stop(s);
        throw error;
      }
    },
    accept(worker, packet) {
      const s = active;
      if (!s || s.worker !== worker || !valid(worker) || packet?.token !== s.token) return;
      if (packet.op === 'started' && !s.started && packet.kind === 'mse') {
        s.started = true;
        void s.sink({ op: 'started', kind: 'mse' }).catch(() => fail(s));
        return;
      }
      if (
        packet.op !== 'chunk' ||
        !s.started ||
        s.pending >= 2 ||
        packet.sequence !== s.sequence + 1 ||
        typeof packet.data !== 'string' ||
        packet.data.length > 5592408 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(packet.data)
      ) {
        fail(s);
        return;
      }
      const data = Buffer.from(packet.data, 'base64');
      if (!data.length || data.length > 4194304 || s.bytes + data.length > 536870912) {
        fail(s);
        return;
      }
      s.sequence++;
      s.pending++;
      s.bytes += data.length;
      const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      void s
        .sink({ ...packet, data: undefined, bytes })
        .then(async (result) => {
          if (
            active === s &&
            !(await control(s, { op: 'ack', sequence: packet.sequence, ok: result?.ok === true }))
          )
            fail(s);
        })
        .catch(() => fail(s))
        .finally(() => s.pending--);
    },
    release(w) {
      if (active?.worker !== w) return;
      const s = active;
      stop(s);
      void s.sink({ op: 'interrupted' }).catch(() => {});
    },
    close() {
      if (active) fail(active);
    },
  };
}
module.exports = { createWorkerRecording };
