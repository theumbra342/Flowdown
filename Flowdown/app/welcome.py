"""Flowdown language preferences, first launch and repeatable guided tour."""

from PySide6.QtCore import QEvent, QObject, QTimer, Qt
from PySide6.QtGui import QAction
from PySide6.QtWidgets import (
    QApplication,
    QDialog,
    QVBoxLayout,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QComboBox,
    QSpinBox,
    QLineEdit,
    QAbstractButton,
    QTableWidget,
    QTabWidget,
    QFormLayout,
    QWidget,
)

MESSAGES = dict(
    line.split("|", 1)
    for line in """
Video araçları|Video tools
Video aç / kes|Open / trim video
Görüntüyü iyileştir (AI)|Enhance video (AI)
Uzantısız dosyaları MP4 yap…|Convert extensionless files to MP4…
Video tarayıcısı|Video browser
Paylaş|Share
LocalSend • Apple ve diğer cihazlar|LocalSend • Apple and other devices
Ayarlar|Settings
Flowdown • Ayarlar|Flowdown • Settings
Yeni indirme|New download
Çoklu link ekle|Add multiple links
Sonraki tarayıcı bağlantısı|Next browser link
Video veya dosya bağlantısını buraya yapıştır|Paste a video or file link here
Yapıştır ve incele|Paste and inspect
Panodaki bağlantıyı incele (Ctrl+Alt+V)|Inspect clipboard link (Ctrl+Alt+V)
Hızlı indir|Quick download
Linki incele|Inspect link
Linki yapıştırıp incele; ardından kaliteyi seç.|Paste a link, inspect it and choose a quality.
VİDEO / DOSYA|VIDEO / FILE
Bağlantı bekleniyor|Waiting for a link
Oturumsuz indirme|Download without signing in
Önce bağlantıyı incele|Inspect the link first
MKV (önerilen)|MKV (recommended)
İndirmeyi başlat|Start download
İndirmeler|Downloads
Dosya veya site ara|Search files or sites
İndirmelerin burada görünecek|Your downloads will appear here
Aramana uygun indirme bulunamadı|No downloads match your search
Linki incele düğmesine bas.|Click Inspect link.
Flowdown Images|Flowdown Images
Klasör seç|Choose a folder
Vazgeç|Cancel
Arka planda sürdür|Continue in background
Duraklat ve çık|Pause and exit
İşler bitince çık|Exit when finished
Duraklatma tarayıcıyla paylaşılan kuyruğu da etkiler. Canlı kayıt kesilebilir.|Pausing also affects the shared browser queue and can interrupt a live recording.
Başlamak için yukarıya bir bağlantı yapıştır.|Paste a link above to get started.
Videoyu kes|Trim video
Gönder|Send
İndirme ayarlarını değiştir|Edit download settings
Ayrıntılar|Details
Varsayılan uygulamada aç|Open with default app
LocalSend ile gönder|Send with LocalSend
Medya bağlantısını yenile|Refresh media link
İndirmeyi iptal et|Cancel download
Listeden kaldır|Remove from list
Yardım|Help
Aynı anda|Parallel
İndirme ayarları|Download settings
Seç|Browse
Kayıt klasörü|Save folder
Otomatik|Automatic
Video sayfası|Video page
Doğrudan dosya|Direct file
Bağlantı türü|Link type
Dosya başına bağlantı|Connections per file
Aynı anda indirme|Parallel downloads
Dosya hız sınırı|Speed limit per file
Sınırsız|Unlimited
Bağlantı ve hız ayarları yeni indirmelere uygulanır.|Connection and speed settings apply to new downloads.
Motor ve tarayıcı|Engine and browser
Video motorunu güncelle|Update video engine
Paketli motora dön|Restore bundled engine
Kayıtlı oturumları sil|Delete saved sessions
Tamam|Done
Yeni indirmeleri belirtilen saatte başlat|Start new downloads at the specified time
Bu kuyruk tamamlanınca bilgisayarı kapat|Shut down the PC when this queue finishes
Zamanlama ve paylaşım|Scheduling and sharing
Disk alanı hesaplanıyor…|Checking disk space…
Koyu tema|Dark theme
Açık tema|Light theme
Tümü|All
İndiriliyor|Downloading
Sırada|Queued
Duraklatıldı|Paused
Tamamlandı|Completed
Hatalı|Failed
Hata|Error
Duraklatılıyor|Pausing
İptal ediliyor|Cancelling
İptal edildi|Cancelled
İşleniyor|Processing
CANLI|LIVE
İzle|Play
Kes|Trim
Devam / tekrar dene|Resume / retry
Kaydı bitir ve kaydet|Finish and save recording
Önizleme için görselin üzerine gel. Açmak için çift tıkla.|Hover over an image to preview it. Double-click to open it.
İndirme ayrıntıları|Download details
Flowdown • Kullanım|Flowdown • Help
CloseShare paylaşım listesine eklendi. Diğer cihazda CloseShare listesini yenile.|Shared via CloseShare. Refresh the list on your device.
Dosya|File
Durum|Status
İlerleme|Progress
Boyut|Size
Hız|Speed
Kalan|Time left
Bağlantı|Link
Duraklat|Pause
Devam et|Resume
Yeniden dene|Retry
Diğer işlemler|More actions
Flowdown Images Tarayıcısı’nı aç|Open Flowdown Images browser
Zamanlamayı kapat ve hemen indirilecek şekilde ayarla|Disable scheduling and start immediately
Diğer cihazdan da bilgisayara dosya veya klasör gönderebilirsin.|You can also send files and folders from your device.
Paylaşım kapalı. Başlattığında yeni bir QR kodu oluşur.|Sharing is off. Start sharing to create a new QR code.
Paylaşım kapalı|Sharing is off
QR eşleştirme hazır|QR pairing ready
CloseShare ile paylaş|Share via CloseShare
Yeni indirmeler bitince CloseShare listesine ekle|Add completed downloads to CloseShare
Dil|Language
Programı tanıt|Show tour
Kayıtlı görseller|Saved images
Tarayıcıyı aç, bir sayfada F2 ile görsel seç ve İndir’e bas.|Open the browser, press F2 to select images and click Download.
Küçük resimler|Thumbnails
Çıktının sayfa sırası|Page order
Sıralamayı değiştirmek için görselleri sürükle.|Drag images to rearrange pages.
Klasörü aç|Open folder
Adını değiştir|Rename
Sil|Delete
Flowdown • CloseShare|Flowdown • CloseShare
CloseShare • Dosya ve klasör aktarımı|CloseShare • File and folder transfer
Port (paylaşım kapalıyken değiştir):|Port (change while sharing is off):
Eşleştirme bağlantısını kopyala|Copy pairing link
Dosya ekle|Add files
Klasör ekle|Add folder
Dosya ve klasörleri aşağıdaki listeye sürükleyip bırakabilirsin.|Drag files and folders into the list below.
Seçilenleri kaldır|Remove selected
Listeyi temizle|Clear list
Gelenler klasörünü aç|Open incoming folder
Aktarımlar|Transfers
Seçili aktarımı iptal et|Cancel selected transfer
Paylaşımı durdur|Stop sharing
CloseShare’ı başlat|Start CloseShare
Paylaşım listesi hazırlanıyor…|Preparing shared files…
İndirme zamanlaması geçersiz|Invalid download schedule
Gelecekte bir saat seç veya hemen indirmek için zamanlamayı kapat.|Select a future time or turn off scheduling to start now.
Bu koruma türü desteklenmiyor|Unsupported protection
Bu içerik indirilemiyor. Tekrar denemek korumayı kaldırmaz.|This content cannot be downloaded. Retrying will not remove the protection.
yt-dlp video sayfasını okuyamadı (410)|yt-dlp could not read the video page (410)
Bu hata medya bağlantısının eskidiğini kanıtlamaz. Videoyu tarayıcıda oynat; oturum paylaşımına izin veriyorsan tarayıcının medya menüsünde Bu sitenin oturumunu kullan seçeneğiyle yeniden incele.|Play the video in the browser. If you choose to share your session, select Use this site’s session in the media menu and inspect it again.
Seçilen video doğrulanamadı|Could not verify the selected video
Yanlış içerik indirilmemesi için işlem durdu. Videoyu oynatıp “Bu medyayı yakala” ile yeniden seç.|The download stopped to avoid saving the wrong video. Play it again and select Capture this media.
Medya bağlantısı artık geçerli olmayabilir|The media link may have expired
Sayfayı yenile, videoyu oynat ve kaynağı yeniden yakala. İçerik kaldırılmışsa bağlantı yenilemek yeterli olmaz.|Refresh the page, play the video and capture it again. A new link cannot restore removed content.
Site isteği reddediyor veya oturum istiyor|Access denied or sign-in required
Sayfanın tarayıcıda açıldığını kontrol et. Gerekliyse giriş yapıp kendi isteğinle sitenin oturumunu kullanarak yeniden gönder.|Open the page in the browser. Sign in if needed and choose whether to share this site’s session.
Site geçici istek sınırı uyguladı|Too many requests
Bir süre bekle. Sonra yeniden dene; gerekirse indirmenin bağlantı sayısını azalt.|Wait before retrying. Reduce connections per file if the problem continues.
Dosya kaydedilemedi|Could not save the file
Kayıt klasörünün yazılabilir ve boş alanın yeterli olduğunu kontrol et. Yeni indirme ayarları mevcut dosyanın klasörünü değiştirmez.|Check folder permissions and free space. Changing the default folder affects new downloads only.
Birleştirme tamamlanamadı|Could not merge media
Ayrıntılardaki hata kaydını, disk alanını ve FFmpeg dosyalarını kontrol et. Kayıtları kaldırmadan sorunu düzeltip tekrar dene.|Check the error details, free space and FFmpeg installation before retrying.
Kaynakla bağlantı kurulamadı veya kesildi|Connection failed or was lost
İnternet bağlantısını ve sayfanın açıldığını kontrol edip yeniden dene. Sorun sürerse kaynağı tarayıcıdan yeniden yakala.|Check your connection and try again. If the issue persists, capture the source again in the browser.
İndirilebilir kaynak çözülemedi|Could not find a downloadable source
Videoyu oynatıp yeniden seç veya başka bir tespit yöntemi dene. Her site ve yayın biçimi desteklenmeyebilir.|Play the video and select it again or try a different detection method. Some sites and formats are unsupported.
Kaynak bulunamadı|Source not found
İçeriğin sayfada hâlâ açıldığını kontrol et. Silinen dosya tekrar denemeyle geri gelmez.|Check that the content still opens on the page. Retrying cannot restore deleted files.
İşlem tamamlanamadı|Download failed
Hata ayrıntısını kontrol et. Sorunu giderdikten sonra yeniden dene; gerekirse ayrıntı kaydını paylaş.|Check the error details below. Fix the issue and retry. If it persists, share the diagnostic report after reviewing it.
İndirme bağlantısı|Download link
İndirmede kullanılan bağlantı|Source URL for this download
Kopyala|Copy
Görünen adresi kopyala. Gizli bağlantı parametreleri kopyalanmaz.|Copy the displayed URL without hidden link parameters.
Bağlantıyı yenile|Refresh link
Tekrar dene|Retry
Tarayıcıyı aç|Open browser
Zamanlamayı kapat|Disable scheduling
Başlangıç saatini değiştir|Change start time
Ses veya görüntü izi manifest süresini tamamlamıyor; eksik çıktı yayımlanmadı.|An audio or video track is shorter than the duration in the manifest. The incomplete file was not saved.
Dönemin medya süresi manifestle uyuşmuyor; eksik çıktı tamamlandı sayılmadı.|The segment duration differs from the manifest. The incomplete output was rejected.
Birleştirilen ses/görüntü izinin süresi doğrulanamadı.|Could not verify the duration of the merged audio or video track.
Dosya bulunamadı.|File not found.
İndirme iptal edildi.|Download cancelled.
Bağlantı zaman aşımına uğradı.|The connection timed out.
Zamanlama kapatıldı. İndirmeyi şimdi başlatabilirsin.|Scheduling is off. You can start your download now.
Başlangıç: Hemen|Start: Now
Orijinal biçim|Original format
Yalnız ses|Audio only
Ses bilgisi bilinmiyor|Audio information unavailable
Tarayıcıdan tekrar yakala|Capture again in the browser
Durum: Hata|Status: Error
Yeniden yakala|Capture again
Kaynakta ses veya görüntü eksik. Sayfayı yenileyip videoyu tekrar oynat ve bağlantıyı yenile. Eksik dosya kaydedilmedi.|An audio or video track is incomplete. Reload the page, play the video and refresh the download link. The incomplete file was not saved.
Medya süresi doğrulanamadı|Media duration mismatch
""".strip().splitlines()
)
REVERSE = {v: k for k, v in MESSAGES.items()}


