import os, sys, pathlib, tempfile, unittest

os.environ["QT_QPA_PLATFORM"] = "offscreen"
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "app"))
from PySide6.QtWidgets import QApplication, QPushButton, QTextEdit
from PySide6.QtCore import Qt
from PySide6.QtTest import QTest
from unittest.mock import patch
import main, core

app = QApplication.instance() or QApplication([])


class Tests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        self.window = main.Main(self.root / "state", manager=main.core.Manager(self.root / "state"))
        self.window.manager.parallel = 0
        self.window.show()
        app.processEvents()

    def tearDown(self):
        self.window.close()
        self.window.pool.waitForDone(5000)
        app.processEvents()
        self.temp.cleanup()

    def add(self, identifier, status="paused"):
        p = self.root / (identifier + ".mp4")
        p.write_bytes(b"fixture")
        job = core.Job(
            identifier,
            "https://example.org/video",
            "direct",
            p.name,
            str(self.root),
            p.name,
            status=status,
        )
        job.path = str(p)
        with self.window.manager.lock:
            self.window.manager.jobs.append(job)
        return job

    def test_video_actions_follow_reused_rows(self):
        self.add("one", "complete")
        second = self.add("two", "complete")
        w = self.window
        w.refresh()
        controls = w.table.cellWidget(0, 7)
        with w.manager.lock:
            w.manager.jobs.reverse()
        w.refresh()
        self.assertTrue(controls.watch.isVisible())
        self.assertTrue(controls.cut.isVisible())
        self.assertLessEqual(controls.cut.geometry().right(), controls.width())
        with (
            patch.object(w, "show_video") as cut,
            patch.object(main.QDesktopServices, "openUrl", return_value=True) as play,
        ):
            controls.watch.click()
            controls.cut.click()
            cut.assert_called_once_with(second.path)
            self.assertEqual(
                pathlib.Path(play.call_args.args[0].toLocalFile()), pathlib.Path(second.path)
            )

    def test_retry_selected_errors_survives_refresh(self):
        self.add("one", "error")
        self.add("two", "paused")
        self.add("three", "error")
        w = self.window
        w.refresh()
        w.table.selectAll()
        w.refresh()
        self.assertEqual(len(w.table.selectionModel().selectedRows()), 3)
        with patch.object(w.manager, "action") as action:
            w.batch_buttons["retry"].click()
            self.assertEqual(
                [c.args for c in action.call_args_list], [("one", "resume"), ("three", "resume")]
            )

    def test_paste_profile_starts_only_matching_quality(self):
        w = self.window
        w.prefs["quick_profile"] = {"height": 720, "folder": str(self.root), "container": "mp4"}
        result = {
            "title": "Fixture",
            "kind": "video",
            "choices": [{"height": 1080, "label": "1080p"}, {"height": 720, "label": "720p"}],
        }

        def dispatch(fn, success, failure):
            success(result)

        with (
            patch.object(w, "dispatch", dispatch),
            patch.object(w, "add_job") as add,
            patch.object(main.QApplication, "clipboard") as clipboard,
        ):
            clipboard.return_value.text.return_value = "https://example.org/video"
            w.quick_button.click()
            add.assert_called_once()
            self.assertEqual(w.quality.currentData()["height"], 720)
            self.assertEqual(w.container.currentData(), "mp4")
            self.assertEqual(w.destination.text(), str(self.root))
            result["choices"].pop()
            w.quick_button.click()
            add.assert_called_once()
            self.assertTrue(w.enqueue.isEnabled())

    def test_profile_uses_quality_not_site_format_id(self):
        profile = {"height": 720, "format": "old"}
        choices = [{"height": 1080}, {"height": 720, "format": "new"}]
        self.assertEqual(main.profile_index(choices, profile), 1)
        self.assertIsNone(main.profile_index(choices[:1], profile))

    def test_only_file_is_selected_after_refresh_and_can_be_removed(self):
        job = self.add("one", "complete")
        w = self.window
        w.refresh()
        for _ in range(5):
            w.refresh()
            app.processEvents()
        self.assertEqual(w.chosen()["id"], job.id)
        self.assertEqual(w.table.selectionModel().selectedRows()[0].row(), 0)
        self.assertTrue(w.remove_button.isEnabled())
        w.remove_button.trigger()
        self.assertEqual(w.manager.snapshot(), [])

    def test_removed_row_selects_remaining_file_and_progress_click_selects(self):
        first = self.add("first", "complete")
        second = self.add("second", "complete")
        w = self.window
        w.selected_id = second.id
        w.refresh()
        w.remove_button.trigger()
        self.assertEqual(w.chosen()["id"], first.id)
        self.assertTrue(w.remove_button.isEnabled())
        self.add("third")
        w.refresh()
        item = w.table.item(1, 2)
        QTest.mouseClick(
            w.table.viewport(), Qt.MouseButton.LeftButton, pos=w.table.visualItemRect(item).center()
        )
        app.processEvents()
        self.assertEqual(w.chosen()["id"], "third")

    def test_row_icons_target_current_job_after_reorder(self):
        self.add("first")
        self.add("second")
        w = self.window
        w.refresh()
        controls = w.table.cellWidget(0, 7)
        self.assertEqual(controls.pause.text(), "")
        self.assertEqual(controls.resume.text(), "")
        self.assertTrue(controls.resume.isEnabled())
        self.assertFalse(controls.pause.isEnabled())
        with w.manager.lock:
            w.manager.jobs.reverse()
        w.refresh()
        with patch.object(w.manager, "action") as action:
            controls.resume.click()
            action.assert_called_once_with("second", "resume")

    def test_double_click_opens_default_app_and_cut_button_opens_editor(self):
        job = self.add("movie", "complete")
        w = self.window
        w.refresh()
        self.assertEqual(w.open_button.text(), "Videoyu kes")
        self.assertFalse(any(b.text() == "Tablete paylaş" for b in w.findChildren(QPushButton)))
        with patch.object(main.QDesktopServices, "openUrl", return_value=True) as opened:
            w.table.doubleClicked.emit(w.table.model().index(0, 0))
            self.assertEqual(
                pathlib.Path(opened.call_args[0][0].toLocalFile()), pathlib.Path(job.path)
            )
        with patch.object(w, "show_video") as cut:
            w.open_button.click()
            cut.assert_called_once_with(job.path)
        with patch.object(w, "open_localsend") as send:
            w.localsend_button.trigger()
            send.assert_called_once_with([job.path])

    def test_error_click_opens_live_details_without_duplicate_windows(self):
        self.add("normal", "paused")
        job = self.add("failed", "error")
        job.error = "HTTP 410: yayın bağlantısının süresi doldu"
        job.log = ["Kalite seçildi", "Sunucu bağlantıyı reddetti"]
        w = self.window
        w.refresh()
        w.table.clicked.emit(w.table.model().index(0, 0))
        self.assertFalse(getattr(w, "_download_details", {}))
        item = w.table.item(1, 2)
        QTest.mouseClick(
            w.table.viewport(), Qt.MouseButton.LeftButton, pos=w.table.visualItemRect(item).center()
        )
        app.processEvents()
        dialog = w._download_details[job.id]
        text = dialog.findChild(QTextEdit).toPlainText()
        self.assertIn(job.error, text)
        if main.DEBUG:
            self.assertIn(job.log[-1], text)
        else:
            self.assertNotIn(job.log[-1], text)
        w.table.doubleClicked.emit(w.table.model().index(1, 0))
        self.assertEqual(len(w._download_details), 1)
        self.assertIs(w._download_details[job.id], dialog)
        dialog.close()
        QTest.qWait(10)
        self.assertFalse(w._download_details)

    def test_delete_removes_selected_download_but_keeps_video_file(self):
        first = self.add("keep", "complete")
        second = self.add("remove", "complete")
        w = self.window
        w.selected_id = second.id
        w.refresh()
        w.activateWindow()
        w.table.setFocus()
        app.processEvents()
        QTest.keyClick(w.table, Qt.Key.Key_Delete)
        app.processEvents()
        self.assertEqual([job["id"] for job in w.manager.snapshot()], [first.id])
        self.assertEqual(w.chosen()["id"], first.id)
        self.assertTrue(pathlib.Path(second.path).exists())
        QTest.keyClick(w.table, Qt.Key.Key_Delete)
        app.processEvents()
        self.assertEqual(w.manager.snapshot(), [])
        self.assertTrue(pathlib.Path(first.path).exists())

    def test_delete_in_text_fields_does_not_remove_download(self):
        job = self.add("keep", "complete")
        w = self.window
        w.refresh()
        w.activateWindow()
        for field in (w.url, w.search):
            field.setText("keep")
            field.setFocus()
            field.setCursorPosition(0)
            app.processEvents()
            QTest.keyClick(field, Qt.Key.Key_Delete)
            app.processEvents()
            self.assertEqual(field.text(), "eep")
            self.assertEqual([item["id"] for item in w.manager.snapshot()], [job.id])

    def test_delete_does_not_remove_active_download(self):
        self.add("running", "active")
        w = self.window
        w.refresh()
        w.activateWindow()
        w.table.setFocus()
        app.processEvents()
        self.assertFalse(w.remove_button.isEnabled())
        with patch.object(w.manager, "action") as action:
            QTest.keyClick(w.table, Qt.Key.Key_Delete)
            app.processEvents()
            action.assert_not_called()
        self.assertEqual(len(w.manager.snapshot()), 1)

    def test_live_finish_icon_fits_row_and_targets_current_job(self):
        job = self.add("live", "paused")
        job.live = True
        job.recorded_seconds = 65
        w = self.window
        w.refresh()
        app.processEvents()
        controls = w.table.cellWidget(0, 7)
        self.assertTrue(controls.finish.isVisible())
        self.assertTrue(controls.finish.isEnabled())
        self.assertEqual(w.table.columnWidth(7), 120)
        self.assertLessEqual(controls.finish.geometry().right(), controls.width())
        with patch.object(w.manager, "action") as action:
            controls.finish.click()
            action.assert_called_once_with("live", "finish")
        job.live_finish = True
        w.refresh()
        self.assertFalse(controls.finish.isEnabled())
        job.live = False
        w.refresh()
        self.assertFalse(controls.finish.isVisible())
        self.assertEqual(w.table.columnWidth(7), 88)


if __name__ == "__main__":
    unittest.main(verbosity=2)
