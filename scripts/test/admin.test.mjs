// Offline tests for the admin API (worker/src/admin.js). GitHub is the in-process fake from tools/e2e/fake-github.mjs
// (port 8743, never 8741/8126/8127/8790); the login counters run in the real Limiter class on an in-memory SQL stand-in.
// No network, no real credentials: the RSA key and every password and secret here are generated or made up for the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto, { generateKeyPairSync, pbkdf2Sync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import worker from '../../worker/src/index.js';
import { Limiter } from '../../worker/src/limiter.js';
import { derivePasswordHash, signToken, verifyToken, timingSafeEqualStr, PBKDF2_ITERATIONS } from '../../worker/src/adminCrypto.js';
import { validateProjects } from '../../worker/src/projectSchema.js';
import { sniffImage } from '../../worker/src/admin.js';
import { mkTmp, makeWebp, makeJpeg, makePng, GIF, SVG, makeMeta, writeSubmission, UUID_B } from './helpers.mjs';

if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const fakePath = path.join(repoRoot, 'tools', 'e2e', 'fake-github.mjs');
const haveFake = fs.existsSync(fakePath);
const PORT = 8743;
const ORIGIN = 'https://wiki.test';
const PASSWORD = 'correct-horse-battery-staple-42';
const SALT = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const TOKEN_SECRET = 'test-token-secret-0123456789abcdef0123456789abcdef';
const HASH = pbkdf2Sync(PASSWORD, Buffer.from(SALT, 'hex'), 100000, 32, 'sha256').toString('hex');

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

let fake = null;
if (haveFake) {
  const { startFakeGithub } = await import(pathToFileURL(fakePath).href);
  fake = await startFakeGithub({ port: PORT, appId: '12345', installationId: '678', repo: 'octo/wiki', publicKeyPem: publicKey });
}
const control = (body) => fetch(`${fake.url}/__control`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
const fakeState = () => fetch(`${fake.url}/__state`).then((r) => r.json());
const fakeTree = (branch = 'main') => fetch(`${fake.url}/__tree/${branch}`).then((r) => r.json());
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

// ---- fixtures --------------------------------------------------------------------------------------------------

const IMG_HERO = 'content/projects/demo/hero.webp';
const IMG_OLD = 'content/projects/demo/old.png';
const IMG_NEW = 'content/projects/demo/new.jpg';
const webp = makeWebp('VP8L', 64, 48);
const jpeg = makeJpeg(64, 48);
const png = makePng();

const baseProjects = () => ({
  projects: [{
    slug: 'demo', title: 'Demo', status: 'Done', tagline: 'A demo.', itch: 'https://example.itch.io/demo', hero: IMG_HERO,
    facts: [{ label: 'Team', value: '3' }], tools: ['Unity'], links: [{ label: 'Site', url: 'https://example.com/' }],
    sections: [{ id: 'game', title: 'The game', tools: ['C#'], blocks: [
      { type: 'text', text: 'Hello\n\nWorld' },
      { type: 'image', src: IMG_OLD, alt: 'old', caption: 'c' },
    ] }],
  }],
});

async function fresh(extra = {}) {
  await control({ op: 'reset' });
  const r = await control({
    op: 'seedFiles',
    files: {
      'content/projects.json': b64(`${JSON.stringify(baseProjects(), null, 2)}\n`),
      [IMG_HERO]: b64(webp), [IMG_OLD]: b64(png),
      'index.html': b64('<html></html>'), 'worker/src/index.js': b64('//'), '.github/workflows/ci.yml': b64('on: push'),
      ...extra,
    },
  });
  return r.commit;
}

/** Minimal stand-in for the SQLite API Durable Objects give the Limiter class (only the 4 statements it uses). */
function fakeSql() {
  const rows = new Map();
  return {
    rows,
    exec(sql, ...a) {
      if (/^CREATE TABLE/.test(sql)) return { toArray: () => [] };
      if (/^SELECT n, exp/.test(sql)) return { toArray: () => (rows.has(a[0]) ? [{ n: rows.get(a[0]).n, exp: rows.get(a[0]).exp }] : []) };
      if (/^INSERT INTO counters/.test(sql)) { rows.set(a[0], { n: a[1], exp: a[2] }); return { toArray: () => [] }; }
      if (/^DELETE FROM counters/.test(sql)) { for (const [k, v] of rows) if (v.exp <= a[0]) rows.delete(k); return { toArray: () => [] }; }
      throw new Error(`unexpected SQL ${sql}`);
    },
  };
}
function limiterBinding() {
  const sql = fakeSql();
  const obj = new Limiter({ storage: { sql } });
  return { sql, idFromName: (n) => n, get: () => ({ fetch: (_u, init) => obj.fetch(new Request('https://limiter.internal/', init)) }) };
}

const baseEnv = (over = {}) => ({
  GITHUB_APP_ID: '12345', GITHUB_INSTALLATION_ID: '678', GITHUB_APP_KEY: privateKey, GITHUB_REPO: 'octo/wiki',
  ALLOWED_ORIGIN: ORIGIN, GITHUB_API_URL: `http://127.0.0.1:${PORT}`, LIMITER: limiterBinding(),
  ADMIN_PASSWORD_HASH: HASH, ADMIN_PASSWORD_SALT: SALT, ADMIN_TOKEN_SECRET: TOKEN_SECRET, ...over,
});

/** One request through the Worker. body: object (JSON), Uint8Array (raw) or undefined. */
async function call(pathname, { method = 'GET', body, token, env = baseEnv(), headers = {}, origin = ORIGIN, type, contentLength = true } = {}) {
  let payload;
  const h = { ...headers };
  if (origin) h.origin = origin;
  if (token) h.authorization = `Bearer ${token}`;
  if (body instanceof Uint8Array) { payload = body; h['content-type'] = type || 'application/octet-stream'; }
  else if (body !== undefined) { payload = new TextEncoder().encode(JSON.stringify(body)); h['content-type'] = type || 'application/json'; }
  if (payload && contentLength && !h['content-length']) h['content-length'] = String(payload.length);
  const logs = [];
  const realError = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  try {
    const res = await worker.fetch(new Request(`https://worker.test${pathname}`, { method, headers: h, body: payload }), env, { waitUntil() {} });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { res, json, text, logs };
  } finally {
    console.error = realError;
  }
}
const mint = (env = baseEnv(), now = Date.now(), ttl) => signToken(env.ADMIN_TOKEN_SECRET, now, ttl).then((t) => t.token);
const ftest = (name, fn) => test(name, { skip: haveFake ? false : 'tools/e2e/fake-github.mjs not found' }, async (t) => { await fresh(); return fn(t); });

const mutate = (fn) => { const p = baseProjects(); fn(p); return p; };
const saveBody = (base, over = {}) => ({ baseCommit: base, projects: baseProjects(), files: [], remove: [], ...over });
const put = (token, body, extra = {}) => call('/admin/save', { method: 'PUT', token, body, ...extra });

// ---- crypto units -------------------------------------------------------------------------------------------------

test('adminCrypto: PBKDF2 matches node, token round trip, expiry and tampering', async () => {
  assert.equal(PBKDF2_ITERATIONS, 100000);
  assert.equal(await derivePasswordHash(PASSWORD, SALT), HASH);
  assert.equal(timingSafeEqualStr('abc', 'abc'), true);
  assert.equal(timingSafeEqualStr('abc', 'abd'), false);
  assert.equal(timingSafeEqualStr('abc', 'abcd'), false);

  const now = 1_800_000_000_000;
  const { token, expiresAt } = await signToken(TOKEN_SECRET, now);
  assert.equal(expiresAt, now + 2 * 3600 * 1000);
  assert.equal(await verifyToken(TOKEN_SECRET, token, now + 60_000), true);
  assert.equal(await verifyToken(TOKEN_SECRET, token, now + 2 * 3600 * 1000 - 1000), true);
  assert.equal(await verifyToken(TOKEN_SECRET, token, now + 2 * 3600 * 1000 + 1000), false, 'expired');
  assert.equal(await verifyToken('another-secret-another-secret-another', token, now), false, 'other secret');
  const [p, s] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ v: 1, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 999999 })).toString('base64url');
  assert.equal(await verifyToken(TOKEN_SECRET, `${forged}.${s}`, now), false, 'payload swapped, signature kept');
  assert.equal(await verifyToken(TOKEN_SECRET, `${p}.${s.slice(0, -2)}AA`, now), false, 'signature altered');
  assert.equal(await verifyToken(TOKEN_SECRET, `${p}.`, now), false);
  assert.equal(await verifyToken(TOKEN_SECRET, 'x'.repeat(500), now), false);
  assert.equal(await verifyToken(TOKEN_SECRET, undefined, now), false);
  const long = (await signToken(TOKEN_SECRET, now, 99999)).token;
  assert.equal(await verifyToken(TOKEN_SECRET, long, now), false, 'a token that outlives 2 hours is refused even when signed');
});

test('CPU: one PBKDF2 derivation (informational, printed)', async () => {
  const t0 = process.cpuUsage();
  const w0 = performance.now();
  await derivePasswordHash(PASSWORD, SALT);
  const cpu = process.cpuUsage(t0);
  console.log(`# PBKDF2 100000 iterations on this PC: ${((cpu.user + cpu.system) / 1000).toFixed(1)} ms CPU, ${(performance.now() - w0).toFixed(1)} ms wall`);
});

