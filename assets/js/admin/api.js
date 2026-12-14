/*
  Admin.api - client of the Worker admin API (base = window.WIKI_CONFIG.endpoint, read on every call).
  The session token lives ONLY in sessionStorage (gone when the tab closes) and is sent as a Bearer header.
  Nothing secret is ever written to the console, localStorage or the URL.
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};
  var KEY = 'wiki-admin-session';
  var authLost = null;

  function base() {
    var e = window.WIKI_CONFIG && window.WIKI_CONFIG.endpoint;
    return typeof e === 'string' ? e.replace(/\/+$/, '') : '';
  }

  function getSession() {
    try {
      var raw = sessionStorage.getItem(KEY);
      var s = raw && JSON.parse(raw);
      if (s && typeof s.token === 'string' && s.token) {
        if (s.expiresAt && Date.parse(s.expiresAt) < Date.now()) { sessionStorage.removeItem(KEY); return null; }
        return s;
      }
    } catch (e) { /* ignore */ }
    return null;
  }
  function setSession(token, expiresAt) {
    try { sessionStorage.setItem(KEY, JSON.stringify({ token: token, expiresAt: expiresAt || null })); } catch (e) { /* ignore */ }
  }
  function clearSession() { try { sessionStorage.removeItem(KEY); } catch (e) { /* ignore */ } }

  function apiError(status, data, res) {
    var retry = 0;
    if (res) retry = parseInt(res.headers.get('Retry-After'), 10) || 0;
    if (data && typeof data.retryAfter === 'number') retry = data.retryAfter;
    return {
      status: status,
      code: (data && data.code) || (status === 0 ? 'network' : 'http_' + status),
      message: (data && data.message) || '',
      url: data && typeof data.url === 'string' ? data.url : '',
      retryAfter: retry
    };
  }

  async function request(method, path, opts) {
    opts = opts || {};
    var url = base();
    if (!url) throw apiError(0, { code: 'no_endpoint', message: 'The admin server address is not configured.' });
    var headers = {};
    var session = getSession();
    if (session && !opts.anonymous) headers.Authorization = 'Bearer ' + session.token;
    var body;
    if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
    else if (opts.body) { headers['Content-Type'] = opts.contentType || 'application/octet-stream'; body = opts.body; }
    var res;
    try {
      res = await fetch(url + path, { method: method, headers: headers, body: body, cache: 'no-store', credentials: 'omit', signal: opts.signal });
    } catch (e) {
      if (e && e.name === 'AbortError') throw { status: 0, code: 'aborted', message: 'Cancelled.', retryAfter: 0 };
      throw apiError(0, { code: 'network', message: 'Cannot reach the server. Check your connection and try again.' });
    }
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || (data && data.ok === false)) {
      var err = apiError(res.status, data, res);
      if (res.status === 401 && !opts.anonymous && authLost) authLost();
      throw err;
    }
    return data || {};
  }

  A.api = {
    configured: function () { return !!base(); },
    hasSession: function () { return !!getSession(); },
    clear: clearSession,
    onAuthLost: function (fn) { authLost = fn; },
    login: async function (password) {
      var d = await request('POST', '/admin/login', { json: { password: password }, anonymous: true });
      if (!d.token) throw apiError(500, { code: 'bad_response', message: 'The server answered without a session.' });
      setSession(d.token, d.expiresAt);
      return d;
    },
    state: function () { return request('GET', '/admin/state'); },
    blob: function (blob, type, signal) { return request('POST', '/admin/blob', { body: blob, contentType: type, signal: signal }); },
    save: function (payload, signal) { return request('PUT', '/admin/save', { json: payload, signal: signal }); },
    /* review: submitted articles and published articles */
    submissions: function () { return request('GET', '/admin/submissions'); },
    submission: function (pr) { return request('GET', '/admin/submissions/' + encodeURIComponent(pr)); },
    approve: function (pr) { return request('POST', '/admin/submissions/' + encodeURIComponent(pr) + '/approve'); },
    reject: function (pr, reason) { return request('POST', '/admin/submissions/' + encodeURIComponent(pr) + '/reject', { json: reason ? { reason: reason } : {} }); },
    removeArticle: function (slug, baseCommit) { return request('POST', '/admin/articles/remove', { json: { slug: slug, baseCommit: baseCommit } }); }
  };
})();
