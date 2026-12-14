// Abuse counters in one SQLite-backed Durable Object (available on the Workers Free plan).
//
// One object ("global") holds two kinds of counters in a tiny table:
//   d:<UTC date>            submissions accepted today        (cap: DAILY_LIMIT, default 30)
//   i:<ip hash>:<window>    submissions per visitor and hour  (cap: IP_LIMIT_PER_HOUR, default 5)
// Only a salted hash of the IP is stored, and rows disappear when their window ends.
// A Durable Object processes one request at a time and the SQL calls below do not await, so reserve() is atomic.

export class LimiterCore {
  /** store: { get(key) -> { n, exp } | undefined, put(key, n, exp), purge(nowMs) } */
  constructor(store) {
    this.store = store;
  }

  /** Count one submission if both caps allow it. Returns { ok:true } or { ok:false, reason:'daily'|'ip', retryAfter }. */
  reserve({ ip, now, dailyLimit, ipLimit, ipWindowSec }) {
    this.store.purge(now);
    const day = new Date(now);
    const dayKey = `d:${day.toISOString().slice(0, 10)}`;
    const dayEnd = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
    const dayRow = this.store.get(dayKey);
    if (dailyLimit > 0 && dayRow && dayRow.n >= dailyLimit) {
      return { ok: false, reason: 'daily', retryAfter: Math.max(1, Math.ceil((dayEnd - now) / 1000)) };
    }
    let ipKey = null;
    let ipEnd = 0;
    if (ip && ipLimit > 0) {
      const windowMs = ipWindowSec * 1000;
      const w = Math.floor(now / windowMs);
      ipKey = `i:${ip}:${w}`;
      ipEnd = (w + 1) * windowMs;
      const row = this.store.get(ipKey);
      if (row && row.n >= ipLimit) return { ok: false, reason: 'ip', retryAfter: Math.max(1, Math.ceil((ipEnd - now) / 1000)) };
    }
    this.store.put(dayKey, (dayRow ? dayRow.n : 0) + 1, dayEnd);
    if (ipKey) {
      const row = this.store.get(ipKey);
      this.store.put(ipKey, (row ? row.n : 0) + 1, ipEnd);
    }
    return { ok: true };
  }

  /**
   * Admin login throttle. Every attempt is counted BEFORE the password is checked (so parallel guesses cannot slip
   * through), and given back with adminRelease() when the password was right. Keys: a:<ip hash>:<window> and ag:<window>.
   * Returns { ok:true } or { ok:false, reason:'ip'|'global', retryAfter }.
   */
  adminAttempt({ ip, now, ipLimit, globalLimit, ipWindowSec }) {
    this.store.purge(now);
    const ms = ipWindowSec * 1000;
    const w = Math.floor(now / ms);
    const end = (w + 1) * ms;
    const retryAfter = Math.max(1, Math.ceil((end - now) / 1000));
    const ipKey = `a:${ip || 'none'}:${w}`;
    const gKey = `ag:${w}`;
    const ipRow = this.store.get(ipKey);
    const gRow = this.store.get(gKey);
    if (ipLimit > 0 && ipRow && ipRow.n >= ipLimit) return { ok: false, reason: 'ip', retryAfter };
    if (globalLimit > 0 && gRow && gRow.n >= globalLimit) return { ok: false, reason: 'global', retryAfter };
    this.store.put(ipKey, (ipRow ? ipRow.n : 0) + 1, end);
    this.store.put(gKey, (gRow ? gRow.n : 0) + 1, end);
    return { ok: true };
  }

  /** The password was right: that attempt does not count as a failure. */
  adminRelease({ ip, now, ipWindowSec }) {
    const ms = ipWindowSec * 1000;
    const w = Math.floor(now / ms);
    for (const k of [`a:${ip || 'none'}:${w}`, `ag:${w}`]) {
      const row = this.store.get(k);
      if (row && row.n > 0) this.store.put(k, row.n - 1, row.exp);
    }
    return { ok: true };
  }

  /** Editor pull requests per hour (key ap:<window>). Returns { ok:true } or { ok:false, retryAfter }. */
  adminPrReserve({ now, ipLimit, ipWindowSec }) {
    this.store.purge(now);
    const ms = ipWindowSec * 1000;
    const w = Math.floor(now / ms);
    const end = (w + 1) * ms;
    const key = `ap:${w}`;
    const row = this.store.get(key);
    if (ipLimit > 0 && row && row.n >= ipLimit) return { ok: false, retryAfter: Math.max(1, Math.ceil((end - now) / 1000)) };
    this.store.put(key, (row ? row.n : 0) + 1, end);
    return { ok: true };
  }

