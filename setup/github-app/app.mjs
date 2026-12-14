// GitHub App manifest flow, all in the owner's browser. Three states of one page:
//   1. no parameters        -> button that sends manifest.json to GitHub
//   2. ?code=...&state=...  -> GitHub came back: exchange the one-time code for the App id and private key
//   3. ?installation_id=... -> the App was installed: show the installation id
import { toPkcs8Pem } from './pkcs8.mjs';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const STATE_KEY = 'wiki-app-state';
const APP_KEY = 'wiki-app-info';

function show(id) {
  for (const s of document.querySelectorAll('section')) s.hidden = s.id !== id;
}
function fail(message) {
  const box = $('error');
  box.textContent = message;
  box.hidden = false;
}

async function start() {
  show('start');
  let manifest;
  try {
    manifest = await (await fetch('/manifest.json', { cache: 'no-store' })).json();
  } catch {
    return fail('Could not load manifest.json. Start this page with: node setup/github-app/serve.mjs');
  }
  $('create').addEventListener('submit', (event) => {
    const name = $('name').value.trim();
    if (!name || name.length > 34) {
      event.preventDefault();
      return fail('Give the App a name of 1 to 34 characters.');
    }
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const state = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem(STATE_KEY, state);
    $('manifest').value = JSON.stringify({ ...manifest, name });
    $('create').action = `https://github.com/settings/apps/new?state=${state}`;
  });
}

async function created(code, state) {
  const expected = sessionStorage.getItem(STATE_KEY);
  sessionStorage.removeItem(STATE_KEY);
  history.replaceState(null, '', '/'); // the one-time code must not stay in the address bar or history
  if (!expected || state !== expected) return fail('This page did not start the request, so it will not continue. Open the helper page again and start from the button.');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(code)) return fail('GitHub sent an unexpected code.');
  let app;
  try {
    const res = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, { method: 'POST', headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    app = await res.json();
  } catch (err) {
    return fail(`Could not finish creating the App (${err.message}). The App may still exist: open https://github.com/settings/apps, open it, scroll to "Private keys" and generate a key, then convert it as described in setup/OWNER-CHECKLIST.md.`);
  }
  if (!Number.isInteger(app.id) || !/^[A-Za-z0-9-]{1,60}$/.test(String(app.slug)) || typeof app.pem !== 'string') return fail('GitHub answered with something unexpected.');
  let pem;
  try {
    pem = toPkcs8Pem(app.pem);
  } catch (err) {
    return fail(err.message);
  }
  sessionStorage.setItem(APP_KEY, JSON.stringify({ id: app.id, slug: app.slug }));
  $('slug').textContent = app.slug;
  $('appId').textContent = String(app.id);
  $('install').href = `https://github.com/apps/${app.slug}/installations/new`;
  $('download').addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([pem], { type: 'application/x-pem-file' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'key-pkcs8.pem';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
  show('created');
}

function installed(id) {
  history.replaceState(null, '', '/');
  if (!/^\d{1,20}$/.test(id)) return fail('GitHub sent an unexpected installation id.');
  let info = null;
  try {
    info = JSON.parse(sessionStorage.getItem(APP_KEY) || 'null');
  } catch {
    info = null;
  }
  const appId = info && Number.isInteger(info.id) ? String(info.id) : '';
  $('vars').textContent = `GITHUB_APP_ID = "${appId || '(see the App settings page)'}"\nGITHUB_INSTALLATION_ID = "${id}"`;
  $('noAppId').hidden = appId !== '';
  show('installed');
}

if (params.has('code')) created(params.get('code'), params.get('state'));
else if (params.has('installation_id')) installed(params.get('installation_id'));
else start();
