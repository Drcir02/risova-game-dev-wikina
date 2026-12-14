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
// The workflow runs this script from a checkout of the BASE branch (so a PR cannot weaken the check) against
// the PR checkout (--root). Zero dependencies, Node 18+. Submission content is only parsed, never executed.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateSubmissionDir } from './lib/submission-dir.mjs';

const PATH_RE = /^submissions\/([0-9a-f]{16})\/(submission\.json|images\/[a-z][a-z0-9]{0,11}\.(?:webp|jpg))$/;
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

  const ids = new Set();
  const listed = new Set();
  for (const c of changes) {
    if (c.status !== 'A' || c.extra) {
      bad(`${show(c.path)}: only added files are allowed (change type ${show(c.status)}); nothing existing may be edited, deleted or renamed`);
      continue;
    }
    const m = PATH_RE.exec(c.path);
    if (!m) {
      bad(`${show(c.path)}: is outside submissions/<id>/ or is not submission.json / images/<id>.webp|jpg`);
      continue;
    }
    ids.add(m[1]);
    if (listed.has(c.path)) bad(`${show(c.path)}: listed twice`);
    listed.add(c.path);
  }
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
