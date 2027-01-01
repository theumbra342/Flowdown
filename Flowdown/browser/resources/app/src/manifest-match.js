'use strict';
// Only DASH's numeric placeholders become regex, every other character is literal.
function matcher(template) {
  if (typeof template !== 'string' || template.length > 16384) return null;
  let pattern = '';
  const token = /\$(Number|Time)(?:%0(\d{1,2})d)?\$/g;
  let at = 0;
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const m of template.matchAll(token)) {
    pattern += escape(template.slice(at, m.index));
    const width = m[2] ? Number(m[2]) : 1;
    if (width > 20 || width < 1) return null;
    pattern += '\\d{' + width + ',20}';
    at = m.index + m[0].length;
  }
  pattern += escape(template.slice(at));
  try {
    return new RegExp('^' + pattern + '$');
  } catch {
    return null;
  }
}
function matches(item, url) {
  return (item.templateMatchers || []).some((pattern) => pattern.test(url));
}
module.exports = { matcher, matches };
