// Offline tests for scripts/validate-submission.mjs (the paths-guard check of submission PRs).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateChanges, parseChanges, validateEditorChanges, isEditorPr } from '../validate-submission.mjs';
import { LIMITS } from '../lib/schema.mjs';
import { mkTmp, cleanupTmp, makeMeta, makeWebp, makeJpeg, makePng, GIF, SVG, writeSubmission, defaultImages, UUID_A, UUID_B } from './helpers.mjs';

after(cleanupTmp);
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'validate-submission.mjs');

function pr(opts = {}) {
  const root = mkTmp('pr');
  const s = writeSubmission(root, opts);
  const rels = ['submission.json', ...fs.readdirSync(path.join(s.dir, 'images')).map((f) => `images/${f}`)];
  const changes = rels.map((r) => ({ status: 'A', path: `submissions/${s.id}/${r}` }));
  return { root, ...s, changes };
}
const run = (p, extra = [], existing = []) => validateChanges([...p.changes, ...extra], { root: p.root, existsInBase: (id) => existing.includes(id) }).problems;

test('paths-guard: a clean submission passes', () => {
  assert.deepEqual(run(pr()), []);
});

test('paths-guard: parses git name-status output', () => {
  assert.deepEqual(parseChanges('A\tsubmissions/x/submission.json\nM\tindex.html\n'), [
    { status: 'A', path: 'submissions/x/submission.json', extra: false }, { status: 'M', path: 'index.html', extra: false }]);
});

test('paths-guard: anything outside submissions/<id>/ fails', () => {
  const p = pr();
  for (const path_ of ['index.html', 'contribute.html', '.github/workflows/pages.yml', 'scripts/build.mjs', 'worker/src/index.js', 'content/articles.json',
    'assets/js/app.js', 'setup/ruleset.json', 'submissions/README.md', 'submissions/notanid/submission.json', `submissions/${p.id}/extra.txt`,
    `submissions/${p.id}/images/sub/dir.webp`, `submissions/${p.id}/images/c1.png`, `submissions/${p.id}/images/C1.webp`, 'content/articles/x/article.json']) {
    assert.ok(run(p, [{ status: 'A', path: path_ }]).length > 0, path_);
  }
});

test('paths-guard: only added files; no edits, deletes or renames', () => {
  const p = pr();
  for (const status of ['M', 'D', 'T', 'R100', 'C100']) {
    const changes = p.changes.map((c, i) => (i === 0 ? { ...c, status } : c));
    assert.ok(validateChanges(changes, { root: p.root, existsInBase: () => false }).problems.length > 0, status);
  }
  assert.ok(run(p, [{ status: 'M', path: 'submissions/aaaaaaaaaaaaaaaa/submission.json' }]).length > 0);
});

test('paths-guard: exactly one new submission folder', () => {
  const p = pr();
  const two = run(p, [{ status: 'A', path: 'submissions/aaaaaaaaaaaaaaaa/submission.json' }]);
  assert.ok(two.some((m) => /2 submission folders/.test(m)));
  assert.ok(run(p, [], [p.id]).some((m) => /already exists on the base/.test(m)));
  assert.ok(validateChanges([], { root: p.root, existsInBase: () => false }).problems.length > 0);
});

test('paths-guard: submission.json must be valid, normalised and consistent with its folder', () => {
  const bad = (mutateDoc, pattern, meta) => {
    const p = pr({ mutateDoc, ...(meta ? { meta } : {}) });
    const problems = run(p).join('\n');
    assert.match(problems, pattern);
  };
  bad((d) => { d.slug = 'hand-picked-slug'; }, /slug/);
  bad((d) => { d.extra = 'x'; }, /unknown field/);
  bad((d) => { d.files[0].url = 'javascript:alert(1)'; }, /https/);
  bad((d) => { d.title = 'x'.repeat(101); }, /at most 100/);
  bad((d) => { d.content[3].alt = 'a'.repeat(151); }, /at most 150/);
  bad((d) => { d.content[3].caption = 'c'.repeat(201); }, /at most 200/);
  bad((d) => { d.license.accepted = false; }, /licence/);
  bad((d) => { d.receivedAt = 'soon'; }, /receivedAt/);
  const p = pr();
  fs.writeFileSync(path.join(p.dir, 'submission.json'), '{ nope');
  assert.match(run(p).join('\n'), /not valid JSON/);
  const q = pr();
  fs.rmSync(path.join(q.dir, 'submission.json'));
  assert.match(run(q).join('\n'), /missing/);
});

