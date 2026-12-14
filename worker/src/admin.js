// Password-protected admin API for the site editor. Routes (all under /admin/):
//   POST /admin/login   {"password"}                         -> { ok, token, expiresAt (epoch ms) }
//   GET  /admin/state   (Bearer token)                       -> { ok, commit, projects, files:[{path,size}] }
//   POST /admin/blob    (Bearer) raw image bytes             -> { ok, sha, size }
//   PUT  /admin/save    (Bearer) { baseCommit, projects, files:[{path,blob}], remove:[path] } -> { ok, mode:"direct", commit, url } or, when
//                                                               main is protected, { ok, mode:"pr", pr, url, commit } (branch editor/<UTC time>-<4 hex> + pull request)
//
// Secrets: ADMIN_PASSWORD_HASH, ADMIN_PASSWORD_SALT (hex PBKDF2-SHA256, 100000 iterations), ADMIN_TOKEN_SECRET.
// If any is missing or malformed every /admin/* route answers 503 "closed". A save can only ever touch
// content/projects.json and content/projects/<slug>/<file>.(webp|jpg|png|gif); that is enforced here, server-side.
// Free plan budget: login is one PBKDF2 (native), blob is one GitHub call plus a base64, save is about 8 calls.

import { Buffer } from 'node:buffer';
import { GitHubError, installationToken, githubClient } from './github.js';
import {
  PBKDF2_ITERATIONS, HEX_HASH_RE, HEX_SALT_RE, derivePasswordHash, timingSafeEqualStr, signToken, verifyToken,
} from './adminCrypto.js';
import { validateProjects, isImagePath, PROJECTS_FILE, MAX_JSON_BYTES } from './projectSchema.js';

const LOGIN_WINDOW_SEC = 15 * 60;
const BLOB_MAX = 8 * 1024 * 1024;
const SAVE_MAX = 1024 * 1024;
const MAX_FILES = 60;
const PR_PER_HOUR = 10;
const COMMIT_EMAIL = 'site-editor@users.noreply.github.com';
const SHA_RE = /^[0-9a-f]{40}$/;
const BLOB_TYPES = new Set(['image/webp', 'image/jpeg', 'image/png', 'image/gif']);

const MSG = {
  closed: 'The editor is not set up yet.',
  paused: 'Editing is paused for the moment.',
  unauthorized: 'Not signed in.',
  loginFailed: 'Wrong password.',
  rate: 'Too many attempts. Please wait and try again.',
  bad: 'The request was not accepted.',
};

/** True when all three secrets exist and look right. */
function secretsOk(env) {
  return typeof env.ADMIN_PASSWORD_HASH === 'string' && HEX_HASH_RE.test(env.ADMIN_PASSWORD_HASH)
    && typeof env.ADMIN_PASSWORD_SALT === 'string' && HEX_SALT_RE.test(env.ADMIN_PASSWORD_SALT)
    && typeof env.ADMIN_TOKEN_SECRET === 'string' && env.ADMIN_TOKEN_SECRET.length >= 32;
}

export const isAdminPath = (path) => path === '/admin' || path.startsWith('/admin/');

export async function handleAdmin(request, env, path, d) {
  const { ApiError, reply } = d;
  if (!d.originAllowed(request, env)) throw new ApiError(403, 'invalid', 'This site is not allowed to use the editor.');
  if (!secretsOk(env)) {
    console.error('Admin API closed: ADMIN_PASSWORD_HASH, ADMIN_PASSWORD_SALT or ADMIN_TOKEN_SECRET is missing or malformed');
    throw new ApiError(503, 'closed', MSG.closed);
  }
  const routes = { '/admin/login': ['POST', login], '/admin/state': ['GET', state], '/admin/blob': ['POST', blob], '/admin/save': ['PUT', save] };
  const route = routes[path];
  if (!route) throw new ApiError(404, 'invalid', 'Not found.');
  if (request.method !== route[0]) throw new ApiError(405, 'invalid', 'Method not allowed.');
  const result = await route[1](request, env, d);
  return reply(request, env, 200, result);
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

async function requireAuth(request, env, { ApiError }) {
  const m = /^Bearer ([A-Za-z0-9_.-]{1,400})$/.exec(request.headers.get('Authorization') || '');
  if (!m || !(await verifyToken(env.ADMIN_TOKEN_SECRET, m[1]))) throw new ApiError(401, 'unauthorized', MSG.unauthorized);
}

async function readLimited(request, max, { ApiError }, what = 'request') {
  const length = request.headers.get('Content-Length');
  if (!length || !/^\d{1,12}$/.test(length)) throw new ApiError(400, 'invalid', MSG.bad);
  if (Number(length) > max) throw new ApiError(413, 'too_large', `The ${what} is too large.`);
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > max) throw new ApiError(413, 'too_large', `The ${what} is too large.`);
  return buf;
}

