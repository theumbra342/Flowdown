'use strict';
// UMP's prefix-length integers are not protobuf varints. Media bodies are never joined.
function integer(bytes, offset = 0) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first >= 248) throw Error('Geçersiz UMP tamsayısı.');
  const length = first < 128 ? 1 : first < 192 ? 2 : first < 224 ? 3 : first < 240 ? 4 : 5;
  if (offset + length > bytes.length) return null;
  let value = length === 5 ? 0 : first & ((1 << (8 - length)) - 1);
  let factor = length === 5 ? 1 : 2 ** (8 - length);
  for (let i = 1; i < length; i++, factor *= 256) value += bytes[offset + i] * factor;
  return { value, length };
}
function createUmpReader(consume, { maxPart = 32 * 1024 * 1024 } = {}) {
  const header = new Uint8Array(10);
  let used = 0,
    remaining = 0,
    type = null,
    started = false,
    count = 0;
  return {
    async push(bytes) {
      let offset = 0;
      while (offset < bytes.length) {
        if (type === null) {
          header[used++] = bytes[offset++];
          const tag = integer(header.subarray(0, used));
          const size = tag && integer(header.subarray(0, used), tag.length);
          if (!size) {
            if (used === 10) throw Error('UMP başlığı geçersiz.');
            continue;
          }
          if (size.value > maxPart || ++count > 200000)
            throw Error('UMP parça sınırı aşıldı.');
          type = tag.value;
          remaining = size.value;
          used = 0;
          started = false;
          if (!remaining) {
            await consume(type, new Uint8Array(0), true, true);
            type = null;
          }
        } else {
          const length = Math.min(remaining, bytes.length - offset);
          const part = bytes.subarray(offset, offset + length);
          remaining -= length;
          offset += length;
          await consume(type, part, !started, remaining === 0);
          started = true;
          if (!remaining) type = null;
        }
      }
    },
    finish() {
      if (used || type !== null)
        throw Error('UMP yanıtı eksik; yarım parça tamamlanmış sayılmadı.');
    },
    snapshot: () => ({ retainedBytes: header.byteLength, parts: count }),
  };
}
module.exports = { integer, createUmpReader };
