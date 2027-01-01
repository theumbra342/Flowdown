"""Shared Qt themes for the main window and all application dialogs."""

from PySide6.QtGui import QColor, QPalette
from pathlib import Path

THEMES = {
    "dark": dict(
        bg="#202124",
        card="#292a2d",
        field="#202124",
        text="#e8eaed",
        muted="#9aa0a6",
        border="#3c4043",
        accent="#4f8fe8",
        hover="#35363a",
        selection="#35455e",
        error="#ff9baf",
        success="#71dcb6",
        header="#303134",
    ),
    "light": dict(
        bg="#f4f5fa",
        card="#ffffff",
        field="#f8f9fc",
        text="#22273d",
        muted="#606b83",
        border="#e1e4ef",
        accent="#3478d6",
        hover="#eeebfc",
        selection="#e8e2ff",
        error="#b42d50",
        success="#157b60",
        header="#f8f9fc",
    ),
}


def style(name="dark"):
    c = dict(THEMES.get(name, THEMES["dark"]))
    name = name if name in THEMES else "dark"
    c["check"] = (Path(__file__).parent / "assets" / "checked.svg").as_posix()
    c.update(
        {
            key: (Path(__file__).parent / "assets" / f"{key}-{name}.svg").as_posix()
            for key in ("up", "down")
        }
    )
    return (
        """
QWidget { background:transparent; color:%(text)s; font-family:"Segoe UI","DejaVu Sans"; font-size:13px; }
QMainWindow, QWidget#base, QDialog { background:%(bg)s; }
QFrame#card { background:%(card)s; border:1px solid %(border)s; border-radius:16px; }
QTabWidget#mainTabs::pane { border:none; background:transparent; }
QTabWidget#mainTabs QTabBar::tab { background:%(card)s; border:1px solid %(border)s; border-radius:8px; padding:8px 18px; margin-right:8px; color:%(muted)s; }
QTabWidget#mainTabs QTabBar::tab:hover { color:%(accent)s; border-color:%(accent)s; }
QTabWidget#mainTabs QTabBar::tab:selected { background:%(accent)s; border-color:%(accent)s; color:#ffffff; }
QLabel { background:transparent; border:none; }
QLabel#muted { color:%(muted)s; }
QLabel#brand { font-size:25px; font-weight:700; }
QLabel#sectionTitle { font-size:17px; font-weight:600; }
QLabel#thumbnail { background:%(selection)s; color:%(accent)s; border-radius:10px; font-size:12px; font-weight:700; }
QCheckBox { spacing:9px; }
QCheckBox::indicator { width:16px; height:16px; border-radius:4px; border:2px solid %(muted)s; background:%(field)s; }
QCheckBox::indicator:checked { border-color:%(accent)s; background:%(accent)s; image:url("%(check)s"); }
QCheckBox::indicator:focus { border:2px solid %(text)s; }
QCheckBox::indicator:disabled { background:%(card)s; border-color:%(border)s; }
QCheckBox::indicator:checked:disabled { background:%(muted)s; }
QLineEdit, QComboBox, QSpinBox { background:%(field)s; border:1px solid %(border)s; border-radius:8px; padding:8px 10px; min-height:20px; selection-background-color:%(selection)s; selection-color:%(text)s; }
QLineEdit:focus, QComboBox:focus, QSpinBox:focus { border:1px solid %(accent)s; }
QComboBox::drop-down { border:none; width:26px; }
QComboBox::down-arrow { image:url("%(down)s"); width:12px; height:12px; }
QSpinBox::up-button { subcontrol-origin:border; subcontrol-position:top right; width:24px; border:none; }
QSpinBox::down-button { subcontrol-origin:border; subcontrol-position:bottom right; width:24px; border:none; }
QSpinBox::up-arrow { image:url("%(up)s"); width:10px; height:10px; }
QSpinBox::down-arrow { image:url("%(down)s"); width:10px; height:10px; }
QComboBox QAbstractItemView { background:%(card)s; color:%(text)s; selection-background-color:%(selection)s; selection-color:%(text)s; border:1px solid %(border)s; padding:6px; }
QPushButton, QToolButton { background:%(card)s; border:1px solid %(border)s; border-radius:8px; padding:8px 14px; min-height:20px; font-weight:600; }
QPushButton:hover, QToolButton:hover { background:%(hover)s; border-color:%(accent)s; }
QPushButton:disabled, QToolButton:disabled { color:%(muted)s; border-color:%(border)s; background:%(field)s; }
QPushButton#primary { background:%(accent)s; border-color:%(accent)s; color:#ffffff; }
QPushButton#primary:hover { background:#669ff1; }
QPushButton#primary:disabled { background:%(selection)s; border-color:%(border)s; color:%(muted)s; }
QPushButton#quiet { background:transparent; border:none; color:%(muted)s; }
QPushButton#quiet:hover { color:%(accent)s; background:%(hover)s; }
QTableWidget { background:%(card)s; alternate-background-color:%(card)s; border:none; selection-background-color:%(selection)s; selection-color:%(text)s; }
QHeaderView::section { background:%(header)s; color:%(muted)s; border:none; border-bottom:1px solid %(border)s; padding:12px 8px; font-size:12px; font-weight:600; }
QTableWidget::item { border-bottom:1px solid %(border)s; padding:8px; }
QProgressBar { background:%(border)s; border:none; border-radius:3px; min-height:6px; max-height:6px; }
QProgressBar::chunk { background:%(accent)s; border-radius:3px; }
QTextEdit { background:%(field)s; border:1px solid %(border)s; border-radius:8px; padding:12px; }
QMenu { background:%(card)s; border:1px solid %(border)s; padding:6px; }
QMenu::item { padding:8px 20px; border-radius:5px; }
QMenu::item:selected { background:%(selection)s; }
QMenu::item:disabled { color:%(muted)s; }
QScrollBar:vertical { background:transparent; width:8px; margin:2px; }
QScrollBar::handle:vertical { background:%(border)s; min-height:30px; border-radius:4px; }
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height:0; }
QScrollBar:horizontal { height:8px; background:transparent; }
QScrollBar::handle:horizontal { background:%(border)s; min-width:30px; border-radius:4px; }
QScrollBar::add-line:horizontal, QScrollBar::sub-line:horizontal { width:0; }
QToolTip { background:%(card)s; color:%(text)s; border:1px solid %(border)s; padding:6px; }
"""
        % c
    )


def apply(app, name):
    c = THEMES.get(name, THEMES["dark"])
    palette = QPalette()
    for role, key in [
        (QPalette.ColorRole.Window, "bg"),
        (QPalette.ColorRole.WindowText, "text"),
        (QPalette.ColorRole.Base, "field"),
        (QPalette.ColorRole.AlternateBase, "card"),
        (QPalette.ColorRole.Text, "text"),
        (QPalette.ColorRole.Button, "card"),
        (QPalette.ColorRole.ButtonText, "text"),
        (QPalette.ColorRole.Highlight, "selection"),
        (QPalette.ColorRole.HighlightedText, "text"),
        (QPalette.ColorRole.ToolTipBase, "card"),
        (QPalette.ColorRole.ToolTipText, "text"),
        (QPalette.ColorRole.PlaceholderText, "muted"),
    ]:
        palette.setColor(role, QColor(c[key]))
    palette.setColor(QPalette.ColorGroup.Disabled, QPalette.ColorRole.Text, QColor(c["muted"]))
    palette.setColor(
        QPalette.ColorGroup.Disabled, QPalette.ColorRole.ButtonText, QColor(c["muted"])
    )
    app.setPalette(palette)
    app.setStyleSheet(style(name))
