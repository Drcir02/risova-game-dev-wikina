// Moderated article submissions: Cloudflare Worker (Workers Free plan friendly).
//
//   POST /  (or /submit)   multipart/form-data  ->  validates, then opens ONE pull request on GitHub
//   OPTIONS                                      ->  CORS preflight (the site's own requests need none)
//   GET /                                        ->  health text
//   GET /votes, GET /votes?slug=, POST /vote     ->  anonymous article votes (see votes.js)
//   /admin/login|state|blob|save                 ->  password-protected site editor API (see admin.js)
//
// Nothing is published here. The PR adds only submissions/<id>/submission.json and
// submissions/<id>/images/<imgId>.<webp|jpg>; the owner merges (approve) or closes (reject), and a GitHub Action
// builds the public site from what was merged. Contract: .research/CONTRACT.md.
//
// Variables (wrangler.toml [vars] or .dev.vars):  GITHUB_APP_ID, GITHUB_INSTALLATION_ID, GITHUB_REPO ("owner/name"),
//   ALLOWED_ORIGIN, optional PAUSED, GITHUB_API_URL, GITHUB_BRANCH, DAILY_LIMIT, IP_LIMIT_PER_HOUR, MAX_OPEN_PRS.
// Secrets (wrangler secret put):  GITHUB_APP_KEY (PKCS#8 PEM), optional TURNSTILE_SECRET,
//   ADMIN_PASSWORD_HASH, ADMIN_PASSWORD_SALT, ADMIN_TOKEN_SECRET (admin API; all three or /admin/* answers 503 closed).
//
// Free plan budget: 10 ms CPU and 50 subrequests per request. Images are only sniffed (never decoded), base64 uses
// Buffer (nodejs_compat), and a submission costs about 15 to 25 subrequests.

import { Buffer } from 'node:buffer';
import {
  LIMITS, ID_RE, normalizeMeta, usedImageIds, buildStoredDoc, validateStoredDoc, deriveSlug,
} from '../../scripts/lib/schema.mjs';
import { inspectImage } from '../../scripts/lib/images.mjs';
import { ConfigError, GitHubError, apiBase, installationToken, githubClient } from './github.js';

import { isVotesPath, handleVotes } from './votes.js';
import { isAdminPath, handleAdmin } from './admin.js';

export { Limiter } from './limiter.js';
export { Votes } from './votes.js';

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const REQUEST_BYTES_MAX = LIMITS.totalImageBytesMax + LIMITS.metaBytesMax + 65536; // images + meta + multipart framing

const MSG = {
  invalid: 'The article was not accepted. Please check it and try again.',
  closed: 'Submissions are closed for the moment. Please try again later.',
  queueFull: 'Too many submissions are waiting for review right now. Please try again later.',
  daily: 'The daily limit for new submissions has been reached. Please try again tomorrow.',
  rate: 'Too many submissions from your connection. Please wait a while and try again.',
  busy: 'The server is busy. Please try again in a few minutes.',
  server: 'The server had a problem. Please try again in a moment.',
  tooLarge: 'The article is too big to send. Remove or shrink some images and try again.',
  origin: 'This site is not allowed to send submissions.',
};

class ApiError extends Error {
  constructor(status, code, message, retryAfter = null, extra = null) {
    super(message);
    this.extra = extra; // optional extra JSON fields for the answer (admin API: url of a pull request)
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      return fail(request, env, toApiError(err));
    }
  },
};

// ---------------------------------------------------------------------------
// Routing, CORS, responses
// ---------------------------------------------------------------------------