def translate(text, language):
    if language == "tr":
        if text.startswith("Free space: "):
            return (
                text.replace("Free space: ", "Boş alan: ")
                .replace("File size unknown", "Dosya boyutu henüz bilinmiyor")
                .replace("Estimated space needed: ", "Gerekli (tahmini): ")
            )
        if text.startswith("Next browser link ("):
            return text.replace("Next browser link (", "Sonraki tarayıcı bağlantısı (")
        if text.startswith("Open CloseShare on the same Wi-Fi"):
            return "Diğer cihazda CloseShare’ı aç. İki cihaz aynı Wi-Fi/modemde olmalı. QR kodunu diğer cihazda okut veya eşleştirme bağlantısını kullan."
        if text.startswith("Refresh the list on your device"):
            return "Diğer cihazda listeyi yenile, dosyaları seç ve Seçilenleri al düğmesine bas. Cihazdan da dosya veya klasör gönderebilirsin. Pencereyi kapatmak aktarımı durdurmaz."
        if text.startswith("Save to: "):
            return "Kayıt: " + text[9:]
        if text.startswith("Scheduled downloads start"):
            return "Zamanlanan indirmeler arka planda başlar. Diğer cihazda CloseShare ile listeyi yenileyip almak istediğin dosyaları seç. Otomatik kapanma dosya alımını beklemez."
        if text.startswith("Removing saved sessions clears"):
            return "Oturumları silmek kayıtlı giriş izinlerini kaldırır. Tarayıcı verilerini ilgili tarayıcıdan, indirme geçmişini indirme listesinden ayrı ayrı temizleyebilirsin. Devam bağlantıları Windows hesabınla şifrelenir."
        return REVERSE.get(text, text)
    if text.startswith("Eşleştirme kodu: "):
        return text.replace("Eşleştirme kodu: ", "Pairing code: ").replace(
            "QR kodunu diğer cihazda okut.", "Scan the QR code on the other device."
        )
    if text.startswith("Kayıt: "):
        return "Save to: " + text[7:]
    if text.startswith("Zamanlanan indirmeler arka planda"):
        return "Scheduled downloads start in the background. Refresh CloseShare on your other device to receive files. Automatic shutdown does not wait for receipt."
    if text.startswith("Oturumları silmek"):
        return "Removing saved sessions clears login permissions. Clear browser data and download history separately. Resume links are encrypted for your Windows account."
    if text.startswith("Diğer cihazda CloseShare"):
        return (
            "Open CloseShare on the same Wi-Fi network. Scan this QR code or use the pairing link."
        )
    if text.startswith("Diğer cihazda listeyi"):
        return "Refresh the list on your device, select files and tap Receive. You can also send files back. Closing this window keeps sharing active."
    if text.endswith(" işlem sürüyor veya sırada. Nasıl kapatılsın?"):
        return text.split()[0] + " active or queued. How would you like to exit?"
    if text.startswith("Boş alan: "):
        return (
            text.replace("Boş alan: ", "Free space: ")
            .replace("Dosya boyutu henüz bilinmiyor", "File size unknown")
            .replace("Gerekli (tahmini): ", "Estimated space needed: ")
        )
    if text.startswith("Sonraki tarayıcı bağlantısı ("):
        return text.replace("Sonraki tarayıcı bağlantısı (", "Next browser link (")
    return MESSAGES.get(text, text)


