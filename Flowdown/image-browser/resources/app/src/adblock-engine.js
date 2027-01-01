'use strict';
const fs = require('node:fs'),
  path = require('node:path');
class BraveEngine {
  constructor(file = path.join(__dirname, '../adblock-rust/akis_brave_adblock.wasm')) {
    this.wasm = new WebAssembly.Instance(
      new WebAssembly.Module(fs.readFileSync(file)),
      {},
    ).exports;
    if (typeof this.wasm.third_party !== 'function')
      throw Error('Reklam motoru güncellemesi eksik; güncel WASM dosyası gerekiyor.');
  }
  invoke(name, data) {
    const input = Buffer.isBuffer(data)
      ? data
      : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
    const p = this.wasm.alloc(input.length);
    try {
      new Uint8Array(this.wasm.memory.buffer, p, input.length).set(input);
      return this.wasm[name](p, input.length);
    } finally {
      this.wasm.free(p, input.length);
    }
  }
  output() {
    return Buffer.from(
      new Uint8Array(this.wasm.memory.buffer, this.wasm.output_ptr(), this.wasm.output_len()),
    );
  }
  build(text) {
    if (this.invoke('build', text) !== 1) throw Error('Filtreler derlenemedi.');
    return this.output();
  }
  load(data) {
    if (this.invoke('load', data) !== 1) throw Error('Filtre verisi geçersiz.');
  }
  check(url, source, type, method = 'GET') {
    const value = this.invoke('check', [url, source, type, method]);
    if (value < 0) throw Error('Motor hazır değil.');
    return value === 1;
  }
  cosmetic(url, classes = [], ids = []) {
    if (this.invoke('cosmetic', { url, classes, ids }) !== 1) return [];
    return JSON.parse(this.output());
  }
  thirdParty(url, source) {
    return this.invoke('third_party', [url, source]) !== 0;
  }
}
module.exports = { BraveEngine };
