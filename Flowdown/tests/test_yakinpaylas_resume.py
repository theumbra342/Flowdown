import os, sys, pathlib, tempfile, unittest, socket, struct, hashlib, time, json, uuid

os.environ["QT_QPA_PLATFORM"] = "offscreen"
BASE = pathlib.Path(__file__).resolve().parent
ARTIFACTS = pathlib.Path(os.getenv("AKIS_TEST_OUTPUT_ROOT", str(BASE)))
ROOT = BASE.parent if (BASE.parent / "app").is_dir() else BASE / "indir"
sys.path.insert(0, str(ROOT / "app"))
import yakinpaylas_bridge
from PySide6.QtWidgets import QApplication
from transfer_ui import TransferDialog
from PySide6.QtGui import QImage

app = QApplication.instance() or QApplication([])
from PySide6.QtGui import QFontDatabase, QFont

QFontDatabase.addApplicationFont("C:/Windows/Fonts/segoeui.ttf")
app.setFont(QFont("Segoe UI", 10))


def exact(s, n):
    result = b""
    while len(result) < n:
        block = s.recv(n - len(result))
        if not block:
            raise EOFError()
        result += block
    return result


def txt(s):
    return exact(s, struct.unpack(">i", exact(s, 4))[0]).decode()


def text(s):
    b = s.encode()
    return struct.pack(">i", len(b)) + b


