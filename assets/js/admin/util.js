/*
  Admin.u - small helpers shared by the project editor (assets/js/admin/*.js).
  Plain script, no module system. DOM is built with createElement / textContent only (never innerHTML).
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};

  /* Schema limits (fixed contract, mirrored by the renderer and the Worker). */
  var L = {
    title: 100, status: 40, tagline: 400, factLabel: 30, factValue: 160, facts: 8, tool: 30, tools: 12,
    sectionTools: 8, linkLabel: 60, links: 8, sections: 20, sectionTitle: 100, blocks: 60, text: 6000,
    heading: 120, listItems: 30, listItem: 300, alt: 250, caption: 300, gallery: 12, videoTitle: 100,
    note: 300, timeline: 12, tlLabel: 40, tlText: 400, calloutTitle: 100, callout: 800, urlMax: 500
  };

  var BLOCK_TYPES = {
    text: 'Text', heading: 'Heading', list: 'List', image: 'Image', gif: 'GIF', gallery: 'Gallery',
    video: 'Video', link: 'Link card', timeline: 'Timeline', callout: 'Callout'
  };

  /* h('div', {class:'x', text:'..', on:{click:fn}, 'aria-label':'..'}, child, [children], 'text') */
  function h(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'on') Object.keys(v).forEach(function (ev) { node.addEventListener(ev, v[ev]); });
        else if (k === 'value') node.value = v;
        else if (k === 'checked') node.checked = !!v;
        else if (k === 'disabled' || k === 'hidden') node[k] = !!v;
        else node.setAttribute(k, v === true ? '' : String(v));
      });
    }
    for (var i = 2; i < arguments.length; i++) append(node, arguments[i]);
    return node;
  }

  function append(node, kid) {
    if (kid === null || kid === undefined || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { append(node, k); }); return; }
    node.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); return node; }

  function clone(x) { return JSON.parse(JSON.stringify(x)); }

  function debounce(fn, ms) {
    var t = 0;
    var d = function () {
      var args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(function () { t = 0; fn.apply(self, args); }, ms);
    };
    d.flush = function () { if (t) { clearTimeout(t); t = 0; fn(); } };
    d.cancel = function () { clearTimeout(t); t = 0; };
    return d;
  }

  function slugify(s, max) {
    var out = String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return out.slice(0, max || 40).replace(/-+$/g, '');
  }

  function rand(n) {
    var chars = 'abcdefghijklmnopqrstuvwxyz0123456789', out = '';
    var buf = new Uint8Array(n);
    window.crypto.getRandomValues(buf);
    for (var i = 0; i < n; i++) out += chars[buf[i] % chars.length];
    return out;
  }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (Math.round(n / 102.4) / 10) + ' KB';
    return (Math.round(n / 104857.6) / 10) + ' MB';
  }

  function fmtWait(sec) {
    sec = Math.max(1, Math.ceil(sec));
    if (sec < 60) return sec + ' second' + (sec === 1 ? '' : 's');
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + ' min' + (s ? ' ' + s + ' s' : '');
  }

  function isHttps(value) {
    if (typeof value !== 'string' || value.length > L.urlMax) return false;
    try {
      var u = new URL(value);
      return u.protocol === 'https:' && !u.username && !u.password && u.hostname.indexOf('.') > 0;
    } catch (e) { return false; }
  }

  /* YouTube URL (or bare id) -> 11 char id, or '' */
  function parseYouTube(input) {
    var s = String(input || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    if (!/^(https?:\/\/)?([a-z0-9-]+\.)*(youtube\.com|youtube-nocookie\.com|youtu\.be)(\/|$)/i.test(s)) return '';
    try {
      var u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
      var host = u.hostname.replace(/^www\./, '').replace(/^m\./, '');
      var id = '';
      if (host === 'youtu.be') id = u.pathname.split('/')[1] || '';
      else if (u.pathname === '/watch') id = u.searchParams.get('v') || '';
      else {
        var m = u.pathname.match(/^\/(embed|shorts|live|v)\/([^/?#]+)/);
        if (m) id = m[2];
      }
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
    } catch (e) { return ''; }
  }

  function escapeKey(k) { return String(k).replace(/"/g, '\\"'); }

  A.u = {
    L: L, BLOCK_TYPES: BLOCK_TYPES, h: h, clear: clear, clone: clone, debounce: debounce, slugify: slugify,
    rand: rand, fmtBytes: fmtBytes, fmtWait: fmtWait, isHttps: isHttps, parseYouTube: parseYouTube, escapeKey: escapeKey
  };
})();
