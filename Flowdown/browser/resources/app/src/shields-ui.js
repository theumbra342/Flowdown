'use strict';
(() => {
  const { el, icon, row, toggle, select, call, report } = window.menuComponents;
  let view = 'site',
    signature = '',
    current;
  async function apply(command, data) {
    const result = await call(command, data);
    render(await call('panelState'));
    if (typeof result === 'string') document.getElementById('feedback').textContent = result;
  }
  function go(next) {
    view = next;
    signature = '';
    render(current);
  }
  function render(state) {
    current = state;
    const info = state.adblock;
    if (!info) return;
    const sig = JSON.stringify([
      view,
      state.private,
      info.site,
      info.enabled,
      info.globalEnabled,
      info.settings,
      info.defaults,
      info.overridden,
      info.updated,
      info.lists,
      info.customRules,
    ]);
    const root = document.getElementById('content');
    if (signature !== sig) {
      signature = sig;
      root.replaceChildren();
      root.className = 'shields-content';
      const setting = (name, title, control) => {
        const r = el('div', undefined, 'shield-setting');
        r.append(icon(name), el('span', title), control);
        root.append(r);
      };
      const policy = (scope) => {
        const options = scope === 'site' ? info.settings : info.defaults;
        const change = (options) => apply('adblockConfigure', { scope, options });
        const mode = select(
          'Reklam ve izleyici filtreleme',
          [
            ['standard', 'Standart'],
            ['aggressive', 'Yoğun'],
          ],
          options.mode,
          (mode) => change({ mode }),
        );
        mode.disabled = scope === 'site' && !info.site;
        setting('shield', 'İzleyiciler ve reklamlar', mode);
        for (const [key, name, title] of [
          ['cosmetic', 'eye', 'Reklam alanlarını gizle'],
          ['popups', 'popup', 'Reklam sekmelerini engelle'],
        ]) {
          const control = toggle(title, options[key], (enabled) => change({ [key]: enabled }));
          control.querySelector('input').disabled = scope === 'site' && !info.site;
          setting(name, title, control);
        }
        root.append(
          el(
            'p',
            'Standart üçüncü tarafları, Yoğun aynı siteye ait eşleşen istekleri de filtreler.',
            'shield-note',
          ),
        );
      };
      if (view !== 'site')
        root.append(
          row('back', view === 'lists' ? 'Filtre listeleri' : 'Genel ayarlar', () =>
            go('site'),
          ),
          el('hr'),
        );
      if (view === 'lists') {
        root.append(
          el(
            'p',
            state.private
              ? 'Listeleri normal oturumdan yönet. Gizli site tercihlerin kaydedilmez.'
              : 'Seçtiğin listeler bütün normal ve gizli sekmelerde kullanılır.',
            'shield-note',
          ),
        );
        const form = el('form', undefined, 'filter-form');
        for (const item of info.lists) {
          const label = el('label', undefined, 'filter-choice'),
            check = el('input'),
            text = el('span');
          check.type = 'checkbox';
          check.name = item.id;
          check.checked = item.enabled;
          text.append(el('strong', item.title), el('small', item.detail));
          label.append(check, text);
          form.append(label);
        }
        const label = el('label', 'Özel filtre kuralları', 'filter-custom-label'),
          rules = el('textarea');
        rules.value = info.customRules;
        rules.maxLength = 65536;
        rules.rows = 5;
        rules.setAttribute('aria-label', 'Özel filtre kuralları');
        rules.placeholder = '||ads.example^\nexample.org##.advertisement';
        label.append(rules);
        form.append(label);
        form.append(
          el(
            'p',
            'Ağ/CSS kuralları desteklenir. Brave’in scriptlet kaynakları ve tüm prosedürel filtreleri bu entegrasyonda yok.',
            'shield-note',
          ),
        );
        const save = el('button', 'Filtreleri uygula', 'shield-primary');
        save.type = 'submit';
        form.append(save);
        form.onsubmit = async (event) => {
          event.preventDefault();
          const lists = [...form.querySelectorAll('input:checked')].map((input) => input.name);
          save.disabled = true;
          try {
            await apply('adblockFilters', { selection: { lists, rules: rules.value } });
          } catch (error) {
            report(error);
          } finally {
            if (save.isConnected) save.disabled = false;
          }
        };
        if (state.private) for (const control of form.elements) control.disabled = true;
        root.append(
          form,
          row('refresh', 'Listeleri şimdi güncelle', async () => apply('adblockRefresh')),
        );
        root.lastChild.disabled = state.private;
        root.append(
          el(
            'p',
            'Son güncelleme: ' +
              (info.updated ? new Date(info.updated).toLocaleString('tr-TR') : 'Bilinmiyor'),
            'shield-note',
          ),
        );
      } else if (view === 'defaults') {
        setting(
          'shield',
          state.private ? 'Bu gizli sekmede koruma' : 'Genel reklam engelleme',
          toggle('Genel reklam engelleme', info.globalEnabled, (enabled) =>
            apply('adblockSet', { scope: 'global', enabled }),
          ),
        );
        policy('global');
        root.append(
          el(
            'p',
            'Siteye özel ayar varsa genel seçimin yerine o ayar kullanılır.',
            'shield-note',
          ),
        );
      } else {
        const header = el('div', undefined, 'shield-site'),
          text = el('div');
        text.append(
          el('strong', info.site ? new URL(info.site).hostname : 'Bir site aç'),
          el(
            'small',
            info.enabled ? 'Koruma bu site için açık' : 'Koruma bu site için kapalı',
          ),
        );
        const control = toggle('Bu sitede koruma', info.enabled, (enabled) =>
          apply('adblockSet', { scope: 'site', enabled }),
        );
        control.querySelector('input').disabled = !info.site || !info.globalEnabled;
        header.append(icon('shield'), text, control);
        root.append(header);
        const count = el('div', undefined, 'shield-count');
        count.id = 'shield-count';
        root.append(count);
        const advanced = el('details', undefined, 'shield-advanced');
        advanced.open = true;
        advanced.append(el('summary', 'Gelişmiş seçenekler'));
        root.append(advanced);
        const marker = root.children.length;
        policy('site');
        for (const child of [...root.children].slice(marker)) advanced.append(child);
        const reset = row('refresh', 'Genel ayarları kullan', () =>
          apply('adblockConfigure', { scope: 'site', options: null }),
        );
        reset.disabled = !info.overridden;
        advanced.append(reset);
        root.append(
          el(
            'p',
            (state.private ? 'Gizli tercih: diske yazılmaz. ' : '') +
              (info.overridden
                ? 'Bu siteye özel ayarlar uygulanıyor.'
                : 'Genel ayarlar kullanılıyor.'),
            'shield-note',
          ),
        );
        const footer = el('div', undefined, 'shield-footer');
        footer.append(
          row('list', 'Listeleri filtrele', () => go('lists')),
          row('settings', 'Genel ayarlar', () => go('defaults')),
        );
        root.append(footer);
      }
      root.append(
        row('refresh', 'Bu siteyi yenile', () => call('panelAction', { action: 'reload' })),
      );
      root.lastChild.disabled = !state.menu.page;
    }
    const count = document.getElementById('shield-count');
    if (count)
      count.replaceChildren(
        el('strong', String(info.blocked)),
        el('span', 'reklam / izleyici isteği engellendi'),
        el('small', info.blockedPopups + ' reklam sekmesi'),
      );
    const form = root.querySelector('.filter-form');
    if (form) form.inert = info.updating;
    if (info.updating || info.error)
      document.getElementById('feedback').textContent = info.updating
        ? 'Filtreler hazırlanıyor…'
        : info.error;
  }
  window.shieldsUI = { render };
})();