test('sniffImage: accepts the four formats, rejects SVG, HTML and junk', () => {
  assert.equal(sniffImage(webp), 'image/webp');
  assert.equal(sniffImage(jpeg), 'image/jpeg');
  assert.equal(sniffImage(png), 'image/png');
  assert.equal(sniffImage(GIF), 'image/gif');
  assert.equal(sniffImage(SVG), null);
  assert.equal(sniffImage(new TextEncoder().encode('<!doctype html><script>alert(1)</script>')), null);
  assert.equal(sniffImage(new Uint8Array(0)), null);
  assert.equal(sniffImage(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])), null, 'RIFF WAVE is not WebP');
});

// ---- login --------------------------------------------------------------------------------------------------------

test('login: right password gives a 2 hour token, wrong password gives a plain 401', async () => {
  const env = baseEnv();
  const ok = await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env });
  assert.equal(ok.res.status, 200, ok.text);
  assert.equal(ok.json.ok, true);
  assert.equal(await verifyToken(TOKEN_SECRET, ok.json.token), true);
  assert.ok(Math.abs(ok.json.expiresAt - (Date.now() + 7200_000)) < 5000);
  assert.equal(ok.res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(ok.res.headers.get('cache-control'), 'no-store');

  const bad = await call('/admin/login', { method: 'POST', body: { password: 'wrong' }, env });
  assert.equal(bad.res.status, 401);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.code, 'unauthorized');
  assert.ok(!bad.text.includes(HASH) && !bad.text.includes(SALT));

  for (const body of [{}, { password: 5 }, { password: '' }, { password: 'x'.repeat(201) }, []]) {
    const r = await call('/admin/login', { method: 'POST', body, env });
    assert.equal(r.res.status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env, type: 'text/plain' })).res.status, 400);
  assert.equal((await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env, contentLength: false })).res.status, 400);
  assert.equal((await call('/admin/login', { method: 'POST', body: { password: 'a'.repeat(3000) }, env })).res.status, 413);
});

test('login: lockout after 5 failures per visitor, other visitors unaffected, success does not count, no raw IP stored', async () => {
  const env = baseEnv();
  const ip = (n) => ({ 'cf-connecting-ip': `203.0.113.${n}` });
  for (let i = 0; i < 5; i++) {
    const r = await call('/admin/login', { method: 'POST', body: { password: `nope${i}` }, env, headers: ip(9) });
    assert.equal(r.res.status, 401, `attempt ${i + 1}`);
  }
  const locked = await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env, headers: ip(9) });
  assert.equal(locked.res.status, 429, 'even the right password is refused while locked');
  assert.equal(locked.json.code, 'rate_limited');
  const ra = Number(locked.res.headers.get('retry-after'));
  assert.ok(ra > 0 && ra <= 900, `Retry-After ${ra}`);
  assert.match(locked.res.headers.get('access-control-expose-headers'), /Retry-After/);
  const other = await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env, headers: ip(10) });
  assert.equal(other.res.status, 200, 'a different visitor can still sign in');
  assert.ok(env.LIMITER.sql.rows.size >= 2);
  for (const k of env.LIMITER.sql.rows.keys()) assert.ok(!k.includes('203.0.113'), `raw IP in key ${k}`);

  // 4 failures, then the right password (still allowed, and it does not use up a slot), then the 5th failure, then the lock.
  const env2 = baseEnv();
  for (let i = 0; i < 4; i++) await call('/admin/login', { method: 'POST', body: { password: 'x' }, env: env2, headers: ip(1) });
  assert.equal((await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env: env2, headers: ip(1) })).res.status, 200);
  assert.equal((await call('/admin/login', { method: 'POST', body: { password: 'x' }, env: env2, headers: ip(1) })).res.status, 401);
  assert.equal((await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env: env2, headers: ip(1) })).res.status, 429);
});

test('login: global limit across visitors, and a missing Durable Object fails closed', async () => {
  const env = baseEnv({ ADMIN_LOGIN_GLOBAL_PER_15MIN: '3' });
  for (let i = 0; i < 3; i++) assert.equal((await call('/admin/login', { method: 'POST', body: { password: 'x' }, env, headers: { 'cf-connecting-ip': `198.51.100.${i}` } })).res.status, 401);
  const r = await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env, headers: { 'cf-connecting-ip': '198.51.100.99' } });
  assert.equal(r.res.status, 429);

  const noLimiter = await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env: baseEnv({ LIMITER: undefined }) });
  assert.equal(noLimiter.res.status, 503);
  assert.equal(noLimiter.json.code, 'closed');
});

// ---- auth on the other routes ---------------------------------------------------------------------------------------

ftest('auth: missing, expired, tampered and foreign tokens all get the same 401', async () => {
  const env = baseEnv();
  const good = await mint(env);
  const [p, s] = good.split('.');
  const tokens = [
    undefined, 'garbage', `${p}.${s.slice(0, -2)}AA`, await mint(env, Date.now() - 3 * 3600_000), await mint(baseEnv({ ADMIN_TOKEN_SECRET: 'z'.repeat(40) })),
    await mint(env, Date.now(), 99999),
  ];
  const bodies = new Set();
  for (const token of tokens) {
    for (const [pth, init] of [['/admin/state', {}], ['/admin/blob', { method: 'POST', body: webp, type: 'image/webp' }], ['/admin/save', { method: 'PUT', body: saveBody('0'.repeat(40)) }]]) {
      const r = await call(pth, { ...init, token, env });
      assert.equal(r.res.status, 401, `${pth} ${String(token).slice(0, 12)}`);
      assert.equal(r.json.code, 'unauthorized');
      bodies.add(r.text);
    }
  }
  assert.equal(bodies.size, 1, 'the answer never says which part failed');
  const noBearer = await call('/admin/state', { env, headers: { authorization: `Basic ${good}` } });
  assert.equal(noBearer.res.status, 401);
  assert.equal((await fakeState()).requests.length, 0, 'GitHub was never called without a valid token');
  assert.equal((await call('/admin/state', { env, token: good })).res.status, 200);
});

// ---- state ----------------------------------------------------------------------------------------------------------

ftest('state: head commit, parsed projects.json, and only content/projects files', async () => {
  const head = (await fakeState()).refs['heads/main'];
  const r = await call('/admin/state', { token: await mint() });
  assert.equal(r.res.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.commit, head);
  assert.deepEqual(r.json.projects, baseProjects());
  assert.deepEqual(r.json.files, [
    { path: IMG_HERO, size: webp.length },
    { path: IMG_OLD, size: png.length },
  ]);
  const st = await fakeState();
  assert.ok(st.requests.length <= 6, `${st.requests.length} GitHub calls`);
  assert.deepEqual(st.violations, []);
});

// ---- blob -----------------------------------------------------------------------------------------------------------

ftest('blob: the four image types are stored once each; SVG, HTML, mismatches and oversize are refused', async () => {
  const token = await mint();
  for (const [bytes, type] of [[webp, 'image/webp'], [jpeg, 'image/jpeg'], [png, 'image/png'], [GIF, 'image/gif']]) {
    const r = await call('/admin/blob', { method: 'POST', token, body: bytes, type });
    assert.equal(r.res.status, 200, `${type}: ${r.text}`);
    assert.match(r.json.sha, /^[0-9a-f]{40}$/);
    assert.equal(r.json.size, bytes.length);
  }
  const html = new TextEncoder().encode('<html><script>alert(1)</script></html>');
  const refused = [
    [SVG, 'image/svg+xml'], [SVG, 'image/webp'], [html, 'text/html'], [html, 'image/png'], [jpeg, 'image/webp'], [webp, 'image/png'],
    [png, 'application/octet-stream'], [new Uint8Array(0), 'image/png'],
  ];
  for (const [bytes, type] of refused) {
    const r = await call('/admin/blob', { method: 'POST', token, body: bytes, type });
    assert.ok([400, 415].includes(r.res.status), `${type} ${bytes.length}: ${r.res.status}`);
    assert.equal(r.json.ok, false);
  }
  assert.equal((await call('/admin/blob', { method: 'POST', token, body: webp, type: 'image/webp', contentLength: false })).res.status, 400);
  const big = new Uint8Array(8 * 1024 * 1024 + 1);
  big.set(webp);
  const tooBig = await call('/admin/blob', { method: 'POST', token, body: big, type: 'image/webp' });
  assert.equal(tooBig.res.status, 413);
  const lie = await call('/admin/blob', { method: 'POST', token, body: webp, type: 'image/webp', headers: { 'content-length': String(9 * 1024 * 1024) } });
  assert.equal(lie.res.status, 413, 'a declared size over the cap is refused without reading');
  const exact = new Uint8Array(8 * 1024 * 1024);
  exact.set(webp);
  const atCap = await call('/admin/blob', { method: 'POST', token, body: exact, type: 'image/webp' });
  assert.equal(atCap.res.status, 200, atCap.text);
  const st = await fakeState();
  assert.equal(st.requests.filter((q) => q.method === 'POST' && q.path.endsWith('/git/blobs')).length, 5, 'only valid images reached GitHub');
  assert.deepEqual(st.violations, []);
});

// ---- save -----------------------------------------------------------------------------------------------------------

