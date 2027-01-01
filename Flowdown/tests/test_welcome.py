import json
import test_queue_controls as fixture
import unittest
import welcome
from PySide6.QtWidgets import QPushButton, QComboBox


class Welcome(unittest.TestCase):
    setUp = fixture.Tests.setUp
    tearDown = fixture.Tests.tearDown

    def test_setup_language_and_replay(self):
        w = self.window
        w.show()
        welcome.launch(w)
        fixture.app.processEvents()
        self.assertEqual(w.settings_button.text(), "Settings")
        dialog = w.setup_dialog
        dialog.findChildren(QComboBox)[0].setCurrentIndex(1)
        button = dialog.findChild(QPushButton)
        button.click()
        self.assertEqual(w.settings_button.text(), "Ayarlar")
        button.click()
        fixture.app.processEvents()
        self.assertTrue(w.tour_dialog.isVisible())
        for _ in welcome.PAGES:
            w.tour_dialog.findChildren(QPushButton)[-1].click()
        self.assertTrue(w.prefs["intro_completed"])
        w.settings_button.click()
        w.language_choice.setCurrentIndex(0)
        w.tour_button.click()
        self.assertTrue(w.tour_dialog.isVisible())
        w.tour_dialog.reject()
        self.assertEqual(w.prefs["language"], "en")
        self.assertEqual(w.settings_button.text(), "Settings")
        self.assertEqual(w.main_tabs.currentIndex(), 0)
        self.assertEqual(w.tour_button.text(), "Show tour")
        self.assertEqual(w.language_choice.currentText(), "English")
        self.assertEqual(w.table.horizontalHeaderItem(0).text(), "File")
        w.open_transfer()
        self.assertEqual(w.transfer_dialog.toggle.text(), "Start CloseShare")
        w.transfer_dialog.close()

        saved = json.loads(w.prefs_path.read_text(encoding="utf-8"))
        self.assertTrue(saved["intro_completed"])
        self.assertEqual(saved["language"], "en")

    def test_completed_intro_is_not_replayed_on_launch(self):
        from unittest.mock import patch

        w = self.window
        w.prefs["intro_completed"] = True
        with patch.object(welcome, "setup") as setup:
            welcome.launch(w)
            w.show()
            fixture.app.processEvents()
            setup.assert_not_called()
        self.assertEqual(w.settings_button.text(), "Settings")
        w.settings_button.click()
        fixture.app.processEvents()
        self.assertEqual(w.tour_button.text(), "Show tour")
        w.settings.close()

    def test_english_error_dialog_preserves_video_and_tool_output(self):
        from PySide6.QtWidgets import QLabel, QTextEdit

        from PySide6.QtCore import QTimer

        w = self.window
        w.show()
        welcome.launch(w)
        fixture.app.processEvents()
        w.setup_dialog.reject()
        message = "Ses veya görüntü izi manifest süresini tamamlamıyor; eksik çıktı yayımlanmadı."
        job = fixture.Tests.add(self, "title", "error")
        job.error = message
        job.diagnostic = "Bağımsız iz havuzları: görüntü=6, ses=2. Ortak hız sınırı korunuyor."
        job.log = ["[12:34] FFmpeg: stream start time unknown", message]
        w.refresh()
        w.selected_id = job.id
        w.details()
        fixture.app.processEvents()
        dialog = w._download_details[job.id]
        contents = dialog.findChild(QTextEdit).toPlainText()
        self.assertIn("Status: Error", contents)
        self.assertIn("video=6, audio=2", contents)
        self.assertIn("manifest", contents)
        self.assertIn(job.title, contents)
        self.assertNotIn("eksik çıktı", contents)
        self.assertEqual(job.error, message)
        self.assertEqual(
            welcome.diagnostic_text("[12:34] FFmpeg: stream start time unknown", "en"),
            "[12:34] FFmpeg: stream start time unknown",
        )
        buttons = {b.text() for b in dialog.findChildren(QPushButton)}
        self.assertTrue({"Copy", "Refresh link", "Retry"} <= buttons, buttons)
        for label in dialog.findChildren(QLabel):
            self.assertNotRegex(label.text(), "[şğüıİçö]")
        w.language_choice.setCurrentIndex(1)
        dialog.findChild(QTimer, "download-details-refresh").timeout.emit()
        self.assertIn(message, dialog.findChild(QTextEdit).toPlainText())
        dialog.close()
