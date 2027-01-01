"""Optional queue workflows, kept outside the compact main layout."""

import pathlib
import threading
import time
import shutil
from PySide6.QtCore import QDateTime, QTimer
from PySide6.QtWidgets import (
    QVBoxLayout,
    QLabel,
    QPushButton,
    QTextEdit,
    QLineEdit,
    QCheckBox,
    QDateTimeEdit,
    QMessageBox,
    QDialogButtonBox,
)
import core
import auth
import features

from window_ui import AppWindow


class FeaturesUI:
    def setup_features(self):
        self.bulk_busy = False
        self.bulk_cancel = None
        self.power_ids = set()
        self.power_dialog = None
        self.power_deadline = 0
        self.auto_published = set()
        self.auto_started = False
        self.renewing = set()
        self.schedule_check = QCheckBox("Yeni indirmeleri belirtilen saatte başlat")
        scheduled = float(self.prefs.get("schedule_start", 0))
        self.schedule_check.setChecked(
            bool(self.prefs.get("schedule_enabled")) and scheduled > time.time()
        )
        self.schedule_time = QDateTimeEdit(
            QDateTime.fromSecsSinceEpoch(int(scheduled))
            if scheduled > time.time()
            else QDateTime.currentDateTime().addSecs(3600)
        )
        self.schedule_time.setDisplayFormat("dd.MM.yyyy HH:mm")
        self.schedule_time.setCalendarPopup(True)
        self.schedule_time.setEnabled(self.schedule_check.isChecked())
        self.schedule_check.toggled.connect(self.schedule_time.setEnabled)
        self.auto_tablet = QCheckBox("Yeni indirmeler bitince CloseShare listesine ekle")
        self.auto_tablet.setChecked(bool(self.prefs.get("auto_tablet", False)))
        self.auto_tablet.toggled.connect(self.enable_auto_tablet)
        self.power_check = QCheckBox("Bu kuyruk tamamlanınca bilgisayarı kapat")
        self.power_check.toggled.connect(self.arm_power)
        layout = self.settings_body_layout
        index = 3
        heading = QLabel("Zamanlama ve paylaşım")
        heading.setObjectName("sectionTitle")
        layout.insertWidget(index, heading)
        index += 1
        for widget in [self.schedule_check, self.schedule_time, self.auto_tablet, self.power_check]:
            layout.insertWidget(index, widget)
            index += 1
        hint = QLabel(
            "Zamanlanan indirmeler arka planda başlar. Diğer cihazda CloseShare ile\nlisteyi yenileyip almak istediğin dosyaları seç. Otomatik kapanma dosya alımını beklemez."
        )
        hint.setWordWrap(True)
        hint.setObjectName("muted")
        layout.insertWidget(index, hint)
        self.disk_info = QLabel("Disk alanı hesaplanıyor…")
        self.disk_info.setObjectName("muted")
        layout.insertWidget(2, self.disk_info)
        self.disk_busy = False
        self.disk_checked = 0
        self.settings.resize(670, 650)

    def start_time(self):
        if not self.schedule_check.isChecked():
            return 0
        stamp = self.schedule_time.dateTime().toSecsSinceEpoch()
        if stamp <= time.time():
            raise ValueError("Başlangıç için gelecekte bir saat seç veya zamanlamayı kapat.")
        return stamp

    def enable_auto_tablet(self, enabled):
        if not enabled:
            return
        try:
            self.transfer.start()
            self.auto_started = True
            self.open_transfer()
        except (ValueError, OSError) as e:
            self.auto_tablet.setChecked(False)
            self.notice.setText(str(e))

    def bulk_dialog(self):
        if self.bulk_busy:
            self.bulk_cancel.set()
            self.notice.setText("Çoklu işlem iptal ediliyor…")
            return
        dialog = AppWindow(self)
        dialog.setWindowTitle("Çoklu link ekle")
        dialog.resize(640, 460)
        layout = QVBoxLayout(dialog)
        label = QLabel(
            "Her satıra bir link yaz. En iyi kalite seçilip kuyruğa eklenir.\nKlasör, hız, dosya aktarımı ve zamanlama mevcut ayarları kullanır."
        )
        label.setWordWrap(True)
        layout.addWidget(label)
        editor = QTextEdit()
        editor.setPlaceholderText("https://…\nhttps://…")
        layout.addWidget(editor)
        error = QLabel()
        error.setWordWrap(True)
        layout.addWidget(error)
        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel
        )
        buttons.button(QDialogButtonBox.StandardButton.Ok).setText("Kuyruğa ekle")
        buttons.accepted.connect(lambda: self.submit_bulk(dialog, editor, error))
        buttons.rejected.connect(dialog.reject)
        layout.addWidget(buttons)
        dialog.show()

    def submit_bulk(self, dialog, editor, error):
        try:
            urls = features.links(editor.toPlainText())
            stamp = self.start_time()
        except ValueError as e:
            error.setText(str(e))
            return
        dialog.accept()
        self.start_bulk(urls, stamp)

    def start_bulk(self, urls, stamp=0):
        if self.bulk_busy or self.updating:
            return
        self.bulk_busy = True
        self.bulk_cancel = threading.Event()
        event = self.bulk_cancel
        folder = self.destination.text()
        connections = self.connections.value()
        rate = self.rate.value()
        container = self.container.currentData()
        auto = self.auto_tablet.isChecked()
        self.bulk_button.setText("Çoklu işlemi iptal et")
        self.notice.setText(f"{len(urls)} bağlantı inceleniyor…")

        def run():
            results = []
            for index, url in enumerate(urls, 1):
                if event.is_set() or self.shutting_down:
                    break
                try:
                    metadata = core.analyze(url, "auto", event)
                    if event.is_set():
                        break
                    choice = metadata["choices"][0] if metadata["kind"] == "video" else {}
                    id = self.manager.add(
                        metadata,
                        choice,
                        folder,
                        connections,
                        rate,
                        container,
                        start_at=stamp,
                        auto_share=auto,
                    )
                    results.append((id, ""))
                except Exception as e:
                    message = core.friendly_error(e)
                    message = __import__("re").sub(r"https?://[^\s]+", "[link]", message)
                    results.append(("", f"{index}. bağlantı: " + message[:200]))
            return results

        def done(results):
            self.bulk_busy = False
            self.bulk_button.setEnabled(True)
            self.bulk_button.setText("Çoklu link ekle")
            if self.shutting_down:
                return
            ids = [id for id, error in results if id]
            errors = [error for id, error in results if error]
            if self.power_check.isChecked():
                self.power_ids.update(ids)
            self.notice.setText(
                f"{len(ids)} bağlantı kuyruğa eklendi."
                + (f" {len(errors)} bağlantı eklenemedi." if errors else "")
            )
            self.refresh()
            if errors:
                QMessageBox.warning(self, "Çoklu link sonucu", "\n".join(errors))

        self.dispatch(run, done, lambda error: done([("", error)]))

    def renew_dialog(self, job=None):
        if not isinstance(job, dict):
            job = self.chosen()
        if not job or job["id"] in self.renewing:
            return
        if job["status"] not in ("paused", "error", "cancelled") or job.get("live"):
            return
        if job["kind"] != "direct":
            if (
                job.get("native_manifest")
                or job.get("extractor_plan")
                or job.get("native_protocol")
            ):
                QMessageBox.information(
                    self,
                    "Tarayıcıdan bağlantıyı yenile",
                    "Bu indirmede bağlantı, seçilen oynatıcı ve ses/video parçalarıyla birlikte yenilenir. "
                    "Tarayıcıda İndirilenler’i (Ctrl+J) aç, bu kaydın Tarayıcıdan yeniden yakala "
                    "seçeneğini kullan ve aynı videoyu oynatıp yeniden seç.",
                )
                self.open_browser()
            else:
                try:
                    self.manager.action(job["id"], "resume")
                    self.notice.setText(
                        "Video sayfası yeniden çözümlenerek indirme tekrar deneniyor."
                    )
                    self.refresh()
                except Exception as error:
                    QMessageBox.warning(self, "Bağlantı yenilenemedi", str(error))
            return
        dialog = AppWindow(self)
        dialog.setWindowTitle("Medya bağlantısını yenile")
        dialog.resize(640, 220)
        layout = QVBoxLayout(dialog)
        label = QLabel(
            "Videoyu tarayıcıda yeniden açıp yeni medya linkini gönder veya yapıştır.\nKaynağın aynı olduğu doğrulanırsa eski parçalarla devam edebilirsin."
        )
        label.setWordWrap(True)
        layout.addWidget(label)
        editor = QLineEdit()
        editor.setObjectName("renew-source-url")
        editor.setText(job.get("url", ""))
        editor.setCursorPosition(0)
        editor.setPlaceholderText("Yeni doğrudan medya bağlantısı")
        layout.addWidget(editor)
        use = QPushButton("Ana ekrandaki bağlantıyı kullan")
        use.clicked.connect(lambda: editor.setText(self.url.text()))
        layout.addWidget(use)
        error = QLabel()
        error.setWordWrap(True)
        layout.addWidget(error)
        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel
        )
        buttons.button(QDialogButtonBox.StandardButton.Ok).setText("Doğrula ve yenile")
        buttons.accepted.connect(lambda: self.submit_renew(dialog, editor, error, job))
        buttons.rejected.connect(dialog.reject)
        layout.addWidget(buttons)
        dialog.show()

    def submit_renew(self, dialog, editor, error, job):
        try:
            url = core.valid_url(editor.text())
        except ValueError as e:
            error.setText(str(e))
            return
        dialog.accept()
        self.renew_source(job, url)

    def renew_source(self, job, url):
        id = job["id"]
        self.renewing.add(id)
        self.notice.setText("Yeni medya bağlantısı doğrulanıyor…")
        use_browser = url == self.media_url
        referer = self.media_referer if use_browser else job["referer"]
        agent = self.media_agent if use_browser else job["user_agent"]
        session = self.current_auth_id if use_browser else job["auth_id"]

        def run():
            with auth.cookie_file(self.folder, session, url) as (cookies, ua):
                meta = core.analyze(
                    url, "direct", cookie_path=cookies, user_agent=ua or agent, referer=referer
                )
            self.manager.replace_url(id, meta, job["url"], session)

        def finish(message):
            self.renewing.discard(id)
            if not self.shutting_down:
                self.notice.setText(message)
                self.refresh()

        self.dispatch(
            run,
            lambda _: finish("Bağlantı yenilendi. Devam / tekrar dene düğmesine bas."),
            lambda e: finish("Yenileme yapılamadı: " + e[:350]),
        )

    def arm_power(self, enabled):
        if getattr(self.manager, "remote", False):
            try:
                self.manager.call("power", {"enabled": bool(enabled), "require_ui": True})
            except Exception as error:
                self.notice.setText(str(error))
                self.power_check.blockSignals(True)
                self.power_check.setChecked(False)
                self.power_check.blockSignals(False)
            return
        self.power_ids = (
            {
                j["id"]
                for j in self.manager.snapshot()
                if j["status"] not in ("complete", "cancelled")
            }
            if enabled
            else set()
        )
        if enabled and not self.power_ids:
            self.notice.setText("Önce kuyruğa indirme ekle.")
            self.power_check.setChecked(False)
        if not enabled and self.power_dialog:
            self.power_dialog.reject()

    def update_disk_info(self):
        if self.disk_busy or time.monotonic() - self.disk_checked < 10:
            return
        self.disk_busy = True
        folder = self.destination.text()
        metadata = self.metadata
        choice = self.quality.currentData() or {}
        size = choice.get("size", (metadata or {}).get("size"))

        def run():
            path = pathlib.Path(folder).expanduser()
            while not path.exists() and path != path.parent:
                path = path.parent
            return shutil.disk_usage(path).free

        def done(free):
            self.disk_busy = False
            self.disk_checked = time.monotonic()
            if (
                folder != self.destination.text()
                or metadata is not self.metadata
                or choice != (self.quality.currentData() or {})
            ):
                self.disk_checked = 0
                return
            if not self.shutting_down:
                estimate = (
                    int(size) * (2 if metadata and metadata["kind"] == "video" else 1)
                    if size
                    else None
                )
                if self.language == "en":
                    required = (
                        "Estimated space needed: " + core.human_bytes(estimate)
                        if estimate
                        else "File size unknown"
                    )
                    self.disk_info.setText(
                        "Free space: " + core.human_bytes(free) + " • " + required
                    )
                    return
                self.disk_info.setText(
                    "Boş alan: "
                    + core.human_bytes(free)
                    + " • "
                    + (
                        "Gerekli (tahmini): " + core.human_bytes(estimate)
                        if estimate
                        else "Dosya boyutu henüz bilinmiyor"
                    )
                )

        def fail(error):
            self.disk_busy = False
            self.disk_checked = time.monotonic()
            self.disk_info.setText(
                "Cannot read disk space." if self.language == "en" else "Disk alanı okunamadı."
            )

        self.dispatch(run, done, fail)

    def image_download_running(self):
        library = getattr(self, "image_library", None)
        probe = getattr(library, "browser_download_active", None)
        return bool(probe and probe())

    def shutdown_blocked(self):
        return (
            (getattr(self, "ai_dialog", None) is not None and self.ai_dialog.task is not None)
            or any(d.task is not None for d in getattr(self, "video_dialogs", []))
            or getattr(getattr(self, "image_library", None), "export_worker", None) is not None
            or getattr(getattr(self, "extension_files_window", None), "task", None) is not None
            or self.image_download_running()
            or self.bulk_busy
            or self.analyzing
            or self.updating
            or bool(self.renewing)
            or bool(self.transfer.clients)
        )

    def process_features(self, jobs):
        self.update_disk_info()
        if self.transfer.running:
            self.auto_started = True
        for j in jobs:
            if (
                j["status"] == "complete"
                and j.get("auto_share")
                and not j.get("tablet_delivered")
                and j["id"] not in self.auto_published
            ):
                if not self.transfer.running and self.auto_started:
                    continue
                try:
                    self.transfer.start()
                    self.auto_started = True
                    self.transfer.add(j["path"], id=j["id"])
                    self.auto_published.add(j["id"])
                except (ValueError, OSError) as error:
                    self.notice.setText("CloseShare listesine ekleme bekliyor: " + str(error))
        if not self.transfer.running:
            self.auto_published.clear()
        if getattr(self.manager, "remote", False):
            state = (
                self.manager.last_status
                if getattr(self, "status_includes_busy", False)
                else self.manager.status(cached=True)
            )
            power = state.get("power", {})
            self.power_check.blockSignals(True)
            self.power_check.setChecked(power.get("enabled", False))
            self.power_check.blockSignals(False)
            busy = self.shutdown_blocked()
            if not getattr(self, "status_includes_busy", False):
                self.manager.call("busy", {"busy": busy})
            if power.get("seconds") is not None:
                self.notice.setText(
                    "Kuyruk tamamlandı. Bilgisayar "
                    + str(power["seconds"])
                    + " saniye sonra kapatılacak. İptal etmek için kapatma işaretini kaldır."
                )
            return
        busy = self.shutdown_blocked()
        ready = features.shutdown_ready(jobs, self.power_ids, busy)
        if self.power_dialog and not ready:
            self.power_dialog.reject()
        if ready and self.power_check.isChecked() and not self.power_dialog:
            self.show_power_countdown()

    def show_power_countdown(self):
        dialog = AppWindow(self)
        self.power_dialog = dialog
        dialog.setWindowTitle("Kuyruk tamamlandı")
        dialog.resize(440, 180)
        layout = QVBoxLayout(dialog)
        label = QLabel()
        label.setWordWrap(True)
        layout.addWidget(label)
        cancel = QPushButton("Kapatmayı iptal et")
        cancel.clicked.connect(dialog.reject)
        layout.addWidget(cancel)
        self.power_deadline = time.monotonic() + 60
        timer = QTimer(dialog)

        def tick():
            seconds = max(0, int(self.power_deadline - time.monotonic() + 0.999))
            label.setText(
                f"İndirmeler tamamlandı. Bilgisayar {seconds} saniye sonra kapatılacak.\nAçık belgelerini kaydet; istersen kapatmayı iptal et."
            )
            if not seconds:
                if not features.shutdown_ready(
                    self.manager.snapshot(), self.power_ids, self.shutdown_blocked()
                ):
                    dialog.reject()
                    return
                timer.stop()
                dialog.accept()
                try:
                    features.shutdown_windows()
                except Exception as error:
                    self.notice.setText("Bilgisayar kapatılamadı: " + str(error))

        def finished(*_):
            timer.stop()
            self.power_dialog = None
            self.power_check.setChecked(False)

        dialog.finished.connect(finished)
        timer.timeout.connect(tick)
        timer.start(250)
        tick()
        dialog.show()
        dialog.raise_()
        dialog.activateWindow()
