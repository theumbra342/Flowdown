'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const list = $('later-list');
  const search = $('later-search');
  const feedback = $('later-feedback');
  let state, entries = [], loaded = -1, loading = false;

  async function call(name, data = {}) {
    const result = await window.akis.command(name, data);
    if (result?.error) throw Error(result.error);
    return result?.value;
  }
  function run(name, data) {
    call(name, data).catch((error) => {
      if (state?.internal === 'download-later') feedback.textContent = error.message;
      else $('status').textContent = error.message;
    });
  }
  function button(label, action) {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = label;
    node.onclick = action;
    return node;
  }
  function renderRows() {
    const query = search.value.trim().toLocaleLowerCase('tr');
    const filtered = entries.filter(({ url, title }) => (title + ' ' + url).toLocaleLowerCase('tr').includes(query));
    feedback.textContent = !entries.length
      ? 'Video bağlantısına sağ tıklayıp “Sonra indir” ile listeye ekle.'
      : query ? `${filtered.length} / ${entries.length} bağlantı` : `${entries.length} kayıtlı bağlantı`;
    const rows = filtered.map(({ id, title, url }) => {
      const row = document.createElement('li');
      const text = document.createElement('div');
      const heading = document.createElement('strong');
      const detail = document.createElement('small');
      const address = new URL(url);
      heading.textContent = title;
      detail.textContent = address.host + address.pathname + address.search + address.hash;
      text.append(heading, detail);
      const open = button('İncele', () => run('downloadLaterReview', { id }));
      const remove = button('Kaldır', () => run('downloadLaterRemove', { id }));
      open.setAttribute('aria-label', title + ' sayfasını incele');
      remove.setAttribute('aria-label', title + ' bağlantısını listeden kaldır');
      row.append(text, open, remove);
      return row;
    });
    list.replaceChildren(...rows);
  }
  async function refresh() {
    if (loading || state?.internal !== 'download-later' || loaded === state.downloadLater.revision) return;
    loading = true;
    const revision = state.downloadLater.revision;
    try {
      const result = await call('downloadLaterList');
      if (state?.internal !== 'download-later') return;
      entries = result;
      loaded = revision;
      renderRows();
    } catch (error) {
      if (state?.internal === 'download-later') feedback.textContent = error.message;
    } finally {
      loading = false;
      if (loaded === revision && state?.downloadLater?.revision !== loaded) void refresh();
    }
  }
  search.oninput = renderRows;
  $('later-start').onclick = () => run('downloadLaterReview');
  $('later-return').onclick = () => run('downloadLaterOpen');
  $('later-next').onclick = () => run('downloadLaterNext');
  $('later-done').onclick = () => run('downloadLaterNext', { remove: true });
  window.downloadLaterUI = {
    render(next) {
      state = next;
      const visible = state.internal === 'download-later';
      const info = state.downloadLater;
      $('download-later-page').classList.toggle('hidden', !visible);
      $('later-review-bar').classList.toggle('hidden', !info?.review);
      $('later-review-title').textContent = info?.review ? 'Sonra indir · ' + info.review : '';
      $('later-start').disabled = !info?.count || info.reviewing;
      $('later-next').disabled = $('later-done').disabled = !!info?.reviewing;
      if (visible) void refresh();
    },
  };
})();
