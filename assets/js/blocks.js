/*
  Wiki.blocks - the one renderer for article content blocks.
  Used by the published article page AND by the live preview on the Contribute page,
  so the preview is exactly what gets published.

  Wiki.blocks.render(containerEl, blocks, { allowBlob: false, imageUrl: null })
    blocks: [{type:"heading", text}, {type:"text", text}, {type:"list", ordered, items:[...]},
             {type:"image", src, alt, caption}]
    - DOM APIs and textContent only. Never innerHTML. Unknown block types are skipped.
    - image src must match ^content/articles/<slug>/images/<id>.(webp|jpg)$
      or, only when allowBlob is true (live preview), a blob: URL made by this page.
    - imageUrl (optional, admin review only): function(src) -> url to show instead of src, or '' to skip that picture.
      The src is still validated first; without the option nothing changes.
    Returns the number of blocks that were rendered.

  Wiki.blocks.headings(blocks)  -> array of heading texts (the derived table of contents)
  Wiki.blocks.isSafeSrc(src, allowBlob)

  Classes emitted (style them in the page CSS):
    h2.t-h2.a-heading | p.t-p.a-text | ul/ol.t-p.a-list | figure.a-figure > img.a-image + figcaption.t-p.a-caption
*/
(function () {
  'use strict';

  var root = (window.Wiki = window.Wiki || {});

  var SRC_RE = /^content\/articles\/[a-z0-9-]+\/images\/[a-z0-9]+\.(webp|jpg)$/;
  var BLOB_RE = /^blob:(null|https?:\/\/[^\/\s]+)\/[0-9a-fA-F-]{36}$/;

  var DEFAULTS = { headingMax: 100, textMax: 3000, listItemsMax: 12, listItemMax: 200, blocksMax: 40, altMax: 300, captionMax: 300 };

  function limit(name) {
    var cfg = window.WIKI_CONFIG && window.WIKI_CONFIG.limits;
    var v = cfg && cfg[name];
    return typeof v === 'number' && v > 0 ? v : DEFAULTS[name];
  }

  function str(value, max) {
    if (typeof value !== 'string') return '';
    return value.length > max ? value.slice(0, max) : value;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function isSafeSrc(src, allowBlob) {
    if (typeof src !== 'string' || src.length > 300) return false;
    if (SRC_RE.test(src)) return true;
    return allowBlob === true && BLOB_RE.test(src);
  }

  // A text block becomes one <p> per blank-line separated paragraph; single newlines become <br>.
  function textNodes(text) {
    var out = [];
    var paragraphs = text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/);
    paragraphs.forEach(function (para) {
      para = para.replace(/^\n+|\n+$/g, '');
      if (!para.trim()) return;
      var p = el('p', 't-p a-text');
      para.split('\n').forEach(function (line, i) {
        if (i > 0) p.appendChild(document.createElement('br'));
        p.appendChild(document.createTextNode(line));
      });
      out.push(p);
    });
    return out;
  }

  function renderOne(block, allowBlob, imageUrl) {
    if (!block || typeof block !== 'object') return [];
    switch (block.type) {
      case 'heading': {
        var h = str(block.text, limit('headingMax')).trim();
        return h ? [el('h2', 't-h2 a-heading', h)] : [];
      }
      case 'text':
        return textNodes(str(block.text, limit('textMax')));
      case 'list': {
        if (!Array.isArray(block.items)) return [];
        var items = block.items.slice(0, limit('listItemsMax')).map(function (it) {
          return str(it, limit('listItemMax')).trim();
        }).filter(Boolean);
        if (!items.length) return [];
        var list = el(block.ordered === true ? 'ol' : 'ul', 't-p a-list');
        items.forEach(function (it) { list.appendChild(el('li', '', it)); });
        return [list];
      }
      case 'image': {
        if (!isSafeSrc(block.src, allowBlob)) return [];
        var shown = block.src;
        if (typeof imageUrl === 'function') { shown = imageUrl(block.src); if (typeof shown !== 'string' || !shown) return []; }
        var fig = el('figure', 'a-figure');
        var img = el('img', 'a-image');
        img.src = shown;
        img.alt = str(block.alt, limit('altMax'));
        img.decoding = 'async';
        if (!allowBlob) img.loading = 'lazy';
        if (Number.isInteger(block.width) && Number.isInteger(block.height) && block.width > 0 && block.height > 0) {
          img.width = block.width;
          img.height = block.height;
        }
        fig.appendChild(img);
        var cap = str(block.caption, limit('captionMax')).trim();
        if (cap) fig.appendChild(el('figcaption', 't-p a-caption', cap));
        return [fig];
      }
      default:
        return [];
    }
  }

  function render(containerEl, blocks, options) {
    var allowBlob = !!(options && options.allowBlob === true);
    var imageUrl = options && typeof options.imageUrl === 'function' ? options.imageUrl : null;
    containerEl.textContent = '';
    if (!Array.isArray(blocks)) return 0;
    var count = 0;
    blocks.slice(0, limit('blocksMax')).forEach(function (block) {
      var nodes = renderOne(block, allowBlob, imageUrl);
      if (nodes.length) count += 1;
      nodes.forEach(function (n) { containerEl.appendChild(n); });
    });
    return count;
  }

  function headings(blocks) {
    if (!Array.isArray(blocks)) return [];
    return blocks
      .filter(function (b) { return b && b.type === 'heading' && typeof b.text === 'string' && b.text.trim(); })
      .map(function (b) { return str(b.text, limit('headingMax')).trim(); });
  }

  root.blocks = { render: render, headings: headings, isSafeSrc: isSafeSrc };
})();
