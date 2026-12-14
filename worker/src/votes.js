// Anonymous article votes (up / down), Workers Free plan friendly.
//
//   GET  /votes               -> { ok, votes: { <slug>: { up, down } } }   (only articles with at least one vote)
//   GET  /votes?slug=<slug>   -> { ok, slug, up, down, mine }               (mine: 1, -1 or 0)
//   POST /vote  {"slug","value"}  value 1 | -1 | 0 (remove)  -> { ok, slug, up, down, mine }
//
// Identity is anonymous: voter = first 32 hex chars of SHA-256(VOTE_SALT | IP | User-Agent). The raw IP is never stored.
// One vote per voter per article. All state lives in ONE SQLite-backed Durable Object ("Votes", instance "votes").
// The hot path touches a handful of rows by primary key; counts are kept in their own table (no scans, no JSON work).
//
// Variables: SITE_URL (where content/articles.json lives), VOTE_DAILY_CAP (default 5000 writes a day), VOTE_VOTER_PER_HOUR
// (default 60), VOTE_MAX_ROWS (default 200000 stored votes). Secret: VOTE_SALT.

export const SLUG_RE = /^[a-z0-9-]{1,80}$/;
export const DEFAULT_SITE_URL = 'https://drcir02.github.io/risova-game-dev-wikina';
export const SLUGS_TTL_MS = 5 * 60 * 1000;
const FALLBACK_SALT = 'wiki-votes-default-salt-v1'; // used only until the owner sets VOTE_SALT
const BODY_MAX = 512;
const NEVER = 9007199254740991;

// ---------------------------------------------------------------------------
// Durable Object core. `store` is synchronous (the DO's SQL is), so one vote() call is atomic.
// ---------------------------------------------------------------------------

export class VotesCore {
  /**
   * store: tx(fn), getVote(slug, voter) -> value|undefined, putVote(slug, voter, value, now), delVote(slug, voter),
   *   getCounts(slug) -> {up, down}, putCounts(slug, up, down), allCounts() -> [{slug, up, down}],
   *   getCounter(k) -> {n, exp}|undefined, putCounter(k, n, exp), purge(now), getMeta(k), putMeta(k, v)
   */
  constructor(store) {
    this.store = store;
  }

  read({ slug, voter }) {
    const { up, down } = this.store.getCounts(slug);
    const mine = voter ? this.store.getVote(slug, voter) || 0 : 0;
    return { ok: true, slug, up, down, mine };
  }

  all() {
    const votes = {};
    for (const r of this.store.allCounts()) if (r.up > 0 || r.down > 0) votes[r.slug] = { up: r.up, down: r.down };
    return { ok: true, votes };
  }

  /** Set the caller's vote for a slug to value (1, -1, 0). Returns the new state or { ok:false, reason, retryAfter }. */
  vote({ slug, voter, value, now, dailyCap, voterLimit, maxRows }) {
    return this.store.tx(() => {
      const prev = this.store.getVote(slug, voter) || 0;
      if (prev === value) return this.read({ slug, voter }); // idempotent: no write, no quota used

      this.store.purge(now);
      const day = new Date(now);
      const dayKey = `d:${day.toISOString().slice(0, 10)}`;
      const dayEnd = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
      const dayRow = this.store.getCounter(dayKey);
      if (dailyCap > 0 && dayRow && dayRow.n >= dailyCap) {
        return { ok: false, reason: 'daily', retryAfter: Math.max(1, Math.ceil((dayEnd - now) / 1000)) };
      }
      const windowMs = 3600 * 1000;
      const w = Math.floor(now / windowMs);
      const vKey = `v:${voter}:${w}`;
      const vEnd = (w + 1) * windowMs;
      const vRow = this.store.getCounter(vKey);
      if (voterLimit > 0 && vRow && vRow.n >= voterLimit) {
        return { ok: false, reason: 'voter', retryAfter: Math.max(1, Math.ceil((vEnd - now) / 1000)) };
      }
      const rowsRow = this.store.getCounter('rows');
      const rows = rowsRow ? rowsRow.n : 0;
      if (prev === 0 && value !== 0 && maxRows > 0 && rows >= maxRows) return { ok: false, reason: 'full', retryAfter: 3600 };

      const c = this.store.getCounts(slug);
      const up = c.up + (value === 1 ? 1 : 0) - (prev === 1 ? 1 : 0);
      const down = c.down + (value === -1 ? 1 : 0) - (prev === -1 ? 1 : 0);
      if (value === 0) this.store.delVote(slug, voter);
      else this.store.putVote(slug, voter, value, now);
      this.store.putCounts(slug, Math.max(0, up), Math.max(0, down));
      this.store.putCounter('rows', Math.max(0, rows + (prev === 0 ? 1 : 0) - (value === 0 ? 1 : 0)), NEVER);
      this.store.putCounter(dayKey, (dayRow ? dayRow.n : 0) + 1, dayEnd);
      this.store.putCounter(vKey, (vRow ? vRow.n : 0) + 1, vEnd);
      return { ok: true, slug, up: Math.max(0, up), down: Math.max(0, down), mine: value };
    });
  }

