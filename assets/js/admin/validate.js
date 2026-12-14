/*
  Admin.validate(doc) -> [{ slug, key, kind: 'required'|'invalid', msg, where }]
  Mirrors the fixed project schema. `key` is the data-f key of the field in the editor form.
  (When the project engine provides Wiki.projects.validate, the app runs it as a second gate.)
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};
  var L = A.u.L;
  var NAME_RE = /^[a-z0-9._-]{1,80}$/;
  var ID_RE = /^[a-z0-9-]{1,40}$/;

  function pathOk(slug, p) {
    var prefix = 'content/projects/' + slug + '/';
    if (typeof p !== 'string' || p.indexOf(prefix) !== 0) return false;
    var name = p.slice(prefix.length);
    return NAME_RE.test(name) && /\.(webp|jpg|png|gif)$/.test(name);
  }

  function validateProject(p) {
    var out = [];
    var slug = p.slug;
    var where = '';
    function add(key, kind, msg) { out.push({ slug: slug, key: key, kind: kind, msg: msg, where: where }); }
    function str(v) { return typeof v === 'string' ? v : ''; }

    function text(key, v, max, required, label) {
      v = str(v);
      if (!v.trim()) { if (required) add(key, 'required', label + ' is required.'); return; }
      if (v.length > max) add(key, 'invalid', label + ' is ' + (v.length - max) + ' characters too long (max ' + max + ').');
    }
    function url(key, v, required, label) {
      v = str(v).trim();
      if (!v) { if (required) add(key, 'required', label + ' is required.'); return; }
      if (!A.u.isHttps(v)) add(key, 'invalid', label + ' must be a full address starting with https://');
    }
    function img(key, v, required, label) {
      if (!v) { if (required) add(key, 'required', 'Choose a picture.'); return; }
      if (!pathOk(slug, v)) add(key, 'invalid', label + ' has an invalid picture path.');
    }

    where = 'Project details';
    text('title', p.title, L.title, true, 'Title');
    text('status', p.status, L.status, false, 'Status');
    text('tagline', p.tagline, L.tagline, false, 'Tagline');
    url('itch', p.itch, false, 'itch.io address');
    img('hero', p.hero, false, 'Hero image');

    var facts = p.facts || [];
    if (facts.length > L.facts) add('facts', 'invalid', 'At most ' + L.facts + ' facts.');
    facts.forEach(function (f, i) {
      text('facts.' + i + '.label', f.label, L.factLabel, true, 'Fact ' + (i + 1) + ' label');
      text('facts.' + i + '.value', f.value, L.factValue, true, 'Fact ' + (i + 1) + ' value');
    });
    var tools = p.tools || [];
    if (tools.length > L.tools) add('tools', 'invalid', 'At most ' + L.tools + ' tools.');
    tools.forEach(function (t) { if (!str(t).trim() || t.length > L.tool) add('tools', 'invalid', 'Tool names must be 1 to ' + L.tool + ' characters.'); });
    var links = p.links || [];
    if (links.length > L.links) add('links', 'invalid', 'At most ' + L.links + ' links.');
    links.forEach(function (l, i) {
      text('links.' + i + '.label', l.label, L.linkLabel, true, 'Link ' + (i + 1) + ' label');
      url('links.' + i + '.url', l.url, true, 'Link ' + (i + 1) + ' address');
    });

    var sections = p.sections || [];
    if (sections.length > L.sections) add('sections', 'invalid', 'At most ' + L.sections + ' sections.');
    var seen = {};
    sections.forEach(function (s, si) {
      var sp = 's' + si;
      where = 'Section ' + (si + 1) + (str(s.title).trim() ? ' "' + s.title.trim().slice(0, 40) + '"' : '');
      text(sp + '.title', s.title, L.sectionTitle, true, 'Section title');
      if (!ID_RE.test(str(s.id))) add(sp + '.id', 'invalid', 'The link name may only use a-z, 0-9 and dashes (1 to 40 characters).');
      else if (seen[s.id]) add(sp + '.id', 'invalid', 'Another section already uses the link name "' + s.id + '".');
      seen[s.id] = true;
      if ((s.tools || []).length > L.sectionTools) add(sp + '.tools', 'invalid', 'At most ' + L.sectionTools + ' tools per section.');
      (s.tools || []).forEach(function (t) { if (!str(t).trim() || t.length > L.tool) add(sp + '.tools', 'invalid', 'Tool names must be 1 to ' + L.tool + ' characters.'); });
      var blocks = s.blocks || [];
      if (blocks.length > L.blocks) add(sp + '.blocks', 'invalid', 'At most ' + L.blocks + ' blocks per section.');
      blocks.forEach(function (b, bi) {
        var bp = sp + '.b' + bi;
        where = 'Section ' + (si + 1) + ', block ' + (bi + 1) + ' (' + (A.u.BLOCK_TYPES[b.type] || b.type) + ')';
        switch (b.type) {
          case 'text': text(bp + '.text', b.text, L.text, true, 'Text'); break;
          case 'heading': text(bp + '.text', b.text, L.heading, true, 'Heading'); break;
          case 'list':
            if (!b.items || !b.items.length) add(bp + '.items', 'required', 'The list needs at least one item.');
            else {
              if (b.items.length > L.listItems) add(bp + '.items', 'invalid', 'At most ' + L.listItems + ' list items.');
              b.items.forEach(function (it) { if (str(it).length > L.listItem) add(bp + '.items', 'invalid', 'A list item is longer than ' + L.listItem + ' characters.'); });
            }
            break;
          case 'image': case 'gif':
            img(bp + '.src', b.src, true, 'This picture');
            if (b.thumb) img(bp + '.src', b.thumb, false, 'Thumbnail');
            text(bp + '.alt', b.alt, L.alt, true, 'Picture description (alt text)');
            text(bp + '.caption', b.caption, L.caption, false, 'Caption');
            break;
          case 'gallery':
            if (!b.images || !b.images.length) add(bp + '.images', 'required', 'The gallery needs at least one picture.');
            else if (b.images.length > L.gallery) add(bp + '.images', 'invalid', 'At most ' + L.gallery + ' pictures per gallery.');
            (b.images || []).forEach(function (g, gi) {
              var gp = bp + '.g' + gi;
              img(gp + '.src', g.src, true, 'Gallery picture ' + (gi + 1));
              if (g.thumb) img(gp + '.src', g.thumb, false, 'Thumbnail');
              text(gp + '.alt', g.alt, L.alt, true, 'Description of picture ' + (gi + 1));
              text(gp + '.caption', g.caption, L.caption, false, 'Caption of picture ' + (gi + 1));
            });
            break;
          case 'video':
            if (!/^[A-Za-z0-9_-]{11}$/.test(str(b.id))) add(bp + '.url', b.id ? 'invalid' : 'required', b.id ? 'The video id is invalid.' : 'Paste a YouTube link.');
            text(bp + '.title', b.title, L.videoTitle, true, 'Video title');
            img(bp + '.poster', b.poster, false, 'Poster');
            break;
          case 'link':
            text(bp + '.label', b.label, L.linkLabel, true, 'Label');
            url(bp + '.url', b.url, true, 'Address');
            text(bp + '.note', b.note, L.note, false, 'Note');
            break;
          case 'timeline':
            if (!b.items || !b.items.length) add(bp + '.items', 'required', 'The timeline needs at least one step.');
            else if (b.items.length > L.timeline) add(bp + '.items', 'invalid', 'At most ' + L.timeline + ' timeline steps.');
            (b.items || []).forEach(function (t, ti) {
              text(bp + '.t' + ti + '.label', t.label, L.tlLabel, true, 'Step ' + (ti + 1) + ' label');
              text(bp + '.t' + ti + '.text', t.text, L.tlText, true, 'Step ' + (ti + 1) + ' text');
            });
            break;
          case 'callout':
            text(bp + '.title', b.title, L.calloutTitle, false, 'Callout title');
            text(bp + '.text', b.text, L.callout, true, 'Callout text');
            break;
          default: add(bp, 'invalid', 'Unknown block type "' + b.type + '".');
        }
      });
    });
    return out;
  }

  A.validate = function (doc) {
    var all = [];
    (doc.projects || []).forEach(function (p) { all = all.concat(validateProject(p)); });
    return all;
  };
})();
