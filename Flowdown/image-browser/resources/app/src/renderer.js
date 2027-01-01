'use strict';
const $ = (id) => document.getElementById(id);
let hoveredMediaId = '',
  pointer = null;
let state,
  mediaSignature = '',
  mediaOpen = false,
  pumping = false,
  pumpTimer;
let analysisRun = 0;
const refreshIds = new Set();
const mediaRevisions = new Map();
const analyses = new Map(),
  errors = new Map(),
  busy = new Set(),
  selections = new Map();
const el = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
async function cmd(name, data = {}) {
  const response = await window.akis.command(name, data);
  if (response?.error) throw Error(response.error);
  return response?.value;
}
function feedback(error) {
  const node = $('media-feedback'),
    text = String(error?.message || error || '');
  if (node.dataset.message === text && node.childElementCount) return;
  node.dataset.message = text;
  window.downloadPresentation.renderIssue(node, error, {
    disableSchedule: disableDownloadSchedule,
    settings: openDownloadSettings,
  });
  node.append(button('Bildirimi kapat', () => node.replaceChildren()));
}
async function openDownloadSettings() {
  closeMedia();
  await cmd('downloadsOpen');
  document.getElementById('download-settings').open = true;
  document.getElementById('dl-start').focus();
}
async function disableDownloadSchedule() {
  await cmd('downloadsConfig', { schedule_enabled: false });
  $('media-feedback').textContent = 'Zamanlama kapatıldı. Seçtiğin videoyu şimdi indirebilirsin.';
}
function button(text, fn, cls) {
  const b = el('button', text, cls);
  b.onclick = () => Promise.resolve().then(fn).catch(feedback);
  return b;
}
let previousBounds = '';
function rect() {
  const r = $('surface').getBoundingClientRect(),
    box = { x: r.x, y: r.y, width: r.width, height: r.height },
    key = JSON.stringify([state?.activeTabId, box]);
  if (key === previousBounds) return;
  previousBounds = key;
  cmd('bounds', box).catch(() => {});
}
async function go(input) {
  await cmd('navigate', { input });
}
function visibleMedia() {
  return (state?.media || []).filter((item) => !state.mediaScope || item.id === state.mediaScope);
}
const duration = (value, live) => {
  if (live) return 'Canlı';
  if (!Number.isFinite(value) || value < 0) return 'Bilinmiyor';
  const n = Math.floor(value),
    h = Math.floor(n / 3600);
  return (
    (h ? h + ':' : '') +
    String(Math.floor(n / 60) % 60).padStart(2, '0') +
    ':' +
    String(n % 60).padStart(2, '0')
  );
};
const size = (value) =>
  !value
    ? 'Bilinmiyor'
    : value < 1048576
      ? (value / 1024).toFixed(1) + ' KB'
      : value >= 1073741824
        ? (value / 1073741824).toFixed(2) + ' GB'
        : (value / 1048576).toFixed(1) + ' MB';
