"""Kuyruk sürerken pencere ve sistem tepsisi davranışı."""

from PySide6.QtWidgets import QMenu, QMessageBox, QSystemTrayIcon

BUSY = {"active", "queued", "merging", "pausing", "cancelling"}


def request_exit(window):
    try:
        jobs = window.manager.snapshot()
    except Exception as error:
        window.notice.setText(f"Kuyruk okunamadı: {error}")
        return False
    pending = [job for job in jobs if job["status"] in BUSY]
    if not pending:
        return True
    from welcome import translate

    dialog = QMessageBox(window)
    dialog.setWindowTitle("Flowdown")
    dialog.setText(f"{len(pending)} işlem sürüyor veya sırada. Nasıl kapatılsın?")
    dialog.setInformativeText(
        "Duraklatma tarayıcıyla paylaşılan kuyruğu da etkiler. Canlı kayıt kesilebilir."
    )
    role = QMessageBox.ButtonRole
    background = dialog.addButton("Arka planda sürdür", role.ActionRole)
    pause = dialog.addButton("Duraklat ve çık", role.ActionRole)
    drain = dialog.addButton("İşler bitince çık", role.ActionRole)
    cancel = dialog.addButton("Vazgeç", role.RejectRole)
    language = getattr(window, "language", "tr")
    dialog.setText(translate(dialog.text(), language))
    dialog.setInformativeText(translate(dialog.informativeText(), language))
    for button in (background, pause, drain, cancel):
        button.setText(translate(button.text(), language))
    dialog.setEscapeButton(cancel)
    dialog.setDefaultButton(cancel)
    dialog.exec()
    clicked = dialog.clickedButton()
    if clicked == pause:
        try:
            window.manager.call(
                "bulk_action",
                {
                    "action": "pause",
                    "ids": [job["id"] for job in pending if job["status"] in ("active", "queued")],
                },
            )
        except Exception as error:
            window.notice.setText(f"Duraklatma başarısız: {error}")
            return False

    elif clicked not in (background, drain):
        return False
    if not QSystemTrayIcon.isSystemTrayAvailable():
        if clicked == background:
            return True
        window.exit_on_empty = True
        window.footer.setText("Kuyruk durduğunda çıkılacak.")
        return False
    if not getattr(window, "tray", None):
        window.tray = QSystemTrayIcon(window.windowIcon(), window)
        menu = QMenu(window)
        en = getattr(window, "language", "tr") == "en"
        menu.addAction("Open Flowdown" if en else "Flowdown’u aç", lambda: restore(window))
        menu.addAction("Exit options" if en else "Kapanış seçenekleri", lambda: reopen_exit(window))
        window.tray.setContextMenu(menu)
        window.tray.activated.connect(
            lambda reason: restore(window)
            if reason == QSystemTrayIcon.ActivationReason.Trigger
            else None
        )
    window.exit_on_empty = clicked != background
    window.tray.show()
    window.hide()
    return False


def restore(window):
    window.exit_on_empty = False

    window.tray.hide()
    window.showNormal()
    window.raise_()
    window.activateWindow()


def reopen_exit(window):
    restore(window)
    window.close()


def update_tray(window, jobs):
    pending = [job for job in jobs if job["status"] in BUSY]
    if not pending and window.exit_on_empty:
        window.close()
        window.exit_on_empty = False
        return True
    if getattr(window, "tray", None):
        active = sum(job["status"] == "active" for job in pending)
        window.tray.setToolTip(f"Flowdown • {active} indiriliyor • {len(pending)} iş kaldı")
    return False
