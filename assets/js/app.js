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
  const cardsEl = $('#cards');

  let articles = [];
  Wiki.article.init({ wiki, cards: cardsEl, compact: COMPACT });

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

  // Person bubble. The name shows as a tooltip on hover and keyboard focus (CSS, from data-name).
  // left/top are optional: omit them when the bubble sits in a flow layout.
  function avatar(size, name, left, top) {
    const a = el('span', 'avatar ' + size, initial(name));
    const full = String(name || '').trim();
    if (full) {
      a.dataset.name = full;
      a.tabIndex = 0;
      a.setAttribute('role', 'img');
      a.setAttribute('aria-label', full);
    }
    if (typeof left === 'number') a.style.left = left + 'px';
    if (typeof top === 'number') a.style.top = top + 'px';
    return a;
  }
  window.Wiki = window.Wiki || {};
  window.Wiki.util = { el, safeAsset, avatar };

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

  /* ---------- wiki page height ---------- */
  // The wiki is a fixed-height canvas; make it tall enough for the card grid (the article panel is a
  // viewport-fixed overlay, see assets/js/article.js). The fluid layout (< 1320px) uses auto height.
  function sizeWiki() {
    if (wiki.hidden) return;
    if (COMPACT.matches) { wiki.style.height = ''; return; }
    const bottom = Number(cardsEl.dataset.bottom || 0) + 85;
    wiki.style.height = Math.max(WIKI_MIN_HEIGHT, bottom) + 'px';
  }

  /* ---------- routing (instant) ---------- */
  let lastOnWiki;
  function route() {
    const parts = location.hash.replace(/^#/, '').split('/').filter(Boolean);
    if (window.Wiki.projects.route(parts)) return; // #/project/<slug> (assets/js/projects.js)
    const onWiki = parts[0] === 'wiki';
    const slug = onWiki ? parts[1] : undefined;
    const article = slug ? articles.find((a) => a.slug === slug) : undefined;

    portfolio.hidden = onWiki;
    wiki.hidden = !onWiki;
    // Switching between pages resets the scroll; opening/closing an article must not touch it.
    if (onWiki !== lastOnWiki) window.scrollTo(0, 0);
    lastOnWiki = onWiki;

    if (article) Wiki.article.open(article); else Wiki.article.close();
    sizeWiki();

    document.title = onWiki
      ? 'Risova game dev wikina' + (article ? ' – ' + article.title : '')
      : 'Richard Janiš – Game Dev';
    fit();
  }

  window.addEventListener('hashchange', route);
  COMPACT.addEventListener('change', () => { fit(); sizeWiki(); });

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
