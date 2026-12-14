#!/usr/bin/env node
// End-to-end harness: fake GitHub (8126) + real Worker via `wrangler dev --local` (8790) + merge/build + static check (8127).
//   node tools/e2e/run.mjs                 everything
//   node tools/e2e/run.mjs --only fake     fake-GitHub self-test only
//   node tools/e2e/run.mjs --only worker   Worker tests (incl. kill switch)
//   node tools/e2e/run.mjs --only merge    merge+build (uses the Worker output if --only is not given, else synthetic)
//   node tools/e2e/run.mjs --serve         after the run keep serving the built dist on 127.0.0.1:8127 (browser check)
//   flags: --path /submit   Worker URL path (default: auto)   --no-paused   skip the kill-switch restart
//          --paused-variants  also test PAUSED="0" and "false" stay open
import fs from 'node:fs';
import path from 'node:path';
import { startFakeGithub } from './fake-github.mjs';
import { runSelfTest } from './selftest.mjs';
import { createContext, runWorkerTests, finalChecks, runKillSwitchTests } from './worker-tests.mjs';
import { runMergeTests, synthFiles } from './merge-tests.mjs';
import { Harness, ROOT, WORK, makeKeys, startWorker, serveStatic, sleep, makeSubmission, sha256hex, rmrf } from './lib.mjs';

const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 ? argv[i + 1] : d;
};
const only = opt('only', 'all');
const want = (p) => only === 'all' || only === p;

const PORTS = { fake: 8126, site: 8127, worker: 8790 };
const APP_ID = '424242';
const INSTALLATION_ID = '987654';
const REPO = 'octo/wiki';
const ORIGIN = `http://127.0.0.1:${PORTS.site}`;

