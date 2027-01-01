'use strict';
(() => {
  const $ = (id) => document.getElementById(id),
    cards = new Map(),
    days = new Map(),
    el = (tag, text, cls) => {
      const n = document.createElement(tag);
      if (text !== undefined) n.textContent = text;
      if (cls) n.className = cls;
      return n;
    };
  let state,
    selected = '',
    dirty = false,
    settingsRevision = '',
    toastTimer;
  const labels = {
    queued: 'Sırada',
    active: 'İndiriliyor',
    paused: 'Duraklatıldı',
    pausing: 'Duraklatılıyor',
    cancelled: 'İptal edildi',
    cancelling: 'İptal ediliyor',
    complete: 'Tamamlandı',
    error: 'Hata',
    merging: 'Birleştiriliyor',
  };
  const bytes = (n) =>
    !Number.isFinite(n)
      ? 'Bilinmiyor'
      : n >= 1073741824
        ? (n / 1073741824).toFixed(2) + ' GB'
        : n >= 1048576
          ? (n / 1048576).toFixed(1) + ' MB'
          : (n / 1024).toFixed(1) + ' KB';
  const time = (n) =>
    Number.isFinite(n)
      ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0')
      : '—';
  function localDate(seconds) {
    if (!seconds) return '';
    const d = new Date(seconds * 1000);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  async function call(name, data = {}) {
    const r = await window.akis.command(name, data);
    if (r?.error) throw Error(r.error);
    return r?.value;
  }
  const openSettings = () => {
    $('download-settings').open = true;
    $('download-settings').scrollIntoView({ block: 'start', behavior: 'smooth' });
    $('dl-start').focus();
  };
  async function disableSchedule() {
    await call('downloadsConfig', { schedule_enabled: false });
    $('dl-scheduled').checked = false;
    $('dl-start').disabled = true;
    $('downloads-feedback').textContent =
      'Zamanlama kapatıldı. Yeni indirmeler hemen başlayacak.';
  }
  const report = (e) =>
    window.downloadPresentation.renderIssue($('downloads-feedback'), e, {
      disableSchedule,
      settings: openSettings,
    });
  const setText = (node, value) => {
    if (node.textContent !== value) node.textContent = value;
  };
  function button(text, title, fn) {
    const b = el('button', text);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.onclick = () => Promise.resolve().then(fn).catch(report);
    return b;
  }
  function input(label, type, value, min, max) {
    const wrap = el('label', label),
      control = el('input');
    control.type = type;
    control.value = value;
    if (min !== undefined) control.min = min;
    if (max !== undefined) control.max = max;
    control.setAttribute('aria-label', label);
    wrap.append(control);
    return { wrap, control };
  }
  async function action(job, op) {
    await call('downloadAction', { id: job.id, action: op });
    $('downloads-feedback').textContent =
      op === 'remove' ? 'Kayıt listeden kaldırıldı; dosya diskte korundu.' : '';
  }
  function create(job) {
    const card = el('article', undefined, 'download-job');
    card.dataset.id = job.id;
    card.tabIndex = 0;
    const head = el('div', undefined, 'download-job-head'),
      name = el('div'),
      title = el('button', undefined, 'download-file'),
      fileIcon = el('span', job.audio ? '♪' : '↓', 'download-file-icon'),
      host = el('small'),
      actions = el('div', undefined, 'download-job-actions');
    name.append(title, host);
    head.append(fileIcon, name, actions);
    async function showDetails() {
      const j = await call('downloadDetails', { id: job.id });
      $('download-details-text').textContent = [
        j.title,
        j.folder,
        labels[j.status] || j.status,
        j.error,
        j.diagnostic,
        '',
        ...(j.log || []),
      ].join('\n');
      if (!$('download-details-dialog').open) $('download-details-dialog').showModal();
    }
    const finish = button('■', 'Kaydı bitir ve kaydet', () => action(entry.job, 'finish')),
      pause = button('Ⅱ', 'Duraklat', () => action(entry.job, 'pause')),
      resume = button('▶', 'Devam et / tekrar dene', () => action(entry.job, 'resume')),
      cancel = button('×', 'İptal et', () => action(entry.job, 'cancel')),
      open = button('▷', 'Varsayılan uygulamada aç', () =>
        call('downloadOpen', { id: job.id }),
      ),
      folder = button('▱', 'Klasörde göster', () => call('downloadFolder', { id: job.id })),
      remove = button('×', 'Listeden kaldır; dosyayı koru', () => action(entry.job, 'remove')),
      detail = button('⋯', 'İndirme ayrıntıları', showDetails);
    title.type = 'button';
    title.onclick = () =>
      entry.job.status === 'complete'
        ? call('downloadOpen', { id: job.id }).catch(report)
        : showDetails().catch(report);
    const more = el('details', undefined, 'download-more'),
      moreLabel = el('summary', '⋮'),
      menu = el('div', undefined, 'download-more-menu');
    moreLabel.setAttribute('aria-label', 'İndirme seçenekleri');
    more.onkeydown = (event) => {
      if (event.key === 'Escape') {
        more.open = false;
        moreLabel.focus();
      }
    };
    more.ontoggle = () => {
      if (more.open)
        document.querySelectorAll('.download-more[open]').forEach((other) => {
          if (other !== more) other.open = false;
        });
    };
    menu.append(
      finish,
      cancel,
      detail,
      button('Ayarlar', 'İndirme ayarlarını göster', () => {
        settings.open = true;
        more.open = false;
      }),
    );
    more.append(moreLabel, menu);
    actions.append(pause, resume, folder, remove, more);
    const progress = el('progress');
    progress.max = 100;
    const info = el('div', undefined, 'download-job-info'),
      left = el('span'),
      right = el('span');
    info.append(left, right);
    const error = el('div', undefined, 'download-job-error download-help'),
      diagnostics = el('div', undefined, 'download-diagnostics'),
      settings = el('details', undefined, 'download-job-settings'),
      summary = el('summary', 'Ayarlar ve bağlantı'),
      form = el('form');
    const connections = input('Bağlantı', 'number', job.connections, 1, 16),
      rate = input('KB/sn · 0 sınırsız', 'number', job.rate_kib, 0, 1000000),
      start = input('Başlangıç zamanı', 'datetime-local', localDate(job.start_at)),
      containerWrap = el('label', 'Biçim'),
      container = el('select');
    for (const key of ['mkv', 'mp4']) {
      const option = el('option', key.toUpperCase());
      option.value = key;
      container.append(option);
    }
    container.value = job.container;
    containerWrap.append(container);
    const apply = el('button', 'Uygula');
    apply.type = 'submit';
    form.append(connections.wrap, rate.wrap, containerWrap, start.wrap, apply);
    form.onsubmit = (e) => {
      e.preventDefault();
      const startAt = start.control.value ? new Date(start.control.value).getTime() / 1000 : 0;
      if (
        start.control.value &&
        window.downloadPresentation.schedule({
          schedule_enabled: true,
          schedule_start: startAt,
        }).blocked
      ) {
        report(Error('Başlangıç için gelecekte bir saat seç veya zamanlamayı kapat.'));
        return;
      }
      call('downloadSettings', {
        id: job.id,
        options: {
          connections: Number(connections.control.value),
          rate: Number(rate.control.value),
          container: container.value,
          schedule_enabled: !!start.control.value,
          schedule_start: start.control.value
            ? new Date(start.control.value).getTime() / 1000
            : 0,
        },
      })
        .then(() => ($('downloads-feedback').textContent = 'İndirme ayarları güncellendi.'))
        .catch(report);
    };
    settings.append(
      summary,
      diagnostics,
      el('p', 'Ayarları değiştirmek için duraklat. Kalite ve parçalar korunur.'),
      form,
    );
    let renewForm = null;
    if (job.kind === 'direct') {
      renewForm = el('form');
      const url = el('input');
      url.type = 'url';
      url.placeholder = 'Yeni medya bağlantısı';
      url.setAttribute('aria-label', 'Yeni medya bağlantısı');
      url.className = 'renew';
      url.required = true;
      const renew = el('button', 'Yenile');
      renew.type = 'submit';
      renewForm.append(url, renew);
      renewForm.onsubmit = (e) => {
        e.preventDefault();
        renew.disabled = true;
        call('downloadRenew', { id: job.id, url: url.value })
          .then((r) => {
            $('downloads-feedback').textContent = r.message;
            url.value = '';
          })
          .catch(report)
          .finally(() => (renew.disabled = false));
      };
      settings.append(renewForm);
    }
    async function recaptureJob() {
      const result = await call('downloadRecapture', { id: job.id });
      $('downloads-feedback').textContent = result.message;
    }
    const recapture = button(
      'Tarayıcıdan yeniden yakala',
      'Yayın bağlantısını tarayıcıdan yenile',
      recaptureJob,
    );
    settings.append(recapture);
    card.append(head, progress, info, error, settings);
    card.onclick = (e) => {
      selected = job.id;
      for (const entry of cards.values())
        entry.card.classList.toggle('selected', entry.job.id === selected);
      if (e.target === card || e.target === progress) card.focus();
      if (
        entry.job.status === 'error' &&
        !e.target.closest('button,input,select,summary,form,details')
      )
        showDetails().catch(report);
    };
    card.ondblclick = (e) => {
      if (
        entry.job.status === 'complete' &&
        !e.target.closest('button,input,select,summary,form')
      )
        call('downloadOpen', { id: job.id }).catch(report);
    };
    const entry = {
      renewForm,
      recapture,
      recaptureJob,
      card,
      job,
      title,
      host,
      progress,
      left,
      right,
      error,
      diagnostics,
      pause,
      resume,
      cancel,
      finish,
      open,
      folder,
      remove,
      settings,
      form,
      connections,
      rate,
      container,
      start,
    };
    return entry;
  }
  function jobs() {
    const videoMode = state?.downloadMode !== 'image';
    const list = $('download-list'),
      all = state?.downloads?.jobs || [],
      query = $('downloads-search').value.toLocaleLowerCase('tr'),
      filter = $('downloads-filter').value,
      visible = [...all]
        .reverse()
        .filter(
          (j) =>
            (j.title + ' ' + j.filename + ' ' + j.host)
              .toLocaleLowerCase('tr')
              .includes(query) &&
            (filter === 'all' ||
              (filter === 'active'
                ? ['active', 'merging'].includes(j.status)
                : j.status === filter)),
        )
        .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    const ids = new Set(visible.map((j) => j.id));
    for (const [id, entry] of cards)
      if (!ids.has(id)) {
        entry.card.remove();
        cards.delete(id);
      }
    list.querySelector('.download-empty')?.remove();
    const groups = new Map();
    for (const job of visible) {
      let entry = cards.get(job.id);
      if (!entry) {
        entry = create(job);
        cards.set(job.id, entry);
      }
      const day = window.downloadPresentation.day(job.created_at);
      let group = days.get(day.key);
      if (!group) {
        const section = el('section', undefined, 'download-day'),
          heading = el('h2', day.label),
          body = el('div');
        section.append(heading, body);
        group = { section, heading, body };
        days.set(day.key, group);
      }
      setText(group.heading, day.label);
      if (!groups.has(day.key)) groups.set(day.key, { ...group, count: 0 });
      const target = groups.get(day.key);
      if (target.body.children[target.count] !== entry.card)
        target.body.insertBefore(entry.card, target.body.children[target.count] || null);
      target.count++;
      entry.job = job;
      setText(entry.title, job.status === 'complete' ? job.filename : job.title);
      entry.title.title = job.title + '\n' + job.filename;
      setText(entry.host, job.host + (job.source === 'browser' ? ' · Tarayıcı' : ''));
      entry.card.dataset.status = job.status;
      entry.card.classList.toggle('selected', selected === job.id);
      if (job.total || job.status !== 'active')
        entry.progress.value = Math.max(0, Math.min(100, job.percent || 0));
      else entry.progress.removeAttribute('value');
      const scheduled = job.status === 'queued' && job.start_at > Date.now() / 1000;
      entry.left.textContent =
        (scheduled
          ? 'Planlandı · ' + new Date(job.start_at * 1000).toLocaleString('tr-TR')
          : job.live && job.status === 'active'
            ? '● Canlı kayıt'
            : labels[job.status] || job.status) +
        ' · ' +
        bytes(job.downloaded) +
        ' / ' +
        bytes(job.total);
      entry.right.textContent =
        (job.speed ? bytes(job.speed) + '/sn' : '—') +
        (job.live
          ? ' · Kaydedilen ' + time(job.recorded_seconds)
          : ' · Kalan ' + time(job.eta));
      if (job.status === 'complete') {
        entry.left.textContent = bytes(job.total || job.downloaded);
        entry.right.textContent = 'Tamamlandı';
      }
      entry.progress.hidden = ['complete', 'cancelled', 'error'].includes(job.status);
      // Do not recreate buttons on every progress update while a recovery action is pending.
      const errorKey = JSON.stringify([job.error, job.status, job.nativeRenewable, job.kind, videoMode]);
      if (entry.errorKey !== errorKey) {
        entry.errorKey = errorKey;
        window.downloadPresentation.renderIssue(entry.error, job.error, {
          retry:
            ['error', 'paused', 'cancelled'].includes(job.status) &&
            !['access', 'identity', 'expired', 'capture'].includes(
              window.downloadPresentation.issue(job.error).kind,
            )
              ? () => action(entry.job, 'resume')
              : undefined,
          recapture:
            videoMode && job.nativeRenewable && ['paused', 'error', 'cancelled'].includes(job.status)
              ? entry.recaptureJob
              : undefined,
          renew:
            videoMode && job.kind === 'direct'
              ? () => {
                  entry.settings.open = true;
                  entry.renewForm.querySelector('input').focus();
                }
              : undefined,
          settings: openSettings,
        });
      }
      entry.diagnostics.textContent = [
        job.diagnostic,
        job.active_connections
          ? job.active_connections + ' etkin bağlantı / ' + job.connections + ' hedef'
          : job.connections + ' bağlantı hedefi',
        job.rate_kib ? job.rate_kib + ' KB/sn sınır' : 'Hız sınırı yok',
        job.recovery_attempts ? 'Otomatik kurtarma: ' + job.recovery_attempts : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const running = ['active', 'merging', 'pausing', 'cancelling'].includes(job.status);
      entry.finish.hidden = !job.live;
      entry.finish.disabled =
        job.live_finish ||
        ['complete', 'merging', 'pausing', 'cancelling'].includes(job.status);
      entry.pause.disabled = !['active', 'queued', 'merging'].includes(job.status);
      entry.resume.disabled = !['paused', 'error', 'cancelled'].includes(job.status);
      entry.cancel.disabled = ['complete', 'cancelled', 'cancelling'].includes(job.status);
      entry.open.disabled = job.status !== 'complete';
      entry.folder.hidden = job.status !== 'complete';
      entry.remove.disabled = running;
      for (const control of [
        entry.finish,
        entry.pause,
        entry.resume,
        entry.cancel,
        entry.open,
        entry.remove,
      ])
        control.hidden = control.disabled || (control === entry.finish && !job.live);
      entry.recapture.hidden = !videoMode || !job.nativeRenewable;
      entry.recapture.disabled = !['paused', 'error', 'cancelled'].includes(job.status);
      for (const control of entry.form.elements)
        control.disabled = running || job.status === 'complete';
      if (entry.renewForm) {
        entry.renewForm.hidden = !videoMode;
        for (const control of entry.renewForm.elements)
          control.disabled = !['paused', 'error', 'cancelled'].includes(job.status);
      }
      if (!entry.settings.open) {
        entry.connections.control.value = job.connections;
        entry.rate.control.value = job.rate_kib;
        entry.container.value = job.container;
        entry.start.control.value =
          job.start_at > Date.now() / 1000 ? localDate(job.start_at) : '';
      }
    }
    for (const [key, group] of days)
      if (!groups.has(key)) {
        group.section.remove();
        days.delete(key);
      }
    let groupIndex = 0;
    for (const group of groups.values()) {
      if (list.children[groupIndex] !== group.section)
        list.insertBefore(group.section, list.children[groupIndex] || null);
      groupIndex++;
    }
    if (!visible.length)
      list.append(
        el(
          'p',
          all.length
            ? 'Aramanla eşleşen indirme yok.'
            : 'İndirmelerin burada görünecek. Bir videoda kaliteyi seçip indir.',
          'download-empty',
        ),
      );
  }
  function render(next) {
    state = next;
    const data = state.downloads || {};
    $('downloads-page').classList.toggle('hidden', state.internal !== 'downloads');
    if (state.internal !== 'downloads') return;
    if (
      data.settings?.folder &&
      !dirty &&
      settingsRevision !== JSON.stringify(data.settings)
    ) {
      settingsRevision = JSON.stringify(data.settings);
      const s = data.settings;
      $('dl-folder').value = s.folder;
      $('dl-connections').value = s.connections;
      $('dl-parallel').value = s.parallel;
      $('dl-rate').value = s.rate;
      $('dl-container').value = s.container;
      $('dl-scheduled').checked = !!s.schedule_enabled;
      $('dl-start').value = localDate(s.schedule_start);
      $('dl-start').disabled = !s.schedule_enabled;
      $('dl-share').checked = !!s.auto_tablet;
    }
    $('downloads-power').textContent = data.power?.enabled
      ? 'Bilgisayarı kapatmayı iptal et'
      : 'Kuyruk bitince bilgisayarı kapat';
    $('downloads-power-state').textContent =
      data.power?.seconds !== null && data.power?.seconds !== undefined
        ? 'Bilgisayar ' + data.power.seconds + ' saniye sonra kapanacak.'
        : data.power?.enabled
          ? 'Kuyruk tamamlanınca 60 saniyelik geri sayım başlayacak.'
          : data.power?.error || '';
    const timing = window.downloadPresentation.schedule(data.settings);
    $('download-settings').querySelector('summary').textContent =
      'İndirme ayarları · ' + timing.text;
    $('download-settings').classList.toggle('schedule-invalid', timing.blocked);
    if (timing.blocked && !$('downloads-feedback').textContent) report(Error(timing.text));
    jobs();
  }
  $('downloads-refresh').onclick = () => call('downloadsState').catch(report);
  $('downloads-reports').onclick = () => call('downloadsReports').catch(report);
  $('downloads-search').oninput = jobs;
  $('downloads-filter').onchange = jobs;
  $('downloads-pause-all').onclick = () =>
    call('downloadsBulkAction', {
      action: 'pause',
      ids: (state?.downloads?.jobs || [])
        .filter((j) => ['active', 'queued', 'merging'].includes(j.status))
        .map((j) => j.id),
    }).catch(report);
  $('downloads-resume-all').onclick = () =>
    call('downloadsBulkAction', {
      action: 'resume',
      ids: (state?.downloads?.jobs || [])
        .filter((j) => ['paused', 'error', 'cancelled'].includes(j.status))
        .map((j) => j.id),
    }).catch(report);
  $('downloads-settings-form').oninput = () => (dirty = true);
  $('dl-scheduled').onchange = () => {
    $('dl-start').disabled = !$('dl-scheduled').checked;
    dirty = true;
  };
  $('downloads-settings-form').onsubmit = (e) => {
    e.preventDefault();
    const options = {
      folder: $('dl-folder').value,
      connections: Number($('dl-connections').value),
      parallel: Number($('dl-parallel').value),
      rate: Number($('dl-rate').value),
      container: $('dl-container').value,
      schedule_enabled: $('dl-scheduled').checked,
      schedule_start: $('dl-start').value ? new Date($('dl-start').value).getTime() / 1000 : 0,
      auto_tablet: $('dl-share').checked,
    };
    if (window.downloadPresentation.schedule(options).blocked) {
      report(Error('Gelecekte bir başlangıç saati seç veya zamanlamayı kapat.'));
      return;
    }
    call('downloadsConfig', options)
      .then(() => {
        dirty = false;
        settingsRevision = '';
        call('state').then(render);
        $('downloads-feedback').textContent =
          'Ayarlar kaydedildi. İki arayüz de bu ayarları kullanacak.';
      })
      .catch(report);
  };
  $('dl-pick-folder').onclick = () =>
    call('downloadsPickFolder')
      .then((settings) => {
        if (settings) {
          $('dl-folder').value = settings.folder;
          dirty = true;
        }
      })
      .catch(report);
  for (const [id, action] of [
    ['dl-engine-update', 'update'],
    ['dl-engine-reset', 'reset'],
  ])
    $(id).onclick = async () => {
      const b = $(id);
      b.disabled = true;
      try {
        $('downloads-feedback').textContent = 'Video motoru hazırlanıyor…';
        const result = await call('downloadsEngine', { action });
        $('downloads-feedback').textContent = result.message;
      } catch (e) {
        report(e);
      } finally {
        b.disabled = false;
      }
    };
  $('downloads-power').onclick = () =>
    call('downloadsPower', { enabled: !state?.downloads?.power?.enabled }).catch(report);
  $('download-details-close').onclick = () => $('download-details-dialog').close();
  document.addEventListener('keydown', (e) => {
    if (
      e.key === 'Delete' &&
      state?.internal === 'downloads' &&
      selected &&
      !e.target.closest('input,textarea,select,button,form')
    ) {
      const job = state.downloads.jobs.find((j) => j.id === selected);
      if (job && !['active', 'merging', 'pausing', 'cancelling'].includes(job.status)) {
        e.preventDefault();
        action(job, 'remove').catch(report);
      }
    }
  });
  window.downloadsUI = {
    render,
    started: (result) => {
      clearTimeout(toastTimer);
      $('download-toast').classList.remove('hidden');
      $('download-toast-label').textContent = result.message || 'İndirme başladı.';
      toastTimer = setTimeout(() => $('download-toast').classList.add('hidden'), 6000);
    },
  };
  $('download-toast-open').onclick = () => {
    $('download-toast').classList.add('hidden');
    call('downloadsOpen').catch(report);
  };
})();