test('paths-guard: id must be the hash of the submission id', () => {
  const p = pr();
  const other = path.join(p.root, 'submissions', 'ffffffffffffffff');
  fs.renameSync(p.dir, other);
  const changes = p.changes.map((c) => ({ ...c, path: c.path.replace(p.id, 'ffffffffffffffff') }));
  const problems = validateChanges(changes, { root: p.root, existsInBase: () => false }).problems.join('\n');
  assert.match(problems, /id does not match/);
});

test('paths-guard: images are checked by their bytes, size, dimensions and metadata', () => {
  const imgs = (over) => ({ ...defaultImages(), ...over });
  const metaFor = (i) => makeMeta({}, i);
  const check = (over, pattern) => {
    const i = imgs(over);
    const p = pr({ imgs: i, meta: metaFor(i) });
    assert.match(run(p).join('\n'), pattern);
  };
  // wrong type inside a .jpg / .webp file name
  check({ i1: makePng() }, /WebP or JPEG/);
  check({ i1: GIF }, /WebP or JPEG/);
  check({ i1: SVG }, /WebP or JPEG/);
  check({ c1: makeJpeg(160, 90) }, /not image\/webp|really/);
  check({ i1: makeJpeg(64, 48, { padTo: LIMITS.imageBytesMax + 500 }) }, /larger than 300 KB/);
  check({ i1: makeJpeg(1500, 900) }, /too large in pixels/);
  check({ c1: makeWebp('VP8L', 1700, 900) }, /too large in pixels/);
  check({ i1: makeJpeg(64, 48, { app1: true }) }, /metadata/);
  check({ c1: makeWebp('VP8X', 160, 90, { exif: true }) }, /metadata/);
  // declared size lies
  const p = pr();
  const j = JSON.parse(fs.readFileSync(path.join(p.dir, 'submission.json'), 'utf8'));
  j.images[0].bytes += 5;
  fs.writeFileSync(path.join(p.dir, 'submission.json'), JSON.stringify(j, null, 2));
  assert.match(run(p).join('\n'), /does not match its size entry/);
});

test('paths-guard: total image size limit (2.5 MB)', () => {
  const imgs = { c1: makeWebp('VP8L', 160, 90, { padTo: 300000 }) };
  const content = [];
  const images = [{ id: 'c1', type: 'image/webp', width: 160, height: 90, bytes: imgs.c1.length }];
  for (let i = 1; i <= 8; i++) {
    imgs[`i${i}`] = makeWebp('VP8L', 100, 100, { padTo: 307000 });
    images.push({ id: `i${i}`, type: 'image/webp', width: 100, height: 100, bytes: imgs[`i${i}`].length });
    content.push({ type: 'image', image: `i${i}`, alt: '', caption: '' });
  }
  const p = pr({ imgs, meta: makeMeta({ content, images }, imgs) });
  assert.match(run(p).join('\n'), /MB in total/);
});

test('paths-guard: files that are not declared, or folders that are not allowed, fail', () => {
  const p = pr();
  fs.writeFileSync(path.join(p.dir, 'images', 'stray.webp'), makeWebp());
  const extra = [{ status: 'A', path: `submissions/${p.id}/images/stray.webp` }];
  assert.ok(run(p, extra).join('\n').match(/unexpected entry|not used/));
  const q = pr();
  fs.mkdirSync(path.join(q.dir, 'scripts'));
  assert.match(run(q).join('\n'), /unexpected entry/);
  const r = pr();
  const listedMissing = [...r.changes, { status: 'A', path: `submissions/${r.id}/images/zz.webp` }];
  assert.ok(validateChanges(listedMissing, { root: r.root, existsInBase: () => false }).problems.length > 0);
});

test('paths-guard: symlinks are refused', (t) => {
  const p = pr();
  const target = path.join(p.dir, 'images', 'c1.webp');
  fs.rmSync(target);
  try {
    fs.symlinkSync(path.join(p.dir, 'images', 'i1.jpg'), target);
  } catch {
    return t.skip('cannot create symlinks here (needs privileges on Windows)');
  }
  assert.ok(run(p).length > 0);
});

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

