// Merge-and-build step: copy the static site to a temp dir, materialize submissions/<id>/... exactly as a merged PR
// would, run the project's build script, and assert the published output. Nothing here talks to GitHub for real.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  ROOT, WORK, assert, eq, deepEq, copyDir, rmrf, request, sha256hex, makeSubmission, webp, jpeg, PNG_1PX, SVG_BYTES,
} from './lib.mjs';

const SITE_COPY = ['index.html', 'contribute.html', 'wiki.html', 'article.html', '404.html', 'favicon.ico', 'robots.txt', 'assets', 'content', 'scripts', 'package.json'];
const ENTRY_KEYS = ['slug', 'title', 'author', 'contributors', 'date', 'cover', 'card', 'cardBaked', 'intro', 'content', 'result', 'files', 'apps', 'steps'];

export function findBuildEntry() {
  const p = path.join(ROOT, 'scripts', 'build.mjs');
  if (!fs.existsSync(p)) return { ok: false, why: 'scripts/build.mjs does not exist (found: ' + fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.endsWith('.mjs')).join(', ') + ')' };
  const src = fs.readFileSync(p, 'utf8');
  const flags = { root: /--root\b/.test(src), out: /--out\b/.test(src) };
  return { ok: true, path: p, src, flags };
}

/** What the Worker should have written for a submission (used only when the real Worker could not run). */
export function synthFiles(sub) {
  const id = sha256hex(sub.meta.submissionId).slice(0, 16);
  const slugBase = sub.meta.title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  const slug = (slugBase ? slugBase + '-' : '') + id.slice(0, 6);
  const m = { ...sub.meta };
  delete m.submissionId;
  const json = { ...m, id, slug, receivedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z') };
  const out = { [`submissions/${id}/submission.json`]: Buffer.from(JSON.stringify(json, null, 2) + '\n') };
  for (const f of sub.files) out[`submissions/${id}/images/${f.id}.${f.type === 'image/jpeg' ? 'jpg' : 'webp'}`] = f.bytes;
  return { id, slug, files: out };
}

export function materialize(root, files) {
  for (const [p, buf] of Object.entries(files)) {
    if (!/^submissions\/[0-9a-f]{16}\/(submission\.json|images\/[a-z][a-z0-9]{0,11}\.(webp|jpg))$/.test(p)) continue; // README.md etc. already there
    const dst = path.join(root, ...p.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, buf);
  }
}

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
function hashTree(dir, skip = () => false) {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (skip(p)) continue;
      if (e.isDirectory()) walk(p);
      else h.update(path.relative(dir, p) + '\0').update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

/**
 * @param published [{ name, sub, slug, files }]  valid submissions (files = repo files as a merge would bring them)
 * @returns { outDir, tmpRoot, slugs }
 */
export async function runMergeTests(H, { published, synthetic }) {
  const area = synthetic ? 'merge (synthetic Worker output)' : 'merge';
  const entry = findBuildEntry();
  if (!entry.ok) {
    H.skip(area, 'build step', entry.why);
    return null;
  }
  const tmpRoot = path.join(WORK, 'merge-root');
  const outDir = path.join(WORK, 'merge-out');
  rmrf(tmpRoot);
  rmrf(outDir);
  copyDir(ROOT, tmpRoot, { skip: (p, e) => !SITE_COPY.includes(path.relative(ROOT, p).split(path.sep)[0]) || e.name === 'node_modules' || e.name === 'dist' });
  fs.mkdirSync(outDir, { recursive: true });

  // 1. materialize valid submissions as a merge would
  const validIds = [];
  for (const p of published) {
    materialize(tmpRoot, p.files);
    validIds.push(Object.keys(p.files).find((f) => f.endsWith('submission.json')).split('/')[1]);
  }

  // 2. hand-written invalid submissions (a merge of a PR that bypassed or outlived the Worker checks)
  const base = published[0];
  const baseJsonPath = Object.keys(base.files).find((f) => f.endsWith('submission.json'));
  const baseJson = JSON.parse(base.files[baseJsonPath].toString('utf8'));
  const baseImages = Object.fromEntries(Object.entries(base.files).filter(([k]) => k.includes('/images/')).map(([k, v]) => [k.split('/images/')[1], v]));
  const invalid = [];
  const mkInvalid = (name, mutateJson, { files = baseImages, extra = {}, jsonRaw = null, dirId = null } = {}) => {
    const id = dirId || sha256hex('invalid-' + name).slice(0, 16);
    const json = JSON.parse(JSON.stringify(baseJson));
    json.id = dirId ? json.id : id;
    json.slug = 'inv-' + id.slice(0, 6);
    if (mutateJson) mutateJson(json);
    const dir = path.join(tmpRoot, 'submissions', id);
    fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'submission.json'), jsonRaw !== null ? jsonRaw : JSON.stringify(json, null, 2));
    for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'images', n), b);
    for (const [n, b] of Object.entries(extra)) {
      fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true });
      fs.writeFileSync(path.join(dir, n), b);
    }
    invalid.push({ name, id, slug: json.slug, hard: true });
    return invalid[invalid.length - 1];
  };
  const firstImg = (j) => j.content.find((b) => b.type === 'image');
  mkInvalid('broken json', null, { jsonRaw: '{ this is not json' });
  mkInvalid('html in slug', (j) => (j.slug = '<img src=x onerror=1>'));
  mkInvalid('path traversal in slug', (j) => (j.slug = '../../.github/workflows/x'));
  mkInvalid('missing image file', null, { files: Object.fromEntries(Object.entries(baseImages).filter(([n]) => !n.startsWith('i1'))) });
  mkInvalid('svg image', (j) => { const b = firstImg(j); if (b) b.image = 'i1'; j.images = j.images.map((i) => (i.id === 'i1' ? { ...i, type: 'image/svg+xml' } : i)); }, { files: { ...Object.fromEntries(Object.entries(baseImages).filter(([n]) => !n.startsWith('i1'))), 'i1.svg': SVG_BYTES } });
  mkInvalid('png bytes named webp', null, { files: { ...baseImages, 'i1.webp': PNG_1PX } });
  mkInvalid('stray script file next to the submission', null, { extra: { 'evil.html': Buffer.from('<script>window.__xss=1</script>'), 'images/../../x.txt': Buffer.from('x') } });
  mkInvalid('id does not match directory', (j) => (j.id = 'ffffffffffffffff'), { dirId: sha256hex('mismatch').slice(0, 16) });
  mkInvalid('javascript: url in files', (j) => (j.files = [{ label: 'x', url: 'javascript:window.__xss=1' }]));
  mkInvalid('text block of 3001 chars', (j) => (j.content = [{ type: 'text', text: 'z'.repeat(3001) }]));
  mkInvalid('unknown block type html', (j) => (j.content = [...j.content, { type: 'html', html: '<img src=x onerror=window.__xss=1>' }]));
  mkInvalid('image block with external src', (j) => (j.content = [...j.content, { type: 'image', src: 'https://evil.example/x.png', alt: 'x', caption: '' }]));
  mkInvalid('license not accepted', (j) => (j.license = { accepted: false, id: 'CC-BY-SA-4.0' }));
  mkInvalid('empty title', (j) => (j.title = ''));
  const soft = [];
  const exifSoft = (() => {
    const w = webp({ width: 800, height: 450, size: 6000, exif: true });
    const id = sha256hex('invalid-exif').slice(0, 16);
    const dir = path.join(tmpRoot, 'submissions', id, 'images');
    fs.mkdirSync(dir, { recursive: true });
    const j = JSON.parse(JSON.stringify(baseJson));
    j.id = id; j.slug = 'inv-exif-' + id.slice(0, 6);
    fs.writeFileSync(path.join(tmpRoot, 'submissions', id, 'submission.json'), JSON.stringify(j, null, 2));
    for (const [n, b] of Object.entries(baseImages)) fs.writeFileSync(path.join(dir, n), n.startsWith('c1') ? w : b);
    return { name: 'cover with EXIF chunk (defence in depth)', id, slug: j.slug };
  })();
  soft.push(exifSoft);

  // a loose junk file and a non-submission dir under submissions/
  fs.writeFileSync(path.join(tmpRoot, 'submissions', 'README.md'), '# not a submission\n');
  fs.mkdirSync(path.join(tmpRoot, 'submissions', 'not-a-hex-id'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'submissions', 'not-a-hex-id', 'submission.json'), '{}');

  // 3. the merge is a normal commit on main
  git(tmpRoot, 'init', '-q', '-b', 'main');
  git(tmpRoot, 'add', '-A');
  git(tmpRoot, 'commit', '-q', '-m', 'merge submissions');
  const headBefore = git(tmpRoot, 'rev-parse', 'HEAD').stdout.trim();
  const srcHash = hashTree(tmpRoot, (p) => p.includes(`${path.sep}.git`));

  // 4. build
  const args = [entry.path];
  args.push('--root', tmpRoot, '--out', outDir);
  const run1 = spawnSync(process.execPath, args, { cwd: tmpRoot, encoding: 'utf8', timeout: 120000, env: { ...process.env, CI: '1', GITHUB_TOKEN: '', GH_TOKEN: '' } });
  const output = (run1.stdout || '') + '\n' + (run1.stderr || '');
  console.log('--- build output (first 1500 chars) ---\n' + output.slice(0, 1500) + '\n---');

  await H.test(area, 'build CLI: scripts/build.mjs accepts --root and --out and exits 0 despite invalid submissions', async () => {
    assert(entry.flags.root && entry.flags.out, `scripts/build.mjs does not mention ${!entry.flags.root ? '--root ' : ''}${!entry.flags.out ? '--out' : ''}`);
    eq(run1.status, 0, 'exit code (stderr: ' + output.slice(0, 500) + ')');
  });
  const dist = outDir;
  const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
  let manifest = null;
  const manifestPath = path.join(dist, 'content', 'articles.json');
  if (fs.existsSync(manifestPath)) manifest = readJson(manifestPath);
  const original = readJson(path.join(ROOT, 'content', 'articles.json'));
  const entries = manifest && manifest.articles;

  await H.test(area, 'dist/ is the static site copy (index.html, assets/, content/) and never contains submissions/ or .git', async () => {
    assert(fs.existsSync(path.join(dist, 'index.html')), 'dist/index.html missing');
    assert(fs.existsSync(path.join(dist, 'assets')), 'dist/assets missing');
    assert(!fs.existsSync(path.join(dist, 'submissions')), 'dist/submissions must not be published');
    assert(!fs.existsSync(path.join(dist, '.git')), 'dist/.git');
    assert(!fs.existsSync(path.join(dist, 'worker')) && !fs.existsSync(path.join(dist, 'tools')), 'dist contains worker/ or tools/');
    assert(!fs.existsSync(path.join(dist, 'scripts')), 'dist/scripts should not be published');
  });

  await H.test(area, 'articles.json: existing entries untouched, one new entry per valid submission appended, none for invalid ones', async () => {
    assert(entries && Array.isArray(entries), 'dist/content/articles.json missing or has no articles[]');
    deepEq(entries.slice(0, original.articles.length), original.articles, 'pre-existing entries must be unchanged and first');
    const added = entries.slice(original.articles.length);
    eq(added.length, published.length, `new entries (${added.map((a) => a.slug).join(', ')})`);
    const slugs = new Set(entries.map((e) => e.slug));
    eq(slugs.size, entries.length, 'slugs must be unique');
    for (const p of published) assert(slugs.has(p.slug), `entry for ${p.name} (${p.slug}) missing`);
    for (const bad of [...invalid, ...soft]) assert(!slugs.has(bad.slug), `INVALID submission "${bad.name}" was published as ${bad.slug}`);
    for (const e of entries) assert(!/inv-/.test(e.slug) && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(e.slug), 'unsafe slug published: ' + e.slug);
  });

  await H.test(area, 'new entries have EXACTLY the shape (key order and types) of the existing entry', async () => {
    assert(entries, 'no manifest');
    deepEq(Object.keys(original.articles[0]), ENTRY_KEYS, 'sanity: reference entry keys');
    for (const p of published) {
      const e = entries.find((x) => x.slug === p.slug);
      assert(e, 'missing ' + p.slug);
      deepEq(Object.keys(e), ENTRY_KEYS, `keys/order of ${p.name}`);
      const sj = JSON.parse(p.files[baseJsonPathOf(p)].toString('utf8'));
      eq(typeof e.title, 'string'); eq(typeof e.author, 'string'); assert(Array.isArray(e.contributors) && e.contributors.length === 0, 'contributors must be []');
      eq(e.cardBaked, false, 'cardBaked');
      eq(e.date, sj.receivedAt, 'date = receivedAt');
      eq(e.title, sj.title, 'title verbatim');
      assert(e.author === sj.author || (sj.author === '' && e.author === 'Anonymous'), `author ${JSON.stringify(e.author)} vs ${JSON.stringify(sj.author)}`);
      eq(e.intro, sj.intro, 'intro'); eq(e.result, sj.result, 'result');
      deepEq(e.files, sj.files, 'files'); deepEq(e.apps, sj.apps, 'apps');
      const ext = (n) => n.split('.').pop();
      const cover = sj.images.find((i) => i.id === sj.cover.image);
      const cext = cover.type === 'image/jpeg' ? 'jpg' : 'webp';
      eq(e.cover, `content/articles/${sj.slug}/cover.${cext}`, 'cover path');
      eq(e.card, `content/articles/${sj.slug}/card.${cext}`, 'card path');
      void ext;
      eq(e.content.length, sj.content.length, 'block count');
      e.content.forEach((b, i) => {
        const s = sj.content[i];
        if (s.type === 'image') {
          const img = sj.images.find((x) => x.id === s.image);
          const ie = img.type === 'image/jpeg' ? 'jpg' : 'webp';
          deepEq(b, { type: 'image', src: `content/articles/${sj.slug}/images/${s.image}.${ie}`, alt: s.alt, caption: s.caption ?? '' }, `image block ${i} (shape and key order)`);
        } else deepEq(b, s, `block ${i} verbatim`);
      });
      deepEq(e.steps, sj.content.filter((b) => b.type === 'heading').map((b) => b.text), 'steps = heading texts in order');
    }
  });

  await H.test(area, 'image files exist in dist (cover, card = copy of cover, body images), byte-identical, and article.json is written', async () => {
    for (const p of published) {
      const e = entries.find((x) => x.slug === p.slug);
      const sj = JSON.parse(p.files[baseJsonPathOf(p)].toString('utf8'));
      const cover = path.join(dist, ...e.cover.split('/'));
      const card = path.join(dist, ...e.card.split('/'));
      assert(fs.existsSync(cover), 'cover missing: ' + e.cover);
      assert(fs.existsSync(card), 'card missing: ' + e.card);
      assert(Buffer.compare(fs.readFileSync(cover), fs.readFileSync(card)) === 0, 'card must be a copy of the cover');
      const srcCover = p.sub.files.find((f) => f.id === sj.cover.image).bytes;
      assert(Buffer.compare(fs.readFileSync(cover), srcCover) === 0, 'cover differs from the submitted bytes');
      for (const b of e.content.filter((x) => x.type === 'image')) {
        const f = path.join(dist, ...b.src.split('/'));
        assert(fs.existsSync(f), 'body image missing: ' + b.src);
        const id = path.basename(b.src).replace(/\.\w+$/, '');
        assert(Buffer.compare(fs.readFileSync(f), p.sub.files.find((x) => x.id === id).bytes) === 0, 'body image bytes differ: ' + b.src);
      }
      const aj = path.join(dist, 'content', 'articles', p.slug, 'article.json');
      assert(fs.existsSync(aj), 'article.json missing for ' + p.slug);
      const art = readJson(aj);
      eq(art.slug, p.slug, 'article.json slug');
      eq(art.title, sj.title, 'article.json title');
    }
    // invalid submissions leave no files behind
    for (const bad of [...invalid, ...soft]) assert(!fs.existsSync(path.join(dist, 'content', 'articles', bad.slug)), `files published for invalid "${bad.name}"`);
    const dirs = fs.readdirSync(path.join(dist, 'content', 'articles'));
    for (const d of dirs) assert(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(d), 'odd directory in dist/content/articles: ' + d);
    const stray = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.(html?|js|svg|php|exe)$/i.test(e.name) && f.includes(`${path.sep}articles${path.sep}`)) stray.push(path.relative(dist, f)); } };
    walk(path.join(dist, 'content', 'articles'));
    assert(stray.length === 0, 'script-like files under dist/content/articles: ' + stray.join(', '));
  });

  await H.test(area, 'invalid submissions are skipped WITH a build warning (each one named), the rest still publish', async () => {
    const missing = invalid.filter((b) => !output.includes(b.id) && !output.includes(b.slug));
    assert(missing.length === 0, `no warning mentions: ${missing.map((m) => `${m.name} (${m.id})`).join('; ')}\n          output was: ${output.slice(0, 600).replace(/\n/g, ' | ')}`);
    assert(/skip|warn|invalid|ignor/i.test(output), 'build output has no skip/warning wording');
    H.note(`${invalid.length} invalid submissions, all skipped`);
  });

  await H.test(area, 'defence in depth (soft): a cover with an EXIF chunk is skipped by the build', async () => {
    const slugs = new Set((entries || []).map((e) => e.slug));
    if (slugs.has(exifSoft.slug)) H.note('build published an image with EXIF metadata (the Worker/PR check is the only gate); consider rejecting in the build');
    else H.note('build also rejects EXIF images');
  });

  await H.test(area, 'nothing is committed back: repo HEAD, working tree and submissions/ are unchanged by the build; build source has no git/exec calls', async () => {
    eq(git(tmpRoot, 'rev-parse', 'HEAD').stdout.trim(), headBefore, 'HEAD moved');
    eq(git(tmpRoot, 'rev-list', '--count', '--all').stdout.trim(), '1', 'commit count');
    const status = git(tmpRoot, 'status', '--porcelain').stdout.trim();
    assert(status === '', 'build modified the working tree:\n' + status.slice(0, 400));
    eq(hashTree(tmpRoot, (p) => p.includes(`${path.sep}.git`)), srcHash, 'source tree hash');
    const files = [entry.path, ...walkJs(path.join(ROOT, 'scripts', 'lib'))];
    const bad = [];
    for (const f of files) {
      const s = fs.readFileSync(f, 'utf8');
      if (/child_process|execSync|spawnSync|\bgit (commit|push|add)\b|fetch\(|https?\.request/.test(s)) bad.push(path.relative(ROOT, f));
    }
    assert(bad.length === 0, 'build sources shell out or use the network: ' + bad.join(', '));
  });

  await H.test(area, 'build is deterministic and re-runnable (second run into a fresh dir gives identical articles.json)', async () => {
    const out2 = path.join(WORK, 'merge-out2');
    rmrf(out2);
    fs.mkdirSync(out2, { recursive: true });
    const run2 = spawnSync(process.execPath, [entry.path, '--root', tmpRoot, '--out', out2], { cwd: tmpRoot, encoding: 'utf8', timeout: 120000 });
    eq(run2.status, 0, 'second run exit');
    eq(fs.readFileSync(path.join(out2, 'content', 'articles.json'), 'utf8'), fs.readFileSync(manifestPath, 'utf8'), 'articles.json bytes');
    rmrf(out2);
  });

  await H.test(area, 'build into an existing dist twice does not duplicate entries', async () => {
    const run3 = spawnSync(process.execPath, [entry.path, '--root', tmpRoot, '--out', outDir], { cwd: tmpRoot, encoding: 'utf8', timeout: 120000 });
    eq(run3.status, 0, 'rerun exit');
    const again = readJson(manifestPath).articles;
    eq(again.length, entries.length, 'entry count after re-run into the same --out');
  });

  return { outDir, tmpRoot, slugs: Object.fromEntries(published.map((p) => [p.name, p.slug])) };
}

function baseJsonPathOf(p) {
  return Object.keys(p.files).find((f) => f.endsWith('submission.json'));
}
function walkJs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkJs(f));
    else if (/\.mjs$|\.js$/.test(e.name)) out.push(f);
  }
  return out;
}

// the contract-only unused helpers kept for symmetry with lib
void request; void makeSubmission; void jpeg; void sha256hex;
