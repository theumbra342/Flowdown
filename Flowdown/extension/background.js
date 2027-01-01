import { permissionPattern, requestPayload } from './session.js';
import { captureMessage, observe, openPicker, pickerMessage } from './capture.js';
const HOST = 'com.eren.akisindir';
export async function handleMessage(message, sender, api = chrome) {
  if (sender.id !== api.runtime.id) throw new Error('Yetkisiz uzantı isteği.');
  if (['media-state', 'media-player', 'media-observed', 'media-open'].includes(message.op)) {
    if (!sender.tab || sender.tab.incognito || !Number.isInteger(sender.tab.id))
      throw new Error('Geçersiz oynatıcı isteği.');
    if (message.op === 'media-open') return openPicker(message, sender, api);
    return observe(message, sender, api);
  }
  const path = String(sender.url || '').split('?')[0];
  if (path === api.runtime.getURL('picker.html')) {
    if (!['picker-list', 'picker-analyze', 'picker-send'].includes(message.op))
      throw new Error('Geçersiz video işlemi.');
    return pickerMessage(message, api);
  }
  if (sender.url !== api.runtime.getURL('popup.html')) throw new Error('Yetkisiz uzantı isteği.');
  if (
    [
      'capture-start',
      'capture-stop',
      'capture-list',
      'capture-send',
      'capture-analyze',
      'capture-disable',
    ].includes(message.op)
  )
    return await captureMessage(message, api);
  if (message.op === 'ping') return await api.runtime.sendNativeMessage(HOST, { op: 'ping' });
  if (message.op !== 'send' || !Number.isInteger(message.tabId)) throw new Error('Geçersiz istek.');
  const tab = await api.tabs.get(message.tabId);
  if (tab.incognito) throw new Error('Bu sürüm gizli penceredeki oturumları aktarmıyor.');
  if (tab.url !== message.expectedUrl)
    throw new Error('Sayfa değişti. Uzantıyı kapatıp yeniden aç.');
  let cookies = [];
  if (message.withSession) {
    const granted = await api.permissions.contains({
      permissions: ['cookies'],
      origins: [permissionPattern(tab.url)],
    });
    if (!granted) throw new Error('Bu siteye oturum erişimi izni verilmedi.');
    const stores = await api.cookies.getAllCookieStores();
    const store = stores.find((item) => item.tabIds.includes(tab.id));
    if (!store) throw new Error('Bu sekmenin çerez deposu bulunamadı.');
    // getAll is always restricted to the selected URL and its actual cookie store.
    cookies = await api.cookies.getAll({ url: tab.url, storeId: store.id });
  }
  const payload = requestPayload(tab, cookies, message.withSession, navigator.userAgent);
  return await api.runtime.sendNativeMessage(HOST, payload);
}
if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    handleMessage(message, sender)
      .then((result) => respond(result))
      .catch((error) =>
        respond({
          ok: false,
          error: String(error.message || 'İşlem tamamlanamadı.').slice(0, 300),
        }),
      );
    return true;
  });
}