test('paths-guard CLI: end to end against a real git repository', (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git not available');
  const root = mkTmp('gitpr');
  const cli = () => spawnSync(process.execPath, [script, '--root', root, '--base', 'main'], { encoding: 'utf8' });
  git(root, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 'test@example.invalid'], ['user.name', 'Test'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(root, 'config', k, v);
  fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
  const existing = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_B, title: 'Already published' }) });
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');

  git(root, 'checkout', '-q', '-b', 'submission/ok');
  const fresh = writeSubmission(root, { meta: makeMeta({ submissionId: UUID_A }) });
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'submission');
  let r = cli();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`passed.*${fresh.id}`));

  fs.writeFileSync(path.join(root, 'index.html'), '<html>tampered</html>');
  git(root, 'commit', '-q', '-am', 'also change the site');
  r = cli();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /only added files|outside submissions/);

  git(root, 'checkout', '-q', 'main');
  git(root, 'checkout', '-q', '-b', 'submission/more');
  fs.writeFileSync(path.join(root, 'submissions', existing.id, 'images', 'zz.webp'), makeWebp());
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'add to an existing submission');
  r = cli();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already exists on the base/);

  // main moves on after the PR was opened: only the PR's own changes count
  git(root, 'checkout', '-q', 'main');
  git(root, 'checkout', '-q', '-b', 'submission/late');
  writeSubmission(root, { meta: makeMeta({ submissionId: '99999999-8888-4777-8666-555555555555', title: 'Late one' }) });
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'late submission');
  git(root, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(root, 'index.html'), '<html>main moved on</html>');
  git(root, 'commit', '-q', '-am', 'main moves on');
  git(root, 'checkout', '-q', 'submission/late');
  r = cli();
  assert.equal(r.status, 0, r.stderr);
});

// ---- editor PRs (branch editor/*, same repository): content/projects.json and project pictures only ----------------

test('paths-guard editor: only same-repo branches under editor/ use the editor rules', () => {
  assert.equal(isEditorPr('editor/20260101T120000Z-ab12', true), true);
  assert.equal(isEditorPr('editor/20260101T120000Z-ab12', false), false, 'a fork never qualifies');
  for (const ref of ['submission/x', 'editors/x', 'editor', 'editor/', 'xeditor/a', 'editor/../x', '', undefined, 'main']) assert.equal(isEditorPr(ref, true), false, String(ref));
});

test('paths-guard editor: projects.json and project pictures pass, everything else fails', () => {
  const root = mkTmp('editor');
  fs.mkdirSync(path.join(root, 'content', 'projects', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(root, 'content', 'projects.json'), '{"projects":[]}\n');
  for (const f of ['hero.webp', 'a.jpg', 'b.png', 'c.gif']) fs.writeFileSync(path.join(root, 'content', 'projects', 'demo', f), 'x');
  const ok = [
    { status: 'M', path: 'content/projects.json' },
    { status: 'A', path: 'content/projects/demo/hero.webp' }, { status: 'A', path: 'content/projects/demo/a.jpg' },
    { status: 'A', path: 'content/projects/demo/b.png' }, { status: 'A', path: 'content/projects/demo/c.gif' },
    { status: 'D', path: 'content/projects/demo/gone.webp' },
  ];
  assert.deepEqual(validateEditorChanges(ok, { root }).problems, []);
  const fails = (extra) => validateEditorChanges([...ok, extra], { root }).problems.length > 0;
  for (const p of ['index.html', 'content/articles.json', 'content/projects/demo/page.html', 'content/projects/demo/x.svg', 'content/projects/demo/x.webp.html',
    'content/projects/demo/sub/x.webp', 'content/projects/Demo/x.webp', 'content/projects/x.webp', 'content/projects.json.bak', 'content/projects/../../index.html',
    '.github/workflows/pr-check.yml', 'scripts/validate-submission.mjs', 'worker/src/admin.js', 'submissions/aaaaaaaaaaaaaaaa/submission.json',
    'admin.html', 'content/other/x.webp', 'content/projects/demo/.hidden.webp']) assert.ok(fails({ status: 'A', path: p }), p);
  for (const status of ['R100', 'C100', 'T']) assert.ok(fails({ status, path: 'content/projects/demo/c.gif' }), status);
  assert.ok(validateEditorChanges([{ status: 'D', path: 'content/projects.json' }], { root }).problems.length > 0, 'projects.json cannot be deleted');
  assert.ok(validateEditorChanges([], { root }).problems.length > 0);
});

test('paths-guard editor: projects.json must be JSON and at most 400 KB; a missing file is refused', () => {
  const root = mkTmp('editor2');
  fs.mkdirSync(path.join(root, 'content'), { recursive: true });
  const chg = [{ status: 'M', path: 'content/projects.json' }];
  fs.writeFileSync(path.join(root, 'content', 'projects.json'), 'not json');
  assert.ok(validateEditorChanges(chg, { root }).problems.some((m) => /not valid JSON/.test(m)));
  fs.writeFileSync(path.join(root, 'content', 'projects.json'), `{"x":"${'a'.repeat(401 * 1024)}"}`);
  assert.ok(validateEditorChanges(chg, { root }).problems.some((m) => /400 KB/.test(m)));
  fs.rmSync(path.join(root, 'content', 'projects.json'));
  assert.ok(validateEditorChanges(chg, { root }).problems.some((m) => /missing/.test(m)));
});

test('paths-guard CLI: editor branch end to end, and the same change from a fork or another branch name is refused', (t) => {
  if (spawnSync('git', ['--version']).status !== 0) return t.skip('git not available');
  const root = mkTmp('gitedit');
  git(root, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 'test@example.invalid'], ['user.name', 'Test'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(root, 'config', k, v);
  fs.mkdirSync(path.join(root, 'content', 'projects', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(root, 'content', 'projects.json'), '{"projects":[]}\n');
  fs.writeFileSync(path.join(root, 'index.html'), '<html></html>');
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'base');
  git(root, 'checkout', '-q', '-b', 'editor/20260101T120000Z-ab12');
  fs.writeFileSync(path.join(root, 'content', 'projects.json'), '{"projects":[{"slug":"demo"}]}\n');
  fs.writeFileSync(path.join(root, 'content', 'projects', 'demo', 'hero.webp'), makeWebp());
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'editor');
  const cli = (ref, same) => spawnSync(process.execPath, [script, '--root', root, '--base', 'main', '--head-ref', ref, '--same-repo', same], { encoding: 'utf8' });
  let r = cli('editor/20260101T120000Z-ab12', 'true');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Editor PR check passed/);
  assert.equal(cli('editor/20260101T120000Z-ab12', 'false').status, 1, 'fork');
  assert.equal(cli('feature/x', 'true').status, 1, 'other branch name');
  fs.writeFileSync(path.join(root, 'index.html'), '<html>x</html>');
  git(root, 'commit', '-q', '-am', 'touch the site');
  r = cli('editor/20260101T120000Z-ab12', 'true');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /index\.html/);
});

