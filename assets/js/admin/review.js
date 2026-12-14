/*
  Admin.review - the "Review" area of the admin page:
    - submitted articles (open pull requests): list, detail with a preview that looks like the live wiki page,
      Approve (merge) and Reject (close, optional reason), each with an in-page confirm step
    - "Waiting editor changes" (open pull requests made by the project editor)
    - published articles, with a Remove button (in-page confirm)
  Talks to the Worker through Admin.api (submissions, submission, approve, reject, removeArticle).
  No innerHTML anywhere, no browser dialogs, no transitions: every state change is instant.
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};
  var u = A.u, h = u.h;

  var REASON_MAX = 500;
  var RAW_HOST = 'raw.githubusercontent.com';
  var SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

  var root = null;
  var R = blank();
  var toastTimer = 0, seq = 0, focusKey = '';

  function blank() {
    return {
      items: [], editorPrs: [], articles: [], loaded: false, loading: false, error: '',
      view: 'list', pr: 0, sel: null, detail: null, detailLoading: false, detailError: '',
      confirm: '', reason: '', busy: '', actionError: null,
      removeSlug: '', removeError: null, proposed: {}, justPublished: {}
    };
  }

  function $(id) { return document.getElementById(id); }
  function say(text) {
    var live = $('live');
    if (!live) return;
    live.textContent = '';
    setTimeout(function () { live.textContent = text; }, 30);
  }

  /* ---------- small helpers ---------- */

  function httpsUrl(v) {
    if (typeof v !== 'string' || v.length > 500) return '';
    try { var x = new URL(v); return x.protocol === 'https:' && !x.username && !x.password ? x.href : ''; } catch (e) { return ''; }
  }
  /* a picture URL the preview may load: the pull request's raw files, or this site's own address */
  function pictureUrl(v) {
    if (typeof v !== 'string' || v.length > 700) return '';
    try {
      var x = new URL(v);
      if (x.username || x.password) return '';
      if (x.protocol === 'https:' && x.hostname === RAW_HOST) return x.href;
      if (x.origin === location.origin) return x.href;
    } catch (e) { /* fall through */ }
    return '';
  }
  function fmtDate(v) {
    var t = Date.parse(v);
    if (!t) return '';
    var d = new Date(t);
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) + ' ' +
      d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  function num(v) { return typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0; }
  function str(v, max) { return typeof v === 'string' ? v.slice(0, max || 400) : ''; }
  function totalSize(files) { return (files || []).reduce(function (t, f) { return t + num(f && f.size); }, 0); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function unauthorized(err) { return !!err && err.status === 401; }

  function describe(err) {
    var s = err && err.status;
    if (s === 429) return 'The server asks you to wait ' + (err.retryAfter ? u.fmtWait(err.retryAfter) : 'a little') + ' before trying again.';
    if (s === 413) return 'The server refused this because it is too big.';
    if (s === 503) return 'This is not available right now (the server is busy or paused). Try again in a minute.';
    if (s === 404) return 'That item no longer exists. It may have been closed or changed on GitHub. Refresh the list.';
    if (s === 409) return (err.message || 'This changed in the meantime.') + ' Refresh the list and try again.';
    if (s === 0) return (err && err.message) || 'The server could not be reached. Check your connection and try again.';
    return ((err && err.message) || 'The server answered with an error') + '. Try again in a moment.';
  }

  /* ---------- checks -> one chip ---------- */

  function checkWord(v) {
    var s = String(v || '').toLowerCase();
    if (/fail|error|reject|cancel|timed|denied|red|bad|action_required/.test(s)) return 'bad';
    if (/pend|queue|progress|running|wait|expected|unknown_running/.test(s)) return 'wait';
    if (/succ|pass|ok|green|good|neutral|skipped|complete/.test(s)) return 'ok';
    return '';
  }
  function checkInfo(checks) {
    var kind = '';
    if (typeof checks === 'string') kind = checkWord(checks);
    else if (typeof checks === 'boolean') kind = checks ? 'ok' : 'bad';
    else if (Array.isArray(checks)) {
      var kinds = checks.map(function (c) { return typeof c === 'string' ? checkWord(c) : c && typeof c === 'object' ? checkInfo(c).kind : ''; });
      kind = kinds.indexOf('bad') >= 0 ? 'bad' : kinds.indexOf('wait') >= 0 ? 'wait' : kinds.indexOf('ok') >= 0 ? 'ok' : '';
    } else if (checks && typeof checks === 'object') {
      if (checks.passed === true || checks.ok === true) kind = 'ok';
      else if (checks.passed === false || checks.ok === false) kind = 'bad';
      else kind = checkWord(checks.state) || checkWord(checks.status) || checkWord(checks.conclusion) || checkWord(checks.result);
      if (!kind && Array.isArray(checks.items)) kind = checkInfo(checks.items).kind;
    }
    var label = kind === 'ok' ? 'Checks passed' : kind === 'bad' ? 'Checks failed' : kind === 'wait' ? 'Checks running' : 'No check result';
    var mark = kind === 'ok' ? '✓ ' : kind === 'bad' ? '✕ ' : kind === 'wait' ? '… ' : '- ';
    return { kind: kind || 'none', label: label, text: mark + label };
  }
  function chip(checks) {
    var c = checkInfo(checks);
    return h('span', { class: 'ad-st is-' + c.kind, text: c.text });
  }

  /* ---------- toast ---------- */

  function hideToast() { clearTimeout(toastTimer); $('rv-toast').hidden = true; }
  function toast(text, link) {
    $('rv-toast-text').textContent = text;
    var a = $('rv-toast-link'), href = link && httpsUrl(link.href);
    a.hidden = !href;
    if (href) { a.href = href; a.textContent = link.label || 'Open'; }
    $('rv-toast').hidden = false;
    clearTimeout(toastTimer);
    if (!href) toastTimer = setTimeout(hideToast, 12000);
    say(text + (href ? ' ' + (link.label || '') : ''));
  }

  /* ---------- data ---------- */

  function normItem(x) {
    if (!x || typeof x !== 'object' || !Number.isInteger(x.pr)) return null;
    return {
      pr: x.pr, title: str(x.title, 200) || ('Pull request #' + x.pr), createdAt: str(x.createdAt, 40), author: str(x.author, 80),
      slug: str(x.slug, 100), files: (Array.isArray(x.files) ? x.files : []).filter(function (f) { return f && typeof f.path === 'string'; })
        .map(function (f) { return { path: f.path.slice(0, 300), size: num(f.size) }; }), checks: x.checks
    };
  }

  function updateBadge() {
    var b = $('review-badge');
    var n = R.items.length;
    u.clear(b);
    if (!R.loaded || !n) { b.hidden = true; return; }
    b.hidden = false;
    b.appendChild(document.createTextNode(String(n)));
    b.appendChild(h('span', { class: 'ad-vh', text: n === 1 ? ' submission waiting' : ' submissions waiting' }));
  }

  async function load(quiet) {
    if (R.loading) return;
    R.loading = true;
    if (!quiet) { R.error = ''; render(); }
    try {
      var d = await A.api.submissions();
      R.items = (Array.isArray(d.items) ? d.items : []).map(normItem).filter(Boolean);
      R.editorPrs = (Array.isArray(d.editorPrs) ? d.editorPrs : []).filter(function (p) { return p && typeof p === 'object' && Number.isInteger(p.pr); })
        .map(function (p) { return { pr: p.pr, title: str(p.title, 200) || ('Pull request #' + p.pr), url: httpsUrl(p.url) }; });
      R.articles = (Array.isArray(d.articles) ? d.articles : []).filter(function (a) { return a && typeof a.slug === 'string' && SLUG_RE.test(a.slug); })
        .map(function (a) { return { slug: a.slug, title: str(a.title, 200) || a.slug, path: str(a.path, 300), updatedAt: str(a.updatedAt, 40) }; });
      R.loaded = true; R.error = '';
    } catch (err) {
      R.loading = false;
      if (unauthorized(err)) { return; }
      if (!quiet || !R.loaded) R.error = describe(err);
      updateBadge(); render();
      return;
    }
    R.loading = false;
    updateBadge();
    render();
  }

  async function openDetail(item) {
    var mine = ++seq;
    R.view = 'detail'; R.pr = item.pr; R.sel = item; R.detail = null; R.detailLoading = true; R.detailError = '';
    R.confirm = ''; R.reason = ''; R.actionError = null; R.busy = '';
    focusKey = 'detail-h';
    render();
    try {
      var d = await A.api.submission(item.pr);
      if (mine !== seq) return;
      R.detail = {
        pr: item.pr, title: str(d.title, 200) || item.title, body: str(d.body, 20000),
        article: d.article && typeof d.article === 'object' ? d.article : null,
        images: (Array.isArray(d.images) ? d.images : []).filter(function (i) { return i && typeof i.path === 'string'; })
          .map(function (i) { return { path: i.path, size: num(i.size), url: pictureUrl(i.url) }; })
      };
      R.detailLoading = false;
    } catch (err) {
      if (mine !== seq) return;
      R.detailLoading = false;
      if (unauthorized(err)) return;
      R.detailError = describe(err);
    }
    focusKey = 'detail-h';
    render();
  }

  function backToList(focusPr) {
    seq++;
    R.view = 'list'; R.detail = null; R.sel = null; R.confirm = ''; R.reason = ''; R.actionError = null; R.detailError = ''; R.busy = '';
    focusKey = focusPr ? 'open-' + focusPr : 'list-h';
    render();
  }

  function dropItem(pr) {
    R.items = R.items.filter(function (i) { return i.pr !== pr; });
    updateBadge();
  }

  async function doApprove() {
    if (R.busy) return;
    var item = R.sel;
    R.busy = 'approve'; R.actionError = null; render();
    try {
      await A.api.approve(item.pr);
    } catch (err) {
      R.busy = '';
      if (unauthorized(err)) { render(); return; }
      R.confirm = '';
      if (err && err.status === 409 && err.code === 'merge_blocked') {
        R.actionError = { blocked: true, text: err.message || '', url: httpsUrl(err.url) };
        say('GitHub does not allow the merge yet.');
      } else {
        R.actionError = { text: describe(err) };
        say(R.actionError.text);
      }
      focusKey = 'action-error';
      render();
      return;
    }
    R.busy = '';
    dropItem(item.pr);
    if (item.slug && SLUG_RE.test(item.slug) && !R.articles.some(function (a) { return a.slug === item.slug; })) {
      R.articles.unshift({ slug: item.slug, title: (R.detail && R.detail.article && str(R.detail.article.title, 200)) || item.title, path: '', updatedAt: new Date().toISOString() });
      R.justPublished[item.slug] = true;
    }
    toast('Published: the site updates in about a minute');
    backToList(0);
  }

  async function doReject() {
    if (R.busy) return;
    var item = R.sel, reason = R.reason.trim();
    R.busy = 'reject'; R.actionError = null; render();
    try {
      await A.api.reject(item.pr, reason);
    } catch (err) {
      R.busy = '';
      if (unauthorized(err)) { render(); return; }
      R.actionError = { text: describe(err) };
      say(R.actionError.text);
      focusKey = 'action-error';
      render();
      return;
    }
    R.busy = '';
    dropItem(item.pr);
    toast('Rejected: the submission was closed and removed from the list');
    backToList(0);
  }

  async function doRemove(article) {
    if (R.busy) return;
    R.busy = 'remove'; R.removeError = null; render();
    var res;
    try {
      var st = await A.api.state();
      res = await A.api.removeArticle(article.slug, st.commit);
    } catch (err) {
      R.busy = '';
      if (unauthorized(err)) { render(); return; }
      R.removeError = { slug: article.slug, text: err && err.status === 409 && err.code !== 'merge_blocked' ? 'The site changed while you were deciding. Nothing was removed; press Remove and confirm again.' : describe(err) };
      R.removeSlug = '';
      focusKey = 'remove-error-' + article.slug;
      say(R.removeError.text);
      render();
      return;
    }
    R.busy = ''; R.removeSlug = '';
    if (res && res.mode === 'pr') {
      var url = httpsUrl(res.url);
      R.proposed[article.slug] = { pr: res.pr || 0, url: url };
      if (res.pr) R.editorPrs.unshift({ pr: res.pr, title: 'Remove the article "' + article.title + '"', url: url });
      toast('Opened a pull request; merge it on GitHub to remove the article', url ? { href: url, label: 'Open the pull request' } : null);
    } else {
      R.articles = R.articles.filter(function (a) { return a.slug !== article.slug; });
      toast('Removed, the site updates in about a minute');
    }
    focusKey = 'articles-h';
    render();
  }

  /* ---------- preview: the article as the wiki page shows it ---------- */

  function initial(name) { var c = Array.from(String(name || '').trim())[0]; return c ? c.toUpperCase() : 'A'; }

  function buildPreview(article, images) {
    var missing = 0;
    var byPath = {}, byName = {};
    images.forEach(function (i) {
      if (!i.url) return;
      byPath[i.path] = i.url;
      var name = i.path.split('/').pop();
      if (!byName[name]) byName[name] = i.url; else byName[name] = '-';
    });
    function find(src) {
      if (byPath[src]) return byPath[src];
      var n = String(src).split('/').pop();
      return byName[n] && byName[n] !== '-' ? byName[n] : '';
    }

    var cover = typeof article.cover === 'string' ? find(article.cover) : '';
    var blocks = Array.isArray(article.content) ? article.content : [];
    var content = h('div', { class: 'ad-rv-content' });
    var shown = 0;
    if (A.u && window.Wiki && window.Wiki.blocks) {
      shown = window.Wiki.blocks.render(content, blocks, {
        imageUrl: function (src) { var url = find(src); if (!url) missing++; return url; }
      });
    }
    Array.prototype.forEach.call(content.querySelectorAll('img'), function (img) {
      img.addEventListener('error', function () { img.classList.add('is-broken'); img.alt = img.alt || 'Picture could not be loaded'; });
    });

    var contributors = (Array.isArray(article.contributors) ? article.contributors : []).filter(function (c) { return typeof c === 'string' && c.trim(); }).slice(0, 8);
    var byline = h('div', { class: 'ad-rv-byline' },
      h('span', { class: 'avatar lg ad-rv-avatar', 'aria-hidden': 'true', text: initial(article.author) }),
      h('span', { class: 't-label', text: 'Author' }),
      h('span', { class: 'ad-rv-author', text: str(article.author, 80) || 'Anonymous' }));
    if (contributors.length) {
      byline.appendChild(h('span', { class: 't-label', text: 'Contributors' }));
      contributors.forEach(function (c) { byline.appendChild(h('span', { class: 'avatar sm ad-rv-avatar', title: c, text: initial(c) })); });
    }

    var files = (Array.isArray(article.files) ? article.files : []).slice(0, 8).map(function (f) {
      var url = httpsUrl(f && f.url);
      if (!url) return null;
      return h('li', {}, h('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow ugc', text: str(f.label, 60) || new URL(url).hostname }));
    }).filter(Boolean);
    var apps = (Array.isArray(article.apps) ? article.apps : []).slice(0, 8).filter(function (a) { return typeof a === 'string' && a.trim(); })
      .map(function (a) { return h('li', { text: a.slice(0, 40) }); });
    var heads = window.Wiki && window.Wiki.blocks ? window.Wiki.blocks.headings(blocks) : [];
    var toc = [h('li', { text: 'Introduction' })].concat(heads.map(function (t) { return h('li', { text: t }); }), [h('li', { text: 'Result' })]);

    var node = h('article', { class: 'ad-rv', 'aria-label': 'Preview of the article' },
      cover ? h('img', { class: 'ad-rv-cover', src: cover, alt: '' }) : h('div', { class: 'ad-rv-cover is-empty', text: 'No cover picture' }),
      h('div', { class: 'ad-rv-main' },
        byline,
        h('h3', { class: 'ad-rv-title', text: str(article.title, 200) || 'Untitled' }),
        h('section', { class: 'ad-rv-sec' }, h('h4', { class: 't-h2', text: 'Introduction (What this solves/Teaches)' }), h('div', { class: 't-p ad-rv-text', text: str(article.intro, 3000) })),
        content,
        h('section', { class: 'ad-rv-sec' }, h('h4', { class: 't-h2', text: 'Result (Output of this, presentable screen of before after if possible)' }), h('div', { class: 't-p ad-rv-text', text: str(article.result, 3000) }))),
      h('aside', { class: 'ad-rv-side', 'aria-label': 'Files, apps and contents' },
        files.length ? h('section', { class: 'ad-rv-sb' }, h('h4', { class: 't-h2', text: 'Files & Refferences' }), h('ul', { class: 'ad-rv-links' }, files)) : null,
        apps.length ? h('section', { class: 'ad-rv-sb' }, h('h4', { class: 't-h2', text: 'Apps used' }), h('ul', { class: 'ad-rv-links' }, apps)) : null,
        h('section', { class: 'ad-rv-sb' }, h('h4', { class: 't-h2', text: 'Overview & links' }), h('ul', { class: 'ad-rv-toc' }, toc))));
    return { node: node, missing: missing, blocks: blocks.length, shown: shown };
  }

  /* ---------- views ---------- */

  function btn(label, opts) {
    opts = opts || {};
    var b = h('button', { type: 'button', class: 'ad-btn' + (opts.cls ? ' ' + opts.cls : ''), text: label });
    if (opts.focus) b.setAttribute('data-focus', opts.focus);
    if (opts.label) b.setAttribute('aria-label', opts.label);
    var off = !!R.busy || opts.off;
    if (off) b.setAttribute('aria-disabled', 'true');
    b.addEventListener('click', function () { if (R.busy || opts.off) return; opts.on(); });
    return b;
  }

  function banner(text, extra, key, kind) {
    return h('div', { class: 'ad-rv-msg' + (kind === 'ok' ? ' is-ok' : ''), role: 'alert', tabindex: '-1', 'data-focus': key }, h('p', { text: text }), extra || null);
  }

  function itemRow(it) {
    var size = totalSize(it.files);
    var meta = ['#' + it.pr, it.slug ? 'slug: ' + it.slug : '', fmtDate(it.createdAt), it.files.length ? plural(it.files.length, 'file', 'files') + (size ? ', ' + u.fmtBytes(size) : '') : '', it.author ? 'by ' + it.author : '']
      .filter(Boolean).join('  ·  ');
    return h('li', { class: 'ad-rv-item' },
      h('div', { class: 'ad-rv-item-main' },
        h('h3', { class: 'ad-rv-item-title', text: it.title }),
        h('p', { class: 'ad-rv-meta', text: meta }),
        chip(it.checks)),
      btn('Open', { cls: 'is-primary', focus: 'open-' + it.pr, label: 'Open submission: ' + it.title, on: function () { openDetail(it); } }));
  }

  function articleRow(a) {
    var prop = R.proposed[a.slug];
    var live = './#/wiki/' + encodeURIComponent(a.slug);
    var meta = ['slug: ' + a.slug, a.updatedAt ? 'updated ' + fmtDate(a.updatedAt) : '', R.justPublished[a.slug] ? 'just published (the site updates in about a minute)' : ''].filter(Boolean).join('  ·  ');
    var li = h('li', { class: 'ad-rv-item is-col' },
      h('div', { class: 'ad-rv-row' },
        h('div', { class: 'ad-rv-item-main' },
          h('h3', { class: 'ad-rv-item-title', text: a.title }),
          h('p', { class: 'ad-rv-meta', text: meta })),
        h('div', { class: 'ad-rv-acts' },
          h('a', { class: 'ad-btn', href: live, target: '_blank', rel: 'noopener', text: 'View on the wiki', 'aria-label': 'View on the wiki: ' + a.title }),
          prop ? null : btn('Remove', { cls: 'is-danger', focus: 'remove-' + a.slug, label: 'Remove the article: ' + a.title, on: function () { R.removeSlug = a.slug; R.removeError = null; focusKey = 'remove-confirm'; render(); } }))));
    if (prop) {
      li.appendChild(h('p', { class: 'ad-rv-note' }, 'Removal proposed: merge the pull request on GitHub to remove it. ',
        prop.url ? h('a', { href: prop.url, target: '_blank', rel: 'noopener noreferrer', text: 'Open pull request' + (prop.pr ? ' #' + prop.pr : '') }) : null));
    }
    if (R.removeError && R.removeError.slug === a.slug) li.appendChild(banner(R.removeError.text, null, 'remove-error-' + a.slug));
    if (R.removeSlug === a.slug) {
      var box = h('div', { class: 'ad-rv-confirm is-danger', role: 'group', tabindex: '-1', 'data-focus': 'remove-confirm', 'aria-label': 'Confirm removal' },
        h('p', {}, h('strong', { text: 'Remove "' + a.title + '" permanently?' })),
        h('p', { text: 'It disappears from the wiki. This cannot be undone from the editor.' }),
        h('div', { class: 'ad-dlg-actions' },
          btn(R.busy === 'remove' ? 'Removing...' : 'Remove permanently', { cls: 'is-danger', on: function () { doRemove(a); } }),
          btn('Cancel', { on: function () { R.removeSlug = ''; focusKey = 'remove-' + a.slug; render(); } })));
      box.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !R.busy) { R.removeSlug = ''; focusKey = 'remove-' + a.slug; render(); } });
      li.appendChild(box);
    }
    return li;
  }

  function renderList() {
    var n = R.items.length;
    var out = [];
    var subHead = h('div', { class: 'ad-card-head' },
      h('h2', { class: 'ad-h2', id: 'list-h', tabindex: '-1', 'data-focus': 'list-h', text: 'Submissions waiting' + (R.loaded ? ' (' + n + ')' : '') }),
      btn(R.loading ? 'Refreshing...' : 'Refresh', { cls: 'is-small', off: R.loading, on: function () { focusKey = ''; load(false); } }));
    var body;
    if (R.loading && !R.loaded) body = h('p', { class: 'ad-rv-state', role: 'status', text: 'Loading submissions...' });
    else if (R.error && !R.loaded) body = h('div', { class: 'ad-rv-state' }, banner('The submissions could not be loaded. ' + R.error, null, 'list-error'), btn('Try again', { on: function () { load(false); } }));
    else {
      body = [];
      if (R.error) body.push(banner('The list could not be refreshed. ' + R.error, null, 'list-error'));
      body.push(n ? h('ul', { class: 'ad-rv-list' }, R.items.map(itemRow)) : h('p', { class: 'ad-rv-state', text: 'No submissions are waiting for review.' }));
    }
    out.push(h('section', { class: 'ad-card', 'aria-labelledby': 'list-h' }, subHead, body));

    if (R.loaded && R.editorPrs.length) {
      out.push(h('section', { class: 'ad-card', 'aria-labelledby': 'editor-h' },
        h('h2', { class: 'ad-h2', id: 'editor-h', text: 'Waiting editor changes (' + R.editorPrs.length + ')' }),
        h('p', { class: 'ad-hint', text: 'Changes made in the project editor that wait for a merge on GitHub.' }),
        h('ul', { class: 'ad-rv-list' }, R.editorPrs.map(function (p) {
          return h('li', { class: 'ad-rv-item' }, h('div', { class: 'ad-rv-item-main' },
            p.url ? h('a', { class: 'ad-rv-pr', href: p.url, target: '_blank', rel: 'noopener noreferrer', text: '#' + p.pr + ' ' + p.title }) : h('span', { class: 'ad-rv-pr', text: '#' + p.pr + ' ' + p.title })));
        }))));
    }

    if (R.loaded) {
      out.push(h('section', { class: 'ad-card', 'aria-labelledby': 'articles-h' },
        h('h2', { class: 'ad-h2', id: 'articles-h', tabindex: '-1', 'data-focus': 'articles-h', text: 'Published articles (' + R.articles.length + ')' }),
        R.articles.length ? h('ul', { class: 'ad-rv-list' }, R.articles.map(articleRow)) : h('p', { class: 'ad-rv-state', text: 'No articles are published yet.' })));
    }
    return out;
  }

  function factRow(k, v) { return [h('dt', { text: k }), h('dd', {}, v)]; }

  function renderDetail() {
    var it = R.sel, d = R.detail;
    var out = [];
    var back = function (label) { return btn(label || 'Back to the list', { on: function () { backToList(it.pr); } }); };

    var head = h('div', { class: 'ad-card' },
      h('div', { class: 'ad-card-head' },
        h('h2', { class: 'ad-h2', tabindex: '-1', 'data-focus': 'detail-h', id: 'detail-h', text: (d && d.title) || it.title }),
        back()));
    out.push(head);

    if (R.detailLoading) { head.appendChild(h('p', { class: 'ad-rv-state', role: 'status', text: 'Loading the submission...' })); return out; }
    if (R.detailError) {
      head.appendChild(banner('The submission could not be loaded. ' + R.detailError, null, 'detail-error'));
      head.appendChild(h('div', { class: 'ad-dlg-actions' }, btn('Try again', { on: function () { openDetail(it); } })));
      return out;
    }

    /* facts */
    var files = it.files.length ? it.files : d.images.map(function (i) { return { path: i.path, size: i.size }; });
    var dl = h('dl', { class: 'ad-rv-facts' },
      factRow('Pull request', '#' + it.pr), factRow('Slug', it.slug || '-'), factRow('Author', it.author || str(d.article && d.article.author, 80) || '-'),
      factRow('Submitted', fmtDate(it.createdAt) || '-'), factRow('Checks', chip(it.checks)),
      factRow('Files', plural(files.length, 'file', 'files') + (totalSize(files) ? ', ' + u.fmtBytes(totalSize(files)) : '') + ' (' + plural(d.images.length, 'picture', 'pictures') + ')'));
    head.appendChild(dl);
    if (files.length) {
      head.appendChild(h('details', { class: 'ad-details' }, h('summary', { text: 'Show the files' }),
        h('ul', { class: 'ad-unused' }, files.map(function (f) { return h('li', { text: f.path + (f.size ? ' (' + u.fmtBytes(f.size) + ')' : '') }); }))));
    }
    if (d.body) {
      head.appendChild(h('details', { class: 'ad-details' }, h('summary', { text: 'Show the pull request text' }), h('pre', { class: 'ad-rv-body', text: d.body })));
    }

    /* actions */
    var err = R.actionError;
    if (err) {
      if (err.blocked) {
        head.appendChild(h('div', { class: 'ad-rv-msg', role: 'alert', tabindex: '-1', 'data-focus': 'action-error' },
          h('p', {}, h('strong', { text: 'GitHub does not allow the merge yet. ' }), 'Merge it on GitHub: the editor cannot merge until GitHub allows it.'),
          err.text ? h('p', { text: err.text }) : null,
          err.url ? h('p', {}, h('a', { href: err.url, target: '_blank', rel: 'noopener noreferrer', text: 'Open the pull request on GitHub' })) : null));
      } else head.appendChild(banner(err.text, null, 'action-error'));
    }

    var bad = checkInfo(it.checks).kind === 'bad';
    var acts = h('div', { class: 'ad-dlg-actions ad-rv-actions' },
      btn(R.busy === 'approve' ? 'Publishing...' : 'Approve', { cls: 'is-primary', focus: 'approve', off: !d.article, on: function () { R.confirm = 'approve'; R.actionError = null; focusKey = 'confirm'; render(); } }),
      btn(R.busy === 'reject' ? 'Rejecting...' : 'Reject', { cls: 'is-danger', focus: 'reject', on: function () { R.confirm = 'reject'; R.actionError = null; focusKey = 'confirm'; render(); } }),
      back());
    head.appendChild(acts);

    if (R.confirm === 'approve') {
      var cbox = h('div', { class: 'ad-rv-confirm', role: 'group', tabindex: '-1', 'data-focus': 'confirm', 'aria-label': 'Confirm approval' },
        h('p', {}, h('strong', { text: 'Publish "' + ((d.article && d.article.title) || it.title) + '"?' })),
        h('p', { text: 'The submission is merged into the site and appears on the wiki about a minute later.' }),
        bad ? h('p', { class: 'ad-rv-warn', text: 'Its automatic checks failed. Look at the pull request on GitHub before you publish.' }) : null,
        h('div', { class: 'ad-dlg-actions' }, btn(R.busy === 'approve' ? 'Publishing...' : 'Publish now', { cls: 'is-primary', on: doApprove }), btn('Cancel', { on: function () { R.confirm = ''; focusKey = 'approve'; render(); } })));
      cbox.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !R.busy) { R.confirm = ''; focusKey = 'approve'; render(); } });
      head.appendChild(cbox);
    } else if (R.confirm === 'reject') {
      var ta = h('textarea', { class: 'ad-in', id: 'rv-reason', rows: '3', maxlength: String(REASON_MAX), 'aria-describedby': 'rv-reason-count' });
      ta.value = R.reason;
      var count = h('span', { class: 'ad-count', id: 'rv-reason-count', text: R.reason.length + ' / ' + REASON_MAX });
      ta.addEventListener('input', function () {
        R.reason = ta.value;
        count.textContent = ta.value.length + ' / ' + REASON_MAX;
        count.className = 'ad-count' + (ta.value.length >= REASON_MAX ? ' is-over' : ta.value.length > REASON_MAX * 0.9 ? ' is-near' : '');
      });
      var rbox = h('div', { class: 'ad-rv-confirm is-danger', role: 'group', tabindex: '-1', 'data-focus': 'confirm', 'aria-label': 'Confirm rejection' },
        h('p', {}, h('strong', { text: 'Reject "' + it.title + '"?' })),
        h('p', { text: 'The submission is closed and does not appear on the wiki.' }),
        h('div', { class: 'ad-field' }, h('div', { class: 'ad-label-row' }, h('label', { class: 'ad-label', for: 'rv-reason' }, 'Reason ', h('span', { class: 'ad-opt', text: '(optional, sent with the rejection)' })), count), ta),
        h('div', { class: 'ad-dlg-actions' }, btn(R.busy === 'reject' ? 'Rejecting...' : 'Reject submission', { cls: 'is-danger', on: doReject }), btn('Cancel', { on: function () { R.confirm = ''; focusKey = 'reject'; render(); } })));
      rbox.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !R.busy) { R.confirm = ''; focusKey = 'reject'; render(); } });
      head.appendChild(rbox);
    }

    /* preview */
    var pv = h('section', { class: 'ad-card', 'aria-labelledby': 'pv-h' },
      h('h2', { class: 'ad-h2', id: 'pv-h', text: 'How it will look on the wiki' }));
    if (!d.article) {
      pv.appendChild(banner('The server sent no article to preview, so this submission cannot be approved from here.', null, 'no-article'));
    } else {
      var built = buildPreview(d.article, d.images);
      if (built.missing) pv.appendChild(h('p', { class: 'ad-rv-note', text: plural(built.missing, 'picture', 'pictures') + ' could not be shown in this preview (not found in the pull request).' }));
      pv.appendChild(built.node);
    }
    pv.appendChild(h('div', { class: 'ad-dlg-actions' }, back()));
    out.push(pv);
    return out;
  }

  function render() {
    if (!root) return;
    var active = document.activeElement;
    var keep = active && root.contains(active) && active.id === 'rv-reason' ? active.selectionStart : -1;
    u.clear(root);
    root.appendChild(h('div', { class: 'ad-rv-wrap' }, R.view === 'detail' && R.sel ? renderDetail() : renderList()));
    if (focusKey) {
      var t = root.querySelector('[data-focus="' + focusKey + '"]');
      focusKey = '';
      if (t && !root.hidden) t.focus();
    } else if (keep >= 0) {
      var ta = $('rv-reason');
      if (ta) { ta.focus(); ta.setSelectionRange(keep, keep); }
    }
  }

  /* ---------- public ---------- */

  A.review = {
    /* after sign in: fetch the count for the badge */
    start: function () { root = $('panel-review'); load(true); },
    /* the tab was opened */
    show: function () {
      root = root || $('panel-review');
      if (!R.loaded || R.error) load(false); else render();
    },
    /* the session came back after a sign in: refresh quietly, keep the open submission */
    resume: function () {
      if (R.view === 'detail' && !R.detail && !R.detailLoading && R.sel) openDetail(R.sel);
      load(true);
    },
    reset: function () { seq++; R = blank(); hideToast(); updateBadge(); if (root) u.clear(root); }
  };

  function init() {
    root = $('panel-review');
    $('rv-toast-close').addEventListener('click', hideToast);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