  adminPrRelease({ now, ipWindowSec }) {
    const key = `ap:${Math.floor(now / (ipWindowSec * 1000))}`;
    const row = this.store.get(key);
    if (row && row.n > 0) this.store.put(key, row.n - 1, row.exp);
    return { ok: true };
  }

  /** Moderation actions (approve, reject, remove article) per hour, all together (key am:<window>). Returns { ok:true } or { ok:false, retryAfter }. */
  adminModReserve({ now, ipLimit, ipWindowSec }) {
    this.store.purge(now);
    const ms = ipWindowSec * 1000;
    const w = Math.floor(now / ms);
    const end = (w + 1) * ms;
    const key = `am:${w}`;
    const row = this.store.get(key);
    if (ipLimit > 0 && row && row.n >= ipLimit) return { ok: false, retryAfter: Math.max(1, Math.ceil((end - now) / 1000)) };
    this.store.put(key, (row ? row.n : 0) + 1, end);
    return { ok: true };
  }

  adminModRelease({ now, ipWindowSec }) {
    const key = `am:${Math.floor(now / (ipWindowSec * 1000))}`;
    const row = this.store.get(key);
    if (row && row.n > 0) this.store.put(key, row.n - 1, row.exp);
    return { ok: true };
  }

  /** Give a reservation back (the submission failed before a PR existed). */
  release({ ip, now, ipLimit, ipWindowSec }) {
    const dayKey = `d:${new Date(now).toISOString().slice(0, 10)}`;
    const dayRow = this.store.get(dayKey);
    if (dayRow && dayRow.n > 0) this.store.put(dayKey, dayRow.n - 1, dayRow.exp);
    if (ip && ipLimit > 0) {
      const ipKey = `i:${ip}:${Math.floor(now / (ipWindowSec * 1000))}`;
      const row = this.store.get(ipKey);
      if (row && row.n > 0) this.store.put(ipKey, row.n - 1, row.exp);
    }
    return { ok: true };
  }
}

function sqlStore(sql) {
  sql.exec('CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)');
  return {
    get(k) {
      const rows = sql.exec('SELECT n, exp FROM counters WHERE k = ?', k).toArray();
      return rows.length ? { n: Number(rows[0].n), exp: Number(rows[0].exp) } : undefined;
    },
    put(k, n, exp) {
      sql.exec('INSERT INTO counters (k, n, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n, exp = excluded.exp', k, n, exp);
    },
    purge(now) {
      sql.exec('DELETE FROM counters WHERE exp <= ?', now);
    },
  };
}

/** The Durable Object class (declared in wrangler.toml with new_sqlite_classes). */
export class Limiter {
  constructor(state) {
    this.core = new LimiterCore(sqlStore(state.storage.sql));
  }

  async fetch(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ ok: false }, { status: 400 });
    }
    const args = {
      ip: typeof body.ip === 'string' ? body.ip.slice(0, 64) : '',
      now: Number.isFinite(body.now) ? body.now : Date.now(),
      dailyLimit: Number(body.dailyLimit) || 0,
      ipLimit: Number(body.ipLimit) || 0,
      ipWindowSec: Math.max(60, Number(body.ipWindowSec) || 3600),
      globalLimit: Number(body.globalLimit) || 0,
    };
    if (body.op === 'adminAttempt') return Response.json(this.core.adminAttempt(args));
    if (body.op === 'adminRelease') return Response.json(this.core.adminRelease(args));
    if (body.op === 'adminPrReserve') return Response.json(this.core.adminPrReserve(args));
    if (body.op === 'adminPrRelease') return Response.json(this.core.adminPrRelease(args));
    if (body.op === 'adminModReserve') return Response.json(this.core.adminModReserve(args));
    if (body.op === 'adminModRelease') return Response.json(this.core.adminModRelease(args));
    if (body.op === 'reserve') return Response.json(this.core.reserve(args));
    if (body.op === 'release') return Response.json(this.core.release(args));
    return Response.json({ ok: false }, { status: 400 });
  }
}