test('paths-guard editor: removing an article may delete its folder (content/articles/<slug>/, submissions/<id>/) and edit content/articles.json, nothing else', () => {
  const root = mkTmp('editor3');
  fs.mkdirSync(path.join(root, 'content'), { recursive: true });
  fs.writeFileSync(path.join(root, 'content', 'articles.json'), '{"articles":[]}\n');
  const id = 'a'.repeat(16);
  const ok = [
    { status: 'M', path: 'content/articles.json' },
    { status: 'D', path: 'content/articles/demo-article/article.json' }, { status: 'D', path: 'content/articles/demo-article/images/i1.jpg' },
    { status: 'D', path: `submissions/${id}/submission.json` }, { status: 'D', path: `submissions/${id}/images/c1.webp` },
  ];
  assert.deepEqual(validateEditorChanges(ok, { root }).problems, []);
  const fails = (c) => validateEditorChanges([...ok, c], { root }).problems.length > 0;
  for (const c of [
    { status: 'A', path: 'content/articles.json' }, { status: 'D', path: 'content/articles.json' },
    { status: 'A', path: 'content/articles/demo-article/article.json' }, { status: 'M', path: 'content/articles/demo-article/article.json' },
    { status: 'A', path: `submissions/${id}/submission.json` }, { status: 'M', path: `submissions/${id}/submission.json` },
    { status: 'D', path: 'content/articles/../../index.html' }, { status: 'D', path: 'content/articles/demo-article/../x.json' },
    { status: 'D', path: 'content/articles/Demo/x.json' }, { status: 'D', path: 'content/articles/demo-article//x.json' }, { status: 'D', path: 'content/articles/x.json' },
    { status: 'D', path: 'index.html' }, { status: 'D', path: '.github/workflows/pr-check.yml' }, { status: 'D', path: 'worker/src/admin.js' },
    { status: 'D', path: `submissions/${id}/page.html` }, { status: 'D', path: `submissions/${id}/images/sub/x.webp` }, { status: 'D', path: 'submissions/short/submission.json' },
    { status: 'D', path: 'content/projects.json' },
  ]) assert.ok(fails(c), `${c.status} ${c.path}`);
  fs.writeFileSync(path.join(root, 'content', 'articles.json'), 'not json');
  assert.ok(validateEditorChanges([{ status: 'M', path: 'content/articles.json' }], { root }).problems.some((m) => /not valid JSON/.test(m)));
});
