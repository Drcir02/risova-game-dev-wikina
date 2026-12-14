/*
  Contribute page: the article editor (plain script, no framework, no inline anything).

  Depends on (load order in contribute.html): config.js, blocks.js, images.js, draft.js, submit.js.
    Wiki.images.process(file, role)   -> { blob, type, width, height, bytes } | rejects { code, message }
    Wiki.draft.save/load/clear        -> localStorage text + IndexedDB blobs, every call fails soft
    Wiki.submit.send(payload, opts)   -> success JSON | rejects { code, message, retryable }
    Wiki.blocks.render(el, blocks, { allowBlob: true })  -> the live preview, same renderer as the article page

  Safety: contributor text only ever goes into the DOM through textContent / setAttribute of known attributes.
  There is no innerHTML, no style attribute and no event-handler attribute anywhere in this file.
  Nothing animates: every state change is instant.

  State shape (also what is autosaved). Image references use the contract's `image` property so draft.js can
  drop references whose blob is gone:
    { v, submissionId, title, author, intro, result,
      cover: { image: 'c1'|'', alt },
      blocks: [ {uid,type:'heading',text} | {uid,type:'text',text} | {uid,type:'list',ordered,text}
              | {uid,type:'image',image,alt,caption} ],
      files: [ {label,url} ], apps: [ 'Unity' ],
      imgMeta: { <id>: {name,width,height,bytes,type} }, nextImg, savedAt }
*/
(function () {
  'use strict';

  var W = window.Wiki = window.Wiki || {};
  var CFG = window.WIKI_CONFIG || {};
  var DEFAULT_LIMITS = {
    titleMin: 3, titleMax: 100, authorMax: 40, introMax: 1500, resultMax: 1500,
    blocksMax: 40, headingMax: 100, textMax: 3000, listItemsMax: 12, listItemMax: 200, totalTextMax: 20000,
    imagesMax: 9, bodyImagesMax: 8, imageBytesMax: 307200, totalImageBytesMax: 2621440,
    coverMaxSide: 1600, bodyMaxSide: 1400, inputBytesMax: 10485760,
    filesMax: 8, fileLabelMax: 60, fileUrlMax: 300, appsMax: 8, appMax: 40
  };
  var L = Object.assign({}, DEFAULT_LIMITS, CFG.limits || {});
  var LIC = CFG.license || { id: 'CC-BY-SA-4.0', label: 'Creative Commons Attribution-ShareAlike 4.0 (CC BY-SA 4.0)' };
  var ALT_MAX = L.altMax || 150;          // alt / caption caps are not in the contract's limits: local defaults
  var CAP_MAX = L.captionMax || 200;
  var ACCEPT = 'image/jpeg,image/png,image/webp,image/gif';
  var TYPE_LABEL = { heading: 'Heading', text: 'Text', list: 'List', image: 'Image' };
  var UNDO_MS = 10000;
  var SAVE_MS = 1000;
  var COVER_ID = 'c1';

  /* ====================================================================== helpers */

  function $(id) { return document.getElementById(id); }

  function h(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === false || v === null || v === undefined) return;
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else n.setAttribute(k, v === true ? '' : String(v));
      });
    }
    (kids || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return n;
  }

  function str(v) { return typeof v === 'string' ? v : ''; }
  function clip(s, n) { s = str(s); return s.length > n ? s.slice(0, n) : s; }
  function norm(s) { return str(s).replace(/\r\n?/g, '\n'); }
  function oneLine(s) { return str(s).replace(/\s+/g, ' ').trim(); }
  function num(n) { return Number(n).toLocaleString('en-US'); }
  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return Math.round(n / 1024) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    var b = new Uint8Array(16);
    window.crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var s = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20);
  }

  var liveEl = $('live');
  var liveTimer = 0;
  function say(msg) {
    clearTimeout(liveTimer);
    liveEl.textContent = '';
    liveTimer = setTimeout(function () { liveEl.textContent = msg; }, 40);
  }

  function hasFiles(e) {
    var dt = e.dataTransfer;
    return !!dt && Array.prototype.indexOf.call(dt.types || [], 'Files') !== -1;
  }

  /* ====================================================================== elements */

  var form = $('editor-form');
  var writeView = $('write-view');
  var previewView = $('preview-view');
  var blocksEl = $('blocks');
  var modeWrite = $('mode-write');
  var modePreview = $('mode-preview');
  var summaryEl = $('error-summary');
  var undoBar = $('undo-bar');
  var overlay = $('drop-overlay');
  var noticesEl = $('notices');
  var limitsEl = $('limits-status');
  var saveStatus = $('save-status');
  var submitBtn = $('submit-btn');

  /* ====================================================================== state */

  var uidSeq = 0;
  var state = null;
  var blobs = new Map();      // image id -> Blob
  var urls = new Map();       // image id -> object URL
  var nodes = {};             // block uid -> { li, controls, dz, kind, up, down, remove }
  var checks = new Map();     // control element -> { check, err, touched, update }
  var bindings = [];          // static fields: re-synced when the state is replaced
  var mode = 'write';
  var sending = false;
  var dirty = false;
  var draftPending = false;
  var pendingDraft = null;
  var autosaveFailed = false;
  var saveTimer = 0;
  var abortCtl = null;
  var lastSent = null;
  var tsToken = '';
  var tsWidget = null;
  var undoSlot = null;
  var undoTimer = 0;
  var coverDz = null;

  function newBlock(type) {
    var b = { uid: ++uidSeq, type: type };
    if (type === 'heading' || type === 'text') b.text = '';
    else if (type === 'list') { b.ordered = false; b.text = ''; }
    else if (type === 'image') { b.image = ''; b.alt = ''; b.caption = ''; }
    return b;
  }

  function newState() {
    var s = {
      v: 1, submissionId: uuid(), title: '', author: '', intro: '', result: '',
      cover: { image: '', alt: '' }, blocks: [], files: [], apps: [], imgMeta: {}, nextImg: 1, savedAt: 0
    };
    s.blocks.push(newBlock('text'));
    return s;
  }

  function blockByUid(uid) {
    for (var i = 0; i < state.blocks.length; i++) if (state.blocks[i].uid === uid) return state.blocks[i];
    return null;
  }
  function indexOfUid(uid) {
    for (var i = 0; i < state.blocks.length; i++) if (state.blocks[i].uid === uid) return i;
    return -1;
  }

  /* ---------- images in state ---------- */

  function usedImageIds() {
    var ids = [];
    if (state.cover.image) ids.push(state.cover.image);
    state.blocks.forEach(function (b) { if (b.type === 'image' && b.image && ids.indexOf(b.image) < 0) ids.push(b.image); });
    return ids;
  }
  function totalImageBytes() {
    var t = 0;
    usedImageIds().forEach(function (id) { var m = state.imgMeta[id]; if (m) t += m.bytes || 0; });
    return t;
  }
  function imageBlockCount() {
    return state.blocks.filter(function (b) { return b.type === 'image'; }).length;
  }
  function imageUrl(id) {
    if (urls.has(id)) return urls.get(id);
    var blob = blobs.get(id);
    if (!blob) return '';
    var u = URL.createObjectURL(blob);
    urls.set(id, u);
    return u;
  }
  function putImage(id, rec, name) {
    if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); }
    blobs.set(id, rec.blob);
    state.imgMeta[id] = { name: clip(name || 'picture', 120), width: rec.width, height: rec.height, bytes: rec.bytes || rec.blob.size, type: rec.type || rec.blob.type };
  }
  function protectedIds() { return undoSlot ? undoSlot.protect : []; }
  function gcImages() {
    var keep = usedImageIds().concat(protectedIds());
    Array.from(blobs.keys()).forEach(function (id) {
      if (keep.indexOf(id) >= 0) return;
      blobs.delete(id);
      if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); }
      delete state.imgMeta[id];
    });
  }
  function resetImages() {
    urls.forEach(function (u) { URL.revokeObjectURL(u); });
    urls.clear(); blobs.clear();
  }
  function nextBodyId() { return 'i' + (state.nextImg++); }

  /* ---------- text accounting ---------- */

  function listItems(b) {
    return norm(b.text).split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
  }
  function blockHasContent(b) {
    if (b.type === 'image') return !!(b.image || (b.alt && b.alt.trim()) || (b.caption && b.caption.trim()));
    return !!norm(b.text).trim();
  }
  // Same count as the server (scripts/lib/schema.mjs): intro + result + heading/text blocks + list items.
  // Title and image captions are not part of the 20000.
  function totalChars() {
    var n = state.intro.trim().length + state.result.trim().length;
    state.blocks.forEach(function (b) {
      if (b.type === 'heading') n += oneLine(b.text).length;
      else if (b.type === 'text') n += norm(b.text).trim().length;
      else if (b.type === 'list') listItems(b).forEach(function (it) { n += it.length; });
    });
    return n;
  }
  function hasReadableContent() {
    if (state.intro.trim()) return true;
    return state.blocks.some(function (b) { return b.type !== 'image' && blockHasContent(b); });
  }

  /* ====================================================================== autosave */

  function touch() {
    dirty = true;
    refreshDerived();
    if (draftPending) { saveStatus.textContent = 'Autosave is paused until you choose Continue draft or Start over.'; return; }
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, SAVE_MS);
  }

  function snapshot() {
    gcImages();
    var s = JSON.parse(JSON.stringify(state));
    s.savedAt = Date.now();
    return s;
  }
  function blobsForSave() {
    var o = {};
    usedImageIds().forEach(function (id) { if (blobs.has(id)) o[id] = blobs.get(id); });
    return o;
  }

  function saveNow() {
    clearTimeout(saveTimer);
    if (!W.draft || draftPending || sending || !dirty) return Promise.resolve();
    var res;
    try { res = Promise.resolve(W.draft.save(snapshot(), blobsForSave())); } catch (e) { res = Promise.resolve(false); }
    return res.then(function (ok) {
      autosaveFailed = !ok;
      var d = new Date();
      var t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (ok) saveStatus.textContent = 'Draft saved on this device, ' + t + '. Saved in this browser only.';
      else if (typeof W.draft.available === 'function' && !W.draft.available()) saveStatus.textContent = 'Autosave is unavailable in this browser. Do not close this tab.';
      else saveStatus.textContent = 'Some of your draft could not be saved on this device. Do not close this tab.';
    });
  }

  function flushSave() {
    if (!W.draft || draftPending || sending || !dirty) return;
    try { W.draft.save(snapshot(), blobsForSave()); } catch (e) { /* fails soft */ }
  }
  window.addEventListener('pagehide', flushSave);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flushSave(); });
  window.addEventListener('beforeunload', function (e) {
    if (sending || (dirty && autosaveFailed)) { e.preventDefault(); e.returnValue = ''; }
  });

  /* ====================================================================== field helpers */

  function byDocOrder(a, b) {
    if (a === b) return 0;
    return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  }

  function setFieldError(control, rec, msg) {
    if (msg) {
      rec.err.textContent = 'Error: ' + msg;
      rec.err.hidden = false;
      control.setAttribute('aria-invalid', 'true');
    } else {
      rec.err.textContent = '';
      rec.err.hidden = true;
      control.removeAttribute('aria-invalid');
    }
  }

  function runCheck(control, submitting) {
    var rec = checks.get(control);
    if (!rec) return '';
    var msg = rec.check ? rec.check(!!submitting) : '';
    setFieldError(control, rec, msg);
    return msg;
  }

  // Adds an inline error line and (optionally) a character counter to a control, and registers its check.
  function enhance(control, opts) {
    opts = opts || {};
    var host = control.closest('.field, .c-byline-in') || control.parentNode;
    var err = opts.err || h('p', { class: 'field-error', id: control.id + '-err', hidden: true });
    var rec = { check: opts.check, err: err, touched: false, update: null };
    var count = null;
    if (!opts.err) host.appendChild(err);
    if (opts.max || opts.countText) {
      count = h('p', { class: 'counter', id: control.id + '-count', hidden: true });
      host.appendChild(count);
      rec.update = function () {
        if (opts.countText) {
          var t = opts.countText();
          count.textContent = t.text; count.hidden = !t.show; count.classList.toggle('is-full', !!t.full);
          return;
        }
        var n = control.value.length;
        count.hidden = n < opts.max * 0.8;
        count.textContent = num(n) + ' / ' + num(opts.max);
        count.classList.toggle('is-full', n >= opts.max);
      };
      rec.update();
    }
    var desc = [control.getAttribute('aria-describedby'), err.id].filter(Boolean).join(' ');
    control.setAttribute('aria-describedby', desc);
    var evt = control.type === 'checkbox' ? 'change' : 'input';
    control.addEventListener(evt, function () {
      rec.touched = true;
      if (rec.update) rec.update();
      if (control.getAttribute('aria-invalid') === 'true') runCheck(control, false);
    });
    control.addEventListener('blur', function () { if (rec.touched) runCheck(control, false); });
    checks.set(control, rec);
    return rec;
  }

  function unregisterWithin(root) {
    Array.from(checks.keys()).forEach(function (c) { if (root.contains(c)) checks.delete(c); });
  }

  function growSync(control) {
    var g = control.closest('.grow');
    if (g) g.setAttribute('data-value', control.value);
  }

  // A static field bound to a state property.
  function bindField(control, get, set, opts) {
    opts = opts || {};
    function paste() { control.value = get(); growSync(control); }
    control.addEventListener('input', function () {
      var v = control.value;
      if (opts.oneLine && /[\r\n]/.test(v)) { v = v.replace(/[\r\n]+/g, ' '); control.value = v; }
      set(v); growSync(control); touch();
    });
    var rec = enhance(control, opts);
    bindings.push(function () { paste(); if (rec.update) rec.update(); });
    paste(); if (rec.update) rec.update();
    return rec;
  }

  /* ====================================================================== drop zone */

  function buildDropzone(opts) {
    var role = opts.role;
    var input = h('input', { type: 'file', class: 'dz-input', id: opts.inputId, accept: ACCEPT, 'aria-describedby': opts.inputId + '-hint' });
    if (role === 'body') input.multiple = true;
    var hint = h('span', { class: 'dz-hint', id: opts.inputId + '-hint', text: opts.hint });
    var empty = h('label', { class: 'dz-empty', 'for': opts.inputId }, [
      h('span', { class: 'dz-icon', 'aria-hidden': 'true' }),
      h('span', { class: 'dz-title' }, [opts.title + ', or ', h('u', { text: 'choose a file' })]),
      hint,
      h('span', { class: 'dz-dropmsg', text: 'Drop to add' }),
      h('span', { class: 'dz-badmsg', text: 'Only images can be added' })
    ]);
    var img = h('img', { class: 'dz-img', alt: '' });
    var meta = h('span', { class: 'dz-meta' });
    var replace = h('label', { class: 'btn btn-sm dz-replace', 'for': opts.inputId, text: 'Replace image' });
    var remove = h('button', { type: 'button', class: 'btn btn-sm dz-remove', text: 'Remove image' });
    var ready = h('div', { class: 'dz-ready' }, [img, h('div', { class: 'dz-bar' }, [meta, h('div', { class: 'dz-actions' }, [replace, remove])])]);
    var root = h('div', { class: 'dz', 'data-role': role, 'data-state': 'empty' }, [input, empty, ready]);
    var err = h('p', { class: 'field-error dz-error', id: opts.inputId + '-err', hidden: true });
    var wrap = h('div', { class: 'dz-wrap' }, [root, err]);

    img.addEventListener('error', function () { img.classList.add('is-broken'); });

    var api = {
      wrap: wrap, root: root, input: input, err: err,
      state: 'empty',
      setState: function (st, o) {
        api.state = st;
        root.setAttribute('data-state', st);
        if (st === 'empty') { img.removeAttribute('src'); meta.textContent = ''; }
        if (o && o.src) { img.classList.remove('is-broken'); img.setAttribute('src', o.src); }
        if (o && typeof o.text === 'string') meta.textContent = o.text;
        api.refreshLabel();
      },
      refreshLabel: function () {
        input.setAttribute('aria-label', (api.state === 'ready' ? 'Replace ' : 'Choose ') + opts.noun());
        remove.setAttribute('aria-label', 'Remove ' + opts.noun());
        replace.setAttribute('aria-label', 'Replace ' + opts.noun());
      },
      showError: function (msg) {
        err.textContent = 'Error: ' + msg; err.hidden = false;
      },
      clearError: function () { err.textContent = ''; err.hidden = true; input.removeAttribute('aria-invalid'); }
    };

    input.addEventListener('change', function () {
      var files = Array.prototype.slice.call(input.files || []);
      input.value = '';
      if (files.length) opts.onFiles(files);
    });
    remove.addEventListener('click', function () { opts.onRemove(); });

    var depth = 0;
    function mark(e) {
      var items = e.dataTransfer && e.dataTransfer.items;
      var bad = !!(items && items.length && Array.prototype.every.call(items, function (it) { return it.kind === 'file' && it.type && !/^image\//.test(it.type); }));
      root.classList.toggle('is-bad', bad);
      root.classList.toggle('is-over', !bad);
    }
    root.addEventListener('dragenter', function (e) { if (!hasFiles(e)) return; e.preventDefault(); depth++; mark(e); });
    root.addEventListener('dragover', function (e) { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    root.addEventListener('dragleave', function (e) {
      if (!hasFiles(e)) return;
      depth--;
      if (depth <= 0) { depth = 0; root.classList.remove('is-over', 'is-bad'); }
    });
    root.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault(); e.stopPropagation();
      depth = 0; root.classList.remove('is-over', 'is-bad');
      var files = Array.prototype.slice.call(e.dataTransfer.files || []);
      if (files.length) opts.onFiles(files);
    });
    return api;
  }

  /* ====================================================================== image intake */

  function processFile(file, role) {
    if (!W.images || typeof W.images.process !== 'function') {
      return Promise.reject({ code: 'decode', message: 'The picture tools did not load. Please reload the page.' });
    }
    try { return Promise.resolve(W.images.process(file, role)); } catch (e) { return Promise.reject(e); }
  }
  function describeError(file, err) {
    var m = err && typeof err.message === 'string' && err.message ? err.message : 'This file could not be used.';
    return (file && file.name ? file.name : 'This file') + ': ' + m;
  }
  function checkTotal(add, replacingId) {
    var current = totalImageBytes();
    if (replacingId && state.imgMeta[replacingId]) current -= state.imgMeta[replacingId].bytes || 0;
    if (current + add > L.totalImageBytesMax) {
      return 'Adding this picture would take all pictures over ' + fmtBytes(L.totalImageBytesMax) + ' in total. Remove or replace another picture first.';
    }
    return '';
  }
  function imageMetaText(id) {
    var m = state.imgMeta[id];
    return m ? m.name + ' · ' + m.width + ' × ' + m.height + ' · ' + fmtBytes(m.bytes) : '';
  }

  // `heading` overrides the default "could not be added" line (used for notes that are not failures).
  function showNotices(list, heading) {
    noticesEl.textContent = '';
    if (!list.length) { noticesEl.hidden = true; return; }
    var ul = h('ul');
    list.forEach(function (m) { ul.appendChild(h('li', { text: m })); });
    var dismiss = h('button', { type: 'button', class: 'btn btn-sm', text: 'Dismiss' });
    dismiss.addEventListener('click', function () { showNotices([]); });
    noticesEl.appendChild(h('p', { text: heading || (list.length === 1 ? 'One picture could not be added.' : list.length + ' pictures could not be added.') }));
    noticesEl.appendChild(ul);
    noticesEl.appendChild(dismiss);
    noticesEl.hidden = false;
  }

  /* ---------- cover ---------- */

  function showCoverState() {
    var id = state.cover.image;
    if (id && blobs.has(id)) coverDz.setState('ready', { src: imageUrl(id), text: imageMetaText(id) });
    else coverDz.setState('empty');
  }

  function handleCoverFiles(files) {
    var file = files[0];
    var note = files.length > 1 ? 'Only one cover image. We used the first file.' : '';
    var prev = state.cover.image;
    var original = URL.createObjectURL(file);
    coverDz.clearError();
    coverDz.setState('busy', { src: original, text: 'Preparing ' + (file.name || 'picture') + ' …' });
    say('Preparing the cover image.');
    processFile(file, 'cover').then(function (rec) {
      var bad = checkTotal(rec.bytes || rec.blob.size, prev);
      if (bad) throw { message: bad };
      putImage(COVER_ID, rec, file.name);
      state.cover.image = COVER_ID;
      showCoverState();
      var rc = checks.get(coverDz.input); if (rc) setFieldError(coverDz.input, rc, '');
      say('Cover image ready.' + (note ? ' ' + note : ''));
      if (note) showNotices([note], 'Please note.');
      touch();
    }).catch(function (err) {
      showCoverState();
      var m = describeError(file, err);
      coverDz.showError(m);
      say(m);
    }).then(function () { URL.revokeObjectURL(original); });
  }

  function removeCover() {
    var id = state.cover.image;
    if (!id) return;
    state.cover.image = '';
    showCoverState();
    touch();
    offerUndo('Cover image removed.', function () {
      state.cover.image = id; showCoverState(); touch(); coverDz.input.focus();
    }, [id]);
    coverDz.input.focus();
  }

  /* ---------- body images ---------- */

  async function handleBodyFiles(files, opts) {
    opts = opts || {};
    var failures = [];
    var added = 0;
    var total = files.length;
    var insertAt = opts.uid !== undefined ? indexOfUid(opts.uid) + 1 : (opts.index !== undefined ? opts.index : state.blocks.length);
    showNotices([]);
    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      var b = null;
      var created = false;
      if (opts.uid !== undefined && i === 0) {
        b = blockByUid(opts.uid);
        if (!b) continue;
      } else {
        if (state.blocks.length >= L.blocksMax) { failures.push((file.name || 'File') + ': the article already has ' + L.blocksMax + ' blocks.'); continue; }
        if (imageBlockCount() >= L.bodyImagesMax) { failures.push((file.name || 'File') + ': the content can hold up to ' + L.bodyImagesMax + ' pictures.'); continue; }
        b = newBlock('image');
        state.blocks.splice(insertAt, 0, b);
        var recNode = buildBlock(b);
        nodes[b.uid] = recNode;
        blocksEl.insertBefore(recNode.li, blocksEl.children[insertAt] || null);
        insertAt++;
        created = true;
        refreshBlocks();
      }
      var rec = nodes[b.uid];
      var original = URL.createObjectURL(file);
      rec.dz.clearError();
      rec.dz.setState('busy', { src: original, text: 'Preparing ' + (total > 1 ? (i + 1) + ' of ' + total + ': ' : '') + (file.name || 'picture') + ' …' });
      say('Preparing picture ' + (i + 1) + ' of ' + total + '.');
      try {
        var out = await processFile(file, 'body');
        if (!blockByUid(b.uid)) { URL.revokeObjectURL(original); continue; }   // removed while processing
        var id = b.image || nextBodyId();
        var bad = checkTotal(out.bytes || out.blob.size, b.image || '');
        if (bad) throw { message: bad };
        putImage(id, out, file.name);
        b.image = id;
        rec.dz.setState('ready', { src: imageUrl(id), text: imageMetaText(id) });
        var rc = checks.get(rec.dz.input); if (rc) setFieldError(rec.dz.input, rc, '');
        added++;
        touch();
      } catch (err) {
        var msg = describeError(file, err);
        failures.push(msg);
        if (blockByUid(b.uid)) {
          if (created) removeBlockSilently(b.uid);
          else {
            if (b.image && blobs.has(b.image)) rec.dz.setState('ready', { src: imageUrl(b.image), text: imageMetaText(b.image) });
            else rec.dz.setState('empty');
            rec.dz.showError(msg);
          }
        }
      }
      URL.revokeObjectURL(original);
    }
    refreshBlocks();
    refreshDerived();
    if (failures.length) showNotices(failures);
    if (added || failures.length) {
      say((added ? added + (added === 1 ? ' picture added.' : ' pictures added.') : '') + (failures.length ? ' ' + failures.length + ' could not be added. See the list under the content.' : ''));
    }
  }

  function removeBlockImage(uid) {
    var b = blockByUid(uid);
    if (!b || !b.image) return;
    var id = b.image;
    b.image = '';
    var rec = nodes[uid];
    rec.dz.setState('empty');
    touch();
    offerUndo('Image removed.', function () {
      var again = blockByUid(uid);
      if (!again) return;
      again.image = id;
      nodes[uid].dz.setState('ready', { src: imageUrl(id), text: imageMetaText(id) });
      touch(); nodes[uid].dz.input.focus();
    }, [id]);
    rec.dz.input.focus();
  }

  /* ====================================================================== content blocks */

  function blockLabelNumber(uid) { return indexOfUid(uid) + 1; }

  function buildBlock(b) {
    var uid = b.uid;
    var pre = 'b' + uid;
    var li = h('li', { class: 'blk', 'data-uid': uid, 'data-type': b.type });
    var rec = { li: li, controls: [], dz: null };

    rec.grip = h('span', { class: 'blk-grip', 'aria-hidden': 'true' });
    rec.kind = h('span', { class: 'blk-kind' });
    rec.up = h('button', { type: 'button', class: 'btn btn-sm', 'data-act': 'up', text: 'Move up' });
    rec.down = h('button', { type: 'button', class: 'btn btn-sm', 'data-act': 'down', text: 'Move down' });
    rec.remove = h('button', { type: 'button', class: 'btn btn-sm', 'data-act': 'remove', text: 'Remove' });
    var bar = h('div', { class: 'blk-bar' }, [rec.grip, rec.kind, h('div', { class: 'blk-actions' }, [rec.up, rec.down, rec.remove])]);
    var body = h('div', { class: 'blk-body' });

    function labelled(id, text, optional, control, grow) {
      var lab = h('label', { class: 'lbl', 'for': id }, [text, optional ? h('span', { class: 'opt', text: ' (optional)' }) : null]);
      var f = h('div', { class: 'field' }, [lab, grow ? h('div', { class: 'grow' }, [control]) : control]);
      body.appendChild(f);
      rec.controls.push(control);
      return f;
    }

    if (b.type === 'heading') {
      var hi = h('input', { type: 'text', id: pre + '-t', class: 'in in-heading', maxlength: L.headingMax, placeholder: 'e.g. Step 1: Prepare the mesh' });
      hi.value = b.text;
      labelled(pre + '-t', 'Heading', false, hi, false);
      hi.addEventListener('input', function () { var v = hi.value.replace(/[\r\n]+/g, ' '); if (v !== hi.value) hi.value = v; b.text = v; touch(); });
      enhance(hi, { max: L.headingMax });
    } else if (b.type === 'text') {
      var ta = h('textarea', { id: pre + '-t', class: 'in', rows: 4, maxlength: L.textMax, placeholder: 'Start writing. Leave a blank line between paragraphs.' });
      ta.value = b.text;
      labelled(pre + '-t', 'Text', false, ta, true);
      growSync(ta);
      ta.addEventListener('input', function () { b.text = ta.value; growSync(ta); touch(); });
      enhance(ta, { max: L.textMax });
    } else if (b.type === 'list') {
      var la = h('textarea', { id: pre + '-t', class: 'in', rows: 4, maxlength: L.listItemsMax * (L.listItemMax + 1), placeholder: 'One item per line' });
      la.value = b.text;
      labelled(pre + '-t', 'List items (one per line)', false, la, true);
      growSync(la);
      var ord = h('input', { type: 'checkbox', id: pre + '-o', class: 'chk' });
      ord.checked = !!b.ordered;
      body.appendChild(h('div', { class: 'blk-opt' }, [ord, h('label', { 'for': pre + '-o', text: 'Numbered list (1, 2, 3) instead of bullets' })]));
      rec.controls.push(ord);
      ord.addEventListener('change', function () { b.ordered = ord.checked; touch(); });
      la.addEventListener('input', function () { b.text = la.value; growSync(la); touch(); });
      enhance(la, {
        countText: function () {
          var n = listItems(b).length;
          return { text: n + ' of ' + L.listItemsMax + ' items', show: n >= L.listItemsMax * 0.6, full: n >= L.listItemsMax };
        },
        check: function () {
          var items = listItems(b);
          if (items.length > L.listItemsMax) return 'This list has ' + items.length + ' items. The most is ' + L.listItemsMax + '.';
          for (var i = 0; i < items.length; i++) {
            if (items[i].length > L.listItemMax) return 'Item ' + (i + 1) + ' is ' + items[i].length + ' characters. The most is ' + L.listItemMax + '.';
          }
          return '';
        }
      });
    } else if (b.type === 'image') {
      rec.dz = buildDropzone({
        role: 'body', inputId: pre + '-file',
        title: 'Drag pictures here', hint: 'JPG, PNG, WebP or GIF, up to ' + fmtBytes(L.inputBytesMax).replace('.0', '') + '. Large pictures are shrunk and location data is removed in your browser.',
        noun: function () { return 'image for block ' + blockLabelNumber(uid); },
        onFiles: function (files) { handleBodyFiles(files, { uid: uid }); },
        onRemove: function () { removeBlockImage(uid); }
      });
      body.appendChild(rec.dz.wrap);
      rec.controls.push(rec.dz.input);
      if (b.image && blobs.has(b.image)) rec.dz.setState('ready', { src: imageUrl(b.image), text: imageMetaText(b.image) });
      enhance(rec.dz.input, {
        err: rec.dz.err,
        check: function (submitting) { return submitting && !b.image ? 'Image block ' + blockLabelNumber(uid) + ' has no picture. Add one, or remove the block.' : ''; }
      });
      var al = h('input', { type: 'text', id: pre + '-alt', class: 'in', maxlength: ALT_MAX, placeholder: 'e.g. Grass blades lit from the left' });
      al.value = b.alt;
      labelled(pre + '-alt', "Describe this image for people who can't see it", true, al, false);
      al.addEventListener('input', function () { b.alt = al.value; touch(); });
      enhance(al, { max: ALT_MAX });
      var cp = h('input', { type: 'text', id: pre + '-cap', class: 'in', maxlength: CAP_MAX, placeholder: 'e.g. Before and after the normal fix' });
      cp.value = b.caption;
      labelled(pre + '-cap', 'Caption shown under the image', true, cp, false);
      cp.addEventListener('input', function () { b.caption = cp.value; touch(); });
      enhance(cp, { max: CAP_MAX });
    }

    li.appendChild(bar);
    li.appendChild(body);
    return rec;
  }

  function refreshBlocks() {
    var n = state.blocks.length;
    state.blocks.forEach(function (b, i) {
      var rec = nodes[b.uid];
      if (!rec) return;
      var label = TYPE_LABEL[b.type];
      rec.kind.textContent = (i + 1) + '. ' + label;
      rec.li.setAttribute('aria-label', 'Block ' + (i + 1) + ' of ' + n + ', ' + label);
      rec.up.setAttribute('aria-label', 'Move block ' + (i + 1) + ' up');
      rec.down.setAttribute('aria-label', 'Move block ' + (i + 1) + ' down');
      rec.remove.setAttribute('aria-label', 'Remove block ' + (i + 1));
      rec.up.setAttribute('aria-disabled', i === 0 ? 'true' : 'false');
      rec.down.setAttribute('aria-disabled', i === n - 1 ? 'true' : 'false');
      if (rec.dz) rec.dz.refreshLabel();
    });
  }

  function focusBlock(uid) {
    var rec = nodes[uid];
    if (!rec) return;
    var c = rec.controls[0];
    if (c) c.focus();
    else rec.remove.focus();
  }

  function addBlock(type, index) {
    if (state.blocks.length >= L.blocksMax) { say('The article can have up to ' + L.blocksMax + ' blocks.'); showNotices(['The article can have up to ' + L.blocksMax + ' blocks. Remove one to add another.']); return null; }
    if (type === 'image' && imageBlockCount() >= L.bodyImagesMax) { say('You can add up to ' + L.bodyImagesMax + ' pictures to the content.'); showNotices(['You can add up to ' + L.bodyImagesMax + ' pictures to the content. Remove one to add another.']); return null; }
    var b = newBlock(type);
    if (index === undefined) index = state.blocks.length;
    state.blocks.splice(index, 0, b);
    var rec = buildBlock(b);
    nodes[b.uid] = rec;
    blocksEl.insertBefore(rec.li, blocksEl.children[index] || null);
    refreshBlocks();
    touch();
    focusBlock(b.uid);
    say(TYPE_LABEL[type] + ' block added at position ' + (index + 1) + ' of ' + state.blocks.length + '.');
    return b;
  }

  function moveBlock(uid, delta) {
    var i = indexOfUid(uid);
    var j = i + delta;
    if (i < 0) return;
    if (j < 0 || j >= state.blocks.length) { say(j < 0 ? 'Already the first block.' : 'Already the last block.'); return; }
    var b = state.blocks.splice(i, 1)[0];
    state.blocks.splice(j, 0, b);
    var li = nodes[uid].li;
    var others = Array.from(blocksEl.children).filter(function (k) { return k !== li; });
    blocksEl.insertBefore(li, others[j] || null);
    refreshBlocks();
    touch();
    say('Block moved to position ' + (j + 1) + ' of ' + state.blocks.length + '.');
  }

  function removeBlockSilently(uid) {
    var i = indexOfUid(uid);
    if (i < 0) return null;
    var b = state.blocks.splice(i, 1)[0];
    var rec = nodes[uid];
    if (rec) { unregisterWithin(rec.li); rec.li.remove(); delete nodes[uid]; }
    refreshBlocks();
    refreshDerived();
    return { block: b, index: i };
  }

  function removeBlock(uid) {
    var had = blockByUid(uid);
    if (!had) return;
    var content = blockHasContent(had);
    var snap = removeBlockSilently(uid);
    touch();
    var next = state.blocks[snap.index] || state.blocks[snap.index - 1];
    if (next) focusBlock(next.uid); else $('addrow').querySelector('button').focus();
    if (content) {
      offerUndo('Block ' + (snap.index + 1) + ' (' + TYPE_LABEL[snap.block.type].toLowerCase() + ') removed.', function () {
        var idx = Math.min(snap.index, state.blocks.length);
        state.blocks.splice(idx, 0, snap.block);
        var rec = buildBlock(snap.block);
        nodes[snap.block.uid] = rec;
        blocksEl.insertBefore(rec.li, blocksEl.children[idx] || null);
        refreshBlocks(); touch(); focusBlock(snap.block.uid);
        say('Block restored at position ' + (idx + 1) + '.');
      }, snap.block.image ? [snap.block.image] : []);
    } else {
      say('Block removed.');
    }
  }

  /* ---------- undo bar (a static bar for 10 seconds, no animation) ---------- */

  function offerUndo(message, fn, protect) {
    expireUndo();
    undoSlot = { fn: fn, protect: protect || [] };
    $('undo-text').textContent = message;
    undoBar.hidden = false;
    clearTimeout(undoTimer);
    undoTimer = setTimeout(expireUndo, UNDO_MS);
    say(message + ' Undo is available for 10 seconds.');
  }
  function expireUndo() {
    clearTimeout(undoTimer);
    undoBar.hidden = true;
    var had = !!undoSlot;
    undoSlot = null;
    if (had) gcImages();
  }
  $('undo-btn').addEventListener('click', function () {
    if (!undoSlot) return;
    var fn = undoSlot.fn;
    clearTimeout(undoTimer);
    undoBar.hidden = true;
    fn();
    undoSlot = null;
    gcImages();
  });

  /* ---------- block list events ---------- */

  blocksEl.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('button[data-act]') : null;
    if (!btn) return;
    var li = btn.closest('li.blk');
    if (!li) return;
    var uid = Number(li.getAttribute('data-uid'));
    var act = btn.getAttribute('data-act');
    if (act === 'remove') { removeBlock(uid); return; }
    if (btn.getAttribute('aria-disabled') === 'true') { say(act === 'up' ? 'Already the first block.' : 'Already the last block.'); return; }
    moveBlock(uid, act === 'up' ? -1 : 1);
    btn.focus();
  });

  // Pointer-drag reorder on the grip. Buttons stay the accessible way (WCAG 2.5.7).
  blocksEl.addEventListener('pointerdown', function (e) {
    var grip = e.target.closest ? e.target.closest('.blk-grip') : null;
    if (!grip || (e.button !== undefined && e.button !== 0)) return;
    var li = grip.closest('li.blk');
    if (!li) return;
    e.preventDefault();
    li.classList.add('is-dragging');
    function onMove(ev) {
      if (ev.clientY < 70) window.scrollBy(0, -18);
      else if (ev.clientY > window.innerHeight - 70) window.scrollBy(0, 18);
      var others = Array.from(blocksEl.children).filter(function (k) { return k !== li; });
      var p = others.filter(function (k) { var r = k.getBoundingClientRect(); return ev.clientY > r.top + r.height / 2; }).length;
      var before = others[p] || null;
      if (li.nextSibling !== before) blocksEl.insertBefore(li, before);
    }
    function end() {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', end);
      document.removeEventListener('pointercancel', end);
      li.classList.remove('is-dragging');
      var order = Array.from(blocksEl.children).map(function (k) { return Number(k.getAttribute('data-uid')); });
      var before = state.blocks.map(function (b) { return b.uid; }).join(',');
      if (order.join(',') !== before) {
        state.blocks = order.map(blockByUid).filter(Boolean);
        refreshBlocks(); touch();
        say('Block moved to position ' + (order.indexOf(Number(li.getAttribute('data-uid'))) + 1) + ' of ' + order.length + '.');
      }
    }
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
  });

  $('addrow').addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('button[data-add]') : null;
    if (!btn) return;
    if (btn.getAttribute('aria-disabled') === 'true') {
      say(btn.getAttribute('data-add') === 'image' && imageBlockCount() >= L.bodyImagesMax ? 'You can add up to ' + L.bodyImagesMax + ' pictures to the content.' : 'The article can have up to ' + L.blocksMax + ' blocks.');
      return;
    }
    addBlock(btn.getAttribute('data-add'));
  });

  /* ====================================================================== files and apps (sidebar) */

  function validHttps(url) {
    try {
      var u = new URL(url);
      return u.protocol === 'https:' && !u.username && !u.password && url.length <= L.fileUrlMax;
    } catch (e) { return false; }
  }

  var filesList = $('files-list');
  var appsList = $('apps-list');

  function renderFiles(focusIndex) {
    unregisterWithin(filesList);
    filesList.textContent = '';
    state.files.forEach(function (f, i) {
      var n = i + 1;
      var li = h('li', { class: 'row' });
      var lid = 'file' + n + '-l';
      var uid2 = 'file' + n + '-u';
      var lab = h('input', { type: 'text', id: lid, class: 'in', maxlength: L.fileLabelMax, placeholder: 'e.g. Example project' });
      var url = h('input', { type: 'url', id: uid2, class: 'in', maxlength: L.fileUrlMax, placeholder: 'https://', inputmode: 'url', autocapitalize: 'off', spellcheck: 'false' });
      lab.value = f.label; url.value = f.url;
      var rm = h('button', { type: 'button', class: 'btn btn-sm', 'aria-label': 'Remove link ' + n, text: 'Remove' });
      li.appendChild(h('div', { class: 'row-fields' }, [
        h('div', { class: 'field' }, [h('label', { class: 'lbl', 'for': lid, text: 'Link ' + n + ' label' }), lab]),
        h('div', { class: 'field' }, [h('label', { class: 'lbl', 'for': uid2, text: 'Link ' + n + ' address (https://)' }), url])
      ]));
      li.appendChild(rm);
      filesList.appendChild(li);
      lab.addEventListener('input', function () { f.label = lab.value; touch(); });
      url.addEventListener('input', function () { f.url = url.value.trim(); touch(); });
      enhance(lab, {
        max: L.fileLabelMax,
        check: function () { return (f.url.trim() || f.label.trim()) && !f.label.trim() ? 'Add a label for link ' + n + '.' : ''; }
      });
      enhance(url, {
        check: function () {
          if (!f.url.trim() && !f.label.trim()) return '';
          if (!f.url.trim()) return 'Add the address for link ' + n + ' (it must start with https://).';
          return validHttps(f.url.trim()) ? '' : 'Link ' + n + ' must be a valid address starting with https://.';
        }
      });
      rm.addEventListener('click', function () {
        state.files.splice(i, 1);
        renderFiles();
        touch();
        say('Link removed.');
        var next = filesList.querySelector('.row:nth-child(' + Math.min(i + 1, state.files.length) + ') input');
        if (next) next.focus(); else $('add-file').focus();
      });
    });
    if (focusIndex !== undefined) { var t = $('file' + (focusIndex + 1) + '-l'); if (t) t.focus(); }
    refreshDerived();
  }

  function renderApps(focusIndex) {
    unregisterWithin(appsList);
    appsList.textContent = '';
    state.apps.forEach(function (a, i) {
      var n = i + 1;
      var id = 'app' + n;
      var li = h('li', { class: 'row' });
      var inp = h('input', { type: 'text', id: id, class: 'in', maxlength: L.appMax, placeholder: 'e.g. Blender' });
      inp.value = a;
      var rm = h('button', { type: 'button', class: 'btn btn-sm', 'aria-label': 'Remove app ' + n, text: 'Remove' });
      li.appendChild(h('div', { class: 'row-fields' }, [h('div', { class: 'field' }, [h('label', { class: 'lbl', 'for': id, text: 'App ' + n }), inp])]));
      li.appendChild(rm);
      appsList.appendChild(li);
      inp.addEventListener('input', function () { state.apps[i] = inp.value; touch(); });
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); if (inp.value.trim()) addApp(); }
      });
      enhance(inp, { max: L.appMax });
      rm.addEventListener('click', function () {
        state.apps.splice(i, 1);
        renderApps();
        touch();
        say('App removed.');
        var next = appsList.querySelector('.row:nth-child(' + Math.min(i + 1, state.apps.length) + ') input');
        if (next) next.focus(); else $('add-app').focus();
      });
    });
    if (focusIndex !== undefined) { var t = $('app' + (focusIndex + 1)); if (t) t.focus(); }
    refreshDerived();
  }

  function addFile() {
    var btn = $('add-file');
    if (btn.getAttribute('aria-disabled') === 'true') { say('You can add up to ' + L.filesMax + ' links.'); return; }
    state.files.push({ label: '', url: '' });
    renderFiles(state.files.length - 1);
    touch();
  }
  function addApp() {
    var btn = $('add-app');
    if (btn.getAttribute('aria-disabled') === 'true') { say('You can add up to ' + L.appsMax + ' apps.'); return; }
    state.apps.push('');
    renderApps(state.apps.length - 1);
    touch();
  }
  $('add-file').addEventListener('click', addFile);
  $('add-app').addEventListener('click', addApp);

  /* ====================================================================== derived UI */

  function initial(name) {
    var c = oneLine(name).charAt(0);
    return (c || 'A').toUpperCase();
  }

  function setDisabled(btn, off) { btn.setAttribute('aria-disabled', off ? 'true' : 'false'); }

  function refreshDerived() {
    $('w-avatar').textContent = initial(state.author);

    var toc = $('w-toc');
    toc.textContent = '';
    var heads = W.blocks && W.blocks.headings ? W.blocks.headings(state.blocks.map(function (b) { return b.type === 'heading' ? { type: 'heading', text: b.text } : null; })) : [];
    if (!heads.length) toc.appendChild(h('li', { class: 'sb-empty', text: 'No headings yet. Add a Heading block and it appears here.' }));
    heads.forEach(function (t) { toc.appendChild(h('li', { text: t })); });

    var chars = totalChars();
    var bytes = totalImageBytes();
    var parts = [
      'Pictures: ' + usedImageIds().length + ' of ' + L.imagesMax + ' (' + fmtBytes(bytes) + ' of ' + fmtBytes(L.totalImageBytesMax) + ')',
      'Text: ' + num(chars) + ' of ' + num(L.totalTextMax) + ' characters' + (chars > L.totalTextMax ? ' (too long)' : ''),
      'Blocks: ' + state.blocks.length + ' of ' + L.blocksMax
    ];
    limitsEl.textContent = parts.join('. ') + '.';

    var addBtns = $('addrow').querySelectorAll('button[data-add]');
    Array.prototype.forEach.call(addBtns, function (btn) {
      var off = state.blocks.length >= L.blocksMax || (btn.getAttribute('data-add') === 'image' && imageBlockCount() >= L.bodyImagesMax);
      setDisabled(btn, off);
    });
    setDisabled($('add-file'), state.files.length >= L.filesMax);
    setDisabled($('add-app'), state.apps.length >= L.appsMax);
  }

  /* ====================================================================== (re)building the UI from state */

  function applyState() {
    Object.keys(nodes).forEach(function (uid) { delete nodes[uid]; });
    unregisterWithin(blocksEl);
    blocksEl.textContent = '';
    state.blocks.forEach(function (b) {
      var rec = buildBlock(b);
      nodes[b.uid] = rec;
      blocksEl.appendChild(rec.li);
    });
    bindings.forEach(function (fn) { fn(); });
    showCoverState();
    coverDz.clearError();
    renderFiles();
    renderApps();
    refreshBlocks();
    refreshDerived();
    showNotices([]);
  }

  function sanitize(src) {
    if (!src || typeof src !== 'object' || src.v !== 1) return null;
    var s = newState();
    s.blocks = [];
    s.submissionId = /^[0-9a-f-]{36}$/i.test(str(src.submissionId)) ? src.submissionId : uuid();
    s.title = clip(oneLine(src.title), L.titleMax);
    s.author = clip(oneLine(src.author), L.authorMax);
    s.intro = clip(norm(src.intro), L.introMax);
    s.result = clip(norm(src.result), L.resultMax);
    s.nextImg = Math.max(1, Math.min(9999, Number(src.nextImg) || 1));
    var meta = {};
    var im = src.imgMeta && typeof src.imgMeta === 'object' ? src.imgMeta : {};
    Object.keys(im).forEach(function (id) {
      var m = im[id];
      if (m && Number.isInteger(m.width) && Number.isInteger(m.height) && m.width > 0 && m.height > 0) {
        meta[id] = { name: clip(str(m.name) || 'picture', 120), width: m.width, height: m.height, bytes: Number(m.bytes) || 0, type: str(m.type) };
      }
    });
    function okImage(id) { return typeof id === 'string' && id && has(meta, id) && blobs.has(id); }
    s.imgMeta = meta;
    var cv = src.cover && typeof src.cover === 'object' ? src.cover : {};
    s.cover = { image: okImage(cv.image) ? cv.image : '', alt: clip(str(cv.alt), ALT_MAX) };
    (Array.isArray(src.blocks) ? src.blocks : []).slice(0, L.blocksMax).forEach(function (x) {
      if (!x || typeof x !== 'object') return;
      var b;
      if (x.type === 'heading') { b = newBlock('heading'); b.text = clip(oneLine(x.text), L.headingMax); }
      else if (x.type === 'text') { b = newBlock('text'); b.text = clip(norm(x.text), L.textMax); }
      else if (x.type === 'list') { b = newBlock('list'); b.ordered = x.ordered === true; b.text = clip(norm(x.text), L.listItemsMax * (L.listItemMax + 1)); }
      else if (x.type === 'image') {
        if (imageBlockCountOf(s.blocks) >= L.bodyImagesMax) return;
        b = newBlock('image');
        b.image = okImage(x.image) ? x.image : '';
        b.alt = clip(str(x.alt), ALT_MAX); b.caption = clip(str(x.caption), CAP_MAX);
      } else return;
      s.blocks.push(b);
    });
    s.files = (Array.isArray(src.files) ? src.files : []).slice(0, L.filesMax).map(function (f) {
      return { label: clip(str(f && f.label), L.fileLabelMax), url: clip(str(f && f.url), L.fileUrlMax) };
    });
    s.apps = (Array.isArray(src.apps) ? src.apps : []).slice(0, L.appsMax).map(function (a) { return clip(str(a), L.appMax); });
    if (!s.blocks.length) s.blocks.push(newBlock('text'));
    return s;
  }
  function imageBlockCountOf(list) { return list.filter(function (b) { return b.type === 'image'; }).length; }

  function hasContent(st) {
    if (!st || typeof st !== 'object') return false;
    if (str(st.title).trim() || str(st.author).trim() || str(st.intro).trim() || str(st.result).trim()) return true;
    if (st.cover && st.cover.image) return true;
    if ((st.files || []).some(function (f) { return f && (str(f.label).trim() || str(f.url).trim()); })) return true;
    if ((st.apps || []).some(function (a) { return str(a).trim(); })) return true;
    return (st.blocks || []).some(function (b) { return b && (str(b.text).trim() || b.image); });
  }

  function loadState(src, blobsById) {
    resetImages();
    if (blobsById) {
      var entries = blobsById instanceof Map ? Array.from(blobsById.entries()) : Object.keys(blobsById).map(function (k) { return [k, blobsById[k]]; });
      entries.forEach(function (kv) { if (kv[1] instanceof Blob) blobs.set(kv[0], kv[1]); });
    }
    var s = sanitize(src);
    if (!s) { state = newState(); resetImages(); applyState(); return false; }
    state = s;
    gcImages();
    applyState();
    return true;
  }

  function resetAll() {
    resetImages();
    state = newState();
    expireUndo();
    $('f-consent').checked = false;
    $('f-website').value = '';
    var c = checks.get($('f-consent')); if (c) setFieldError($('f-consent'), c, '');
    summaryEl.hidden = true;
    $('send-error').hidden = true;
    $('send-progress').hidden = true;
    dirty = false;
    autosaveFailed = false;
    applyState();
    saveStatus.textContent = 'Nothing saved yet.';
    if (W.draft) { try { W.draft.clear(); } catch (e) { /* ignore */ } }
  }

  /* ====================================================================== restore prompt */

  function offerRestore() {
    if (!W.draft || typeof W.draft.load !== 'function') return;
    var p;
    try { p = Promise.resolve(W.draft.load()); } catch (e) { return; }
    p.then(function (d) {
      if (!d || !d.state || !hasContent(d.state)) return;
      pendingDraft = d;
      draftPending = true;
      var when = d.savedAt ? new Date(d.savedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'earlier';
      $('restore-text').textContent = 'You have an unfinished draft from ' + when + '. It is saved in this browser only.' +
        (d.missing && d.missing.length ? ' ' + d.missing.length + (d.missing.length === 1 ? ' picture' : ' pictures') + ' could not be restored.' : '');
      $('restore-bar').hidden = false;
      saveStatus.textContent = 'A saved draft is waiting. Autosave is paused until you choose.';
    }).catch(function () { /* fails soft */ });
  }

  $('restore-yes').addEventListener('click', function () {
    if (!pendingDraft) return;
    var d = pendingDraft;
    pendingDraft = null;
    draftPending = false;
    $('restore-bar').hidden = true;
    loadState(d.state, d.blobsById);
    saveStatus.textContent = 'Draft restored.';
    say('Draft restored.');
    dirty = true;
    saveNow();
    $('page-title').focus();
  });
  $('restore-no').addEventListener('click', function () {
    pendingDraft = null;
    draftPending = false;
    $('restore-bar').hidden = true;
    if (W.draft) { try { W.draft.clear(); } catch (e) { /* ignore */ } }
    saveStatus.textContent = 'Nothing saved yet.';
    if (dirty) saveNow();   // text typed while the prompt was open belongs to the new draft
    say('Draft discarded.');
    $('page-title').focus();
  });

  /* ====================================================================== write / preview */

  function showMode(next, silent) {
    mode = next;
    var pv = next === 'preview';
    if (pv) buildPreview();
    writeView.hidden = pv;
    previewView.hidden = !pv;
    modeWrite.setAttribute('aria-pressed', pv ? 'false' : 'true');
    modePreview.setAttribute('aria-pressed', pv ? 'true' : 'false');
    modeWrite.classList.toggle('is-on', !pv);
    modePreview.classList.toggle('is-on', pv);
    overlay.hidden = true;
    if (!silent) {
      say(pv ? 'Showing the preview. This is how your article will look if it is approved.' : 'Showing the editor.');
      (pv ? $('preview-ribbon') : writeView).scrollIntoView();
    }
  }
  modeWrite.addEventListener('click', function () { if (mode !== 'write') showMode('write'); });
  modePreview.addEventListener('click', function () { if (mode !== 'preview') showMode('preview'); });

  function previewBlocks() {
    var out = [];
    state.blocks.forEach(function (b) {
      if (b.type === 'heading') { var t = oneLine(b.text); if (t) out.push({ type: 'heading', text: t }); }
      else if (b.type === 'text') { var x = norm(b.text).trim(); if (x) out.push({ type: 'text', text: x }); }
      else if (b.type === 'list') { var it = listItems(b); if (it.length) out.push({ type: 'list', ordered: !!b.ordered, items: it }); }
      else if (b.type === 'image' && b.image && blobs.has(b.image)) {
        var m = state.imgMeta[b.image] || {};
        out.push({ type: 'image', src: imageUrl(b.image), alt: b.alt.trim() || b.caption.trim(), caption: b.caption.trim(), width: m.width, height: m.height });
      }
    });
    return out;
  }

  function buildPreview() {
    var cover = $('pv-cover');
    var id = state.cover.image;
    if (id && blobs.has(id)) {
      cover.src = imageUrl(id); cover.alt = state.cover.alt.trim(); cover.hidden = false; $('pv-cover-empty').hidden = true;
    } else {
      cover.removeAttribute('src'); cover.hidden = true; $('pv-cover-empty').hidden = false;
    }
    var author = oneLine(state.author) || 'Anonymous';
    $('pv-avatar').textContent = initial(state.author);
    $('pv-author').textContent = author;
    var title = oneLine(state.title);
    var t = $('pv-title');
    t.textContent = title || 'Untitled article';
    t.classList.toggle('is-empty', !title);
    $('pv-intro').textContent = state.intro.trim();
    $('pv-result').textContent = state.result.trim();
    var blocks = previewBlocks();
    W.blocks.render($('pv-content'), blocks, { allowBlob: true });

    var files = $('pv-files');
    files.textContent = '';
    state.files.forEach(function (f) {
      var label = f.label.trim(), url = f.url.trim();
      if (!label || !validHttps(url)) return;
      var a = h('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow ugc', text: label });
      files.appendChild(h('li', null, [a]));
    });
    var apps = $('pv-apps');
    apps.textContent = '';
    state.apps.forEach(function (a) { var n = oneLine(a); if (n) apps.appendChild(h('li', { text: n })); });
    var toc = $('pv-toc');
    toc.textContent = '';
    W.blocks.headings(blocks).forEach(function (s) { toc.appendChild(h('li', { text: s })); });
  }

  /* ====================================================================== static field wiring */

  function wireStatic() {
    bindField($('f-title'), function () { return state.title; }, function (v) { state.title = v; }, {
      max: L.titleMax, oneLine: true,
      check: function () {
        var t = oneLine(state.title);
        if (t.length < L.titleMin) return 'Add a title (at least ' + L.titleMin + ' characters).';
        return t.length > L.titleMax ? 'The title is longer than ' + L.titleMax + ' characters.' : '';
      }
    });
    $('f-title').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); $('f-intro').focus(); } });
    bindField($('f-author'), function () { return state.author; }, function (v) { state.author = v; }, { max: L.authorMax });
    bindField($('f-intro'), function () { return state.intro; }, function (v) { state.intro = v; }, {
      max: L.introMax,
      check: function (submitting) {
        return submitting && !hasReadableContent() ? 'Write a short introduction, or add a text block, so there is something for the owner to review.' : '';
      }
    });
    bindField($('f-result'), function () { return state.result; }, function (v) { state.result = v; }, { max: L.resultMax });
    bindField($('f-cover-alt'), function () { return state.cover.alt; }, function (v) { state.cover.alt = v; }, { max: ALT_MAX });

    enhance($('f-consent'), {
      check: function () { return $('f-consent').checked ? '' : 'Please tick the box to confirm you may share this and agree to the licence.'; }
    });
  }

  function buildCover() {
    coverDz = buildDropzone({
      role: 'cover', inputId: 'f-cover',
      title: 'Drag a cover image here', hint: 'Required. JPG, PNG, WebP or GIF, up to ' + fmtBytes(L.inputBytesMax).replace('.0', '') + '. It is shown as a wide banner at the top of the article.',
      noun: function () { return 'cover image'; },
      onFiles: handleCoverFiles,
      onRemove: removeCover
    });
    $('cover-host').appendChild(coverDz.wrap);
    enhance(coverDz.input, {
      err: coverDz.err,
      check: function (submitting) {
        return submitting && !state.cover.image ? 'Add a cover image. It is the picture shown at the top of the article and on its wiki card.' : '';
      }
    });
  }

  /* ====================================================================== validation + summary */

  function validateAll() {
    var issues = [];
    var controls = Array.from(checks.keys()).sort(byDocOrder);
    controls.forEach(function (c) {
      var msg = runCheck(c, true);
      if (msg) issues.push({ target: c, message: msg });
    });
    var chars = totalChars();
    if (chars > L.totalTextMax) {
      issues.push({ target: limitsEl, message: 'The article text is ' + num(chars) + ' characters. The most is ' + num(L.totalTextMax) + ' in total. Shorten some text.' });
    }
    if (CFG.turnstileSiteKey && !tsToken) {
      issues.push({ target: $('turnstile-box'), message: 'Please wait for the security check to finish, then send again.' });
    }
    // keep the summary in document order (the consent box and total line are after the editor fields)
    issues.sort(function (a, b) { return byDocOrder(a.target, b.target); });
    return issues;
  }

  function focusTarget(target) {
    if (target === $('turnstile-box') || target === limitsEl) target.setAttribute('tabindex', '-1');
    target.focus();
    if (target.scrollIntoView) target.scrollIntoView({ block: 'center' });
  }

  function showSummary(issues) {
    $('error-title').textContent = issues.length === 1 ? 'There is 1 thing to fix before sending' : 'There are ' + issues.length + ' things to fix before sending';
    var list = $('error-list');
    list.textContent = '';
    issues.forEach(function (it) {
      var a = h('a', { href: '#', text: it.message });
      a.addEventListener('click', function (e) { e.preventDefault(); if (mode !== 'write') showMode('write', true); focusTarget(it.target); });
      list.appendChild(h('li', null, [a]));
    });
    summaryEl.hidden = false;
    summaryEl.focus();
    summaryEl.scrollIntoView({ block: 'start' });
  }

  /* ====================================================================== sending */

  function buildPayload() {
    var images = [], metaImages = [], seen = {};
    function add(id) {
      if (!id || seen[id] || !blobs.has(id) || !state.imgMeta[id]) return;
      seen[id] = true;
      var blob = blobs.get(id), m = state.imgMeta[id];
      images.push({ id: id, blob: blob });
      metaImages.push({ id: id, type: blob.type, width: m.width, height: m.height, bytes: blob.size });
    }
    add(state.cover.image);
    var content = [];
    state.blocks.forEach(function (b) {
      if (b.type === 'heading') { var t = oneLine(b.text); if (t) content.push({ type: 'heading', text: t }); }
      else if (b.type === 'text') { var x = norm(b.text).trim(); if (x) content.push({ type: 'text', text: x }); }
      else if (b.type === 'list') { var it = listItems(b); if (it.length) content.push({ type: 'list', ordered: !!b.ordered, items: it }); }
      else if (b.type === 'image' && b.image) {
        add(b.image);
        content.push({ type: 'image', image: b.image, alt: oneLine(b.alt), caption: oneLine(b.caption) });
      }
    });
    var meta = {
      v: 1,
      submissionId: state.submissionId,
      title: oneLine(state.title),
      author: oneLine(state.author),
      cover: { image: state.cover.image, alt: oneLine(state.cover.alt) },
      intro: norm(state.intro).trim(),
      content: content,
      result: norm(state.result).trim(),
      files: state.files.filter(function (f) { return f.label.trim() && f.url.trim(); }).map(function (f) { return { label: oneLine(f.label), url: f.url.trim() }; }),
      apps: state.apps.map(oneLine).filter(Boolean),
      license: { accepted: true, id: LIC.id },
      images: metaImages
    };
    return { meta: meta, images: images };
  }

  function setSendingUI(on) {
    sending = on;
    [writeView, previewView].forEach(function (v) { if (on) v.setAttribute('inert', ''); else v.removeAttribute('inert'); });
    form.setAttribute('aria-busy', on ? 'true' : 'false');
    $('f-consent').disabled = on;
    setDisabled(submitBtn, on);
    $('send-progress').hidden = !on;
    if (on) {
      $('send-error').hidden = true;
      setProgress(0, 'Sending your article');
    }
  }

  var lastFraction = 0;
  function setProgress(f, label) {
    var pct = Math.round(Math.min(1, Math.max(0, f)) * 100);
    $('send-bar').value = pct;
    var text = label;
    if (!text) {
      if (f >= 1) text = 'Upload finished. Waiting for the server to confirm';
      else text = 'Sending your article, ' + pct + '%';
    }
    $('send-label').textContent = text;
  }

  function startSend() {
    if (sending) return;
    $('send-error').hidden = true;
    var issues = validateAll();
    if (issues.length) {
      if (mode !== 'write') showMode('write', true);
      showSummary(issues);
      say('Your article is not ready to send. ' + (issues.length === 1 ? '1 thing' : issues.length + ' things') + ' to fix.');
      return;
    }
    summaryEl.hidden = true;
    doSend();
  }

  function sendFailed(err) {
    setSendingUI(false);
    var msg = err && typeof err.message === 'string' && err.message ? err.message : 'Something went wrong while sending.';
    var cancelled = !!err && err.code === 'aborted';
    $('send-error-title').textContent = cancelled ? 'Sending was cancelled' : "We couldn't send your article";
    $('send-error-text').textContent = cancelled ? 'You stopped the upload before it finished.' : msg;
    $('send-error').hidden = false;
    $('send-error').focus();
    $('send-error').scrollIntoView({ block: 'center' });
    $('send-retry').textContent = err && err.retryable === false && err.code !== 'aborted' ? 'Send again' : 'Try again';
    if (tsWidget !== null && window.turnstile) { try { window.turnstile.reset(tsWidget); } catch (e) { /* ignore */ } tsToken = ''; }
    say('Sending failed. ' + msg + ' Your article is still here.');
    if (W.draft) { flushDraftNow(); }
  }
  function flushDraftNow() { dirty = true; saveNow(); }

  function doSend() {
    var payload = buildPayload();
    if (!CFG.endpoint) {
      sendFailed({ code: 'not_configured', message: 'Sending is not switched on for this site yet. Your draft is kept on this device.', retryable: false });
      return;
    }
    if (!W.submit || typeof W.submit.send !== 'function') {
      sendFailed({ code: 'server', message: 'The sending tools did not load. Please reload the page. Your draft is kept on this device.', retryable: false });
      return;
    }
    setSendingUI(true);
    flushDraftNow();
    sending = true;
    abortCtl = typeof AbortController === 'function' ? new AbortController() : null;
    $('send-cancel').focus();
    say('Sending your article.');
    W.submit.send({ meta: payload.meta, images: payload.images, website: $('f-website').value, turnstile: tsToken }, {
      signal: abortCtl ? abortCtl.signal : undefined,
      onProgress: function (f) {
        if (f < lastFraction - 0.001 && f < 0.05) setProgress(f, 'Trying again, ' + Math.round(f * 100) + '%');
        else setProgress(f);
        lastFraction = f;
      },
      onRetry: function (info) {
        lastFraction = 0;
        setProgress(0, 'Connection problem. Trying again (' + info.attempt + ' of ' + info.of + ')');
        say('Connection problem. Trying again.');
      }
    }).then(function (res) { sendDone(payload, res); }, sendFailed);
  }

  $('send-cancel').addEventListener('click', function () { if (abortCtl) abortCtl.abort(); });
  $('send-retry').addEventListener('click', startSend);

  function sendDone(payload, res) {
    sending = false;
    lastSent = { meta: payload.meta, res: res };
    dirty = false;
    clearTimeout(saveTimer);
    if (W.draft) { try { W.draft.clear(); } catch (e) { /* ignore */ } }
    setSendingUI(false);
    form.hidden = true;
    $('modebar').hidden = true;
    $('intro-banner').hidden = true;
    $('restore-bar').hidden = true;
    summaryEl.hidden = true;
    $('done-title').textContent = payload.meta.title;
    var id = res && typeof res.id === 'string' && /^[0-9a-f]{6,}$/i.test(res.id) ? res.id : '';
    $('done-ref').textContent = id ? 'WIKI-' + id.slice(0, 6).toUpperCase() : 'not available';
    var pr = res && typeof res.prUrl === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(res.prUrl) ? res.prUrl : '';
    $('done-pr-wrap').hidden = !pr;
    if (pr) $('done-pr').setAttribute('href', pr);
    $('done-view').hidden = false;
    window.scrollTo(0, 0);
    $('done-h').focus();
    say('Thanks. Your article was sent for review. It is not public yet.');
  }

  $('again').addEventListener('click', function () {
    $('done-view').hidden = true;
    form.hidden = false;
    $('modebar').hidden = false;
    $('intro-banner').hidden = false;
    lastSent = null;
    resetAll();
    showMode('write', true);
    window.scrollTo(0, 0);
    $('page-title').focus();
    say('A new empty article is ready.');
  });

  $('download-copy').addEventListener('click', function () {
    if (!lastSent) return;
    var text = JSON.stringify(lastSent.meta, null, 2);
    var url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    var name = (lastSent.meta.title || 'article').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'article';
    var a = h('a', { href: url, download: 'sent-' + name + '.json' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  });

  form.addEventListener('submit', function (e) { e.preventDefault(); startSend(); });

  // Enter in a single-line field must not send the form.
  form.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var t = e.target;
    if (t && t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'file') e.preventDefault();
  });

  /* ====================================================================== Turnstile (off unless a site key is set) */

  function initTurnstile() {
    var key = CFG.turnstileSiteKey;
    if (!key) return;
    var box = $('turnstile-box');
    box.hidden = false;
    var s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.addEventListener('load', function () {
      if (!window.turnstile) return;
      tsWidget = window.turnstile.render(box, {
        sitekey: key,
        callback: function (t) { tsToken = t; },
        'expired-callback': function () { tsToken = ''; },
        'error-callback': function () { tsToken = ''; }
      });
    });
    document.head.appendChild(s);
  }

  /* ====================================================================== page-wide drop and paste */

  var pageDepth = 0;
  function canAcceptDrops() {
    return mode === 'write' && !sending && $('done-view').hidden && !form.hidden;
  }
  window.addEventListener('dragenter', function (e) {
    if (!hasFiles(e) || !canAcceptDrops()) return;
    pageDepth++;
    overlay.hidden = false;
  });
  window.addEventListener('dragleave', function (e) {
    if (!hasFiles(e)) return;
    pageDepth--;
    if (pageDepth <= 0) { pageDepth = 0; overlay.hidden = true; }
  });
  window.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });   // a missed drop must not open the file
  window.addEventListener('drop', function () { pageDepth = 0; overlay.hidden = true; }, true);
  document.addEventListener('drop', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!canAcceptDrops()) { say('Pictures can only be added while you are writing.'); return; }
    var files = Array.prototype.slice.call(e.dataTransfer.files || []);
    if (!files.length) return;
    var index = state.blocks.length;
    var li = e.target.closest ? e.target.closest('#blocks > li') : null;
    if (li) {
      var i = indexOfUid(Number(li.getAttribute('data-uid')));
      var r = li.getBoundingClientRect();
      index = e.clientY > r.top + r.height / 2 ? i + 1 : i;
    }
    handleBodyFiles(files, { index: index });
  });

  document.addEventListener('paste', function (e) {
    var cd = e.clipboardData;
    if (!cd || !cd.files || !cd.files.length || !canAcceptDrops()) return;
    var files = Array.prototype.filter.call(cd.files, function (f) { return /^image\//.test(f.type); });
    if (!files.length) return;
    e.preventDefault();
    var li = document.activeElement && document.activeElement.closest ? document.activeElement.closest('#blocks > li') : null;
    var index = li ? indexOfUid(Number(li.getAttribute('data-uid'))) + 1 : state.blocks.length;
    handleBodyFiles(files, { index: index });
  });

  /* ====================================================================== init */

  function init() {
    // Notice and licence text from config (textContent only).
    var mail = CFG.contactEmail;
    if (mail && /^[^\s@<>"']+@[^\s@<>"']+$/.test(mail)) {
      $('contact-link').setAttribute('href', 'mailto:' + mail);
      $('contact-link').textContent = mail;
    } else {
      $('contact-link').removeAttribute('href');
    }
    $('license-label').textContent = LIC.label || LIC.id;
    $('license-link').textContent = LIC.label || LIC.id;

    state = newState();
    buildCover();
    wireStatic();
    applyState();
    showMode('write', true);
    initTurnstile();
    if (W.draft && typeof W.draft.available === 'function' && !W.draft.available()) {
      saveStatus.textContent = 'Autosave is unavailable in this browser. Do not close this tab.';
      autosaveFailed = true;
    } else {
      saveStatus.textContent = 'Your draft is saved on this device as you type.';
    }
    offerRestore();
  }

  init();

  // Test hook (read-only view of the editor for automated checks).
  W.editor = { getState: function () { return JSON.parse(JSON.stringify(state)); }, validate: validateAll, buildPayload: buildPayload };
})();
