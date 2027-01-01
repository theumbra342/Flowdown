'use strict';
const fs = require('node:fs'),
  fsp = require('node:fs/promises'),
  path = require('node:path');
const https = require('node:https'),
  crypto = require('node:crypto'),
  { Worker } = require('node:worker_threads');
const { BraveEngine } = require('./adblock-engine');
const CATALOG = [
  {
    id: 'easylist',
    title: 'EasyList',
    detail: 'Reklam istekleri ve alanları',
    urls: ['https://easylist.to/easylist/easylist.txt'],
  },
  {
    id: 'easyprivacy',
    title: 'EasyPrivacy',
    detail: 'İzleyici istekleri',
    urls: ['https://easylist.to/easylist/easyprivacy.txt'],
  },
  {
    id: 'brave',
    title: 'Brave site düzeltmeleri',
    detail: 'Birinci taraf kuralları ve uyumluluk istisnaları',
    urls: [
      'https://raw.githubusercontent.com/brave/adblock-lists/master/brave-lists/brave-firstparty.txt',
      'https://raw.githubusercontent.com/brave/adblock-lists/master/brave-lists/brave-unbreak.txt',
    ],
  },
  {
    id: 'turkish',
    title: 'AdGuard Türkçe',
    detail: 'Türkçe siteler için ek filtreler',
    urls: ['https://filters.adtidy.org/extension/ublock/filters/13.txt'],
  },
  {
    id: 'annoyances',
    title: 'Fanboy Annoyances',
    detail: 'Açılır uyarılar ve rahatsız edici alanlar',
    urls: ['https://secure.fanboy.co.nz/fanboy-annoyance_ubo.txt'],
  },
];
const DEFAULT_SELECTION = { lists: ['easylist', 'easyprivacy'], rules: '' };
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
function selection(value = DEFAULT_SELECTION) {
  if (
    !Array.isArray(value.lists) ||
    value.lists.length > CATALOG.length ||
    value.lists.some((id) => !CATALOG.some((entry) => entry.id === id)) ||
    typeof value.rules !== 'string' ||
    Buffer.byteLength(value.rules) > 65536 ||
    value.rules.split('\n').length > 1000
  )
    throw Error(
      'Filtre seçimi geçersiz. Özel kurallar en fazla 64 KiB / 1000 satır olabilir.',
    );
  return { lists: [...new Set(value.lists)].sort(), rules: value.rules };
}
function validate(text) {
  if (
    !text ||
    Buffer.byteLength(text) > 8 * 1024 * 1024 ||
    /<html|<!doctype/i.test(text.slice(0, 1024)) ||
    !/^(?:\[Adblock|!)/m.test(text)
  )
    throw Error('Filtre sunucusu geçerli bir liste döndürmedi.');
  return text;
}
function nodeDownload(url, hops = 0) {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => request.destroy(Error('Filtre indirmesi zaman aşımına uğradı.')),
      30000,
    );
    const done = (error, value) => {
      clearTimeout(deadline);
      error ? reject(error) : resolve(value);
    };
    const request = https.get(
      url,
      { timeout: 20000, headers: { 'User-Agent': 'AkisIndir/1.32 filter-update' } },
      (response) => {
        if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
          response.resume();
          try {
            const next = new URL(response.headers.location, url);
            const hosts = new Set(
              CATALOG.flatMap((item) => item.urls.map((value) => new URL(value).hostname)),
            );
            if (
              hops >= 3 ||
              next.protocol !== 'https:' ||
              !hosts.has(next.hostname) ||
              next.username ||
              next.password
            )
              throw Error('Filtre yönlendirmesi doğrulanamadı.');
            done(null, nodeDownload(next.href, hops + 1));
          } catch (error) {
            done(error);
          }
          return;
        }
        if (response.statusCode !== 200) {
          response.resume();
          done(Error('Filtre sunucusu HTTP ' + response.statusCode));
          return;
        }
        const parts = [];
        let size = 0;
        response.on('data', (data) => {
          size += data.length;
          if (size > 8 * 1024 * 1024) request.destroy(Error('Filtre listesi çok büyük.'));
          else parts.push(data);
        });
        response.on('error', (error) => done(error));
        response.on('end', () => {
          try {
            done(null, validate(Buffer.concat(parts).toString('utf8')));
          } catch (error) {
            done(error);
          }
        });
      },
    );
    request.on('timeout', () =>
      request.destroy(Error('Filtre güncellemesi zaman aşımına uğradı.')),
    );
    request.on('error', (error) => done(error));
  });
}
async function download(url, hops = 0) {
  if (!process.versions.electron || process.type !== 'browser') return nodeDownload(url, hops);
  const response = await require('electron').net.fetch(url, {
    redirect: 'manual',
    credentials: 'omit',
    signal: AbortSignal.timeout(30000),
    headers: { 'User-Agent': 'AkisIndir/1.32 filter-update' },
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    const next = new URL(response.headers.get('location'), url);
    const hosts = new Set(
      CATALOG.flatMap((item) => item.urls.map((value) => new URL(value).hostname)),
    );
    if (
      hops >= 3 ||
      next.protocol !== 'https:' ||
      !hosts.has(next.hostname) ||
      next.username ||
      next.password
    )
      throw Error('Filtre yönlendirmesi doğrulanamadı.');
    return download(next.href, hops + 1);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('Filtre sunucusu HTTP ' + response.status);
  }
  const reader = response.body.getReader(),
    chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 8 * 1024 * 1024) throw Error('Filtre listesi çok büyük.');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return validate(Buffer.concat(chunks).toString('utf8'));
}
function compile(text) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'adblock-build-worker.js'), {
      workerData: text,
    });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => {
      worker.terminate();
      finish(Error('Filtre derlemesi zaman aşımına uğradı.'));
    }, 60000);
    worker.once('error', (error) => finish(error));
    worker.once('message', (result) =>
      finish(result.error ? Error(result.error) : null, result),
    );
    worker.once('exit', () => {
      if (!settled) finish(Error('Filtre derlemesi tamamlanamadı.'));
    });
  });
}
function load(folder, bundled = false) {
  const meta = JSON.parse(fs.readFileSync(path.join(folder, 'filters.json'), 'utf8'));
  if (!bundled && (meta.format !== 2 || meta.engine !== '0.13.3'))
    throw Error('Eski filtre önbelleği.');
  const config = selection(meta.selection || DEFAULT_SELECTION);
  const file = (key, fallback) => {
    const name = meta[key] || fallback;
    if (!/^(?:filters|filters-popup|filters-[a-f0-9]{64}|popup-[a-f0-9]{64})\.bin$/.test(name))
      throw Error('Filtre dosyası geçersiz.');
    return fs.readFileSync(path.join(folder, name));
  };
  const bytes = file('file', 'filters.bin'),
    popupBytes = file('popupFile', 'filters-popup.bin');
  if (sha(bytes) !== meta.sha256 || sha(popupBytes) !== meta.popupSha256)
    throw Error('Filtre bütünlüğü doğrulanamadı.');
  const engine = new BraveEngine(),
    popupEngine = new BraveEngine();
  engine.load(bytes);
  popupEngine.load(popupBytes);
  return { engine, popupEngine, meta: { ...meta, selection: config } };
}
async function update(
  folder,
  config,
  { force = true, fetch = download, build = compile } = {},
) {
  config = selection(config);
  const bundled = path.join(__dirname, '../adblock-rust');
  await fsp.mkdir(folder, { recursive: true });
  const texts = [];
  for (const entry of CATALOG.filter((item) => config.lists.includes(item.id))) {
    for (const [index, url] of entry.urls.entries()) {
      const name = entry.id + (index ? '-' + index : '') + '.txt',
        cached = path.join(folder, name);
      let text;
      if (!force) {
        for (const base of [folder, bundled]) {
          try {
            text = validate(await fsp.readFile(path.join(base, name), 'utf8'));
            break;
          } catch {}
        }
      }
      if (!text) {
        text = validate(await fetch(url));
        await fsp.writeFile(cached + '.tmp', text);
        await fsp.rename(cached + '.tmp', cached);
      }
      texts.push(text);
    }
  }
  const text = texts.join('\n') + '\n' + config.rules;
  if (Buffer.byteLength(text) > 32 * 1024 * 1024) throw Error('Toplam filtre sınırı aşıldı.');
  const built = await build(text),
    bytes = Buffer.from(built.bytes),
    popupBytes = Buffer.from(built.popupBytes);
  const engine = new BraveEngine(),
    popupEngine = new BraveEngine();
  engine.load(bytes);
  popupEngine.load(popupBytes);
  const meta = {
    format: 2,
    engine: '0.13.3',
    updated: new Date().toISOString(),
    selection: config,
    sources: CATALOG.filter((item) => config.lists.includes(item.id)).flatMap(
      (item) => item.urls,
    ),
    sha256: sha(bytes),
    popupSha256: sha(popupBytes),
  };
  meta.file = 'filters-' + meta.sha256 + '.bin';
  meta.popupFile = 'popup-' + meta.popupSha256 + '.bin';
  for (const [name, data] of [
    [meta.file, bytes],
    [meta.popupFile, popupBytes],
  ]) {
    await fsp.writeFile(path.join(folder, name + '.tmp'), data);
    await fsp.rename(path.join(folder, name + '.tmp'), path.join(folder, name));
  }
  await fsp.writeFile(path.join(folder, 'filters.json.tmp'), JSON.stringify(meta));
  await fsp.rename(path.join(folder, 'filters.json.tmp'), path.join(folder, 'filters.json'));
  for (const name of await fsp.readdir(folder))
    if (
      /^(?:filters|popup)-[a-f0-9]{64}\.bin$/.test(name) &&
      name !== meta.file &&
      name !== meta.popupFile
    )
      await fsp.unlink(path.join(folder, name)).catch(() => {});
  return { engine, popupEngine, meta };
}
module.exports = { CATALOG, DEFAULT_SELECTION, selection, load, update, download, compile };
