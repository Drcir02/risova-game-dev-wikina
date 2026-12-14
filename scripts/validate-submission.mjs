#!/usr/bin/env node
// CI check for submission pull requests (the "paths-guard" job in .github/workflows/pr-check.yml).
//
//   node scripts/validate-submission.mjs [--root <checkout>] [--base <rev>] [--changes-file <file|->]
//
// Lists what the PR changes (git diff --name-status --no-renames <base>...HEAD, run inside --root;
// default base origin/main) and fails unless ALL of this holds:
//   - every change is an ADDED file (no edits, deletes, renames)
//   - every file is submissions/<id>/submission.json or submissions/<id>/images/<imgId>.<webp|jpg>
//   - exactly ONE <id>, and it does not exist on the base branch yet
//   - submission.json is valid and in normalised form; id = first 16 hex of SHA-256(submissionId);
//     slug matches title + id; text limits hold
//   - the images are exactly the ones declared: real WebP/JPEG by magic bytes, <=300 KB each, <=2.5 MB total,
//     header dimensions within the limits, no EXIF/XMP/IPTC metadata
//   - no symlinks or other special files
// Editor PRs (--head-ref editor/... and --same-repo true, both set by the workflow from the PR event): instead of the above,
//   only content/projects.json and content/projects/<slug>/<picture>.(webp|jpg|png|gif) may change (added, edited or deleted),
//   plus removing an article: delete files under content/articles/<slug>/ or submissions/<id>/, and modify content/articles.json.
// The workflow runs this script from a checkout of the BASE branch (so a PR cannot weaken the check) against
// the PR checkout (--root). Zero dependencies, Node 18+. Submission content is only parsed, never executed.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateSubmissionDir } from './lib/submission-dir.mjs';
import { checkSubmissionPaths, SUBMISSION_PATH_RE } from './lib/submission-paths.mjs';

// Editor pull requests (branch prefix editor/, same repository): only content/projects.json and project pictures.
const EDITOR_PATH_RE = /^content\/(?:projects\.json|projects\/[a-z0-9-]{1,40}\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(?:webp|jpg|png|gif))$/;
// Removing a published article (site editor): the article's own folder may be DELETED, a merged submission folder may be
// DELETED, and content/articles.json may be MODIFIED (never added or deleted).
const ARTICLE_DELETE_RE = /^content\/articles\/[a-z0-9]+(?:-[a-z0-9]+)*\/[A-Za-z0-9][A-Za-z0-9._\/-]{0,150}$/;
const EDITOR_BRANCH_RE = /^editor\/[A-Za-z0-9._\/-]{1,100}$/;
const EDITOR_MAX_JSON = 400 * 1024;
const show = (s) => JSON.stringify(String(s).slice(0, 120)); // never echo raw paths

/** Parse `git diff --name-status` output ("A<TAB>path" per line) into [{ status, path, extra }]. */
export function parseChanges(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    out.push({ status: parts[0].trim(), path: parts.slice(1).join('\t'), extra: parts.length > 2 });
  }
  return out;
}

/**
 * Check the changes against the checkout in `root`. `existsInBase(id)` tells whether submissions/<id>
 * already exists on the base branch. Returns { problems: string[], id: string|null }.
 */
export function validateChanges(changes, { root, existsInBase }) {
  const problems = [];
  const bad = (m) => problems.push(m);
  if (changes.length === 0) {
    bad('the PR changes no files');
    return { problems, id: null };
  }

  const paths = checkSubmissionPaths(changes);
  for (const m of paths.problems) bad(m);
  const { ids, listed } = paths;
  if (ids.size !== 1) {
    if (ids.size > 1) bad(`the PR touches ${ids.size} submission folders; it must add exactly one`);
    return { problems, id: null };
  }
  const id = [...ids][0];
  if (existsInBase(id)) bad(`submissions/${id}/ already exists on the base branch; a PR may only add a new submission`);

  const r = validateSubmissionDir(root, id);
  for (const e of r.errors) bad(e);

  // The folder on disk must be exactly what the PR adds.
  if (r.ok) {
    const onDisk = new Set(['submission.json', ...r.images.map((i) => `images/${path.basename(i.file)}`)].map((f) => `submissions/${id}/${f}`));
    for (const f of onDisk) if (!listed.has(f)) bad(`${show(f)}: exists in the checkout but is not part of the PR diff`);
    for (const f of listed) if (!onDisk.has(f)) bad(`${show(f)}: is in the PR but is not used by submission.json`);
  }
  return { problems, id };
}

/** Does this pull request come from a branch the site editor may use? Needs the head ref and a same-repository head. */
export function isEditorPr(headRef, sameRepo) {
  return sameRepo === true && typeof headRef === 'string' && EDITOR_BRANCH_RE.test(headRef) && !headRef.includes('..');
}

