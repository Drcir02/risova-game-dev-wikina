/*
  Admin.images.prepare(file) -> Promise<{ kind, main:{blob,ext,width,height}, thumb?:{blob,ext,width,height} }>
  Rejects { code, message } with code in: type | animated | too_large | gif_too_large | decode | encode | still_too_big

  Browser-side processing of the owner's pictures (adapted from the Contribute page's images.js):
    - the REAL type is sniffed from magic bytes (file name and file.type are ignored); SVG and others are refused,
    - JPEG / PNG / WebP are decoded (EXIF rotation applied), scaled DOWN to 2400 px on the long side and re-encoded as
      WebP quality 0.88 (JPEG only when the browser cannot write WebP); a 800 px WebP thumbnail is made as well,
    - GIFs are kept byte for byte (animation intact) up to 6 MB, no thumbnail,
    - every output is checked to be a clean file of at most 8 MB.
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};

  var MAX_SIDE = 2400, THUMB_SIDE = 800, QUALITY = 0.88, THUMB_QUALITY = 0.82;
  var INPUT_MAX = 40 * 1048576, GIF_MAX = 6 * 1048576, OUT_MAX = 8 * 1048576;
  var MAX_PIXELS = 120e6, HEAD = 262144;
  var webpOk = null; // null unknown, then true / false after a real encode

  function fail(code, message) { return { code: code, message: message }; }
  function isFail(e) { return !!e && typeof e === 'object' && typeof e.code === 'string' && typeof e.message === 'string'; }
  function mb(n) { return (Math.round(n / 104857.6) / 10).toString().replace(/\.0$/, ''); }

  function ascii(b, from, to) { var s = ''; for (var i = from; i < to && i < b.length; i++) s += String.fromCharCode(b[i]); return s; }
  function u16be(b, i) { return (b[i] << 8) | b[i + 1]; }
  function u32be(b, i) { return ((b[i] * 16777216) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3])) >>> 0; }
  function u16le(b, i) { return b[i] | (b[i + 1] << 8); }
  function u24le(b, i) { return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16); }

  function sniff(b) {
    if (!b || b.length < 4) return null;
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpeg';
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47 && b[4] === 0x0D && b[5] === 0x0A && b[6] === 0x1A && b[7] === 0x0A) return 'png';
    if (b.length >= 6 && ascii(b, 0, 4) === 'GIF8' && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'gif';
    if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
    if (b.length >= 12 && ascii(b, 4, 8) === 'ftyp') {
      var brand = ascii(b, 8, 12);
      if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/.test(brand)) return 'heic';
    }
    return null;
  }

  function headerSize(b, kind) {
    try {
      if (kind === 'png' && b.length >= 24) return { width: u32be(b, 16), height: u32be(b, 20) };
      if (kind === 'gif' && b.length >= 10) return { width: u16le(b, 6), height: u16le(b, 8) };
      if (kind === 'webp' && b.length >= 30) {
        var f = ascii(b, 12, 16);
        if (f === 'VP8X') return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
        if (f === 'VP8L' && b[20] === 0x2F) {
          var bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] * 16777216)) >>> 0;
          return { width: (bits & 0x3FFF) + 1, height: ((bits >>> 14) & 0x3FFF) + 1 };
        }
        if (f === 'VP8 ') return { width: u16le(b, 26) & 0x3FFF, height: u16le(b, 28) & 0x3FFF };
      }
      if (kind === 'jpeg') {
        var pos = 2;
        while (pos + 9 < b.length) {
          if (b[pos] !== 0xFF) return null;
          var m = b[pos + 1];
          if (m === 0xFF) { pos++; continue; }
          if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return { width: u16be(b, pos + 7), height: u16be(b, pos + 5) };
          if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { pos += 2; continue; }
          if (m === 0xD9 || m === 0xDA) return null;
          pos += 2 + u16be(b, pos + 2);
        }
      }
    } catch (e) { /* unknown */ }
    return null;
  }

  function fitSize(w, h, side) {
    var longest = Math.max(w, h), s = longest > side ? side / longest : 1;
    return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
  }

  function readBuffer(blob) {
    if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
      r.readAsArrayBuffer(blob);
    });
  }

  function decode(file) {
    var viaBitmap;
    try {
      viaBitmap = typeof createImageBitmap === 'function'
        ? Promise.resolve(createImageBitmap(file, { imageOrientation: 'from-image' })).then(function (bmp) {
            return { source: bmp, width: bmp.width, height: bmp.height, close: function () { if (bmp.close) bmp.close(); } };
          })
        : Promise.reject(new Error('no bitmap'));
    } catch (e) { viaBitmap = Promise.reject(e); }
    return viaBitmap.catch(function () {
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(file), img = new Image(), done = false;
        function release() { if (!done) { done = true; URL.revokeObjectURL(url); } }
        img.onload = function () { resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, close: release }); };
        img.onerror = function () { release(); reject(new Error('decode')); };
        img.src = url;
      });
    });
  }

  function makeCanvas(w, h) { var c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

  // Stepwise halving so every browser gets a clean downscale.
  function render(src, sw, sh, w, h, opaque) {
    var canvas = makeCanvas(w, h), ctx = canvas.getContext('2d');
    if (!ctx) throw fail('encode', 'This browser could not prepare the picture (no canvas).');
    if (opaque) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    var cur = src, cw = sw, ch = sh, temps = [];
    while (cw > w * 2 && ch > h * 2) {
      var nw = Math.max(w, Math.round(cw / 2)), nh = Math.max(h, Math.round(ch / 2));
      var t = makeCanvas(nw, nh), tc = t.getContext('2d');
      tc.imageSmoothingEnabled = true; tc.imageSmoothingQuality = 'high';
      tc.drawImage(cur, 0, 0, cw, ch, 0, 0, nw, nh);
      temps.push(t); cur = t; cw = nw; ch = nh;
    }
    ctx.drawImage(cur, 0, 0, cw, ch, 0, 0, w, h);
    temps.forEach(function (t2) { t2.width = 0; t2.height = 0; });
    return canvas;
  }

  function toBlob(canvas, mime, q) {
    return new Promise(function (resolve) {
      try { canvas.toBlob(function (b) { resolve(b || null); }, mime, q); } catch (e) { resolve(null); }
    });
  }

  // Encode `src` so that its long side is <= side. Returns { blob, ext, width, height }.
  async function encode(src, sw, sh, side, quality) {
    var dims = fitSize(sw, sh, side);
    for (var round = 0; round < 8; round++) {
      var useWebp = webpOk !== false;
      var canvas = render(src, sw, sh, dims.width, dims.height, !useWebp);
      var q = quality, blob = null;
      for (var i = 0; i < 4; i++) {
        blob = await toBlob(canvas, useWebp ? 'image/webp' : 'image/jpeg', q);
        if (!blob) throw fail('encode', 'This browser could not prepare the picture. Try another browser or a smaller picture.');
        if (useWebp && blob.type !== 'image/webp') {      // no WebP encoder here: fall back to JPEG
          webpOk = false; useWebp = false;
          canvas = render(src, sw, sh, dims.width, dims.height, true);
          i = -1; q = quality; continue;
        }
        if (useWebp && webpOk === null) webpOk = true;
        if (blob.size <= OUT_MAX) {
          canvas.width = 0; canvas.height = 0;
          return { blob: blob, ext: blob.type === 'image/webp' ? 'webp' : 'jpg', width: dims.width, height: dims.height };
        }
        q = Math.max(0.5, q - 0.1);
      }
      canvas.width = 0; canvas.height = 0;
      dims = fitSize(dims.width, dims.height, Math.floor(Math.max(dims.width, dims.height) * 0.8));
    }
    throw fail('still_too_big', 'That picture is still over 8 MB after shrinking it. Please use a smaller or simpler one.');
  }

  async function prepare(file) {
    if (!file || typeof file.size !== 'number' || typeof file.slice !== 'function' || file.size === 0) {
      throw fail('type', 'That is not a usable file (it is empty).');
    }
    if (file.size > INPUT_MAX) throw fail('too_large', 'That file is ' + mb(file.size) + ' MB. Please choose one under ' + mb(INPUT_MAX) + ' MB.');
    var head = new Uint8Array(await readBuffer(file.slice(0, HEAD)));
    var kind = sniff(head);
    if (!kind) throw fail('type', 'Only JPEG, PNG, WebP and GIF pictures can be used (SVG and other formats are not supported).');
    var dims = headerSize(head, kind);
    if (dims && dims.width * dims.height > MAX_PIXELS) throw fail('too_large', 'That picture is ' + dims.width + ' x ' + dims.height + ' pixels, which is too big to process.');

    if (kind === 'gif') {
      if (file.size > GIF_MAX) throw fail('gif_too_large', 'That GIF is ' + mb(file.size) + ' MB. GIFs can be at most ' + mb(GIF_MAX) + ' MB. Convert it to a shorter or smaller GIF, or use a video.');
      var gw = dims ? dims.width : 0, gh = dims ? dims.height : 0;
      return { kind: 'gif', main: { blob: new Blob([file], { type: 'image/gif' }), ext: 'gif', width: gw, height: gh } };
    }
    if (kind === 'webp' && head.length > 21 && ascii(head, 12, 16) === 'VP8X' && (head[20] & 0x02)) {
      throw fail('animated', 'Animated WebP pictures are not supported. Please use a GIF for animations.');
    }

    var decoded;
    try { decoded = await decode(file); }
    catch (e) { throw fail('decode', kind === 'heic' ? 'This browser cannot open HEIC photos. Please export the picture as JPEG or PNG.' : 'We could not read that picture. It may be damaged. Try exporting it again as JPEG or PNG.'); }
    try {
      if (!(decoded.width > 0 && decoded.height > 0)) throw fail('decode', 'We could not read that picture. It may be damaged.');
      if (decoded.width * decoded.height > MAX_PIXELS) throw fail('too_large', 'That picture is too big to process. Please use a smaller one.');
      var main = await encode(decoded.source, decoded.width, decoded.height, MAX_SIDE, QUALITY);
      var thumb = await encode(decoded.source, decoded.width, decoded.height, THUMB_SIDE, THUMB_QUALITY);
      return { kind: 'image', main: main, thumb: thumb };
    } finally { decoded.close(); }
  }

  A.images = {
    prepare: function (file) {
      return prepare(file).catch(function (e) { throw isFail(e) ? e : fail('decode', 'We could not read that picture.'); });
    },
    limits: { MAX_SIDE: MAX_SIDE, THUMB_SIDE: THUMB_SIDE, QUALITY: QUALITY, INPUT_MAX: INPUT_MAX, GIF_MAX: GIF_MAX, OUT_MAX: OUT_MAX },
    _sniff: sniff
  };
})();
