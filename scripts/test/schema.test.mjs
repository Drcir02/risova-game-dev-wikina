// Offline tests for the shared schema (scripts/lib/schema.mjs) and image inspection (scripts/lib/images.mjs).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIMITS, normalizeMeta, validateStoredDoc, toArticleEntry, slugify, deriveSlug, cleanLine, cleanText, normalizeHttpsUrl, buildStoredDoc,
} from '../lib/schema.mjs';
import { inspectImage } from '../lib/images.mjs';
import { idForSubmission } from '../lib/submission-dir.mjs';
import { makeMeta, makeWebp, makeJpeg, makePng, GIF, SVG, cleanupTmp } from './helpers.mjs';

after(cleanupTmp);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ok = (m) => normalizeMeta(m).ok;
const withField = (mut) => { const m = makeMeta(); mut(m); return m; };

test('meta: a good submission is accepted and kept as plain text', () => {
  const r = normalizeMeta(makeMeta());
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.equal(r.value.content[1].text, 'Some <b>plain</b> text & List<int>');
  assert.equal(r.value.submissionId, '3f2b8c1e-5a47-4d09-9b6e-1c2d3e4f5a6b');
});

test('meta: every limit from the contract is enforced (400 invalid)', () => {
  const cases = [
    ['title 2', (m) => { m.title = 'ab'; }, false], ['title 3', (m) => { m.title = 'abc'; }, true],
    ['title 100', (m) => { m.title = 'x'.repeat(100); }, true], ['title 101', (m) => { m.title = 'x'.repeat(101); }, false],
    ['author 40', (m) => { m.author = 'x'.repeat(40); }, true], ['author 41', (m) => { m.author = 'x'.repeat(41); }, false],
    ['author empty', (m) => { m.author = ''; }, true], ['author missing', (m) => { delete m.author; }, true],
    ['intro 1500', (m) => { m.intro = 'x'.repeat(1500); }, true], ['intro 1501', (m) => { m.intro = 'x'.repeat(1501); }, false],
    ['result 1500', (m) => { m.result = 'x'.repeat(1500); }, true], ['result 1501', (m) => { m.result = 'x'.repeat(1501); }, false],
    ['40 blocks', (m) => { m.content = new Array(40).fill({ type: 'text', text: 't' }); }, true],
    ['41 blocks', (m) => { m.content = new Array(41).fill({ type: 'text', text: 't' }); }, false],
    ['heading 100', (m) => { m.content = [{ type: 'heading', text: 'h'.repeat(100) }]; }, true],
    ['heading 101', (m) => { m.content = [{ type: 'heading', text: 'h'.repeat(101) }]; }, false],
    ['text 3000', (m) => { m.content = [{ type: 'text', text: 't'.repeat(3000) }]; }, true],
    ['text 3001', (m) => { m.content = [{ type: 'text', text: 't'.repeat(3001) }]; }, false],
    ['12 list items', (m) => { m.content = [{ type: 'list', ordered: true, items: new Array(12).fill('i') }]; }, true],
    ['13 list items', (m) => { m.content = [{ type: 'list', ordered: true, items: new Array(13).fill('i') }]; }, false],
    ['list item 200', (m) => { m.content = [{ type: 'list', ordered: false, items: ['i'.repeat(200)] }]; }, true],
    ['list item 201', (m) => { m.content = [{ type: 'list', ordered: false, items: ['i'.repeat(201)] }]; }, false],
    ['total text 20000', (m) => { m.intro = ''; m.result = ''; m.content = [...new Array(6).fill({ type: 'text', text: 't'.repeat(3000) }), { type: 'text', text: 't'.repeat(2000) }]; }, true],
    ['total text 20001', (m) => { m.intro = ''; m.result = ''; m.content = [...new Array(6).fill({ type: 'text', text: 't'.repeat(3000) }), { type: 'text', text: 't'.repeat(2001) }]; }, false],
    ['8 files', (m) => { m.files = new Array(8).fill({ label: 'l', url: 'https://a.example/' }); }, true],
    ['9 files', (m) => { m.files = new Array(9).fill({ label: 'l', url: 'https://a.example/' }); }, false],
    ['file label 60', (m) => { m.files = [{ label: 'l'.repeat(60), url: 'https://a.example/' }]; }, true],
    ['file label 61', (m) => { m.files = [{ label: 'l'.repeat(61), url: 'https://a.example/' }]; }, false],
    ['file url 300', (m) => { m.files = [{ label: 'l', url: 'https://a.example/' + 'p'.repeat(300 - 'https://a.example/'.length) }]; }, true],
    ['file url 301', (m) => { m.files = [{ label: 'l', url: 'https://a.example/' + 'p'.repeat(301 - 'https://a.example/'.length) }]; }, false],
    ['8 apps', (m) => { m.apps = new Array(8).fill('a'); }, true], ['9 apps', (m) => { m.apps = new Array(9).fill('a'); }, false],
    ['app 40', (m) => { m.apps = ['a'.repeat(40)]; }, true], ['app 41', (m) => { m.apps = ['a'.repeat(41)]; }, false],
    // contract addition: alt <= 150, caption <= 200 (also cover alt)
    ['image alt 150', (m) => { m.content[3].alt = 'a'.repeat(150); }, true], ['image alt 151', (m) => { m.content[3].alt = 'a'.repeat(151); }, false],
    ['caption 200', (m) => { m.content[3].caption = 'c'.repeat(200); }, true], ['caption 201', (m) => { m.content[3].caption = 'c'.repeat(201); }, false],
    ['cover alt 150', (m) => { m.cover.alt = 'a'.repeat(150); }, true], ['cover alt 151', (m) => { m.cover.alt = 'a'.repeat(151); }, false],
    ['title not text', (m) => { m.title = 5; }, false],
    ['v is 2', (m) => { m.v = 2; }, false],
    ['bad uuid', (m) => { m.submissionId = 'not-a-uuid'; }, false],
    ['uuid v1 shape', (m) => { m.submissionId = '3f2b8c1e-5a47-1d09-9b6e-1c2d3e4f5a6b'; }, false],
    ['licence not accepted', (m) => { m.license.accepted = false; }, false],
    ['licence missing', (m) => { delete m.license; }, false],
    ['cover missing', (m) => { delete m.cover; }, false],
    ['cover not in images', (m) => { m.cover.image = 'zz'; }, false],
    ['block image not listed', (m) => { m.content[3].image = 'nope'; }, false],
    ['block uses the cover', (m) => { m.content[3].image = 'c1'; }, false],
    ['unknown block type', (m) => { m.content.push({ type: 'video', url: 'x' }); }, false],
    ['bad image id', (m) => { m.images[1].id = 'I1'; m.content[3].image = 'I1'; }, false],
    ['duplicate image id', (m) => { m.images[1].id = 'c1'; }, false],
    ['10 images', (m) => { for (let i = 0; i < 8; i++) m.images.push({ id: `x${i}`, type: 'image/webp', width: 1, height: 1, bytes: 1 }); }, false],
  ];
  for (const [name, mut, expected] of cases) assert.equal(ok(withField(mut)), expected, name);
  const long = normalizeMeta(withField((m) => { m.title = 'x'.repeat(101); }));
  assert.equal(long.code, 'invalid');
});

