// Self-test of the fake GitHub server (so a red Worker test is never caused by a buggy fake).
import crypto from 'node:crypto';
import { assert, eq, request, makeKeys } from './lib.mjs';

const b64u = (b) => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
export function signJwt(privateKeyPem, claims, header = { alg: 'RS256', typ: 'JWT' }) {
  const h = b64u(JSON.stringify(header));
  const p = b64u(JSON.stringify(claims));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKeyPem);
  return `${h}.${p}.${b64u(sig)}`;
}

export async function runSelfTest(H, { fake, privateKey, appId, installationId, repo }) {
  const now = Math.floor(Date.now() / 1000);
  const gh = (path, { method = 'GET', token, body, headers = {} } = {}) =>
    request(fake.url + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'user-agent': 'e2e-selftest', accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  const exch = (jwt) => gh(`/app/installations/${installationId}/access_tokens`, { method: 'POST', token: jwt });
  const good = () => signJwt(privateKey, { iss: appId, iat: now - 30, exp: now + 300 });

  await H.test('fake-github', 'JWT: valid RS256 token is exchanged; bad signature / alg / iss / exp / iat are refused', async () => {
    const ok = await exch(good());
    eq(ok.status, 201, 'valid jwt');
    assert(/^ghs_/.test(ok.json.token) && ok.json.expires_at, 'token shape');
    const other = makeKeys().privateKey;
    eq((await exch(signJwt(other, { iss: appId, iat: now - 30, exp: now + 300 }))).status, 401, 'foreign key');
    eq((await exch(signJwt(privateKey, { iss: appId, iat: now - 700, exp: now - 100 }))).status, 401, 'expired');
    eq((await exch(signJwt(privateKey, { iss: 'someone-else', iat: now - 30, exp: now + 300 }))).status, 401, 'wrong iss');
    eq((await exch(signJwt(privateKey, { iss: appId, iat: now - 30, exp: now + 3600 }))).status, 401, 'exp too far');
    eq((await exch(signJwt(privateKey, { iss: appId, iat: now + 500, exp: now + 900 }))).status, 401, 'iat in the future');
    eq((await exch(signJwt(privateKey, { iss: appId, iat: now - 30, exp: now + 300 }, { alg: 'RS512' }))).status, 401, 'alg');
    eq((await exch('not.a.jwt')).status, 401, 'garbage');
    eq((await gh(`/app/installations/999/access_tokens`, { method: 'POST', token: good() })).status, 404, 'wrong installation id');
    eq((await gh(`/repos/${repo}/branches/main`, { token: good() })).status, 401, 'a JWT is not an installation token');
    eq((await gh(`/repos/${repo}/branches/main`)).status, 401, 'no auth');
  });

  await H.test('fake-github', 'Git Data sequence: branch, blob, tree (base_tree + inline content), commit, ref, PR, lookup by head, duplicates -> 422', async () => {
    const tok = (await exch(good())).json.token;
    const br = await gh(`/repos/${repo}/branches/main`, { token: tok });
    eq(br.status, 200);
    const baseSha = br.json.commit.sha;
    const baseTree = br.json.commit.commit.tree.sha;
    const ref = await gh(`/repos/${repo}/git/ref/heads/main`, { token: tok });
    eq(ref.json.object.sha, baseSha, 'ref/main');
    eq((await gh(`/repos/${repo}/git/commits/${baseSha}`, { token: tok })).json.tree.sha, baseTree, 'commit tree');
    const blob = await gh(`/repos/${repo}/git/blobs`, { method: 'POST', token: tok, body: { content: Buffer.from('imgbytes').toString('base64'), encoding: 'base64' } });
    eq(blob.status, 201);
    const bad = await gh(`/repos/${repo}/git/trees`, { method: 'POST', token: tok, body: { base_tree: baseTree, tree: [{ path: '../evil', mode: '100644', type: 'blob', content: 'x' }] } });
    eq(bad.status, 422, 'unsafe tree path');
    const tree = await gh(`/repos/${repo}/git/trees`, { method: 'POST', token: tok, body: { base_tree: baseTree, tree: [{ path: 'submissions/abc/submission.json', mode: '100644', type: 'blob', content: '{"a":1}' }, { path: 'submissions/abc/images/c1.webp', mode: '100644', type: 'blob', sha: blob.json.sha }] } });
    eq(tree.status, 201);
    const commit = await gh(`/repos/${repo}/git/commits`, { method: 'POST', token: tok, body: { message: 'm', tree: tree.json.sha, parents: [baseSha] } });
    eq(commit.status, 201);
    eq((await gh(`/repos/${repo}/git/refs`, { method: 'POST', token: tok, body: { ref: 'refs/heads/submission/abc', sha: commit.json.sha } })).status, 201, 'create ref');
    eq((await gh(`/repos/${repo}/git/refs`, { method: 'POST', token: tok, body: { ref: 'refs/heads/submission/abc', sha: commit.json.sha } })).status, 422, 'ref exists');
    const pr = await gh(`/repos/${repo}/pulls`, { method: 'POST', token: tok, body: { title: 't', head: 'submission/abc', base: 'main', body: 'b' } });
    eq(pr.status, 201);
    eq((await gh(`/repos/${repo}/pulls`, { method: 'POST', token: tok, body: { title: 't', head: 'submission/abc', base: 'main', body: 'b' } })).status, 422, 'PR exists');
    const owner = repo.split('/')[0];
    const found = await gh(`/repos/${repo}/pulls?state=all&head=${owner}:submission/abc`, { token: tok });
    eq(found.json.length, 1, 'lookup by head');
    eq((await gh(`/repos/${repo}/pulls?state=open&head=${owner}:submission/nope`, { token: tok })).json.length, 0, 'lookup miss');
    eq((await gh(`/repos/${repo}/pulls?state=open`, { token: tok })).json.length, 1, 'open list');
    const files = (await request(`${fake.url}/__tree/submission/abc`, { method: 'GET' })).json;
    assert(files['README.md'] && files['submissions/abc/submission.json'] && Buffer.from(files['submissions/abc/images/c1.webp'].b64, 'base64').toString() === 'imgbytes', 'tree contents');
  });

  await H.test('fake-github', 'control endpoint: failure injection (status, times, path regex), delay, seedPulls, reset', async () => {
    const tok = (await exch(good())).json.token;
    const ctl = (b) => request(`${fake.url}/__control`, { method: 'POST', body: JSON.stringify(b), headers: { 'content-type': 'application/json' } });
    await ctl({ op: 'inject', method: 'GET', path: '/branches/main$', status: 500, times: 2 });
    eq((await gh(`/repos/${repo}/branches/main`, { token: tok })).status, 500);
    eq((await gh(`/repos/${repo}/branches/main`, { token: tok })).status, 500);
    eq((await gh(`/repos/${repo}/branches/main`, { token: tok })).status, 200, 'injection used up');
    await ctl({ op: 'inject', method: 'GET', path: '/branches/main$', delayMs: 300, times: 1 });
    const t0 = Date.now();
    eq((await gh(`/repos/${repo}/branches/main`, { token: tok })).status, 200);
    assert(Date.now() - t0 >= 280, 'delay applied');
    await ctl({ op: 'seedPulls', count: 7, prefix: 'st' });
    eq((await gh(`/repos/${repo}/pulls?state=open&per_page=100`, { token: tok })).json.length, 8, 'seeded + earlier PR');
    await ctl({ op: 'reset' });
    const st = (await request(`${fake.url}/__state`, { method: 'GET' })).json;
    eq(st.pulls.length, 0, 'reset clears pulls');
    eq(st.requests.length, 0, 'reset clears the request log');
  });
}