function parseJson(bytes, { ApiError }) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError(400, 'invalid', 'The request body is not valid JSON.');
  }
}

async function limiterCall(env, payload, { ApiError }) {
  if (!env.LIMITER) throw new ApiError(503, 'closed', MSG.closed); // login throttling is mandatory: fail closed
  try {
    const stub = env.LIMITER.get(env.LIMITER.idFromName('global'));
    const res = await stub.fetch('https://limiter.internal/', { method: 'POST', body: JSON.stringify(payload) });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return await res.json();
  } catch (err) {
    console.error('Admin limiter unavailable:', err && err.message);
    throw new ApiError(503, 'closed', MSG.closed);
  }
}

async function login(request, env, d) {
  const { ApiError } = d;
  if (!/^application\/json\b/i.test(request.headers.get('Content-Type') || '')) throw new ApiError(400, 'invalid', MSG.bad);
  const body = parseJson(await readLimited(request, 2048, d, 'login'), d);
  if (!body || typeof body !== 'object' || typeof body.password !== 'string' || !body.password || body.password.length > 200) {
    throw new ApiError(400, 'invalid', MSG.bad);
  }
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = (await d.sha256Hex(`admin|${ip}|${env.ADMIN_TOKEN_SECRET}`)).slice(0, 16);
  const now = Date.now();
  const lim = { ip: ipHash, now, ipLimit: d.num(env.ADMIN_LOGIN_PER_15MIN, 5), globalLimit: d.num(env.ADMIN_LOGIN_GLOBAL_PER_15MIN, 30), ipWindowSec: LOGIN_WINDOW_SEC };
  const att = await limiterCall(env, { op: 'adminAttempt', ...lim }, d);
  if (!att.ok) throw new ApiError(429, 'rate_limited', MSG.rate, att.retryAfter || LOGIN_WINDOW_SEC);

  const derived = await derivePasswordHash(body.password, env.ADMIN_PASSWORD_SALT, PBKDF2_ITERATIONS);
  if (!timingSafeEqualStr(derived, env.ADMIN_PASSWORD_HASH)) throw new ApiError(401, 'unauthorized', MSG.loginFailed);
  await limiterCall(env, { op: 'adminRelease', ...lim }, d).catch(() => {});
  const { token, expiresAt } = await signToken(env.ADMIN_TOKEN_SECRET, now);
  return { ok: true, token, expiresAt };
}

// ---------------------------------------------------------------------------
// GitHub helpers
// ---------------------------------------------------------------------------

async function connect(env, d) {
  const cfg = d.readConfig(env);
  const [, repoName] = cfg.repo.split('/');
  const token = await installationToken({ env, appId: cfg.appId, key: cfg.key, installationId: cfg.installationId, repoName });
  return { cfg, gh: githubClient({ env, token, repo: cfg.repo }) };
}

async function readHead(gh, cfg) {
  const b = await gh('read base branch', 'GET', `/branches/${cfg.baseBranch}`);
  const commit = b && b.commit && b.commit.sha;
  const tree = b && b.commit && b.commit.commit && b.commit.commit.tree && b.commit.commit.tree.sha;
  if (!SHA_RE.test(commit || '') || !SHA_RE.test(tree || '')) throw new GitHubError('read base branch', 0, 'unexpected response');
  return { commit, tree };
}

