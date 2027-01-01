'use strict';
(() => {
  const $ = (id) => document.getElementById(id),
    NS = 'http://www.w3.org/2000/svg',
    tabList = $('browser-tabs');
  let state,
    signature = '',
    dirty = false,
    dragged = null,
    suppressClickUntil = 0,
    focusAfterUpdate = null,
    displayedTabId = null,
    keyboardTabTarget = null,
    knownTabIds = null,
    displayedURL = null,
    displayedHome = null,
    displayedInternal = null;
  const call = async (name, data = {}) => {
    const r = await window.akis.command(name, data);
    if (r?.error) throw Error(r.error);
    return r?.value;
  };
  const report = (e) => {
    $('status').textContent = e.message || String(e);
  };
  function icon(name) {
    const svg = document.createElementNS(NS, 'svg'),
      use = document.createElementNS(NS, 'use');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'chrome-icon');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }
  function button(label, fn, className) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = className;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.onclick = () => Promise.resolve().then(fn).catch(report);
    return b;
  }
  function displayURL(value) {
    try {
      const u = new URL(value);
      return u.protocol === 'https:'
        ? u.href.slice(8).replace(/\/$/, u.pathname === '/' && !u.search && !u.hash ? '' : '/')
        : u.href;
    } catch {
      return value;
    }
  }
  function reconcileChildren(parent, children) {
    const wanted = new Set(children);
    for (const child of [...parent.children]) if (!wanted.has(child)) child.remove();
    children.forEach((child, index) => {
      if (parent.children[index] !== child)
        parent.insertBefore(child, parent.children[index] || null);
    });
  }
  function renderTabs(next) {
    state = next;
    if (dragged) return;
    const sig = JSON.stringify([
      state.tabs,
      state.activeTabId,
      state.groups,
      state.browser.design,
      state.browser.tabAnimations,
    ]);
    if (sig === signature) return;
    signature = sig;
    const root = $('browser-tabs'),
      focused = focusAfterUpdate || document.activeElement.closest?.('.browser-tab')?.dataset.id,
      offset = root.scrollLeft;
    focusAfterUpdate = null;
    const oldNodes = new Map(
      [...root.querySelectorAll('.browser-tab')].map((n) => [n.dataset.id, n]),
    );
    for (const node of oldNodes.values()) {
      for (const animation of node.getAnimations())
        if (['tab-open', 'tab-move'].includes(animation.id)) animation.cancel();
      node.classList.remove('tab-opening');
    }
    const oldRects = new Map([...oldNodes].map(([id, n]) => [id, n.getBoundingClientRect()])),
      previousIds = knownTabIds;
    knownTabIds = new Set(state.tabs.map((t) => t.id));
    const oldChips = new Map([...root.querySelectorAll('.tab-group-chip')].map((n) => [n.dataset.group, n]));
    const children = [];
    const seen = new Set();
    state.tabs.forEach((tab, index) => {
      const group = state.groups.find((g) => g.id === tab.group);
      if (group && !seen.has(group.id)) {
        seen.add(group.id);
        children.push(groupChip(group, oldChips.get(group.id)));
      }
      if (group?.collapsed) return;
      children.push(updateTab(tab, index, group, oldNodes.get(tab.id)));
    });
    reconcileChildren(root, children);
    root.scrollLeft = offset;
    ensureActiveVisible();
    animateTabChanges(root, oldNodes, oldRects, previousIds);
    if (focused) {
      const selected =
        Array.from(root.children).find((n) => n.dataset.id === focused) ||
        root.querySelector('.active');
      selected?.querySelector('.tab-open').focus({ preventScroll: true });
    }
    ensureActiveVisible();
  }
  function groupChip(group, existing) {
    const chip = existing || button(
      group.name,
      () => call('groupCollapse', { group: group.id }),
      'tab-group-chip',
    );
    chip.dataset.group = group.id;
    chip.style.setProperty('--group-color', group.color || '#8ab4f8');
    chip.textContent = group.name;
    chip.setAttribute('aria-label', group.name);
    chip.setAttribute('aria-expanded', String(!group.collapsed));
    chip.title = group.name + ' · Sağ tık: grup seçenekleri';
    chip.oncontextmenu = (e) => {
      e.preventDefault();
      const box = chip.getBoundingClientRect();
      call('groupMenu', { group: group.id, x: box.left, y: box.bottom + 4 }).catch(report);
    };
    chip.ondblclick = () =>
      call('toolbarPanel', {
        kind: 'group',
        group: group.id,
        x: chip.getBoundingClientRect().left,
        y: chip.getBoundingClientRect().bottom + 4,
      }).catch(report);
    return chip;
  }
  function updateTab(tab, index, group, existing) {
    const wrap = existing || document.createElement('div'),
      wasOpening = wrap.classList.contains('tab-opening');
    wrap.className =
      'browser-tab' +
      (tab.id === state.activeTabId ? ' active' : '') +
      (tab.selected ? ' selected' : '') +
      (wasOpening ? ' tab-opening' : '');
    wrap.dataset.id = tab.id;
    wrap.classList.toggle('image-mode', tab.downloadMode === 'image');
    wrap.classList.toggle('pinned', !!tab.pinned);
    wrap.classList.toggle('sleeping', !!tab.sleeping);
    const open =
      wrap.querySelector('.tab-open') ||
      button(
        tab.home ? 'Yeni sekme' : tab.title || tab.url,
        () => call('tabSwitch', { id: tab.id }),
        'tab-open',
      );
    open.title = tab.home ? 'Yeni sekme' : tab.title || tab.url;
    if (tab.downloadMode === 'image') open.title += ' · Görsel modu açık';
    open.setAttribute('aria-label', open.title);
    open.setAttribute('aria-haspopup', 'menu');
    open.onclick = (e) => {
      if (e.ctrlKey) {
        e.preventDefault();
        call('tabSelect', { id: tab.id }).catch(report);
      } else call('tabSwitch', { id: tab.id }).catch(report);
    };
    open.setAttribute('role', 'tab');
    open.setAttribute('aria-selected', String(tab.id === state.activeTabId));
    open.setAttribute('aria-posinset', index + 1);
    open.setAttribute('aria-setsize', state.tabs.length);
    open.setAttribute('aria-controls', 'surface');
    open.tabIndex = tab.id === state.activeTabId ? 0 : -1;
    const badge = open.querySelector('.tab-badge') || document.createElement('span');
    const title = open.querySelector('.tab-title') || document.createElement('span');
    title.className = 'tab-title';
    const label = tab.home ? 'Yeni sekme' : tab.title || tab.url || 'Yükleniyor…';
    if (title.textContent !== label) title.textContent = label;
    window.tabActivity.update(badge, title, tab, state.browser.tabAnimations !== false);
    const tabContent = [badge, title];
    if (tab.sleeping) {
      const z = document.createElement('span');
      z.className = 'sleep-indicator';
      z.textContent = 'z';
      tabContent.push(z);
      open.title += ' · Uyuyor';
    }
    reconcileChildren(open, tabContent);
    if (group) {
      wrap.classList.add('grouped');
      wrap.style.setProperty('--group-color', group.color || '#8ab4f8');
    }
    const close = button(
      'Sekmeyi kapat: ' + (tab.title || 'Yeni sekme') + ' · Ctrl+W',
      () => call('tabClose', { id: tab.id }),
      'tab-close',
    );
    close.append(icon('close'));
    close.draggable = false;
    close.tabIndex = -1;
    reconcileChildren(wrap, tab.pinned ? [open] : [open, close]);
    bindTabInputs(wrap, open, tab);
    return wrap;
  }
  function bindTabInputs(wrap, open, tab) {
    wrap.onauxclick = (e) => {
      if (e.button === 1) {
        e.preventDefault();
        call('tabClose', { id: tab.id }).catch(report);
      }
    };
    const showMenu = (event) => {
      event.preventDefault();
      const box = wrap.getBoundingClientRect();
      const x = event.clientX || box.left;
      const y = event.clientY || box.bottom;
      call('tabMenu', { id: tab.id, x, y }).catch(report);
    };
    wrap.oncontextmenu = showMenu;
    open.onkeydown = (e) => {
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) return showMenu(e);
      if (
        e.altKey ||
        e.ctrlKey ||
        !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)
      )
        return;
      e.preventDefault();
      const tabs = [...$('browser-tabs').querySelectorAll('.browser-tab')],
        delta = ['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : -1,
        id = tabs[(tabs.indexOf(wrap) + delta + tabs.length) % tabs.length]?.dataset.id;
      if (!id) return;
      focusAfterUpdate = id;
      keyboardTabTarget = id;
      call('tabSwitch', { id, focusTabs: true }).catch((error) => {
        focusAfterUpdate = null;
        keyboardTabTarget = null;
        report(error);
      });
    };
  }
  function dropTarget(event, ids) {
    const node = document.elementFromPoint(event.clientX, event.clientY)?.closest(
      '.browser-tab[data-id], .tab-group-chip',
    );
    return node && tabList.contains(node) && !ids.includes(node.dataset.id) ? node : null;
  }
  function dropAfter(event, node) {
    const box = node.getBoundingClientRect();
    return state.browser.design === 'rail'
      ? event.clientY > box.y + box.height / 2
      : event.clientX > box.x + box.width / 2;
  }
  function movedFar(event, drag) {
    return Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 6;
  }
  function finishDrag(event, drop = false) {
    const drag = dragged;
    if (!drag || (event.pointerId !== undefined && drag.pointerId !== event.pointerId)) return;
    dragged = null;
    if (drag.button.hasPointerCapture(drag.pointerId)) drag.button.releasePointerCapture(drag.pointerId);
    if (!drag.moving && !(drop && movedFar(event, drag))) {
      requestAnimationFrame(() => renderTabs(state));
      return;
    }
    suppressClickUntil = performance.now() + 300;
    drag.tab.classList.remove('dragging');
    drag.target?.classList.remove('drop-target', 'drop-after');
    if (drop) {
      const node = dropTarget(event, drag.ids);
      if (node?.dataset.group)
        call('groupDrop', { ids: drag.ids, group: node.dataset.group }).catch(report);
      else if (node)
        call('tabMove', { ids: drag.ids, targetId: node.dataset.id, after: dropAfter(event, node) }).catch(report);
      else {
        const strip = $('tab-strip').getBoundingClientRect();
        const outside = event.clientX < 0 || event.clientY < 0 ||
          event.clientX >= window.innerWidth || event.clientY >= window.innerHeight;
        const away = state.browser.design === 'rail'
          ? event.clientX >= strip.right + 48
          : event.clientY >= strip.bottom + 48;
        if (outside || away)
          call('tabDetach', { ids: drag.ids, x: event.screenX, y: event.screenY }).catch(report);
      }
    }
    renderTabs(state);
  }
  tabList.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey || event.shiftKey) return;
    const button = event.target.closest('.tab-open'),
      tab = button?.closest('.browser-tab');
    if (!tab) return;
    const row = state.tabs.find((entry) => entry.id === tab.dataset.id);
    if (!row) return;
    button.setPointerCapture(event.pointerId);
    dragged = {
      tab, button, pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      ids: row.selected ? state.tabs.filter((entry) => entry.selected).map((entry) => entry.id) : [row.id],
    };
  });
  document.addEventListener('pointermove', (event) => {
    const drag = dragged;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!(event.buttons & 1)) return finishDrag(event);
    if (!drag.moving && !movedFar(event, drag)) return;
    drag.moving = true;
    drag.tab.classList.add('dragging');
    const node = dropTarget(event, drag.ids);
    if (drag.target !== node) drag.target?.classList.remove('drop-target', 'drop-after');
    drag.target = node;
    node?.classList.add('drop-target');
    if (node?.dataset.id) node.classList.toggle('drop-after', dropAfter(event, node));
  });
  document.addEventListener('pointerup', (event) => finishDrag(event, true), true);
  document.addEventListener('pointercancel', finishDrag);
  document.addEventListener('lostpointercapture', finishDrag);
  tabList.addEventListener('dragstart', (event) => event.preventDefault());
  tabList.addEventListener('click', (event) => {
    if (event.detail && performance.now() < suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      suppressClickUntil = 0;
    }
  }, true);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && dragged) finishDrag(event);
  }, true);
  function animateTabChanges(root, oldNodes, oldRects, previousIds) {
    if (!previousIds || state.browser.tabAnimations === false) return;
    for (const [id, node] of oldNodes)
      if (!knownTabIds.has(id)) {
        const box = oldRects.get(id),
          ghost = node.cloneNode(true);
        delete ghost.dataset.id;
        ghost.classList.add('tab-closing');
        ghost.setAttribute('aria-hidden', 'true');
        ghost.inert = true;
        Object.assign(ghost.style, {
          position: 'fixed',
          left: box.x + 'px',
          top: box.y + 'px',
          width: box.width + 'px',
          minWidth: box.width + 'px',
          maxWidth: box.width + 'px',
          height: box.height + 'px',
          margin: '0',
          zIndex: '20',
          pointerEvents: 'none',
          transformOrigin: '50% 50%',
        });
        $('tab-strip').append(ghost);
        const animation = ghost.animate(
          [
            { transform: 'scaleX(1)', opacity: 1 },
            { transform: 'scaleX(0)', opacity: 0 },
          ],
          { duration: 190, easing: 'cubic-bezier(.4,0,.6,1)' },
        );
        animation.finished.catch(() => {}).finally(() => ghost.remove());
      }
    for (const node of root.querySelectorAll('.browser-tab')) {
      const id = node.dataset.id,
        box = node.getBoundingClientRect();
      if (!previousIds.has(id)) {
        const tab = state.tabs.find((t) => t.id === id),
          origin = Array.from(root.children).find((n) => n.dataset.id === tab.openedFrom);
        if (
          !tab.animateOpen ||
          state.browser.design === 'rail' ||
          !origin ||
          (origin !== node.previousElementSibling && origin !== node.nextElementSibling)
        )
          continue;
        const from = origin.getBoundingClientRect();
        node.classList.add('tab-opening');
        const animation = node.animate(
          [
            {
              transform:
                'translate(' +
                Math.round(from.x + from.width / 2 - box.x - box.width / 2) +
                'px,' +
                Math.round(from.y - box.y) +
                'px) scaleX(.08)',
              opacity: 0,
            },
            { transform: 'translate(0,0) scaleX(1)', opacity: 1 },
          ],
          { duration: 240, easing: 'cubic-bezier(.2,.75,.25,1)' },
        );
        animation.id = 'tab-open';
        animation.finished
          .catch(() => {})
          .finally(() => {
            if (!node.getAnimations().some((a) => a.id === 'tab-open' && a.playState === 'running'))
              node.classList.remove('tab-opening');
          });
      } else if (oldRects.has(id) && !node.classList.contains('tab-opening')) {
        const old = oldRects.get(id),
          dx = old.x - box.x,
          dy = old.y - box.y;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
          for (const a of node.getAnimations()) if (a.id === 'tab-move') a.cancel();
          const a = node.animate(
            [
              { transform: 'translate(' + dx + 'px,' + dy + 'px)' },
              { transform: 'translate(0,0)' },
            ],
            { duration: 200, easing: 'cubic-bezier(.2,.75,.25,1)' },
          );
          a.id = 'tab-move';
        }
      }
    }
  }
  function ensureActiveVisible() {
    const root = $('browser-tabs'),
      node = root.querySelector('.browser-tab.active') ||
        [...root.querySelectorAll('.tab-group-chip')].find(
          (chip) => chip.dataset.group === state.tabs.find((t) => t.id === state.activeTabId)?.group,
        );
    if (!node) return;
    // offset measurements ignore the opening/move transforms which caused hidden tabs.
    const vertical = state?.browser.design === 'rail',
      start = vertical ? node.offsetTop : node.offsetLeft,
      size = vertical ? node.offsetHeight : node.offsetWidth,
      current = vertical ? root.scrollTop : root.scrollLeft,
      space = vertical ? root.clientHeight : root.clientWidth;
    const target =
      start < current ? start : start + size > current + space ? start + size - space : current;
    if (vertical) root.scrollTop = target;
    else root.scrollLeft = target;
  }
  new ResizeObserver(() => {
    if (state) ensureActiveVisible();
  }).observe($('browser-tabs'));
  function render(next) {
    state = next;
    const changedTab = displayedTabId !== state.activeTabId;
    displayedTabId = state.activeTabId;
    const changedHome = displayedHome !== state.home,
      changedURL = displayedURL !== state.url,
      changedInternal = displayedInternal !== state.internal;
    displayedHome = state.home;
    displayedURL = state.url;
    displayedInternal = state.internal;
    if (changedTab || changedHome || changedInternal) dirty = false;
    const strip = $('tab-strip'),
      rail = state.browser.design === 'rail',
      parent = rail ? $('browser') : $('chrome-topline');
    if (strip.parentElement !== parent) parent.prepend(strip);
    $('playback-menu').classList.toggle('hidden', !state.audioPlaying);
    $('playback-menu').classList.toggle('playing', !!state.audioPlaying);
    $('playback-menu').title = 'Ses çalan sekmeler · Medya kontrollerini aç';
    $('rail-title').classList.toggle('hidden', !rail);
    if (
      changedTab ||
      changedHome ||
      changedInternal ||
      (changedURL && !dirty) ||
      (document.activeElement !== $('address') && !dirty)
    )
      $('address').value = state.home
        ? ''
        : document.activeElement === $('address')
          ? state.url
          : displayURL(state.url);
    if (changedTab && state.home && keyboardTabTarget !== state.activeTabId) {
      $('address').focus();
      $('address').select();
    }
    if (keyboardTabTarget === state.activeTabId) keyboardTabTarget = null;
    $('back').disabled = !state.canGoBack;
    $('forward').disabled = !state.canGoForward;
    $('reload').disabled = state.home || !!state.internal;
    $('reload').replaceChildren(icon(state.loading ? 'stop' : 'reload'));
    $('reload').title = state.loading ? 'Yüklemeyi durdur · Esc' : 'Yenile · F5';
    $('reload').setAttribute('aria-label', $('reload').title);
    $('site-info').replaceChildren(icon(state.home ? 'search' : 'tune'));
    $('site-info').title = state.home ? 'Google’da ara' : 'Site bilgileri ve izinler';
    $('site-info').setAttribute('aria-label', $('site-info').title);
    const bookmarked = !state.home && state.bookmarks.some((b) => b.url === state.url);
    $('bookmark').replaceChildren(icon('star'));
    $('bookmark').classList.toggle('bookmarked', bookmarked);
    $('bookmark').disabled = state.home || !!state.internal || !!state.private;
    $('bookmark').setAttribute('aria-pressed', String(bookmarked));
  }
  $('address-form').onsubmit = (e) => {
    e.preventDefault();
    const value = $('address').value;
    dirty = false;
    $('address').blur();
    call('navigate', { input: value }).catch(report);
  };
  $('address').addEventListener('focus', () => {
    if (!dirty) $('address').value = state?.home ? '' : state?.url || '';
    $('address').select();
  });
  $('address').addEventListener('pointerdown', () => {
    if (document.activeElement !== $('address'))
      $('address').addEventListener('pointerup', () => $('address').select(), { once: true });
  });
  $('address').addEventListener('input', () => {
    dirty = true;
  });
  $('address').addEventListener('blur', () => {
    if (!dirty && state) $('address').value = state.home ? '' : displayURL(state.url);
  });
  $('address').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      dirty = false;
      $('address').value = state?.home ? '' : state?.url || '';
      $('address').select();
    }
  });
  $('reload').onclick = () => call(state?.loading ? 'stopLoading' : 'reload').catch(report);
  $('site-info').onclick = () => {
    if (state?.home) $('address').focus();
    else if (!state?.internal) window.browserUI.open('permissions');
  };
  $('private-tab').onclick = () => call('tabPrivate').catch(report);
  $('tab-overview').onclick = () => call('tabOverview').catch(report);
  $('new-tab-group').onclick = () => {
    const box = $('new-tab-group').getBoundingClientRect();
    call('groupNew', { edit: true, x: box.left, y: box.bottom + 4 }).catch(report);
  };
  $('browser-tabs').addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey) return;
      if (state?.browser.design !== 'rail' && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        $('browser-tabs').scrollLeft += e.deltaY;
        e.preventDefault();
      }
    },
    { passive: false },
  );
  for (const [id, kind] of [
    ['extensions-menu', 'extensions'],
    ['playback-menu', 'media'],
  ])
    $(id).onclick = () => {
      const box = $(id).getBoundingClientRect();
      call('toolbarPanel', { kind, x: box.right, y: box.bottom + 6 }).catch(report);
    };
  document.addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey) {
        e.preventDefault();
        call('browserZoom', { value: e.deltaY < 0 ? 'in' : 'out' }).catch(report);
      }
    },
    { passive: false },
  );
  window.chromeUI = { renderTabs, render };
})();
