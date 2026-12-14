/*
  Portfolio + wiki shell.
  - Scales the 1920px design canvas to the viewport width.
  - Hash router (#/ portfolio, #/wiki wiki index, #/wiki/<slug> article panel).
    The Contribute button opens contribute.html (the article editor).
  - Screens switch INSTANTLY: no fades, no animation (the Figma prototype's Smart Animate is intentionally dropped).
  - All article text is inserted with textContent / DOM APIs (never innerHTML); content blocks go through
    Wiki.blocks.render (assets/js/blocks.js), the same renderer the Contribute preview uses.
*/
(() => {
  'use strict';

  const DESIGN_WIDTH = 1920;
  // Below this width the fluid layout (responsive.css) replaces the scaled 1:1 canvas. 1320px is where the
  // smallest body text (16px in the design) still scales to ~11px. Keep in sync with responsive.css.
  const COMPACT = window.matchMedia('(max-width: 1319px)');
  const WIKI_MIN_HEIGHT = 1671;
  const PANEL_TOP = 147;
  const PANEL_MIN_HEIGHT = 1524;
  const PANEL_SIDEBAR_TOP = 411;
  const COLUMN_X = [85, 446, 807, 1168, 1529];
  const CARD = 307;
  const GAP = 54;
  // Slot positions taken from the Figma wiki grid, in reading order.
  const SLOTS = [
    [85, 773], [1529, 773], [807, 899], [446, 960], [1168, 1015], [1529, 1134], [85, 1147],
    [807, 1260], [446, 1321], [1168, 1376], [1529, 1495], [85, 1508], [807, 1621],
  ];

  const $ = (sel, root = document) => root.querySelector(sel);
  const stage = $('#stage');
  const portfolio = $('#portfolio');
  const wiki = $('#wiki');
  const panel = $('#article');
  const cardsEl = $('#cards');
  const toPortfolio = $('#to-portfolio');

  let articles = [];

  /* ---------- scale to viewport ---------- */
  // >= 1320px: the 1:1 design canvas is scaled to the viewport width.
  // <  1320px: the fluid single-column layout from responsive.css is used (no scaling).
  function fit() {
    stage.style.zoom = COMPACT.matches ? '1' : String(document.documentElement.clientWidth / DESIGN_WIDTH);
  }
  window.addEventListener('resize', fit);
  fit();

  /* ---------- helpers ---------- */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Asset paths come from content/articles.json; only accept our own article asset paths.
  const ASSET_RE = /^content\/articles\/[a-z0-9-]+\/[a-z0-9._\/-]+\.(webp|jpg|jpeg|png)$/;
  const SLUG_RE = /^[a-z0-9-]+$/;
  function safeAsset(path) {
    return typeof path === 'string' && ASSET_RE.test(path) && !path.includes('..') ? path : '';
  }

  function initial(name) {
    return (String(name || '').trim().charAt(0) || '?').toUpperCase();
  }

  function avatar(size, name, left, top) {
    const a = el('span', 'avatar ' + size, initial(name));
    a.style.left = left + 'px';
    a.style.top = top + 'px';
    return a;
  }

  /* ---------- wiki grid ---------- */
  function slotPosition(index, bottoms) {
    if (index < SLOTS.length) return SLOTS[index];
    // Past the designed slots: continue the staggered columns below the shortest one.
    let col = 0;
    COLUMN_X.forEach((x, i) => { if (bottoms[i] < bottoms[col]) col = i; });
    return [COLUMN_X[col], bottoms[col] + GAP];
  }

  function cardNode(article, x, y) {
    const a = el('a', 'card is-article');
    a.href = '#/wiki/' + article.slug;
    a.style.left = x + 'px';
    a.style.top = y + 'px';
    a.setAttribute('aria-label', article.title);

    if (article.cardBaked && article.card) {
      // The sample card from the design: photo, gradient, title and tool icons are one picture.
      const img = el('img', 'card-img');
      img.src = safeAsset(article.card);
      img.alt = '';
      a.append(img);
    } else {
      const frame = el('span', 'card-frame');
      const img = el('img', 'card-img');
      img.src = safeAsset(article.card) || safeAsset(article.cover);
      img.alt = '';
      frame.append(img, el('span', 'card-shade'), el('span', 't-h2 card-title', article.title));
      a.append(frame);
    }
    a.append(avatar('lg', article.author, -18, 267));
    if (article.contributors && article.contributors.length) {
      a.append(avatar('sm', article.contributors[0], 54, 284));
    }
    return a;
  }

  // "Share your knowledge" tile: links to the Contribute page.
  function ctaNode(x, y) {
    const a = el('a', 'card is-cta');
    a.href = 'contribute.html';
    a.style.left = x + 'px';
    a.style.top = y + 'px';
    a.setAttribute('aria-labelledby', 'cta-title');
    a.setAttribute('aria-describedby', 'cta-text');
    const plus = el('span', 'cta-plus');
    plus.setAttribute('aria-hidden', 'true');
    const title = el('span', 't-h2', 'Share your knowledge');
    title.id = 'cta-title';
    const text = el('span', 't-p', 'A community wiki by devs, for devs. Write an article and, once it has been read and approved, it appears here.');
    text.id = 'cta-text';
    a.append(plus, title, text);
    return a;
  }

  function renderCards() {
    cardsEl.textContent = '';
    const bottoms = COLUMN_X.map(() => 0);
    SLOTS.forEach(([x, y]) => {
      const i = COLUMN_X.indexOf(x);
      bottoms[i] = Math.max(bottoms[i], y + CARD);
    });
    let lowest = 0;
    // One tile per article (no empty placeholders), then exactly one call-to-action tile in the next free slot.
    for (let i = 0; i <= articles.length; i++) {
      const [x, y] = i < SLOTS.length ? SLOTS[i] : slotPosition(i, bottoms);
      if (i >= SLOTS.length) bottoms[COLUMN_X.indexOf(x)] = y + CARD;
      cardsEl.append(i < articles.length ? cardNode(articles[i], x, y) : ctaNode(x, y));
      lowest = Math.max(lowest, y + CARD);
    }
    cardsEl.dataset.bottom = String(lowest);
  }

  /* ---------- article panel ---------- */
  function renderArticle(article) {
    const cover = $('#a-cover');
    cover.src = safeAsset(article.cover);
    cover.alt = '';

    const author = $('#a-author');
    author.textContent = initial(article.author);
    author.title = article.author || '';

    const contributors = $('#a-contributors');
    contributors.textContent = '';
    (article.contributors || []).forEach((name, i) => {
      const a = avatar('sm', name, 283 + i * 55, 395);
      a.title = name;
      contributors.append(a);
    });

    $('#a-title').textContent = article.title;
    $('#a-intro').textContent = article.intro || '';
    $('#a-result').textContent = article.result || '';

    const content = $('#a-content');
    content.textContent = '';
    const blocks = Array.isArray(article.content) ? article.content : [];
    content.classList.toggle('is-placeholder', blocks.length === 0);
    if (blocks.length === 0) {
      content.append(el('span', 'placeholder-label', 'Volny content'));
    } else if (window.Wiki && window.Wiki.blocks) {
      window.Wiki.blocks.render(content, blocks);
    }

    // Sidebar: "Files & Refferences" links (https only), "Apps used", table of contents (= heading texts).
    const files = $('#a-files');
    files.textContent = '';
    (Array.isArray(article.files) ? article.files : []).slice(0, 8).forEach((f) => {
      let url;
      try { url = new URL(f && f.url); } catch (e) { return; }
      if (url.protocol !== 'https:' || url.username || url.password) return;
      const link = el('a', 't-link', String((f && f.label) || url.hostname).slice(0, 60));
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer nofollow ugc';
      const li = el('li', '');
      li.append(link);
      files.append(li);
    });
    const apps = $('#a-apps');
    apps.textContent = '';
    (Array.isArray(article.apps) ? article.apps : []).slice(0, 8).forEach((name) => apps.append(el('li', '', String(name).slice(0, 40))));

    const toc = $('#a-toc');
    toc.textContent = '';
    const steps = Array.isArray(article.steps) ? article.steps : [];
    steps.slice(0, 40).forEach((step) => toc.append(el('li', '', String(step))));
    $('.sb-scroll', panel).hidden = steps.length === 0;

    fitPanel();
  }

  // The black sidebar is absolutely positioned (as in the design); make the panel at least as tall as it.
  function fitPanel() {
    panel.style.minHeight = '';
    if (COMPACT.matches) return;
    const need = PANEL_SIDEBAR_TOP + $('.sidebar', panel).scrollHeight;
    if (need > PANEL_MIN_HEIGHT) panel.style.minHeight = need + 'px';
  }

  /* ---------- wiki page height ---------- */
  // The wiki is a fixed-height canvas; make it tall enough for the card grid and for the open article panel,
  // whose height depends on its content. The fluid layout (< 1320px) uses auto height.
  function sizeWiki() {
    if (wiki.hidden) return;
    if (COMPACT.matches) { wiki.style.height = ''; return; }
    const bottom = Number(cardsEl.dataset.bottom || 0) + 85;
    const panelBottom = !panel.hidden ? PANEL_TOP + panel.offsetHeight : 0;
    wiki.style.height = Math.max(WIKI_MIN_HEIGHT, bottom, panelBottom) + 'px';
  }
  if (window.ResizeObserver) new ResizeObserver(sizeWiki).observe(panel);

  /* ---------- routing (instant) ---------- */
  function route() {
    const parts = location.hash.replace(/^#/, '').split('/').filter(Boolean);
    if (window.Wiki.projects.route(parts)) return; // #/project/<slug> (assets/js/projects.js)
    const onWiki = parts[0] === 'wiki';
    const slug = onWiki ? parts[1] : undefined;
    const article = slug ? articles.find((a) => a.slug === slug) : undefined;

    portfolio.hidden = onWiki;
    wiki.hidden = !onWiki;
    panel.hidden = !article;
    wiki.classList.toggle('has-panel', !!article);
    toPortfolio.style.visibility = article ? 'hidden' : '';

    if (article) renderArticle(article);
    sizeWiki();

    document.title = onWiki
      ? 'Risova game dev wikina' + (article ? ' – ' + article.title : '')
      : 'Richard Janiš – Game Dev';
    window.scrollTo(0, 0);
    fit();
  }

  window.addEventListener('hashchange', route);
  COMPACT.addEventListener('change', () => { fit(); if (!panel.hidden) fitPanel(); sizeWiki(); });

  fetch('content/articles.json', { cache: 'no-cache' })
    .then((r) => (r.ok ? r.json() : { articles: [] }))
    .catch(() => ({ articles: [] }))
    .then((data) => {
      articles = (Array.isArray(data.articles) ? data.articles : [])
        .filter((a) => a && SLUG_RE.test(a.slug) && safeAsset(a.cover) && typeof a.title === 'string');
      renderCards();
      window.Wiki.projects.ready.then(route);
    });
})();