ftest('save: one commit on main with exactly the expected tree, message and author', async () => {
  const token = await mint();
  const before = await fakeState();
  const base = before.refs['heads/main'];
  const up = await call('/admin/blob', { method: 'POST', token, body: jpeg, type: 'image/jpeg' });
  const projects = mutate((p) => {
    p.projects[0].title = 'Demo renamed';
    p.projects[0].sections[0].blocks = [
      { type: 'text', text: 'New text' },
      { type: 'image', src: IMG_NEW, thumb: IMG_HERO, alt: 'new', caption: 'fresh' },
      { type: 'timeline', items: [{ label: '2025', text: 'Started' }] },
      { type: 'callout', title: 'Note', text: 'Careful' },
    ];
  });
  const r = await put(token, { baseCommit: base, projects, files: [{ path: IMG_NEW, blob: up.json.sha }], remove: [IMG_OLD], summary: 'rename @everyone #12' });
  assert.equal(r.res.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.match(r.json.commit, /^[0-9a-f]{40}$/);
  assert.equal(r.json.mode, 'direct');
  assert.equal(r.json.url, `https://github.com/octo/wiki/commit/${r.json.commit}`);

  const st = await fakeState();
  assert.equal(st.refs['heads/main'], r.json.commit);
  assert.equal(st.commits.length, before.commits.length + 1, 'exactly one new commit');
  const c = st.commits.find((x) => x.sha === r.json.commit);
  assert.deepEqual(c.parents, [base]);
  assert.match(c.message, /^Site editor: /);
  assert.ok(!c.message.includes('@') && !/#\d/.test(c.message), 'no mentions or issue links in the message');
  assert.equal(c.author.name, 'Site editor');
  const after = await fakeTree();
  assert.equal(Buffer.from(after['content/projects.json'].b64, 'base64').toString(), `${JSON.stringify(projects, null, 2)}\n`);
  assert.equal(after[IMG_NEW].b64, b64(jpeg));
  assert.equal(after[IMG_OLD], undefined, 'removed file is gone');
  assert.deepEqual(Object.keys(after).sort(), ['.github/workflows/ci.yml', 'README.md', IMG_NEW, IMG_HERO, 'content/projects.json', 'index.html', 'worker/src/index.js'].sort());
  assert.ok(st.requests.length < 20, `${st.requests.length} GitHub calls`);
  assert.deepEqual(st.violations, []);
});

ftest('save: stale baseCommit is a 409 conflict and main is not touched; a lost race on the ref is a 409 too', async () => {
  const token = await mint();
  const old = (await fakeState()).refs['heads/main'];
  const newer = (await control({ op: 'seedFiles', files: { 'other.txt': b64('x') } })).commit;
  const r = await put(token, saveBody(old));
  assert.equal(r.res.status, 409);
  assert.equal(r.json.code, 'conflict');
  const st = await fakeState();
  assert.equal(st.refs['heads/main'], newer);
  assert.equal(st.requests.filter((q) => q.method === 'POST' && /git\/(trees|commits)/.test(q.path)).length, 0, 'nothing was built');

  await control({ op: 'inject', method: 'PATCH', path: '/git/refs/heads/main', status: 422, body: { message: 'Update is not a fast forward' } });
  const race = await put(token, saveBody(newer));
  assert.equal(race.res.status, 409, race.text);
  assert.equal(race.json.code, 'conflict');

});

ftest('save: the same base twice is a conflict the second time (main moved)', async () => {
  const token = await mint();
  const base = (await fakeState()).refs['heads/main'];
  const r = await put(token, saveBody(base));
  assert.equal(r.res.status, 200, r.text);
  const again = await put(token, saveBody(base));
  assert.equal(again.res.status, 409);
});

ftest('save: only content/projects.json and content/projects/<slug>/<image> can ever be written or removed', async () => {
  const token = await mint();
  const base = (await fakeState()).refs['heads/main'];
  const blob = (await call('/admin/blob', { method: 'POST', token, body: webp, type: 'image/webp' })).json.sha;
  const requestsBefore = (await fakeState()).requests.length;
  const bad = [
    '../x.webp', 'content/projects/demo/../../../index.html', 'content/projects/demo/..%2f..%2findex.html', '.github/workflows/x.yml',
    'worker/src/index.js', 'index.html', 'content/projects.json', 'content/projects/demo/a.svg', 'content/projects/demo/a.html',
    'content/projects/demo/sub/a.webp', 'content/projects/DEMO/a.webp', 'content/projects/demo/A.webp', 'content/projects/demo/a.webp\n',
    '/content/projects/demo/a.webp', 'content/projects//a.webp', 'content/projects/demo/.webp', 'content/projects/demo/a..b.webp',
    `content/projects/${'a'.repeat(41)}/a.webp`, `content/projects/demo/${'a'.repeat(81)}.webp`, 'content/projects/demo/a.WEBP', 'content/articles/x.webp', '', 5, null, {},
  ];
  for (const p of bad) {
    const asFile = await put(token, saveBody(base, { files: [{ path: p, blob }] }));
    assert.equal(asFile.res.status, 400, `files: ${JSON.stringify(p)} -> ${asFile.text}`);
    assert.equal(asFile.json.code, 'invalid');
    const asRemove = await put(token, saveBody(base, { remove: [p] }));
    assert.equal(asRemove.res.status, 400, `remove: ${JSON.stringify(p)} -> ${asRemove.text}`);
  }
  const shapes = [
    { files: 'x' }, { remove: 'x' }, { files: [{ path: 'content/projects/demo/a.webp' }] }, { files: [{ path: 'content/projects/demo/a.webp', blob: 'xyz' }] },
    { files: [{ path: 'content/projects/demo/a.webp', blob, mode: '120000' }] }, { files: [{ path: 'content/projects/demo/a.webp', blob }, { path: 'content/projects/demo/a.webp', blob }] },
    { files: [{ path: IMG_OLD, blob }], remove: [IMG_OLD] }, { extra: 1 }, { baseCommit: 'main' },
  ];
  for (const over of shapes) assert.equal((await put(token, saveBody(base, over))).res.status, 400, JSON.stringify(over));
  const many = Array.from({ length: 61 }, (_, i) => ({ path: `content/projects/demo/n${i}.webp`, blob }));
  assert.equal((await put(token, saveBody(base, { files: many }))).res.status, 400, '61 files');
  assert.equal((await put(token, saveBody(base, { remove: many.map((m) => m.path) }))).res.status, 400, '61 removals');
  assert.equal((await fakeState()).requests.slice(requestsBefore).filter((q) => q.method !== 'GET').length, 0, 'nothing was written for any rejected save');

  const sixty = many.slice(0, 60);
  const okSixty = await put(token, saveBody(base, { files: sixty }));
  assert.equal(okSixty.res.status, 200, `60 files is the maximum and works: ${okSixty.text}`);
  const st = await fakeState();
  assert.deepEqual(st.violations, []);

  // image fields in the document pointing outside the allowlist
  const head = st.refs['heads/main'];
  const r = await put(token, saveBody(head, { projects: mutate((p) => { p.projects[0].hero = 'index.html'; }) }));
  assert.equal(r.res.status, 400);
  assert.match(r.json.message, /projects\[0\]\.hero/);
});

ftest('save: schema errors name the exact path and never reach GitHub for writing', async () => {
  const token = await mint();
  const base = (await fakeState()).refs['heads/main'];
  const blocks = (p) => p.projects[0].sections[0].blocks;
  const cases = [
    ['unknown block type', (p) => blocks(p).push({ type: 'script', text: 'x' }), /projects\[0\]\.sections\[0\]\.blocks\[2\]\.type: unknown block type "script"/],
    ['missing block type', (p) => blocks(p).push({ text: 'x' }), /blocks\[2\]\.type: unknown block type \(missing\)/],
    ['block not an object', (p) => blocks(p).push('text'), /blocks\[2\]: must be an object/],
    ['extra block field', (p) => { blocks(p)[0].html = '<b>'; }, /blocks\[0\]\.html: unknown field/],
    ['extra project field', (p) => { p.projects[0].secret = 1; }, /projects\[0\]\.secret: unknown field/],
    ['http url', (p) => blocks(p).push({ type: 'link', label: 'l', url: 'http://example.com' }), /blocks\[2\]\.url/],
    ['javascript url', (p) => { p.projects[0].itch = 'javascript:alert(1)'; }, /projects\[0\]\.itch/],
    ['credentials in url', (p) => { p.projects[0].links[0].url = 'https://user:pw@example.com/'; }, /links\[0\]\.url: must not contain a username/],
    ['text too long', (p) => { blocks(p)[0].text = 'x'.repeat(6001); }, /blocks\[0\]\.text: must be at most 6000/],
    ['heading too long', (p) => blocks(p).push({ type: 'heading', text: 'h'.repeat(151) }), /blocks\[2\]\.text/],
    ['title empty', (p) => { p.projects[0].title = ''; }, /projects\[0\]\.title: must not be empty/],
    ['title too long', (p) => { p.projects[0].title = 't'.repeat(101); }, /projects\[0\]\.title/],
    ['tagline too long', (p) => { p.projects[0].tagline = 't'.repeat(401); }, /\.tagline/],
    ['bad slug', (p) => { p.projects[0].slug = 'Bad Slug'; }, /projects\[0\]\.slug/],
    ['duplicate slug', (p) => p.projects.push({ ...p.projects[0], sections: [] }), /projects\[1\]\.slug: is used by another/],
    ['bad section id', (p) => { p.projects[0].sections[0].id = 'A_B'; }, /sections\[0\]\.id/],
    ['21 sections', (p) => { p.projects[0].sections = Array.from({ length: 21 }, (_, i) => ({ id: `s${i}`, title: 't', blocks: [] })); }, /sections: can have at most 20/],
    ['61 blocks', (p) => { p.projects[0].sections[0].blocks = Array.from({ length: 61 }, () => ({ type: 'text', text: 'x' })); }, /blocks: can have at most 60/],
    ['31 list items', (p) => blocks(p).push({ type: 'list', items: Array.from({ length: 31 }, () => 'x') }), /blocks\[2\]\.items: can have at most 30/],
    ['list item too long', (p) => blocks(p).push({ type: 'list', items: ['x'.repeat(401)] }), /blocks\[2\]\.items\[0\]/],
    ['13 gallery images', (p) => blocks(p).push({ type: 'gallery', images: Array.from({ length: 13 }, () => ({ src: IMG_HERO, alt: '' })) }), /blocks\[2\]\.images: can have at most 12/],
    ['gallery image alt', (p) => blocks(p).push({ type: 'gallery', images: [{ src: IMG_HERO, alt: 'a'.repeat(251) }] }), /blocks\[2\]\.images\[0\]\.alt/],
    ['13 timeline items', (p) => blocks(p).push({ type: 'timeline', items: Array.from({ length: 13 }, () => ({ label: 'l', text: 't' })) }), /blocks\[2\]\.items/],
    ['timeline label', (p) => blocks(p).push({ type: 'timeline', items: [{ label: 'l'.repeat(41), text: 't' }] }), /items\[0\]\.label/],
    ['callout too long', (p) => blocks(p).push({ type: 'callout', text: 'c'.repeat(801) }), /blocks\[2\]\.text/],
    ['video id', (p) => blocks(p).push({ type: 'video', provider: 'youtube', id: 'short', title: 'v' }), /blocks\[2\]\.id/],
    ['video provider', (p) => blocks(p).push({ type: 'video', provider: 'vimeo', id: 'abcdefghijk', title: 'v' }), /blocks\[2\]\.provider/],
    ['image alt too long', (p) => { blocks(p)[1].alt = 'a'.repeat(251); }, /blocks\[1\]\.alt/],
    ['caption too long', (p) => { blocks(p)[1].caption = 'a'.repeat(301); }, /blocks\[1\]\.caption/],
    ['image not an image path', (p) => { blocks(p)[1].src = 'assets/js/projects.js'; }, /blocks\[1\]\.src/],
    ['image does not exist', (p) => { blocks(p)[1].src = 'content/projects/demo/missing.webp'; }, /blocks\[1\]\.src: content\/projects\/demo\/missing\.webp does not exist/],
    ['thumb does not exist', (p) => { blocks(p)[1].thumb = 'content/projects/demo/missing.webp'; }, /blocks\[1\]\.thumb/],
    ['poster does not exist', (p) => blocks(p).push({ type: 'video', provider: 'youtube', id: 'abcdefghijk', title: 'v', poster: 'content/projects/demo/nope.webp' }), /blocks\[2\]\.poster/],
    ['hero does not exist', (p) => { p.projects[0].hero = 'content/projects/demo/nope.webp'; }, /projects\[0\]\.hero/],
    ['9 facts', (p) => { p.projects[0].facts = Array.from({ length: 9 }, () => ({ label: 'l', value: 'v' })); }, /facts: can have at most 8/],
    ['13 tools', (p) => { p.projects[0].tools = Array.from({ length: 13 }, () => 't'); }, /projects\[0\]\.tools/],
    ['9 section tools', (p) => { p.projects[0].sections[0].tools = Array.from({ length: 9 }, () => 't'); }, /sections\[0\]\.tools/],
    ['9 links', (p) => { p.projects[0].links = Array.from({ length: 9 }, () => ({ label: 'l', url: 'https://example.com' })); }, /projects\[0\]\.links/],
    ['control character', (p) => { p.projects[0].title = 'a\u0000b'; }, /projects\[0\]\.title: contains control/],
  ];
  const requestsBefore = (await fakeState()).requests.length;
  for (const [name, fn, pattern] of cases) {
    const r = await put(token, saveBody(base, { projects: mutate(fn) }));
    assert.equal(r.res.status, 400, `${name}: ${r.text}`);
    assert.equal(r.json.code, 'invalid', name);
    assert.match(r.json.message, pattern, name);
  }
  const wrongTop = [[], null, 'x', { projects: {} }, { projects: [], extra: 1 }, { notProjects: [] }];
  for (const projects of wrongTop) assert.equal((await put(token, saveBody(base, { projects }))).res.status, 400, JSON.stringify(projects));
  // An image in `remove` that a block still uses.
  const stillUsed = await put(token, saveBody(base, { remove: [IMG_OLD] }));
  assert.equal(stillUsed.res.status, 400);
  assert.match(stillUsed.json.message, /blocks\[1\]\.src/);
  const st = await fakeState();
  assert.equal(st.requests.slice(requestsBefore).filter((q) => q.method !== 'GET' && !/access_tokens/.test(q.path)).length, 0, 'no write calls');

  // Size caps.
  const huge = mutate((p) => {
    p.projects[0].sections = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, title: 't', blocks: Array.from({ length: 60 }, () => ({ type: 'text', text: 'y'.repeat(1000) })) }));
  });
  const tooBig = await put(token, saveBody(base, { projects: huge }));
  assert.equal(tooBig.res.status, 413, tooBig.text.slice(0, 200));
  assert.equal((await put(token, saveBody(base), { headers: { 'content-length': String(1024 * 1024 + 1) } })).res.status, 413);
  assert.equal((await call('/admin/save', { method: 'PUT', token, body: saveBody(base), contentLength: false })).res.status, 400);
  assert.equal((await call('/admin/save', { method: 'PUT', token, body: new TextEncoder().encode('{nope'), type: 'application/json' })).res.status, 400);
});

