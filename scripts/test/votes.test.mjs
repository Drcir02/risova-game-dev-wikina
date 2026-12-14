// Offline tests for the vote endpoints. The real `Votes` Durable Object class runs against a small in-memory stand-in
// for Cloudflare's `ctx.storage.sql` that understands exactly the statements sqlStore() issues (an unknown statement
// throws, so the stand-in and the code cannot drift apart silently). The article list is a stubbed fetch. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import worker from '../../worker/src/index.js';
import { Votes, resetVotesMemory, SLUGS_TTL_MS } from '../../worker/src/votes.js';

if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
const ORIGIN = 'https://wiki.test';
const SITE = 'https://site.test/wiki';
const SLUGS = ['alpha-article', 'beta-article', 'gamma-1'];

function fakeSql() {
  const t = { votes: new Map(), counts: new Map(), counters: new Map(), meta: new Map() };
  const stats = { exec: 0 };
  const rows = (a) => ({ toArray: () => a });
  const exec = (q, ...a) => {
    stats.exec++;
    const s = q.replace(/\s+/g, ' ').trim();
    if (/^CREATE (TABLE|INDEX) IF NOT EXISTS /.test(s)) return rows([]);
    if (s === 'SELECT value FROM votes WHERE slug = ? AND voter = ?') { const r = t.votes.get(`${a[0]}|${a[1]}`); return rows(r ? [{ value: r.value }] : []); }
    if (s.startsWith('INSERT INTO votes (slug, voter, value, ts)')) { t.votes.set(`${a[0]}|${a[1]}`, { slug: a[0], voter: a[1], value: a[2], ts: a[3] }); return rows([]); }
    if (s === 'DELETE FROM votes WHERE slug = ? AND voter = ?') { t.votes.delete(`${a[0]}|${a[1]}`); return rows([]); }
    if (s === 'SELECT up, down FROM counts WHERE slug = ?') { const r = t.counts.get(a[0]); return rows(r ? [r] : []); }
    if (s.startsWith('INSERT INTO counts (slug, up, down)')) { t.counts.set(a[0], { up: a[1], down: a[2] }); return rows([]); }
    if (s === 'SELECT slug, up, down FROM counts WHERE up > 0 OR down > 0') return rows([...t.counts].filter(([, v]) => v.up > 0 || v.down > 0).map(([slug, v]) => ({ slug, ...v })));
    if (s === 'SELECT n, exp FROM counters WHERE k = ?') { const r = t.counters.get(a[0]); return rows(r ? [r] : []); }
    if (s.startsWith('INSERT INTO counters (k, n, exp)')) { t.counters.set(a[0], { n: a[1], exp: a[2] }); return rows([]); }
    if (s === 'DELETE FROM counters WHERE exp <= ?') { for (const [k, v] of t.counters) if (v.exp <= a[0]) t.counters.delete(k); return rows([]); }
    if (s === 'SELECT v FROM meta WHERE k = ?') { const r = t.meta.get(a[0]); return rows(r === undefined ? [] : [{ v: r }]); }
    if (s.startsWith('INSERT INTO meta (k, v)')) { t.meta.set(a[0], a[1]); return rows([]); }
    throw new Error(`fake sql: unsupported statement: ${s}`);
  };
  return { sql: { exec }, t, stats };
}

function makeEnv(over = {}) {
  const f = fakeSql();
  let inTx = 0;
  const obj = new Votes({ storage: { sql: f.sql, transactionSync: (fn) => { inTx++; try { return fn(); } finally { inTx--; } } } });
  const ns = { idFromName: (n) => n, get: () => ({ fetch: (url, init) => obj.fetch(new Request(url, init)) }), inTx: () => inTx };
  return { ALLOWED_ORIGIN: ORIGIN, SITE_URL: SITE, VOTES: ns, VOTE_SALT: 'salt-one', ...over, _f: f };
}

/** Stub the article list. Returns { calls, fail(bool), restore() }. */
function stubSite(slugs = SLUGS) {
  const real = globalThis.fetch;
  const s = { calls: 0, failing: false, slugs, restore: () => { globalThis.fetch = real; } };
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `${SITE}/content/articles.json`, 'only the article list is fetched');
    s.calls++;
    if (s.failing) throw new Error('network down');
    return Response.json({ articles: s.slugs.map((slug) => ({ slug, title: 'x' })) });
  };
  return s;
}

