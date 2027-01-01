'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  let state,
    signature = '',
    query = '',
    offset = 0,
    total = 0,
    generation = 0,
    timer,
    rows = [],
    selected = new Set(),
    currentId = '';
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
  const error = (e) => ($('history-feedback').textContent = e.message || String(e));
  function button(text, fn, cls) {
    const b = el('button', text, cls);
    b.onclick = () => Promise.resolve().then(fn).catch(error);
    return b;
  }
  function selection() {
    $('history-selection').classList.toggle('hidden', !selected.size);
    $('history-selected-count').textContent = selected.size + ' kayıt seçildi';
  }
  function markCurrent() {
    for (const row of $('history-list').querySelectorAll('.history-row')) {
      const current = row.dataset.id === currentId;
      row.tabIndex = current ? 0 : -1;
      row.classList.toggle('history-current', current);
    }
  }
  function focusRow(id, scroll = false) {
    currentId = id;
    markCurrent();
    const row = [...$('history-list').querySelectorAll('.history-row')].find(
      (n) => n.dataset.id === id,
    );
    row?.focus({ preventScroll: true });
    if (scroll) row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function toggleRow(id) {
    selected.has(id) ? selected.delete(id) : selected.add(id);
    const row = [...$('history-list').querySelectorAll('.history-row')].find(
      (n) => n.dataset.id === id,
    );
    if (row) row.querySelector('input[type=checkbox]').checked = selected.has(id);
    selection();
    focusRow(id, true);
  }
  function rowKey(event, id) {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.target.closest('button,.history-row-actions')
    )
      return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const at = rows.findIndex((h) => h.id === id),
        next = Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)));
      if (rows[next]) focusRow(rows[next].id, true);
      return;
    }
    if ((event.key === ' ' || event.key === 'Enter') && !event.target.closest('a')) {
      event.preventDefault();
      if (!event.repeat) toggleRow(id);
    }
  }
  function draw() {
    const root = $('history-list'),
      restoreFocus = root.contains(document.activeElement);
    root.replaceChildren();
    if (!rows.some((h) => h.id === currentId)) currentId = rows[0]?.id || '';
    let day = '',
      card;
    for (const h of rows) {
      const date = new Date(h.time),
        key = date.toLocaleDateString('tr-TR');
      if (key !== day) {
        day = key;
        card = el('section', undefined, 'history-day');
        const today = date.toDateString() === new Date().toDateString();
        card.append(
          el(
            'h2',
            (today ? 'Bugün · ' : '') +
              date.toLocaleDateString('tr-TR', {
                day: 'numeric',
                month: 'long',
                year: 'numeric',
                weekday: 'long',
              }),
          ),
        );
        root.append(card);
      }
      const row = el('div', undefined, 'history-row');
      row.dataset.id = h.id;
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', h.title || h.url);
      row.onfocus = () => {
        currentId = h.id;
        markCurrent();
      };
      row.addEventListener('focusin', () => {
        currentId = h.id;
        markCurrent();
      });
      row.onkeydown = (event) => rowKey(event, h.id);
      row.onclick = (event) => {
        if (!event.target.closest('a,button,input,.history-row-actions')) focusRow(h.id);
      };
      const check = el('input');
      check.type = 'checkbox';
      check.checked = selected.has(h.id);
      check.setAttribute('aria-label', 'Seç: ' + h.title);
      check.onchange = () => {
        currentId = h.id;
        markCurrent();
        check.checked ? selected.add(h.id) : selected.delete(h.id);
        selection();
      };
      const icon = el('span', undefined, 'history-site-icon'),
        imageURL = state.browser.siteIcons?.[new URL(h.url).origin];
      if (imageURL) {
        const image = el('img');
        image.src = imageURL;
        image.alt = '';
        icon.append(image);
      } else icon.textContent = new URL(h.url).hostname.replace(/^www\./, '')[0].toUpperCase();
      const open = el('a', h.title || h.url, 'history-link');
      open.href = h.url;
      open.onclick = (e) => {
        e.preventDefault();
        call(
          e.ctrlKey ? 'openURLTab' : 'navigate',
          e.ctrlKey ? { url: h.url, background: true } : { input: h.url },
        ).catch(error);
      };
      const host = el('small', new URL(h.url).hostname, 'history-host');
      const more = button('⋮', async () => {
        const popup = row.querySelector('.history-row-actions');
        if (popup) {
          popup.remove();
          return;
        }
        root.querySelectorAll('.history-row-actions').forEach((n) => n.remove());
        const actions = el('div', undefined, 'history-row-actions');
        actions.append(
          button('Yeni sekmede aç', () => call('openURLTab', { url: h.url })),
          button('Geçmişten kaldır', async () => {
            await call('browserHistoryDelete', { id: h.id });
            selected.delete(h.id);
            await load();
          }),
        );
        row.append(actions);
      });
      more.title = 'Kayıt seçenekleri';
      more.setAttribute('aria-label', 'Kayıt seçenekleri');
      row.append(
        check,
        el('time', date.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })),
        icon,
        open,
        host,
        more,
      );
      card.append(row);
    }
    if (!rows.length)
      root.append(
        el(
          'p',
          query ? 'Aramanla eşleşen kayıt yok.' : 'Geçmiş kaydı bulunamadı.',
          'history-empty',
        ),
      );
    $('history-more').classList.toggle('hidden', offset >= total);
    markCurrent();
    selection();
    if (restoreFocus && currentId) focusRow(currentId);
  }

  async function load(more = false) {
    const ticket = ++generation;
    const data = await call('browserHistory', { search: query, offset: more ? offset : 0 });
    if (
      ticket !== generation ||
      state?.internal !== 'history' ||
      state.historySection === 'cookies'
    )
      return;
    signature = JSON.stringify([
      state.activeTabId,
      data.historyCount ?? state.browser.historyCount,
      state.bookmarks,
      state.browser.siteIcons,
    ]);
    if (more) rows.push(...data.items);
    else rows = data.items;
    offset = rows.length;
    total = data.total;
    draw();
  }
  let cookieSignature = '',
    cookieGeneration = 0,
    cookieTimer;
  async function cookies() {
    const run = ++cookieGeneration,
      root = $('cookie-list');
    root.replaceChildren();
    $('cookie-feedback').textContent = '';
    try {
      const data = await call('browserCookies', { search: $('cookie-search').value });
      if (
        run !== cookieGeneration ||
        state?.internal !== 'history' ||
        state.historySection !== 'cookies'
      )
        return;
      const groups = new Map();
      for (const c of data.items) {
        const items = groups.get(c.domain) || [];
        items.push(c);
        groups.set(c.domain, items);
      }
      $('cookie-count').textContent =
        data.total + ' çerez · ' + groups.size + ' site gösteriliyor · Değerler gizlidir.';
      for (const [domain, items] of groups) {
        const card = el('details', undefined, 'cookie-site');
        card.open = !!$('cookie-search').value;
        const summary = el('summary');
        summary.append(el('strong', domain), el('small', items.length + ' çerez'));
        const remove = button('Sitenin çerezlerini sil', async () => {
          if (confirm(domain + ' çerezleri silinsin mi? Site oturumun kapanabilir.')) {
            await call('browserCookiesClear', {
              site:
                (items.some((c) => c.secure) ? 'https' : 'http') +
                '://' +
                domain.replace(/^\./, ''),
            });
            await cookies();
          }
        });
        summary.append(remove);
        remove.onclick = (event) => {
          event.preventDefault();
          Promise.resolve()
            .then(async () => {
              if (confirm(domain + ' çerezleri silinsin mi? Site oturumun kapanabilir.')) {
                await call('browserCookiesClear', {
                  site:
                    (items.some((c) => c.secure) ? 'https' : 'http') +
                    '://' +
                    domain.replace(/^\./, ''),
                });
                await cookies();
              }
            })
            .catch((e) => ($('cookie-feedback').textContent = e.message));
        };
        card.append(summary);
        for (const c of items) {
          const row = el('div', undefined, 'cookie-row'),
            info = el('div');
          info.append(
            el('strong', c.name),
            el(
              'small',
              c.path +
                ' · ' +
                (c.session ? 'Oturum çerezi' : 'Kalıcı çerez') +
                (c.httpOnly ? ' · HttpOnly' : '') +
                (c.secure ? ' · Güvenli' : ''),
            ),
          );
          row.append(
            info,
            button('Sil', async () => {
              await call('browserCookieRemove', { id: c.id });
              await cookies();
            }),
          );
          card.append(row);
        }
        root.append(card);
      }
      if (!groups.size) root.append(el('p', 'Gösterilecek çerez yok.', 'manager-empty'));
    } catch (e) {
      if (run === cookieGeneration) {
        $('cookie-count').textContent = '';
        $('cookie-feedback').textContent = e.message;
      }
    }
  }
  function render(next) {
    state = next;
    const visible = state.internal === 'history';
    $('history-page').classList.toggle('hidden', !visible);
    if (!visible) {
      signature = '';
      cookieSignature = '';
      cookieGeneration++;
      return;
    }
    const cookieMode = state.historySection === 'cookies';
    $('history-records').classList.toggle('hidden', cookieMode);
    $('history-search').classList.toggle('hidden', cookieMode);
    $('cookie-page').classList.toggle('hidden', !cookieMode);
    $('history-all').classList.toggle('active', !cookieMode);
    $('history-cookies').classList.toggle('active', cookieMode);
    $('history-clear').classList.toggle('hidden', cookieMode);
    $('cookie-scope').textContent =
      state.cookieScope === 'private'
        ? 'Seçilen gizli sekmenin çerezleri · Sekme kapanınca silinir'
        : state.cookieScope === 'closed'
          ? 'Gizli sekme kapatıldı; çerezleri temizlendi.'
          : 'Normal tarayıcı oturumu · Çerez değerleri gösterilmez';
    $('cookies-clear-all').disabled = state.cookieScope === 'closed';
    if (cookieMode) {
      const key = JSON.stringify([state.activeTabId, state.cookieContext, state.cookieScope]);
      if (key !== cookieSignature) {
        cookieSignature = key;
        cookies();
      }
      signature = '';
      return;
    }
    cookieSignature = '';
    cookieGeneration++;
    const sig = JSON.stringify([
      state.activeTabId,
      state.browser.historyCount,
      state.bookmarks,
      state.browser.siteIcons,
    ]);
    if (sig !== signature) {
      signature = sig;
      load().catch(error);
    }
  }
  $('history-cookies').onclick = () => call('historySection', { section: 'cookies' }).catch(error);
  $('cookie-search').oninput = () => {
    clearTimeout(cookieTimer);
    cookieTimer = setTimeout(cookies, 160);
  };
  $('cookies-clear-all').onclick = async () => {
    if (confirm('Bu oturumun tüm çerezleri silinsin mi? Site oturumları kapanabilir.'))
      try {
        await call('browserCookiesClear');
        await cookies();
      } catch (e) {
        $('cookie-feedback').textContent = e.message;
      }
  };
  $('history-search').oninput = () => {
    clearTimeout(timer);
    query = $('history-search').value;
    currentId = '';
    selected.clear();
    timer = setTimeout(() => load().catch(error), 160);
  };
  $('history-more').onclick = () => load(true).catch(error);
  $('history-selection-clear').onclick = () => {
    selected.clear();
    draw();
  };
  $('history-delete-selected').onclick = async () => {
    try {
      await call('browserHistoryDeleteMany', { ids: [...selected] });
      selected.clear();
      await load();
    } catch (e) {
      error(e);
    }
  };
  $('history-clear').onclick = () => window.clearDataUI.open().catch(error);
  $('history-bookmarks').onclick = () => window.browserUI.open('bookmarks');
  $('history-all').onclick = () => {
    $('history-search').value = '';
    query = '';
    call('historySection', { section: 'history' }).catch(error);
  };
  window.historyUI = { render, reload: () => { selected.clear(); return load(); } };
})();