test('schema: the real content/projects.json passes, and every image it names exists on disk', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(repoRoot, 'content', 'projects.json'), 'utf8'));
  const r = validateProjects(doc);
  assert.deepEqual(r.errors, []);
  assert.ok(r.images.length > 10);
  for (const im of r.images) assert.ok(fs.existsSync(path.join(repoRoot, im.path)), `${im.at} -> ${im.path}`);
});

// ---- PAUSED, missing secrets, CORS ------------------------------------------------------------------------------------

ftest('PAUSED blocks blob and save but not sign-in or reading', async () => {
  const env = baseEnv({ PAUSED: '1' });
  const token = await mint(env);
  const base = (await fakeState()).refs['heads/main'];
  for (const r of [
    await call('/admin/blob', { method: 'POST', token, env, body: webp, type: 'image/webp' }),
    await put(token, saveBody(base), { env }),
  ]) {
    assert.equal(r.res.status, 503);
    assert.equal(r.json.code, 'closed');
  }
  assert.equal((await fakeState()).requests.length, 0);
  assert.equal((await call('/admin/state', { token, env })).res.status, 200);
  assert.equal((await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env })).res.status, 200);
});

test('missing or malformed secrets close every admin route with 503 closed', async () => {
  const token = await mint();
  const variants = [
    { ADMIN_PASSWORD_HASH: undefined }, { ADMIN_PASSWORD_SALT: undefined }, { ADMIN_TOKEN_SECRET: undefined },
    { ADMIN_PASSWORD_HASH: '' }, { ADMIN_PASSWORD_HASH: 'abc' }, { ADMIN_PASSWORD_SALT: 'zz' }, { ADMIN_TOKEN_SECRET: 'short' },
  ];
  for (const over of variants) {
    const env = baseEnv(over);
    for (const [pth, init] of [
      ['/admin/login', { method: 'POST', body: { password: PASSWORD } }], ['/admin/state', {}],
      ['/admin/blob', { method: 'POST', body: webp, type: 'image/webp' }], ['/admin/save', { method: 'PUT', body: saveBody('0'.repeat(40)) }],
    ]) {
      const r = await call(pth, { ...init, token, env });
      assert.equal(r.res.status, 503, `${JSON.stringify(Object.keys(over))} ${pth}`);
      assert.equal(r.json.code, 'closed');
      assert.equal(r.res.headers.get('access-control-allow-origin'), ORIGIN);
    }
  }
});

test('CORS: exact origin only, preflight allows Authorization and PUT, Retry-After exposed', async () => {
  const env = baseEnv();
  const pre = await worker.fetch(new Request('https://worker.test/admin/save', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'authorization, content-type' } }), env, {});
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(pre.headers.get('vary'), 'Origin');
  for (const m of ['GET', 'POST', 'PUT', 'OPTIONS']) assert.match(pre.headers.get('access-control-allow-methods'), new RegExp(m));
  assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);
  assert.match(pre.headers.get('access-control-allow-headers'), /Content-Type/);
  assert.match(pre.headers.get('access-control-expose-headers'), /Retry-After/);
  const bad = await worker.fetch(new Request('https://worker.test/admin/save', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), env, {});
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get('access-control-allow-origin'), null);

  for (const origin of ['https://evil.example', 'https://wiki.test.evil.example', 'http://wiki.test', null]) {
    const r = await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env, origin });
    assert.equal(r.res.status, 403, String(origin));
    assert.equal(r.res.headers.get('access-control-allow-origin'), null);
  }
  const wild = await call('/admin/login', { method: 'POST', body: { password: PASSWORD }, env: baseEnv({ ALLOWED_ORIGIN: '*' }) });
  assert.equal(wild.res.status, 403, 'a wildcard is never honoured');
  assert.equal((await call('/admin/login', { method: 'GET', env })).res.status, 405);
  assert.equal((await call('/admin/nothing', { env })).res.status, 404);
  assert.equal((await call('/admin/save', { method: 'POST', env, token: await mint(env), body: {} })).res.status, 405);
  const health = await worker.fetch(new Request('https://worker.test/'), env, {});
  assert.equal(health.status, 200, 'the older public routes still answer');
});

