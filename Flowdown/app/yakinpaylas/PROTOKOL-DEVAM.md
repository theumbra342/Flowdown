# YakınPaylaş YP10 parça protokolü 2

Akış Görsel’in güncel 0.13.10 sürümündeki devam protokolü korunup Akış İndir’e de taşındı. Eski işlemler 1–6 ve QR v1 aynıdır. Her bağlantıda YP10 int32 magic, text 8 haneli kod ve byte kabul yanıtı ardından tek işlem yapılır. TLS eklenmedi.

`text`: big-endian int32 UTF-8 bayt uzunluğu + içerik, en fazla 8192 bayt. Sayılar big-endian. Devam kimliği 32 küçük harfli hex karakter; dosya özeti text olarak 64 hex karakter. Parça özeti **32 ham bayt**. En büyük parça 262144 bayt. İstemci aktarım kimliğini, kaynak özetini, hedefi ve doğrulanmış offset’i kalıcı saklamalıdır.

| İşlem | İstek | Yanıt |
|---|---|---|
| 7 Yetenek | byte 7 | text JSON: protocol=2, resume=true, chunkSize=262144, name |
| 8 Gönderimi başlat/devam | text kimlik, text dosyaAdı, int64 toplamBoyut, text tamSHA256 | byte 1 + int64 doğrulanmışOffset; daha önce tamamlanmışsa byte 2 + int64 toplamBoyut |
| 9 Parça gönder | text kimlik, int64 offset, int32 parçaBoyutu, içerik, 32 ham bayt parçaSHA256 | byte 1 + int64 yeniDoğrulanmışOffset |
| 10 Gönderimi bitir | text kimlik | Tam dosya SHA-256 doğrulanıp yayımlanınca byte 1 |
| 11 Paylaşım manifesti | text paylaşımId | int32 öğeSayısı, text kökAdı, byte tür (0 dosya/1 klasör), int64 toplamBoyut; her öğe byte tür + text göreliYol; dosyada ayrıca int64 boyut + text tamSHA256 |
| 12 Parça al | text aktarımKimliği, text paylaşımId, text göreliYol (tek dosyada boş), text tamSHA256, int64 offset, int32 istenenBoyut | int32 dönenBoyut, içerik, 32 ham bayt parçaSHA256 |
| 13 Gönderimi iptal et | text kimlik | byte 1; yalnız kendi kısmi dosyası kaldırılır, iptal kaydı saklanır |
| 14 Gönderimi duraklat | text kimlik | byte 1; doğrulanmış offset saklanır |
| 15 Alım durumunu bildir | text kimlik, byte durum (0 duraklat/1 tamamlandı/2 iptal) | byte 1 |

Hatalarda başarı yanıtı gelmeden bağlantı kapanır. İstemci son **onaylanan** parça konumundan yeniden dener. Bozuk veya yarım parça ilerleme sayılmaz. Gönderim kaydı gelen klasöründeki `.yakin-resume` alanındadır; sunucu yeniden başlasa da yüklenir. Yayım günlüğü son onay/kayıt kaybında aynı dosyayı tekrar üretmemek için kullanılır. Kaynak adı, boyutu veya özeti değişirse yeni kimlik gerekir. Gönderim kimliği başkasının dosya yolu değildir.

Klasör indirmeleri manifestteki her dosyaya ayrı aktarım kimliği verilerek devam ettirilebilir; boş klasörler korunmalıdır. Devamlı yükleme işlemleri tek dosya içindir; eski klasör gönderme işlemi 6 değişmedi. Windows’un Duraklat/Devam denetimi yeni aktarımı durdurur/açar; karşı istemci parça isteğini yeniden yapmalıdır. Mevcut Android v5 bu uzantıyı kullanmaz.
