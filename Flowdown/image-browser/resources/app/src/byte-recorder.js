// Main-world recorder: only an explicitly selected source is copied; playback never awaits disk.
function installByteRecorder() {
  if (globalThis.__akisCreateByteRecorder) return;
  globalThis.__akisCreateByteRecorder = function ({ enabled, notify }) {
    let current = null;
    const waiters = new Map();
    function fail(reason) {
      const s = current;
      if (!s) return;
      current = null;
      for (const wake of waiters.values()) wake(false);
      waiters.clear();
      notify({ token: s.token, op: 'error', reason });
    }
    function supported(facts) {
      return (
        facts?.status === 'ready' &&
        ['mp4', 'webm'].includes(facts.format) &&
        facts.tracks?.length &&
        !facts.tracks.some((t) => t.protected)
      );
    }
    function reserve(value, meta) {
      const s = current;
      if (!s) return null;
      const bytes = value?.byteLength;
      if (
        !enabled() ||
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        bytes > s.chunk ||
        s.queued >= 2 ||
        s.bytes + bytes > s.limit
      ) {
        fail('Kayıt sınırı aşıldı; eksik veri tam dosya olarak sunulmadı.');
        return null;
      }
      const copy = new Uint8Array(bytes);
      copy.set(
        ArrayBuffer.isView(value)
          ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          : new Uint8Array(value),
      );
      s.queued++;
      s.bytes += bytes;
      let committed = false;
      return {
        commit() {
          if (committed || current !== s) return;
          committed = true;
          const sequence = ++s.sequence;
          notify({ op: 'chunk', token: s.token, sequence, ...meta, bytes: copy.buffer }, [
            copy.buffer,
          ]);
        },
        cancel() {
          if (current === s) fail('Oynatıcı parçayı kabul etmedi; kayıt iptal edildi.');
        },
      };
    }
    return {
      start(source, token, chunk, limit) {
        if (current) fail('Önceki kayıt değiştirildi.');
        current = {
          source,
          token,
          chunk,
          limit,
          queued: 0,
          bytes: 0,
          sequence: 0,
          initialized: new Set(),
          headers: new Map(),
        };
      },
      ack(token, sequence, ok) {
        const s = current;
        if (!s || s.token !== token) return;
        if (!ok) {
          fail('Disk kaydı durdu; eksik kayıt tamamlanmadı.');
          return;
        }
        s.queued = Math.max(0, s.queued - 1);
        waiters.get(sequence)?.(true);
        waiters.delete(sequence);
      },
      stop(token) {
        if (current?.token === token) {
          current = null;
          for (const wake of waiters.values()) wake(false);
          waiters.clear();
        }
      },
      append(source, bufferId, generation, value, facts, settings) {
        const s = current;
        if (!s || s.source !== source) return null;
        if (facts?.tracks?.some((t) => t.protected)) {
          fail('Korumalı medya kaydedilemez.');
          return null;
        }
        const key = bufferId + ':' + generation;
        const init = facts?.events?.some((e) => e.kind === 'init');
        if (facts?.status === 'pending') {
          const previous = s.headers.get(bufferId) || [];
          if (
            (s.headers.size >= 16 && !s.headers.has(bufferId)) ||
            previous.reduce((n, b) => n + b.byteLength, 0) + value.byteLength > 262160
          ) {
            fail('Başlangıç başlığı kayıt sınırını aştı.');
            return null;
          }
          const copy = new Uint8Array(value.byteLength);
          copy.set(
            ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : new Uint8Array(value),
          );
          return {
            commit() {
              if (current === s) s.headers.set(bufferId, [...previous, copy]);
            },
            cancel() {
              if (current === s) fail('Başlangıç parçası kabul edilmedi.');
            },
          };
        }
        if (!s.initialized.has(key) && !init) return null;
        if (!supported(facts)) {
          fail('Bu medya biçimi güvenli kayıt için çözümlenemedi.');
          return null;
        }
        const header = s.headers.get(bufferId);
        if (init && header?.length) {
          const total = header.reduce((n, b) => n + b.byteLength, 0) + value.byteLength;
          if (total > s.chunk) {
            fail('Başlangıç parçası kayıt sınırını aştı.');
            return null;
          }
          const joined = new Uint8Array(total);
          let at = 0;
          for (const piece of header) {
            joined.set(piece, at);
            at += piece.byteLength;
          }
          joined.set(
            ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : new Uint8Array(value),
            at,
          );
          value = joined;
          s.headers.delete(bufferId);
        }
        if (init) s.initialized.add(key);
        return reserve(value, {
          bufferId,
          generation,
          init: !!init,
          format: facts.format,
          settings,
          types: [
            ...new Set(
              facts.tracks.map((t) => t.type).filter((t) => ['video', 'audio'].includes(t)),
            ),
          ],
          fragments: facts.events
            .filter((e) => e.kind === 'media')
            .flatMap((e) => e.tracks)
            .map((t) => ({ id: t.id, start: t.start, end: t.end, clock: t.clock }))
            .slice(0, 32),
        });
      },
      async blob(source) {
        const s = current;
        if (!s || s.source !== source) return;
        const reader = source.stream().getReader(),
          parser = globalThis.__akisMediaInit.create();
        let first = true,
          prefix = [],
          prefixBytes = 0;
        try {
          while (current === s) {
            const part = await reader.read();
            if (part.done) break;
            const facts = parser.push(part.value);
            if (facts.tracks?.some((t) => t.protected) || facts.status === 'unsupported') {
              fail('Korumalı veya desteklenmeyen Blob biçimi.');
              break;
            }
            let value = part.value;
            if (first) {
              prefix.push(value);
              prefixBytes += value.byteLength;
              if (prefixBytes > (supported(facts) ? s.chunk : 262160)) {
                fail('Blob başlangıç başlığı sınırlı alanda doğrulanamadı.');
                break;
              }
              if (!supported(facts)) continue;
              const joined = new Uint8Array(prefixBytes);
              let offset = 0;
              for (const p of prefix) {
                joined.set(p, offset);
                offset += p.byteLength;
              }
              value = joined;
              prefix = [];
            }
            const transaction = reserve(value, {
              bufferId: 'blob:1',
              generation: 1,
              init: first,
              format: facts.format || (source.type.includes('webm') ? 'webm' : 'mp4'),
              types: [
                ...new Set(
                  facts.tracks.map((t) => t.type).filter((t) => ['video', 'audio'].includes(t)),
                ),
              ],
              fragments: [],
            });
            if (!transaction) break;
            first = false;
            const done = new Promise((resolve) => waiters.set(s.sequence + 1, resolve));
            transaction.commit();
            if (!(await done)) break;
          }
          if (current === s) {
            if (!supported(parser.finish())) fail('Blob medya başlığı doğrulanamadı.');
            else notify({ op: 'complete', token: s.token, expectedBytes: source.size });
          }
        } catch {
          if (current === s) fail('Blob kaydı kesildi.');
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          parser.reset();
        }
      },
      fail,
    };
  };
}
if (typeof module !== 'undefined') module.exports = { installByteRecorder };
if (typeof require === 'function') {
  try {
    require('electron').contextBridge.executeInMainWorld({ func: installByteRecorder });
  } catch {}
} else installByteRecorder();