def diagnostic_text(value, language):
    """Translate application messages at display time, preserving raw tool output and URLs."""
    if language != "en" or not value:
        return value or ""
    lines = []
    for line in value.split("\n"):
        prefix, separator, body = line.partition("] ")
        if not separator or not prefix.startswith("["):
            prefix, separator, body = "", "", line
        body = translate(body, language)
        if body.startswith(("Bağımsız iz havuzları:", "Bağımsız iz havuzu:")):
            body = "Independent track pools:" + body.partition(":")[2]
            body = body.replace("görüntü=", "video=").replace("ses=", "audio=")
            body = body.replace(
                "Ortak hız sınırı korunuyor.", "The shared speed limit is enforced."
            )
        if "manifest süresini" in body and "eksik çıktı" in body:
            body = "An audio or video track ends before the duration listed in the manifest. The incomplete file was not saved."
        for kind, english in [("Görüntü", "Video"), ("Ses", "Audio")]:
            failure_prefix = kind + " izi indirilemedi:"
            if body.startswith(failure_prefix):
                body = english + " track download failed:" + body[len(failure_prefix) :]
        lines.append(prefix + separator + body)
    return "\n".join(lines)


def localize(root, language):
    def apply(obj, get, put):
        current = get()
        value = translate(current, language)
        if current != value:
            put(value)

    if hasattr(root, "settings_body_layout"):
        root.disk_checked = 0
        localize(root.settings, language)
    for w in [root, *root.findChildren(QWidget)]:
        if isinstance(w, (QLabel, QAbstractButton)):
            apply(w, w.text, w.setText)
        if isinstance(w, QLineEdit):
            apply(w, w.placeholderText, w.setPlaceholderText)
        if isinstance(w, QComboBox) and w.objectName() != "uiLanguage":
            previous = w.blockSignals(True)
            for i in range(w.count()):
                w.setItemText(i, translate(w.itemText(i), language))
            w.blockSignals(previous)
        if isinstance(w, QTableWidget):
            for i in range(w.columnCount()):
                item = w.horizontalHeaderItem(i)
                if item:
                    apply(item, item.text, item.setText)
        if isinstance(w, QSpinBox) and w.specialValueText() in ("Unlimited", "Sınırsız"):
            w.setSpecialValueText(translate("Sınırsız", language))
            w.setSuffix(" KB/s" if language == "en" else " KB/sn")
        apply(w, w.toolTip, w.setToolTip)
        apply(w, w.windowTitle, w.setWindowTitle)
    for action in root.findChildren(QAction):
        apply(action, action.text, action.setText)


