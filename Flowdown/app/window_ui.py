"""Independent native tool windows with explicit application lifetime ownership."""

from PySide6.QtCore import Qt
from PySide6.QtWidgets import QDialog
from PySide6.QtGui import QShortcut, QKeySequence
from shiboken6 import isValid


def close_tools(owner):
    for window in list(getattr(owner, "_tool_windows", [])):
        if isValid(window):
            close_tools(window)
            window.close()


class AppWindow(QDialog):
    def __init__(self, owner=None, persistent=False):
        # No native owner HWND: tools have their own taskbar/minimize/maximize state.
        super().__init__(None)
        self.owner = owner
        self.setWindowFlags(
            Qt.WindowType.Window
            | Qt.WindowType.WindowTitleHint
            | Qt.WindowType.WindowSystemMenuHint
            | Qt.WindowType.WindowMinimizeButtonHint
            | Qt.WindowType.WindowMaximizeButtonHint
            | Qt.WindowType.WindowCloseButtonHint
        )
        self.setWindowModality(Qt.WindowModality.NonModal)
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose, not persistent)
        if owner is not None:
            self.setWindowIcon(owner.windowIcon())
            if not hasattr(owner, "_tool_windows"):
                owner._tool_windows = []
            windows = owner._tool_windows
            windows.append(self)
            self.destroyed.connect(lambda *_: windows.remove(self) if self in windows else None)
        self.fullscreen = QShortcut(QKeySequence("F11"), self)
        self.fullscreen.activated.connect(self.toggle_fullscreen)
        self.was_maximized = False

    def present(self):
        if self.isMinimized():
            if self.isFullScreen():
                self.showFullScreen()
            elif self.isMaximized():
                self.showMaximized()
            else:
                self.showNormal()
        else:
            self.show()
        self.raise_()
        self.activateWindow()

    def toggle_fullscreen(self):
        if self.isFullScreen():
            self.showMaximized() if self.was_maximized else self.showNormal()
        else:
            self.was_maximized = self.isMaximized()
            self.showFullScreen()

    def reject(self):
        # Escape goes through subclasses' busy/cancel/cleanup close guards.
        self.close()

    def closeEvent(self, event):
        close_tools(self)
        self.done(QDialog.DialogCode.Rejected)
        event.accept()