async function route(request, env, ctx) {
  const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
  if (request.method === 'OPTIONS') {
    if (!originAllowed(request, env)) throw new ApiError(403, 'invalid', MSG.origin);
    return new Response(null, {
      status: 204,
      headers: { ...cors(request, env), ...(isAdminPath(path) ? { 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' } : { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }), 'Access-Control-Max-Age': '86400' },
    });
  }
  if (isAdminPath(path)) {
    return handleAdmin(request, env, path, { ApiError, reply, originAllowed, truthy, num, sha256Hex, readConfig });
  }
  if (isVotesPath(path) && ['GET', 'HEAD', 'POST'].includes(request.method)) {
    return handleVotes(request, env, path, { ApiError, reply, originAllowed, truthy, num, sha256Hex });
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (path !== '/') throw new ApiError(404, 'invalid', 'Not found.');
    return new Response('Wiki submission endpoint. Articles are sent with POST.\n', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...cors(request, env) },
    });
  }
  if (request.method !== 'POST') throw new ApiError(405, 'invalid', 'Method not allowed.');
  if (path !== '/' && path !== '/submit') throw new ApiError(404, 'invalid', 'Not found.');
  return submit(request, env, ctx);
}

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter((s) => s && s !== '*');
}
function originAllowed(request, env) {
  const origin = request.headers.get('Origin');
  return !!origin && allowedOrigins(env).includes(origin);
}
// Retry-After is exposed on every response so the page can read it on 429 and 503 (browsers hide other headers).
const EXPOSE = { 'Access-Control-Expose-Headers': 'Retry-After' };
function cors(request, env) {
  return { ...EXPOSE, ...(originAllowed(request, env) ? { 'Access-Control-Allow-Origin': request.headers.get('Origin'), Vary: 'Origin' } : {}) };
}

function reply(request, env, status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...cors(request, env), ...headers },
  });
}

function fail(request, env, err) {
  const body = { ...(err.extra || {}), ok: false, code: err.code, message: err.message };
  const headers = {};
  if (err.retryAfter) {
    body.retryAfter = err.retryAfter;
    headers['Retry-After'] = String(err.retryAfter);
  }
  return reply(request, env, err.status, body, headers);
}

