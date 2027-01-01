'use strict';
(() => {
  let key = '',
    font = 20;
  const $ = (id) => document.getElementById(id),
    root = $('reader-body'),
    allowed = new Set([
      'P',
      'DIV',
      'SECTION',
      'ARTICLE',
      'H1',
      'H2',
      'H3',
      'H4',
      'H5',
      'H6',
      'UL',
      'OL',
      'LI',
      'BLOCKQUOTE',
      'PRE',
      'CODE',
      'STRONG',
      'B',
      'EM',
      'I',
      'U',
      'S',
      'BR',
      'HR',
      'A',
      'TABLE',
      'THEAD',
      'TBODY',
      'TR',
      'TD',
      'TH',
      'FIGCAPTION',
      'SUP',
      'SUB',
    ]);
  const dropped = new Set([
    'SCRIPT',
    'STYLE',
    'IFRAME',
    'OBJECT',
    'EMBED',
    'SVG',
    'MATH',
    'FORM',
    'INPUT',
    'BUTTON',
    'TEXTAREA',
    'IMG',
    'VIDEO',
    'AUDIO',
    'LINK',
    'META',
    'TEMPLATE',
  ]);
  async function call(name, data = {}) {
    const r = await window.akis.command(name, data);
    if (r?.error) throw Error(r.error);
    return r?.value;
  }
  const error = (e) => ($('status').textContent = e.message || String(e));
  function safe(node, base, depth = 0) {
    if (depth > 80) return document.createTextNode('');
    if (node.nodeType === 3) return document.createTextNode(node.textContent);
    if (node.nodeType !== 1 || dropped.has(node.tagName)) return document.createDocumentFragment();
    const target = allowed.has(node.tagName)
      ? document.createElement(node.tagName.toLowerCase())
      : document.createDocumentFragment();
    if (node.tagName === 'A') {
      try {
        const u = new URL(node.getAttribute('href'), base);
        if (/^https?:$/.test(u.protocol) && !u.username && !u.password) {
          target.href = u.href;
          target.onclick = (e) => {
            e.preventDefault();
            call(
              e.ctrlKey ? 'openURLTab' : 'navigate',
              e.ctrlKey ? { url: u.href, background: true } : { input: u.href },
            ).catch(error);
          };
        }
      } catch {}
    }
    for (const child of node.childNodes) target.append(safe(child, base, depth + 1));
    return target;
  }
  function render(state) {
    const reading = state.internal === 'reader' && !!state.reader;
    $('reader-page').classList.toggle('hidden', !reading);
    $('reader-toggle').disabled = state.home || (!!state.internal && !reading);
    $('reader-toggle').setAttribute('aria-pressed', String(reading));
    if (!reading) {
      if (key) {
        root.replaceChildren();
        key = '';
      }
      return;
    }
    if (key === state.reader.key) return;
    key = state.reader.key;
    $('reader-title').textContent = state.reader.title || state.title;
    $('reader-source').textContent = [
      new URL(state.reader.url).hostname,
      state.reader.byline,
      Math.max(1, Math.ceil((state.reader.length || 0) / 1200)) + ' dk okuma',
    ]
      .filter(Boolean)
      .join(' · ');
    const doc = new DOMParser().parseFromString(state.reader.content, 'text/html');
    root.replaceChildren();
    for (const node of doc.body.childNodes) root.append(safe(node, state.reader.url));
    $('reader-page').scrollTop = 0;
  }
  $('reader-toggle').onclick = $('reader-exit').onclick = () => call('readerToggle').catch(error);
  $('reader-smaller').onclick = () => {
    font = Math.max(16, font - 2);
    root.style.fontSize = font + 'px';
  };
  $('reader-larger').onclick = () => {
    font = Math.min(32, font + 2);
    root.style.fontSize = font + 'px';
  };
  window.readerUI = { render };
})();
