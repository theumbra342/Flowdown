import { open } from 'node:fs/promises';
import { runSabr } from './sabr-stream.mjs';

// A separate Node process owns network I/O and bounded protobuf decoding, not Electron's UI.
const chunks = [];
let size = 0;
const files = new Map();
try {
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) throw Error('SABR iş isteği çok büyük.');
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  for (const track of input.plan.formats) {
    if (!Object.hasOwn(input.outputs, track.id)) throw Error('SABR çıktı izi eksik.');
    files.set(track.id, await open(input.outputs[track.id], 'wx'));
  }
  const result = await runSabr(input.plan, input.secret, {
    cookies: input.cookies,
    userAgent: input.userAgent,
    referer: input.referer,
    rate: input.rate,
    async write(id, bytes) {
      const file = files.get(id);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await file.write(bytes.subarray(offset));
        if (!bytesWritten) throw Error('SABR dosyası yazılamadı.');
        offset += bytesWritten;
      }
    },
    progress: (value) => process.stdout.write(JSON.stringify({ progress: value }) + '\n'),
  });
  process.stdout.write(JSON.stringify({ complete: result }) + '\n');
} catch (error) {
  // Never echo an endpoint, token or request body from a low-level transport error.
  const text = String(error.message || 'SABR aktarımı başarısız.');
  process.stdout.write(
    JSON.stringify({
      error:
        text.startsWith('SABR') || text.startsWith('UMP')
          ? text
          : 'SABR bağlantısı veya dosya işlemi başarısız; videoyu yeniden yakala.',
    }) + '\n',
  );
  process.exitCode = 1;
} finally {
  await Promise.all([...files.values()].map((file) => file.close()));
}
