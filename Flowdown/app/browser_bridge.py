"""Start the bundled browser and retain actionable startup errors."""

import os
import pathlib
import subprocess
import contextlib
from build_identity import DEBUG

REQUIRED = (
    "src/build-identity.js",
    "src/browser-failure-report.js",
    "src/browsing-data.js",
    "src/clear-data-ui.js",
    "src/clear-data.css",
    "src/download-presentation.js",
    "src/filter-store.js",
    "src/adblock-settings.js",
    "src/menu-components.js",
    "src/main-menu-ui.js",
    "src/shields-ui.js",
    "src/menus.css",
    "src/opaque-media.js",
    "src/site-media-policy.js",
    "src/capture-trace.js",
    "src/capture-trace-ui.js",
    "src/ump-reader.js",
    "src/sabr-page.js",
    "src/sabr-stream.mjs",
    "src/sabr-worker.mjs",
    "node_modules/googlevideo/package.json",
    "node_modules/@bufbuild/protobuf/package.json",
    "src/chromium-page.js",
    "src/worker-recording.js",
    "src/recording-packets.js",
    "src/recording-window.js",
    "src/media-protocol.js",
    "src/media-access.js",
    "src/media-quality.js",
    "src/blob-provenance.js",
    "src/vhs-provenance.js",
    "src/media-preloads.js",
    "src/state-file.js",
    "src/media-init.js",
    "src/mse-observer.js",
    "src/worker-transport.js",
    "src/worker-mse.js",
    "src/byte-recorder.js",
    "src/byte-journal.js",
    "src/browser-byte-recording.js",
    "src/worker-probe.js",
    "src/cdp-worker-transfers.js",
    "src/cdp-frame-proof.js",
    "src/browser-commands.js",
    "src/browser-media-commands.js",
    "src/browser-capture-bridge.js",
    "src/downloads.js",
    "src/downloads-ui.js",
    "src/downloads-ui.css",
    "src/browser-tools.js",
    "src/tools-panel.html",
    "src/tools-panel.js",
    "src/tools-panel.css",
    "src/reader-ui.js",
    "src/reader.css",
    "src/vendor/Readability.js",
    "package.json",
    "src/main.js",
    "src/cdp-connection.js",
    "src/capture-diagnostics.js",
    "src/capture-policy.js",
    "src/cdp-network-shadow.js",
    "src/cdp-network-events.js",
    "src/cdp-request-chain.js",
    "src/frame-documents.js",
    "src/cdp-frame-registry.js",
    "src/cdp-contexts.js",
    "src/cdp-related-targets.js",
    "src/cdp-worker-observer.js",
    "src/cdp-script-hints.js",
    "src/cdp-manifests.js",
    "src/media-evidence.js",
    "src/media-feedback.js",
    "src/manifest-links.js",
    "src/browser-worker-pool.js",
    "src/browser-media-analysis.js",
    "src/transfer-session.js",
    "src/tab-order.js",
    "src/tab-activity.js",
    "src/index.html",
    "src/preload.js",
    "src/page-preload.js",
    "src/youtube-preload.js",
    "src/workspace.js",
    "src/workspace-ui.js",
    "src/workspace.css",
    "src/browser-library.js",
    "src/browser-controls.js",
    "src/adblock.js",
    "src/adblock-rules.js",
    "src/adblock-engine.js",
    "adblock-rust/akis_brave_adblock.wasm",
    "adblock-rust/filters.bin",
    "adblock-rust/filters-popup.bin",
    "node_modules/yauzl/index.js",
    "node_modules/pend/index.js",
    "node_modules/buffer-crc32/package.json",
    "node_modules/buffer-crc32/dist/index.cjs",
)


class Browser:
    def __init__(self, directory):
        self.directory = pathlib.Path(directory)
        self.process = None
        self.log_path = self.directory / "browser-startup.log"

    def open(self):
        root = pathlib.Path(__file__).resolve().parent.parent
        exe = root / "browser/AkisTarayici.exe"
        missing = [
            name for name in REQUIRED if not (root / "browser/resources/app" / name).is_file()
        ]
        if not exe.is_file():
            missing.insert(0, "browser/AkisTarayici.exe")
        if missing:
            raise OSError(
                "Tarayıcı güncellemesi eksik. Onarım paketini uygulayın. Eksik dosyalar:\n"
                + "\n".join(missing[:8])
            )
        self.directory.mkdir(parents=True, exist_ok=True)
        try:
            if DEBUG and self.log_path.exists() and self.log_path.stat().st_size > 524288:
                self.log_path.replace(self.log_path.with_suffix(".previous.log"))
        except OSError:
            pass
        environment = os.environ.copy()
        environment.pop("ELECTRON_RUN_AS_NODE", None)
        environment["FLOWDOWN_UI_STATE"] = str(self.directory)
        with (
            self.log_path.open("ab") if DEBUG else contextlib.nullcontext(subprocess.DEVNULL)
        ) as log:
            process = subprocess.Popen(
                [str(exe), "--state-dir=" + str(self.directory)],
                cwd=root / "browser",
                env=environment,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                stdout=log,
                stderr=subprocess.STDOUT,
            )
        if self.process is None or self.process.poll() is not None:
            self.process = process
        return process

    def startup_error(self, process):
        code = process.poll()
        if code in (None, 0) or getattr(process, "_akis_error_reported", False):
            return None
        process._akis_error_reported = True
        if not DEBUG:
            return (
                f"Tarayıcı başlatılamadı (çıkış kodu {code}). Programı tamamen kapatıp yeniden aç."
            )
        try:
            details = self.log_path.read_text(encoding="utf-8", errors="replace")[-3000:]
        except OSError:
            details = ""
        return (
            "Tarayıcı başlatılamadı (çıkış kodu "
            + str(code)
            + ").\nHata kaydı: "
            + str(self.log_path)
            + "\n\n"
            + details
        )

    def close(self):
        # The browser handles this request normally, saving its tabs and cookies.
        if self.process and self.process.poll() is None:
            control = self.directory / "browser-close.request"
            control.write_text("close", encoding="ascii")
