/*
  Project pages (#/project/<slug>), data-driven from content/projects.json.
  - Wiki.projects.ready          promise, resolved once content/projects.json has been read (never rejects)
  - Wiki.projects.route(parts)   called by app.js route(); returns true when the route is a project route and
                                 was handled (project page shown, or sent back to the portfolio for an unknown slug)
  Content goes in through DOM APIs / textContent only (never innerHTML). The optional `blocks` array is rendered
  by Wiki.blocks.render (assets/js/blocks.js). Screens switch instantly, no animation.
*/
(function () {
  'use strict';

  var root = (window.Wiki = window.Wiki || {});
  var SLUG_RE = /^[a-z0-9-]+$/;
  var projects = [];
  var loaded = false;

  function $(id) { return document.getElementById(id); }

  function safeHttps(value) {
    try {
      var url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
    } catch (e) {
      return '';
    }
  }

  var ready = fetch('content/projects.json', { cache: 'no-cache' })
    .then(function (r) { return r.ok ? r.json() : { projects: [] }; })
    .catch(function () { return { projects: [] }; })
    .then(function (data) {
      projects = (data && Array.isArray(data.projects) ? data.projects : []).filter(function (p) {
        return p && typeof p.slug === 'string' && SLUG_RE.test(p.slug) && typeof p.title === 'string' && p.title.trim();
      });
      loaded = true;
    });

  function show(project) {
    var title = $('p-title');
    title.textContent = project.title.slice(0, 100);

    var itch = $('p-itch');
    var href = safeHttps(project.itch);
    itch.hidden = !href;
    if (href) itch.href = href;
    itch.textContent = project.title.slice(0, 60) + ' on itch.io';

    var body = $('p-body');
    var count = 0;
    if (Array.isArray(project.blocks) && project.blocks.length && root.blocks) {
      count = root.blocks.render(body, project.blocks);
    } else {
      body.textContent = '';
    }
    body.hidden = count === 0;

    $('portfolio').hidden = true;
    $('wiki').hidden = true;
    $('project').hidden = false;
    document.title = project.title;
    window.scrollTo(0, 0); // a new page: start at the top
    title.focus({ preventScroll: true });
  }

  function route(parts) {
    var page = $('project');
    if (parts[0] !== 'project') {
      page.hidden = true;
      return false;
    }
    if (!loaded) return true; // the first route() runs once the data is in
    var project = parts[1] && projects.filter(function (p) { return p.slug === parts[1]; })[0];
    if (!project) {
      location.replace('#/'); // unknown project: back to the portfolio
      return true;
    }
    show(project);
    return true;
  }

  root.projects = { ready: ready, route: route };
})();
