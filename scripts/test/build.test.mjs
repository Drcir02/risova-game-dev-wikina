// Offline tests for scripts/build.mjs (the publish build). Fixtures live in a temp folder that is removed afterwards.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from '../build.mjs';
import { toArticleEntry } from '../lib/schema.mjs';
import { mkTmp, cleanupTmp, makeMeta, makeWebp, makeJpeg, makePng, writeSubmission, defaultImages, UUID_A, UUID_B, UUID_C } from './helpers.mjs';

after(cleanupTmp);
const buildScript = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build.mjs');

const EXISTING = {
  slug: 'existing-article', title: 'Existing', author: 'R', contributors: ['M'], date: '2026-01-01T00:00:00Z',
  cover: 'content/articles/existing-article/cover.webp', card: 'content/articles/existing-article/card.webp', cardBaked: true,
  intro: 'Hi', content: [], result: 'Bye', files: [], apps: [], steps: [],
};

function listFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}
function treeHash(dir) {
  const h = crypto.createHash('sha256');
  for (const f of listFiles(dir)) h.update(f).update('\0').update(fs.readFileSync(path.join(dir, f))).update('\0');
  return h.digest('hex');
}

/** A project folder with a static site, one existing article, forbidden folders, and a few submissions. */
function project() {
  const root = mkTmp('build');
  const put = (rel, data) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), data); };
  put('index.html', '<html>home</html>');
  put('contribute.html', '<html>contribute</html>');
  put('assets/css/style.css', 'body{}');
  put('assets/js/app.js', '//app');
  put('content/articles.json', JSON.stringify({ articles: [EXISTING] }, null, 2));
  put('content/articles/existing-article/cover.webp', makeWebp());
  put('content/articles/existing-article/card.webp', makeWebp());
  for (const [rel, data] of [['.research/notes.md', 'secret'], ['worker/src/index.js', '//w'], ['scripts/x.mjs', '//s'], ['setup/OWNER.md', 'o'], ['tools/t.txt', 't'],
    ['.github/workflows/a.yml', 'a'], ['README.md', 'r'], ['.git/config', 'g'], ['node_modules/m/index.js', 'm'], ['dist/old.txt', 'stale']]) put(rel, data);
  return root;
}

test('build: static site + valid submissions are published, nothing else is copied', () => {
  const root = project();
  const a = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_A, title: 'Alpha article' }), receivedAt: '2026-12-14T10:00:00.000Z' });
  const b = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_B, title: 'Beta article', author: '' }), receivedAt: '2026-12-13T10:00:00.000Z' });
  const out = path.join(mkTmp('out'), 'dist');
  const before = listFiles(root);
  const r = build({ root, out });
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.published, [b.doc.slug, a.doc.slug], 'oldest receivedAt first');

  const files = listFiles(out);
  const allowed = /^(index\.html|contribute\.html|assets\/.+|content\/articles\.json|content\/articles\/(existing-article\/(cover|card)\.webp|[a-z0-9-]+\/(cover\.webp|card\.webp|article\.json|images\/[a-z0-9]+\.(webp|jpg))))$/;
  for (const f of files) assert.match(f, allowed, f);
  for (const bad of ['.research', 'worker', 'scripts', 'setup', 'tools', '.github', 'README.md', '.git', 'node_modules', 'submissions', 'old.txt']) {
    assert.ok(!files.some((f) => f.split('/').includes(bad) || f === bad), `${bad} must not be in dist`);
  }
  assert.ok(!files.includes('submission.json'));
  assert.ok(!files.some((f) => f.endsWith('submission.json')), 'raw submission.json is never copied');

  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'content', 'articles.json'), 'utf8'));
  assert.equal(manifest.articles.length, 3);
  assert.deepEqual(manifest.articles[0], EXISTING, 'existing entries are untouched and stay first');
  assert.deepEqual(manifest.articles[1], toArticleEntry(b.doc));
  assert.equal(manifest.articles[1].author, 'Anonymous');
  assert.deepEqual(manifest.articles[2], toArticleEntry(a.doc));
  assert.deepEqual(manifest.articles[2].steps, ['Setup', 'Result details']);

  const dir = path.join(out, 'content', 'articles', a.doc.slug);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'article.json'), 'utf8')), toArticleEntry(a.doc));
  assert.deepEqual(fs.readFileSync(path.join(dir, 'cover.webp')), Buffer.from(defaultImages().c1));
  assert.deepEqual(fs.readFileSync(path.join(dir, 'card.webp')), fs.readFileSync(path.join(dir, 'cover.webp')), 'card is a copy of the cover');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'images', 'i1.jpg')), Buffer.from(defaultImages().i1));
  assert.deepEqual(listFiles(root), before, 'the build never writes into the project folder');
});

