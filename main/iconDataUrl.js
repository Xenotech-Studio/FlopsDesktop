const MAX_DATA_ICON_BYTES = 256 * 1024;
const IMAGE_MIME = 'image/(?:png|jpeg|gif|webp|avif|svg\\+xml|x-icon|vnd\\.microsoft\\.icon)';
const BASE64_DATA_ICON = new RegExp(`^data:(${IMAGE_MIME});base64,([a-z0-9+/=]+)$`, 'i');
const TEXT_SVG_DATA_ICON = /^data:(image\/svg\+xml)(?:;charset=(?:utf-8|us-ascii))?,(.*)$/is;

function canonicalDataIcon(value) {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_DATA_ICON_BYTES * 4 / 3) + 256) return null;
  let type, bytes;
  const encoded = BASE64_DATA_ICON.exec(value);
  if (encoded) {
    type = encoded[1].toLowerCase();
    try { bytes = Buffer.from(encoded[2], 'base64'); } catch { return null; }
  } else {
    const svg = TEXT_SVG_DATA_ICON.exec(value);
    if (!svg) return null;
    type = svg[1].toLowerCase();
    try { bytes = Buffer.from(decodeURIComponent(svg[2]), 'utf8'); } catch { return null; }
    const head = bytes.subarray(0, Math.min(bytes.length, 1024)).toString('utf8')
      .replace(/^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?/i, '').trimStart();
    if (!/^<svg(?:\s|>)/i.test(head)) return null;
  }
  if (!bytes.length || bytes.length > MAX_DATA_ICON_BYTES) return null;
  return `data:${type};base64,${bytes.toString('base64')}`;
}

module.exports = { canonicalDataIcon, MAX_DATA_ICON_BYTES };