class Integration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=ARTIFACTS)
        self.root = pathlib.Path(self.temp.name)
        self.server = yakinpaylas_bridge.Server(self.root / "incoming", 0, "127.0.0.1")
        self.server.start()
        self.port = self.server._state["port"]

    def tearDown(self):
        self.server.close()
        self.temp.cleanup()

    def connect(self, op):
        s = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        s.settimeout(5)
        s.sendall(struct.pack(">i", 0x59503130) + text(self.server.code))
        self.assertEqual(exact(s, 1), b"\x01")
        s.sendall(bytes([op]))
        return s

    def test_original_download_hooks_and_bidirectional_file_transfer(self):
        source = self.root / "Türkçe video.bin"
        data = bytes(range(256)) * 4096
        source.write_bytes(data)
        identifier = self.server.add(source, id="download-job")
        self.assertEqual(self.server.items()[0]["id"], identifier)
        with self.connect(2) as s:
            s.sendall(text(identifier))
            size = struct.unpack(">q", exact(s, 8))[0]
            received = exact(s, size)
            self.assertEqual(received, data)
            self.assertEqual(exact(s, 32), hashlib.sha256(data).digest())
        with self.connect(3) as s:
            s.sendall(
                text("Tablet.bin")
                + struct.pack(">q", len(data))
                + data
                + hashlib.sha256(data).digest()
            )
            self.assertEqual(exact(s, 1), b"\x01")
        self.assertEqual((self.server.folder / "Tablet.bin").read_bytes(), data)
        self.server.remove("download-job")
        self.assertEqual(self.server.items(), [])

    def test_qr_session_cleared_and_recreated(self):
        pairings = self.server.pairings()
        self.assertTrue(pairings)
        uri = pairings[0]["uri"]
        self.assertIn("port=" + str(self.port), uri)
        self.assertIn("<svg", self.server.qr(uri))
        self.server.stop()
        self.assertEqual(self.server.code, "")
        self.assertEqual(self.server.pairings(), [])
        with self.assertRaises(OSError):
            self.server.qr(uri)
        self.server.start()
        self.assertNotEqual(self.server.pairings()[0]["uri"], uri)

    def test_qt_dialog_and_qr_rendering(self):
        self.server.port = self.port
        dialog = TransferDialog(self.server)
        dialog.show()
        app.processEvents()
        self.assertFalse(dialog.qr_image.pixmap().isNull())
        dialog.qr_image.pixmap().save(str(ARTIFACTS / "windows-qr.png"))
        dialog.grab().save(str(ARTIFACTS / "windows-share.png"))
        (ARTIFACTS / "windows-qr-uri.txt").write_text(dialog.address.currentData(), encoding="utf-8")
        dialog.copy_pairing()
        self.assertEqual(app.clipboard().text(), dialog.address.currentData())
        self.server.stop()
        dialog.refresh()
        self.assertTrue(dialog.qr_image.isHidden())
        self.assertEqual(dialog.address.count(), 0)
        dialog.timer.stop()
        dialog.hide()

    def test_main_completed_download_shares_through_new_server(self):
        import main, core

        state = self.root / "app-state"
        window = main.Main(state, manager=core.Manager(state))
        window.manager.parallel = 0
        window.transfer.port = 0
        window.transfer.host = "127.0.0.1"
        folder = self.root / "downloads"
        folder.mkdir()
        source = folder / "completed.mp4"
        source.write_bytes(b"completed download bytes")
        job = core.Job(
            "completed-job",
            "https://example.org/fixture",
            "direct",
            "Completed",
            str(folder),
            source.name,
            status="complete",
        )
        job.path = str(source)
        job.auto_share = True
        window.manager.jobs.append(job)
        window.selected_id = job.id
        window.refresh()
        self.assertTrue(window.transfer.running)
        self.assertEqual(window.transfer.items()[0]["name"], source.name)
        window.share_selected()
        app.processEvents()
        self.assertTrue(window.transfer_dialog.isVisible())
        self.assertEqual(len(window.transfer.items()), 1)
        window.transfer.stop()
        window.refresh()
        self.assertFalse(window.transfer.running)
        window.timer.stop()
        window.close()
        deadline = time.monotonic() + 8
        while (
            window.transfer._process
            and window.transfer._process.poll() is None
            and time.monotonic() < deadline
        ):
            app.processEvents()
            time.sleep(0.02)
        window.pool.waitForDone(5000)
        app.processEvents()
        self.assertIsNotNone(window.transfer._process.poll())

    def test_drop_files_and_folders_rejects_web_links(self):
        from PySide6.QtCore import QMimeData, QUrl, Qt, QPointF, QPoint
        from PySide6.QtGui import QDragEnterEvent, QDropEvent

        source = self.root / "Bırakılan.txt"
        source.write_bytes(b"drop")
        folder = self.root / "Klasör"
        folder.mkdir()
        (folder / "alt.txt").write_bytes(b"nested")
        dialog = TransferDialog(self.server)
        dialog.show()
        app.processEvents()
        mime = QMimeData()
        mime.setUrls([QUrl.fromLocalFile(str(source)), QUrl.fromLocalFile(str(folder))])
        enter = QDragEnterEvent(
            QPoint(10, 10),
            Qt.DropAction.CopyAction,
            mime,
            Qt.MouseButton.LeftButton,
            Qt.KeyboardModifier.NoModifier,
        )
        app.sendEvent(dialog.files.viewport(), enter)
        self.assertTrue(enter.isAccepted())
        drop = QDropEvent(
            QPointF(10, 10),
            Qt.DropAction.CopyAction,
            mime,
            Qt.MouseButton.LeftButton,
            Qt.KeyboardModifier.NoModifier,
        )
        app.sendEvent(dialog.files.viewport(), drop)
        deadline = time.monotonic() + 5
        while len(self.server.items()) < 2 and time.monotonic() < deadline:
            app.processEvents()
            time.sleep(0.02)
        self.assertEqual(len(self.server.items()), 2)
        self.assertTrue(any(i["kind"] == "folder" for i in self.server.items()))
        remote = QMimeData()
        remote.setUrls([QUrl("https://example.org/file")])
        event = QDragEnterEvent(
            QPoint(10, 10),
            Qt.DropAction.CopyAction,
            remote,
            Qt.MouseButton.LeftButton,
            Qt.KeyboardModifier.NoModifier,
        )
        app.sendEvent(dialog.files.viewport(), event)
        self.assertFalse(event.isAccepted())
        dialog.timer.stop()
        dialog.hide()

    def test_pause_and_resume_controls_drive_native_server(self):
        data = bytes(range(256)) * 2048
        id = uuid.uuid4().hex
        dialog = TransferDialog(self.server)
        with self.connect(8) as s:
            s.sendall(
                text(id)
                + text("Paused.bin")
                + struct.pack(">q", len(data))
                + text(hashlib.sha256(data).hexdigest())
            )
            self.assertEqual(exact(s, 1), b"\x01")
            self.assertEqual(struct.unpack(">q", exact(s, 8))[0], 0)
        deadline = time.monotonic() + 5
        while not self.server.history() and time.monotonic() < deadline:
            app.processEvents()
            time.sleep(0.02)
        dialog.refresh()
        dialog.history.selectRow(0)
        dialog.refresh()
        self.assertTrue(dialog.pause.isEnabled())
        dialog.pause.click()
        dialog.refresh()
        self.assertTrue(dialog.resume.isEnabled())
        self.assertEqual(self.server.history()[0]["status"], "paused")
        dialog.resume.click()
        for offset in range(0, len(data), 262144):
            chunk = data[offset : offset + 262144]
            with self.connect(9) as s:
                s.sendall(
                    text(id)
                    + struct.pack(">qi", offset, len(chunk))
                    + chunk
                    + hashlib.sha256(chunk).digest()
                )
                self.assertEqual(exact(s, 1), b"\x01")
                self.assertEqual(struct.unpack(">q", exact(s, 8))[0], offset + len(chunk))
        with self.connect(10) as s:
            s.sendall(text(id))
            self.assertEqual(exact(s, 1), b"\x01")
        self.assertEqual((self.server.folder / "Paused.bin").read_bytes(), data)
        dialog.timer.stop()
        dialog.hide()


if __name__ == "__main__":
    unittest.main(verbosity=2)
