'use strict';
(() => {
  const rows = [
    ['history', 'Tarama geçmişi', 'Seçilen zaman aralığındaki ziyaretler'],
    [
      'cookies',
      'Çerezler ve diğer site verileri',
      'Tüm zamanlar · Site oturumları kapanabilir',
    ],
    [
      'cache',
      'Önbelleğe alınan resimler ve dosyalar',
      'Tüm zamanlar · Sayfalar ilk açılışta daha yavaş yüklenebilir',
    ],
    [
      'downloads',
      'İndirme geçmişi',
      'Seçilen aralık · Dosyalar, devam eden ve duraklatılan işler korunur',
    ],
    [
      'siteSettings',
      'Site ve kalkan ayarları',
      'Tüm zamanlar · İzinler, yakınlaştırma ve siteye özel filtre tercihleri',
    ],
    [
      'hostedData',
      'Barındırılan uygulama verileri',
      'Tüm zamanlar · Service Worker ve site dosya sistemleri',
    ],
  ];
  const el = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  async function call(name, data = {}) {
    const r = await window.akis.command(name, data);
    if (r?.error) throw Error(r.error);
    return r?.value;
  }
  const dialog = el('dialog', undefined, 'clear-data-dialog');
  dialog.id = 'clear-data-dialog';
  dialog.setAttribute('aria-label', 'Tarama verilerini sil');
  const tabs = el('div', undefined, 'clear-data-tabs'),
    periods = el('div', undefined, 'clear-data-periods'),
    list = el('div', undefined, 'clear-data-list'),
    notice = el('p', undefined, 'clear-data-notice'),
    message = el('p', '', 'clear-data-message'),
    footer = el('div', undefined, 'clear-data-footer'),
    cancel = el('button', 'İptal'),
    submit = el('button', 'Bu cihazdan sil', 'clear-data-primary');
  let mode = 'now',
    period = 'all',
    info = {},
    busy = false,
    values = { now: { history: true }, exit: {} };
  message.setAttribute('role', 'status');
  for (const [key, label] of [
    ['now', 'Tarama verilerini sil'],
    ['exit', 'Çıkışta verileri temizle'],
  ]) {
    const b = el('button', label);
    b.dataset.mode = key;
    b.onclick = () => {
      mode = key;
      draw();
    };
    tabs.append(b);
  }
  for (const [key, label] of [
    ['quarter', 'Son 15 dk.'],
    ['hour', 'Son bir saat'],
    ['week', 'Son 7 gün'],
  ]) {
    const b = el('button', label);
    b.dataset.period = key;
    b.onclick = () => {
      period = key;
      draw();
    };
    periods.append(b);
  }
  const more = el('select');
  more.setAttribute('aria-label', 'Diğer zaman aralıkları');
  for (const [key, label] of [
    ['more', 'Daha fazla'],
    ['day', 'Son 24 saat'],
    ['month', 'Son 4 hafta'],
    ['all', 'Tüm zamanlar'],
  ]) {
    const o = el('option', label);
    o.value = key;
    more.append(o);
  }
  more.onchange = () => {
    if (more.value !== 'more') {
      period = more.value;
      draw();
    }
  };
  periods.append(more);
  function draw() {
    for (const b of tabs.children) {
      b.classList.toggle('active', b.dataset.mode === mode);
      b.disabled = busy;
    }
    for (const b of periods.querySelectorAll('button')) {
      b.classList.toggle('active', b.dataset.period === period);
      b.disabled = busy;
    }
    more.disabled = busy;
    more.value = ['day', 'month', 'all'].includes(period) ? period : 'more';
    periods.hidden = mode === 'exit';
    list.replaceChildren();
    for (const [key, text, hint] of rows) {
      const label = el('label'),
        check = el('input'),
        detail = el('span');
      check.type = 'checkbox';
      check.name = key;
      check.checked = !!values[mode][key];
      check.disabled = busy;
      check.onchange = () => {
        values[mode][key] = check.checked;
        submit.disabled = mode === 'now' && !Object.values(values[mode]).some(Boolean);
      };
      detail.append(el('strong', text));
      detail.append(el('small', mode === 'exit' ? 'Tarayıcı kapanırken tüm zamanlar' : hint));
      if (mode === 'now' && key === 'history')
        detail.append(el('small', 'Toplam ' + (info.history || 0) + ' kayıt'));
      if (mode === 'now' && key === 'cookies')
        detail.append(el('small', 'Toplam ' + (info.cookies || 0) + ' çerez'));
      label.append(check, detail);
      list.append(label);
    }
    notice.textContent =
      mode === 'exit'
        ? 'Bu seçimler kaydedilir; normal tarayıcı verilerine tarayıcı kapanırken uygulanır. İndirilen dosyalar silinmez.'
        : 'Normal tarayıcı verileri temizlenir. Zaman aralığı geçmiş ve indirme kayıtlarına uygulanır; diğer seçili veriler tüm zamanlardan silinir. Gizli sekmeler kendi kapanışlarında temizlenir.';
    submit.textContent = mode === 'exit' ? 'Kaydet' : 'Bu cihazdan sil';
    submit.disabled = busy || (!Object.values(values[mode]).some(Boolean) && mode === 'now');
    cancel.disabled = busy;
  }
  async function close() {
    dialog.close();
  }
  cancel.onclick = () => close().catch((e) => (message.textContent = e.message));
  dialog.oncancel = (event) => {
    if (busy) event.preventDefault();
  };
  dialog.onclose = () => call('browserOverlay', { open: false }).catch(() => {});
  submit.onclick = async () => {
    busy = true;
    message.textContent = mode === 'exit' ? 'Kaydediliyor…' : 'Temizleniyor…';
    draw();
    try {
      if (mode === 'exit') await call('browsingDataExit', { selection: values.exit });
      else {
        const result = await call('browsingDataClear', {
          selection: values.now,
          period,
          allTimeSiteData: true,
        });
        document.getElementById('history-feedback').textContent = result.message;
        await window.historyUI.reload();
      }
      await close();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      busy = false;
      draw();
    }
  };
  footer.append(cancel, submit);
  dialog.append(tabs, periods, list, notice, message, footer);
  document.body.append(dialog);
  window.clearDataUI = {
    async open() {
      info = await call('browsingDataInfo');
      values.exit = { ...info.exit };
      mode = 'now';
      message.textContent = '';
      draw();
      await call('browserOverlay', { open: true });
      if (!dialog.open) dialog.showModal();
    },
  };
})();
