"""Shared callback, cancellation and failure lifecycle for Qt tool workers."""

import threading

from PySide6.QtCore import QThread, Signal


class FunctionWorker(QThread):
    done = Signal(object)
    failed = Signal(str)

    def __init__(self, fn, parent):
        super().__init__(parent)
        self.fn = fn
        self.cancel = threading.Event()

    def run(self):
        try:
            self.done.emit(self.fn(self))
        except Exception as error:
            self.failed.emit(str(error))