class DialogLanguage(QObject):
    def eventFilter(self, obj, event):
        if (
            event.type() == QEvent.Type.Show
            and isinstance(obj, QDialog)
            and (obj.parentWidget() or getattr(obj, "owner", None))
        ):
            localize(obj, self.parent().language)
        return False


def add_preferences(window):
    row = QHBoxLayout()
    row.addWidget(QLabel("Dil"))
    window.language_choice = QComboBox()
    window.language_choice.setObjectName("uiLanguage")
    window.language_choice.addItems(["English", "Türkçe"])
    window.language_choice.setCurrentIndex(int(window.language == "tr"))
    row.addWidget(window.language_choice)
    row.addStretch()
    window.tour_button = QPushButton("Programı tanıt")
    row.addWidget(window.tour_button)
    window.settings_body_layout.insertLayout(0, row)
    window.tour_button.clicked.connect(lambda: replay(window))
    window.language_choice.currentIndexChanged.connect(lambda index: change_language(window, index))


def change_language(window, index):
    window.language = "tr" if index else "en"
    window.prefs["language"] = window.language
    localize(window, window.language)
    if window.transfer_dialog:
        localize(window.transfer_dialog, window.language)
        window.transfer_dialog.refresh()
    window.refresh()


def launch(window):
    window.dialog_language = DialogLanguage(window)
    QApplication.instance().installEventFilter(window.dialog_language)
    localize(window, window.language)
    window.refresh()
    if not window.prefs.get("intro_completed"):
        QTimer.singleShot(0, lambda: setup(window))