  getSlugs() {
    const raw = this.store.getMeta('slugs');
    if (!raw) return { ok: true, slugs: null, at: 0 };
    try {
      const j = JSON.parse(raw);
      return { ok: true, slugs: j.slugs, at: j.at };
    } catch {
      return { ok: true, slugs: null, at: 0 };
    }
  }

  putSlugs({ slugs, at }) {
    this.store.putMeta('slugs', JSON.stringify({ slugs, at }));
    return { ok: true };
  }
}

export function sqlStore(sql, transactionSync) {
  sql.exec('CREATE TABLE IF NOT EXISTS votes (slug TEXT NOT NULL, voter TEXT NOT NULL, value INTEGER NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (slug, voter))');
  sql.exec('CREATE TABLE IF NOT EXISTS counts (slug TEXT PRIMARY KEY, up INTEGER NOT NULL, down INTEGER NOT NULL)');
  sql.exec('CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)');
  sql.exec('CREATE INDEX IF NOT EXISTS counters_exp ON counters (exp)');
  sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  const one = (rows) => (rows.length ? rows[0] : undefined);
  return {
    tx: (fn) => transactionSync(fn),
    getVote(slug, voter) {
      const r = one(sql.exec('SELECT value FROM votes WHERE slug = ? AND voter = ?', slug, voter).toArray());
      return r ? Number(r.value) : undefined;
    },
    putVote(slug, voter, value, now) {
      sql.exec('INSERT INTO votes (slug, voter, value, ts) VALUES (?, ?, ?, ?) ON CONFLICT(slug, voter) DO UPDATE SET value = excluded.value, ts = excluded.ts', slug, voter, value, now);
    },
    delVote(slug, voter) {
      sql.exec('DELETE FROM votes WHERE slug = ? AND voter = ?', slug, voter);
    },
    getCounts(slug) {
      const r = one(sql.exec('SELECT up, down FROM counts WHERE slug = ?', slug).toArray());
      return r ? { up: Number(r.up), down: Number(r.down) } : { up: 0, down: 0 };
    },
    putCounts(slug, up, down) {
      sql.exec('INSERT INTO counts (slug, up, down) VALUES (?, ?, ?) ON CONFLICT(slug) DO UPDATE SET up = excluded.up, down = excluded.down', slug, up, down);
    },
    allCounts() {
      return sql.exec('SELECT slug, up, down FROM counts WHERE up > 0 OR down > 0').toArray().map((r) => ({ slug: String(r.slug), up: Number(r.up), down: Number(r.down) }));
    },
    getCounter(k) {
      const r = one(sql.exec('SELECT n, exp FROM counters WHERE k = ?', k).toArray());
      return r ? { n: Number(r.n), exp: Number(r.exp) } : undefined;
    },
    putCounter(k, n, exp) {
      sql.exec('INSERT INTO counters (k, n, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n, exp = excluded.exp', k, n, exp);
    },
    purge(now) {
      sql.exec('DELETE FROM counters WHERE exp <= ?', now);
    },
    getMeta(k) {
      const r = one(sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray());
      return r ? String(r.v) : undefined;
    },
    putMeta(k, v) {
      sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
    },
  };
}

