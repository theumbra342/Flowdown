from __future__ import annotations
import browser_quality
import browser_bridge
import json
import os
import pathlib
import sys
import threading
import traceback
import urllib.request
from PySide6.QtCore import Qt, QTimer, Signal, QObject, QRunnable, QThreadPool, QUrl
from PySide6.QtGui import (
    QPixmap,
    QDesktopServices,
    QIcon,
)
from PySide6.QtWidgets import (
    QApplication,
    QMainWindow,
    QWidget,
    QLabel,
    QPushButton,
    QLineEdit,
    QComboBox,
    QSpinBox,
    QHBoxLayout,
    QVBoxLayout,
    QFileDialog,
    QMessageBox,
    QTextEdit,
    QFrame,
    QFormLayout,
    QScrollArea,
)
import core
import download_service
import yakinpaylas_bridge as transfer
import transfer_ui
import auth
from build_identity import WINDOW_TITLE, DEBUG
import state_io
import features
import features_ui
import urllib.parse

from queue_presenter import STATUS as STATUS
from main_layout import MainLayout
from queue_ui import DownloadQueueUI
from download_feedback import DownloadFeedbackUI, help_widget
import themes
import welcome

STYLE = themes.style("dark")

from window_ui import AppWindow, close_tools


class Signals(QObject):
    ok = Signal(object)
    error = Signal(str)


class Work(QRunnable):
    def __init__(self, fn):
        super().__init__()
        self.fn = fn
        self.signals = Signals()

    def run(self):
        try:
            self.signals.ok.emit(self.fn())
        except Exception as e:
            import error_reports

            error_reports.record("application", e)
            self.signals.error.emit(str(e))


def application_icon():
    return QIcon(str(pathlib.Path(__file__).resolve().parent.parent / "icon.ico"))


PROFILE_KEYS = ("height", "audio", "language", "audioMode")


def profile_index(choices, profile):
    for index, choice in enumerate(choices):
        if (choice.get("height") or choice.get("audio")) and all(
            choice.get(key) == profile.get(key) for key in PROFILE_KEYS
        ):
            return index
    return None


