// Server-side validation of content/projects.json for the admin editor. Mirrors what assets/js/projects.js renders.
// validateProjects(doc) -> { errors: [string], images: [{ path, at }] }. Every error names the exact path,
// e.g. "projects[1].sections[2].blocks[5].src: ...". `images` lists every image path the document points at, so the
// caller can check that each one exists in the repository or in the same save.

export const IMAGE_PATH_RE = /^content\/projects\/[a-z0-9-]{1,40}\/[a-z0-9._-]{1,80}\.(webp|jpg|png|gif)$/;
export const isImagePath = (p) => typeof p === 'string' && IMAGE_PATH_RE.test(p) && !p.includes('..');
export const PROJECTS_FILE = 'content/projects.json';
export const MAX_JSON_BYTES = 400 * 1024;

const SLUG_RE = /^[a-z0-9-]{1,40}$/;
const YT_RE = /^[A-Za-z0-9_-]{11}$/;
const MAX_ERRORS = 20;
const SINGLE_LINE = /[\u0000-\u001f\u007f]/; // no control characters at all
const MULTI_LINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/; // newline, carriage return and tab are fine

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validateProjects(doc) {
  const errors = [];
  const images = [];
  const err = (at, msg) => { if (errors.length < MAX_ERRORS) errors.push(`${at}: ${msg}`); };

  function exact(obj, allowed, at) {
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) err(`${at}.${k}`, 'unknown field');
  }
  function str(v, at, { min = 0, max, multi = false, required = true } = {}) {
    if (v === undefined && !required) return false;
    if (typeof v !== 'string') { err(at, 'must be a string'); return false; }
    if (v.length < min) { err(at, min === 1 ? 'must not be empty' : `must be at least ${min} characters`); return false; }
    if (Array.from(v).length > max) { err(at, `must be at most ${max} characters`); return false; }
    if ((multi ? MULTI_LINE : SINGLE_LINE).test(v)) { err(at, 'contains control characters'); return false; }
    return true;
  }
  function url(v, at, required = true) {
    if (v === undefined && !required) return;
    if (typeof v !== 'string' || v.length === 0 || v.length > 500 || /[\s\u0000-\u001f\u007f]/.test(v)) { err(at, 'must be an https URL (up to 500 characters)'); return; }
    let u;
    try { u = new URL(v); } catch { err(at, 'must be a valid https URL'); return; }
    if (u.protocol !== 'https:' || !u.hostname) err(at, 'must start with https://');
    else if (u.username || u.password) err(at, 'must not contain a username or password');
  }
  function img(v, at, required) {
    if (v === undefined && !required) return;
    if (!isImagePath(v)) { err(at, 'must be an image path like content/projects/<slug>/<name>.webp (webp, jpg, png or gif)'); return; }
    images.push({ path: v, at });
  }
  function arr(v, at, max, required = true) {
    if (v === undefined && !required) return null;
    if (!Array.isArray(v)) { err(at, 'must be a list'); return null; }
    if (v.length > max) { err(at, `can have at most ${max} entries`); return null; }
    return v;
  }
  function block(b, at) {
    if (!isObj(b)) { err(at, 'must be an object'); return; }
    if (b.space !== undefined && !['none', 'small', 'large', 'xlarge'].includes(b.space)) err(`${at}.space`, 'must be none, small, large or xlarge');
    if (['text', 'list', 'callout', 'image', 'gif'].includes(b.type)) {
      if (b.width !== undefined && !(Number.isInteger(b.width) && b.width >= 20 && b.width <= 100)) err(`${at}.width`, 'must be a whole number from 20 to 100');
      if (b.align !== undefined && !['left', 'center', 'right'].includes(b.align)) err(`${at}.align`, 'must be left, center or right');
    }
    switch (b.type) {
      case 'text':
        exact(b, ['type', 'text', 'space', 'width', 'align'], at);
        str(b.text, `${at}.text`, { min: 1, max: 6000, multi: true });
        break;
      case 'heading':
        exact(b, ['type', 'text', 'space'], at);
        str(b.text, `${at}.text`, { min: 1, max: 150 });
        break;
      case 'list': {
        exact(b, ['type', 'items', 'space', 'width', 'align'], at);
        const items = arr(b.items, `${at}.items`, 30);
        if (items) items.forEach((it, i) => str(it, `${at}.items[${i}]`, { min: 1, max: 400 }));
        break;
      }
      case 'image':
      case 'gif':
        exact(b, ['type', 'src', 'thumb', 'alt', 'caption', 'size', 'align', 'space', 'width'], at);
        if (b.size !== undefined && !['small', 'medium', 'large', 'full'].includes(b.size)) err(`${at}.size`, 'must be small, medium, large or full');
        if (b.align !== undefined && !['left', 'center', 'right'].includes(b.align)) err(`${at}.align`, 'must be left, center or right');
        img(b.src, `${at}.src`, true);
        img(b.thumb, `${at}.thumb`, false);
        str(b.alt, `${at}.alt`, { max: 250 });
        str(b.caption, `${at}.caption`, { max: 300, multi: true, required: false });
        break;
      case 'gallery': {
        exact(b, ['type', 'images', 'aspect', 'columns', 'space'], at);
        if (b.columns !== undefined && ![1, 2, 3, 4].includes(b.columns)) err(`${at}.columns`, 'must be 1, 2, 3 or 4');
        if (b.aspect !== undefined && !['3:2', '4:3', '16:9', '1:1', '2:1', 'auto'].includes(b.aspect)) err(`${at}.aspect`, 'must be 3:2, 4:3, 16:9, 1:1, 2:1 or auto');
        const list = arr(b.images, `${at}.images`, 12);
        if (list) {
          if (!list.length) err(`${at}.images`, 'needs at least one image');
          list.forEach((it, i) => {
            const p = `${at}.images[${i}]`;
            if (!isObj(it)) { err(p, 'must be an object'); return; }
            exact(it, ['src', 'thumb', 'alt', 'caption'], p);
            img(it.src, `${p}.src`, true);
            img(it.thumb, `${p}.thumb`, false);
            str(it.alt, `${p}.alt`, { max: 250 });
            str(it.caption, `${p}.caption`, { max: 300, multi: true, required: false });
          });
        }
        break;
      }
      case 'video':
        exact(b, ['type', 'provider', 'id', 'title', 'poster', 'space'], at);
        if (b.provider !== 'youtube') err(`${at}.provider`, 'must be "youtube"');
        if (typeof b.id !== 'string' || !YT_RE.test(b.id)) err(`${at}.id`, 'must be an 11-character YouTube video id');
        str(b.title, `${at}.title`, { min: 1, max: 150 });
        img(b.poster, `${at}.poster`, false);
        break;
      case 'link':
        exact(b, ['type', 'label', 'url', 'note', 'space'], at);
        str(b.label, `${at}.label`, { min: 1, max: 100 });
        url(b.url, `${at}.url`);
        str(b.note, `${at}.note`, { max: 300, multi: true, required: false });
        break;
      case 'timeline': {
        exact(b, ['type', 'items', 'space'], at);
        const items = arr(b.items, `${at}.items`, 12);
        if (items) items.forEach((it, i) => {
          const p = `${at}.items[${i}]`;
          if (!isObj(it)) { err(p, 'must be an object'); return; }
          exact(it, ['label', 'text'], p);
          str(it.label, `${p}.label`, { min: 1, max: 40 });
          str(it.text, `${p}.text`, { min: 1, max: 400, multi: true });
        });
        break;
      }
      case 'callout':
        exact(b, ['type', 'title', 'text', 'space', 'width', 'align'], at);
        str(b.title, `${at}.title`, { max: 100, required: false });
        str(b.text, `${at}.text`, { min: 1, max: 800, multi: true });
        break;
      default:
        err(`${at}.type`, `unknown block type ${typeof b.type === 'string' ? JSON.stringify(b.type.slice(0, 30)) : '(missing)'}`);
    }
  }

  function section(s, at) {
    if (!isObj(s)) { err(at, 'must be an object'); return null; }
    exact(s, ['id', 'title', 'tools', 'blocks'], at);
    if (typeof s.id !== 'string' || !SLUG_RE.test(s.id)) err(`${at}.id`, 'must be 1 to 40 characters: a-z, 0-9 and -');
    str(s.title, `${at}.title`, { min: 1, max: 100 });
    const tools = arr(s.tools, `${at}.tools`, 8, false);
    if (tools) tools.forEach((t, i) => str(t, `${at}.tools[${i}]`, { min: 1, max: 30 }));
    const blocks = arr(s.blocks, `${at}.blocks`, 60);
    if (blocks) blocks.forEach((b, i) => block(b, `${at}.blocks[${i}]`));
    return typeof s.id === 'string' ? s.id : null;
  }

  function project(p, at) {
    if (!isObj(p)) { err(at, 'must be an object'); return null; }
    exact(p, ['slug', 'title', 'status', 'tagline', 'itch', 'hero', 'facts', 'tools', 'links', 'sections', 'blocks'], at);
    if (typeof p.slug !== 'string' || !SLUG_RE.test(p.slug)) err(`${at}.slug`, 'must be 1 to 40 characters: a-z, 0-9 and -');
    str(p.title, `${at}.title`, { min: 1, max: 100 });
    str(p.status, `${at}.status`, { max: 40, required: false });
    str(p.tagline, `${at}.tagline`, { max: 400, multi: true, required: false });
    url(p.itch, `${at}.itch`, false);
    img(p.hero, `${at}.hero`, false);
    const facts = arr(p.facts, `${at}.facts`, 8, false);
    if (facts) facts.forEach((f, i) => {
      const fp = `${at}.facts[${i}]`;
      if (!isObj(f)) { err(fp, 'must be an object'); return; }
      exact(f, ['label', 'value'], fp);
      str(f.label, `${fp}.label`, { min: 1, max: 30 });
      str(f.value, `${fp}.value`, { min: 1, max: 160 });
    });
    const tools = arr(p.tools, `${at}.tools`, 12, false);
    if (tools) tools.forEach((t, i) => str(t, `${at}.tools[${i}]`, { min: 1, max: 30 }));
    const links = arr(p.links, `${at}.links`, 8, false);
    if (links) links.forEach((l, i) => {
      const lp = `${at}.links[${i}]`;
      if (!isObj(l)) { err(lp, 'must be an object'); return; }
      exact(l, ['label', 'url'], lp);
      str(l.label, `${lp}.label`, { min: 1, max: 100 });
      url(l.url, `${lp}.url`);
    });
    // Legacy project-level blocks (the site keeps an empty list on placeholder projects): same block rules.
    const legacy = arr(p.blocks, `${at}.blocks`, 60, false);
    if (legacy) legacy.forEach((b, i) => block(b, `${at}.blocks[${i}]`));
    const sections = arr(p.sections, `${at}.sections`, 20, false);
    if (sections) {
      const ids = new Set();
      sections.forEach((s, i) => {
        const id = section(s, `${at}.sections[${i}]`);
        if (id !== null) {
          if (ids.has(id)) err(`${at}.sections[${i}].id`, 'is used by another section of this project');
          ids.add(id);
        }
      });
    }
    return typeof p.slug === 'string' ? p.slug : null;
  }

  if (!isObj(doc)) return { errors: ['body: must be an object like {"projects":[...]}'], images };
  exact(doc, ['projects'], 'body');
  const list = arr(doc.projects, 'projects', 50);
  if (list) {
    const slugs = new Set();
    list.forEach((p, i) => {
      const slug = project(p, `projects[${i}]`);
      if (slug !== null) {
        if (slugs.has(slug)) err(`projects[${i}].slug`, 'is used by another project');
        slugs.add(slug);
      }
    });
  }
  return { errors, images };
}
