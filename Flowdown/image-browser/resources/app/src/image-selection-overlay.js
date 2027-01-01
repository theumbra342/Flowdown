'use strict';

// Runs in the browser's isolated world. The page never receives a download API.
module.exports = function selectImagesInPage(mode, token, limit, urlLimit) {
  globalThis.__akisImagePick?.cancel();
  return new Promise((resolve) => {
    const host = document.createElement('div');
    host.dataset.akisImageSelection = mode;
    Object.assign(host.style, { all: 'initial', position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'none' });
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = new CSSStyleSheet();
    style.replaceSync(`
      * { box-sizing: border-box; font: 14px system-ui, sans-serif; }
      [hidden] { display: none !important; }
      .surface { position: fixed; inset: 0; pointer-events: auto; cursor: crosshair; touch-action: none; }
      .rectangle, .mark { position: fixed; pointer-events: none; }
      .rectangle { border: 2px dashed #72f1a5; background: #72f1a523; }
      .mark { border: 2px solid #59e994; background: #59e9940e; }
      .mark.unchecked { border-color: #56aa77; background: transparent; }
      .check { position: absolute; top: 2px; right: 2px; width: 20px; height: 20px;
        margin: 0; accent-color: #31bb71; pointer-events: auto; cursor: pointer; }
      .source { position: absolute; left: 0; bottom: 0; max-width: 100%; color: #edf5f1;
        background: #182521; border: 1px solid #416751; border-radius: 4px; font-size: 11px;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      button.source { padding: 3px 5px; pointer-events: auto; }
      .compare { position: fixed; right: 14px; bottom: 80px; width: min(340px, calc(100% - 28px));
        padding: 12px; color: #edf5f1; background: #182521; border: 1px solid #416751;
        border-radius: 10px; pointer-events: auto; display: grid; gap: 8px; }
      .compare select { padding: 6px; border: 1px solid #416751; border-radius: 5px;
        color: #edf5f1; background: #30403b; }
      .samples { display: flex; gap: 8px; }
      .samples div { flex: 1; min-width: 0; font-size: 12px; }
      .samples img { width: 100%; height: 104px; object-fit: contain; background: #101813; }
      .bar { position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%);
        display: flex; flex-wrap: wrap; gap: 8px 10px; align-items: center; justify-content: center;
        width: max-content; max-width: calc(100% - 24px); padding: 9px 12px;
        border: 1px solid #416751; border-radius: 12px; color: #edf5f1; background: #182521;
        box-shadow: 0 4px 24px #0007; pointer-events: auto; }
      .bar strong { color: #81efaa; font-weight: 650; }
      button { border: 0; border-radius: 7px; padding: 7px 11px; background: #30403b;
        color: #edf5f1; cursor: pointer; white-space: nowrap; }
      button.primary { background: #72e6a0; color: #102619; font-weight: 650; }
      button:disabled { opacity: .5; cursor: default; }
    `);
    shadow.adoptedStyleSheets = [style];
    function element(tag, className, parent = shadow) {
      const node = document.createElement(tag);
      node.className = className;
      parent.append(node);
      return node;
    }
    const surface = element('div', 'surface'), rectangle = element('div', 'rectangle'),
      marks = element('div', 'marks'), hover = element('div', 'mark hover'),
      bar = element('div', 'bar'), hint = element('span', 'hint', bar),
      count = element('strong', 'count', bar), compare = element('div', 'compare');
    compare.hidden = true;
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Görsel seçimi');
    count.setAttribute('aria-live', 'polite');
    function button(className, label) {
      const node = element('button', className, bar);
      node.type = 'button';
      node.textContent = label;
      return node;
    }
    const download = button('primary', 'İndir'), collect = button('collect', 'Koleksiyona ekle'),
      again = button('again', 'Yeniden çiz'),
      cancel = button('cancel', 'İptal');
    surface.hidden = rectangle.hidden = hover.hidden = count.hidden = download.hidden = collect.hidden = again.hidden = true;
    const entries = new Map();
    const events = new AbortController();
    const { signal } = events;
    let drag = null, pointer = null, frame = 0, finished = false;

    function imageURL(raw) {
      if (!raw || raw.length > urlLimit) return '';
      try {
        const url = new URL(raw, document.baseURI);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
        url.hash = '';
        return url.href.length <= urlLimit ? url.href : '';
      } catch {
        return '';
      }
    }
    const imagePath = /\.(?:avif|bmp|gif|ico|jpe?g|jxl|png|svg|tiff?|webp)$/i;

    function linkSource(node) {
      const anchor = node.closest('a[href]');
      const url = imageURL(anchor?.getAttribute('href'));
      if (!url) return '';
      const link = new URL(url);
      const declaredType = anchor.getAttribute('type') || '';
      const filename = anchor.getAttribute('download') || '';
      if (imagePath.test(link.pathname) || /^image\//i.test(declaredType) || imagePath.test(filename)) return url;
      // Google Images declares the actual image separately from the result-page URL.
      if (link.origin === location.origin && link.pathname === '/imgres' &&
          /^(?:www\.)?google\.(?:com|[a-z]{2}|com\.[a-z]{2}|co\.[a-z]{2})$/i.test(link.hostname)) {
        const original = link.searchParams.get('imgurl');
        if (/^https?:\/\//i.test(original || '')) return imageURL(original);
      }
      return '';
    }

    function sourceSet(raw) {
      return Array.from(String(raw || '').slice(0, 32768)
        .matchAll(/(?:^|,)\s*(\S+?)\s+(\d+w|\d*\.?\d+x)(?=\s*(?:,|$))/g), ([, rawUrl, descriptor]) => ({
        url: imageURL(rawUrl), descriptor, label: descriptor.endsWith('w') ? descriptor.slice(0, -1) + ' px genişlik'
          : descriptor.slice(0, -1) + '× kaynak', size: Number.parseFloat(descriptor),
      })).filter(({ url, size }) => url && Number.isFinite(size) && size > 0);
    }

    function variants(node, style) {
      if (!(node instanceof HTMLImageElement)) {
        const match = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/i.exec(style.backgroundImage);
        const url = match && imageURL(match[1] ?? match[2] ?? match[3].trim());
        if (!url) return [];
        const direct = mode === 'area' && linkSource(node);
        return direct && direct !== url
          ? [{ url: direct, label: 'Bağlantıdaki büyük görsel' }, { url, label: 'Arka plan görseli' }]
          : [{ url, label: 'Arka plan görseli' }];
      }

      const current = imageURL(node.currentSrc);
      const displayed = current || imageURL(node.getAttribute('src'));
      const displayedOrigin = displayed ? new URL(displayed).origin : '';
      const explicit = [];
      const names = ['data-full', 'data-full-src', 'data-large', 'data-large-file', 'data-zoom-image',
        'data-original-src', 'data-hires', 'data-src-large'];
      for (const name of names) {
        const url = imageURL(node.getAttribute(name));
        if (url && url !== displayed) {
          const origin = new URL(url).origin;
          if (origin === location.origin || origin === displayedOrigin) explicit.push({ url, label: 'Büyük kaynak' });
        }
      }
      const original = imageURL(node.getAttribute('data-original'));
      const direct = linkSource(node);
      const declared = (candidate) => {
        if (!candidate || candidate === displayed) return false;
        const origin = new URL(candidate).origin;
        return origin === location.origin || origin === displayedOrigin;
      };
      const own = sourceSet(node.getAttribute('srcset'));
      const picture = node.parentElement?.tagName === 'PICTURE'
        ? Array.from(node.parentElement.querySelectorAll(':scope > source')).slice(0, 12)
          .map((source) => sourceSet(source.getAttribute('srcset')))
          .find((set) => set.some(({ url }) => url === displayed))
        : null;
      const candidates = picture || own;
      const currentCandidate = candidates.find(({ url }) => url === current);
      const density = currentCandidate?.descriptor.endsWith('w') && node.naturalWidth
        ? currentCandidate.size / node.naturalWidth : currentCandidate?.size || 1;
      const dimensions = current && node.naturalWidth && node.naturalHeight
        ? Math.round(node.naturalWidth * density) + ' × ' + Math.round(node.naturalHeight * density) : '';
      const lazy = ['data-src', 'data-lazy-src', 'data-original'].map((name) => imageURL(node.getAttribute(name))).find(Boolean);
      const weight = (entry) => entry.descriptor.endsWith('w')
        ? entry.size : entry.size * Math.max(1, node.naturalWidth);
      const responsive = [...candidates, ...sourceSet(node.getAttribute('data-srcset'))]
        .sort((a, b) => weight(b) - weight(a)).slice(0, 6);
      const shown = { url: current || lazy || displayed, label: dimensions || 'Sayfadaki kaynak' };
      const originalOption = { url: declared(original) ? original : '', label: 'Sayfanın bildirdiği özgün kaynak' };
      const directOption = { url: direct && direct !== displayed ? direct : '', label: 'Bağlantıdaki büyük görsel' };
      const currentWidth = currentCandidate ? weight(currentCandidate) : node.naturalWidth;
      const larger = responsive.filter((entry) => !shown.url || weight(entry) > currentWidth);
      const options = mode === 'area'
        ? [...explicit, directOption, originalOption, ...larger, shown, ...responsive]
        : [...explicit, shown, directOption, originalOption, ...responsive];
      options.push({ url: displayed, label: dimensions || 'Sayfadaki görsel' });
      const unique = new Map();
      for (const option of options) {
        if (option.url && !unique.has(option.url)) unique.set(option.url, option);
      }
      return [...unique.values()];
    }
    function sourceLabel(source) {
      const format = new URL(source.url).pathname.match(/\.(avif|bmp|gif|ico|jpe?g|jxl|png|svg|tiff?|webp)$/i)?.[1];
      return source.label + (format ? ' · ' + format.toUpperCase() : '');
    }
    function compareSources(entry) {
      compare.replaceChildren();
      compare.hidden = false;
      const title = element('strong', '', compare);
      title.textContent = 'Görsel kaynağı';
      const picker = element('select', '', compare);
      picker.setAttribute('aria-label', 'Görsel kaynağı');
      entry.options.forEach((source, index) => {
        const option = element('option', '', picker);
        option.value = String(index);
        option.textContent = sourceLabel(source);
      });
      picker.value = String(entry.options.indexOf(entry.source));
      const samples = element('div', 'samples', compare);
      function sample(source, label) {
        if (!source) return;
        const card = element('div', '', samples);
        const image = element('img', '', card);
        image.alt = label;
        image.decoding = 'async';
        image.referrerPolicy = 'strict-origin-when-cross-origin';
        image.src = source.url;
        const detail = element('div', '', card);
        detail.textContent = label + ' · ' + sourceLabel(source);
        image.onload = () => {
          if (image.naturalWidth && !source.label.includes(' × '))
            detail.textContent += ` · ${image.naturalWidth} × ${image.naturalHeight}`;
        };
        image.onerror = () => { detail.textContent += ' · Önizleme açılamadı'; };
      }
      function render() {
        samples.replaceChildren();
        const displayedUrl = imageURL(entry.node.currentSrc) || imageURL(entry.node.getAttribute('src'));
        const displayed = entry.options.find(({ url }) => url === displayedUrl);
        sample(displayed || entry.options[0], 'Sayfadaki');
        if (entry.source !== (displayed || entry.options[0])) sample(entry.source, 'İndirilecek');
      }
      picker.onchange = (event) => {
        const source = entry.options[picker.selectedIndex];
        if (!event.isTrusted || !source) return;
        entry.source = source;
        entry.badge.textContent = sourceLabel(entry.source) + ' ▾';
        entry.badge.title = entry.badge.textContent;
        refreshCount();
        render();
      };
      const close = element('button', '', compare);
      close.textContent = 'Kapat';
      close.onclick = (event) => { if (event.isTrusted) compare.hidden = true; };
      render();
    }
    function intersects(a, b) {
      return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    }
    function candidate(node, area) {
      if (node === host || node === document.documentElement || node === document.body) return null;
      const bounds = node.getBoundingClientRect();
      if (bounds.width < 4 || bounds.height < 4 || (area && !intersects(bounds, area))) return null;
      const style = getComputedStyle(node);
      if (style.visibility !== 'visible' || !node.checkVisibility({ opacityProperty: true })) return null;
      const options = variants(node, style);
      return options.length ? { node, bounds, options, source: options[0] } : null;
    }
    function atPoint(x, y) {
      for (const node of document.elementsFromPoint(x, y)) {
        const image = candidate(node);
        if (image) return image;
      }
      return null;
    }
    function position(element, bounds) {
      Object.assign(element.style, {
        left: bounds.left + 'px', top: bounds.top + 'px',
        width: bounds.width + 'px', height: bounds.height + 'px',
      });
    }
    function checkedEntries() {
      const selected = new Map();
      for (const entry of entries.values()) {
        if (entry.checked && !selected.has(entry.source.url)) selected.set(entry.source.url, entry);
      }
      return [...selected.values()];
    }
    function refreshCount() {
      const total = checkedEntries().length;
      count.textContent = total + ' görsel seçili';
      count.hidden = download.hidden = collect.hidden = !entries.size;
      download.disabled = collect.disabled = !total;
    }
    function add(image) {
      if (entries.has(image.node) || entries.size >= limit) return;
      const mark = document.createElement('div');
      mark.className = 'mark';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.className = 'check';
      checkbox.setAttribute('aria-label', 'Görseli seç');
      checkbox.checked = true;
      const entry = { ...image, mark, checkbox, checked: true };
      const badge = element(entry.options.length > 1 ? 'button' : 'span', 'source', mark);
      entry.badge = badge;
      badge.textContent = sourceLabel(entry.source) + (entry.options.length > 1 ? ' ▾' : '');
      badge.title = badge.textContent;
      if (entry.options.length > 1) badge.onclick = (event) => { if (event.isTrusted) compareSources(entry); };
      checkbox.onchange = (event) => {
        if (!event.isTrusted) return;
        entry.checked = checkbox.checked;
        mark.classList.toggle('unchecked', !entry.checked);
        refreshCount();
      };
      mark.append(checkbox);
      marks.append(mark);
      entries.set(image.node, entry);
      position(mark, image.bounds);
    }
    function paint() {
      frame = 0;
      if (drag) {
        rectangle.hidden = false;
        position(rectangle, dragBounds(drag.clientX, drag.clientY));
      }
      const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
      for (const entry of entries.values()) {
        const bounds = entry.node.getBoundingClientRect();
        entry.mark.hidden = !entry.node.isConnected || !intersects(bounds, viewport);
        if (!entry.mark.hidden) position(entry.mark, bounds);
      }
      if (mode === 'manual') {
        const image = pointer && atPoint(pointer.x, pointer.y);
        hover.hidden = !image || entries.has(image.node);
        if (!hover.hidden) position(hover, image.bounds);
      }
    }
    function schedulePaint() {
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function finish(selection = null) {
      if (finished) return;
      finished = true;
      events.abort();
      observer.disconnect();
      cancelAnimationFrame(frame);
      host.remove();
      delete globalThis.__akisImagePick;
      resolve(selection);
    }
    const observer = new MutationObserver(() => {
      if (!host.isConnected) finish();
    });
    globalThis.__akisImagePick = { token, cancel: () => finish() };
    document.documentElement.append(host);
    observer.observe(document.documentElement, { childList: true });
    window.addEventListener('scroll', schedulePaint, { capture: true, passive: true, signal });
    window.addEventListener('resize', schedulePaint, { signal });
    window.addEventListener('pagehide', () => finish(), { once: true, signal });
    document.addEventListener('keydown', (event) => {
      if (event.isTrusted && event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        finish();
      }
    }, { capture: true, signal });
    cancel.onclick = (event) => { if (event.isTrusted) finish(); };
    for (const [control, action] of [[download, 'download'], [collect, 'collect']]) {
      control.onclick = (event) => {
        if (!event.isTrusted) return;
        const items = checkedEntries().map(({ source, node }) => {
          const { left, top, right, bottom } = node.getBoundingClientRect();
          return { ...source, bounds: [left, top, right, bottom] };
        });
        if (items.length) finish({ items, action, viewport: [innerWidth, innerHeight] });
      };
    }

    if (mode === 'manual') {
      hint.textContent = 'Görselleri tıklayarak seç.';
      document.addEventListener('pointermove', (event) => {
        pointer = event.composedPath().includes(host) ? null : { x: event.clientX, y: event.clientY };
        schedulePaint();
      }, { passive: true, signal });
      document.addEventListener('click', (event) => {
        if (!event.isTrusted || event.button !== 0 || event.composedPath().includes(host)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const image = atPoint(event.clientX, event.clientY);
        if (!image) return;
        const old = entries.get(image.node);
        if (old?.checked) {
          old.mark.remove();
          entries.delete(image.node);
          compare.hidden = true;
        } else if (old) {
          old.checked = old.checkbox.checked = true;
          old.mark.classList.remove('unchecked');
        } else add(image);
        refreshCount();
        schedulePaint();
      }, { capture: true, signal });
      return;
    }

    function drawAgain() {
      entries.clear();
      compare.hidden = true;
      marks.replaceChildren();
      surface.hidden = false;
      again.hidden = true;
      hint.textContent = 'Fareyle görsellerin üzerinden bir alan çiz.';
      refreshCount();
    }
    function scrollParents(node) {
      const parents = [];
      for (let element = node; element && element !== document.documentElement; element = element.parentElement) {
        if (element === document.scrollingElement ||
            (element.scrollHeight <= element.clientHeight && element.scrollWidth <= element.clientWidth)) continue;
        const { overflowX, overflowY } = getComputedStyle(element);
        if ([overflowX, overflowY].some((value) => /^(auto|scroll|overlay|hidden)$/.test(value)))
          parents.push({ element, left: element.scrollLeft, top: element.scrollTop });
      }
      return parents;
    }
    function dragBounds(clientX, clientY) {
      let startX = drag.x + drag.scrollX - window.scrollX;
      let startY = drag.y + drag.scrollY - window.scrollY;
      for (const { element, left, top } of drag.parents) {
        startX += left - element.scrollLeft;
        startY += top - element.scrollTop;
      }
      const x = Math.max(0, Math.min(innerWidth, clientX));
      const y = Math.max(0, Math.min(innerHeight, clientY));
      return {
        left: Math.min(startX, x), top: Math.min(startY, y),
        right: Math.max(startX, x), bottom: Math.max(startY, y),
        width: Math.abs(startX - x), height: Math.abs(startY - y),
      };
    }
    function stopDrawing() {
      drag = null;
      surface.style.pointerEvents = '';
      rectangle.hidden = true;
    }
    surface.onpointerdown = (event) => {
      if (!event.isTrusted || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      surface.setPointerCapture(event.pointerId);
      // Pointer capture keeps the drag on the overlay while wheel events reach the page.
      surface.style.pointerEvents = 'none';
      const { clientX, clientY } = event;
      drag = {
        id: event.pointerId, x: clientX, y: clientY, clientX, clientY,
        scrollX: window.scrollX, scrollY: window.scrollY,
        parents: scrollParents(document.elementFromPoint(clientX, clientY)),
      };
    };
    window.addEventListener('pointermove', (event) => {
      if (event.pointerId !== drag?.id) return;
      if (event.pointerType === 'mouse' && !(event.buttons & 1)) return stopDrawing();
      drag.clientX = event.clientX;
      drag.clientY = event.clientY;
      schedulePaint();
    }, { capture: true, signal });
    window.addEventListener('pointercancel', (event) => {
      if (event.pointerId === drag?.id) stopDrawing();
    }, { capture: true, signal });
    window.addEventListener('blur', stopDrawing, { signal });
    window.addEventListener('pointerup', (event) => {
      if (!event.isTrusted || event.pointerId !== drag?.id) return;
      const area = dragBounds(event.clientX, event.clientY);
      stopDrawing();
      if (area.width < 5 || area.height < 5) return;
      surface.hidden = true;
      again.hidden = false;
      // Walk a bounded number of elements once after the rectangle is released.
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
      for (let i = 0; i < 8000 && entries.size < limit; i++) {
        const node = walker.nextNode();
        if (!node) break;
        const image = candidate(node, area);
        if (image) add(image);
      }
      hint.textContent = entries.size ? 'Kutucuklarla seçimi düzenle.' : 'Bu alanda görsel bulunamadı.';
      refreshCount();
    }, { capture: true, signal });
    again.onclick = (event) => { if (event.isTrusted) drawAgain(); };
    drawAgain();
  });
};