test('meta: unknown keys are rejected at every level', () => {
  for (const mut of [
    (m) => { m.extra = 1; }, (m) => { m.cover.extra = 1; }, (m) => { m.content[0].extra = 1; }, (m) => { m.files[0].target = '_blank'; },
    (m) => { m.license.extra = 1; }, (m) => { m.images[0].extra = 1; }, (m) => { m.slug = 'evil'; },
  ]) assert.equal(ok(withField(mut)), false);
});

test('meta: only https links without credentials', () => {
  assert.equal(normalizeHttpsUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(normalizeHttpsUrl('https://example.com'), 'https://example.com/');
  for (const u of ['http://example.com', 'javascript:alert(1)', 'data:text/html,x', 'ftp://example.com', '//example.com', 'https://u:p@example.com/', 'https://exa mple.com/', 'nope', '', 'https://']) {
    assert.equal(normalizeHttpsUrl(u), null, u);
  }
  assert.equal(ok(withField((m) => { m.files = [{ label: 'x', url: 'http://example.com/' }]; })), false);
});

test('meta: wrong image type is reported as bad_type (415), not invalid', () => {
  const r = normalizeMeta(withField((m) => { m.images[1].type = 'image/png'; }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'bad_type');
});

test('meta: blank blocks, list items and apps are dropped; an empty article is refused', () => {
  const r = normalizeMeta(withField((m) => {
    m.content = [{ type: 'text', text: '   ' }, { type: 'list', ordered: false, items: ['', ' '] }, { type: 'heading', text: 'Keep' }];
    m.apps = ['Unity', '  ', ''];
  }));
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.deepEqual(r.value.content, [{ type: 'heading', text: 'Keep' }]);
  assert.deepEqual(r.value.apps, ['Unity']);
  assert.equal(ok(withField((m) => { m.intro = ''; m.result = ''; m.content = []; })), false);
});

test('text hygiene: control, bidi and zero-width characters are removed', () => {
  const rlo = String.fromCharCode(0x202e), zwsp = String.fromCharCode(0x200b), bom = String.fromCharCode(0xfeff), lone = String.fromCharCode(0xd800);
  assert.equal(cleanLine(`  Hel${zwsp}lo${rlo}\nworld${bom} \t x ${lone}`), 'Hello world x');
  assert.equal(cleanText(`a\r\nb\u0000c${rlo}\n\n\n\n\nd`), 'a\nbc\n\n\nd');
  assert.equal(cleanLine('emoji \u{1F600} ok'), 'emoji \u{1F600} ok');
  assert.equal(normalizeMeta(withField((m) => { m.title = `Ti${rlo}tle here`; })).value.title, 'Title here');
});

test('slug: ascii-folded kebab-case, 60 chars max, id suffix', () => {
  assert.equal(slugify('Improving Vegetation: Through Vertex Normals!'), 'improving-vegetation-through-vertex-normals');
  assert.equal(slugify('Caf\u00e9 \u00fcn\u00efcode \u00d1and\u00fa'), 'cafe-unicode-nandu');
  assert.equal(slugify('Stra\u00dfe'), 'strasse');
  assert.equal(slugify('\u30b2\u30fc\u30e0'), 'article');
  const long = slugify('word '.repeat(40));
  assert.ok(long.length <= 60 && !long.endsWith('-') && !long.startsWith('-'));
  assert.equal(deriveSlug('Hello World', 'abcdef0123456789'), 'hello-world-abcdef');
  assert.equal(slugify('../../etc/passwd'), 'etc-passwd');
});

function storedDoc() {
  const n = normalizeMeta(makeMeta()).value;
  const id = idForSubmission(n.submissionId);
  return { id, doc: buildStoredDoc(n, { id, slug: deriveSlug(n.title, id), receivedAt: '2026-12-14T10:00:00.000Z' }) };
}

test('stored document: canonical form passes, tampering fails', () => {
  const { id, doc } = storedDoc();
  assert.deepEqual(validateStoredDoc(doc, { dirId: id, expectedId: id }), { ok: true, errors: [] });
  const bad = (mut, pattern) => {
    const d = JSON.parse(JSON.stringify(doc));
    mut(d);
    const r = validateStoredDoc(d, { dirId: id, expectedId: idForSubmission(d.submissionId) });
    assert.equal(r.ok, false, pattern);
    assert.match(r.errors.join('; '), pattern);
  };
  bad((d) => { d.slug = 'improving-vegetation-through-vertex-normals'; }, /slug/);
  bad((d) => { d.id = 'ffffffffffffffff'; }, /id does not match/);
  bad((d) => { d.extra = 1; }, /unknown field/);
  bad((d) => { d.title = ' padded '; }, /normalised/);
  bad((d) => { d.receivedAt = 'yesterday'; }, /receivedAt/);
  bad((d) => { d.images.push({ id: 'i2', type: 'image/webp', width: 1, height: 1, bytes: 1 }); }, /not used/);
  bad((d) => { d.files[0].url = 'http://example.com/'; }, /https/);
  bad((d) => { d.content[1].text = `bad${String.fromCharCode(0x202e)}`; }, /normalised|characters/);
  bad((d) => { d.submissionId = '3f2b8c1e-5a47-4d09-9b6e-1c2d3e4f5a6c'; }, /id does not match/);
});

test('article entry: same shape as the existing content/articles.json entries', () => {
  const { doc } = storedDoc();
  const e = toArticleEntry(doc);
  assert.deepEqual(Object.keys(e), ['slug', 'title', 'author', 'contributors', 'date', 'cover', 'card', 'cardBaked', 'intro', 'content', 'result', 'files', 'apps', 'steps']);
  const p = `content/articles/${doc.slug}`;
  assert.equal(e.cover, `${p}/cover.webp`);
  assert.equal(e.card, `${p}/card.webp`);
  assert.equal(e.cardBaked, false);
  assert.equal(e.date, doc.receivedAt);
  assert.deepEqual(e.contributors, []);
  assert.deepEqual(e.steps, ['Setup', 'Result details']);
  assert.deepEqual(e.content[3], { type: 'image', src: `${p}/images/i1.jpg`, alt: 'A picture', caption: 'Caption' });
  assert.deepEqual(e.content[2], { type: 'list', ordered: false, items: ['one', 'two'] });
  assert.equal(toArticleEntry({ ...doc, author: '' }).author, 'Anonymous');
  const manifest = path.join(repoRoot, 'content', 'articles.json');
  if (fs.existsSync(manifest)) {
    const existing = JSON.parse(fs.readFileSync(manifest, 'utf8')).articles[0];
    if (existing) assert.deepEqual(Object.keys(e), Object.keys(existing), 'key order matches the existing entry');
  }
});

// ---- images ----------------------------------------------------------------

test('images: WebP and JPEG by magic bytes, with sizes', () => {
  assert.deepEqual(pick(inspectImage(makeWebp('VP8L', 321, 123))), { type: 'image/webp', ext: 'webp', width: 321, height: 123 });
  assert.deepEqual(pick(inspectImage(makeWebp('VP8X', 1000, 700))), { type: 'image/webp', ext: 'webp', width: 1000, height: 700 });
  assert.deepEqual(pick(inspectImage(makeWebp('VP8 ', 640, 360))), { type: 'image/webp', ext: 'webp', width: 640, height: 360 });
  assert.deepEqual(pick(inspectImage(makeJpeg(800, 600))), { type: 'image/jpeg', ext: 'jpg', width: 800, height: 600 });
});
const pick = (r) => { assert.equal(r.ok, true, r.error); return { type: r.type, ext: r.ext, width: r.width, height: r.height }; };

test('images: PNG, GIF, SVG, junk, empty and truncated files are refused', () => {
  assert.equal(inspectImage(makePng()).kind, 'bad_type');
  assert.equal(inspectImage(GIF).kind, 'bad_type');
  assert.equal(inspectImage(SVG).kind, 'bad_type');
  assert.equal(inspectImage(new Uint8Array(0)).ok, false);
  assert.equal(inspectImage(Uint8Array.from([0xff, 0xd8, 0xff])).ok, false);
  assert.equal(inspectImage(makeWebp('VP8L').slice(0, 20)).ok, false);
  assert.equal(inspectImage(makeWebp('VP8L', 10, 10, { badRiffSize: true })).ok, false, 'RIFF size must match the file');
  const withTail = new Uint8Array([...makeWebp('VP8L'), 0, 0, 0, 0]);
  assert.equal(inspectImage(withTail).ok, false, 'bytes after the RIFF container are refused');
});

test('images: size and dimension limits (300 KB, 1600 cover, 1400 body)', () => {
  assert.equal(inspectImage(makeWebp('VP8L', 64, 48, { padTo: LIMITS.imageBytesMax })).ok, true);
  assert.equal(inspectImage(makeWebp('VP8L', 64, 48, { padTo: LIMITS.imageBytesMax + 2 })).kind, 'too_large');
  assert.equal(inspectImage(makeJpeg(64, 48, { padTo: LIMITS.imageBytesMax + 100 })).kind, 'too_large');
  assert.equal(inspectImage(makeWebp('VP8L', 1600, 900), 'cover').ok, true);
  assert.equal(inspectImage(makeWebp('VP8L', 1601, 900), 'cover').ok, false);
  assert.equal(inspectImage(makeWebp('VP8L', 1400, 900), 'body').ok, true);
  assert.equal(inspectImage(makeWebp('VP8L', 1401, 900), 'body').ok, false);
  assert.equal(inspectImage(makeJpeg(900, 1401), 'body').ok, false);
  assert.equal(inspectImage(makeWebp('VP8X', 60000, 10), 'cover').ok, false);
});

test('images: EXIF, XMP and IPTC metadata are refused', () => {
  assert.match(inspectImage(makeJpeg(64, 48, { app1: true })).error, /metadata/);
  assert.match(inspectImage(makeJpeg(64, 48, { app13: true })).error, /metadata/);
  assert.match(inspectImage(makeWebp('VP8X', 64, 48, { exif: true })).error, /metadata/);
  assert.match(inspectImage(makeWebp('VP8X', 64, 48, { xmpFlag: true })).error, /metadata/);
  assert.equal(inspectImage(makeWebp('VP8X', 64, 48)).ok, true);
});

test('images: the real WebP files shipped with the site parse (if present)', (t) => {
  const dir = path.join(repoRoot, 'assets', 'img');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.webp')) : [];
  if (!files.length) return t.skip('no sample images');
  for (const f of files) {
    const bytes = new Uint8Array(fs.readFileSync(path.join(dir, f)));
    const r = inspectImage(bytes, 'cover');
    assert.ok(r.ok || r.kind !== 'bad_type', `${f}: ${r.error}`); // parses as WebP (may still be over the size limits)
    assert.notEqual(r.error, 'has an unreadable or damaged image header', f);
  }
});
