'use strict';

const selectImagesInPage = require('./image-selection-overlay');
const MAX_IMAGES = 400;
const MAX_URL = 4096;
const IMAGE_WORLD = 1006;

function imageURL(raw, base) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL) return null;
  try {
    const url = new URL(raw, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    return url.href.length <= MAX_URL ? url.href : null;
  } catch {
    return null;
  }
}

async function selectImages(webContents, mode, token) {
  const code = `(${selectImagesInPage.toString()})(${JSON.stringify(mode)}, ${JSON.stringify(token)}, ${MAX_IMAGES}, ${MAX_URL})`;
  const selected = await webContents.executeJavaScriptInIsolatedWorld(IMAGE_WORLD, [{ code }]);
  if (!Array.isArray(selected?.items) || !['download', 'collect'].includes(selected.action)) return null;
  const items = [];
  const seen = new Set();
  for (const item of selected.items.slice(0, MAX_IMAGES)) {
    const url = imageURL(item?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    items.push({
      url, label: typeof item.label === 'string' ? item.label.slice(0, 80) : '',
      bounds: Array.isArray(item.bounds) && item.bounds.length === 4 && item.bounds.every(Number.isFinite)
        ? item.bounds : null,
    });
  }
  return { items, action: selected.action, viewport: selected.viewport };
}

async function collectionThumbnails(webContents, { items, viewport }) {
  if (!Array.isArray(viewport) || viewport.length !== 2 ||
      !viewport.every((dimension) => Number.isFinite(dimension) && dimension > 0)) return;
  if (!items.some(({ bounds }) => bounds)) return;
  // Capture what the page already displays without issuing extra image requests.
  const page = await webContents.capturePage().catch(() => null);
  if (!page || page.isEmpty()) return;
  const { width, height } = page.getSize();
  if (width * height > 20_000_000) return;
  const [scaleX, scaleY] = [width / viewport[0], height / viewport[1]];
  for (const item of items) {
    if (!item.bounds) continue;
    const [left, top, right, bottom] = item.bounds;
    const x = Math.max(0, Math.floor(left * scaleX)), y = Math.max(0, Math.floor(top * scaleY));
    const w = Math.min(width, Math.ceil(right * scaleX)) - x;
    const h = Math.min(height, Math.ceil(bottom * scaleY)) - y;
    if (w < 4 || h < 4) continue;
    const scale = Math.min(1, 112 / Math.max(w, h));
    const image = page.crop({ x, y, width: w, height: h }).resize({
      width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)),
    });
    const bytes = image.toJPEG(68);
    if (bytes.length && bytes.length <= 16_384) item.thumbnail = 'data:image/jpeg;base64,' + bytes.toString('base64');
  }
}

function cancel(webContents, token) {
  if (webContents.isDestroyed()) return;
  const code = `if (globalThis.__akisImagePick?.token === ${JSON.stringify(token)}) globalThis.__akisImagePick.cancel()`;
  webContents.executeJavaScriptInIsolatedWorld(IMAGE_WORLD, [{ code }]).catch(() => {});
}

module.exports = { selectImages, collectionThumbnails, cancel, imageURL, MAX_IMAGES };
