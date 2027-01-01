package com.eren.yakinpaylasqr;

final class Messages {
    private Messages() {}
    static String show(android.content.Context context, String value) {
        if (value == null || context.getSharedPreferences("appearance",0).getBoolean("turkish",false)) return value;
        switch (value) {
            case "Dosya adı okunamadı.": return "Cannot read file name.";
            case "Dosya açılamadı.": return "Cannot open file.";
            case "Klasör çok derin veya tekrar ediyor.": return "Folder too deep or cyclic.";
            case "Klasör okunamadı.": return "Cannot read folder.";
            case "En fazla 10.000 klasör öğesi desteklenir.": return "Up to 10,000 folder entries are supported.";
            case "Gelen klasörü okunamadı.": return "Cannot read incoming folder.";
            case "Dosya veya klasör oluşturulamadı.": return "Cannot create file or folder.";
            case "Dosya için klasör bilgisi geldi.": return "Expected a file but received folder information.";
            case "Dosya yazılamadı.": return "Cannot write file.";
            case "Seçilen klasör dosyayı yeniden adlandırmayı desteklemiyor.": return "The selected folder does not support renaming files.";
            case "Geçerli IP, port ve 8 haneli kod gerekli.": return "Enter a valid IP address, port and 8-digit code.";
            case "Geçersiz IPv4 adresi.": return "Invalid IPv4 address.";
            case "Geçerli bir CloseShare kodu okut.": return "Scan a valid CloseShare code.";
            case "Bilgisayarda duraklatıldı": return "Paused on computer";
            case "Eşleştirme kodu": return "Pairing code";
            case "Bağlantı kurulamadı. Yarım aktarım korundu; aynı öğeyi tekrar seçerek devam edebilirsin.": return "Connection failed. Select the same item to resume the saved transfer.";
            case "Bağlantı bekleniyor · ": return "Waiting for connection · ";
            case "Geçersiz aktarım yanıtı.": return "Invalid transfer response.";
            case "Geçersiz dosya listesi.": return "Invalid file list.";
            case "Geçersiz dosya bilgisi.": return "Invalid file details.";
            case "Paylaşım türü değişti.": return "Share type changed.";
            case "Parça SHA-256 doğrulaması başarısız.": return "Chunk SHA-256 verification failed.";
            case "Dosya SHA-256 doğrulaması başarısız; yeniden başlat.": return "File SHA-256 verification failed. Restart the transfer.";
            case "Çok fazla dosya.": return "Too many files.";
            case "Tekrarlı dosya yolu.": return "Duplicate file path.";
            case "Doğrulama hazırlanıyor · ": return "Preparing verification · ";
            case "Geçersiz devam konumu.": return "Invalid resume position.";
            case "Kaynak değişti.": return "Source changed.";
            case "Kaynak dosya değişti.": return "Source file changed.";
            case "Devam konumu değişti.": return "Resume position changed.";
            case "Yarım aktarım korundu.": return "Partial transfer saved.";
            case "Geçersiz yetenek yanıtı.": return "Invalid capability response.";
            case "Aktarım iptal edildi.": return "Transfer cancelled.";
            case "Eşleştirme kodu yanlış veya paylaşım yeniden başlatılmış. QR kodunu tekrar okut.": return "Wrong pairing code or sharing restarted. Scan the QR code again.";
            case "Geçersiz paylaşım listesi.": return "Invalid share list.";
            case "Geçersiz paylaşım öğesi.": return "Invalid shared item.";
            case "Geçersiz klasör listesi.": return "Invalid folder list.";
            case "Tekrarlı veya geçersiz klasör yolu.": return "Duplicate or invalid folder path.";
            case "Klasör boyutu tutarsız.": return "Inconsistent folder size.";
            case "Klasör toplam boyutu uyuşmuyor.": return "Total folder size mismatch.";
            case "Bilgisayar dosyayı doğrulamadı.": return "Computer did not verify the file.";
            case "Klasör çok büyük.": return "Folder too large.";
            case "Bilgisayar klasörü doğrulamadı.": return "Computer did not verify the folder.";
            case "Aktarım yarıda kesildi.": return "Transfer interrupted.";
            case "SHA-256 doğrulaması başarısız. Dosya kaydedilmedi.": return "SHA-256 verification failed. File not saved.";
            case "Kaynak dosyanın boyutu değişti.": return "Source file size changed.";
            case "Geçersiz dosya boyutu.": return "Invalid file size.";
            case "Geçersiz metin uzunluğu.": return "Invalid text length.";
            case "Metin çok uzun.": return "Text too long.";
            case "Geçersiz klasör yolu.": return "Invalid folder path.";
            case "Klasör çok derin.": return "Folder too deep.";
            case "Aktarıma hazır": return "Ready to transfer";
            case "Önce mevcut aktarımı bitir.": return "Finish the current transfer first.";
            case "Bağlantı hazırlanıyor…": return "Preparing connection…";
            case "Dosya aktarımları": return "File transfers";
            case "Aktarım duraklatıldı": return "Transfer paused";
            case "Devam et": return "Resume";
            case "Duraklat": return "Pause";
            case "İptal et": return "Cancel";
            case "İptal ediliyor…": return "Cancelling…";
            case "Tamamlandı": return "Completed";
            case "Aktarım doğrulandı ve dosyalar kaydedildi.": return "Transfer verified and files saved.";
            case "İptal edildi": return "Cancelled";
            case "Aktarım bekliyor": return "Transfer pending";
            case "Yarım aktarım temizlendi.": return "Partial transfer removed.";
            case "Yarım aktarım korundu; aynı öğeyi yeniden seç.": return "Partial transfer saved. Select the same item again.";
            case "Android arka plan süresi doldu. Yarım aktarım korundu; uygulamadan devam et.": return "Android background time limit reached. Resume the saved transfer in the app.";
            default: return value;
        }
    }
}
