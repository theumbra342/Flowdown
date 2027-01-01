"""Independent CloseShare file/folder transfer window."""

import os
import threading

from welcome import translate
from PySide6.QtCore import QTimer, Qt, QByteArray
from PySide6.QtGui import QImage, QPixmap, QPainter
from PySide6.QtSvg import QSvgRenderer
from PySide6.QtWidgets import (
    QVBoxLayout,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QListWidget,
    QListWidgetItem,
    QFileDialog,
    QMessageBox,
    QTableWidget,
    QTableWidgetItem,
    QHeaderView,
    QAbstractItemView,
    QComboBox,
    QSpinBox,
)
import core
from window_ui import AppWindow


class DropList(QListWidget):
    def __init__(self, callback):
        super().__init__()
        self.callback = callback
        self.setAcceptDrops(True)

    def dragEnterEvent(self, event):
        if event.mimeData().hasUrls() and all(u.isLocalFile() for u in event.mimeData().urls()):
            event.acceptProposedAction()

    def dragMoveEvent(self, event):
        self.dragEnterEvent(event)

    def dropEvent(self, event):
        urls = event.mimeData().urls()
        if urls and all(u.isLocalFile() for u in urls):
            self.callback([u.toLocalFile() for u in urls])
            event.acceptProposedAction()