// ---- the helper script ------------------------------------------------------------------------------------------------

test('set-admin-password.mjs: writes the passphrase and three secrets to files, prints nothing secret, same PBKDF2 as the Worker', async () => {
  const dir = mkTmp('adminpw');
  const script = path.join(repoRoot, 'worker', 'tools', 'set-admin-password.mjs');
  const out = path.join(dir, 'pass.txt');
  const sec = path.join(dir, 'secrets.txt');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: dir });
  const r = run('--out', out, '--secrets-out', sec);
  assert.equal(r.status, 0, r.stderr);
  const pass = fs.readFileSync(out, 'utf8').trim();
  assert.match(pass, /^[a-z]+(-[a-z]+){3}-\d\d$/);
  const lines = fs.readFileSync(sec, 'utf8').trim().split('\n');
  assert.deepEqual(lines.map((l) => l.split('=')[0]), ['ADMIN_PASSWORD_HASH', 'ADMIN_PASSWORD_SALT', 'ADMIN_TOKEN_SECRET']);
  const v = Object.fromEntries(lines.map((l) => l.split('=')));
  assert.ok(!r.stdout.includes(pass) && !r.stderr.includes(pass));
  for (const val of Object.values(v)) assert.ok(!r.stdout.includes(val));
  assert.equal(pbkdf2Sync(pass, Buffer.from(v.ADMIN_PASSWORD_SALT, 'hex'), 100000, 32, 'sha256').toString('hex'), v.ADMIN_PASSWORD_HASH);
  const env = baseEnv({ ADMIN_PASSWORD_HASH: v.ADMIN_PASSWORD_HASH, ADMIN_PASSWORD_SALT: v.ADMIN_PASSWORD_SALT, ADMIN_TOKEN_SECRET: v.ADMIN_TOKEN_SECRET });
  assert.equal((await call('/admin/login', { method: 'POST', body: { password: pass }, env })).res.status, 200, 'the Worker accepts that passphrase');

  const given = run('--out', out, '--secrets-out', sec, '--password', 'my own long phrase 99');
  assert.equal(given.status, 0, given.stderr);
  assert.equal(fs.readFileSync(out, 'utf8').trim(), 'my own long phrase 99');
  assert.ok(!given.stdout.includes('my own long phrase'));
  assert.notEqual(run('--out', out).status, 0, 'both files are required');
  assert.notEqual(run('--out', out, '--secrets-out', out).status, 0);
  assert.notEqual(run('--out', out, '--secrets-out', sec, '--password', 'short').status, 0);
});


// ---- branch protection on main: the save becomes a pull request -----------------------------------------------------

for (const status of [422, 403]) {
  ftest(`save: main protected (${status}) -> branch editor/<time>-<hex> + pull request, main untouched`, async () => {
    const token = await mint();
    const base = (await fakeState()).refs['heads/main'];
    await control({ op: 'protect', status });
    const projects = mutate((p) => { p.projects[0].title = 'Demo 2'; p.projects[0].sections[0].blocks[1].src = IMG_NEW; });
    const bl = await call('/admin/blob', { method: 'POST', token, body: new Uint8Array(jpeg), type: 'image/jpeg' });
    const r = await put(token, saveBody(base, { projects, files: [{ path: IMG_NEW, blob: bl.json.sha }], remove: [IMG_OLD], summary: 'Demo @ever #12' }));
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.mode, 'pr');
    assert.equal(r.json.pr, 1);
    assert.equal(r.json.url, `${fake.url}/octo/wiki/pull/1`);
    assert.match(r.json.commit, /^[0-9a-f]{40}$/);
    assert.ok(!r.text.includes('pull request'), "GitHub's own text stays in the log");

    const st = await fakeState();
    assert.equal(st.refs['heads/main'], base, 'main did not move');
    const branches = Object.keys(st.refs).filter((k) => k.startsWith('heads/editor/'));
    assert.equal(branches.length, 1);
    assert.match(branches[0], /^heads\/editor\/\d{8}T\d{6}Z-[0-9a-f]{4}$/);
    assert.equal(st.refs[branches[0]], r.json.commit);
    const c = st.commits.find((x) => x.sha === r.json.commit);
    assert.deepEqual(c.parents, [base]);
    assert.ok(!c.message.includes('@') && !/#\d/.test(c.message));
    assert.equal(st.pulls.length, 1);
    const pr = st.pulls[0];
    assert.equal(pr.state, 'open');
    assert.equal(pr.headRef, branches[0].slice('heads/'.length));
    assert.equal(pr.base.ref, 'main');
    assert.match(pr.title, /^Site editor: Demo /);
    assert.ok(!pr.title.includes('@') && !/#\d/.test(pr.title));
    assert.match(pr.body, /`demo`/);
    assert.match(pr.body, /1 added, 1 removed/);
    assert.match(pr.body, /Squash and merge/);
    const tree = await fakeTree(pr.headRef);
    assert.equal(tree[IMG_NEW].b64, b64(jpeg));
    assert.equal(tree[IMG_OLD], undefined);
    assert.equal(st.requests.filter((q) => q.method === 'DELETE').length, 0, 'no branch is ever deleted');
    assert.deepEqual(st.violations, []);
  });
}

ftest('save: a stale baseCommit is still a 409 when main is protected, and nothing is created', async () => {
  const token = await mint();
  const old = (await fakeState()).refs['heads/main'];
  await control({ op: 'seedFiles', files: { 'other.txt': b64('x') } });
  await control({ op: 'protect' });
  const r = await put(token, saveBody(old));
  assert.equal(r.res.status, 409);
  const st = await fakeState();
  assert.equal(st.pulls.length, 0);
  assert.equal(Object.keys(st.refs).filter((k) => k.includes('editor/')).length, 0);
});

ftest('save: a non-fast-forward 422 stays a 409 (not a pull request)', async () => {
  const token = await mint();
  const base = (await fakeState()).refs['heads/main'];
  await control({ op: 'protect', status: 422, message: 'Update is not a fast forward' });
  const r = await put(token, saveBody(base));
  assert.equal(r.res.status, 409, r.text);
  assert.equal((await fakeState()).pulls.length, 0);
});

ftest('save: at most 10 pull requests per hour, then 429; a failed PR gives its slot back; direct saves are not counted', async () => {
  const env = baseEnv();
  const token = await mint(env);
  await control({ op: 'protect' });
  for (let i = 0; i < 10; i++) {
    const base = (await fakeState()).refs['heads/main'];
    const r = await put(token, saveBody(base, { projects: mutate((p) => { p.projects[0].title = `T${i}`; }) }), { env });
    assert.equal(r.json.mode, 'pr', r.text);
  }
  const base = (await fakeState()).refs['heads/main'];
  const eleventh = await put(token, saveBody(base), { env });
  assert.equal(eleventh.res.status, 429, eleventh.text);
  assert.equal(eleventh.json.code, 'rate_limited');
  assert.equal((await fakeState()).pulls.length, 10);

  // a different limiter: GitHub fails to open the PR -> the slot is released
  const env2 = baseEnv();
  const token2 = await mint(env2);
  for (let i = 0; i < 3; i++) {
    await control({ op: 'inject', method: 'POST', path: '/pulls', status: 422, body: { message: 'boom' } });
    const bad = await put(token2, saveBody(base), { env: env2 });
    assert.ok(bad.res.status >= 400 && bad.res.status !== 429, bad.text);
  }
  await control({ op: 'clearInjections' });
  const ok = await put(token2, saveBody(base, { projects: mutate((p) => { p.projects[0].title = 'after'; }) }), { env: env2 });
  assert.equal(ok.json.mode, 'pr', ok.text);
  assert.ok([...env2.LIMITER.sql.rows.keys()].some((k) => k.startsWith('ap:')));
  assert.equal([...env2.LIMITER.sql.rows.entries()].find(([k]) => k.startsWith('ap:'))[1].n, 1);
});

// ---- review of submissions and article management -------------------------------------------------------------------------

/** The files of one valid submission as { path: base64 } plus its id/doc, built with the real fixture writer. */
function submissionFixture(over = {}) {
  const root = mkTmp('adminsub');
  const { id, doc, dir } = writeSubmission(root, { meta: makeMeta(over) });
  const files = {};
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name), `${rel}/${e.name}`);
      else files[`${rel}/${e.name}`] = b64(fs.readFileSync(path.join(d, e.name)));
    }
  };
  walk(dir, `submissions/${id}`);
  return { id, doc, files };
}
const seedSub = async (fx, extra = {}) => control({ op: 'seedPr', branch: `submission/${fx.id}`, files: fx.files, title: `Article: ${fx.doc.title}`, body: 'New wiki article submission.', ...extra });
const getJson = (pth, token, env) => call(pth, { token, env });
const post = (pth, token, body, env) => call(pth, { method: 'POST', token, body, env });
const SUB_B = { title: 'Second one', submissionId: UUID_B };
const SUB_C = { title: 'Third', submissionId: '1a1c7e22-0b3d-4f5a-8c6d-7e8f9a0b1c2f' };