function renderMedia(force = false) {
  if (!state) return;
  $('media-options-state').textContent = [
    state.captureEnabled ? $('media-method').selectedOptions[0].textContent : 'Yakalama kapalı',
    $('use-session').checked ? 'Oturum açık' : 'Oturum kapalı',
    state.mediaPolicy?.enabled ? 'Uzantısız doğrulama açık' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  syncMediaAnalyses();
  const items = visibleMedia(),
    signature = JSON.stringify([
      state.activeTabId,
      items,
      state.mediaScope,
      state.mediaTarget,
      state.captureNotice,
      state.recording,
      state.downloads?.settings,
      window.downloadPresentation.schedule(state.downloads?.settings).blocked,
      $('media-method').value,
      [...analyses],
      [...errors],
      [...busy],
    ]);
  if (signature === mediaSignature && !force) return;
  mediaSignature = signature;
  const list = $('media-list');
  list.replaceChildren();
  renderMediaNotices(list);
  let pending = 0;
  for (const item of items) {
    if (item.drm) {
      list.append(mediaErrorCard(item, 'DRM korumalı yayın desteklenmiyor.'));
      continue;
    }
    const result = analyses.get(item.id);
    if (result) list.append(mediaCard(item, result));
    else if (errors.get(item.id)) list.append(mediaErrorCard(item, errors.get(item.id), true));
    else pending++;
  }
  renderMediaFooter(list, items, pending);
}
function mediaErrorCard(item, message, retry = false) {
  const card = el('div', undefined, 'media-error-card');
  card.append(el('strong', item.title || item.label));
  card.append(
    el(
      'small',
      item.captureStatus === 'player-found'
        ? 'Oynatıcı bulundu; indirilebilir kaynak henüz çözülemedi.'
        : 'Kaynak bulundu; çözümleme tamamlanamadı.',
    ),
  );
  if (item.captureMessage && item.captureStatus === 'player-found')
    card.append(el('p', item.captureMessage));
  const help = el('div', undefined, 'download-help');
  window.downloadPresentation.renderIssue(help, message);
  card.append(help);
  if (item.protocol?.explanation) card.append(el('small', item.protocol.explanation));
  if (!item.drm && $('media-method').value !== 'ytdlp')
    card.append(
      button('yt-dlp ile incele', () => {
        $('media-method').value = 'ytdlp';
        $('media-method').dispatchEvent(new Event('change'));
      }),
    );
  if (retry)
    card.append(
      button('Yeniden incele', () => {
        refreshIds.add(item.id);
        analyses.delete(item.id);
        errors.delete(item.id);
        renderMedia(true);
        schedule();
      }),
    );
  return card;
}
function syncMediaAnalyses() {
  for (const i of state.media) {
    if (mediaRevisions.has(i.id) && mediaRevisions.get(i.id) !== i.qualityRevision) {
      analyses.delete(i.id);
      // A format update must not restart a failed analysis without a user retry.
      selections.delete(i.id);
    }
    mediaRevisions.set(i.id, i.qualityRevision);
    const a = i.analysis;
    if (
      !refreshIds.has(i.id) &&
      a?.token &&
      a.withSession === $('use-session').checked &&
      (a.method || 'auto') === $('media-method').value &&
      Date.now() - a.created < 570000 &&
      !analyses.has(i.id)
    ) {
      analyses.set(i.id, a);
      errors.delete(i.id);
    }
  }
  for (const id of mediaRevisions.keys())
    if (!state.media.some((i) => i.id === id)) {
      mediaRevisions.delete(id);
      errors.delete(id);
      refreshIds.delete(id);
      selections.delete(id);
    }
  for (const [id, result] of analyses)
    if (
      Date.now() - (result.created || 0) >= 570000 ||
      result.qualityRevision !== state.media.find((i) => i.id === id)?.qualityRevision
    ) {
      analyses.delete(id);
    }
}
function renderMediaNotices(list) {
  if (state.downloads?.renewal) {
    const notice = el('section', undefined, 'media-target-status');
    notice.append(
      el('strong', 'Kesilen indirmeyi yenile: ' + state.downloads.renewal.title),
      el(
        'p',
        state.downloads.renewal.restart
          ? 'Aynı videoyu yt-dlp yöntemiyle ve aynı kalitede seç. Devam yeni aktarımı baştan başlatır; eski parçalar eklenmez.'
          : 'Aynı videoyu ve kaliteyi seç. Devam sırasında kayıtlı kısım yeniden indirilerek baytları doğrulanır; ek trafik oluşur.',
      ),
      button('Yenilemeyi iptal et', () => cmd('downloadRecaptureCancel')),
    );
    list.append(notice);
  }
  const recording = state.recording;
  if (recording?.current || recording?.canStart) {
    const card = el('section', undefined, 'media-target-status'),
      r = recording.current;
    card.append(el('strong', 'Seçili oynatmanın kaydı'));
    if (r) {
      card.append(
        el(
          'p',
          size(r.bytes) +
            ' · ' +
            r.parts +
            ' parça · ' +
            (r.reason ||
              {
                recording: 'Kayıt sürüyor',
                stopping: 'Kayıt bitiriliyor',
                staged: 'Geçici kayıt hazır',
                discarded: 'Kayıt silindi',
              }[r.state] ||
              'Kayıt durdu'),
        ),
      );
      if (['recording', 'stopping'].includes(r.state))
        card.append(button('Kaydı bitir', () => cmd('mediaRecordStop')));
      if (r.state === 'staged') card.append(button('Dosyaya kaydet', () => cmd('mediaRecordSave')));
      if (r.state !== 'saving')
        card.append(
          button(r.state === 'saved' ? 'Bildirimi kapat' : 'Kaydı sil', () =>
            cmd('mediaRecordDiscard'),
          ),
        );
    }
    if (recording.canStart) {
      card.append(el('small', recording.observedQuality));
      card.append(
        el(
          'small',
          'Blob dosyasının tamamı veya bundan sonra oynatıcıya gelen parçalar geçici kaydedilir. Başlangıcı eksik veri tam video sayılmaz.',
        ),
      );
      card.append(
        el(
          'small',
          'Kalite/codec değişirse çıktı ilk görüntü boyutuna H.264/AAC olarak dönüştürülebilir. Ham oynatma kaydı duraklatılıp eksiksiz sürdürülemez. Bitirip ayrı kayıt başlat; URL üzerinden indirmeleri İndirilenler sayfasında duraklatabilirsin.',
        ),
      );
      card.append(button('Oynatma verisini kaydet', () => cmd('mediaRecordStart')));
    }
    if (r?.state === 'staged')
      card.append(
        el(
          'small',
          'Dosyaya kaydet ile ses/görüntü ve süre doğrulanır. Yeni kayıt önceki geçici veriyi siler.',
        ),
      );
    list.append(card);
  }
  if (state.captureNotice) {
    const notice = el('p', state.captureNotice, 'media-target-status');
    notice.setAttribute('role', 'status');
    notice.append(button('Yeniden bağlan', () => cmd('captureRestart')));
    list.append(notice);
  }
  $('media-count').textContent = state.media.length || '';
  $('capture-enabled').checked = state.captureEnabled;
  if (state.mediaScope) {
    const note = el('div', 'Seçtiğin video', 'media-scope');
    note.append(button('Tüm medyaları göster', () => cmd('mediaScopeClear')));
    list.append(note);
  }
  const target = state.mediaTarget;
  if (target) {
    const note = el('section', undefined, 'media-target-status');
    note.dataset.status = target.status;
    note.setAttribute('role', 'status');
    note.append(
      el('strong', target.title || 'Seçilen medya'),
      el('small', target.playerType + ' · ' + target.sourceType),
      el('p', target.message),
      el(
        'small',
        target.label || (target.status === 'ready' ? 'Kaynak doğrulandı' : 'Eşleşme bekleniyor'),
      ),
    );
    list.append(note);
  }
}
function mediaCard(item, result) {
  const card = el('article', undefined, 'media-card');
  card.dataset.id = item.id;
  card.append(
    el('h3', item.title || result.title || item.label),
    el('small', item.host + ' · ' + (item.protocol?.label || item.kind)),
    el('small', 'Çözümleme tamamlandı · İndirmeye hazır'),
  );
  const facts = el('div', undefined, 'media-facts'),
    fields = {};
  for (const [key, label] of [
    ['size', 'Boyut'],
    ['duration', 'Süre'],
    ['quality', 'Kalite'],
    ['audio', 'Ses / codec'],
  ]) {
    const f = el('div', undefined, 'media-fact');
    fields[key] = el('strong');
    f.append(el('small', label), fields[key]);
    facts.append(f);
  }
  card.append(facts);
  const overview = el('section', undefined, 'download-overview'),
    method =
      { browser: 'Tarayıcı', ytdlp: 'yt-dlp', auto: 'Otomatik' }[
        result.method || $('media-method').value
      ] || 'Otomatik',
    timing = window.downloadPresentation.schedule(state.downloads?.settings),
    settings = state.downloads?.settings || {};
  overview.append(
    el('strong', 'İndirme özeti'),
    el('p', 'Tespit yöntemi: ' + method),
    el('p', timing.text, timing.blocked ? 'download-warning' : ''),
  );
  const output = el('p'),
    folder = el(
      'p',
      'Kayıt: ' + (settings.folder || 'İndirme ayarlarındaki klasör'),
      'download-folder',
    );
  folder.title = settings.folder || '';
  overview.append(output, folder);
  if (settings.schedule_enabled)
    overview.append(button('Zamanlamayı kapat', disableDownloadSchedule));
  overview.append(button('İndirme ayarları', openDownloadSettings));
  card.append(overview);
  const select = el('select');
  select.setAttribute('aria-label', 'Video kalitesi');
  for (let i = 0; i < result.choices.length; i++) {
    const choice = result.choices[i],
      option = el('option', choice.label);
    option.value = i;
    select.append(option);
  }
  const first = result.choices.length > 2 && result.choices[0].quality === 'En iyi' ? 1 : 0;
  select.value = String(Math.min(selections.get(item.id) ?? first, result.choices.length - 1));
  function details() {
    const c = result.choices[Number(select.value)];
    output.textContent =
      'Çıktı: ' +
      (result.outputKind === 'direct'
        ? 'Orijinal dosya'
        : c.quality === 'Yalnız ses'
          ? 'MP3 · Yalnız ses'
          : (settings.container || 'mkv').toUpperCase());
    fields.size.textContent = c.size
      ? size(c.size) + (c.sizeEstimated ? ' · Tahmini' : ' · Bildirilen')
      : 'Bilinmiyor';
    fields.duration.textContent = duration(
      result.duration ?? item.duration,
      result.live || item.live,
    );
    fields.quality.textContent =
      (c.quality || 'Çözünürlük bilinmiyor') +
      ({ manifest: ' · Manifest', observed: ' · Gözlenen', site: ' · Site bilgisi' }[
        c.qualitySource
      ] || '');
    fields.audio.textContent = [
      c.audioMode || 'Ses bilgisi bilinmiyor',
      c.language || 'Dil bilinmiyor',
      c.videoCodec,
      c.audioCodec,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  select.onchange = () => {
    selections.set(item.id, Number(select.value));
    details();
  };
  details();
  const download = button(
    state.downloads?.renewal
      ? 'Kesilen indirmeyi bu kaliteyle yenile'
      : result.live
        ? '● Seçilen kaliteyle kaydı başlat'
        : '↓ Seçilen kaliteyi indir',
    async () => {
      download.disabled = true;
      try {
        // Recheck at the click: a valid scheduled time may have passed while the picker was open.
        const current = await cmd('downloadsState');
        if (
          !state.downloads?.renewal &&
          window.downloadPresentation.schedule(current.settings).blocked
        )
          throw Error('Gelecekte bir başlangıç saati seç veya zamanlamayı kapat.');
        const sent = await cmd('mediaSend', {
          id: item.id,
          token: result.token,
          index: Number(select.value),
          renewJobId: state.downloads?.renewal?.id || '',
        });
        $('media-feedback').textContent = sent.message;
        closeMedia();
        window.downloadsUI?.started(sent);
      } catch (error) {
        feedback(error);
      } finally {
        download.disabled = false;
      }
    },
    'primary',
  );
  download.disabled = timing.blocked && !state.downloads?.renewal;
  if (timing.blocked) download.title = timing.text;
  card.append(
    select,
    download,
    button('Kaliteleri yenile', () => {
      refreshIds.add(item.id);
      analyses.delete(item.id);
      errors.delete(item.id);
      renderMedia(true);
      schedule();
    }),
  );
  card.onmouseenter = () => {
    hoveredMediaId = item.id;
    cmd('mediaHighlight', { id: item.id }).catch(() => {});
  };
  card.onmouseleave = () => {
    hoveredMediaId = '';
    cmd('mediaHighlight').catch(() => {});
  };
  return card;
}
function renderMediaFooter(list, items, pending) {
  if (pending) {
    const note = el('div', undefined, 'media-pending');
    note.append(
      el('span', '', 'tab-spinner'),
      el(
        'span',
        items.some(
          (item) =>
            item.captureStatus === 'player-found' && !analyses.has(item.id) && !errors.has(item.id),
        )
          ? 'Oynatıcı bulundu; indirilebilir kaynak çözümleniyor…'
          : pending + ' medyanın adı, boyutu, süresi ve kalitesi inceleniyor…',
      ),
    );
    list.prepend(note);
  }
  if (hoveredMediaId && !items.some((i) => i.id === hoveredMediaId)) {
    hoveredMediaId = '';
    cmd('mediaHighlight').catch(() => {});
  }
  if (pointer)
    requestAnimationFrame(() => {
      const card = document.elementFromPoint(pointer.x, pointer.y)?.closest('.media-card');
      if (card && $('media-list').contains(card)) {
        hoveredMediaId = card.dataset.id;
        cmd('mediaHighlight', { id: hoveredMediaId }).catch(() => {});
      }
    });
  if (!items.length && !state.mediaTarget)
    list.append(
      el(
        'p',
        state.mediaScope
          ? 'Bu video değişmiş olabilir. Sayfada videoyu yeniden seç.'
          : 'Henüz medya bulunmadı. Sayfada videoyu oynat.',
        'hint',
      ),
    );
}
function schedule() {
  if (pumpTimer) return;
  pumpTimer = setTimeout(() => {
    pumpTimer = null;
    pump().catch(feedback);
  }, 50);
}
async function pump() {
  if (pumping || !mediaOpen || !state) return;
  pumping = true;
  try {
    const candidates = visibleMedia()
      .filter((i) => !i.drm && !analyses.has(i.id) && !errors.has(i.id) && !busy.has(i.id))
      .slice(0, Math.max(0, 2 - busy.size));
    for (const item of candidates) {
      const tab = state.activeTabId,
        withSession = $('use-session').checked,
        method = $('media-method').value,
        run = analysisRun;
      busy.add(item.id);
      renderMedia(true);
      (async () => {
        try {
          const result = await cmd('mediaAnalyze', {
            id: item.id,
            withSession,
            method,
            refresh: refreshIds.has(item.id),
          });
          if (
            run === analysisRun &&
            $('media-method').value === method &&
            state.activeTabId === tab &&
            state.media.some(
              (i) => i.id === item.id && i.qualityRevision === result.qualityRevision,
            ) &&
            $('use-session').checked === withSession
          ) {
            refreshIds.delete(item.id);
            analyses.set(item.id, result);
            if (analyses.size > 100) analyses.delete(analyses.keys().next().value);
          }
        } catch (e) {
          if (
            run === analysisRun &&
            $('media-method').value === method &&
            state.activeTabId === tab &&
            state.media.some(
              (i) => i.id === item.id && i.qualityRevision === item.qualityRevision,
            ) &&
            $('use-session').checked === withSession
          ) {
            errors.set(item.id, e.message);
            feedback(e);
          }
        } finally {
          if (run === analysisRun) busy.delete(item.id);
          renderMedia(true);
          if (mediaOpen) schedule();
        }
      })().catch(feedback);
    }
  } finally {
    pumping = false;
  }
}

function render(next) {
  const changedTab = state?.activeTabId !== next.activeTabId;
  const changedPage = changedTab || state?.url !== next.url;
  const changedMode = state?.downloadMode !== next.downloadMode;
  state = next;
  const imageMode = state.downloadMode === 'image';
  document.body.dataset.downloadMode = imageMode ? 'image' : 'video';
  $('media-toggle').classList.toggle('hidden', imageMode);
  document.body.dataset.debug = String(state.debug === true);
  document.querySelectorAll('[data-debug-only]').forEach((node) => {
    node.hidden = state.debug !== true;
  });
  if (!state.browser) return;
  if (changedTab || changedMode) {
    analysisRun++;
    analyses.clear();
    errors.clear();
    busy.clear();
    $('media-method').value = state.analysisMethod || 'auto';
  }
  if (imageMode && mediaOpen) closeMedia();
  if (changedPage) $('media-feedback').replaceChildren();
  document.body.dataset.private = String(!!state.private);
  $('private-home').classList.toggle('hidden', !state.private);
  const shield = $('adblock-toggle');
  shield.dataset.enabled = String(!!state.adblock?.enabled);
  shield.title =
    state.adblock?.error ||
    'Brave reklam engelleme · ' +
      (state.adblock?.enabled ? 'Açık' : 'Kapalı') +
      ' · ' +
      (state.adblock?.blocked || 0) +
      ' engellenen istek';
  $('store-install').classList.toggle('hidden', !state.storeExtension);
  window.browserUI.render(state);
  $('home-card').classList.toggle('hidden', !state.home);
  window.historyUI?.render(state);
  window.downloadLaterUI?.render(state);
  window.readerUI?.render(state);
  window.downloadsUI?.render(state);
  window.captureTraceUI?.render(state);
  $('extensionless-enabled').checked = state.mediaPolicy?.enabled === true;
  $('extensionless-enabled').disabled = !state.mediaPolicy?.available;
  $('extensionless-option').title = state.private
    ? 'Bu tercih yalnız bu gizli sekmede tutulur; kalıcı ayarlara yazılmaz.'
    : 'Bu site için saklanır. Kaynak, indirmeden önce içerik imzasıyla doğrulanır.';
  window.workspaceUI?.render(state);
  $('status').textContent = state.message;
  window.chromeUI?.renderTabs(state);
  if (!imageMode) renderMedia();
  window.browserImageCapture?.render(state);
  window.chromeUI?.render(state);
  rect();
  if (mediaOpen) schedule();
}
function openMedia() {
  if (state?.downloadMode === 'image') return;
  mediaOpen = true;
  $('media-panel').classList.remove('hidden');
  rect();
  schedule();
}
function closeMedia() {
  hoveredMediaId = '';
  pointer = null;
  mediaOpen = false;
  $('media-panel').classList.add('hidden');
  if (state?.downloadMode !== 'image') cmd('mediaHighlight').catch(() => {});
  rect();
}
window.__browserNavigate = go;
window.__browserResize = rect;
window.__browserTabVisible = () => !state?.home && !state?.internal;
for (const name of ['back', 'forward', 'reload', 'home'])
  $(name).onclick = () => cmd(name).catch(feedback);
$('new-tab').onclick = () => cmd('tabNew').catch(feedback);
$('bookmark').onclick = () => cmd('bookmark').catch(feedback);
$('home-search-form').onsubmit = (e) => {
  e.preventDefault();
  const query = $('home-search').value;
  cmd('homeSearch', { query }).catch(feedback);
};
$('media-toggle').onclick = async () => {
  if (mediaOpen) closeMedia();
  else {
    await cmd('mediaScopeClear');
    openMedia();
  }
};
$('media-close').onclick = closeMedia;
$('capture-enabled').onchange = () =>
  cmd('captureToggle', { enabled: $('capture-enabled').checked }).catch(feedback);
$('media-method').onchange = async () => {
  const method = $('media-method').value;
  analysisRun++;
  analyses.clear();
  errors.clear();
  busy.clear();
  try {
    await cmd('mediaMethod', { method });
    renderMedia(true);
    schedule();
  } catch (e) {
    feedback(e);
  }
};
$('use-session').onchange = () => {
  analyses.clear();
  errors.clear();
  renderMedia(true);
  schedule();
};
$('extensionless-enabled').onchange = async () => {
  const enabled = $('extensionless-enabled').checked;
  analysisRun++;
  analyses.clear();
  errors.clear();
  busy.clear();
  try {
    await cmd('mediaExtensionless', { enabled });
    renderMedia(true);
    schedule();
  } catch (error) {
    feedback(error);
  }
};
$('media-clear').onclick = () => {
  refreshIds.clear();
  analyses.clear();
  errors.clear();
  cmd('captureClear').catch(feedback);
};
$('send-page').onclick = () => {
  openMedia();
  cmd('sendPage', { withSession: $('use-session').checked })
    .then((r) => ($('media-feedback').textContent = r.message))
    .catch(feedback);
};
window.akis.onState(render);
window.akis.onBrowser(() => cmd('state').then(render));
window.akis.onMedia(openMedia);
new ResizeObserver(rect).observe($('surface'));
window.addEventListener('resize', rect);
cmd('state').then(render).catch(feedback);

$('media-panel').addEventListener('pointermove', (e) => (pointer = { x: e.clientX, y: e.clientY }));
$('media-panel').addEventListener('pointerleave', () => {
  pointer = null;
  hoveredMediaId = '';
  cmd('mediaHighlight').catch(() => {});
});

$('adblock-toggle').onclick = () => {
  const box = $('adblock-toggle').getBoundingClientRect();
  cmd('adblockMenu', { x: box.right, y: box.bottom + 6 }).catch(feedback);
};

$('store-install').onclick = () => window.browserUI.installCurrent().catch(feedback);

// Internal pages use the same background-middle-click behavior as web pages.
document.addEventListener('auxclick', (event) => {
  if (event.button !== 1 || event.defaultPrevented) return;
  const link = event.target.closest?.('a[href]');
  if (!link || !/^https?:$/.test(new URL(link.href).protocol)) return;
  event.preventDefault();
  cmd('openURLTab', { url: link.href, background: true }).catch(feedback);
});