/** Map path -> { sha, size } for every blob under content/ at this tree. */
async function readContentTree(gh, treeSha) {
  const t = await gh('read tree', 'GET', `/git/trees/${treeSha}?recursive=1`);
  if (!t || !Array.isArray(t.tree) || t.truncated) throw new GitHubError('read tree', 0, 'unexpected or truncated response');
  const files = new Map();
  for (const e of t.tree) {
    if (e && e.type === 'blob' && typeof e.path === 'string' && e.path.startsWith('content/')) files.set(e.path, { sha: e.sha, size: Number(e.size) || 0 });
  }
  return files;
}

// ---------------------------------------------------------------------------
// GET /admin/state
// ---------------------------------------------------------------------------

async function state(request, env, d) {
  await requireAuth(request, env, d);
  const { cfg, gh } = await connect(env, d);
  const head = await readHead(gh, cfg);
  const files = await readContentTree(gh, head.tree);
  const entry = files.get(PROJECTS_FILE);
  let projects = { projects: [] };
  if (entry) {
    const blob = await gh('read projects.json', 'GET', `/git/blobs/${entry.sha}`);
    if (!blob || blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new GitHubError('read projects.json', 0, 'unexpected response');
    try {
      projects = JSON.parse(Buffer.from(blob.content, 'base64').toString('utf8'));
    } catch {
      throw new GitHubError('read projects.json', 0, 'projects.json is not valid JSON');
    }
  }
  const list = [];
  for (const [path, e] of files) if (path.startsWith('content/projects/')) list.push({ path, size: e.size });
  list.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { ok: true, commit: head.commit, projects, files: list };
}

// ---------------------------------------------------------------------------
// POST /admin/blob
// ---------------------------------------------------------------------------

/** The type implied by the first bytes, or null. SVG, HTML and everything else give null. */
export function sniffImage(b) {
  const at = (i, s) => s.every((c, k) => b[i + k] === (typeof c === 'string' ? c.charCodeAt(0) : c));
  if (b.length >= 12 && at(0, ['R', 'I', 'F', 'F']) && at(8, ['W', 'E', 'B', 'P'])) return 'image/webp';
  if (b.length >= 3 && at(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (b.length >= 8 && at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (b.length >= 6 && (at(0, ['G', 'I', 'F', '8', '7', 'a']) || at(0, ['G', 'I', 'F', '8', '9', 'a']))) return 'image/gif';
  return null;
}

async function blob(request, env, d) {
  const { ApiError } = d;
  await requireAuth(request, env, d);
  if (d.truthy(env.PAUSED)) throw new ApiError(503, 'closed', MSG.paused);
  const declared = String(request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!BLOB_TYPES.has(declared)) throw new ApiError(415, 'bad_type', 'Only WebP, JPEG, PNG and GIF images are accepted.');
  const bytes = await readLimited(request, BLOB_MAX, d, 'image');
  if (!bytes.byteLength) throw new ApiError(400, 'invalid', 'The image is empty.');
  if (sniffImage(bytes) !== declared) throw new ApiError(415, 'bad_type', 'The file is not the image type it claims to be.');
  const { gh } = await connect(env, d);
  const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  const r = await gh('create blob', 'POST', '/git/blobs', `{"encoding":"base64","content":"${b64}"}`);
  if (!r || !SHA_RE.test(r.sha || '')) throw new GitHubError('create blob', 0, 'unexpected response');
  return { ok: true, sha: r.sha, size: bytes.byteLength };
}

// ---------------------------------------------------------------------------
// PUT /admin/save
// ---------------------------------------------------------------------------

const cleanSummary = (s) => Array.from(String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/@/g, '\uff20').replace(/#(?=\d)/g, '\uff03').trim()).slice(0, 60).join('').trim();

function pathList(v, name, d) {
  const { ApiError } = d;
  if (!Array.isArray(v)) throw new ApiError(400, 'invalid', `${name} must be a list.`);
  if (v.length > MAX_FILES) throw new ApiError(400, 'invalid', `${name} can have at most ${MAX_FILES} entries.`);
  return v;
}

async function save(request, env, d) {
  const { ApiError } = d;
  await requireAuth(request, env, d);
  if (d.truthy(env.PAUSED)) throw new ApiError(503, 'closed', MSG.paused);
  const body = parseJson(await readLimited(request, SAVE_MAX, d, 'save request'), d);
  const invalid = (msg) => new ApiError(400, 'invalid', msg);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('The request body must be an object.');
  for (const k of Object.keys(body)) if (!['baseCommit', 'projects', 'files', 'remove', 'summary'].includes(k)) throw invalid(`body.${k}: unknown field`);
  if (typeof body.baseCommit !== 'string' || !SHA_RE.test(body.baseCommit)) throw invalid('baseCommit must be a 40-character commit id.');

  // Paths first: nothing outside the allowlist is ever accepted, whatever else is in the request.
  const files = pathList(body.files ?? [], 'files', d);
  const remove = pathList(body.remove ?? [], 'remove', d);
  const add = new Map();
  files.forEach((f, i) => {
    if (!f || typeof f !== 'object' || Array.isArray(f) || Object.keys(f).some((k) => k !== 'path' && k !== 'blob')) throw invalid(`files[${i}]: must be {path, blob}`);
    if (!isImagePath(f.path)) throw invalid(`files[${i}].path: not an allowed image path`);
    if (typeof f.blob !== 'string' || !SHA_RE.test(f.blob)) throw invalid(`files[${i}].blob: must be a 40-character blob id`);
    if (add.has(f.path)) throw invalid(`files[${i}].path: listed twice`);
    add.set(f.path, f.blob);
  });
  const gone = new Set();
  remove.forEach((p, i) => {
    if (!isImagePath(p)) throw invalid(`remove[${i}]: not an allowed image path`);
    if (add.has(p) || gone.has(p)) throw invalid(`remove[${i}]: listed twice or also in files`);
    gone.add(p);
  });

  // Schema (no GitHub yet).
  const checked = validateProjects(body.projects);
  if (checked.errors.length) throw invalid(checked.errors.slice(0, 5).join('; '));
  const text = `${JSON.stringify(body.projects, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) throw new ApiError(413, 'too_large', 'projects.json would be larger than 400 KB.');

  // GitHub: conflict check, then image existence.
  const { cfg, gh } = await connect(env, d);
  const head = await readHead(gh, cfg);
  if (head.commit !== body.baseCommit) throw new ApiError(409, 'conflict', 'The site changed since you loaded it. Reload the editor.');
  const existing = await readContentTree(gh, head.tree);
  const missing = [];
  for (const im of checked.images) {
    const have = add.has(im.path) || (existing.has(im.path) && !gone.has(im.path));
    if (!have) missing.push(`${im.at}: ${im.path} does not exist`);
  }
  if (missing.length) throw invalid(missing.slice(0, 5).join('; '));

  const entries = [{ path: PROJECTS_FILE, mode: '100644', type: 'blob', content: text }];
  for (const [path, sha] of add) entries.push({ path, mode: '100644', type: 'blob', sha });
  for (const path of gone) if (existing.has(path)) entries.push({ path, mode: '100644', type: 'blob', sha: null });
  for (const e of entries) { // last line of defence, independent of everything above
    if (e.path !== PROJECTS_FILE && !isImagePath(e.path)) throw new Error('refusing to write outside the allowed paths');
  }

  const summary = cleanSummary(body.summary) || `${add.size} image${add.size === 1 ? '' : 's'} added, ${gone.size} removed`;
  let commit;
  let refused = false;
  try {
    const tree = await gh('create tree', 'POST', '/git/trees', JSON.stringify({ base_tree: head.tree, tree: entries }));
    if (!tree || !SHA_RE.test(tree.sha || '')) throw new GitHubError('create tree', 0, 'unexpected response');
    commit = await gh('create commit', 'POST', '/git/commits', JSON.stringify({
      message: `Site editor: ${summary}`,
      tree: tree.sha,
      parents: [head.commit],
      author: { name: 'Site editor', email: COMMIT_EMAIL, date: new Date().toISOString() },
    }));
    if (!commit || !SHA_RE.test(commit.sha || '')) throw new GitHubError('commit', 0, 'unexpected response');
    await gh('update branch', 'PATCH', `/git/refs/heads/${cfg.baseBranch}`, JSON.stringify({ sha: commit.sha, force: false }));
  } catch (err) {
    if (err instanceof GitHubError) {
      if (err.step === 'create tree' && err.status === 422) {
        console.error(`Admin save: ${err.message}: ${String(err.detail).slice(0, 200)}`);
        throw invalid('One of the images does not exist on GitHub. Upload it again.');
      }
      if (err.step === 'update branch') {
        console.error(`Admin save: ${err.message}: ${String(err.detail).slice(0, 200)}`);
        if (err.status === 422 && /fast.?forward/i.test(String(err.detail))) throw new ApiError(409, 'conflict', 'The site changed since you loaded it. Reload the editor.');
        if (err.status === 403 || err.status === 422) refused = true; // branch protection: propose the commit as a pull request
      }
    }
    if (!refused) throw err;
  }
  if (!refused) return { ok: true, mode: 'direct', commit: commit.sha, url: `https://github.com/${cfg.repo}/commit/${commit.sha}` };
  return openEditorPr({ env, d, gh, cfg, commit: commit.sha, summary, projects: body.projects, oldEntry: existing.get(PROJECTS_FILE), add, gone });
}

/** Slugs of projects that differ from what is on main (all of them if main's file cannot be read). Best effort, never throws. */
async function changedSlugs(gh, oldEntry, projects) {
  const now = (projects && Array.isArray(projects.projects) ? projects.projects : []).filter((p) => p && typeof p.slug === 'string');
  let old = new Map();
  try {
    if (oldEntry) {
      const b = await gh('read projects.json', 'GET', `/git/blobs/${oldEntry.sha}`);
      const doc = JSON.parse(Buffer.from(b.content, 'base64').toString('utf8'));
      old = new Map(doc.projects.map((p) => [p.slug, JSON.stringify(p)]));
    }
  } catch { /* list every project instead */ }
  const out = now.filter((p) => old.get(p.slug) !== JSON.stringify(p)).map((p) => p.slug);
  for (const s of old.keys()) if (!now.some((p) => p.slug === s)) out.push(s);
  return out.slice(0, 20);
}

const isoStamp = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); // 20260101T120000Z

/** The ref update on main was refused: branch editor/<UTC time>-<4 hex> at the commit, then a pull request. Never deletes a branch. */
async function openEditorPr({ env, d, gh, cfg, commit, summary, projects, oldEntry, add, gone }) {
  const { ApiError } = d;
  const now = Date.now();
  const lim = { now, ipLimit: PR_PER_HOUR, ipWindowSec: 3600 };
  const got = await limiterCall(env, { op: 'adminPrReserve', ...lim }, d);
  if (!got.ok) throw new ApiError(429, 'rate_limited', 'Too many drafts were sent for review in the last hour. Please wait and try again.', got.retryAfter || 3600);
  try {
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(2)), (b) => b.toString(16).padStart(2, '0')).join('');
    const branch = `editor/${isoStamp(now)}-${rand}`;
    await gh('create branch', 'POST', '/git/refs', JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit }));
    const changed = await changedSlugs(gh, oldEntry, projects);
    const lines = [
      'Opened by the site editor because `main` only accepts changes through a pull request.',
      '',
      `Changed projects: ${changed.length ? changed.map((s) => `\`${s}\``).join(', ') : 'none listed'}`,
      `Images: ${add.size} added, ${gone.size} removed`,
      '',
      'Squash and merge to publish. The site updates about a minute after merging.',
    ];
    const pr = await gh('open pull request', 'POST', '/pulls', JSON.stringify({
      title: `Site editor: ${summary}`, head: branch, base: cfg.baseBranch, body: lines.join('\n'), maintainer_can_modify: false,
    }));
    if (!pr || !Number.isInteger(pr.number) || typeof pr.html_url !== 'string') throw new GitHubError('open pull request', 0, 'unexpected response');
    return { ok: true, mode: 'pr', pr: pr.number, url: pr.html_url, commit };
  } catch (err) {
    await limiterCall(env, { op: 'adminPrRelease', ...lim }, d).catch(() => {});
    throw err;
  }
}
