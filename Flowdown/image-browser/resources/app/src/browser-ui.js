'use strict';
(() => {
  let state,
    section = 'settings',
    signature = '';
  const dialog = document.getElementById('browser-dialog'),
    body = document.getElementById('browser-dialog-body'),
    feedback = document.getElementById('browser-feedback');
  const labels = {
    camera: 'Kamera',
    microphone: 'Mikrofon',
    notifications: 'Bildirimler',
    geolocation: 'Konum',
    'clipboard-read': 'Panoyu okuma',
    fullscreen: 'Tam ekran',
    'local-network': 'Yerel ağ',
    'loopback-network': 'Yerel servisler',
    'speaker-selection': 'Ses çıkışı',
  };
  const el = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  async function call(name, data = {}) {
    const result = await window.akis.command(name, data);
    if (result?.error) throw Error(result.error);
    return result?.value;
  }
  function button(text, action, cls) {
    const b = el('button', text, cls);
    b.type = 'button';
    b.onclick = () =>
      Promise.resolve()
        .then(action)
        .catch((e) => (feedback.textContent = e.message));
    return b;
  }
  function backgroundShortcut(node, url) {
    let pressed = false;
    node.onmousedown = (e) => {
      if (e.button === 1) {
        pressed = true;
        e.preventDefault();
      }
    };
    node.onmouseleave = () => {
      pressed = false;
    };
    node.onmouseup = (e) => {
      if (e.button === 1 && pressed) {
        pressed = false;
        e.preventDefault();
        call('openURLTab', { url, background: true }).catch(
          (error) => (feedback.textContent = error.message),
        );
      }
    };
    node.onauxclick = (e) => {
      if (e.button === 1) e.preventDefault();
    };
  }
  function row(title, detail, actions = []) {
    const r = el('div', undefined, 'browser-manager-row'),
      info = el('div');
    info.append(el('strong', title), el('p', detail));
    r.append(info, ...actions);
    return r;
  }
  function close() {
    dialog.close();
    call('browserOverlay', { open: false }).catch(() => {});
    call('visible', { visible: window.__browserTabVisible?.() && !state.home }).catch(
      () => {},
    );
  }
  async function open(next = 'settings') {
    if (next === 'cookies') {
      close();
      await call('cookiesOpen');
      return;
    }
    if (next === 'history') {
      await call('historyOpen');
      return;
    }
    section = next;
    document.querySelector('.browser-dialog-head h2').textContent =
      {
        settings: 'Tarayıcı ayarları',
        extensions: 'Uzantılar',
        permissions: 'Site izinleri',
        bookmarks: 'Yer imleri',
      }[next] || 'Tarayıcı';
    feedback.textContent = '';
    await call('browserOverlay', { open: true });
    await call('visible', { visible: false });
    if (!dialog.open) dialog.showModal();
    await panel();
  }
  async function panel() {
    body.replaceChildren();
    document
      .querySelectorAll('[data-browser-section]')
      .forEach((b) => b.classList.toggle('active', b.dataset.browserSection === section));
    const list = el('div', undefined, 'browser-manager-list');
    const sections = {
      bookmarks: renderBookmarks,
      permissions: renderPermissions,
      extensions: renderExtensions,
      settings: renderSettings,
    };
    sections[section]?.(list);
  }
  function renderBookmarks(list) {
    body.append(list);
    if (!state.bookmarks.length)
      list.append(el('p', 'Bir site açıp adres çubuğundaki yıldızla kaydedebilirsin.'));
    for (const b of state.bookmarks) {
      const input = el('input');
      input.value = b.title;
      input.setAttribute('aria-label', 'Yer imi adı');
      input.onchange = () =>
        call('bookmarkRename', { url: b.url, title: input.value }).catch(
          (e) => (feedback.textContent = e.message),
        );
      const r = row('', b.url, [
        button('Aç', () => {
          close();
          return window.__browserNavigate(b.url);
        }),
        button('Sil', async () => {
          await call('bookmarkDelete', { url: b.url });
          state = await call('state');
          await panel();
        }),
      ]);
      r.firstChild.prepend(input);
      list.append(r);
    }
  }

  function renderPermissions(list) {
    body.append(button('Bu sekmenin çerezlerini görüntüle', () => open('cookies')));
    body.append(
      el(
        'p',
        'İzinler her site için ayrıdır. Değişiklikten sonra açık sayfayı yeniden yükle.',
      ),
      list,
    );
    let site = '';
    try {
      if (!state.home) site = new URL(state.url).origin;
    } catch {}
    const sites = [
      ...new Set([site, ...Object.keys(state.browser.permissions)].filter(Boolean)),
    ];
    if (!sites.length)
      list.append(el('p', 'Bir site açınca izinlerini burada yönetebilirsin.'));
    for (const host of sites) {
      const card = el('div', undefined, 'browser-permission-card');
      card.append(el('h3', host));
      for (const [key, label] of Object.entries(labels)) {
        const line = el('label', label),
          select = el('select');
        for (const [value, text] of [
          ['ask', 'Her seferinde sor'],
          ['allow', 'İzin ver'],
          ['deny', 'Engelle'],
        ]) {
          const option = el('option', text);
          option.value = value;
          select.append(option);
        }
        select.value = state.browser.permissions[host]?.[key] || 'ask';
        select.setAttribute('aria-label', host + ' ' + label);
        select.onchange = () =>
          call('browserPermission', { site: host, key, value: select.value }).catch(
            (e) => (feedback.textContent = e.message),
          );
        line.append(select);
        card.append(line);
      }
      list.append(card);
    }
  }

  function renderExtensions(list) {
    body.append(
      el('h3', 'Uzantılar'),
      el(
        'p',
        'Chrome Web Mağazası bağlantısından veya dosyadan uyumlu uzantıları yükle. Bazı uzantılar bu tarayıcıda kısmen çalışabilir.',
      ),
    );
    const store = el('form', undefined, 'extension-store-form'),
      input = el('input');
    input.type = 'url';
    input.placeholder = 'Chrome Web Mağazası bağlantısı';
    input.setAttribute('aria-label', 'Chrome Web Mağazası bağlantısı');
    input.required = true;
    const fetch = el('button', 'Mağazadan getir');
    fetch.type = 'submit';
    store.append(input, fetch);
    store.onsubmit = async (event) => {
      event.preventDefault();
      fetch.disabled = true;
      fetch.textContent = 'İndiriliyor…';
      feedback.textContent = '';
      try {
        const preview = await call('extensionStorePrepare', { url: input.value });
        showPreview(preview);
      } catch (e) {
        feedback.textContent = e.message;
      } finally {
        fetch.disabled = false;
        fetch.textContent = 'Mağazadan getir';
      }
    };
    body.append(
      store,
      button('Chrome Web Mağazası’nı aç', () => {
        close();
        return call('openURLTab', { url: 'https://chromewebstore.google.com/' });
      }),
      button('Klasörden yükle', () => prepare('folder')),
      button('ZIP / CRX yükle', () => prepare('file')),
      list,
    );
    for (const e of state.browser.extensions)
      list.append(
        row(
          e.name + ' · ' + e.version,
          (e.error || '') +
            (e.permissions?.length ? ' · Erişim: ' + e.permissions.join(', ') : ''),
          [
            button(e.enabled ? 'Kapat' : 'Aç', async () => {
              await call('extensionToggle', { key: e.key, enabled: !e.enabled });
              feedback.textContent = 'Değişiklik için açık sayfayı yeniden yükle.';
              state = await call('state');
              await panel();
            }),
            button('Menü', () => call('extensionOpen', { key: e.key })),
            button('Kaldır', async () => {
              if (confirm(e.name + ' kaldırılsın mı?')) {
                await call('extensionRemove', { key: e.key });
                state = await call('state');
                await panel();
              }
            }),
          ],
        ),
      );
    if (!state.browser.extensions.length)
      list.append(el('p', 'Henüz yüklenmiş uzantı yok.', 'manager-empty'));
  }

  function renderSettings(list) {
    body.append(el('p', 'Tarayıcı tercihleri bu Windows hesabında saklanır.'));
    for (const [key, title, detail] of [
      [
        'sleepTabs',
        'Kullanılmayan sekmeleri uyut',
        'Süre dolunca arka plan sayfalarını bellekten boşalt. Sabit, gizli, oynayan medya ve devam eden işi olan sekmeler korunur.',
      ],
      [
        'tabAnimations',
        'Sekme animasyonları',
        'Yeni sekmeler açılırken ve kapanırken yumuşak geçiş kullan.',
      ],
      [
        'restoreTabs',
        'Son açık sekmeleri geri aç',
        'Uygulama açıldığında kaldığın yerden devam et.',
      ],
      [
        'historyEnabled',
        'Gezinme geçmişini kaydet',
        'Ziyaretler ana sayfadaki son siteleri de oluşturur.',
      ],
      [
        'rememberCookies',
        'Çerezleri ve site oturumlarını hatırla',
        'Kapalıysa uygulamadan çıkarken çerezler temizlenir.',
      ],
    ]) {
      const check = el('input');
      check.type = 'checkbox';
      check.checked = state.browser[key];
      check.onchange = () =>
        call('browserSettings', { [key]: check.checked }).catch(
          (e) => (feedback.textContent = e.message),
        );
      const label = el('label', undefined, 'browser-setting');
      label.append(check, el('strong', title), el('span', detail));
      body.append(label);
    }
    const sleepLabel = el('label', 'Uyutma süresi', 'sleep-setting');
    const sleepSelect = el('select');
    sleepSelect.setAttribute('aria-label', 'Sekme uyutma süresi');
    for (const minutes of [1, 5, 10, 30, 60]) {
      const option = el('option', minutes + ' dakika');
      option.value = String(minutes);
      sleepSelect.append(option);
    }
    sleepSelect.value = String(state.browser.sleepMinutes);
    sleepSelect.onchange = () =>
      call('browserSettings', { sleepMinutes: Number(sleepSelect.value) }).catch(
        (e) => (feedback.textContent = e.message),
      );
    sleepLabel.append(sleepSelect);
    body.append(sleepLabel, el('h3', 'Sekme görünümü'));
    for (const [design, title, detail] of [
      ['classic', '1 · Klasik şerit', 'Geniş başlıklar, belirgin etkin sekme.'],
      ['pill', '2 · Yüzen sekmeler', 'Yuvarlak sekmeler, daha ferah görünüm.'],
      ['rail', '3 · Dikey sekmeler', 'Başlıkları solda alt alta gör.'],
    ]) {
      const b = button(
        title + ' — ' + detail,
        async () => {
          await call('browserSettings', { design });
          state = await call('state');
          render(state);
          await panel();
        },
        'browser-design-option',
      );
      b.setAttribute('aria-pressed', String(state.browser.design === design));
      body.append(b);
    }
  }
  function showPreview(p) {
    body.replaceChildren(
      el('h3', p.name + ' · ' + p.version),
      el(
        'p',
        p.source === 'store'
          ? 'Chrome Web Mağazası · İmza doğrulandı'
          : p.source === 'crx'
            ? 'CRX3 · İmza doğrulandı'
            : 'Yerel uzantı',
      ),
      el('p', p.warnings?.join(' ') || ''),
      el('h4', 'İstenen erişimler'),
      el('p', p.permissions.join(' · ') || 'Ek izin bildirilmedi.'),
      button('Uzantıyı yükle', async () => {
        await call('extensionConfirm', { key: p.key });
        state = await call('state');
        await panel();
      }),
      button('Vazgeç', async () => {
        await call('extensionDiscard');
        await panel();
      }),
    );
  }
  async function prepare(kind) {
    const p = await call('extensionPick', { kind });
    if (p) showPreview(p);
  }
  async function installCurrent() {
    const url = state?.url;
    await open('extensions');
    feedback.textContent = 'Mağaza paketi indiriliyor ve imzası doğrulanıyor…';
    try {
      const p = await call('extensionStorePrepare', { url });
      feedback.textContent = '';
      showPreview(p);
    } catch (e) {
      feedback.textContent = e.message;
    }
  }
  function render(next) {
    state = next;
    if (!state.browser) return;
    document
      .getElementById('bookmarks-bar')
      .classList.toggle('hidden', !state.home && !state.bookmarks.length);
    document.body.dataset.browserDesign = state.browser.design;
    const sig = JSON.stringify([
      state.browser.recent,
      state.bookmarks,
      state.browser.siteIcons,
    ]);
    if (sig !== signature) {
      signature = sig;
      const root = document.getElementById('recent-sites');
      root.replaceChildren();
      for (const h of state.browser.recent) {
        const b = button('', () => window.__browserNavigate(h.url), 'recent-site');
        const mark = el(
          'span',
          new URL(h.url).hostname.replace(/^www\./, '')[0].toUpperCase(),
          'site-monogram',
        );
        if (state.browser.siteIcons?.[new URL(h.url).origin]) {
          const image = el('img');
          image.src = state.browser.siteIcons[new URL(h.url).origin];
          image.alt = '';
          mark.replaceChildren(image);
        }
        const info = el('span', undefined, 'recent-info');
        info.append(el('strong', h.title), el('small', new URL(h.url).hostname));
        b.append(mark, info);
        b.title = h.url;
        backgroundShortcut(b, h.url);
        b.oncontextmenu = (e) => {
          e.preventDefault();
          call('recentMenu', { url: h.url }).catch((e) => (feedback.textContent = e.message));
        };
        root.append(b);
      }
      if (!state.browser.recent.length)
        root.append(el('p', 'Ziyaret ettiğin sayfalar burada görünecek.', 'recent-empty'));
      const pins = document.getElementById('bookmark-items');
      pins.replaceChildren();
      for (const b of state.bookmarks) {
        const pin = button('', () => window.__browserNavigate(b.url), 'bookmark-item');
        pin.append(
          el(
            'span',
            new URL(b.url).hostname.replace(/^www\./, '')[0].toUpperCase(),
            'bookmark-icon',
          ),
          el('span', b.title),
        );
        const imageURL = state.browser.siteIcons?.[new URL(b.url).origin];
        if (imageURL) {
          const image = el('img');
          image.src = imageURL;
          image.alt = '';
          pin.firstChild.replaceChildren(image);
        }
        pin.title = b.url;
        backgroundShortcut(pin, b.url);
        pin.oncontextmenu = (e) => {
          e.preventDefault();
          call('bookmarkMenu', { url: b.url }).catch(
            (e) => (feedback.textContent = e.message),
          );
        };
        pins.append(pin);
      }
      if (!state.bookmarks.length)
        pins.append(
          el('span', 'Yer imlerin burada görünecek · Bir sayfada Ctrl+D', 'bookmarks-empty'),
        );
    }
    requestAnimationFrame(() => window.__browserResize?.());
  }
  document.getElementById('bookmarks-manage').onclick = () => open('bookmarks');
  document.getElementById('browser-manager').onclick = () => call('browserMenu');
  document.getElementById('browser-dialog-close').onclick = close;
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  dialog.addEventListener('close', () => call('extensionDiscard').catch(() => {}));
  document
    .querySelectorAll('[data-browser-section]')
    .forEach((b) => (b.onclick = () => open(b.dataset.browserSection)));

  window.browserUI = { open, close, render, installCurrent, isOpen: () => dialog.open };
})();
