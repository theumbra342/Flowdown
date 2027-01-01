'use strict';
// Enumerated metadata only. Never publish arbitrary page strings in diagnostic exports.
const LABELS = Object.freeze({
  'origin-unobserved': 'Oynatıcıya verilen verinin ağ kaynağı görülmedi.',
  'origin-range-incomplete': 'Verinin yalnız bir bölümünün kaynağı takip edilebildi.',
  'origin-range-reordered': 'Kaynak parçalarının sırası veya aralıkları değişmiş.',
  'origin-range-limit': 'Kaynak aralığı takip sınırına ulaşıldı.',
  'buffer-resized': 'Takip edilen tamponun boyutu değişmiş.',
  'buffer-shape-unsupported': 'Veri tamponuna erişilemiyor veya tampon türü desteklenmiyor.',
  'typed-array-set-conversion':
    'Diziye yazılırken sayısal tür dönüşümü veya izlenemeyen bir yazma oldu.',
  'typed-array-fill': 'Takip edilen dizinin içeriği fill işlemiyle değiştirildi.',
  'typed-array-reverse': 'Takip edilen dizinin bayt sırası ters çevrildi.',
  'typed-array-sort': 'Takip edilen dizinin içeriği yeniden sıralandı.',
  'typed-array-copy-within': 'Dizi içi kopyalamanın kaynak aralıkları doğrulanamadı.',
  'data-view-write': 'Tampona DataView üzerinden yeni değerler yazıldı.',
  'blob-composition-untracked': 'Blob oluşturulurken bütün parçaların kaynakları takip edilemedi.',
  'partial-resource': 'Blob, doğrulanmış tam bir kaynak dosyası oluşturmuyor.',
  'mse-append-error': 'Oynatıcı veri ekleme işlemini hata ile sonlandırdı.',
  'mse-change-type': 'Oynatıcı akış türünü değiştirdi; yeni başlangıç verisi bekleniyor.',
  'mse-source-buffer-limit': 'Oynatıcı tamponu takip sınırına ulaşıldı.',
  'mse-report-invalid': 'Oynatıcı tampon bildirimi doğrulanamadı.',
  'worker-proof-invalid': 'Worker aktarımının kaynak kanıtı doğrulanamadı.',
  'protected-track': 'Korumalı bir medya izi bildirildi.',
  'observer-unavailable': 'Oynatıcı veri gözlemcisi kullanılamıyor.',
});
const CODES = Object.freeze(Object.keys(LABELS));
function clean(values) {
  if (!Array.isArray(values)) return [];
  return [
    ...new Set(
      values.slice(0, 32).filter((code) => typeof code === 'string' && Object.hasOwn(LABELS, code)),
    ),
  ].slice(0, 8);
}
module.exports = { CODES, clean, LABELS };
