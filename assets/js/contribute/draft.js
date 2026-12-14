/*
  Wiki.draft: autosave for the Contribute page.
    save(state, blobsById) -> Promise<boolean>        true only when everything was stored
    load()                 -> Promise<{ state, blobsById, missing, savedAt } | null>
    clear()                -> Promise<boolean>
    available()            -> boolean                 localStorage is usable (text can be kept)
    blobStorageAvailable() -> boolean                 IndexedDB exists (images can be kept)

  Text and structure: JSON in localStorage key "wiki.draft.v1".
  Image blobs: IndexedDB database "wiki-draft", object store "blobs", key = image id.
  Blobs are written FIRST, then the localStorage record, so the record never points at a missing blob.
  Every call fails soft (private mode, quota, no IndexedDB, blocked storage): false or null, never a throw.

  `state` is any JSON-able object. Image references inside it follow the contract's meta convention: a
  string property named "image" (cover.image, content[].image). On load, a reference whose blob is gone
  is dropped: an array element { type: "image", image } is removed, any other { image } is blanked to "".
  The ids that were dropped come back in `missing`, so the editor can tell the contributor.
  `blobsById` is a plain object (a Map is accepted by save). Look ids up with hasOwnProperty.

  pagehide: call save() there. When every blob is already in IndexedDB (the normal case, blobs are
  stored as soon as an autosave sees them) the localStorage write happens synchronously inside save().
*/
(function (root) {
  'use strict';

  var Wiki = root.Wiki = root.Wiki || {};

  var KEY = 'wiki.draft.v1';
  var DB_NAME = 'wiki-draft';
  var STORE = 'blobs';
  var ID_RE = /^[a-z][a-z0-9]{0,11}$/;
  var MAX_IDS = 24;
  var OPEN_TIMEOUT_MS = 5000;
  var MAX_DEPTH = 8;

  var written = {};                 // id -> Blob object known to be stored in IndexedDB
  var epoch = 0;                    // bumped by clear(): older async work must not mark blobs as written
  var seq = 0;                      // newest save()/clear() call; older calls skip their localStorage write
  var latest = Promise.resolve(false);
  var chain = Promise.resolve();    // serializes IndexedDB work
  var dbPromise = null;

  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function noop() {}

  function storage() {
    try { return root.localStorage || null; } catch (e) { return null; }   // access itself can throw
  }

  function isBlob(x) {
    return typeof root.Blob === 'function' && x instanceof root.Blob;
  }

  /* ---------- IndexedDB plumbing ---------- */

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var idb = root.indexedDB;
      if (!idb) { reject(new Error('no indexedDB')); return; }
      var settled = false;
      var timer = setTimeout(function () { if (!settled) { settled = true; reject(new Error('open timeout')); } }, OPEN_TIMEOUT_MS);
      function done(err, db) {
        clearTimeout(timer);
        if (settled) { if (db && err === null) { try { db.close(); } catch (e) { /* ignore */ } } return; }
        settled = true;
        if (err) reject(err); else resolve(db);
      }
      var req;
      try { req = idb.open(DB_NAME, 1); } catch (e) { done(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () { try { db.close(); } catch (e) { /* ignore */ } dbPromise = null; };
        done(null, db);
      };
      req.onerror = function () { done(req.error || new Error('open failed')); };
      req.onblocked = function () { done(new Error('open blocked')); };
    });
    dbPromise.catch(function () { dbPromise = null; });
    return dbPromise;
  }

  function txDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('transaction failed')); };
      tx.onabort = function () { reject(tx.error || new Error('transaction aborted')); };
    });
  }

  // Puts `put` ([{id, blob}]); when `keep` is given, deletes every other key (orphan cleanup).
  function writeBlobs(db, put, keep) {
    var tx = db.transaction(STORE, 'readwrite');
    var st = tx.objectStore(STORE);
    put.forEach(function (p) {
      st.put({ blob: p.blob, type: p.blob.type, bytes: p.blob.size, savedAt: Date.now() }, p.id);
    });
    if (keep && typeof st.getAllKeys === 'function') {
      var req = st.getAllKeys();
      req.onsuccess = function () {
        (req.result || []).forEach(function (k) { if (!has(keep, k)) st.delete(k); });
      };
    }
    return txDone(tx);
  }

  function readBlobs(db, ids) {
    var tx = db.transaction(STORE, 'readonly');
    var st = tx.objectStore(STORE);
    var out = {};
    ids.forEach(function (id) {
      var req = st.get(id);
      req.onsuccess = function () {
        var rec = req.result;
        var blob = isBlob(rec) ? rec : (rec && isBlob(rec.blob) ? rec.blob : null);
        if (blob && blob.size > 0) out[id] = blob;
      };
    });
    return txDone(tx).then(function () { return out; });
  }

  function clearStore(db) {
    var tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    return txDone(tx);
  }

  /* ---------- helpers ---------- */

  // Map | plain object | null -> [{ id, blob }] (invalid ids and non-blobs are skipped)
  function normalizeBlobs(blobsById) {
    var out = [];
    function add(id, blob) {
      if (out.length < MAX_IDS && typeof id === 'string' && ID_RE.test(id) && isBlob(blob) && blob.size > 0) {
        out.push({ id: id, blob: blob });
      }
    }
    if (!blobsById) return out;
    if (typeof root.Map === 'function' && blobsById instanceof root.Map) {
      blobsById.forEach(function (blob, id) { add(id, blob); });
    } else if (typeof blobsById === 'object') {
      Object.keys(blobsById).forEach(function (id) { add(id, blobsById[id]); });
    }
    return out;
  }

  function keepSet(items) {
    var keep = {};
    items.forEach(function (it) { keep[it.id] = true; });
    return keep;
  }

  function staleWritten(keep) {
    return Object.keys(written).filter(function (id) { return !has(keep, id); });
  }

  // Writes the localStorage record. blobIds lists only blobs that are really in IndexedDB.
  function writeRecord(state, items) {
    var s = storage();
    if (!s) return false;
    var blobIds = items.filter(function (it) { return written[it.id] === it.blob; }).map(function (it) { return it.id; });
    try {
      s.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), state: state, blobIds: blobIds }));
    } catch (e) {
      return false;                                   // quota, blocked, circular state ...
    }
    return blobIds.length === items.length;
  }

  function storeBlobs(items, pending, startEpoch) {
    return openDb().then(function (db) {
      return writeBlobs(db, pending, keepSet(items)).then(function () {
        if (startEpoch !== epoch) return;             // clear() ran meanwhile: do not remember these
        var keep = keepSet(items);
        pending.forEach(function (p) { written[p.id] = p.blob; });
        Object.keys(written).forEach(function (id) { if (!has(keep, id)) delete written[id]; });
      });
    });
  }

  /* ---------- public API ---------- */

  function save(state, blobsById) {
    var mySeq = ++seq;
    var result;
    try {
      if (!storage() || !state || typeof state !== 'object') {
        result = Promise.resolve(false);
      } else {
        var items = normalizeBlobs(blobsById);
        var pending = items.filter(function (it) { return written[it.id] !== it.blob; });
        var stale = staleWritten(keepSet(items));
        if (!pending.length) {
          // Nothing new for IndexedDB: write the text right now (works inside a pagehide handler).
          var ok = writeRecord(state, items);
          if (stale.length) {                         // drop images that are no longer in the draft
            var e0 = epoch;
            chain = chain.then(function () {
              return openDb().then(function (db) { return writeBlobs(db, [], keepSet(items)); });
            }).then(function () {
              if (e0 === epoch) stale.forEach(function (id) { delete written[id]; });
            }).catch(noop);
          }
          result = Promise.resolve(ok);
        } else {
          var startEpoch = epoch;
          var run = chain.then(function () { return storeBlobs(items, pending, startEpoch); });
          chain = run.catch(noop);
          result = run.catch(noop).then(function () {
            if (mySeq !== seq) return latest;           // a newer save() owns the record now
            return writeRecord(state, items);
          });
        }
      }
    } catch (e) {
      result = Promise.resolve(false);
    }
    latest = result;
    return result;
  }

  // Drops references to blobs that are gone. Returns the ids that were dropped.
  function prune(node, hasBlob, dropped, depth) {
    if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return;
    if (Array.isArray(node)) {
      for (var i = node.length - 1; i >= 0; i--) {
        var it = node[i];
        if (it && typeof it === 'object' && !Array.isArray(it) && typeof it.image === 'string' && it.image &&
            !hasBlob(it.image) && it.type === 'image') {
          dropped.push(it.image);
          node.splice(i, 1);
        } else {
          prune(it, hasBlob, dropped, depth + 1);
        }
      }
      return;
    }
    if (typeof node.image === 'string' && node.image && !hasBlob(node.image)) {
      dropped.push(node.image);
      node.image = '';
    }
    Object.keys(node).forEach(function (k) {
      if (node[k] && typeof node[k] === 'object') prune(node[k], hasBlob, dropped, depth + 1);
    });
  }

  function validRecord(rec) {
    return !!rec && typeof rec === 'object' && !Array.isArray(rec) && rec.v === 1 &&
      !!rec.state && typeof rec.state === 'object' && !Array.isArray(rec.state) &&
      (rec.blobIds === undefined || Array.isArray(rec.blobIds));
  }

  async function load() {
    try {
      var s = storage();
      var raw = s && s.getItem(KEY);
      if (!raw) return null;
      var rec = JSON.parse(raw);
      if (!validRecord(rec)) return null;

      var ids = [];
      (rec.blobIds || []).forEach(function (id) {
        if (typeof id === 'string' && ID_RE.test(id) && ids.indexOf(id) < 0 && ids.length < MAX_IDS) ids.push(id);
      });

      var found = {};
      if (ids.length) {
        try { found = await readBlobs(await openDb(), ids); } catch (e) { found = {}; }
      }

      var blobsById = {};
      var missing = [];
      ids.forEach(function (id) {
        if (has(found, id)) { blobsById[id] = found[id]; written[id] = found[id]; }
        else missing.push(id);
      });

      var dropped = [];
      prune(rec.state, function (id) { return has(blobsById, id); }, dropped, 0);
      dropped.forEach(function (id) { if (missing.indexOf(id) < 0) missing.push(id); });

      return {
        state: rec.state,
        blobsById: blobsById,
        missing: missing,
        savedAt: typeof rec.savedAt === 'number' ? rec.savedAt : 0
      };
    } catch (e) {
      return null;
    }
  }

  function clear() {
    seq++;
    epoch++;
    written = {};
    latest = Promise.resolve(false);                  // a save() that clear() overtook must not resolve to itself
    var ok = true;
    try {
      var s = storage();
      if (s) s.removeItem(KEY); else ok = false;
    } catch (e) {
      ok = false;
    }
    if (!root.indexedDB) return Promise.resolve(ok);
    var run = chain.then(function () { return openDb().then(clearStore); });
    chain = run.catch(noop);
    return run.then(function () { return ok; }, function () { return false; });
  }

  function available() {
    var s = storage();
    if (!s) return false;
    try {
      var probe = KEY + '.probe';
      s.setItem(probe, '1');
      s.removeItem(probe);
      return true;
    } catch (e) {
      return false;
    }
  }

  function blobStorageAvailable() {
    try { return !!root.indexedDB; } catch (e) { return false; }
  }

  Wiki.draft = {
    save: save,
    load: load,
    clear: clear,
    available: available,
    blobStorageAvailable: blobStorageAvailable,
    _internal: { KEY: KEY, DB_NAME: DB_NAME, STORE: STORE, normalizeBlobs: normalizeBlobs, prune: prune, validRecord: validRecord }
  };
})(typeof window !== 'undefined' ? window : globalThis);
