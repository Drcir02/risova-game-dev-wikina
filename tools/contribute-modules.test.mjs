// Node tests for assets/js/contribute/{images,draft,submit}.js  (no installs)
//   node tools/contribute-modules.test.mjs
// The modules are plain browser scripts; they are evaluated here with window = globalThis and the browser
// APIs they touch (canvas, createImageBitmap, XMLHttpRequest, localStorage, indexedDB, timers) replaced by fakes.
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

globalThis.window = globalThis;
for (const f of ['images', 'draft', 'submit']) {
  const rel = `assets/js/contribute/${f}.js`;
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { filename: rel });
}
const Wiki = globalThis.Wiki;

function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: true });
}
function unsetGlobal(name) { delete globalThis[name]; }

/* ---------- tiny runner ---------- */
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const plain = (x) => JSON.parse(JSON.stringify(x));
const tick = () => new Promise((r) => setImmediate(r));
async function rejects(promise) {
  try { await promise; } catch (e) { return e; }
  assert.fail('expected the promise to reject');
}

/* ---------- byte builders ---------- */
const le32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const be16 = (n) => [(n >> 8) & 255, n & 255];
const be32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const str = (s) => [...s].map((c) => c.charCodeAt(0));

function riffWebp(chunks, { trailing = 0, riffDelta = 0 } = {}) {
  let body = str('WEBP');
  for (const [tag, payload] of chunks) {
    body = body.concat(str(tag), le32(payload.length), payload, payload.length & 1 ? [0] : []);   // concat: payloads can be 400 KB
  }
  return new Uint8Array([].concat(str('RIFF'), le32(body.length + riffDelta), body, new Array(trailing).fill(0)));
}
const vp8 = (payloadLen) => ['VP8 ', new Array(payloadLen).fill(7)];
function webpOfSize(total) {                               // total must be even and >= 22
  return riffWebp([vp8(total - 20)]);
}
const vp8x = (flags, w, h) => ['VP8X', [flags, 0, 0, 0, (w - 1) & 255, ((w - 1) >> 8) & 255, ((w - 1) >> 16) & 255, (h - 1) & 255, ((h - 1) >> 8) & 255, ((h - 1) >> 16) & 255]];

function jpegBytes({ width = 640, height = 480, app1 = false, app13 = false, com = false, eoi = true } = {}) {
  const out = [0xFF, 0xD8];
  out.push(0xFF, 0xE0, 0x00, 0x10, ...str('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0);
  if (app1) out.push(0xFF, 0xE1, ...be16(2 + 6 + 4), ...str('Exif'), 0, 0, 1, 2, 3, 4);
  if (app13) out.push(0xFF, 0xED, ...be16(2 + 4), 9, 9, 9, 9);
  if (com) out.push(0xFF, 0xFE, ...be16(2 + 3), 65, 66, 67);
  out.push(0xFF, 0xC0, 0x00, 0x11, 8, ...be16(height), ...be16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1);
  out.push(0xFF, 0xDA, 0x00, 0x0C, 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3F, 0, 1, 2, 3, 4, 5);
  if (eoi) out.push(0xFF, 0xD9);
  return new Uint8Array(out);
}
function jpegOfSize(total) {                               // plain clean JPEG padded to `total` bytes
  const base = jpegBytes();
  const pad = new Array(Math.max(0, total - base.length)).fill(9);   // 9 is not 0xFF, so it is plain scan data
  return new Uint8Array([...base.slice(0, base.length - 2), ...pad, 0xFF, 0xD9]);
}
const pngBytes = (w, h) => new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, ...be32(13), ...str('IHDR'), ...be32(w), ...be32(h), 8, 6, 0, 0, 0, 0, 0, 0, 0]);
const gifBytes = (w, h, v = '89a') => new Uint8Array([...str('GIF' + v), w & 255, w >> 8, h & 255, h >> 8, 0, 0, 0]);
const heicBytes = (brand = 'heic') => new Uint8Array([0, 0, 0, 24, ...str('ftyp'), ...str(brand), 0, 0, 0, 0, ...str('mif1'), ...str('heic')]);

/* =====================================================================================
   images.js: pure logic
   ===================================================================================== */
const I = Wiki.images._internal;

