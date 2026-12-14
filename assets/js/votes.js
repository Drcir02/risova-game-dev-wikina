/*
  Wiki.votes - up/down vote buttons for one article.

  Wiki.votes.mount(containerEl, slug)  -> { destroy() }

  Server contract (Cloudflare Worker, base URL = window.WIKI_CONFIG.endpoint):
    GET  {endpoint}/votes?slug=<slug>   -> {ok:true, slug, up, down, mine}      mine = caller's vote: 1, -1 or 0
    POST {endpoint}/vote  {slug, value} -> {ok:true, slug, up, down, mine}      value 1, -1, or 0 (remove)
    errors: {ok:false, code} with HTTP 400, 404, 429 (Retry-After) or 503
  Clicking your current vote again removes it; the other arrow switches. The UI updates at once and is rolled back
  if the server refuses. The visitor's own vote is also kept in localStorage as a fast hint; the server's `mine` wins.
  No endpoint / failing endpoint: the buttons are shown disabled with a short plain-text reason (no popups).
  DOM APIs and textContent only. No animation.
*/
(function () {
  'use strict';

  var root = (window.Wiki = window.Wiki || {});
  var STORE = 'wiki.votes.v1';
  var TIMEOUT_MS = 8000;

  function el(tag, className, text) {
    var n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function endpoint() {
    var e = window.WIKI_CONFIG && window.WIKI_CONFIG.endpoint;
    return typeof e === 'string' ? e.trim().replace(/\/+$/, '') : '';
  }

  function readHints() {
    try {
      var o = JSON.parse(localStorage.getItem(STORE) || '{}');
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  }
  function hint(slug) {
    var v = readHints()[slug];
    return v === 1 || v === -1 ? v : 0;
  }
  function saveHint(slug, value) {
    try {
      var o = readHints();
      if (value) o[slug] = value; else delete o[slug];
      localStorage.setItem(STORE, JSON.stringify(o));
    } catch (e) { /* storage unavailable: the server still knows */ }
  }

  function count(n) { return typeof n === 'number' && isFinite(n) && n >= 0 ? Math.floor(n) : 0; }

  // fetch JSON with a timeout; resolves {status, body, retryAfter}, rejects on network failure
  function request(url, options) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, TIMEOUT_MS) : 0;
    var init = options || {};
    if (ctl) init.signal = ctl.signal;
    init.credentials = 'omit';
    return fetch(url, init).then(function (res) {
      clearTimeout(timer);
      return res.json().catch(function () { return null; }).then(function (body) {
        return { status: res.status, body: body, retryAfter: res.headers.get('Retry-After') };
      });
    }, function (err) { clearTimeout(timer); throw err; });
  }

  function failText(r) {
    if (r && r.status === 429) {
      var s = parseInt(r.retryAfter, 10);
      return s > 0 && s < 3600 ? 'Too many votes. Try again in ' + s + ' s.' : 'Too many votes. Try again later.';
    }
    if (r && r.status === 404) return 'This article cannot be voted on yet.';
    return 'Voting is not available right now.';
  }

  function mount(container, slug) {
    container.textContent = '';
    var base = endpoint();
    var state = { up: 0, down: 0, mine: hint(slug) };
    var alive = true;
    var busy = false;
    var usable = false;

    var upBtn = el('button', 'vote vote-up');
    var downBtn = el('button', 'vote vote-down');
    [upBtn, downBtn].forEach(function (b) { b.type = 'button'; b.append(el('span', 'vote-arrow'), el('span', 'vote-count', '0')); });
    upBtn.setAttribute('aria-label', 'Upvote');
    downBtn.setAttribute('aria-label', 'Downvote');
    var note = el('p', 't-p vote-note');
    note.setAttribute('role', 'status');
    container.append(upBtn, downBtn, note);

    function paint() {
      upBtn.querySelector('.vote-count').textContent = String(state.up);
      downBtn.querySelector('.vote-count').textContent = String(state.down);
      upBtn.setAttribute('aria-pressed', String(state.mine === 1));
      downBtn.setAttribute('aria-pressed', String(state.mine === -1));
      upBtn.disabled = downBtn.disabled = !usable || busy;
    }
    function say(text) { note.textContent = text || ''; }
    function adopt(body) {
      state.up = count(body.up);
      state.down = count(body.down);
      state.mine = body.mine === 1 || body.mine === -1 ? body.mine : 0;
      saveHint(slug, state.mine);
    }

    function vote(value) {
      if (!usable || busy) return;
      var before = { up: state.up, down: state.down, mine: state.mine };
      var next = state.mine === value ? 0 : value;
      // optimistic
      if (state.mine === 1) state.up = Math.max(0, state.up - 1);
      if (state.mine === -1) state.down = Math.max(0, state.down - 1);
      if (next === 1) state.up += 1;
      if (next === -1) state.down += 1;
      state.mine = next;
      busy = true;
      say('');
      paint();
      function rollback(text) {
        if (!alive) return;
        state.up = before.up; state.down = before.down; state.mine = before.mine;
        busy = false;
        say(text);
        paint();
      }
      request(base + '/vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: slug, value: next }),
      }).then(function (r) {
        if (!alive) return;
        if (r.status === 200 && r.body && r.body.ok === true) {
          adopt(r.body);
          busy = false;
          paint();
        } else {
          rollback(failText(r));
        }
      }, function () { rollback('Voting is not available right now.'); });
    }

    upBtn.addEventListener('click', function () { vote(1); });
    downBtn.addEventListener('click', function () { vote(-1); });
    paint();

    if (!base) {
      say('Voting is not switched on yet.');
      paint();
    } else {
      say('Loading votes…');
      request(base + '/votes?slug=' + encodeURIComponent(slug)).then(function (r) {
        if (!alive) return;
        if (r.status === 200 && r.body && r.body.ok === true) {
          adopt(r.body);
          usable = true;
          say('');
        } else if (r.status === 404) {
          // no votes recorded for this slug yet: show zero and let the first vote create the record
          state.up = 0; state.down = 0;
          usable = true;
          say('');
        } else {
          say(failText(r));
        }
        paint();
      }, function () {
        if (!alive) return;
        say('Votes could not be loaded right now.');
        paint();
      });
    }

    return { destroy: function () { alive = false; container.textContent = ''; } };
  }

  root.votes = { mount: mount };
})();
