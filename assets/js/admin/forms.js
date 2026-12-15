/*
  Admin.forms - the editing form for the chosen project: details, sections and every block type, with
  drag-and-drop and Move up / Move down for sections and blocks, picture slots (choose / drop / paste / replace),
  inline errors and undo toasts. The model (Admin.store.state.doc) is edited in place; every edit calls
  store.changed(). DOM only through Admin.u.h (createElement / textContent), never innerHTML.
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};
  var u = A.u, h = u.h, L = u.L, store = A.store;

  var ui = {
    host: null, collapsed: {}, insertOpen: '', activeSection: -1, focusSel: '', selectFocus: false, showRequired: false,
    errors: [], say: function () {}, toast: function () {}, uid: 0
  };
  var drag = null;

  function project() { return store.project(); }
  function slug() { return store.state.slug; }
  function commit(structural, key) { store.changed(key ? slug() + ':' + key : null, !!structural); }
  function structural() { commit(true); }
  function nid(prefix) { ui.uid += 1; return prefix + ui.uid; }
  function isText(n) { return n && (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT'); }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function swap(arr, a, b) { if (b < 0 || b >= arr.length) return false; var t = arr[a]; arr[a] = arr[b]; arr[b] = t; return true; }
  function setOpt(obj, prop, v) { if (v) obj[prop] = v; else delete obj[prop]; }
  function hasFiles(e) {
    var t = e.dataTransfer && e.dataTransfer.types;
    return !!t && Array.prototype.indexOf.call(t, 'Files') >= 0;
  }

  /* ---------- small widgets ---------- */

  function errSlot(key) { return h('div', { class: 'ad-errs', 'data-err': key }); }

  function counter(len, max) {
    var c = h('span', { class: 'ad-count' });
    c.set = function (n) {
      c.textContent = n + ' / ' + max;
      c.className = 'ad-count' + (n > max ? ' is-over' : n > max * 0.9 ? ' is-near' : '');
    };
    c.set(len);
    return c;
  }

  /* One labelled single- or multi-line text field bound to the model through o.set(value). */
  function field(o) {
    var id = nid('f');
    var val = o.value === undefined || o.value === null ? '' : String(o.value);
    var input = o.multiline
      ? h('textarea', { id: id, class: 'ad-in', rows: o.rows || 3, placeholder: o.placeholder, 'data-f': o.key, spellcheck: o.spell === false ? 'false' : null })
      : h('input', { id: id, class: 'ad-in', type: o.type || 'text', placeholder: o.placeholder, 'data-f': o.key, list: o.list, autocomplete: 'off', spellcheck: o.spell === false ? 'false' : null });
    input.value = val;
    var cnt = o.max ? counter(val.length, o.max) : null;
    var grow = o.multiline ? h('div', { class: 'ad-grow', 'data-value': val }, input) : null;
    var slot = errSlot(o.key);
    slot.id = id + '-e';
    input.setAttribute('aria-describedby', slot.id + (o.hint ? ' ' + id + '-h' : ''));
    input.addEventListener('input', function () {
      var v = input.value.replace(/\r\n?/g, '\n');
      if (grow) grow.setAttribute('data-value', v);
      if (cnt) cnt.set(v.length);
      o.set(o.multiline ? v : v.trim());
      commit(false, o.key);
    });
    return h('div', { class: 'ad-field' + (o.small ? ' is-small' : '') },
      h('div', { class: 'ad-label-row' },
        h('label', { class: 'ad-label', for: id }, o.label, o.optional ? h('span', { class: 'ad-opt', text: ' (optional)' }) : null),
        cnt),
      grow || input,
      o.hint ? h('p', { class: 'ad-hint', id: id + '-h', text: o.hint }) : null,
      slot);
  }

  function btn(label, onClick, o) {
    o = o || {};
    var b = h('button', {
      type: 'button', class: 'ad-btn' + (o.primary ? ' is-primary' : '') + (o.small ? ' is-small' : '') + (o.danger ? ' is-danger' : ''),
      'aria-label': o.aria, title: o.title, 'data-act': o.act, text: label
    });
    if (o.disabled) b.setAttribute('aria-disabled', 'true');
    b.addEventListener('click', function (e) {
      if (b.getAttribute('aria-disabled') === 'true') { e.preventDefault(); if (o.why) ui.say(o.why); return; }
      onClick(e);
    });
    return b;
  }

  /* a dropdown bound to an optional property; the first option is the default and removes the property */
  function selectField(o) {
    var id = nid('f');
    var sel = h('select', { id: id, class: 'ad-in', 'data-f': o.key });
    o.options.forEach(function (op) { sel.appendChild(h('option', { value: op[0], text: op[1] })); });
    sel.value = o.value === undefined || o.value === null ? '' : String(o.value);
    sel.addEventListener('change', function () { o.set(sel.value); commit(false, o.key); });
    return h('div', { class: 'ad-field is-small' },
      h('div', { class: 'ad-label-row' }, h('label', { class: 'ad-label', for: id, text: o.label })),
      sel, o.hint ? h('p', { class: 'ad-hint', text: o.hint }) : null);
  }

  /* short strings (tool names) as removable chips */
  function chipsField(o) {
    var id = nid('c');
    var list = h('ul', { class: 'ad-chips', 'aria-label': o.label });
    var input = h('input', { id: id, class: 'ad-in ad-chip-in', type: 'text', autocomplete: 'off' });
    var wrap = h('div', { class: 'ad-chips-wrap', 'data-f': o.key }, list, input);
    function paint() {
      u.clear(list);
      o.items.forEach(function (t, i) {
        list.appendChild(h('li', { class: 'ad-chip' }, h('span', { text: t }),
          h('button', { type: 'button', class: 'ad-chip-x', 'aria-label': 'Remove ' + t, title: 'Remove', text: '×', on: { click: function () {
            o.items.splice(i, 1); if (!o.items.length && o.onEmpty) o.onEmpty();
            paint(); commit(false); ui.say(t + ' removed.'); input.focus();
          } } })));
      });
      var full = o.items.length >= o.max;
      input.disabled = full;
      input.placeholder = full ? 'Limit reached (' + o.max + ')' : 'Type a name, press Enter';
    }
    function add() {
      var parts = input.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      var did = false;
      parts.forEach(function (t) {
        if (o.items.length < o.max && o.items.indexOf(t) < 0) { o.items.push(t); did = true; }
      });
      if (parts.length) { input.value = ''; }
      if (did) { paint(); commit(false); }
    }
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } });
    input.addEventListener('blur', add);
    paint();
    return h('div', { class: 'ad-field' },
      h('div', { class: 'ad-label-row' }, h('label', { class: 'ad-label', for: id }, o.label, h('span', { class: 'ad-opt', text: ' (optional, up to ' + o.max + ')' }))),
      wrap, errSlot(o.key));
  }

  /* ---------- picture slot ---------- */

  function metaOf(path) {
    var p = store.state.pending[path] || store.state.recent[path];
    var size = p ? p.size : store.state.files[path];
    var ext = (path.match(/\.([a-z]+)$/) || [])[1] || '';
    return ext.toUpperCase() + (size ? ' · ' + u.fmtBytes(size) : '') + (store.state.pending[path] ? ' · not published yet' : '');
  }

  /*
    o: { key, path, thumb?, label, wide?, small?, onSet(result), onClear?, multiple?, onMany(results)?, noThumb?, hint? }
    A file can arrive by the button, by drag-and-drop, or by Ctrl+V while a button inside the slot has focus.
  */
  function slot(o) {
    var id = nid('s');
    var root = h('div', { class: 'ad-slot' + (o.wide ? ' is-wide' : '') + (o.small ? ' is-small' : ''), 'data-f': o.key, 'data-slot': '1' });
    var input = h('input', { type: 'file', class: 'ad-file', id: id, accept: 'image/jpeg,image/png,image/webp,image/gif', tabindex: '-1', 'aria-hidden': 'true', multiple: o.multiple ? '' : null });
    var err = h('p', { class: 'ad-slot-err', role: 'alert', hidden: true });
    var status = h('p', { class: 'ad-slot-busy', role: 'status', hidden: true });
    var busy = false;
    var hasPic = !!o.path && !o.multiple;

    function showErr(msg) { err.textContent = msg; err.hidden = !msg; }
    function setBusy(on, text) {
      busy = on; root.classList.toggle('is-busy', on); root.setAttribute('aria-busy', on ? 'true' : 'false');
      status.textContent = on ? text : ''; status.hidden = !on;
    }

    async function take(files) {
      files = Array.prototype.slice.call(files || []).filter(Boolean);
      if (!files.length || busy) return;
      showErr('');
      if (!o.multiple && files.length > 1) files = files.slice(0, 1);
      var results = [], errors = [];
      for (var i = 0; i < files.length; i++) {
        setBusy(true, files.length > 1 ? 'Preparing picture ' + (i + 1) + ' of ' + files.length + '...' : 'Preparing picture...');
        try { results.push(await A.upload.add(files[i], slug(), { thumb: !o.noThumb })); }
        catch (e) { errors.push('"' + (files[i].name || 'picture') + '": ' + (e && e.message ? e.message : 'could not be used.')); }
      }
      setBusy(false);
      var msg = errors.join(' ');
      if (results.length) {
        if (o.multiple) o.onMany(results); else o.onSet(results[0]);
        ui.focusSel = '[data-f="' + o.key + '"] button';
        structural();
        ui.say(results.length + (results.length === 1 ? ' picture added.' : ' pictures added.'));
        if (msg) {   // the slot was drawn again: show the problem on the new one
          var again = ui.host.querySelector('[data-f="' + o.key + '"] .ad-slot-err');
          if (again) { again.textContent = msg; again.hidden = false; }
        }
      } else showErr(msg);
    }
    root.take = take;

    var view = h('div', { class: 'ad-slot-view' });
    var meta = h('p', { class: 'ad-slot-meta', text: hasPic ? metaOf(o.path) : '' });
    if (hasPic) {
      var img = h('img', { class: 'ad-slot-img', src: store.urlFor(o.thumb || o.path), alt: '' });
      img.addEventListener('error', function () { img.classList.add('is-broken'); meta.textContent = 'This picture could not be loaded (a picture published a moment ago can take about a minute to appear).'; });
      view.appendChild(img);
    } else {
      view.appendChild(h('p', { class: 'ad-slot-empty', text: o.multiple ? 'Drop pictures here, paste (Ctrl+V), or choose files.' : 'No picture yet. Drop one here, paste (Ctrl+V), or choose a file.' }));
    }
    var pick = btn(o.multiple ? 'Add pictures...' : (hasPic ? 'Replace picture...' : 'Choose a picture...'), function () { input.click(); }, { small: true, primary: !hasPic });
    var actions = h('div', { class: 'ad-slot-actions' }, pick,
      hasPic && o.onClear ? btn('Remove picture', function () {
        o.onClear(); ui.focusSel = '[data-f="' + o.key + '"] button'; structural(); ui.toast('Picture removed.');
      }, { small: true }) : null);
    root.appendChild(view);
    root.appendChild(meta);
    root.appendChild(actions);
    root.appendChild(h('p', { class: 'ad-hint', text: hasPic ? 'Replacing keeps the position, description and caption.' : (o.hint || 'JPEG, PNG, WebP or GIF. Drop it here, paste it, or choose a file.') }));
    root.appendChild(status);
    root.appendChild(err);
    root.appendChild(input);
    input.addEventListener('change', function () { take(input.files).then(function () { input.value = ''; }); });

    var depth = 0;
    root.addEventListener('dragenter', function (e) { if (hasFiles(e)) { e.preventDefault(); depth++; root.classList.add('is-over'); } });
    root.addEventListener('dragover', function (e) { if (hasFiles(e)) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy'; } });
    root.addEventListener('dragleave', function () { depth = Math.max(0, depth - 1); if (!depth) root.classList.remove('is-over'); });
    root.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault(); e.stopPropagation(); depth = 0; root.classList.remove('is-over');
      if (A.app && A.app.dropDone) A.app.dropDone();
      take(e.dataTransfer.files);
    });
    return h('div', { class: 'ad-slotbox' }, h('p', { class: 'ad-label', text: o.label }), root, errSlot(o.key));
  }

  /* ---------- row lists (facts, links, timeline steps) ---------- */

  function rowsEditor(o) {
    var list = h('ol', { class: 'ad-rowlist', 'aria-label': o.label });
    o.items.forEach(function (it, i) {
      var rowKey = o.key + '#' + i;
      list.appendChild(h('li', { class: 'ad-row', 'data-row': rowKey },
        h('div', { class: 'ad-row-fields' }, o.fields(it, i)),
        h('div', { class: 'ad-row-actions' },
          btn('Up', function () { swap(o.items, i, i - 1); ui.focusSel = '[data-row="' + o.key + '#' + (i - 1) + '"] [data-act="up"]'; structural(); }, { small: true, act: 'up', aria: 'Move ' + o.noun + ' ' + (i + 1) + ' up', disabled: i === 0 }),
          btn('Down', function () { swap(o.items, i, i + 1); ui.focusSel = '[data-row="' + o.key + '#' + (i + 1) + '"] [data-act="down"]'; structural(); }, { small: true, act: 'down', aria: 'Move ' + o.noun + ' ' + (i + 1) + ' down', disabled: i === o.items.length - 1 }),
          btn('Remove', function () {
            o.items.splice(i, 1); if (o.onEmpty && !o.items.length) o.onEmpty();
            ui.focusSel = '[data-add="' + o.key + '"]'; structural(); ui.toast(cap(o.noun) + ' removed.');
          }, { small: true, aria: 'Remove ' + o.noun + ' ' + (i + 1) }))));
    });
    var add = btn('+ Add ' + o.noun, function () {
      o.items.push(o.make());
      ui.focusSel = '[data-row="' + o.key + '#' + (o.items.length - 1) + '"] input, [data-row="' + o.key + '#' + (o.items.length - 1) + '"] textarea';
      structural();
    }, { small: true, disabled: o.items.length >= o.max, why: 'The limit of ' + o.max + ' is reached.' });
    add.setAttribute('data-add', o.key);
    return h('div', { class: 'ad-field' }, h('p', { class: 'ad-label', text: o.label }),
      h('div', { class: 'ad-rows' }, list, add,
        o.items.length >= o.max ? h('p', { class: 'ad-hint', text: 'Limit reached (' + o.max + ').' }) : null,
        errSlot(o.errKey || o.key)));
  }

  /* ---------- project details ---------- */

  function detailsCard(p) {
    var facts = p.facts = p.facts || [];
    var tools = p.tools = p.tools || [];
    var links = p.links = p.links || [];
    return h('section', { class: 'ad-card', 'aria-labelledby': 'ad-details-h' },
      h('h2', { class: 'ad-h2', id: 'ad-details-h', text: 'Project' }),
      h('div', { class: 'ad-grid2' },
        field({ key: 'title', label: 'Title', value: p.title, max: L.title, set: function (v) { p.title = v; } }),
        field({ key: 'status', label: 'Status', value: p.status, max: L.status, optional: true, list: 'ad-status-list', placeholder: 'e.g. Pre-alpha', set: function (v) { setOpt(p, 'status', v); } })),
      h('datalist', { id: 'ad-status-list' }, ['Concept', 'Prototype', 'Pre-alpha', 'Alpha', 'Beta', 'Released', 'Finished'].map(function (s) { return h('option', { value: s }); })),
      field({ key: 'tagline', label: 'Tagline', value: p.tagline, max: L.tagline, multiline: true, rows: 3, optional: true, hint: 'One or two sentences under the title.', set: function (v) { setOpt(p, 'tagline', v); } }),
      field({ key: 'itch', label: 'itch.io address', value: p.itch, optional: true, type: 'url', placeholder: 'https://yourname.itch.io/game', spell: false, set: function (v) { setOpt(p, 'itch', v); } }),
      slot({
        key: 'hero', label: 'Hero image', path: p.hero, wide: true, noThumb: true,
        hint: 'The wide banner under the title. Drop a picture here, paste one, or choose a file. It is cropped to a wide strip, so keep the important part in the middle.',
        onSet: function (r) { p.hero = r.src; }, onClear: function () { delete p.hero; }
      }),
      rowsEditor({
        key: 'facts', label: 'Facts', noun: 'fact', items: facts, max: L.facts, make: function () { return { label: '', value: '' }; },
        onEmpty: function () { delete p.facts; },
        fields: function (f, i) {
          return [field({ key: 'facts.' + i + '.label', label: 'Label', small: true, value: f.label, max: L.factLabel, placeholder: 'Engine', set: function (v) { f.label = v; } }),
                  field({ key: 'facts.' + i + '.value', label: 'Value', small: true, value: f.value, max: L.factValue, placeholder: 'Unity 6', set: function (v) { f.value = v; } })];
        }
      }),
      chipsField({ key: 'tools', label: 'Tools', items: tools, max: L.tools, onEmpty: function () { delete p.tools; } }),
      rowsEditor({
        key: 'links', label: 'Links (buttons under the hero)', noun: 'link', items: links, max: L.links,
        make: function () { return { label: '', url: '' }; }, onEmpty: function () { delete p.links; },
        fields: function (l, i) {
          return [field({ key: 'links.' + i + '.label', label: 'Button text', small: true, value: l.label, max: L.linkLabel, set: function (v) { l.label = v; } }),
                  field({ key: 'links.' + i + '.url', label: 'Address', small: true, type: 'url', spell: false, value: l.url, placeholder: 'https://', set: function (v) { l.url = v; } })];
        }
      }));
  }

  /* ---------- blocks ---------- */

  function newBlock(type) {
    switch (type) {
      case 'text': return { type: 'text', text: '' };
      case 'heading': return { type: 'heading', text: '' };
      case 'list': return { type: 'list', items: [] };
      case 'image': return { type: 'image', src: '', alt: '' };
      case 'gallery': return { type: 'gallery', images: [] };
      case 'video': return { type: 'video', provider: 'youtube', id: '', title: '' };
      case 'link': return { type: 'link', label: '', url: '' };
      case 'timeline': return { type: 'timeline', items: [{ label: '', text: '' }] };
      case 'callout': return { type: 'callout', text: '' };
    }
    return null;
  }

  function imageFields(P, item) {
    return [
      field({ key: P + 'alt', label: 'Description (alt text)', value: item.alt, max: L.alt, hint: 'For people who cannot see the picture. Say what it shows.', set: function (v) { item.alt = v; } }),
      field({ key: P + 'caption', label: 'Caption', value: item.caption, max: L.caption, optional: true, set: function (v) { setOpt(item, 'caption', v); } })
    ];
  }

  function blockBody(si, bi, b) {
    var P = 's' + si + '.b' + bi + '.';
    switch (b.type) {
      case 'text':
        return [field({ key: P + 'text', label: 'Text', multiline: true, rows: 5, value: b.text, max: L.text, hint: 'A blank line starts a new paragraph.', set: function (v) { b.text = v; } })];
      case 'heading':
        return [field({ key: P + 'text', label: 'Heading', value: b.text, max: L.heading, set: function (v) { b.text = v; } })];
      case 'list':
        return [field({
          key: P + 'items', label: 'List items', multiline: true, rows: 5, value: (b.items || []).join('\n'),
          hint: 'One item per line, up to ' + L.listItems + ' items.',
          set: function (v) { b.items = v.split('\n').map(function (s) { return s.trim(); }).filter(Boolean); }
        })];
      case 'image': case 'gif':
        return [slot({
          key: P + 'src', label: b.type === 'gif' ? 'Animated GIF' : 'Picture', path: b.src, thumb: b.thumb,
          onSet: function (r) { b.src = r.src; if (r.thumb) b.thumb = r.thumb; else delete b.thumb; b.type = r.kind === 'gif' ? 'gif' : 'image'; },
          onClear: function () { b.src = ''; delete b.thumb; }
        })].concat(imageFields(P, b));
      case 'gallery': {
        var items = b.images = b.images || [];
        var list = h('ol', { class: 'ad-gallery-list', 'aria-label': 'Gallery pictures' });
        items.forEach(function (g, gi) {
          var GP = P + 'g' + gi + '.', rk = si + '.' + bi + '.g' + gi;
          list.appendChild(h('li', { class: 'ad-gitem', 'data-row': rk },
            h('div', { class: 'ad-gitem-bar' }, h('strong', { class: 'ad-gitem-n', text: 'Picture ' + (gi + 1) }),
              btn('Up', function () { swap(items, gi, gi - 1); ui.focusSel = '[data-row="' + si + '.' + bi + '.g' + (gi - 1) + '"] [data-act="up"]'; structural(); }, { small: true, act: 'up', aria: 'Move picture ' + (gi + 1) + ' up', disabled: gi === 0 }),
              btn('Down', function () { swap(items, gi, gi + 1); ui.focusSel = '[data-row="' + si + '.' + bi + '.g' + (gi + 1) + '"] [data-act="down"]'; structural(); }, { small: true, act: 'down', aria: 'Move picture ' + (gi + 1) + ' down', disabled: gi === items.length - 1 }),
              btn('Remove', function () { items.splice(gi, 1); ui.focusSel = '[data-f="' + P + 'images"] button'; structural(); ui.toast('Picture removed from the gallery.'); }, { small: true, aria: 'Remove picture ' + (gi + 1) })),
            slot({
              key: GP + 'src', label: 'Picture', path: g.src, thumb: g.thumb, small: true,
              onSet: function (r) { g.src = r.src; if (r.thumb) g.thumb = r.thumb; else delete g.thumb; },
              onClear: function () { g.src = ''; delete g.thumb; }
            }),
            imageFields(GP, g)));
        });
        var room = L.gallery - items.length;
        return [list, slot({
          key: P + 'images', label: items.length ? 'Add more pictures' : 'Pictures', path: '', multiple: true, small: true,
          hint: room > 0 ? 'Up to ' + L.gallery + ' pictures per gallery (' + room + ' more fit). You can choose several files at once.' : 'The gallery is full (' + L.gallery + ').',
          onMany: function (rs) {
            rs.slice(0, Math.max(0, L.gallery - items.length)).forEach(function (r) { var g = { src: r.src, alt: '' }; if (r.thumb) g.thumb = r.thumb; items.push(g); });
          }
        }), errSlot(P.slice(0, -1) + '.images')];
      }
      case 'video': {
        var status = h('p', { class: 'ad-hint', role: 'status', text: b.id ? 'Video id: ' + b.id : '' });
        return [field({
          key: P + 'url', label: 'YouTube link', value: b.id ? 'https://youtu.be/' + b.id : '', spell: false,
          placeholder: 'https://www.youtube.com/watch?v=...',
          hint: 'Paste any YouTube link (watch, share, embed or shorts). Only the 11 character video id is saved.',
          set: function (v) {
            var id = u.parseYouTube(v);
            b.id = id; b.provider = 'youtube';
            status.textContent = id ? 'Video id: ' + id : (v ? 'That does not look like a YouTube link.' : '');
          }
        }), status,
        field({ key: P + 'title', label: 'Video title', value: b.title, max: L.videoTitle, hint: 'Read out by screen readers on the play button.', set: function (v) { b.title = v; } }),
        slot({
          key: P + 'poster', label: 'Poster picture (optional)', path: b.poster, noThumb: true, small: true,
          hint: 'Shown on the play button before the video starts. Without one the button is plain black.',
          onSet: function (r) { b.poster = r.src; }, onClear: function () { delete b.poster; }
        })];
      }
      case 'link':
        return [
          field({ key: P + 'label', label: 'Label', value: b.label, max: L.linkLabel, set: function (v) { b.label = v; } }),
          field({ key: P + 'url', label: 'Address', type: 'url', spell: false, value: b.url, placeholder: 'https://', set: function (v) { b.url = v; } }),
          field({ key: P + 'note', label: 'Note', value: b.note, max: L.note, optional: true, set: function (v) { setOpt(b, 'note', v); } })];
      case 'timeline': {
        var steps = b.items = b.items || [];
        return [rowsEditor({
          key: P + 'steps', errKey: P + 'items', label: 'Steps', noun: 'step', items: steps, max: L.timeline,
          make: function () { return { label: '', text: '' }; },
          fields: function (t, ti) {
            return [field({ key: P + 't' + ti + '.label', label: 'Label', small: true, value: t.label, max: L.tlLabel, placeholder: 'Week 1', set: function (v) { t.label = v; } }),
                    field({ key: P + 't' + ti + '.text', label: 'What happened', small: true, multiline: true, rows: 2, value: t.text, max: L.tlText, set: function (v) { t.text = v; } })];
          }
        })];
      }
      case 'callout':
        return [
          field({ key: P + 'title', label: 'Title', value: b.title, max: L.calloutTitle, optional: true, set: function (v) { setOpt(b, 'title', v); } }),
          field({ key: P + 'text', label: 'Text', multiline: true, rows: 3, value: b.text, max: L.callout, set: function (v) { b.text = v; } })];
    }
    return [h('p', { class: 'ad-hint', text: 'Unknown block type "' + b.type + '". It is kept as it is.' })];
  }

  /* a slider bound to an optional whole-number property (percent); 100 = no limit */
  function rangeField(o) {
    var id = nid('f');
    var out = h('span', { class: 'ad-range-val', text: (o.value || 100) + '%' });
    var inp = h('input', { id: id, class: 'ad-range', type: 'range', min: '20', max: '100', step: '5', 'data-f': o.key });
    inp.value = String(o.value || 100);
    inp.addEventListener('input', function () { var v = parseInt(inp.value, 10); out.textContent = v + '%'; o.set(v >= 100 ? 0 : v); commit(false, o.key); });
    return h('div', { class: 'ad-field is-small' },
      h('div', { class: 'ad-label-row' }, h('label', { class: 'ad-label', for: id, text: o.label }), out), inp,
      o.hint ? h('p', { class: 'ad-hint', text: o.hint }) : null);
  }

  var SPACE_OPTS = [['', 'Normal'], ['none', 'None'], ['small', 'Small'], ['large', 'Large'], ['xlarge', 'Extra large']];
  var SIZE_OPTS = [['', 'Natural size'], ['small', 'Small (1/4 width)'], ['medium', 'Medium (1/2 width)'], ['large', 'Large (3/4 width)'], ['full', 'Full width']];
  var ALIGN_OPTS = [['', 'Left'], ['center', 'Centre'], ['right', 'Right']];
  var ASPECT_OPTS = [['', 'Cropped 3:2'], ['auto', 'Natural (no crop)'], ['4:3', 'Cropped 4:3'], ['16:9', 'Cropped 16:9'], ['1:1', 'Cropped square'], ['2:1', 'Cropped 2:1']];
  var COLS_OPTS = [['', 'Automatic'], ['1', '1 (stacked)'], ['2', '2 side by side'], ['3', '3 side by side'], ['4', '4 side by side']];

  function plain(b) {
    var o = { type: 'image', src: b.src };
    if (b.thumb) o.thumb = b.thumb;
    o.alt = b.alt || '';
    if (b.caption) o.caption = b.caption;
    return o;
  }
  function stripImg(g) { var o = { src: g.src, alt: g.alt || '' }; if (g.thumb) o.thumb = g.thumb; if (g.caption) o.caption = g.caption; return o; }
  /* join this picture to the previous picture / gallery so they sit side by side */
  function joinPrev(si, bi) {
    var blocks = project().sections[si].blocks, prev = blocks[bi - 1], cur = blocks[bi];
    if (prev.type === 'gallery') {
      if (prev.images.length >= L.gallery) { ui.say('That gallery is full.'); return; }
      prev.images.push(stripImg(cur));
      if (prev.columns) prev.columns = Math.min(4, prev.images.length);
      blocks.splice(bi, 1);
    } else {
      var g = { type: 'gallery', images: [stripImg(prev), stripImg(cur)], aspect: 'auto', columns: 2 };
      if (prev.space) g.space = prev.space;
      blocks.splice(bi - 1, 2, g);
    }
    ui.focusSel = '[data-blk="' + si + '.' + (bi - 1) + '"]';
    structural(); ui.say('Pictures are now side by side in one gallery.');
  }
  /* turn a gallery back into separate picture blocks */
  function splitGallery(si, bi) {
    var blocks = project().sections[si].blocks, g = blocks[bi];
    var parts = g.images.map(plain);
    if (parts[0] && g.space) parts[0].space = g.space;
    if (blocks.length - 1 + parts.length > L.blocks) { ui.say('Not enough room in this section for separate blocks.'); return; }
    blocks.splice.apply(blocks, [bi, 1].concat(parts));
    ui.focusSel = '[data-blk="' + si + '.' + bi + '"]';
    structural(); ui.say('Gallery split into separate pictures.');
  }

  function layoutFields(si, bi, b) {
    var P = 's' + si + '.b' + bi + '.', sec = project().sections[si];
    var row = [selectField({ key: P + 'space', label: 'Space above', value: b.space, options: SPACE_OPTS, set: function (v) { setOpt(b, 'space', v); } })];
    var acts = [];
    if (b.type === 'text' || b.type === 'list' || b.type === 'callout' || b.type === 'image' || b.type === 'gif') {
      row.push(rangeField({ key: P + 'width', label: 'Width', value: b.width, hint: 'Or drag the orange edge in the preview.', set: function (v) { if (v) b.width = v; else delete b.width; } }));
    }
    if (b.type === 'text' || b.type === 'list' || b.type === 'callout') {
      row.push(selectField({ key: P + 'align', label: 'Position', value: b.align, options: ALIGN_OPTS, set: function (v) { setOpt(b, 'align', v); } }));
    }
    if (b.type === 'image' || b.type === 'gif') {
      row.push(selectField({ key: P + 'size', label: 'Size', value: b.size, options: SIZE_OPTS, set: function (v) { setOpt(b, 'size', v); } }));
      row.push(selectField({ key: P + 'align', label: 'Position', value: b.align, options: ALIGN_OPTS, set: function (v) { setOpt(b, 'align', v); } }));
      var prev = sec.blocks[bi - 1];
      if (prev && (prev.type === 'image' || prev.type === 'gif' || prev.type === 'gallery') && b.src) {
        acts.push(btn('Put next to the previous picture', function () { joinPrev(si, bi); }, { small: true, act: 'join-prev' }));
      }
    } else if (b.type === 'gallery') {
      row.push(selectField({ key: P + 'columns', label: 'Pictures per row', value: b.columns, options: COLS_OPTS, set: function (v) { if (v) b.columns = parseInt(v, 10); else delete b.columns; } }));
      row.push(selectField({ key: P + 'aspect', label: 'Picture shape', value: b.aspect, options: ASPECT_OPTS, set: function (v) { setOpt(b, 'aspect', v); } }));
      if ((b.images || []).length) acts.push(btn('Split into separate pictures', function () { splitGallery(si, bi); }, { small: true, act: 'split-gallery' }));
    }
    return h('div', { class: 'ad-layout' }, h('div', { class: 'ad-grid2' }, row), acts.length ? h('div', { class: 'ad-addrow' }, acts) : null);
  }

  function summary(b) {
    var s = '';
    if (b.type === 'text' || b.type === 'heading' || b.type === 'callout') s = b.text || b.title || '';
    else if (b.type === 'list') s = (b.items || []).length + ' items';
    else if (b.type === 'image' || b.type === 'gif') s = b.alt || (b.src || '').split('/').pop();
    else if (b.type === 'gallery') s = (b.images || []).length + ' pictures';
    else if (b.type === 'video') s = b.title || b.id || '';
    else if (b.type === 'link') s = b.label || '';
    else if (b.type === 'timeline') s = (b.items || []).length + ' steps';
    s = String(s).replace(/\s+/g, ' ').trim();
    return s.length > 60 ? s.slice(0, 57) + '...' : s;
  }

  function blockCard(p, si, bi) {
    var sec = p.sections[si], b = sec.blocks[bi], key = si + '.' + bi;
    var moveTo = null;
    if (p.sections.length > 1) {
      moveTo = h('select', { class: 'ad-in ad-move-to', 'aria-label': 'Move block ' + (bi + 1) + ' to another section', on: { change: function (e) {
        var to = parseInt(e.target.value, 10);
        if (!isNaN(to)) moveBlockTo(si, bi, to, p.sections[to].blocks.length);
      } } }, h('option', { value: '', text: 'Move to...' }),
      p.sections.map(function (s, i) { return i === si ? null : h('option', { value: String(i), text: (i + 1) + '. ' + (s.title || 'Untitled') }); }));
    }
    var grip = h('span', { class: 'ad-grip', draggable: 'true', title: 'Drag to reorder', 'aria-hidden': 'true' });
    var up = btn('Up', function () { moveBlock(si, bi, -1); }, { small: true, act: 'up', aria: 'Move block ' + (bi + 1) + ' up', disabled: si === 0 && bi === 0 });
    var down = btn('Down', function () { moveBlock(si, bi, 1); }, { small: true, act: 'down', aria: 'Move block ' + (bi + 1) + ' down', disabled: si === p.sections.length - 1 && bi === sec.blocks.length - 1 });
    var card = h('li', { class: 'ad-blk' + (ui.selected === key ? ' is-selected' : ''), 'data-blk': key },
      h('div', { class: 'ad-blk-bar' }, grip,
        h('span', { class: 'ad-blk-kind', text: u.BLOCK_TYPES[b.type] || b.type }),
        h('span', { class: 'ad-blk-sum', text: summary(b) }),
        h('span', { class: 'ad-blk-actions' }, moveTo, up, down,
          btn('+', function () { ui.insertOpen = ui.insertOpen === key ? '' : key; ui.focusSel = '[data-blk="' + key + '"] [data-act="insert"]'; renderNow(); }, { small: true, act: 'insert', aria: 'Insert a block below block ' + (bi + 1), title: 'Insert a block below' }),
          btn('Remove', function () { removeBlock(si, bi); }, { small: true, danger: true, act: 'remove', aria: 'Remove block ' + (bi + 1) }))),
      h('div', { class: 'ad-blk-body' }, blockBody(si, bi, b), layoutFields(si, bi, b), errSlot('s' + si + '.b' + bi)));
    if (ui.insertOpen === key) card.appendChild(addMenu(si, bi + 1, 'Insert below'));
    card.addEventListener('focusin', function () { markSelected(si, bi, card); if (A.preview) A.preview.select(si, bi, { scroll: true }); });
    wireDrag(card, grip, { kind: 'blk', si: si, bi: bi });
    return card;
  }

  function markSelected(si, bi, card) {
    var key = si + '.' + bi;
    if (ui.selected === key && card && card.classList.contains('is-selected')) return;
    ui.selected = key;
    if (!ui.host) return;
    Array.prototype.forEach.call(ui.host.querySelectorAll('.ad-blk.is-selected'), function (n) { n.classList.remove('is-selected'); });
    if (card) card.classList.add('is-selected');
  }
  /* a block was clicked in the preview: open its section, scroll to its card and highlight it */
  function selectBlock(si, bi) {
    var p = project(), sec = p && p.sections[si];
    if (!sec) return;
    ui.activeSection = si;
    ui.selected = si + '.' + bi;
    if (ui.collapsed[sec.id]) { ui.collapsed[sec.id] = false; renderNow(); }
    var card = ui.host && ui.host.querySelector('[data-blk="' + si + '.' + bi + '"]');
    if (!card) return;
    markSelected(si, bi, card);
    card.scrollIntoView({ block: 'center' });
    var f = card.querySelector('.ad-blk-body :is(textarea, input:not([type="file"]):not([type="range"]), select)');
    if (f) f.focus({ preventScroll: true });
  }
  /* the model changed outside the form (a drag in the preview): refresh the width slider */
  function sync(si, bi) {
    var r = ui.host && ui.host.querySelector('[data-f="s' + si + '.b' + bi + '.width"]');
    var b = project().sections[si].blocks[bi];
    if (r && b) { r.value = String(b.width || 100); if (r.previousElementSibling) { /* label row holds the value */ } var v = r.parentNode.querySelector('.ad-range-val'); if (v) v.textContent = (b.width || 100) + '%'; }
  }

  function addMenu(si, at, label) {
    var types = ['text', 'heading', 'list', 'image', 'gallery', 'video', 'link', 'timeline', 'callout'];
    var full = project().sections[si].blocks.length >= L.blocks;
    return h('div', { class: 'ad-addrow', role: 'group', 'aria-label': label + ', section ' + (si + 1) },
      h('span', { class: 'ad-label', text: label }),
      types.map(function (t) {
        return btn('+ ' + u.BLOCK_TYPES[t], function () { addBlock(si, t, at); }, { small: true, disabled: full, why: 'This section has the maximum of ' + L.blocks + ' blocks.', act: 'add-' + t });
      }));
  }

  /* ---------- sections ---------- */

  function uniqueId(base, sections, except) {
    base = u.slugify(base, 36) || 'section';
    var id = base, n = 2;
    function taken(x) { return sections.some(function (s) { return s !== except && s.id === x; }); }
    while (taken(id)) { id = base + '-' + n; n++; }
    return id;
  }
  function idIsAuto(sec, oldTitle) {
    var b = u.slugify(oldTitle, 36) || 'section';
    return sec.id === b || new RegExp('^' + b + '-\\d+$').test(sec.id) || /^(new-section|section)(-\d+)?$/.test(sec.id);
  }

  function sectionCard(p, si) {
    var sec = p.sections[si];
    if (!Array.isArray(sec.blocks)) sec.blocks = [];
    var collapsed = !!ui.collapsed[sec.id];
    var bodyId = nid('sb');
    var grip = h('span', { class: 'ad-grip', draggable: 'true', title: 'Drag to reorder', 'aria-hidden': 'true' });
    var toggle = h('button', { type: 'button', class: 'ad-btn is-small ad-toggle', 'aria-expanded': collapsed ? 'false' : 'true', 'aria-controls': bodyId,
      'aria-label': (collapsed ? 'Expand' : 'Collapse') + ' section ' + (si + 1), title: collapsed ? 'Expand' : 'Collapse', text: collapsed ? '+' : '−',
      on: { click: function () { ui.collapsed[sec.id] = !collapsed; ui.focusSel = '[data-sec="' + si + '"] .ad-toggle'; renderNow(); } } });
    var title = h('input', { class: 'ad-in ad-sec-title', type: 'text', value: sec.title || '', placeholder: 'Section title', 'data-f': 's' + si + '.title', 'aria-label': 'Title of section ' + (si + 1), autocomplete: 'off' });
    title.addEventListener('input', function () {
      var old = sec.title || '', v = title.value.trim(), auto = idIsAuto(sec, old);
      sec.title = v;
      if (auto && v) {
        sec.id = uniqueId(v, p.sections, sec);
        var idIn = ui.host.querySelector('[data-f="s' + si + '.id"]');
        if (idIn) idIn.value = sec.id;
      }
      commit(false, 's' + si + '.title');
    });
    title.addEventListener('focus', function () { if (A.preview) A.preview.scrollToSection(sec.id, sec.title, si); });
    var card = h('li', { class: 'ad-sec' + (collapsed ? ' is-collapsed' : ''), 'data-sec': String(si) },
      h('div', { class: 'ad-sec-bar' }, grip, h('span', { class: 'ad-sec-n', text: String(si + 1) }), title,
        h('span', { class: 'ad-sec-meta', text: sec.blocks.length + (sec.blocks.length === 1 ? ' block' : ' blocks') }),
        h('span', { class: 'ad-blk-actions' }, toggle,
          btn('Up', function () { moveSection(si, -1); }, { small: true, act: 'up', aria: 'Move section ' + (si + 1) + ' up', disabled: si === 0 }),
          btn('Down', function () { moveSection(si, 1); }, { small: true, act: 'down', aria: 'Move section ' + (si + 1) + ' down', disabled: si === p.sections.length - 1 }),
          btn('Remove', function () { removeSection(si); }, { small: true, danger: true, act: 'remove', aria: 'Remove section ' + (si + 1) }))),
      errSlot('s' + si + '.title'));
    if (!collapsed) {
      var blocks = h('ol', { class: 'ad-blocks', 'aria-label': 'Blocks of section ' + (si + 1) });
      sec.blocks.forEach(function (_, bi) { blocks.appendChild(blockCard(p, si, bi)); });
      if (!sec.blocks.length) blocks.appendChild(h('li', { class: 'ad-empty-blocks', text: 'No blocks yet. Add one below, or drop pictures anywhere on this page.' }));
      var secTools = sec.tools = sec.tools || [];
      card.appendChild(h('div', { class: 'ad-sec-body', id: bodyId },
        h('div', { class: 'ad-grid2' },
          field({
            key: 's' + si + '.id', label: 'Link name', small: true, value: sec.id, spell: false,
            hint: 'Used in the Overview link. Letters, numbers and dashes. It follows the title until you change it.',
            set: function (v) { sec.id = v; }
          }),
          chipsField({ key: 's' + si + '.tools', label: 'Tools in this section', items: secTools, max: L.sectionTools, onEmpty: function () { delete sec.tools; } })),
        blocks,
        errSlot('s' + si + '.blocks'),
        addMenu(si, sec.blocks.length, 'Add a block')));
    }
    card.addEventListener('focusin', function () { ui.activeSection = si; });
    wireDrag(card, grip, { kind: 'sec', si: si });
    return card;
  }

  function sectionsCard(p) {
    var secs = p.sections = p.sections || [];
    var list = h('ol', { class: 'ad-sections', 'aria-label': 'Sections' });
    secs.forEach(function (_, si) { list.appendChild(sectionCard(p, si)); });
    var allCollapsed = secs.length && secs.every(function (s) { return ui.collapsed[s.id]; });
    return h('section', { class: 'ad-card', 'aria-labelledby': 'ad-sections-h' },
      h('div', { class: 'ad-card-head' },
        h('h2', { class: 'ad-h2', id: 'ad-sections-h', text: 'Sections' }),
        secs.length > 1 ? btn(allCollapsed ? 'Expand all' : 'Collapse all', function () {
          secs.forEach(function (s) { ui.collapsed[s.id] = !allCollapsed; }); renderNow();
        }, { small: true }) : null),
      h('p', { class: 'ad-hint', text: 'The page is built from sections; they become the Overview on the page. Drag the dotted handle, or use Up and Down. Pictures dropped anywhere on this page become picture blocks in the section you last worked in.' }),
      list,
      errSlot('sections'),
      h('div', { class: 'ad-addrow' }, btn('+ Add section', function () { addSection(); }, { primary: true, act: 'add-section', disabled: secs.length >= L.sections, why: 'The maximum of ' + L.sections + ' sections is reached.' })));
  }

  /* ---------- operations ---------- */

  function addSection() {
    var p = project();
    p.sections = p.sections || [];
    if (p.sections.length >= L.sections) return;
    p.sections.push({ id: uniqueId('new-section', p.sections), title: 'New section', blocks: [] });
    var si = p.sections.length - 1;
    ui.activeSection = si;
    ui.focusSel = '[data-f="s' + si + '.title"]'; ui.selectFocus = true;
    structural(); ui.say('Section added.');
  }
  function moveSection(si, d) {
    var p = project(), to = si + d;
    if (to < 0 || to >= p.sections.length) return;
    swap(p.sections, si, to);
    ui.focusSel = '[data-sec="' + to + '"] > .ad-sec-bar [data-act="' + (d < 0 ? 'up' : 'down') + '"]';
    structural(); ui.say('Section moved to position ' + (to + 1) + ' of ' + p.sections.length + '.');
  }
  function removeSection(si) {
    var p = project(), s = p.sections[si];
    p.sections.splice(si, 1);
    ui.focusSel = '[data-act="add-section"]';
    structural(); ui.toast('Section "' + (s.title || 'Untitled') + '" removed.');
  }
  function addBlock(si, type, at) {
    var sec = project().sections[si];
    if (sec.blocks.length >= L.blocks) return;
    sec.blocks.splice(at, 0, newBlock(type));
    ui.insertOpen = ''; ui.activeSection = si; ui.collapsed[sec.id] = false;
    ui.focusSel = '[data-blk="' + si + '.' + at + '"] .ad-blk-body :is(input:not([type="file"]), textarea, button)';
    structural(); ui.say(u.BLOCK_TYPES[type] + ' block added.');
  }
  function moveBlock(si, bi, d) {
    var p = project(), sec = p.sections[si], to = bi + d;
    if (to >= 0 && to < sec.blocks.length) {
      swap(sec.blocks, bi, to);
      ui.focusSel = '[data-blk="' + si + '.' + to + '"] .ad-blk-bar [data-act="' + (d < 0 ? 'up' : 'down') + '"]';
      structural(); ui.say('Block moved to position ' + (to + 1) + ' of ' + sec.blocks.length + '.');
      return;
    }
    var ns = si + d;          // past the edge: continue into the neighbouring section
    if (ns < 0 || ns >= p.sections.length) return;
    moveBlockTo(si, bi, ns, d < 0 ? p.sections[ns].blocks.length : 0);
  }
  function moveBlockTo(si, bi, ti, at) {
    var p = project(), b = p.sections[si].blocks[bi];
    if (si !== ti && p.sections[ti].blocks.length >= L.blocks) { ui.say('That section is full.'); return; }
    p.sections[si].blocks.splice(bi, 1);
    if (si === ti && at > bi) at--;
    p.sections[ti].blocks.splice(at, 0, b);
    ui.collapsed[p.sections[ti].id] = false;
    ui.focusSel = '[data-blk="' + ti + '.' + at + '"] .ad-blk-bar button';
    structural(); ui.say('Block moved to section ' + (ti + 1) + ', position ' + (at + 1) + '.');
  }
  function removeBlock(si, bi) {
    var sec = project().sections[si], b = sec.blocks[bi];
    sec.blocks.splice(bi, 1);
    var next = Math.min(bi, sec.blocks.length - 1);
    ui.focusSel = next >= 0 ? '[data-blk="' + si + '.' + next + '"] .ad-blk-bar button' : '[data-sec="' + si + '"] .ad-addrow button';
    structural(); ui.toast((u.BLOCK_TYPES[b.type] || 'Block') + ' block removed.');
  }

  /* ---------- drag and drop reordering (Up / Down stay available for the keyboard) ---------- */

  function clearMarks() {
    if (!ui.host) return;
    Array.prototype.forEach.call(ui.host.querySelectorAll('.is-drop-before, .is-drop-after, .is-drop-into, .is-dragging'), function (n) {
      n.classList.remove('is-drop-before', 'is-drop-after', 'is-drop-into', 'is-dragging');
    });
  }
  function half(e, node) { var r = node.getBoundingClientRect(); return e.clientY < r.top + r.height / 2 ? 'before' : 'after'; }
  function accepts(info) { return !!drag && (info.kind === drag.kind || (info.kind === 'sec' && drag.kind === 'blk')); }

  function wireDrag(card, grip, info) {
    grip.addEventListener('dragstart', function (e) {
      drag = info;
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', 'wiki-admin-move'); } catch (x) { /* ignore */ }
      try { e.dataTransfer.setDragImage(card, 12, 12); } catch (x) { /* ignore */ }
      card.classList.add('is-dragging');
    });
    grip.addEventListener('dragend', function () { drag = null; clearMarks(); });
    card.addEventListener('dragover', function (e) {
      if (hasFiles(e) || !accepts(info)) return;
      e.preventDefault(); e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      var was = card.className;
      clearMarks();
      if (/is-dragging/.test(was)) card.classList.add('is-dragging');
      if (info.kind === 'sec' && drag.kind === 'blk') card.classList.add('is-drop-into');
      else card.classList.add(half(e, card) === 'before' ? 'is-drop-before' : 'is-drop-after');
    });
    card.addEventListener('drop', function (e) {
      if (hasFiles(e) || !accepts(info)) return;
      e.preventDefault(); e.stopPropagation();
      var d = drag, after = half(e, card) === 'after', p = project();
      drag = null; clearMarks();
      if (d.kind === 'sec') {
        var from = d.si, to = info.si + (after ? 1 : 0);
        if (from < to) to--;
        if (from === to) return;
        p.sections.splice(to, 0, p.sections.splice(from, 1)[0]);
        ui.focusSel = '[data-sec="' + to + '"] .ad-toggle';
        structural(); ui.say('Section moved to position ' + (to + 1) + '.');
      } else if (info.kind === 'sec') {
        moveBlockTo(d.si, d.bi, info.si, p.sections[info.si].blocks.length);
      } else {
        var at = info.bi + (after ? 1 : 0);
        if (d.si === info.si && (d.bi === at || d.bi + 1 === at)) return;
        moveBlockTo(d.si, d.bi, info.si, at);
      }
    });
  }

  /* ---------- render ---------- */

  function renderNow() { render(ui.host); }

  function render(host) {
    ui.host = host;
    var p = project();
    u.clear(host);
    if (!p) { host.appendChild(h('p', { class: 'ad-empty', text: 'There is no project to edit.' })); return; }
    host.appendChild(detailsCard(p));
    host.appendChild(sectionsCard(p));
    if (ui.focusSel) {
      var target = host.querySelector(ui.focusSel), sel = ui.selectFocus;
      ui.focusSel = ''; ui.selectFocus = false;
      if (target) { target.focus(); if (sel && target.select) target.select(); }
    }
    decorate(ui.errors);
  }

  /* inline messages for the current project; "required" ones only after the owner tried to publish */
  function decorate(errors) {
    ui.errors = errors || [];
    if (!ui.host) return;
    Array.prototype.forEach.call(ui.host.querySelectorAll('[data-err]'), function (n) { u.clear(n); });
    Array.prototype.forEach.call(ui.host.querySelectorAll('[aria-invalid], .is-invalid'), function (n) { n.removeAttribute('aria-invalid'); n.classList.remove('is-invalid'); });
    var sl = slug(), seen = {};
    ui.errors.forEach(function (e) {
      if (e.slug !== sl || (e.kind === 'required' && !ui.showRequired)) return;
      var k = e.key, mark = ui.host.querySelector('[data-f="' + k + '"]');
      var holder = ui.host.querySelector('[data-err="' + k + '"]');
      if (!holder) {
        var m = k.match(/^(s\d+)\.(b\d+)\./);
        holder = m ? ui.host.querySelector('[data-err="' + m[1] + '.' + m[2] + '"]') : null;
      }
      if (mark) { if (isText(mark)) mark.setAttribute('aria-invalid', 'true'); else mark.classList.add('is-invalid'); }
      if (holder && !seen[k + e.msg]) { seen[k + e.msg] = 1; holder.appendChild(h('p', { class: 'ad-err', text: e.msg })); }
    });
  }

  function focusField(key) {
    if (!ui.host) return false;
    var t = ui.host.querySelector('[data-f="' + key + '"]');
    if (!t) {
      var m = key.match(/^s(\d+)\./), p = project();
      var sec = m && p.sections[parseInt(m[1], 10)];
      if (sec && ui.collapsed[sec.id]) { ui.collapsed[sec.id] = false; renderNow(); t = ui.host.querySelector('[data-f="' + key + '"]'); }
    }
    if (!t) return false;
    var f = t.matches('input, textarea, select, button') ? t : (t.querySelector('button, input:not([type="file"]), textarea') || t);
    f.focus({ preventScroll: true });
    t.scrollIntoView({ block: 'center' });
    return true;
  }

  /* pictures that arrive without a slot (dropped on the page, pasted): new picture blocks in the active section */
  async function addFiles(files) {
    var p = project();
    if (!p) return { added: 0, errors: ['Choose a project first.'], section: 0 };
    p.sections = p.sections || [];
    if (!p.sections.length) p.sections.push({ id: uniqueId('pictures', p.sections), title: 'Pictures', blocks: [] });
    var si = ui.activeSection >= 0 && ui.activeSection < p.sections.length ? ui.activeSection : p.sections.length - 1;
    var sec = p.sections[si], added = 0, errors = [];
    files = Array.prototype.slice.call(files);
    for (var i = 0; i < files.length; i++) {
      if (sec.blocks.length >= L.blocks) { errors.push('The section is full.'); break; }
      ui.say('Preparing picture ' + (i + 1) + ' of ' + files.length + '...');
      try {
        var r = await A.upload.add(files[i], slug(), {});
        var b = { type: r.kind === 'gif' ? 'gif' : 'image', src: r.src, alt: '' };
        if (r.thumb) b.thumb = r.thumb;
        sec.blocks.push(b); added++;
      } catch (e) { errors.push('"' + (files[i].name || 'picture') + '": ' + (e && e.message ? e.message : 'could not be used.')); }
    }
    if (added) {
      ui.collapsed[sec.id] = false;
      ui.focusSel = '[data-blk="' + si + '.' + (sec.blocks.length - 1) + '"] [data-f$=".alt"]';
      structural();
    }
    return { added: added, errors: errors, section: si + 1 };
  }

  A.forms = {
    selectBlock: selectBlock, sync: sync, ui: ui, render: render, decorate: decorate, focusField: focusField, addFiles: addFiles,
    setHooks: function (hooks) { ui.say = hooks.say; ui.toast = hooks.toast; },
    showRequired: function (on) { ui.showRequired = !!on; }
  };
})();
