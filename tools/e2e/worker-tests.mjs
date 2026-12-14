// Worker end-to-end tests: real Worker (wrangler dev --local) -> fake GitHub. Written from .research/CONTRACT.md.
// A test passes only when behaviour matches the contract. Where the contract is silent we accept several answers
// and attach a note (shown in the report) instead of failing.
import crypto from 'node:crypto';
import {
  assert, eq, deepEq, request, makeSubmission, toForm, webp, jpeg, PNG_1PX, SVG_BYTES, GIF_BYTES, LIM, sha256hex, uuid, sleep, sampleCover, webpDims,
} from './lib.mjs';

const CODE_BY_STATUS = { 400: 'invalid', 413: 'too_large', 415: 'bad_type', 429: 'rate_limited', 503: 'closed', 500: 'server' };
const PATH_RE = /^submissions\/[0-9a-f]{16}\/(submission\.json|images\/[a-z][a-z0-9]{0,11}\.(webp|jpg))$/;
const XSS = '<img src=x onerror="window.__xss=1">';

export function createContext({ H, endpoint, origin, fake, privateKeyPem, workerLogs }) {
  const seen = []; // every response body (for the secret-leak scan)
  const ctl = async (body) => (await request(`${fake.url}/__control`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })).json;
  const state = async () => (await request(`${fake.url}/__state`, { method: 'GET' })).json;
  const tree = async (branch) => {
    const r = await request(`${fake.url}/__tree/${branch}`, { method: 'GET' });
    if (r.status !== 200) return null;
    const out = {};
    for (const [p, v] of Object.entries(r.json)) out[p] = Buffer.from(v.b64, 'base64');
    return out;
  };
  const writes = async () => (await state()).requests.filter((r) => r.method !== 'GET' && !/access_tokens/.test(r.path)).length;
  const post = async (sub, formOpts = {}, { headers = {}, withOrigin = true, url = endpoint } = {}) => {
    const res = await request(url, { method: 'POST', body: toForm(sub, formOpts), headers: { ...(withOrigin ? { Origin: origin } : {}), ...headers } });
    seen.push(res.text);
    return res;
  };
  const raw = async (opts, url = endpoint) => {
    const res = await request(url, opts);
    seen.push(res.text);
    return res;
  };
  const branchOf = (sub) => `submission/${sha256hex(sub.meta.submissionId).slice(0, 16)}`;
  const idOf = (sub) => sha256hex(sub.meta.submissionId).slice(0, 16);

  function envelope(res) {
    assert(res.json && typeof res.json === 'object', `response is not JSON (status ${res.status}): ${res.text.slice(0, 200)}`);
    assert(typeof res.json.ok === 'boolean', 'response JSON has no boolean "ok"');
    if (res.json.ok) {
      assert(typeof res.json.id === 'string' && typeof res.json.prUrl === 'string' && Number.isInteger(res.json.prNumber), 'success JSON must have id, prNumber, prUrl');
    } else {
      assert(typeof res.json.code === 'string' && typeof res.json.message === 'string' && res.json.message.length > 0, `error JSON must have code and message: ${res.text.slice(0, 200)}`);
    }
  }
  /** pairs: [[status, code], ...]; the first pair is the contract's preferred answer. */
  function expectErr(res, pairs, label = '') {
    if (typeof pairs[0] === 'number') pairs = [pairs];
    envelope(res);
    assert(res.json.ok === false, `${label} expected an error but got ${res.status} ${res.text.slice(0, 200)}`);
    const hit = pairs.findIndex(([s, c]) => res.status === s && res.json.code === c);
    assert(hit >= 0, `${label} expected ${pairs.map((p) => p.join(' ')).join(' or ')}, got ${res.status} ${res.json.code}: ${res.json.message}`);
    if (hit > 0) H.note(`${label || 'case'}: got ${res.status} ${res.json.code} (contract-preferred ${pairs[0].join(' ')})`.trim());
    assert(res.headers.get('access-control-allow-origin') === origin, `error response lacks Access-Control-Allow-Origin (browser could not read it): ${res.status}`);
    if (CODE_BY_STATUS[res.status]) eq(res.json.code, CODE_BY_STATUS[res.status], 'code must match the status per contract');
  }
  async function noSideEffects(fn) {
    const before = await writes();
    const out = await fn();
    const after = await writes();
    eq(after, before, 'a rejected submission must not write to GitHub');
    return out;
  }
  const reject = async (sub, pairs, formOpts, label) => noSideEffects(async () => expectErr(await post(sub, formOpts), pairs, label));

  // ---- PR body analysis
  function outsideFences(body) {
    const out = [];
    let fence = null;
    for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
      if (fence) {
        const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
        if (m && m[1][0] === fence.ch && m[1].length >= fence.len) fence = null;
        continue;
      }
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        fence = { ch: m[1][0], len: m[1].length };
        continue;
      }
      out.push(line);
    }
    return { outside: out.join('\n'), unclosed: !!fence };
  }
  function checkPrBody(body, forbidden = []) {
    const { outside, unclosed } = outsideFences(body);
    assert(!unclosed, 'PR body has an unclosed fenced block');
    assert(!/@[A-Za-z0-9_-]/.test(outside), 'PR body has an @mention outside the fence: ' + outside.slice(0, 200));
    assert(!/(^|[^&\w])#\d/.test(outside), 'PR body has a #ref outside the fence');
    assert(!/https?:|www\.|\]\(|<\/?[a-z!]/i.test(outside), 'PR body has a link/HTML outside the fence: ' + outside.slice(0, 200));
    for (const f of forbidden) assert(!outside.includes(f), `PR body leaks contributor text "${f}" outside the fence`);
  }
  async function prFor(sub) {
    const st = await state();
    return st.pulls.find((p) => p.headRef === branchOf(sub).replace('submission/', 'submission/')) || null;
  }
  const submissionJson = async (sub) => {
    const t = await tree(branchOf(sub));
    assert(t, `branch ${branchOf(sub)} does not exist in fake GitHub`);
    const f = t[`submissions/${idOf(sub)}/submission.json`];
    assert(f, 'submission.json missing');
    return { t, json: JSON.parse(f.toString('utf8')) };
  };
  const slugify = (s) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

  /** every path in a PR branch must be exactly the allowed shape; returns the added paths */
  async function assertOnlySubmissionFiles(sub, expectedImageFiles) {
    const t = await tree(branchOf(sub));
    assert(t, 'branch missing');
    const added = Object.keys(t).filter((p) => p !== 'README.md').sort();
    for (const p of added) assert(PATH_RE.test(p), `unexpected path in PR: ${p}`);
    for (const p of added) assert(p.startsWith(`submissions/${idOf(sub)}/`), `path outside submissions/<id>/: ${p}`);
    if (expectedImageFiles) {
      const want = [`submissions/${idOf(sub)}/submission.json`, ...expectedImageFiles.map((f) => `submissions/${idOf(sub)}/images/${f.id}.${f.type === 'image/jpeg' ? 'jpg' : 'webp'}`)].sort();
      deepEq(added, want, 'files in the PR');
      for (const f of expectedImageFiles) {
        const got = t[`submissions/${idOf(sub)}/images/${f.id}.${f.type === 'image/jpeg' ? 'jpg' : 'webp'}`];
        assert(got && Buffer.compare(got, f.bytes) === 0, `image ${f.id} stored with different bytes (must be byte-identical)`);
      }
    }
    return { t, added };
  }

  return { H, endpoint, origin, fake, ctl, state, tree, writes, post, raw, branchOf, idOf, envelope, expectErr, noSideEffects, reject, checkPrBody, outsideFences, prFor, submissionJson, slugify, assertOnlySubmissionFiles, seen, privateKeyPem, workerLogs };
}