async function call(env, method, path, { body, ip = '198.51.100.1', ua = 'UA-1', origin = ORIGIN, headers = {}, raw } = {}) {
  const h = { 'CF-Connecting-IP': ip, 'User-Agent': ua, ...headers };
  if (origin) h.Origin = origin;
  let payload = raw;
  if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  const res = await worker.fetch(new Request(`https://worker.test${path}`, { method, headers: h, body: payload }), env, {});
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { res, json, text };
}
const vote = (env, slug, value, o = {}) => call(env, 'POST', '/vote', { body: { slug, value }, ...o });
const mine = (env, slug, o = {}) => call(env, 'GET', `/votes?slug=${slug}`, o);

async function withSite(fn, slugs) {
  resetVotesMemory();
  const site = stubSite(slugs);
  try { await fn(site); } finally { site.restore(); resetVotesMemory(); }
}

test('votes: up, down, switch, remove and idempotence adjust the counts', () => withSite(async () => {
  const env = makeEnv();
  let r = await vote(env, 'alpha-article', 1);
  assert.equal(r.res.status, 200, r.text);
  assert.deepEqual({ ok: r.json.ok, slug: r.json.slug, up: r.json.up, down: r.json.down, mine: r.json.mine }, { ok: true, slug: 'alpha-article', up: 1, down: 0, mine: 1 });
  r = await vote(env, 'alpha-article', 1);
  assert.deepEqual([r.json.up, r.json.down, r.json.mine], [1, 0, 1], 'the same vote twice counts once');
  r = await vote(env, 'alpha-article', 1, { ip: '203.0.113.5' });
  assert.deepEqual([r.json.up, r.json.down], [2, 0], 'another voter adds one');
  r = await vote(env, 'alpha-article', -1);
  assert.deepEqual([r.json.up, r.json.down, r.json.mine], [1, 1, -1], 'switching moves the vote');
  r = await mine(env, 'alpha-article');
  assert.deepEqual(r.json, { ok: true, slug: 'alpha-article', up: 1, down: 1, mine: -1 });
  r = await mine(env, 'alpha-article', { ip: '192.0.2.77' });
  assert.deepEqual([r.json.up, r.json.down, r.json.mine], [1, 1, 0], 'a stranger sees mine = 0');
  r = await vote(env, 'beta-article', -1);
  assert.deepEqual([r.json.up, r.json.down], [0, 1]);
  r = await call(env, 'GET', '/votes');
  assert.deepEqual(r.json, { ok: true, votes: { 'alpha-article': { up: 1, down: 1 }, 'beta-article': { up: 0, down: 1 } } });
  r = await vote(env, 'alpha-article', 0);
  assert.deepEqual([r.json.up, r.json.down, r.json.mine], [1, 0, 0], 'remove drops my vote');
  r = await vote(env, 'alpha-article', 0);
  assert.deepEqual([r.json.up, r.json.down, r.json.mine], [1, 0, 0], 'removing twice is harmless');
  await vote(env, 'alpha-article', 1, { ip: '203.0.113.5' });
  await vote(env, 'alpha-article', 0, { ip: '203.0.113.5' });
  await vote(env, 'beta-article', 0);
  r = await call(env, 'GET', '/votes');
  assert.deepEqual(r.json, { ok: true, votes: {} }, 'articles without votes are left out');
  assert.equal(env._f.t.votes.size, 0, 'removed votes leave no rows');
  assert.equal(env.VOTES.inTx(), 0);
}));

