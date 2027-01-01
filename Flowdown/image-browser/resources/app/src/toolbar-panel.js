'use strict';
(() => {
  const $ = (id) => document.getElementById(id),
    root = $('content');
  let state,
    signature = '',
    seeking = false;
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
  const report = (e) => ($('feedback').textContent = e.message || String(e));
  function button(text, title, action, cls) {
    const b = el('button', text, cls);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.onclick = () => Promise.resolve().then(action).catch(report);
    return b;
  }
  const time = (value) => {
    const n = Math.max(0, Math.floor(value)),
      h = Math.floor(n / 3600);
    return (
      (h ? h + ':' : '') +
      String(Math.floor(n / 60) % 60).padStart(2, '0') +
      ':' +
      String(n % 60).padStart(2, '0')
    );
  };
  const act = (p, op, value) => call('playbackAction', { key: p.key, op, value });
  function renderTabMenu(items) {
    const { row } = window.menuComponents;
    const nodes = items.map((item) => {
      if (item.type === 'separator') {
        const separator = el('hr');
        separator.setAttribute('role', 'separator');
        return separator;
      }
      if (item.submenu) {
        const details = el('details');
        const summary = el('summary', undefined, 'menu-row');
        const arrow = el('span', '›', 'menu-shortcut');
        arrow.setAttribute('aria-hidden', 'true');
        summary.append(el('span', item.label, 'menu-label'), arrow);
        summary.onkeydown = (event) => {
          if (event.key !== 'ArrowRight') return;
          event.preventDefault();
          details.open = true;
          details.querySelector('button')?.focus();
        };
        details.onkeydown = (event) => {
          if (event.key !== 'ArrowLeft' || !details.open) return;
          event.preventDefault();
          details.open = false;
          summary.focus();
        };
        const children = el('div', undefined, 'tab-submenu');
        children.append(...renderTabMenu(item.submenu));
        details.append(summary, children);
        return details;
      }
      const entry = row(
        item.label,
        () => call('tabMenuAction', { path: item.path }),
        item.accelerator,
      );
      entry.disabled = item.enabled === false;
      if (item.action) entry.dataset.action = item.action;
      if (item.type === 'checkbox') {
        entry.setAttribute('role', 'menuitemcheckbox');
        entry.setAttribute('aria-checked', String(!!item.checked));
        const check = el('span', item.checked ? '✓' : '', 'tab-menu-check');
        check.setAttribute('aria-hidden', 'true');
        entry.prepend(check);
      } else entry.setAttribute('role', 'menuitem');
      return entry;
    });
    return nodes;
  }
  function render(next) {
    state = next;
    document.body.dataset.private = String(!!state.private);
    if (!state.kind) return;
    document.body.dataset.kind = state.kind;
    if (state.kind === 'tab') {
      const sig = JSON.stringify(state.tabMenuItems);
      if (sig !== signature) {
        signature = sig;
        root.setAttribute('role', 'menu');
        root.setAttribute('aria-label', 'Sekme menüsü');
        root.replaceChildren(...renderTabMenu(state.tabMenuItems));
        root.querySelector('button:not(:disabled)')?.focus();
      }
      return;
    }
    if (['browser', 'shields'].includes(state.kind)) {
      $('panel-title').textContent =
        state.kind === 'browser' ? 'Tarayıcı menüsü' : 'Reklam engelleme';
      (state.kind === 'browser' ? window.mainMenuUI : window.shieldsUI).render(state);
      return;
    }
    $('panel-title').textContent = {
      media: 'Medya kontrolleri',
      extensions: 'Uzantılar',
      group: 'Sekme grubu',
    }[state.kind];
    const sig = JSON.stringify([
      state.kind,
      state.kind === 'media'
        ? state.players.map((p) => p.key)
        : state.kind === 'extensions'
          ? state.extensions
          : state.group?.id,
    ]);
    if (sig !== signature) {
      signature = sig;
      root.replaceChildren();
      if (state.kind === 'media') {
        if (!state.players.length)
          root.append(
            el(
              'p',
              'Oynatılan medya burada görünecek. Bir sekmede video veya ses aç.',
              'empty',
            ),
          );
        for (const p of state.players) {
          const card = el('article', undefined, 'media-card');
          card.dataset.key = p.key;
          const site = el('div', undefined, 'site');
          site.append(
            el('span', p.site),
            button('Sekmeye git', 'Bu medyanın sekmesini göster', () =>
              call('playbackFocus', { key: p.key }),
            ),
          );
          const transport = el('div', undefined, 'transport'),
            title = el('h2', p.title),
            play = button(
              '',
              'Oynat / duraklat',
              () => {
                const now = state.players.find((a) => a.key === p.key);
                return act(now, now.playing ? 'pause' : 'play');
              },
              'play',
            );
          transport.append(title, play);
          const artist = el('div', p.artist, 'artist'),
            seek = el('input', undefined, 'seek');
          seek.type = 'range';
          seek.step = '0.1';
          seek.setAttribute('aria-label', 'Oynatma konumu');
          seek.onpointerdown = () => (seeking = true);
          seek.oninput = () => {
            seeking = true;
            card.querySelector('.current').textContent = time(Number(seek.value));
          };
          seek.onchange = () => {
            seeking = false;
            act(p, 'seek', Number(seek.value)).catch(report);
          };
          seek.onpointerup = () => (seeking = false);
          seek.onblur = () => (seeking = false);
          const timeline = el('div', undefined, 'timeline');
          timeline.append(el('span', '', 'current'), el('span', '', 'duration'));
          const extra = el('div', undefined, 'extra');
          extra.append(
            button('−10 sn', '10 saniye geri', () =>
              act(p, 'seek', (state.players.find((a) => a.key === p.key)?.current || 0) - 10),
            ),
            button('+10 sn', '10 saniye ileri', () =>
              act(p, 'seek', (state.players.find((a) => a.key === p.key)?.current || 0) + 10),
            ),
            button('', 'Sesi aç / kapat', () => act(p, 'mute'), 'mute'),
          );
          const volume = el('input', undefined, 'volume');
          volume.type = 'range';
          volume.min = '0';
          volume.max = '1';
          volume.step = '.05';
          volume.setAttribute('aria-label', 'Ses seviyesi');
          volume.onchange = () => act(p, 'volume', Number(volume.value)).catch(report);
          extra.append(volume);
          if (p.pip)
            extra.append(button('▣', 'Videoyu küçük pencerede göster', () => act(p, 'pip')));
          card.append(site, transport, artist, seek, timeline, extra);
          root.append(card);
        }
      } else if (state.kind === 'extensions') {
        if (!state.extensions.length)
          root.append(
            el(
              'p',
              'Kurulu uzantı yok. Uzantıları yönet bölümünden mağaza bağlantısı, klasör, ZIP veya CRX ile ekleyebilirsin.',
              'empty',
            ),
          );
        for (const e of state.extensions) {
          const row = el('div', undefined, 'extension'),
            name = el('div', undefined, 'name');
          name.append(
            el('strong', e.name),
            el(
              'small',
              e.error ? 'Yüklenemedi' : e.version + ' · ' + (e.enabled ? 'Etkin' : 'Kapalı'),
            ),
          );
          const menu = button('Aç', e.name + ' menüsünü aç', () =>
            call('extensionOpen', { key: e.key }),
          );
          menu.disabled = !e.enabled || !e.hasPopup || !!e.error;
          row.append(
            name,
            menu,
            button(
              e.enabled ? '◉' : '○',
              e.enabled ? 'Uzantıyı devre dışı bırak' : 'Uzantıyı etkinleştir',
              async () => {
                await call('extensionToggle', { key: e.key, enabled: !e.enabled });
                render(await call('panelState'));
              },
            ),
          );
          root.append(row);
        }
        root.append(
          button(
            'Uzantıları yönet',
            'Uzantıları yönet',
            () => call('managerOpen', { section: 'extensions' }),
            'manage',
          ),
        );
      } else if (state.kind === 'group' && state.group) {
        const g = state.group,
          input = el('input');
        input.id = 'group-name';
        input.value = g.name;
        input.maxLength = 60;
        input.placeholder = 'Bu gruba bir ad verin';
        input.setAttribute('aria-label', 'Grup adı');
        let lastName = g.name;
        const commitName = async () => {
          const name = input.value.trim() || 'Yeni grup';
          if (name === lastName) return;
          await call('groupRename', { group: g.id, name });
          lastName = name;
          if (!input.value.trim()) input.value = name;
        };
        const finish = async (action) => {
          await commitName();
          await call(action, { group: g.id });
          await call('panelClose');
        };
        input.onchange = () => commitName().catch(report);
        input.onkeydown = (e) => {
          if (e.key === 'Enter') commitName().then(() => call('panelClose')).catch(report);
        };
        const colors = el('div', undefined, 'colors');
        for (const color of state.colors) {
          const b = button(
            '',
            'Grup rengi ' + color,
            () => call('groupRename', { group: g.id, color }),
            'color',
          );
          b.style.backgroundColor = color;
          b.dataset.color = color;
          colors.append(b);
        }
        root.append(input, colors, el('hr'));
        for (const item of state.groupActions) {
          if (item.divider) root.append(el('hr'));
          const row = window.menuComponents.row(
            item.icon, item.label, () => finish(item.action), item.shortcut,
          );
          row.dataset.action = item.action;
          root.append(row);
        }
        setTimeout(() => {
          input.focus();
          input.select();
        }, 30);
      }
    }
    if (state.kind === 'media' && !seeking)
      for (const p of state.players) {
        const card = [...root.children].find((c) => c.dataset.key === p.key);
        if (!card) continue;
        card.querySelector('h2').textContent = p.title;
        card.querySelector('.play').textContent = p.playing ? 'Ⅱ' : '▶';
        card.querySelector('.play').title = p.playing ? 'Duraklat' : 'Oynat';
        card
          .querySelector('.play')
          .setAttribute('aria-label', p.playing ? 'Duraklat' : 'Oynat');
        const seek = card.querySelector('.seek');
        seek.min = p.min;
        seek.max = Math.max(p.min, p.max);
        seek.value = p.current;
        seek.disabled = p.max <= p.min;
        card.querySelector('.current').textContent = time(p.current);
        card.querySelector('.duration').textContent = p.live ? 'CANLI' : time(p.max);
        card.querySelector('.mute').textContent = p.muted ? '◌' : '♪';
        card.querySelector('.volume').value = p.volume;
      }
    if (state.kind === 'group')
      root
        .querySelectorAll('.color')
        .forEach((b) =>
          b.setAttribute(
            'aria-pressed',
            String(b.dataset.color === (state.group?.color || '#8ab4f8')),
          ),
        );
  }
  $('close').onclick = () => call('panelClose').catch(report);
  window.akis.onState(render);
  call('panelState').then(render).catch(report);
})();
