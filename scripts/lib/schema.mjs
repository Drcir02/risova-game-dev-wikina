// Submission contract v1: limits, text hygiene, meta validation, stored-document validation.
//
// Single source of truth for the server side (scripts/lib/schema.mjs). Imported by
//   - worker/src/index.js               (validates what the browser sends)
//   - scripts/lib/submission-dir.mjs    (validates submissions/<id>/ in the PR check and the build)
//   - scripts/build.mjs                 (turns a valid submission into a published article)
// The client mirrors the numbers in assets/js/config.js (WIKI_CONFIG.limits); see .research/CONTRACT.md.
//
// Pure ES module: no Node-only imports, so the Cloudflare Worker can bundle it.
// All article text is PLAIN TEXT. Whoever renders it must use textContent.

export const LIMITS = Object.freeze({
  titleMin: 3,
  titleMax: 100,
  authorMax: 40,
  introMax: 1500,
  resultMax: 1500,
  blocksMax: 40,
  headingMax: 100,
  textMax: 3000,
  listItemsMax: 12,
  listItemMax: 200,
  totalTextMax: 20000, // intro + result + heading/text blocks + list items
  imagesMax: 9, // cover + body images
  bodyImagesMax: 8,
  imageBytesMax: 307200,
  totalImageBytesMax: 2621440,
  coverMaxSide: 1600,
  bodyMaxSide: 1400,
  filesMax: 8,
  fileLabelMax: 60,
  fileUrlMax: 300,
  appsMax: 8,
  appMax: 40,
  // Contract addition (coordinator): image alt and cover alt <= 150, image caption <= 200.
  altMax: 150,
  captionMax: 200,
  // Server-side guards.
  metaBytesMax: 131072,
  slugMax: 60,
});

export const ID_RE = /^[a-z][a-z0-9]{0,11}$/; // image id
export const SUBMISSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SUBMISSION_DIR_RE = /^[0-9a-f]{16}$/;
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LICENSE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,39}$/;
const RECEIVED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export const IMAGE_TYPES = Object.freeze({ 'image/webp': 'webp', 'image/jpeg': 'jpg' });

const META_KEYS = ['v', 'submissionId', 'title', 'author', 'cover', 'intro', 'content', 'result', 'files', 'apps', 'license', 'images'];
const STORED_EXTRA_KEYS = ['id', 'slug', 'receivedAt'];

// ---------------------------------------------------------------------------
// Text hygiene
// ---------------------------------------------------------------------------

// Controls (except \t and \n), bidi overrides/isolates, zero-width and invisible formatting characters,
// line/paragraph separators, BOM, noncharacters and unpaired surrogates. ZWJ/ZWNJ stay (emoji, some scripts).
const BAD_SRC =
  '[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u061C\\u200B\\u200E\\u200F\\u2028\\u2029' +
  '\\u202A-\\u202E\\u2060-\\u206F\\uFEFF\\uFFF9-\\uFFFB\\uFFFE\\uFFFF]' +
  '|[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]';
const BAD_G = new RegExp(BAD_SRC, 'g');
// U+2028 / U+2029 are built from code points so no raw line separator sits in this source file.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const LINE_BREAKS_G = new RegExp(`[\\t\\n\\r\\u000B\\u000C\\u0085${LS}${PS}]+`, 'g');
const NEWLINES_G = new RegExp(`\\r\\n?|${LS}|${PS}|\\u0085`, 'g');
const COMBINING_MARKS_G = new RegExp('[\\u0300-\\u036f]', 'g');

