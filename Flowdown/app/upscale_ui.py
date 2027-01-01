"""Optional local AI upscaling dialog with synchronized short comparison."""

import pathlib
import tempfile
from PySide6.QtCore import Qt, QUrl, Signal, QTimer
from PySide6.QtMultimedia import QMediaPlayer, QAudioOutput
from PySide6.QtMultimediaWidgets import QVideoWidget
from PySide6.QtWidgets import (
    QVBoxLayout,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QComboBox,
    QProgressBar,
    QFileDialog,
    QSlider,
    QFrame,
    QScrollArea,
    QToolButton,
    QMenu,
)
import ai_install
import upscale
import ai_models
import backend_install
from video_timeline import TimecodeEdit, timecode

from ui_worker import FunctionWorker

from window_ui import AppWindow


class Worker(FunctionWorker):
    progress = Signal(int, str)


class SeekSlider(QSlider):
    def mousePressEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton:
            self.setSliderDown(True)
            self.jump(event)
            event.accept()
        else:
            super().mousePressEvent(event)

    def mouseMoveEvent(self, event):
        if self.isSliderDown():
            self.jump(event)
            event.accept()
        else:
            super().mouseMoveEvent(event)

    def mouseReleaseEvent(self, event):
        if self.isSliderDown():
            self.jump(event)
            self.setSliderDown(False)
            event.accept()
        else:
            super().mouseReleaseEvent(event)

    def jump(self, event):
        fraction = max(0, min(1, (event.position().x() - 8) / max(1, self.width() - 16)))
        value = round(self.minimum() + fraction * (self.maximum() - self.minimum()))
        self.setValue(value)
        self.sliderMoved.emit(value)


class Comparison(AppWindow):
    def __init__(self, before, after, parent):
        super().__init__(parent)
        self.setWindowTitle("Önce / sonra • AI önizleme")
        self.resize(1060, 600)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        layout = QVBoxLayout(self)
        row = QHBoxLayout()
        self.players = []
        self.videos = []
        for label, path in [("Orijinal", before), ("AI ile iyileştirilmiş", after)]:
            column = QVBoxLayout()
            caption = QLabel(label)
            caption.setObjectName("sectionTitle")
            column.addWidget(caption)
            video = QVideoWidget()
            video.setMinimumSize(320, 240)
            column.addWidget(video, 1)
            row.addLayout(column, 1)
            player = QMediaPlayer(self)
            player.setVideoOutput(video)
            player.setSource(QUrl.fromLocalFile(str(path)))
            self.players.append(player)
            self.videos.append(video)
        layout.addLayout(row, 1)
        self.audio = QAudioOutput(self)
        self.audio.setVolume(0.7)
        self.players[1].setAudioOutput(self.audio)
        self.seek = SeekSlider(Qt.Orientation.Horizontal)
        self.seek.setRange(0, 0)
        layout.addWidget(self.seek)
        self.seek.sliderMoved.connect(self.position)
        controls = QHBoxLayout()
        self.play = QPushButton("Oynat")
        self.play.clicked.connect(self.toggle)
        controls.addWidget(self.play)
        self.label = QLabel()
        controls.addWidget(self.label, 1)
        close = QPushButton("Kapat")
        close.clicked.connect(self.close)
        controls.addWidget(close)
        layout.addLayout(controls)
        self.players[1].durationChanged.connect(lambda duration: self.seek.setMaximum(duration))
        self.players[1].positionChanged.connect(self.changed)
        self.players[1].playbackStateChanged.connect(
            lambda state: self.play.setText(
                "Duraklat" if state == QMediaPlayer.PlaybackState.PlayingState else "Oynat"
            )
        )
        self.sync = QTimer(self)
        self.sync.setInterval(200)
        self.sync.timeout.connect(self.synchronize)
        self.sync.start()

    def synchronize(self):
        reference = self.players[1]
        if abs(self.players[0].position() - reference.position()) > 100:
            self.players[0].setPosition(reference.position())

    def position(self, ms):
        for player in self.players:
            player.setPosition(ms)

    def changed(self, ms):
        if not self.seek.isSliderDown():
            self.seek.setValue(ms)
        self.label.setText(timecode(ms / 1000))

    def toggle(self):
        playing = self.players[1].playbackState() == QMediaPlayer.PlaybackState.PlayingState
        if not playing and self.players[1].position() >= self.players[1].duration() - 50:
            self.position(0)
        for player in self.players:
            player.pause() if playing else player.play()

    def closeEvent(self, event):
        self.sync.stop()
        for player in self.players:
            player.stop()
            player.setSource(QUrl())
        event.accept()