/** The Durable Object class (declared in wrangler.toml with new_sqlite_classes, migration tag v2). */
export class Votes {
  constructor(state) {
    this.core = new VotesCore(sqlStore(state.storage.sql, (fn) => state.storage.transactionSync(fn)));
  }

  async fetch(request) {
    let b;
    try {
      b = await request.json();
    } catch {
      return Response.json({ ok: false }, { status: 400 });
    }
    const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
    const int = (v) => (Number.isFinite(v) ? Math.floor(v) : 0);
    if (b.op === 'all') return Response.json(this.core.all());
    if (b.op === 'slugs') return Response.json(this.core.getSlugs());
    if (b.op === 'putSlugs' && Array.isArray(b.slugs)) return Response.json(this.core.putSlugs({ slugs: b.slugs, at: int(b.at) }));
    const slug = str(b.slug, 80);
    if (!SLUG_RE.test(slug)) return Response.json({ ok: false }, { status: 400 });
    const voter = str(b.voter, 64);
    if (b.op === 'read') return Response.json(this.core.read({ slug, voter }));
    if (b.op === 'vote' && voter && (b.value === 1 || b.value === -1 || b.value === 0)) {
      return Response.json(this.core.vote({
        slug, voter, value: b.value, now: Number.isFinite(b.now) ? b.now : Date.now(),
        dailyCap: int(b.dailyCap), voterLimit: int(b.voterLimit), maxRows: int(b.maxRows),
      }));
    }
    return Response.json({ ok: false }, { status: 400 });
  }
}

// ---------------------------------------------------------------------------
// Worker side: routing helpers, voter identity, slug list.
// ---------------------------------------------------------------------------

export function isVotesPath(path) {
  return path === '/votes' || path === '/vote';
}

async function call(env, payload) {
  if (!env.VOTES) throw new Error('VOTES binding missing');
  const stub = env.VOTES.get(env.VOTES.idFromName('votes'));
  const res = await stub.fetch('https://votes.internal/', { method: 'POST', body: JSON.stringify(payload) });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return res.json();
}

let memory = { slugs: null, at: 0, key: '' };
export function resetVotesMemory() {
  memory = { slugs: null, at: 0, key: '' };
}

