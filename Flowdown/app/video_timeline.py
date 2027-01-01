"""Scrubbable, zoomable cutting timeline and bounded async local thumbnails."""

import collections
import re
from PySide6.QtCore import Qt, Signal, QTimer, QProcess, QPoint, QRectF
from PySide6.QtGui import QPainter, QColor, QPen, QImage, QPixmap
from PySide6.QtWidgets import QWidget, QLineEdit, QFrame, QVBoxLayout, QLabel
import core


def timecode(seconds):
    ms = max(0, round(seconds * 1000))
    hours, ms = divmod(ms, 3600000)
    minutes, ms = divmod(ms, 60000)
    seconds, ms = divmod(ms, 1000)
    return (f"{hours:02}:" if hours else "") + f"{minutes:02}:{seconds:02}.{ms:03}"


def parse_timecode(text):
    text = text.strip().replace(",", ".")
    parts = text.split(":")
    if (
        len(parts) not in (2, 3)
        or not all(re.fullmatch(r"\d+", p) for p in parts[:-1])
        or not re.fullmatch(r"\d{1,2}(?:\.\d{1,3})?", parts[-1])
    ):
        raise ValueError("Dakika:saniye yaz; örnek 02:35 veya 01:02:35.500.")
    seconds = float(parts[-1])
    minutes = int(parts[-2])
    hours = int(parts[0]) if len(parts) == 3 else 0
    if seconds >= 60 or len(parts) == 3 and minutes >= 60:
        raise ValueError("Saniye 0–59 olmalı; saat kullanırken dakika da 0–59 olmalı.")
    return hours * 3600 + minutes * 60 + seconds


class TimecodeEdit(QLineEdit):
    valueChanged = Signal(float)
    invalid = Signal(str)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._value = 0
        self._maximum = 0
        self._invalid = False
        self.setText(timecode(0))
        self.setMinimumWidth(110)
        self.setMaximumWidth(155)
        self.setPlaceholderText("00:00.000")
        self.editingFinished.connect(self.commit)
        self.textChanged.connect(lambda *_: setattr(self, "_invalid", False))

    def setMaximum(self, value):
        self._maximum = value
        self.setValue(min(self._value, value))

    def setValue(self, value):
        self._invalid = False
        value = round(max(0, min(self._maximum, float(value))), 3)
        changed = value != self._value
        self._value = value
        self.setText(timecode(value))
        if changed:
            self.valueChanged.emit(value)

    def value(self):
        return self._value

    def commit(self):
        if self._invalid:
            return False
        try:
            value = parse_timecode(self.text())
            if value > self._maximum + 0.001:
                raise ValueError("Seçilen zaman video süresini aşıyor.")
            self.setValue(value)
            return True
        except ValueError as e:
            self.blockSignals(True)
            self.setText(timecode(self._value))
            self.blockSignals(False)
            self._invalid = True
            self.invalid.emit(str(e))
            return False