class UpscaleDialog(AppWindow):
    def __init__(self, state, path="", parent=None):
        super().__init__(parent)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        self.setWindowTitle("Flowdown • Görüntüyü iyileştir")
        self.resize(820, 780)
        self.setMinimumSize(650, 560)
        self.state = pathlib.Path(state)
        self.source = ""
        self.info = None
        self.result = ""
        self.task = None
        self.comparison = None
        self.preview_dir = None
        self.preview_paths = None
        outer = QVBoxLayout(self)
        outer.setContentsMargins(12, 12, 12, 12)
        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.Shape.NoFrame)
        body = QFrame()
        scroll.setWidget(body)
        outer.addWidget(scroll, 1)
        layout = QVBoxLayout(body)
        layout.setContentsMargins(12, 10, 12, 10)
        layout.setSpacing(14)
        title = QLabel("Görüntüyü iyileştir")
        title.setObjectName("brand")
        layout.addWidget(title)
        intro = QLabel(
            "Videoyu bilgisayarında AI ile 2× veya 4× büyüt. Önce kısa bir örneği karşılaştır."
        )
        intro.setWordWrap(True)
        intro.setObjectName("muted")
        layout.addWidget(intro)
        card = QFrame()
        card.setObjectName("card")
        box = QVBoxLayout(card)
        box.setContentsMargins(18, 16, 18, 16)
        row = QHBoxLayout()
        self.name = QLabel("Video seçilmedi")
        self.name.setWordWrap(True)
        self.name.setTextFormat(Qt.TextFormat.PlainText)
        row.addWidget(self.name, 1)
        self.choose = QPushButton("Video seç")
        self.choose.clicked.connect(self.select)
        row.addWidget(self.choose)
        box.addLayout(row)
        self.metadata = QLabel()
        self.metadata.setObjectName("muted")
        box.addWidget(self.metadata)
        layout.addWidget(card)
        row = QHBoxLayout()
        row.addWidget(QLabel("AI motoru"))
        self.backend = QComboBox()
        for text, value in [
            ("AMD / DirectML", "dml"),
            ("NVIDIA / CUDA", "cuda"),
            ("Vulkan • mevcut genel 4× / anime", "vulkan"),
        ]:
            self.backend.addItem(text, value)
        row.addWidget(self.backend, 1)
        self.runtime_button = QPushButton("Motoru kur")
        self.runtime_button.clicked.connect(self.install_runtime)
        row.addWidget(self.runtime_button)
        layout.addLayout(row)
        row = QHBoxLayout()
        row.addWidget(QLabel("Büyütme"))
        self.scale = QComboBox()
        self.scale.addItem("2× • önerilen", 2)
        self.scale.addItem("4×", 4)
        row.addWidget(self.scale, 1)
        row.addWidget(QLabel("Model"))
        self.model = QComboBox()
        self.model.addItem("Genel video", "general")
        self.model.addItem("Hızlı genel • yalnızca 4×", "fast")
        self.model.addItem("Anime / çizim • Vulkan", "anime")
        self.add_custom_entries()
        row.addWidget(self.model, 1)
        layout.addLayout(row)
        row = QHBoxLayout()
        row.addWidget(QLabel("Ekran kartı"))
        self.gpu = QComboBox()
        for text, value in [("Otomatik", "auto"), ("GPU 0", "0"), ("GPU 1", "1"), ("GPU 2", "2")]:
            self.gpu.addItem(text, value)
        row.addWidget(self.gpu, 1)
        row.addWidget(QLabel("GPU belleği"))
        self.tile = QComboBox()
        for text, value in [("Dengeli", 128), ("Düşük kullanım", 64), ("Daha büyük parçalar", 256)]:
            self.tile.addItem(text, value)
        row.addWidget(self.tile, 1)
        layout.addLayout(row)
        row = QHBoxLayout()
        row.addWidget(QLabel("Paralel AI işlemi"))
        self.parallel = QComboBox()
        for text, value in [("Otomatik • önerilen", 0)] + [(str(i), i) for i in range(1, 11)]:
            self.parallel.addItem(text, value)
        row.addWidget(self.parallel, 1)
        layout.addLayout(row)
        row = QHBoxLayout()
        row.addWidget(QLabel("Video kodlayıcısı"))
        self.encoder = QComboBox()
        for text, value in [
            ("CPU • kalite öncelikli", "cpu"),
            ("NVIDIA NVENC • donanım", "nvenc"),
            ("AMD AMF • donanım", "amf"),
        ]:
            self.encoder.addItem(text, value)
        row.addWidget(self.encoder, 1)
        layout.addLayout(row)
        self.output_hint = QLabel()
        self.output_hint.setWordWrap(True)
        self.output_hint.setObjectName("muted")
        layout.addWidget(self.output_hint)
        self.scale.currentIndexChanged.connect(self.settings_changed)
        self.model.currentIndexChanged.connect(self.settings_changed)
        self.backend.currentIndexChanged.connect(self.settings_changed)
        row = QHBoxLayout()
        row.addWidget(QLabel("Önizleme başlangıcı"))
        self.start = TimecodeEdit()
        row.addWidget(self.start)
        row.addStretch()
        self.preview_button = QPushButton("2 sn örnek")
        self.preview_button.clicked.connect(self.preview)
        row.addWidget(self.preview_button)
        layout.addLayout(row)
        self.start.invalid.connect(lambda msg: self.status.setText(msg))
        row = QHBoxLayout()
        self.install_button = QToolButton()
        self.install_button.setText("Modeller")
        self.install_button.setPopupMode(QToolButton.ToolButtonPopupMode.InstantPopup)
        install_menu = QMenu(self.install_button)
        install_menu.addAction("Gerçek 2× / hızlı 4× model paketini kur", self.install_models_file)
        install_menu.addAction("Özel ONNX model yükle (AMD / NVIDIA)", self.import_custom_file)
        install_menu.addAction("Eski Vulkan modellerini indir / onar", lambda: self.install())
        install_menu.addAction(
            "Eski Vulkan modellerini ZIP dosyasından kur", self.install_from_file
        )
        self.install_button.setMenu(install_menu)
        row.addWidget(self.install_button)
        self.module_label = QLabel()
        self.module_label.setWordWrap(True)
        row.addWidget(self.module_label, 1)
        layout.addLayout(row)
        note = QLabel(
            "2× doğrudan 2× model kullanır. DirectML ~45 MB; CUDA ~1,8 GB ek motor indirir. 10 işçi hız garantisi değildir; etkin sayı bellek sınırına göre azalabilir. Vulkan en fazla 4 işçi kullanır."
        )
        note.setWordWrap(True)
        note.setObjectName("muted")
        layout.addWidget(note)
        layout.addStretch()
        layout = outer
        self.progress = QProgressBar()
        self.progress.setTextVisible(False)
        self.progress.hide()
        layout.addWidget(self.progress)
        self.status = QLabel("Hazır")
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setWordWrap(True)
        layout.addWidget(self.status)
        row = QHBoxLayout()
        self.cancel_button = QPushButton("İptal et")
        self.cancel_button.clicked.connect(self.cancel)
        self.cancel_button.hide()
        row.addWidget(self.cancel_button)
        row.addStretch()
        self.compare_button = QPushButton("Karşılaştır")
        self.compare_button.clicked.connect(self.compare)
        row.addWidget(self.compare_button)
        self.save = QPushButton("Videoyu işle")
        self.save.setObjectName("primary")
        self.save.clicked.connect(self.export)
        row.addWidget(self.save)
        self.share = QPushButton("CloseShare ile paylaş")
        self.share.clicked.connect(self.share_result)
        row.addWidget(self.share)
        layout.addLayout(row)
        for button in (
            self.runtime_button,
            self.install_button,
            self.preview_button,
            self.compare_button,
            self.save,
            self.share,
        ):
            button.setMinimumWidth(130)
        self.enabled()
        if path:
            self.load(path)

    def add_custom_entries(self):
        for name, info in ai_models.custom(self.state).items():
            self.model.addItem(f"Özel: {info['name']} • {info['scale']}×", "custom:" + name[:-5])

    def availability(self):
        backend = self.backend.currentData()
        model = self.model.currentData()
        scale = self.scale.currentData()
        if backend == "vulkan":
            if model == "general" and scale == 2:
                return False, "Gerçek genel 2× için DirectML veya CUDA seç."
            if model not in ("general", "anime"):
                return False, "ONNX modeller için DirectML / CUDA seç."
            installed = ai_install.present(self.state)
            return (
                installed,
                "Vulkan modeli hazır" if installed else "Eski Vulkan model modülü gerekli.",
            )
        if model == "anime":
            return False, "Anime modeli için Vulkan seç."
        if not ai_models.present(self.state, model, scale):
            return False, "Seçilen oran için model yükle. Hızlı model yalnızca 4× destekler."
        if not backend_install.present(self.state, backend):
            return False, "Motoru kur / onar düğmesiyle seçilen motoru yükle."
        return True, "Model ve motor hazır • işlem öncesi doğrulanır"

    def enabled(self):
        busy = self.task is not None
        ready = self.info is not None
        installed, message = self.availability()
        for widget in (
            self.choose,
            self.scale,
            self.model,
            self.gpu,
            self.tile,
            self.parallel,
            self.start,
            self.install_button,
            self.backend,
            self.runtime_button,
            self.encoder,
        ):
            widget.setEnabled(not busy)
        self.runtime_button.setEnabled(not busy and self.backend.currentData() != "vulkan")
        self.preview_button.setEnabled(ready and installed and not busy)
        self.save.setEnabled(ready and installed and not busy)
        self.compare_button.setEnabled(bool(self.preview_paths) and not busy)
        self.share.setEnabled(bool(self.result) and not busy)
        self.module_label.setText(message)
        self.cancel_button.setVisible(busy)
        self.cancel_button.setEnabled(busy)

    def settings_changed(self, *args):
        self.clear_preview()
        self.update_hint()
        self.enabled()

    def install_models_file(self):
        path, _ = QFileDialog.getOpenFileName(
            self, "AkisIndir-AI-Modeller-v1.11-Final.zip paketini seç", "", "ZIP paket (*.zip)"
        )
        if path:
            self.launch(
                lambda task: ai_models.install(self.state, path, task.cancel, task.progress.emit),
                lambda _: self.status.setText("Gerçek 2× ve hızlı 4× modeller hazır."),
            )

    def import_custom_file(self):
        if self.backend.currentData() == "vulkan":
            self.status.setText("Özel ONNX modeli için önce DirectML / CUDA seç.")
            return
        path, _ = QFileDialog.getOpenFileName(
            self, "Tek dosyalı ONNX model • seçilen büyütme oranında", "", "ONNX model (*.onnx)"
        )
        if not path:
            return
        scale = self.scale.currentData()

        def done(key):
            self.model.blockSignals(True)
            self.model.clear()
            self.model.addItem("Genel video", "general")
            self.model.addItem("Hızlı genel • yalnızca 4×", "fast")
            self.model.addItem("Anime / çizim • Vulkan", "anime")
            self.add_custom_entries()
            self.model.setCurrentIndex(self.model.findData(key))
            self.model.blockSignals(False)
            self.settings_changed()
            self.status.setText(
                "Özel model eklendi. Tek RGB NCHW float32 giriş/çıkış, 0–1 aralığı ve seçilen gerçek büyütme oranı gerekir. Önce 2 saniyelik örnek hazırla."
            )

        self.launch(
            lambda task: ai_models.import_custom(
                self.state, path, scale, task.cancel, task.progress.emit
            ),
            done,
        )

    def install_runtime(self):
        backend = self.backend.currentData()
        if backend == "vulkan":
            return
        self.launch(
            lambda task: backend_install.install(
                self.state, backend, task.cancel, task.progress.emit
            ),
            lambda _: self.status.setText("Seçilen GPU motoru hazır. Önce kısa bir örnek dene."),
        )

    def launch(self, fn, done):
        if self.task:
            return
        self.task = Worker(fn, self)
        self.task.done.connect(done)
        self.task.failed.connect(self.failed)
        self.task.progress.connect(self.show_progress)
        self.task.finished.connect(self.finished_task)
        self.progress.setValue(0)
        self.progress.show()
        self.enabled()
        self.task.start()

    def show_progress(self, value, message):
        self.progress.setValue(value)
        self.status.setText(message + f" • %{value}")

    def finished_task(self):
        self.task.deleteLater()
        self.task = None
        self.enabled()

    def failed(self, message):
        self.status.setText(message)

    def select(self):
        path, _ = QFileDialog.getOpenFileName(
            self,
            "İyileştirilecek video",
            str(pathlib.Path(self.source).parent) if self.source else "",
            "Video (*.mp4 *.mkv *.webm *.mov *.avi *.m4v);;Tüm dosyalar (*)",
        )
        if path:
            self.load(path)

    def load(self, path):
        if self.task:
            return
        self.clear_preview()
        self.result = ""
        self.info = None
        self.source = str(pathlib.Path(path).resolve())
        self.name.setText(pathlib.Path(path).name)
        self.name.setToolTip(self.source)
        self.status.setText("Video inceleniyor…")
        self.launch(lambda _: upscale.probe(self.source), self.probed)

    def probed(self, info):
        self.info = info
        self.metadata.setText(
            f"{info['width']} × {info['height']} • {info['fps']:.2f} FPS • {timecode(info['duration'])}"
        )
        self.start.setMaximum(max(0, info["duration"] - 0.05))
        self.update_hint()
        self.status.setText("Önce örnek hazırla; beğenirsen tüm videoyu işle.")

    def update_hint(self, *args):
        if self.info:
            try:
                cfg = upscale.settings(self.info, self.scale.currentData())
                self.output_hint.setText(
                    f"Çıktı: {cfg['width']} × {cfg['height']} • MP4 • yaklaşık boş alan ihtiyacı: {__import__('core').human_bytes(cfg['space'])}"
                )
            except ValueError as e:
                self.output_hint.setText(str(e))

    def options(self):
        return dict(
            encoder=self.encoder.currentData(),
            backend=self.backend.currentData(),
            scale=self.scale.currentData(),
            model=self.model.currentData(),
            gpu=self.gpu.currentData(),
            tile=self.tile.currentData(),
            parallel=self.parallel.currentData(),
        )

    def install_from_file(self):
        path, _ = QFileDialog.getOpenFileName(
            self, "Resmi Windows AI model ZIP dosyasını seç", "", "ZIP paket (*.zip)"
        )
        if path:
            self.install(path)

    def install(self, archive=None):
        self.status.setText("AI modülü kuruluyor…")

        def work(task):
            if archive:
                return ai_install.install(
                    self.state, task.cancel, task.progress.emit, archive=archive
                )
            return ai_install.install(self.state, task.cancel, task.progress.emit)

        self.launch(
            work,
            lambda _: self.status.setText(
                "AI modülü hazır. İnternet bağlantısını kapatarak da kullanabilirsin."
            ),
        )

    def preview(self):
        if not self.info or self.task or not self.start.commit():
            return
        self.clear_preview()
        self.preview_dir = tempfile.TemporaryDirectory(prefix="akis-ai-preview-")
        folder = pathlib.Path(self.preview_dir.name)
        before = folder / "original.mp4"
        after = folder / "upscaled.mp4"
        start = self.start.value()
        seconds = min(2, self.info["duration"] - start)
        options = self.options()
        source = self.source
        info = dict(self.info)
        module = ai_install.module_dir(self.state)

        def work(task):
            task.progress.emit(0, "Örnek hazırlanıyor…")
            cmd = [
                __import__("core").tool("ffmpeg"),
                "-hide_banner",
                "-nostdin",
                "-v",
                "error",
                "-ss",
                str(start),
                "-i",
                source,
                "-t",
                str(seconds),
                "-map",
                f"0:{info['video_index']}",
                "-map",
                "0:a:0?",
                "-vf",
                f"fps={info['rate']}:start_time=0,setsar=1",
                "-c:v",
                "libx264",
                "-crf",
                "0",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-n",
                str(before),
            ]
            upscale.run(cmd, task.cancel)
            upscale.export(
                source,
                after,
                module,
                start=start,
                seconds=seconds,
                cancel=task.cancel,
                progress=task.progress.emit,
                **options,
            )
            return (str(before), str(after))

        self.status.setText("2 saniyelik örnek işleniyor…")
        self.launch(work, self.preview_done)

    def preview_done(self, paths):
        self.preview_paths = paths
        self.status.setText("Örnek hazır. Önce / sonra karşılaştırmasını açabilirsin.")
        QTimer.singleShot(0, self.compare)

    def compare(self):
        if not self.preview_paths:
            return
        if self.comparison is not None:
            self.comparison.present()
            return
        self.comparison = Comparison(*self.preview_paths, self)
        current = self.comparison
        self.comparison.destroyed.connect(
            lambda *_: setattr(self, "comparison", None) if self.comparison is current else None
        )
        self.comparison.present()

    def clear_preview(self):
        if self.comparison is not None:
            self.comparison.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose, False)
            self.comparison.close()
            self.comparison.deleteLater()
            self.comparison = None
        self.preview_paths = None
        if self.preview_dir:
            self.preview_dir.cleanup()
            self.preview_dir = None

    def export(self):
        if not self.info or self.task:
            return
        options = self.options()
        source = pathlib.Path(self.source)
        target, _ = QFileDialog.getSaveFileName(
            self,
            "İyileştirilmiş videoyu kaydet",
            str(source.with_name(source.stem + f" - AI {options['scale']}x.mp4")),
            "MP4 video (*.mp4)",
        )
        if not target:
            return
        if not pathlib.Path(target).suffix:
            target += ".mp4"
        self.status.setText("Video yerel AI ile işleniyor…")
        self.launch(
            lambda task: upscale.export(
                source,
                target,
                ai_install.module_dir(self.state),
                cancel=task.cancel,
                progress=task.progress.emit,
                **options,
            ),
            self.export_done,
        )

    def export_done(self, path):
        self.result = path
        self.status.setText("Kaydedildi: " + path)

    def share_result(self):
        try:
            if not self.result or not pathlib.Path(self.result).is_file():
                raise ValueError("Çıktı dosyası bulunamadı.")
            parent = self.owner
            parent.transfer.start()
            parent.transfer.add(self.result)
            parent.open_transfer()
            self.status.setText("İyileştirilmiş video CloseShare listesine eklendi.")
        except (ValueError, OSError) as e:
            self.status.setText(str(e))

    def cancel(self):
        if self.task:
            self.task.cancel.set()
            self.cancel_button.setEnabled(False)
            self.status.setText("İptal ediliyor…")

    def closeEvent(self, event):
        if self.task:
            self.cancel()
            event.ignore()
            return
        self.clear_preview()
        event.accept()
