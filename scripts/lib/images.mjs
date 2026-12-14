// Byte-level image inspection (no decoding): safe for the Worker's 10 ms CPU budget.
//
// Only WebP and JPEG are accepted (the browser re-encodes everything to one of them). Checks:
//   magic bytes (never the declared MIME type or file name), header dimensions, longest side by role,
//   size, and that no EXIF / XMP / IPTC metadata is left (JPEG APP1 + APP13, WebP EXIF + XMP chunks/flags).
// Pure ES module, no Node-only imports (bundled into the Worker).

import { LIMITS } from './schema.mjs';

const le32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const tag = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

function kind(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 12 && tag(b, 0) === 'RIFF' && tag(b, 8) === 'WEBP') return 'webp';
  return null;
}

/** JPEG: walk the marker segments up to the start of scan. Returns { width, height, metadata } or null. */
function parseJpeg(b) {
  let p = 2;
  let size = null;
  let metadata = false;
  for (let guard = 0; guard < 500 && p + 3 < b.length; guard++) {
    if (b[p] !== 0xff) return null;
    let m = b[p + 1];
    while (m === 0xff && p + 2 < b.length) { p++; m = b[p + 1]; } // fill bytes
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { p += 2; continue; } // markers without a length
    if (m === 0xd9) break; // EOI
    const len = (b[p + 2] << 8) | b[p + 3];
    if (len < 2 || p + 2 + len > b.length) return null;
    if (m === 0xe1 || m === 0xed) metadata = true; // APP1 (EXIF, XMP), APP13 (IPTC / Photoshop)
    if (!size && m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (len < 8) return null;
      size = { height: (b[p + 5] << 8) | b[p + 6], width: (b[p + 7] << 8) | b[p + 8] };
    }
    if (m === 0xda) break; // start of scan: all header segments are behind us
    p += 2 + len;
  }
  return size ? { ...size, metadata } : null;
}

/** WebP: walk the RIFF chunks. Returns { width, height, metadata } or null. */
function parseWebp(b) {
  if (b.length < 20) return null;
  if (le32(b, 4) + 8 !== b.length) return null; // RIFF size must match the file exactly (no trailing bytes)
  let p = 12;
  let size = null;
  let canvas = null;
  let metadata = false;
  for (let guard = 0; guard < 64 && p + 8 <= b.length; guard++) {
    const t = tag(b, p);
    const len = le32(b, p + 4);
    const d = p + 8; // chunk data
    if (d + len > b.length) return null;
    if (t === 'EXIF' || t === 'XMP ') metadata = true;
    else if (t === 'VP8X') {
      if (len < 10) return null;
      if (b[d] & 0x0c) metadata = true; // EXIF / XMP flag bits
      canvas = { width: 1 + (b[d + 4] | (b[d + 5] << 8) | (b[d + 6] << 16)), height: 1 + (b[d + 7] | (b[d + 8] << 8) | (b[d + 9] << 16)) };
    } else if (t === 'VP8 ' && !size) {
      if (len < 10 || b[d + 3] !== 0x9d || b[d + 4] !== 0x01 || b[d + 5] !== 0x2a) return null;
      size = { width: (b[d + 6] | (b[d + 7] << 8)) & 0x3fff, height: (b[d + 8] | (b[d + 9] << 8)) & 0x3fff };
    } else if (t === 'VP8L' && !size) {
      if (len < 5 || b[d] !== 0x2f) return null;
      size = {
        width: 1 + (b[d + 1] | ((b[d + 2] & 0x3f) << 8)),
        height: 1 + ((b[d + 2] >> 6) | (b[d + 3] << 2) | ((b[d + 4] & 0x0f) << 10)),
      };
    }
    p = d + len + (len & 1);
  }
  const dims = canvas || size;
  return dims ? { ...dims, metadata } : null;
}

/**
 * Inspect an image given as a Uint8Array. role: 'cover' | 'body' (sets the longest-side limit).
 * Returns { ok:true, type, ext, width, height, bytes }
 *      or { ok:false, kind:'too_large' | 'bad_type' | 'invalid', error } (error is safe to show to a contributor).
 */
export function inspectImage(bytes, role = 'body') {
  const n = bytes.length;
  if (n === 0) return { ok: false, kind: 'invalid', error: 'is empty' };
  if (n > LIMITS.imageBytesMax) {
    return { ok: false, kind: 'too_large', error: `is larger than ${Math.round(LIMITS.imageBytesMax / 1024)} KB` };
  }
  const ext = kind(bytes);
  if (!ext) return { ok: false, kind: 'bad_type', error: 'is not a WebP or JPEG image (checked by file contents, not by name)' };
  const info = ext === 'jpg' ? parseJpeg(bytes) : parseWebp(bytes);
  if (!info || !(info.width > 0) || !(info.height > 0)) return { ok: false, kind: 'invalid', error: 'has an unreadable or damaged image header' };
  if (info.metadata) return { ok: false, kind: 'invalid', error: 'still contains EXIF, XMP or IPTC metadata; re-save the image without it' };
  const max = role === 'cover' ? LIMITS.coverMaxSide : LIMITS.bodyMaxSide;
  if (Math.max(info.width, info.height) > max) {
    return { ok: false, kind: 'invalid', error: `is too large in pixels (${info.width}x${info.height}); the longest side may be ${max}px` };
  }
  return { ok: true, type: ext === 'jpg' ? 'image/jpeg' : 'image/webp', ext, width: info.width, height: info.height, bytes: n };
}
