/*
  Wiki.images.process(file, role) -> Promise<{ blob, type, width, height, bytes }>
  Rejects { code, message } with code in: type | input_too_large | decode | still_too_big

  Shrinks and sanitizes a contributor image in the browser before upload:
    1. sniffs the REAL type from magic bytes (the file name and file.type are ignored),
    2. decodes it (createImageBitmap with EXIF rotation applied, <img> fallback),
    3. scales it down (never up) to coverMaxSide / bodyMaxSide,
    4. re-encodes it on a canvas, which drops EXIF, XMP, IPTC and GPS,
    5. WebP first, JPEG when the browser cannot encode WebP (toBlob quietly returns PNG then),
    6. verifies the output bytes (magic number, no metadata chunk, no trailing bytes).
  Limits come from window.WIKI_CONFIG.limits with a built-in copy of the contract numbers as fallback.
  Plain script, no DOM writes besides throw-away canvases, no innerHTML.
*/
(function (root) {
  'use strict';

  var Wiki = root.Wiki = root.Wiki || {};

  var FALLBACK_LIMITS = { imageBytesMax: 307200, coverMaxSide: 1600, bodyMaxSide: 1400, inputBytesMax: 10485760 };
  var MIN_SIDE = 600;               // downscale floor (longest side)
  var STEP = 0.85;                  // default downscale step
  var HEAD_BYTES = 262144;          // enough to sniff and to walk JPEG headers up to the SOF marker
  var MAX_INPUT_PIXELS = 120e6;     // decompression-bomb guard, checked on the header and after decode
  var QUALITIES = {
    webp: { first: [0.82, 0.72, 0.62, 0.52], later: [0.72, 0.6] },
    jpeg: { first: [0.85, 0.75, 0.65, 0.55], later: [0.75, 0.62] }
  };
  var MIME = { webp: 'image/webp', jpeg: 'image/jpeg' };

  var webpState = null;             // null = unknown, true/false once a real encode told us

  /* ---------- errors ---------- */

  var MESSAGES = {
    type: 'That file is not a supported image. Please use a JPEG, PNG, WebP or GIF picture (SVG and other formats cannot be used).',
    decode: 'We could not read that image. It may be damaged. Try saving or exporting it again as a JPEG or PNG.',
    heic: 'This browser cannot open HEIC photos. Please export the picture as JPEG or PNG and add that instead.',
    still_too_big: 'We could not make that image small enough without ruining it. Please try a simpler or smaller picture.',
    encode: 'We could not prepare that image for upload. Try a different picture or another browser.'
  };

  function fail(code, message) {
    return { code: code, message: message || MESSAGES[code] || MESSAGES.decode };
  }

  function isFail(e) {
    return !!e && typeof e === 'object' && typeof e.code === 'string' && typeof e.message === 'string';
  }

  function megabytes(n) {
    return (Math.round(n / 104857.6) / 10).toString().replace(/\.0$/, '');
  }

  /* ---------- limits ---------- */

  function limits() {
    var cfg = root.WIKI_CONFIG && root.WIKI_CONFIG.limits;
    var out = {};
    Object.keys(FALLBACK_LIMITS).forEach(function (k) {
      var v = cfg && Number(cfg[k]);
      out[k] = v > 0 && isFinite(v) ? v : FALLBACK_LIMITS[k];
    });
    return out;
  }

  /* ---------- pure helpers (also used by the Node tests) ---------- */

  // First bytes -> 'jpeg' | 'png' | 'webp' | 'gif' | 'heic' | 'avif' | null
  function sniff(b) {
    if (!b || b.length < 4) return null;
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpeg';
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47 &&
        b[4] === 0x0D && b[5] === 0x0A && b[6] === 0x1A && b[7] === 0x0A) return 'png';
    if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 &&
        (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'gif';
    if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
    if (b.length >= 12 && ascii(b, 4, 8) === 'ftyp') {
      var brand = ascii(b, 8, 12);
      if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/.test(brand)) return 'heic';
      if (brand === 'avif' || brand === 'avis') return 'avif';
    }
    return null;
  }

  function ascii(b, from, to) {
    var s = '';
    for (var i = from; i < to && i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
  }

  function u16be(b, i) { return (b[i] << 8) | b[i + 1]; }
  function u32be(b, i) { return ((b[i] * 16777216) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3])) >>> 0; }
  function u16le(b, i) { return b[i] | (b[i + 1] << 8); }
  function u24le(b, i) { return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16); }

  // Pixel size straight from the header, or null when it cannot be read cheaply.
  function headerSize(b, kind) {
    try {
      if (kind === 'png' && b.length >= 24 && ascii(b, 12, 16) === 'IHDR') return { width: u32be(b, 16), height: u32be(b, 20) };
      if (kind === 'gif' && b.length >= 10) return { width: u16le(b, 6), height: u16le(b, 8) };
      if (kind === 'webp' && b.length >= 30) {
        var fmt = ascii(b, 12, 16);
        if (fmt === 'VP8X') return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
        if (fmt === 'VP8L' && b[20] === 0x2F) {
          var bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] * 16777216)) >>> 0;
          return { width: (bits & 0x3FFF) + 1, height: ((bits >>> 14) & 0x3FFF) + 1 };
        }
        if (fmt === 'VP8 ') return { width: u16le(b, 26) & 0x3FFF, height: u16le(b, 28) & 0x3FFF };
      }
      if (kind === 'jpeg') {
        var pos = 2;
        while (pos + 9 < b.length) {
          if (b[pos] !== 0xFF) return null;
          var m = b[pos + 1];
          if (m === 0xFF) { pos++; continue; }
          if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
            return { width: u16be(b, pos + 7), height: u16be(b, pos + 5) };
          }
          if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { pos += 2; continue; }
          if (m === 0xD9 || m === 0xDA) return null;
          pos += 2 + u16be(b, pos + 2);
        }
      }
    } catch (e) { /* fall through */ }
    return null;
  }

  // Scale (w, h) so the longest side is at most maxSide. Never upscales.
  function fitSize(w, h, maxSide) {
    var longest = Math.max(w, h);
    var scale = longest > maxSide ? maxSide / longest : 1;
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)), scale: scale };
  }

  function qualityLadder(format, firstSize) {
    var q = QUALITIES[format] || QUALITIES.jpeg;
    return (firstSize ? q.first : q.later).slice();
  }

  // Next longest-side to try when `bytes` did not fit under `maxBytes` at `side`.
  function nextSide(side, bytes, maxBytes, floor) {
    var byArea = Math.sqrt(maxBytes / Math.max(bytes, 1)) * 0.95;   // bytes scale roughly with area
    var factor = Math.min(STEP, byArea);
    return Math.max(floor, Math.min(side - 1, Math.floor(side * factor)));
  }

  // Returns '' when the encoded bytes look clean, otherwise a short reason.
  function checkOutput(b, mime) {
    if (mime === 'image/webp') {
      if (sniff(b) !== 'webp') return 'not a WebP';
      var riff = (b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] * 16777216)) >>> 0;
      if (riff + 8 > b.length) return 'truncated';
      if (riff + 8 < b.length) return 'trailing bytes';
      var pos = 12;
      while (pos + 8 <= b.length) {
        var tag = ascii(b, pos, pos + 4);
        var size = (b[pos + 4] | (b[pos + 5] << 8) | (b[pos + 6] << 16) | (b[pos + 7] * 16777216)) >>> 0;
        if (tag === 'EXIF' || tag === 'XMP ') return 'metadata chunk ' + tag.trim();
        if (tag === 'VP8X' && (b[pos + 8] & 0x0C)) return 'metadata flag';
        pos += 8 + size + (size & 1);
      }
      return '';
    }
    if (mime === 'image/jpeg') {
      if (sniff(b) !== 'jpeg') return 'not a JPEG';
      if (b.length < 4 || b[b.length - 2] !== 0xFF || b[b.length - 1] !== 0xD9) return 'missing end marker';
      var p = 2;
      while (p + 4 <= b.length) {
        if (b[p] !== 0xFF) return 'corrupt segment';
        var m = b[p + 1];
        if (m === 0xFF) { p++; continue; }
        if (m === 0xDA || m === 0xD9) break;
        if (m === 0xE1 || m === 0xED || m === 0xFE) return 'metadata segment';
        if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { p += 2; continue; }
        p += 2 + u16be(b, p + 2);
      }
      return '';
    }
    return 'unsupported output type';
  }

  /* ---------- browser plumbing ---------- */

  function isBlobLike(x) {
    return !!x && typeof x === 'object' && typeof x.size === 'number' && typeof x.slice === 'function';
  }

  function readBuffer(blob) {
    if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var r = new root.FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
      r.readAsArrayBuffer(blob);
    });
  }

  // -> { source, width, height, close() }
  function decode(file) {
    var viaBitmap;
    try {
      viaBitmap = typeof root.createImageBitmap === 'function'
        ? Promise.resolve(root.createImageBitmap(file, { imageOrientation: 'from-image' })).then(function (bmp) {
            return { source: bmp, width: bmp.width, height: bmp.height, close: function () { if (bmp.close) bmp.close(); } };
          })
        : Promise.reject(new Error('no createImageBitmap'));
    } catch (e) {
      viaBitmap = Promise.reject(e);
    }
    return viaBitmap.catch(function () { return decodeWithImg(file); });
  }

  function decodeWithImg(file) {
    return new Promise(function (resolve, reject) {
      var url = root.URL.createObjectURL(file);
      var img = new root.Image();
      var done = false;
      function release() { if (!done) { done = true; root.URL.revokeObjectURL(url); } }
      img.onload = function () {
        resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, close: release });
      };
      img.onerror = function () { release(); reject(new Error('img decode failed')); };
      img.src = url;
    });
  }

  function makeCanvas(w, h) {
    var c = root.document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  // Draws src scaled to w x h. Halves in steps first so every browser gets a clean downscale.
  function render(src, sw, sh, w, h, opaque) {
    var canvas = makeCanvas(w, h);
    var ctx = canvas.getContext('2d');
    if (!ctx) throw fail('decode', MESSAGES.encode);
    if (opaque) {                       // JPEG has no alpha: paint white behind transparency
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    var cur = src, cw = sw, ch = sh, temps = [];
    while (cw > w * 2 && ch > h * 2) {
      var nw = Math.max(w, Math.round(cw / 2)), nh = Math.max(h, Math.round(ch / 2));
      var tmp = makeCanvas(nw, nh);
      var tctx = tmp.getContext('2d');
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = 'high';
      tctx.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
      temps.push(tmp);
      cur = tmp; cw = nw; ch = nh;
    }
    ctx.drawImage(cur, 0, 0, cw, ch, 0, 0, w, h);
    temps.forEach(function (t) { t.width = 0; t.height = 0; });
    return canvas;
  }

  function toBlob(canvas, mime, quality) {
    return new Promise(function (resolve) {
      try { canvas.toBlob(function (b) { resolve(b || null); }, mime, quality); }
      catch (e) { resolve(null); }
    });
  }

  async function verifyBlob(blob) {
    var bytes = new Uint8Array(await readBuffer(blob));
    return checkOutput(bytes, blob.type);
  }

  /* ---------- the encode loop ---------- */

  async function encodeUnder(src, sw, sh, maxSide, maxBytes, stats) {
    var target = fitSize(sw, sh, maxSide);
    var longest = Math.max(target.width, target.height);
    var floor = Math.min(MIN_SIDE, longest);
    var side = longest;
    var fmt = webpState === false ? 'jpeg' : 'webp';
    var firstSize = true;

    for (var round = 0; round < 14; round++) {
      var dims = fitSize(sw, sh, side);
      var canvas = render(src, sw, sh, dims.width, dims.height, fmt === 'jpeg');
      var qualities = qualityLadder(fmt, firstSize);
      var smallest = null;

      for (var i = 0; i < qualities.length; i++) {
        var blob = await toBlob(canvas, MIME[fmt], qualities[i]);
        stats.attempts++;
        if (!blob) throw fail('decode', MESSAGES.encode);

        if (fmt === 'webp' && blob.type !== 'image/webp') {      // browser silently produced PNG
          webpState = false;
          fmt = 'jpeg';
          canvas = render(src, sw, sh, dims.width, dims.height, true);
          qualities = qualityLadder('jpeg', firstSize);
          i = -1;
          continue;
        }
        if (blob.type !== MIME[fmt]) throw fail('decode', MESSAGES.encode);
        if (fmt === 'webp' && webpState === null) webpState = true;

        if (smallest === null || blob.size < smallest.size) smallest = blob;
        if (blob.size <= maxBytes) {
          var problem = await verifyBlob(blob);
          if (problem) {
            if (fmt === 'webp') {                                // do not trust this encoder, use JPEG
              webpState = false;
              fmt = 'jpeg';
              canvas = render(src, sw, sh, dims.width, dims.height, true);
              qualities = qualityLadder('jpeg', firstSize);
              i = -1;
              continue;
            }
            throw fail('decode', MESSAGES.encode);
          }
          canvas.width = 0; canvas.height = 0;
          stats.quality = qualities[i];
          stats.side = Math.max(dims.width, dims.height);
          return { blob: blob, type: blob.type, width: dims.width, height: dims.height, bytes: blob.size };
        }
      }

      canvas.width = 0; canvas.height = 0;
      if (side <= floor) break;
      side = nextSide(side, smallest ? smallest.size : maxBytes * 2, maxBytes, floor);
      firstSize = false;
    }
    throw fail('still_too_big');
  }

  /* ---------- public API ---------- */

  async function run(file, role) {
    var L = limits();
    if (!isBlobLike(file) || file.size === 0) throw fail('type');
    if (file.size > L.inputBytesMax) {
      throw fail('input_too_large', 'That image is ' + megabytes(file.size) + ' MB. Please choose one under ' + megabytes(L.inputBytesMax) + ' MB.');
    }

    var head = new Uint8Array(await readBuffer(file.slice(0, HEAD_BYTES)));
    var kind = sniff(head);
    if (!kind || kind === 'avif') throw fail('type');

    var dims = headerSize(head, kind);
    if (dims && dims.width * dims.height > MAX_INPUT_PIXELS) {
      throw fail('input_too_large', 'That picture is ' + dims.width + ' x ' + dims.height + ' pixels, which is too big to process. Please use a smaller one.');
    }

    var decoded;
    try { decoded = await decode(file); }
    catch (e) { throw fail('decode', kind === 'heic' ? MESSAGES.heic : MESSAGES.decode); }

    try {
      if (!(decoded.width > 0 && decoded.height > 0)) throw fail('decode');
      if (decoded.width * decoded.height > MAX_INPUT_PIXELS) {
        throw fail('input_too_large', 'That picture is too big to process. Please use a smaller one.');
      }
      var maxSide = role === 'cover' ? L.coverMaxSide : L.bodyMaxSide;
      var stats = { attempts: 0, quality: 0, side: 0 };
      var result = await encodeUnder(decoded.source, decoded.width, decoded.height, maxSide, L.imageBytesMax, stats);
      Wiki.images._last = stats;
      return result;
    } finally {
      decoded.close();
    }
  }

  function processImage(file, role) {
    return run(file, role).catch(function (e) {
      if (isFail(e)) throw e;
      throw fail('decode');
    });
  }

  Wiki.images = {
    process: processImage,
    _last: null,
    _internal: {
      sniff: sniff,
      headerSize: headerSize,
      fitSize: fitSize,
      qualityLadder: qualityLadder,
      nextSide: nextSide,
      checkOutput: checkOutput,
      limits: limits,
      resetWebpState: function () { webpState = null; },
      getWebpState: function () { return webpState; },
      constants: { MIN_SIDE: MIN_SIDE, STEP: STEP, MAX_INPUT_PIXELS: MAX_INPUT_PIXELS }
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
