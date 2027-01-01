"""Asynchronously load small icons for the optional image gallery."""

from collections import OrderedDict
from pathlib import Path

from PySide6.QtCore import QCoreApplication, QIdentityProxyModel, Qt, QTimer, Slot
from PySide6.QtGui import QIcon, QPixmap

from image_export import read_scaled_image
from ui_worker import FunctionWorker


class GalleryThumbnails(QIdentityProxyModel):
    def __init__(self, parent, safe_path):
        super().__init__(parent)
        self.safe_path = safe_path
        self.enabled = False
        self.cache = OrderedDict()
        self.pending = OrderedDict()
        self.loading = set()
        self.worker = None
        self.timer = QTimer(self, interval=20, singleShot=True)
        self.timer.timeout.connect(self.load_batch)

    def data(self, index, role=Qt.ItemDataRole.DisplayRole):
        if self.enabled and role == Qt.ItemDataRole.DecorationRole and index.isValid():
            source = self.sourceModel()
            row = self.mapToSource(index)
            if not source.isDir(row):
                info = source.fileInfo(row)
                key = (info.filePath(), info.lastModified().toMSecsSinceEpoch(), info.size())
                if key in self.cache:
                    self.cache.move_to_end(key)
                    if self.cache[key] is not None:
                        return self.cache[key]
                elif key not in self.loading:
                    self.pending[key] = None
                    self.pending.move_to_end(key)
                    if len(self.pending) > 128:
                        self.pending.popitem(last=False)
                    if self.worker is None and not self.timer.isActive():
                        self.timer.start()
        return super().data(index, role)

    def show_thumbnails(self, enabled):
        self.enabled = enabled
        if not enabled:
            self.discard_pending()
            self.cache.clear()

    def discard_pending(self):
        self.timer.stop()
        self.pending.clear()
        if self.worker is not None:
            self.worker.cancel.set()

    def load_batch(self):
        if self.worker is not None or not self.pending or not self.enabled:
            return
        keys = [self.pending.popitem(last=False)[0] for _ in range(min(6, len(self.pending)))]
        self.loading.update(keys)

        def load(worker):
            result = []
            for key in keys:
                if worker.cancel.is_set():
                    break
                path = self.safe_path(Path(key[0]))
                result.append((key, read_scaled_image(path, 112) if path else None))
            return result

        self.worker = FunctionWorker(load, self)
        self.worker.done.connect(self.loaded)
        self.worker.finished.connect(self.batch_finished)
        QCoreApplication.instance().aboutToQuit.connect(self.worker.wait)
        self.worker.start()

    @Slot(object)
    def loaded(self, result):
        if not self.enabled or self.sourceModel() is None:
            return
        for key, image in result:
            self.cache[key] = (
                QIcon(QPixmap.fromImage(image))
                if image is not None and not image.isNull()
                else None
            )
            if len(self.cache) > 160:
                self.cache.popitem(last=False)
            index = self.mapFromSource(self.sourceModel().index(key[0]))
            if index.isValid():
                self.dataChanged.emit(index, index, [Qt.ItemDataRole.DecorationRole])

    @Slot()
    def batch_finished(self):
        self.loading.clear()
        self.worker.deleteLater()
        self.worker = None
        if self.enabled and self.pending:
            self.timer.start()
