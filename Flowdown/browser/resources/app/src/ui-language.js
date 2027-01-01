'use strict';

// Loaded only by the trusted browser shell. Do not edit site content, URLs or text fields.
(() => {
  let labels = {};
  const originals = new WeakMap();
  const attrs = ['title', 'placeholder', 'aria-label', 'alt', 'data-tip'];
  let language = 'tr';

  function render(node, attr, current, set) {
    if (!current) return;
    const saved = originals.get(node) || new Map();
    const previous = saved.get(attr);
    const original = previous && current === previous.output ? previous.original : current;
    const key = original.trim().replace(/\s+/g, ' ');
    if (!Object.hasOwn(labels, key)) {
      saved.delete(attr);
      return;
    }
    const output = language === 'en' ? original.replace(original.trim(), () => labels[key]) : original;
    saved.set(attr, { original, output });
    originals.set(node, saved);
    if (output !== current) set(output);
  }

  function visit(node) {
    if (node.nodeType === 3) {
      const parent = node.parentElement;
      if (!parent || parent.closest('script, style, textarea, [contenteditable], .tab-title, .download-name, .history-url, .history-title, [data-user-content]')) return;
      render(node, 'text', node.data, (value) => { node.data = value; });
      return;
    }
    if (node.nodeType !== 1 || node.matches('script,style,webview,iframe,textarea')) return;
    for (const attr of attrs) {
      if (node.hasAttribute(attr)) render(node, attr, node.getAttribute(attr), (value) => node.setAttribute(attr, value));
    }
    for (const child of node.childNodes) visit(child);
  }

  const monitor = new MutationObserver((changes) => {
    for (const entry of changes) {
      if (entry.type === 'childList') {
        for (const child of entry.addedNodes) visit(child);
      } else if (entry.type === 'attributes') {
        const element = entry.target;
        const key = entry.attributeName;
        render(element, key, element.getAttribute(key), (v) => element.setAttribute(key, v));
      } else visit(entry.target);
    }
  });
  monitor.observe(document.documentElement, {
    attributes: true, attributeFilter: attrs, childList: true, characterData: true, subtree: true,
  });
  window.akis.onLanguage((value, messages) => {
    labels = messages;
    language = value === 'tr' ? 'tr' : 'en';
    document.documentElement.lang = language;
    visit(document.documentElement);
  });
})();
