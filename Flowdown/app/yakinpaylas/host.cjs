'use strict';
// Private desktop adapter: commands use inherited pipes, never a network API.
const readline = require('node:readline');
const { LocalShare } = require('./local-share');
const qrcode = require('./qrcode');
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const server = new LocalShare(process.argv[2], () => emit({ state: server.state() }), 'Akış İndir');
async function command(c) {
  switch (c.op) {
    case 'start':
      await server.start(c.port, c.host);
      return true;
    case 'stop':
      await server.stop();
      return true;
    case 'add': {
      await server.add([c.path]);
      return server.items.find((i) => i.path === require('node:path').resolve(c.path))?.id;
    }
    case 'remove':
      server.remove(c.item);
      return true;
    case 'clear':
      server.clear();
      return true;
    case 'pause':
      server.pauseTransfer(c.item);
      return true;
    case 'resume':
      server.resumeTransfer(c.item);
      return true;
    case 'cancel':
      server.cancel(c.item);
      return true;
    case 'qr': {
      const active = server.state().pairings.find((p) => p.uri === c.uri);
      if (!active) throw Error('Eşleştirme oturumu değişti; QR kodunu yenile.');
      const qr = qrcode(0, 'M');
      qr.addData(active.uri);
      qr.make();
      return qr.createSvgTag(6, 24);
    }
    case 'state':
      return server.state();
    default:
      throw Error('Bilinmeyen YakınPaylaş işlemi.');
  }
}
let chain = Promise.resolve();
const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  chain = chain.then(async () => {
    let c;
    try {
      c = JSON.parse(line);
      emit({ reply: c.id, result: await command(c) });
    } catch (e) {
      emit({ reply: c?.id, error: e.message });
    }
  });
});
input.on('close', async () => {
  await chain;
  await server.stop();
  process.exit(0);
});
emit({ state: server.state() });