function toApiError(err) {
  if (err instanceof ApiError) return err;
  if (err instanceof GitHubError) {
    console.error(`${err.message}: ${String(err.detail || '').slice(0, 200)}`); // GitHub's text goes to the log only
    if (err.rate) return new ApiError(429, 'rate_limited', MSG.busy, err.rate);
    return new ApiError(500, 'server', MSG.server);
  }
  if (err instanceof ConfigError) {
    console.error(`Configuration problem: ${err.message}`);
    return new ApiError(500, 'server', MSG.server);
  }
  console.error('Unexpected error:', err && err.name);
  return new ApiError(500, 'server', MSG.server);
}

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
function num(v, dflt) {
  if (v === undefined || v === null || String(v).trim() === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}

async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// POST: validate everything, then publish
// ---------------------------------------------------------------------------

async function submit(request, env, ctx) {
  if (!originAllowed(request, env)) throw new ApiError(403, 'invalid', MSG.origin);
  if (truthy(env.PAUSED)) throw new ApiError(503, 'closed', MSG.closed);
  const cfg = readConfig(env);

  if (!/^multipart\/form-data\s*;/i.test(request.headers.get('Content-Type') || '')) throw new ApiError(400, 'invalid', MSG.invalid);
  const length = request.headers.get('Content-Length');
  if (!length || !/^\d{1,12}$/.test(length)) throw new ApiError(400, 'invalid', MSG.invalid);
  if (Number(length) > REQUEST_BYTES_MAX) throw new ApiError(413, 'too_large', MSG.tooLarge);

  let form;
  try {
    form = await request.formData();
  } catch {
    throw new ApiError(400, 'invalid', MSG.invalid);
  }

  // Collect the parts.
  const metas = [];
  const imgParts = new Map();
  let honeypot = '';
  let turnstileToken = '';
  for (const [name, value] of form.entries()) {
    const isFile = typeof value !== 'string';
    if (name === 'meta') metas.push(value);
    else if (name === 'website') honeypot = isFile ? 'file' : value;
    else if (name === 'cf-turnstile-response') turnstileToken = isFile ? '' : value;
    else if (name.startsWith('img_')) {
      const id = name.slice(4);
      if (!ID_RE.test(id) || !isFile || imgParts.has(id)) throw new ApiError(400, 'invalid', 'The image files do not match the article.');
      imgParts.set(id, value);
    } else if (isFile) {
      throw new ApiError(400, 'invalid', 'The image files do not match the article.');
    }
  }

  // Honeypot: look successful, create nothing.
  if (honeypot.trim() !== '') {
    return reply(request, env, 200, { ok: true, id: (await sha256Hex(crypto.randomUUID())).slice(0, 16), prNumber: 0, prUrl: '' });
  }

  // meta
  if (metas.length !== 1) throw new ApiError(400, 'invalid', 'The "meta" part is missing or repeated.');
  let metaText = metas[0];
  if (typeof metaText !== 'string') {
    if (metaText.size > LIMITS.metaBytesMax) throw new ApiError(413, 'too_large', MSG.tooLarge);
    metaText = await metaText.text();
  }
  if (metaText.length > LIMITS.metaBytesMax) throw new ApiError(413, 'too_large', MSG.tooLarge);
  let parsed;
  try {
    parsed = JSON.parse(metaText);
  } catch {
    throw new ApiError(400, 'invalid', 'The "meta" part is not valid JSON.');
  }
  const norm = normalizeMeta(parsed);
  if (!norm.ok) {
    throw new ApiError(norm.code === 'bad_type' ? 415 : 400, norm.code, `The article was not accepted: ${norm.errors[0]}.`);
  }
  const meta = norm.value;

  // Image parts must match meta.images exactly.
  const declared = new Map(meta.images.map((im) => [im.id, im]));
  if (imgParts.size !== declared.size || [...imgParts.keys()].some((id) => !declared.has(id))) {
    throw new ApiError(400, 'invalid', 'The image files do not match the article.');
  }

  // Byte-level image checks (no decoding).
  const measured = new Map();
  const files = new Map();
  let total = 0;
  for (const im of meta.images) {
    const part = imgParts.get(im.id);
    if (part.size > LIMITS.imageBytesMax) throw new ApiError(413, 'too_large', `Image "${im.id}" is larger than ${Math.round(LIMITS.imageBytesMax / 1024)} KB.`);
    total += part.size;
    if (total > LIMITS.totalImageBytesMax) throw new ApiError(413, 'too_large', MSG.tooLarge);
    const bytes = new Uint8Array(await part.arrayBuffer());
    const info = inspectImage(bytes, im.id === meta.cover.image ? 'cover' : 'body');
    if (!info.ok) {
      const status = info.kind === 'too_large' ? 413 : info.kind === 'bad_type' ? 415 : 400;
      throw new ApiError(status, info.kind, `Image "${im.id}" ${info.error}.`);
    }
    if (info.type !== im.type) throw new ApiError(415, 'bad_type', `Image "${im.id}" is not the type it was declared as.`);
    measured.set(im.id, { id: im.id, type: info.type, width: info.width, height: info.height, bytes: info.bytes });
    files.set(im.id, { bytes, ext: info.ext });
  }

  // Build the stored document from the measured values; unused images are dropped.
  const used = usedImageIds(meta);
  const images = meta.images.filter((im) => used.has(im.id)).map((im) => measured.get(im.id));
  const id = (await sha256Hex(meta.submissionId)).slice(0, 16);
  const doc = buildStoredDoc({ ...meta, images }, { id, slug: deriveSlug(meta.title, id), receivedAt: new Date().toISOString() });
  const self = validateStoredDoc(doc, { dirId: id, expectedId: id });
  if (!self.ok) {
    console.error(`Internal error: generated submission.json is invalid: ${self.errors[0]}`);
    throw new ApiError(500, 'server', MSG.server);
  }

  // Optional Turnstile.
  if (env.TURNSTILE_SECRET) await verifyTurnstile(env, turnstileToken, request.headers.get('CF-Connecting-IP'));

  const result = await publish({ env, ctx, cfg, doc, files, ip: request.headers.get('CF-Connecting-IP') || '' });
  return reply(request, env, result.replay ? 200 : 201, result.body);
}

function readConfig(env) {
  const cfg = {
    appId: String(env.GITHUB_APP_ID || '').trim(),
    installationId: String(env.GITHUB_INSTALLATION_ID || '').trim(),
    key: env.GITHUB_APP_KEY,
    repo: String(env.GITHUB_REPO || '').trim(),
    baseBranch: String(env.GITHUB_BRANCH || 'main').trim(),
  };
  const problems = [];
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(cfg.appId)) problems.push('GITHUB_APP_ID');
  if (!/^\d{1,20}$/.test(cfg.installationId)) problems.push('GITHUB_INSTALLATION_ID');
  if (typeof cfg.key !== 'string' || !cfg.key.trim()) problems.push('GITHUB_APP_KEY');
  if (!REPO_RE.test(cfg.repo)) problems.push('GITHUB_REPO');
  if (!BRANCH_RE.test(cfg.baseBranch)) problems.push('GITHUB_BRANCH');
  try {
    apiBase(env);
  } catch {
    problems.push('GITHUB_API_URL');
  }
  if (problems.length) {
    console.error(`Worker is not configured: missing or invalid ${problems.join(', ')}`);
    throw new ApiError(500, 'server', MSG.server);
  }
  return cfg;
}

