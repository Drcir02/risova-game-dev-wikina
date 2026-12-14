// Offline tests for setup/ (ruleset, GitHub App manifest + helper), the workflows and the Worker configuration.
// The workflow checks are plain text checks (there is no YAML parser in Node); they guard the security rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto, { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { toPkcs8Pem, pkcs1ToPkcs8Der } from '../../setup/github-app/pkcs8.mjs';
import { createServer } from '../../setup/github-app/serve.mjs';
import { createAppJwt } from '../../worker/src/github.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const json = (rel) => JSON.parse(read(rel));
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;

test('ruleset: PR + 1 approval + required paths-guard on the default branch, owner bypass only', () => {
  const r = json('setup/ruleset.json');
  assert.equal(r.target, 'branch');
  assert.equal(r.enforcement, 'active');
  assert.deepEqual(r.conditions.ref_name.include, ['~DEFAULT_BRANCH']);
  const byType = Object.fromEntries(r.rules.map((x) => [x.type, x]));
  assert.equal(byType.pull_request.parameters.required_approving_review_count, 1);
  assert.deepEqual(byType.required_status_checks.parameters.required_status_checks.map((c) => c.context), ['paths-guard']);
  assert.ok(byType.deletion && byType.non_fast_forward);
  assert.deepEqual(r.bypass_actors, [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }], 'only repository admins (the owner) bypass');
});

test('GitHub App manifest: Contents + Pull requests write only, nothing else', () => {
  const m = json('setup/github-app/manifest.json');
  assert.deepEqual(m.default_permissions, { contents: 'write', pull_requests: 'write' });
  assert.ok(!('workflows' in m.default_permissions), 'no Workflows permission');
  assert.deepEqual(m.default_events, []);
  assert.equal(m.public, false);
  assert.equal(m.hook_attributes.active, false);
  assert.equal(m.request_oauth_on_install, false);
  for (const k of ['redirect_url', 'setup_url']) assert.match(m[k], /^http:\/\/127\.0\.0\.1:8765\/$/);
  assert.ok(m.name.length <= 34);
});

test('key conversion: PKCS#1 from GitHub becomes the same PKCS#8 that Node/openssl produce', () => {
  for (const bits of [2048, 4096]) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: bits });
    const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' });
    const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const out = toPkcs8Pem(pkcs1);
    assert.ok(out.startsWith('-----BEGIN PRIVATE KEY-----\n') && out.endsWith('-----END PRIVATE KEY-----\n'));
    assert.equal(out.replace(/\s+/g, ''), pkcs8.replace(/\s+/g, ''), `${bits}-bit key`);
    assert.equal(toPkcs8Pem(pkcs8).replace(/\s+/g, ''), pkcs8.replace(/\s+/g, ''), 'already PKCS#8: unchanged');
    crypto.createPrivateKey(out); // parses
  }
  assert.throws(() => toPkcs8Pem('not a key'), /RSA private key/);
  assert.ok(pkcs1ToPkcs8Der(new Uint8Array(300)).length > 300);
});

test('key conversion: the converted key signs a JWT the Worker code accepts', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = toPkcs8Pem(privateKey.export({ type: 'pkcs1', format: 'pem' }));
  const jwt = await createAppJwt('123', pem, Date.UTC(2026, 0, 1));
  const [h, p, s] = jwt.split('.');
  const sig = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, sig));
});

test('helper server: serves exactly four files, loopback only, with a strict CSP', async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const p of ['/', '/app.mjs', '/pkcs8.mjs', '/manifest.json']) {
      const res = await fetch(base + p);
      assert.equal(res.status, 200, p);
      assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      await res.arrayBuffer();
    }
    for (const p of ['/serve.mjs', '/..%2f..%2fREADME.md', '/index.html', '/etc/passwd']) {
      const res = await fetch(base + p);
      assert.equal(res.status, 404, p);
      await res.arrayBuffer();
    }
    assert.equal((await fetch(base + '/', { method: 'POST', body: 'x' })).status, 404);
    const html = await (await fetch(base + '/')).text();
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, 'no inline scripts');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

// ---- workflows --------------------------------------------------------------------------

const strip = (text) => text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');