def setup(window):
    dialog = QDialog(window)
    dialog.setWindowTitle("Flowdown")
    dialog.setMinimumWidth(420)
    layout = QVBoxLayout(dialog)
    layout.setContentsMargins(26, 24, 26, 24)
    layout.setSpacing(16)
    title = QLabel()
    title.setObjectName("sectionTitle")
    layout.addWidget(title)
    form = QFormLayout()
    layout.addLayout(form)
    language = QComboBox()
    language.addItems(["English", "Türkçe"])
    language.setCurrentIndex(window.language_choice.currentIndex())
    theme = QComboBox()
    theme.setCurrentIndex(-1)
    form.addRow("Language", language)
    form.addRow("Theme", theme)

    def appearance(index):
        title.setText("Flowdown’a hoş geldin" if index else "Welcome to Flowdown")
        form.labelForField(language).setText("Dil" if index else "Language")
        form.labelForField(theme).setText("Tema" if index else "Theme")
        old_theme = window.theme_choice.currentIndex()
        previous = theme.blockSignals(True)
        theme.clear()
        theme.addItems(["Koyu", "Açık"] if index else ["Dark", "Light"])
        theme.setCurrentIndex(old_theme)
        theme.blockSignals(previous)
        next_button.setText("İleri" if index else "Next")

    next_button = QPushButton()
    next_button.setObjectName("primary")
    layout.addWidget(next_button)
    appearance(language.currentIndex())
    language.currentIndexChanged.connect(appearance)
    theme.currentIndexChanged.connect(
        lambda i: window.theme_choice.setCurrentIndex(i) if i >= 0 else None
    )

    def downloads():
        window.language_choice.setCurrentIndex(language.currentIndex())
        change_language(window, language.currentIndex())
        tr = window.language == "tr"
        title.setText("İndirme ayarları" if tr else "Download settings")
        for field in [language, theme]:
            form.setRowVisible(field, False)
        folder = QLineEdit(window.destination.text())
        browse = QPushButton("Seç" if tr else "Browse")

        def choose():
            from PySide6.QtWidgets import QFileDialog

            path = QFileDialog.getExistingDirectory(dialog, browse.text(), folder.text())
            if path:
                folder.setText(path)

        browse.clicked.connect(choose)
        row = QHBoxLayout()
        row.addWidget(folder)
        row.addWidget(browse)
        form.addRow("Klasör" if tr else "Folder", row)
        controls = []
        for original, en, turkish in [
            (window.parallel, "Parallel downloads", "Aynı anda indirme"),
            (window.connections, "Connections per file", "Dosya başına bağlantı"),
            (window.rate, "Speed limit (KB/s)", "Hız sınırı (KB/sn)"),
        ]:
            spin = QSpinBox()
            spin.setRange(original.minimum(), original.maximum())
            spin.setValue(original.value())
            spin.setSpecialValueText(original.specialValueText())
            form.addRow(turkish if tr else en, spin)
            controls.append((original, spin))
        next_button.clicked.disconnect()
        next_button.setText("Kaydet ve tanıt" if tr else "Save and start tour")

        def save():
            from pathlib import Path
            from PySide6.QtWidgets import QMessageBox

            try:
                if not folder.text().strip():
                    raise ValueError("Klasör seç." if tr else "Choose a folder.")
                path = Path(folder.text().strip()).expanduser()
                path.mkdir(exist_ok=True, parents=True)
                window.destination.setText(str(path.resolve()))
                for original, spin in controls:
                    original.setValue(spin.value())
                window.save_settings()
            except (ValueError, OSError, RuntimeError) as error:
                QMessageBox.warning(dialog, "Flowdown", str(error))
                return
            dialog.accept()
            tour(window)

        next_button.clicked.connect(save)

    next_button.clicked.connect(downloads)
    window.setup_dialog = dialog
    dialog.open()


