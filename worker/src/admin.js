// Password-protected admin API for the site editor. Routes (all under /admin/):
//   POST /admin/login   {"password"}                         -> { ok, token, expiresAt (epoch ms) }
//   GET  /admin/state   (Bearer token)                       -> { ok, commit, projects, files:[{path,size}] }
//   POST /admin/blob    (Bearer) raw image bytes             -> { ok, sha, size }
//   PUT  /admin/save    (Bearer) { baseCommit, projects, files:[{path,blob}], remove:[path] } -> { ok, mode:"direct", commit, url } or, when
//                                                               main is protected, { ok, mode:"pr", pr, url, commit } (branch editor/<UTC time>-<4 hex> + pull request)
//   Review and article management (Bearer; approve/reject/remove count 30 per hour in total):
//   GET  /admin/submissions              -> { ok, items:[{pr,title,createdAt,author?,slug,state:"open",files:[{path,size}],checks,valid}], editorPrs:[{pr,title,url}], articles:[{slug,title,path,updatedAt?}] }
//   GET  /admin/submissions/<pr>         -> { ok, pr, title, body, valid, problems, article, images:[{id,path,size,url,cover}], ... }
//   POST /admin/submissions/<pr>/approve -> { ok, mode:"merged", commit } or 409 merge_blocked { url }
//   POST /admin/submissions/<pr>/reject  {reason?} -> { ok, pr, state:"closed" }
//   POST /admin/articles/remove {slug, baseCommit} -> same answer as /admin/save (mode "direct" | "pr")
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
import { LIMITS, IMAGE_TYPES, SLUG_RE, validateStoredDoc, toArticleEntry } from '../../scripts/lib/schema.mjs';
import { inspectImage } from '../../scripts/lib/images.mjs';
import { checkSubmissionPaths, SUBMISSION_PATH_RE } from '../../scripts/lib/submission-paths.mjs';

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
  const routes = {
    '/admin/login': ['POST', login], '/admin/state': ['GET', state], '/admin/blob': ['POST', blob], '/admin/save': ['PUT', save],
    '/admin/submissions': ['GET', listSubmissions], '/admin/articles/remove': ['POST', removeArticle],
  };
  let route = routes[path];
  let params = null;
  const sm = /^\/admin\/submissions\/([1-9]\d{0,8})(?:\/(approve|reject))?$/.exec(path);
  if (sm) {
    params = { pr: Number(sm[1]) };
    route = sm[2] === 'approve' ? ['POST', approveSubmission] : sm[2] === 'reject' ? ['POST', rejectSubmission] : ['GET', submissionDetail];
  }
  if (!route) throw new ApiError(404, 'invalid', 'Not found.');
  if (request.method !== route[0]) throw new ApiError(405, 'invalid', 'Method not allowed.');
  const result = await route[1](request, env, d, params);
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

