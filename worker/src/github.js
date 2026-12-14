// GitHub App authentication and a small REST client for the Worker.
//
// App JWT (RS256, signed with WebCrypto from a PKCS#8 PEM) -> installation access token -> Git Data API.
// EVERY call goes to GITHUB_API_URL (default https://api.github.com), including the token exchange, so a local
// fake GitHub can stand in during tests. Tokens, keys and GitHub's response bodies never reach the browser.

import { Buffer } from 'node:buffer';

export const DEFAULT_API = 'https://api.github.com';

/** A problem with our own setup (bad key, missing var): logged, shown to contributors only as "server". */
export class ConfigError extends Error {}

/** GitHub answered with an error status. `rate` is set (seconds to wait) when it was a rate limit. */
export class GitHubError extends Error {
  constructor(step, status, detail, rate = null) {
    super(`GitHub step "${step}" failed with status ${status}`);
    this.step = step;
    this.status = status;
    this.detail = detail;
    this.rate = rate;
  }
}

export function apiBase(env) {
  const raw = String(env.GITHUB_API_URL || '').trim() || DEFAULT_API;
  if (!/^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(raw)) throw new ConfigError('GITHUB_API_URL is not a valid http(s) URL');
  return raw.replace(/\/+$/, '');
}

const b64url = (data) =>
  Buffer.from(data).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

function pemToDer(pem) {
  const text = String(pem || '').replace(/\\n/g, '\n').trim();
  const m = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(text);
  if (!m) {
    throw new ConfigError('GITHUB_APP_KEY must be a PKCS#8 PEM ("-----BEGIN PRIVATE KEY-----"). Convert GitHub\'s key with openssl, see setup/OWNER-CHECKLIST.md');
  }
  return Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
}

/** Sign the short-lived App JWT (iat 60 s in the past for clock skew, lives 9 minutes). */
export async function createAppJwt(appId, pem, nowMs = Date.now()) {
  let key;
  try {
    key = await crypto.subtle.importKey('pkcs8', pemToDer(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError('GITHUB_APP_KEY could not be imported as an RSA PKCS#8 key');
  }
  const now = Math.floor(nowMs / 1000);
  const id = String(appId);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: /^\d+$/.test(id) ? Number(id) : id }));
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(signature))}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function baseHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'wiki-submission-worker',
  };
}

/** One request with one retry for network errors and 5xx. Returns { res, text }. */
async function request(url, init, step) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, init);
    } catch {
      if (attempt < 1) { await sleep(400); continue; }
      throw new GitHubError(step, 0, 'network error');
    }
    if (res.status >= 500 && attempt < 1) {
      await res.arrayBuffer().catch(() => {});
      await sleep(400);
      continue;
    }
    return { res, text: await res.text() };
  }
}

function failure(step, res, text) {
  let message = '';
  try {
    const j = JSON.parse(text);
    if (j && typeof j.message === 'string') message = j.message;
  } catch { /* not JSON */ }
  let rate = null;
  const retryAfter = res.headers.get('retry-after');
  if (res.status === 429 || (res.status === 403 && (retryAfter || res.headers.get('x-ratelimit-remaining') === '0'))) {
    const n = Number(retryAfter);
    rate = Number.isFinite(n) && n > 0 ? Math.min(n, 3600) : 60;
  }
  return new GitHubError(step, res.status, message, rate);
}

/** Exchange the App JWT for an installation token (limited to the one repository). */
export async function installationToken({ env, appId, key, installationId, repoName }) {
  const jwt = await createAppJwt(appId, key);
  const { res, text } = await request(
    `${apiBase(env)}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
    {
      method: 'POST',
      headers: { ...baseHeaders(jwt), 'Content-Type': 'application/json' },
      body: JSON.stringify({ repositories: [repoName] }),
    },
    'installation token',
  );
  if (!res.ok) throw failure('installation token', res, text);
  let data = null;
  try { data = JSON.parse(text); } catch { /* handled below */ }
  if (!data || typeof data.token !== 'string' || !data.token) throw new GitHubError('installation token', 0, 'unexpected response');
  return data.token;
}

/**
 * Client bound to one repository. gh(step, method, path, body, { allow404 }) where path is relative to
 * /repos/OWNER/NAME (or absolute when it starts with "/search"), body is already a JSON string.
 * Returns parsed JSON (null for empty bodies, or for an allowed 404).
 */
export function githubClient({ env, token, repo }) {
  const base = apiBase(env);
  const headers = { ...baseHeaders(token), 'Content-Type': 'application/json' };
  return async function gh(step, method, path, body, { allow404 = false } = {}) {
    const url = path.startsWith('/search') ? `${base}${path}` : `${base}/repos/${repo}${path}`;
    const { res, text } = await request(url, { method, headers, body }, step);
    if (allow404 && res.status === 404) return null;
    if (!res.ok) throw failure(step, res, text);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new GitHubError(step, res.status, 'response was not JSON');
    }
  };
}