PAGES = [
    (
        "url",
        "New download",
        "Paste a URL here. Paste and inspect reads your clipboard. Inspect link shows available formats. Quick download uses the default choice.",
        "Yeni indirme",
        "Linki buraya yaz. Yapıştır ve incele panoyu okur. Linki incele biçimleri gösterir. Hızlı indir varsayılan seçimi kullanır.",
    ),
    (
        "bulk_button",
        "Multiple links",
        "Add multiple links accepts one URL per line and queues them together.",
        "Çoklu link",
        "Çoklu link ekle penceresinde her satıra bir adres yazıp birlikte sıraya al.",
    ),
    (
        "browser_button",
        "Video browser",
        "Open a page, play a video and send the detected stream to Flowdown. Use the preview below the URL to choose quality, audio and format, then Start download.",
        "Video tarayıcısı",
        "Sayfayı aç, videoyu oynat ve bulunan yayını Flowdown’a gönder. Linkin altındaki önizlemede kalite, ses ve biçimi seçip indirmeyi başlat.",
    ),
    (
        "status_filter",
        "Downloads",
        "Filter by status, search by file or site, and adjust parallel downloads above the list.",
        "İndirmeler",
        "Listenin üstünden durumu filtrele, dosya veya site ara ve aynı anda çalışan indirme sayısını ayarla.",
    ),
    (
        "table",
        "Queue controls",
        "Select rows to pause, resume or retry. More actions opens details, link renewal, file opening, cancellation and removal.",
        "Kuyruk işlemleri",
        "Satırları seçerek duraklat, devam ettir veya yeniden dene. Diğer işlemlerden ayrıntılara, link yenilemeye, dosya açmaya, iptale ve kaldırmaya ulaş.",
    ),
    (
        "tools_menu_button",
        "Video tools",
        "Open or trim a local video, enhance it with AI or convert extensionless files. Trim video below the queue works on the selected download.",
        "Video araçları",
        "Yerel video açıp kes, yapay zekâyla iyileştir veya uzantısız dosyaları dönüştür. Kuyruğun altındaki Videoyu kes seçili dosyayı kullanır.",
    ),
    (
        "share_menu_button",
        "Share",
        "Choose CloseShare, add files or folders and start sharing. Scan the QR code on Android. Use LocalSend for other devices.",
        "Paylaş",
        "CloseShare’ı seç, dosya veya klasör ekleyip paylaşımı başlat. Android cihazla QR kodunu tara. Diğer cihazlar için LocalSend’i kullan.",
    ),
    (
        "settings_button",
        "Settings",
        "Change language, theme, folder, speed and connections. Scroll down for scheduling, automatic sharing, shutdown, engine updates and saved sessions. Show tour replays this guide.",
        "Ayarlar",
        "Dil, tema, klasör, hız ve bağlantıları değiştir. Aşağıda zamanlama, otomatik paylaşım, kapanış, motor güncelleme ve kayıtlı oturumlar var. Programı tanıt ile turu tekrarla.",
    ),
    (
        "image_library",
        "Flowdown Images",
        "Open the image browser and press F2 to select images. Check progress in the library, drag to reorder pages, export CBZ or PDF, or share via CloseShare.",
        "Flowdown Images",
        "Görsel tarayıcısında F2 ile görsel seç. Kitaplıktan ilerlemeyi izle, sürükleyerek sırala, CBZ veya PDF oluştur ya da CloseShare ile paylaş.",
    ),
]


