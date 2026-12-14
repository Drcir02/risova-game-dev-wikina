// Serves the GitHub App helper page on this computer only (http://127.0.0.1:8765/). Run:  node setup/github-app/serve.mjs
// It binds to the loopback address, serves four fixed files and nothing else, and has no dependencies.
// It never sees the private key: the page talks to github.com directly from your browser.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8765);
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/pkcs8.mjs': ['pkcs8.mjs', 'text/javascript; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/json; charset=utf-8'],
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self' https://api.github.com; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'";

export function createServer() {
  return http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const hit = req.method === 'GET' || req.method === 'HEAD' ? FILES[pathname] : null;
    if (!hit) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': hit[1], 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(path.join(dir, hit[0])));
  });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  createServer().listen(PORT, '127.0.0.1', () => {
    console.log(`GitHub App helper: open http://127.0.0.1:${PORT}/ in your browser. Press Ctrl+C when you are done.`);
  });
}
