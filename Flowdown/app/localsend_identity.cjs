'use strict';
// X.509 encoding only; key generation and RSA signatures use Node's native crypto.
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const dir = path.resolve(process.argv[2]);
fs.mkdirSync(dir, { recursive: true });
const buf = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(v));
const der = (tag, ...parts) => {
  const b = Buffer.concat(parts.map(buf));
  let n = b.length,
    len;
  if (n < 128) len = Buffer.from([n]);
  else {
    const a = [];
    while (n) {
      a.unshift(n & 255);
      n >>>= 8;
    }
    len = Buffer.from([128 | a.length, ...a]);
  }
  return Buffer.concat([Buffer.from([tag]), len, b]);
};
const seq = (...p) => der(0x30, ...p),
  oid = (v) =>
    der(
      6,
      Buffer.from(
        v
          .split('.')
          .map(Number)
          .reduce((a, n, i, all) => {
            if (i === 0) return a;
            if (i === 1) {
              a.push(all[0] * 40 + n);
              return a;
            }
            const b = [n & 127];
            while ((n = Math.floor(n / 128))) b.unshift((n & 127) | 128);
            a.push(...b);
            return a;
          }, []),
      ),
    );
const integer = (b) => {
  b = buf(b);
  return der(2, b[0] & 128 ? Buffer.concat([Buffer.from([0]), b]) : b);
};
const name = seq(der(0x31, seq(oid('2.5.4.3'), der(12, 'AkisIndir LocalSend'))));
const algorithm = seq(oid('1.2.840.113549.1.1.11'), der(5, Buffer.alloc(0)));
const time = (d) => der(0x17, d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z');
const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
const extension = (id, value) => seq(oid(id), der(4, value));
const extensions = der(
  0xa3,
  seq(
    extension('2.5.29.19', seq()),
    extension('2.5.29.15', der(3, Buffer.from([5, 0xa0]))),
    extension('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1'), oid('1.3.6.1.5.5.7.3.2'))),
  ),
);
const now = Date.now(),
  tbs = seq(
    der(0xa0, integer(Buffer.from([2]))),
    integer(crypto.randomBytes(16)),
    algorithm,
    name,
    seq(time(new Date(now - 86400000)), time(new Date(now + 365 * 86400000))),
    name,
    spki,
    extensions,
  );
const certificate = seq(
  tbs,
  algorithm,
  der(3, Buffer.concat([Buffer.from([0]), crypto.sign('RSA-SHA256', tbs, pair.privateKey)])),
);
const pem =
  '-----BEGIN CERTIFICATE-----\n' +
  certificate
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n') +
  '\n-----END CERTIFICATE-----\n';
// Parsing checks the assembled certificate before it is persisted.
new crypto.X509Certificate(pem);
fs.writeFileSync(path.join(dir, 'certificate.pem.tmp'), pem, { mode: 0o600 });
fs.writeFileSync(
  path.join(dir, 'private-key.pem.tmp'),
  pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  { mode: 0o600 },
);
fs.renameSync(path.join(dir, 'certificate.pem.tmp'), path.join(dir, 'certificate.pem'));
fs.renameSync(path.join(dir, 'private-key.pem.tmp'), path.join(dir, 'private-key.pem'));