test('votes: errors 400 / 404 / 413 / 403 / 503 and the codes', () => withSite(async () => {
  const env = makeEnv();
  const bad = [
    ['value 2', { slug: 'alpha-article', value: 2 }], ['value string', { slug: 'alpha-article', value: '1' }], ['value true', { slug: 'alpha-article', value: true }],
    ['value missing', { slug: 'alpha-article' }], ['slug missing', { value: 1 }], ['slug upper', { slug: 'Alpha', value: 1 }],
    ['slug 81 chars', { slug: 'a'.repeat(81), value: 1 }], ['slug path', { slug: '../x', value: 1 }], ['slug number', { slug: 5, value: 1 }], ['array', [1]], ['null', null],
  ];
  for (const [name, body] of bad) {
    const r = await call(env, 'POST', '/vote', { raw: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    assert.equal(r.res.status, 400, name);
    assert.deepEqual([r.json.ok, r.json.code], [false, 'bad_request'], name);
  }
  let r = await call(env, 'POST', '/vote', { raw: '{ nope', headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.res.status, 400);
  r = await call(env, 'POST', '/vote', { raw: '{"slug":"alpha-article","value":1}', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(r.res.status, 400, 'not JSON content type');
  r = await mine(env, 'Bad_Slug');
  assert.equal(r.res.status, 400);
  assert.equal(r.json.code, 'bad_request');

  r = await vote(env, 'no-such-article', 1);
  assert.equal(r.res.status, 404);
  assert.equal(r.json.code, 'unknown_article');

  r = await call(env, 'POST', '/vote', { raw: JSON.stringify({ slug: 'alpha-article', value: 1, pad: 'x'.repeat(600) }), headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.res.status, 413, 'body over 512 bytes (real Content-Length)');
  r = await call(env, 'POST', '/vote', { raw: '{}', headers: { 'Content-Type': 'application/json', 'Content-Length': '99999' } });
  assert.equal(r.res.status, 413, 'declared length over the cap');

  r = await vote(env, 'alpha-article', 1, { origin: 'https://evil.example' });
  assert.equal(r.res.status, 403);
  assert.equal(r.res.headers.get('access-control-allow-origin'), null);
  r = await vote(env, 'alpha-article', 1, { origin: null });
  assert.equal(r.res.status, 403, 'a vote without Origin is refused');
  r = await vote(makeEnv({ ALLOWED_ORIGIN: '*' }), 'alpha-article', 1);
  assert.equal(r.res.status, 403, 'a wildcard is not honoured');

  for (const v of ['1', 'true', 'yes']) {
    const p = makeEnv({ PAUSED: v });
    r = await vote(p, 'alpha-article', 1);
    assert.equal(r.res.status, 503, v);
    assert.equal(r.json.code, 'closed');
    assert.equal((await mine(p, 'alpha-article')).res.status, 503, 'reads are closed too');
  }
  assert.equal((await vote(makeEnv({ PAUSED: '0' }), 'alpha-article', 1)).res.status, 200);

  r = await call(env, 'GET', '/vote');
  assert.equal(r.res.status, 405);
  r = await call(env, 'POST', '/votes', { body: { slug: 'alpha-article', value: 1 } });
  assert.equal(r.res.status, 405);
  const noDo = makeEnv({ VOTES: undefined });
  r = await vote(noDo, 'alpha-article', 1);
  assert.equal(r.res.status, 503, 'no Durable Object binding: unavailable, not a crash');
  assert.equal(env._f.t.votes.size, 0, 'nothing was written by any rejected request');
}));

test('votes: CORS on every response, preflight for GET/POST, Retry-After exposed', () => withSite(async () => {
  const env = makeEnv({ VOTE_VOTER_PER_HOUR: '1' });
  const pre = await call(env, 'OPTIONS', '/vote', { headers: { 'Access-Control-Request-Method': 'POST' } });
  assert.equal(pre.res.status, 204);
  assert.equal(pre.res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(pre.res.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
  assert.equal(pre.res.headers.get('access-control-allow-headers'), 'Content-Type');
  assert.equal((await call(env, 'OPTIONS', '/vote', { origin: 'https://evil.example' })).res.status, 403);
  const seen = [
    await vote(env, 'alpha-article', 1), await vote(env, 'alpha-article', -1), await vote(env, 'nope-x', 1), await vote(env, 'alpha-article', 5),
    await mine(env, 'alpha-article'), await call(env, 'GET', '/votes'), pre,
    await vote(makeEnv({ PAUSED: '1' }), 'alpha-article', 1), await vote(env, 'alpha-article', 1, { origin: 'https://evil.example' }),
  ];
  assert.deepEqual(seen.map((x) => x.res.status), [200, 429, 404, 400, 200, 200, 204, 503, 403]);
  for (const x of seen) assert.equal(x.res.headers.get('access-control-expose-headers'), 'Retry-After');
  for (const x of seen.slice(0, 8)) {
    assert.equal(x.res.headers.get('access-control-allow-origin'), ORIGIN, 'never *');
    assert.equal(x.res.headers.get('vary'), 'Origin');
    assert.equal(x.res.headers.get('cache-control') ?? 'no-store', 'no-store');
  }
  assert.ok(Number(seen[1].res.headers.get('retry-after')) > 0, '429 carries Retry-After');
  assert.equal(seen[1].json.code, 'rate_limited');
  const get = await call(env, 'GET', '/votes', { origin: null });
  assert.equal(get.res.status, 200, 'a plain GET without Origin works');
  assert.equal(get.res.headers.get('access-control-allow-origin'), null);
}));

test('votes: the article list is cached for 5 minutes, refreshed after, and survives a failed fetch', () => withSite(async (site) => {
  const env = makeEnv();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    assert.equal((await vote(env, 'alpha-article', 1)).res.status, 200);
    assert.equal((await vote(env, 'beta-article', 1)).res.status, 200);
    assert.equal(site.calls, 1, 'one fetch for many votes');
    assert.ok(env._f.t.meta.has('slugs'), 'the list is kept in the Durable Object too');

    resetVotesMemory(); // a new Worker isolate: it reads the Durable Object copy, not the site
    assert.equal((await vote(env, 'gamma-1', 1)).res.status, 200);
    assert.equal(site.calls, 1);

    now += SLUGS_TTL_MS + 1000;
    site.slugs = ['alpha-article', 'delta-new'];
    assert.equal((await vote(env, 'delta-new', 1)).res.status, 200, 'a new article is accepted after the cache expires');
    assert.equal(site.calls, 2);
    assert.equal((await vote(env, 'beta-article', 1, { ip: '203.0.113.9' })).res.status, 404, 'an unpublished article is refused after refresh');

    now += SLUGS_TTL_MS + 1000;
    site.failing = true;
    assert.equal((await vote(env, 'alpha-article', -1)).res.status, 200, 'fetch failed: stale list in memory is used');
    resetVotesMemory();
    assert.equal((await vote(env, 'alpha-article', 1)).res.status, 200, 'fetch failed and no memory: the Durable Object copy is used');
    assert.equal((await vote(env, 'zzz-unknown', 1)).res.status, 404, 'stale list still rejects unknown slugs');

    const fresh = makeEnv();
    resetVotesMemory();
    const r = await vote(fresh, 'alpha-article', 1);
    assert.equal(r.res.status, 503, 'no list at all: unavailable instead of accepting anything');
    assert.equal(r.json.code, 'unavailable');
    assert.equal(fresh._f.t.votes.size, 0);
  } finally {
    Date.now = realNow;
  }
}));

test('votes: the voter is a salted hash, the raw IP is never stored, one vote per voter', () => withSite(async () => {
  const env = makeEnv();
  const ip = '198.51.100.123';
  await vote(env, 'alpha-article', 1, { ip, ua: 'Mozilla/5.0 Test' });
  const dump = JSON.stringify([...env._f.t.votes], null).concat(JSON.stringify([...env._f.t.counters]), JSON.stringify([...env._f.t.counts]), JSON.stringify([...env._f.t.meta]));
  assert.ok(!dump.includes(ip) && !dump.includes('198.51.100') && !dump.includes('Mozilla'), 'no raw IP or User-Agent anywhere in storage');
  const [row] = env._f.t.votes.values();
  assert.equal(row.voter, crypto.createHash('sha256').update(`salt-one|${ip}|Mozilla/5.0 Test`).digest('hex').slice(0, 32));

  // same IP and UA with a different salt is a different voter; a different UA too
  const other = makeEnv({ VOTE_SALT: 'salt-two' });
  await vote(other, 'alpha-article', 1, { ip, ua: 'Mozilla/5.0 Test' });
  assert.notEqual([...other._f.t.votes.values()][0].voter, row.voter);
  await vote(env, 'alpha-article', 1, { ip, ua: 'Other Browser' });
  assert.equal(env._f.t.votes.size, 2, 'another User-Agent is another voter');
  await vote(env, 'alpha-article', -1, { ip, ua: 'Mozilla/5.0 Test' });
  assert.equal(env._f.t.votes.size, 2, 'switching rewrites the row instead of adding one');

  const noSalt = makeEnv({ VOTE_SALT: undefined });
  assert.equal((await vote(noSalt, 'alpha-article', 1)).res.status, 200, 'a missing VOTE_SALT falls back to a built-in string');
  assert.ok(![...noSalt._f.t.votes.values()][0].voter.includes('no-ip'));
}));

test('votes: per-voter hourly cap, daily cap and stored-row cap; idempotent calls are free', () => withSite(async () => {
  const env = makeEnv({ VOTE_VOTER_PER_HOUR: '3' });
  for (const v of [1, -1, 0]) assert.equal((await vote(env, 'alpha-article', v)).res.status, 200);
  let r = await vote(env, 'alpha-article', 1);
  assert.equal(r.res.status, 429);
  assert.equal(r.json.code, 'rate_limited');
  assert.ok(Number(r.res.headers.get('retry-after')) > 0 && Number(r.res.headers.get('retry-after')) <= 3600);
  r = await vote(env, 'alpha-article', 0);
  assert.equal(r.res.status, 200, 'repeating the current state costs nothing and is still allowed');
  assert.equal((await vote(env, 'alpha-article', 1, { ip: '203.0.113.50' })).res.status, 200, 'another voter is unaffected');
  assert.equal((await mine(env, 'alpha-article')).res.status, 200, 'reads are never rate limited');

  const daily = makeEnv({ VOTE_DAILY_CAP: '2' });
  assert.equal((await vote(daily, 'alpha-article', 1, { ip: '203.0.113.1' })).res.status, 200);
  assert.equal((await vote(daily, 'alpha-article', 1, { ip: '203.0.113.2' })).res.status, 200);
  r = await vote(daily, 'alpha-article', 1, { ip: '203.0.113.3' });
  assert.equal(r.res.status, 429);
  assert.ok(Number(r.res.headers.get('retry-after')) > 0);
  assert.deepEqual(((await mine(daily, 'alpha-article')).json.up), 2, 'reads still work when the day is full');
  assert.equal((await vote(daily, 'alpha-article', 1, { ip: '203.0.113.2' })).res.status, 200, 'an unchanged vote does not need quota');

  const full = makeEnv({ VOTE_MAX_ROWS: '2' });
  assert.equal((await vote(full, 'alpha-article', 1, { ip: '203.0.113.1' })).res.status, 200);
  assert.equal((await vote(full, 'beta-article', 1, { ip: '203.0.113.1' })).res.status, 200);
  r = await vote(full, 'gamma-1', 1, { ip: '203.0.113.2' });
  assert.equal(r.res.status, 503, 'row cap reached: no new voter rows');
  assert.equal(r.json.code, 'closed');
  assert.equal((await vote(full, 'alpha-article', -1, { ip: '203.0.113.1' })).res.status, 200, 'existing votes can still be changed');
  assert.equal((await vote(full, 'alpha-article', 0, { ip: '203.0.113.1' })).res.status, 200, 'and removed');
  assert.equal((await vote(full, 'gamma-1', 1, { ip: '203.0.113.2' })).res.status, 200, 'which frees a slot');
  assert.equal(full._f.t.votes.size, 2);
}));

test('votes: the hot path stays small (a vote is a handful of SQL calls, no scans)', () => withSite(async () => {
  const env = makeEnv();
  await vote(env, 'alpha-article', 1); // warms the list
  const before = env._f.stats.exec;
  await vote(env, 'alpha-article', -1);
  assert.ok(env._f.stats.exec - before <= 12, `SQL calls for one vote: ${env._f.stats.exec - before}`);
}));
