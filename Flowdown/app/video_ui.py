"""Focused timeline cutting workspace with local frame previews."""

import pathlib
from PySide6.QtCore import Qt, QUrl, Signal, QTimer, QPoint, QEvent
from PySide6.QtGui import QShortcut, QKeySequence
from PySide6.QtMultimedia import QMediaPlayer, QAudioOutput
from PySide6.QtMultimediaWidgets import QVideoWidget
from PySide6.QtWidgets import (
    QVBoxLayout,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QSlider,
    QListWidget,
    QComboBox,
    QProgressBar,
    QFileDialog,
    QFrame,
    QSplitter,
    QWidget,
)
import video_edit
from video_timeline import Timeline, Frames, HoverPreview, TimecodeEdit, timecode

stamp = timecode

from ui_worker import FunctionWorker

from window_ui import AppWindow


class Task(FunctionWorker):
    progress = Signal(int)
    status = Signal(str)


class VideoDialog(AppWindow):
    def __init__(self, path, parent=None):
        super().__init__(parent)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        self.setWindowTitle("Video kes • " + pathlib.Path(path).name)
        self.resize(1160, 820)
        self.setMinimumSize(900, 650)
        self.path = str(pathlib.Path(path).resolve())
        self.result = ""
        self.duration = 0
        self.cuts = []
        self.history = []
        self.task = None
        self.busy = False
        self.ready = False
        self.hover_key = None
        self.filmkeys = set()
        layout = QVBoxLayout(self)
        layout.setContentsMargins(18, 16, 18, 16)
        layout.setSpacing(10)
        header = QHBoxLayout()
        title = QLabel("Video kes")
        title.setObjectName("brand")
        header.addWidget(title)
        name = QLabel(pathlib.Path(path).name)
        name.setTextFormat(Qt.TextFormat.PlainText)
        name.setObjectName("muted")
        header.addWidget(name, 1)
        ai = QPushButton("Görüntüyü iyileştir")
        ai.clicked.connect(lambda: self.owner.show_upscale(self.result or self.path))
        header.addWidget(ai)
        layout.addLayout(header)
        splitter = QSplitter(Qt.Orientation.Horizontal)
        layout.addWidget(splitter, 1)
        viewer = QWidget()
        left = QVBoxLayout(viewer)
        left.setContentsMargins(0, 0, 10, 0)
        self.video = QVideoWidget(self)
        self.video.setMinimumHeight(230)
        left.addWidget(self.video, 1)
        self.audio = QAudioOutput(self)
        self.audio.setVolume(0.7)
        self.player = QMediaPlayer(self)
        self.player.setAudioOutput(self.audio)
        self.player.setVideoOutput(self.video)
        controls = QHBoxLayout()
        self.play = QPushButton("Oynat")
        self.play.clicked.connect(self.toggle)
        controls.addWidget(self.play)
        for text, delta in [("−5 sn", -5000), ("+5 sn", 5000)]:
            button = QPushButton(text)
            button.clicked.connect(
                lambda _, d=delta: self.player.setPosition(
                    max(0, min(self.player.duration(), self.player.position() + d))
                )
            )
            controls.addWidget(button)
        self.time = QLabel("00:00.000")
        controls.addWidget(self.time, 1)
        volume = QSlider(Qt.Orientation.Horizontal)
        volume.setRange(0, 100)
        volume.setValue(70)
        volume.setFixedWidth(75)
        volume.setToolTip("Ses")
        volume.valueChanged.connect(lambda v: self.audio.setVolume(v / 100))
        controls.addWidget(volume)
        full = QPushButton("Tam ekran")
        full.clicked.connect(lambda: self.video.setFullScreen(not self.video.isFullScreen()))
        controls.addWidget(full)
        left.addLayout(controls)
        splitter.addWidget(viewer)
        inspector = QFrame()
        inspector.setObjectName("card")
        inspector.setMinimumWidth(265)
        inspector.setMaximumWidth(310)
        side = QVBoxLayout(inspector)
        side.setContentsMargins(16, 16, 16, 16)
        side.setSpacing(7)
        label = QLabel("Bölüm seçimi")
        label.setObjectName("sectionTitle")
        side.addWidget(label)
        self.start = TimecodeEdit()
        self.end = TimecodeEdit()
        for text, field, key in [("Başlangıç", self.start, "I"), ("Bitiş", self.end, "O")]:
            side.addWidget(QLabel(text))
            row = QHBoxLayout()
            row.addWidget(field, 1)
            mark = QPushButton("İşaretle " + key)
            mark.clicked.connect(lambda _, s=field: s.setValue(self.player.position() / 1000))
            row.addWidget(mark)
            side.addLayout(row)
            field.invalid.connect(lambda msg: self.status.setText(msg))
            field.valueChanged.connect(self.selection_fields)
        self.add = QPushButton("Seçili bölümü çıkar")
        self.add.clicked.connect(self.add_cut)
        side.addWidget(self.add)
        hint = QLabel(
            "I / O ile işaretle veya çizelgedeki iki ucu sürükle. Shift + sürükleme ile yeni bölüm seç."
        )
        hint.setObjectName("muted")
        hint.setWordWrap(True)
        inspector.setToolTip(hint.text())
        hint.hide()
        side.addWidget(QLabel("Çıkarılan bölümler"))
        self.ranges = QListWidget()
        self.ranges.setMinimumHeight(70)
        self.ranges.itemDoubleClicked.connect(self.range_selection)
        side.addWidget(self.ranges, 1)
        self.remove = QPushButton("Seçili bölümü geri al")
        self.remove.clicked.connect(self.remove_cut)
        side.addWidget(self.remove)
        self.summary = QLabel()
        side.addWidget(self.summary)
        splitter.addWidget(inspector)
        splitter.setStretchFactor(0, 1)
        row = QHBoxLayout()
        label = QLabel("Zaman çizelgesi")
        label.setObjectName("sectionTitle")
        row.addWidget(label)
        self.undo = QPushButton("Geri al")
        self.undo.clicked.connect(self.undo_cut)
        row.addWidget(self.undo)
        row.addStretch()
        self.zoom = QSlider(Qt.Orientation.Horizontal)
        self.zoom.setRange(1, 32)
        self.zoom.setValue(1)
        self.zoom.setFixedWidth(140)
        row.addWidget(QLabel("Yakınlaştır"))
        row.addWidget(self.zoom)
        layout.addLayout(row)
        self.seek = Timeline(self)
        layout.addWidget(self.seek)
        self.seek.seek.connect(self.player.setPosition)
        self.seek.selectionChanged.connect(self.selection_timeline)
        self.seek.hovered.connect(self.hover)
        self.seek.hoverLeft.connect(self.hover_left)
        self.zoom.valueChanged.connect(self.seek.setZoom)
        self.pan = QSlider(Qt.Orientation.Horizontal)
        self.pan.setRange(0, 1000)
        self.pan.setValue(0)
        self.pan.setToolTip("Yakınlaştırılmış zaman çizelgesini kaydır")
        self.pan.valueChanged.connect(lambda v: self.seek.pan(v / 1000))
        self.pan.hide()
        layout.addWidget(self.pan)
        self.frames = Frames(self.path, self)
        self.frames.ready.connect(self.frame_ready)
        self.preview = HoverPreview(self)
        self.film_timer = QTimer(self)
        self.film_timer.setSingleShot(True)
        self.film_timer.setInterval(180)
        self.film_timer.timeout.connect(self.filmstrip)
        self.seek.viewportChanged.connect(self.viewport)
        row = QHBoxLayout()
        self.mode = QComboBox()
        self.mode.addItem("Kaynak kalitesi • MKV", "fast")
        self.mode.addItem("Hassas kesim • MP4", "precise")
        self.mode.setAccessibleName("Kesim ve çıktı kalitesi")
        row.addWidget(self.mode)
        self.encoding = QComboBox()
        self.encoding.addItem("Otomatik • GPU", "auto")
        self.encoding.addItem("CPU", "cpu")
        self.encoding.setToolTip(
            "Hassas kesimde uyumlu GPU kullanılır; kullanılamazsa CPU ile devam eder."
        )
        self.mode.currentIndexChanged.connect(lambda _: self.enabled())
        row.addWidget(self.encoding)
        note = QLabel("Orijinal korunur • Kırmızı bölümler çıkarılır")
        note.setObjectName("muted")
        row.addWidget(note, 1)
        self.save = QPushButton("Kesilmiş videoyu kaydet")
        self.save.setObjectName("primary")
        self.save.clicked.connect(self.export)
        row.addWidget(self.save)
        self.share = QPushButton("CloseShare ile paylaş")
        self.share.setEnabled(False)
        self.share.clicked.connect(self.share_result)
        row.addWidget(self.share)
        layout.addLayout(row)
        self.mode.setToolTip(
            "Kaynak kalitesi: görüntü ve ses yeniden kodlanmadan kopyalanır. "
            "Hassas kesim: seçilen zamanlara göre yeniden kodlar. "
            "İlk video ve ses izi alınır; altyazı korunmaz."
        )
        self.quality_hint = QLabel()
        self.quality_hint.setObjectName("muted")
        self.quality_hint.setWordWrap(True)
        layout.addWidget(self.quality_hint)
        self.progress = QProgressBar()
        self.progress.setTextVisible(True)
        self.progress.hide()
        layout.addWidget(self.progress)
        row = QHBoxLayout()
        self.status = QLabel("Video bilgisi okunuyor…")
        self.status.setWordWrap(True)
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        row.addWidget(self.status, 1)
        self.cancel_button = QPushButton("İşlemi iptal et")
        self.cancel_button.hide()
        self.cancel_button.clicked.connect(self.cancel)
        row.addWidget(self.cancel_button)
        layout.addLayout(row)
        self.escape = QShortcut(QKeySequence("Esc"), self)
        self.escape.activated.connect(self.escape_action)
        self.full_escape = QShortcut(QKeySequence("Esc"), self.video)
        self.full_escape.setEnabled(False)
        self.full_escape.activated.connect(lambda: self.video.setFullScreen(False))
        self.video.fullScreenChanged.connect(
            lambda full: (self.full_escape.setEnabled(full), self.escape.setEnabled(not full))
        )
        self.shortcuts = []
        for key, action in [
            ("Space", self.toggle),
            ("I", lambda: self.start.setValue(self.player.position() / 1000)),
            ("O", lambda: self.end.setValue(self.player.position() / 1000)),
            ("Ctrl+Z", self.undo_cut),
        ]:
            shortcut = QShortcut(QKeySequence(key), self)
            shortcut.activated.connect(lambda a=action: self.keyboard_action(a))
            self.shortcuts.append(shortcut)
        self.player.durationChanged.connect(self.player_duration)
        self.player.positionChanged.connect(self.position)
        self.player.playbackStateChanged.connect(
            lambda s: self.play.setText(
                "Duraklat" if s == QMediaPlayer.PlaybackState.PlayingState else "Oynat"
            )
        )
        self.player.errorOccurred.connect(
            lambda *args: self.status.setText(
                "Oynatıcı: " + self.player.errorString() + " • Düzenleme yine kullanılabilir."
            )
        )
        self.seek.light = getattr(parent, "theme", "dark") == "light"
        if parent is not None and hasattr(parent, "theme_choice"):
            parent.theme_choice.currentIndexChanged.connect(self.theme_changed)
        self.player.setSource(QUrl.fromLocalFile(self.path))
        self.enabled()
        self.launch(lambda _: video_edit.probe(self.path), self.probed)

    def changeEvent(self, event):
        if hasattr(self, "preview") and (
            event.type() == QEvent.Type.ActivationChange
            and not self.isActiveWindow()
            or event.type() == QEvent.Type.WindowStateChange
            and self.isMinimized()
        ):
            self.hover_left()
        super().changeEvent(event)

    def theme_changed(self, *args):
        self.seek.light = getattr(self.owner, "theme", "dark") == "light"
        self.seek.update()

    def keyboard_action(self, action):
        if not self.start.hasFocus() and not self.end.hasFocus():
            action()

    def escape_action(self):
        if self.video.isFullScreen():
            self.video.setFullScreen(False)

    def viewport(self, offset, span):
        self.pan.setVisible(self.seek.zoom > 1)
        self.pan.blockSignals(True)
        self.pan.setValue(round(1000 * offset / max(0.001, self.duration - span)))
        self.pan.blockSignals(False)
        self.zoom.blockSignals(True)
        self.zoom.setValue(round(self.seek.zoom))
        self.zoom.blockSignals(False)
        self.film_timer.start()

    def filmstrip(self):
        if not self.ready:
            return
        seconds = [
            min(self.duration - 0.05, self.seek.offset + self.seek.span * (i + 0.5) / 8)
            for i in range(8)
        ]
        self.filmkeys = {self.frames.key(t) for t in seconds}
        self.seek.images = {k: v for k, v in self.frames.cache.items() if k in self.filmkeys}
        self.seek.update()
        self.frames.filmstrip(seconds)

    def hover(self, seconds):
        if not self.ready or not self.isActiveWindow() or self.isMinimized():
            self.hover_left()
            return
        self.hover_key = self.frames.key(min(seconds, max(0, self.duration - 0.05)))
        self.preview.display(seconds)
        self.preview.locate(self.seek.mapToGlobal(QPoint(round(self.seek.x(seconds)), 0)))
        self.frames.request(self.hover_key)

    def hover_left(self):
        self.hover_key = None
        self.preview.hide()
        self.frames.pending = None
        self.frames.debounce.stop()

    def frame_ready(self, key, image):
        if image is not None and key in self.filmkeys:
            self.seek.images[key] = image
            self.seek.update()
        if key == self.hover_key:
            self.preview.display(key, image)
            if image is None:
                self.preview.image.setText("Bu kare alınamadı")

    def selection_fields(self, *args):
        if hasattr(self, "seek"):
            self.seek.setSelection(self.start.value(), self.end.value())

    def selection_timeline(self, a, b):
        for field, value in [(self.start, a), (self.end, b)]:
            field.blockSignals(True)
            field.setValue(value)
            field.blockSignals(False)

    def launch(self, fn, done):
        self.task = Task(fn, self)
        self.task.done.connect(done)
        self.task.failed.connect(self.failure)
        self.task.progress.connect(self.progress.setValue)
        self.task.status.connect(self.status.setText)
        self.task.finished.connect(self.task_finished)
        self.task.start()

    def probed(self, info):
        self.duration = info["duration"]
        self.ready = True
        for field in (self.start, self.end):
            field.setMaximum(self.duration)
        self.end.setValue(min(10, self.duration / 4))
        self.seek.setDuration(self.duration)
        self.status.setText(
            "Çizelgeye tıkla: sar • Shift + sürükle: seç • I / O: başlangıç / bitiş"
        )
        self.update_ranges()

    def task_finished(self):
        self.task.deleteLater()
        self.task = None
        self.busy = False
        self.cancel_button.hide()
        self.enabled()

    def failure(self, message):
        self.status.setText(message)

    def enabled(self):
        source_quality = self.mode.currentData() == "fast"
        self.quality_hint.setText(
            "Kaynak kalitesi: görüntü ve ses yeniden kodlanmaz; yeniden kodlamadan kaynaklanan "
            "boyut artışı önlenir. Çıktı MKV’dir; kesim sınırları anahtar kareye kayabilir."
            if source_quality else
            "Hassas kesim: görüntü yeniden kodlanır, ses AAC olarak kaydedilir. "
            "Kesim zamanı daha hassastır; çıktı boyutu kaynaktan büyük olabilir."
        )
        for widget in (
            self.start,
            self.end,
            self.add,
            self.remove,
            self.ranges,
            self.mode,
            self.undo,
        ):
            widget.setEnabled(self.ready and not self.busy)
        self.undo.setEnabled(self.ready and bool(self.history) and not self.busy)
        self.save.setEnabled(self.ready and bool(self.cuts) and not self.busy)
        self.encoding.setEnabled(
            self.ready and not self.busy and self.mode.currentData() == "precise"
        )
        self.share.setEnabled(bool(self.result) and not self.busy)
        # Playback remains usable; range edits are locked during export.
        self.seek.setEnabled(not self.busy)

    def player_duration(self, ms):
        if not self.ready:
            self.seek.setDuration(ms / 1000)

    def position(self, ms):
        self.seek.setPosition(ms)
        self.time.setText(stamp(ms / 1000) + " / " + stamp(self.player.duration() / 1000))

    def toggle(self):
        if self.player.playbackState() == QMediaPlayer.PlaybackState.PlayingState:
            self.player.pause()
        else:
            self.player.play()

    def add_cut(self):
        if self.busy:
            return
        if not self.start.commit() or not self.end.commit():
            return
        try:
            cuts = video_edit.normalize(
                self.cuts + [(self.start.value(), self.end.value())], self.duration
            )
            video_edit.remaining(cuts, self.duration)
            self.history.append(list(self.cuts))
            self.cuts = cuts
            self.update_ranges()
            self.status.setText("Bölüm çıkarma listesine eklendi; kaydedince uygulanacak.")
        except ValueError as e:
            self.status.setText(str(e))

    def remove_cut(self):
        row = self.ranges.currentRow()
        if row >= 0 and not self.busy:
            self.history.append(list(self.cuts))
            self.cuts.pop(row)
            self.update_ranges()

    def undo_cut(self):
        if self.history and not self.busy:
            self.cuts = self.history.pop()
            self.update_ranges()

    def range_selection(self, *args):
        row = self.ranges.currentRow()
        if row >= 0:
            a, b = self.cuts[row]
            self.start.setValue(a)
            self.end.setValue(b)
            self.player.setPosition(round(a * 1000))

    def update_ranges(self):
        self.ranges.clear()
        for a, b in self.cuts:
            self.ranges.addItem(stamp(a) + " → " + stamp(b))
        self.seek.setCuts(self.cuts)
        kept = video_edit.remaining(self.cuts, self.duration)
        self.summary.setText("Kalan süre: " + stamp(sum(b - a for a, b in kept)))
        self.enabled()

    def export(self):
        if self.task:
            return
        mode = self.mode.currentData()
        suffix = ".mp4" if mode == "precise" else ".mkv"
        path = pathlib.Path(self.path)
        target, _ = QFileDialog.getSaveFileName(
            self,
            "Kesilmiş videoyu kaydet",
            str(path.with_name(path.stem + " - kesilmiş" + suffix)),
            ("MP4 video (*.mp4)" if mode == "precise" else "MKV video (*.mkv)"),
        )
        if not target:
            return
        if not pathlib.Path(target).suffix:
            target += suffix
        self.player.pause()
        self.busy = True
        self.enabled()
        self.progress.setValue(0)
        self.progress.show()
        self.cancel_button.setEnabled(True)
        self.cancel_button.show()
        self.status.setText("Video hazırlanıyor…")
        cuts = list(self.cuts)
        encoding = self.encoding.currentData()
        self.launch(
            lambda task: video_edit.export(
                self.path,
                target,
                cuts,
                mode,
                task.cancel,
                task.progress.emit,
                encoding=encoding,
                status=task.status.emit,
            ),
            self.exported,
        )

    def exported(self, path):
        self.result = path
        self.status.setText("Kaydedildi: " + path)
        self.progress.setValue(100)

    def share_result(self):
        parent = self.owner
        try:
            if not pathlib.Path(self.result).is_file():
                raise ValueError("Sonuç dosyası bulunamadı.")
            parent.transfer.start()
            parent.transfer.add(self.result)
            parent.open_transfer()
            self.status.setText("Kesilmiş video CloseShare listesine eklendi.")
        except (ValueError, OSError) as e:
            self.status.setText(str(e))

    def cancel(self):
        if self.task:
            self.task.cancel.set()
            self.cancel_button.setEnabled(False)
            self.status.setText("İptal ediliyor…")

    def closeEvent(self, event):
        if self.task:
            if self.busy:
                self.cancel()
            self.status.setText("İşlem durduktan sonra pencereyi kapatabilirsin.")
            event.ignore()
            return
        self.preview.hide()
        self.frames.stop()
        self.player.stop()
        self.player.setSource(QUrl())
        self.video.setFullScreen(False)
        event.accept()
