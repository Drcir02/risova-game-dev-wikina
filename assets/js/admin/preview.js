/*
  Admin.preview - the live preview pane. It shows the page body exactly as the site renders it:
    - normally through Wiki.projects.renderPage(container, project, { allowBlob: true }) (the project page engine),
    - through a small built-in shim (same markup and classes) only while that function does not exist yet.
  The page is laid out the way the site does it: on screens >= 1320 px as the 1920 px canvas scaled to the pane
  (zoom), below that as the fluid single column (responsive.css, scoped by #stage exactly like on the site).
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};
  var h = A.u.h, clear = A.u.clear;

  var DESIGN = 1920;
  var COMPACT = window.matchMedia('(max-width: 1319px)');
  var keptMap = [], sel = null, badge = null, grip = null, drag = null, scroller, stage, handle = null, usingShim = false, lastProject = null, frame = 0;

  function hasEngine() { return !!(window.Wiki && window.Wiki.projects && typeof window.Wiki.projects.renderPage === 'function'); }

  function fit() {
    if (!stage || !scroller) return;
    if (COMPACT.matches) { stage.style.zoom = '1'; return; }
    var w = scroller.clientWidth || DESIGN;
    stage.style.zoom = String(Math.max(0.2, w / DESIGN));
  }

  function mount(host) {
    scroller = host;
    stage = h('div', { id: 'stage', class: 'ad-stage' });
    badge = h('div', { class: 'ad-pv-badge', role: 'status', hidden: 'hidden' });
    scroller.appendChild(badge);
    scroller.appendChild(stage);
    stage.addEventListener('click', onStageClick, true);
    if (window.ResizeObserver) new ResizeObserver(function () { fit(); }).observe(scroller);
    window.addEventListener('resize', fit);
    fit();
  }

  /* ---------- fallback renderer (same markup as index.html #project + projects.js) ---------- */
  var YT = /^[A-Za-z0-9_-]{11}$/;
  function safeSrc(p) { return typeof p === 'string' && (/^content\/projects\/[a-z0-9-]+\/[a-z0-9._-]+\.(webp|jpg|png|gif)$/.test(p) || /^blob:/.test(p)); }
  function paras(text) {
    var out = [];
    String(text || '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/).forEach(function (para) {
      para = para.replace(/^\n+|\n+$/g, '');
      if (!para.trim()) return;
      var p = h('p', { class: 't-p pj-text' });
      para.split('\n').forEach(function (line, i) { if (i) p.appendChild(document.createElement('br')); p.appendChild(document.createTextNode(line)); });
      out.push(p);
    });
    return out;
  }
  function figure(item) {
    if (!item || !safeSrc(item.src)) return null;
    var fig = h('figure', { class: 'pj-figure' }, h('img', { class: 'pj-image', src: item.thumb && safeSrc(item.thumb) ? item.thumb : item.src, alt: item.alt || '' }));
    if (item.caption) fig.appendChild(h('figcaption', { class: 't-p pj-caption', text: item.caption }));
    return fig;
  }
  function shimBlock(b) {
    switch (b.type) {
      case 'text': return paras(b.text);
      case 'heading': return b.text ? [h('h3', { class: 't-h2 pj-sub', text: b.text })] : [];
      case 'list': return b.items && b.items.length ? [h('ul', { class: 't-p pj-list' }, b.items.map(function (i) { return h('li', { text: i }); }))] : [];
      case 'image': case 'gif': var f = figure(b); return f ? [f] : [];
      case 'gallery': var g = h('div', { class: 'pj-gallery' }); (b.images || []).forEach(function (i) { var x = figure(i); if (x) g.appendChild(x); }); return g.children.length ? [g] : [];
      case 'video':
        if (!YT.test(b.id || '')) return [];
        return [h('div', { class: 'pj-video' }, h('button', { class: 'pj-video-btn', type: 'button' },
          safeSrc(b.poster) ? h('img', { class: 'pj-video-poster', src: b.poster, alt: '' }) : null,
          h('span', { class: 'pj-video-play t-ui' }, h('span', { class: 'pj-video-tri' }), 'Play video')))];
      case 'link':
        if (!b.label || !A.u.isHttps(b.url)) return [];
        return [h('a', { class: 'pj-card', href: b.url, target: '_blank', rel: 'noopener noreferrer' },
          h('span', { class: 't-ui pj-card-label', text: b.label }), b.note ? h('span', { class: 't-p pj-card-note', text: b.note }) : null,
          h('span', { class: 't-p pj-card-host', text: new URL(b.url).hostname }))];
      case 'timeline':
        return [h('ol', { class: 'pj-timeline' }, (b.items || []).map(function (i) {
          return h('li', { class: 'pj-timeline-item' }, h('span', { class: 't-ui pj-timeline-label', text: i.label }), h('span', { class: 't-p', text: i.text }));
        }))];
      case 'callout':
        return [h('aside', { class: 'pj-callout' }, b.title ? h('strong', { class: 't-ui pj-callout-title', text: b.title }) : null, h('span', { class: 't-p', text: b.text }))];
      default: return [];
    }
  }
  function shimPage(container, project) {
    var main = h('main', { id: 'project', class: 'page ad-shim' });
    main.appendChild(h('header', { class: 'project-head' },
      h('h1', { class: 't-display project-title', text: project.title }),
      project.status ? h('p', { class: 't-label project-status', text: project.status }) : null,
      project.tagline ? h('p', { class: 'project-tagline', text: project.tagline }) : null));
    if (safeSrc(project.hero)) main.appendChild(h('img', { class: 'project-hero', src: project.hero, alt: '' }));
    var acts = h('div', { class: 'project-actions' });
    if (A.u.isHttps(project.itch)) acts.appendChild(h('a', { class: 't-ui project-btn', href: project.itch, target: '_blank', rel: 'noopener noreferrer', text: project.title + ' on itch.io' }));
    (project.links || []).forEach(function (l) { if (A.u.isHttps(l.url)) acts.appendChild(h('a', { class: 't-ui project-btn', href: l.url, target: '_blank', rel: 'noopener noreferrer', text: l.label })); });
    if (acts.children.length) main.appendChild(acts);
    var secs = h('div', { class: 'project-sections' }), toc = h('ul', { class: 'sb-toc project-toc' });
    (project.sections || []).forEach(function (s) {
      var head = h('h2', { class: 'pj-heading', id: 'ps-' + s.id, tabindex: '-1', text: s.title });
      var sec = h('section', { class: 'pj-section' }, head);
      (s.blocks || []).forEach(function (b) { shimBlock(b).forEach(function (n) { sec.appendChild(n); }); });
      secs.appendChild(sec);
      var a = h('a', { class: 'sb-toc-link', href: '#', text: s.title, on: { click: function (e) { e.preventDefault(); head.scrollIntoView(); } } });
      toc.appendChild(h('li', null, a));
    });
    if (project.sections && project.sections.length) {
      main.appendChild(h('div', { class: 'project-layout' },
        h('aside', { class: 'project-side', 'aria-label': 'Overview' }, h('div', { class: 'project-side-in' }, h('h2', { class: 't-h2', text: 'Overview' }), toc)), secs));
    }
    container.appendChild(main);
    return { destroy: function () { clear(container); } };
  }

  /* ---------- public ---------- */
  function render(project) {
    lastProject = project;
    if (!stage) return;
    var top = scroller.scrollTop;
    if (handle && handle.destroy) { try { handle.destroy(); } catch (e) { /* ignore */ } }
    handle = null;
    clear(stage);
    if (!project) { fit(); return; }
    usingShim = !hasEngine();
    try {
      handle = usingShim ? shimPage(stage, project) : window.Wiki.projects.renderPage(stage, project, { allowBlob: true });
    } catch (e) {
      clear(stage);
      stage.appendChild(h('p', { class: 'ad-pv-error', text: 'The preview could not be drawn: ' + (e && e.message ? e.message : 'unknown error') }));
    }
    fit();
    scroller.scrollTop = top;
    applySel();
  }

  function scheduleRender(project) {
    lastProject = project;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(function () { render(lastProject); });
  }

  /* ---------- click to select, width handle ---------- */
  var WIDTH_TYPES = { text: 1, list: 1, callout: 1, image: 1, gif: 1 };
  function blockNodes(si, bi) {
    var k = keptMap[si] ? keptMap[si].indexOf(bi) : -1;
    if (k < 0 || !stage) return [];
    var sec = stage.querySelector('.pj-section[data-sec="' + si + '"]');
    return sec ? Array.prototype.slice.call(sec.querySelectorAll('[data-blk="' + si + '.' + k + '"]')) : [];
  }
  function modelBlock(si, bi) {
    var p = A.store && A.store.project && A.store.project();
    return p && p.sections && p.sections[si] && p.sections[si].blocks[bi];
  }
  function applySel() {
    if (!stage) return;
    Array.prototype.forEach.call(stage.querySelectorAll('.ad-sel'), function (n) { n.classList.remove('ad-sel'); });
    if (grip && grip.parentNode) grip.parentNode.removeChild(grip);
    if (!sel) { if (badge) badge.hidden = true; return; }
    var nodes = blockNodes(sel.si, sel.bi), b = modelBlock(sel.si, sel.bi);
    nodes.forEach(function (n) { n.classList.add('ad-sel'); });
    if (badge) {
      var sec = A.store.project().sections[sel.si];
      badge.hidden = false;
      badge.textContent = 'You are editing: section ' + (sel.si + 1) + ' (' + ((sec && sec.title) || 'Untitled') + ') / ' + (A.u.BLOCK_TYPES[b && b.type] || 'block') + ' ' + (sel.bi + 1) + (nodes.length ? '' : ' (not shown until it is complete)');
    }
    if (nodes[0] && b && WIDTH_TYPES[b.type]) {
      var left = b.align === 'right';
      grip = h('span', { class: 'ad-grip-w' + (left ? ' is-left' : ''), title: 'Drag to set the width', 'aria-hidden': 'true' });
      grip.addEventListener('pointerdown', startDrag);
      nodes[0].appendChild(grip);
    }
  }
  function startDrag(e) {
    if (!sel) return;
    e.preventDefault(); e.stopPropagation();
    var nodes = blockNodes(sel.si, sel.bi), b = modelBlock(sel.si, sel.bi);
    if (!nodes[0] || !b) return;
    drag = { si: sel.si, bi: sel.bi, nodes: nodes, b: b, w: b.width || 100, img: b.type === 'image' || b.type === 'gif' };
    grip.setPointerCapture(e.pointerId);
    grip.addEventListener('pointermove', moveDrag);
    grip.addEventListener('pointerup', endDrag);
    grip.addEventListener('pointercancel', endDrag);
  }
  function moveDrag(e) {
    var d = drag; if (!d) return;
    var par = d.nodes[0].parentElement.getBoundingClientRect(), r = d.nodes[0].getBoundingClientRect();
    var px = e.clientX, w;
    if (d.b.align === 'right') w = (par.right - px) / par.width * 100;
    else if (d.b.align === 'center') w = 2 * Math.abs(px - (par.left + par.width / 2)) / par.width * 100;
    else w = (px - r.left) / par.width * 100;
    w = Math.max(20, Math.min(100, Math.round(w / 5) * 5));
    d.w = w;
    d.nodes.forEach(function (n) {
      if (d.img) { n.classList.add('is-w-custom'); n.style.width = w + '%'; } else n.style.maxWidth = w + '%';
    });
    if (badge) badge.textContent = 'Width ' + w + '%';
  }
  function endDrag(e) {
    var d = drag; drag = null;
    if (!d) return;
    if (grip) {
      grip.removeEventListener('pointermove', moveDrag); grip.removeEventListener('pointerup', endDrag); grip.removeEventListener('pointercancel', endDrag);
      try { grip.releasePointerCapture(e.pointerId); } catch (x) { /* ignore */ }
    }
    if (d.w >= 100) delete d.b.width; else d.b.width = d.w;
    A.store.changed(A.store.state.slug + ':s' + d.si + '.b' + d.bi + '.width', false);
    if (A.forms && A.forms.sync) A.forms.sync(d.si, d.bi);
  }
  function onStageClick(e) {
    if (drag) return;
    var blk = e.target.closest && e.target.closest('.pj-section [data-blk]');
    if (!blk || e.target.closest('.ad-grip-w')) return;
    var sec = blk.closest('.pj-section');
    var si = parseInt(sec.getAttribute('data-sec'), 10), k = parseInt(blk.getAttribute('data-blk').split('.')[1], 10);
    var bi = keptMap[si] && keptMap[si][k];
    if (isNaN(si) || bi === undefined) return;
    e.preventDefault(); e.stopPropagation(); // editing: a click selects, it does not open the lightbox or a link
    select(si, bi, { fromPreview: true });
  }
  function select(si, bi, o) {
    sel = { si: si, bi: bi };
    applySel();
    if (o && o.fromPreview && A.forms && A.forms.selectBlock) A.forms.selectBlock(si, bi);
    if (o && o.scroll) {
      var n = blockNodes(si, bi)[0];
      if (n) { var r = n.getBoundingClientRect(), sr = scroller.getBoundingClientRect(); if (r.top < sr.top + 40 || r.bottom > sr.bottom - 20) scroller.scrollTop += r.top - sr.top - 80; }
    }
  }
  function clearSel() { sel = null; applySel(); }

  function scrollToSection(id, title, index) {
    if (!stage) return;
    var t = id ? stage.querySelector('[id="ps-' + id + '"]') : null;
    if (!t) {
      var heads = Array.prototype.slice.call(stage.querySelectorAll('.pj-section > .pj-heading'));
      t = heads.filter(function (n) { return n.textContent.trim() === String(title || '').trim(); })[0] || heads[index] || null;
    }
    if (!t) return;
    var r = t.getBoundingClientRect(), s = scroller.getBoundingClientRect();
    scroller.scrollTop += r.top - s.top - 16;
  }

  /*
    The preview shows the page as it would be PUBLISHED, so anything incomplete or invalid (an empty new block, a bad
    address, an over-long text) is left out of the copy that is drawn instead of breaking the page.
  */
  function sanitize(p, errors) {
    var bad = {};
    errors.forEach(function (e) { if (e.slug === p.slug) bad[e.key] = true; });
    function has(prefix) { return Object.keys(bad).some(function (k) { return k === prefix || k.indexOf(prefix + '.') === 0; }); }
    if (bad.title) p.title = (p.title || '').trim() || 'Untitled project';
    ['status', 'tagline', 'itch', 'hero'].forEach(function (k) { if (bad[k]) delete p[k]; });
    if (p.facts) p.facts = p.facts.filter(function (f, i) { return !has('facts.' + i); });
    if (p.links) p.links = p.links.filter(function (l, i) { return !has('links.' + i); });
    if (bad.tools) delete p.tools;
    var used = {};
    p.sections = (p.sections || []).map(function (s, si) {
      if (bad['s' + si + '.title']) s.title = (s.title || '').trim() || 'Untitled section';
      if (bad['s' + si + '.id'] || used[s.id]) s.id = 'section-' + (si + 1);
      used[s.id] = true;
      if (bad['s' + si + '.tools']) delete s.tools;
      var kept = [];
      s.blocks = (s.blocks || []).filter(function (b, bi) {
        var bp = 's' + si + '.b' + bi, ok;
        if (b.type === 'gallery') {
          b.images = (b.images || []).filter(function (g, gi) { return !has(bp + '.g' + gi); });
          ok = b.images.length && !bad[bp + '.images'];
        } else if (b.type === 'timeline') {
          b.items = (b.items || []).filter(function (t, ti) { return !has(bp + '.t' + ti); });
          ok = b.items.length && !bad[bp + '.items'];
        } else ok = !has(bp);
        if (ok) kept.push(bi);
        return ok;
      });
      keptMap[si] = kept;
      return s;
    });
    return p;
  }

  A.preview = {
    sanitize: sanitize, select: select, clearSelection: clearSel, mount: mount, render: render, schedule: scheduleRender, fit: fit, scrollToSection: scrollToSection,
    usingShim: function () { return usingShim; },
    validateEngine: function (project) {
      if (window.Wiki && window.Wiki.projects && typeof window.Wiki.projects.validate === 'function') {
        try { return window.Wiki.projects.validate(project, { allowBlob: true }); } catch (e) { return { ok: false, errors: ['The page engine could not check this project.'] }; }
      }
      return null;
    }
  };
})();