async function verifyTurnstile(env, token, ip) {
  const bad = () => new ApiError(403, 'invalid', 'Verification failed. Please reload the page and try again.');
  if (!token || token.length > 2048) throw bad();
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) body.set('remoteip', ip);
  let res;
  try {
    res = await fetch(TURNSTILE_URL, { method: 'POST', body });
  } catch {
    throw new ApiError(503, 'closed', 'The verification service is unavailable. Please try again in a moment.');
  }
  if (!res.ok) throw new ApiError(503, 'closed', 'The verification service is unavailable. Please try again in a moment.');
  const data = await res.json().catch(() => null);
  if (!data || data.success !== true) throw bad();
}

// ---------------------------------------------------------------------------
// Abuse counters (Durable Object). If the object is not bound or fails, submissions still work.
// ---------------------------------------------------------------------------

async function limiter(env, op, payload) {
  if (!env.LIMITER) return { ok: true, skipped: true };
  try {
    const stub = env.LIMITER.get(env.LIMITER.idFromName('global'));
    const res = await stub.fetch('https://limiter.internal/', { method: 'POST', body: JSON.stringify({ op, ...payload }) });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return await res.json();
  } catch (err) {
    console.error('Limiter unavailable, continuing without counters:', err && err.message);
    return { ok: true, skipped: true };
  }
}

// ---------------------------------------------------------------------------
// GitHub: replay check -> caps -> blobs -> tree -> commit -> branch -> PR
// ---------------------------------------------------------------------------

const defang = (s) => s.replace(/@/g, String.fromCharCode(0xff20)).replace(/#(?=\d)/g, String.fromCharCode(0xff03)); // no pings or issue links from a title
const kb = (n) => `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;

function pullRequestBody(doc, imageBytes) {
  const safeTitle = doc.title.replace(/`/g, "'");
  return [
    '**New wiki article submission.** Merge to approve and publish, close to reject.',
    '',
    `- Submission: \`${doc.id}\``,
    `- Images: ${doc.images.length} (${kb(imageBytes)} in total)`,
    `- Content blocks: ${doc.content.length}, links: ${doc.files.length}, apps: ${doc.apps.length}`,
    '',
    'Title:',
    '',
    '```text',
    safeTitle,
    '```',
    '',
    'Open "Files changed" and read everything before merging: only `submissions/' + doc.id + '/` may change.',
  ].join('\n');
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

async function findPr(gh, owner, branch) {
  const q = `state=all&per_page=1&head=${encodeURIComponent(`${owner}:${branch}`)}`;
  const list = await gh('look up existing PR', 'GET', `/pulls?${q}`);
  return Array.isArray(list) && list.length ? list[0] : null;
}

const prResult = (doc, pr, replay) => ({
  replay,
  body: { ok: true, id: doc.id, prNumber: pr.number, prUrl: pr.html_url, ...(replay ? { replay: true } : {}) },
});

