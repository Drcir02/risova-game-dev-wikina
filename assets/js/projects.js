/*
  Project pages (#/project/<slug>), data-driven from content/projects.json.

  Wiki.projects.ready                       promise, resolved once content/projects.json has been read (never rejects)
  Wiki.projects.route(parts)                called by app.js route(); true when the route is a project route and was
                                            handled (page shown, or an unknown slug sent back to the portfolio)
  Wiki.projects.limits                      the MAX caps object (frozen)
  Wiki.projects.validate(project, opts)     -> { ok, errors:[string], project:cleaned }; the same rules the renderer uses
  Wiki.projects.renderPage(container, project, opts) -> { destroy() }
                                            builds the whole project page body (title, status, tagline, facts, tools,
                                            hero, actions, overview, sections, lightbox wiring) into any element.
                                            show() for the real page uses this same function.
  opts: { allowBlob:false  accept blob: image URLs (unsaved uploads in the editor preview),
          compact:<bool>   force the one-column layout (default: follows the 1320px breakpoint),
          scroller:<el>    element that scrolls the page (default: the window) }

  Content goes in through DOM APIs / textContent only (never innerHTML). Screens switch instantly, no animation.
*/
(function () {
  'use strict';

  var root = (window.Wiki = window.Wiki || {});
  var SLUG_RE = /^[a-z0-9-]+$/;
  var projects = [];
  var loaded = false;

  function $(id) { return document.getElementById(id); }

  function safeHttps(value) {
    try {
      var url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
    } catch (e) {
      return '';
    }
  }

  var ready = fetch('content/projects.json', { cache: 'no-cache' })
    .then(function (r) { return r.ok ? r.json() : { projects: [] }; })
    .catch(function () { return { projects: [] }; })
    .then(function (data) {
      projects = (data && Array.isArray(data.projects) ? data.projects : []).filter(function (p) {
        return p && typeof p.slug === 'string' && SLUG_RE.test(p.slug) && typeof p.title === 'string' && p.title.trim();
      });
      loaded = true;
    });

  /* ---------- limits and small helpers ---------- */
  var ID_RE = /^[a-z0-9-]+$/;
  var YT_RE = /^[A-Za-z0-9_-]{11}$/;
  var IMG_EXT = /\.(webp|jpg|png|gif)$/;
  var BLOB_RE = /^blob:(null|https?:\/\/[^\/\s]+)\/[0-9a-fA-F-]{36}$/;
  var MAX = Object.freeze({
    sections: 20, blocks: 40, text: 6000, title: 100, heading: 120, items: 30, item: 300, gallery: 12,
    links: 8, label: 60, note: 300, alt: 300, caption: 300, tagline: 300, status: 40,
    facts: 8, factLabel: 30, factValue: 160, tools: 12, tool: 30, sectionTools: 8,
    timeline: 12, timelineLabel: 40, timelineText: 300, calloutTitle: 100, calloutText: 1500
  });
  var ASPECTS = { '3:2': 'is-3-2', '4:3': 'is-4-3', '16:9': 'is-16-9', '1:1': 'is-1-1', '2:1': 'is-2-1', 'auto': 'is-auto' };
  // layout options (all optional): space above a block, picture width and alignment, gallery columns
  var SPACES = { none: 'is-sp-none', small: 'is-sp-small', large: 'is-sp-large', xlarge: 'is-sp-xlarge' };
  var SIZES = { small: 'is-w-small', medium: 'is-w-medium', large: 'is-w-large', full: 'is-w-full' };
  var ALIGNS = { left: 'is-al-left', center: 'is-al-center', right: 'is-al-right' };
  var SECTION_OFFSET = 24; // px of air above a section after a jump
  var uid = 0;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function imagePath(slug, src) {
    if (typeof src !== 'string' || src.length > 300 || src.indexOf('..') !== -1 || src.indexOf('//') !== -1) return '';
    // any project folder is allowed so draft pages can reuse another project's pictures
    if (!/^content\/projects\/[a-z0-9-]{1,40}\/[A-Za-z0-9_.-]+$/.test(src) || !IMG_EXT.test(src)) return '';
    return /^[A-Za-z0-9_.\/-]+$/.test(src) ? src : '';
  }

  function blobOk(src) {
    if (typeof src !== 'string' || src.length > 300 || !BLOB_RE.test(src)) return false;
    var origin = src.slice(5, src.lastIndexOf('/'));
    return origin === 'null' || origin === location.origin;
  }

  /* ---------- validation / cleaning (one pipeline, used by validate() and by the renderer) ---------- */
  function clean(project, opts) {
    var errors = [];
    function err(path, msg) { errors.push(path + ': ' + msg); }
    var allowBlob = !!(opts && opts.allowBlob);

    // a string field: trimmed, capped (over the cap = error + cut), optional/required
    function text(value, max, path, required, keepBreaks) {
      if (value === undefined || value === null || value === '') {
        if (required) err(path, 'is required');
        return '';
      }
      if (typeof value !== 'string') { err(path, 'must be text'); return ''; }
      var v = keepBreaks ? value.replace(/^\s+|\s+$/g, '') : value.trim();
      if (required && !v) { err(path, 'is required'); return ''; }
      if (v.length > max) { err(path, 'is too long (max ' + max + ' characters)'); v = v.slice(0, max); }
      return v;
    }

    function list(value, max, path) {
      if (value === undefined || value === null) return [];
      if (!Array.isArray(value)) { err(path, 'must be a list'); return []; }
      if (value.length > max) err(path, 'has too many entries (max ' + max + ')');
      return value.slice(0, max);
    }

    function stringList(value, max, itemMax, path) {
      var out = [];
      list(value, max, path).forEach(function (t, i) {
        var s = text(t, itemMax, path + '[' + i + ']', true);
        if (s) out.push(s);
      });
      return out;
    }

    function image(slug, value, path, required) {
      if (value === undefined || value === null || value === '') {
        if (required) err(path, 'is required');
        return '';
      }
      if (typeof value === 'string' && allowBlob && blobOk(value)) return value;
      var p = imagePath(slug, value);
      if (!p) { err(path, 'must be content/projects/' + (slug || '<slug>') + '/<file>.webp|jpg|png|gif'); return ''; }
      return p;
    }

    function imageItem(slug, item, path, type) {
      if (!item || typeof item !== 'object') { err(path, 'must be an image object'); return null; }
      var src = image(slug, item.src, path + '.src', true);
      if (!src) return null;
      var out = type ? { type: type, src: src } : { src: src };
      var thumb = image(slug, item.thumb, path + '.thumb', false);
      if (thumb) out.thumb = thumb;
      out.alt = text(item.alt, MAX.alt, path + '.alt', false);
      var cap = text(item.caption, MAX.caption, path + '.caption', false);
      if (cap) out.caption = cap;
      if (type) {
        enumOpt(item, 'size', SIZES, path, out);
        enumOpt(item, 'align', ALIGNS, path, out);
      }
      return out;
    }

    // an optional field that must be one of the keys of a map
    function enumOpt(src, key, map, path, out) {
      var v = src[key];
      if (v === undefined || v === null || v === '') return;
      if (typeof v === 'string' && map.hasOwnProperty(v)) out[key] = v;
      else err(path + '.' + key, 'must be one of ' + Object.keys(map).join(', '));
    }

    function block(slug, b, path) {
      var c = blockInner(slug, b, path);
      if (c && b && typeof b === 'object') {
        enumOpt(b, 'space', SPACES, path, c);
        if (/^(text|list|callout|image|gif)$/.test(c.type)) {
          enumOpt(b, 'align', ALIGNS, path, c);
          var w = b.width;
          if (w !== undefined && w !== null && w !== '') {
            if (typeof w === 'number' && w >= 20 && w <= 100 && w === Math.round(w)) c.width = w;
            else err(path + '.width', 'must be a whole number from 20 to 100');
          }
        }
      }
      return c;
    }

    function blockInner(slug, b, path) {
      if (!b || typeof b !== 'object') { err(path, 'must be an object'); return null; }
      var out;
      switch (b.type) {
        case 'text': {
          var t = text(b.text, MAX.text, path + '.text', true, true);
          return t ? { type: 'text', text: t } : null;
        }
        case 'heading': {
          var h = text(b.text, MAX.heading, path + '.text', true);
          return h ? { type: 'heading', text: h } : null;
        }
        case 'list': {
          var items = stringList(b.items, MAX.items, MAX.item, path + '.items');
          if (!items.length) { err(path + '.items', 'needs at least one entry'); return null; }
          return { type: 'list', items: items };
        }
        case 'image':
        case 'gif':
          return imageItem(slug, b, path, b.type);
        case 'gallery': {
          var imgs = [];
          list(b.images, MAX.gallery, path + '.images').forEach(function (it, i) {
            var c = imageItem(slug, it, path + '.images[' + i + ']');
            if (c) imgs.push(c);
          });
          if (!imgs.length) { err(path + '.images', 'needs at least one valid image'); return null; }
          out = { type: 'gallery', images: imgs };
          if (b.aspect !== undefined && b.aspect !== null && b.aspect !== '') {
            if (typeof b.aspect === 'string' && ASPECTS.hasOwnProperty(b.aspect)) out.aspect = b.aspect;
            else err(path + '.aspect', 'must be one of ' + Object.keys(ASPECTS).join(', '));
          }
          if (b.columns !== undefined && b.columns !== null && b.columns !== '') {
            if (b.columns === 1 || b.columns === 2 || b.columns === 3 || b.columns === 4) out.columns = b.columns;
            else err(path + '.columns', 'must be 1, 2, 3 or 4');
          }
          return out;
        }
        case 'video': {
          if (b.provider !== 'youtube') { err(path + '.provider', 'must be "youtube"'); return null; }
          if (typeof b.id !== 'string' || !YT_RE.test(b.id)) { err(path + '.id', 'must be an 11 character YouTube id'); return null; }
          out = { type: 'video', provider: 'youtube', id: b.id };
          out.title = text(b.title, MAX.label, path + '.title', false);
          var poster = image(slug, b.poster, path + '.poster', false);
          if (poster) out.poster = poster;
          return out;
        }
        case 'link': {
          var label = text(b.label, MAX.label, path + '.label', true);
          var url = safeHttps(b.url);
          if (!url) err(path + '.url', 'must be an https link');
          if (!label || !url) return null;
          out = { type: 'link', label: label, url: url };
          var note = text(b.note, MAX.note, path + '.note', false);
          if (note) out.note = note;
          return out;
        }
        case 'timeline': {
          var steps = [];
          list(b.items, MAX.timeline, path + '.items').forEach(function (s, i) {
            var p = path + '.items[' + i + ']';
            if (!s || typeof s !== 'object') { err(p, 'must be an object'); return; }
            var l = text(s.label, MAX.timelineLabel, p + '.label', true);
            var tx = text(s.text, MAX.timelineText, p + '.text', true);
            if (l && tx) steps.push({ label: l, text: tx });
          });
          if (!steps.length) { err(path + '.items', 'needs at least one step'); return null; }
          return { type: 'timeline', items: steps };
        }
        case 'callout': {
          var ct = text(b.text, MAX.calloutText, path + '.text', true, true);
          if (!ct) return null;
          out = { type: 'callout', text: ct };
          var ctitle = text(b.title, MAX.calloutTitle, path + '.title', false);
          if (ctitle) out.title = ctitle;
          return out;
        }
        default:
          err(path + '.type', 'unknown block type "' + String(b.type).slice(0, 30) + '"');
          return null;
      }
    }

    if (!project || typeof project !== 'object' || Array.isArray(project)) {
      return { ok: false, errors: ['project: must be an object'], project: null };
    }
    var slug = typeof project.slug === 'string' && SLUG_RE.test(project.slug) ? project.slug : '';
    if (!slug) err('slug', 'is required (lowercase letters, digits, hyphens)');
    var cleaned = { slug: slug, title: text(project.title, MAX.title, 'title', true) };
    var tagline = text(project.tagline, MAX.tagline, 'tagline', false);
    if (tagline) cleaned.tagline = tagline;
    var status = text(project.status, MAX.status, 'status', false);
    if (status) cleaned.status = status;
    if (project.itch !== undefined && project.itch !== null && project.itch !== '') {
      var itch = safeHttps(project.itch);
      if (itch) cleaned.itch = itch; else err('itch', 'must be an https link');
    }
    var hero = image(slug, project.hero, 'hero', false);
    if (hero) cleaned.hero = hero;

    var links = [];
    list(project.links, MAX.links, 'links').forEach(function (l, i) {
      var p = 'links[' + i + ']';
      if (!l || typeof l !== 'object') { err(p, 'must be an object'); return; }
      var label = text(l.label, MAX.label, p + '.label', true);
      var url = safeHttps(l.url);
      if (!url) err(p + '.url', 'must be an https link');
      if (label && url) links.push({ label: label, url: url });
    });
    if (links.length) cleaned.links = links;

    var facts = [];
    list(project.facts, MAX.facts, 'facts').forEach(function (f, i) {
      var p = 'facts[' + i + ']';
      if (!f || typeof f !== 'object') { err(p, 'must be an object'); return; }
      var l = text(f.label, MAX.factLabel, p + '.label', true);
      var v = text(f.value, MAX.factValue, p + '.value', true);
      if (l && v) facts.push({ label: l, value: v });
    });
    if (facts.length) cleaned.facts = facts;

    var tools = stringList(project.tools, MAX.tools, MAX.tool, 'tools');
    if (tools.length) cleaned.tools = tools;

    var seen = {};
    var sections = [];
    list(project.sections, MAX.sections, 'sections').forEach(function (sec, i) {
      var p = 'sections[' + i + ']';
      if (!sec || typeof sec !== 'object') { err(p, 'must be an object'); return; }
      var id = typeof sec.id === 'string' && ID_RE.test(sec.id) ? sec.id : '';
      if (!id) err(p + '.id', 'is required (lowercase letters, digits, hyphens)');
      else if (seen[id]) { err(p + '.id', 'duplicate id "' + id + '"'); id = ''; }
      var title = text(sec.title, MAX.title, p + '.title', true);
      if (!id || !title) return;
      seen[id] = true;
      var out = { id: id, title: title, blocks: [] };
      var st = stringList(sec.tools, MAX.sectionTools, MAX.tool, p + '.tools');
      if (st.length) out.tools = st;
      list(sec.blocks, MAX.blocks, p + '.blocks').forEach(function (b, j) {
        var c = block(slug, b, p + '.blocks[' + j + ']');
        if (c) out.blocks.push(c);
      });
      sections.push(out);
    });
    cleaned.sections = sections;

    // legacy article-style blocks (rendered by Wiki.blocks.render, which validates them itself)
    var legacy = list(project.blocks, MAX.blocks, 'blocks').filter(function (b) { return b && typeof b === 'object'; });
    if (legacy.length) cleaned.blocks = legacy;

    return { ok: errors.length === 0, errors: errors, project: cleaned };
  }

  function validate(project, opts) {
    var r = clean(project, opts);
    return { ok: r.ok, errors: r.errors, project: r.project };
  }

  /* ---------- lightbox: one instance, appended to <body> (outside the scaled stage) ---------- */
  var lb = null;

  function lbButton(cls, label) {
    var b = el('button', 't-ui lb-btn ' + cls, label);
    b.type = 'button';
    return b;
  }

  function lbBuild() {
    var box = el('div', 'lb');
    box.hidden = true;
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'Image viewer');

    var top = el('div', 'lb-top');
    var count = el('span', 't-ui lb-count');
    count.setAttribute('aria-live', 'polite');
    var btns = el('div', 'lb-btns');
    var prev = lbButton('lb-prev', 'Previous');
    var next = lbButton('lb-next', 'Next');
    var zoom = lbButton('lb-zoom', '100%');
    var close = lbButton('lb-close', 'Close');
    zoom.setAttribute('aria-pressed', 'false');
    btns.append(prev, next, zoom, close);
    top.append(count, btns);

    var view = el('div', 'lb-view');
    var img = el('img', 'lb-img');
    img.alt = '';
    img.draggable = false;
    view.appendChild(img);

    var cap = el('div', 'lb-cap');
    var caption = el('p', 't-p lb-caption');
    var alt = el('p', 't-p lb-alt');
    cap.append(caption, alt);
    box.append(top, view, cap);

    lb = { box: box, count: count, prev: prev, next: next, zoom: zoom, close: close, view: view, img: img,
           caption: caption, alt: alt, items: [], index: 0, opener: null, owner: null, dimmed: [], zoomed: false };

    prev.addEventListener('click', function () { lbGo(-1); });
    next.addEventListener('click', function () { lbGo(1); });
    close.addEventListener('click', lbClose);
    zoom.addEventListener('click', function () { lbZoom(!lb.zoomed); });

    // click toggles 100%; with the mouse, dragging pans a zoomed image (touch scrolls natively)
    var drag = null;
    img.addEventListener('pointerdown', function (e) {
      if (e.pointerType !== 'mouse' || e.button !== 0 || !lb.zoomed) return;
      drag = { x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop, moved: false };
      img.setPointerCapture(e.pointerId);
    });
    img.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      view.scrollLeft = drag.left - dx;
      view.scrollTop = drag.top - dy;
    });
    function endDrag() { setTimeout(function () { drag = null; }, 0); }
    img.addEventListener('pointerup', endDrag);
    img.addEventListener('pointercancel', endDrag);
    img.addEventListener('click', function () {
      if (drag && drag.moved) return;
      lbZoom(!lb.zoomed);
    });
    img.addEventListener('load', lbSize);

    // document level: a click on the image or backdrop moves focus to <body>, keys must still work
    document.addEventListener('keydown', function (e) {
      if (box.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); lbClose(); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); lbGo(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); lbGo(1); return; }
      if (e.key !== 'Tab') return;
      var f = Array.prototype.filter.call(box.querySelectorAll('button'), function (b) { return !b.hidden && !b.disabled; });
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    box.addEventListener('mousedown', function (e) { if (e.target === img) e.preventDefault(); }); // keep focus on the buttons
    // focus must not leave the viewer (clicks on the backdrop, assistive tech)
    document.addEventListener('focusin', function (e) {
      if (!box.hidden && !box.contains(e.target)) lb.close.focus();
    });
    // the page behind must not scroll
    box.addEventListener('wheel', function (e) { if (!view.contains(e.target) || !lb.zoomed) e.preventDefault(); }, { passive: false });
    box.addEventListener('touchmove', function (e) { if (!view.contains(e.target) || !lb.zoomed) e.preventDefault(); }, { passive: false });
    document.body.appendChild(box);
  }

  // 100% = one image pixel per device pixel; "fit" = as large as the viewport allows, never upscaled
  function lbSize() {
    if (!lb) return;
    var img = lb.img;
    if (lb.zoomed && img.naturalWidth) {
      img.style.width = (img.naturalWidth / (window.devicePixelRatio || 1)) + 'px';
      img.style.height = 'auto';
    } else {
      img.style.width = '';
      img.style.height = '';
    }
  }

  function lbZoom(on) {
    lb.zoomed = on;
    lb.box.classList.toggle('is-zoom', on);
    lb.zoom.textContent = on ? 'Fit' : '100%';
    lb.zoom.setAttribute('aria-pressed', on ? 'true' : 'false');
    lbSize();
    lb.view.scrollLeft = Math.max(0, (lb.view.scrollWidth - lb.view.clientWidth) / 2);
    lb.view.scrollTop = Math.max(0, (lb.view.scrollHeight - lb.view.clientHeight) / 2);
  }

  function lbShow() {
    var item = lb.items[lb.index];
    lb.count.textContent = (lb.index + 1) + ' / ' + lb.items.length;
    lb.img.alt = item.alt || '';
    lb.img.src = item.src;
    lb.caption.textContent = item.caption || '';
    lb.caption.hidden = !item.caption;
    var alt = item.alt && item.alt !== item.caption ? item.alt : '';
    lb.alt.textContent = alt;
    lb.alt.hidden = !alt;
    var many = lb.items.length > 1;
    lb.prev.hidden = !many;
    lb.next.hidden = !many;
  }

  function lbGo(step) {
    var n = lb.items.length;
    if (n < 2) return;
    lb.index = (lb.index + step + n) % n;
    lbZoom(false);
    lb.view.scrollTop = 0;
    lbShow();
  }

  function lbOpen(items, index, opener, owner) {
    if (!lb) lbBuild();
    if (!lb.box.hidden) return;
    lb.items = items;
    lb.index = index;
    lb.opener = opener;
    lb.owner = owner;
    lbZoom(false);
    lbShow();
    // everything else on the page becomes inert (no focus, no clicks, hidden from assistive tech)
    lb.dimmed = [];
    Array.prototype.forEach.call(document.body.children, function (n) {
      if (n === lb.box || n.inert) return;
      n.inert = true;
      lb.dimmed.push(n);
    });
    document.documentElement.classList.add('lb-open'); // overflow hidden + stable scrollbar gutter: no layout shift
    lb.box.hidden = false;
    lb.close.focus();
  }

  function lbClose() {
    if (!lb || lb.box.hidden) return;
    lb.box.hidden = true;
    lb.img.removeAttribute('src');
    document.documentElement.classList.remove('lb-open');
    lb.dimmed.forEach(function (n) { n.inert = false; });
    lb.dimmed = [];
    var opener = lb.opener;
    lb.opener = null;
    lb.owner = null;
    if (opener && opener.isConnected) opener.focus();
  }

  /* ---------- page renderer ---------- */
  function textNodes(value) {
    var out = [];
    value.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/).forEach(function (para) {
      para = para.replace(/^\n+|\n+$/g, '');
      if (!para.trim()) return;
      var p = el('p', 't-p pj-text');
      para.split('\n').forEach(function (line, i) {
        if (i > 0) p.appendChild(document.createElement('br'));
        p.appendChild(document.createTextNode(line));
      });
      out.push(p);
    });
    return out;
  }

  function externalLink(url, className, label) {
    var href = safeHttps(url);
    if (!href) return null;
    var a = el('a', className, label);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }

  function chips(list, label) {
    var ul = el('ul', 'project-chips');
    ul.setAttribute('aria-label', label);
    list.forEach(function (t) { ul.appendChild(el('li', 'project-chip', t)); });
    return ul;
  }

  function renderPage(container, input, opts) {
    opts = opts || {};
    var result = clean(input, opts);
    var project = result.project;
    var listeners = [];
    function listen(target, type, fn, options) {
      target.addEventListener(type, fn, options);
      listeners.push(function () { target.removeEventListener(type, fn, options); });
    }

    container.textContent = '';
    if (!project || !project.title) return { destroy: function () {} };

    var items = [];       // every lightbox image of this page, in reading order
    var owner = {};
    var page = el('div', 'project-page');
    container.appendChild(page);

    var mq = window.matchMedia('(max-width: 1319px)');
    function setCompact() { page.classList.toggle('is-compact', typeof opts.compact === 'boolean' ? opts.compact : mq.matches); }
    setCompact();
    if (typeof opts.compact !== 'boolean') {
      mq.addEventListener('change', setCompact);
      listeners.push(function () { mq.removeEventListener('change', setCompact); });
    }

    // an image that opens the lightbox: <button class="pj-zoom"><img></button>
    function openFor(item) { return function (e) { lbOpen(items, items.indexOf(item), e.currentTarget, owner); }; }
    function zoomButton(item, imgClass, lazy, shown) {
      var btn = el('button', 'pj-zoom');
      btn.type = 'button';
      btn.setAttribute('aria-label', 'View full size: ' + (item.alt || item.caption || 'image'));
      var img = el('img', imgClass);
      img.alt = item.alt || '';
      img.decoding = 'async';
      if (lazy) {
        img.loading = 'lazy'; // before src: set after it, the browser may already have started the download
        // reserve some height until the file arrives: otherwise every lazy image is 0px tall, all of them sit in
        // the viewport at once and the browser loads them all immediately
        img.classList.add('is-pending');
        var settled = function () { img.classList.remove('is-pending'); };
        img.addEventListener('load', settled);
        img.addEventListener('error', settled);
      }
      img.src = shown;
      btn.appendChild(img);
      items.push(item);
      btn.addEventListener('click', openFor(item));
      return btn;
    }

    function figure(item, lazy) {
      var fig = el('figure', 'pj-figure');
      if (item.size) fig.classList.add(SIZES[item.size]);
      if (item.align) fig.classList.add(ALIGNS[item.align]);
      fig.appendChild(zoomButton(item, 'pj-image', lazy, item.thumb || item.src));
      if (item.caption) fig.appendChild(el('figcaption', 't-p pj-caption', item.caption));
      return fig;
    }

    function video(b) {
      var box = el('div', 'pj-video');
      var btn = el('button', 'pj-video-btn');
      btn.type = 'button';
      var title = b.title || 'Gameplay video';
      if (b.poster) {
        var poster = el('img', 'pj-video-poster');
        poster.alt = '';
        poster.loading = 'lazy';
        poster.decoding = 'async';
        poster.src = b.poster;
        btn.appendChild(poster);
      } else {
        btn.appendChild(el('span', 't-h2 pj-video-title', title));
      }
      var play = el('span', 'pj-video-play t-ui');
      play.appendChild(el('span', 'pj-video-tri'));
      play.appendChild(document.createTextNode('Play video'));
      btn.appendChild(play);
      btn.setAttribute('aria-label', 'Play video: ' + title);
      btn.addEventListener('click', function () {
        // nothing from YouTube is requested before this click
        var frame = document.createElement('iframe');
        frame.className = 'pj-video-frame';
        frame.src = 'https://www.youtube-nocookie.com/embed/' + b.id + '?autoplay=1';
        frame.title = title;
        frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
        frame.referrerPolicy = 'strict-origin-when-cross-origin';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox');
        box.replaceChild(frame, btn);
        frame.focus();
      });
      box.appendChild(btn);
      return box;
    }

    // si / bi: position of the block, written on every node so an editor can tell which block a click landed in
    function renderBlock(b, lazy, si, bi) {
      var nodes = renderBlockInner(b, lazy);
      nodes.forEach(function (n) {
        n.setAttribute('data-blk', si + '.' + bi);
        if (b.align) n.classList.add(ALIGNS[b.align]);
        if (b.width) {
          if (b.type === 'image' || b.type === 'gif') { n.classList.add('is-w-custom'); n.style.width = b.width + '%'; }
          else n.style.maxWidth = b.width + '%';
        }
      });
      if (b.space && nodes[0]) nodes[0].classList.add(SPACES[b.space]);
      return nodes;
    }

    function renderBlockInner(b, lazy) {
      switch (b.type) {
        case 'text': return textNodes(b.text);
        case 'heading': return [el('h3', 't-h2 pj-sub', b.text)];
        case 'list': {
          var ul = el('ul', 't-p pj-list');
          b.items.forEach(function (it) { ul.appendChild(el('li', '', it)); });
          return [ul];
        }
        case 'image':
        case 'gif':
          return [figure(b, lazy)];
        case 'gallery': {
          var grid = el('div', 'pj-gallery ' + ASPECTS[b.aspect || '3:2'] + (b.columns ? ' has-cols is-cols-' + b.columns : ''));
          b.images.forEach(function (it) { grid.appendChild(figure(it, lazy)); });
          return [grid];
        }
        case 'video': return [video(b)];
        case 'link': {
          var a = externalLink(b.url, 'pj-card');
          a.appendChild(el('span', 't-ui pj-card-label', b.label));
          if (b.note) a.appendChild(el('span', 't-p pj-card-note', b.note));
          a.appendChild(el('span', 't-p pj-card-host', new URL(a.href).hostname));
          return [a];
        }
        case 'timeline': {
          var ol = el('ol', 'pj-timeline');
          b.items.forEach(function (s) {
            var li = el('li', 'pj-step');
            li.appendChild(el('span', 't-ui pj-step-label', s.label));
            li.appendChild(el('p', 't-p pj-step-text', s.text));
            ol.appendChild(li);
          });
          return [ol];
        }
        case 'callout': {
          var note = el('aside', 'pj-callout');
          note.setAttribute('role', 'note');
          if (b.title) note.appendChild(el('h3', 't-h2 pj-callout-title', b.title));
          textNodes(b.text).forEach(function (p) { note.appendChild(p); });
          return [note];
        }
        default: return [];
      }
    }

    /* head: title, status, tagline, facts, tools */
    var head = el('header', 'project-head');
    var title = el('h1', 't-display project-title', project.title);
    title.tabIndex = -1;
    head.appendChild(title);
    if (project.status) head.appendChild(el('p', 't-label project-status', project.status));
    if (project.tagline) head.appendChild(el('p', 'project-tagline', project.tagline));
    if (project.facts) {
      var dl = el('dl', 'project-facts');
      project.facts.forEach(function (f) {
        var row = el('div', 'project-fact');
        row.appendChild(el('dt', '', f.label));
        row.appendChild(el('dd', '', f.value));
        dl.appendChild(row);
      });
      head.appendChild(dl);
    }
    if (project.tools) {
      var tools = el('div', 'project-tools');
      tools.appendChild(el('span', 't-label project-tools-label', 'Tools'));
      tools.appendChild(chips(project.tools, 'Tools'));
      head.appendChild(tools);
    }
    page.appendChild(head);

    /* hero (cover-fit, never stretched) */
    if (project.hero) {
      var heroItem = { src: project.hero, alt: project.title + ' - key art' };
      var hero = zoomButton(heroItem, 'project-hero-img', false, project.hero);
      hero.className = 'pj-zoom project-hero';
      page.appendChild(hero);
    }

    /* actions */
    if (project.itch || project.links) {
      var bar = el('div', 'project-actions');
      if (project.itch) {
        var itch = externalLink(project.itch, 't-ui project-btn', project.title + ' on itch.io');
        if (itch) bar.appendChild(itch);
      }
      (project.links || []).forEach(function (l) {
        var a = externalLink(l.url, 't-ui project-btn is-extra', l.label);
        if (a) bar.appendChild(a);
      });
      if (bar.children.length) page.appendChild(bar);
    }

    /* sections + overview */
    var tocLinks = []; // [{ link, node }]
    if (project.sections.length) {
      var layout = el('div', 'project-layout');
      var side = el('aside', 'project-side');
      side.setAttribute('aria-label', 'Overview');
      var sideIn = el('div', 'project-side-in');
      var ovId = 'pj-ov-' + (++uid);
      var ovh = el('h2', 't-h2', 'Overview');
      ovh.id = ovId;
      var toc = el('ul', 'sb-toc project-toc');
      toc.setAttribute('aria-labelledby', ovId);
      sideIn.append(ovh, toc);
      side.appendChild(sideIn);
      var host = el('div', 'project-sections');
      layout.append(side, host);
      page.appendChild(layout);

      project.sections.forEach(function (sec, index) {
        var section = el('section', 'pj-section');
        var heading = el('h2', 'pj-heading', sec.title);
        heading.tabIndex = -1;
        section.appendChild(heading);
        if (sec.tools) section.appendChild(chips(sec.tools, 'Tools used in ' + sec.title));
        section.setAttribute('data-sec', String(index));
        sec.blocks.forEach(function (b, bi) {
          renderBlock(b, index > 0, index, bi).forEach(function (n) { section.appendChild(n); });
        });
        host.appendChild(section);

        var link = el('a', 'sb-toc-link', sec.title);
        link.href = '#/project/' + project.slug;
        link.addEventListener('click', function (event) {
          event.preventDefault(); // stay on this route; only the scroll position changes
          jumpTo(heading);
          heading.focus({ preventScroll: true });
          updateActive();
        });
        var li = el('li', '');
        li.appendChild(link);
        toc.appendChild(li);
        tocLinks.push({ link: link, node: heading });
      });
    }

    /* legacy article-style blocks */
    if (project.blocks && root.blocks) {
      var body = el('div', 'project-body');
      var count = root.blocks.render(body, project.blocks, { allowBlob: !!opts.allowBlob });
      if (count) {
        page.appendChild(body);
        Array.prototype.forEach.call(body.querySelectorAll('img.a-image'), function (img) {
          var fig = img.closest('figure');
          var cap = fig && fig.querySelector('figcaption');
          var item = { src: img.getAttribute('src'), alt: img.alt || '', caption: cap ? cap.textContent : '' };
          items.push(item);
          img.tabIndex = 0;
          img.setAttribute('role', 'button');
          img.setAttribute('aria-label', 'View full size: ' + (item.alt || item.caption || 'image'));
          img.addEventListener('click', openFor(item));
          img.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); lbOpen(items, items.indexOf(item), img, owner); }
          });
        });
      }
    }

    /* scrolling: jump from the overview, highlight the section in view */
    var scroller = opts.scroller || null;
    function zoomNow() {
      var stage = container.closest('#stage');
      var z = stage ? parseFloat(stage.style.zoom) : 1;
      return z > 0 ? z : 1;
    }
    function scrollTop() { return scroller ? scroller.scrollTop : window.scrollY; }
    function viewTop() { return scroller ? scroller.getBoundingClientRect().top : 0; }

    var jumpTimer = 0;
    var jumpAlign = null;
    var sectionsHost = page.querySelector('.project-sections');
    function jumpTo(heading) {
      if (jumpAlign && sectionsHost) sectionsHost.removeEventListener('load', jumpAlign, true);
      jumpAlign = function () {
        var y = Math.max(0, heading.getBoundingClientRect().top - viewTop() + scrollTop() - SECTION_OFFSET * zoomNow());
        if (scroller) scroller.scrollTop = y; else window.scrollTo(0, y);
      };
      jumpAlign();
      // lazy images above the target change its position while they load: keep the heading in place for a moment
      if (sectionsHost) sectionsHost.addEventListener('load', jumpAlign, true);
      clearTimeout(jumpTimer);
      jumpTimer = setTimeout(function () {
        if (sectionsHost) sectionsHost.removeEventListener('load', jumpAlign, true);
        jumpAlign = null;
      }, 2500);
    }

    function updateActive() {
      if (!tocLinks.length || !page.isConnected || !page.getClientRects().length) return;
      var line = viewTop() + SECTION_OFFSET * zoomNow() + 8;
      var atEnd;
      if (scroller) atEnd = scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      else atEnd = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      var active = 0;
      tocLinks.forEach(function (s, i) { if (s.node.getBoundingClientRect().top <= line) active = i; });
      if (atEnd) active = tocLinks.length - 1;
      tocLinks.forEach(function (s, i) {
        s.link.classList.toggle('is-active', i === active);
        if (i === active) s.link.setAttribute('aria-current', 'true'); else s.link.removeAttribute('aria-current');
      });
    }
    listen(scroller || window, 'scroll', updateActive, { passive: true });
    listen(window, 'resize', updateActive);
    updateActive();

    return {
      title: title,
      destroy: function () {
        clearTimeout(jumpTimer);
        if (jumpAlign && sectionsHost) sectionsHost.removeEventListener('load', jumpAlign, true);
        if (lb && lb.owner === owner) lbClose();
        listeners.forEach(function (off) { off(); });
        listeners = [];
        if (page.parentNode === container) container.removeChild(page);
      }
    };
  }

  /* ---------- the real page ---------- */
  var current = null;

  function show(project) {
    if (current) current.destroy();
    var host = $('p-root');
    current = renderPage(host, project);
    $('portfolio').hidden = true;
    $('wiki').hidden = true;
    $('project').hidden = false;
    document.title = project.title;
    window.dispatchEvent(new Event('resize')); // app.js re-fits the stage now that this (tall) page and its scrollbar exist
    window.scrollTo(0, 0); // a new page: start at the top
    window.dispatchEvent(new Event('scroll'));
    if (current.title) current.title.focus({ preventScroll: true });
  }

  function route(parts) {
    var page = $('project');
    if (parts[0] !== 'project') {
      if (!page.hidden && current) { current.destroy(); current = null; }
      page.hidden = true;
      return false;
    }
    if (!loaded) return true; // the first route() runs once the data is in
    var project = parts[1] && projects.filter(function (p) { return p.slug === parts[1]; })[0];
    if (!project) {
      location.replace('#/'); // unknown project: back to the portfolio
      return true;
    }
    show(project);
    return true;
  }

  root.projects = { ready: ready, route: route, limits: MAX, validate: validate, renderPage: renderPage };
})();
