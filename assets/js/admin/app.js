/*
  Admin.app - the admin shell (two areas: Projects and Review, switched by tabs): sign in, loading, view modes, validation, draft autosave, undo toasts,
  global picture drop / paste, and publishing (upload pictures, then one commit). No innerHTML anywhere.
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};
  var u = A.u, h = u.h, store = A.store, forms = A.forms;
  var S = store.state;

  function $(id) { return document.getElementById(id); }

  var appLoaded = false, publishing = false, errors = [], showProblems = false, mode = 'edit';
  var lockTimer = 0, undoTimer = 0, draftSavedAt = 0, draftFailed = false, dragDepth = 0;
  var abortCtl = null;
  var tab = 'projects';
  var WIDE = window.matchMedia('(min-width: 1320px)');

  /* ---------- small helpers ---------- */

  function say(text) {
    var live = $('live');
    live.textContent = '';
    setTimeout(function () { live.textContent = text; }, 30);
  }
  function showView(name) {
    $('view-login').hidden = name !== 'login';
    $('view-loading').hidden = name !== 'loading';
    $('view-app').hidden = name !== 'app';
  }
  function toast(text) {
    $('undo-text').textContent = text;
    $('undo-bar').hidden = false;
    $('undo-btn').hidden = false;
    clearTimeout(undoTimer);
    undoTimer = setTimeout(function () { $('undo-bar').hidden = true; }, 9000);
    say(text + ' Press Undo to bring it back.');
  }
  function hideToast() { clearTimeout(undoTimer); $('undo-bar').hidden = true; }
  function notice(text) {
    $('notice-text').textContent = text;
    $('notice').hidden = !text;
    if (text) say(text);
  }
  function titleOf(slug) {
    var p = store.project(slug);
    return p && p.title ? p.title : slug;
  }
  function two(n) { return n < 10 ? '0' + n : String(n); }
  function clock(ms) { var d = new Date(ms); return two(d.getHours()) + ':' + two(d.getMinutes()); }

  /* ---------- sign in ---------- */

  function loginMessage(text) {
    var m = $('login-msg');
    m.textContent = text || '';
    m.hidden = !text;
  }
  function lockFor(seconds) {
    var until = Date.now() + seconds * 1000;
    $('login-btn').setAttribute('aria-disabled', 'true');
    clearInterval(lockTimer);
    function tick() {
      var left = Math.ceil((until - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(lockTimer); lockTimer = 0;
        $('login-btn').removeAttribute('aria-disabled');
        loginMessage('You can try again now.');
        return;
      }
      loginMessage('Too many wrong attempts. Please wait ' + u.fmtWait(left) + ' before trying again.');
    }
    tick();
    lockTimer = setInterval(tick, 1000);
  }

  async function onLogin(e) {
    e.preventDefault();
    var btn = $('login-btn');
    if (btn.getAttribute('aria-disabled') === 'true') { $('pw').value = ''; return; }
    var input = $('pw'), pw = input.value;
    if (!pw) { loginMessage('Please enter the password.'); input.focus(); return; }
    if (!A.api.configured()) { loginMessage('The editor server address is not set up yet.'); return; }
    btn.setAttribute('aria-disabled', 'true'); btn.textContent = 'Signing in...'; loginMessage('');
    try {
      await A.api.login(pw);
      input.value = '';
      btn.removeAttribute('aria-disabled'); btn.textContent = 'Sign in';
      await enter();
    } catch (err) {
      input.value = '';
      btn.removeAttribute('aria-disabled'); btn.textContent = 'Sign in';
      if (err && err.status === 401) { loginMessage('That password is not right.'); input.focus(); }
      else if (err && err.status === 429) lockFor(err.retryAfter || 60);
      else if (err && err.status === 0) loginMessage(err.message || 'Cannot reach the server. Check your connection and try again.');
      else loginMessage('Sign in did not work (' + ((err && err.message) || 'server error') + '). Please try again in a moment.');
    }
  }

  function sessionLost() {
    if (!appLoaded) return;
    publishing = false;
    closeDialog();
    $('login-lead').textContent = 'Your session ended. Sign in again to continue. Your edits are kept.';
    showView('login');
    setTimeout(function () { $('pw').focus(); }, 0);
  }

  /* ---------- load ---------- */

  async function enter() {
    if (appLoaded) { showView('app'); if (A.review) A.review.resume(); return; }   // came back after the session ended: nothing was lost
    showView('loading');
    var state;
    try { state = await A.api.state(); }
    catch (err) {
      showView('login');
      if (err && err.status === 401) { A.api.clear(); loginMessage(''); }
      else loginMessage((err && err.message) || 'The projects could not be loaded. Please try again.');
      return;
    }
    store.load(state);
    appLoaded = true;
    $('login-lead').textContent = 'Sign in to edit the project pages and review submitted articles.';
    showView('app');
    fillProjects();
    setMode(WIDE.matches ? 'split' : 'edit');
    forms.render($('form-host'));
    validateNow();
    refreshPreview();
    updateStatus();
    offerDraft();
    if (A.review) A.review.start();
  }

  /* ---------- tabs: Projects | Review ---------- */

  function setTab(next, focus) {
    if (next !== 'projects' && next !== 'review') return;
    tab = next;
    ['projects', 'review'].forEach(function (t) {
      var b = $('tab-' + t), on = t === tab;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      $('panel-' + t).hidden = !on;
    });
    $('proj-bar').hidden = tab !== 'projects';
    if (tab === 'projects') { setTimeout(function () { A.preview.fit(); }, 0); }
    else if (A.review) A.review.show();
    if (focus) $('tab-' + tab).focus();
  }
  function onTabKey(e) {
    var order = ['projects', 'review'], i = order.indexOf(tab), n = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (i + 1) % 2;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (i + 1) % 2;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = 1;
    if (n < 0) return;
    e.preventDefault();
    setTab(order[n], true);
  }

  function fillProjects() {
    var sel = $('project-select');
    u.clear(sel);
    S.doc.projects.forEach(function (p) { sel.appendChild(h('option', { value: p.slug, text: (p.title || p.slug) + (store.changedSlugs().indexOf(p.slug) >= 0 ? '  *' : '') })); });
    sel.value = S.slug;
  }

  /* ---------- drafts ---------- */

  function offerDraft(auto) {
    store.readDraft().then(function (rec) {
      if (!rec) return;
      var base = JSON.stringify(S.doc);
      if (JSON.stringify(rec.doc) === base) { store.clearDraft(); return; }
      var n = 0;
      rec.doc.projects.forEach(function (p) {
        var o = rec.base.projects.filter(function (b) { return b.slug === p.slug; })[0];
        if (!o || JSON.stringify(o) !== JSON.stringify(p)) n++;
      });
      if (auto) { applyDraft(rec); return; }
      var newer = rec.commit !== S.commit;
      $('restore-text').textContent = 'You have unpublished changes from ' + new Date(rec.savedAt).toLocaleString() + ' (' + n + (n === 1 ? ' project' : ' projects') + ').' +
        (newer ? ' The site was changed since then; only the projects you edited will be taken from the draft.' : '');
      $('restore-bar').hidden = false;
      $('restore-yes').onclick = function () { applyDraft(rec); };
      $('restore-no').onclick = function () {
        $('restore-bar').hidden = true;
        store.clearDraft().then(function () { say('Draft discarded.'); });
      };
    }).catch(function () { /* no IndexedDB: no draft */ });
  }
  function applyDraft(rec) {
    var r = store.applyDraft(rec);
    $('restore-bar').hidden = true;
    fillProjects();
    say(r.merged ? 'Your edits were applied to the latest version.' : 'Draft restored.');
  }

  var saveDraftSoon = u.debounce(function () {
    store.saveDraft().then(function (ok) {
      draftFailed = false;
      draftSavedAt = ok && store.dirty() ? Date.now() : 0;
      paintDraftNote();
    }, function () { draftFailed = true; paintDraftNote(); });
  }, 900);

  function paintDraftNote() {
    var n = $('draft-note');
    if (draftFailed) n.textContent = 'Drafts cannot be saved in this browser (private mode?). Publish before closing the tab.';
    else if (store.proposed()) n.textContent = 'Sent for review. Your edits are kept here until the pull request is merged. Nothing is public yet.';
    else if (store.dirty() && draftSavedAt) n.textContent = 'Draft saved on this device at ' + clock(draftSavedAt) + '. Nothing is public until you publish.';
    else if (store.dirty()) n.textContent = 'Saving a draft on this device...';
    else n.textContent = '';
  }

  /* ---------- status, validation, preview ---------- */

  function updateStatus() {
    var dirty = store.dirty();
    var prop = store.proposed();
    $('status-text').textContent = prop ? 'Proposed, waiting for merge' + (prop.pr ? ' (pull request #' + prop.pr + ')' : '') : dirty ? 'Unpublished changes' : 'Everything is published';
    $('status-dot').className = 'ad-dot' + (dirty ? ' is-dirty' : '');
    $('undo').removeAttribute('aria-disabled'); $('redo').removeAttribute('aria-disabled');
    if (!store.canUndo()) $('undo').setAttribute('aria-disabled', 'true');
    if (!store.canRedo()) $('redo').setAttribute('aria-disabled', 'true');
    var n = errors.length;
    var pb = $('problems-btn');
    pb.hidden = !n;
    pb.textContent = n + (n === 1 ? ' thing to fix' : ' things to fix');
    var sel = $('project-select');
    var changed = store.changedSlugs();
    Array.prototype.forEach.call(sel.options, function (o) {
      var p = store.project(o.value);
      o.textContent = ((p && p.title) || o.value) + (changed.indexOf(o.value) >= 0 ? '  *' : '');
    });
    paintDraftNote();
  }

  function validateNow() {
    errors = A.validate(S.doc);
    forms.decorate(errors);
    if (!errors.length) { showProblems = false; }
    paintProblems();
  }
  var validateSoon = u.debounce(function () { validateNow(); updateStatus(); refreshPreview(); }, 250);

  function refreshPreview() {
    if (mode === 'edit') return;
    var p = store.project();
    if (!p) { A.preview.render(null); return; }
    var copy = A.preview.sanitize(store.previewCopy(p), errors);
    A.preview.schedule(copy);
    $('pv-note').textContent = A.preview.usingShim()
      ? 'Basic preview: the full page engine is not available, so some details differ from the site.'
      : 'The page as it will look. Pictures that are not published yet are shown too.';
  }

  function paintProblems() {
    var box = $('problems'), list = $('problems-list');
    box.hidden = !(showProblems && errors.length);
    $('problems-btn').setAttribute('aria-expanded', box.hidden ? 'false' : 'true');
    if (box.hidden) return;
    u.clear(list);
    errors.forEach(function (e) {
      var where = (S.doc.projects.length > 1 ? titleOf(e.slug) + ': ' : '') + e.where + ': ' + e.msg;
      var li = h('li');
      if (e.key) li.appendChild(h('button', { type: 'button', class: 'ad-link', text: where, on: { click: function () { jumpTo(e); } } }));
      else li.appendChild(document.createTextNode(where));
      list.appendChild(li);
    });
  }
  function jumpTo(e) {
    if (mode === 'preview') setMode('edit');
    if (e.slug !== S.slug) { store.setSlug(e.slug); $('project-select').value = e.slug; }
    forms.focusField(e.key);
  }

  /* ---------- modes ---------- */

  function setMode(next) {
    if (next === 'split' && !WIDE.matches) next = 'edit';
    mode = next;
    $('work').setAttribute('data-mode', mode);
    ['edit', 'split', 'preview'].forEach(function (m) { $('mode-' + m).setAttribute('aria-pressed', m === mode ? 'true' : 'false'); });
    $('mode-split').hidden = !WIDE.matches;
    if (mode !== 'edit') { refreshPreview(); setTimeout(function () { A.preview.fit(); }, 0); }
  }

  /* ---------- picture drop and paste anywhere ---------- */

  function hasFiles(e) {
    var t = e.dataTransfer && e.dataTransfer.types;
    return !!t && Array.prototype.indexOf.call(t, 'Files') >= 0;
  }
  function overlay(on) {
    $('drop-overlay').hidden = !on;
    if (on) {
      var p = store.project(), si = forms.ui.activeSection;
      var n = p && p.sections && p.sections.length ? (si >= 0 && si < p.sections.length ? si : p.sections.length - 1) : -1;
      $('drop-text').textContent = n >= 0 ? 'Drop pictures to add them to section ' + (n + 1) + ' "' + (p.sections[n].title || 'Untitled') + '"' : 'Drop pictures to add them in a new section';
    }
  }
  async function addLoose(files) {
    if (!appLoaded || tab !== 'projects') return;
    if (mode === 'preview') setMode('edit');
    var r = await forms.addFiles(files);
    if (r.added) say(r.added + (r.added === 1 ? ' picture' : ' pictures') + ' added to section ' + r.section + '. Please describe them.');
    notice(r.errors.length ? r.errors.join(' ') : '');
  }
  function wireDrop() {
    document.addEventListener('dragenter', function (e) { if (appLoaded && tab === 'projects' && !publishing && hasFiles(e)) { dragDepth++; overlay(true); } });
    document.addEventListener('dragover', function (e) { if (appLoaded && hasFiles(e)) { e.preventDefault(); } });
    document.addEventListener('dragleave', function (e) { if (hasFiles(e)) { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) overlay(false); } });
    document.addEventListener('drop', function () { dragDepth = 0; overlay(false); }, true);
    document.addEventListener('drop', function (e) {
      if (!appLoaded || tab !== 'projects' || publishing || !hasFiles(e)) return;
      e.preventDefault();
      addLoose(e.dataTransfer.files);
    });
    document.addEventListener('paste', function (e) {
      if (!appLoaded || tab !== 'projects' || $('view-app').hidden || publishing || $('dlg').open) return;
      var files = Array.prototype.filter.call((e.clipboardData && e.clipboardData.files) || [], function (f) { return /^image\//.test(f.type); });
      if (!files.length) return;
      e.preventDefault();
      var a = document.activeElement, slotEl = a && a.closest ? a.closest('.ad-slot') : null;
      if (slotEl && slotEl.take) slotEl.take(files); else addLoose(files);
    });
  }

  /* ---------- publish ---------- */

  var dlg, dlgBody;
  function openDialog(nodes, busy) {
    u.clear(dlgBody);
    nodes.forEach(function (n) { if (n) dlgBody.appendChild(n); });
    dlg.setAttribute('data-busy', busy ? '1' : '0');
    if (!dlg.open) { if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', ''); }
  }
  function closeDialog() { if (dlg.open) dlg.close(); }

  function engineErrors() {
    var out = [];
    S.doc.projects.forEach(function (p) {
      var r = A.preview.validateEngine(p);
      if (r && r.ok === false) (r.errors || []).forEach(function (m) { out.push({ slug: p.slug, key: '', kind: 'invalid', msg: String(m), where: 'Page check' }); });
    });
    return out;
  }

  function startPublish() {
    if (publishing) return;
    if (!store.dirty()) { say('There is nothing to publish.'); notice('There are no changes to publish.'); return; }
    validateNow();
    var all = errors.concat(engineErrors());
    if (all.length) {
      errors = all; forms.showRequired(true); showProblems = true; forms.decorate(errors); paintProblems(); updateStatus();
      var f = errors[0];
      $('problems-h').focus();
      say(all.length + ' things need fixing before you can publish.');
      void f;
      return;
    }
    reviewDialog();
  }

  function reviewDialog() {
    var changed = store.changedSlugs();
    var used = store.pendingUsed();
    var bytes = used.reduce(function (t, p) { return t + S.pending[p].size; }, 0);
    var unused = store.unusedFiles();
    var rm = null, list = null;
    if (unused.length) {
      rm = h('input', { type: 'checkbox', id: 'rm-unused', class: 'ad-chk' });
      list = h('ul', { class: 'ad-unused' }, unused.map(function (f) { return h('li', { text: f.path.replace(/^content\/projects\//, '') + (f.size ? ' (' + u.fmtBytes(f.size) + ')' : '') }); }));
    }
    var go = h('button', { type: 'button', class: 'ad-btn is-primary is-big', id: 'dlg-go', text: 'Publish now' });
    go.addEventListener('click', function () { runPublish(rm && rm.checked ? unused.map(function (f) { return f.path; }) : []); });
    openDialog([
      h('h2', { class: 'ad-h2', id: 'dlg-title', text: 'Publish your changes' }),
      h('p', { text: 'Everything is saved to the site in one step. ' }, h('strong', { text: 'The live site updates about a minute after you publish.' })),
      h('ul', { class: 'ad-sumlist' },
        h('li', { text: 'Changed: ' + changed.map(titleOf).join(', ') }),
        h('li', { text: used.length ? used.length + (used.length === 1 ? ' new picture file' : ' new picture files') + ' to upload (' + u.fmtBytes(bytes) + ')' : 'No new pictures to upload' })),
      unused.length ? h('div', { class: 'ad-unused-box' },
        h('div', { class: 'ad-check-row' }, rm, h('label', { for: 'rm-unused', text: 'Also delete ' + unused.length + ' unused picture' + (unused.length === 1 ? '' : 's') + ' from the site' })),
        h('p', { class: 'ad-hint', text: 'These files are not used by any project any more (for example pictures you replaced). Deleting them cannot be undone from here. Leave this unticked to keep them.' }),
        h('details', { class: 'ad-details' }, h('summary', { text: 'Show the files' }), list)) : null,
      h('div', { class: 'ad-dlg-actions' }, go, h('button', { type: 'button', class: 'ad-btn', text: 'Not yet', on: { click: closeDialog } }))
    ], false);
    go.focus();
  }

  function describe(err) {
    var code = err && err.status;
    if (code === 409) return { kind: 'conflict', title: 'Someone published in between', text: 'The site was changed after you opened this editor, so your version cannot simply replace it. Your edits are safe. Load the latest version and your edits are applied on top, then publish again.' };
    if (code === 413) return { kind: 'retry', title: 'That is too much to send at once', text: 'The server refused the upload because it is too big. Remove a few large pictures, or publish in two steps (publish some pages or pictures first, then the rest).' };
    if (code === 429) return { kind: 'retry', title: 'Slow down for a moment', text: 'The server asks you to wait ' + (err.retryAfter ? u.fmtWait(err.retryAfter) : 'a little') + ' before publishing again. Your edits are kept.' };
    if (code === 503) return { kind: 'retry', title: 'Publishing is not available right now', text: 'The server is busy or paused. Wait a minute and try again. Your edits are saved on this device.' };
    if (code === 401) return { kind: 'auth', title: 'Your session ended', text: 'Sign in again; your edits are kept and nothing was published yet.' };
    if (code === 0) return { kind: 'retry', title: 'No connection', text: (err && err.message) || 'The server could not be reached. Check your connection and try again.' };
    return { kind: 'retry', title: 'Publishing did not work', text: ((err && err.message) || 'The server answered with an error') + '. Your edits are kept. Try again in a moment.' };
  }

  async function runPublish(removeList) {
    publishing = true;
    abortCtl = new AbortController();
    var bar = h('progress', { max: '100', value: '0', id: 'dlg-bar', 'aria-labelledby': 'dlg-step' });
    var step = h('p', { id: 'dlg-step', role: 'status', text: 'Starting...' });
    var cancel = h('button', { type: 'button', class: 'ad-btn', text: 'Cancel', on: { click: function () { if (abortCtl) abortCtl.abort(); } } });
    openDialog([h('h2', { class: 'ad-h2', id: 'dlg-title', text: 'Publishing...' }), step, bar, h('p', { class: 'ad-hint', text: 'Please keep this tab open. Large pictures take a little while.' }), h('div', { class: 'ad-dlg-actions' }, cancel)], true);
    var signal = abortCtl.signal;
    try {
      store.saveDraft().catch(function () {});
      var used = store.pendingUsed();
      var total = used.length + 1, done = 0, next = 0;
      function paint(text) { step.textContent = text; bar.value = Math.round(done / total * 100); }
      paint(used.length ? 'Uploading pictures: 0 of ' + used.length : 'Saving...');
      async function worker() {
        while (next < used.length) {
          var path = used[next++], e = S.pending[path];
          if (!e.sha) { var r = await A.api.blob(e.blob, e.type || e.blob.type, signal); e.sha = r.sha; }
          done++;
          paint('Uploading pictures: ' + done + ' of ' + used.length);
        }
      }
      await Promise.all([worker(), worker(), worker()].slice(0, Math.max(1, Math.min(3, used.length))));
      if (signal.aborted) throw { status: 0, code: 'aborted', message: 'Cancelled.' };
      cancel.setAttribute('aria-disabled', 'true'); cancel.disabled = true;
      paint('Saving everything in one commit...');
      var res = await A.api.save({
        baseCommit: S.commit,
        projects: store.normalized(),
        files: used.map(function (p) { return { path: p, blob: S.pending[p].sha }; }),
        remove: removeList
      }, null);
      if (res && res.mode === 'pr') {
        /* main only takes pull requests: the edits are proposed, not published. Keep them here (and as a draft). */
        store.markProposed({ pr: res.pr, url: res.url });
        await store.saveDraft().catch(function () {});
        publishing = false; abortCtl = null;
        updateStatus();
        proposedDialog(res, used.length, removeList.length);
        return;
      }
      var fresh;
      try { fresh = await A.api.state(); } catch (e2) { fresh = null; }
      if (fresh) store.published(fresh);
      else { store.published({ commit: res.commit, projects: store.normalized(), files: [] }); }
      await store.clearDraft().catch(function () {});
      publishing = false; abortCtl = null; draftSavedAt = 0;
      fillProjects(); updateStatus();
      successDialog(res, used.length, removeList.length);
    } catch (err) {
      publishing = false; abortCtl = null;
      if (err && err.code === 'aborted') {
        say('Cancelled.');
        openDialog([h('h2', { class: 'ad-h2', id: 'dlg-title', text: 'Cancelled' }), h('p', { text: 'Nothing was published. Your edits are still here.' }),
          h('div', { class: 'ad-dlg-actions' }, h('button', { type: 'button', class: 'ad-btn is-primary', text: 'Back to editing', on: { click: closeDialog } }))], false);
        return;
      }
      failDialog(err, removeList);
    }
  }

  function successDialog(res, uploaded, removed) {
    var link = null;
    if (res && typeof res.url === 'string' && /^https:\/\//.test(res.url)) link = h('a', { href: res.url, target: '_blank', rel: 'noopener noreferrer', text: 'See this change on GitHub' });
    openDialog([
      h('h2', { class: 'ad-h2', id: 'dlg-title', tabindex: '-1', text: 'Published' }),
      h('p', {}, h('strong', { text: 'Your changes are saved.' }), ' The live site updates about a minute from now (reload the public page then).'),
      h('ul', { class: 'ad-sumlist' },
        h('li', { text: uploaded + (uploaded === 1 ? ' picture file' : ' picture files') + ' uploaded' }),
        removed ? h('li', { text: removed + (removed === 1 ? ' unused file' : ' unused files') + ' deleted' }) : null,
        link ? h('li', {}, link) : null),
      h('div', { class: 'ad-dlg-actions' }, h('button', { type: 'button', class: 'ad-btn is-primary', id: 'dlg-ok', text: 'Keep editing', on: { click: closeDialog } }))
    ], false);
    $('dlg-title').focus();
    say('Published. The live site updates in about a minute.');
  }

  function proposedDialog(res, uploaded, removed) {
    var link = null;
    if (res && typeof res.url === 'string' && /^https:\/\//.test(res.url)) {
      link = h('a', { class: 'ad-btn is-primary', id: 'dlg-open-pr', href: res.url, target: '_blank', rel: 'noopener noreferrer', text: 'Open the pull request' });
    }
    openDialog([
      h('h2', { class: 'ad-h2', id: 'dlg-title', tabindex: '-1', text: 'Saved as a draft for review' }),
      h('p', { text: 'Saved as a draft for review. Open the pull request and click Merge (Squash and merge) to publish; the site updates about a minute after merging.' }),
      h('ul', { class: 'ad-sumlist' },
        res && res.pr ? h('li', { text: 'Pull request #' + res.pr }) : null,
        h('li', { text: uploaded + (uploaded === 1 ? ' picture file' : ' picture files') + ' included' }),
        removed ? h('li', { text: removed + (removed === 1 ? ' unused file' : ' unused files') + ' to delete' }) : null),
      h('p', { class: 'ad-hint', text: 'Nothing is public yet. Your edits stay in the editor and are marked as proposed.' }),
      h('div', { class: 'ad-dlg-actions' }, link, h('button', { type: 'button', class: 'ad-btn', id: 'dlg-ok', text: 'Keep editing', on: { click: closeDialog } }))
    ], false);
    $('dlg-title').focus();
    say('Saved as a draft for review. Open the pull request and merge it to publish.');
  }

  function failDialog(err, removeList) {
    var d = describe(err);
    var actions = [];
    if (d.kind === 'auth') { closeDialog(); sessionLost(); return; }
    if (d.kind === 'conflict') {
      actions.push(h('button', { type: 'button', class: 'ad-btn is-primary', text: 'Load the latest version and keep my edits', on: { click: reloadAfterConflict } }));
    } else if (d.kind === 'auth') {
      actions.push(h('button', { type: 'button', class: 'ad-btn is-primary', text: 'Sign in again', on: { click: function () { closeDialog(); sessionLost(); } } }));
    } else {
      actions.push(h('button', { type: 'button', class: 'ad-btn is-primary', text: 'Try again', on: { click: function () { runPublish(removeList); } } }));
    }
    actions.push(h('button', { type: 'button', class: 'ad-btn', text: 'Close', on: { click: closeDialog } }));
    openDialog([h('h2', { class: 'ad-h2', id: 'dlg-title', tabindex: '-1', text: d.title }), h('p', { role: 'alert', text: d.text }),
      h('p', { class: 'ad-hint', text: 'Nothing was lost. Your edits are saved as a draft on this device.' }), h('div', { class: 'ad-dlg-actions' }, actions)], false);
    $('dlg-title').focus();
  }

  async function reloadAfterConflict() {
    openDialog([h('h2', { class: 'ad-h2', id: 'dlg-title', text: 'Loading the latest version...' }), h('p', { role: 'status', text: 'Keeping your edits.' })], true);
    try {
      await store.saveDraft();
      var rec = await store.readDraft();
      var fresh = await A.api.state();
      store.load(fresh);
      if (rec) store.applyDraft(rec);
      fillProjects(); validateNow(); updateStatus(); refreshPreview();
      closeDialog();
      notice('The latest version was loaded and your edits were applied to the projects you changed. Look it over, then publish again.');
    } catch (err) {
      var d = describe(err);
      openDialog([h('h2', { class: 'ad-h2', id: 'dlg-title', text: d.title }), h('p', { role: 'alert', text: d.text }),
        h('div', { class: 'ad-dlg-actions' }, h('button', { type: 'button', class: 'ad-btn', text: 'Close', on: { click: closeDialog } }))], false);
    }
  }

  /* ---------- log out ---------- */

  function doLogout() {
    function out() {
      A.api.clear();
      saveDraftSoon.cancel();
      Object.keys(S.pending).concat(Object.keys(S.recent)).forEach(function (p) { try { URL.revokeObjectURL((S.pending[p] || S.recent[p]).url); } catch (e) { /* ignore */ } });
      store.reset();
      appLoaded = false; errors = []; closeDialog(); hideToast();
      if (A.review) A.review.reset();
      setTab('projects');
      A.preview.render(null);
      $('restore-bar').hidden = true; $('problems').hidden = true; notice('');
      $('login-lead').textContent = 'You are signed out.'; loginMessage('');
      showView('login'); $('pw').focus();
    }
    if (store.dirty()) {
      store.saveDraft().catch(function () {}).then(function () {
        openDialog([h('h2', { class: 'ad-h2', id: 'dlg-title', text: 'Log out with unpublished changes?' }),
          h('p', { text: 'Your changes are not public. They stay saved as a draft on this device and you can continue them the next time you sign in.' }),
          h('div', { class: 'ad-dlg-actions' }, h('button', { type: 'button', class: 'ad-btn is-primary', text: 'Log out', on: { click: out } }),
            h('button', { type: 'button', class: 'ad-btn', text: 'Stay', on: { click: closeDialog } }))], false);
      });
    } else out();
  }

  /* ---------- start ---------- */

  function init() {
    dlg = $('dlg'); dlgBody = $('dlg-body');
    forms.setHooks({ say: say, toast: toast });
    A.preview.mount($('pv-scroll'));
    function measureTop() { document.documentElement.style.setProperty('--ad-top', $('topbar').offsetHeight + 'px'); }
    if (window.ResizeObserver) new ResizeObserver(measureTop).observe($('topbar'));
    window.addEventListener('resize', measureTop);
    A.api.onAuthLost(sessionLost);

    store.on('structure', function () {
      if (!appLoaded) return;
      forms.render($('form-host'));
    });
    store.on('change', function () {
      if (!appLoaded) return;
      updateStatus(); validateSoon(); saveDraftSoon();
    });

    $('login-form').addEventListener('submit', onLogin);
    $('project-select').addEventListener('change', function (e) {
      forms.ui.activeSection = -1; forms.ui.insertOpen = '';
      store.setSlug(e.target.value);
      validateNow(); refreshPreview(); say('Editing ' + titleOf(e.target.value) + '.');
    });
    $('undo').addEventListener('click', function () { if (store.undo()) { hideToast(); say('Undone.'); } });
    $('redo').addEventListener('click', function () { if (store.redo()) say('Redone.'); });
    $('undo-btn').addEventListener('click', function () { if (store.undo()) { hideToast(); say('Undone.'); } });
    ['edit', 'split', 'preview'].forEach(function (m) { $('mode-' + m).addEventListener('click', function () { setMode(m); }); });
    $('publish').addEventListener('click', startPublish);
    $('logout').addEventListener('click', doLogout);
    $('tab-projects').addEventListener('click', function () { setTab('projects'); });
    $('tab-review').addEventListener('click', function () { setTab('review'); });
    $('tab-projects').addEventListener('keydown', onTabKey);
    $('tab-review').addEventListener('keydown', onTabKey);
    $('notice-close').addEventListener('click', function () { notice(''); });
    $('problems-btn').addEventListener('click', function () {
      showProblems = !showProblems; forms.showRequired(true); forms.decorate(errors); paintProblems();
      if (showProblems) $('problems-h').focus();
    });
    dlg.addEventListener('cancel', function (e) { if (dlg.getAttribute('data-busy') === '1') e.preventDefault(); });
    dlg.addEventListener('close', function () { if (appLoaded && tab === 'projects') { var b = $('publish'); if (b && !b.hidden) b.focus(); } });
    WIDE.addEventListener ? WIDE.addEventListener('change', function () { if (appLoaded) setMode(mode === 'split' && !WIDE.matches ? 'edit' : mode); }) : null;

    document.addEventListener('keydown', function (e) {
      if (!appLoaded || tab !== 'projects' || $('view-app').hidden) return;
      var mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      if (mod && k === 's') { e.preventDefault(); startPublish(); return; }
      var a = document.activeElement, typing = a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT');
      if (mod && !typing && (k === 'z' || k === 'y')) {
        e.preventDefault();
        if (k === 'y' || e.shiftKey) { if (store.redo()) say('Redone.'); } else if (store.undo()) { hideToast(); say('Undone.'); }
      }
    });
    window.addEventListener('beforeunload', function (e) {
      if (appLoaded && (store.dirty() || publishing)) { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('pagehide', function () { if (appLoaded && store.dirty()) store.saveDraft().catch(function () {}); });
    wireDrop();

    // a session from earlier in this tab: go straight in (the server decides whether it is still valid)
    if (A.api.configured() && A.api.hasSession()) enter(); else { showView('login'); $('pw').focus(); }
  }

  A.app = {
    dropDone: function () { dragDepth = 0; overlay(false); },
    setTab: setTab, enter: enter, state: function () { return { mode: mode, errors: errors, loaded: appLoaded }; }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
