import { webUrl, permissionPattern } from './session.js';
import { renderMedia } from './media-ui.js';
let tab = null,
  signature = '',
  working = false;
const selections = new Map();
const $ = (id) => document.getElementById(id);
const status = (text) => ($('status').textContent = text);
function busy(value) {
  working = value;
  document.querySelectorAll('button,select').forEach((button) => (button.disabled = value));
  if (!value)
    for (const id of ['send', 'session', 'revoke', 'captureStart', 'captureStop', 'captureRefresh'])
      $(id).disabled = !tab;
}
async function request(op, more = {}) {
  const result = await chrome.runtime.sendMessage({
    op,
    tabId: tab?.id,
    expectedUrl: tab?.url,
    ...more,
  });
  if (!result?.ok) throw new Error(result?.error || 'Program bağlantısı kurulamadı.');
  return result;
}
async function refresh() {
  if (!tab || working) return;
  const r = await request('capture-list');
  if (working) return;
  const value = JSON.stringify(r);
  if (signature === value) return;
  signature = value;
  $('captureStart').textContent = r.active
    ? 'Otomatik algılama açık'
    : 'Otomatik algılamayı etkinleştir';
  renderMedia($('mediaList'), r.items, act, status, busy, selections);
}
async function act(op, mediaId, more = {}) {
  busy(true);
  status(op === 'analyze' ? 'Video kaliteleri inceleniyor…' : 'Programa gönderiliyor…');
  try {
    const r = await request(op === 'analyze' ? 'capture-analyze' : 'capture-send', {
      mediaId,
      ...more,
    });
    status(op === 'analyze' ? 'Kaliteyi seçip indir.' : r.message || 'Gönderildi.');
    signature = '';
  } catch (e) {
    status(e.message);
  } finally {
    busy(false);
    await refresh().catch((e) => status(e.message));
  }
}
try {
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!current || current.incognito) throw new Error('Normal pencerede bir video sayfası aç.');
  webUrl(current.url);
  tab = current;
  $('site').textContent = new URL(tab.url).hostname;
  $('title').textContent = tab.title || tab.url;
  busy(false);
} catch (e) {
  status(e.message);
  $('site').textContent = 'Video sayfası gerekli';
}
async function send(withSession) {
  if (!tab) return;
  try {
    const permission = withSession
      ? chrome.permissions.request({
          permissions: ['cookies'],
          origins: [permissionPattern(tab.url)],
        })
      : Promise.resolve(true);
    busy(true);
    if (!(await permission)) throw new Error('Oturum erişim izni verilmedi.');
    const r = await request('send', { withSession });
    status(r.message || 'Gönderildi.');
  } catch (e) {
    status(e.message);
  } finally {
    busy(false);
  }
}
$('send').addEventListener('click', () => send(false));
$('session').addEventListener('click', () => send(true));
$('captureStart').addEventListener('click', async () => {
  if (!tab) return;
  try {
    const permission = chrome.permissions.request({ origins: ['http://*/*', 'https://*/*'] });
    busy(true);
    if (!(await permission)) throw new Error('Site erişim izni verilmedi.');
    await request('capture-start');
    signature = '';
    status(
      'Otomatik algılama açık. Videoyu oynat; üzerindeki Videoyu indir düğmesini kullanabilirsin.',
    );
  } catch (e) {
    status(e.message);
  } finally {
    busy(false);
    await refresh().catch(() => {});
  }
});
$('captureStop').addEventListener('click', async () => {
  try {
    await request('capture-stop');
    signature = '';
    $('mediaList').replaceChildren();
    $('captureStart').textContent = 'Bu sekmede algılamayı aç';
    status('Bu sekmede algılama durduruldu. Diğer sekmeler çalışmaya devam eder.');
  } catch (e) {
    status(e.message);
  }
});
$('captureRefresh').addEventListener('click', () => refresh().catch((e) => status(e.message)));
$('captureRevoke').addEventListener('click', async () => {
  try {
    if (tab) await request('capture-disable');
    await chrome.permissions.remove({ origins: ['http://*/*', 'https://*/*'] });
    signature = '';
    $('mediaList').replaceChildren();
    $('captureStart').textContent = 'Otomatik algılamayı etkinleştir';
    status('Otomatik algılama kapatıldı ve medya erişim izni kaldırıldı.');
  } catch (e) {
    status(e.message);
  }
});
$('test').addEventListener('click', async () => {
  busy(true);
  try {
    const r = await request('ping');
    status('Windows bağlantısı hazır • ' + r.version);
  } catch {
    status('Windows bağlantısı kurulamadı. Program klasöründeki UzantiKur.cmd dosyasını çalıştır.');
  } finally {
    busy(false);
  }
});
$('revoke').addEventListener('click', async () => {
  try {
    await chrome.permissions.remove({ origins: [permissionPattern(tab.url)] });
    status('Site izni kaldırıldı. Kayıtlı oturumlar programdan silinebilir.');
  } catch (e) {
    status(e.message);
  }
});
if (tab)
  await refresh().catch(() => {
    $('captureStart').textContent = 'Otomatik algılamayı etkinleştir';
  });
setInterval(() => refresh().catch(() => {}), 2000);