/** Single-line field: NFC, one line, no invisible/control characters, trimmed. */
export function cleanLine(value) {
  return String(value)
    .normalize('NFC')
    .replace(LINE_BREAKS_G, ' ')
    .replace(BAD_G, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Multi-line field: NFC, LF newlines, no invisible/control characters, trimmed. */
export function cleanText(value) {
  return String(value)
    .normalize('NFC')
    .replace(NEWLINES_G, '\n')
    .replace(BAD_G, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

/** Only absolute https URLs without credentials. Returns the normalised href or null. */
export function normalizeHttpsUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 2000) return null;
  if (/[\s\u0000-\u001F\u007F-\u009F]/.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password || !u.hostname) return null;
  return u.href;
}

const FOLD = { 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ł': 'l', 'ı': 'i' };

/** ASCII-folded kebab-case, at most `max` characters, never empty. */
export function slugify(title, max = LIMITS.slugMax) {
  let s = String(title)
    .normalize('NFKD')
    .replace(COMBINING_MARKS_G, '')
    .toLowerCase()
    .replace(/[ßæœøđðþłı]/g, (c) => FOLD[c] ?? '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > max) s = s.slice(0, max).replace(/-+$/, '');
  return s || 'article';
}

/** slug = slugify(title) cut to 60 + "-" + first 6 hex chars of the submission id. */
export function deriveSlug(title, id) {
  return `${slugify(title)}-${id.slice(0, 6)}`;
}

/** Deterministic JSON (sorted keys), used to compare canonical forms. */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// Meta validation (what the browser sends, and the core of what is stored)
// ---------------------------------------------------------------------------

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (k) => JSON.stringify(String(k).slice(0, 40));
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

function collector() {
  const errors = [];
  let code = null;
  return {
    errors,
    get code() { return code; },
    add(message, c = 'invalid') {
      if (errors.length < 20) errors.push(message);
      if (code === null) code = c;
    },
  };
}

function checkKeys(obj, allowed, label, c) {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) c.add(`${label} has an unknown field ${show(k)}`);
}

/** Optional/required string. Returns the cleaned string ('' when absent and optional). */
function text(value, label, o, c) {
  if (value === undefined || value === null) {
    if (o.required) c.add(`${label} is required`);
    return '';
  }
  if (typeof value !== 'string') {
    c.add(`${label} must be text`);
    return '';
  }
  const s = o.multiline ? cleanText(value) : cleanLine(value);
  if (s.length > o.max) c.add(`${label} must be at most ${o.max} characters`);
  if (o.min && s.length < o.min) c.add(`${label} must be at least ${o.min} characters`);
  return s;
}

function list(value, label, max, c) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    c.add(`${label} must be a list`);
    return [];
  }
  if (value.length > max) c.add(`${label} may have at most ${max} entries`);
  return value.slice(0, max);
}

/**
 * Validate and normalise the `meta` object of a submission.
 * Unknown keys are rejected everywhere. Blank text/heading blocks, blank list items and blank apps are dropped.
 * Returns { ok, errors, code, value }. `code` is the contract code of the first problem:
 * 'invalid' (400) or 'bad_type' (415).
 */
export function normalizeMeta(input) {
  const c = collector();
  const fail = () => ({ ok: false, errors: c.errors, code: c.code ?? 'invalid' });
  if (!isObject(input)) {
    c.add('meta must be a JSON object');
    return fail();
  }
  checkKeys(input, META_KEYS, 'meta', c);

  if (input.v !== 1) c.add('meta.v must be 1');
  let submissionId = '';
  if (typeof input.submissionId !== 'string' || !SUBMISSION_UUID_RE.test(input.submissionId.toLowerCase())) {
    c.add('submissionId must be a UUID v4');
  } else {
    submissionId = input.submissionId.toLowerCase();
  }

  const title = text(input.title, 'title', { min: LIMITS.titleMin, max: LIMITS.titleMax, required: true }, c);
  const author = text(input.author, 'author', { max: LIMITS.authorMax }, c);
  const intro = text(input.intro, 'intro', { max: LIMITS.introMax, multiline: true }, c);
  const result = text(input.result, 'result', { max: LIMITS.resultMax, multiline: true }, c);

  // images (declared) ------------------------------------------------------
  const images = [];
  const imageIds = new Set();
  const declared = list(input.images, 'images', LIMITS.imagesMax, c);
  declared.forEach((im, i) => {
    const l = `images[${i}]`;
    if (!isObject(im)) return c.add(`${l} must be an object`);
    checkKeys(im, ['id', 'type', 'width', 'height', 'bytes'], l, c);
    if (typeof im.id !== 'string' || !ID_RE.test(im.id)) return c.add(`${l}.id is not a valid image id`);
    if (imageIds.has(im.id)) return c.add(`image id ${show(im.id)} is used twice`);
    if (typeof im.type !== 'string' || !(im.type in IMAGE_TYPES)) {
      c.add(`${l}.type must be image/webp or image/jpeg`, 'bad_type');
    }
    if (!isInt(im.width, 1, 20000) || !isInt(im.height, 1, 20000)) c.add(`${l}.width and height must be whole numbers`);
    if (!isInt(im.bytes, 1, 100 * 1024 * 1024)) c.add(`${l}.bytes must be a whole number`);
    imageIds.add(im.id);
    images.push({ id: im.id, type: im.type, width: im.width, height: im.height, bytes: im.bytes });
  });

  // cover ------------------------------------------------------------------
  let cover = { image: '', alt: '' };
  if (!isObject(input.cover)) {
    c.add('cover is required');
  } else {
    checkKeys(input.cover, ['image', 'alt'], 'cover', c);
    const alt = text(input.cover.alt, 'cover.alt', { max: LIMITS.altMax }, c);
    if (typeof input.cover.image !== 'string' || !ID_RE.test(input.cover.image)) c.add('cover.image is not a valid image id');
    else if (!imageIds.has(input.cover.image)) c.add('cover.image is not in the image list');
    else cover = { image: input.cover.image, alt };
  }

  // content ----------------------------------------------------------------
  const content = [];
  let totalText = intro.length + result.length;
  const blocks = list(input.content, 'content', LIMITS.blocksMax, c);
  blocks.forEach((b, i) => {
    const l = `content[${i}]`;
    if (!isObject(b)) return c.add(`${l} must be an object`);
    switch (b.type) {
      case 'heading': {
        checkKeys(b, ['type', 'text'], l, c);
        const t = text(b.text, `${l}.text`, { max: LIMITS.headingMax }, c);
        if (t) { content.push({ type: 'heading', text: t }); totalText += t.length; }
        break;
      }
      case 'text': {
        checkKeys(b, ['type', 'text'], l, c);
        const t = text(b.text, `${l}.text`, { max: LIMITS.textMax, multiline: true }, c);
        if (t) { content.push({ type: 'text', text: t }); totalText += t.length; }
        break;
      }
      case 'list': {
        checkKeys(b, ['type', 'ordered', 'items'], l, c);
        if (b.ordered !== undefined && typeof b.ordered !== 'boolean') c.add(`${l}.ordered must be true or false`);
        const items = list(b.items, `${l}.items`, LIMITS.listItemsMax, c)
          .map((it, j) => text(it, `${l}.items[${j}]`, { max: LIMITS.listItemMax }, c))
          .filter(Boolean);
        if (items.length) {
          content.push({ type: 'list', ordered: b.ordered === true, items });
          totalText += items.reduce((n, s) => n + s.length, 0);
        }
        break;
      }
      case 'image': {
        checkKeys(b, ['type', 'image', 'alt', 'caption'], l, c);
        const alt = text(b.alt, `${l}.alt`, { max: LIMITS.altMax }, c);
        const caption = text(b.caption, `${l}.caption`, { max: LIMITS.captionMax }, c);
        if (typeof b.image !== 'string' || !ID_RE.test(b.image)) c.add(`${l}.image is not a valid image id`);
        else if (!imageIds.has(b.image)) c.add(`${l}.image is not in the image list`);
        else if (b.image === cover.image) c.add(`${l}.image must be a body image, not the cover`);
        else content.push({ type: 'image', image: b.image, alt, caption });
        break;
      }
      default:
        c.add(`${l}.type must be heading, text, list or image`);
    }
  });
  if (totalText > LIMITS.totalTextMax) c.add(`the article text is longer than ${LIMITS.totalTextMax} characters in total`);

  // files, apps ------------------------------------------------------------
  const files = [];
  list(input.files, 'files', LIMITS.filesMax, c).forEach((f, i) => {
    const l = `files[${i}]`;
    if (!isObject(f)) return c.add(`${l} must be an object`);
    checkKeys(f, ['label', 'url'], l, c);
    const label = text(f.label, `${l}.label`, { max: LIMITS.fileLabelMax }, c);
    const rawUrl = typeof f.url === 'string' ? f.url.trim() : f.url;
    if (!label && !rawUrl) return; // blank row
    if (!label) c.add(`${l}.label is required`);
    const url = normalizeHttpsUrl(rawUrl);
    if (!url) c.add(`${l}.url must be a valid https:// address`);
    else if (url.length > LIMITS.fileUrlMax) c.add(`${l}.url must be at most ${LIMITS.fileUrlMax} characters`);
    else if (label) files.push({ label, url });
  });
  const apps = list(input.apps, 'apps', LIMITS.appsMax, c)
    .map((a, i) => text(a, `apps[${i}]`, { max: LIMITS.appMax }, c))
    .filter(Boolean);

  // license ----------------------------------------------------------------
  let license = { accepted: true, id: '' };
  if (!isObject(input.license)) {
    c.add('license is required');
  } else {
    checkKeys(input.license, ['accepted', 'id'], 'license', c);
    if (input.license.accepted !== true) c.add('the licence must be accepted');
    if (typeof input.license.id !== 'string' || !LICENSE_ID_RE.test(input.license.id)) c.add('license.id is not valid');
    else license = { accepted: true, id: input.license.id };
  }

  // image set consistency
  if (images.length > LIMITS.imagesMax) c.add(`at most ${LIMITS.imagesMax} images are allowed`);

  if (c.errors.length === 0 && !intro && !result && content.length === 0) {
    c.add('the article is empty: add an introduction, some content or a result');
  }
  if (c.errors.length) return fail();

  return {
    ok: true,
    errors: [],
    code: null,
    value: { v: 1, submissionId, title, author, cover, intro, content, result, files, apps, license, images },
  };
}

/** Image ids actually used by a normalised meta: the cover plus every image block. */
export function usedImageIds(meta) {
  const used = new Set([meta.cover.image]);
  for (const b of meta.content) if (b.type === 'image') used.add(b.image);
  return used;
}

// ---------------------------------------------------------------------------
// Stored document: submissions/<id>/submission.json
// ---------------------------------------------------------------------------

/** Build the document the Worker commits (canonical key order). */
export function buildStoredDoc(meta, { id, slug, receivedAt }) {
  const { v, submissionId, title, author, cover, intro, content, result, files, apps, license, images } = meta;
  return { v, id, submissionId, slug, receivedAt, title, author, cover, intro, content, result, files, apps, license, images };
}

/**
 * Validate a parsed submission.json. The document must already be in canonical (normalised) form:
 * re-normalising it must not change anything, so stray whitespace, control characters, unknown keys,
 * unused images or a hand-picked slug are all rejected.
 * `dirId` is the folder name; `expectedId` is sha256(submissionId) first 16 hex (computed by the caller).
 * Returns { ok, errors }.
 */
export function validateStoredDoc(doc, { dirId, expectedId } = {}) {
  const errors = [];
  const bad = (m) => { if (errors.length < 20) errors.push(m); };
  if (!isObject(doc)) return { ok: false, errors: ['submission.json must be a JSON object'] };
  for (const k of Object.keys(doc)) {
    if (!META_KEYS.includes(k) && !STORED_EXTRA_KEYS.includes(k)) bad(`unknown field ${show(k)}`);
  }
  if (typeof doc.id !== 'string' || !SUBMISSION_DIR_RE.test(doc.id)) bad('id must be 16 lowercase hex characters');
  else {
    if (dirId !== undefined && doc.id !== dirId) bad('id does not match the folder name');
    if (expectedId !== undefined && doc.id !== expectedId) bad('id does not match the submission id');
  }
  if (typeof doc.receivedAt !== 'string' || !RECEIVED_AT_RE.test(doc.receivedAt) || Number.isNaN(Date.parse(doc.receivedAt))) {
    bad('receivedAt must be an ISO UTC date such as 2026-01-31T12:00:00.000Z');
  }

  const meta = {};
  for (const k of META_KEYS) if (k in doc) meta[k] = doc[k];
  const n = normalizeMeta(meta);
  if (!n.ok) {
    for (const e of n.errors) bad(e);
    return { ok: false, errors };
  }
  if (stableStringify(n.value) !== stableStringify(meta)) bad('the content is not in normalised form (whitespace, defaults or odd characters differ)');
  if (typeof doc.slug !== 'string' || !SLUG_RE.test(doc.slug)) bad('slug is not valid');
  else if (typeof doc.id === 'string' && doc.slug !== deriveSlug(n.value.title, doc.id)) bad('slug does not match the title and id');
  const used = usedImageIds(n.value);
  for (const im of n.value.images) if (!used.has(im.id)) bad(`image ${show(im.id)} is not used by the article`);
  return { ok: errors.length === 0, errors };
}

/**
 * The published article entry (same shape as an entry in content/articles.json).
 * `ext` maps image id -> file extension ('webp' | 'jpg').
 */
export function toArticleEntry(doc) {
  const ext = {};
  for (const im of doc.images) ext[im.id] = IMAGE_TYPES[im.type];
  const base = `content/articles/${doc.slug}`;
  const content = doc.content.map((b) =>
    b.type === 'image'
      ? { type: 'image', src: `${base}/images/${b.image}.${ext[b.image]}`, alt: b.alt, caption: b.caption }
      : { ...b },
  );
  return {
    slug: doc.slug,
    title: doc.title,
    author: doc.author || 'Anonymous',
    contributors: [],
    date: doc.receivedAt,
    cover: `${base}/cover.${ext[doc.cover.image]}`,
    card: `${base}/card.${ext[doc.cover.image]}`,
    cardBaked: false,
    intro: doc.intro,
    content,
    result: doc.result,
    files: doc.files.map((f) => ({ ...f })),
    apps: [...doc.apps],
    steps: doc.content.filter((b) => b.type === 'heading').map((b) => b.text),
  };
}
