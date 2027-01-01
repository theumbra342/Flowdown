# Flowdown ve CloseShare sürüm hazırlığı

1. Windows ZIP’ini temiz bir klasöre çıkar. `Flowdown.exe` ile ilk açılışı, dil değişimini, iki tarayıcıyı ve paylaşım penceresini kontrol et.
2. Android Studio’da `CloseShare` projesini aç. **Build → Generate Signed Bundle / APK → APK** adımlarından release yapılandırmasını seç. Önceki Android sürümünün güncellenebilmesi için aynı imza anahtarını ve önceki sürümden büyük bir versionCode kullan. Projenin applicationId ve QR şeması eski eşleşmelerle uyumluluk için korunur.
3. Android 10 veya daha yeni bir cihazda dil seçimini, tanıtımı ve QR üzerinden iki yönlü dosya aktarımını dene. İmzalı APK’yı doğrula. İmzalama anahtarını veya parolayı depoya ekleme.
4. GitHub depoya bu kaynak ağacını gönder. **Releases → Draft a new release** ekranında sürüm etiketini seç. Windows ZIP, yayın imzalı APK ve doğrulama toplamlarını yükle. Sürüm metni için [RELEASE-NOTES.md](RELEASE-NOTES.md) dosyasını kullanabilirsin. GitHub kaynak arşivini etiketten otomatik üretir.
5. Dağıtımdan önce paketteki bağımlılıkların bildirimlerini ve ilgili sürümlere ait kaynak sağlama yükümlülüklerini kontrol et. Deneme APK’sını, imzasız APK’yı, yerel profilleri, günlükleri, kilit dosyalarını ve yedekleri yükleme.

Doğrulama için Windows PowerShell’de `Get-FileHash -Algorithm SHA256 .\dosya.zip` komutunu kullan.
