"""Browse and manage the browser's saved image folders."""

import re
import os
import json
import hashlib
import subprocess
import stat
import time
from pathlib import Path

from PySide6.QtCore import (
    QCoreApplication,
    QDir,
    QEvent,
    QPoint,
    QSize,
    QStandardPaths,
    Qt,
    QTimer,
    QUrl,
    Slot,
)
from PySide6.QtGui import QCursor, QDesktopServices, QKeySequence, QPixmap, QShortcut
from PySide6.QtWidgets import (
    QAbstractItemView,
    QApplication,
    QDialog,
    QDialogButtonBox,
    QFileDialog,
    QFileSystemModel,
    QFrame,
    QProgressBar,
    QHBoxLayout,
    QInputDialog,
    QLabel,
    QListView,
    QListWidget,
    QListWidgetItem,
    QMessageBox,
    QPushButton,
    QSplitter,
    QTreeView,
    QVBoxLayout,
)

from extension_files import move_to_trash
from image_export import export_images, image_order, read_scaled_image
from image_gallery import GalleryThumbnails
from ui_worker import FunctionWorker


IMAGE_SUFFIXES = {
    ".avif",
    ".bmp",
    ".gif",
    ".ico",
    ".jpeg",
    ".jpg",
    ".jxl",
    ".png",
    ".svg",
    ".tif",
    ".tiff",
    ".webp",
}
INVALID_FOLDER_NAME = re.compile(
    r'[<>:"/\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)', re.I
)


def image_download_root():
    downloads = QStandardPaths.writableLocation(QStandardPaths.StandardLocation.DownloadLocation)
    return Path(downloads) / "AkışGörsel-Debug"


def folder_identity(folder):
    info = folder.stat(follow_symlinks=False)
    if not stat.S_ISDIR(info.st_mode) or folder.resolve(strict=True) != folder:
        raise OSError("Klasörün konumu değişti. Klasörü yeniden seç.")
    return info.st_dev, info.st_ino


def verify_folder(folder, original):
    if folder_identity(folder) != original:
        raise OSError("Seçilen klasör değişti. Klasörü yeniden seç.")


