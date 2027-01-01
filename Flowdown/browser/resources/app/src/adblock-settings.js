'use strict';
const MODES = ['standard', 'aggressive'];
const DEFAULTS = { mode: 'aggressive', cosmetic: true, popups: true };
function clean(value = {}, defaults = false) {
  const result = defaults ? { ...DEFAULTS } : {};
  if (MODES.includes(value?.mode)) result.mode = value.mode;
  for (const key of ['cosmetic', 'popups'])
    if (typeof value?.[key] === 'boolean') result[key] = value[key];
  return result;
}
function site(value) {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch {
    return '';
  }
}
function sites(value) {
  return Object.fromEntries(
    Object.entries(value || {})
      .filter(([key]) => site(key) === key)
      .slice(-500)
      .map(([key, entry]) => [key, clean(entry)]),
  );
}
function effective(prefs = {}, url) {
  return { ...clean(prefs.adblockSettings, true), ...clean(prefs.adblockSites?.[site(url)]) };
}
module.exports = { clean, sites, site, effective };
