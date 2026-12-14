// Shared helpers for the e2e harness: keys, byte-exact image builders, multipart builder,
// tiny test runner, process control (wrangler dev on Windows) and a static file server.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const E2E = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(E2E, '..', '..');
export const WORK = path.join(E2E, '.work');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const uuid = () => crypto.randomUUID();

// ------------------------------------------------------------------ keys
export function makeKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKey, publicKey };
}

// ------------------------------------------------------------------ test runner
export class Harness {
  constructor() {
    this.results = [];
    this.notes = [];
    this.current = null;
  }
  async test(area, name, fn) {
    const r = { area, name, ok: false, error: null, notes: [] };
    this.current = r;
    const t0 = Date.now();
    try {
      await fn();
      r.ok = true;
    } catch (e) {
      r.error = e && e.message ? e.message : String(e);
    }
    r.ms = Date.now() - t0;
    this.results.push(r);
    this.current = null;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  [${area}] ${name}${r.ok ? '' : '\n        -> ' + r.error}${r.notes.length ? '\n        note: ' + r.notes.join(' | ') : ''}`);
    return r.ok;
  }
  skip(area, name, why) {
    this.results.push({ area, name, ok: null, error: why, notes: [] });
    console.log(`SKIP  [${area}] ${name} (${why})`);
  }
  note(msg) {
    if (this.current) this.current.notes.push(msg);
    else console.log('note: ' + msg);
  }
  summary() {
    const pass = this.results.filter((r) => r.ok === true).length;
    const fail = this.results.filter((r) => r.ok === false).length;
    const skip = this.results.filter((r) => r.ok === null).length;
    return { pass, fail, skip, total: this.results.length };
  }
  table() {
    const lines = ['| Area | Test | Result | Detail |', '|---|---|---|---|'];
    for (const r of this.results) {
      lines.push(`| ${r.area} | ${r.name} | ${r.ok === true ? 'PASS' : r.ok === false ? 'FAIL' : 'SKIP'} | ${(r.error || r.notes.join('; ') || '').replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 300)} |`);
    }
    return lines.join('\n');
  }
}

export function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
export function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg || 'not equal'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
export function deepEq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg || 'not deep-equal'}: expected ${b.slice(0, 300)}, got ${a.slice(0, 300)}`);
}

// ------------------------------------------------------------------ images (byte exact)
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const chunk = (fourcc, payload) => {
  const pad = payload.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([Buffer.from(fourcc, 'latin1'), u32(payload.length), payload, pad]);
};

/** A structurally valid WebP container (header + dims are real, bitstream payload is filler: the Worker never decodes). */
export function webp({ width = 800, height = 450, size = 4000, exif = false, xmp = false, iccp = false, animated = false, trailing = 0, kind = 'vp8l' } = {}) {
  const extended = exif || xmp || iccp || animated;
  const parts = [];
  if (extended) {
    const flags = (iccp ? 0x20 : 0) | (exif ? 0x08 : 0) | (xmp ? 0x04 : 0) | (animated ? 0x02 : 0);
    const vp8x = Buffer.alloc(10);
    vp8x[0] = flags;
    vp8x.writeUIntLE(width - 1, 4, 3);
    vp8x.writeUIntLE(height - 1, 7, 3);
    parts.push(chunk('VP8X', vp8x));
    if (iccp) parts.push(chunk('ICCP', Buffer.from('fake-icc-profile-bytes')));
  }
  // image chunk, padded so the whole file is exactly `size` bytes (when size is large enough)
  const extra = (exif ? 8 + 32 : 0) + (xmp ? 8 + 64 : 0) + (iccp ? 8 + 22 : 0) + (extended ? 8 + 10 : 0);
  const fixed = 12 + extra + 8; // RIFF header + extras + image chunk header
  let payloadLen = Math.max(24, size - fixed - trailing);
  if (payloadLen % 2) payloadLen -= 1;
  let img;
  if (kind === 'vp8l') {
    const head = Buffer.alloc(5);
    head[0] = 0x2f;
    head.writeUInt32LE(((width - 1) | ((height - 1) << 14) | (0 << 28) | (0 << 29)) >>> 0, 1);
    const body = Buffer.alloc(payloadLen - 5);
    crypto.randomFillSync(body);
    img = chunk('VP8L', Buffer.concat([head, body]));
  } else {
    const head = Buffer.alloc(10);
    const first = 20;
    head.writeUIntLE(0 | (0 << 1) | (1 << 4) | (first << 5), 0, 3);
    head[3] = 0x9d;
    head[4] = 0x01;
    head[5] = 0x2a;
    head.writeUInt16LE(width, 6);
    head.writeUInt16LE(height, 8);
    const body = Buffer.alloc(payloadLen - 10);
    crypto.randomFillSync(body);
    img = chunk('VP8 ', Buffer.concat([head, body]));
  }
  parts.push(img);
  if (exif) parts.push(chunk('EXIF', Buffer.concat([Buffer.from('MM\0*\0\0\0\x08', 'latin1'), Buffer.from('GPSLatitude=52.5200N GPSLongitude=13.4050E', 'latin1')])));
  if (xmp) parts.push(chunk('XMP ', Buffer.from('<x:xmpmeta xmlns:x="adobe:ns:meta/"><!-- tester@example.com --></x:xmpmeta>')));
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...parts]);
  const out = Buffer.concat([Buffer.from('RIFF', 'latin1'), u32(body.length), body, Buffer.alloc(trailing, 0x41)]);
  return out;
}