/**
 * Changes of an editor PR: any of A/M/D, but every path must be content/projects.json or
 * content/projects/<slug>/<file>.(webp|jpg|png|gif) (no nested folders, no ..). Files that stay must be regular files;
 * projects.json must be JSON of at most 400 KB. Returns { problems }.
 */
export function validateEditorChanges(changes, { root }) {
  const problems = [];
  const bad = (m) => problems.push(m);
  if (changes.length === 0) bad('the PR changes no files');
  const seen = new Set();
  for (const c of changes) {
    if (!['A', 'M', 'D'].includes(c.status) || c.extra) {
      bad(`${show(c.path)}: change type ${show(c.status)} is not allowed (renames, copies and type changes are refused)`);
      continue;
    }
    const removal = c.status === 'D' && !c.path.includes('..') && !c.path.includes('//')
      && (ARTICLE_DELETE_RE.test(c.path) || SUBMISSION_PATH_RE.test(c.path));
    const manifest = c.status === 'M' && c.path === 'content/articles.json';
    if (!removal && !manifest && (!EDITOR_PATH_RE.test(c.path) || c.path.includes('..'))) {
      bad(`${show(c.path)}: an editor PR may only change content/projects.json and content/projects/<slug>/<picture>.webp|jpg|png|gif, or remove an article (delete its folder under content/articles/ or submissions/, edit content/articles.json)`);
      continue;
    }
    if (seen.has(c.path)) bad(`${show(c.path)}: listed twice`);
    seen.add(c.path);
    if (c.status === 'D') {
      if (c.path === 'content/projects.json') bad('content/projects.json must not be deleted');
      continue;
    }
    const file = path.join(root, ...c.path.split('/'));
    let st;
    try { st = fs.lstatSync(file); } catch { bad(`${show(c.path)}: is in the PR but missing from the checkout`); continue; }
    if (!st.isFile()) { bad(`${show(c.path)}: must be a regular file (no symlinks)`); continue; }
    if (c.path === 'content/projects.json' || c.path === 'content/articles.json') {
      if (st.size > EDITOR_MAX_JSON) bad(`${c.path} is larger than 400 KB`);
      else {
        try { JSON.parse(fs.readFileSync(file, 'utf8')); } catch { bad(`${c.path} is not valid JSON`); }
      }
    }
  }
  return { problems };
}

function git(root, args) {
  return execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    if (i === -1) return undefined;
    if (!args[i + 1]) {
      console.error(`${name} needs a value`);
      process.exit(2);
    }
    return args[i + 1];
  };
  const root = path.resolve(opt('--root') ?? '.');
  const base = opt('--base') ?? 'origin/main';
  const changesFile = opt('--changes-file');
  const headRef = opt('--head-ref'); // the PR's head branch name, passed through an environment variable by the workflow
  const sameRepo = opt('--same-repo') === 'true';
  if (base.startsWith('-')) {
    console.error('--base must be a commit or branch name');
    process.exit(2);
  }

  let changes;
  try {
    const text = changesFile
      ? fs.readFileSync(changesFile === '-' ? 0 : changesFile, 'utf8')
      : git(root, ['diff', '--name-status', '--no-renames', `${base}...HEAD`]);
    changes = parseChanges(text);
  } catch (err) {
    console.error(`Could not list the changed files (is ${show(base)} fetched? the workflow uses fetch-depth: 0): ${String(err.message).split('\n')[0]}`);
    process.exit(2);
  }

  if (isEditorPr(headRef, sameRepo)) {
    const r = validateEditorChanges(changes, { root });
    if (r.problems.length) {
      console.error(`Editor PR check FAILED (${r.problems.length} problem${r.problems.length === 1 ? '' : 's'}):`);
      for (const p of r.problems) console.error(`  - ${p}`);
      process.exit(1);
    }
    console.log(`Editor PR check passed (${changes.length} file${changes.length === 1 ? '' : 's'}).`);
    return;
  }

  const existsInBase = (id) => {
    try {
      return git(root, ['ls-tree', '--name-only', base, `submissions/${id}`]).trim() !== '';
    } catch (err) {
      console.error(`Could not read ${show(base)}: ${String(err.message).split('\n')[0]}`);
      process.exit(2);
    }
  };

  const { problems, id } = validateChanges(changes, { root, existsInBase });
  if (problems.length) {
    console.error(`Submission check FAILED (${problems.length} problem${problems.length === 1 ? '' : 's'}):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`Submission check passed: submissions/${id}/ (${changes.length} file${changes.length === 1 ? '' : 's'}).`);
}

let isMain = false;
try {
  isMain = fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
} catch {
  /* imported by a test */
}
if (isMain) main();