test('limiter: adminModReserve counts approve/reject/remove together, 30 per window, and gives a slot back', async () => {
  const sql = fakeSql();
  const obj = new Limiter({ storage: { sql } });
  const op = (o, now = 1_800_000_000_000) => obj.fetch(new Request('https://x/', { method: 'POST', body: JSON.stringify({ op: o, now, ipLimit: 30, ipWindowSec: 3600 }) })).then((r) => r.json());
  for (let i = 0; i < 30; i++) assert.equal((await op('adminModReserve')).ok, true, `slot ${i + 1}`);
  const over = await op('adminModReserve');
  assert.equal(over.ok, false);
  assert.ok(over.retryAfter > 0 && over.retryAfter <= 3600);
  await op('adminModRelease');
  assert.equal((await op('adminModReserve')).ok, true, 'a released slot can be used again');
  assert.equal((await op('adminModReserve', 1_800_000_000_000 + 3600_000)).ok, true, 'a new hour starts fresh');
  assert.ok([...sql.rows.keys()].some((k) => k.startsWith('am:')));
});

ftest('review routes: every one needs the token (same 401), wrong methods are 405, bad numbers 404', async () => {
  const env = baseEnv();
  const good = await mint(env);
  for (const [pth, method] of [['/admin/submissions', 'GET'], ['/admin/submissions/1', 'GET'], ['/admin/submissions/1/approve', 'POST'], ['/admin/submissions/1/reject', 'POST'], ['/admin/articles/remove', 'POST']]) {
    for (const token of [undefined, 'garbage', await mint(env, Date.now() - 3 * 3600_000)]) {
      const r = await call(pth, { method, token, env, body: method === 'POST' ? {} : undefined });
      assert.equal(r.res.status, 401, `${method} ${pth}`);
      assert.equal(r.json.code, 'unauthorized');
    }
  }
  assert.equal((await call('/admin/submissions', { method: 'POST', token: good, env, body: {} })).res.status, 405);
  assert.equal((await call('/admin/submissions/1/approve', { method: 'GET', token: good, env })).res.status, 405);
  assert.equal((await call('/admin/articles/remove', { method: 'GET', token: good, env })).res.status, 405);
  assert.equal((await call('/admin/submissions/abc', { token: good, env })).res.status, 404);
  assert.equal((await call('/admin/submissions/0', { token: good, env })).res.status, 404);
  assert.equal((await call('/admin/submissions/1/other', { token: good, env })).res.status, 404);
  assert.equal((await call('/admin/submissions', { env, origin: 'https://evil.example', token: good })).res.status, 403);
});

ftest('PAUSED blocks approve, reject and remove (503 closed) but not the read-only list and detail', async () => {
  const env = baseEnv({ PAUSED: '1' });
  const token = await mint(env);
  const fx = submissionFixture();
  const { pr } = await seedSub(fx);
  const head = (await fakeState()).refs['heads/main'];
  assert.equal((await getJson('/admin/submissions', token, env)).res.status, 200);
  assert.equal((await getJson(`/admin/submissions/${pr}`, token, env)).res.status, 200);
  for (const r of [await post(`/admin/submissions/${pr}/approve`, token, undefined, env), await post(`/admin/submissions/${pr}/reject`, token, {}, env),
    await post('/admin/articles/remove', token, { slug: 'demo', baseCommit: head }, env)]) {
    assert.equal(r.res.status, 503);
    assert.equal(r.json.code, 'closed');
  }
  const st = await fakeState();
  assert.equal(st.pulls[0].state, 'open');
  assert.equal(st.requests.filter((q) => ['PUT', 'PATCH', 'DELETE'].includes(q.method)).length, 0);
});

ftest('GET /admin/submissions: open submission PRs with files and checks, editor PRs apart, published articles of every kind', async () => {
  const token = await mint();
  const published = submissionFixture({ title: 'Already live', submissionId: '5a1c7e22-0b3d-4f5a-8c6d-7e8f9a0b1c2e' });
  await control({ op: 'seedFiles', files: {
    'content/articles.json': b64(JSON.stringify({ articles: [{ slug: 'old-one', title: 'Old one', date: '2026-01-02T00:00:00Z' }] })),
    'content/articles/old-one/article.json': b64('{}'), 'content/articles/old-one/cover.webp': b64(webp),
    'content/articles/loose-folder/article.json': b64('{}'), ...published.files,
  } });
  const a = submissionFixture();
  const b = submissionFixture(SUB_B);
  const prA = (await seedSub(a, { createdAt: '2026-12-01T10:00:00.000Z' })).pr;
  const prB = (await seedSub(b, { createdAt: '2026-12-02T10:00:00.000Z' })).pr;
  const ed = (await control({ op: 'seedPr', branch: 'editor/20260101T120000Z-ab12', files: { 'content/projects.json': b64('{"projects":[]}') }, title: 'Site editor: x' })).pr;
  await control({ op: 'seedPr', branch: 'feature/other', files: { 'x.txt': b64('x') }, title: 'Owner PR' });
  await control({ op: 'seedPr', branch: `submission/${'f'.repeat(16)}`, files: { 'x.txt': b64('x') }, title: 'From a fork', headRepo: 'someone/wiki' });
  await control({ op: 'setChecks', conclusion: 'success' });
  await control({ op: 'setChecks', sha: (await fakeState()).pulls.find((p) => p.number === prB).headSha, conclusion: 'failure' });

  const r = await getJson('/admin/submissions', token);
  assert.equal(r.res.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.items.map((i) => i.pr), [prB, prA], 'newest first; owner, fork and editor PRs are not submissions');
  const [ib, ia] = r.json.items;
  assert.equal(ia.title, `Article: ${a.doc.title}`);
  assert.equal(ia.createdAt, '2026-12-01T10:00:00.000Z');
  assert.equal(ia.slug, a.doc.slug);
  assert.equal(ia.author, 'Ann');
  assert.equal(ia.state, 'open');
  assert.equal(ia.valid, true);
  assert.equal(ia.checks, 'success');
  assert.equal(ib.checks, 'failure');
  assert.deepEqual(ia.files.map((f) => f.path).sort(), [`submissions/${a.id}/images/c1.webp`, `submissions/${a.id}/images/i1.jpg`, `submissions/${a.id}/submission.json`]);
  assert.ok(ia.files.every((f) => f.size > 0));
  assert.deepEqual(r.json.editorPrs, [{ pr: ed, title: 'Site editor: x', url: `${fake.url}/octo/wiki/pull/${ed}` }]);
  assert.deepEqual(r.json.articles.map((x) => x.slug), ['loose-folder', 'old-one', published.doc.slug].sort());
  const old = r.json.articles.find((x) => x.slug === 'old-one');
  assert.deepEqual(old, { slug: 'old-one', title: 'Old one', path: 'content/articles/old-one', updatedAt: '2026-01-02T00:00:00Z' });
  const live = r.json.articles.find((x) => x.slug === published.doc.slug);
  assert.equal(live.title, 'Already live');
  assert.equal(live.path, `submissions/${published.id}`);
  assert.ok(!r.text.includes('ghs_'), 'no token in the answer');
  assert.deepEqual((await fakeState()).violations, []);
});

ftest('GET /admin/submissions: a PR whose files are not a valid submission is listed with valid:false and no slug', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const bad = { ...fx.files, [`submissions/${fx.id}/submission.json`]: b64('{"nope":true}') };
  await seedSub({ ...fx, files: bad });
  const r = await getJson('/admin/submissions', token);
  assert.equal(r.json.items.length, 1);
  assert.equal(r.json.items[0].valid, false);
  assert.equal(r.json.items[0].slug, null);
  assert.equal(r.json.items[0].checks, 'unknown');
});

ftest('GET /admin/submissions/<pr>: validated article rebuilt like the build, plain text kept as text, image preview urls on the head sha', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const { pr, sha } = await seedSub(fx);
  const r = await getJson(`/admin/submissions/${pr}`, token);
  assert.equal(r.res.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.pr, pr);
  assert.equal(r.json.title, `Article: ${fx.doc.title}`);
  assert.equal(r.json.body, 'New wiki article submission.');
  assert.equal(r.json.valid, true);
  assert.deepEqual(r.json.problems, []);
  const art = r.json.article;
  assert.equal(art.slug, fx.doc.slug);
  assert.equal(art.title, fx.doc.title);
  assert.ok(art.content.some((b) => b.type === 'text' && b.text === 'Some <b>plain</b> text & List<int>'), 'HTML-looking text is returned as the plain text it is');
  assert.ok(art.content.some((b) => b.type === 'image' && b.src === `content/articles/${fx.doc.slug}/images/i1.jpg`));
  assert.equal(art.cover, `content/articles/${fx.doc.slug}/cover.webp`);
  assert.equal(art.cardBaked, false);
  assert.deepEqual(r.json.images.map((i) => i.id).sort(), ['c1', 'i1']);
  const c1 = r.json.images.find((i) => i.id === 'c1');
  assert.equal(c1.cover, true);
  assert.equal(c1.path, `submissions/${fx.id}/images/c1.webp`);
  assert.equal(c1.url, `https://raw.githubusercontent.com/octo/wiki/${sha}/submissions/${fx.id}/images/c1.webp`);
  assert.equal(c1.size, fx.doc.images.find((i) => i.id === 'c1').bytes);
  assert.deepEqual(r.json.license, fx.doc.license);
});

ftest('GET /admin/submissions/<pr>: an invalid submission is reported with problems and never returned as an article', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const doc = JSON.parse(Buffer.from(fx.files[`submissions/${fx.id}/submission.json`], 'base64').toString());
  const cases = {
    'not normalised': { ...fx.files, [`submissions/${fx.id}/submission.json`]: b64(JSON.stringify({ ...doc, title: `  ${doc.title}  ` })) },
    'extra file': { ...fx.files, [`submissions/${fx.id}/page.html`]: b64('<script>alert(1)</script>') },
    'an image that is not an image': { ...fx.files, [`submissions/${fx.id}/images/i1.jpg`]: b64('<svg onload=alert(1)></svg>') },
  };
  for (const [name, files] of Object.entries(cases)) {
    await fresh();
    const { pr } = await seedSub({ ...fx, files });
    const r = await getJson(`/admin/submissions/${pr}`, token);
    assert.equal(r.res.status, 200, name);
    assert.equal(r.json.valid, false, name);
    assert.ok(r.json.problems.length > 0, name);
    assert.equal(r.json.article, null, name);
  }
});

