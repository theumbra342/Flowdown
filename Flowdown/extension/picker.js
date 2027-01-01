import { renderMedia } from './media-ui.js';
const ticket = new URL(location.href).searchParams.get('ticket');
const list = document.getElementById('mediaList');
const status = (text) => (document.getElementById('status').textContent = text);
const selections = new Map();
let working = false,
  closing = false,
  signature = '',
  selectedId = '';
async function request(op, more = {}) {
  const r = await chrome.runtime.sendMessage({ op, ticket, ...more });
  if (!r?.ok) throw new Error(r?.error || 'Program bağlantısı kurulamadı.');
  return r;
}
function busy(value) {
  working = value;
  list.querySelectorAll('button,select').forEach((node) => (node.disabled = value));
}
async function act(op, mediaId, more = {}) {
  busy(true);
  status(
    op === 'analyze' ? 'Mevcut video kaliteleri inceleniyor…' : 'İndirme programa gönderiliyor…',
  );
  try {
    const r = await request('picker-' + op, { mediaId, ...more });
    if (op === 'send') {
      closing = true;
      window.close();
      return;
    }
    status('Kaliteyi seçip indir.');
    signature = '';
  } catch (e) {
    status(e.message);
  } finally {
    if (!closing) {
      busy(false);
      await refresh().catch((e) => status(e.message));
    }
  }
}
async function refresh() {
  if (working || closing) return;
  const r = await request('picker-list');
  if (working || closing) return;
  selectedId = r.selectedId;
  const visible = r.items.filter((item) => item.id === selectedId);
  const value = JSON.stringify(visible);
  if (value !== signature) {
    signature = value;
    renderMedia(list, visible, act, status, busy, selections, { onlyReady: true });
  }
}
document.getElementById('close').addEventListener('click', () => window.close());
try {
  await refresh();
  const target =
    selectedId && list.querySelector('button[data-analyze="' + CSS.escape(selectedId) + '"]');
  if (target) target.click();
  else status('İndirmek istediğin videoyu seç.');
} catch (e) {
  status(e.message);
}
setInterval(() => refresh().catch((e) => status(e.message)), 2000);
