/*
  Project pages (#/project/<slug>), data-driven from content/projects.json.
  - Wiki.projects.ready          promise, resolved once content/projects.json has been read (never rejects)
  - Wiki.projects.route(parts)   called by app.js route(); returns true when the route is a project route and
                                 was handled (project page shown, or sent back to the portfolio for an unknown slug)
  Content goes in through DOM APIs / textContent only (never innerHTML). The optional `blocks` array is rendered
  by Wiki.blocks.render (assets/js/blocks.js). Screens switch instantly, no animation.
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

  /* ---------- write-up sections ---------- */
  var ID_RE = /^[a-z0-9-]+$/;
  var YT_RE = /^[A-Za-z0-9_-]{11}$/;
  var IMG_EXT = /\.(webp|jpg|png|gif)$/;
  var MAX = { sections: 20, blocks: 40, text: 6000, title: 100, heading: 120, items: 30, item: 300, gallery: 6,
              links: 8, label: 60, note: 300, alt: 300, caption: 300, tagline: 300, status: 40 };
  var SECTION_OFFSET = 24; // px of air above a section after a jump
  var tocLinks = []; // [{ link, node }]

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function str(value, max) {
    return typeof value === 'string' ? value.slice(0, max) : '';
  }

  function imagePath(slug, src) {
    if (typeof src !== 'string' || src.length > 300 || src.indexOf('..') !== -1 || src.indexOf('//') !== -1) return '';
    var prefix = 'content/projects/' + slug + '/';
    if (src.indexOf(prefix) !== 0 || !IMG_EXT.test(src)) return '';
    return /^[A-Za-z0-9_.\/-]+$/.test(src) ? src : '';
  }

  function textNodes(text) {
    var out = [];
    text.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/).forEach(function (para) {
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

  function makeImage(slug, item, className, lazy) {
    if (!item || typeof item !== 'object') return null;
    var src = imagePath(slug, item.src);
    if (!src) return null;
    var fig = el('figure', 'pj-figure');
    var img = el('img', className);
    img.src = src;
    img.alt = str(item.alt, MAX.alt);
    img.decoding = 'async';
    if (lazy) img.loading = 'lazy'; // below the first screen; an overview jump re-aligns while they load (see jumpTo)
    fig.appendChild(img);
    var cap = str(item.caption, MAX.caption).trim();
    if (cap) fig.appendChild(el('figcaption', 't-p pj-caption', cap));
    return fig;
  }

  function makeVideo(slug, block) {
    if (typeof block.id !== 'string' || !YT_RE.test(block.id) || block.provider !== 'youtube') return null;
    var title = str(block.title, MAX.label).trim() || 'Gameplay video';
    var poster = imagePath(slug, block.poster);
    var box = el('div', 'pj-video');
    var btn = el('button', 'pj-video-btn');
    btn.type = 'button';
    if (poster) {
      var img = el('img', 'pj-video-poster');
      img.src = poster;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      btn.appendChild(img);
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
      frame.src = 'https://www.youtube-nocookie.com/embed/' + block.id + '?autoplay=1';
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

  function externalLink(url, className, text) {
    var href = safeHttps(url);
    if (!href) return null;
    var a = el('a', className, text);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }

  function renderBlock(slug, block, lazy) {
    if (!block || typeof block !== 'object') return [];
    switch (block.type) {
      case 'text':
        return textNodes(str(block.text, MAX.text));
      case 'heading': {
        var h = str(block.text, MAX.heading).trim();
        return h ? [el('h3', 't-h2 pj-sub', h)] : [];
      }
      case 'list': {
        if (!Array.isArray(block.items)) return [];
        var items = block.items.slice(0, MAX.items).map(function (it) { return str(it, MAX.item).trim(); }).filter(Boolean);
        if (!items.length) return [];
        var ul = el('ul', 't-p pj-list');
        items.forEach(function (it) { ul.appendChild(el('li', '', it)); });
        return [ul];
      }
      case 'image':
      case 'gif': {
        var fig = makeImage(slug, block, 'pj-image', lazy);
        return fig ? [fig] : [];
      }
      case 'gallery': {
        if (!Array.isArray(block.images)) return [];
        var grid = el('div', 'pj-gallery');
        block.images.slice(0, MAX.gallery).forEach(function (item) {
          var f = makeImage(slug, item, 'pj-image', lazy);
          if (f) grid.appendChild(f);
        });
        return grid.children.length ? [grid] : [];
      }
      case 'video': {
        var v = makeVideo(slug, block);
        return v ? [v] : [];
      }
      case 'link': {
        var label = str(block.label, MAX.label).trim();
        var a = label && externalLink(block.url, 'pj-card', undefined);
        if (!a) return [];
        a.appendChild(el('span', 't-ui pj-card-label', label));
        var note = str(block.note, MAX.note).trim();
        if (note) a.appendChild(el('span', 't-p pj-card-note', note));
        a.appendChild(el('span', 't-p pj-card-host', new URL(a.href).hostname));
        return [a];
      }
      default:
        return [];
    }
  }

  function renderSections(project) {
    var host = $('p-sections');
    var toc = $('p-toc');
    host.textContent = '';
    toc.textContent = '';
    tocLinks = [];
    var seen = {};
    var list = Array.isArray(project.sections) ? project.sections.slice(0, MAX.sections) : [];
    list.forEach(function (sec, index) {
      if (!sec || typeof sec.id !== 'string' || !ID_RE.test(sec.id) || seen[sec.id]) return;
      var title = str(sec.title, MAX.title).trim();
      if (!title) return;
      var section = el('section', 'pj-section');
      var nodes = [];
      (Array.isArray(sec.blocks) ? sec.blocks.slice(0, MAX.blocks) : []).forEach(function (b) {
        nodes = nodes.concat(renderBlock(project.slug, b, index > 0));
      });
      seen[sec.id] = true;
      var heading = el('h2', 'pj-heading', title);
      heading.id = 'ps-' + sec.id;
      heading.tabIndex = -1;
      section.appendChild(heading);
      nodes.forEach(function (n) { section.appendChild(n); });
      host.appendChild(section);

      var link = el('a', 'sb-toc-link', title);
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
    $('p-layout').hidden = tocLinks.length === 0;
    updateActive();
  }

  var jumpTimer = 0;
  var jumpAlign = null;
  function jumpTo(heading) {
    var host = $('p-sections');
    if (jumpAlign) host.removeEventListener('load', jumpAlign, true);
    jumpAlign = function () { window.scrollTo(0, Math.max(0, heading.getBoundingClientRect().top + window.scrollY - SECTION_OFFSET * zoomNow())); };
    jumpAlign();
    // lazy images above the target change its position while they load: keep the heading in place for a moment
    host.addEventListener('load', jumpAlign, true);
    clearTimeout(jumpTimer);
    jumpTimer = setTimeout(function () { host.removeEventListener('load', jumpAlign, true); jumpAlign = null; }, 2500);
  }

  function zoomNow() {
    var z = parseFloat(document.getElementById('stage').style.zoom);
    return z > 0 ? z : 1;
  }

  function updateActive() {
    if (!tocLinks.length || $('project').hidden) return;
    var line = SECTION_OFFSET * zoomNow() + 8;
    var doc = document.documentElement;
    var atEnd = window.scrollY > 0 && window.innerHeight + window.scrollY >= doc.scrollHeight - 2;
    var active = 0;
    tocLinks.forEach(function (s, i) { if (s.node.getBoundingClientRect().top <= line) active = i; });
    if (atEnd) active = tocLinks.length - 1;
    tocLinks.forEach(function (s, i) {
      s.link.classList.toggle('is-active', i === active);
      if (i === active) s.link.setAttribute('aria-current', 'true'); else s.link.removeAttribute('aria-current');
    });
  }

  window.addEventListener('scroll', updateActive, { passive: true });
  window.addEventListener('resize', updateActive);

  function setText(id, value) {
    var node = $(id);
    node.textContent = value;
    node.hidden = !value;
  }

  function renderActions(project) {
    var bar = $('p-actions');
    Array.prototype.forEach.call(bar.querySelectorAll('.is-extra'), function (n) { n.remove(); });
    var itch = $('p-itch');
    var href = safeHttps(project.itch);
    itch.hidden = !href;
    if (href) itch.href = href;
    itch.textContent = project.title.slice(0, 60) + ' on itch.io';
    var extras = Array.isArray(project.links) ? project.links.slice(0, MAX.links) : [];
    extras.forEach(function (l) {
      var label = l && str(l.label, MAX.label).trim();
      var a = label && externalLink(l.url, 't-ui project-btn is-extra', label);
      if (a) bar.appendChild(a);
    });
    bar.hidden = !href && !bar.querySelector('.is-extra');
  }

  function show(project) {
    var title = $('p-title');
    title.textContent = project.title.slice(0, 100);
    setText('p-status', str(project.status, MAX.status).trim());
    setText('p-tagline', str(project.tagline, MAX.tagline).trim());

    var hero = $('p-hero');
    var heroSrc = imagePath(project.slug, project.hero);
    hero.hidden = !heroSrc;
    hero.alt = heroSrc ? project.title.slice(0, 100) + ' - key art' : '';
    if (heroSrc) hero.src = heroSrc; else hero.removeAttribute('src');

    renderActions(project);
    renderSections(project);

    var body = $('p-body');
    var count = 0;
    if (Array.isArray(project.blocks) && project.blocks.length && root.blocks) {
      count = root.blocks.render(body, project.blocks);
    } else {
      body.textContent = '';
    }
    body.hidden = count === 0;

    $('portfolio').hidden = true;
    $('wiki').hidden = true;
    $('project').hidden = false;
    document.title = project.title;
    window.dispatchEvent(new Event('resize')); // app.js re-fits the stage now that this (tall) page and its scrollbar exist
    window.scrollTo(0, 0); // a new page: start at the top
    updateActive();
    title.focus({ preventScroll: true });
  }

  function route(parts) {
    var page = $('project');
    if (parts[0] !== 'project') {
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

  root.projects = { ready: ready, route: route };
})();
