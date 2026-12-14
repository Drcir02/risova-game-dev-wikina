/*
  Admin.store - the working copy of content/projects.json, undo/redo history, pictures that are not published yet
  and the autosaved draft (IndexedDB, never the password or the token).

  The model holds REPO PATHS only (content/projects/<slug>/<name>). Unpublished uploads live in `pending`
  (path -> { blob, url, size, ... }) and are shown from blob: URLs. The live preview gets a copy of the project in
  which those paths are swapped for the blob URLs.
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};
  var u = A.u;

  var HISTORY_MAX = 200;
  var DB_NAME = 'wiki-admin', DB_STORE = 'drafts', DRAFT_KEY = 'main';

  var S = {
    doc: { projects: [] },
    baseJson: '{"projects":[]}',
    commit: '',
    files: {},              // path -> size, from the server
    pending: {},            // path -> { blob, url, size, type, sha? }  (not in the repo yet)
    recent: {},             // same shape: published a moment ago, the site may not serve them yet
    slug: '',
    proposed: null,         // { json, pr, url }: these exact edits were sent as a pull request that is not merged yet
    stack: [], idx: 0, lastKey: '', lastAt: 0,
    listeners: { change: [], structure: [] }
  };

  // Empty optional lists are not content: they never make the document "changed" and are not published.
  function replacer(k, v) { return Array.isArray(v) && !v.length && (k === 'facts' || k === 'tools' || k === 'links') ? undefined : v; }
  function json() { return JSON.stringify(S.doc, replacer); }
  function emit(name) { S.listeners[name].forEach(function (fn) { fn(); }); }

  function load(state) {
    S.commit = state.commit || '';
    S.doc = u.clone(state.projects && Array.isArray(state.projects.projects) ? state.projects : { projects: [] });
    S.baseJson = json();
    S.proposed = null;
    S.files = {};
    (state.files || []).forEach(function (f) { if (f && typeof f.path === 'string') S.files[f.path] = f.size || 0; });
    S.stack = [S.baseJson]; S.idx = 0; S.lastKey = ''; S.lastAt = 0;
    if (!S.slug || !S.doc.projects.some(function (p) { return p.slug === S.slug; })) S.slug = S.doc.projects[0] ? S.doc.projects[0].slug : '';
    emit('structure');
  }

  function project(slug) {
    slug = slug || S.slug;
    for (var i = 0; i < S.doc.projects.length; i++) if (S.doc.projects[i].slug === slug) return S.doc.projects[i];
    return null;
  }

  function dirty() { return json() !== S.baseJson; }

  /* Record the current state in the history. `key` coalesces typing into one undo step. */
  function changed(key, structural) {
    var now = Date.now(), j = json();
    if (j !== S.stack[S.idx]) {
      if (key && key === S.lastKey && now - S.lastAt < 1500 && S.idx > 0) {
        S.stack[S.idx] = j;
      } else {
        S.stack = S.stack.slice(0, S.idx + 1);
        S.stack.push(j);
        if (S.stack.length > HISTORY_MAX) S.stack.shift();
        S.idx = S.stack.length - 1;
      }
      S.lastKey = key || ''; S.lastAt = now;
    }
    emit(structural ? 'structure' : 'change');
    emit('change');
  }

  function step(delta) {
    var to = S.idx + delta;
    if (to < 0 || to >= S.stack.length) return false;
    S.idx = to; S.lastKey = '';
    S.doc = JSON.parse(S.stack[S.idx]);
    if (!project()) S.slug = S.doc.projects[0] ? S.doc.projects[0].slug : '';
    emit('structure'); emit('change');
    return true;
  }

  /* ---------- pictures ---------- */
  function addPending(path, blob, type) {
    S.pending[path] = { blob: blob, url: URL.createObjectURL(blob), size: blob.size, type: type || blob.type };
  }
  function urlFor(path) {
    if (!path) return '';
    var e = S.pending[path] || S.recent[path];
    return e ? e.url : path;
  }
  function pathTaken(path) { return !!(S.files[path] !== undefined || S.pending[path] || S.recent[path]); }

  function eachPath(doc, fn) {
    (doc.projects || []).forEach(function (p) {
      if (p.hero) fn(p.hero);
      (p.sections || []).forEach(function (s) {
        (s.blocks || []).forEach(function (b) {
          if (b.src) fn(b.src);
          if (b.thumb) fn(b.thumb);
          if (b.poster) fn(b.poster);
          (b.images || []).forEach(function (g) { if (g.src) fn(g.src); if (g.thumb) fn(g.thumb); });
        });
      });
    });
  }
  function referenced(doc) { var set = {}; eachPath(doc || S.doc, function (p) { set[p] = true; }); return set; }

  /* repo pictures nobody refers to any more (candidates for "Delete unused images") */
  function unusedFiles() {
    var used = referenced(), out = [];
    Object.keys(S.files).forEach(function (p) {
      if (/^content\/projects\/[a-z0-9-]+\/[a-z0-9._-]+\.(webp|jpg|png|gif)$/.test(p) && !used[p]) out.push({ path: p, size: S.files[p] });
    });
    return out.sort(function (a, b) { return a.path < b.path ? -1 : 1; });
  }
  function pendingUsed() {
    var used = referenced(), out = [];
    Object.keys(S.pending).forEach(function (p) { if (used[p]) out.push(p); });
    return out;
  }

  /* copy of a project with unpublished pictures swapped for their blob: URLs (for the live preview only) */
  function previewCopy(p) {
    var c = u.clone(p);
    function sw(v) { return (v && (S.pending[v] || S.recent[v])) ? (S.pending[v] || S.recent[v]).url : v; }
    if (c.hero) c.hero = sw(c.hero);
    (c.sections || []).forEach(function (s) {
      (s.blocks || []).forEach(function (b) {
        if (b.src) b.src = sw(b.src);
        if (b.thumb) b.thumb = sw(b.thumb);
        if (b.poster) b.poster = sw(b.poster);
        (b.images || []).forEach(function (g) { if (g.src) g.src = sw(g.src); if (g.thumb) g.thumb = sw(g.thumb); });
      });
    });
    return c;
  }

  /* after a successful publish: the new baseline; uploaded pictures stay viewable from their blob URLs */
  function published(state) {
    Object.keys(S.pending).forEach(function (p) { S.recent[p] = S.pending[p]; });
    S.pending = {};
    load(state);
  }

  /* the editor could not write to main: the current edits now wait in a pull request (kept here, not lost) */
  function markProposed(info) { S.proposed = { json: json(), pr: info.pr || 0, url: info.url || '' }; }
  /* the proposal, but only while the document is still exactly what was proposed */
  function proposed() { return S.proposed && S.proposed.json === json() && dirty() ? S.proposed : null; }

  function changedSlugs() {
    var base = JSON.parse(S.baseJson), out = [];
    S.doc.projects.forEach(function (p) {
      var o = base.projects.filter(function (b) { return b.slug === p.slug; })[0];
      if (!o || JSON.stringify(o, replacer) !== JSON.stringify(p, replacer)) out.push(p.slug);
    });
    return out;
  }

  /* ---------- draft (IndexedDB) ---------- */
  function openDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('no indexedDB')); return; }
      var req;
      try { req = indexedDB.open(DB_NAME, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = function () { req.result.createObjectStore(DB_STORE); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function dbDo(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(DB_STORE, mode), res;
        try { res = fn(tx.objectStore(DB_STORE)); } catch (e) { db.close(); reject(e); return; }
        tx.oncomplete = function () { db.close(); resolve(res && res.result); };
        tx.onerror = tx.onabort = function () { db.close(); reject(tx.error); };
      });
    });
  }

  function saveDraft() {
    if (!dirty()) return clearDraft();
    var used = pendingUsed();
    var rec = {
      v: 1, proposed: S.proposed, commit: S.commit, savedAt: Date.now(), slug: S.slug, base: JSON.parse(S.baseJson), doc: S.doc,
      pending: used.map(function (p) { return { path: p, blob: S.pending[p].blob, type: S.pending[p].type }; })
    };
    return dbDo('readwrite', function (st) { return st.put(rec, DRAFT_KEY); }).then(function () { return true; });
  }
  function readDraft() {
    return dbDo('readonly', function (st) { return st.get(DRAFT_KEY); }).then(function (r) { return r && r.v === 1 ? r : null; });
  }
  function clearDraft() { return dbDo('readwrite', function (st) { return st.delete(DRAFT_KEY); }).then(function () { return true; }); }

  /*
    Re-apply a saved draft. Same server version: take the draft as it is. Newer server version: take the draft's
    version of every project it changed, and the server's version of the rest.
  */
  function applyDraft(rec) {
    var same = rec.commit === S.commit;
    if (same) {
      S.doc = u.clone(rec.doc);
    } else {
      var changedByDraft = {};
      rec.doc.projects.forEach(function (p) {
        var o = rec.base.projects.filter(function (b) { return b.slug === p.slug; })[0];
        if (!o || JSON.stringify(o, replacer) !== JSON.stringify(p, replacer)) changedByDraft[p.slug] = p;
      });
      var next = S.doc.projects.map(function (p) { return changedByDraft[p.slug] ? u.clone(changedByDraft[p.slug]) : p; });
      Object.keys(changedByDraft).forEach(function (sl) {
        if (!next.some(function (p) { return p.slug === sl; })) next.push(u.clone(changedByDraft[sl]));
      });
      S.doc = { projects: next };
    }
    (rec.pending || []).forEach(function (e) { if (e && e.path && e.blob && !S.pending[e.path]) addPending(e.path, e.blob, e.type); });
    if (rec.slug && project(rec.slug)) S.slug = rec.slug;
    var j = json();
    S.proposed = rec.proposed && rec.proposed.json === j ? rec.proposed : null;
    S.stack = j === S.baseJson ? [S.baseJson] : [S.baseJson, j];
    S.idx = S.stack.length - 1; S.lastKey = '';
    emit('structure'); emit('change');
    return { merged: !same };
  }

  A.store = {
    state: S, load: load, project: project, dirty: dirty, changed: changed, undo: function () { return step(-1); },
    redo: function () { return step(1); }, normalized: function () { return JSON.parse(json()); }, canUndo: function () { return S.idx > 0; }, canRedo: function () { return S.idx < S.stack.length - 1; },
    addPending: addPending, urlFor: urlFor, pathTaken: pathTaken, referenced: referenced, unusedFiles: unusedFiles,
    pendingUsed: pendingUsed, previewCopy: previewCopy, published: published, markProposed: markProposed, proposed: proposed, changedSlugs: changedSlugs,
    saveDraft: saveDraft, readDraft: readDraft, clearDraft: clearDraft, applyDraft: applyDraft,
    setSlug: function (s) { S.slug = s; emit('structure'); },
    on: function (name, fn) { S.listeners[name].push(fn); },
    reset: function () { S.doc = { projects: [] }; S.baseJson = json(); S.stack = [S.baseJson]; S.idx = 0; S.pending = {}; S.recent = {}; S.files = {}; S.slug = ''; S.commit = ''; }
  };
})();
