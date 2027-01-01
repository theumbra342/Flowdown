'use strict';
(() => {
  const paths = {
    image: 'M3 5h18v14H3ZM3 16l5-5 4 4 3-3 6 5M16 9h.01',
    trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
    tab: 'M3 5h18v14H3ZM8 12h8m-4-4v8',
    private: 'M2 10h20M4 10l2 9h5l1-5 1 5h5l2-9M8 4l-2 6m10-6 2 6',
    history: 'M3 11a9 9 0 1 1 2 7M3 4v7h7m2-5v6l4 2',
    bookmark: 'M6 3h12v18l-6-4-6 4Z',
    download: 'M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4',
    puzzle: 'M9 4H4v6c4-2 4 6 0 4v6h6c-2-4 6-4 4 0h6v-6c4 2 4-6 0-4V4h-6c2-4-6-4-4 0Z',
    cookie: 'M21 12a9 9 0 1 1-9-9c0 5 4 9 9 9ZM8 8h.01M7 14h.01M12 17h.01M13 11h.01',
    zoom: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 6 6M7 10h6m-3-3v6',
    fullscreen: 'M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6',
    print: 'M6 8V3h12v5M6 17H3V8h18v9h-3M6 14h12v7H6ZM17 11h1',
    search: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 6 6',
    share: 'M8 12h12m-4-4 4 4-4 4M12 4H4v16h8',
    tools: 'm14 6 4-4 4 4-4 4M16 8 4 20l-2-2L14 6M4 3l17 17M2 5l3-3',
    settings:
      'M9 3h6l1 4 4 1 2 5-3 3v4l-5 2-3-3H7l-3-5 2-3V7ZM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
    exit: 'M9 3H3v18h6m0-9h13m-5-5 5 5-5 5',
    back: 'm14 5-7 7 7 7',
    next: 'm9 5 7 7-7 7',
    shield: 'M12 3 3 7v5c0 5 5 8 9 10 4-2 9-5 9-10V7Zm-4 9 3 3 5-6',
    list: 'M8 5h13M8 12h13M8 19h13M3 5h.01M3 12h.01M3 19h.01',
    eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm10-3a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
    popup: 'M3 5h18v14H3ZM3 9h18m-7 4 4 4m0-4-4 4',
    reader: 'M12 5v16M12 5C9 3 5 3 2 4v15c3-1 7-1 10 2 3-3 7-3 10-2V4c-3-1-7-1-10 1Z',
    split: 'M3 4h18v16H3Zm9 0v16',
    sessions: 'M3 7h14v14H3ZM7 3h14v14',
    refresh: 'M20 10a8 8 0 1 0-2 8M20 4v6h-6',
  };
  function el(tag, text, cls) {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  }
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'menu-icon');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', paths[name] || paths.settings);
    svg.append(path);
    return svg;
  }
  async function call(name, data = {}) {
    const result = await window.akis.command(name, data);
    if (result?.error) throw Error(result.error);
    return result?.value;
  }
  const report = (error) => {
    document.getElementById('feedback').textContent = error.message || String(error);
  };
  function row(name, title, action, shortcut = '', arrow = false) {
    const button = el('button', undefined, 'menu-row');
    button.type = 'button';
    if (name) button.append(icon(name));
    button.append(el('span', title, 'menu-label'));
    if (shortcut) button.append(el('small', shortcut, 'menu-shortcut'));
    if (arrow) button.append(icon('next'));
    button.onclick = () => Promise.resolve().then(action).catch(report);
    return button;
  }
  function toggle(title, checked, action) {
    const label = el('label', undefined, 'shield-switch'),
      input = el('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.setAttribute('aria-label', title);
    const track = el('span');
    track.setAttribute('aria-hidden', 'true');
    label.append(input, track);
    input.onchange = () =>
      Promise.resolve(action(input.checked)).catch((error) => {
        input.checked = !input.checked;
        report(error);
      });
    return label;
  }
  function select(title, options, value, action) {
    const field = el('select');
    field.setAttribute('aria-label', title);
    for (const [key, text] of options) {
      const option = el('option', text);
      option.value = key;
      field.append(option);
    }
    field.value = value;
    field.onchange = () => Promise.resolve(action(field.value)).catch(report);
    return field;
  }
  document.addEventListener('keydown', (event) => {
    if (!['browser', 'shields', 'tab'].includes(document.body.dataset.kind)) return;
    if (
      !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) ||
      event.target.matches('input,select,textarea')
    )
      return;
    const nodes = [...document.querySelectorAll('#content button,#content summary')].filter(
      (n) => !n.disabled && n.getClientRects().length,
    );
    if (!nodes.length) return;
    event.preventDefault();
    const index = nodes.indexOf(document.activeElement),
      delta = event.key === 'ArrowUp' ? -1 : 1;
    nodes[
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? nodes.length - 1
          : (index < 0 && delta < 0 ? nodes.length - 1 : (index + delta + nodes.length) % nodes.length)
    ].focus();
  });
  window.menuComponents = { el, icon, row, toggle, select, call, report };
})();
