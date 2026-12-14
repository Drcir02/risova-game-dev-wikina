#!/usr/bin/env node
// Publish build: static site + every VALID submission -> dist/ (what GitHub Pages serves).
//
//   node scripts/build.mjs [--root <dir>] [--out <dir>] [--strict]
//
// --root  project root (default: the folder above scripts/)
// --out   output folder, wiped and rebuilt (default: <root>/dist)
// --strict  exit 1 if anything was skipped (default: warn and carry on, so one bad submission
//           can never block the rest of the site)
//
// dist/ gets:
//   - the static site: top-level *.html, assets/, content/ (plus CNAME, robots.txt, sitemap.xml, favicon.ico)
//   - for each valid submissions/<id>/:  content/articles/<slug>/{cover.<ext>, card.<ext>, images/<imgId>.<ext>, article.json}
//     and one entry appended to dist/content/articles.json (same shape as the existing entries)
// Invalid submissions are skipped with a warning and never published. Nothing is ever written outside --out,
// and nothing is ever committed. Output is deterministic: building twice gives identical files.
// Never copied to dist: .git, .github, .research, worker/, scripts/, setup/, tools/, submissions/ (raw), docs, *.md.
// Submission content is data: it is parsed and measured, never executed.
//
// Zero dependencies, Node 18+.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toArticleEntry, IMAGE_TYPES } from './lib/schema.mjs';
import { listSubmissionIds, validateSubmissionDir } from './lib/submission-dir.mjs';

const SITE_DIRS = ['assets', 'content'];
const SITE_FILES = new Set(['CNAME', 'robots.txt', 'sitemap.xml', 'favicon.ico']);
const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const PROTECTED_TOP = ['assets', 'content', 'submissions', 'scripts', 'worker', 'setup', 'tools', '.github', '.git', '.research'];

const inside = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

function copyTree(src, dest, warnings, label) {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (JUNK.has(e.name)) continue;
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) copyTree(from, to, warnings, `${label}/${e.name}`);
    else if (e.isFile()) fs.copyFileSync(from, to);
    else warnings.push(`${label}/${e.name}: not a regular file or folder (symlink?), not copied`);
  }
}

/** Build the site. Returns { warnings, published: [slug], skipped: [id], existing: number }. */
export function build({ root, out }) {
  root = path.resolve(root);
  out = path.resolve(out);
  if (inside(out, root)) throw new Error(`--out ${out} would contain the project root; refusing to wipe it`);
  for (const d of PROTECTED_TOP) {
    if (inside(path.join(root, d), out)) throw new Error(`--out ${out} is inside ${d}/; refusing`);
  }

  const warnings = [];
  const warn = (m) => warnings.push(m);

  // 1. static site
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const top = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of top) {
    if (e.isFile() && (e.name.endsWith('.html') || SITE_FILES.has(e.name))) fs.copyFileSync(path.join(root, e.name), path.join(out, e.name));
    else if (e.isDirectory() && SITE_DIRS.includes(e.name)) copyTree(path.join(root, e.name), path.join(out, e.name), warnings, e.name);
  }

  // 2. existing articles (the manifest is the source of truth for the owner's own articles)
  let manifest = { articles: [] };
  const manifestPath = path.join(root, 'content', 'articles.json');
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      throw new Error(`content/articles.json is not valid JSON: ${err.message}`);
    }
    if (!manifest || !Array.isArray(manifest.articles)) throw new Error('content/articles.json must look like { "articles": [ ... ] }');
  }
  const articles = [...manifest.articles];
  const takenSlugs = new Set(articles.map((a) => a && a.slug).filter(Boolean));
  try {
    for (const e of fs.readdirSync(path.join(root, 'content', 'articles'), { withFileTypes: true })) if (e.isDirectory()) takenSlugs.add(e.name);
  } catch {
    /* no content/articles folder */
  }

  // 3. submissions: validate all, oldest first
  const valid = [];
  const skipped = [];
  for (const id of listSubmissionIds(root)) {
    const r = validateSubmissionDir(root, id);
    if (!r.ok) {
      skipped.push(id);
      warn(`submissions/${id}: skipped, not valid: ${r.errors.join('; ')}`);
      continue;
    }
    valid.push({ id, doc: r.doc, images: r.images });
  }
  valid.sort((a, b) => (a.doc.receivedAt < b.doc.receivedAt ? -1 : a.doc.receivedAt > b.doc.receivedAt ? 1 : a.id < b.id ? -1 : 1));

  const published = [];
  for (const s of valid) {
    const { doc, id } = s;
    if (takenSlugs.has(doc.slug)) {
      skipped.push(id);
      warn(`submissions/${id}: skipped, the address "${doc.slug}" is already used by another article`);
      continue;
    }
    takenSlugs.add(doc.slug);
    const entry = toArticleEntry(doc);
    const dir = path.join(out, 'content', 'articles', doc.slug);
    fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
    const coverExt = IMAGE_TYPES[doc.images.find((im) => im.id === doc.cover.image).type];
    for (const img of s.images) {
      if (img.id === doc.cover.image) {
        fs.copyFileSync(img.file, path.join(dir, `cover.${coverExt}`));
        fs.copyFileSync(img.file, path.join(dir, `card.${coverExt}`));
      } else {
        fs.copyFileSync(img.file, path.join(dir, 'images', `${img.id}.${img.ext}`));
      }
    }
    fs.writeFileSync(path.join(dir, 'article.json'), `${JSON.stringify(entry, null, 2)}\n`);
    articles.push(entry);
    published.push(doc.slug);
  }

  // 4. manifest
  fs.mkdirSync(path.join(out, 'content'), { recursive: true });
  fs.writeFileSync(path.join(out, 'content', 'articles.json'), `${JSON.stringify({ ...manifest, articles }, null, 2)}\n`);

  return { warnings, published, skipped, existing: manifest.articles.length };
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    if (i === -1) return undefined;
    if (!args[i + 1] || args[i + 1].startsWith('--')) {
      console.error(`${name} needs a value`);
      process.exit(2);
    }
    return args[i + 1];
  };
  const known = ['--root', '--out', '--strict'];
  const unknown = args.filter((a) => a.startsWith('--') && !known.includes(a));
  if (unknown.length) {
    console.error(`Unknown option(s): ${unknown.join(' ')}\nUsage: node scripts/build.mjs [--root <dir>] [--out <dir>] [--strict]`);
    process.exit(2);
  }
  const root = path.resolve(opt('--root') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const out = path.resolve(opt('--out') ?? path.join(root, 'dist'));

  let result;
  try {
    result = build({ root, out });
  } catch (err) {
    console.error(`Build failed: ${err.message}`);
    process.exit(1);
  }
  for (const w of result.warnings) console.warn(`warning: ${w}`);
  console.log(
    `Built ${path.relative(process.cwd(), out) || '.'}: ${result.existing} existing article(s), ${result.published.length} new from submissions, ${result.skipped.length} submission(s) skipped.`,
  );
  if (args.includes('--strict') && result.warnings.length) {
    console.error('Strict mode: failing because of the warnings above.');
    process.exit(1);
  }
}

let isMain = false;
try {
  isMain = fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
} catch {
  /* imported by a test */
}
if (isMain) main();
