'use strict';
(() => {
  const el = (id) => document.getElementById('capture-trace-' + id);
  let pending = false,
    latest = {};
  function render(state) {
    if (state.debug !== true) return;
    // Keep only the controls' booleans/counters, not the browser's page or media data.
    const trace = state.captureTrace || {};
    latest = { debug: true, captureTrace: trace, home: !!state.home, internal: !!state.internal };
    const running = trace.state === 'recording',
      ready = trace.state === 'ready';
    const locked = pending || trace.saving;
    el('start').disabled = locked || running || latest.home || latest.internal;
    el('stop').disabled = locked || !running;
    el('export').disabled = locked || !(running || trace.canExport);
    el('discard').disabled = locked || !(running || ready);
    el('export').textContent = running ? 'Durdur ve kaydet' : 'JSON kaydet';
    const seconds = Math.floor((trace.elapsedMs || 0) / 1000);
    const time = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    el('status').textContent = running
      ? (trace.currentTab ? 'Bu sekmede kayıt sürüyor · ' : 'Diğer sekmede kayıt sürüyor · ') +
        time
      : ready
        ? 'Rapor hazır · ' + time + ' · ' + trace.samples + ' örnek'
        : 'Tanı kaydı kapalı.';
  }
  for (const [button, command] of [
    ['start', 'captureTraceStart'],
    ['stop', 'captureTraceStop'],
    ['export', 'captureTraceExport'],
    ['discard', 'captureTraceDiscard'],
  ])
    el(button).onclick = async () => {
      pending = true;
      render(latest);
      el('feedback').textContent = '';
      try {
        const result = await window.akis.command(command, {});
        if (result.error) throw Error(result.error);
        if (button === 'export')
          el('feedback').textContent = result.value?.saved
            ? 'Tanı raporu kaydedildi. JSON dosyasını paylaşabilirsin.'
            : 'Kaydetme iptal edildi; rapor bellekte duruyor.';
        const state = await window.akis.command('state', {});
        if (state.value) render(state.value);
      } catch (error) {
        el('feedback').textContent = error.message;
      } finally {
        pending = false;
        render(latest);
      }
    };
  window.captureTraceUI = { render };
})();
