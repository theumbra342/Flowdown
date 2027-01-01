'use strict';

const { randomUUID } = require('node:crypto');
const LIMIT = 1000;

function pageURL(value) {
  if (typeof value !== 'string' || value.length > 4096) return '';
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        /\.(?:m3u8|mpd|m4s|cmfv|cmfa|ts)$/i.test(url.pathname)) return '';
    return url.href.length <= 4096 ? url.href : '';
  } catch {
    return '';
  }
}

function titleFor(title, url) {
  const value = typeof title === 'string' ? title.trim().slice(0, 200) : '';
  return value && value !== url ? value : new URL(url).hostname;
}

function restore(input) {
  const seen = new Set(), ids = new Set(), entries = [];
  for (const item of Array.isArray(input) ? input.slice(0, LIMIT) : []) {
    const url = pageURL(item?.url);
    const id = item?.id;
    if (!url || seen.has(url) || typeof id !== 'string' || !/^[\da-f-]{36}$/.test(id) || ids.has(id)) continue;
    ids.add(id);
    seen.add(url);
    entries.push({ id, url, title: titleFor(item.title, url) });
  }
  return entries;
}

function add(entries, pages) {
  const seen = new Set(entries.map(({ url }) => url));
  let added = 0, duplicate = 0;
  for (const page of pages) {
    if (page.private || page.home || page.internal) continue;
    const url = pageURL(page.url);
    if (!url) continue;
    if (seen.has(url)) { duplicate++; continue; }
    if (entries.length >= LIMIT) break;
    seen.add(url);
    entries.push({ id: randomUUID(), url, title: titleFor(page.title, url) });
    added++;
  }
  return { added, duplicate, full: entries.length >= LIMIT };
}

module.exports = { pageURL, restore, add };
