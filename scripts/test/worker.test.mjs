// Offline tests for the Worker. GitHub is replaced by the in-process fake from tools/e2e/fake-github.mjs
// (port 8741 here, never 8126/8127/8790); the abuse counters use an in-memory store. No network, no real credentials:
// the RSA key is generated on the fly. Tests that need the fake are skipped when tools/e2e/fake-github.mjs is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto, { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import worker from '../../worker/src/index.js';
import { LimiterCore } from '../../worker/src/limiter.js';
import { createAppJwt } from '../../worker/src/github.js';
import { LIMITS } from '../lib/schema.mjs';
import { validateSubmissionDir, idForSubmission } from '../lib/submission-dir.mjs';
import { build } from '../build.mjs';
import { mkTmp, makeMeta, makeWebp, makeJpeg, makePng, defaultImages, multipartRequest } from './helpers.mjs';

if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const fakePath = path.join(repoRoot, 'tools', 'e2e', 'fake-github.mjs');
const haveFake = fs.existsSync(fakePath);
const PORT = 8741;
const ORIGIN = 'https://wiki.test';
const UUID_FIXED = '5e1f0a77-2c3b-4d4e-9f50-6a7b8c9d0e1f';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const pkcs1Key = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } }).privateKey;

// Node 18's test runner has no top-level before/after hooks: start the fake with top-level await, close it in the last test.
let fake = null;
if (haveFake) {
  const { startFakeGithub } = await import(pathToFileURL(fakePath).href);
  fake = await startFakeGithub({ port: PORT, appId: '12345', installationId: '678', repo: 'octo/wiki', publicKeyPem: publicKey });
}
const control = (body) => fetch(`${fake.url}/__control`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
const state = () => fetch(`${fake.url}/__state`).then((r) => r.json());
const tree = (branch) => fetch(`${fake.url}/__tree/${branch}`).then((r) => r.json());
/** A test that needs the fake GitHub, started from a clean state. */
const ftest = (name, fn) => test(name, { skip: haveFake ? false : 'tools/e2e/fake-github.mjs not found' }, async (t) => {
  await control({ op: 'reset' });
  return fn(t);
});

function memoryLimiter() {
  const rows = new Map();
  const core = new LimiterCore({
    get: (k) => rows.get(k),
    put: (k, n, exp) => rows.set(k, { n, exp }),
    purge: (now) => { for (const [k, v] of rows) if (v.exp <= now) rows.delete(k); },
  });
  return {
    idFromName: (n) => n,
    get: () => ({ fetch: async (_u, init) => { const b = JSON.parse(init.body); return Response.json(core[b.op]({ ip: b.ip, now: b.now, dailyLimit: b.dailyLimit, ipLimit: b.ipLimit, ipWindowSec: b.ipWindowSec || 3600 })); } }),
    rows,
  };
}

const baseEnv = (over = {}) => ({
  GITHUB_APP_ID: '12345', GITHUB_INSTALLATION_ID: '678', GITHUB_APP_KEY: privateKey, GITHUB_REPO: 'octo/wiki',
  ALLOWED_ORIGIN: ORIGIN, GITHUB_API_URL: `http://127.0.0.1:${PORT}`, LIMITER: memoryLimiter(), ...over,
});

/** Send one submission through the Worker. Returns { res, json, text, logs }. */
async function send(opts = {}) {
  const { images, fields, headers, env = baseEnv(), contentLength, method, url, raw } = opts;
  const imgs = images ?? defaultImages();
  const m = 'meta' in opts ? opts.meta : makeMeta({ submissionId: crypto.randomUUID() }, defaultImages());
  const req = raw ?? (await multipartRequest({ meta: m, images: imgs, fields, headers, origin: ORIGIN, contentLength, method, url }));
  const logs = [];
  const realError = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  const pending = [];
  try {
    const res = await worker.fetch(req, env, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { res, json, text, logs, meta: m };
  } finally {
    console.error = realError;
  }
}

// ---- abuse counters (pure) --------------------------------------------------

test('limiter: daily cap, per-visitor window, release and expiry', () => {
  const rows = new Map();
  const core = new LimiterCore({ get: (k) => rows.get(k), put: (k, n, exp) => rows.set(k, { n, exp }), purge: (now) => { for (const [k, v] of rows) if (v.exp <= now) rows.delete(k); } });
  const t0 = Date.UTC(2026, 0, 10, 12, 0, 0);
  const a = { ip: 'aaaa', now: t0, dailyLimit: 3, ipLimit: 2, ipWindowSec: 3600 };
  assert.deepEqual(core.reserve(a), { ok: true });
  assert.deepEqual(core.reserve(a), { ok: true });
  const ipBlocked = core.reserve(a);
  assert.equal(ipBlocked.ok, false);
  assert.equal(ipBlocked.reason, 'ip');
  assert.equal(ipBlocked.retryAfter, 3600);
  assert.deepEqual(core.reserve({ ...a, ip: 'bbbb' }), { ok: true });
  const daily = core.reserve({ ...a, ip: 'cccc' });
  assert.equal(daily.reason, 'daily');
  assert.equal(daily.retryAfter, 12 * 3600);
  core.release({ ...a, ip: 'bbbb' });
  assert.deepEqual(core.reserve({ ...a, ip: 'cccc' }), { ok: true }, 'a released slot can be used again');
  assert.deepEqual(core.reserve({ ...a, now: t0 + 3601 * 1000, ip: 'aaaa' }).reason, 'daily', 'the hour passed but the day is still full');
  assert.deepEqual(core.reserve({ ...a, now: t0 + 13 * 3600 * 1000 }), { ok: true }, 'next UTC day starts fresh');
  assert.ok([...rows.keys()].every((k) => !k.includes('2026-01-10')), 'expired rows are purged');
  assert.deepEqual(core.reserve({ ip: '', now: t0, dailyLimit: 0, ipLimit: 0, ipWindowSec: 3600 }), { ok: true }, '0 disables a cap');
});

// ---- JWT ---------------------------------------------------------------------

test('github: the App JWT is RS256, signed with the PKCS#8 key, and the PKCS#1 key is refused with a clear message', async () => {
  const jwt = await createAppJwt('12345', privateKey, Date.UTC(2026, 0, 1));
  const [h, p, s] = jwt.split('.');
  const dec = (x) => Buffer.from(x.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.deepEqual(JSON.parse(dec(h)), { alg: 'RS256', typ: 'JWT' });
  const payload = JSON.parse(dec(p));
  assert.equal(payload.iss, 12345);
  assert.equal(payload.exp - payload.iat, 600);
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, dec(s)));
  await assert.rejects(createAppJwt('12345', pkcs1Key), /PKCS#8/);
  await assert.rejects(createAppJwt('12345', 'garbage'), /PKCS#8/);
  const escaped = privateKey.replace(/\n/g, '\\n'); // a key pasted as one line with literal \n still works
  assert.ok((await createAppJwt('12345', escaped)).split('.').length === 3);
});

// ---- validation: never reaches GitHub ---------------------------------------------

ftest('worker: bad input is rejected with the contract codes and never reaches GitHub', async () => {
  const imgs = defaultImages();
  const good = () => makeMeta({ submissionId: crypto.randomUUID() }, imgs);
  const cases = [
    ['no meta part', { meta: undefined }, 400, 'invalid'],
    ['meta is not JSON', { meta: '{ nope' }, 400, 'invalid'],
    ['unknown key', { meta: { ...good(), slug: 'evil' } }, 400, 'invalid'],
    ['title too long', { meta: { ...good(), title: 'x'.repeat(101) } }, 400, 'invalid'],
    ['alt 151', { meta: (() => { const m = good(); m.content[3].alt = 'a'.repeat(151); return m; })() }, 400, 'invalid'],
    ['caption 201', { meta: (() => { const m = good(); m.content[3].caption = 'c'.repeat(201); return m; })() }, 400, 'invalid'],
    ['cover alt 151', { meta: (() => { const m = good(); m.cover.alt = 'a'.repeat(151); return m; })() }, 400, 'invalid'],
    ['licence not accepted', { meta: { ...good(), license: { accepted: false, id: 'CC-BY-SA-4.0' } } }, 400, 'invalid'],
    ['http link', { meta: { ...good(), files: [{ label: 'x', url: 'http://example.com' }] } }, 400, 'invalid'],
    ['declared type png', { meta: (() => { const m = good(); m.images[1].type = 'image/png'; return m; })() }, 415, 'bad_type'],
    ['image part missing', { images: { c1: imgs.c1 } }, 400, 'invalid'],
    ['extra image part', { images: { ...imgs, zz: imgs.i1 } }, 400, 'invalid'],
    ['png instead of jpeg', { images: { ...imgs, i1: makePng() } }, 415, 'bad_type'],
    ['jpeg bytes declared as webp', { images: { c1: imgs.i1, i1: imgs.i1 } }, 415, 'bad_type'],
    ['image over 300 KB', { images: { ...imgs, i1: makeJpeg(64, 48, { padTo: LIMITS.imageBytesMax + 1000 }) } }, 413, 'too_large'],
    ['exif in jpeg', { images: { ...imgs, i1: makeJpeg(120, 80, { app1: true }) } }, 400, 'invalid'],
    ['cover 1700 px', { images: { ...imgs, c1: makeWebp('VP8L', 1700, 90) } }, 400, 'invalid'],
    ['wrong content type', { raw: new Request('https://worker.test/', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', 'content-length': '2' }, body: '{}' }) }, 400, 'invalid'],
    ['no content-length', { contentLength: false }, 400, 'invalid'],
    ['body over the cap', { headers: { 'content-length': String(LIMITS.totalImageBytesMax + LIMITS.metaBytesMax + 70000) } }, 413, 'too_large'],
  ];
  for (const [name, opts, status, code] of cases) {
    const r = await send(opts);
    assert.equal(r.res.status, status, `${name}: ${r.text}`);
    assert.equal(r.json.ok, false, name);
    assert.equal(r.json.code, code, name);
    assert.equal(typeof r.json.message, 'string', name);
  }
  assert.equal((await state()).requests.length, 0, 'no GitHub call for any rejected submission');
});

ftest('worker: total image size over 2.5 MB is too_large', async () => {
  const imgs = { c1: makeWebp('VP8L', 160, 90, { padTo: 299000 }) };
  const images = [{ id: 'c1', type: 'image/webp', width: 160, height: 90, bytes: imgs.c1.length }];
  const content = [];
  for (let i = 1; i <= 8; i++) {
    imgs[`i${i}`] = makeWebp('VP8L', 100, 100, { padTo: 299000 });
    images.push({ id: `i${i}`, type: 'image/webp', width: 100, height: 100, bytes: imgs[`i${i}`].length });
    content.push({ type: 'image', image: `i${i}`, alt: '', caption: '' });
  }
  const r = await send({ images: imgs, meta: makeMeta({ submissionId: crypto.randomUUID(), content, images }, imgs) });
  assert.equal(r.res.status, 413, r.text);
  assert.equal(r.json.code, 'too_large');
});

ftest('worker: origin, CORS, kill switch, honeypot and misconfiguration', async () => {
  let r = await send({ headers: { origin: 'https://evil.example' } });
  assert.equal(r.res.status, 403);
  assert.equal(r.res.headers.get('access-control-allow-origin'), null);
  r = await send({ raw: await multipartRequest({ meta: makeMeta({ submissionId: crypto.randomUUID() }), images: defaultImages(), origin: ORIGIN }).then((q) => { q.headers.delete('origin'); return q; }) });
  assert.equal(r.res.status, 403, 'a missing Origin is refused');
  r = await send({ env: baseEnv({ ALLOWED_ORIGIN: '*' }) });
  assert.equal(r.res.status, 403, 'a wildcard is not honoured');

  r = await send({});
  assert.equal(r.res.status, 201, r.text);
  assert.equal(r.res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(r.res.headers.get('vary'), 'Origin');

  const pre = await worker.fetch(new Request('https://worker.test/', { method: 'OPTIONS', headers: { origin: ORIGIN } }), baseEnv(), {});
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN);
  const preBad = await worker.fetch(new Request('https://worker.test/', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), baseEnv(), {});
  assert.equal(preBad.status, 403);
  const health = await worker.fetch(new Request('https://worker.test/'), baseEnv(), {});
  assert.equal(health.status, 200);
  assert.equal((await worker.fetch(new Request('https://worker.test/nope'), baseEnv(), {})).status, 404);

  await control({ op: 'reset' });
  for (const v of ['1', 'true', 'TRUE', 'yes', 'on']) {
    r = await send({ env: baseEnv({ PAUSED: v }) });
    assert.equal(r.res.status, 503, v);
    assert.equal(r.json.code, 'closed');
  }
  for (const v of ['', '0', 'false', undefined]) {
    r = await send({ env: baseEnv({ PAUSED: v }) });
    assert.equal(r.res.status, 201, `PAUSED=${v}`);
  }

  await control({ op: 'reset' });
  r = await send({ fields: { website: 'https://spam.example' } });
  assert.equal(r.res.status, 200, 'a honeypot hit looks like success');
  assert.equal(r.json.ok, true);
  assert.equal(r.json.prNumber, 0);
  assert.equal((await state()).requests.length, 0, 'but nothing is created');
  r = await send({ fields: { website: '' } });
  assert.equal(r.res.status, 201);

  for (const bad of [{ GITHUB_APP_ID: '' }, { GITHUB_INSTALLATION_ID: 'x' }, { GITHUB_APP_KEY: '' }, { GITHUB_REPO: 'no-slash' }, { GITHUB_API_URL: 'ftp://x' }]) {
    r = await send({ env: baseEnv(bad) });
    assert.equal(r.res.status, 500, JSON.stringify(Object.keys(bad)));
    assert.equal(r.json.code, 'server');
    assert.ok(r.logs.some((l) => /not configured/.test(l)));
  }
  r = await send({ env: baseEnv({ GITHUB_APP_KEY: pkcs1Key }) });
  assert.equal(r.res.status, 500);
  assert.ok(r.logs.join('\n').includes('PKCS#8'), 'the log explains the key format');
  assert.ok(!r.text.includes('PKCS'), 'the contributor does not see it');
});

ftest('worker: Access-Control-Expose-Headers: Retry-After is on every response', async () => {
  const seen = [];
  const check = (name, res) => {
    seen.push(name);
    assert.equal(res.headers.get('access-control-expose-headers'), 'Retry-After', name);
  };
  check('201', (await send({})).res);
  check('400', (await send({ meta: '{ nope' })).res);
  check('413', (await send({ headers: { 'content-length': String(LIMITS.totalImageBytesMax + LIMITS.metaBytesMax + 70000) } })).res);
  check('403 bad origin', (await send({ headers: { origin: 'https://evil.example' } })).res);
  check('503 paused', (await send({ env: baseEnv({ PAUSED: '1' }) })).res);
  check('500 misconfigured', (await send({ env: baseEnv({ GITHUB_REPO: 'nope' }) })).res);
  const replay = await send({ meta: makeMeta({ submissionId: UUID_FIXED }) });
  check('201 again', replay.res);
  check('200 replay', (await send({ meta: makeMeta({ submissionId: UUID_FIXED }) })).res);
  const env = baseEnv({ IP_LIMIT_PER_HOUR: '1' });
  await send({ env, headers: { 'CF-Connecting-IP': '198.51.100.9' } });
  const limited = await send({ env, headers: { 'CF-Connecting-IP': '198.51.100.9' } });
  assert.equal(limited.res.status, 429);
  check('429', limited.res);
  assert.ok(Number(limited.res.headers.get('retry-after')) > 0, 'Retry-After itself is sent');
  const exposed = limited.res.headers.get('access-control-expose-headers');
  assert.match(exposed, /Retry-After/);
  const opts = (origin) => worker.fetch(new Request('https://worker.test/', { method: 'OPTIONS', headers: { origin } }), baseEnv(), {});
  check('204 options', await opts(ORIGIN));
  check('403 options', await opts('https://evil.example'));
  check('health', await worker.fetch(new Request('https://worker.test/'), baseEnv(), {}));
  check('404', await worker.fetch(new Request('https://worker.test/nope'), baseEnv(), {}));
  assert.equal(seen.length, 13, "every response kind was checked");
});

// ---- the happy path against the fake GitHub ---------------------------------------

ftest('worker: one submission becomes one PR touching only submissions/<id>/ (and passes our own PR check and build)', async () => {
  const r = await send({});
  assert.equal(r.res.status, 201, r.text);
  const sid = r.meta.submissionId;
  const id = idForSubmission(sid);
  assert.deepEqual(Object.keys(r.json), ['ok', 'id', 'prNumber', 'prUrl']);
  assert.equal(r.json.id, id);
  assert.match(r.json.prUrl, /\/pull\/1$/);

  const st = await state();
  assert.deepEqual(st.violations, []);
  assert.deepEqual(st.unhandled, []);
  assert.equal(st.tokensIssued, 1, 'one installation token per request');
  assert.equal(st.jwtOk, 1);
  assert.ok(st.requests.length <= 20, `GitHub requests: ${st.requests.length}`);
  assert.ok(st.requests.every((q) => q.auth !== 'bad'));
  assert.equal(st.pulls.length, 1);
  const pr = st.pulls[0];
  assert.equal(pr.title, 'Article: My first article');
  assert.equal(pr.head.ref, `submission/${id}`);
  assert.equal(pr.base.ref, 'main');
  assert.deepEqual(pr.labels.map((l) => l.name), ['submission']);
  assert.match(pr.body, /Merge to approve and publish, close to reject/);
  assert.match(pr.body, /```text\nMy first article\n```/);
  assert.ok(!pr.body.replace(/```text[\s\S]*?```/, '').includes('My first article'), 'the title appears only inside the fence');
  assert.ok(!/@|#\d|https?:\/\//.test(pr.body), 'no mentions, issue refs or links in the body');
  assert.match(pr.body, /Images: 2 /);

  const files = await tree(`submission/${id}`);
  const added = Object.keys(files).filter((p) => p !== 'README.md').sort();
  assert.deepEqual(added, [`submissions/${id}/images/c1.webp`, `submissions/${id}/images/i1.jpg`, `submissions/${id}/submission.json`]);
  assert.equal(files[`submissions/${id}/images/c1.webp`].b64.length > 0, true);
  const doc = JSON.parse(Buffer.from(files[`submissions/${id}/submission.json`].b64, 'base64').toString('utf8'));
  assert.equal(doc.id, id);
  assert.equal(doc.submissionId, sid);
  assert.match(doc.slug, new RegExp(`^my-first-article-${id.slice(0, 6)}$`));
  assert.ok(Math.abs(Date.parse(doc.receivedAt) - Date.now()) < 60000);
  assert.equal(doc.license.id, 'CC-BY-SA-4.0');
  assert.deepEqual(Object.keys(doc).slice(0, 5), ['v', 'id', 'submissionId', 'slug', 'receivedAt']);

  // what the Worker wrote is accepted by the PR check and by the build
  const root = mkTmp('roundtrip');
  for (const [p, f] of Object.entries(files)) {
    if (p === 'README.md') continue;
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), Buffer.from(f.b64, 'base64'));
  }
  const checked = validateSubmissionDir(root, id);
  assert.deepEqual(checked.errors, []);
  const built = build({ root, out: path.join(mkTmp('out'), 'dist') });
  assert.deepEqual(built.warnings, []);
  assert.deepEqual(built.published, [doc.slug]);
});

ftest('worker: image bytes survive base64 and unused images are dropped; measured values replace declared ones', async () => {
  const imgs = { ...defaultImages(), i2: makeJpeg(50, 40) };
  const meta = makeMeta({ submissionId: crypto.randomUUID() }, imgs);
  meta.images.push({ id: 'i2', type: 'image/jpeg', width: 999, height: 999, bytes: 1 }); // unused and lying
  meta.images[1].width = 5; // lies about the size of a used image
  const r = await send({ images: imgs, meta });
  assert.equal(r.res.status, 201, r.text);
  const id = r.json.id;
  const files = await tree(`submission/${id}`);
  assert.ok(!files[`submissions/${id}/images/i2.jpg`], 'unused image is not stored');
  assert.deepEqual(Buffer.from(files[`submissions/${id}/images/i1.jpg`].b64, 'base64'), Buffer.from(imgs.i1));
  assert.deepEqual(Buffer.from(files[`submissions/${id}/images/c1.webp`].b64, 'base64'), Buffer.from(imgs.c1));
  const doc = JSON.parse(Buffer.from(files[`submissions/${id}/submission.json`].b64, 'base64').toString('utf8'));
  assert.deepEqual(doc.images.map((i) => i.id), ['c1', 'i1']);
  assert.equal(doc.images[1].width, 120, 'the measured width wins');
  assert.equal(doc.images[1].bytes, imgs.i1.length);
});

ftest('worker: a hostile title cannot ping, link or close the code fence in the PR', async () => {
  const meta = makeMeta({ submissionId: crypto.randomUUID(), title: 'Hi @octocat see #123 and owner/repo#5 ``` break' });
  const r = await send({ meta });
  assert.equal(r.res.status, 201, r.text);
  const pr = (await state()).pulls[0];
  assert.ok(!pr.title.includes('@') && !/#\d/.test(pr.title), pr.title);
  assert.equal((pr.body.match(/```/g) || []).length, 2, 'only our own fence');
});

// ---- idempotency --------------------------------------------------------------------

ftest('worker: the same submissionId twice returns the same PR with replay:true', async () => {
  const meta = makeMeta({ submissionId: crypto.randomUUID() });
  const first = await send({ meta });
  assert.equal(first.res.status, 201);
  const second = await send({ meta });
  assert.equal(second.res.status, 200);
  assert.equal(second.json.replay, true);
  assert.equal(second.json.prNumber, first.json.prNumber);
  assert.equal(second.json.prUrl, first.json.prUrl);
  const st = await state();
  assert.equal(st.pulls.length, 1);
  assert.equal(Object.keys(st.refs).filter((k) => k.startsWith('heads/submission/')).length, 1);
});

ftest('worker: a 422 on branch/PR creation is treated as a replay', async () => {
  const meta = makeMeta({ submissionId: crypto.randomUUID() });
  const first = await send({ meta });
  assert.equal(first.res.status, 201);
  // the look-up before creating misses once (parallel retry), so ref and PR creation both answer 422
  await control({ op: 'inject', method: 'GET', path: '^/pulls', status: 200, body: [], times: 1 });
  const second = await send({ meta });
  assert.equal(second.res.status, 200, second.text);
  assert.equal(second.json.replay, true);
  assert.equal(second.json.prNumber, first.json.prNumber);
  assert.equal((await state()).pulls.length, 1);
});

// ---- abuse caps ---------------------------------------------------------------------

ftest('worker: open-PR cap closes submissions', async () => {
  await control({ op: 'seedPulls', count: 3 });
  let r = await send({ env: baseEnv({ MAX_OPEN_PRS: '3' }) });
  assert.equal(r.res.status, 503);
  assert.equal(r.json.code, 'closed');
  assert.ok(Number(r.res.headers.get('retry-after')) > 0);
  r = await send({ env: baseEnv({ MAX_OPEN_PRS: '4' }) });
  assert.equal(r.res.status, 201, r.text);
  r = await send({ env: baseEnv({ MAX_OPEN_PRS: '0' }) });
  assert.equal(r.res.status, 201, '0 disables the cap');
  await control({ op: 'inject', method: 'GET', path: '^/search', status: 403, body: { message: 'rate limited' }, times: 5 });
  r = await send({ env: baseEnv({ MAX_OPEN_PRS: '3' }) });
  assert.equal(r.res.status, 201, 'a failing search never blocks submissions');
});

ftest('worker: daily cap and per-visitor cap, refunded when a submission fails', async () => {
  const env = baseEnv({ DAILY_LIMIT: '2' });
  assert.equal((await send({ env })).res.status, 201);
  assert.equal((await send({ env })).res.status, 201);
  let r = await send({ env });
  assert.equal(r.res.status, 503);
  assert.equal(r.json.code, 'closed');
  assert.ok(Number(r.res.headers.get('retry-after')) > 0, 'a daily-cap 503 says when to come back');

  const env2 = baseEnv({ IP_LIMIT_PER_HOUR: '2', DAILY_LIMIT: '100' });
  const ip = (a) => ({ 'CF-Connecting-IP': a });
  assert.equal((await send({ env: env2, headers: ip('203.0.113.7') })).res.status, 201);
  assert.equal((await send({ env: env2, headers: ip('203.0.113.7') })).res.status, 201);
  r = await send({ env: env2, headers: ip('203.0.113.7') });
  assert.equal(r.res.status, 429);
  assert.equal(r.json.code, 'rate_limited');
  assert.ok(Number(r.res.headers.get('retry-after')) > 0);
  assert.ok(r.json.retryAfter > 0);
  assert.equal((await send({ env: env2, headers: ip('203.0.113.8') })).res.status, 201, 'another visitor is unaffected');
  for (let i = 0; i < 3; i++) assert.equal((await send({ env: env2 })).res.status, 201, 'no CF-Connecting-IP (local dev): no per-visitor cap');
  for (const row of env2.LIMITER.rows.keys()) assert.ok(!row.includes('203.0.113'), 'raw IPs are never stored');

  // refund: the only slot is not lost to a failed attempt
  const env3 = baseEnv({ DAILY_LIMIT: '1' });
  await control({ op: 'inject', method: 'POST', path: '/git/commits$', status: 500, body: { message: 'x' }, times: 2 });
  assert.equal((await send({ env: env3 })).res.status, 500);
  assert.equal((await send({ env: env3 })).res.status, 201, 'the failed attempt gave its slot back');
});

// ---- GitHub failures --------------------------------------------------------------------

ftest('worker: GitHub failures are generic for the contributor, detailed only in the log, and never leak secrets', async () => {
  const check = async (inject, status, code) => {
    await control({ op: 'reset' });
    await control({ op: 'inject', times: -1, ...inject });
    const r = await send({});
    assert.equal(r.res.status, status, `${JSON.stringify(inject)}: ${r.text}`);
    assert.equal(r.json.code, code);
    const everything = r.text + JSON.stringify([...r.res.headers]) + r.logs.join('\n');
    assert.ok(!r.text.includes('FAKE_GH_SECRET_MARKER'), 'GitHub bodies never reach the browser');
    assert.ok(!everything.includes('ghs_'), 'installation tokens never leak');
    assert.ok(!everything.includes('BEGIN PRIVATE KEY') && !everything.includes(privateKey.split('\n')[1]), 'the key never leaks');
    return r;
  };
  await check({ method: 'POST', path: '/git/blobs$', status: 500 }, 500, 'server');
  await check({ method: 'POST', path: '/git/trees$', status: 500 }, 500, 'server');
  await check({ method: 'GET', path: '/branches/main$', status: 401 }, 500, 'server');
  await check({ method: 'POST', path: '/access_tokens$', status: 401 }, 500, 'server');
  await check({ method: 'POST', path: '/access_tokens$', status: 404 }, 500, 'server');
  let r = await check({ method: 'POST', path: '/git/refs$', status: 429, headers: { 'retry-after': '42' } }, 429, 'rate_limited');
  assert.equal(r.res.headers.get('retry-after'), '42');
  r = await check({ method: 'POST', path: '/pulls$', status: 403, headers: { 'x-ratelimit-remaining': '0' } }, 429, 'rate_limited');
  assert.ok(Number(r.res.headers.get('retry-after')) > 0);
  assert.ok((await state()).refs['heads/main'], 'main is untouched');
  assert.ok(!Object.keys((await state()).refs).some((k) => k.startsWith('heads/submission/')), 'no orphan branch after a failed PR');
});

ftest('worker: one transient 5xx is retried', async () => {
  await control({ op: 'inject', method: 'POST', path: '/git/blobs$', status: 502, body: { message: 'bad gateway' }, times: 1 });
  const r = await send({});
  assert.equal(r.res.status, 201, r.text);
  await control({ op: 'inject', dropConnection: true, method: 'POST', path: '/git/trees$', times: 1 });
  assert.equal((await send({})).res.status, 201, 'a dropped connection is retried once');
});

ftest('worker: a stale installation token is never reused (a fresh one per request)', async () => {
  await send({});
  await control({ op: 'expireTokens' });
  const r = await send({});
  assert.equal(r.res.status, 201, r.text);
  assert.equal((await state()).tokensIssued >= 2, true);
});

ftest('worker: Turnstile is optional and enforced when TURNSTILE_SECRET is set', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://challenges.cloudflare.com/')) {
      seen.push(String(init.body));
      return Response.json({ success: /response=good/.test(String(init.body)) });
    }
    return realFetch(url, init);
  };
  try {
    const env = baseEnv({ TURNSTILE_SECRET: 'test-turnstile-secret' });
    assert.equal((await send({ env })).res.status, 403, 'token missing');
    assert.equal((await send({ env, fields: { 'cf-turnstile-response': 'bad' } })).res.status, 403);
    assert.equal((await state()).requests.length, 0, 'no GitHub calls after a failed challenge');
    const ok = await send({ env, fields: { 'cf-turnstile-response': 'good' } });
    assert.equal(ok.res.status, 201, ok.text);
    assert.match(seen.at(-1), /secret=test-turnstile-secret/);
    assert.equal((await send({ fields: {} })).res.status, 201, 'without a secret there is no check');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('teardown: stop the fake GitHub', async () => {
  if (fake) await fake.close();
});