ftest('detail/approve/reject on a PR that is not an open submission: 404 unknown, 400 not_submission for editor, owner, fork and closed PRs', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const ed = (await control({ op: 'seedPr', branch: 'editor/20260101T120000Z-ab12', files: { 'content/projects.json': b64('{"projects":[]}') } })).pr;
  const owner = (await control({ op: 'seedPr', branch: 'feature/x', files: { 'x.txt': b64('x') } })).pr;
  const fork = (await control({ op: 'seedPr', branch: `submission/${'e'.repeat(16)}`, files: { 'x.txt': b64('x') }, headRepo: 'someone/wiki' })).pr;
  const closed = (await seedSub(fx)).pr;
  await control({ op: 'closePulls' });
  for (const n of [ed, owner, fork, closed]) {
    for (const [m, pth, body] of [['GET', `/admin/submissions/${n}`], ['POST', `/admin/submissions/${n}/approve`], ['POST', `/admin/submissions/${n}/reject`, {}]]) {
      const r = await call(pth, { method: m, token, body });
      assert.equal(r.res.status, 400, `${m} ${pth}: ${r.text}`);
      assert.equal(r.json.code, 'not_submission');
    }
  }
  assert.equal((await getJson('/admin/submissions/999', token)).res.status, 404);
  assert.equal((await post('/admin/submissions/999/approve', token)).json.code, 'not_found');
  const st = await fakeState();
  assert.equal(st.requests.filter((q) => ['PUT', 'DELETE', 'PATCH'].includes(q.method) || (q.method === 'POST' && q.path.includes('/comments'))).length, 0, 'nothing was merged, commented or deleted');
});

ftest('approve: squash-merges a valid submission PR; main gets exactly the submission folder; the PR is merged', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const { pr } = await seedSub(fx);
  const before = (await fakeState()).refs['heads/main'];
  const r = await post(`/admin/submissions/${pr}/approve`, token);
  assert.equal(r.res.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.mode, 'merged');
  const st = await fakeState();
  assert.equal(r.json.commit, st.refs['heads/main']);
  assert.notEqual(r.json.commit, before);
  assert.equal(st.pulls[0].state, 'closed');
  assert.equal(st.pulls[0].merged, true);
  const tree = await fakeTree('main');
  assert.equal(Object.keys(tree).filter((p) => p.startsWith('submissions/')).length, 3);
  assert.equal(tree[`submissions/${fx.id}/submission.json`].b64, fx.files[`submissions/${fx.id}/submission.json`]);
  assert.equal(tree['index.html'].b64, b64('<html></html>'), 'nothing else changed');
  const put = st.requests.find((q) => q.method === 'PUT');
  assert.match(put.path, new RegExp(`/pulls/${pr}/merge$`));
  assert.equal(st.requests.filter((q) => q.method === 'DELETE').length, 0);
  assert.deepEqual(st.violations, []);
  // the merged PR is gone from the list and the article shows up as published
  const list = await getJson('/admin/submissions', token);
  assert.deepEqual(list.json.items, []);
  assert.deepEqual(list.json.articles.map((a) => a.slug), [fx.doc.slug]);
});

ftest('approve: refuses (422 invalid_submission) a PR whose files break the submission rules; nothing is merged', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const extra = { ...fx.files, 'index.html': b64('<html>owned</html>') }; // a submission PR must not touch anything else
  const { pr } = await seedSub({ ...fx, files: extra });
  const r = await post(`/admin/submissions/${pr}/approve`, token);
  assert.equal(r.res.status, 422, r.text);
  assert.equal(r.json.code, 'invalid_submission');
  assert.ok(r.json.problems.length > 0);
  // an image with metadata
  await fresh();
  const fx2 = submissionFixture();
  const { pr: pr2 } = await seedSub({ ...fx2, files: { ...fx2.files, [`submissions/${fx2.id}/images/i1.jpg`]: b64(makeJpeg(120, 80, { app1: true })) } });
  const r2 = await post(`/admin/submissions/${pr2}/approve`, token);
  assert.equal(r2.res.status, 422, r2.text);
  const st = await fakeState();
  assert.equal(st.requests.filter((q) => q.method === 'PUT').length, 0);
  assert.equal(st.pulls[0].state, 'open');
});

for (const status of [405, 403, 422]) {
  ftest(`approve: GitHub refuses the merge (${status}) -> 409 merge_blocked with the PR url, PR untouched, slot given back`, async () => {
    const env = baseEnv();
    const token = await mint(env);
    const fx = submissionFixture();
    const { pr } = await seedSub(fx);
    await control({ op: 'blockMerge', status, message: 'At least 1 approving review is required by reviewers with write access.' });
    const before = (await fakeState()).refs['heads/main'];
    const r = await post(`/admin/submissions/${pr}/approve`, token, undefined, env);
    assert.equal(r.res.status, 409, r.text);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.code, 'merge_blocked');
    assert.equal(r.json.url, `${fake.url}/octo/wiki/pull/${pr}`);
    assert.ok(r.json.message.length > 20);
    assert.ok(!r.text.includes('approving review'), "GitHub's own text stays in the log");
    assert.ok(r.logs.some((l) => l.includes('approving review')));
    const st = await fakeState();
    assert.equal(st.refs['heads/main'], before);
    assert.equal(st.pulls[0].state, 'open');
    assert.equal(st.requests.filter((q) => q.method === 'POST' && /\/pulls\/\d+\/(reviews|comments)/.test(q.path)).length, 0, 'the App never approves its own way through');
    assert.equal([...env.LIMITER.sql.rows.entries()].find(([k]) => k.startsWith('am:'))[1].n, 0, 'a refused merge does not use up a slot');
  });
}

ftest('approve: the head moved after validation (GitHub 409) -> 409 conflict, not a merge', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const { pr } = await seedSub(fx);
  await control({ op: 'inject', method: 'PUT', path: '/pulls/\\d+/merge', status: 409, body: { message: 'Head branch was modified.' } });
  const r = await post(`/admin/submissions/${pr}/approve`, token);
  assert.equal(r.res.status, 409);
  assert.equal(r.json.code, 'conflict');
});

