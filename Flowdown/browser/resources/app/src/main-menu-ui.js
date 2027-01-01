'use strict';
(() => {
  const { el, icon, row, call } = window.menuComponents;
  let page = 'main',
    signature = '';
  const act = (action, value) => call('panelAction', { action, value });
  function render(state, force = false) {
    const sig = JSON.stringify([page, state.menu, state.private]);
    if (!force && signature === sig) return;
    signature = sig;
    const root = document.getElementById('content'),
      focused = document.activeElement?.id;
    root.replaceChildren();
    root.className = 'browser-menu-content';
    const add = (symbol, label, action, shortcut, needsPage = false) => {
      const item = row(symbol, label, () => act(action), shortcut);
      item.dataset.action = action;
      item.disabled = needsPage && !state.menu.page;
      root.append(item);
      return item;
    };
    const submenu = (symbol, label, next) =>
      root.append(
        row(
          symbol,
          label,
          () => {
            page = next;
            render(state, true);
          },
          '',
          true,
        ),
      );
    const separator = () => root.append(el('hr'));
    if (page !== 'main') {
      root.append(
        row('back', page === 'tools' ? 'Diğer araçlar' : 'Kaydet ve paylaş', () => {
          page = 'main';
          render(state, true);
        }),
      );
      separator();
      if (page === 'tools') {
        add('search', 'Sayfada bul', 'find', 'Ctrl+F', true);
        add('reader', 'Okuma modu', 'reader', 'F9', true);
        add('split', 'Bölünmüş görünüm', 'split');
        add('search', 'Sekmelerde ara', 'search', 'Ctrl+Shift+A');
        add('sessions', 'Kayıtlı oturumlar', 'sessions', 'Ctrl+Shift+S');
        add('refresh', 'Kapatılan sekmeyi yeniden aç', 'reopen', 'Ctrl+Shift+T');
      } else add('share', 'Bağlantıyı kopyala', 'copy', '', true);
      return;
    }
    const layouts = el('div', undefined, 'menu-layouts');
    layouts.append(el('span', 'Sekmeler'));
    for (const [value, label] of [
      ['classic', 'Klasik'],
      ['pill', 'Yüzen'],
      ['rail', 'Dikey'],
    ]) {
      const b = el('button', label);
      b.setAttribute('aria-pressed', String(state.menu.design === value));
      b.onclick = () => act('design', value).catch(window.menuComponents.report);
      layouts.append(b);
    }
    root.append(layouts);
    separator();
    add('tab', 'Yeni sekme', 'new', 'Ctrl+T');
    add('private', 'Yeni gizli sekme', 'private', 'Ctrl+Shift+N');
    separator();
    add('history', 'Geçmiş', 'history', 'Ctrl+H');
    add('bookmark', 'Yer işaretleri', 'bookmarks');
    add('download', 'İndirmeler', 'downloads', 'Ctrl+J');
    add('download', 'Sonra indir', 'downloadLater');
    add('puzzle', 'Uzantılar', 'extensions');
    add('cookie', 'Çerezler ve site verileri', 'cookies');
    add('trash', 'Tarama verilerini sil', 'clearData', 'Ctrl+Shift+Del');
    separator();
    const zoom = el('div', undefined, 'menu-zoom');
    zoom.append(icon('zoom'), el('span', 'Yakınlaştır'));
    for (const [value, label, title] of [
      ['out', '−', 'Uzaklaştır'],
      [1, '%' + state.menu.zoom, 'Yakınlaştırmayı sıfırla'],
      ['in', '+', 'Yakınlaştır'],
    ]) {
      const b = el('button', label);
      b.id = 'zoom-' + value;
      b.setAttribute('aria-label', title);
      b.disabled = !state.menu.page;
      b.onclick = () => act('zoom', value).catch(window.menuComponents.report);
      zoom.append(b);
    }
    const full = row('fullscreen', '', () => act('fullscreen'));
    full.setAttribute('aria-label', 'Tam ekran');
    zoom.append(full);
    root.append(zoom);
    separator();
    add('print', 'Yazdır…', 'print', '', true);
    submenu('share', 'Kaydet ve paylaş', 'share');
    submenu('tools', 'Diğer araçlar', 'tools');
    separator();
    add('shield', 'Reklam engelleme', 'shields');
    add('settings', 'Ayarlar', 'settings');
    add('exit', 'Çıkış', 'exit');
    if (focused) document.getElementById(focused)?.focus();
  }
  window.mainMenuUI = { render };
})();
