/*
  Admin.upload.add(file, slug, { thumb }) -> Promise<{ kind:'image'|'gif', src, thumb? , width, height }>
  Processes the picture in the browser (Admin.images), picks a safe never-used file name
  content/projects/<slug>/<name>-<rand>.(webp|jpg|gif) (+ <name>-<rand>-t.webp) and registers the result as an
  unpublished upload in the store. Rejects { code, message } with a message the owner can read.
*/
(function () {
  'use strict';

  var A = window.Admin = window.Admin || {};

  function stemFor(file, slug) {
    var raw = String(file && file.name || '').replace(/\.[^.]*$/, '');
    var base = A.u.slugify(raw, 40) || 'image';
    for (var i = 0; i < 20; i++) {
      var stem = base + '-' + A.u.rand(4 + (i > 5 ? 2 : 0));
      var dir = 'content/projects/' + slug + '/';
      if (!A.store.pathTaken(dir + stem + '.webp') && !A.store.pathTaken(dir + stem + '.jpg') && !A.store.pathTaken(dir + stem + '.gif') &&
          !A.store.pathTaken(dir + stem + '-t.webp') && !A.store.pathTaken(dir + stem + '-t.jpg')) return stem;
    }
    return base + '-' + A.u.rand(10);
  }

  async function add(file, slug, opts) {
    opts = opts || {};
    var out = await A.images.prepare(file);
    var dir = 'content/projects/' + slug + '/';
    var stem = stemFor(file, slug);
    var src = dir + stem + '.' + out.main.ext;
    A.store.addPending(src, out.main.blob, out.main.blob.type);
    var res = { kind: out.kind, src: src, width: out.main.width, height: out.main.height, bytes: out.main.blob.size };
    if (out.thumb && opts.thumb !== false) {
      var t = dir + stem + '-t.' + out.thumb.ext;
      A.store.addPending(t, out.thumb.blob, out.thumb.blob.type);
      res.thumb = t;
    }
    return res;
  }

  A.upload = { add: add };
})();