async function publish({ env, ctx, cfg, doc, files, ip }) {
  const [owner, repoName] = cfg.repo.split('/');
  const id = doc.id;
  const branch = `submission/${id}`;
  const token = await installationToken({ env, appId: cfg.appId, key: cfg.key, installationId: cfg.installationId, repoName });
  const gh = githubClient({ env, token, repo: cfg.repo });

  // 1. Same submissionId already sent? Return the existing PR (a retry after a lost answer).
  const existing = await findPr(gh, owner, branch);
  if (existing) return prResult(doc, existing, true);

  // 2. Queue cap: too many unreviewed PRs means "closed". A failing search never blocks submissions.
  const maxOpen = num(env.MAX_OPEN_PRS, 20);
  if (maxOpen > 0) {
    let open = 0;
    try {
      const q = encodeURIComponent(`repo:${cfg.repo} is:pr is:open head:submission/`);
      const r = await gh('count open submissions', 'GET', `/search/issues?q=${q}&per_page=1`);
      open = r && Number.isFinite(r.total_count) ? r.total_count : 0;
    } catch (err) {
      console.error('Open PR count unavailable, continuing:', err && err.message);
    }
    if (open >= maxOpen) throw new ApiError(503, 'closed', MSG.queueFull, 3600);
  }

  // 3. Daily cap and per-visitor cap.
  const ipHash = ip ? (await sha256Hex(`${ip}|${cfg.repo}`)).slice(0, 16) : '';
  const limits = {
    ip: ipHash,
    dailyLimit: num(env.DAILY_LIMIT, 30),
    ipLimit: num(env.IP_LIMIT_PER_HOUR, 5),
    ipWindowSec: 3600,
  };
  const reserved = await limiter(env, 'reserve', { ...limits, now: Date.now() });
  if (!reserved.ok) {
    if (reserved.reason === 'daily') throw new ApiError(503, 'closed', MSG.daily, reserved.retryAfter || 3600);
    throw new ApiError(429, 'rate_limited', MSG.rate, reserved.retryAfter || 3600);
  }
  const giveBack = () => limiter(env, 'release', { ...limits, now: Date.now() });

  let createdRef = false;
  try {
    // 4. Base commit (one call gives the commit and its tree).
    const base = await gh('read base branch', 'GET', `/branches/${cfg.baseBranch}`);
    const baseSha = base && base.commit && base.commit.sha;
    const baseTree = base && base.commit && base.commit.commit && base.commit.commit.tree && base.commit.commit.tree.sha;
    if (!baseSha || !baseTree) throw new GitHubError('read base branch', 0, 'unexpected response');

    // 5. One blob per image (base64 through Buffer, in the JSON string without escaping), then one tree and one commit.
    const entries = [];
    let imageBytes = 0;
    const blobShas = await mapLimit(doc.images, 4, async (im) => {
      const f = files.get(im.id);
      const b64 = Buffer.from(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength).toString('base64');
      const r = await gh('create blob', 'POST', '/git/blobs', `{"encoding":"base64","content":"${b64}"}`);
      if (!r || !r.sha) throw new GitHubError('create blob', 0, 'unexpected response');
      return r.sha;
    });
    doc.images.forEach((im, i) => {
      imageBytes += im.bytes;
      entries.push({ path: `submissions/${id}/images/${im.id}.${files.get(im.id).ext}`, mode: '100644', type: 'blob', sha: blobShas[i] });
    });
    entries.push({ path: `submissions/${id}/submission.json`, mode: '100644', type: 'blob', content: `${JSON.stringify(doc, null, 2)}\n` });
    for (const e of entries) {
      if (!e.path.startsWith(`submissions/${id}/`) || e.path.includes('..')) throw new Error('refusing to write outside the submission folder');
    }

    const tree = await gh('create tree', 'POST', '/git/trees', JSON.stringify({ base_tree: baseTree, tree: entries }));
    const commit = await gh('create commit', 'POST', '/git/commits', JSON.stringify({ message: `Article submission ${id}`, tree: tree.sha, parents: [baseSha] }));

    // 6. Branch. 422 means it already exists from an earlier attempt: carry on and make the PR.
    try {
      await gh('create branch', 'POST', '/git/refs', JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }));
      createdRef = true;
    } catch (err) {
      if (!(err instanceof GitHubError && err.status === 422)) throw err;
    }

    // 7. Pull request. 422 means one exists already (a parallel retry): return it.
    const title = `Article: ${defang(Array.from(doc.title).slice(0, 80).join(''))}`;
    let pr;
    try {
      pr = await gh('open pull request', 'POST', '/pulls', JSON.stringify({
        title, head: branch, base: cfg.baseBranch, body: pullRequestBody(doc, imageBytes), maintainer_can_modify: false,
      }));
    } catch (err) {
      if (err instanceof GitHubError && err.status === 422) {
        const again = await findPr(gh, owner, branch);
        if (again) {
          await giveBack();
          return prResult(doc, again, true);
        }
      }
      throw err;
    }
    if (!pr || !pr.number || typeof pr.html_url !== 'string') throw new GitHubError('open pull request', 0, 'unexpected response');

    // 8. Convenience label, best effort (needs no extra permission, failure is ignored).
    const label = gh('add label', 'POST', `/issues/${pr.number}/labels`, JSON.stringify({ labels: ['submission'] })).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(label);
    else await label;

    return prResult(doc, pr, false);
  } catch (err) {
    await giveBack();
    if (createdRef) await gh('delete branch', 'DELETE', `/git/refs/heads/${branch}`).catch(() => {});
    throw err;
  }
}