test('pr-check.yml: pull_request only, no secrets, job paths-guard, trusted checker, no contributor text in expressions', () => {
  const y = strip(read('.github/workflows/pr-check.yml'));
  assert.match(y, /^on:\n  pull_request:/m);
  assert.doesNotMatch(y, /pull_request_target/);
  assert.doesNotMatch(y, /secrets\./);
  assert.doesNotMatch(y, /workflow_run|issue_comment/);
  assert.match(y, /^  paths-guard:\n    name: paths-guard$/m);
  assert.doesNotMatch(y, /^\s+paths(-ignore)?:/m, 'no path filter, or the required check could never report');
  assert.match(y, /permissions:\n  contents: read/);
  assert.doesNotMatch(y, /^\s+(contents|pull-requests|issues|id-token|pages): write/m);
  assert.match(y, /path: trusted/);
  assert.match(y, /node trusted\/scripts\/validate-submission\.mjs --root pr --base "\$BASE_SHA" --head-ref "\$HEAD_REF" --same-repo "\$SAME_REPO"/);
  assert.match(y, /persist-credentials: false/);
  const expressions = [...y.matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1]);
  // head ref and same-repo flag reach the script only as quoted env variables (the editor PR rule), never inside a run: line
  const allowed = ['github.event.pull_request.number', 'github.event.pull_request.base.sha', 'github.event.pull_request.head.ref',
    'github.event.pull_request.head.repo.full_name == github.repository'];
  for (const e of expressions) assert.ok(allowed.includes(e), `expression not allowed: ${e}`);
  const runLines = y.split('\n').filter((l) => /^\s+run:/.test(l));
  for (const l of runLines) assert.doesNotMatch(l, /\$\{\{/, 'no expression inside run:');
});

test('pages.yml: push to main, build.mjs, official Pages actions, minimal permissions', () => {
  const y = strip(read('.github/workflows/pages.yml'));
  assert.match(y, /push:\n    branches: \[main\]/);
  assert.doesNotMatch(y, /pull_request/);
  assert.match(y, /run: node scripts\/build\.mjs/);
  for (const a of ['actions/checkout@v7', 'actions/setup-node@v7', 'actions/upload-pages-artifact@v5', 'actions/deploy-pages@v5']) assert.ok(y.includes(a), a);
  assert.match(y, /^permissions:\n  contents: read/m);
  assert.match(y, /pages: write\n      id-token: write/);
  assert.doesNotMatch(y, /secrets\./);
  assert.match(y, /path: dist/);
  assert.equal(fs.readdirSync(path.join(root, '.github', 'workflows')).filter((f) => /\.ya?ml$/.test(f)).sort().join(), 'pages.yml,pr-check.yml');
});

// ---- worker configuration --------------------------------------------------------------------

test('wrangler.toml: pinned config, SQLite Durable Object, no secrets', () => {
  const t = read('worker/wrangler.toml');
  assert.match(t, /^name = "wiki-submit"$/m);
  assert.match(t, /compatibility_flags = \["nodejs_compat"\]/);
  assert.match(t, /\[\[durable_objects\.bindings\]\]\r?\nname = "LIMITER"\r?\nclass_name = "Limiter"/);
  assert.match(t, /\[\[migrations\]\]\r?\ntag = "v1"\r?\nnew_sqlite_classes = \["Limiter"\]/);
  assert.match(t, /\[\[durable_objects\.bindings\]\]\r?\nname = "VOTES"\r?\nclass_name = "Votes"/);
  assert.match(t, /\[\[migrations\]\]\r?\ntag = "v2"\r?\nnew_sqlite_classes = \["Votes"\]/);
  assert.match(t, /^GITHUB_REPO = "Drcir02\/risova-game-dev-wikina"$/m);
  assert.match(t, /^ALLOWED_ORIGIN = "https:\/\/drcir02\.github\.io"$/m);
  const vars = t.split('[vars]')[1].split('\n').filter((l) => /^[A-Z_]+ =/.test(l)).map((l) => l.split(' =')[0]);
  assert.deepEqual(vars, ['GITHUB_REPO', 'ALLOWED_ORIGIN', 'GITHUB_APP_ID', 'GITHUB_INSTALLATION_ID', 'PAUSED', 'SITE_URL']);
  assert.ok(!vars.includes('GITHUB_APP_KEY') && !vars.includes('TURNSTILE_SECRET'));
  const pkg = json('worker/package.json');
  assert.equal(pkg.devDependencies.wrangler, '3.114.17', 'wrangler is pinned exactly');
});

test('no private key material anywhere in the files this task owns', () => {
  const dirs = ['worker', 'scripts', 'setup', '.github', 'submissions'];
  const skip = new Set(['node_modules', '.wrangler']);
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (skip.has(e.name) ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const dir of dirs) {
    if (!fs.existsSync(path.join(root, dir))) continue;
    for (const f of walk(path.join(root, dir))) {
      if (/\.(webp|jpg|png)$/.test(f) || f.endsWith('package-lock.json')) continue;
      assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/]{60}/, f);
    }
  }
  assert.ok(!fs.existsSync(path.join(root, 'worker', '.dev.vars')), 'no leftover .dev.vars');
});