export function webpChunks(buf) {
  const out = [];
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
  let o = 12;
  while (o + 8 <= buf.length) {
    const id = buf.toString('latin1', o, o + 4);
    const len = buf.readUInt32LE(o + 4);
    out.push(id);
    o += 8 + len + (len % 2);
  }
  return out;
}

export function webpDims(buf) {
  const id = buf.toString('latin1', 12, 16);
  if (id === 'VP8X') return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  if (id === 'VP8L') {
    const v = buf.readUInt32LE(21);
    return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 };
  }
  if (id === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  return null;
}

/** A decodable flat mid-gray baseline JPEG (own tiny Huffman tables), optionally carrying metadata segments. */
export function jpeg({ width = 64, height = 48, exif = false, iptc = false, xmp = false, comment = false, trailing = 0 } = {}) {
  const seg = (marker, payload) => {
    const b = Buffer.alloc(4 + payload.length);
    b[0] = 0xff;
    b[1] = marker;
    b.writeUInt16BE(payload.length + 2, 2);
    payload.copy(b, 4);
    return b;
  };
  const segs = [Buffer.from([0xff, 0xd8])];
  segs.push(seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')));
  if (exif) segs.push(seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0MM\0*\0\0\0\x08', 'latin1'), Buffer.from('GPSLatitude=52.5200N GPSLongitude=13.4050E', 'latin1')])));
  if (xmp) segs.push(seg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"></x:xmpmeta>', 'latin1')));
  if (iptc) segs.push(seg(0xed, Buffer.from('Photoshop 3.0\0' + '8BIM\x04\x04\0\0\0\0\0\x08By-line', 'latin1')));
  if (comment) segs.push(seg(0xfe, Buffer.from('shot with camera X by tester@example.com')));
  segs.push(seg(0xdb, Buffer.concat([Buffer.from([0x00]), Buffer.alloc(64, 1)])));
  const sof = Buffer.alloc(9);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 1; // components
  sof[6] = 1; // id
  sof[7] = 0x11; // sampling
  sof[8] = 0; // quant table
  segs.push(seg(0xc0, sof));
  const dht = (cls) => {
    const counts = Buffer.alloc(16);
    counts[0] = 1;
    return seg(0xc4, Buffer.concat([Buffer.from([cls]), counts, Buffer.from([0x00])]));
  };
  segs.push(dht(0x00), dht(0x10));
  segs.push(seg(0xda, Buffer.from([1, 1, 0x00, 0, 63, 0])));
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  const bits = blocks * 2; // DC "0" + AC EOB "0" per block
  const data = Buffer.alloc(Math.ceil(bits / 8), 0x00);
  const rem = bits % 8;
  if (rem) data[data.length - 1] = (1 << (8 - rem)) - 1; // pad the last byte with 1 bits
  segs.push(data, Buffer.from([0xff, 0xd9]));
  if (trailing) segs.push(Buffer.alloc(trailing, 0x41));
  return Buffer.concat(segs);
}

export const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
export const SVG_BYTES = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script><rect width="10" height="10"/></svg>');
export const GIF_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

// ------------------------------------------------------------------ submission builder
export const LIM = {
  titleMin: 3, titleMax: 100, authorMax: 40, introMax: 1500, resultMax: 1500,
  blocksMax: 40, headingMax: 100, textMax: 3000, listItemsMax: 12, listItemMax: 200, totalTextMax: 20000,
  imagesMax: 9, bodyImagesMax: 8, imageBytesMax: 307200, totalImageBytesMax: 2621440,
  coverMaxSide: 1600, bodyMaxSide: 1400, inputBytesMax: 10485760,
  filesMax: 8, fileLabelMax: 60, fileUrlMax: 300, appsMax: 8, appMax: 40,
};

let realCover = null;
export function sampleCover() {
  if (!realCover) {
    // real, decodable, metadata-free WebP (assets/img/sample-cover.webp is 1751x411, wider than the 1600 px cover limit)
    const p = path.join(E2E, 'fixtures', 'cover.webp');
    realCover = fs.existsSync(p) ? fs.readFileSync(p) : null;
  }
  return realCover;
}

/** Make a valid submission: { meta, files:[{id,bytes,type}] }. `over` merges into meta (shallow); `files` replaces the file list. */
export function makeSubmission(over = {}, filesOver = null) {
  let files = filesOver;
  if (!files) {
    const cover = sampleCover();
    const cd = cover ? webpDims(cover) : { width: 1200, height: 675 };
    files = [
      { id: 'c1', bytes: cover || webp({ width: 1200, height: 675, size: 30000 }), type: 'image/webp', ...cd },
      { id: 'i1', bytes: fs.existsSync(path.join(E2E, 'fixtures', 'body.webp')) ? fs.readFileSync(path.join(E2E, 'fixtures', 'body.webp')) : webp({ width: 640, height: 360, size: 9000 }), type: 'image/webp', width: 640, height: 360 },
      { id: 'i2', bytes: jpeg({ width: 64, height: 48 }), type: 'image/jpeg', width: 64, height: 48 },
    ];
  }
  const meta = {
    v: 1,
    submissionId: uuid(),
    title: 'Improving grass with vertex normals',
    author: 'Tester',
    cover: { image: 'c1', alt: 'A field of grass' },
    intro: 'This article shows how to fix lighting on vegetation.',
    content: [
      { type: 'heading', text: 'Overview' },
      { type: 'text', text: 'First paragraph of the article.' },
      { type: 'heading', text: 'Step one' },
      { type: 'list', ordered: false, items: ['Open the mesh', 'Select the leaves'] },
      { type: 'image', image: 'i1', alt: 'A diagram', caption: 'Figure 1' },
      { type: 'heading', text: 'Step two' },
      { type: 'text', text: 'More text.' },
      { type: 'image', image: 'i2', alt: 'A flat gray photo', caption: '' },
    ],
    result: 'The grass now looks soft and natural.',
    files: [{ label: 'Source project', url: 'https://example.com/project' }],
    apps: ['Unity', 'Blender'],
    license: { accepted: true, id: 'CC-BY-SA-4.0' },
    images: files.map((f) => ({ id: f.id, type: f.type, width: f.width, height: f.height, bytes: f.bytes.length })),
    ...over,
  };
  return { meta, files };
}

/** multipart/form-data EXACTLY per contract: meta (string), img_<id> (file parts), website (empty string), optional turnstile. */
export function toForm(sub, { website = '', turnstile = undefined, partName = (id) => `img_${id}`, metaRaw = undefined, skipMeta = false, skipParts = [], extraParts = [], filename = (f) => `${f.id}.${f.type === 'image/jpeg' ? 'jpg' : 'webp'}`, partType = (f) => f.type } = {}) {
  const fd = new FormData();
  if (!skipMeta) fd.append('meta', metaRaw !== undefined ? metaRaw : JSON.stringify(sub.meta));
  for (const f of sub.files) {
    if (skipParts.includes(f.id)) continue;
    fd.append(partName(f.id), new Blob([f.bytes], { type: partType(f) }), filename(f));
  }
  fd.append('website', website);
  if (turnstile !== undefined) fd.append('cf-turnstile-response', turnstile);
  for (const [k, v, fname, type] of extraParts) fd.append(k, v instanceof Uint8Array || Buffer.isBuffer(v) ? new Blob([v], { type: type || 'application/octet-stream' }) : v, fname);
  return fd;
}

// ------------------------------------------------------------------ http
export async function request(url, { method = 'POST', body, headers = {}, timeoutMs = 60000 } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, body, headers, signal: ctl.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, text, json };
  } finally {
    clearTimeout(t);
  }
}

// ------------------------------------------------------------------ child processes
export function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {}
}