class ImageLibrary(QFrame):
    def __init__(self, parent=None, share=None):
        super().__init__(parent)
        self.setObjectName("card")
        self.root = image_download_root()
        self.model = None
        self.share = share
        self.export_worker = None
        self.preview_worker = None
        self.preview_path = None
        self.preview_loading = None
        layout = QVBoxLayout(self)
        layout.setContentsMargins(22, 18, 22, 18)
        heading = QLabel("Kayıtlı görseller")
        heading.setObjectName("sectionTitle")
        header = QHBoxLayout()
        header.addWidget(heading)
        header.addStretch()
        self.browser_button = self.add_action(
            header, "Flowdown Images Tarayıcısı’nı aç", self.launch_browser
        )
        self.browser_button.setStyleSheet(
            "QPushButton { background: #23864e; color: white; border: none; padding: 9px 16px; border-radius: 8px; }"
            "QPushButton:hover { background: #197441; }"
        )
        layout.addLayout(header)
        self.browser_state = Path(os.getenv("LOCALAPPDATA", Path.home())) / "AkisGorsel-Debug"
        self.progress_text = QLabel()
        self.progress_text.setWordWrap(True)
        self.progress_text.setTextFormat(Qt.TextFormat.PlainText)
        self.progress_bar = QProgressBar()
        self.progress_bar.setAccessibleName("Klasöre kaydedilen görseller")
        self.progress_bar.setTextVisible(False)
        self.progress_bar.setRange(0, 1)
        self.progress_bar.setValue(0)
        self.progress_bar.setFixedHeight(9)
        self.progress_bar.setStyleSheet(
            "QProgressBar { background: #797f8433; border: 0; border-radius: 4px; }"
            "QProgressBar::chunk { background: #35bf72; border-radius: 4px; }"
        )
        layout.addWidget(self.progress_text)
        layout.addWidget(self.progress_bar)
        self.progress_timer = QTimer(self, interval=350)
        self.progress_timer.timeout.connect(self.sync_progress)
        self.last_progress = None
        self.show_folder_progress("", 0, 1)
        self.notice = QLabel("Tarayıcıyı aç, bir sayfada F2 ile görsel seç ve İndir’e bas.")
        self.notice.setObjectName("muted")
        self.notice.setWordWrap(True)
        layout.addWidget(self.notice)
        actions = QHBoxLayout()
        self.folder_actions = (
            self.add_action(actions, "Klasörü aç", self.open_folder),
            self.add_action(actions, "Adını değiştir", self.rename_folder),
            self.add_action(actions, "Sil", self.delete_folder),
        )
        self.export_button = self.add_action(actions, "CBZ / PDF", self.export_selection)
        self.share_button = self.add_action(actions, "CloseShare", self.share_selection)
        actions.addStretch()
        self.gallery_toggle = QPushButton("Küçük resimler", self, checkable=True)
        self.gallery_toggle.toggled.connect(self.toggle_gallery)
        actions.addWidget(self.gallery_toggle)
        layout.addLayout(actions)
        self.tree = QTreeView()
        self.tree.setAccessibleName("Görsel klasörleri ve dosyaları")
        self.tree.setHeaderHidden(True)
        self.tree.setUniformRowHeights(True)
        self.tree.setSelectionMode(QAbstractItemView.SelectionMode.ExtendedSelection)
        self.tree.doubleClicked.connect(self.open_image)
        self.tree.setMouseTracking(True)
        self.tree.viewport().setMouseTracking(True)
        self.tree.entered.connect(self.queue_preview)
        self.tree.viewportEntered.connect(self.hide_preview)
        self.tree.viewport().installEventFilter(self)
        for scrollbar in (self.tree.verticalScrollBar(), self.tree.horizontalScrollBar()):
            scrollbar.valueChanged.connect(self.hide_preview)
        self.gallery = QListView()
        self.gallery.setAccessibleName("Klasördeki küçük resimler")
        self.gallery.setViewMode(QListView.ViewMode.IconMode)
        self.gallery.setResizeMode(QListView.ResizeMode.Adjust)
        self.gallery.setLayoutMode(QListView.LayoutMode.Batched)
        self.gallery.setMovement(QListView.Movement.Static)
        self.gallery.setUniformItemSizes(True)
        self.gallery.setIconSize(QSize(112, 92))
        self.gallery.setGridSize(QSize(138, 122))
        self.gallery.setSelectionMode(QAbstractItemView.SelectionMode.ExtendedSelection)
        self.thumbnails = GalleryThumbnails(self.gallery, self.safe_path)
        self.gallery.setModel(self.thumbnails)
        self.gallery.selectionModel().selectionChanged.connect(self.update_actions)
        self.gallery.doubleClicked.connect(self.open_gallery_item)
        self.selection_view = self.tree
        for view in (self.tree, self.gallery):
            view.installEventFilter(self)
            for key, action in (("Delete", self.delete_folder), ("F2", self.rename_folder)):
                shortcut = QShortcut(QKeySequence(key), view)
                shortcut.setContext(Qt.ShortcutContext.WidgetWithChildrenShortcut)
                shortcut.activated.connect(action)
        split = QSplitter(Qt.Orientation.Horizontal)
        split.addWidget(self.tree)
        split.addWidget(self.gallery)
        split.setStretchFactor(0, 1)
        split.setStretchFactor(1, 3)
        split.setCollapsible(0, False)
        split.setCollapsible(1, False)
        self.tree.hide()
        self.gallery.hide()
        layout.addWidget(split, 1)
        self.preview = QLabel(self, Qt.WindowType.ToolTip)
        self.preview.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.preview.setStyleSheet("background: #202124; border: 1px solid #555; padding: 4px;")
        self.preview_timer = QTimer(self, interval=220, singleShot=True)
        self.preview_timer.timeout.connect(self.show_preview)
        self.update_actions()
        # The model watches existing files. Check separately for creation of the root.
        self.root_timer = QTimer(self, interval=1500)
        self.root_timer.timeout.connect(self.sync_root)

    def launch_browser(self):
        directory = Path(__file__).resolve().parents[1] / "image-browser"
        exe = directory / "AkisGorsel.exe"
        try:
            self.browser_state.mkdir(parents=True, exist_ok=True)
            env = os.environ.copy()
            env.pop("ELECTRON_RUN_AS_NODE", None)
            env["FLOWDOWN_UI_STATE"] = str(getattr(self.window(), "folder", self.browser_state))
            self.browser_process = subprocess.Popen(
                [str(exe), "--state-dir=" + str(self.browser_state)],
                cwd=directory,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            QTimer.singleShot(2500, self.check_browser)
        except OSError as error:
            QMessageBox.warning(self, "Flowdown Images açılamadı", str(error))

    def check_browser(self):
        if self.browser_process.poll() not in (None, 0):
            self.notice.setText("Görsel tarayıcısı başlatılamadı. Program dosyalarını kontrol et.")

    def progress_folder(self):
        folder = self.selected_folder()
        if not folder and self.gallery_toggle.isChecked() and self.tree.currentIndex().isValid():
            folder = self.row_path(self.tree.currentIndex())
            if folder and folder.is_file():
                folder = folder.parent
        if folder and folder.parent == self.root:
            return folder

    def read_progress(self, file):
        if not file.is_file() or file.stat().st_size > 4096:
            return None
        data = json.loads(file.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return None
        name = data["name"]
        counts = [data[key] for key in ("saved", "total", "duplicates", "failed")]
        if (
            not isinstance(name, str)
            or not 1 <= len(name) <= 96
            or not all(type(n) is int and 0 <= n <= 400 for n in counts)
        ):
            return None
        saved, total, duplicates, failed = counts
        if not total or saved + duplicates + failed > total:
            return None
        if data["status"] == "running" and time.time() - data["updated"] / 1000 > 180:
            data["status"] = "interrupted"
        return data

    def browser_download_active(self):
        # The browser and GUI run independently, including while the gallery is hidden.
        try:
            data = self.read_progress(self.browser_state / "image-progress.json")
            return bool(data and data.get("status") == "running")
        except (OSError, ValueError, KeyError, TypeError):
            return True

    def sync_progress(self):
        try:
            folder = self.progress_folder()
            data = self.read_progress(self.browser_state / "image-progress.json")
            if folder and (not data or data["name"] != folder.name):
                key = hashlib.sha256(folder.name.encode("utf-8")).hexdigest()
                data = self.read_progress(self.browser_state / "folders" / (key + ".json"))
                if not data or data["name"] != folder.name:
                    # Folders created before the browser split have no original target count.
                    stamp = (folder, folder.stat().st_mtime_ns)
                    if self.last_progress != stamp:
                        count = sum(
                            1
                            for child in folder.iterdir()
                            if child.suffix.lower() in IMAGE_SUFFIXES
                            and not child.is_symlink()
                            and child.is_file()
                        )
                        self.show_folder_progress(
                            f"{folder.name}  •  {count} kayıtlı görsel", int(count > 0), 1
                        )
                        self.last_progress = stamp
                    return
            if data == self.last_progress:
                return
            self.last_progress = data
            if not data:
                self.show_folder_progress("", 0, 1)
                return
            saved, total = data["saved"], data["total"]
            duplicates, failed = data["duplicates"], data["failed"]
            label = {
                "running": "İndiriliyor",
                "finished": "Tamamlandı",
                "stopped": "Durduruldu",
                "interrupted": "Kesildi",
                "error": "Hata",
            }.get(data["status"], "Görseller")
            if failed and data["status"] == "finished":
                label = "Eksik tamamlandı"
            message = f"{data['name']}  •  {saved} / {total} görsel kaydedildi  •  {label}"
            if duplicates:
                message += f"  •  {duplicates} yinelenen atlandı"
            if failed:
                message += f"  •  {failed} başarısız"
            self.show_folder_progress(message, saved, max(1, total - duplicates))
        except (OSError, ValueError, KeyError, TypeError, OverflowError):
            return

    def show_folder_progress(self, message, saved, total):
        self.progress_text.setVisible(bool(message))
        self.progress_bar.setVisible(bool(message))
        self.progress_text.setText(message)
        self.progress_text.setToolTip(message)
        self.progress_bar.setRange(0, total)
        self.progress_bar.setValue(saved)
        self.progress_bar.setAccessibleDescription(message)

    def showEvent(self, event):
        super().showEvent(event)
        self.sync_root()
        self.toggle_gallery(self.gallery_toggle.isChecked())
        self.root_timer.start()
        self.sync_progress()
        self.progress_timer.start()

    def hideEvent(self, event):
        self.root_timer.stop()
        self.progress_timer.stop()
        self.hide_preview()
        self.thumbnails.show_thumbnails(False)
        super().hideEvent(event)

    def sync_root(self):
        available = self.root.is_dir()
        if available and self.model is None:
            model = QFileSystemModel(self)
            model.setFilter(
                QDir.Filter.AllDirs
                | QDir.Filter.Files
                | QDir.Filter.NoDotAndDotDot
                | QDir.Filter.NoSymLinks
            )
            model.setNameFilters(["*" + suffix for suffix in sorted(IMAGE_SUFFIXES)])
            model.setNameFilterDisables(False)
            model.setOption(QFileSystemModel.Option.DontUseCustomDirectoryIcons)
            self.model = model
            self.tree.setModel(model)
            self.tree.selectionModel().selectionChanged.connect(self.update_actions)
            self.tree.selectionModel().selectionChanged.connect(self.sync_progress)
            self.tree.selectionModel().currentChanged.connect(self.update_gallery_root)
            self.tree.setRootIndex(model.setRootPath(str(self.root)))
            for column in range(1, model.columnCount()):
                self.tree.hideColumn(column)
            self.tree.show()
            self.thumbnails.setSourceModel(model)
            self.toggle_gallery(self.gallery_toggle.isChecked())
            self.notice.setText("Önizleme için görselin üzerine gel. Açmak için çift tıkla.")
        elif not available and self.model is not None:
            self.tree.hide()
            self.thumbnails.setSourceModel(None)
            self.tree.setModel(None)
            self.model.deleteLater()
            self.model = None
            self.toggle_gallery(False)
            self.update_actions()
            self.notice.setText("Tarayıcıyı aç, bir sayfada F2 ile görsel seç ve İndir’e bas.")

    def add_action(self, layout, label, callback):
        button = QPushButton(label, self)
        button.clicked.connect(callback)
        layout.addWidget(button)
        return button

    def selected(self):
        if self.selection_view is self.gallery and self.gallery.isVisible():
            return [
                self.thumbnails.mapToSource(index)
                for index in self.gallery.selectionModel().selectedIndexes()
            ]
        return self.tree.selectionModel().selectedRows() if self.model is not None else []

    def toggle_gallery(self, enabled):
        visible = enabled and self.model is not None
        self.thumbnails.show_thumbnails(visible)
        if visible:
            self.update_gallery_root(self.tree.currentIndex())
        else:
            self.selection_view = self.tree
        self.gallery.setVisible(visible)
        self.update_actions()

    def update_gallery_root(self, index):
        if not self.thumbnails.enabled or self.model is None:
            return
        root = (
            (index if self.model.isDir(index) else index.parent())
            if index.isValid()
            else self.tree.rootIndex()
        )
        gallery_root = self.thumbnails.mapFromSource(root)
        if self.gallery.rootIndex() != gallery_root:
            self.thumbnails.discard_pending()
            self.gallery.clearSelection()
            self.gallery.setRootIndex(gallery_root)

    def open_gallery_item(self, index):
        row = self.thumbnails.mapToSource(index)
        if self.model.isDir(row):
            self.tree.setCurrentIndex(row)
            self.tree.expand(row)
            self.gallery.setFocus()
        else:
            self.open_image(row)

    def update_actions(self):
        rows = self.selected()
        folder = len(rows) == 1 and self.model.isDir(rows[0])
        for button in self.folder_actions:
            button.setEnabled(folder)
        self.export_button.setEnabled(bool(rows) and self.export_worker is None)
        self.share_button.setEnabled(bool(rows) and self.share is not None)
        self.gallery_toggle.setEnabled(self.model is not None)

    def safe_path(self, path):
        try:
            root = self.root.parent.resolve() / self.root.name
            resolved = path.resolve(strict=True)
            relative = path.relative_to(self.root)
            if relative.parts and resolved == root / relative:
                return resolved
        except (OSError, RuntimeError, ValueError):
            pass

    def row_path(self, index):
        if index.isValid() and self.model is not None:
            return self.safe_path(Path(self.model.filePath(index)))

    def selected_folder(self):
        rows = self.selected()
        if len(rows) == 1 and self.model.isDir(rows[0]):
            return self.row_path(rows[0])

    def open_image(self, index):
        if not index.isValid() or self.model is None or self.model.isDir(index):
            return
        image = self.row_path(index)
        if (
            not image
            or not image.is_file()
            or image.suffix.lower() not in IMAGE_SUFFIXES
            or not QDesktopServices.openUrl(QUrl.fromLocalFile(str(image)))
        ):
            self.notice.setText("Görsel açılamadı. Dosyanın klasörde durduğunu kontrol et.")

    def open_folder(self):
        folder = self.selected_folder()
        if folder and not QDesktopServices.openUrl(QUrl.fromLocalFile(str(folder))):
            self.notice.setText("Klasör açılamadı.")

    def folder_download_active(self, folder):
        root = self.root.parent.resolve() / self.root.name
        for parent in (folder, *folder.parents):
            if parent == root:
                break
            try:
                active = (parent / ".akis-image-active").stat().st_mtime
            except FileNotFoundError:
                continue
            if time.time() - active < 180:
                return True
        return False

    def edit_folder(self, operation):
        if self.export_worker is not None:
            self.notice.setText("Görsel çıktısı tamamlanınca klasörü değiştirebilirsin.")
            return
        folder = self.selected_folder()
        if not folder:
            return
        self.hide_preview()
        try:
            if self.folder_download_active(folder):
                self.notice.setText("Görsel indirmesi sürüyor. Bitince tekrar dene.")
                return
            operation(folder, folder_identity(folder))
        except OSError as error:
            self.notice.setText(f"Klasör işlemi tamamlanamadı. {error}")

    def rename_folder(self):
        def rename(folder, original):
            name, accepted = QInputDialog.getText(
                self, "Klasörün adını değiştir", "Yeni ad", text=folder.name
            )
            if not accepted or name == folder.name:
                return
            if not name or len(name) > 255 or INVALID_FOLDER_NAME.search(name):
                self.notice.setText("Windows’ta geçerli bir klasör adı yaz.")
                return
            verify_folder(folder, original)
            destination = folder.with_name(name)
            if destination.exists() and (destination != folder or not destination.samefile(folder)):
                self.notice.setText("Bu adla bir dosya veya klasör var.")
                return
            folder.rename(destination)
            self.notice.setText(f"Klasörün adı değiştirildi. {name}")

        self.edit_folder(rename)

    def delete_folder(self):
        def delete(folder, original):
            yes, no = QMessageBox.StandardButton.Yes, QMessageBox.StandardButton.No
            confirmed = QMessageBox.question(
                self,
                "Görsel klasörünü sil",
                f"“{folder.name}” ve içindekiler Geri Dönüşüm Kutusu’na gönderilsin mi?",
                yes | no,
                no,
            )
            if confirmed == yes:
                verify_folder(folder, original)
                move_to_trash(folder)
                self.notice.setText("Klasör Geri Dönüşüm Kutusu’na gönderildi.")

        self.edit_folder(delete)

    def selected_images(self):
        paths = {}
        for index in self.selected():
            path = self.row_path(index)
            if path is None:
                continue
            candidates = path.iterdir() if self.model.isDir(index) else [path]
            for candidate in candidates:
                if (
                    candidate.suffix.lower() in IMAGE_SUFFIXES
                    and not candidate.is_symlink()
                    and candidate.is_file()
                ):
                    paths[candidate] = None
        return sorted(paths, key=lambda path: (str(path.parent).casefold(), image_order(path)))

    def images_for_action(self):
        try:
            paths = self.selected_images()
        except OSError as error:
            self.notice.setText(f"Görseller okunamadı. {error}")
            return []
        if not paths:
            self.notice.setText("Bir görsel veya görsel içeren bir klasör seç.")
        return paths

    def share_selection(self):
        if self.share is None:
            return
        selected = {path for index in self.selected() if (path := self.row_path(index)) is not None}
        paths = sorted(
            (path for path in selected if not any(parent in selected for parent in path.parents)),
            key=lambda path: str(path).casefold(),
        )
        if not paths:
            self.notice.setText("Paylaşmak için bir görsel veya klasör seç.")
            return
        try:
            if any(path.is_dir() and self.folder_download_active(path) for path in paths):
                self.notice.setText(
                    "Görsel indirmesi sürüyor. Klasörü indirme bitince paylaşabilirsin."
                )
                return
        except OSError as error:
            self.notice.setText(f"Klasör paylaşım için hazırlanamadı. {error}")
            return
        self.share(paths)

    def export_selection(self):
        paths = self.images_for_action()
        if not paths:
            return
        dialog = QDialog(self)
        dialog.setWindowTitle("Çıktının sayfa sırası")
        dialog.resize(460, 430)
        layout = QVBoxLayout(dialog)
        layout.addWidget(QLabel("Sıralamayı değiştirmek için görselleri sürükle."))
        pages = QListWidget(dialog)
        pages.setDragDropMode(QAbstractItemView.DragDropMode.InternalMove)
        for path in paths:
            item = QListWidgetItem(f"{path.parent.name} / {path.name}", pages)
            item.setData(Qt.ItemDataRole.UserRole, str(path))
        layout.addWidget(pages)
        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Save | QDialogButtonBox.StandardButton.Cancel
        )
        buttons.button(QDialogButtonBox.StandardButton.Save).setText("Kaydet")
        buttons.button(QDialogButtonBox.StandardButton.Cancel).setText("İptal")
        buttons.accepted.connect(dialog.accept)
        buttons.rejected.connect(dialog.reject)
        layout.addWidget(buttons)
        if not dialog.exec():
            return
        folder = self.selected_folder()
        source = folder or paths[0].parent
        suggested = source.with_name(source.name + ".cbz")
        filename, kind = QFileDialog.getSaveFileName(
            self,
            "Görselleri dışa aktar",
            str(suggested),
            "Çizgi roman arşivi (*.cbz);;PDF belgesi (*.pdf)",
        )
        if not filename:
            return
        destination = Path(filename)
        if destination.suffix.lower() not in {".cbz", ".pdf"}:
            destination = destination.with_name(
                destination.name + (".pdf" if kind.startswith("PDF") else ".cbz")
            )
            if (
                destination.exists()
                and QMessageBox.question(
                    self,
                    "Dosya zaten var",
                    f"“{destination.name}” değiştirilsin mi?",
                    QMessageBox.StandardButton.Yes | QMessageBox.StandardButton.No,
                    QMessageBox.StandardButton.No,
                )
                != QMessageBox.StandardButton.Yes
            ):
                return
        ordered = [
            Path(pages.item(row).data(Qt.ItemDataRole.UserRole)) for row in range(pages.count())
        ]
        worker = FunctionWorker(lambda _: export_images(ordered, destination), self)
        self.export_worker = worker
        self.notice.setText("Görseller dışa aktarılıyor…")
        self.update_actions()
        worker.done.connect(self.export_completed)
        worker.failed.connect(self.export_failed)
        worker.finished.connect(self.export_finished)
        worker.start()

    def export_completed(self, path):
        self.notice.setText(f"Çıktı kaydedildi. {path.name}")

    def export_failed(self, error):
        self.notice.setText(f"Çıktı oluşturulamadı. {error}")

    def export_finished(self):
        self.export_worker.deleteLater()
        self.export_worker = None
        self.update_actions()

    def queue_preview(self, index):
        self.hide_preview()
        if self.model is not None and not self.model.isDir(index):
            self.preview_timer.start()

    def hide_preview(self):
        self.preview_timer.stop()
        self.preview_path = None
        self.preview.hide()

    def show_preview(self):
        pointer = QCursor.pos()
        viewport = self.tree.viewport()
        image = self.row_path(self.tree.indexAt(viewport.mapFromGlobal(pointer)))
        if not image or not image.is_file():
            return
        self.preview_path = image
        if self.preview_worker is not None:
            return
        worker = FunctionWorker(lambda _: (image, read_scaled_image(image, 280)), self)
        self.preview_worker = worker
        self.preview_loading = image
        worker.done.connect(self.preview_ready)
        worker.finished.connect(self.preview_finished)
        QCoreApplication.instance().aboutToQuit.connect(worker.wait)
        worker.start()

    @Slot()
    def preview_finished(self):
        self.preview_worker.deleteLater()
        self.preview_worker = None
        if self.preview_path and self.preview_path != self.preview_loading:
            self.show_preview()

    @Slot(object)
    def preview_ready(self, result):
        image, thumbnail = result
        if image != self.preview_path or thumbnail.isNull():
            return
        pointer = QCursor.pos()
        self.preview.setPixmap(QPixmap.fromImage(thumbnail))
        self.preview.adjustSize()
        bounds = (QApplication.screenAt(pointer) or self.screen()).availableGeometry()
        x = pointer.x() + 20
        if x + self.preview.width() > bounds.right():
            x = pointer.x() - self.preview.width() - 12
        x = min(max(bounds.left(), x), bounds.right() - self.preview.width())
        y = min(max(bounds.top(), pointer.y() + 15), bounds.bottom() - self.preview.height())
        self.preview.move(QPoint(x, y))
        self.preview.show()

    def eventFilter(self, watched, event):
        if watched in (self.tree, self.gallery) and event.type() == QEvent.Type.FocusIn:
            self.selection_view = watched
            self.update_actions()
        if watched == self.tree.viewport() and event.type() in {
            QEvent.Type.Leave,
            QEvent.Type.MouseButtonPress,
        }:
            self.hide_preview()
        return super().eventFilter(watched, event)
