'use strict';
(() => {
  const $ = (id) => document.getElementById(id),
    el = (tag, text) => {
      const n = document.createElement(tag);
      n.textContent = text;
      return n;
    };
  let state,
    signature = '';
  async function call(name, data = {}) {
    const r = await window.akis.command(name, data);
    if (r?.error) throw Error(r.error);
    return r?.value;
  }
  const report = (e) => ($('feedback').textContent = e.message || String(e));
  function action(text, fn) {
    const b = el('button', text);
    b.type = 'button';
    b.onclick = () => Promise.resolve().then(fn).catch(report);
    return b;
  }
  function results() {
    if (!state) return;
    const root = $('results');
    root.replaceChildren();
    const q = $('query').value.toLocaleLowerCase('tr');
    const items = (state.kind === 'tabs' ? state.tabs : state.sessions).filter((t) =>
      (t.title + ' ' + t.url + ' ' + t.group + ' ' + t.name).toLocaleLowerCase('tr').includes(q),
    );
    for (const item of items) {
      const row = el('div', '');
      row.className = 'result';
      const target = action('', () =>
        call(state.kind === 'tabs' ? 'toolsFocus' : 'sessionRestore', { id: item.id }),
      );
      target.className = 'target';
      target.dataset.id = item.id;
      target.setAttribute('aria-current', String(item.id === state.activeId));
      target.append(el('strong', item.title || item.name));
      target.append(
        el(
          'small',
          state.kind === 'tabs'
            ? [
                item.private ? 'Gizli' : '',
                item.pinned ? 'Sabit' : '',
                item.playing ? 'Ses / video' : '',
                item.sleeping ? 'Uyuyor' : '',
                item.group,
                item.url,
              ]
                .filter(Boolean)
                .join(' · ')
            : item.count + ' sekme · ' + new Date(item.created).toLocaleString('tr-TR'),
        ),
      );
      row.append(target);
      if (state.kind === 'sessions') {
        row.append(
          action('Adlandır', () => {
            const input = el('input', '');
            input.value = item.name;
            input.maxLength = 80;
            input.setAttribute('aria-label', 'Yeni oturum adı');
            const done = action('✓', () =>
              call('sessionRename', { id: item.id, name: input.value }),
            );
            target.replaceWith(input);
            row.append(done);
            input.focus();
            input.select();
            input.onkeydown = (e) => {
              if (e.key === 'Enter') done.click();
            };
          }),
          action('Sil', () => call('sessionDelete', { id: item.id })),
        );
      }
      root.append(row);
    }
    if (!items.length)
      root.append(
        el('p', 'Eşleşen ' + (state.kind === 'tabs' ? 'sekme' : 'kayıtlı oturum') + ' yok.'),
      );
  }
  function render(next) {
    const nextSignature = JSON.stringify(next);
    if (nextSignature === signature) return;
    signature = nextSignature;
    const first = !state;
    state = next;
    document.body.dataset.private = String(!!state.private);
    $('title').textContent = state.kind === 'tabs' ? 'Sekmelerde ara' : 'Kayıtlı oturumlar';
    $('save-form').hidden = state.kind !== 'sessions';
    $('query').placeholder =
      state.kind === 'tabs' ? 'Başlık, adres veya grup ara' : 'Oturumlarda ara';
    $('hint').textContent =
      state.kind === 'tabs'
        ? state.tabs.length + ' açık sekme · Ctrl+Shift+A · ↑ ↓ ve Enter'
        : 'Normal sekmeler, gruplar ve sabit sekmeler kaydedilir. Gizli sekmeler dahil edilmez.';
    if (
      !($('results').contains(document.activeElement) && document.activeElement.tagName === 'INPUT')
    )
      results();
    if (first) {
      $('query').focus();
    }
  }
  $('query').oninput = results;
  $('close').onclick = () => call('toolsClose').catch(report);
  $('save-form').onsubmit = (e) => {
    e.preventDefault();
    call('sessionSave', { name: $('session-name').value })
      .then(() => ($('session-name').value = ''))
      .catch(report);
  };
  document.onkeydown = (e) => {
    const targets = [...document.querySelectorAll('.target')],
      at = targets.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!targets.length) return;
      e.preventDefault();
      targets[(at + (e.key === 'ArrowDown' ? 1 : -1) + targets.length) % targets.length].focus();
    } else if (e.key === 'Enter' && document.activeElement === $('query')) {
      e.preventDefault();
      targets[0]?.click();
    }
  };
  window.akis.onState(render);
  call('toolsState').then(render).catch(report);
})();
