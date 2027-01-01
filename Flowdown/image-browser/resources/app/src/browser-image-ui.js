'use strict';

(() => {
  const byId = (id) => document.getElementById(id);
  const toggle = byId('image-capture-toggle');
  const collection = byId('image-collection');
  const retry = byId('image-retry');
  const clear = byId('image-collection-clear');
  const dialog = byId('image-download-folder');
  const field = byId('image-folder-name');
  const submit = byId('image-folder-confirm');
  const errorText = byId('image-folder-error');
  const list = byId('image-review-items');
  const summary = byId('image-folder-summary');
  let prompt = null;
  let mode = '';
  let dragged = null;

  async function command(name, data) {
    const response = await window.akis.command(name, data || {});
    if (response?.error) throw Error(response.error);
    return response?.value;
  }
  const report = (error) => { byId('status').textContent = error.message; };

  async function closeFolder(cancel) {
    const id = prompt;
    if (!id) return;
    prompt = null;
    list.replaceChildren();
    dragged = null;
    if (dialog.open) dialog.close();
    try {
      if (cancel) await command('imageCancel', { id });
    } finally {
      await command('browserOverlay', { open: false });
    }
  }
  function collectionSummary() {
    const count = list.children.length;
    summary.textContent = `${count} görsel · Sıralamak için sürükle veya okları kullan.`;
    submit.disabled = !count;
    for (const [index, row] of [...list.children].entries()) {
      row.querySelector('[data-move=up]').disabled = index === 0;
      row.querySelector('[data-move=down]').disabled = index === count - 1;
    }
  }
  function renderReview(entries) {
    const editable = mode === 'collection';
    list.replaceChildren();
    for (const item of entries) {
      const row = document.createElement('li');
      row.dataset.id = item.id;
      row.draggable = editable;
      const picture = document.createElement(item.thumbnail ? 'img' : 'span');
      picture.className = 'image-review-thumb';
      if (item.thumbnail) {
        picture.src = item.thumbnail;
        picture.alt = '';
        picture.title = 'Sayfadaki görünüm';
        picture.draggable = false;
        picture.loading = 'lazy';
      } else {
        picture.textContent = '▧';
        picture.setAttribute('aria-hidden', 'true');
      }
      const text = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = (item.order ? item.order + '. ' : '') + item.title;
      title.title = item.title;
      const detail = document.createElement('small');
      detail.textContent = item.reason || item.label;
      text.append(title, detail);
      row.append(picture, text);
      if (editable) {
        const actions = document.createElement('div');
        actions.className = 'image-review-actions';
        for (const [key, symbol, label] of [['up', '↑', 'Yukarı taşı'], ['down', '↓', 'Aşağı taşı'], ['remove', '×', 'Çıkar']]) {
          const button = document.createElement('button');
          button.type = 'button';
          button.dataset.move = key;
          button.title = label;
          button.setAttribute('aria-label', label + ' · ' + item.title);
          button.textContent = symbol;
          button.onclick = () => {
            if (key === 'remove') row.remove();
            else if (key === 'up' && row.previousElementSibling) row.previousElementSibling.before(row);
            else if (key === 'down' && row.nextElementSibling) row.nextElementSibling.after(row);
            collectionSummary();
            if (row.isConnected && !button.disabled) button.focus();
          };
          actions.append(button);
        }
        row.append(actions);
        row.ondragstart = (event) => {
          dragged = row;
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', item.id);
        };
        row.ondragend = () => { dragged = null; };
        row.ondragover = (event) => { if (dragged) event.preventDefault(); };
        row.ondrop = (event) => {
          if (!dragged || dragged === row) return;
          event.preventDefault();
          const bounds = row.getBoundingClientRect();
          if (event.clientY < bounds.top + bounds.height / 2) row.before(dragged);
          else row.after(dragged);
          dragged = null;
          collectionSummary();
        };
      }
      list.append(row);
    }
    if (editable) collectionSummary();
  }
  async function openFolder(selection) {
    const id = selection.id;
    prompt = id;
    mode = selection.mode;
    const reviewing = mode === 'collection' || mode === 'retry';
    field.value = '';
    field.required = mode !== 'retry';
    byId('image-folder-field').classList.toggle('hidden', !field.required);
    submit.disabled = false;
    submit.textContent = mode === 'retry' ? 'Yeniden dene' : 'İndir';
    clear.classList.toggle('hidden', mode !== 'collection');
    list.classList.toggle('hidden', !reviewing);
    byId('image-folder-heading').textContent = mode === 'collection'
      ? 'Görsel koleksiyonunu düzenle' : mode === 'retry' ? 'Başarısız görseller' : 'Görselleri indir';
    errorText.textContent = '';
    summary.textContent = `${selection.count} görsel, İndirilenler › AkışGörsel altında yeni bir klasöre kaydedilecek.`;
    if (reviewing) {
      const review = await command('imageReview', { id });
      if (prompt !== id) return;
      renderReview(review.entries);
      if (mode === 'retry') summary.textContent = `${selection.count} görsel · Klasör: ${review.folder}`;
    }
    await command('browserOverlay', { open: true });
    if (prompt === id && !dialog.open) dialog.showModal();
  }

  const single = byId('image-single');
  single.onclick = () => command('imageSelect', { mode: 'manual' }).catch(report);
  toggle.onclick = () => command('imageSelect', { mode: 'area' }).catch(report);
  collection.onclick = () => command(collection.dataset.command).catch(report);
  retry.onclick = () => command('imageRetryOpen').catch(report);
  clear.onclick = async () => {
    try {
      await command('imageCollectionClear', { id: prompt });
      await closeFolder(false);
    } catch (error) {
      report(error);
    }
  };
  byId('image-folder-cancel').onclick = () => closeFolder(true).catch(report);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeFolder(true).catch(report);
  });
  byId('image-folder-form').onsubmit = async (event) => {
    event.preventDefault();
    const id = prompt;
    if (!id || submit.disabled) return;
    submit.disabled = true;
    errorText.textContent = '';
    try {
      const entries = mode === 'collection' ? [...list.children].map((row) => row.dataset.id) : undefined;
      await command('imageDownload', { id, name: field.value, entries });
      if (prompt === id) await closeFolder(false);
    } catch (error) {
      if (prompt === id) errorText.textContent = error.message;
    } finally {
      if (prompt === id) submit.disabled = mode === 'collection' && !list.children.length;
    }
  };

  window.browserImageCapture = {
    render(state) {
      const bar = byId('folder-progress');
      const p = state.folderProgress;
      bar.hidden = !p;
      if (p) {
        bar.querySelector('progress').max = Math.max(1, p.total - p.duplicates);
        bar.querySelector('progress').value = p.saved;
        const status = {stopped: ' · Durduruldu', error: ' · Hata', finished: ' · Bitti'}[p.status] || '';
        const label = p.name + ' · ' + p.saved + ' / ' + p.total + ' kaydedildi' +
          (p.duplicates ? ' · ' + p.duplicates + ' yinelenen' : '') +
          (p.failed ? ' · ' + p.failed + ' başarısız' : '') + status;
        bar.querySelector('span').textContent = label;
        bar.title = label;
      }
      const image = state.downloadMode === 'image';
      const web = image && !state.private && !state.home && !state.internal &&
        /^https?:\/\//i.test(state.url || '');
      const pick = state.imageSelection;
      toggle.classList.toggle('hidden', !image);
      toggle.disabled = single.disabled = !web || state.loading;
      single.classList.toggle('hidden', !image);
      single.title = state.private ? 'Gizli sekmede görsel seçimi kapalı.' : 'Tek tek seç (F2)';
      single.setAttribute('aria-pressed', String(pick?.mode === 'manual' && pick.phase === 'picking'));
      toggle.setAttribute('aria-pressed', String(pick?.mode === 'area' && pick.phase === 'picking'));
      toggle.title = state.private ? 'Gizli sekmelerde görsel yakalama kapalı' : 'Alanla görsel seç · Tek tek seçim F2';
      const running = state.imageDownloadActive;
      const count = state.imageCollectionCount;
      collection.classList.toggle('hidden', !image || state.private || (!running && !count));
      collection.disabled = !web && !running;
      collection.dataset.command = running ? 'imageDownloadStop' : 'imageCollectionOpen';
      collection.textContent = running ? 'İndirmeyi durdur' : `Koleksiyon (${count})`;
      collection.title = running ? 'Süren görsel indirmesini durdur' : 'Görsel koleksiyonunu aç';
      retry.classList.toggle('hidden', !image || state.private || !state.imageRetryCount);
      retry.disabled = !web || running;
      retry.textContent = `Yeniden dene (${state.imageRetryCount})`;
      if (web && pick?.phase === 'folder') {
        if (prompt !== pick.id) openFolder(pick).catch((error) => {
          if (prompt !== pick.id) return;
          report(error);
          closeFolder(true).catch(report);
        });
      } else if (prompt) closeFolder(false).catch(report);
    },
  };
})();
