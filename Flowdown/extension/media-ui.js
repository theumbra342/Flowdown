export function renderMedia(
  list,
  items,
  call,
  status,
  setBusy,
  selections = new Map(),
  options = {},
) {
  list.replaceChildren();
  if (!items.length) {
    const note = document.createElement('p');
    note.textContent =
      'Henüz video bulunmadı. Sayfadaki videoyu oynat; bulunduğunda burada görünecek.';
    list.append(note);
    return;
  }
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'mediaItem';
    row.dataset.mediaId = item.id;
    const title = document.createElement('strong');
    title.textContent = item.title || item.analysis?.title || item.label;
    const detail = document.createElement('p');
    detail.textContent = [
      item.playing ? '▶ Oynatılıyor' : '',
      item.kind,
      item.host,
      item.master ? 'Ana yayın • ' + item.variants + ' akış' : '',
      item.size ? (item.size / 1048576).toFixed(1) + ' MB' : '',
    ]
      .filter(Boolean)
      .join(' • ');
    row.append(title, detail);
    if (item.drm) {
      const warning = document.createElement('p');
      warning.textContent = 'Bu oynatıcı DRM koruması bildiriyor; indirme desteklenmiyor.';
      row.append(warning);
      list.append(row);
      continue;
    }
    const analyze = document.createElement('button');
    analyze.textContent = item.analysis ? 'Kaliteleri yenile' : 'Kaliteleri göster';
    analyze.dataset.analyze = item.id;
    analyze.addEventListener('click', () => call('analyze', item.id));
    row.append(analyze);
    if (options.onlyReady) analyze.hidden = !item.analysis;
    if (item.analysis?.choices?.length) {
      const select = document.createElement('select');
      select.setAttribute('aria-label', 'Video kalitesi');
      item.analysis.choices.forEach((choice, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = choice.label;
        select.append(option);
      });
      const first =
        item.analysis.choices.length > 2 && item.analysis.choices[0].quality === 'En iyi' ? 1 : 0;
      select.value = String(
        Math.min(selections.get(item.id) ?? first, item.analysis.choices.length - 1),
      );
      const facts = document.createElement('p');
      facts.className = 'mediaFacts';
      const seconds = item.analysis.duration ?? item.duration;
      const clock = (value) => {
        if (!Number.isFinite(value)) return item.live ? 'Canlı' : 'Süre bilinmiyor';
        const n = Math.floor(value);
        return (
          (n >= 3600 ? Math.floor(n / 3600) + ':' : '') +
          String(Math.floor(n / 60) % 60).padStart(2, '0') +
          ':' +
          String(n % 60).padStart(2, '0')
        );
      };
      function update() {
        const c = item.analysis.choices[Number(select.value)],
          estimate =
            !c.size && !item.size && seconds && c.bitrate ? seconds * c.bitrate * 125 : null,
          bytes = c.size || item.size || estimate;
        facts.textContent = [
          bytes
            ? (c.sizeEstimated || estimate ? '≈ ' : '') + (bytes / 1048576).toFixed(1) + ' MB'
            : 'Boyut bilinmiyor',
          clock(seconds),
          c.quality === 'Orijinal' && item.height ? item.height + 'p' : c.quality || c.label,
        ].join(' · ');
      }
      select.addEventListener('change', () => {
        selections.set(item.id, Number(select.value));
        update();
      });
      update();
      row.append(facts);
      const download = document.createElement('button');
      download.textContent = 'Seçili kaliteyi indir';
      download.className = 'primary';
      download.addEventListener('click', () =>
        call('send', item.id, { qualityIndex: Number(select.value) }),
      );
      row.append(select, download);
    }
    if (options.onlyReady) {
      if (!item.analysis) {
        const note = document.createElement('p');
        note.textContent = 'Video bilgileri ve indirilebilir kaliteler hazırlanıyor…';
        row.append(note);
      }
      list.append(row);
      continue;
    }
    const quick = document.createElement('button');
    quick.textContent = 'En iyi kaliteyle indir';
    quick.addEventListener('click', () => call('send', item.id, { quickDownload: true }));
    const send = document.createElement('button');
    send.textContent = 'Programda incele';
    send.addEventListener('click', () => call('send', item.id));
    row.append(quick, send);
    list.append(row);
  }
}
