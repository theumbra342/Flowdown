"""Download table selection, drawing and row actions."""

import pathlib
from PySide6.QtCore import QItemSelectionModel, Qt, QPointF, QSize
from PySide6.QtGui import QColor, QIcon, QPixmap, QPainter, QPolygonF
from PySide6.QtWidgets import (
    QWidget,
    QHBoxLayout,
    QVBoxLayout,
    QLabel,
    QProgressBar,
    QToolButton,
    QTableWidgetItem,
)
import themes
from queue_presenter import STATUS, present_job
from welcome import translate


def is_video(job):
    return job["status"] == "complete" and pathlib.Path(job.get("path") or "").suffix.lower() in {
        ".mp4",
        ".mkv",
        ".webm",
        ".mov",
        ".avi",
        ".m4v",
        ".ts",
        ".mpeg",
        ".mpg",
        ".m2ts",
        ".flv",
        ".wmv",
        ".3gp",
        ".ogv",
    }


BATCH = {"pause": {"active", "queued"}, "resume": {"paused"}, "retry": {"error", "cancelled"}}


class DownloadQueueUI:
    def click_download(self, index):
        if not index.isValid():
            return
        if len(self.table.selectionModel().selectedRows()) == 1:
            job = self.chosen()
            if job and job["status"] == "error":
                self.details()

    def select_job(self):
        rows = self.table.selectionModel().selectedRows()
        row = self.table.currentRow()
        if row not in {index.row() for index in rows}:
            row = rows[0].row() if rows else -1
        self.selected_id = (
            self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)
            if row >= 0 and self.table.item(row, 0)
            else None
        )
        self.update_actions()

    def selected_jobs(self, jobs):
        ids = {
            index.data(Qt.ItemDataRole.UserRole)
            for index in self.table.selectionModel().selectedRows()
        }
        return [job for job in jobs if job["id"] in ids]

    def apply_selection(self, operation):
        selected = self.selected_jobs(
            self.visible_jobs if getattr(self.manager, "remote", False) else self.manager.snapshot()
        )
        ids = [job["id"] for job in selected if job["status"] in BATCH[operation]]
        action = "resume" if operation == "retry" else operation
        try:
            if getattr(self.manager, "remote", False):
                self.manager.call("bulk_action", {"ids": ids, "action": action})
            else:
                for identifier in ids:
                    self.manager.action(identifier, action)
        except Exception as error:
            self.notice.setText(str(error))
        self.refresh()

    def chosen(self, jobs=None):
        if jobs is None:
            jobs = (
                self.visible_jobs
                if getattr(self.manager, "remote", False)
                else self.manager.snapshot()
            )
        return next((job for job in jobs if job["id"] == self.selected_id), None)

    def update_actions(self, jobs=None):
        if jobs is None:
            jobs = (
                self.visible_jobs
                if getattr(self.manager, "remote", False)
                else self.manager.snapshot()
            )
        selected = self.selected_jobs(jobs)
        for action, button in self.batch_buttons.items():
            button.setEnabled(any(job["status"] in BATCH[action] for job in selected))
        j = self.chosen(jobs) if len(selected) == 1 else None
        status = j["status"] if j else ""
        exists = bool(j and j.get("path") and pathlib.Path(j["path"]).is_file())
        video = exists and is_video(j)
        self.cancel_button.setEnabled(status in ("active", "queued", "paused", "merging"))
        self.remove_button.setEnabled(status in ("paused", "error", "cancelled", "complete"))
        self.open_button.setEnabled(status == "complete" and video)
        self.send_button.setEnabled(status == "complete" and exists)
        self.localsend_button.setEnabled(status == "complete" and exists)
        self.external_button.setEnabled(status == "complete" and exists)
        self.job_settings_button.setEnabled(
            bool(j)
            and getattr(self.manager, "remote", False)
            and status in ("queued", "paused", "error", "cancelled")
        )
        self.details_button.setEnabled(j is not None)
        self.renew_button.setEnabled(
            bool(j)
            and status in ("paused", "error", "cancelled")
            and j["id"] not in self.renewing
            and not j.get("live")
        )

    def queue_icon(self, kind):
        cache = getattr(self, "_queue_icons", {})
        key = (self.theme, kind)
        if key in cache:
            return cache[key]
        icon = QIcon()
        for mode, color in (
            (QIcon.Mode.Normal, themes.THEMES[self.theme]["text"]),
            (QIcon.Mode.Disabled, themes.THEMES[self.theme]["muted"]),
        ):
            image = QPixmap(40, 40)
            image.fill(Qt.GlobalColor.transparent)
            draw = QPainter(image)
            draw.setRenderHint(QPainter.RenderHint.Antialiasing)
            draw.setPen(Qt.PenStyle.NoPen)
            draw.setBrush(QColor(color))
            if kind == "pause":
                draw.drawRoundedRect(11, 9, 6, 22, 1, 1)
                draw.drawRoundedRect(23, 9, 6, 22, 1, 1)
            elif kind == "stop":
                draw.drawRoundedRect(10, 10, 20, 20, 2, 2)
            else:
                draw.drawPolygon(QPolygonF([QPointF(13, 8), QPointF(32, 20), QPointF(13, 32)]))
            draw.end()
            icon.addPixmap(image, mode)
        cache[key] = icon
        self._queue_icons = cache
        return icon

    def video_action(self, identifier, cut):
        job = next(
            (
                j
                for j in (
                    self.visible_jobs
                    if getattr(self.manager, "remote", False)
                    else self.manager.snapshot()
                )
                if j["id"] == identifier
            ),
            None,
        )
        if not job or not is_video(job):
            return
        if not pathlib.Path(job["path"]).is_file():
            self.notice.setText("Video taşınmış veya silinmiş.")
        elif cut:
            self.show_video(job["path"])
        else:
            from PySide6.QtCore import QUrl
            from PySide6.QtGui import QDesktopServices

            if not QDesktopServices.openUrl(QUrl.fromLocalFile(job["path"])):
                self.notice.setText("Video oynatıcı açılamadı.")

    def row_controls(self, row, job):
        controls = self.table.cellWidget(row, 7)
        if controls is None:
            controls = QWidget()
            buttons = QHBoxLayout(controls)
            buttons.setContentsMargins(6, 0, 6, 0)
            buttons.setSpacing(4)
            controls.pause = QToolButton()
            controls.resume = QToolButton()
            controls.finish = QToolButton()
            for button, label in (
                (controls.pause, "Duraklat"),
                (controls.resume, "Devam / tekrar dene"),
                (controls.finish, "Kaydı bitir ve kaydet"),
            ):
                button.setIconSize(QSize(18, 18))
                button.setFixedSize(32, 32)
                button.setStyleSheet("padding:4px; min-height:0;")
                button.setToolTip(translate(label, self.language))
                button.setAccessibleName(label)
                buttons.addWidget(button)
            controls.watch = QToolButton()
            controls.cut = QToolButton()
            for button, label in ((controls.watch, "İzle"), (controls.cut, "Kes")):
                button.setText(translate(label, self.language))
                button.setAccessibleName(label)
                button.setFixedSize(47, 32)
                button.setStyleSheet("padding: 2px; min-height: 0;")
                buttons.addWidget(button)
            controls.watch.clicked.connect(lambda _: self.video_action(controls.job_id, False))
            controls.cut.clicked.connect(lambda _: self.video_action(controls.job_id, True))
            controls.pause.clicked.connect(lambda _, c=controls: self.job_action("pause", c.job_id))
            controls.resume.clicked.connect(
                lambda _, c=controls: self.job_action("resume", c.job_id)
            )
            controls.finish.clicked.connect(
                lambda _, c=controls: self.job_action("finish", c.job_id)
            )
            self.table.setCellWidget(row, 7, controls)
        if getattr(controls, "theme", None) != self.theme:
            controls.pause.setIcon(self.queue_icon("pause"))
            controls.resume.setIcon(self.queue_icon("play"))
            controls.finish.setIcon(self.queue_icon("stop"))
            controls.theme = self.theme
        controls.job_id = job["id"]
        video = is_video(job)
        controls.watch.setVisible(video)
        controls.cut.setVisible(video)
        controls.pause.setVisible(not video)
        controls.resume.setVisible(not video)
        controls.finish.setVisible(job.get("live", False) and not video)
        controls.finish.setEnabled(
            job.get("live", False)
            and not job.get("live_finish")
            and job["status"] not in ("complete", "merging", "pausing", "cancelling")
        )
        controls.pause.setEnabled(job["status"] in ("active", "queued", "merging"))
        controls.resume.setEnabled(job["status"] in ("paused", "error", "cancelled"))

    def render_queue(self, jobs):
        blocked = self.table.blockSignals(True)
        try:
            self._render_queue_rows(jobs)
        finally:
            self.table.blockSignals(blocked)

    def _render_queue_rows(self, jobs):
        selected = {job["id"] for job in self.selected_jobs(jobs)}
        if self.selected_id not in selected:
            selected = {self.selected_id}
        current = self.table.currentRow()
        previous = self.table.item(current, 0) if current >= 0 else None
        restore = (
            len(jobs) != self.table.rowCount()
            or not previous
            or previous.data(Qt.ItemDataRole.UserRole) != self.selected_id
            or any(
                self.table.item(i, 0).data(Qt.ItemDataRole.UserRole) != job["id"]
                for i, job in enumerate(jobs)
            )
        )
        if restore:
            self.table.clearSelection()
        self.table.setColumnWidth(7, 120 if any(j.get("live") or is_video(j) for j in jobs) else 88)
        self.table.setRowCount(len(jobs))
        for row, j in enumerate(jobs):
            cached = self.table.item(row, 0)
            if (
                not restore
                and cached is not None
                and getattr(cached, "_last_job", None) == (self.theme, self.language, j)
            ):
                continue
            display = present_job(j)
            values = display.values
            if self.language == "en":
                values[1] = (
                    translate(values[1], self.language)
                    .replace("Planlandı ", "Scheduled ")
                    .replace("● Canlı kayıt", "● Live recording")
                    .replace(" • oto", " • auto")
                )
                values[4] = values[4].replace("/sn", "/s")
            for col, value in enumerate(values):
                item = self.table.item(row, col)
                if item is None:
                    item = QTableWidgetItem()
                    self.table.setItem(row, col, item)
                item.setText("" if col == 2 else value)
                item.setToolTip(display.tooltip)
                if col == 0:
                    item.setData(Qt.ItemDataRole.UserRole, j["id"])
                    item._last_job = (self.theme, self.language, j.copy())
                if col == 1:
                    item.setForeground(QColor(themes.THEMES[self.theme][display.color]))
            progress = self.table.cellWidget(row, 2)
            if progress is None:
                progress = QWidget()
                progress.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
                pl = QVBoxLayout(progress)
                pl.setContentsMargins(10, 10, 10, 10)
                pl.setSpacing(5)
                label = QLabel()
                label.setObjectName("muted")
                bar = QProgressBar()
                bar.setRange(0, 1000)
                bar.setTextVisible(False)
                pl.addWidget(label)
                pl.addWidget(bar)
                progress.value_label = label
                progress.bar = bar
                self.table.setCellWidget(row, 2, progress)
            progress.value_label.setText(translate(display.progress_label, self.language))
            progress.bar.setValue(display.progress_value)
            progress.setToolTip(
                j["error"]
                if j["status"] == "error"
                else translate(STATUS.get(j["status"], ""), self.language)
            )
            self.table.setRowHeight(row, 66)
            self.row_controls(row, j)
            if restore and j["id"] in selected:
                flags = QItemSelectionModel.SelectionFlag
                self.table.selectionModel().select(
                    self.table.model().index(row, 0), flags.Select | flags.Rows
                )
            if restore and j["id"] == self.selected_id:
                self.table.setCurrentCell(row, 0, QItemSelectionModel.SelectionFlag.NoUpdate)