class Frames(QWidget):
    ready = Signal(float, object)

    def __init__(self, path, parent):
        super().__init__(parent)
        self.hide()
        self.path = path
        self.cache = collections.OrderedDict()
        self.failed = set()
        self.pending = None
        self.strip = []
        self.active = None
        self.buffer = bytearray()
        self.closed = False
        self.process = QProcess(self)
        self.process.readyReadStandardOutput.connect(self.read)
        self.process.finished.connect(self.finish)
        self.process.errorOccurred.connect(self.error)
        self.timeout = QTimer(self)
        self.timeout.setSingleShot(True)
        self.timeout.timeout.connect(self.process.kill)
        self.debounce = QTimer(self)
        self.debounce.setSingleShot(True)
        self.debounce.setInterval(100)
        self.debounce.timeout.connect(self.next)

    @staticmethod
    def key(seconds):
        return round(max(0, seconds), 3)

    def request(self, seconds):
        key = self.key(seconds)
        if key in self.cache:
            self.cache.move_to_end(key)
            self.ready.emit(key, self.cache[key])
            return
        if key in self.failed:
            self.ready.emit(key, None)
            return
        self.pending = key
        self.debounce.start()

    def filmstrip(self, seconds):
        self.strip = list(
            dict.fromkeys(
                self.key(s)
                for s in seconds
                if self.key(s) not in self.cache and self.key(s) not in self.failed
            )
        )
        self.next()

    def next(self):
        if self.closed or self.active is not None:
            return
        if self.pending is not None:
            key = self.pending
            self.pending = None
        elif self.strip:
            key = self.strip.pop(0)
        else:
            return
        if key in self.cache or key in self.failed:
            self.next()
            return
        self.active = key
        self.buffer.clear()
        self.process.start(
            core.tool("ffmpeg"),
            [
                "-hide_banner",
                "-nostdin",
                "-v",
                "error",
                "-threads",
                "1",
                "-filter_threads",
                "1",
                "-ss",
                f"{key:.3f}",
                "-i",
                self.path,
                "-frames:v",
                "1",
                "-vf",
                "scale=192:108:force_original_aspect_ratio=decrease,pad=192:108:(ow-iw)/2:(oh-ih)/2",
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "-threads",
                "1",
                "pipe:1",
            ],
        )
        self.timeout.start(6000)

    def read(self):
        self.buffer.extend(bytes(self.process.readAllStandardOutput()))
        if len(self.buffer) > 2 * 1024 * 1024:
            self.process.kill()

    def finish(self, code, *args):
        if self.active is None:
            return
        self.timeout.stop()
        self.read()
        key = self.active
        self.active = None
        image = QImage.fromData(bytes(self.buffer)) if code == 0 else QImage()
        if not image.isNull():
            self.cache[key] = image
            while len(self.cache) > 96:
                self.cache.popitem(last=False)
        else:
            if len(self.failed) > 256:
                self.failed.clear()
            self.failed.add(key)
        self.ready.emit(key, image if not image.isNull() else None)
        QTimer.singleShot(0, self.next)

    def error(self, error):
        if error == QProcess.ProcessError.FailedToStart:
            self.finish(-1)

    def stop(self):
        self.closed = True
        self.debounce.stop()
        self.timeout.stop()
        self.strip = []
        self.pending = None
        self.process.kill()
        self.process.waitForFinished(300)