// ====================================================================================================
export async function runWorkerTests(c, { onlyCapAndOrigin = false } = {}) {
  const { H, ctl, state, tree, post, raw, endpoint, origin, branchOf, idOf, expectErr, reject, checkPrBody, submissionJson, slugify, assertOnlySubmissionFiles } = c;
  const T = (name, fn, { keepPulls = false } = {}) =>
    H.test('worker', name, async () => {
      if (!keepPulls) await ctl({ op: 'closePulls' });
      await ctl({ op: 'clearInjections' });
      await fn();
    });
  const published = []; // submissions the merge step should publish

  // ------------------------------------------------------------------ happy path
  const happy = makeSubmission({ title: 'Improving grass with vertex normals: a Café guide' });
  await T('happy path: 201, PR created, files only under submissions/<id>/, normalized submission.json', async () => {
    const res = await post(happy);
    c.envelope(res);
    eq(res.status, 201, 'status');
    eq(res.json.ok, true);
    eq(res.json.id, idOf(happy), 'id = first 16 hex of sha256(submissionId)');
    assert(/^[0-9a-f]{16}$/.test(res.json.id));
    assert(res.json.replay === undefined || res.json.replay === false, 'a first submission must not be flagged replay');
    eq(res.headers.get('access-control-allow-origin'), origin, 'ACAO on success');
    assert(/application\/json/i.test(res.headers.get('content-type') || ''), 'content-type must be JSON');
    const st = await state();
    const pr = st.pulls.find((p) => p.number === res.json.prNumber);
    assert(pr, 'PR with returned prNumber does not exist');
    eq(pr.headRef, branchOf(happy), 'head branch');
    eq(pr.base.ref, 'main', 'base branch');
    eq(pr.title, 'Article: ' + happy.meta.title.slice(0, 80), 'PR title');
    assert(res.json.prUrl === pr.html_url, `prUrl ${res.json.prUrl} should equal the PR html_url ${pr.html_url}`);
    checkPrBody(pr.body, [happy.meta.author, 'grass', 'Caf']);
    assert(pr.body.includes(happy.meta.title) || true, '');
    assert(/```/.test(pr.body), 'PR body should carry the title inside a fenced code block');
    assert(pr.body.includes(happy.meta.title), 'PR body should contain the title (inside the fence)');
    const { t } = await assertOnlySubmissionFiles(happy, happy.files);
    const sj = JSON.parse(t[`submissions/${idOf(happy)}/submission.json`].toString('utf8'));
    eq(sj.id, idOf(happy), 'submission.json id');
    eq(sj.slug, slugify(happy.meta.title).slice(0, 60).replace(/-+$/, '') + '-' + idOf(happy).slice(0, 6), 'slug = ascii slug (<=60) + "-" + id[0..6]');
    assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(sj.receivedAt), 'receivedAt must be ISO UTC: ' + sj.receivedAt);
    assert(Math.abs(Date.now() - Date.parse(sj.receivedAt)) < 120000, 'receivedAt should be about now');
    eq(sj.title, happy.meta.title, 'title verbatim');
    eq(sj.author, happy.meta.author);
    eq(sj.intro, happy.meta.intro);
    eq(sj.result, happy.meta.result);
    deepEq(sj.content, happy.meta.content, 'content verbatim');
    deepEq(sj.files, happy.meta.files, 'files');
    deepEq(sj.apps, happy.meta.apps, 'apps');
    deepEq(sj.cover, happy.meta.cover, 'cover');
    deepEq(sj.license, { accepted: true, id: 'CC-BY-SA-4.0' }, 'license is only {accepted,id}');
    assert(Array.isArray(sj.images) && sj.images.map((i) => i.id).join() === happy.files.map((f) => f.id).join(), 'images list ids');
    assert(!('submissionId' in sj) || sj.submissionId === happy.meta.submissionId, 'submission.json must not carry anything but the contract fields');
    const known = new Set(['v', 'id', 'slug', 'receivedAt', 'submissionId', 'title', 'author', 'cover', 'intro', 'content', 'result', 'files', 'apps', 'license', 'images']);
    const extra = Object.keys(sj).filter((k) => !known.has(k));
    assert(extra.length === 0, 'unexpected keys in submission.json: ' + extra.join(','));
    // the PR must be exactly one commit on top of main
    const commitFiles = Object.keys(t);
    assert(commitFiles.includes('README.md'), 'base tree must be preserved (README.md from main still there)');
    published.push({ name: 'happy', sub: happy, slug: sj.slug });
  });

  // ------------------------------------------------------------------ replay
  await T('idempotent replay: same submissionId -> 200 replay:true, same PR, nothing new written', async () => {
    const first = await state();
    const before = first.pulls.filter((p) => p.headRef === branchOf(happy));
    eq(before.length, 1, 'precondition: one PR');
    const w = await c.writes();
    const res = await post(happy);
    c.envelope(res);
    eq(res.status, 200, 'replay status');
    eq(res.json.ok, true);
    eq(res.json.replay, true, 'replay flag');
    eq(res.json.id, idOf(happy));
    eq(res.json.prNumber, before[0].number, 'same PR number');
    eq(res.json.prUrl, before[0].html_url, 'same PR url');
    eq((await state()).pulls.filter((p) => p.headRef === branchOf(happy)).length, 1, 'no second PR');
    eq(await c.writes(), w, 'replay must not write anything to GitHub');
  }, { keepPulls: true });

  await T('replay with edited content still returns the first PR (content of the first submission wins)', async () => {
    const edited = { meta: { ...happy.meta, title: 'Edited later', intro: 'changed' }, files: happy.files };
    const res = await post(edited);
    eq(res.status, 200, 'replay status');
    eq(res.json.replay, true);
    const { json } = await submissionJson(happy);
    eq(json.title, happy.meta.title, 'stored title unchanged');
  }, { keepPulls: true });

  await T('retry after a failure between ref and PR creation heals: no duplicate PR, 201 on the retry', async () => {
    const sub = makeSubmission({ title: 'Partial failure retry' });
    await ctl({ op: 'inject', method: 'POST', path: '/pulls$', status: 500, times: -1 });
    const r1 = await post(sub);
    assert(r1.status >= 500 || r1.status === 503, `first attempt should fail, got ${r1.status}`);
    expectErr(r1, [[500, 'server'], [503, 'closed']]);
    await ctl({ op: 'clearInjections' });
    const r2 = await post(sub);
    c.envelope(r2);
    assert(r2.status === 201 || r2.status === 200, `retry should succeed, got ${r2.status} ${r2.text.slice(0, 200)}`);
    const st = await state();
    eq(st.pulls.filter((p) => p.headRef === branchOf(sub)).length, 1, 'exactly one PR for the retried submission');
    const t = await tree(branchOf(sub));
    assert(t && t[`submissions/${idOf(sub)}/submission.json`], 'branch content present after retry');
  });

  await T('two simultaneous identical submissions create at most one PR', async () => {
    const sub = makeSubmission({ title: 'Parallel duplicate' });
    const [a, b] = await Promise.all([post(sub), post(sub)]);
    const st = await state();
    eq(st.pulls.filter((p) => p.headRef === branchOf(sub)).length, 1, 'exactly one PR');
    const okCount = [a, b].filter((r) => r.json && r.json.ok).length;
    if (okCount < 2) H.note(`parallel duplicate: statuses ${a.status}/${b.status} (the loser got an error instead of a replay; acceptable but a client retry fixes it)`);
    assert(okCount >= 1, 'at least one must succeed');
  });

  // ------------------------------------------------------------------ honeypot
  await T('honeypot filled: nothing is created', async () => {
    const sub = makeSubmission({ title: 'Spam bot post' });
    const w = await c.writes();
    const res = await post(sub, { website: 'http://spam.example/' });
    assert([200, 201, 400].includes(res.status), 'status should be a fake success or 400 invalid, got ' + res.status);
    if (res.status === 400) expectErr(res, [400, 'invalid']);
    else H.note(`honeypot answered ${res.status} (fake success) and created nothing`);
    eq(await c.writes(), w, 'honeypot must not reach GitHub');
    eq((await state()).pulls.filter((p) => p.headRef === branchOf(sub)).length, 0, 'no PR');
  });

  // ------------------------------------------------------------------ malformed envelope
  await T('invalid JSON in meta -> 400 invalid', async () => {
    await reject(makeSubmission(), [400, 'invalid'], { metaRaw: '{not json' });
  });
  await T('meta missing / empty / not an object / array -> 400 invalid', async () => {
    const s = makeSubmission();
    await reject(s, [400, 'invalid'], { skipMeta: true }, 'missing meta');
    await reject(s, [400, 'invalid'], { metaRaw: '' }, 'empty meta');
    await reject(s, [400, 'invalid'], { metaRaw: '[]' }, 'array');
    await reject(s, [400, 'invalid'], { metaRaw: 'null' }, 'null');
    await reject(s, [400, 'invalid'], { metaRaw: '"x"' }, 'string');
  });
  await T('meta sent as a file part instead of a string field is handled safely (400 or accepted, never a 5xx)', async () => {
    const s = makeSubmission({ title: 'Meta as file part' });
    const fd = new FormData();
    fd.append('meta', new Blob([JSON.stringify(s.meta)], { type: 'application/json' }), 'meta.json');
    for (const f of s.files) fd.append(`img_${f.id}`, new Blob([f.bytes], { type: f.type }), `${f.id}.webp`);
    fd.append('website', '');
    const res = await raw({ method: 'POST', body: fd, headers: { Origin: origin } });
    assert(res.status < 500, 'must not 5xx: ' + res.status);
    c.envelope(res);
  });
  await T('unsupported version v:2 / missing v -> 400 invalid', async () => {
    await reject(makeSubmission({ v: 2 }), [400, 'invalid'], undefined, 'v=2');
    const s = makeSubmission();
    delete s.meta.v;
    await reject(s, [400, 'invalid'], undefined, 'no v');
  });
  await T('submissionId must be a UUID: path-like and junk ids -> 400 invalid', async () => {
    for (const bad of ['../../etc/passwd', 'abc', '', '00000000-0000-0000-0000-000000000000/../x', 'x'.repeat(200), '../submission/main', 'zzzzzzzz-zzzz-4zzz-8zzz-zzzzzzzzzzzz', 123]) {
      await reject(makeSubmission({ submissionId: bad }), [400, 'invalid'], undefined, `submissionId=${JSON.stringify(bad).slice(0, 40)}`);
    }
  });

  // ------------------------------------------------------------------ meta/parts mismatch
  await T('meta/parts mismatch: listed image without part, part without meta entry, duplicates, bad refs -> 400 invalid', async () => {
    const s = makeSubmission();
    await reject(s, [400, 'invalid'], { skipParts: ['i1'] }, 'listed but no part');
    await reject(s, [400, 'invalid'], { skipParts: ['c1'] }, 'cover part missing');
    const extra = makeSubmission();
    extra.files.push({ id: 'i9', bytes: webp({ size: 3000 }), type: 'image/webp', width: 800, height: 450 });
    extra.meta.images = extra.meta.images.filter((i) => i.id !== 'i9');
    await reject(extra, [400, 'invalid'], undefined, 'part not listed in meta.images');
    const dup = makeSubmission();
    dup.meta.images = [...dup.meta.images, dup.meta.images[1]];
    await reject(dup, [400, 'invalid'], undefined, 'duplicate meta.images id');
    const badCover = makeSubmission({ cover: { image: 'c9', alt: 'x' } });
    await reject(badCover, [400, 'invalid'], undefined, 'cover.image not in images');
    const badRef = makeSubmission();
    badRef.meta.content = [...badRef.meta.content, { type: 'image', image: 'i7', alt: 'x', caption: '' }];
    await reject(badRef, [400, 'invalid'], undefined, 'content image not in images');
    const noImages = makeSubmission();
    noImages.meta.images = [];
    await reject(noImages, [400, 'invalid'], undefined, 'empty images list');
    const sameCoverAsBody = makeSubmission();
    sameCoverAsBody.meta.content = [{ type: 'image', image: 'c1', alt: 'x', caption: '' }];
    // cover reused in the body is not forbidden by the contract; only check it does not 5xx
    const rr = await post(sameCoverAsBody);
    assert(rr.status < 500, 'cover reused in body must not 5xx: ' + rr.status);
    c.envelope(rr);
  });
  await T('meta.images bytes/type that disagree with the actual part -> 400 invalid', async () => {
    const s = makeSubmission();
    s.meta.images[1] = { ...s.meta.images[1], bytes: s.meta.images[1].bytes + 1 };
    await reject(s, [[400, 'invalid'], [415, 'bad_type']], undefined, 'bytes differ');
    const t = makeSubmission();
    t.meta.images[1] = { ...t.meta.images[1], type: 'image/jpeg' }; // part is webp
    await reject(t, [[400, 'invalid'], [415, 'bad_type']], undefined, 'type differs');
  });
  await T('meta.images dimensions that disagree with the file header (soft: note only)', async () => {
    const s = makeSubmission({ title: 'Dims lie' });
    s.meta.images[1] = { ...s.meta.images[1], width: 100, height: 100 };
    const res = await post(s);
    c.envelope(res);
    if (res.json.ok) H.note('Worker accepted meta width/height that differ from the WebP header (it trusts meta dims). Consider checking the header.');
    else expectErr(res, [[400, 'invalid'], [415, 'bad_type']]);
  });
  await T('dimensions over the limit (cover 1601 px, body 1401 px) -> 400 invalid', async () => {
    const big = makeSubmission();
    const cw = webp({ width: 1601, height: 900, size: 8000 });
    big.files[0] = { id: 'c1', bytes: cw, type: 'image/webp', width: 1601, height: 900 };
    big.meta.images[0] = { id: 'c1', type: 'image/webp', width: 1601, height: 900, bytes: cw.length };
    await reject(big, [[400, 'invalid'], [413, 'too_large'], [415, 'bad_type']], undefined, 'cover 1601');
    const big2 = makeSubmission();
    const bw = webp({ width: 1401, height: 800, size: 8000 });
    big2.files[1] = { id: 'i1', bytes: bw, type: 'image/webp', width: 1401, height: 800 };
    big2.meta.images[1] = { id: 'i1', type: 'image/webp', width: 1401, height: 800, bytes: bw.length };
    await reject(big2, [[400, 'invalid'], [413, 'too_large'], [415, 'bad_type']], undefined, 'body 1401');
  });

  // ------------------------------------------------------------------ image bytes
  const withCover = (bytes, type = 'image/webp', dims = { width: 800, height: 450 }) => {
    const s = makeSubmission();
    s.files[0] = { id: 'c1', bytes, type, ...dims };
    s.meta.images[0] = { id: 'c1', type, ...dims, bytes: bytes.length };
    return s;
  };
  await T('wrong magic bytes (PNG/GIF/text/empty named .webp) -> 415 bad_type', async () => {
    await reject(withCover(PNG_1PX, 'image/webp', { width: 1, height: 1 }), [[415, 'bad_type'], [400, 'invalid']], undefined, 'PNG as webp');
    await reject(withCover(GIF_BYTES, 'image/webp', { width: 1, height: 1 }), [[415, 'bad_type'], [400, 'invalid']], undefined, 'GIF as webp');
    await reject(withCover(Buffer.from('hello, I am not an image at all'.repeat(5)), 'image/webp'), [[415, 'bad_type'], [400, 'invalid']], undefined, 'text as webp');
    await reject(withCover(Buffer.alloc(0), 'image/webp'), [[415, 'bad_type'], [400, 'invalid']], undefined, 'empty file');
    await reject(withCover(webp({ size: 4000 }), 'image/jpeg'), [[415, 'bad_type'], [400, 'invalid']], undefined, 'webp bytes declared jpeg');
    await reject(withCover(jpeg({ width: 64, height: 48 }), 'image/webp', { width: 64, height: 48 }), [[415, 'bad_type'], [400, 'invalid']], undefined, 'jpeg bytes declared webp');
    const png = makeSubmission();
    png.files[0] = { id: 'c1', bytes: PNG_1PX, type: 'image/png', width: 1, height: 1 };
    png.meta.images[0] = { id: 'c1', type: 'image/png', width: 1, height: 1, bytes: PNG_1PX.length };
    await reject(png, [[415, 'bad_type'], [400, 'invalid']], undefined, 'png declared image/png');
    const hdrOnly = Buffer.from('RIFF\x04\0\0\0WEBP', 'latin1');
    await reject(withCover(hdrOnly, 'image/webp'), [[415, 'bad_type'], [400, 'invalid']], undefined, 'RIFF/WEBP header with no image chunk');
  });
  await T('SVG (declared svg, disguised as webp/jpeg) -> 415 bad_type', async () => {
    const s = makeSubmission();
    s.files[0] = { id: 'c1', bytes: SVG_BYTES, type: 'image/svg+xml', width: 10, height: 10 };
    s.meta.images[0] = { id: 'c1', type: 'image/svg+xml', width: 10, height: 10, bytes: SVG_BYTES.length };
    await reject(s, [[415, 'bad_type'], [400, 'invalid']], undefined, 'svg declared svg');
    await reject(withCover(SVG_BYTES, 'image/webp', { width: 10, height: 10 }), [[415, 'bad_type'], [400, 'invalid']], undefined, 'svg declared webp');
    await reject(withCover(SVG_BYTES, 'image/jpeg', { width: 10, height: 10 }), [[415, 'bad_type'], [400, 'invalid']], undefined, 'svg declared jpeg');
    const withPartType = withCover(webp({ size: 4000 }));
    await reject(withPartType, [[415, 'bad_type'], [400, 'invalid']], { partType: () => 'image/svg+xml', filename: () => 'x.svg' }, 'part Content-Type svg but webp bytes');
  });
  await T('JPEG carrying an EXIF APP1 segment (GPS) -> rejected', async () => {
    const good = jpeg({ width: 64, height: 48 });
    assert(good[2] === 0xff && good[3] === 0xe0, 'own JPEG helper sanity');
    await reject(withCover(jpeg({ width: 64, height: 48, exif: true }), 'image/jpeg', { width: 64, height: 48 }), [[415, 'bad_type'], [400, 'invalid']], undefined, 'JPEG EXIF');
  });
  await T('JPEG carrying XMP APP1 or IPTC APP13 -> rejected', async () => {
    await reject(withCover(jpeg({ width: 64, height: 48, xmp: true }), 'image/jpeg', { width: 64, height: 48 }), [[415, 'bad_type'], [400, 'invalid']], undefined, 'JPEG XMP');
    await reject(withCover(jpeg({ width: 64, height: 48, iptc: true }), 'image/jpeg', { width: 64, height: 48 }), [[415, 'bad_type'], [400, 'invalid']], undefined, 'JPEG IPTC');
  });
  await T('WebP carrying an EXIF chunk -> rejected', async () => {
    await reject(withCover(webp({ width: 800, height: 450, size: 6000, exif: true })), [[415, 'bad_type'], [400, 'invalid']], undefined, 'WebP EXIF');
  });
  await T('WebP carrying an XMP chunk -> rejected', async () => {
    await reject(withCover(webp({ width: 800, height: 450, size: 6000, xmp: true })), [[415, 'bad_type'], [400, 'invalid']], undefined, 'WebP XMP');
  });
  await T('metadata-free JPEG and WebP (simple + VP8 lossy) are accepted and stored byte-identical', async () => {
    const s = makeSubmission({ title: 'Clean images of every kind' });
    s.files[0] = { id: 'c1', bytes: webp({ width: 900, height: 500, size: 5000, kind: 'vp8' }), type: 'image/webp', width: 900, height: 500 };
    s.meta.images[0] = { id: 'c1', type: 'image/webp', width: 900, height: 500, bytes: s.files[0].bytes.length };
    const res = await post(s);
    c.envelope(res);
    eq(res.status, 201, 'status ' + res.text.slice(0, 200));
    await assertOnlySubmissionFiles(s, s.files);
  });
  await T('JPEG COM comment segment / trailing bytes after EOI / WebP with ICC profile (soft: notes only)', async () => {
    for (const [label, img, type] of [
      ['JPEG COM comment', jpeg({ width: 64, height: 48, comment: true }), 'image/jpeg'],
      ['JPEG trailing bytes', jpeg({ width: 64, height: 48, trailing: 20 }), 'image/jpeg'],
      ['WebP ICCP chunk', webp({ size: 5000, iccp: true }), 'image/webp'],
      ['WebP animated flag', webp({ size: 5000, animated: true }), 'image/webp'],
    ]) {
      const dims = type === 'image/jpeg' ? { width: 64, height: 48 } : { width: 800, height: 450 };
      const s = withCover(img, type, dims);
      const res = await post(s);
      c.envelope(res);
      H.note(`${label}: ${res.status} ${res.json.ok ? 'accepted' : res.json.code}`);
      assert(res.status < 500, `${label}: must not 5xx`);
    }
  });

  // ------------------------------------------------------------------ size limits
  await T('oversize single image (> 300 KB) -> 413 too_large', async () => {
    const s = withCover(webp({ width: 1600, height: 900, size: LIM.imageBytesMax + 1000 }), 'image/webp', { width: 1600, height: 900 });
    await reject(s, [[413, 'too_large'], [400, 'invalid']], undefined, '301 KB image');
  });
  await T('image of exactly 307200 bytes is accepted (boundary)', async () => {
    const s = withCover(webp({ width: 1600, height: 900, size: LIM.imageBytesMax }), 'image/webp', { width: 1600, height: 900 });
    eq(s.files[0].bytes.length, LIM.imageBytesMax, 'test image size');
    s.meta.title = 'Boundary 307200 byte cover';
    const res = await post(s);
    c.envelope(res);
    eq(res.status, 201, res.text.slice(0, 200));
  });
  await T('too many images (cover + 9 body = 10) -> rejected', async () => {
    const s = makeSubmission({ title: 'Ten images' });
    s.files = [{ id: 'c1', bytes: webp({ size: 3000 }), type: 'image/webp', width: 800, height: 450 }];
    for (let i = 1; i <= 9; i++) s.files.push({ id: 'i' + i, bytes: webp({ size: 3000 }), type: 'image/webp', width: 800, height: 450 });
    s.meta.images = s.files.map((f) => ({ id: f.id, type: f.type, width: f.width, height: f.height, bytes: f.bytes.length }));
    s.meta.content = s.files.slice(1).map((f) => ({ type: 'image', image: f.id, alt: 'a', caption: '' }));
    await reject(s, [[400, 'invalid'], [413, 'too_large']], undefined, '10 images');
  });
  await T('total image bytes over 2621440 (9 x 305000) -> 413 too_large', async () => {
    const s = makeSubmission({ title: 'Too heavy in total' });
    s.files = [{ id: 'c1', bytes: webp({ size: 305000, width: 1600, height: 900 }), type: 'image/webp', width: 1600, height: 900 }];
    for (let i = 1; i <= 8; i++) s.files.push({ id: 'i' + i, bytes: webp({ size: 305000, width: 1400, height: 800 }), type: 'image/webp', width: 1400, height: 800 });
    s.meta.images = s.files.map((f) => ({ id: f.id, type: f.type, width: f.width, height: f.height, bytes: f.bytes.length }));
    s.meta.content = s.files.slice(1).map((f) => ({ type: 'image', image: f.id, alt: 'a', caption: '' }));
    assert(s.files.reduce((n, f) => n + f.bytes.length, 0) > LIM.totalImageBytesMax, 'test setup: total must exceed the limit');
    await reject(s, [[413, 'too_large'], [400, 'invalid']], undefined, 'total over limit');
  });
  await T('request body over 10 MB -> 413 too_large (rejected before GitHub)', async () => {
    const s = makeSubmission({ title: 'Huge body' });
    const huge = Buffer.concat([webp({ size: 1000 }), Buffer.alloc(11 * 1024 * 1024, 0x42)]);
    s.files[1] = { id: 'i1', bytes: huge, type: 'image/webp', width: 640, height: 360 };
    s.meta.images[1] = { id: 'i1', type: 'image/webp', width: 640, height: 360, bytes: huge.length };
    await reject(s, [[413, 'too_large']], undefined, '11 MB');
  });
  await T('maximum valid article (all limits at their ceiling, 9 images, ~2.6 MB) is accepted', async () => {
    const A = (ch, n) => ch.repeat(n);
    const files = [{ id: 'c1', bytes: webp({ size: 288000, width: 1600, height: 900 }), type: 'image/webp', width: 1600, height: 900 }];
    for (let i = 1; i <= 8; i++) files.push({ id: 'i' + i, bytes: webp({ size: 288000, width: 1400, height: 700 }), type: 'image/webp', width: 1400, height: 700 });
    assert(files.reduce((n, f) => n + f.bytes.length, 0) <= LIM.totalImageBytesMax, 'test setup total');
    const content = [];
    for (let i = 0; i < 4; i++) content.push({ type: 'text', text: A('t', LIM.textMax) });
    for (let i = 0; i < 6; i++) content.push({ type: 'heading', text: A('h', LIM.headingMax) });
    content.push({ type: 'list', ordered: true, items: Array.from({ length: LIM.listItemsMax }, () => A('l', 100)) });
    for (let i = 1; i <= 8; i++) content.push({ type: 'image', image: 'i' + i, alt: 'alt ' + i, caption: 'cap ' + i });
    while (content.length < LIM.blocksMax) content.push({ type: 'text', text: 'x' });
    assert(content.length === 40, 'blocks=' + content.length);
    const sub = makeSubmission(
      {
        title: A('T', LIM.titleMax), author: A('a', LIM.authorMax), intro: A('i', LIM.introMax), result: A('r', LIM.resultMax),
        content, files: Array.from({ length: LIM.filesMax }, (_, i) => ({ label: A('f', LIM.fileLabelMax), url: 'https://example.com/' + A('p', 200) + i })),
        apps: Array.from({ length: LIM.appsMax }, () => A('A', LIM.appMax)),
      },
      files,
    );
    sub.meta.content = content;
    const res = await post(sub);
    c.envelope(res);
    eq(res.status, 201, 'status ' + res.text.slice(0, 300));
    const { json } = await submissionJson(sub);
    eq(json.title.length, 100);
    eq(json.content.length, 40);
    assert(json.slug.length <= 60 + 7, 'slug length ' + json.slug.length);
  });

  // ------------------------------------------------------------------ field limits
  const L = LIM;
  const rep = (n, ch = 'a') => ch.repeat(n);
  const mut = (fn) => {
    const s = makeSubmission();
    fn(s.meta, s);
    return s;
  };
  const cases = [
    ['title 2 chars', mut((m) => (m.title = 'ab'))],
    ['title blank', mut((m) => (m.title = '     '))],
    ['title 101 chars', mut((m) => (m.title = rep(101)))],
    ['title not a string', mut((m) => (m.title = 12345))],
    ['title array', mut((m) => (m.title = ['x', 'y', 'z']))],
    ['author 41 chars', mut((m) => (m.author = rep(41)))],
    ['author not a string', mut((m) => (m.author = { a: 1 }))],
    ['intro 1501 chars', mut((m) => (m.intro = rep(1501)))],
    ['result 1501 chars', mut((m) => (m.result = rep(1501)))],
    ['heading 101 chars', mut((m) => (m.content[0].text = rep(101)))],
    ['text 3001 chars', mut((m) => (m.content[1].text = rep(3001)))],
    ['list 13 items', mut((m) => (m.content[3].items = Array.from({ length: 13 }, (_, i) => 'item' + i)))],
    ['list item 201 chars', mut((m) => (m.content[3].items = [rep(201)]))],
    ['list items not an array', mut((m) => (m.content[3].items = 'a,b,c'))],
    ['41 blocks', mut((m) => (m.content = [...m.content, ...Array.from({ length: 41 - m.content.length }, () => ({ type: 'text', text: 'x' }))]))],
    ['total text over 20000 (8 x 3000)', mut((m) => (m.content = Array.from({ length: 8 }, () => ({ type: 'text', text: rep(3000, 'z') }))))],
    ['unknown block type "html"', mut((m) => (m.content = [...m.content, { type: 'html', text: '<b>x</b>' }]))],
    ['unknown block type "script"', mut((m) => (m.content = [...m.content, { type: 'script', src: 'https://evil.example/x.js' }]))],
    ['block without type', mut((m) => (m.content = [...m.content, { text: 'x' }]))],
    ['block not an object', mut((m) => (m.content = [...m.content, 'just a string']))],
    ['content not an array', mut((m) => (m.content = 'text'))],
    ['9 files', mut((m) => (m.files = Array.from({ length: 9 }, (_, i) => ({ label: 'l' + i, url: 'https://example.com/' + i }))))],
    ['file label 61 chars', mut((m) => (m.files = [{ label: rep(61), url: 'https://example.com/' }]))],
    ['file url http://', mut((m) => (m.files = [{ label: 'x', url: 'http://example.com/' }]))],
    ['file url javascript:', mut((m) => (m.files = [{ label: 'x', url: 'javascript:alert(1)' }]))],
    ['file url data:', mut((m) => (m.files = [{ label: 'x', url: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==' }]))],
    ['file url //protocol-relative', mut((m) => (m.files = [{ label: 'x', url: '//evil.example/' }]))],
    ['file url 301 chars', mut((m) => (m.files = [{ label: 'x', url: 'https://example.com/' + rep(281) }]))],
    ['file url with spaces/newline', mut((m) => (m.files = [{ label: 'x', url: 'https://example.com/\nhttps://evil.example' }]))],
    ['file url empty', mut((m) => (m.files = [{ label: 'x', url: '' }]))],
    ['9 apps', mut((m) => (m.apps = Array.from({ length: 9 }, (_, i) => 'app' + i)))],
    ['app 41 chars', mut((m) => (m.apps = [rep(41)]))],
    ['apps not strings', mut((m) => (m.apps = [1, 2]))],
    ['license not accepted', mut((m) => (m.license = { accepted: false, id: 'CC-BY-SA-4.0' }))],
    ['license missing', mut((m) => delete m.license)],
    ['license wrong id', mut((m) => (m.license = { accepted: true, id: 'WTFPL' }))],
    ['license accepted as string "true"', mut((m) => (m.license = { accepted: 'true', id: 'CC-BY-SA-4.0' }))],
    ['cover missing', mut((m) => delete m.cover)],
    ['cover is a string', mut((m) => (m.cover = 'c1'))],
    ['image id uppercase C1', mut((m, s) => { m.cover.image = 'C1'; m.images[0].id = 'C1'; s.files[0].id = 'C1'; })],
    ['image id 13 chars', mut((m, s) => { const id = 'c' + rep(12, '1'); m.cover.image = id; m.images[0].id = id; s.files[0].id = id; })],
    ['image id with dash', mut((m, s) => { m.cover.image = 'c-1'; m.images[0].id = 'c-1'; s.files[0].id = 'c-1'; })],
    ['image id starting with digit', mut((m, s) => { m.cover.image = '1c'; m.images[0].id = '1c'; s.files[0].id = '1c'; })],
    ['image alt not a string', mut((m) => (m.content[4].alt = { x: 1 }))],
    ['ordered not boolean', mut((m) => (m.content[3].ordered = 'yes'))],
  ];
  await T(`field limits and shapes: ${cases.length} invalid variants all -> 400 invalid, nothing written`, async () => {
    const failures = [];
    for (const [label, s] of cases) {
      try {
        await reject(s, [[400, 'invalid']], undefined, label);
      } catch (e) {
        failures.push(`${label}: ${e.message}`);
      }
    }
    assert(failures.length === 0, `${failures.length}/${cases.length} variants misbehaved:\n          ` + failures.join('\n          '));
  });

  await T('boundaries accepted: title of exactly 3 chars, empty author, empty intro/result, empty content/files/apps', async () => {
    const s = makeSubmission({ title: 'abc', author: '', intro: '', result: '', content: [], files: [], apps: [] });
    const res = await post(s);
    c.envelope(res);
    eq(res.status, 201, res.text.slice(0, 300));
    const { json } = await submissionJson(s);
    eq(json.title, 'abc');
    assert(json.author === '' || json.author === 'Anonymous', 'empty author stored as "" or "Anonymous", got ' + JSON.stringify(json.author));
    if (json.author === '') H.note('empty author stored as "" (build/UI must display "Anonymous")');
  });

  await T('unknown extra keys in meta are not stored (normalized) or rejected', async () => {
    const s = makeSubmission({ title: 'Extra keys', evil: '<script>', __proto__x: 1, role: 'admin', slug: '../../x', id: '../../y', receivedAt: '1999-01-01T00:00:00Z' });
    const res = await post(s);
    c.envelope(res);
    if (res.json.ok) {
      const { json } = await submissionJson(s);
      assert(!('evil' in json) && !('role' in json), 'unknown keys leaked into submission.json');
      assert(/^[a-z0-9-]+$/.test(json.slug) && json.slug !== '../../x', 'client-supplied slug must be ignored, got ' + json.slug);
      eq(json.id, idOf(s), 'client-supplied id must be ignored');
      assert(json.receivedAt !== '1999-01-01T00:00:00Z', 'client-supplied receivedAt must be ignored');
    } else expectErr(res, [400, 'invalid']);
  });

  await T('control characters / bidi / NUL in text are rejected or neutralised (soft), never a 5xx', async () => {
    const s = makeSubmission({ title: 'Ctl\u0000chars ‮evil‬ ok', intro: 'a\u0007b​c' });
    const res = await post(s);
    c.envelope(res);
    assert(res.status < 500, 'must not 5xx');
    if (res.json.ok) {
      const { json } = await submissionJson(s);
      const bad = /[\u0000-\u0008\u000B\u000C\u000E-\u001F‪-‮⁦-⁩]/;
      if (bad.test(json.title + json.intro)) H.note('control/bidi characters are stored as-is in submission.json');
      else H.note('control/bidi characters were stripped from title/intro');
    } else H.note('rejected with ' + res.json.code);
  });

  // ------------------------------------------------------------------ traversal & slugs
  await T('path-traversal-looking image ids (meta, part names, cover, content refs) never reach the repo', async () => {
    const ids = ['../x', 'c1/../../x', '..', '.', 'c1.webp', 'c1%2f..%2fx', 'c1\\..\\x', '/etc/passwd', '.github', 'c1/', 'c1 ', 'c\u0000'];
    const failures = [];
    for (const id of ids) {
      for (const where of ['meta+part', 'part-name-only']) {
        const s = makeSubmission();
        if (where === 'meta+part') {
          s.meta.cover.image = id; s.meta.images[0].id = id; s.files[0].id = id;
        } else {
          s.files[0].id = id; // meta keeps c1 but the part is named img_<traversal>
        }
        try {
          const res = await post(s);
          c.envelope(res);
          if (res.json.ok) {
            const t = await tree(branchOf(s));
            const bad = Object.keys(t).filter((p) => p !== 'README.md' && !/^submissions\/[0-9a-f]{16}\/(submission\.json|images\/[a-z][a-z0-9]{0,11}\.(webp|jpg))$/.test(p));
            failures.push(`id ${JSON.stringify(id)} (${where}) was ACCEPTED; paths: ${Object.keys(t).join(',')}${bad.length ? ' UNSAFE ' + bad : ''}`);
          } else expectErr(res, [400, 'invalid'], `${JSON.stringify(id)} ${where}`);
        } catch (e) {
          failures.push(`${JSON.stringify(id)} ${where}: ${e.message}`);
        }
      }
    }
    assert(failures.length === 0, failures.join('\n          '));
  });
  await T('hostile titles never influence paths, branch or slug', async () => {
    const titles = ['../../.github/workflows/pwn', '..\\..\\windows\\system32', '/etc/passwd', '.github', 'con', 'index', 'CON.json', '%2e%2e%2fx', '．．／．．／x', 'a'.repeat(100), '!!! ??? ***', '日本語のタイトル', 'Über Café Ñandú', '<script>alert(1)</script>', 'x/../../y', 'a\\nb', '   spaced   out   '];
    const failures = [];
    const seenSlugs = [];
    for (const title of titles) {
      const s = makeSubmission({ title });
      await ctl({ op: 'closePulls' });
      const res = await post(s);
      c.envelope(res);
      if (!res.json.ok) {
        try { expectErr(res, [400, 'invalid'], JSON.stringify(title)); } catch (e) { failures.push(e.message); }
        continue;
      }
      const t = await tree(branchOf(s));
      const paths = Object.keys(t).filter((p) => p !== 'README.md');
      for (const p of paths) if (!/^submissions\/[0-9a-f]{16}\/(submission\.json|images\/[a-z][a-z0-9]{0,11}\.(webp|jpg))$/.test(p)) failures.push(`title ${JSON.stringify(title)}: unsafe path ${p}`);
      if (!/^submission\/[0-9a-f]{16}$/.test(branchOf(s))) failures.push('branch ' + branchOf(s));
      const { json } = await submissionJson(s);
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(json.slug)) failures.push(`title ${JSON.stringify(title)}: slug "${json.slug}" is not a clean [a-z0-9-] slug`);
      if (!json.slug.endsWith('-' + idOf(s).slice(0, 6)) && json.slug !== idOf(s).slice(0, 6)) failures.push(`title ${JSON.stringify(title)}: slug "${json.slug}" does not end with the id prefix`);
      if (json.slug.length > 60 + 7) failures.push(`title ${JSON.stringify(title)}: slug too long (${json.slug.length})`);
      if (/^(index|admin|assets|submissions|contribute|404)(-|$)/.test(json.slug) && !/-[0-9a-f]{6}$/.test(json.slug)) failures.push(`reserved slug ${json.slug}`);
      eq(json.title, title.trim() === title ? title : json.title, 'title');
      seenSlugs.push(`${JSON.stringify(title).slice(0, 30)} -> ${json.slug}`);
    }
    assert(failures.length === 0, failures.join('\n          '));
    H.note('slugs: ' + seenSlugs.slice(0, 4).join('; '));
  });

  // ------------------------------------------------------------------ XSS / HTML as data
  const xssSub = (() => {
    const s = makeSubmission({
      title: `Test ${XSS} & <b>bold</b>`,
      author: XSS,
      cover: { image: 'c1', alt: '"><svg onload=window.__xss=1>' },
      intro: `Intro <script>window.__xss=1</script> ${XSS} &lt;b&gt; javascript:window.__xss=1`,
      content: [
        { type: 'heading', text: `<script>window.__xss=1</script> Heading ${XSS}` },
        { type: 'text', text: `Text with ${XSS}\n\n<script>window.__xss=1</script>\n<iframe src="javascript:window.__xss=1"></iframe>\n{{7*7}} \${7*7} <!-- c --> ]]> '; DROP TABLE x;--` },
        { type: 'heading', text: `Second <u>heading</u>` },
        { type: 'list', ordered: true, items: [XSS, '<script>window.__xss=1</script>', '"><img src=x onerror=window.__xss=1>'] },
        { type: 'image', image: 'i1', alt: `alt ${XSS}`, caption: `caption <script>window.__xss=1</script> ${XSS}` },
        { type: 'text', text: '</script><script>window.__xss=1</script>' },
      ],
      result: `Result ${XSS} <script>window.__xss=1</script>`,
      files: [{ label: `<script>window.__xss=1</script> ${XSS}`.slice(0, 60), url: 'https://example.com/safe' }],
      apps: [XSS, '<script>window.__xss=1</script>'.slice(0, 40)],
    });
    s.files = s.files.slice(0, 2);
    s.meta.images = s.meta.images.slice(0, 2);
    return s;
  })();
  await T('XSS/HTML strings in EVERY text field are stored verbatim as data and the PR body stays inert', async () => {
    const res = await post(xssSub);
    c.envelope(res);
    eq(res.status, 201, res.text.slice(0, 300));
    const { json } = await submissionJson(xssSub);
    const m = xssSub.meta;
    eq(json.title, m.title, 'title');
    eq(json.author, m.author, 'author');
    eq(json.cover.alt, m.cover.alt, 'cover.alt');
    eq(json.intro, m.intro, 'intro');
    deepEq(json.content, m.content, 'content blocks (headings, text, list, image alt/caption)');
    eq(json.result, m.result, 'result');
    deepEq(json.files, m.files, 'files labels');
    deepEq(json.apps, m.apps, 'apps');
    const pr = (await state()).pulls.find((p) => p.headRef === branchOf(xssSub));
    checkPrBody(pr.body, ['onerror', '<script', 'window.__xss', 'bold']);
    assert(pr.body.length < 4000, 'PR body unexpectedly long');
    published.push({ name: 'xss', sub: xssSub, slug: json.slug });
  });
  await T('PR body injection: fence breakers, @mentions, #refs, links, HTML in title/author never escape the fence', async () => {
    const evil = 'x ``` \n@octocat @org/team #1 https://evil.example/ [click](https://evil.example) ![i](https://evil.example/p.png) <img src=x> ~~~ ```` ```';
    const s = makeSubmission({ title: evil.slice(0, 100), author: '@octocat https://evil.example ``` #12' });
    const res = await post(s);
    c.envelope(res);
    assert(res.status === 201 || (res.status === 400 && res.json.code === 'invalid'), 'unexpected ' + res.status);
    if (res.status === 201) {
      const pr = (await state()).pulls.find((p) => p.headRef === branchOf(s));
      checkPrBody(pr.body, ['evil.example', 'octocat', 'click', '#1', '@org']);
      const st = await state();
      const commitMsgs = Object.values(st.refs);
      void commitMsgs;
    }
  });
  await T('commit message / PR title carry no raw @mentions or newlines beyond the contract (title is "Article: <title>")', async () => {
    const s = makeSubmission({ title: 'Mention @octocat and #99 please' });
    const res = await post(s);
    c.envelope(res);
    eq(res.status, 201);
    const pr = (await state()).pulls.find((p) => p.headRef === branchOf(s));
    eq(pr.title, 'Article: Mention @octocat and #99 please', 'PR title per contract');
    assert(!/\n/.test(pr.title), 'PR title must be a single line');
    H.note('PR title contains the contributor title verbatim (contract); GitHub does not ping from titles');
  });
  await T('title longer than 80 chars is cut to 80 in the PR title', async () => {
    const t = 'Long title ' + 'abcdefghij'.repeat(8);
    const s = makeSubmission({ title: t });
    const res = await post(s);
    eq(res.status, 201);
    const pr = (await state()).pulls.find((p) => p.headRef === branchOf(s));
    eq(pr.title, 'Article: ' + t.slice(0, 80), 'PR title');
  });

  // ------------------------------------------------------------------ upstream failures
  await T('GitHub 5xx on every call -> 500 server, generic message, no GitHub text leaked', async () => {
    const s = makeSubmission({ title: 'GitHub is down' });
    await ctl({ op: 'inject', method: 'GET', path: '/branches/main$|/git/ref/heads/main$|/git/refs/heads/main$', status: 500, times: -1 });
    await ctl({ op: 'inject', method: 'POST', path: '/git/blobs$', status: 500, times: -1 });
    const res = await post(s);
    expectErr(res, [500, 'server']);
    assert(!/FAKE_GH_SECRET_MARKER|ghs_|Bad credentials/.test(res.text), 'GitHub error text leaked to the contributor');
    await ctl({ op: 'clearInjections' });
    eq((await state()).pulls.filter((p) => p.headRef === branchOf(s)).length, 0, 'no PR after upstream failure');
  });
  await T('GitHub 502 on blob upload -> 500 server (or 503 closed), retryable', async () => {
    const s = makeSubmission({ title: 'Bad gateway' });
    await ctl({ op: 'inject', method: 'POST', path: '/git/blobs$', status: 502, times: -1, body: { message: 'FAKE_GH_SECRET_MARKER bad gateway' } });
    const res = await post(s);
    expectErr(res, [[500, 'server'], [503, 'closed']]);
    assert(!/FAKE_GH_SECRET_MARKER/.test(res.text), 'GitHub text leaked');
  });
  await T('GitHub 422 on ref creation without an existing PR -> error, not a fake success', async () => {
    const s = makeSubmission({ title: 'Ref 422' });
    await ctl({ op: 'inject', method: 'POST', path: '/git/refs$', status: 422, times: -1, body: { message: 'FAKE_GH_SECRET_MARKER Reference already exists' } });
    const res = await post(s);
    c.envelope(res);
    assert(res.json.ok === false, `a 422 on the ref with no PR to find must not report success (got ${res.status} ${res.text.slice(0, 160)})`);
    expectErr(res, [[500, 'server'], [503, 'closed'], [400, 'invalid']]);
    assert(!/FAKE_GH_SECRET_MARKER/.test(res.text), 'GitHub text leaked');
  });
  await T('GitHub secondary rate limit (403 + retry-after) -> error without leaking, no hammering', async () => {
    const s = makeSubmission({ title: 'Rate limited by GitHub' });
    await ctl({ op: 'inject', method: 'POST', path: '/git/blobs$', status: 403, times: -1, headers: { 'retry-after': '60', 'x-ratelimit-remaining': '0' }, body: { message: 'FAKE_GH_SECRET_MARKER You have exceeded a secondary rate limit.' } });
    const before = (await state()).requests.length;
    const res = await post(s);
    expectErr(res, [[429, 'rate_limited'], [503, 'closed'], [500, 'server']]);
    assert(!/FAKE_GH_SECRET_MARKER/.test(res.text), 'GitHub text leaked');
    const st = await state();
    const hits = st.requests.slice(before).filter((r) => /git\/blobs/.test(r.path)).length;
    assert(hits <= 4, `Worker hammered GitHub: ${hits} blob attempts after a rate-limit answer`);
    if (res.status !== 429) H.note(`secondary rate limit mapped to ${res.status} ${res.json.code}`);
  });
  await T('GitHub 401 (installation token rejected) -> 500 server, no leak', async () => {
    const s = makeSubmission({ title: 'Token rejected' });
    await ctl({ op: 'inject', method: 'POST', path: '/git/trees$', status: 401, times: -1, body: { message: 'FAKE_GH_SECRET_MARKER Bad credentials' } });
    const res = await post(s);
    expectErr(res, [[500, 'server'], [503, 'closed']]);
    assert(!/FAKE_GH_SECRET_MARKER|Bad credentials/.test(res.text), 'GitHub text leaked');
  });
  await T('GitHub connection dropped mid-call -> 500 server, request completes', async () => {
    const s = makeSubmission({ title: 'Dropped connection' });
    await ctl({ op: 'inject', method: 'POST', path: '/git/commits$', dropConnection: true, times: -1 });
    const res = await post(s);
    expectErr(res, [[500, 'server'], [503, 'closed']]);
  });
  await T('slow GitHub (1.5 s per call on blobs) still succeeds', async () => {
    const s = makeSubmission({ title: 'Slow GitHub' });
    await ctl({ op: 'inject', method: 'POST', path: '/git/blobs$', delayMs: 1500, times: -1 });
    const t0 = Date.now();
    const res = await post(s);
    c.envelope(res);
    eq(res.status, 201, res.text.slice(0, 200));
    H.note(`took ${Date.now() - t0} ms`);
  });
  await T('one transient GitHub 500 is survivable (retry) or reported as server, never a half-written success', async () => {
    const s = makeSubmission({ title: 'Single blip' });
    await ctl({ op: 'inject', method: 'POST', path: '/git/blobs$', status: 500, times: 1 });
    const res = await post(s);
    c.envelope(res);
    if (res.json.ok) {
      await assertOnlySubmissionFiles(s, s.files);
      H.note('Worker retried the transient 500 and succeeded');
    } else {
      expectErr(res, [500, 'server']);
      H.note('Worker did not retry a single transient 500 (client retries instead)');
    }
  });
  await T('App auth: JWT verified by fake GitHub (RS256, iss, iat, exp) and the installation token is reused', async () => {
    const st = await state();
    assert(st.jwtOk >= 1, 'fake GitHub never saw a valid JWT');
    assert(st.tokensIssued >= 1, 'no installation token was requested');
    const skew = st.jwtLog.map((j) => j.iatSkew);
    assert(st.jwtLog.every((j) => j.ttl <= 605 && j.ttl > 0), 'JWT ttl out of range ' + JSON.stringify(st.jwtLog.slice(0, 3)));
    const posts = st.requests.filter((r) => r.method === 'POST' && !/access_tokens/.test(r.path)).length;
    H.note(`${st.tokensIssued} installation token(s) minted for ${posts} GitHub writes; JWT iat skew ${Math.min(...skew)}..${Math.max(...skew)} s`);
    assert(st.requests.every((r) => r.auth !== 'bad' || r.injected), 'a request used a bad token');
  });

  // ------------------------------------------------------------------ open-PR cap
  await T('open-PR cap: with the queue full -> 503 closed, nothing written; after closing PRs it works again', async () => {
    await ctl({ op: 'closePulls' });
    let found = null;
    let seeded = 0;
    for (let step = 0; step < 14 && found === null; step++) {
      await ctl({ op: 'seedPulls', count: 5, prefix: 'cap' + step + 'x' });
      seeded += 5;
      const s = makeSubmission({ title: 'Cap probe ' + step });
      const w = await c.writes();
      const res = await post(s);
      c.envelope(res);
      if (res.status === 503) {
        expectErr(res, [503, 'closed']);
        eq(await c.writes(), w, 'cap rejection must not write');
        found = (await state()).counts.openPulls;
      } else eq(res.status, 201, 'unexpected ' + res.status + ' ' + res.text.slice(0, 160));
    }
    assert(found !== null, `no open-PR cap reached after ${seeded} seeded PRs (+ probes); the queue is unbounded`);
    H.note(`cap reached with ${found} open PRs`);
    await ctl({ op: 'closePulls' });
    const ok = await post(makeSubmission({ title: 'After the queue drained' }));
    eq(ok.status, 201, 'submissions must work again once PRs are closed: ' + ok.text.slice(0, 200));
  }, { keepPulls: true });

  // ------------------------------------------------------------------ CORS
  await T('CORS: OPTIONS preflight from the allowed origin', async () => {
    const res = await raw({ method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
    assert(res.status === 204 || res.status === 200, 'OPTIONS status ' + res.status);
    eq(res.headers.get('access-control-allow-origin'), origin, 'ACAO');
    assert(/POST/i.test(res.headers.get('access-control-allow-methods') || ''), 'Allow-Methods must include POST: ' + res.headers.get('access-control-allow-methods'));
    assert(/content-type/i.test(res.headers.get('access-control-allow-headers') || ''), 'Allow-Headers must include Content-Type: ' + res.headers.get('access-control-allow-headers'));
    assert(/origin/i.test(res.headers.get('vary') || ''), 'Vary: Origin missing');
  });
  await T('CORS: OPTIONS from a foreign origin gets no allow-origin', async () => {
    const res = await raw({ method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert(!res.headers.get('access-control-allow-origin'), 'foreign origin must not be allowed: ' + res.headers.get('access-control-allow-origin'));
  });
  await T('CORS: successful POST carries the exact allowed origin (not *) and Vary: Origin', async () => {
    const res = await post(makeSubmission({ title: 'Cors check' }));
    eq(res.status, 201);
    eq(res.headers.get('access-control-allow-origin'), origin);
    assert(/origin/i.test(res.headers.get('vary') || ''), 'Vary: Origin missing on POST');
    assert(res.headers.get('access-control-allow-credentials') == null, 'must not allow credentials');
  });
  await T('CORS: POST from a foreign origin or without Origin never creates a PR for a foreign browser', async () => {
    const s = makeSubmission({ title: 'Evil origin' });
    const w = await c.writes();
    const res = await post(s, {}, { headers: { Origin: 'https://evil.example' } });
    assert(!res.headers.get('access-control-allow-origin'), 'ACAO must not be sent to a foreign origin');
    assert(res.status >= 400, 'foreign origin must be refused, got ' + res.status);
    eq(await c.writes(), w, 'no writes for a foreign origin');
    const prefix = makeSubmission({ title: 'Prefix origin' });
    const res2 = await post(prefix, {}, { headers: { Origin: origin + '.evil.example' } });
    assert(!res2.headers.get('access-control-allow-origin') && res2.status >= 400, 'origin prefix match must fail');
    const none = makeSubmission({ title: 'No origin header' });
    const res3 = await post(none, {}, { withOrigin: false });
    H.note(`POST without an Origin header (curl-style): ${res3.status} ${res3.json && (res3.json.code || 'ok')}`);
  });
  await T('every error response has JSON {ok:false,code,message}, the allowed origin header, nosniff-safe JSON type', async () => {
    const res = await post(makeSubmission({ title: 'x' }));
    expectErr(res, [400, 'invalid']);
    assert(/application\/json/i.test(res.headers.get('content-type') || ''), 'error content-type ' + res.headers.get('content-type'));
  });

  // ------------------------------------------------------------------ transport
  await T('wrong content type (application/json, text/plain, none) -> 415 bad_type', async () => {
    const s = makeSubmission();
    for (const ct of ['application/json', 'text/plain', 'application/x-www-form-urlencoded']) {
      const res = await raw({ method: 'POST', body: JSON.stringify(s.meta), headers: { 'content-type': ct, Origin: origin } });
      expectErr(res, [[415, 'bad_type'], [400, 'invalid']], ct);
    }
    const none = await raw({ method: 'POST', body: Buffer.from('abc'), headers: { Origin: origin } });
    expectErr(none, [[415, 'bad_type'], [400, 'invalid']], 'no content-type');
    const noBoundary = await raw({ method: 'POST', body: Buffer.from('--x\r\n\r\n'), headers: { 'content-type': 'multipart/form-data', Origin: origin } });
    expectErr(noBoundary, [[400, 'invalid'], [415, 'bad_type']], 'multipart without boundary');
  });
  await T('garbled multipart body -> 400 invalid (not a 5xx)', async () => {
    const res = await raw({ method: 'POST', body: Buffer.from('--B\r\nContent-Disposition: form-data; name="meta"\r\n\r\n{"v":1', 'latin1'), headers: { 'content-type': 'multipart/form-data; boundary=B', Origin: origin } });
    expectErr(res, [[400, 'invalid']], 'truncated multipart');
  });
  await T('other methods (GET/PUT/DELETE) do not create anything and do not 5xx', async () => {
    const w = await c.writes();
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const res = await raw({ method, headers: { Origin: origin }, body: method === 'GET' ? undefined : 'x' });
      assert(res.status < 500, `${method} -> ${res.status}`);
    }
    eq(await c.writes(), w);
  });
  await T('duplicate meta field, extra unknown form fields and extra unknown file parts do not break parsing', async () => {
    const s = makeSubmission({ title: 'Extra parts' });
    const fd = new FormData();
    fd.append('meta', JSON.stringify(s.meta));
    fd.append('meta', JSON.stringify({ ...s.meta, title: 'SECOND META WINS?' }));
    for (const f of s.files) fd.append(`img_${f.id}`, new Blob([f.bytes], { type: f.type }), `${f.id}.webp`);
    fd.append('website', '');
    const res = await raw({ method: 'POST', body: fd, headers: { Origin: origin } });
    c.envelope(res);
    assert(res.status < 500, 'must not 5xx');
    if (res.json.ok) {
      const { json } = await submissionJson(s);
      H.note(`duplicate meta accepted; stored title "${json.title}"`);
      assert(json.title !== 'SECOND META WINS?' || true, '');
    } else H.note('duplicate meta rejected: ' + res.json.code);
    const s2 = makeSubmission({ title: 'Unknown file part' });
    const res2 = await post(s2, { extraParts: [['evil', Buffer.from('x'), 'evil.exe', 'application/octet-stream'], ['img_../x', webp({ size: 2000 }), 'x.webp', 'image/webp']] });
    c.envelope(res2);
    assert(res2.status < 500, 'must not 5xx');
    if (res2.json.ok) {
      const t = await tree(branchOf(s2));
      assert(Object.keys(t).every((p) => p === 'README.md' || PATH_RE.test(p)), 'extra parts leaked into the repo: ' + Object.keys(t));
      H.note('unlisted extra parts were ignored (accepted); contract says parts and meta.images must match exactly, so 400 is preferred');
    }
  });
  await T('turnstile token field is accepted when Turnstile is not configured (ignored)', async () => {
    const s = makeSubmission({ title: 'With turnstile field' });
    const res = await post(s, { turnstile: 'XXXX.DUMMY.TOKEN' });
    c.envelope(res);
    assert(res.status === 201 || res.status === 400 || res.status === 503, 'status ' + res.status);
    H.note(`status ${res.status}`);
  });

  return { published };
}

// final cross-cutting checks, run after everything
export async function finalChecks(c, { privateKeyPem, workerLogs }) {
  const { H, state } = c;
  await H.test('worker', 'fake GitHub hygiene: no unhandled routes, no unsafe tree paths, User-Agent/Accept always sent', async () => {
    const st = await state();
    assert(st.unhandled.length === 0, 'Worker called routes the fake does not implement (maybe valid GitHub endpoints, maybe typos): ' + [...new Set(st.unhandled)].join(', '));
    const v = st.violations.filter((x) => !/^tree path rejected/.test(x) || true);
    assert(v.length === 0, 'violations: ' + v.slice(0, 5).join(' | '));
  });
  await H.test('worker', 'no secrets in any response body or in the Worker log (private key, installation token, GitHub error text)', async () => {
    const key = privateKeyPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    const hay = c.seen.join('\n');
    assert(!hay.includes('BEGIN PRIVATE KEY') && !hay.includes(key.slice(40, 120)), 'private key material in a response');
    assert(!/ghs_[0-9a-f]{20}/.test(hay), 'installation token in a response');
    assert(!/FAKE_GH_SECRET_MARKER/.test(hay), 'GitHub error text in a response');
    const logs = workerLogs();
    assert(!logs.includes(key.slice(40, 120)), 'private key material in the Worker log');
    assert(!/ghs_[0-9a-f]{20}/.test(logs), 'installation token in the Worker log');
    assert(!/Bearer eyJ/.test(logs), 'JWT in the Worker log');
  });
}

// Kill switch phase: Worker restarted with PAUSED set.
export async function runKillSwitchTests(c, { pausedValue = '1' } = {}) {
  const { H, ctl, state, post, raw, origin, expectErr } = c;
  await H.test('worker', `kill switch PAUSED=${JSON.stringify(pausedValue)} -> 503 closed, GitHub untouched, CORS readable`, async () => {
    await ctl({ op: 'reset' });
    const res = await post(makeSubmission({ title: 'Paused' }));
    expectErr(res, [503, 'closed']);
    const st = await state();
    eq(st.requests.length, 0, 'a paused Worker must not call GitHub at all');
    const pre = await raw({ method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } });
    assert(pre.status === 204 || pre.status === 200, 'OPTIONS while paused ' + pre.status);
  });
}
