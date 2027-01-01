'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  let state,
    displayedId = '',
    splitSignature = '',
    searchTimer,
    dragging = false,
    pendingRatio = null,
    ratioFrame;
  const call = async (name, data = {}) => {
    const result = await window.akis.command(name, data);
    if (result?.error) throw Error(result.error);
    return result?.value;
  };
  const report = (error) => ($('status').textContent = error.message || String(error));
  function render(next) {
    state = next;
    const work = state.workspace;
    if (!work) return;
    const f = work.find || {},
      changed = displayedId !== state.activeTabId;
    if (changed) clearTimeout(searchTimer);
    displayedId = state.activeTabId;
    if (!f.open) clearTimeout(searchTimer);
    $('find-bar').classList.toggle('hidden', !f.open);
    $('split-toolbar').classList.toggle('hidden', work.split.length !== 2);
    $('split-divider').classList.toggle('hidden', work.split.length !== 2);
    $('split-toggle').setAttribute('aria-pressed', String(work.split.length === 2));
    if (changed || document.activeElement !== $('find-query'))
      $('find-query').value = f.query || '';
    $('find-case').checked = !!f.matchCase;
    $('find-count').textContent = f.query
      ? (f.activeMatchOrdinal || 0) + ' / ' + (f.matches || 0)
      : '';
    $('find-count').classList.toggle('no-matches', !!f.query && !f.matches);
    $('find-previous').disabled = $('find-next').disabled = !f.query || !f.matches;
    const sig = JSON.stringify(work.split);
    if (sig !== splitSignature) {
      splitSignature = sig;
      const root = $('split-pages');
      root.replaceChildren();
      for (const tab of work.split) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = tab.title;
        button.title = tab.title;
        button.dataset.id = tab.id;
        button.onclick = () => call('tabSwitch', { id: tab.id }).catch(report);
        root.append(button);
      }
    }
    for (const [i, b] of [...$('split-pages').children].entries()) {
      b.setAttribute('aria-pressed', String(b.dataset.id === state.activeTabId));
      b.style.flex = String(i ? 1 - work.ratio : work.ratio);
    }
    $('split-divider').setAttribute('aria-valuemin', '25');
    $('split-divider').setAttribute('aria-valuemax', '75');
    $('split-divider').setAttribute('aria-valuenow', String(Math.round(work.ratio * 100)));
    const top = (f.open ? 44 : 0) + 34;
    $('split-divider').style.top = top + 'px';
    $('split-divider').style.left = 'calc((100% - 8px) * ' + work.ratio + ')';
  }
  async function focusFind() {
    const next = await call('state');
    render(next);
    $('find-query').focus();
    $('find-query').select();
  }
  function search() {
    clearTimeout(searchTimer);
    return call('findSearch', { query: $('find-query').value, matchCase: $('find-case').checked });
  }
  function step(forward) {
    clearTimeout(searchTimer);
    call('findStep', {
      query: $('find-query').value,
      matchCase: $('find-case').checked,
      forward,
    }).catch(report);
  }
  $('find-query').oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => search().catch(report), 120);
  };
  $('find-query').onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      step(!event.shiftKey);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      clearTimeout(searchTimer);
      call('findClose').catch(report);
    }
  };
  $('find-case').onchange = () => search().catch(report);
  $('find-previous').onclick = () => step(false);
  $('find-next').onclick = () => step(true);
  $('find-close').onclick = () => {
    clearTimeout(searchTimer);
    call('findClose').catch(report);
  };
  $('split-toggle').onclick = () => call('splitMenu').catch(report);
  $('split-close').onclick = () => call('splitClose').catch(report);
  $('split-swap').onclick = () => call('splitSwap').catch(report);
  const divider = $('split-divider');
  divider.onpointerdown = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    divider.setPointerCapture(event.pointerId);
  };
  divider.onpointermove = (event) => {
    if (!dragging) return;
    const rect = $('surface').getBoundingClientRect();
    pendingRatio = Math.max(0.25, Math.min(0.75, (event.clientX - rect.x) / (rect.width - 8)));
    if (!ratioFrame)
      ratioFrame = requestAnimationFrame(() => {
        ratioFrame = null;
        call('splitRatio', { ratio: pendingRatio }).catch(report);
      });
  };
  divider.onpointerup = (event) => {
    dragging = false;
    if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId);
  };
  divider.onpointercancel = () => (dragging = false);
  divider.onkeydown = (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
    event.preventDefault();
    call('splitRatio', {
      ratio:
        event.key === 'Home'
          ? 0.5
          : state.workspace.ratio + (event.key === 'ArrowLeft' ? -0.05 : 0.05),
    }).catch(report);
  };
  window.workspaceUI = { render, focusFind };
  window.akis.onFind(() => focusFind().catch(report));
  call('state').then(render).catch(report);
})();