/** Map path -> { sha, size } for every blob under one of the prefixes (default content/) at this tree. */
async function readContentTree(gh, treeSha, prefixes = ['content/']) {
  const t = await gh('read tree', 'GET', `/git/trees/${treeSha}?recursive=1`);
  if (!t || !Array.isArray(t.tree) || t.truncated) throw new GitHubError('read tree', 0, 'unexpected or truncated response');
  const files = new Map();
  for (const e of t.tree) {
    if (e && e.type === 'blob' && typeof e.path === 'string' && prefixes.some((p) => e.path.startsWith(p))) files.set(e.path, { sha: e.sha, size: Number(e.size) || 0 });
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
  const describe = async () => {
    const changed = await changedSlugs(gh, existing.get(PROJECTS_FILE), body.projects);
    return [
      `Changed projects: ${changed.length ? changed.map((s) => `\`${s}\``).join(', ') : 'none listed'}`,
      `Images: ${add.size} added, ${gone.size} removed`,
    ];
  };
  return commitEntries({ env, d, gh, cfg, head, entries, summary, describe });
}

/**
 * One commit with these tree entries on top of `head`: fast-forward the base branch, or (when the branch refuses) a branch
 * editor/<UTC time>-<4 hex> plus a pull request. Returns the { ok, mode:"direct"|"pr", ... } answer of /admin/save.
 */
async function commitEntries({ env, d, gh, cfg, head, entries, summary, describe }) {
  const { ApiError } = d;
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
        throw new ApiError(400, 'invalid', 'One of the files does not exist on GitHub. Upload it again.');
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
  return openEditorPr({ env, d, gh, cfg, commit: commit.sha, summary, describe });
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
async function openEditorPr({ env, d, gh, cfg, commit, summary, describe }) {
  const { ApiError } = d;
  const now = Date.now();
  const lim = { now, ipLimit: PR_PER_HOUR, ipWindowSec: 3600 };
  const got = await limiterCall(env, { op: 'adminPrReserve', ...lim }, d);
  if (!got.ok) throw new ApiError(429, 'rate_limited', 'Too many drafts were sent for review in the last hour. Please wait and try again.', got.retryAfter || 3600);
  try {
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(2)), (b) => b.toString(16).padStart(2, '0')).join('');
    const branch = `editor/${isoStamp(now)}-${rand}`;
    await gh('create branch', 'POST', '/git/refs', JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit }));
    const lines = [
      'Opened by the site editor because `main` only accepts changes through a pull request.',
      '',
      ...(await describe()),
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

// ---------------------------------------------------------------------------
// Review of community submissions and removal of published articles
// ---------------------------------------------------------------------------

const MOD_PER_HOUR = 30; // approve + reject + remove together
const LIST_DETAIL_MAX = 12; // pull requests that get files/slug/checks in the list (2 GitHub calls each; the Free plan allows 50 per request)
const LIST_TITLE_READS = 10; // merged submissions whose title is read for the article list
const SUBMISSION_BRANCH_RE = /^submission\/([0-9a-f]{16})$/;
const EDITOR_BRANCH_RE = /^editor\/[A-Za-z0-9._\/-]{1,100}$/;
const ARTICLE_FILE_RE = /^content\/articles\/[a-z0-9]+(?:-[a-z0-9]+)*\/[A-Za-z0-9][A-Za-z0-9._\/-]{0,150}$/;
const MANIFEST_FILE = 'content/articles.json';
const SLUG_MAX = 80;
const clip = (v, n) => Array.from(String(v ?? '')).slice(0, n).join('');
const CHANGE_STATUS = { added: 'A', removed: 'D', modified: 'M', renamed: 'R', copied: 'C', changed: 'T' };

const sameRepo = (pr, cfg) => !!(pr && pr.head && pr.head.repo && typeof pr.head.repo.full_name === 'string'
  && pr.head.repo.full_name.toLowerCase() === cfg.repo.toLowerCase());
const isOpenOnBase = (pr, cfg) => !!(pr && pr.state === 'open' && pr.merged !== true && pr.base && pr.base.ref === cfg.baseBranch
  && pr.head && typeof pr.head.ref === 'string' && Number.isInteger(pr.number));

/** An open pull request from branch submission/<16 hex> of THIS repository, into the base branch. */
const isSubmissionPr = (pr, cfg) => isOpenOnBase(pr, cfg) && sameRepo(pr, cfg) && SUBMISSION_BRANCH_RE.test(pr.head.ref) && SHA_RE.test(pr.head.sha || '');
const isEditorPr = (pr, cfg) => isOpenOnBase(pr, cfg) && sameRepo(pr, cfg) && EDITOR_BRANCH_RE.test(pr.head.ref) && !pr.head.ref.includes('..');

async function reserveMod(env, d) {
  const lim = { now: Date.now(), ipLimit: MOD_PER_HOUR, ipWindowSec: 3600 };
  const got = await limiterCall(env, { op: 'adminModReserve', ...lim }, d);
  if (!got.ok) throw new d.ApiError(429, 'rate_limited', 'Too many review actions in the last hour. Please wait and try again.', got.retryAfter || 3600);
  return lim;
}
const releaseMod = (env, d, lim) => limiterCall(env, { op: 'adminModRelease', ...lim }, d).catch(() => {});

async function readBlobBytes(gh, sha, step) {
  const b = await gh(step, 'GET', `/git/blobs/${sha}`);
  if (!b || b.encoding !== 'base64' || typeof b.content !== 'string') throw new GitHubError(step, 0, 'unexpected response');
  return new Uint8Array(Buffer.from(b.content, 'base64'));
}
const parseBytes = (bytes) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

async function expectedSubmissionId(d, doc) {
  return (await d.sha256Hex(String(doc && doc.submissionId).toLowerCase())).slice(0, 16);
}

async function getSubmissionPr(gh, cfg, d, n) {
  const pr = await gh('read pull request', 'GET', `/pulls/${n}`, undefined, { allow404: true });
  if (!pr) throw new d.ApiError(404, 'not_found', 'There is no such pull request.');
  if (!isSubmissionPr(pr, cfg)) throw new d.ApiError(400, 'not_submission', 'That pull request is not an open article submission.');
  return pr;
}

/** paths-guard result of a commit: success | failure | pending | unknown. Never throws. */
async function checkState(gh, sha) {
  try {
    const r = await gh('read checks', 'GET', `/commits/${sha}/check-runs?per_page=100`);
    const run = r && Array.isArray(r.check_runs) ? r.check_runs.find((c) => c && c.name === 'paths-guard') : null;
    if (!run) return 'unknown';
    if (run.status !== 'completed') return 'pending';
    if (run.conclusion === 'success') return 'success';
    return ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'].includes(run.conclusion) ? 'failure' : 'unknown';
  } catch {
    return 'unknown';
  }
}

// ---- GET /admin/submissions -----------------------------------------------------------------------------------------

async function submissionSummary(gh, d, cfg, pr) {
  const id = SUBMISSION_BRANCH_RE.exec(pr.head.ref)[1];
  const item = {
    pr: pr.number, title: clip(pr.title, 200), createdAt: typeof pr.created_at === 'string' ? pr.created_at : null,
    slug: null, state: 'open', files: [], checks: 'unknown', valid: null,
  };
  const [file, checks] = await Promise.all([
    gh('read submission', 'GET', `/contents/submissions/${id}/submission.json?ref=${pr.head.sha}`, undefined, { allow404: true }).catch(() => null),
    checkState(gh, pr.head.sha),
  ]);
  item.checks = checks;
  if (!file || file.encoding !== 'base64' || typeof file.content !== 'string' || !(file.size <= LIMITS.metaBytesMax * 2)) {
    item.valid = false;
    return item;
  }
  item.files.push({ path: `submissions/${id}/submission.json`, size: Number(file.size) || 0 });
  let doc = null;
  try { doc = parseBytes(Buffer.from(file.content, 'base64')); } catch { /* invalid below */ }
  const v = validateStoredDoc(doc, { dirId: id, expectedId: await expectedSubmissionId(d, doc) });
  item.valid = v.ok;
  if (v.ok) {
    item.slug = doc.slug;
    if (doc.author) item.author = doc.author;
    for (const im of doc.images) item.files.push({ path: `submissions/${id}/images/${im.id}.${IMAGE_TYPES[im.type]}`, size: im.bytes });
  }
  return item;
}

/** Published articles on the base branch: the manifest, loose article folders, and merged submissions the build publishes. */
async function listArticles(gh, d, head) {
  const files = await readContentTree(gh, head.tree, ['content/articles', 'submissions/']);
  const out = new Map();
  const entry = files.get(MANIFEST_FILE);
  if (entry) {
    try {
      const doc = parseBytes(await readBlobBytes(gh, entry.sha, 'read articles.json'));
      for (const a of Array.isArray(doc && doc.articles) ? doc.articles : []) {
        if (a && typeof a.slug === 'string' && SLUG_RE.test(a.slug) && a.slug.length <= SLUG_MAX && !out.has(a.slug)) {
          out.set(a.slug, { slug: a.slug, title: clip(a.title || a.slug, 200), path: `content/articles/${a.slug}`, ...(typeof a.date === 'string' ? { updatedAt: a.date } : {}) });
        }
      }
    } catch (err) {
      if (err instanceof GitHubError) throw err;
      console.error('Admin list: content/articles.json is not valid JSON');
    }
  }
  for (const p of files.keys()) {
    const m = /^content\/articles\/([a-z0-9]+(?:-[a-z0-9]+)*)\//.exec(p);
    if (m && m[1].length <= SLUG_MAX && !out.has(m[1])) out.set(m[1], { slug: m[1], title: m[1], path: `content/articles/${m[1]}` });
  }
  const ids = [...new Set([...files.keys()].map((p) => /^submissions\/([0-9a-f]{16})\/submission\.json$/.exec(p)).filter(Boolean).map((m) => m[1]))].sort();
  const read = ids.slice(0, LIST_TITLE_READS);
  const docs = await Promise.all(read.map(async (id) => {
    try {
      const doc = parseBytes(await readBlobBytes(gh, files.get(`submissions/${id}/submission.json`).sha, 'read submission'));
      return validateStoredDoc(doc, { dirId: id, expectedId: await expectedSubmissionId(d, doc) }).ok ? doc : null;
    } catch {
      return null; // not valid: the build skips it, so it is not an article
    }
  }));
  for (const doc of docs) {
    if (doc && !out.has(doc.slug)) out.set(doc.slug, { slug: doc.slug, title: clip(doc.title, 200), path: `submissions/${doc.id}`, updatedAt: doc.receivedAt });
  }
  return { articles: [...out.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1)), truncated: ids.length > read.length };
}

async function listSubmissions(request, env, d) {
  await requireAuth(request, env, d);
  const { cfg, gh } = await connect(env, d);
  const pulls = await gh('list pull requests', 'GET', `/pulls?state=open&base=${encodeURIComponent(cfg.baseBranch)}&per_page=100`);
  if (!Array.isArray(pulls)) throw new GitHubError('list pull requests', 0, 'unexpected response');
  const subs = pulls.filter((pr) => isSubmissionPr(pr, cfg)).sort((a, b) => b.number - a.number);
  const editorPrs = pulls.filter((pr) => isEditorPr(pr, cfg)).sort((a, b) => b.number - a.number)
    .map((pr) => ({ pr: pr.number, title: clip(pr.title, 200), url: typeof pr.html_url === 'string' ? pr.html_url : `https://github.com/${cfg.repo}/pull/${pr.number}` }));
  const head = await readHead(gh, cfg);
  const [items, art] = await Promise.all([
    Promise.all(subs.map((pr, i) => (i < LIST_DETAIL_MAX
      ? submissionSummary(gh, d, cfg, pr)
      : Promise.resolve({ pr: pr.number, title: clip(pr.title, 200), createdAt: typeof pr.created_at === 'string' ? pr.created_at : null, slug: null, state: 'open', files: [], checks: 'unknown', valid: null })))),
    listArticles(gh, d, head),
  ]);
  return { ok: true, items, editorPrs, articles: art.articles, ...(art.truncated ? { articlesTruncated: true } : {}) };
}

// ---- inspecting one submission pull request ---------------------------------------------------------------------------

/**
 * Everything the CI check (scripts/validate-submission.mjs) and the build check, run over GitHub's API: only added files that
 * match the submission paths, one folder that is new on the base branch, a normalised submission.json, and exactly the declared
 * images with the right bytes. Returns { id, problems:[], doc, files:[{path,size,sha}] }; doc is set only when it validated.
 */
async function inspectSubmission({ gh, cfg, d, pr }) {
  const id = SUBMISSION_BRANCH_RE.exec(pr.head.ref)[1];
  const sha = pr.head.sha;
  const problems = [];
  const bad = (m) => { if (problems.length < 12) problems.push(m); };
  const out = { id, problems, doc: null, files: [] };
  const done = () => out;

  const changed = await gh('list pull request files', 'GET', `/pulls/${pr.number}/files?per_page=100`);
  if (!Array.isArray(changed)) throw new GitHubError('list pull request files', 0, 'unexpected response');
  if (changed.length >= 100) bad('the pull request changes too many files');
  if (!changed.length) bad('the pull request changes no files');
  const changes = changed.map((f) => ({ status: CHANGE_STATUS[f && f.status] || '?', path: String((f && f.filename) || ''), extra: !!(f && f.previous_filename) }));
  const paths = checkSubmissionPaths(changes);
  paths.problems.forEach(bad);
  if (paths.ids.size !== 1) {
    if (paths.ids.size > 1) bad(`the pull request touches ${paths.ids.size} submission folders; it must add exactly one`);
    return done();
  }
  if (!paths.ids.has(id)) bad('the files are not in the folder named by the branch');
  if (problems.length) return done();

  const inBase = await gh('check base folder', 'GET', `/contents/submissions/${id}?ref=${encodeURIComponent(cfg.baseBranch)}`, undefined, { allow404: true });
  if (inBase) bad(`submissions/${id}/ already exists on the base branch; a pull request may only add a new submission`);

  const top = await gh('read submission folder', 'GET', `/contents/submissions/${id}?ref=${sha}`, undefined, { allow404: true });
  if (!Array.isArray(top)) { bad('the submission folder cannot be read'); return done(); }
  let jsonEntry = null;
  let imgDir = false;
  for (const e of top) {
    if (e && e.name === 'submission.json' && e.type === 'file') jsonEntry = e;
    else if (e && e.name === 'images' && e.type === 'dir') imgDir = true;
    else bad(`unexpected entry ${JSON.stringify(clip(e && e.name, 60))} (only submission.json and images/ are allowed)`);
  }
  if (!jsonEntry) { bad('submission.json is missing'); return done(); }
  if (!(jsonEntry.size <= LIMITS.metaBytesMax * 2)) { bad('submission.json is too large'); return done(); }
  out.files.push({ path: `submissions/${id}/submission.json`, size: Number(jsonEntry.size) || 0, sha: jsonEntry.sha });
  const imgs = imgDir ? await gh('read submission images', 'GET', `/contents/submissions/${id}/images?ref=${sha}`, undefined, { allow404: true }) : null;
  const present = new Map();
  for (const e of Array.isArray(imgs) ? imgs : []) {
    if (e && e.type === 'file' && typeof e.name === 'string') {
      present.set(e.name, e);
      out.files.push({ path: `submissions/${id}/images/${e.name}`, size: Number(e.size) || 0, sha: e.sha });
    } else bad(`unexpected entry in images/: ${JSON.stringify(clip(e && e.name, 60))}`);
  }

  let doc = null;
  try { doc = parseBytes(await readBlobBytes(gh, jsonEntry.sha, 'read submission')); } catch (err) {
    if (err instanceof GitHubError) throw err;
    bad('submission.json is not valid JSON');
    return done();
  }
  const check = validateStoredDoc(doc, { dirId: id, expectedId: await expectedSubmissionId(d, doc) });
  for (const e of check.errors) bad(`submission.json: ${e}`);
  if (!check.ok) return done();

  const expected = new Map(doc.images.map((im) => [`${im.id}.${IMAGE_TYPES[im.type]}`, im]));
  for (const name of present.keys()) if (!expected.has(name)) bad(`unexpected entry in images/: ${JSON.stringify(clip(name, 60))}`);
  let total = 0;
  for (const [name, im] of expected) {
    const e = present.get(name);
    if (!e) { bad(`image ${JSON.stringify(name)} is missing`); continue; }
    if (!(e.size <= LIMITS.imageBytesMax)) bad(`image ${JSON.stringify(name)} is larger than ${Math.round(LIMITS.imageBytesMax / 1024)} KB`);
    if (e.size !== im.bytes) bad(`image ${JSON.stringify(name)} does not match its size entry in submission.json`);
    total += Number(e.size) || 0;
  }
  if (total > LIMITS.totalImageBytesMax) bad('the images are too large in total');
  const listed = new Set(paths.listed);
  for (const f of out.files) if (!listed.has(f.path)) bad(`${JSON.stringify(f.path)}: exists in the submission but is not part of the pull request`);
  for (const p of listed) if (!out.files.some((f) => f.path === p)) bad(`${JSON.stringify(p)}: is in the pull request but is not used by submission.json`);
  if (problems.length) return done();

  // Bytes, as the build sees them (magic bytes, header size, no metadata).
  for (const [name, im] of expected) {
    const bytes = await readBlobBytes(gh, present.get(name).sha, 'read image');
    const info = inspectImage(bytes, im.id === doc.cover.image ? 'cover' : 'body');
    if (!info.ok) { bad(`image ${JSON.stringify(name)} ${info.error}`); continue; }
    if (info.type !== im.type) bad(`image ${JSON.stringify(name)} is really ${info.type}, not ${im.type}`);
    if (info.width !== im.width || info.height !== im.height || info.bytes !== im.bytes) bad(`image ${JSON.stringify(name)} does not match its size entry in submission.json`);
  }
  if (!problems.length) out.doc = doc;
  return done();
}

// ---- GET /admin/submissions/<pr> ------------------------------------------------------------------------------------

async function submissionDetail(request, env, d, params) {
  await requireAuth(request, env, d);
  const { cfg, gh } = await connect(env, d);
  const pr = await getSubmissionPr(gh, cfg, d, params.pr);
  const r = await inspectSubmission({ gh, cfg, d, pr });
  const cover = r.doc ? r.doc.cover.image : null;
  const images = r.files
    .filter((f) => SUBMISSION_PATH_RE.test(f.path) && f.path.includes('/images/'))
    .map((f) => {
      const id = /\/images\/([a-z][a-z0-9]*)\./.exec(f.path)[1];
      return { id, path: f.path, size: f.size, url: `https://raw.githubusercontent.com/${cfg.repo}/${pr.head.sha}/${f.path}`, cover: id === cover };
    });
  return {
    ok: true,
    pr: pr.number,
    title: clip(pr.title, 200),
    body: clip(pr.body, 4000), // plain text: show it with textContent
    valid: r.problems.length === 0,
    problems: r.problems,
    article: r.doc ? toArticleEntry(r.doc) : null, // rebuilt from the validated document exactly like scripts/build.mjs; all text is plain text
    license: r.doc ? r.doc.license : null,
    images,
  };
}

// ---- POST /admin/submissions/<pr>/approve ---------------------------------------------------------------------------------

async function approveSubmission(request, env, d, params) {
  const { ApiError } = d;
  await requireAuth(request, env, d);
  if (d.truthy(env.PAUSED)) throw new ApiError(503, 'closed', MSG.paused);
  const { cfg, gh } = await connect(env, d);
  const pr = await getSubmissionPr(gh, cfg, d, params.pr);
  const r = await inspectSubmission({ gh, cfg, d, pr });
  if (r.problems.length) throw new ApiError(422, 'invalid_submission', `This submission does not pass the checks: ${r.problems.slice(0, 3).join('; ')}`, null, { problems: r.problems });
  const lim = await reserveMod(env, d);
  const url = typeof pr.html_url === 'string' ? pr.html_url : `https://github.com/${cfg.repo}/pull/${pr.number}`;
  let merged;
  try {
    merged = await gh('merge pull request', 'PUT', `/pulls/${pr.number}/merge`, JSON.stringify({ merge_method: 'squash', sha: pr.head.sha, commit_title: `Article submission ${r.id}` }));
  } catch (err) {
    await releaseMod(env, d, lim);
    if (err instanceof GitHubError && err.step === 'merge pull request' && !err.rate) {
      console.error(`Admin approve: ${err.message}: ${String(err.detail).slice(0, 200)}`);
      if (err.status === 409) throw new ApiError(409, 'conflict', 'The submission changed while you were reviewing it. Reload it and check it again.');
      if ([403, 405, 422].includes(err.status)) {
        throw new ApiError(409, 'merge_blocked', 'GitHub did not allow the editor to merge this pull request (the branch rules need a review or an exception for the app). Open it on GitHub and merge it there.', null, { url });
      }
    }
    throw err;
  }
  if (!merged || merged.merged !== true || !SHA_RE.test(merged.sha || '')) {
    await releaseMod(env, d, lim);
    throw new ApiError(409, 'merge_blocked', 'GitHub did not merge this pull request. Open it on GitHub and merge it there.', null, { url });
  }
  return { ok: true, mode: 'merged', commit: merged.sha, pr: pr.number, url: `https://github.com/${cfg.repo}/commit/${merged.sha}` };
}

// ---- POST /admin/submissions/<pr>/reject ----------------------------------------------------------------------------------

const cleanReason = (s) => Array.from(String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[<>[\]`]/g, '').replace(/@/g, '\uff20').replace(/#(?=\d)/g, '\uff03').replace(/\s+/g, ' ').trim()).slice(0, 300).join('').trim();

async function rejectSubmission(request, env, d, params) {
  const { ApiError } = d;
  await requireAuth(request, env, d);
  if (d.truthy(env.PAUSED)) throw new ApiError(503, 'closed', MSG.paused);
  let body = {};
  const length = request.headers.get('Content-Length');
  if (length && length !== '0') body = parseJson(await readLimited(request, 4096, d, 'request'), d);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'reason')) throw new ApiError(400, 'invalid', MSG.bad);
  if (body.reason !== undefined && typeof body.reason !== 'string') throw new ApiError(400, 'invalid', 'reason must be text.');
  const reason = cleanReason(body.reason);
  const { cfg, gh } = await connect(env, d);
  const pr = await getSubmissionPr(gh, cfg, d, params.pr);
  const lim = await reserveMod(env, d);
  try {
    await gh('comment on pull request', 'POST', `/issues/${pr.number}/comments`, JSON.stringify({ body: reason ? `Closed by the site owner. Reason: ${reason}` : 'Closed by the site owner.' }));
    await gh('close pull request', 'PATCH', `/pulls/${pr.number}`, JSON.stringify({ state: 'closed' })); // the branch stays
  } catch (err) {
    await releaseMod(env, d, lim);
    throw err;
  }
  return { ok: true, pr: pr.number, state: 'closed' };
}

// ---- POST /admin/articles/remove ------------------------------------------------------------------------------------------

async function removeArticle(request, env, d) {
  const { ApiError } = d;
  await requireAuth(request, env, d);
  if (d.truthy(env.PAUSED)) throw new ApiError(503, 'closed', MSG.paused);
  const body = parseJson(await readLimited(request, 4096, d, 'request'), d);
  const invalid = (msg) => new ApiError(400, 'invalid', msg);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('The request body must be an object.');
  for (const k of Object.keys(body)) if (!['slug', 'baseCommit'].includes(k)) throw invalid(`body.${k}: unknown field`);
  const slug = body.slug;
  if (typeof slug !== 'string' || slug.length > SLUG_MAX || !SLUG_RE.test(slug)) throw invalid('slug is not a valid article address.');
  if (typeof body.baseCommit !== 'string' || !SHA_RE.test(body.baseCommit)) throw invalid('baseCommit must be a 40-character commit id.');

  const { cfg, gh } = await connect(env, d);
  const head = await readHead(gh, cfg);
  if (head.commit !== body.baseCommit) throw new ApiError(409, 'conflict', 'The site changed since you loaded it. Reload the editor.');
  const files = await readContentTree(gh, head.tree, ['content/articles', 'submissions/']);

  // Where does this article live? The manifest entry, its folder, or (merged community article) submissions/<id>/.
  const dirPrefix = `content/articles/${slug}/`;
  let manifest = null;
  let inManifest = false;
  const mEntry = files.get(MANIFEST_FILE);
  if (mEntry) {
    try { manifest = parseBytes(await readBlobBytes(gh, mEntry.sha, 'read articles.json')); } catch (err) {
      if (err instanceof GitHubError) throw err;
      throw new GitHubError('read articles.json', 0, 'articles.json is not valid JSON');
    }
    if (!manifest || !Array.isArray(manifest.articles)) throw new GitHubError('read articles.json', 0, 'unexpected shape');
    inManifest = manifest.articles.some((a) => a && a.slug === slug);
  }
  let doomed = [...files.keys()].filter((p) => p.startsWith(dirPrefix));
  let subId = null;
  const suffix = /-([0-9a-f]{6})$/.exec(slug);
  if (!inManifest && !doomed.length && suffix) {
    const ids = [...new Set([...files.keys()].map((p) => /^submissions\/([0-9a-f]{16})\//.exec(p)).filter(Boolean).map((m) => m[1]))].filter((id) => id.startsWith(suffix[1])).slice(0, 5);
    for (const id of ids) {
      const e = files.get(`submissions/${id}/submission.json`);
      if (!e) continue;
      try {
        const doc = parseBytes(await readBlobBytes(gh, e.sha, 'read submission'));
        if (doc && doc.slug === slug && doc.id === id) { subId = id; break; }
      } catch (err) {
        if (err instanceof GitHubError) throw err;
      }
    }
    if (subId) doomed = [...files.keys()].filter((p) => p.startsWith(`submissions/${subId}/`));
  }
  if (!inManifest && !doomed.length) throw new ApiError(404, 'not_found', 'There is no such article.');

  // Path allowlist: the article's own folder, a merged submission's own folder, and the manifest. Anything else is refused.
  const allowed = (p) => (p.startsWith(dirPrefix) && ARTICLE_FILE_RE.test(p) && !p.includes('..') && !p.includes('//'))
    || (subId !== null && p.startsWith(`submissions/${subId}/`) && SUBMISSION_PATH_RE.test(p));
  const odd = doomed.filter((p) => !allowed(p));
  if (odd.length) throw invalid(`The article has files this editor will not delete (${clip(odd[0], 80)}). Remove it on GitHub.`);

  const entries = doomed.map((path) => ({ path, mode: '100644', type: 'blob', sha: null }));
  if (inManifest) {
    const next = { ...manifest, articles: manifest.articles.filter((a) => !(a && a.slug === slug)) };
    const text = `${JSON.stringify(next, null, 2)}\n`;
    if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) throw new ApiError(413, 'too_large', 'articles.json would be larger than 400 KB.');
    entries.push({ path: MANIFEST_FILE, mode: '100644', type: 'blob', content: text });
  }
  for (const e of entries) { // last line of defence, independent of everything above
    if (e.path !== MANIFEST_FILE && !allowed(e.path)) throw new Error('refusing to write outside the allowed paths');
  }

  const summary = cleanSummary(`removed article ${slug}`);
  const describe = async () => [
    `Removes the article \`${slug}\`.`,
    `Files deleted: ${doomed.length}${subId ? ` (submissions/${subId}/)` : ''}${inManifest ? '; its entry in content/articles.json is removed' : ''}.`,
  ];
  const lim = await reserveMod(env, d);
  try {
    return await commitEntries({ env, d, gh, cfg, head, entries, summary, describe });
  } catch (err) {
    await releaseMod(env, d, lim);
    throw err;
  }
}
