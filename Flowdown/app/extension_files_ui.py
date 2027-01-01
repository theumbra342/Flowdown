"""Small, preview-first local file tool, independent of the download engine."""

from PySide6.QtCore import Qt, Signal, Slot
from PySide6.QtWidgets import (
    QVBoxLayout, QHBoxLayout, QLabel, QPushButton, QLineEdit, QCheckBox,
    QTableWidget, QTableWidgetItem, QHeaderView, QAbstractItemView,
    QFileDialog, QMessageBox, QProgressBar,
)
from window_ui import AppWindow
from ui_worker import FunctionWorker
import extension_files


class FileTask(FunctionWorker):
    progress = Signal(int)


class ExtensionFilesWindow(AppWindow):
    def __init__(self, owner):
        super().__init__(owner)
        self.setWindowTitle('Uzantısız dosyaları MP4 yap')
        self.resize(800, 560)
        self.task = None
        self.plan = None
        self.closing = False
        layout = QVBoxLayout(self)
        hint = QLabel('Uzantısız dosya adlarına .mp4 ekler; video içeriğini dönüştürmez. '
                      'Yalnızca seçilen klasör işlenir, alt klasörlere girilmez.')
        hint.setWordWrap(True)
        layout.addWidget(hint)
        row = QHBoxLayout()
        self.folder = QLineEdit(owner.destination.text())
        self.folder.setReadOnly(True)
        self.folder.setAccessibleName('İşlem klasörü')
        row.addWidget(self.folder, 1)
        self.choose = QPushButton('Klasör seç')
        self.choose.clicked.connect(self.pick_folder)
        row.addWidget(self.choose)
        layout.addLayout(row)
        self.cleanup = QCheckBox('Tüm .aria2 ve 50 MB’tan küçük .part dosyalarını Geri Dönüşüm Kutusu’na taşı')
        self.cleanup.setChecked(True)
        self.cleanup.toggled.connect(self.invalidate)
        layout.addWidget(self.cleanup)
        self.table = QTableWidget(0, 3)
        self.table.setHorizontalHeaderLabels(['Dosya', 'Yapılacak işlem', 'Boyut'])
        self.table.setEditTriggers(QAbstractItemView.EditTrigger.NoEditTriggers)
        self.table.setSelectionBehavior(QAbstractItemView.SelectionBehavior.SelectRows)
        self.table.verticalHeader().hide()
        self.table.horizontalHeader().setSectionResizeMode(0, QHeaderView.ResizeMode.Stretch)
        self.table.horizontalHeader().setSectionResizeMode(1, QHeaderView.ResizeMode.Stretch)
        layout.addWidget(self.table, 1)
        self.status = QLabel('Klasörü seçip Önizle’ye bas.')
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setWordWrap(True)
        layout.addWidget(self.status)
        self.progress = QProgressBar()
        self.progress.hide()
        layout.addWidget(self.progress)
        row = QHBoxLayout()
        self.scan = QPushButton('Önizle')
        self.scan.clicked.connect(self.preview)
        row.addWidget(self.scan)
        row.addStretch()
        self.run = QPushButton('Uygula')
        self.run.setObjectName('primary')
        self.run.setEnabled(False)
        self.run.clicked.connect(self.confirm)
        row.addWidget(self.run)
        self.cancel = QPushButton('Kapat')
        self.cancel.clicked.connect(self.stop_or_close)
        row.addWidget(self.cancel)
        layout.addLayout(row)

    def pick_folder(self):
        folder = QFileDialog.getExistingDirectory(self, 'İşlem klasörü', self.folder.text())
        if folder:
            self.folder.setText(folder)
            self.invalidate()

    def invalidate(self):
        self.plan = None
        self.table.setRowCount(0)
        self.run.setEnabled(False)
        self.status.setText('Klasörü Önizle ile yeniden tara.')

    def reserved(self):
        return extension_files.reserved_paths(self.owner.manager.snapshot())

    def preview(self):
        if self.task:
            return
        self.invalidate()
        try:
            reserved = self.reserved()
        except Exception as error:
            self.failed(str(error))
            return
        folder, cleanup = self.folder.text(), self.cleanup.isChecked()
        self.status.setText('Dosyalar taranıyor…')
        self.progress.setRange(0, 0)
        self.launch(lambda task: extension_files.preview(folder, cleanup, reserved, task.cancel), self.previewed)

    @Slot(object)
    def previewed(self, plan):
        self.plan = plan
        self.table.setRowCount(min(1000, len(plan.entries)))
        for row, entry in enumerate(plan.entries[:1000]):
            action = entry.path.name + '.mp4' if entry.action == 'rename' else 'Geri Dönüşüm Kutusu’na taşı'
            for column, value in enumerate([entry.path.name, action, f'{entry.size / (1024 * 1024):.2f} MB']):
                item = QTableWidgetItem(value)
                item.setToolTip(str(entry.path))
                self.table.setItem(row, column, item)
        rename = sum(entry.action == 'rename' for entry in plan.entries)
        self.status.setText(f'{rename} dosyaya .mp4 eklenecek; {len(plan.entries) - rename} dosya kaldırılacak. '
                            f'{plan.skipped} öğe atlandı (klasör, korunan/erişilemeyen dosya veya ad çakışması).')
        if len(plan.entries) > 1000:
            self.status.setText(self.status.text() + ' Listede ilk 1000 dosya gösteriliyor; işlem tüm listeye uygulanır.')

    def confirm(self):
        if self.task or not self.plan or not self.plan.entries:
            return
        reply = QMessageBox.question(self, 'Dosya işlemlerini uygula',
            'Önizlemedeki dosyaların uzantıları değiştirilecek ve belirtilen geçici dosyalar '
            'Geri Dönüşüm Kutusu’na taşınacak. Devam edilsin mi?',
            QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No, QMessageBox.StandardButton.No)
        if reply == QMessageBox.StandardButton.Yes:
            self.execute()

    def execute(self):
        if self.task or not self.plan or not self.plan.entries:
            return
        try:
            reserved = self.reserved()
        except Exception as error:
            self.failed(str(error))
            return
        plan = self.plan
        self.plan = None
        self.progress.setRange(0, len(plan.entries))
        self.progress.setValue(0)
        self.status.setText('Dosya işlemleri uygulanıyor…')
        self.launch(lambda task: extension_files.apply(plan, reserved, task.cancel, task.progress.emit), self.applied)

    @Slot(object)
    def applied(self, result):
        self.table.setRowCount(0)
        message = (f'{len(result["renamed"])} dosyaya .mp4 eklendi; '
                   f'{len(result["removed"])} dosya Geri Dönüşüm Kutusu’na taşındı; '
                   f'{len(result["errors"])} dosya işlenemedi.')
        if result['cancelled']:
            message += ' İşlem durduruldu; yapılan işlemler korundu.'
        self.status.setText(message)
        self.table.setRowCount(min(1000, len(result['errors'])))
        for row, (path, error) in enumerate(result['errors'][:1000]):
            self.table.setItem(row, 0, QTableWidgetItem(path))
            self.table.setItem(row, 1, QTableWidgetItem(error))

    @Slot(str)
    def failed(self, error):
        self.status.setText('İşlem tamamlanamadı: ' + error)

    def launch(self, fn, done):
        self.task = FileTask(fn, self)
        self.scan.setEnabled(False)
        self.choose.setEnabled(False)
        self.cleanup.setEnabled(False)
        self.run.setEnabled(False)
        self.cancel.setText('Durdur')
        self.progress.show()
        self.task.progress.connect(self.progress.setValue)
        self.task.done.connect(done)
        self.task.failed.connect(self.failed)
        self.task.finished.connect(self.finish_task)
        self.task.start()

    @Slot()
    def finish_task(self):
        self.task.deleteLater()
        self.task = None
        self.scan.setEnabled(True)
        self.choose.setEnabled(True)
        self.cleanup.setEnabled(True)
        self.run.setEnabled(bool(self.plan and self.plan.entries))
        self.cancel.setText('Kapat')
        self.progress.hide()
        if self.closing:
            self.close()

    def stop_or_close(self):
        if self.task:
            self.task.cancel.set()
        else:
            self.close()

    def closeEvent(self, event):
        if self.task:
            self.closing = True
            self.task.cancel.set()
            event.ignore()
            return
        super().closeEvent(event)
