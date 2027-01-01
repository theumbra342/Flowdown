"""Main-window widget construction, separated from application lifecycle."""

from PySide6.QtCore import Qt
from PySide6.QtGui import QKeySequence
from PySide6.QtWidgets import (
    QApplication,
    QWidget,
    QLabel,
    QPushButton,
    QLineEdit,
    QComboBox,
    QSpinBox,
    QTableWidget,
    QHeaderView,
    QAbstractItemView,
    QHBoxLayout,
    QVBoxLayout,
    QFrame,
    QToolButton,
    QMenu,
    QStackedWidget,
    QTabWidget,
    QScrollArea,
    QSizePolicy,
)
from image_library import ImageLibrary


class MainLayout:
    """Build widgets only. State, services and startup remain in Main."""

    def build_main_layout(self, icon):
        layout = self._build_header(icon)
        self.main_tabs = QTabWidget()
        self.main_tabs.setObjectName("mainTabs")
        self.main_tabs.setDocumentMode(True)
        layout.addWidget(self.main_tabs, 1)

        video_page = QWidget()
        video_layout = QVBoxLayout(video_page)
        video_layout.setContentsMargins(0, 14, 0, 0)
        video_layout.setSpacing(10)
        self._build_source_card(video_layout)
        self._build_queue(video_layout)
        self.main_tabs.addTab(video_page, "Flowdown")

        image_page = QWidget()
        image_layout = QVBoxLayout(image_page)
        image_layout.setContentsMargins(0, 14, 0, 0)
        self.image_library = ImageLibrary(image_page, share=self.open_transfer)
        image_layout.addWidget(self.image_library)
        self.main_tabs.addTab(image_page, "Flowdown Images")
        self._build_footer(layout)

    def _build_header(self, icon):
        base = QWidget()
        base.setObjectName("base")
        self.setCentralWidget(base)
        layout = QVBoxLayout(base)
        layout.setContentsMargins(20, 14, 20, 12)
        layout.setSpacing(10)
        header = QHBoxLayout()
        logo = QLabel()
        logo.setPixmap(icon.pixmap(38, 38))
        header.addWidget(logo)
        brand = QLabel("Flowdown")
        brand.setObjectName("brand")
        header.addWidget(brand)
        header.addStretch()
        self.theme_choice = QComboBox()
        self.theme_choice.addItem("Koyu tema", "dark")
        self.theme_choice.addItem("Açık tema", "light")
        self.theme_choice.setCurrentIndex(0 if self.theme == "dark" else 1)
        self.theme_choice.setAccessibleName("Görünüm teması")
        header.addWidget(self.theme_choice)
        local = self.tools_menu_button = QToolButton()
        local.setText("Video araçları")
        local.setPopupMode(QToolButton.ToolButtonPopupMode.InstantPopup)
        tools_menu = QMenu(local)
        tools_menu.addAction("Video aç / kes", self.open_local_video)
        tools_menu.addAction("Görüntüyü iyileştir (AI)", lambda: self.show_upscale())
        tools_menu.addSeparator()
        tools_menu.addAction("Uzantısız dosyaları MP4 yap…", self.open_extension_files)
        local.setMenu(tools_menu)
        header.addWidget(local)
        self.browser_button = QPushButton("Video tarayıcısı")
        self.browser_button.clicked.connect(self.open_browser)
        header.addWidget(self.browser_button)
        wifi = self.share_menu_button = QToolButton()
        wifi.setText("Paylaş")
        wifi.setPopupMode(QToolButton.ToolButtonPopupMode.InstantPopup)
        share_menu = QMenu(wifi)
        share_menu.addAction("LocalSend • Apple ve diğer cihazlar", self.open_localsend)
        share_menu.addAction("CloseShare", lambda: self.open_transfer())
        wifi.setMenu(share_menu)
        header.addWidget(wifi)
        self.settings_button = QPushButton("Ayarlar")
        self.settings_button.setCheckable(True)
        header.addWidget(self.settings_button)
        layout.addLayout(header)
        return layout

    def open_extension_files(self):
        from extension_files_ui import ExtensionFilesWindow
        from shiboken6 import isValid

        window = getattr(self, "extension_files_window", None)
        if window is None or not isValid(window):
            window = ExtensionFilesWindow(self)
            self.extension_files_window = window
        window.present()

    def _build_source_card(self, layout):
        card = QFrame()
        card.setObjectName("card")
        box = QVBoxLayout(card)
        box.setContentsMargins(16, 10, 16, 10)
        box.setSpacing(10)
        layout.addWidget(card)
        intro = QHBoxLayout()
        label = QLabel("Yeni indirme")
        label.setObjectName("sectionTitle")
        intro.addWidget(label)
        intro.addStretch()
        self.bulk_button = QPushButton("Çoklu link ekle")
        self.bulk_button.setObjectName("quiet")
        self.bulk_button.clicked.connect(self.bulk_dialog)
        intro.addWidget(self.bulk_button)
        self.next_browser_button = QPushButton("Sonraki tarayıcı bağlantısı")
        self.next_browser_button.setObjectName("quiet")
        self.next_browser_button.clicked.connect(self.next_browser)
        self.next_browser_button.setEnabled(False)
        self.next_browser_button.hide()
        intro.addWidget(self.next_browser_button)
        box.addLayout(intro)
        row = QHBoxLayout()
        self.url = QLineEdit()
        self.url.setPlaceholderText("Video veya dosya bağlantısını buraya yapıştır")
        self.url.setAccessibleName("İndirme bağlantısı")
        row.addWidget(self.url, 1)
        self.paste = QPushButton("Yapıştır ve incele")
        row.addWidget(self.paste)
        self.paste.clicked.connect(self.analyze_clipboard)
        self.paste.setShortcut(QKeySequence("Ctrl+Alt+V"))
        self.paste.setToolTip("Panodaki bağlantıyı incele (Ctrl+Alt+V)")
        self.quick_button = QPushButton("Hızlı indir")
        self.quick_button.setShortcut(QKeySequence("Ctrl+Shift+V"))
        self.quick_button.clicked.connect(self.quick_paste)
        row.addWidget(self.quick_button)
        self.analyze_button = QPushButton("Linki incele")
        self.analyze_button.setObjectName("primary")
        row.addWidget(self.analyze_button)
        self.analyze_button.clicked.connect(self.start_analysis)
        self.url.returnPressed.connect(self.start_analysis)
        box.addLayout(row)
        self.notice = QLabel("Linki yapıştırıp incele; ardından kaliteyi seç.")
        self.notice.setObjectName("muted")
        self.notice.setWordWrap(True)
        self.notice.setTextFormat(Qt.TextFormat.PlainText)
        box.addWidget(self.notice)
        self.preview = QWidget()
        preview = QVBoxLayout(self.preview)
        preview.setContentsMargins(0, 4, 0, 0)
        preview.setSpacing(7)
        # Keep quality and start controls outside the scrollable metadata.
        self.preview_details = QScrollArea()
        self.preview_details.setFrameShape(QFrame.Shape.NoFrame)
        self.preview_details.setWidgetResizable(True)
        self.preview_details.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.preview_details.setMinimumHeight(55)
        self.preview_details.setMaximumHeight(158)
        self.preview_details.setSizePolicy(
            QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Preferred
        )
        details = QWidget()
        self.detail_layout = QVBoxLayout(details)
        self.detail_layout.setContentsMargins(0, 0, 8, 0)
        self.detail_layout.setSpacing(5)
        self.preview_details.setWidget(details)
        preview.addWidget(self.preview_details)
        detail = QHBoxLayout()
        detail.setSpacing(16)
        self.thumb = QLabel("VİDEO / DOSYA")
        self.thumb.setObjectName("thumbnail")
        self.thumb.setFixedSize(128, 72)
        self.thumb.setAlignment(Qt.AlignmentFlag.AlignCenter)
        detail.addWidget(self.thumb)
        text = QVBoxLayout()
        self.title = QLabel("Bağlantı bekleniyor")
        self.title.setObjectName("sectionTitle")
        self.title.setWordWrap(True)
        self.title.setTextFormat(Qt.TextFormat.PlainText)
        text.addWidget(self.title)
        self.meta = QLabel("")
        self.meta.setObjectName("muted")
        self.meta.setWordWrap(True)
        self.meta.setTextFormat(Qt.TextFormat.PlainText)
        text.addWidget(self.meta)
        self.session_hint = QLabel("Oturumsuz indirme")
        self.session_hint.setObjectName("muted")
        self.session_hint.setWordWrap(True)
        text.addWidget(self.session_hint)
        detail.addLayout(text, 1)
        self.detail_layout.addLayout(detail)
        choose = QHBoxLayout()
        self.quality = QComboBox()
        self.quality.addItem("Önce bağlantıyı incele")
        self.quality.setEnabled(False)
        self.quality.setAccessibleName("İndirme kalitesi")
        choose.addWidget(self.quality, 1)
        self.container = QComboBox()
        self.container.addItem("MKV (önerilen)", "mkv")
        self.container.addItem("MP4", "mp4")
        self.container.setFixedWidth(155)
        self.container.setAccessibleName("Video biçimi")
        choose.addWidget(self.container)
        self.enqueue = QPushButton("İndirmeyi başlat")
        self.enqueue.setObjectName("primary")
        self.enqueue.setEnabled(False)
        choose.addWidget(self.enqueue)
        self.enqueue.setShortcut(QKeySequence("Ctrl+Return"))
        self.enqueue.clicked.connect(self.add_job)
        preview.addLayout(choose)
        box.addWidget(self.preview)
        self.quality.setMinimumWidth(80)
        self.quality.setSizeAdjustPolicy(
            QComboBox.SizeAdjustPolicy.AdjustToMinimumContentsLengthWithIcon
        )
        self.preview.hide()
        self.folder_hint = QLabel()
        self.folder_hint.setObjectName("muted")
        self.folder_hint.setTextFormat(Qt.TextFormat.PlainText)
        box.addWidget(self.folder_hint)

    def _build_queue(self, layout):
        section = QHBoxLayout()
        label = QLabel("İndirmeler")
        label.setObjectName("sectionTitle")
        section.addWidget(label)
        section.addStretch()
        self.search = QLineEdit()
        self.search.setPlaceholderText("Dosya veya site ara")
        self.search.setFixedWidth(210)
        section.addWidget(self.search)
        self.status_filter = QComboBox()
        for text, key in [
            ("Tümü", "all"),
            ("İndiriliyor", "active"),
            ("Sırada", "queued"),
            ("Duraklatıldı", "paused"),
            ("Tamamlandı", "complete"),
            ("Hatalı", "error"),
        ]:
            self.status_filter.addItem(text, key)
        section.addWidget(self.status_filter)
        section.addWidget(QLabel("Aynı anda"))
        self.quick_parallel = QSpinBox()
        self.quick_parallel.setRange(1, 10)
        self.quick_parallel.setFixedWidth(70)
        self.quick_parallel.setAccessibleName("Aynı anda indirilecek dosya sayısı")
        section.addWidget(self.quick_parallel)
        self.count = QLabel("")
        self.count.setObjectName("muted")
        section.addWidget(self.count)
        layout.addLayout(section)
        queue = QFrame()
        queue.setObjectName("card")
        ql = QVBoxLayout(queue)
        ql.setContentsMargins(1, 1, 1, 1)
        ql.setSpacing(0)
        layout.addWidget(queue, 1)
        self.queue_stack = QStackedWidget()
        ql.addWidget(self.queue_stack, 1)
        empty = QWidget()
        el = QVBoxLayout(empty)
        el.setAlignment(Qt.AlignmentFlag.AlignCenter)
        symbol = QLabel("↓")
        symbol.setAlignment(Qt.AlignmentFlag.AlignCenter)
        symbol.setStyleSheet("font-size:44px;")
        el.addWidget(symbol)
        label = QLabel("İndirmelerin burada görünecek")
        self.empty_title = label
        label.setObjectName("sectionTitle")
        label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        el.addWidget(label)
        label = QLabel("Başlamak için yukarıya bir bağlantı yapıştır.")
        label.setObjectName("muted")
        label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        el.addWidget(label)
        self.queue_stack.addWidget(empty)
        self.table = QTableWidget(0, 8)
        self.table.setHorizontalHeaderLabels(
            ["Dosya", "Durum", "İlerleme", "Boyut", "Hız", "Kalan", "Bağlantı", ""]
        )
        self.table.verticalHeader().hide()
        self.table.setEditTriggers(QAbstractItemView.EditTrigger.NoEditTriggers)
        self.table.setSelectionBehavior(QAbstractItemView.SelectionBehavior.SelectRows)
        self.table.setSelectionMode(QAbstractItemView.SelectionMode.ExtendedSelection)
        self.table.setShowGrid(False)
        self.table.setColumnHidden(6, True)
        self.table.horizontalHeader().setSectionResizeMode(0, QHeaderView.ResizeMode.Stretch)
        for column, width in [(1, 125), (2, 105), (3, 165), (4, 85), (5, 60), (7, 88)]:
            self.table.setColumnWidth(column, width)
        self.table.itemSelectionChanged.connect(self.select_job)
        self.table.clicked.connect(self.click_download)
        self.table.doubleClicked.connect(self.open_row)
        self.queue_stack.addWidget(self.table)
        toolbar = QWidget()
        buttons = QHBoxLayout(toolbar)
        buttons.setContentsMargins(14, 12, 14, 12)
        buttons.setSpacing(8)
        self.open_button = QPushButton("Videoyu kes")
        buttons.addWidget(self.open_button)
        self.send_button = QPushButton("Gönder")
        self.send_button.clicked.connect(self.send_selected_localsend)
        buttons.addWidget(self.send_button)
        self.batch_buttons = {}
        for action, label in (
            ("pause", "Duraklat"),
            ("resume", "Devam et"),
            ("retry", "Yeniden dene"),
        ):
            button = QPushButton(label)
            button.clicked.connect(lambda _, operation=action: self.apply_selection(operation))
            self.batch_buttons[action] = button
            buttons.addWidget(button)
        buttons.addStretch()
        more = QToolButton()
        more.setText("Diğer işlemler")
        more.setPopupMode(QToolButton.ToolButtonPopupMode.InstantPopup)
        menu = QMenu(more)
        self.job_settings_button = menu.addAction("İndirme ayarlarını değiştir")
        self.job_settings_button.triggered.connect(self.edit_job_settings)
        self.details_button = menu.addAction("Ayrıntılar")
        self.external_button = menu.addAction("Varsayılan uygulamada aç")
        self.external_button.triggered.connect(self.open_external)
        self.localsend_button = menu.addAction("LocalSend ile gönder")
        self.localsend_button.triggered.connect(self.send_selected_localsend)
        self.renew_button = menu.addAction("Medya bağlantısını yenile")
        self.renew_button.triggered.connect(self.renew_dialog)
        self.cancel_button = menu.addAction("İndirmeyi iptal et")
        menu.addSeparator()
        self.remove_button = menu.addAction("Listeden kaldır")
        more.setMenu(menu)
        buttons.addWidget(more)
        ql.addWidget(toolbar)
        self.cancel_button.triggered.connect(lambda: self.job_action("cancel"))
        self.remove_button.triggered.connect(lambda: self.job_action("remove"))
        self.details_button.triggered.connect(self.details)
        self.open_button.clicked.connect(self.cut_selected)
        self.remove_button.setShortcut(QKeySequence(Qt.Key.Key_Delete))
        self.remove_button.setShortcutContext(Qt.ShortcutContext.WidgetWithChildrenShortcut)
        self.table.addAction(self.remove_button)

    def _build_footer(self, layout):
        footer = QHBoxLayout()
        self.footer = QLabel()
        self.footer.setObjectName("muted")
        footer.addWidget(self.footer)
        footer.addStretch()
        self.engine_hint = QLabel("Flowdown 1.32 • LocalSend")
        self.engine_hint.setObjectName("muted")
        footer.addWidget(self.engine_hint)
        help_button = QPushButton("Yardım")
        help_button.setObjectName("quiet")
        help_button.clicked.connect(self.help)
        footer.addWidget(help_button)
        layout.addLayout(footer)
