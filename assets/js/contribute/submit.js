/*
  Wiki.submit.send(payload, options) -> Promise<successJson>
    payload = { meta, images: [{ id, blob }], website, turnstile }
    options = { onProgress(fraction 0..1), signal (AbortSignal), onRetry({ attempt, of, delayMs, code }) }
  Rejects { code, message, retryable } with code in:
    not_configured | invalid | too_large | bad_type | rate_limited | closed | server | network | timeout | aborted

  POSTs multipart/form-data to WIKI_CONFIG.endpoint with XMLHttpRequest and NO custom headers, so the
  browser sends no CORS preflight. Parts: meta (JSON string), img_<id> files, website (honeypot),
  cf-turnstile-response (only when given). Upload progress comes from xhr.upload.

  Network errors, 429 and 5xx are retried up to 3 times (1 s, 2 s, 4 s plus jitter, Retry-After wins when
  larger) with the same submissionId, so a retry after a lost response is a harmless replay on the Worker.
  A 503 whose body says code "closed" (kill switch or queue full) is not retried. A Retry-After above
  30 s is not waited for; the rejection says rate_limited and retryable: true instead.
  Test hooks (not needed by the page): options.endpoint, options.maxRetries.
*/
(function (root) {
  'use strict';

  var Wiki = root.Wiki = root.Wiki || {};

  var TIMEOUT_MS = 60000;
  var MAX_RETRIES = 3;
  var BASE_DELAY_MS = 1000;
  var JITTER_MS = 500;
  var MAX_AUTO_WAIT_MS = 30000;
  var ID_RE = /^[a-z][a-z0-9]{0,11}$/;

  var MESSAGES = {
    not_configured: 'Sending is not switched on for this site yet. Your draft is kept on this device.',
    invalid: 'The server did not accept the article. Please check the fields and try again.',
    too_large: 'The article is too big to send. Remove or shrink some images and try again.',
    bad_type: 'One of the images is not a supported type. Please re-add it and try again.',
    rate_limited: 'Too many submissions right now. Please wait a few minutes and try again.',
    closed: 'Submissions are closed for the moment. Please try again later.',
    server: 'The server had a problem. Please try again in a moment.',
    network: 'Could not reach the server. Check your connection and try again.',
    timeout: 'The upload took too long. Check your connection and try again.',
    aborted: 'Sending was cancelled.'
  };
  var RETRYABLE = {   // would pressing "try again" make sense? (not the same as auto-retry)
    not_configured: false, invalid: false, too_large: false, bad_type: false, aborted: false,
    rate_limited: true, closed: true, server: true, network: true, timeout: true
  };

  /* ---------- pure helpers (also used by the Node tests) ---------- */

  function mapStatus(status) {
    if (status === 400) return 'invalid';
    if (status === 413) return 'too_large';
    if (status === 415) return 'bad_type';
    if (status === 429) return 'rate_limited';
    if (status === 503) return 'closed';
    if (status >= 500) return 'server';
    return 'invalid';
  }

  function makeError(code, message, extra) {
    var e = { code: code, message: message || MESSAGES[code] || MESSAGES.server, retryable: !!RETRYABLE[code] };
    if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    return e;
  }

  function publicError(e) {
    return { code: e.code, message: e.message, retryable: !!e.retryable };
  }

  function safeMessage(m) {
    if (typeof m !== 'string') return '';
    return m.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  }

  // Retry-After header (seconds or HTTP date) or body.retryAfter (seconds) -> milliseconds, 0 if absent.
  function parseRetryAfter(header, body) {
    var v = typeof header === 'string' ? header.trim() : '';
    if (/^\d+$/.test(v)) return Math.min(parseInt(v, 10), 86400) * 1000;
    if (v) {
      var t = Date.parse(v);
      if (!isNaN(t)) return Math.min(Math.max(t - Date.now(), 0), 86400000);
    }
    var b = body && Number(body.retryAfter);
    return b > 0 && isFinite(b) ? Math.min(b, 86400) * 1000 : 0;
  }

  // attempt = 0 for the first retry. 1 s, 2 s, 4 s plus up to 500 ms jitter; Retry-After wins when larger.
  function backoffMs(attempt, retryAfterMs, rand) {
    var base = BASE_DELAY_MS * Math.pow(2, attempt);
    var r = typeof rand === 'number' ? rand : Math.random();
    return Math.max(base, retryAfterMs || 0) + Math.floor(r * JITTER_MS);
  }

  // Turns an HTTP answer into an internal error object. `auto` says whether send() may retry it by itself.
  function errorFromHttp(status, body, retryAfterHeader) {
    var code = mapStatus(status);
    var retryAfterMs = parseRetryAfter(retryAfterHeader, body);
    var message = (body && safeMessage(body.message)) || MESSAGES[code];
    var closed = !!body && body.code === 'closed';
    var auto = (status === 429 || status >= 500) && !closed && retryAfterMs <= MAX_AUTO_WAIT_MS;
    return makeError(code, message, { status: status, auto: auto, retryAfterMs: retryAfterMs });
  }

  function isBlob(x) {
    return typeof root.Blob === 'function' && x instanceof root.Blob;
  }

  // Builds the multipart body. Throws a rejection-shaped object for payload mistakes (no network involved).
  function buildForm(payload) {
    if (!payload || typeof payload !== 'object' || !payload.meta || typeof payload.meta !== 'object' || Array.isArray(payload.meta)) {
      throw makeError('invalid', 'Nothing to send.');
    }
    if (typeof payload.meta.submissionId !== 'string' || !payload.meta.submissionId) {
      throw makeError('invalid', 'The article has no submission id yet.');
    }
    var images = payload.images === undefined ? [] : payload.images;
    if (!Array.isArray(images)) throw makeError('invalid', 'The image list is not valid.');

    var seen = {};
    images.forEach(function (im) {
      if (!im || typeof im.id !== 'string' || !ID_RE.test(im.id) || seen[im.id] === true) {
        throw makeError('invalid', 'An image has an invalid or repeated id.');
      }
      seen[im.id] = true;
      if (!isBlob(im.blob) || im.blob.size === 0) throw makeError('invalid', 'An image is missing its data.');
      if (im.blob.type !== 'image/webp' && im.blob.type !== 'image/jpeg') throw makeError('bad_type');
    });
    if (Array.isArray(payload.meta.images)) {
      var listed = payload.meta.images.map(function (i) { return i && i.id; }).sort().join(',');
      var given = images.map(function (i) { return i.id; }).sort().join(',');
      if (listed !== given) throw makeError('invalid', 'The image list does not match the article.');
    }

    var fd = new root.FormData();
    fd.append('meta', JSON.stringify(payload.meta));
    fd.append('website', typeof payload.website === 'string' ? payload.website : '');
    if (typeof payload.turnstile === 'string' && payload.turnstile) fd.append('cf-turnstile-response', payload.turnstile);
    images.forEach(function (im) {
      fd.append('img_' + im.id, im.blob, im.id + (im.blob.type === 'image/webp' ? '.webp' : '.jpg'));
    });
    return fd;
  }

  /* ---------- browser plumbing ---------- */

  function callSafe(fn, arg) {
    if (typeof fn !== 'function') return;
    try { fn(arg); } catch (e) { /* a broken callback must not break the upload */ }
  }

  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) { reject(makeError('aborted')); return; }
      var timer;
      function onAbort() { clearTimeout(timer); reject(makeError('aborted')); }
      timer = setTimeout(function () {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function attempt(endpoint, form, options) {
    return new Promise(function (resolve, reject) {
      var signal = options.signal;
      var settled = false;
      var xhr;

      function finish(fn, value) {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        fn(value);
      }
      function onAbort() {
        try { xhr.abort(); } catch (e) { /* ignore */ }
        finish(reject, makeError('aborted'));
      }
      function network() { finish(reject, makeError('network', null, { auto: true })); }

      try {
        xhr = new root.XMLHttpRequest();
        xhr.open('POST', endpoint, true);
        xhr.timeout = TIMEOUT_MS;
      } catch (e) {
        network();
        return;
      }

      callSafe(options.onProgress, 0);
      if (xhr.upload) {
        xhr.upload.onprogress = function (ev) {
          if (ev && ev.lengthComputable && ev.total > 0) callSafe(options.onProgress, Math.min(1, Math.max(0, ev.loaded / ev.total)));
        };
        xhr.upload.onload = function () { callSafe(options.onProgress, 1); };
      }

      xhr.onload = function () {
        var status = xhr.status;
        var text = '';
        try { text = xhr.responseText || ''; } catch (e) { /* ignore */ }
        var body = null;
        try { body = text ? JSON.parse(text) : null; } catch (e) { body = null; }
        if (body === null || typeof body !== 'object') body = null;

        if (status >= 200 && status < 300) {
          if (body && body.ok === true) finish(resolve, body);
          else finish(reject, makeError('server', null, { status: status, auto: true }));
          return;
        }
        if (!status) { network(); return; }
        var header = null;
        try { header = xhr.getResponseHeader('Retry-After'); } catch (e) { /* not exposed */ }
        finish(reject, errorFromHttp(status, body, header));
      };
      xhr.onerror = network;
      xhr.ontimeout = function () { finish(reject, makeError('timeout', null, { auto: true })); };
      xhr.onabort = function () { finish(reject, makeError('aborted')); };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        xhr.send(form);                                  // no setRequestHeader: keeps the request preflight-free
      } catch (e) {
        network();
      }
    });
  }

  async function send(payload, options) {
    options = options || {};
    var endpoint = options.endpoint || (root.WIKI_CONFIG && root.WIKI_CONFIG.endpoint) || '';
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw makeError('not_configured');
    endpoint = endpoint.trim();

    var form;
    try { form = buildForm(payload); }
    catch (e) { throw publicError(e); }

    var signal = options.signal;
    if (signal && signal.aborted) throw publicError(makeError('aborted'));
    var maxRetries = typeof options.maxRetries === 'number' && options.maxRetries >= 0 ? Math.floor(options.maxRetries) : MAX_RETRIES;

    for (var n = 0; ; n++) {
      try {
        return await attempt(endpoint, form, options);
      } catch (err) {
        if (!err || typeof err.code !== 'string') throw publicError(makeError('server'));
        if (!err.auto || n >= maxRetries) throw publicError(err);
        var delay = backoffMs(n, err.retryAfterMs);
        callSafe(options.onRetry, { attempt: n + 1, of: maxRetries, delayMs: delay, code: err.code });
        try { await sleep(delay, signal); }
        catch (e2) { throw publicError(e2); }
      }
    }
  }

  Wiki.submit = {
    send: send,
    _internal: {
      mapStatus: mapStatus,
      buildForm: buildForm,
      backoffMs: backoffMs,
      parseRetryAfter: parseRetryAfter,
      errorFromHttp: errorFromHttp,
      constants: { TIMEOUT_MS: TIMEOUT_MS, MAX_RETRIES: MAX_RETRIES, MAX_AUTO_WAIT_MS: MAX_AUTO_WAIT_MS }
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
