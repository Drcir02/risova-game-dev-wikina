/*
  Portfolio + wiki shell.
  - Scales the 1920px design canvas to the viewport width.
  - Hash router (#/ portfolio, #/wiki wiki index, #/wiki/<slug> article panel, #/contribute submission form).
  - Screens switch INSTANTLY: no fades, no animation (the Figma prototype's Smart Animate is intentionally dropped).
  - All article text is inserted with textContent (never innerHTML).
*/
(() => {
  'use strict';

  const DESIGN_WIDTH = 1920;
  const COMPACT = window.matchMedia('(max-width: 1023px)'); // keep in sync with responsive.css
  const WIKI_MIN_HEIGHT = 1671;
  const PANEL_TOP = 147;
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
  const contribute = $('#contribute');
  const cardsEl = $('#cards');
  const toPortfolio = $('#to-portfolio');

  let articles = [];

  /* ---------- scale to viewport ---------- */
  // >= 1024px: the 1:1 design canvas is scaled to the viewport width.
  // <  1024px: the fluid single-column layout from responsive.css is used (no scaling).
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
      img.src = article.card;
      img.alt = '';
      a.append(img);
    } else {
      const frame = el('span', 'card-frame');
      const img = el('img', 'card-img');
      img.src = article.card || article.cover;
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

  function renderCards() {
    cardsEl.textContent = '';
    const bottoms = COLUMN_X.map(() => 0);
    SLOTS.forEach(([x, y]) => {
      const i = COLUMN_X.indexOf(x);
      bottoms[i] = Math.max(bottoms[i], y + CARD);
    });
    const placeCount = Math.max(SLOTS.length, articles.length);
    let lowest = 0;
    for (let i = 0; i < placeCount; i++) {
      const [x, y] = i < SLOTS.length ? SLOTS[i] : slotPosition(i, bottoms);
      if (i >= SLOTS.length) bottoms[COLUMN_X.indexOf(x)] = y + CARD;
      const article = articles[i];
      if (article) {
        cardsEl.append(cardNode(article, x, y));
      } else {
        const ph = el('div', 'card placeholder');
        ph.style.left = x + 'px';
        ph.style.top = y + 'px';
        cardsEl.append(ph);
      }
      lowest = Math.max(lowest, y + CARD);
    }
    cardsEl.dataset.bottom = String(lowest);
  }

  /* ---------- article panel ---------- */
  function renderArticle(article) {
    const cover = $('#a-cover');
    cover.src = article.cover;
    cover.alt = '';

    const author = $('#a-author');
    author.textContent = initial(article.author);
    author.title = article.author;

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
    const blocks = article.content || [];
    content.classList.toggle('is-placeholder', blocks.length === 0);
    if (blocks.length === 0) {
      content.append(el('span', 'placeholder-label', 'Volny content'));
    }
    blocks.forEach((block) => {
      if (block.type === 'text') {
        content.append(el('p', 't-p', block.text));
      } else if (block.type === 'image') {
        const img = el('img', 'a-image');
        img.src = block.src;
        img.alt = block.alt || '';
        content.append(img);
      }
    });

    const toc = $('#a-toc');
    toc.textContent = '';
    (article.steps || []).forEach((s) => toc.append(el('li', '', s)));
    $('.sb-scroll', panel).hidden = !(article.steps && article.steps.length);
  }

  /* ---------- wiki page height ---------- */
  // The wiki is a fixed-height canvas; make it tall enough for the card grid and for whichever panel is open
  // (article or contribute form), whose height depends on its content. Fluid layout (< 1024px) uses auto height.
  function sizeWiki() {
    if (wiki.hidden) return;
    if (COMPACT.matches) { wiki.style.height = ''; return; }
    const openPanel = !panel.hidden ? panel : !contribute.hidden ? contribute : null;
    const bottom = Number(cardsEl.dataset.bottom || 0) + 85;
    const panelBottom = openPanel ? PANEL_TOP + openPanel.offsetHeight : 0;
    wiki.style.height = Math.max(WIKI_MIN_HEIGHT, bottom, panelBottom) + 'px';
  }
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(sizeWiki);
    ro.observe(panel);
    ro.observe(contribute);
  }

  /* ---------- routing (instant) ---------- */
  function route() {
    const hash = location.hash.replace(/^#/, '');
    const parts = hash.split('/').filter(Boolean);
    const isWiki = parts[0] === 'wiki';
    const isContribute = parts[0] === 'contribute';
    const onWiki = isWiki || isContribute;
    const slug = isWiki ? parts[1] : undefined;
    const article = slug ? articles.find((a) => a.slug === slug) : undefined;
    const openPanel = article ? panel : isContribute ? contribute : null;

    portfolio.hidden = onWiki;
    wiki.hidden = !onWiki;
    panel.hidden = !article;
    contribute.hidden = !isContribute;
    wiki.classList.toggle('has-panel', !!openPanel);
    toPortfolio.style.visibility = openPanel ? 'hidden' : '';

    if (article) renderArticle(article);
    if (isContribute && window.Contribute && !contribute.dataset.mounted) {
      contribute.dataset.mounted = '1';
      window.Contribute.mount(contribute);
    }

    sizeWiki();

    document.title = onWiki
      ? 'Risova game dev wikina' + (article ? ' – ' + article.title : isContribute ? ' – Contribute' : '')
      : 'Richard Janiš – Game Dev';
    window.scrollTo(0, 0);
    fit();
  }

  document.addEventListener('click', (event) => {
    const link = event.target.closest('a[data-todo]');
    if (link) event.preventDefault(); // placeholder links: URLs are not in the design yet
  });
  window.addEventListener('hashchange', route);
  COMPACT.addEventListener('change', () => { fit(); sizeWiki(); });

  fetch('content/articles.json', { cache: 'no-cache' })
    .then((r) => (r.ok ? r.json() : { articles: [] }))
    .catch(() => ({ articles: [] }))
    .then((data) => {
      articles = Array.isArray(data.articles) ? data.articles : [];
      renderCards();
      route();
    });
})();