class Main(QMainWindow, MainLayout, DownloadQueueUI, features_ui.FeaturesUI, DownloadFeedbackUI):
    def __init__(self, state_dir=None, manager=None):
        super().__init__()
        self.setWindowTitle(WINDOW_TITLE)
        self.setWindowIcon(application_icon())
        self.resize(1120, 840)
        self.setMinimumSize(920, 680)
        self.folder = pathlib.Path(state_dir or auth.state_directory())
        self.current_auth_id = ""
        self.auth_url = ""
        self.media_url = ""
        self.media_referer = ""
        self.media_agent = ""
        self.quick_download = False
        self.browser_quality = None
        self.browser = browser_bridge.Browser(self.folder)
        self.updating = False
        self.pending_browser = []
        self.browser_preview = False
        self.seen_inbox = set()
        self.last_heartbeat = 0
        incoming = self.folder / "TabletGelen"
        if not incoming.is_dir():
            incoming = self.folder / "CloseShare"
        self.transfer = transfer.Server(incoming)
        self.transfer_dialog = None
        self.localsend_dialog = None
        self.video_dialogs = []
        self.ai_dialog = None
        if manager is None:
            self.folder.mkdir(parents=True, exist_ok=True)
            (self.folder / "gui-download-client.lock").touch()
        self.manager = (
            manager if manager is not None else __import__("download_service").Client(self.folder)
        )
        self.pool = QThreadPool(self)
        self.workers = set()
        self.metadata = None
        self.generation = 0
        self.cancel_event = None
        self.shutting_down = False
        self.refresh_pending = False
        self.visible_jobs = []
        self.pending_enqueue = None
        self.selected_id = None
        self.analyzing = False
        self.prefs_path = self.folder / "settings.json"
        self.prefs = {}
        self.prefs, self.settings_backup = state_io.preferences(self.prefs_path)
        if getattr(self.manager, "remote", False):
            self.prefs.update(self.manager.status()["settings"])
        if (
            not getattr(self.manager, "remote", False)
            and not self.prefs.get("download_parallel_v2")
            and self.prefs.get("parallel", 1) == 1
        ):
            self.prefs["parallel"] = 3
        self.prefs["download_parallel_v2"] = True
        self.theme = self.prefs.get("theme", "dark")
        if self.theme not in themes.THEMES:
            self.theme = "dark"
        self.language = self.prefs.get("language", "en")
        self.build_main_layout(application_icon())
        self.update_quick_hint()
        self.build_settings()
        welcome.add_preferences(self)
        self.setup_features()
        self.setup_download_feedback()
        self.destination.textChanged.connect(lambda *_: setattr(self, "disk_checked", 0))
        self.quality.currentIndexChanged.connect(lambda *_: setattr(self, "disk_checked", 0))
        self.search.textChanged.connect(self.refresh)
        self.status_filter.currentIndexChanged.connect(self.refresh)
        if not getattr(self.manager, "remote", False):
            self.manager.parallel = self.parallel.value()
        self.quick_parallel.setValue(self.parallel.value())
        self.parallel.valueChanged.connect(self.set_parallel)
        self.quick_parallel.valueChanged.connect(self.parallel.setValue)
        self.settings_button.toggled.connect(self.toggle_settings)
        self.theme_choice.currentIndexChanged.connect(self.change_theme)
        themes.apply(QApplication.instance(), self.theme)
        self.url.textChanged.connect(self.invalidate)
        self.mode.currentIndexChanged.connect(self.invalidate)
        self.download_settings_revision = -1
        self.syncing_download_settings = False
        if getattr(self.manager, "remote", False):
            self.destination.editingFinished.connect(self.save_settings)
            for control in (self.connections, self.rate):
                control.valueChanged.connect(lambda *_: self.save_settings())
            self.container.currentIndexChanged.connect(lambda *_: self.save_settings())
        self.timer = QTimer(self)
        self.timer.timeout.connect(self.refresh)
        self.timer.start(400)
        if isinstance(self.manager, download_service.Client) and self.manager.last_status:
            self.apply_snapshot(self.manager.last_status["jobs"])
        else:
            self.refresh()
        recovered = [name for name in (self.settings_backup, self.manager.history_backup) if name]
        if recovered:
            self.notice.setText(
                "Bozuk kayıtlar atlandı; sağlam kayıtlar korundu. Yedek: " + ", ".join(recovered)
            )

    def open_browser(self):
        try:
            process = self.browser.open()
            for delay in (500, 1500, 4000):
                QTimer.singleShot(delay, lambda p=process: self.browser_startup_check(p))
        except OSError as error:
            QMessageBox.warning(self, "Tarayıcı açılamadı", str(error))

    def browser_startup_check(self, process):
        if self.shutting_down:
            return
        error = self.browser.startup_error(process)
        if error:
            QMessageBox.warning(self, "Tarayıcı açılamadı", error)

    def build_settings(self):
        self.settings = AppWindow(self, persistent=True)
        self.settings.setWindowTitle("Flowdown • Ayarlar")
        self.settings.resize(690, 650)
        outer = QVBoxLayout(self.settings)
        outer.setContentsMargins(0, 0, 0, 14)
        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        body = QWidget()
        layout = QVBoxLayout(body)
        self.settings_body_layout = layout
        scroll.setWidget(body)
        outer.addWidget(scroll, 1)
        layout.setContentsMargins(24, 24, 24, 24)
        layout.setSpacing(18)
        title = QLabel("İndirme ayarları")
        title.setObjectName("sectionTitle")
        layout.addWidget(title)
        form = QFormLayout()
        form.setFieldGrowthPolicy(QFormLayout.FieldGrowthPolicy.AllNonFixedFieldsGrow)
        form.setRowWrapPolicy(QFormLayout.RowWrapPolicy.WrapLongRows)
        form.setVerticalSpacing(14)
        form.setHorizontalSpacing(20)
        self.destination = QLineEdit(
            self.prefs.get("folder", str(pathlib.Path.home() / "Downloads" / "AkisIndir"))
        )
        row = QHBoxLayout()
        row.addWidget(self.destination, 1)
        browse = QPushButton("Seç")
        browse.clicked.connect(self.browse)
        row.addWidget(browse)
        form.addRow("Kayıt klasörü", row)
        self.mode = QComboBox()
        self.mode.addItem("Otomatik", "auto")
        self.mode.addItem("Video sayfası", "video")
        self.mode.addItem("Doğrudan dosya", "direct")
        form.addRow("Bağlantı türü", self.mode)
        self.connections = QSpinBox()
        self.connections.setRange(1, 16)
        self.connections.setValue(self.prefs.get("connections", 8))
        form.addRow("Dosya başına bağlantı", self.connections)
        self.parallel = QSpinBox()
        self.parallel.setRange(1, 10)
        self.parallel.setValue(self.prefs.get("parallel", 3))
        form.addRow("Aynı anda indirme", self.parallel)
        self.rate = QSpinBox()
        self.rate.setRange(0, 1000000)
        self.rate.setSpecialValueText("Sınırsız")
        self.rate.setSuffix(" KB/sn")
        self.rate.setValue(self.prefs.get("rate", 0))
        form.addRow("Dosya hız sınırı", self.rate)
        form.setVerticalSpacing(11)
        layout.addLayout(form)
        for row_index in range(form.rowCount()):
            item = form.itemAt(row_index, QFormLayout.ItemRole.LabelRole)
            if item and isinstance(item.widget(), QLabel):
                item.widget().setWordWrap(True)
        hint = QLabel("Bağlantı ve hız ayarları yeni indirmelere uygulanır.")
        hint.setObjectName("muted")
        layout.addWidget(hint)
        label = QLabel("Motor ve tarayıcı")
        label.setObjectName("sectionTitle")
        layout.addWidget(label)
        row = QHBoxLayout()
        self.update_engine_button = QPushButton("Video motorunu güncelle")
        self.update_engine_button.clicked.connect(self.update_engine)
        row.addWidget(self.update_engine_button)
        self.reset_engine_button = QPushButton("Paketli motora dön")
        self.reset_engine_button.clicked.connect(self.reset_engine)
        row.addWidget(self.reset_engine_button)
        layout.addLayout(row)
        self.clear_auth_button = QPushButton("Kayıtlı oturumları sil")
        self.clear_auth_button.clicked.connect(self.clear_auth)
        layout.addWidget(self.clear_auth_button, alignment=Qt.AlignmentFlag.AlignLeft)
        history_hint = QLabel(
            "Oturumları silmek kayıtlı giriş izinlerini kaldırır. Tarayıcı verilerini ilgili tarayıcıdan, "
            "indirme geçmişini indirme listesinden ayrı ayrı temizleyebilirsin. "
            "Devam bağlantıları Windows hesabınla şifrelenir."
        )
        history_hint.setWordWrap(True)
        history_hint.setObjectName("muted")
        layout.addWidget(history_hint)
        self.settings_notice = QLabel()
        self.settings_notice.setObjectName("muted")
        self.settings_notice.setWordWrap(True)
        self.settings_notice.setTextFormat(Qt.TextFormat.PlainText)
        layout.addWidget(self.settings_notice)
        layout.addStretch()
        done = QPushButton("Tamam")
        done.setObjectName("primary")
        done.clicked.connect(self.settings.accept)
        row = QHBoxLayout()
        row.setContentsMargins(24, 0, 24, 0)
        row.addStretch()
        row.addWidget(done)
        outer.addLayout(row)
        self.settings.finished.connect(self.settings_finished)

    def toggle_settings(self, visible):
        if visible:
            self.settings.present()
        elif self.settings.isVisible():
            self.settings.accept()

    def settings_finished(self, *_):
        self.settings_button.setChecked(False)
        try:
            self.save_settings()
        except OSError as error:
            self.notice.setText("Ayarlar kaydedilemedi: " + str(error))
        self.refresh()

    def change_theme(self, *_):
        self.theme = self.theme_choice.currentData()
        themes.apply(QApplication.instance(), self.theme)
        self.refresh()
        try:
            self.save_settings()
        except OSError as error:
            self.notice.setText("Tema kaydedilemedi: " + str(error))

    def invalidate(self, *_):
        self.pending_enqueue = None
        self.clear_download_error()
        self.generation += 1
        self.metadata = None
        if self.url.text().strip() != self.media_url:
            self.media_url = ""
            self.media_referer = ""
            self.media_agent = ""
            self.quick_download = False
        if self.url.text().strip() != self.auth_url:
            self.browser_preview = False
            self.current_auth_id = ""
            self.auth_url = ""
            self.session_hint.setText("Oturumsuz indirme")
        self.enqueue.setEnabled(False)
        self.quality.setEnabled(False)
        self.preview.hide()
        if not self.analyzing:
            self.notice.setText(welcome.translate("Linki incele düğmesine bas.", self.language))

    def dispatch(self, fn, ok, error):
        worker = Work(fn)
        self.workers.add(worker)

        def success(value):
            try:
                ok(value)
            finally:
                self.workers.discard(worker)

        def failure(message):
            try:
                error(message)
            finally:
                self.workers.discard(worker)

        worker.signals.ok.connect(success, Qt.ConnectionType.QueuedConnection)
        worker.signals.error.connect(failure, Qt.ConnectionType.QueuedConnection)
        self.pool.start(worker)

    def update_engine(self):
        with self.manager.lock:
            if (
                self.updating
                or self.analyzing
                or self.bulk_busy
                or self.renewing
                or self.manager.running
            ):
                self.notice.setText(
                    "Önce analizi, bağlantı yenilemeyi ve etkin indirmeleri duraklat."
                )
                return

            if getattr(self.manager, "remote", False):
                try:
                    self.manager.call("begin_update")
                except Exception as error:
                    self.notice.setText(str(error))
                    return
            else:
                self.manager.parallel = 0
            self.updating = True
        self.update_engine_button.setEnabled(False)
        self.reset_engine_button.setEnabled(False)
        self.analyze_button.setEnabled(False)
        self.enqueue.setEnabled(False)
        self.notice.setText("Resmi video motoru indiriliyor ve doğrulanıyor…")

        def done(message):
            self.updating = False
            self.update_engine_button.setEnabled(True)
            self.reset_engine_button.setEnabled(True)
            self.analyze_button.setEnabled(True)
            with self.manager.lock:
                if getattr(self.manager, "remote", False):
                    self.manager.call("end_update")
                else:
                    self.manager.parallel = self.parallel.value()
            self.manager.changed.set()
            self.enqueue.setEnabled(self.metadata is not None)
            self.notice.setText(message)

        self.dispatch(
            lambda: core.updater.update(),
            lambda version: done("Video motoru güncellendi: " + version),
            lambda error: done("Güncelleme başarısız. Mevcut motor korundu. " + error[-300:]),
        )

    def reset_engine(self):
        with self.manager.lock:
            if (
                self.updating
                or self.analyzing
                or self.bulk_busy
                or self.renewing
                or self.manager.running
            ):
                self.notice.setText(
                    "Önce analizi, bağlantı yenilemeyi ve etkin indirmeleri duraklat."
                )
                return
            try:
                if getattr(self.manager, "remote", False):
                    self.manager.call("begin_update")
                try:
                    core.updater.reset()
                    self.notice.setText("Paketli video motoruna dönüldü.")
                finally:
                    if getattr(self.manager, "remote", False):
                        self.manager.call("end_update")
            except Exception as error:
                self.notice.setText("Motor sıfırlanamadı: " + str(error))

    def update_quick_hint(self):
        profile = self.prefs.get("quick_profile")
        hint = "Son video ayarlarıyla panodan indir"
        if isinstance(profile, dict):
            quality = "Ses" if profile.get("audio") else str(profile.get("height")) + "p"
            hint = f"{quality} • {profile.get('container')} • {profile.get('folder')}"
        self.quick_button.setToolTip(hint + " (Ctrl+Shift+V)")

    def analyze_clipboard(self):
        if self.analyzing or self.updating or self.shutting_down:
            return
        link = QApplication.clipboard().text().strip()
        try:
            core.valid_url(link)
        except ValueError as error:
            self.notice.setText(str(error))
            return
        self.url.setText(link)
        self.start_analysis()

    def quick_paste(self):
        if self.analyzing or self.updating or self.shutting_down:
            return
        link = QApplication.clipboard().text().strip()
        try:
            core.valid_url(link)
        except ValueError as error:
            self.notice.setText(str(error))
            return
        self.url.setText(link)
        self.browser_quality = None
        self.start_analysis(use_profile=True)

    def start_analysis(self, *, use_profile=False):
        self.clear_download_error()
        if self.updating:
            self.notice.setText("Motor güncellemesinin tamamlanmasını bekle.")
            return
        if self.analyzing:
            self.cancel_event.set()
            self.notice.setText("Analiz iptal ediliyor…")
            return
        try:
            url = core.valid_url(self.url.text())
        except ValueError as e:
            self.notice.setText(str(e))
            return
        selected = self.browser_quality
        self.browser_quality = None
        quick = self.quick_download
        self.quick_download = False
        self.browser_quality = None
        generation = self.generation
        self.quick_button.setEnabled(False)
        self.analyzing = True
        self.cancel_event = threading.Event()
        event = self.cancel_event
        self.analyze_button.setText("Analizi iptal et")
        self.enqueue.setEnabled(False)
        self.notice.setText("Bağlantı inceleniyor…")
        mode = self.mode.currentData()

        def finished(result):
            self.quick_button.setEnabled(True)
            self.analyzing = False
            self.analyze_button.setText("Linki incele")
            if self.shutting_down:
                return
            if generation != self.generation or event.is_set():
                self.notice.setText("Link değişti veya analiz iptal edildi. Tekrar incele.")
                return
            self.disk_checked = 0
            self.preview.show()
            self.metadata = result
            self.pending_enqueue = None
            self.container.setVisible(result["kind"] != "direct")
            self.title.setToolTip(result["title"])
            self.preview_details.verticalScrollBar().setValue(0)
            self.title.setText(result["title"])
            self.quality.clear()
            self.thumb.clear()
            self.thumb.setText("DOSYA" if result["kind"] == "direct" else "VİDEO")
            if result["kind"] == "direct":
                self.meta.setText(f"{result['mime']} • {core.human_bytes(result['size'])}")
                self.quality.addItem("Orijinal dosya", {"size": result["size"]})
                self.container.setEnabled(False)
                self.notice.setText("Dosya hazır. İndirmeyi başlatabilirsin.")
            else:
                duration = result.get("duration")
                duration_text = (
                    f"{int(duration) // 60}:{int(duration) % 60:02d}"
                    if duration
                    else "Süre bilinmiyor"
                )
                self.meta.setText(
                    f"{result.get('site', 'Video')} • {duration_text} • Boyutlar tahmini olabilir"
                )
                for choice in result["choices"]:
                    self.quality.addItem(choice["label"], choice)
                self.container.setEnabled(True)
                self.notice.setText("Video hazır. Kaliteyi seçip indirmeyi başlat.")
                if result.get("thumbnail"):
                    self.load_thumbnail(result["thumbnail"], generation)
            self.quality.setEnabled(True)
            self.enqueue.setEnabled(True)
            self.update_download_overview()
            self.update_disk_info()
            if use_profile:
                profile = self.prefs.get("quick_profile")
                if result["kind"] == "direct" or not isinstance(profile, dict):
                    self.notice.setText(
                        "Ayarları seçip başlat. Son video tercihin hızlı indirme için kaydedilecek."
                    )
                    return
                index = profile_index(result["choices"], profile)
                folder = profile.get("folder")
                container = self.container.findData(profile.get("container"))
                if (
                    index is None
                    or container < 0
                    or not isinstance(folder, str)
                    or not pathlib.Path(folder).is_dir()
                ):
                    self.notice.setText(
                        "Kayıtlı kalite, biçim veya klasör bulunamadı. Ayarları seçip başlat."
                    )
                    return
                self.quality.setCurrentIndex(index)
                self.destination.setText(folder)
                self.container.setCurrentIndex(container)
                self.add_job()
                return
            if selected is not None:
                choices = [self.quality.itemData(i) or {} for i in range(self.quality.count())]
                index = browser_quality.matching_index(choices, selected)
                if index is None:
                    self.notice.setText(
                        "Seçtiğin kalite artık sunulmuyor. Yeniden kalite seç; otomatik indirme başlatılmadı."
                    )
                    self.browser_preview = False
                    return
                self.quality.setCurrentIndex(index)
                self.add_job()
                return
            if quick:
                self.quick_download = False
                self.browser_quality = None
                self.quality.setCurrentIndex(0)
                self.add_job()

        def failed(message):
            self.quick_button.setEnabled(True)
            self.analyzing = False
            self.analyze_button.setText("Linki incele")
            if not self.shutting_down:
                self.show_download_error(message, self.start_analysis)
                self.enqueue.setEnabled(False)

        auth_id = self.current_auth_id
        referer = self.media_referer
        media_agent = self.media_agent

        def analyze_with_session():
            with auth.cookie_file(self.folder, auth_id, url) as (cookie_path, user_agent):
                if referer:
                    return core.analyze(
                        url, mode, event, cookie_path, user_agent or media_agent, referer
                    )
                return core.analyze(url, mode, event, cookie_path, user_agent)

        self.dispatch(analyze_with_session, finished, failed)

    def load_thumbnail(self, url, generation):
        def fetch():
            core.valid_url(url)
            with urllib.request.urlopen(
                urllib.request.Request(url, headers={"User-Agent": core.USER_AGENT}), timeout=15
            ) as r:
                data = r.read(2 * 1024 * 1024 + 1)
            if len(data) > 2 * 1024 * 1024:
                raise ValueError("thumbnail too large")
            return data

        def show(data):
            if generation != self.generation or self.shutting_down:
                return
            image = QPixmap()
            if image.loadFromData(data):
                self.thumb.setPixmap(
                    image.scaled(
                        self.thumb.size(),
                        Qt.AspectRatioMode.KeepAspectRatio,
                        Qt.TransformationMode.SmoothTransformation,
                    )
                )

        self.dispatch(fetch, show, lambda _: None)

    def check_browser_inbox(self):
        import time

        now = time.time()
        if now - self.last_heartbeat > 1:
            try:
                (self.folder / "gui-running.lock").touch()
                self.last_heartbeat = now
                if getattr(self.manager, "remote", False):
                    (self.folder / "gui-download-client.lock").touch()
            except OSError:
                pass
        inbox = self.folder / "browser-inbox"
        if inbox.exists():
            for p in sorted(inbox.glob("*.json")):
                if p.name in self.seen_inbox:
                    continue
                try:
                    if p.stat().st_size > 32768:
                        raise ValueError("Mesaj çok büyük")
                    request = json.loads(p.read_text(encoding="utf-8"))
                    core.valid_url(request["url"])
                    request["host"] = auth.normalized_host(request["url"])
                    if now - request.get("created", 0) > 86400:
                        raise ValueError("Mesaj eskimiş")
                    if request.get("auth_id"):
                        auth.read_session(self.folder, request["auth_id"], request["url"])
                    self.pending_browser.append(request)
                except (OSError, ValueError, KeyError, TypeError):
                    pass
                self.seen_inbox.add(p.name)
                try:
                    p.unlink()
                except OSError:
                    pass
        self.next_browser_button.setVisible(bool(self.pending_browser))
        self.next_browser_button.setEnabled(bool(self.pending_browser) and not self.analyzing)
        self.next_browser_button.setText(
            welcome.translate(
                "Sonraki tarayıcı bağlantısı (" + str(len(self.pending_browser)) + ")"
                if self.pending_browser
                else "Sonraki tarayıcı bağlantısı",
                self.language,
            )
        )
        if (
            self.pending_browser
            and not self.analyzing
            and not self.browser_preview
            and not self.updating
            and not self.bulk_busy
        ):
            request = self.pending_browser.pop(0)
            self.url.setText(request["url"])
            self.current_auth_id = request.get("auth_id", "")
            self.auth_url = request["url"]
            self.mode.setCurrentIndex(0 if request.get("media") else 1)
            self.media_url = request["url"]
            self.media_referer = request.get("referer", "")
            self.media_agent = request.get("user_agent", "")
            self.quick_download = request.get("quick_download") is True
            self.browser_quality = request.get("selected_quality")
            self.browser_preview = True
            source = "Dahili tarayıcı" if request.get("source") == "internal" else "Brave"
            self.session_hint.setText(
                source + " oturumu • " + request["host"]
                if self.current_auth_id
                else source + " • Oturumsuz indirme"
            )
            if getattr(self, "tray", None) and self.tray.isVisible():
                from exit_ui import restore

                restore(self)
            self.showNormal()
            self.raise_()
            self.activateWindow()
            self.start_analysis()

    def next_browser(self):
        if not self.analyzing:
            self.browser_preview = False
            self.check_browser_inbox()

    def clear_auth(self):
        if self.analyzing or self.renewing or self.manager.running:
            QMessageBox.information(
                self,
                "Oturumlar kullanılıyor",
                "Önce analizi ve etkin indirmeleri duraklat. Ardından kayıtlı oturumları silebilirsin.",
            )
            return
        try:
            count = auth.clear_sessions(self.folder)
            self.current_auth_id = ""
            self.auth_url = ""
            self.pending_browser = []
            self.invalidate()
            self.session_hint.setText("Oturumsuz indirme")
            self.notice.setText(
                str(count)
                + " kayıtlı oturum silindi. Giriş isteyen indirmeler için uzantıdan yeniden gönder."
            )
        except OSError as e:
            QMessageBox.warning(self, "Oturum silinemedi", str(e))

    def browse(self):
        chosen = QFileDialog.getExistingDirectory(self, "Kayıt klasörü", self.destination.text())
        if chosen:
            self.destination.setText(chosen)
            self.disk_checked = 0

    def save_settings(self):
        if getattr(self, "syncing_download_settings", False):
            return
        values = {
            **self.prefs,
            "theme": self.theme,
            "folder": self.destination.text(),
            "connections": self.connections.value(),
            "parallel": self.parallel.value(),
            "rate": self.rate.value(),
            "auto_tablet": self.auto_tablet.isChecked(),
            "schedule_enabled": self.schedule_check.isChecked(),
            "schedule_start": self.schedule_time.dateTime().toSecsSinceEpoch(),
        }
        if getattr(self.manager, "remote", False):
            self.manager.call(
                "settings",
                {
                    **{
                        k: values[k]
                        for k in (
                            "folder",
                            "connections",
                            "parallel",
                            "rate",
                            "auto_tablet",
                            "schedule_enabled",
                            "schedule_start",
                        )
                    },
                    "container": self.container.currentData(),
                },
            )
        temp = self.prefs_path.with_suffix(".tmp")
        temp.write_text(json.dumps(values, ensure_ascii=False), encoding="utf-8")
        os.replace(temp, self.prefs_path)
        self.prefs = values

    def sync_download_settings(self):
        if not getattr(self.manager, "remote", False):
            return
        state = (
            self.manager.last_status
            if getattr(self, "status_includes_busy", False)
            else self.manager.status(cached=True)
        )
        if state["settingsRevision"] == self.download_settings_revision:
            return
        self.download_settings_revision = state["settingsRevision"]
        values = state["settings"]
        self.syncing_download_settings = True
        controls = [
            self.destination,
            self.connections,
            self.parallel,
            self.quick_parallel,
            self.rate,
            self.container,
            self.auto_tablet,
            self.schedule_check,
            self.schedule_time,
        ]
        previous = [c.blockSignals(True) for c in controls]
        try:
            self.destination.setText(values["folder"])
            self.connections.setValue(values["connections"])
            self.parallel.setValue(values["parallel"])
            self.quick_parallel.setValue(values["parallel"])
            self.rate.setValue(values["rate"])
            self.container.setCurrentIndex(max(0, self.container.findData(values["container"])))
            self.auto_tablet.setChecked(values["auto_tablet"])
            self.schedule_check.setChecked(values["schedule_enabled"])
            self.schedule_time.setEnabled(values["schedule_enabled"])
            if values["schedule_start"] > 0:
                self.schedule_time.setDateTime(
                    __import__(
                        "PySide6.QtCore", fromlist=["QDateTime"]
                    ).QDateTime.fromSecsSinceEpoch(int(values["schedule_start"]))
                )
        finally:
            for c, old in zip(controls, previous):
                c.blockSignals(old)
            self.syncing_download_settings = False

    def set_parallel(self, n):
        self.quick_parallel.blockSignals(True)
        self.quick_parallel.setValue(n)
        self.quick_parallel.blockSignals(False)
        if self.updating:
            return
        with self.manager.lock:
            self.manager.parallel = n
        self.manager.changed.set()
        try:
            self.save_settings()
        except OSError as error:
            self.notice.setText("Ayarlar kaydedilemedi: " + str(error))

    def add_job(self):
        if not self.metadata:
            return
        try:
            import uuid

            start_at = self.start_time()
            key = (
                self.generation,
                self.quality.currentIndex(),
                self.destination.text(),
                self.connections.value(),
                self.rate.value(),
                self.container.currentData(),
                self.current_auth_id,
                start_at,
                self.auto_tablet.isChecked(),
            )
            if self.pending_enqueue is None or self.pending_enqueue[0] != key:
                self.pending_enqueue = (key, uuid.uuid4().hex)
            self.selected_id = self.manager.add(
                self.metadata,
                self.quality.currentData() or {},
                self.destination.text(),
                self.connections.value(),
                self.rate.value(),
                self.container.currentData(),
                auth_id=self.current_auth_id,
                start_at=start_at,
                auto_share=self.auto_tablet.isChecked(),
                request_id=self.pending_enqueue[1],
            )
        except Exception as e:
            self.show_download_error(str(e), self.add_job)
            return
        self.pending_enqueue = None
        try:
            self.clear_download_error()
            if self.power_check.isChecked():
                self.power_ids.add(self.selected_id)
            choice = self.quality.currentData() or {}
            if not self.browser_preview and (choice.get("height") or choice.get("audio")):
                self.prefs["quick_profile"] = {
                    **{key: choice.get(key) for key in PROFILE_KEYS},
                    "folder": self.destination.text(),
                    "container": self.container.currentData(),
                }
                self.update_quick_hint()
            self.search.clear()
            self.status_filter.setCurrentIndex(0)
            self.save_settings()
            self.notice.setText("Kuyruğa eklendi. İndirme listeden yönetilebilir.")
            self.browser_preview = False
            self.refresh()
        except Exception as e:
            self.show_download_error(
                "İndirme kuyruğa eklendi. Ayarlar kaydedilemedi: " + str(e),
                self.retry_settings,
            )

    def retry_settings(self):
        try:
            self.save_settings()
        except Exception as error:
            self.show_download_error(
                "İndirme zaten kuyrukta. Ayarlar kaydedilemedi: " + str(error), self.retry_settings
            )
            return
        self.clear_download_error()
        self.notice.setText("İndirme zaten kuyrukta. Ayarlar kaydedildi.")
        self.refresh()

    def open_transfer(self, paths=None):
        if self.transfer_dialog is None:
            self.transfer_dialog = transfer_ui.TransferDialog(self.transfer, self)
        self.transfer_dialog.refresh()
        self.transfer_dialog.present()
        if paths:
            self.transfer_dialog.add_paths(paths)

    def share_selected(self):
        job = self.chosen()
        if not job or job["status"] != "complete":
            return
        try:
            self.transfer.start()
            self.transfer.add(job["path"])
            self.open_transfer()
            self.notice.setText(
                "CloseShare paylaşım listesine eklendi. Diğer cihazda CloseShare listesini yenile."
            )
        except (ValueError, OSError) as e:
            QMessageBox.warning(self, "Paylaşım başlatılamadı", str(e))

    def refresh(self, *_):
        self.check_browser_inbox()
        self.settings_notice.setText(welcome.translate(self.notice.text()[:240], self.language))
        self.settings_notice.setToolTip(self.notice.text())

        if self.shutting_down:
            return
        if getattr(self.manager, "remote", False):
            if self.refresh_pending:
                self.show_queue(self.visible_jobs)
                return
            self.refresh_pending = True
            remote = self.manager
            busy = self.shutdown_blocked()

            def fetch():
                if isinstance(remote, download_service.Client):
                    return remote.call("status", {"ui_busy": busy}, retry=False, timeout=2.5)[
                        "jobs"
                    ]
                return remote.snapshot()

            def failed(message):
                self.refresh_pending = False
                if not self.shutting_down:
                    self.notice.setText("İndirme motoruyla bağlantı kurulamadı: " + str(message))

            def received(jobs):
                self.refresh_pending = False
                if not self.shutting_down:
                    self.apply_snapshot(jobs)

            self.dispatch(fetch, received, failed)
            return
        self.apply_snapshot(self.manager.snapshot())

    def apply_snapshot(self, all_jobs):
        self.status_includes_busy = isinstance(self.manager, download_service.Client)
        self.sync_download_settings()
        self.update_download_overview()
        if getattr(self, "exit_on_empty", False) or self.isHidden() and getattr(self, "tray", None):
            from exit_ui import update_tray

            if update_tray(self, all_jobs):
                return
        self.process_features(all_jobs)
        self.show_queue(all_jobs)

    def show_queue(self, all_jobs):
        jobs = [
            j
            for j in all_jobs
            if features.matches(j, self.search.text(), self.status_filter.currentData())
        ]
        previous_row = max(0, self.table.currentRow())
        if self.selected_id not in {j["id"] for j in jobs}:
            self.selected_id = jobs[min(previous_row, len(jobs) - 1)]["id"] if jobs else None
        self.empty_title.setText(
            welcome.translate(
                "Aramana uygun indirme bulunamadı"
                if all_jobs and not jobs
                else "İndirmelerin burada görünecek",
                self.language,
            )
        )
        self.queue_stack.setCurrentIndex(1 if jobs else 0)
        self.visible_jobs = all_jobs
        self.render_queue(jobs)
        self.update_actions(all_jobs)
        active = sum(j["status"] in ("active", "merging") for j in all_jobs)
        self.folder_hint.setText(
            self.folder_hint.fontMetrics().elidedText(
                ("Save to: " if self.language == "en" else "Kayıt: ") + self.destination.text(),
                Qt.TextElideMode.ElideMiddle,
                max(200, self.url.width() + 200),
            )
        )
        self.folder_hint.setToolTip(self.destination.text())
        if self.language == "en":
            self.count.setText(f"{len(jobs)} / {len(all_jobs)} files")
            speed = f"{self.rate.value()} KB/s per file" if self.rate.value() else "Unlimited speed"
            state = "Downloading" if active else "Ready"
            self.footer.setText(f"{self.connections.value()} connections • {speed} • {state}")
            return
        self.count.setText(f"{len(jobs)} / {len(all_jobs)} dosya")
        self.footer.setText(
            f"{self.connections.value()} bağlantı hedefi • "
            + ("Hız sınırı yok" if not self.rate.value() else f"{self.rate.value()} KB/sn / dosya")
            + " • "
            + ("İndirme sürüyor" if active else "Hazır")
        )

    def job_action(self, action, identifier=None):
        if identifier is not None:
            self.selected_id = identifier
        if self.selected_id:
            self.manager.action(self.selected_id, action)
            self.refresh()

    def open_row(self, index):
        if not index.isValid():
            return
        self.table.setCurrentCell(index.row(), 0)
        self.table.selectRow(index.row())
        self.select_job()
        job = self.chosen()
        if job and job["status"] == "error":
            self.details()
        else:
            self.open_external()

    def open_download(self):
        self.open_external()

    def open_external(self):
        j = self.chosen()
        if j and j["status"] == "complete":
            if j.get("path") and pathlib.Path(j["path"]).is_file():
                QDesktopServices.openUrl(QUrl.fromLocalFile(j["path"]))
            else:
                QMessageBox.information(
                    self, "Dosya bulunamadı", "Dosya taşınmış veya silinmiş olabilir."
                )

    def cut_selected(self):
        j = self.chosen()
        if j and j["status"] == "complete" and j.get("path") and pathlib.Path(j["path"]).is_file():
            self.show_video(j["path"])

    def open_localsend(self, paths=()):
        if isinstance(paths, bool):
            paths = ()
        try:
            if self.localsend_dialog is None:
                from localsend_ui import LocalSendDialog

                self.localsend_dialog = LocalSendDialog(self.folder, self, paths)
                self.localsend_dialog.destroyed.connect(
                    lambda *_: setattr(self, "localsend_dialog", None)
                )
            else:
                self.localsend_dialog.add_paths(paths)
            self.localsend_dialog.present()
        except (OSError, ValueError, RuntimeError) as error:
            QMessageBox.warning(self, "LocalSend açılamadı", str(error))

    def send_selected_localsend(self):
        j = self.chosen()
        if j and j["status"] == "complete" and j.get("path") and pathlib.Path(j["path"]).is_file():
            self.open_localsend([j["path"]])

    def open_local_video(self):
        path, _ = QFileDialog.getOpenFileName(
            self,
            "Video aç",
            self.destination.text(),
            "Video (*.mp4 *.mkv *.webm *.mov *.avi *.m4v *.ts *.mpeg *.mpg);;Tüm dosyalar (*)",
        )
        if path:
            self.show_video(path)

    def show_upscale(self, path=""):
        if self.ai_dialog is not None:
            if path and str(pathlib.Path(path).resolve()) != self.ai_dialog.source:
                if self.ai_dialog.task is None:
                    self.ai_dialog.load(path)
                else:
                    self.ai_dialog.status.setText(
                        "Önce mevcut AI işlemini bitir veya iptal et; ardından yeni videoyu aç."
                    )
            self.ai_dialog.present()
            return
        try:
            from upscale_ui import UpscaleDialog

            self.ai_dialog = UpscaleDialog(self.folder, path, self)
            self.ai_dialog.destroyed.connect(lambda *_: setattr(self, "ai_dialog", None))
            self.ai_dialog.present()
        except Exception as e:
            QMessageBox.warning(self, "AI ekranı açılamadı", str(e))

    def show_video(self, path):
        try:
            from video_ui import VideoDialog

            dialog = VideoDialog(path, self)
            self.video_dialogs.append(dialog)
            dialog.destroyed.connect(
                lambda *_: self.video_dialogs.remove(dialog)
                if dialog in self.video_dialogs
                else None
            )
            dialog.present()
        except Exception as e:
            QMessageBox.warning(self, "Oynatıcı açılamadı", str(e))

    def edit_job_settings(self):
        job = self.chosen()
        if not job or not getattr(self.manager, "remote", False):
            return
        dialog = AppWindow(self)
        dialog.setObjectName("job-settings-dialog")
        dialog.setWindowTitle("İndirme ayarları")
        dialog.resize(460, 330)
        layout = QVBoxLayout(dialog)
        info = QLabel(
            "Bağlantı ve hız ayarlarını değiştirmeden önce indirmeyi duraklat. Mevcut kalite ve parçalar korunur."
        )
        info.setWordWrap(True)
        layout.addWidget(info)
        form = QFormLayout()
        layout.addLayout(form)
        connections = QSpinBox()
        connections.setObjectName("job-connections")
        connections.setRange(1, 16)
        connections.setValue(job["connections"])
        form.addRow("Dosya başına bağlantı", connections)
        rate = QSpinBox()
        rate.setObjectName("job-rate")
        rate.setRange(0, 1000000)
        rate.setSpecialValueText("Sınırsız")
        rate.setSuffix(" KB/sn")
        rate.setValue(job["rate_kib"])
        form.addRow("Hız sınırı", rate)
        container = QComboBox()
        container.addItem("MKV", "mkv")
        container.addItem("MP4", "mp4")
        container.setCurrentIndex(max(0, container.findData(job["container"])))
        form.addRow("Video biçimi", container)
        error = QLabel()
        error.setWordWrap(True)
        layout.addWidget(error)
        buttons = QHBoxLayout()
        cancel = QPushButton("Vazgeç")
        cancel.clicked.connect(dialog.reject)
        apply = QPushButton("Uygula")
        apply.setObjectName("job-apply")
        buttons.addStretch()
        buttons.addWidget(cancel)
        buttons.addWidget(apply)
        layout.addLayout(buttons)

        def submit():
            try:
                self.manager.call(
                    "job_settings",
                    {
                        "id": job["id"],
                        "options": {
                            "connections": connections.value(),
                            "rate": rate.value(),
                            "container": container.currentData(),
                        },
                    },
                )
            except Exception as exception:
                error.setText(str(exception))
                return
            dialog.accept()
            self.notice.setText("İndirme ayarları güncellendi.")
            self.refresh()

        apply.clicked.connect(submit)
        dialog.show()

    def details(self):
        j = self.chosen()
        if not j:
            return
        windows = getattr(self, "_download_details", None)
        if windows is None:
            windows = self._download_details = {}
        if j["id"] in windows:
            windows[j["id"]].present()
            return
        dialog = AppWindow(self)
        windows[j["id"]] = dialog
        dialog.destroyed.connect(lambda *_: windows.pop(j["id"], None))
        dialog.setWindowTitle(welcome.translate("İndirme ayrıntıları", self.language))
        dialog.resize(780, 500)
        layout = QVBoxLayout(dialog)
        editor = QTextEdit()
        editor.setReadOnly(True)
        recovery_help = None
        recovery_key = None
        link_row = QHBoxLayout()
        link_row.addWidget(QLabel(welcome.translate("İndirme bağlantısı", self.language)))
        download_link = QLineEdit()
        download_link.setObjectName("download-source-url")
        download_link.setAccessibleName(
            welcome.translate("İndirmede kullanılan bağlantı", self.language)
        )
        download_link.setReadOnly(True)
        link_row.addWidget(download_link, 1)
        copy_link = QPushButton(welcome.translate("Kopyala", self.language))
        copy_link.setObjectName("download-source-copy")
        copy_link.setToolTip(
            welcome.translate(
                "Görünen adresi kopyala. Gizli bağlantı parametreleri kopyalanmaz.", self.language
            )
        )
        copy_link.clicked.connect(lambda: QApplication.clipboard().setText(download_link.text()))
        link_row.addWidget(copy_link)
        renew_link = QPushButton(welcome.translate("Bağlantıyı yenile", self.language))
        renew_link.setObjectName("download-source-renew")
        link_row.addWidget(renew_link)
        layout.addLayout(link_row)

        def renew_current():
            current = next((job for job in self.visible_jobs if job["id"] == j["id"]), None)
            if current:
                self.renew_dialog(current)

        renew_link.clicked.connect(renew_current)

        def recover(action):
            try:
                if action == "retry":
                    self.manager.action(j["id"], "resume")
                else:
                    self.selected_id = j["id"]
                    if action == "renew":
                        renew_current()
                    else:
                        self.edit_job_settings()
                self.refresh()
            except Exception as error:
                self.show_download_error(str(error))

        layout.addWidget(editor)

        def refresh_details():
            nonlocal recovery_help, recovery_key
            try:
                current = (
                    next((x for x in self.visible_jobs if x["id"] == j["id"]), j)
                    if getattr(self.manager, "remote", False)
                    else next((x for x in self.manager.snapshot() if x["id"] == j["id"]), j)
                )
            except Exception:
                current = j
            url = current.get("url") or current.get("referer") or ""
            from history_links import display_link

            url = display_link(url)
            if download_link.text() != url:
                download_link.setText(url)
                download_link.setCursorPosition(0)
            renew_link.setEnabled(
                current["status"] in ("paused", "error", "cancelled")
                and current["id"] not in self.renewing
                and not current.get("live")
            )
            key = (current.get("error"), current["status"], self.language)
            if key != recovery_key:
                recovery_key = key
                if recovery_help:
                    recovery_help.setParent(None)
                    recovery_help.deleteLater()
                    recovery_help = None
                if current.get("error") and current["status"] == "error":
                    actions = {"browser": self.open_browser, "retry": lambda: recover("retry")}
                    if current["kind"] == "direct":
                        actions["renew"] = lambda: recover("renew")
                    if getattr(self.manager, "remote", False):
                        actions["settings"] = lambda: recover("settings")
                    recovery_help = help_widget(
                        current["error"], actions, dialog, language=self.language
                    )
                    layout.insertWidget(0, recovery_help)
            en = self.language == "en"
            status = welcome.translate(STATUS.get(current["status"], ""), self.language)
            details = [
                current["title"],
                ("Folder: " if en else "Klasör: ") + current["folder"],
                ("Status: " if en else "Durum: ") + status,
                welcome.diagnostic_text(current["error"], self.language),
                welcome.diagnostic_text(current.get("diagnostic", ""), self.language),
            ]
            if DEBUG:
                details.extend(
                    ["", welcome.diagnostic_text("\n".join(current["log"]), self.language)]
                )
            text = "\n".join(details)
            if editor.toPlainText() != text:
                bar = editor.verticalScrollBar()
                position = bar.value()
                bottom = position == bar.maximum()
                editor.setPlainText(text)
                bar.setValue(bar.maximum() if bottom else position)

        timer = QTimer(dialog)
        timer.setObjectName("download-details-refresh")
        timer.timeout.connect(refresh_details)
        timer.start(1000)
        refresh_details()
        dialog.show()

    def help(self):
        text = (
            "1. Linki yapıştırıp “Linki incele”ye bas.\n2. Kaliteyi ve klasörü seç, kuyruğa ekle.\n3. Listeden indirmeyi duraklat veya devam ettir.\n\n"
            "Dosya başına 8 bağlantı varsayılandır. 16 bağlantı her sunucuda daha hızlı değildir. İnternet bağlantın ve kaynak sunucu hızı sınırlar.\n\n"
            "Duraklatma parçaları saklar. Devam desteği sunucuya/yayın biçimine bağlıdır. İptal veya listeden kaldırma diskteki parçaları silmez.\n\n"
            "MKV kaynak codec’lerini rahatça saklar. MP4 seçimi yeniden kodlama yapmaz; bazı codec’ler oynatıcınla uyumsuz olabilir.\n\n"
            "Program Stacher ayarlarını kullanmaz. Video motorunu güncelleyebilir veya paketli motora dönebilirsin. Her site desteklenmez; DRM koruması aşılmaz.\n\n"
            "Brave uzantısı link, YouTube/X oturumu ve seçtiğin sekmede yakalanan medya bağlantılarını aktarır. Oturum kullanımı ayrı düğmeyle başlatılır; şifre istenmez. Kayıtlı oturumlar Windows hesabına bağlı şifrelenir. DRM/giriş desteği siteye bağlıdır.\n\nPencereleri kapatsan da indirmeler arka planda sürer. Durdurmak için indirme listesinden Duraklat düğmesini kullan."
        )
        dialog = AppWindow(self)
        if self.language == "en":
            text = "\n\n".join(title + "\n" + body for _, title, body, _, _ in welcome.PAGES)
        dialog.setWindowTitle("Flowdown • Help" if self.language == "en" else "Flowdown • Kullanım")
        dialog.resize(700, 550)
        layout = QVBoxLayout(dialog)
        editor = QTextEdit()
        editor.setReadOnly(True)
        editor.setPlainText(text)
        layout.addWidget(editor)
        dialog.show()

    def closeEvent(self, event):
        if self.shutting_down:
            event.accept()
            return
        extension_tool = getattr(self, "extension_files_window", None)
        if self.image_library.export_worker is not None:
            event.ignore()
            self.image_library.notice.setText(
                "Görsel çıktısı tamamlanınca programı kapatabilirsin."
            )
            return
        if extension_tool is not None and extension_tool.task is not None:
            event.ignore()
            self.notice.setText("Önce dosya uzantısı işlemini bitir veya durdur.")
            return
        if self.ai_dialog is not None and self.ai_dialog.task is not None:
            event.ignore()
            self.notice.setText("Önce AI işlemini bitir veya iptal et.")
            return
        if any(d.task is not None for d in self.video_dialogs):
            event.ignore()
            self.notice.setText("Önce video düzenleme işlemini bitir veya iptal et.")
            return
        if self.updating:
            event.ignore()
            self.notice.setText("Motor güncellemesi tamamlanınca programı kapatabilirsin.")
            return
        if (
            getattr(self.manager, "remote", False)
            and self.isVisible()
            and not getattr(self, "exit_on_empty", False)
        ):
            from exit_ui import request_exit

            if not request_exit(self):
                event.ignore()
                return
        if getattr(self, "tray", None):
            self.tray.hide()
        close_tools(self)
        event.ignore()
        self.shutting_down = True
        self.timer.stop()
        self.setEnabled(False)
        self.footer.setText("Ayarlar kaydediliyor ve uygulama kapatılıyor…")
        if self.cancel_event:
            self.cancel_event.set()
        if self.bulk_cancel:
            self.bulk_cancel.set()
        if self.power_dialog:
            self.power_dialog.reject()
        try:
            self.save_settings()
        except (OSError, RuntimeError, ValueError) as error:
            import error_reports

            error_reports.record("application", error)

        def finish(_):
            try:
                (self.folder / "gui-running.lock").unlink(missing_ok=True)
                (self.folder / "gui-download-client.lock").unlink(missing_ok=True)
            except OSError:
                pass
            self.close()
            if getattr(self, "tray", None) and not self.isVisible():
                QApplication.quit()

        def close_all():
            if not getattr(self.manager, "remote", False):
                self.browser.close()
            try:
                self.transfer.close()
            finally:
                self.manager.close()

        def failed(message):
            import error_reports

            error_reports.record("shutdown", RuntimeError(message))
            finish(None)

        self.dispatch(close_all, finish, failed)


def main():
    import faulthandler

    try:
        directory = auth.state_directory()
        directory.mkdir(parents=True, exist_ok=True)
        crash_log = (directory / "gui-crash.log").open("a")
        faulthandler.enable(crash_log)
    except OSError:
        pass
    app = QApplication(sys.argv)
    app.setStyle("Fusion")
    app.setApplicationName("Flowdown")
    app.setOrganizationName("Eren")
    window = Main()
    welcome.launch(window)
    window.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    try:
        main()
    except Exception:
        if DEBUG:
            log = auth.state_directory()
            log.mkdir(exist_ok=True, parents=True)
            (log / "startup-error.txt").write_text(traceback.format_exc(), encoding="utf-8")
        if QApplication.instance():
            QMessageBox.critical(
                None,
                "Flowdown açılamadı",
                "Başlangıç hatası oluştu. Ayrıntı: " + str(log / "startup-error.txt")
                if DEBUG
                else "Program başlatılamadı. Flowdown’i tamamen kapatıp yeniden aç.",
            )
        else:
            raise
