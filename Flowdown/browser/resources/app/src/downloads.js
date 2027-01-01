'use strict';
const { dialog, shell } = require('electron'),
  fs = require('node:fs/promises');
exports.createDownloads = (ctx) => {
  let current = { jobs: [], settings: {}, power: {} },
    polling = null,
    timer,
    stopped = false,
    renewal = null;
  async function refresh() {
    if (polling) return polling;
    polling = ctx
      .worker({ op: 'downloads-state' })
      .then((result) => {
        current = result;
        if (
          renewal &&
          !current.jobs.some(
            (j) => j.id === renewal.id && ['paused', 'error', 'cancelled'].includes(j.status),
          )
        )
          renewal = null;
        if (!stopped) ctx.update();
        return result;
      })
      .finally(() => (polling = null));
    return polling;
  }
  const call = async (op, data = {}) => {
    const result = await ctx.worker({ op: 'downloads-' + op, data });
    if (!stopped) await refresh();
    return result;
  };
  async function command(name, data) {
    switch (name) {
      case 'downloadsState':
        return refresh();
      case 'downloadsReports': {
        const folder = require('node:path').join(ctx.root, 'Hata-Raporlari');
        await fs.mkdir(folder, { recursive: true });
        const error = await shell.openPath(folder);
        if (error) throw Error(error);
        return;
      }
      case 'downloadsConfig':
        return call('settings', data);
      case 'downloadAction':
        return call('action', { id: String(data.id), action: data.action });
      case 'downloadsBulkAction':
        return call('bulk-action', { ids: data.ids, action: data.action });
      case 'downloadSettings':
        return call('job-settings', { id: String(data.id), options: data.options });
      case 'downloadDetails':
        return (await ctx.worker({ op: 'downloads-job', data: { id: String(data.id) } })).job;
      case 'downloadRecapture': {
        await refresh();
        const job = current.jobs.find((j) => j.id === data.id);
        if (!job?.nativeRenewable || !['paused', 'error', 'cancelled'].includes(job.status))
          throw Error('Önce sonlu yayın indirmesini duraklat.');
        renewal = { id: job.id, title: job.title, restart: job.extractorRenewable === true };
        ctx.update();
        return {
          message:
            'Video sayfasına geç, videoyu oynatıp Bu medyayı yakala ile seç. Kalite listesinden bu indirmeyi yenileyebilirsin.',
        };
      }
      case 'downloadRecaptureCancel':
        renewal = null;
        ctx.update();
        return;
      case 'downloadRenew':
        return call('renew', { id: String(data.id), url: data.url });
      case 'downloadsPickFolder': {
        const result = await dialog.showOpenDialog(ctx.getWin(), {
          title: 'İndirme klasörü',
          defaultPath: current.settings.folder,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled) return null;
        return (await call('settings', { folder: result.filePaths[0] })).settings;
      }
      case 'downloadsPower': {
        if (data.enabled === true) {
          const answer = await dialog.showMessageBox(ctx.getWin(), {
            type: 'warning',
            title: 'Kuyruk bitince bilgisayarı kapat',
            message:
              'İndirmeler tamamlanınca bilgisayar 60 saniyelik geri sayımdan sonra kapatılsın mı? Geri sayımı İndirmeler sayfasından iptal edebilirsin.',
            buttons: ['Vazgeç', 'Etkinleştir'],
            defaultId: 0,
            cancelId: 0,
          });
          if (answer.response !== 1) return;
        }
        return call('power', { enabled: data.enabled === true });
      }
      case 'downloadsEngine':
        return call('engine', { action: data.action });
      case 'downloadOpen':
      case 'downloadFolder': {
        const job = (await ctx.worker({ op: 'downloads-job', data: { id: String(data.id) } }))
          .job;
        if (name === 'downloadOpen') {
          if (job.status !== 'complete' || !job.path) throw Error('Dosya henüz tamamlanmadı.');
          if (!(await fs.stat(job.path)).isFile())
            throw Error('Dosya taşınmış veya silinmiş.');
          const error = await shell.openPath(job.path);
          if (error) throw Error(error);
        } else if (job.path) {
          try {
            if ((await fs.stat(job.path)).isFile()) {
              shell.showItemInFolder(job.path);
              return;
            }
          } catch {}
          const error = await shell.openPath(job.folder);
          if (error) throw Error(error);
        } else {
          const error = await shell.openPath(job.folder);
          if (error) throw Error(error);
        }
        return;
      }
    }
  }
  return {
    clearHistory: (span) =>
      call('clear-history', { since: span.since / 1000, until: span.until / 1000 }),
    command,
    refresh,
    clearRenewal() {
      renewal = null;
      ctx.update();
    },
    info: (full) => ({
      jobs: full ? current.jobs : [],
      renewal,
      settings: current.settings,
      power: current.power,
      maintenance: current.maintenance,
      active: current.jobs.filter((j) =>
        ['active', 'queued', 'merging', 'pausing'].includes(j.status),
      ).length,
      total: current.jobs.length,
    }),
    start: () => {
      refresh().catch(() => {});
      timer = setInterval(() => refresh().catch(() => {}), 1200);
      timer.unref();
    },
    close: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
};