class TransferDialog(AppWindow):
    def __init__(self, server, parent=None):
        super().__init__(parent, persistent=True)
        self.server = server
        self.scan_thread = None
        self.scan_error = ""
        self.last_files = None
        self.last_history = None
        self.last_pairing = None
        self.setWindowTitle("Flowdown • CloseShare")
        self.resize(900, 830)
        layout = QVBoxLayout(self)
        intro = QLabel("CloseShare • Dosya ve klasör aktarımı")
        intro.setObjectName("sectionTitle")
        layout.addWidget(intro)
        info = QLabel(
            "Diğer cihazda CloseShare’ı aç. İki cihaz aynı Wi-Fi/modemde olmalı.\nBilgisayardaki QR kodunu diğer cihazda okut veya eşleştirme bağlantısını kullan."
        )
        info.setWordWrap(True)
        layout.addWidget(info)
        self.pairing = QLabel()
        self.pairing.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        self.pairing.setWordWrap(True)
        layout.addWidget(self.pairing)
        pairing_row = QHBoxLayout()
        self.qr_image = QLabel()
        self.qr_image.setFixedSize(220, 220)
        pairing_row.addWidget(self.qr_image)
        pairing_controls = QVBoxLayout()
        self.address = QComboBox()
        self.address.currentIndexChanged.connect(self.update_qr)
        pairing_controls.addWidget(self.address)
        port_row = QHBoxLayout()
        port_row.addWidget(QLabel("Port (paylaşım kapalıyken değiştir):"))
        self.port_input = QSpinBox()
        self.port_input.setRange(1, 65535)
        self.port_input.setValue(self.server.port)
        port_row.addWidget(self.port_input)
        pairing_controls.addLayout(port_row)
        copy = QPushButton("Eşleştirme bağlantısını kopyala")
        copy.clicked.connect(self.copy_pairing)
        pairing_controls.addWidget(copy)
        pairing_controls.addStretch()
        pairing_row.addLayout(pairing_controls, 1)
        layout.addLayout(pairing_row)
        row = QHBoxLayout()
        self.toggle = QPushButton()
        self.toggle.clicked.connect(self.toggle_server)
        row.addWidget(self.toggle)
        self.add = QPushButton("Dosya ekle")
        self.add.clicked.connect(self.add_files)
        row.addWidget(self.add)
        self.add_folder = QPushButton("Klasör ekle")
        self.add_folder.clicked.connect(self.add_directory)
        row.addWidget(self.add_folder)
        layout.addLayout(row)
        layout.addWidget(QLabel("Dosya ve klasörleri aşağıdaki listeye sürükleyip bırakabilirsin."))
        self.files = DropList(self.add_paths)
        self.files.setSelectionMode(QAbstractItemView.SelectionMode.ExtendedSelection)
        layout.addWidget(self.files, 1)
        row = QHBoxLayout()
        self.remove = QPushButton("Seçilenleri kaldır")
        self.remove.clicked.connect(self.remove_selected)
        row.addWidget(self.remove)
        clear = QPushButton("Listeyi temizle")
        clear.clicked.connect(self.clear)
        row.addWidget(clear)
        opened = QPushButton("Gelenler klasörünü aç")
        opened.clicked.connect(self.open_folder)
        row.addWidget(opened)
        layout.addLayout(row)
        label = QLabel("Aktarımlar")
        label.setObjectName("sectionTitle")
        layout.addWidget(label)
        self.history = QTableWidget(0, 5)
        self.history.setHorizontalHeaderLabels(["Öğe", "Yön", "İlerleme", "Durum", "Doğrulama"])
        self.history.horizontalHeader().setSectionResizeMode(0, QHeaderView.ResizeMode.Stretch)
        self.history.setSelectionBehavior(QAbstractItemView.SelectionBehavior.SelectRows)
        self.history.setSelectionMode(QAbstractItemView.SelectionMode.SingleSelection)
        self.history.setEditTriggers(QAbstractItemView.EditTrigger.NoEditTriggers)
        layout.addWidget(self.history, 1)
        for column, width in ((1, 95), (2, 175), (3, 110), (4, 150)):
            self.history.setColumnWidth(column, width)
        row = QHBoxLayout()
        self.cancel = QPushButton("Seçili aktarımı iptal et")
        self.cancel.clicked.connect(self.cancel_selected)
        row.addWidget(self.cancel)
        self.pause = QPushButton("Duraklat")
        self.pause.clicked.connect(self.pause_selected)
        row.addWidget(self.pause)
        self.resume = QPushButton("Devam et")
        self.resume.clicked.connect(self.resume_selected)
        row.addWidget(self.resume)
        row.addStretch()
        layout.addLayout(row)
        self.status = QLabel()
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setWordWrap(True)
        layout.addWidget(self.status)
        note = QLabel(
            "Diğer cihazda listeyi yenile → dosya/klasörleri seç → Seçilenleri al.\nDiğer cihazdan da bilgisayara dosya veya klasör gönderebilirsin. Pencereyi kapatmak aktarımı durdurmaz."
        )
        note.setWordWrap(True)
        note.setObjectName("muted")
        layout.addWidget(note)
        self.timer = QTimer(self)
        self.timer.timeout.connect(self.refresh)
        self.timer.start(400)
        self.refresh()

    def toggle_server(self):
        if self.server.running:
            self.server.stop()
        else:
            try:
                self.server.port = self.port_input.value()
                self.server.start()
            except (ValueError, OSError) as e:
                QMessageBox.warning(self, "Aktarım açılamadı", str(e))
        self.refresh()

    def add_files(self):
        paths, _ = QFileDialog.getOpenFileNames(self, "Cihaza paylaşılacak dosyalar")
        self.add_paths(paths)

    def add_directory(self):
        path = QFileDialog.getExistingDirectory(self, "Alt klasörleriyle paylaşılacak klasör")
        if path:
            self.add_paths([path])

    def add_paths(self, paths):
        if not paths or self.scan_thread and self.scan_thread.is_alive():
            return
        self.scan_error = ""
        self.status.setText("Paylaşım listesi hazırlanıyor…")

        def run():
            errors = []
            for path in paths:
                try:
                    self.server.add(path)
                except (ValueError, OSError) as error:
                    errors.append(str(error))
            self.scan_error = "\n".join(errors)[:600]

        self.scan_thread = threading.Thread(target=run, daemon=True)
        self.scan_thread.start()
        self.refresh()

    def remove_selected(self):
        for item in self.files.selectedItems():
            self.server.remove(item.data(Qt.ItemDataRole.UserRole))
        self.refresh()

    def clear(self):
        self.server.clear()
        self.refresh()

    def cancel_selected(self):
        row = self.history.currentRow()
        if row >= 0:
            self.server.cancel(self.history.item(row, 0).data(Qt.ItemDataRole.UserRole))
        self.refresh()

    def pause_selected(self):
        row = self.history.currentRow()
        if row >= 0:
            self.server.pause(self.history.item(row, 0).data(Qt.ItemDataRole.UserRole))
        self.refresh()

    def resume_selected(self):
        row = self.history.currentRow()
        if row >= 0:
            self.server.resume(self.history.item(row, 0).data(Qt.ItemDataRole.UserRole))
        self.refresh()

    def open_folder(self):
        self.server.folder.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            os.startfile(str(self.server.folder))

    def refresh(self):
        active = self.server.running
        self.port_input.setEnabled(not active)

        language = getattr(self.owner, "language", "tr")
        self.toggle.setText(
            translate("Paylaşımı durdur" if active else "CloseShare’ı başlat", language)
        )
        pairings = self.server.pairings()
        uris = [p["uri"] for p in pairings]
        if uris != [self.address.itemData(i) for i in range(self.address.count())]:
            selected = self.address.currentData()
            self.address.blockSignals(True)
            self.address.clear()
            for p in pairings:
                self.address.addItem(p["host"] + " : " + str(self.server.port), p["uri"])
            index = self.address.findData(selected)
            self.address.setCurrentIndex(max(0, index))
            self.address.blockSignals(False)
        self.qr_image.setVisible(active)
        self.address.setVisible(active)
        self.update_qr()
        self.pairing.setText(
            (
                "Eşleştirme kodu: "
                + self.server.code
                + " • Port: "
                + str(self.server.port)
                + " • QR kodunu diğer cihazda okut."
            )
            if active
            else "Paylaşım kapalı. Başlattığında yeni bir QR kodu oluşur."
        )
        self.pairing.setText(translate(self.pairing.text(), language))
        items = self.server.items()
        if items != self.last_files:
            selected = {i.data(Qt.ItemDataRole.UserRole) for i in self.files.selectedItems()}
            self.files.clear()
            for entry in items:
                text = (
                    ("Klasör • " if entry["kind"] == "folder" else "Dosya • ")
                    + entry["name"]
                    + " • "
                    + core.human_bytes(entry["size"])
                    + (f" • {entry['count']} öğe" if entry["kind"] == "folder" else "")
                )
                item = QListWidgetItem(text)
                item.setData(Qt.ItemDataRole.UserRole, entry["id"])
                self.files.addItem(item)
                item.setSelected(entry["id"] in selected)
            self.last_files = items
        jobs = self.server.history()
        if jobs != self.last_history:
            row = self.history.currentRow()
            selected = (
                self.history.item(row, 0).data(Qt.ItemDataRole.UserRole) if row >= 0 else None
            )
            self.history.setRowCount(len(jobs))
            labels = {
                "running": "Aktarılıyor",
                "complete": "Tamamlandı",
                "cancelled": "İptal edildi",
                "failed": "Hata",
                "paused": "Duraklatıldı",
                "waiting": "İstemci bekleniyor",
                "interrupted": "Bağlantı kesildi · devam bekliyor",
            }
            for row, job in enumerate(jobs):
                values = [
                    job["name"],
                    "Cihaza" if job["direction"] == "send" else "Bilgisayara",
                    core.human_bytes(job["done"]) + " / " + core.human_bytes(job["total"]),
                    labels[job["status"]],
                    "SHA-256 onaylandı"
                    if job["confirmed"]
                    else "Diğer cihazda kontrol et"
                    if job["status"] == "complete"
                    else "—",
                ]
                for col, value in enumerate(values):
                    cell = QTableWidgetItem(value)
                    cell.setToolTip(job["error"])
                    self.history.setItem(row, col, cell)
                self.history.item(row, 0).setData(Qt.ItemDataRole.UserRole, job["id"])
                if job["id"] == selected:
                    self.history.selectRow(row)
            self.last_history = jobs
        selected = self.history.currentRow()
        self.cancel.setEnabled(
            selected >= 0 and selected < len(jobs) and jobs[selected]["status"] == "running"
        )
        current = jobs[selected] if selected >= 0 and selected < len(jobs) else {}
        self.pause.setEnabled(
            current.get("resumable", False) and current.get("status") in ("running", "waiting")
        )
        self.resume.setEnabled(
            current.get("resumable", False) and current.get("status") in ("paused", "interrupted")
        )
        scanning = self.scan_thread is not None and self.scan_thread.is_alive()
        self.add.setEnabled(not scanning)
        self.add_folder.setEnabled(not scanning)
        self.remove.setEnabled(bool(self.files.selectedItems()) and not scanning)
        self.status.setText(
            "Paylaşım listesi hazırlanıyor…"
            if scanning
            else self.scan_error or translate(self.server.status, language)
        )

    def update_qr(self):
        uri = self.address.currentData() if self.server.running else None
        if uri == self.last_pairing:
            return
        self.last_pairing = uri
        self.qr_image.clear()
        if not uri:
            return
        try:
            renderer = QSvgRenderer(QByteArray(self.server.qr(uri).encode("utf-8")))
            image = QImage(440, 440, QImage.Format.Format_ARGB32)
            image.fill(Qt.GlobalColor.white)
            painter = QPainter(image)
            renderer.render(painter)
            painter.end()
            self.qr_image.setPixmap(
                QPixmap.fromImage(image).scaled(
                    220,
                    220,
                    Qt.AspectRatioMode.KeepAspectRatio,
                    Qt.TransformationMode.SmoothTransformation,
                )
            )
        except (ValueError, OSError) as error:
            self.status.setText(str(error))

    def copy_pairing(self):
        from PySide6.QtWidgets import QApplication

        uri = self.address.currentData()
        if uri and self.server.running:
            QApplication.clipboard().setText(uri)