test('images.sniff: real type from magic bytes', () => {
  assert.equal(I.sniff(jpegBytes()), 'jpeg');
  assert.equal(I.sniff(pngBytes(10, 10)), 'png');
  assert.equal(I.sniff(gifBytes(2, 2, '89a')), 'gif');
  assert.equal(I.sniff(gifBytes(2, 2, '87a')), 'gif');
  assert.equal(I.sniff(webpOfSize(100)), 'webp');
  assert.equal(I.sniff(heicBytes('heic')), 'heic');
  assert.equal(I.sniff(heicBytes('heix')), 'heic');
  assert.equal(I.sniff(heicBytes('mif1')), 'heic');
  assert.equal(I.sniff(heicBytes('avif')), 'avif');
  assert.equal(I.sniff(new Uint8Array(str('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))), null);
  assert.equal(I.sniff(new Uint8Array(str('<?xml version="1.0"?><svg/>'))), null);
  assert.equal(I.sniff(new Uint8Array(str('GIF90a123456'))), null);
  assert.equal(I.sniff(new Uint8Array(str('RIFF\0\0\0\0WAVEfmt '))), null);      // RIFF but not WebP
  assert.equal(I.sniff(new Uint8Array(str('%PDF-1.7 hello'))), null);
  assert.equal(I.sniff(new Uint8Array([0xFF, 0xD8])), null);                        // too short for the 3-byte JPEG magic
  assert.equal(I.sniff(new Uint8Array(0)), null);
  assert.equal(I.sniff(null), null);
});

test('images.headerSize: dimensions from headers', () => {
  assert.deepEqual(plain(I.headerSize(pngBytes(4000, 3000), 'png')), { width: 4000, height: 3000 });
  assert.deepEqual(plain(I.headerSize(gifBytes(320, 200), 'gif')), { width: 320, height: 200 });
  assert.deepEqual(plain(I.headerSize(jpegBytes({ width: 5000, height: 2500, app1: true }), 'jpeg')), { width: 5000, height: 2500 });
  const x = riffWebp([vp8x(0, 1234, 567), vp8(40)]);
  assert.deepEqual(plain(I.headerSize(x, 'webp')), { width: 1234, height: 567 });
  assert.equal(I.headerSize(new Uint8Array(str('junk')), 'png'), null);
  const noIhdr = pngBytes(4000, 3000); noIhdr[12] = 0x58;                          // signature but no IHDR chunk: do not trust the numbers
  assert.equal(I.headerSize(noIhdr, 'png'), null);
});

test('images.fitSize: longest side clamp, never upscales', () => {
  assert.deepEqual(plain(I.fitSize(4000, 3000, 1600)), { width: 1600, height: 1200, scale: 0.4 });
  assert.deepEqual(plain(I.fitSize(3000, 4000, 1400)), { width: 1050, height: 1400, scale: 0.35 });
  assert.equal(I.fitSize(8, 8, 1600).width, 8);
  assert.equal(I.fitSize(1600, 900, 1600).width, 1600);
  assert.equal(I.fitSize(1601, 900, 1600).width, 1600);
  const thin = I.fitSize(10000, 10, 1600);
  assert.equal(thin.width, 1600);
  assert.equal(thin.height, 2);
  assert.equal(I.fitSize(100000, 1, 1600).height, 1);          // never 0
  assert.equal(I.fitSize(3, 4000, 1400).width, 1);
});

test('images.nextSide: shrinks by 15% or by the byte ratio, respects the floor', () => {
  assert.equal(I.nextSide(1600, 320000, 307200, 600), 1360);   // barely over: the 0.85 step
  const far = I.nextSide(1600, 1228800, 307200, 600);          // 4x over: area guess sqrt(0.25)*0.95
  assert.ok(far < 1360 && far >= 600, String(far));
  assert.equal(far, Math.floor(1600 * 0.475));
  assert.equal(I.nextSide(700, 3e6, 307200, 600), 600);         // never below the floor
  assert.equal(I.nextSide(600, 3e6, 307200, 600), 600 - 0 === 600 ? 600 : 0);
  for (const bytes of [1, 307201, 5e6]) assert.ok(I.nextSide(1000, bytes, 307200, 600) < 1000);
});

test('images.qualityLadder: starts near 0.82 and only goes down', () => {
  const w = I.qualityLadder('webp', true);
  assert.equal(w[0], 0.82);
  for (let i = 1; i < w.length; i++) assert.ok(w[i] < w[i - 1]);
  assert.ok(I.qualityLadder('webp', false)[0] < w[0]);
  assert.ok(I.qualityLadder('jpeg', true).length >= 3);
  const copy = I.qualityLadder('webp', true); copy.push(1);
  assert.equal(I.qualityLadder('webp', true).length, w.length);   // returns a copy
});

test('images.checkOutput: WebP', () => {
  assert.equal(I.checkOutput(webpOfSize(2000), 'image/webp'), '');
  assert.equal(I.checkOutput(riffWebp([vp8x(0x10, 100, 100), vp8(40)]), 'image/webp'), '');          // alpha flag is fine
  assert.match(I.checkOutput(riffWebp([vp8(40), ['EXIF', [1, 2, 3, 4]]]), 'image/webp'), /EXIF/);
  assert.match(I.checkOutput(riffWebp([vp8(40), ['XMP ', [1, 2, 3, 4]]]), 'image/webp'), /XMP/);
  assert.match(I.checkOutput(riffWebp([vp8x(0x08, 10, 10), vp8(40)]), 'image/webp'), /metadata/);   // EXIF flag
  assert.match(I.checkOutput(riffWebp([vp8x(0x04, 10, 10), vp8(40)]), 'image/webp'), /metadata/);   // XMP flag
  assert.match(I.checkOutput(riffWebp([vp8(40)], { trailing: 3 }), 'image/webp'), /trailing/);
  assert.match(I.checkOutput(riffWebp([vp8(40)], { riffDelta: 10 }), 'image/webp'), /truncated/);
  assert.match(I.checkOutput(pngBytes(5, 5), 'image/webp'), /not a WebP/);
});

test('images.checkOutput: JPEG', () => {
  assert.equal(I.checkOutput(jpegBytes(), 'image/jpeg'), '');
  assert.match(I.checkOutput(jpegBytes({ app1: true }), 'image/jpeg'), /metadata/);
  assert.match(I.checkOutput(jpegBytes({ app13: true }), 'image/jpeg'), /metadata/);
  assert.match(I.checkOutput(jpegBytes({ com: true }), 'image/jpeg'), /metadata/);
  assert.match(I.checkOutput(jpegBytes({ eoi: false }), 'image/jpeg'), /end marker/);
  assert.match(I.checkOutput(pngBytes(5, 5), 'image/jpeg'), /not a JPEG/);
  assert.match(I.checkOutput(jpegBytes(), 'image/png'), /unsupported/);
});

test('images.limits: WIKI_CONFIG with built-in fallback', () => {
  unsetGlobal('WIKI_CONFIG');
  assert.deepEqual(plain(I.limits()), { imageBytesMax: 307200, coverMaxSide: 1600, bodyMaxSide: 1400, inputBytesMax: 10485760 });
  setGlobal('WIKI_CONFIG', { limits: { imageBytesMax: 1000, coverMaxSide: 'x', bodyMaxSide: 900 } });
  const l = I.limits();
  assert.equal(l.imageBytesMax, 1000);
  assert.equal(l.coverMaxSide, 1600);              // junk falls back
  assert.equal(l.bodyMaxSide, 900);
  assert.equal(l.inputBytesMax, 10485760);
  unsetGlobal('WIKI_CONFIG');
});

/* =====================================================================================
   images.js: process() with a fake canvas / createImageBitmap
   ===================================================================================== */
function fakeBrowser({ width = 4000, height = 3000, bytesFor, webp = true, makeBlob, bitmapThrows = false } = {}) {
  const log = { canvases: [], toBlob: [], closed: 0, draws: [] };
  const bitmap = { width, height, close() { log.closed++; } };
  setGlobal('createImageBitmap', async (file, opts) => {
    log.bitmapOpts = opts;
    if (bitmapThrows) throw new Error('cannot decode');
    return bitmap;
  });
  setGlobal('document', {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      const canvas = {
        width: 0, height: 0, white: false,
        getContext() {
          return {
            imageSmoothingEnabled: false, imageSmoothingQuality: '',
            set fillStyle(v) { canvas.fillStyle = v; },
            fillRect() { canvas.white = true; },
            drawImage(src, ...a) { log.draws.push({ src, args: a, tw: canvas.width, th: canvas.height }); },
          };
        },
        toBlob(cb, type, q) {
          const rec = { type, q, w: canvas.width, h: canvas.height, white: canvas.white };
          log.toBlob.push(rec);
          const unsupported = type === 'image/webp' && !webp;
          const blob = makeBlob
            ? makeBlob(rec)
            : unsupported
              ? new Blob([pngBytes(rec.w, rec.h)], { type: 'image/png' })
              : new Blob([type === 'image/webp' ? webpOfSize(evenSize(bytesFor(rec))) : jpegOfSize(bytesFor(rec))], { type });
          setImmediate(() => cb(blob));
        },
      };
      log.canvases.push(canvas);
      return canvas;
    },
  });
  return log;
}
const evenSize = (n) => Math.max(22, Math.round(n) & ~1);
const fileOf = (bytes, type = 'image/jpeg') => new Blob([bytes], { type });
function cleanupBrowser() {
  for (const n of ['createImageBitmap', 'document', 'Image']) unsetGlobal(n);
  Wiki.images._internal.resetWebpState();
  unsetGlobal('WIKI_CONFIG');
}

test('images.process: rejects SVG, text, empty and unknown files with code "type"', async () => {
  fakeBrowser({ bytesFor: () => 1000 });
  try {
    const svg = fileOf(str('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'), 'image/svg+xml');
    for (const f of [svg, fileOf(str('hello world'), 'image/jpeg'), fileOf([], 'image/png'), fileOf(heicBytes('avif'), 'image/avif'), null, 'x']) {
      const e = await rejects(Wiki.images.process(f, 'body'));
      assert.equal(e.code, 'type');
      assert.ok(e.message.length > 20);
    }
  } finally { cleanupBrowser(); }
});

test('images.process: input_too_large (bytes and pixels)', async () => {
  fakeBrowser({ bytesFor: () => 1000 });
  try {
    const big = { size: 10485761, slice() { throw new Error('must not be read'); } };
    const e = await rejects(Wiki.images.process(big, 'cover'));
    assert.equal(e.code, 'input_too_large');
    assert.match(e.message, /10 MB/);
    const ok = { size: 10485760, slice: () => fileOf(jpegBytes()) };            // exactly at the limit is allowed
    await Wiki.images.process(ok, 'cover').catch((er) => assert.notEqual(er.code, 'input_too_large'));
    const bomb = fileOf(pngBytes(30000, 30000), 'image/png');                    // 900 MP header
    assert.equal((await rejects(Wiki.images.process(bomb, 'body'))).code, 'input_too_large');
    setGlobal('WIKI_CONFIG', { limits: { inputBytesMax: 500 } });
    assert.equal((await rejects(Wiki.images.process(fileOf(jpegOfSize(600)), 'body'))).code, 'input_too_large');
  } finally { cleanupBrowser(); }
});

test('images.process: decode failure -> "decode" (createImageBitmap and <img> both fail)', async () => {
  const log = fakeBrowser({ bitmapThrows: true, bytesFor: () => 1000 });
  try {
    const e = await rejects(Wiki.images.process(fileOf(jpegBytes()), 'body'));
    assert.equal(e.code, 'decode');
    assert.deepEqual(plain(log.bitmapOpts), { imageOrientation: 'from-image' });
    const h = await rejects(Wiki.images.process(fileOf(heicBytes('heic'), 'image/heic'), 'body'));
    assert.equal(h.code, 'decode');
    assert.match(h.message, /HEIC/);
  } finally { cleanupBrowser(); }
});

test('images.process: <img> fallback when createImageBitmap is unavailable', async () => {
  fakeBrowser({ bytesFor: () => 5000, width: 800, height: 600 });
  unsetGlobal('createImageBitmap');
  const revoked = [];
  const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:fake';
  URL.revokeObjectURL = (u) => revoked.push(u);
  setGlobal('Image', class { set src(v) { this._src = v; setImmediate(() => { this.naturalWidth = 800; this.naturalHeight = 600; this.onload(); }); } });
  try {
    const r = await Wiki.images.process(fileOf(jpegBytes()), 'body');
    assert.equal(r.width, 800);
    assert.deepEqual(revoked, ['blob:fake']);
  } finally { URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke; cleanupBrowser(); }
});

test('images.process: WebP result, cover 1600 / body 1400, bytes under the cap, bitmap closed', async () => {
  const log = fakeBrowser({ bytesFor: ({ w, h, q }) => w * h * q * 0.02 });      // 1600x1200 q.82 ~ 31 KB
  try {
    const c = await Wiki.images.process(fileOf(jpegBytes({ width: 4000, height: 3000 })), 'cover');
    assert.equal(c.type, 'image/webp');
    assert.equal(c.blob.type, 'image/webp');
    assert.deepEqual([c.width, c.height], [1600, 1200]);
    assert.equal(c.bytes, c.blob.size);
    assert.ok(c.bytes <= 307200);
    const b = await Wiki.images.process(fileOf(pngBytes(4000, 3000), 'image/png'), 'body');
    assert.deepEqual([b.width, b.height], [1400, 1050]);
    assert.equal(log.closed, 2);
    assert.deepEqual(Object.keys(c).sort(), ['blob', 'bytes', 'height', 'type', 'width']);
    // halving: the last draw into the final canvas must come from a source at most 2x the target
    const last = log.draws.filter((d) => d.tw === 1400 && d.th === 1050).pop();
    assert.ok(last && last.args[2] <= 2800 + 1, 'final draw reads from a source of at most 2x the target: ' + (last && last.args));
  } finally { cleanupBrowser(); }
});

test('images.process: quality ladder, then downscale steps, floor 600, then still_too_big', async () => {
  // size model: needs q <= 0.62 at 1600
  let log = fakeBrowser({ bytesFor: ({ w, h, q }) => (q > 0.7 ? 400000 : 200000) * (w * h) / (1600 * 1200) });
  try {
    const r = await Wiki.images.process(fileOf(jpegBytes()), 'cover');
    assert.equal(r.width, 1600);
    assert.equal(Wiki.images._last.quality, 0.62);
    assert.deepEqual(log.toBlob.map((t) => t.q), [0.82, 0.72, 0.62]);
  } finally { cleanupBrowser(); }

  // does not fit at any quality at 1600; fits after downscaling
  log = fakeBrowser({ bytesFor: ({ w, h }) => 900000 * (w * h) / (1600 * 1200) });
  try {
    const r = await Wiki.images.process(fileOf(jpegBytes()), 'cover');
    assert.ok(r.width < 1600 && r.width >= 600, String(r.width));
    assert.ok(r.bytes <= 307200);
    assert.equal(Wiki.images._last.side, r.width);
    const sides = [...new Set(log.toBlob.map((t) => Math.max(t.w, t.h)))];
    assert.ok(sides.length >= 2 && sides.every((s) => s >= 600));
  } finally { cleanupBrowser(); }

  // never fits
  log = fakeBrowser({ bytesFor: () => 1000000 });
  try {
    const e = await rejects(Wiki.images.process(fileOf(jpegBytes()), 'cover'));
    assert.equal(e.code, 'still_too_big');
    assert.ok(e.message.length > 20);
    const smallest = Math.min(...log.toBlob.map((t) => Math.max(t.w, t.h)));
    assert.equal(smallest, 600);
    assert.ok(log.toBlob.length <= 30, 'bounded work: ' + log.toBlob.length);
    assert.equal(log.closed, 1);
  } finally { cleanupBrowser(); }
});

test('images.process: small image is never upscaled and the 600 floor does not apply to it', async () => {
  const log = fakeBrowser({ width: 8, height: 8, bytesFor: () => 400000 });
  try {
    const e = await rejects(Wiki.images.process(fileOf(pngBytes(8, 8), 'image/png'), 'body'));
    assert.equal(e.code, 'still_too_big');
    assert.ok(log.toBlob.every((t) => t.w === 8 && t.h === 8));
  } finally { cleanupBrowser(); }
  fakeBrowser({ width: 8, height: 8, bytesFor: () => 200 });
  try {
    const r = await Wiki.images.process(fileOf(pngBytes(8, 8), 'image/png'), 'cover');
    assert.deepEqual([r.width, r.height], [8, 8]);
  } finally { cleanupBrowser(); }
});

test('images.process: toBlob returning PNG -> JPEG fallback on white, and remembered', async () => {
  const log = fakeBrowser({ webp: false, bytesFor: () => 40000 });
  try {
    const r = await Wiki.images.process(fileOf(pngBytes(4000, 3000), 'image/png'), 'body');
    assert.equal(r.type, 'image/jpeg');
    assert.equal(r.blob.type, 'image/jpeg');
    assert.equal(log.toBlob[0].type, 'image/webp');              // tried once
    const jpegCalls = log.toBlob.filter((t) => t.type === 'image/jpeg');
    assert.ok(jpegCalls.length >= 1 && jpegCalls.every((t) => t.white === true), 'JPEG canvas filled white first');
    assert.equal(Wiki.images._internal.getWebpState(), false);
    const before = log.toBlob.length;
    await Wiki.images.process(fileOf(pngBytes(4000, 3000), 'image/png'), 'body');
    assert.ok(log.toBlob.slice(before).every((t) => t.type === 'image/jpeg'), 'no more WebP attempts');
  } finally { cleanupBrowser(); }
});

test('images.process: WebP output that still carries metadata is replaced by a JPEG', async () => {
  const dirty = riffWebp([vp8(300), ['EXIF', [1, 2, 3, 4]]]);
  const log = fakeBrowser({
    makeBlob: ({ type }) => type === 'image/webp' ? new Blob([dirty], { type: 'image/webp' }) : new Blob([jpegOfSize(2000)], { type }),
  });
  try {
    const r = await Wiki.images.process(fileOf(jpegBytes()), 'body');
    assert.equal(r.type, 'image/jpeg');
    assert.ok(log.toBlob.some((t) => t.type === 'image/webp'));
  } finally { cleanupBrowser(); }
  // JPEG output that carries EXIF cannot be repaired: reject instead of uploading it
  const dirtyJpeg = jpegBytes({ app1: true });
  fakeBrowser({ webp: false, makeBlob: ({ type }) => new Blob([type === 'image/webp' ? pngBytes(1, 1) : dirtyJpeg], { type: type === 'image/webp' ? 'image/png' : type }) });
  try {
    const e = await rejects(Wiki.images.process(fileOf(jpegBytes()), 'body'));
    assert.equal(e.code, 'decode');
  } finally { cleanupBrowser(); }
});

test('images.process: honours WIKI_CONFIG limits (smaller cap forces smaller output)', async () => {
  fakeBrowser({ bytesFor: ({ w, h, q }) => w * h * q * 0.05 });                   // 1600x1200 q.82 = ~79 KB
  setGlobal('WIKI_CONFIG', { limits: { imageBytesMax: 50000, coverMaxSide: 1000 } });
  try {
    const r = await Wiki.images.process(fileOf(jpegBytes()), 'cover');
    assert.equal(Math.max(r.width, r.height), 1000);
    assert.ok(r.bytes <= 50000);
  } finally { cleanupBrowser(); }
});

/* =====================================================================================
   draft.js with a fake localStorage and a minimal fake IndexedDB
   ===================================================================================== */
function fakeStorage({ failSet = false, failGet = false } = {}) {
  const m = new Map();
  const events = [];
  return {
    events, m,
    getItem(k) { if (failGet) throw new Error('blocked'); return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { events.push(['setItem', k]); if (failSet) { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; } m.set(k, String(v)); },
    removeItem(k) { events.push(['removeItem', k]); m.delete(k); },
  };
}

function fakeIndexedDB({ failOpen = false, failPut = false, events = [] } = {}) {
  const data = new Map();
  const req = (fn) => { const r = {}; queueMicrotask(() => { try { r.result = fn(); r.onsuccess && r.onsuccess({ target: r }); } catch (e) { r.error = e; r.onerror && r.onerror(); } }); return r; };
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore() {},
    close() {},
    transaction(store, mode) {
      const tx = {};
      const st = {
        put(v, k) { events.push(['put', k]); if (failPut) { tx.error = new Error('put failed'); setImmediate(() => tx.onabort && tx.onabort()); return {}; } return req(() => { data.set(k, v); return k; }); },
        get(k) { return req(() => data.get(k)); },
        delete(k) { events.push(['delete', k]); return req(() => data.delete(k)); },
        clear() { events.push(['clear']); return req(() => data.clear()); },
        getAllKeys() { return req(() => [...data.keys()]); },
      };
      tx.objectStore = () => st;
      if (!failPut) realSetTimeout(() => tx.oncomplete && tx.oncomplete(), 0);
      return tx;
    },
  };
  return {
    data, events,
    open() {
      const r = {};
      setImmediate(() => {
        if (failOpen) { r.error = new Error('denied'); r.onerror && r.onerror(); return; }
        r.result = db;
        r.onupgradeneeded && r.onupgradeneeded();
        r.onsuccess && r.onsuccess();
      });
      return r;
    },
  };
}

function resetDraftModule() {   // fresh module state (written map, chain, db handle)
  const rel = 'assets/js/contribute/draft.js';
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { filename: rel });
}
function draftEnv(opts = {}) {
  const ls = opts.noStorage ? null : fakeStorage(opts);
  const events = ls ? ls.events : [];
  const idb = opts.noIdb ? null : fakeIndexedDB({ ...opts, events });
  if (ls) setGlobal('localStorage', ls); else unsetGlobal('localStorage');
  if (idb) setGlobal('indexedDB', idb); else unsetGlobal('indexedDB');
  resetDraftModule();
  return { ls, idb, events, D: Wiki.draft };
}
function endDraftEnv() { unsetGlobal('localStorage'); unsetGlobal('indexedDB'); }

const blobOf = (type, n = 50) => new Blob([new Uint8Array(n).fill(1)], { type });
const sampleState = () => ({
  title: 'Hello',
  cover: { image: 'c1', alt: 'cover alt' },
  content: [
    { type: 'heading', text: 'H' },
    { type: 'image', image: 'i1', alt: 'a', caption: 'c' },
    { type: 'text', text: 'T' },
    { type: 'image', image: 'i2', alt: '', caption: '' },
  ],
});

test('draft.available: probes localStorage, tolerates blocked storage', () => {
  let { D } = draftEnv();
  assert.equal(D.available(), true);
  assert.equal(D.blobStorageAvailable(), true);
  ({ D } = draftEnv({ failSet: true }));
  assert.equal(D.available(), false);
  ({ D } = draftEnv({ noStorage: true, noIdb: true }));
  assert.equal(D.available(), false);
  assert.equal(D.blobStorageAvailable(), false);
  Object.defineProperty(globalThis, 'localStorage', { get() { throw new Error('SecurityError'); }, configurable: true });
  resetDraftModule();
  assert.equal(Wiki.draft.available(), false);
  endDraftEnv();
});

test('draft: save then load round-trips state and blobs; blobs are written before the text', async () => {
  const { D, ls, idb, events } = draftEnv();
  try {
    const c1 = blobOf('image/webp', 70), i1 = blobOf('image/jpeg', 90), i2 = blobOf('image/webp', 30);
    assert.equal(await D.save(sampleState(), { c1, i1, i2 }), true);
    const firstSet = events.findIndex((e) => e[0] === 'setItem');
    const lastPut = events.map((e) => e[0]).lastIndexOf('put');
    assert.ok(lastPut >= 0 && lastPut < firstSet, 'all puts before the localStorage write: ' + JSON.stringify(events));
    assert.deepEqual([...idb.data.keys()].sort(), ['c1', 'i1', 'i2']);

    const raw = JSON.parse(ls.getItem('wiki.draft.v1'));
    assert.equal(raw.v, 1);
    assert.deepEqual(raw.blobIds.sort(), ['c1', 'i1', 'i2']);
    assert.deepEqual(Object.keys(raw).sort(), ['blobIds', 'savedAt', 'state', 'v'], 'no blob bytes in localStorage');

    const got = await D.load();
    assert.deepEqual(plain(got.state), sampleState());
    assert.deepEqual(Object.keys(got.blobsById).sort(), ['c1', 'i1', 'i2']);
    assert.equal(got.blobsById.c1.size, 70);
    assert.equal(got.blobsById.i1.type, 'image/jpeg');
    assert.deepEqual(got.missing, []);
    assert.equal(typeof got.savedAt, 'number');
  } finally { endDraftEnv(); }
});

test('draft.load: drops references to missing blobs and reports them', async () => {
  const { D, idb } = draftEnv();
  try {
    await D.save(sampleState(), { c1: blobOf('image/webp'), i1: blobOf('image/webp'), i2: blobOf('image/webp') });
    idb.data.delete('i1');            // lost blob: body image block must go
    idb.data.delete('c1');            // lost cover blob: reference blanked, cover alt kept
    const got = await D.load();
    assert.deepEqual(got.content === undefined, true);
    assert.deepEqual(got.state.content.map((b) => b.type), ['heading', 'text', 'image']);
    assert.equal(got.state.content[2].image, 'i2');
    assert.equal(got.state.cover.image, '');
    assert.equal(got.state.cover.alt, 'cover alt');
    assert.deepEqual(got.missing.sort(), ['c1', 'i1']);
    assert.deepEqual(Object.keys(got.blobsById), ['i2']);
  } finally { endDraftEnv(); }
});

test('draft.load: shape validation (garbage, wrong version, arrays) -> null; junk blobIds are filtered', async () => {
  const { D, ls } = draftEnv();
  try {
    assert.equal(await D.load(), null);                                         // nothing stored
    for (const bad of ['{not json', '[]', '"x"', 'null', '{"v":2,"state":{}}', '{"v":1}', '{"v":1,"state":[]}', '{"v":1,"state":{},"blobIds":"c1"}']) {
      ls.m.set('wiki.draft.v1', bad);
      assert.equal(await D.load(), null, bad);
    }
    ls.m.set('wiki.draft.v1', JSON.stringify({ v: 1, state: { title: 'x' }, blobIds: [1, null, 'BAD ID', '__proto__', 'ok', 'ok', { a: 1 }] }));
    const got = await D.load();
    assert.equal(got.state.title, 'x');
    assert.deepEqual(got.missing, ['ok']);                                       // only the valid, unique id was even looked up
    assert.deepEqual(got.blobsById, {});
    ls.m.set('wiki.draft.v1', JSON.stringify({ v: 1, state: { title: 'no ids' } }));
    assert.equal((await D.load()).state.title, 'no ids');
  } finally { endDraftEnv(); }
});

test('draft.clear: removes the record and every blob; load is null afterwards', async () => {
  const { D, idb, ls } = draftEnv();
  try {
    await D.save(sampleState(), { c1: blobOf('image/webp') });
    assert.equal(idb.data.size, 1);
    assert.equal(await D.clear(), true);
    assert.equal(idb.data.size, 0);
    assert.equal(ls.getItem('wiki.draft.v1'), null);
    assert.equal(await D.load(), null);
  } finally { endDraftEnv(); }
});

test('draft: fails soft (no IndexedDB, open denied, put fails, quota, blocked storage)', async () => {
  // no IndexedDB: text still saved, images unrecoverable -> false, and load drops the refs
  let env = draftEnv({ noIdb: true });
  try {
    assert.equal(await env.D.save(sampleState(), { c1: blobOf('image/webp') }), false);
    const got = await env.D.load();
    assert.equal(got.state.cover.image, '');
    assert.deepEqual(got.missing.includes('c1'), true);
    assert.equal(await env.D.save({ title: 'text only' }, {}), true);            // nothing to put in IndexedDB: still fine
    assert.equal(await env.D.clear(), true);
  } finally { endDraftEnv(); }

  env = draftEnv({ failOpen: true });
  try {
    assert.equal(await env.D.save(sampleState(), { c1: blobOf('image/webp') }), false);
    assert.ok(env.ls.getItem('wiki.draft.v1'), 'text kept');
    assert.equal((await env.D.load()).state.title, 'Hello');
    assert.equal(await env.D.clear(), false);
  } finally { endDraftEnv(); }

  env = draftEnv({ failPut: true });
  try {
    assert.equal(await env.D.save(sampleState(), { c1: blobOf('image/webp') }), false);
    assert.deepEqual(JSON.parse(env.ls.getItem('wiki.draft.v1')).blobIds, []);
  } finally { endDraftEnv(); }

  env = draftEnv({ failSet: true });
  try {
    assert.equal(await env.D.save(sampleState(), { c1: blobOf('image/webp') }), false);
    assert.equal(await env.D.save({ title: 'x' }, {}), false);
  } finally { endDraftEnv(); }

  env = draftEnv({ failGet: true });
  try { assert.equal(await env.D.load(), null); } finally { endDraftEnv(); }

  env = draftEnv({ noStorage: true });
  try {
    assert.equal(await env.D.save({ title: 'x' }, {}), false);
    assert.equal(await env.D.load(), null);
    assert.equal(await env.D.clear(), false);
  } finally { endDraftEnv(); }

  env = draftEnv();
  try {
    const circular = {}; circular.me = circular;
    assert.equal(await env.D.save(circular, {}), false);                         // JSON.stringify throws: false, not a throw
    assert.equal(await env.D.save(null, {}), false);
    assert.equal(await env.D.save('string', {}), false);
  } finally { endDraftEnv(); }
});

test('draft.save: ignores invalid ids / non-blobs, accepts a Map', async () => {
  const { D, idb } = draftEnv();
  try {
    const good = blobOf('image/webp');
    const items = D._internal.normalizeBlobs({ c1: good, 'Bad Id': good, __proto__x: good, i1: 'not a blob', i2: blobOf('image/webp', 0), constructor: good });
    assert.deepEqual(items.map((i) => i.id), ['c1', 'constructor']);
    assert.equal(await D.save({ title: 'm' }, new Map([['c1', good], ['i1', blobOf('image/jpeg')]])), true);
    assert.deepEqual([...idb.data.keys()].sort(), ['c1', 'i1']);
  } finally { endDraftEnv(); }
});

test('draft.save: text is flushed synchronously when blobs are already stored (pagehide) and orphans are collected', async () => {
  const { D, idb, ls } = draftEnv();
  try {
    const c1 = blobOf('image/webp'), i1 = blobOf('image/webp');
    assert.equal(await D.save({ title: 'one', cover: { image: 'c1' } }, { c1, i1 }), true);
    const p = D.save({ title: 'two', cover: { image: 'c1' } }, { c1 });          // i1 dropped from the draft
    assert.equal(JSON.parse(ls.getItem('wiki.draft.v1')).state.title, 'two', 'written before save() returned');
    assert.equal(await p, true);
    await new Promise((r) => realSetTimeout(r, 20));
    assert.deepEqual([...idb.data.keys()], ['c1'], 'orphan i1 removed');
  } finally { endDraftEnv(); }
});

test('draft.save: unchanged blobs are not rewritten; the newest save wins', async () => {
  const { D, ls, events } = draftEnv();
  try {
    const c1 = blobOf('image/webp');
    await D.save({ title: 'a' }, { c1 });
    const puts = () => events.filter((e) => e[0] === 'put').length;
    const before = puts();
    await D.save({ title: 'b' }, { c1 });
    assert.equal(puts(), before, 'same Blob object, no second put');
    // overlapping saves: the older async save must not overwrite the newer record
    const i1 = blobOf('image/webp');
    const first = D.save({ title: 'older' }, { c1, i1 });
    const second = D.save({ title: 'newer' }, { c1, i1: blobOf('image/webp', 60) });
    await Promise.all([first, second]);
    assert.equal(JSON.parse(ls.getItem('wiki.draft.v1')).state.title, 'newer');
  } finally { endDraftEnv(); }
});

test('draft.clear: an in-flight save cannot resurrect the draft', async () => {
  const { D, ls, idb } = draftEnv();
  try {
    const p = D.save({ title: 'x', cover: { image: 'c1' } }, { c1: blobOf('image/webp') });
    const c = D.clear();
    assert.equal(await p, false);
    await c;
    await new Promise((r) => realSetTimeout(r, 20));
    assert.equal(ls.getItem('wiki.draft.v1'), null);
    assert.equal(idb.data.size, 0);
    assert.equal(await D.load(), null);
  } finally { endDraftEnv(); }
});

/* =====================================================================================
   submit.js with a fake XMLHttpRequest and controllable timers
   ===================================================================================== */
class FakeXHR {
  static instances = [];
  static script = [];
  constructor() { FakeXHR.instances.push(this); this.upload = {}; this.headers = []; this._rh = {}; this.status = 0; this.responseText = ''; this.aborted = false; }
  open(method, url, async) { this.method = method; this.url = url; this.async = async; }
  setRequestHeader(k, v) { this.headers.push([k, v]); }
  getResponseHeader(n) { return this._rh[n.toLowerCase()] ?? null; }
  send(body) {
    this.body = body;
    const step = FakeXHR.script.shift();
    if (!step) throw new Error('no scripted response left');
    queueMicrotask(() => { if (!this.aborted) step(this); });
  }
  abort() { this.aborted = true; queueMicrotask(() => this.onabort && this.onabort()); }
}
const reply = (status, body, headers = {}) => (x) => {
  x.upload.onprogress && x.upload.onprogress({ lengthComputable: true, loaded: 50, total: 100 });
  x.upload.onload && x.upload.onload();
  x.status = status;
  x.responseText = typeof body === 'string' ? body : JSON.stringify(body);
  for (const [k, v] of Object.entries(headers)) x._rh[k.toLowerCase()] = v;
  x.onload();
};
const netError = (x) => x.onerror();
const timedOut = (x) => x.ontimeout();
const hang = () => {};
const OK = { ok: true, id: 'abc123', prNumber: 7, prUrl: 'https://github.com/o/r/pull/7' };

function submitEnv({ auto = true, endpoint = 'https://worker.example/submit' } = {}) {
  FakeXHR.instances = []; FakeXHR.script = [];
  const timers = { delays: [], pending: new Map(), n: 0 };
  setGlobal('XMLHttpRequest', FakeXHR);
  setGlobal('WIKI_CONFIG', { endpoint });
  setGlobal('setTimeout', (fn, ms) => {
    const id = ++timers.n;
    timers.delays.push(ms);
    timers.pending.set(id, fn);
    if (auto) setImmediate(() => { const f = timers.pending.get(id); if (f) { timers.pending.delete(id); f(); } });
    return id;
  });
  setGlobal('clearTimeout', (id) => timers.pending.delete(id));
  timers.fireAll = () => { for (const [id, f] of [...timers.pending]) { timers.pending.delete(id); f(); } };
  return timers;
}
function endSubmitEnv() {
  unsetGlobal('XMLHttpRequest'); unsetGlobal('WIKI_CONFIG');
  setGlobal('setTimeout', realSetTimeout); setGlobal('clearTimeout', realClearTimeout);
}
const S = Wiki.submit;
const webpBlob = (n = 40) => new Blob([webpOfSize(Math.max(22, n & ~1))], { type: 'image/webp' });
const jpgBlob = () => new Blob([jpegBytes()], { type: 'image/jpeg' });
const samplePayload = () => ({
  meta: { v: 1, submissionId: '3f1b2c4d-aaaa-4bbb-8ccc-123456789abc', title: 'Tëst – ünïcode ✓', images: [{ id: 'c1', type: 'image/webp', width: 10, height: 10, bytes: 40 }, { id: 'i1', type: 'image/jpeg', width: 10, height: 10, bytes: 99 }] },
  images: [{ id: 'c1', blob: webpBlob() }, { id: 'i1', blob: jpgBlob() }],
  website: '',
});

test('submit.mapStatus: contract table', () => {
  const m = S._internal.mapStatus;
  assert.deepEqual([400, 413, 415, 429, 503, 500, 502, 504, 404, 403, 401].map(m),
    ['invalid', 'too_large', 'bad_type', 'rate_limited', 'closed', 'server', 'server', 'server', 'invalid', 'invalid', 'invalid']);
});

test('submit.backoffMs / parseRetryAfter', () => {
  const b = S._internal.backoffMs;
  assert.deepEqual([0, 1, 2].map((n) => b(n, 0, 0)), [1000, 2000, 4000]);
  assert.equal(b(0, 0, 0.999), 1499);
  assert.equal(b(1, 7000, 0), 7000);                       // Retry-After wins when larger
  assert.equal(b(2, 1000, 0), 4000);                       // ... and loses when smaller
  for (let i = 0; i < 50; i++) { const v = b(1, 0); assert.ok(v >= 2000 && v < 2500); }
  const p = S._internal.parseRetryAfter;
  assert.equal(p('3', null), 3000);
  assert.equal(p(' 12 ', null), 12000);
  assert.equal(p(null, null), 0);
  assert.equal(p('soon', null), 0);
  assert.equal(p(null, { retryAfter: 5 }), 5000);
  const inTen = new Date(Date.now() + 10000).toUTCString();
  const v = p(inTen, null);
  assert.ok(v >= 8000 && v <= 10000, String(v));
  assert.equal(p(new Date(Date.now() - 60000).toUTCString(), null), 0);
});

test('submit.buildForm: parts, names, filenames, honeypot and Turnstile', async () => {
  const pl = samplePayload();
  let fd = S._internal.buildForm(pl);
  assert.deepEqual([...fd.keys()], ['meta', 'website', 'img_c1', 'img_i1']);
  assert.equal(typeof fd.get('meta'), 'string');
  assert.deepEqual(JSON.parse(fd.get('meta')), pl.meta);       // UTF-8 text survives
  assert.equal(fd.get('website'), '');
  assert.equal(fd.has('cf-turnstile-response'), false);
  const c1 = fd.get('img_c1'), i1 = fd.get('img_i1');
  assert.equal(c1.name, 'c1.webp');
  assert.equal(c1.type, 'image/webp');
  assert.equal(i1.name, 'i1.jpg');
  assert.equal(i1.type, 'image/jpeg');
  assert.equal(c1.size, pl.images[0].blob.size);
  assert.deepEqual(new Uint8Array(await c1.arrayBuffer()), new Uint8Array(await pl.images[0].blob.arrayBuffer()));

  fd = S._internal.buildForm({ ...pl, website: 'bot', turnstile: 'tok-123' });
  assert.equal(fd.get('website'), 'bot');
  assert.equal(fd.get('cf-turnstile-response'), 'tok-123');
  fd = S._internal.buildForm({ ...pl, turnstile: '' });
  assert.equal(fd.has('cf-turnstile-response'), false);
  fd = S._internal.buildForm({ meta: { submissionId: 'x' }, images: [] });    // no images is fine (Worker decides)
  assert.deepEqual([...fd.keys()], ['meta', 'website']);
});

test('submit.buildForm: rejects bad payloads without touching the network', () => {
  const b = S._internal.buildForm;
  const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };
  const pl = samplePayload();
  assert.equal(code(() => b(null)), 'invalid');
  assert.equal(code(() => b({ meta: [] })), 'invalid');
  assert.equal(code(() => b({ meta: {} })), 'invalid');                                       // no submissionId
  assert.equal(code(() => b({ ...pl, images: 'x' })), 'invalid');
  assert.equal(code(() => b({ ...pl, images: [{ id: 'C1', blob: webpBlob() }, pl.images[1]] })), 'invalid');
  assert.equal(code(() => b({ ...pl, images: [pl.images[0], { id: 'c1', blob: webpBlob() }] })), 'invalid');   // duplicate id
  assert.equal(code(() => b({ ...pl, images: [{ id: 'c1', blob: 'nope' }, pl.images[1]] })), 'invalid');
  assert.equal(code(() => b({ ...pl, images: [{ id: 'c1', blob: new Blob([]) }, pl.images[1]] })), 'invalid');
  assert.equal(code(() => b({ ...pl, images: [{ id: 'c1', blob: new Blob([pngBytes(1, 1)], { type: 'image/png' }) }, pl.images[1]] })), 'bad_type');
  assert.equal(code(() => b({ ...pl, images: [pl.images[0]] })), 'invalid');                  // meta.images lists i1 too
});

test('submit.send: not_configured when endpoint is empty', async () => {
  submitEnv({ endpoint: '' });
  try {
    const e = await rejects(S.send(samplePayload()));
    assert.deepEqual(plain(e), { code: 'not_configured', message: e.message, retryable: false });
    assert.equal(FakeXHR.instances.length, 0);
    setGlobal('WIKI_CONFIG', { endpoint: '   ' });
    assert.equal((await rejects(S.send(samplePayload()))).code, 'not_configured');
    unsetGlobal('WIKI_CONFIG');
    assert.equal((await rejects(S.send(samplePayload()))).code, 'not_configured');         // WIKI_CONFIG missing entirely
  } finally { endSubmitEnv(); }
});

test('submit.send: success, no custom headers, progress 0..1, 60 s timeout, body is the form', async () => {
  submitEnv();
  try {
    FakeXHR.script = [reply(201, OK)];
    const seen = [];
    const out = await S.send(samplePayload(), { onProgress: (f) => seen.push(f) });
    assert.deepEqual(plain(out), OK);
    const x = FakeXHR.instances[0];
    assert.equal(x.method, 'POST');
    assert.equal(x.url, 'https://worker.example/submit');
    assert.equal(x.async, true);
    assert.equal(x.timeout, 60000);
    assert.deepEqual(x.headers, [], 'no setRequestHeader calls: no preflight');
    assert.ok(x.body instanceof FormData);
    assert.deepEqual(seen, [0, 0.5, 1]);
    assert.ok(seen.every((f) => f >= 0 && f <= 1));
  } finally { endSubmitEnv(); }
});

test('submit.send: replay (200) is a success and passes the JSON through', async () => {
  submitEnv();
  try {
    FakeXHR.script = [reply(200, { ...OK, replay: true })];
    const out = await S.send(samplePayload());
    assert.equal(out.replay, true);
    assert.equal(out.prNumber, 7);
  } finally { endSubmitEnv(); }
});

test('submit.send: 400 / 413 / 415 map to codes, show the server message, are not retried', async () => {
  for (const [status, code] of [[400, 'invalid'], [413, 'too_large'], [415, 'bad_type'], [404, 'invalid']]) {
    submitEnv();
    try {
      FakeXHR.script = [reply(status, { ok: false, code, message: 'Server says: ' + code })];
      const e = await rejects(S.send(samplePayload()));
      assert.deepEqual(plain(e), { code, message: 'Server says: ' + code, retryable: false });
      assert.equal(FakeXHR.instances.length, 1);
    } finally { endSubmitEnv(); }
  }
  submitEnv();
  try {
    FakeXHR.script = [reply(400, 'not json at all')];
    const e = await rejects(S.send(samplePayload()));
    assert.equal(e.code, 'invalid');
    assert.ok(e.message.length > 10);
    FakeXHR.script = [reply(400, { message: 'x'.repeat(1000) + '\u0007\n' })];
    assert.ok((await rejects(S.send(samplePayload()))).message.length <= 300);
  } finally { endSubmitEnv(); }
});

test('submit.send: 429 honours Retry-After, retries with the SAME submissionId and form', async () => {
  const t = submitEnv();
  try {
    FakeXHR.script = [reply(429, { ok: false, code: 'rate_limited' }, { 'Retry-After': '7' }), reply(201, OK)];
    const retries = [];
    const out = await S.send(samplePayload(), { onRetry: (i) => retries.push(plain(i)) });
    assert.equal(out.ok, true);
    assert.equal(FakeXHR.instances.length, 2);
    assert.ok(t.delays[0] >= 7000 && t.delays[0] < 7500, String(t.delays[0]));
    assert.deepEqual(retries.map((r) => [r.attempt, r.of, r.code]), [[1, 3, 'rate_limited']]);
    const ids = FakeXHR.instances.map((x) => JSON.parse(x.body.get('meta')).submissionId);
    assert.equal(ids[0], ids[1]);
    assert.equal(FakeXHR.instances[0].body, FakeXHR.instances[1].body);          // same form object, nothing rebuilt
    assert.ok(FakeXHR.instances.every((x) => x.headers.length === 0));
  } finally { endSubmitEnv(); }
});

test('submit.send: 429 with a very long Retry-After is surfaced, not waited for', async () => {
  const t = submitEnv();
  try {
    FakeXHR.script = [reply(429, { ok: false, code: 'rate_limited', message: 'Slow down.' }, { 'Retry-After': '3600' })];
    const e = await rejects(S.send(samplePayload()));
    assert.deepEqual(plain(e), { code: 'rate_limited', message: 'Slow down.', retryable: true });
    assert.equal(FakeXHR.instances.length, 1);
    assert.equal(t.delays.length, 0);
  } finally { endSubmitEnv(); }
});

test('submit.send: 5xx retried 3 times with 1 s, 2 s, 4 s backoff plus jitter, then rejects server', async () => {
  const t = submitEnv();
  try {
    FakeXHR.script = [500, 502, 500, 504].map((s) => reply(s, { ok: false, code: 'server', message: 'Boom ' + s }));
    const e = await rejects(S.send(samplePayload()));
    assert.deepEqual(plain(e), { code: 'server', message: 'Boom 504', retryable: true });
    assert.equal(FakeXHR.instances.length, 4);                                  // 1 try + 3 retries
    assert.equal(t.delays.length, 3);
    [1000, 2000, 4000].forEach((base, i) => assert.ok(t.delays[i] >= base && t.delays[i] < base + 500, `${i}: ${t.delays[i]}`));
  } finally { endSubmitEnv(); }
});

test('submit.send: 503 "closed" is final; a body-less 503 is retried; 2xx without ok is a server error', async () => {
  let t = submitEnv();
  try {
    FakeXHR.script = [reply(503, { ok: false, code: 'closed', message: 'Closed for now.' })];
    const e = await rejects(S.send(samplePayload()));
    assert.equal(e.code, 'closed');
    assert.equal(e.message, 'Closed for now.');
    assert.equal(FakeXHR.instances.length, 1);
  } finally { endSubmitEnv(); }

  t = submitEnv();
  try {
    FakeXHR.script = [reply(503, '<html>Service Unavailable</html>'), reply(201, OK)];
    assert.equal((await S.send(samplePayload())).ok, true);
    assert.equal(FakeXHR.instances.length, 2);
  } finally { endSubmitEnv(); }

  t = submitEnv();
  try {
    FakeXHR.script = [reply(200, '<html>captive portal</html>'), reply(200, { nope: true }), reply(201, OK)];
    assert.equal((await S.send(samplePayload())).ok, true);
    FakeXHR.script = [reply(200, 'x'), reply(200, 'x'), reply(200, 'x'), reply(200, 'x')];
    const e = await rejects(S.send(samplePayload()));
    assert.equal(e.code, 'server');
    assert.equal(e.retryable, true);
  } finally { endSubmitEnv(); }
});

test('submit.send: network errors and timeouts are retried; maxRetries option', async () => {
  let t = submitEnv();
  try {
    FakeXHR.script = [netError, timedOut, reply(201, OK)];
    assert.equal((await S.send(samplePayload())).ok, true);
    assert.equal(FakeXHR.instances.length, 3);
  } finally { endSubmitEnv(); }

  t = submitEnv();
  try {
    FakeXHR.script = [netError, netError, netError, netError];
    const e = await rejects(S.send(samplePayload()));
    assert.deepEqual(plain(e), { code: 'network', message: e.message, retryable: true });
    assert.equal(FakeXHR.instances.length, 4);
  } finally { endSubmitEnv(); }

  t = submitEnv();
  try {
    FakeXHR.script = [timedOut, timedOut, timedOut, timedOut];
    const e = await rejects(S.send(samplePayload()));
    assert.deepEqual(plain(e), { code: 'timeout', message: e.message, retryable: true });
    assert.equal(FakeXHR.instances.length, 4);
    FakeXHR.instances = []; FakeXHR.script = [netError, reply(201, OK)];
    assert.equal((await rejects(S.send(samplePayload(), { maxRetries: 0 }))).code, 'network');
    assert.equal(FakeXHR.instances.length, 1);
  } finally { endSubmitEnv(); }

  t = submitEnv();
  try {
    FakeXHR.script = [(x) => { x.status = 0; x.onload(); }, reply(201, OK)];       // status 0 on load = network failure
    assert.equal((await S.send(samplePayload())).ok, true);
  } finally { endSubmitEnv(); }
});

test('submit.send: abort before start, during upload, and during backoff', async () => {
  submitEnv();
  try {
    const pre = new AbortController(); pre.abort();
    const e0 = await rejects(S.send(samplePayload(), { signal: pre.signal }));
    assert.deepEqual(plain(e0), { code: 'aborted', message: e0.message, retryable: false });
    assert.equal(FakeXHR.instances.length, 0);

    FakeXHR.script = [hang];
    const ac = new AbortController();
    const p = S.send(samplePayload(), { signal: ac.signal });
    await tick();
    assert.equal(FakeXHR.instances.length, 1);
    ac.abort();
    const e1 = await rejects(p);
    assert.deepEqual(plain(e1), { code: 'aborted', message: e1.message, retryable: false });
    assert.equal(FakeXHR.instances[0].aborted, true, 'xhr.abort() called');
    await tick();
    assert.equal(FakeXHR.instances.length, 1, 'no retry after abort');
  } finally { endSubmitEnv(); }

  const t = submitEnv({ auto: false });                                               // manual timers: stay inside the backoff
  try {
    FakeXHR.script = [reply(500, { ok: false, code: 'server' }), reply(201, OK)];
    const ac = new AbortController();
    const p = S.send(samplePayload(), { signal: ac.signal });
    await tick(); await tick();
    assert.equal(t.pending.size, 1, 'sleeping before the retry');
    ac.abort();
    const e = await rejects(p);
    assert.equal(e.code, 'aborted');
    assert.equal(t.pending.size, 0, 'backoff timer cleared');
    assert.equal(FakeXHR.instances.length, 1);
  } finally { endSubmitEnv(); }
});

test('submit.send: a throwing onProgress / onRetry callback does not break the upload', async () => {
  submitEnv();
  try {
    FakeXHR.script = [reply(500, { ok: false }), reply(201, OK)];
    const out = await S.send(samplePayload(), { onProgress() { throw new Error('ui bug'); }, onRetry() { throw new Error('ui bug'); } });
    assert.equal(out.ok, true);
  } finally { endSubmitEnv(); }
});

test('submit.send: payload errors reject before any request', async () => {
  submitEnv();
  try {
    const e = await rejects(S.send({ meta: { title: 'no id' }, images: [] }));
    assert.equal(e.code, 'invalid');
    assert.equal(e.retryable, false);
    assert.equal(FakeXHR.instances.length, 0);
  } finally { endSubmitEnv(); }
});

/* ---------- run ---------- */
let failed = 0;
const only = process.env.TEST_FILTER;
for (const t of tests) {
  if (only && !t.name.includes(only)) continue;
  try {
    await t.fn();
    console.log('  ok   ' + t.name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + t.name);
    console.log('       ' + String(e && e.stack || e).split('\n').slice(0, 6).join('\n       '));
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
