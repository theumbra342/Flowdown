"""Device picker and progress for the built-in LocalSend sender."""

import pathlib
import threading
import urllib.parse
from PySide6.QtCore import QTimer, Qt, QUrl
from PySide6.QtGui import QDesktopServices
from PySide6.QtWidgets import (
    QVBoxLayout,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QLineEdit,
    QSpinBox,
    QListWidget,
    QListWidgetItem,
    QFileDialog,
    QProgressBar,
)
from window_ui import AppWindow
import localsend


class LocalSendDialog(AppWindow):
    def __init__(self, directory, owner=None, paths=()):
        super().__init__(owner)
        self.setWindowTitle("Flowdown • LocalSend")
        self.resize(720, 650)
        self.client = localsend.Client(directory)
        self.paths = []
        self.thread = None
        self.probe_thread = None
        self.error = ""
        self.finished = False
        self.signature = None
        self.closed = False
        layout = QVBoxLayout(self)
        layout.setContentsMargins(24, 24, 24, 24)
        layout.setSpacing(12)
        title = QLabel("Apple ve diğer cihazlara gönder")
        title.setObjectName("sectionTitle")
        layout.addWidget(title)
        note = QLabel(
            "Alıcı iPhone, iPad veya Mac’te LocalSend’i aç; iki cihaz aynı yerel ağda olsun. Cihazı seçip gönder, ardından alıcıda kabul et."
        )
        note.setWordWrap(True)
        layout.addWidget(note)
        link = QPushButton("LocalSend indirme sayfası")
        link.clicked.connect(
            lambda: QDesktopServices.openUrl(QUrl("https://localsend.org/download"))
        )
        layout.addWidget(link, alignment=Qt.AlignmentFlag.AlignLeft)
        row = QHBoxLayout()
        self.pick = QPushButton("Dosya seç")
        self.pick.clicked.connect(self.pick_files)
        row.addWidget(self.pick)
        self.files = QLabel("Henüz dosya seçilmedi")
        self.files.setWordWrap(True)
        row.addWidget(self.files, 1)
        self.clear_files = QPushButton("Temizle")
        self.clear_files.clicked.connect(self.reset_files)
        row.addWidget(self.clear_files)
        layout.addLayout(row)
        layout.addWidget(QLabel("Yakındaki cihazlar"))
        self.devices = QListWidget()
        layout.addWidget(self.devices, 1)
        row = QHBoxLayout()
        self.refresh_button = QPushButton("Cihazları yenile")
        self.refresh_button.clicked.connect(self.refresh_discovery)
        row.addWidget(self.refresh_button)
        row.addStretch()
        layout.addLayout(row)
        row = QHBoxLayout()
        self.address = QLineEdit()
        self.address.setPlaceholderText("Cihaz görünmüyorsa IP adresi")
        row.addWidget(self.address, 1)
        self.port = QSpinBox()
        self.port.setRange(1, 65535)
        self.port.setValue(localsend.PORT)
        self.port.setAccessibleName("LocalSend portu")
        row.addWidget(self.port)
        self.add = QPushButton("IP ile ekle")
        self.add.clicked.connect(self.probe)
        row.addWidget(self.add)
        layout.addLayout(row)
        row = QHBoxLayout()
        row.addWidget(QLabel("Alıcı PIN’i (gerekiyorsa)"))
        self.pin = QLineEdit()
        self.pin.setEchoMode(QLineEdit.EchoMode.Password)
        self.pin.setMaxLength(20)
        row.addWidget(self.pin, 1)
        layout.addLayout(row)
        self.progress = QProgressBar()
        self.progress.setRange(0, 1000)
        self.progress.setValue(0)
        self.progress.setTextVisible(False)
        layout.addWidget(self.progress)
        self.status = QLabel("Cihazlar aranıyor…")
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setWordWrap(True)
        layout.addWidget(self.status)
        row = QHBoxLayout()
        self.send = QPushButton("Seçilen cihaza gönder")
        self.send.setObjectName("primary")
        self.send.clicked.connect(self.start_send)
        row.addWidget(self.send)
        self.cancel = QPushButton("Gönderimi iptal et")
        self.cancel.clicked.connect(self.client.cancel)
        self.cancel.setEnabled(False)
        row.addWidget(self.cancel)
        layout.addLayout(row)
        self.add_paths(paths)
        self.client.start()
        self.timer = QTimer(self)
        self.timer.timeout.connect(self.refresh)
        self.timer.start(250)
        self.refresh()

    def add_paths(self, paths):
        if self.thread and self.thread.is_alive():
            self.present()
            return
        for name in paths:
            p = str(pathlib.Path(name).resolve())
            if pathlib.Path(p).is_file() and p not in self.paths:
                self.paths.append(p)
        self.files.setText(
            str(len(self.paths))
            + " dosya · "
            + ", ".join(pathlib.Path(p).name for p in self.paths[:3])
            if self.paths
            else "Henüz dosya seçilmedi"
        )
        self.files.setToolTip("\n".join(self.paths))

    def pick_files(self):
        paths, _ = QFileDialog.getOpenFileNames(self, "LocalSend ile gönderilecek dosyalar")
        self.add_paths(paths)

    def reset_files(self):
        self.paths = []
        self.add_paths([])

    def refresh_discovery(self):
        self.client.announce()
        self.status.setText("Cihazlar aranıyor…")
        self.signature = None

    def probe(self):
        if self.probe_thread and self.probe_thread.is_alive():
            return
        value = self.address.text().strip()
        port = self.port.value()
        protocol = "https"
        try:
            if "://" in value:
                url = urllib.parse.urlsplit(value)
                if (
                    url.scheme not in ("https", "http")
                    or url.username
                    or url.password
                    or url.path not in ("", "/")
                ):
                    raise ValueError("Yalnız cihazın IP adresini gir.")
                value = url.hostname
                port = url.port or port
                protocol = url.scheme
            address = localsend.host(value)
        except ValueError as error:
            self.status.setText(str(error))
            return
        self.add.setEnabled(False)
        self.error = ""
        self.status.setText("Cihaza bağlanılıyor…")

        def run():
            try:
                self.client.probe(address, port, protocol)
            except (OSError, ValueError) as e:
                self.error = "Cihaz bulunamadı: " + str(e)

        self.probe_thread = threading.Thread(target=run, daemon=True)
        self.probe_thread.start()

    def start_send(self):
        selected = self.devices.currentItem()
        if not selected or not self.paths:
            return
        peer = selected.data(Qt.ItemDataRole.UserRole)
        paths = list(self.paths)
        pin = self.pin.text()
        self.error = ""
        self.finished = False

        def run():
            try:
                self.client.send(peer, paths, pin)
            except (OSError, ValueError) as error:
                self.error = str(error)
            finally:
                self.finished = True

        self.thread = threading.Thread(target=run, daemon=True)
        self.thread.start()
        self.refresh()

    def refresh(self):
        if self.closed:
            return
        busy = self.thread is not None and self.thread.is_alive()
        self.pick.setEnabled(not busy)
        self.clear_files.setEnabled(not busy and bool(self.paths))
        self.send.setEnabled(
            not busy and bool(self.paths) and self.devices.currentItem() is not None
        )
        self.cancel.setEnabled(busy)
        self.pin.setEnabled(not busy)
        self.devices.setEnabled(not busy)
        self.add.setEnabled(not (self.probe_thread and self.probe_thread.is_alive()))
        peers = sorted(self.client.devices(), key=lambda p: p["alias"].lower())
        signature = tuple(
            (p["fingerprint"], p["host"], p["port"], p["alias"], p["protocol"]) for p in peers
        )
        if signature != self.signature and not busy:
            current = self.devices.currentItem()
            selected = current.data(Qt.ItemDataRole.UserRole)["fingerprint"] if current else None
            self.devices.clear()
            for p in peers:
                item = QListWidgetItem(
                    p["alias"]
                    + " · "
                    + p["deviceModel"]
                    + "\n"
                    + p["host"]
                    + ":"
                    + str(p["port"])
                    + " · "
                    + ("TLS ile şifreli" if p["protocol"] == "https" else "HTTP · şifreleme kapalı")
                )
                item.setData(Qt.ItemDataRole.UserRole, p)
                self.devices.addItem(item)
                if p["fingerprint"] == selected:
                    self.devices.setCurrentItem(item)
            if self.devices.count() == 1:
                self.devices.setCurrentRow(0)
            self.signature = signature
        progress = self.client.status()
        status = progress["status"]
        self.progress.setRange(0, 0 if status in ("hashing", "waiting") and busy else 1000)
        if progress["total"]:
            self.progress.setValue(min(1000, int(progress["done"] * 1000 / progress["total"])))
        if self.error:
            self.status.setText(self.error)
        elif progress["message"]:
            self.status.setText(progress["message"])
        elif peers:
            self.status.setText(str(len(peers)) + " cihaz bulundu. Göndermek istediğin cihazı seç.")

    def closeEvent(self, event):
        self.closed = True
        self.timer.stop()
        self.client.close()
        super().closeEvent(event)
