/*
  Wiki.article - the article panel (opens when a wiki card is clicked, route #/wiki/<slug>).

  The panel is a viewport-fixed overlay that keeps the Figma geometry (it is scaled together with the stage) and has
  its own scroll container. The page behind it never scrolls while it is open, so opening and closing an article
  leaves the page scroll exactly where it was.

  Wiki.article.init({ stage, wiki, cards, compact })   once, from app.js (needs Wiki.util = { el, safeAsset, avatar })
  Wiki.article.open(article)   show / update the panel
  Wiki.article.close()         hide it and give focus back to the card that opened it

  Instant everywhere: no transitions, no animation, scrollTop is set directly (never smooth).
  All text goes in with textContent / DOM APIs (never innerHTML).
*/
(function () {
  'use strict';

  var root = (window.Wiki = window.Wiki || {});
  var DESIGN_WIDTH = 1920;
  var PANEL_TOP = 147;       // design px: the panel starts below the wiki header
  var SECTION_OFFSET = 24;   // design px of air above a section after a jump
  var KEYS = { ' ': 1, PageDown: 1, PageUp: 1, Home: 1, End: 1, ArrowDown: 1, ArrowUp: 1 };

  var cfg, util, panel, scroller, sheet, sidebar;
  var votesCtl = null;
  var sections = [];        // [{ link, node }]
  var currentSlug = '';

  function $(sel, ctx) { return (ctx || document).querySelector(sel); }
  function isOpen() { return !!panel && !panel.hidden; }

  /* ---------- geometry ---------- */
  // Design px -> screen px is the stage zoom (1 in the fluid layout, where the panel simply fills the screen).
  function layout() {
    if (!isOpen()) return;
    var de = document.documentElement;
    var zoom = cfg.compact.matches ? 1 : de.clientWidth / DESIGN_WIDTH;
    var top = cfg.compact.matches ? 0 : Math.max(0, PANEL_TOP - window.scrollY / zoom);
    panel.style.setProperty('--top', top + 'px');
    panel.style.setProperty('--ph', (de.clientHeight / zoom - top) + 'px');
    updateActive();
  }

  /* ---------- overview (table of contents) ---------- */
  function offsetIn(node, stopAt) {
    var y = 0;
    for (var n = node; n && n !== stopAt; n = n.offsetParent) y += n.offsetTop;
    return y;
  }

  function jumpTo(node) {
    // scroll the article's own container, never the page
    scroller.scrollTop = Math.max(0, offsetIn(node, sheet) - (cfg.compact.matches ? 0 : SECTION_OFFSET));
  }

  function updateActive() {
    if (!sections.length) return;
    var line = scroller.scrollTop + (cfg.compact.matches ? 0 : SECTION_OFFSET) + 8;
    var atEnd = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
    var active = 0;
    sections.forEach(function (s, i) { if (offsetIn(s.node, sheet) <= line) active = i; });
    if (atEnd && scroller.scrollTop > 0) active = sections.length - 1;
    sections.forEach(function (s, i) {
      var on = i === active;
      s.link.classList.toggle('is-active', on);
      if (on) s.link.setAttribute('aria-current', 'true'); else s.link.removeAttribute('aria-current');
    });
  }

  function buildToc(slug) {
    var toc = $('#a-toc');
    toc.textContent = '';
    sections = [];
    var list = [{ label: 'Introduction', node: $('#a-sec-intro') }];
    var n = 0;
    Array.prototype.forEach.call($('#a-content').querySelectorAll('.a-heading'), function (h) {
      n += 1;
      h.id = 'a-sec-' + n;
      list.push({ label: h.textContent, node: h });
    });
    list.push({ label: 'Result', node: $('#a-sec-result') });
    list.forEach(function (s) {
      var link = util.el('a', 'sb-toc-link', s.label);
      link.href = '#/wiki/' + slug;
      link.addEventListener('click', function (event) {
        event.preventDefault(); // stay on this route; only the panel scrolls
        jumpTo(s.node);
        updateActive();
      });
      var li = util.el('li', '');
      li.append(link);
      toc.append(li);
      sections.push({ link: link, node: s.node });
    });
  }

  /* ---------- content ---------- */
  function renderPeople(article) {
    var author = $('#a-author');
    author.textContent = '';
    author.append(util.avatar('lg', article.author, 67, 378));

    var contributors = $('#a-contributors');
    Array.prototype.forEach.call(contributors.querySelectorAll('.avatar'), function (a) { a.remove(); });
    var names = (Array.isArray(article.contributors) ? article.contributors : []).filter(function (c) { return typeof c === 'string' && c.trim(); });
    var label = $('.label-contributors', contributors);
    names.slice(0, 8).forEach(function (name) { contributors.insertBefore(util.avatar('sm', name), label); });
    contributors.hidden = names.length === 0; // no contributors: no label either
  }

  function fillList(listEl, blockEl, items, make) {
    listEl.textContent = '';
    items.forEach(function (it) { var li = make(it); if (li) listEl.append(li); });
    blockEl.hidden = listEl.children.length === 0;
  }

  function render(article) {
    var cover = $('#a-cover');
    cover.src = util.safeAsset(article.cover);
    cover.alt = '';

    renderPeople(article);

    $('#a-title').textContent = article.title;
    $('#a-intro').textContent = article.intro || '';
    $('#a-result').textContent = article.result || '';

    var content = $('#a-content');
    content.textContent = '';
    var blocks = Array.isArray(article.content) ? article.content : [];
    content.classList.toggle('is-placeholder', blocks.length === 0);
    if (blocks.length === 0) {
      content.append(util.el('span', 'placeholder-label', 'Volny content'));
    } else if (window.Wiki && window.Wiki.blocks) {
      window.Wiki.blocks.render(content, blocks);
    }

    // Sidebar: "Files & Refferences" (https links only) and "Apps used" are hidden when empty.
    fillList($('#a-files'), $('#a-files-block'), (Array.isArray(article.files) ? article.files : []).slice(0, 8), function (f) {
      var url;
      try { url = new URL(f && f.url); } catch (e) { return null; }
      if (url.protocol !== 'https:' || url.username || url.password) return null;
      var link = util.el('a', 't-link', String((f && f.label) || url.hostname).slice(0, 60));
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer nofollow ugc';
      var li = util.el('li', '');
      li.append(link);
      return li;
    });
    fillList($('#a-apps'), $('#a-apps-block'), (Array.isArray(article.apps) ? article.apps : []).slice(0, 8), function (name) {
      return util.el('li', '', String(name).slice(0, 40));
    });

    // Overview = the rendered headings (so it always matches the page), plus Introduction and Result.
    buildToc(article.slug);

    if (votesCtl) votesCtl.destroy();
    votesCtl = root.votes ? root.votes.mount($('#a-votes'), article.slug) : null;
  }

  /* ---------- open / close ---------- */
  function open(article) {
    util = root.util; // set by app.js
    var fresh = panel.hidden || currentSlug !== article.slug;
    panel.hidden = false;
    cfg.cards.inert = true; // the card grid is behind the panel: keep it out of the tab order
    if (fresh) {
      currentSlug = article.slug;
      render(article);
      scroller.scrollTop = 0;
    }
    layout();
    if (fresh) scroller.focus({ preventScroll: true });
  }

  function close() {
    var wasOpen = isOpen();
    panel.hidden = true;
    cfg.cards.inert = false;
    if (votesCtl) { votesCtl.destroy(); votesCtl = null; }
    var slug = currentSlug;
    currentSlug = '';
    // hand focus back to the card that opened the article (never scrolls the page)
    if (wasOpen && slug && !cfg.wiki.hidden) {
      var card = cfg.cards.querySelector('a[href="#/wiki/' + slug + '"]');
      if (card) card.focus({ preventScroll: true });
    }
  }

  /* ---------- keeping the page still while the panel is open ---------- */
  function onWheel(event) {
    if (!isOpen() || event.ctrlKey || scroller.contains(event.target)) return; // inside: native scrolling
    event.preventDefault();
    var unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? scroller.clientHeight : 1;
    scroller.scrollTop += event.deltaY * unit;
  }

  function onTouchMove(event) {
    if (isOpen() && !scroller.contains(event.target)) event.preventDefault();
  }

  function onKey(event) {
    if (!isOpen()) return;
    if (event.key === 'Escape') {
      location.hash = '#/wiki';
      return;
    }
    // focus on the page itself (e.g. after clicking the margin): the keys scroll the article, not the page
    if (KEYS[event.key] && (document.activeElement === document.body || document.activeElement === panel) && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      var page = scroller.clientHeight * 0.9;
      var k = event.key;
      if (k === 'ArrowDown') scroller.scrollTop += 40;
      else if (k === 'ArrowUp') scroller.scrollTop -= 40;
      else if (k === 'PageDown' || (k === ' ' && !event.shiftKey)) scroller.scrollTop += page;
      else if (k === 'PageUp' || k === ' ') scroller.scrollTop -= page;
      else if (k === 'Home') scroller.scrollTop = 0;
      else if (k === 'End') scroller.scrollTop = scroller.scrollHeight;
    }
  }

  function init(options) {
    cfg = options;
    panel = $('#article');
    scroller = $('#a-scroll');
    sheet = $('#a-sheet');
    sidebar = $('#a-sidebar');
    scroller.addEventListener('scroll', updateActive);
    window.addEventListener('resize', layout);
    cfg.compact.addEventListener('change', layout);
    document.addEventListener('wheel', onWheel, { passive: false });
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('keydown', onKey);
  }

  root.article = { init: init, open: open, close: close, isOpen: isOpen };
})();