def replay(window):
    window.settings.accept()
    tour(window)


def tour(window):
    tr = window.language == "tr"
    dialog = QDialog(window)
    dialog.setWindowTitle("Flowdown")
    dialog.setFixedWidth(390)
    layout = QVBoxLayout(dialog)
    layout.setContentsMargins(22, 20, 22, 20)
    layout.setSpacing(14)
    title = QLabel()
    title.setObjectName("sectionTitle")
    body = QLabel()
    body.setWordWrap(True)
    layout.addWidget(title)
    layout.addWidget(body)
    buttons = QHBoxLayout()
    layout.addLayout(buttons)
    skip = QPushButton("Atla" if tr else "Skip")
    back = QPushButton("Geri" if tr else "Back")
    forward = QPushButton()
    forward.setObjectName("primary")
    for item in (skip, back, forward):
        buttons.addWidget(item)
    initial = window.main_tabs.currentIndex()
    current = 0
    marker = QWidget(window)
    marker.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
    marker.setStyleSheet(
        "background: rgba(57,188,140,38); border: 2px solid #39bc8c; border-radius: 6px;"
    )

    def show(index):
        nonlocal current
        current = index
        name, en, info, turkish, explanation = PAGES[index]
        window.main_tabs.setCurrentIndex(int(name == "image_library"))
        target = getattr(window, name)
        if not target.isVisible():
            target = window.queue_stack
        point = target.mapTo(window, target.rect().topLeft())
        marker.setGeometry(point.x(), point.y(), target.width(), target.height())
        marker.show()
        marker.raise_()
        title.setText(f"{index + 1} / {len(PAGES)}   " + (turkish if tr else en))
        body.setText(explanation if tr else info)
        back.setEnabled(index > 0)
        forward.setText(
            ("Bitir" if tr else "Finish")
            if index == len(PAGES) - 1
            else ("İleri" if tr else "Next")
        )
        dialog.adjustSize()
        area = window.geometry()
        y = (
            area.top() + 18
            if point.y() > area.height() / 2
            else area.bottom() - dialog.height() - 18
        )
        dialog.move(area.center().x() - dialog.width() // 2, y)

    def finish(*_):
        marker.deleteLater()
        window.main_tabs.setCurrentIndex(initial)
        window.prefs["intro_completed"] = True
        try:
            window.save_settings()
        except (OSError, RuntimeError) as error:
            window.notice.setText(str(error))
        dialog.deleteLater()

    skip.clicked.connect(dialog.reject)
    back.clicked.connect(lambda: show(current - 1))
    forward.clicked.connect(
        lambda: show(current + 1) if current + 1 < len(PAGES) else dialog.accept()
    )
    dialog.finished.connect(finish)
    window.tour_dialog = dialog
    dialog.open()
    show(0)
