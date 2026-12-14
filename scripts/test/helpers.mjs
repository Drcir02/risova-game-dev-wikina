// Shared fixtures for the offline test suite (this file contains no tests).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStoredDoc, normalizeMeta, usedImageIds, deriveSlug } from '../lib/schema.mjs';
import { idForSubmission } from '../lib/submission-dir.mjs';

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const le32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];

const tmpDirs = [];
export function cleanupTmp() {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}
// Node 18 has no reliable top-level after() hook, so temp folders are removed when the process exits.
process.on('exit', cleanupTmp);
export function mkTmp(label = 'x') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `wiki-test-${label}-`));
  tmpDirs.push(d);
  return d;
}

/** Valid WebP header. kind: VP8L | VP8X | VP8 . opts: exif (adds an EXIF chunk), xmpFlag, padTo (total size, via a JUNK chunk). */
export function makeWebp(kind = 'VP8L', w = 64, h = 48, opts = {}) {
  let chunk;
  if (kind === 'VP8L') chunk = [...ascii('VP8L'), ...le32(5), 0x2f, ...le32(((w - 1) | ((h - 1) << 14)) >>> 0)];
  else if (kind === 'VP8X') {
    const cw = w - 1, ch = h - 1;
    chunk = [...ascii('VP8X'), ...le32(10), (opts.exif ? 0x08 : 0) | (opts.xmpFlag ? 0x04 : 0), 0, 0, 0, cw & 255, (cw >> 8) & 255, (cw >> 16) & 255, ch & 255, (ch >> 8) & 255, (ch >> 16) & 255];
  } else chunk = [...ascii('VP8 '), ...le32(10), 0x10, 0, 0, 0x9d, 0x01, 0x2a, w & 255, (w >> 8) & 63, h & 255, (h >> 8) & 63];
  let extra = [];
  if (opts.exif) extra = [...ascii('EXIF'), ...le32(4), 1, 2, 3, 4];
  let body = [...ascii('WEBP'), ...chunk, ...extra];
  if (opts.padTo) {
    const n = Math.max(0, opts.padTo - (8 + body.length + 8)) & ~1;
    body = [...body, ...ascii('JUNK'), ...le32(n), ...new Array(n).fill(0)];
  }
  const out = [...ascii('RIFF'), ...le32(body.length), ...body];
  if (opts.badRiffSize) out.splice(4, 4, ...le32(body.length + 10));
  return Uint8Array.from(out);
}

/** Valid JPEG header. opts: app1 (EXIF-like segment), app13, padTo (via COM segments). */
export function makeJpeg(w = 64, h = 48, opts = {}) {
  const p = [0xff, 0xd8, 0xff, 0xe0, 0, 16, ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  if (opts.app1) p.push(0xff, 0xe1, 0, 8, ...ascii('Exif'), 0, 0);
  if (opts.app13) p.push(0xff, 0xed, 0, 8, ...ascii('8BIM'), 0, 0);
  p.push(0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1);
  if (opts.padTo) {
    let left = opts.padTo - p.length - 14;
    while (left > 4) {
      const n = Math.min(60000, left - 4);
      p.push(0xff, 0xfe, (n + 2) >> 8, (n + 2) & 255, ...new Array(n).fill(0x20));
      left -= n + 4;
    }
  }
  p.push(0xff, 0xda, 0, 12, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0, 1, 2, 3, 0xff, 0xd9);
  return Uint8Array.from(p);
}

export function makePng(w = 4, h = 4) {
  const be = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  return Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, ...ascii('IHDR'), ...be(w), ...be(h), 8, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...ascii('IEND'), 0, 0, 0, 0]);
}
export const GIF = Uint8Array.from([...ascii('GIF89a'), 1, 0, 1, 0, 0, 0, 0, 0x3b]);
export const SVG = Uint8Array.from(ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));

export const UUID_A = '3f2b8c1e-5a47-4d09-9b6e-1c2d3e4f5a6b';
export const UUID_B = '9a1c7e22-0b3d-4f5a-8c6d-7e8f9a0b1c2d';
export const UUID_C = 'c0ffee00-1234-4abc-8def-0123456789ab';

/** Images used by the default meta: cover c1 (webp) and body image i1 (jpeg). */
export function defaultImages() {
  return { c1: makeWebp('VP8L', 160, 90), i1: makeJpeg(120, 80) };
}

export function makeMeta(over = {}, imgs = defaultImages()) {
  const info = (id, type, w, h) => ({ id, type, width: w, height: h, bytes: imgs[id].length });
  return {
    v: 1,
    submissionId: UUID_A,
    title: 'My first article',
    author: 'Ann',
    cover: { image: 'c1', alt: 'The cover' },
    intro: 'What this teaches.',
    content: [
      { type: 'heading', text: 'Setup' },
      { type: 'text', text: 'Some <b>plain</b> text & List<int>' },
      { type: 'list', ordered: false, items: ['one', 'two'] },
      { type: 'image', image: 'i1', alt: 'A picture', caption: 'Caption' },
      { type: 'heading', text: 'Result details' },
    ],
    result: 'It works.',
    files: [{ label: 'Docs', url: 'https://example.com/docs' }],
    apps: ['Unity'],
    license: { accepted: true, id: 'CC-BY-SA-4.0' },
    images: [info('c1', 'image/webp', 160, 90), info('i1', 'image/jpeg', 120, 80)],
    ...over,
  };
}

/** Write submissions/<id>/ the way the Worker would. Returns { id, doc, dir }. */
export function writeSubmission(root, { meta, imgs = defaultImages(), receivedAt = '2026-12-14T10:00:00.000Z', mutateDoc, skipFiles } = {}) {
  const m = meta ?? makeMeta({}, imgs);
  const n = normalizeMeta(m);
  if (!n.ok) throw new Error(`fixture meta invalid: ${n.errors.join('; ')}`);
  const id = idForSubmission(n.value.submissionId);
  const used = usedImageIds(n.value);
  const images = n.value.images.filter((im) => used.has(im.id));
  let doc = buildStoredDoc({ ...n.value, images }, { id, slug: deriveSlug(n.value.title, id), receivedAt });
  if (mutateDoc) doc = mutateDoc(doc) ?? doc;
  const dir = path.join(root, 'submissions', id);
  fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'submission.json'), `${JSON.stringify(doc, null, 2)}\n`);
  for (const im of images) {
    if (skipFiles?.includes(im.id)) continue;
    fs.writeFileSync(path.join(dir, 'images', `${im.id}.${im.type === 'image/webp' ? 'webp' : 'jpg'}`), imgs[im.id]);
  }
  return { id, doc, dir };
}

/** Multipart request body for the Worker. parts: { meta, images: {id: bytes}, fields } */
export async function multipartRequest({ meta, images = {}, fields = {}, origin = 'https://wiki.test', headers = {}, contentLength = true, method = 'POST', url = 'https://worker.test/' }) {
  const fd = new FormData();
  if (meta !== undefined) fd.append('meta', typeof meta === 'string' ? meta : JSON.stringify(meta));
  for (const [id, bytes] of Object.entries(images)) fd.append(`img_${id}`, new Blob([bytes], { type: 'application/octet-stream' }), `${id}.bin`);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const resp = new Response(fd);
  const buf = new Uint8Array(await resp.arrayBuffer());
  const h = { 'content-type': resp.headers.get('content-type'), origin };
  if (contentLength) h['content-length'] = String(buf.length);
  Object.assign(h, headers);
  return new Request(url, { method, headers: h, body: buf });
}
