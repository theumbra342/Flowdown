'use strict';
const net = require('node:net');
function encode({ host, port = 47821, code }) {
  if (
    net.isIP(host) !== 4 ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^\d{8}$/.test(code)
  )
    throw Error('Geçersiz eşleştirme bilgisi.');
  return 'yakinpaylas://pair?v=1&host=' + host + '&port=' + port + '&code=' + code;
}
function decode(value) {
  if (typeof value !== 'string' || value.length > 512) throw Error('Geçersiz QR kodu.');
  const url = new URL(value);
  if (
    url.protocol !== 'yakinpaylas:' ||
    url.hostname !== 'pair' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    (url.pathname && url.pathname !== '/')
  )
    throw Error('CloseShare QR kodu gerekli.');
  const keys = [...url.searchParams.keys()];
  if (
    keys.length !== 4 ||
    new Set(keys).size !== 4 ||
    keys.some((k) => !['v', 'host', 'port', 'code'].includes(k)) ||
    url.searchParams.get('v') !== '1' ||
    !/^\d{1,5}$/.test(url.searchParams.get('port'))
  )
    throw Error('Desteklenmeyen eşleştirme bilgisi.');
  const data = {
    host: url.searchParams.get('host'),
    port: Number(url.searchParams.get('port')),
    code: url.searchParams.get('code'),
  };
  encode(data);
  return data;
}
module.exports = { encode, decode };
