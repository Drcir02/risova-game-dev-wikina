// Fake GitHub REST API for the submission Worker end-to-end tests.
// Dependency-free, in-memory, local only. Implements just what the Worker needs:
//   POST /app/installations/:id/access_tokens   (verifies the RS256 App JWT: signature, iss, iat, exp)
//   GET  /repos/:o/:r/branches/:name            GET /git/ref(s)/heads/:name   GET /git/matching-refs/...
//   GET  /git/commits/:sha                      GET /git/trees/:sha           GET /contents/:path
//   POST /git/blobs | /git/trees | /git/commits | /git/refs                   DELETE /git/refs/heads/:name
//   POST /pulls     GET /pulls?state=&head=     GET /pulls/:n      PATCH /pulls/:n (state)   GET /pulls/:n/files   PUT /pulls/:n/merge (squash)
//   POST /issues/:n/labels|comments             GET /commits/:sha/check-runs   (contents: file with base64 content, or the entries of a folder)
//   GET  /search/issues?q=...                   (minimal, open submission PR count)
// Test helpers (never used by the Worker):
//   GET  /__state                 summary: pulls, refs, request log, token/JWT log, violations, injections
//   GET  /__tree/<branch>         every file of a branch: { path: { mode, b64 } }
//   POST /__control               { op: reset | inject | clearInjections | seedPulls | seedPr | blockMerge | setChecks | closePulls | expireTokens | seedFiles | protect }
//
// Standalone:  node tools/e2e/fake-github.mjs --port 8126 --app-id 12345 --installation 678 \
//                --repo owner/name --public-key path/to/public.pem
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const sha1 = (...parts) => {
  const h = crypto.createHash('sha1');
  for (const p of parts) h.update(p);
  return h.digest('hex');
};
const b64u = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export function startFakeGithub(opts) {
  const {
    port = 8126,
    host = '127.0.0.1',
    appId,
    installationId,
    repo, // "owner/name"
    publicKeyPem,
    verbose = false,
  } = opts;
  const [owner, name] = repo.split('/');
  const publicKey = crypto.createPublicKey(publicKeyPem);
  const baseUrl = `http://${host}:${port}`;

  // ------------------------------------------------------------------ state
  let S;
  function freshState() {
    const st = {
      blobs: new Map(), // sha -> Buffer
      trees: new Map(), // sha -> Map(path -> { mode, sha })
      commits: new Map(), // sha -> { sha, tree, parents, message, author }
      refs: new Map(), // "heads/main" -> sha
      pulls: [], // PR objects
      nextPull: 1,
      requests: [], // log
      reqSeq: 0,
      tokens: new Map(), // token -> expiresMs
      tokensIssued: 0,
      jwtOk: 0,
      jwtLog: [],
      violations: [], // things a real GitHub would reject, or that smell wrong
      unhandled: [],
      injections: [],
      injSeq: 0,
    };
    const readme = Buffer.from('# fake repo\n');
    const rsha = sha1('blob ', String(readme.length), '\0', readme);
    st.blobs.set(rsha, readme);
    const tree = new Map([['README.md', { mode: '100644', sha: rsha }]]);
    const tsha = treeSha(tree);
    st.trees.set(tsha, tree);
    const csha = sha1('commit root ' + tsha);
    st.commits.set(csha, { sha: csha, tree: tsha, parents: [], message: 'initial', author: { name: 'fake', date: new Date().toISOString() } });
    st.refs.set('heads/main', csha);
    return st;
  }
  function treeSha(map) {
    const lines = [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([p, e]) => `${e.mode} ${p}\0${e.sha}`);
    return sha1('tree ', lines.join('\n'));
  }
  S = freshState();

  // ------------------------------------------------------------------ helpers
  const jsonRes = (res, status, obj, headers = {}) => {
    const body = obj === undefined ? '' : JSON.stringify(obj);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4999',
      'x-github-request-id': 'FAKE-' + S.reqSeq,
      ...headers,
    });
    res.end(status === 204 ? undefined : body);
  };
  const notFound = (res) => jsonRes(res, 404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' });
  const violation = (msg) => S.violations.push(msg);

  function prObject(pr) {
    return {
      url: `${baseUrl}/repos/${repo}/pulls/${pr.number}`,
      html_url: `${baseUrl}/${repo}/pull/${pr.number}`,
      number: pr.number,
      state: pr.state,
      title: pr.title,
      body: pr.body,
      user: { login: 'fake-app[bot]', type: 'Bot' },
      labels: pr.labels.map((l) => ({ name: l })),
      head: { ref: pr.headRef, sha: pr.headSha, label: `${owner}:${pr.headRef}`, repo: { full_name: pr.headRepo || repo } },
      base: { ref: pr.baseRef },
      draft: false,
      merged: !!pr.merged,
      created_at: pr.created_at,
    };
  }

  function verifyJwt(token) {
    const parts = token.split('.');
    if (parts.length !== 3) return 'JWT must have 3 parts';
    let header, payload;
    try {
      header = JSON.parse(b64u(parts[0]).toString());
      payload = JSON.parse(b64u(parts[1]).toString());
    } catch {
      return 'JWT header/payload is not base64url JSON';
    }
    if (header.alg !== 'RS256') return `JWT alg must be RS256 (got ${header.alg})`;
    const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), publicKey, b64u(parts[2]));
    if (!ok) return 'JWT signature does not verify against the App public key';
    if (String(payload.iss) !== String(appId)) return `JWT iss must be the App id (got ${payload.iss})`;
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isInteger(payload.iat) || !Number.isInteger(payload.exp)) return 'JWT iat/exp must be integers';
    if (payload.iat > now + 5) return `JWT iat is in the future (iat=${payload.iat} now=${now})`;
    if (payload.exp <= now) return 'JWT is expired';
    if (payload.exp > now + 605) return `JWT exp more than 10 minutes ahead (exp-now=${payload.exp - now})`;
    S.jwtLog.push({ iss: payload.iss, iatSkew: now - payload.iat, ttl: payload.exp - now, ts: now });
    S.jwtOk++;
    return null;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > 64 * 1024 * 1024) {
          reject(new Error('body too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function listPulls(query) {
    let list = S.pulls.slice();
    const state = query.get('state') || 'open';
    if (state !== 'all') list = list.filter((p) => p.state === state);
    const head = query.get('head');
    if (head) {
      const [o, ...rest] = head.split(':');
      const ref = rest.join(':');
      if (!rest.length || o !== owner) list = [];
      else list = list.filter((p) => p.headRef === ref);
    }
    const base = query.get('base');
    if (base) list = list.filter((p) => p.baseRef === base);
    list.sort((a, b) => b.number - a.number);
    const per = Math.min(100, Math.max(1, Number(query.get('per_page')) || 30));
    const page = Math.max(1, Number(query.get('page')) || 1);
    return list.slice((page - 1) * per, page * per).map(prObject);
  }

  function flattenTree(treeSha_) {
    const t = S.trees.get(treeSha_);
    return t || new Map();
  }

  // ------------------------------------------------------------------ control
  function control(body) {
    switch (body.op) {
      case 'reset': {
        const keepTokens = S.tokens; // a Worker may cache its installation token across a reset
        S = freshState();
        S.tokens = keepTokens;
        return { ok: true };
      }
      case 'inject': {
        const inj = {
          id: ++S.injSeq,
          method: body.method ? String(body.method).toUpperCase() : null,
          path: body.path ? String(body.path) : null, // regex source, tested against path after /repos/o/r (or full path)
          status: body.status ?? null,
          body: body.body ?? { message: 'FAKE_GH_SECRET_MARKER injected failure' },
          headers: body.headers || {},
          delayMs: body.delayMs || 0,
          times: body.times === undefined ? 1 : body.times, // -1 = forever
          hits: 0,
          dropConnection: !!body.dropConnection,
        };
        S.injections.push(inj);
        return { ok: true, id: inj.id };
      }
      case 'clearInjections':
        S.injections = [];
        return { ok: true };
      case 'expireTokens':
        for (const k of S.tokens.keys()) S.tokens.set(k, 0);
        return { ok: true };
      case 'seedPulls': {
        const main = S.refs.get('heads/main');
        for (let i = 0; i < (body.count || 1); i++) {
          const ref = `submission/${body.prefix || 'seed'}${String(i).padStart(4, '0')}`;
          S.refs.set(`heads/${ref}`, main);
          const pr = { number: S.nextPull++, state: 'open', title: 'seed', body: 'seed', headRef: ref, baseRef: 'main', headSha: main, labels: [], created_at: new Date().toISOString() };
          S.pulls.push(pr);
        }
        return { ok: true, open: S.pulls.filter((p) => p.state === 'open').length };
      }
      case 'seedFiles': {
        // { files: { "path": "<base64>" } }: adds files to main in one new commit (and returns its sha). Also used to simulate
        // somebody else pushing to main while an editor session is open.
        const cur = S.refs.get('heads/main');
        const map = new Map(S.trees.get(S.commits.get(cur).tree));
        for (const [p, b64] of Object.entries(body.files || {})) {
          const buf = Buffer.from(b64, 'base64');
          const bsha = sha1('blob ', String(buf.length), ' ', buf);
          S.blobs.set(bsha, buf);
          map.set(p, { mode: '100644', sha: bsha });
        }
        const tsha = treeSha(map);
        S.trees.set(tsha, map);
        const csha = sha1('commit ', JSON.stringify([tsha, cur, S.commits.size, Date.now(), Math.random()]));
        S.commits.set(csha, { sha: csha, tree: tsha, parents: [cur], message: 'seed', author: { name: 'seed', date: new Date().toISOString() } });
        S.refs.set('heads/main', csha);
        return { ok: true, commit: csha };
      }
      case 'protect': {
        // Branch protection on main: the ref PATCH of that branch fails (default 422 like GitHub's "Changes must be made through
        // a pull request"; pass status 403 for the other shape). { op:'protect', status?, message?, branch? }; status:0 turns it off.
        S.protect = body.status === 0 ? null : { branch: body.branch || 'main', status: body.status || 422, message: body.message || 'Changes must be made through a pull request.' };
        return { ok: true };
      }
      case 'seedPr': {
        // { branch, files: { path: base64 | null (delete) }, title?, body?, headRepo? }: a branch one commit ahead of main with these
        // changes, and an open pull request for it. Returns { pr, sha }.
        const cur = S.refs.get('heads/main');
        const map = new Map(S.trees.get(S.commits.get(cur).tree));
        for (const [p, b64] of Object.entries(body.files || {})) {
          if (b64 === null) { map.delete(p); continue; }
          const buf = Buffer.from(b64, 'base64');
          const bsha = sha1('blob ', String(buf.length), '\0', buf);
          S.blobs.set(bsha, buf);
          map.set(p, { mode: '100644', sha: bsha });
        }
        const tsha = treeSha(map);
        S.trees.set(tsha, map);
        const csha = sha1('commit ', JSON.stringify([tsha, cur, S.commits.size, Date.now(), Math.random()]));
        S.commits.set(csha, { sha: csha, tree: tsha, parents: [cur], message: 'pr', author: { name: 'seed', date: new Date().toISOString() } });
        S.refs.set(`heads/${body.branch}`, csha);
        const pr = { number: S.nextPull++, state: 'open', title: body.title || 'seeded', body: body.body || '', headRef: body.branch, baseRef: 'main', headSha: csha, labels: [], created_at: body.createdAt || new Date().toISOString(), headRepo: body.headRepo, comments: [] };
        S.pulls.push(pr);
        return { ok: true, pr: pr.number, sha: csha };
      }
      case 'blockMerge':
        // PUT /pulls/:n/merge fails with this status (default 405 "Pull request is not mergeable"); status:0 turns it off.
        S.blockMerge = body.status === 0 ? null : { status: body.status || 405, message: body.message || 'Pull request is not mergeable' };
        return { ok: true };
      case 'setChecks':
        // { name?, status?, conclusion?, sha? (default: every PR head) }: check runs reported for commits. status:null removes them.
        S.checks = S.checks || new Map();
        for (const sha of body.sha ? [body.sha] : S.pulls.map((x) => x.headSha)) {
          if (body.status === null) S.checks.delete(sha);
          else S.checks.set(sha, [{ name: body.name || 'paths-guard', status: body.status || 'completed', conclusion: body.conclusion ?? 'success' }]);
        }
        return { ok: true };
      case 'closePulls':
        for (const p of S.pulls) p.state = 'closed';
        return { ok: true };
      default:
        return { ok: false, error: 'unknown op' };
    }
  }

  // ------------------------------------------------------------------ main handler
  async function handler(req, res) {
    const url = new URL(req.url, baseUrl);
    const method = req.method;
    const pathname = decodeURIComponent(url.pathname);

    // ---- test-only endpoints
    if (pathname.startsWith('/__')) {
      if (pathname === '/__state' && method === 'GET') {
        return jsonRes(res, 200, {
          repo,
          tokensIssued: S.tokensIssued,
          jwtOk: S.jwtOk,
          jwtLog: S.jwtLog,
          violations: S.violations,
          unhandled: S.unhandled,
          injections: S.injections.map((i) => ({ id: i.id, method: i.method, path: i.path, status: i.status, times: i.times, hits: i.hits })),
          refs: Object.fromEntries(S.refs),
          commits: [...S.commits.values()].map((c) => ({ sha: c.sha, tree: c.tree, parents: c.parents, message: c.message, author: c.author })),
          pulls: S.pulls.map((p) => ({ ...prObject(p), headRef: p.headRef, headSha: p.headSha, comments: p.comments || [] })),
          requests: S.requests,
          counts: { blobs: S.blobs.size, trees: S.trees.size, commits: S.commits.size, openPulls: S.pulls.filter((p) => p.state === 'open').length },
        });
      }
      if (pathname.startsWith('/__tree/') && method === 'GET') {
        const ref = pathname.slice('/__tree/'.length);
        const sha = S.refs.get(`heads/${ref}`);
        if (!sha) return notFound(res);
        const files = {};
        for (const [p, e] of flattenTree(S.commits.get(sha).tree)) {
          files[p] = { mode: e.mode, b64: (S.blobs.get(e.sha) || Buffer.alloc(0)).toString('base64') };
        }
        return jsonRes(res, 200, files);
      }
      if (pathname === '/__control' && method === 'POST') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw.toString() || '{}');
        } catch {
          return jsonRes(res, 400, { message: 'bad json' });
        }
        return jsonRes(res, 200, control(body));
      }
      return notFound(res);
    }

    const entry = { n: ++S.reqSeq, method, path: pathname + url.search, status: 0, ts: Date.now(), auth: 'none' };
    S.requests.push(entry);
    const finish = (status, obj, headers) => {
      entry.status = status;
      if (verbose) console.log(`[fake-github] ${method} ${entry.path} -> ${status}`);
      return jsonRes(res, status, obj, headers);
    };
    const raw = await readBody(req);

    // ---- injected failures (matched before auth so they hit any call)
    const relPath = pathname.startsWith(`/repos/${repo}`) ? pathname.slice(`/repos/${repo}`.length) : pathname;
    for (const inj of S.injections) {
      if (inj.times === 0) continue;
      if (inj.method && inj.method !== method) continue;
      if (inj.path && !new RegExp(inj.path).test(relPath) && !new RegExp(inj.path).test(pathname)) continue;
      inj.hits++;
      if (inj.times > 0) inj.times--;
      entry.injected = inj.id;
      if (inj.delayMs) await new Promise((r) => setTimeout(r, inj.delayMs));
      if (inj.dropConnection) {
        entry.status = -1;
        return req.socket.destroy();
      }
      if (inj.status) return finish(inj.status, inj.body, inj.headers);
      break; // delay-only injection: continue normally
    }

    // ---- common header hygiene (real GitHub rejects a missing User-Agent)
    if (!req.headers['user-agent']) {
      violation(`${method} ${pathname}: missing User-Agent (real GitHub answers 403)`);
      return finish(403, { message: 'Request forbidden by administrative rules. Please make sure your request has a User-Agent header.' });
    }
    const authz = String(req.headers['authorization'] || '');
    const bearer = /^(?:Bearer|token) (.+)$/i.exec(authz);
    if (!bearer) return finish(401, { message: 'Requires authentication' });
    const cred = bearer[1];
    const accept = String(req.headers['accept'] || '');
    if (!/application\/vnd\.github/i.test(accept)) violation(`${method} ${pathname}: Accept header is not application/vnd.github+json (got "${accept}")`);

    // ---- App installation token exchange
    const m = /^\/app\/installations\/([^/]+)\/access_tokens$/.exec(pathname);
    if (m) {
      entry.auth = 'jwt';
      if (method !== 'POST') return finish(404, { message: 'Not Found' });
      if (cred.startsWith('ghs_')) return finish(401, { message: "A JSON web token could not be decoded" });
      const err = verifyJwt(cred);
      if (err) {
        violation('jwt: ' + err);
        return finish(401, { message: 'A JSON web token could not be decoded: ' + err });
      }
      if (m[1] !== String(installationId)) return finish(404, { message: 'Not Found' });
      const token = 'ghs_' + crypto.randomBytes(18).toString('hex');
      const exp = Date.now() + 3600_000;
      S.tokens.set(token, exp);
      S.tokensIssued++;
      return finish(201, {
        token,
        expires_at: new Date(exp).toISOString().replace(/\.\d+Z$/, 'Z'),
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        repository_selection: 'selected',
      });
    }

    // ---- everything else needs a live installation token
    const exp = S.tokens.get(cred);
    if (!exp || exp <= Date.now()) {
      entry.auth = 'bad';
      return finish(401, { message: 'Bad credentials' });
    }
    entry.auth = 'installation';

    if (!pathname.startsWith(`/repos/${repo}`) && !pathname.startsWith('/search/')) {
      S.unhandled.push(`${method} ${pathname}`);
      return finish(404, { message: 'Not Found (fake-github: outside the configured repo)' });
    }
    const p = relPath;
    let body = null;
    if (raw.length && (method === 'POST' || method === 'PATCH' || method === 'PUT')) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return finish(400, { message: 'Problems parsing JSON' });
      }
    }

    let mm;
    // repo info
    if (p === '' && method === 'GET') return finish(200, { full_name: repo, default_branch: 'main', private: false });

    // branches
    if ((mm = /^\/branches\/(.+)$/.exec(p)) && method === 'GET') {
      const sha = S.refs.get(`heads/${mm[1]}`);
      if (!sha) return finish(404, { message: 'Branch not found' });
      const c = S.commits.get(sha);
      return finish(200, { name: mm[1], commit: { sha, commit: { tree: { sha: c.tree }, message: c.message } } });
    }
    // single ref (both the singular and the older plural route)
    if ((mm = /^\/git\/refs?\/(heads\/.+)$/.exec(p)) && method === 'GET') {
      const sha = S.refs.get(mm[1]);
      if (!sha) return finish(404, { message: 'Not Found' });
      return finish(200, { ref: `refs/${mm[1]}`, object: { sha, type: 'commit' } });
    }
    if ((mm = /^\/git\/matching-refs\/(heads\/.*)$/.exec(p)) && method === 'GET') {
      const out = [...S.refs.entries()].filter(([k]) => k.startsWith(mm[1])).map(([k, sha]) => ({ ref: `refs/${k}`, object: { sha, type: 'commit' } }));
      return finish(200, out);
    }
    if ((mm = /^\/git\/commits\/([0-9a-f]{40})$/.exec(p)) && method === 'GET') {
      const c = S.commits.get(mm[1]);
      if (!c) return finish(404, { message: 'Not Found' });
      return finish(200, { sha: c.sha, tree: { sha: c.tree }, parents: c.parents.map((s) => ({ sha: s })), message: c.message, author: c.author });
    }
    if ((mm = /^\/git\/trees\/([0-9a-f]{40})$/.exec(p)) && method === 'GET') {
      const t = S.trees.get(mm[1]);
      if (!t) return finish(404, { message: 'Not Found' });
      return finish(200, { sha: mm[1], truncated: false, tree: [...t.entries()].map(([path, e]) => ({ path, mode: e.mode, type: 'blob', sha: e.sha, size: (S.blobs.get(e.sha) || Buffer.alloc(0)).length })) });
    }
    if ((mm = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(p)) && method === 'GET') {
      const b = S.blobs.get(mm[1]);
      if (!b) return finish(404, { message: 'Not Found' });
      return finish(200, { sha: mm[1], size: b.length, encoding: 'base64', content: b.toString('base64') });
    }
    if ((mm = /^\/contents\/(.*)$/.exec(p)) && method === 'GET') {
      const ref = url.searchParams.get('ref') || 'main';
      const csha = /^[0-9a-f]{40}$/.test(ref) ? ref : S.refs.get(`heads/${ref}`);
      const c = csha && S.commits.get(csha);
      if (!c) return finish(404, { message: 'No commit found for the ref ' + ref });
      const want = mm[1].replace(/\/+$/, '');
      const files = flattenTree(c.tree);
      const fileObj = (k) => {
        const buf = S.blobs.get(files.get(k).sha) || Buffer.alloc(0);
        return { type: 'file', name: k.split('/').pop(), path: k, sha: files.get(k).sha, size: buf.length };
      };
      if (files.has(want)) return finish(200, { ...fileObj(want), encoding: 'base64', content: (S.blobs.get(files.get(want).sha) || Buffer.alloc(0)).toString('base64') });
      const kids = new Map();
      for (const k of files.keys()) {
        if (!k.startsWith(want + '/')) continue;
        const rest = k.slice(want.length + 1);
        const first = rest.split('/')[0];
        if (rest === first) kids.set(first, fileObj(k));
        else if (!kids.has(first)) kids.set(first, { type: 'dir', name: first, path: `${want}/${first}`, sha: sha1('dir ', want, first), size: 0 });
      }
      if (kids.size) return finish(200, [...kids.values()]);
      return finish(404, { message: 'Not Found' });
    }

    // blobs
    if (p === '/git/blobs' && method === 'POST') {
      if (!body || typeof body.content !== 'string') return finish(422, { message: 'Validation Failed', errors: ['content is required'] });
      let buf;
      if (body.encoding === 'base64') {
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body.content.replace(/\s+/g, ''))) return finish(422, { message: 'content is not valid Base64' });
        buf = Buffer.from(body.content, 'base64');
      } else if (!body.encoding || body.encoding === 'utf-8') buf = Buffer.from(body.content, 'utf8');
      else return finish(422, { message: 'Validation Failed' });
      const sha = sha1('blob ', String(buf.length), '\0', buf);
      S.blobs.set(sha, buf);
      return finish(201, { sha, url: `${baseUrl}/repos/${repo}/git/blobs/${sha}` });
    }

    // trees
    if (p === '/git/trees' && method === 'POST') {
      if (!body || !Array.isArray(body.tree)) return finish(422, { message: 'Validation Failed', errors: ['tree is required'] });
      let map = new Map();
      if (body.base_tree) {
        const base = S.trees.get(body.base_tree);
        if (!base) return finish(422, { message: 'GitRPC::BadObjectState (base_tree does not exist)' });
        map = new Map(base);
      }
      for (const e of body.tree) {
        if (typeof e.path !== 'string' || !e.path || e.path.startsWith('/') || e.path.split('/').some((s) => s === '..' || s === '.' || s === '')) {
          violation(`tree path rejected by fake (unsafe): ${JSON.stringify(e.path)}`);
          return finish(422, { message: 'tree.path contains an invalid path', errors: [e.path] });
        }
        if (!['100644', '100755', '040000', '160000', '120000'].includes(String(e.mode || '100644'))) return finish(422, { message: 'tree.mode is not a valid mode' });
        if (e.sha === null) {
          map.delete(e.path);
          continue;
        }
        let bsha = e.sha;
        if (typeof e.content === 'string') {
          const buf = Buffer.from(e.content, 'utf8');
          bsha = sha1('blob ', String(buf.length), '\0', buf);
          S.blobs.set(bsha, buf);
        } else if (!bsha || !S.blobs.has(bsha)) {
          return finish(422, { message: `GitRPC::BadObjectState: tree.sha ${bsha} does not exist` });
        }
        map.set(e.path, { mode: String(e.mode || '100644'), sha: bsha });
      }
      const tsha = treeSha(map);
      S.trees.set(tsha, map);
      return finish(201, { sha: tsha, url: `${baseUrl}/repos/${repo}/git/trees/${tsha}`, truncated: false, tree: [...map.entries()].map(([path, e]) => ({ path, mode: e.mode, type: 'blob', sha: e.sha })) });
    }

    // commits
    if (p === '/git/commits' && method === 'POST') {
      if (!body || typeof body.message !== 'string' || !S.trees.has(body.tree) || !Array.isArray(body.parents)) {
        return finish(422, { message: 'Validation Failed', errors: ['message/tree/parents invalid'] });
      }
      for (const par of body.parents) if (!S.commits.has(par)) return finish(422, { message: 'parent does not exist' });
      const sha = sha1('commit ', JSON.stringify([body.tree, body.parents, body.message, S.commits.size, Date.now()]));
      S.commits.set(sha, { sha, tree: body.tree, parents: body.parents, message: body.message, author: body.author || { name: 'fake-app[bot]', date: new Date().toISOString() } });
      return finish(201, { sha, tree: { sha: body.tree }, parents: body.parents.map((s) => ({ sha: s })), message: body.message });
    }

    // refs
    if (p === '/git/refs' && method === 'POST') {
      if (!body || typeof body.ref !== 'string' || !body.ref.startsWith('refs/heads/')) return finish(422, { message: 'Validation Failed', errors: ['ref must start with refs/heads/'] });
      const key = body.ref.slice('refs/'.length);
      if (!S.commits.has(body.sha)) return finish(422, { message: 'Object does not exist' });
      if (S.refs.has(key)) return finish(422, { message: 'Reference already exists' });
      S.refs.set(key, body.sha);
      return finish(201, { ref: body.ref, object: { sha: body.sha, type: 'commit' } });
    }
    if ((mm = /^\/git\/refs\/(heads\/.+)$/.exec(p)) && method === 'DELETE') {
      if (!S.refs.has(mm[1])) return finish(422, { message: 'Reference does not exist' });
      S.refs.delete(mm[1]);
      return finish(204);
    }
    if ((mm = /^\/git\/refs\/(heads\/.+)$/.exec(p)) && method === 'PATCH') {
      if (S.protect && mm[1] === `heads/${S.protect.branch}`) return finish(S.protect.status, { message: S.protect.message });
      if (!S.refs.has(mm[1])) return finish(422, { message: 'Reference does not exist' });
      S.refs.set(mm[1], body.sha);
      return finish(200, { ref: `refs/${mm[1]}`, object: { sha: body.sha, type: 'commit' } });
    }

    // pulls
    if (p === '/pulls' && method === 'POST') {
      if (!body || !body.title || !body.head || !body.base) return finish(422, { message: 'Validation Failed', errors: ['title, head and base are required'] });
      const headRef = String(body.head).replace(/^[^:]+:/, '');
      const sha = S.refs.get(`heads/${headRef}`);
      if (!sha) return finish(422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }] });
      if (!S.refs.has(`heads/${body.base}`)) return finish(422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid' }] });
      if (S.pulls.some((x) => x.state === 'open' && x.headRef === headRef)) {
        return finish(422, { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: `A pull request already exists for ${owner}:${headRef}.` }] });
      }
      const pr = { number: S.nextPull++, state: 'open', title: String(body.title), body: String(body.body ?? ''), headRef, baseRef: body.base, headSha: sha, labels: [], created_at: new Date().toISOString() };
      S.pulls.push(pr);
      return finish(201, prObject(pr));
    }
    if (p === '/pulls' && method === 'GET') return finish(200, listPulls(url.searchParams));
    if ((mm = /^\/pulls\/(\d+)$/.exec(p)) && method === 'GET') {
      const pr = S.pulls.find((x) => x.number === Number(mm[1]));
      return pr ? finish(200, prObject(pr)) : finish(404, { message: 'Not Found' });
    }
    if ((mm = /^\/pulls\/(\d+)\/files$/.exec(p)) && method === 'GET') {
      const pr = S.pulls.find((x) => x.number === Number(mm[1]));
      if (!pr) return finish(404, { message: 'Not Found' });
      const hc = S.commits.get(pr.headSha);
      const was = flattenTree(S.commits.get(hc.parents[0] || pr.headSha).tree);
      const now = flattenTree(hc.tree);
      const out = [];
      for (const [k, e] of now) {
        if (!was.has(k)) out.push({ filename: k, status: 'added', sha: e.sha });
        else if (was.get(k).sha !== e.sha) out.push({ filename: k, status: 'modified', sha: e.sha });
      }
      for (const k of was.keys()) if (!now.has(k)) out.push({ filename: k, status: 'removed' });
      return finish(200, out);
    }
    if ((mm = /^\/pulls\/(\d+)\/merge$/.exec(p)) && method === 'PUT') {
      const pr = S.pulls.find((x) => x.number === Number(mm[1]));
      if (!pr) return finish(404, { message: 'Not Found' });
      if (S.blockMerge) return finish(S.blockMerge.status, { message: S.blockMerge.message });
      if (pr.state !== 'open') return finish(405, { message: 'Pull Request is not mergeable' });
      if (body && body.sha && body.sha !== pr.headSha) return finish(409, { message: 'Head branch was modified. Review and try the merge again.' });
      if (!body || body.merge_method !== 'squash') violation('merge without merge_method squash');
      // squash: apply the PR's own changes (head vs its parent) on top of the current main
      const hc = S.commits.get(pr.headSha);
      const was = flattenTree(S.commits.get(hc.parents[0]).tree);
      const now = flattenTree(hc.tree);
      const cur = S.refs.get(`heads/${pr.baseRef}`);
      const map = new Map(S.trees.get(S.commits.get(cur).tree));
      for (const [k, e] of now) if (!was.has(k) || was.get(k).sha !== e.sha) map.set(k, e);
      for (const k of was.keys()) if (!now.has(k)) map.delete(k);
      const tsha = treeSha(map);
      S.trees.set(tsha, map);
      const csha = sha1('commit ', JSON.stringify([tsha, cur, S.commits.size, Date.now(), Math.random()]));
      S.commits.set(csha, { sha: csha, tree: tsha, parents: [cur], message: String((body && body.commit_title) || 'squash'), author: { name: 'fake-merge', date: new Date().toISOString() } });
      S.refs.set(`heads/${pr.baseRef}`, csha);
      pr.state = 'closed';
      pr.merged = true;
      return finish(200, { sha: csha, merged: true, message: 'Pull Request successfully merged' });
    }
    if ((mm = /^\/pulls\/(\d+)$/.exec(p)) && method === 'PATCH') {
      const pr = S.pulls.find((x) => x.number === Number(mm[1]));
      if (!pr) return finish(404, { message: 'Not Found' });
      if (body && (body.state === 'closed' || body.state === 'open')) pr.state = body.state;
      return finish(200, prObject(pr));
    }
    if ((mm = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(p)) && method === 'GET') {
      const runs = (S.checks && S.checks.get(mm[1])) || [];
      return finish(200, { total_count: runs.length, check_runs: runs });
    }
    if ((mm = /^\/issues\/(\d+)\/labels$/.exec(p)) && method === 'POST') {
      const pr = S.pulls.find((x) => x.number === Number(mm[1]));
      if (!pr) return finish(404, { message: 'Not Found' });
      for (const l of (body && body.labels) || []) if (!pr.labels.includes(l)) pr.labels.push(l);
      return finish(200, pr.labels.map((l) => ({ name: l })));
    }
    if ((mm = /^\/issues\/(\d+)\/comments$/.exec(p)) && method === 'POST') {
      const pr = S.pulls.find((x) => x.number === Number(mm[1]));
      if (pr) (pr.comments = pr.comments || []).push(String(body && body.body));
      return finish(201, { id: 1, body: body && body.body });
    }

    // search (minimal)
    if (pathname === '/search/issues' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      let list = S.pulls.filter((x) => x.state === (/is:closed/.test(q) ? 'closed' : 'open'));
      const hm = /head:(\S+)/.exec(q);
      if (hm) list = list.filter((x) => x.headRef.startsWith(hm[1]));
      return finish(200, { total_count: list.length, incomplete_results: false, items: list.slice(0, 30).map((x) => ({ number: x.number, title: x.title, pull_request: {} })) });
    }

    S.unhandled.push(`${method} ${p}`);
    return finish(404, { message: `Not Found (fake-github: unhandled route ${method} ${p})` });
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch((e) => {
      try {
        jsonRes(res, 500, { message: 'fake-github internal error: ' + e.message });
      } catch {}
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () =>
      resolve({
        url: baseUrl,
        port,
        server,
        get state() {
          return S;
        },
        close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
      }),
    );
  });
}

// ---------------------------------------------------------------- standalone
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (k, d) => {
    const i = process.argv.indexOf('--' + k);
    return i > 0 ? process.argv[i + 1] : d;
  };
  const pub = arg('public-key');
  if (!pub) {
    console.error('usage: node fake-github.mjs --public-key key.pem [--port 8126 --app-id 1 --installation 2 --repo owner/name]');
    process.exit(2);
  }
  startFakeGithub({
    port: Number(arg('port', 8126)),
    appId: arg('app-id', '12345'),
    installationId: arg('installation', '678'),
    repo: arg('repo', 'octo/wiki'),
    publicKeyPem: fs.readFileSync(pub, 'utf8'),
    verbose: true,
  }).then((f) => console.log('fake GitHub on ' + f.url));
}
