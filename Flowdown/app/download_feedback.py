"""Download summaries and explicit recovery actions for the desktop UI."""

import re
from welcome import translate, diagnostic_text
import time
from PySide6.QtCore import Qt
from PySide6.QtWidgets import QWidget, QLabel, QPushButton, QVBoxLayout, QHBoxLayout


def issue(message):
    text = str(message).lower()
    if "manifest süresini" in text and "eksik çıktı" in text:
        return (
            "duration",
            "Medya süresi doğrulanamadı",
            "Kaynakta ses veya görüntü eksik. Sayfayı yenileyip videoyu tekrar oynat ve bağlantıyı yenile. Eksik dosya kaydedilmedi.",
        )
    rules = (
        (
            r"başlangıç|zamanlamayı",
            "schedule",
            "İndirme zamanlaması geçersiz",
            "Gelecekte bir saat seç veya hemen indirmek için zamanlamayı kapat.",
        ),
        (
            r"drm|sample-aes",
            "unsupported",
            "Bu koruma türü desteklenmiyor",
            "Bu içerik indirilemiyor. Tekrar denemek korumayı kaldırmaz.",
        ),
        (
            r"(?:video sayfasını okurken|unable to download webpage)[^\n]*410",
            "extractor-page",
            "yt-dlp video sayfasını okuyamadı (410)",
            "Bu hata medya bağlantısının eskidiğini kanıtlamaz. Videoyu tarayıcıda oynat; oturum paylaşımına izin veriyorsan tarayıcının medya menüsünde Bu sitenin oturumunu kullan seçeneğiyle yeniden incele.",
        ),
        (
            r"doğrulanamadı|eşleşmiyor|başka video",
            "identity",
            "Seçilen video doğrulanamadı",
            "Yanlış içerik indirilmemesi için işlem durdu. Videoyu oynatıp “Bu medyayı yakala” ile yeniden seç.",
        ),
        (
            r"410|süresi dol|geçersizleş|expired",
            "expired",
            "Medya bağlantısı artık geçerli olmayabilir",
            "Sayfayı yenile, videoyu oynat ve kaynağı yeniden yakala. İçerik kaldırılmışsa bağlantı yenilemek yeterli olmaz.",
        ),
        (
            r"401|403|forbidden|oturum.*(gerek|geçersiz)|erişim.*(redd|ist)|sign in|login",
            "access",
            "Site isteği reddediyor veya oturum istiyor",
            "Sayfanın tarayıcıda açıldığını kontrol et. Gerekliyse giriş yapıp kendi isteğinle sitenin oturumunu kullanarak yeniden gönder.",
        ),
        (
            r"429|çok fazla istek",
            "rate",
            "Site geçici istek sınırı uyguladı",
            "Bir süre bekle. Sonra yeniden dene; gerekirse indirmenin bağlantı sayısını azalt.",
        ),
        (
            r"disk|no space|permission denied|erişim engellendi|kayıt klasörü|yazma izni",
            "storage",
            "Dosya kaydedilemedi",
            "Kayıt klasörünün yazılabilir ve boş alanın yeterli olduğunu kontrol et. Yeni indirme ayarları mevcut dosyanın klasörünü değiştirmez.",
        ),
        (
            r"ffmpeg|birleştir|mux",
            "merge",
            "Birleştirme tamamlanamadı",
            "Ayrıntılardaki hata kaydını, disk alanını ve FFmpeg dosyalarını kontrol et. Kayıtları kaldırmadan sorunu düzeltip tekrar dene.",
        ),
        (
            r"timeout|zaman aşım|bağlantı.*(sıfır|kesil)|connection.*(reset|refused)|curl.?35|ağa ulaşılamadı",
            "network",
            "Kaynakla bağlantı kurulamadı veya kesildi",
            "İnternet bağlantısını ve sayfanın açıldığını kontrol edip yeniden dene. Sorun sürerse kaynağı tarayıcıdan yeniden yakala.",
        ),
        (
            r"medya bulun|video bulun|çözülemiyor|phantomjs|unable to extract|unsupported url",
            "capture",
            "İndirilebilir kaynak çözülemedi",
            "Videoyu oynatıp yeniden seç veya başka bir tespit yöntemi dene. Her site ve yayın biçimi desteklenmeyebilir.",
        ),
        (
            r"404|not found|bulunamadı",
            "missing",
            "Kaynak bulunamadı",
            "İçeriğin sayfada hâlâ açıldığını kontrol et. Silinen dosya tekrar denemeyle geri gelmez.",
        ),
    )
    for pattern, kind, title, solution in rules:
        if re.search(pattern, text):
            return kind, title, solution
    return (
        "unknown",
        "İşlem tamamlanamadı",
        "Hata ayrıntısını kontrol et. Sorunu giderdikten sonra yeniden dene; gerekirse ayrıntı kaydını paylaş.",
    )


