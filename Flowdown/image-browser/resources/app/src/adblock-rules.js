'use strict';
// Brave 0.13.3 has no popup request type. A second engine uses "other" only
// for window-open checks, preserving ABP patterns, domain options and exceptions.
function popupFilters(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => {
      if (!line || /^[![]/.test(line) || line.includes('##') || line.includes('#@#')) return line;
      const at = line.lastIndexOf('$');
      if (at < 0) return line;
      const options = line.slice(at + 1).split(',');
      if (!options.some((v) => /^~?(popup|popunder)$/i.test(v))) return line;
      return (
        line.slice(0, at + 1) +
        [
          ...new Set(
            options.map((v) =>
              /^~?(popup|popunder)$/i.test(v) ? (v.startsWith('~') ? '~' : '') + 'other' : v,
            ),
          ),
        ].join(',')
      );
    })
    .join('\n');
}
module.exports = { popupFilters };