test('build: deterministic and idempotent (same bytes on every run, also into the same folder)', () => {
  const root = project();
  writeSubmission(root, { meta: makeMeta({ submissionId: UUID_A }) });
  writeSubmission(root, { meta: makeMeta({ submissionId: UUID_B, title: 'Second one' }), receivedAt: '2026-12-15T10:00:00.000Z' });
  const out1 = path.join(mkTmp('o1'), 'dist');
  const out2 = path.join(mkTmp('o2'), 'dist');
  build({ root, out: out1 });
  build({ root, out: out2 });
  build({ root, out: out1 });
  assert.equal(treeHash(out1), treeHash(out2));
  const cli = spawnSync(process.execPath, [buildScript, '--root', root, '--out', out2], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /2 new from submissions/);
  assert.equal(treeHash(out1), treeHash(out2));
});

test('build: invalid submissions are skipped with a warning and never published', () => {
  const root = project();
  const good = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_A }) });
  const badSlug = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_B, title: 'Bad slug' }), mutateDoc: (d) => { d.slug = 'existing-article'; } });
  const badImage = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_C, title: 'Bad image' }), imgs: { ...defaultImages(), i1: makePng() }, mutateDoc: (d) => d });
  // make a fourth one: declared images missing on disk
  const missing = writeSubmission(root, { meta: makeMeta({ submissionId: '11111111-2222-4333-8444-555555555555', title: 'Missing file' }), skipFiles: ['i1'] });
  // fifth: extra file in the folder
  const extra = writeSubmission(root, { meta: makeMeta({ submissionId: '22222222-3333-4444-8555-666666666666', title: 'Extra file' }) });
  fs.writeFileSync(path.join(extra.dir, 'images', 'evil.html'), '<script>alert(1)</script>');
  fs.writeFileSync(path.join(extra.dir, 'run.js'), 'process.exit(1)');
  // sixth: a folder that is not an id is ignored completely
  fs.mkdirSync(path.join(root, 'submissions', 'not-an-id'), { recursive: true });

  const out = path.join(mkTmp('out'), 'dist');
  const r = build({ root, out });
  assert.deepEqual(r.published, [good.doc.slug]);
  assert.equal(r.skipped.length, 4);
  const text = r.warnings.join('\n');
  for (const id of [badSlug.id, badImage.id, missing.id, extra.id]) assert.ok(text.includes(id), `warning mentions ${id}`);
  assert.match(text, /slug/);
  assert.match(text, /WebP or JPEG/);
  const files = listFiles(out);
  assert.ok(!files.some((f) => f.includes('bad-slug') || f.includes('bad-image') || f.includes('missing-file') || f.includes('extra-file')));
  assert.ok(!files.some((f) => f.startsWith('content/articles/') && (f.endsWith('.js') || f.endsWith('evil.html'))));

  const strict = spawnSync(process.execPath, [buildScript, '--root', root, '--out', path.join(mkTmp('o3'), 'dist'), '--strict'], { encoding: 'utf8' });
  assert.equal(strict.status, 1);
  const lenient = spawnSync(process.execPath, [buildScript, '--root', root, '--out', path.join(mkTmp('o4'), 'dist')], { encoding: 'utf8' });
  assert.equal(lenient.status, 0, 'a bad submission never blocks the deploy');
  assert.match(lenient.stderr, /skipped/);
});

test('build: two submissions with the same address: only the first (oldest) is published', () => {
  const root = project();
  const old = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_A }), receivedAt: '2026-12-01T00:00:00.000Z' });
  const dup = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_B }), receivedAt: '2026-12-02T00:00:00.000Z', mutateDoc: (d) => { d.slug = old.doc.slug; } });
  const r = build({ root, out: path.join(mkTmp('out'), 'dist') });
  assert.deepEqual(r.published, [old.doc.slug]);
  assert.ok(r.warnings.join('\n').includes(dup.id));
});

test('build: refuses an output folder that would destroy the project', () => {
  const root = project();
  for (const out of [root, path.dirname(root), path.join(root, 'assets'), path.join(root, 'content', 'x'), path.join(root, 'submissions'), path.join(root, 'scripts', 'o')]) {
    assert.throws(() => build({ root, out }), /refusing|contain/, out);
  }
  assert.ok(fs.existsSync(path.join(root, 'index.html')));
  assert.ok(fs.existsSync(path.join(root, 'assets', 'css', 'style.css')));
  const ok = build({ root, out: path.join(root, 'dist') });
  assert.deepEqual(ok.warnings, []);
  assert.ok(!fs.existsSync(path.join(root, 'dist', 'old.txt')), 'the output folder is wiped first');
});

test('build: a project without submissions or manifest still builds', () => {
  const root = mkTmp('bare');
  fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
  const out = path.join(mkTmp('out'), 'dist');
  const r = build({ root, out });
  assert.deepEqual(r.published, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'content', 'articles.json'), 'utf8')), { articles: [] });
});

test('build: a broken content/articles.json fails loudly instead of dropping the owner\'s articles', () => {
  const root = project();
  fs.writeFileSync(path.join(root, 'content', 'articles.json'), '{ nope');
  assert.throws(() => build({ root, out: path.join(mkTmp('out'), 'dist') }), /not valid JSON/);
  const cli = spawnSync(process.execPath, [buildScript, '--root', root, '--out', path.join(mkTmp('o5'), 'dist')], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
});