class Timeline(QWidget):
    seek = Signal(int)
    selectionChanged = Signal(float, float)
    viewportChanged = Signal(float, float)
    hovered = Signal(float)
    hoverLeft = Signal()

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setMouseTracking(True)
        self.setMinimumHeight(155)
        self.setMaximumHeight(190)
        self.setFocusPolicy(Qt.FocusPolicy.StrongFocus)
        self.duration = 0
        self.position = 0
        self.start = 0
        self.end = 0
        self.cuts = []
        self.offset = 0
        self.zoom = 1
        self.drag = ""
        self.anchor = 0
        self.images = {}
        self.light = False

    @property
    def span(self):
        return self.duration / self.zoom if self.duration else 1

    def x(self, seconds):
        return 16 + (seconds - self.offset) / self.span * max(1, self.width() - 32)

    def seconds(self, x):
        return max(
            0, min(self.duration, self.offset + (x - 16) / max(1, self.width() - 32) * self.span)
        )

    def setDuration(self, value):
        self.duration = value
        self.update_view()

    def setPosition(self, value):
        self.position = value / 1000
        self.update()

    def setSelection(self, a, b):
        self.start = a
        self.end = b
        self.update()

    def setCuts(self, cuts):
        self.cuts = list(cuts)
        self.update()

    def update_view(self):
        self.offset = max(0, min(self.offset, max(0, self.duration - self.span)))
        self.update()
        self.viewportChanged.emit(self.offset, self.span)

    def setZoom(self, value):
        middle = self.offset + self.span / 2
        self.zoom = max(1, min(32, value))
        self.offset = middle - self.span / 2
        self.update_view()

    def pan(self, fraction):
        self.offset = fraction * max(0, self.duration - self.span)
        self.update_view()

    def resizeEvent(self, event):
        super().resizeEvent(event)
        self.update_view()

    def mousePressEvent(self, event):
        if event.button() != Qt.MouseButton.LeftButton or not self.duration:
            return
        self.setFocus()
        pos = event.position()
        t = self.seconds(pos.x())
        near = lambda value: abs(pos.x() - self.x(value)) < 12
        if event.modifiers() & Qt.KeyboardModifier.ShiftModifier:
            self.drag = "selection"
            self.anchor = t
            self.start = t
            self.end = t
        elif pos.y() >= 120 and near(self.start):
            self.drag = "start"
        elif pos.y() >= 120 and near(self.end):
            self.drag = "end"
        else:
            self.drag = "seek"
            self.seek.emit(round(t * 1000))
        self.mouseMoveEvent(event)

    def mouseMoveEvent(self, event):
        if not self.duration:
            return
        t = self.seconds(event.position().x())
        self.hovered.emit(t)
        if self.drag == "seek":
            self.seek.emit(round(t * 1000))
        elif self.drag:
            if self.drag == "start":
                self.start = min(t, self.end)
            elif self.drag == "end":
                self.end = max(t, self.start)
            else:
                self.start, self.end = sorted((self.anchor, t))
            self.selectionChanged.emit(self.start, self.end)
            self.update()
        else:
            handles = (
                event.position().y() >= 120
                and min(
                    abs(event.position().x() - self.x(self.start)),
                    abs(event.position().x() - self.x(self.end)),
                )
                < 12
            )
            self.setCursor(Qt.CursorShape.SizeHorCursor if handles else Qt.CursorShape.CrossCursor)

    def mouseReleaseEvent(self, event):
        if self.drag:
            self.mouseMoveEvent(event)
        self.drag = ""

    def leaveEvent(self, event):
        self.hoverLeft.emit()
        super().leaveEvent(event)

    def wheelEvent(self, event):
        if event.modifiers() & Qt.KeyboardModifier.ControlModifier:
            self.setZoom(self.zoom * (1.3 if event.angleDelta().y() > 0 else 1 / 1.3))
        else:
            self.offset -= event.angleDelta().y() / 120 * self.span * 0.1
            self.update_view()
        event.accept()

    def paintEvent(self, event):
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        p.fillRect(self.rect(), QColor("#e7eaf2" if self.light else "#141923"))
        text = QColor("#303847" if self.light else "#c3cad8")
        p.setPen(text)
        for i in range(9):
            t = self.offset + self.span * i / 8
            x = self.x(t)
            p.drawLine(round(x), 24, round(x), 31)
            p.drawText(
                QRectF(max(0, min(self.width() - 90, x - 45)), 2, 90, 20),
                Qt.AlignmentFlag.AlignCenter,
                timecode(t) if self.span < 16 else timecode(t).split(".")[0],
            )
        lane = QRectF(16, 37, max(1, self.width() - 32), 80)
        p.fillRect(lane, QColor("#31425b"))
        p.save()
        p.setClipRect(lane)
        for key, image in self.images.items():
            x = self.x(key)
            w = max(70, (self.width() - 32) / 8)
            p.drawImage(QRectF(x - w / 2, 37, w, 80), image)
        for a, b in self.cuts:
            r = QRectF(self.x(a), 37, self.x(b) - self.x(a), 80)
            p.fillRect(r, QColor(190, 45, 65, 160))
            p.setPen(QPen(QColor("#ef8294"), 1))
            p.drawRect(r)
        if self.end > self.start:
            r = QRectF(self.x(self.start), 37, self.x(self.end) - self.x(self.start), 80)
            p.fillRect(r, QColor(119, 104, 229, 80))
            p.setPen(QPen(QColor("#b3a7ff"), 2))
            p.drawRect(r)
        p.restore()
        for value, label in [(self.start, "I"), (self.end, "O")]:
            x = self.x(value)
            if 8 <= x <= self.width() - 8:
                p.fillRect(QRectF(x - 7, 120, 14, 24), QColor("#7768df"))
                p.setPen(QColor("white"))
                p.drawText(QRectF(x - 7, 120, 14, 24), Qt.AlignmentFlag.AlignCenter, label)
        x = self.x(self.position)
        if 16 <= x <= self.width() - 16:
            p.setPen(QPen(QColor("#f1c35f"), 2))
            p.drawLine(round(x), 28, round(x), 148)
        p.end()


class HoverPreview(QFrame):
    def __init__(self, parent):
        super().__init__(parent)
        self.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setStyleSheet(
            "QFrame {background:#1b2230;border:1px solid #65718a;border-radius:6px;} QLabel {color:#f1f4fa;border:0;}"
        )
        layout = QVBoxLayout(self)
        layout.setContentsMargins(6, 6, 6, 6)
        self.image = QLabel("Önizleme hazırlanıyor…")
        self.image.setFixedSize(192, 108)
        self.image.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(self.image)
        self.label = QLabel()
        self.label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(self.label)

    def display(self, seconds, image=None):
        self.label.setText(timecode(seconds))
        self.image.clear()
        if image is not None:
            self.image.setPixmap(QPixmap.fromImage(image))
        else:
            self.image.setText("Önizleme hazırlanıyor…")

    def locate(self, point):
        parent = self.parentWidget()
        point = parent.mapFromGlobal(point)
        rect = parent.contentsRect()
        self.adjustSize()
        x = max(rect.left(), min(point.x() - self.width() // 2, rect.right() - self.width()))
        y = max(rect.top(), min(point.y() - self.height() - 18, rect.bottom() - self.height()))
        self.move(QPoint(x, y))
        self.show()
        self.raise_()