def help_widget(message, actions, parent=None, *, language=None):
    """Only offer callbacks provided by the current screen; never retry automatically."""
    language = (
        language
        or getattr(parent, "language", None)
        or getattr(getattr(parent, "owner", None), "language", "tr")
    )
    kind, title, solution = issue(message)
    title = translate(title, language)
    solution = translate(solution, language)
    box = QWidget(parent)
    box.setObjectName("download-help")
    layout = QVBoxLayout(box)
    layout.setContentsMargins(0, 0, 0, 0)
    label = QLabel(title + "\n" + solution)
    label.setTextFormat(Qt.TextFormat.PlainText)
    label.setWordWrap(True)
    layout.addWidget(label)
    row = QHBoxLayout()
    keys = (
        [("disableSchedule", "Zamanlamayı kapat"), ("settings", "Başlangıç saatini değiştir")]
        if kind == "schedule"
        else []
        if kind == "unsupported"
        else [("renew", "Bağlantıyı yenile"), ("browser", "Tarayıcıyı aç")]
        if kind in ("identity", "expired", "access", "capture", "missing", "extractor-page")
        else [("retry", "Tekrar dene"), ("settings", "İndirme ayarları")]
    )
    for key, text in keys:
        if key in actions:
            button = QPushButton(translate(text, language))
            button.setObjectName("recovery-" + key)
            button.clicked.connect(lambda checked=False, callback=actions[key]: callback())
            row.addWidget(button)
    row.addStretch()
    layout.addLayout(row)
    return box


class DownloadFeedbackUI:
    def setup_download_feedback(self):
        self.download_overview = QLabel()
        self.download_overview.setObjectName("download-overview")
        self.download_overview.setTextFormat(Qt.TextFormat.PlainText)
        self.download_overview.setWordWrap(True)
        self.detail_layout.addWidget(self.download_overview)
        self.download_schedule_off = QPushButton(
            "Zamanlamayı kapat ve hemen indirilecek şekilde ayarla"
        )
        self.download_schedule_off.clicked.connect(self.disable_download_schedule)
        self.preview.layout().insertWidget(0, self.download_schedule_off)
        self.download_help = None

    def disable_download_schedule(self):
        # Commit only the timing flag to the shared queue, preserving other settings.
        try:
            if getattr(self.manager, "remote", False):
                self.manager.call("settings", {"schedule_enabled": False})
            self.schedule_check.setChecked(False)
            self.save_settings()
            self.clear_download_error()
            self.notice.setText("Zamanlama kapatıldı. İndirmeyi şimdi başlatabilirsin.")
        except Exception as error:
            self.show_download_error(str(error))
        self.update_download_overview()

    def clear_download_error(self):
        if getattr(self, "download_help", None):
            self.download_help.hide()
            self.download_help.deleteLater()
            self.download_help = None

    def show_download_error(self, message, retry=None):
        self.clear_download_error()
        self.notice.setText(diagnostic_text(str(message), getattr(self, "language", "tr"))[-800:])
        actions = {
            "disableSchedule": self.disable_download_schedule,
            "settings": lambda: self.settings_button.setChecked(True),
            "browser": self.open_browser,
        }
        if retry:
            actions["retry"] = retry
        self.download_help = help_widget(message, actions, self)
        layout = self.notice.parentWidget().layout()
        layout.insertWidget(layout.indexOf(self.notice) + 1, self.download_help)

    def update_download_overview(self):
        if not self.metadata:
            return
        scheduled = self.schedule_check.isChecked()
        stamp = self.schedule_time.dateTime().toSecsSinceEpoch()
        expired = scheduled and stamp <= time.time()
        timing = (
            "Başlangıç saati geçmişte. Yeni saat seç veya zamanlamayı kapat."
            if expired
            else "Başlangıç: " + self.schedule_time.dateTime().toString("dd.MM.yyyy HH:mm")
            if scheduled
            else "Başlangıç: Hemen"
        )
        choice = self.quality.currentData() or {}
        method = "Doğrudan dosya" if self.metadata["kind"] == "direct" else "yt-dlp"
        audio = (
            "Yalnız ses"
            if choice.get("audio")
            else choice.get("audioMode") or "Ses bilgisi bilinmiyor"
        )
        if self.metadata["kind"] == "direct":
            text = f"Doğrudan dosya · Orijinal biçim · {timing}"
        else:
            container = "MP3" if choice.get("audio") else self.container.currentText()
            text = f"{method} · {self.quality.currentText()} · {audio} · {container}\n{timing}"
        self.download_overview.setToolTip(self.quality.currentText())
        if self.download_overview.text() != text:
            self.download_overview.setText(text)
        self.download_schedule_off.setVisible(scheduled)
        self.enqueue.setText(
            "Başlangıç saatini düzelt"
            if expired
            else "İndirmeyi zamanla"
            if scheduled
            else "İndirmeyi başlat"
        )