// ---------------------------------------------------------------- what does the Worker on disk support?
function detectWorker() {
  const dir = path.join(ROOT, 'worker', 'src');
  let src = '';
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) if (/\.(m?js|ts)$/.test(f)) src += fs.readFileSync(path.join(dir, f), 'utf8') + '\n';
  const names = new Set([...src.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]).concat([...src.matchAll(/env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)].map((m) => m[1])));
  const apiVar = [...names].find((n) => /API_(URL|BASE)|GITHUB_API|GH_API|API_ORIGIN/.test(n)) || null;
  const hardcoded = /https:\/\/api\.github\.com/.test(src);
  const appAuth = names.has('GITHUB_APP_ID') && names.has('GITHUB_APP_KEY') && names.has('GITHUB_INSTALLATION_ID');
  let pathGuess = '/';
  if (/['"]\/submit['"]/.test(src) && !/pathname\s*[!=]==\s*['"]\/['"]\s*\)\s*\{[^}]*POST/.test(src)) pathGuess = '/submit';
  return { src, names, apiVar, hardcoded, appAuth, pathGuess, exists: src.length > 0 };
}

const H = new Harness();
const cleanup = [];
async function main() {
  fs.mkdirSync(WORK, { recursive: true });
  const keys = makeKeys();
  const fake = await startFakeGithub({ port: PORTS.fake, appId: APP_ID, installationId: INSTALLATION_ID, repo: REPO, publicKeyPem: keys.publicKey });
  cleanup.push(() => fake.close());
  console.log(`fake GitHub on ${fake.url} (repo ${REPO}, app ${APP_ID}, installation ${INSTALLATION_ID})`);

  if (want('fake')) await runSelfTest(H, { fake, privateKey: keys.privateKey, appId: APP_ID, installationId: INSTALLATION_ID, repo: REPO });

  const det = detectWorker();
  let published = [];
  let synthetic = false;

  if (want('worker')) {
    const blockers = [];
    if (!det.exists) blockers.push('worker/src has no source');
    if (!det.appAuth) blockers.push(`Worker does not read GITHUB_APP_ID / GITHUB_APP_KEY / GITHUB_INSTALLATION_ID (it reads: ${[...det.names].join(', ') || 'nothing'}) - it still authenticates the old way (PAT) or is not contract v1`);
    if (!det.apiVar) blockers.push(`Worker has no GitHub API base-URL override (looked for GITHUB_API_URL and similar)${det.hardcoded ? '; "https://api.github.com" is hard-coded' : ''}, so it cannot be pointed at the fake GitHub`);
    if (blockers.length) {
      for (const b of blockers) console.log('BLOCKED: ' + b);
      H.skip('worker', 'all Worker tests (' + blockers.length + ' blocker(s))', blockers.join(' ; '));
    } else {
      await ctlReset(fake);
      const vars = {
        GITHUB_APP_ID: APP_ID, GITHUB_INSTALLATION_ID: INSTALLATION_ID, GITHUB_REPO: REPO, GITHUB_APP_KEY: keys.privateKey,
        ALLOWED_ORIGIN: ORIGIN, [det.apiVar]: fake.url,
      };
      if (det.names.has('GITHUB_BRANCH')) vars.GITHUB_BRANCH = 'main';
      const epPath = opt('path', process.env.E2E_WORKER_PATH || det.pathGuess);
      console.log(`starting Worker (wrangler dev --local) on :${PORTS.worker}, endpoint path ${epPath}, API override var ${det.apiVar}`);
      let w = await startWorker({ port: PORTS.worker, vars });
      cleanup.push(() => w.stop());
      const ctx = createContext({ H, endpoint: w.url + epPath, origin: ORIGIN, fake, privateKeyPem: keys.privateKey, workerLogs: () => w.logs() });
      const r = await runWorkerTests(ctx);
      published = r.published;
      await finalChecks(ctx, { privateKeyPem: keys.privateKey, workerLogs: () => w.logs() });
      // keep the repo files of the published submissions for the merge step before anything resets
      for (const p of published) {
        const t = await ctx.tree(`submission/${sha256hex(p.sub.meta.submissionId).slice(0, 16)}`);
        p.files = t;
      }
      await w.stop();
      if (!flag('no-paused')) {
        const variants = flag('paused-variants') ? ['1', '0', 'false'] : ['1'];
        for (const v of variants) {
          console.log(`restarting Worker with PAUSED=${v}`);
          w = await startWorker({ port: PORTS.worker, vars: { ...vars, PAUSED: v } });
          const c2 = createContext({ H, endpoint: w.url + epPath, origin: ORIGIN, fake, privateKeyPem: keys.privateKey, workerLogs: () => w.logs() });
          if (v === '1') await runKillSwitchTests(c2, { pausedValue: v });
          else {
            await H.test('worker', `PAUSED=${JSON.stringify(v)} must NOT close the Worker`, async () => {
              await fake.state; // noop
              const res = await c2.post(makeSubmission({ title: 'Paused ' + v }));
              if (res.status === 503 && res.json && res.json.code === 'closed') throw new Error(`PAUSED=${v} closes the Worker (truthy string check); only unset/empty/"0"/"false" should leave it open`);
            });
          }
          await w.stop();
        }
      }
    }
  }

  // ---------------------------------------------------------------- merge + build
  if (want('merge')) {
    if (!published.length) {
      // Worker could not run: synthesize what the Worker is specified to write so the build can still be tested
      synthetic = true;
      const subs = [
        { name: 'happy', sub: makeSubmission({ title: 'Improving grass with vertex normals: a Café guide' }) },
        { name: 'xss', sub: makeXssSubmission() },
      ];
      published = subs.map((s) => {
        const sy = synthFiles(s.sub);
        return { name: s.name, sub: s.sub, slug: sy.slug, files: sy.files };
      });
      console.log('merge step uses SYNTHETIC Worker output (the Worker tests did not run)');
    }
    const r = await runMergeTests(H, { published, synthetic });
    if (r) {
      fs.writeFileSync(path.join(WORK, 'browser-target.json'), JSON.stringify({ dist: r.outDir, url: `http://127.0.0.1:${PORTS.site}/`, slugs: r.slugs, synthetic }, null, 2));
      if (flag('serve')) {
        const s = await serveStatic(r.outDir, PORTS.site);
        cleanup.push(() => s.close());
        console.log(`\nserving ${r.outDir} on ${s.url}  (articles: ${JSON.stringify(r.slugs)})\nCtrl-C to stop`);
        report();
        await new Promise(() => {});
      }
    }
  }
  report();
}

async function ctlReset(fake) {
  await fetch(`${fake.url}/__control`, { method: 'POST', body: JSON.stringify({ op: 'reset' }), headers: { 'content-type': 'application/json' } });
}

function makeXssSubmission() {
  const X = '<img src=x onerror="window.__xss=1">';
  const s = makeSubmission({
    title: `Test ${X} & <b>bold</b>`,
    author: X,
    cover: { image: 'c1', alt: '"><svg onload=window.__xss=1>' },
    intro: `Intro <script>window.__xss=1</script> ${X}`,
    content: [
      { type: 'heading', text: `<script>window.__xss=1</script> Heading ${X}` },
      { type: 'text', text: `Text ${X}\n\n<script>window.__xss=1</script>` },
      { type: 'list', ordered: true, items: [X, '<script>window.__xss=1</script>'] },
      { type: 'image', image: 'i1', alt: `alt ${X}`, caption: `caption <script>window.__xss=1</script> ${X}` },
    ],
    result: `Result ${X}`,
    files: [{ label: `<script>window.__xss=1</script>`, url: 'https://example.com/safe' }],
    apps: [X],
  });
  s.files = s.files.slice(0, 2);
  s.meta.images = s.meta.images.slice(0, 2);
  return s;
}

function report() {
  const s = H.summary();
  const md = `# e2e report\n\n${H.table()}\n\n**${s.pass} passed, ${s.fail} failed, ${s.skip} skipped** (${s.total} total)\n`;
  fs.writeFileSync(path.join(WORK, 'report.md'), md);
  console.log(`\n==== ${s.pass} passed, ${s.fail} failed, ${s.skip} skipped (${s.total} total); report: tools/e2e/.work/report.md ====`);
}

process.on('SIGINT', async () => {
  for (const c of cleanup.reverse()) await Promise.resolve(c()).catch(() => {});
  process.exit(130);
});
main()
  .catch((e) => {
    console.error('HARNESS ERROR:', e && e.stack ? e.stack : e);
    process.exitCode = 2;
  })
  .finally(async () => {
    if (!flag('serve')) {
      for (const c of cleanup.reverse()) await Promise.resolve(c()).catch(() => {});
      const s = H.summary();
      process.exit(process.exitCode || (s.fail ? 1 : 0));
    }
  });
void sleep; void rmrf;