const npxCli = () => {
  const p = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return fs.existsSync(p) ? p : null;
};

/**
 * Start `npx -y wrangler@3.114.17 dev --local` for ../../worker on `port`.
 * vars: { NAME: 'value' }  (passed with --var, no shell, so a multi-line PEM survives)
 */
export async function startWorker({ port = 8790, vars = {}, log = () => {}, readyTimeoutMs = 120000 } = {}) {
  fs.mkdirSync(WORK, { recursive: true });
  const workerDir = path.join(ROOT, 'worker');
  const cfg = path.join(workerDir, 'wrangler.toml');
  const args = ['-y', 'wrangler@3.114.17', 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--config', cfg, '--persist-to', path.join(WORK, 'wrangler-state'), '--log-level', 'log'];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
  const cli = npxCli();
  const cmd = cli ? process.execPath : process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const finalArgs = cli ? [cli, ...args] : args;
  const out = [];
  const child = spawn(cmd, finalArgs, { cwd: WORK, stdio: ['ignore', 'pipe', 'pipe'], shell: !cli && process.platform === 'win32', env: { ...process.env, NO_D1_WARNING: 'true', WRANGLER_SEND_METRICS: 'false', CI: '1' } });
  const onData = (d) => {
    const s = d.toString();
    out.push(s);
    log(s);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  let exited = false;
  child.on('exit', () => (exited = true));
  const t0 = Date.now();
  for (;;) {
    if (exited) throw new Error('wrangler exited early:\n' + out.join('').slice(-3000));
    if (Date.now() - t0 > readyTimeoutMs) {
      killTree(child);
      throw new Error('wrangler dev did not become ready:\n' + out.join('').slice(-3000));
    }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      await r.arrayBuffer();
      if (/Ready on|Listening/i.test(out.join(''))) break;
      if (Date.now() - t0 > 4000) break;
    } catch {}
    await sleep(500);
  }
  return {
    url: `http://127.0.0.1:${port}`,
    logs: () => out.join(''),
    stop: async () => {
      killTree(child);
      await sleep(500);
    },
  };
}

// ------------------------------------------------------------------ static server (dist on 8127)
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
export function serveStatic(dir, port = 8127, host = '127.0.0.1') {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.resolve(dir, '.' + p);
    if (!f.startsWith(path.resolve(dir))) {
      res.writeHead(403);
      return res.end();
    }
    fs.readFile(f, (err, buf) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('not found');
      }
      res.writeHead(200, { 'content-type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(buf);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ url: `http://${host}:${port}`, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }) }));
  });
}

// ------------------------------------------------------------------ fs helpers
export function copyDir(src, dst, { skip = () => false } = {}) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (skip(s, e)) continue;
    if (e.isDirectory()) copyDir(s, d, { skip });
    else fs.copyFileSync(s, d);
  }
}
export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
