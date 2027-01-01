'use strict';
const { clean, LABELS } = require('./capture-failures');
const { debug } = require('./build-identity');
function describeEvidence(decision) {
  if (decision?.status === 'verified')
    return {
      status: 'ready',
      strength: 'strong',
      label: 'Kaynak doğrulandı',
      message: 'Bu kaynak seçtiğin oynatıcıyla eşleşiyor.',
    };
  if (decision?.status === 'conflict')
    return {
      status: 'ambiguous',
      strength: 'none',
      label: 'Eşleşme belirsiz',
      message:
        'Birden fazla yayın bu verilerle eşleşiyor. Yanlış videoyu indirmemek için kaynak seçilmedi.',
    };
  if (decision?.reason === 'untracked-byte-transform')
    return {
      status: 'unsupported',
      strength: 'none',
      label: 'Oynatıcı bulundu; kaynak eşleşmesi eksik',
      message:
        (clean(decision.details)
          .map((code) => LABELS[code])
          .slice(0, 2)
          .join(' ') || 'Oynatıcıya aktarılan verinin kaynak bağlantısı doğrulanamadı.') +
        (debug ? ' Tanıyı sayfayı yenilemeden önce başlatıp videoyu tekrar oynat veya yt-dlp yöntemini dene.'
          : ' Sayfayı yenileyip videoyu tekrar oynat veya yt-dlp yöntemini dene.'),
    };
  return {
    status: 'waiting',
    strength: decision?.strength || 'none',
    label: 'Kaynak eşleştiriliyor',
    message:
      decision?.status === 'hint'
        ? 'Yayın adresi görüldü ancak bu oynatıcıya ait olduğu doğrulanmadı. Videoyu oynat veya kaliteyi değiştir.'
        : 'Seçtiğin videoyu oynat veya kaliteyi değiştir. Doğrulanana kadar başka video seçilmeyecek.',
  };
}
module.exports = { describeEvidence };
