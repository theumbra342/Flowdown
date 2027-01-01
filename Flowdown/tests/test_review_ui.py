import test_queue_controls as fixture

app = fixture.app
from unittest.mock import patch
from types import SimpleNamespace
import time
import unittest
import core
import download_service
from PySide6.QtCore import QTimer


class ReviewUI(unittest.TestCase):
    setUp = fixture.Tests.setUp
    tearDown = fixture.Tests.tearDown
    add = fixture.Tests.add

    def preview(self, kind="direct", title="file.zip"):
        w = self.window
        w.url.setText("https://example.org/file.zip")
        w.destination.setText(str(self.root))
        result = dict(
            kind=kind,
            title=title,
            filename="file.zip",
            url=w.url.text(),
            mime="application/zip",
            size=123456,
            choices=[{"label": "720p", "height": 720, "format": "demo"}],
        )
        with patch.object(
            w,
            "dispatch",
            lambda fn, ok, bad: ok(result) if fn.__name__ == "analyze_with_session" else None,
        ):
            w.start_analysis()
        app.processEvents()
        return w

    def test_preview(self):
        self.add("queued-item", "paused")
        w = self.window
        w.refresh()
        w.resize(920, 680)
        self.preview()
        for kind in ["direct", "video"]:
            self.preview(kind, "Uzun başlıklı dosya " * 25)
            for width, height in [(920, 680), (1366, 720), (1120, 840), (1280, 960)]:
                w.resize(width, height)
                app.processEvents()
                for control in [w.enqueue, w.quality]:
                    self.assertTrue(control.isVisible())
                    node = control.parentWidget()
                    while node:
                        self.assertTrue(
                            node.rect().contains(control.mapTo(node, control.rect().bottomRight())),
                            (
                                kind,
                                width,
                                height,
                                control.text() if control == w.enqueue else "quality",
                                node.objectName(),
                            ),
                        )
                        node = node.parentWidget()
                self.assertEqual(w.container.isVisible(), kind == "video")
                self.assertNotIn(w.destination.text(), w.download_overview.text())
                if kind == "direct":
                    self.assertNotIn("Ses:", w.download_overview.text())

    def test_retry_settings_only(self):
        w = self.preview()
        with patch.object(w, "save_settings", side_effect=OSError("test settings")):
            w.add_job()
            self.assertEqual(len(w.manager.snapshot()), 1)
            retry = w.download_help.findChildren(
                __import__("PySide6.QtWidgets", fromlist=["QPushButton"]).QPushButton
            )
            action = next(button for button in retry if button.objectName() == "recovery-retry")
            action.click()
            self.assertEqual(len(w.manager.snapshot()), 1)

    def test_filter_footer(self):
        self.add("active-one", "active")
        self.add("paused-two", "paused")
        w = self.window
        w.status_filter.setCurrentIndex(w.status_filter.findData("paused"))
        w.refresh()
        self.assertEqual(w.table.rowCount(), 1)
        self.assertNotIn("Hazır", w.footer.text())

    def test_shutdown_blockers(self):
        w = self.window
        fake = SimpleNamespace(remote=True, status=lambda **kw: dict(power={}))
        with (
            patch.object(w, "manager", fake),
            patch.object(w, "update_disk_info"),
            patch.object(fake, "call", create=True) as rpc,
        ):
            for field, prop in [
                ("image_library", "export_worker"),
                ("extension_files_window", "task"),
            ]:
                with patch.object(w, field, SimpleNamespace(**{prop: object()}), create=True):
                    w.process_features([])
                    rpc.assert_called_with("busy", {"busy": True})

    def test_an_explicit_add_has_one_request_id(self):
        c = download_service.Client.__new__(download_service.Client)
        with patch.object(c, "call", return_value={"id": "x"}) as rpc:
            for _ in range(2):
                c.add({}, {}, self.root)
            ids = [arg.args[1].get("request_id") for arg in rpc.call_args_list]
            self.assertTrue(all(ids))
            self.assertNotEqual(*ids)

    def test_slow_status_does_not_block(self):
        w = self.window
        hit = []
        w.timer.stop()
        w.manager.remote = True
        snapshot = w.manager.snapshot

        def delayed():
            time.sleep(0.55)
            return snapshot()

        try:
            with (
                patch.object(w.manager, "snapshot", side_effect=delayed),
                patch.object(w, "sync_download_settings"),
                patch.object(w, "process_features"),
            ):
                QTimer.singleShot(10, lambda: hit.append(time.monotonic()))
                now = time.monotonic()
                w.refresh()
                w.refresh()
                while not hit and time.monotonic() - now < 2:
                    app.processEvents()
                    time.sleep(0.002)
                self.assertLess(hit[0] - now, 0.25)
        finally:
            w.manager.remote = False
            w.pool.waitForDone(3000)
            app.processEvents()