/** Published slugs: memory (5 min) -> fetch site -> on failure stale memory -> stale Durable Object copy -> null. */
async function publishedSlugs(env) {
  const base = String(env.SITE_URL || DEFAULT_SITE_URL).trim().replace(/\/+$/, '');
  const now = Date.now();
  if (memory.slugs && memory.key === base && now - memory.at < SLUGS_TTL_MS) return memory.slugs;

  let stored = null;
  try {
    const s = await call(env, { op: 'slugs' });
    if (s && Array.isArray(s.slugs)) stored = s;
  } catch (err) {
    console.error('Vote slug cache unavailable:', err && err.message);
  }
  if (stored && now - stored.at < SLUGS_TTL_MS) {
    memory = { slugs: new Set(stored.slugs), at: stored.at, key: base };
    return memory.slugs;
  }
  try {
    const res = await fetch(`${base}/content/articles.json`, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const data = await res.json();
    if (!data || !Array.isArray(data.articles)) throw new Error('unexpected shape');
    const slugs = data.articles.map((a) => a && a.slug).filter((s) => typeof s === 'string' && SLUG_RE.test(s));
    memory = { slugs: new Set(slugs), at: now, key: base };
    try {
      await call(env, { op: 'putSlugs', slugs, at: now });
    } catch (err) {
      console.error('Vote slug cache not saved:', err && err.message);
    }
    return memory.slugs;
  } catch (err) {
    console.error('Article list unavailable, using the stale one:', err && err.message);
    if (memory.slugs && memory.key === base) return memory.slugs;
    if (stored) return new Set(stored.slugs);
    return null;
  }
}

async function voterId(request, env, sha256Hex) {
  const ip = request.headers.get('CF-Connecting-IP') || 'no-ip';
  const ua = (request.headers.get('User-Agent') || '').slice(0, 300);
  const salt = typeof env.VOTE_SALT === 'string' && env.VOTE_SALT ? env.VOTE_SALT : FALLBACK_SALT;
  return (await sha256Hex(`${salt}|${ip}|${ua}`)).slice(0, 32);
}

const MSG = {
  closed: 'Voting is closed for the moment. Please try again later.',
  bad: 'The vote was not understood.',
  unknown: 'There is no such article.',
  tooLarge: 'The request is too big.',
  rate: 'Too many votes from your connection. Please wait a while and try again.',
  busy: 'Voting is busy right now. Please try again later.',
  server: 'The server had a problem. Please try again in a moment.',
};

/** h = { ApiError, reply, originAllowed, truthy, num, sha256Hex } from index.js. */
export async function handleVotes(request, env, path, h) {
  const { ApiError, reply, originAllowed, truthy, num, sha256Hex } = h;
  const isPost = request.method === 'POST';
  if (isPost ? path !== '/vote' : path !== '/votes') throw new ApiError(path === '/vote' || path === '/votes' ? 405 : 404, 'bad_request', 'Method not allowed.');
  if (isPost && !originAllowed(request, env)) throw new ApiError(403, 'forbidden', 'This site is not allowed to vote.');
  if (truthy(env.PAUSED)) throw new ApiError(503, 'closed', MSG.closed);

  const unavailable = () => new ApiError(503, 'unavailable', MSG.busy, 60);
  const guard = async (payload) => {
    try {
      return await call(env, payload);
    } catch (err) {
      console.error('Votes unavailable:', err && err.message);
      throw unavailable();
    }
  };

  if (!isPost) {
    const url = new URL(request.url);
    const slug = url.searchParams.get('slug');
    if (slug === null) return reply(request, env, 200, await guard({ op: 'all' }));
    if (!SLUG_RE.test(slug)) throw new ApiError(400, 'bad_request', MSG.bad);
    const voter = await voterId(request, env, sha256Hex);
    return reply(request, env, 200, await guard({ op: 'read', slug, voter }));
  }

  if (!/^application\/json\s*(;|$)/i.test(request.headers.get('Content-Type') || '')) throw new ApiError(400, 'bad_request', MSG.bad);
  const length = request.headers.get('Content-Length');
  if (length !== null && (!/^\d{1,12}$/.test(length) || Number(length) > BODY_MAX)) throw new ApiError(413, 'too_large', MSG.tooLarge);
  let text;
  try {
    text = await request.text();
  } catch {
    throw new ApiError(400, 'bad_request', MSG.bad);
  }
  if (text.length > BODY_MAX) throw new ApiError(413, 'too_large', MSG.tooLarge);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'bad_request', MSG.bad);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad_request', MSG.bad);
  const { slug, value } = body;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || (value !== 1 && value !== -1 && value !== 0)) throw new ApiError(400, 'bad_request', MSG.bad);

  const slugs = await publishedSlugs(env);
  if (!slugs) throw unavailable();
  if (!slugs.has(slug)) throw new ApiError(404, 'unknown_article', MSG.unknown);

  const voter = await voterId(request, env, sha256Hex);
  const out = await guard({
    op: 'vote', slug, voter, value, now: Date.now(),
    dailyCap: num(env.VOTE_DAILY_CAP, 5000), voterLimit: num(env.VOTE_VOTER_PER_HOUR, 60), maxRows: num(env.VOTE_MAX_ROWS, 200000),
  });
  if (!out.ok) {
    if (out.reason === 'voter') throw new ApiError(429, 'rate_limited', MSG.rate, out.retryAfter || 3600);
    throw new ApiError(out.reason === 'daily' ? 429 : 503, out.reason === 'daily' ? 'rate_limited' : 'closed', out.reason === 'daily' ? MSG.rate : MSG.closed, out.retryAfter || 3600);
  }
  return reply(request, env, 200, out);
}