ftest('reject: comments (plain text, <=300 chars, no pings or links) and closes the PR; the branch stays', async () => {
  const env = baseEnv();
  const token = await mint(env);
  const fx = submissionFixture();
  const { pr } = await seedSub(fx);
  const reason = `Not a fit @owner see #12 <script>alert(1)</script> [x](http://evil.example) \`code\`\n${'long '.repeat(100)}`;
  const r = await post(`/admin/submissions/${pr}/reject`, token, { reason }, env);
  assert.equal(r.res.status, 200, r.text);
  assert.deepEqual(r.json, { ok: true, pr, state: 'closed' });
  const st = await fakeState();
  assert.equal(st.pulls[0].state, 'closed');
  assert.equal(st.pulls[0].merged, false);
  assert.ok(st.refs[`heads/submission/${fx.id}`], 'branch is never deleted');
  assert.equal(st.requests.filter((q) => q.method === 'DELETE').length, 0);
  const c = st.pulls[0].comments;
  assert.equal(c.length, 1);
  assert.match(c[0], /^Closed by the site owner\. Reason: Not a fit /);
  const text = c[0].slice('Closed by the site owner. Reason: '.length);
  assert.ok(Array.from(text).length <= 300);
  assert.ok(!/[@<>`[\]]/.test(c[0]) && !/#\d/.test(c[0]), c[0]);
  assert.ok(!text.includes('\n'));
  assert.equal(st.requests.filter((q) => q.method === 'PUT').length, 0);
  assert.equal([...env.LIMITER.sql.rows.entries()].find(([k]) => k.startsWith('am:'))[1].n, 1);

  // no reason, no body at all
  const fx2 = submissionFixture(SUB_B);
  const { pr: pr2 } = await seedSub(fx2);
  const r2 = await post(`/admin/submissions/${pr2}/reject`, token, undefined, env);
  assert.equal(r2.res.status, 200, r2.text);
  assert.equal((await fakeState()).pulls[1].comments[0], 'Closed by the site owner.');
  // bad bodies
  const fx3 = submissionFixture(SUB_C);
  const { pr: pr3 } = await seedSub(fx3);
  for (const body of [{ reason: 5 }, { reason: 'x', extra: 1 }, []]) assert.equal((await post(`/admin/submissions/${pr3}/reject`, token, body, env)).res.status, 400);
  assert.equal((await fakeState()).pulls[2].state, 'open');
});

const ART = 'content/articles/demo-article';
const withArticles = (extra = {}) => ({
  'content/articles.json': b64(JSON.stringify({ articles: [{ slug: 'demo-article', title: 'Demo article' }, { slug: 'keep-me', title: 'Keep me' }] })),
  [`${ART}/article.json`]: b64('{}'), [`${ART}/cover.webp`]: b64(webp), [`${ART}/card.webp`]: b64(webp), [`${ART}/images/i1.jpg`]: b64(jpeg),
  'content/articles/keep-me/article.json': b64('{}'), 'content/articles/keep-me/cover.webp': b64(webp), ...extra,
});

ftest('remove: one direct commit deletes exactly the article folder and its manifest entry', async () => {
  const token = await mint();
  await control({ op: 'seedFiles', files: withArticles() });
  const base = (await fakeState()).refs['heads/main'];
  const r = await post('/admin/articles/remove', token, { slug: 'demo-article', baseCommit: base });
  assert.equal(r.res.status, 200, r.text);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.mode, 'direct');
  const st = await fakeState();
  assert.equal(r.json.commit, st.refs['heads/main']);
  assert.equal(r.json.url, `https://github.com/octo/wiki/commit/${r.json.commit}`);
  assert.deepEqual(st.commits.find((c) => c.sha === r.json.commit).parents, [base]);
  const tree = await fakeTree('main');
  assert.deepEqual(Object.keys(tree).filter((p) => p.startsWith(ART)), []);
  assert.ok(tree['content/articles/keep-me/article.json'] && tree['content/articles/keep-me/cover.webp'], 'other articles are untouched');
  assert.deepEqual(JSON.parse(Buffer.from(tree['content/articles.json'].b64, 'base64').toString()).articles.map((a) => a.slug), ['keep-me']);
  assert.ok(tree['content/projects.json'] && tree['index.html'], 'nothing else changed');
  assert.equal(st.pulls.length, 0);
  assert.equal(st.requests.filter((q) => q.method === 'DELETE').length, 0);
  assert.deepEqual(st.violations, []);
  // a second try: it is gone
  const again = await post('/admin/articles/remove', token, { slug: 'demo-article', baseCommit: r.json.commit });
  assert.equal(again.res.status, 404);
  assert.equal(again.json.code, 'not_found');
});

ftest('remove: a merged community submission (submissions/<id>/) is removed by its slug', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const fx2 = submissionFixture(SUB_B);
  await control({ op: 'seedFiles', files: { ...fx.files, ...fx2.files } });
  const base = (await fakeState()).refs['heads/main'];
  const r = await post('/admin/articles/remove', token, { slug: fx.doc.slug, baseCommit: base });
  assert.equal(r.res.status, 200, r.text);
  assert.equal(r.json.mode, 'direct');
  const tree = await fakeTree('main');
  assert.deepEqual(Object.keys(tree).filter((p) => p.startsWith(`submissions/${fx.id}/`)), []);
  assert.equal(Object.keys(tree).filter((p) => p.startsWith(`submissions/${fx2.id}/`)).length, 3, 'the other submission stays');
});

for (const status of [422, 403]) {
  ftest(`remove: main protected (${status}) -> branch editor/... + pull request with only the deletions, main untouched`, async () => {
    const env = baseEnv();
    const token = await mint(env);
    await control({ op: 'seedFiles', files: withArticles() });
    const base = (await fakeState()).refs['heads/main'];
    await control({ op: 'protect', status });
    const mainTree = await fakeTree('main');
    const r = await post('/admin/articles/remove', token, { slug: 'demo-article', baseCommit: base }, env);
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.mode, 'pr');
    assert.equal(r.json.url, `${fake.url}/octo/wiki/pull/${r.json.pr}`);
    assert.match(r.json.commit, /^[0-9a-f]{40}$/);
    const st = await fakeState();
    assert.equal(st.refs['heads/main'], base);
    const pr = st.pulls[0];
    assert.match(pr.headRef, /^editor\/\d{8}T\d{6}Z-[0-9a-f]{4}$/);
    assert.match(pr.title, /^Site editor: removed article demo-article/);
    assert.match(pr.body, /`demo-article`/);
    // the branch differs from main only by the article's files and the manifest (what the paths-guard editor rules allow)
    const tree = await fakeTree(pr.headRef);
    const removed = Object.keys(mainTree).filter((p) => !tree[p]).sort();
    const changed = Object.keys(tree).filter((p) => mainTree[p] && mainTree[p].b64 !== tree[p].b64);
    assert.deepEqual(removed, ['article.json', 'card.webp', 'cover.webp', 'images/i1.jpg'].map((f) => `${ART}/${f}`).sort());
    assert.deepEqual(changed, ['content/articles.json']);
    assert.deepEqual(Object.keys(tree).filter((p) => !mainTree[p]), []);
    assert.equal([...env.LIMITER.sql.rows.entries()].find(([k]) => k.startsWith('ap:'))[1].n, 1);
    assert.equal([...env.LIMITER.sql.rows.entries()].find(([k]) => k.startsWith('am:'))[1].n, 1);
    assert.equal(st.requests.filter((q) => q.method === 'DELETE').length, 0);
  });
}

ftest('remove: path allowlist and input checks', async () => {
  const token = await mint();
  await control({ op: 'seedFiles', files: withArticles() });
  const base = (await fakeState()).refs['heads/main'];
  const rm = (body) => post('/admin/articles/remove', token, body);
  for (const slug of ['../index', 'a/b', 'Demo', 'demo_article', '', '-x', 'x-', 'a--b', 'x'.repeat(81), 'content/articles/demo-article', '..', '.', 5, null, ['demo-article']]) {
    const r = await rm({ slug, baseCommit: base });
    assert.equal(r.res.status, 400, JSON.stringify(slug));
  }
  assert.equal((await rm({ slug: 'demo-article' })).res.status, 400, 'baseCommit is required');
  assert.equal((await rm({ slug: 'demo-article', baseCommit: 'nope' })).res.status, 400);
  assert.equal((await rm({ slug: 'demo-article', baseCommit: base, path: 'index.html' })).res.status, 400, 'unknown fields are refused');
  assert.equal((await rm({ slug: 'index', baseCommit: base })).res.status, 404, 'slugs only ever name articles');
  assert.equal((await rm({ slug: 'unknown-article', baseCommit: base })).json.code, 'not_found');
  assert.equal((await rm({ slug: 'demo-article', baseCommit: '0'.repeat(40) })).res.status, 409, 'stale base commit');
  assert.equal((await post('/admin/articles/remove', token, [])).res.status, 400);
  assert.equal((await fakeState()).refs['heads/main'], base, 'every refusal left main alone');

  // an article folder with a file the editor will not delete: refused as a whole, nothing committed
  await control({ op: 'seedFiles', files: { [`${ART}/notes (old).txt`]: b64('x') } });
  const base2 = (await fakeState()).refs['heads/main'];
  const odd = await rm({ slug: 'demo-article', baseCommit: base2 });
  assert.equal(odd.res.status, 400, odd.text);
  assert.equal((await fakeState()).refs['heads/main'], base2);

  // a merged submission is only deleted when every file in its folder is a submission file
  const fx = submissionFixture();
  await control({ op: 'seedFiles', files: { ...fx.files, [`submissions/${fx.id}/extra.html`]: b64('<script>1</script>') } });
  const base3 = (await fakeState()).refs['heads/main'];
  assert.equal((await rm({ slug: fx.doc.slug, baseCommit: base3 })).res.status, 400);
  assert.equal((await fakeState()).refs['heads/main'], base3);
});

ftest('remove/approve/reject share 30 per hour (429, nothing touched) and a failed removal gives its slot back', async () => {
  const env = baseEnv();
  const token = await mint(env);
  await control({ op: 'seedFiles', files: withArticles() });
  const base = (await fakeState()).refs['heads/main'];
  const w = Math.floor(Date.now() / 3600_000);
  env.LIMITER.sql.rows.set(`am:${w}`, { n: 30, exp: (w + 1) * 3600_000 });
  const r = await post('/admin/articles/remove', token, { slug: 'demo-article', baseCommit: base }, env);
  assert.equal(r.res.status, 429, r.text);
  assert.equal(r.json.code, 'rate_limited');
  assert.ok(Number(r.res.headers.get('retry-after')) > 0);
  assert.equal((await fakeState()).refs['heads/main'], base);

  const fx = submissionFixture();
  const { pr } = await seedSub(fx);
  assert.equal((await post(`/admin/submissions/${pr}/approve`, token, undefined, env)).res.status, 429);
  assert.equal((await post(`/admin/submissions/${pr}/reject`, token, {}, env)).res.status, 429);
  const st = await fakeState();
  assert.equal(st.pulls[0].state, 'open');
  assert.equal(st.requests.filter((q) => q.method === 'PUT').length, 0);

  env.LIMITER.sql.rows.set(`am:${w}`, { n: 0, exp: (w + 1) * 3600_000 });
  await control({ op: 'inject', method: 'POST', path: '/git/commits', status: 422, body: { message: 'boom' }, times: 1 });
  const bad = await post('/admin/articles/remove', token, { slug: 'demo-article', baseCommit: base }, env);
  assert.ok(bad.res.status >= 400 && bad.res.status !== 429, bad.text);
  assert.equal(env.LIMITER.sql.rows.get(`am:${w}`).n, 0);
});

ftest('errors never leak tokens or GitHub text on the review routes', async () => {
  const token = await mint();
  const fx = submissionFixture();
  const { pr } = await seedSub(fx);
  await control({ op: 'inject', method: 'GET', path: '/pulls/\\d+$', status: 500, body: { message: 'FAKE_GH_SECRET_MARKER boom' }, times: 4 });
  const r = await getJson(`/admin/submissions/${pr}`, token);
  assert.equal(r.res.status, 500);
  assert.equal(r.json.code, 'server');
  assert.ok(!r.text.includes('FAKE_GH_SECRET_MARKER') && !r.text.includes('ghs_') && !r.text.includes('BEGIN'));
});

// Node 18's test runner has no top-level after() hook: close the fake in the last test.
test('shutdown', async () => { if (fake) await fake.close(); });
