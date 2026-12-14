// Validation of one on-disk submission folder: submissions/<id>/{submission.json, images/<imgId>.<webp|jpg>}.
// Node only (fs, crypto). Shared by scripts/build.mjs and scripts/validate-submission.mjs.
// Treats everything in the folder as untrusted data: nothing is executed, only parsed and measured.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { LIMITS, IMAGE_TYPES, SUBMISSION_DIR_RE, validateStoredDoc } from './schema.mjs';
import { inspectImage } from './images.mjs';

/** id = first 16 hex characters of SHA-256(submissionId). */
export function idForSubmission(submissionId) {
  return crypto.createHash('sha256').update(String(submissionId).toLowerCase()).digest('hex').slice(0, 16);
}

/** Folder names under submissions/ that look like submission ids, sorted. */
export function listSubmissionIds(root) {
  const dir = path.join(root, 'submissions');
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && SUBMISSION_DIR_RE.test(e.name))
    .map((e) => e.name)
    .sort();
}

const q = (s) => JSON.stringify(String(s).slice(0, 80));

/**
 * Validate submissions/<id>/ under `root`.
 * Returns { ok, errors, doc, images } where images = [{ id, ext, file }] (absolute paths) for the used images.
 */
export function validateSubmissionDir(root, id) {
  const errors = [];
  const bad = (m) => { if (errors.length < 25) errors.push(m); };
  const dir = path.join(root, 'submissions', id);
  const done = (doc = null, images = []) => ({ ok: errors.length === 0, errors, doc, images });

  if (!SUBMISSION_DIR_RE.test(id)) {
    bad('folder name is not a 16 character hex id');
    return done();
  }

  // Exactly submission.json + images/ (nothing else), all regular files.
  let top;
  try {
    top = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    bad('folder cannot be read');
    return done();
  }
  for (const e of top) {
    if (e.name === 'submission.json' && e.isFile()) continue;
    if (e.name === 'images' && e.isDirectory()) continue;
    bad(`unexpected entry ${q(e.name)} (only submission.json and images/ are allowed)`);
  }

  // submission.json
  const jsonPath = path.join(dir, 'submission.json');
  let doc = null;
  try {
    const st = fs.lstatSync(jsonPath);
    if (!st.isFile()) bad('submission.json is not a regular file');
    else if (st.size > LIMITS.metaBytesMax * 2) bad('submission.json is too large');
    else doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch (err) {
    bad(err && err.code === 'ENOENT' ? 'submission.json is missing' : 'submission.json is not valid JSON');
  }
  if (doc === null) return done();

  const submissionId = doc && typeof doc.submissionId === 'string' ? doc.submissionId : '';
  const check = validateStoredDoc(doc, { dirId: id, expectedId: idForSubmission(submissionId) });
  for (const e of check.errors) bad(`submission.json: ${e}`);
  if (!check.ok) return done(doc);

  // Images: exactly the declared ones, byte-checked.
  const imgDir = path.join(dir, 'images');
  const expected = new Map(doc.images.map((im) => [`${im.id}.${IMAGE_TYPES[im.type]}`, im]));
  let present = [];
  try {
    present = fs.readdirSync(imgDir, { withFileTypes: true });
  } catch {
    bad('images/ folder is missing');
  }
  for (const e of present) {
    if (!e.isFile() || !expected.has(e.name)) bad(`unexpected entry in images/: ${q(e.name)}`);
  }
  const out = [];
  let total = 0;
  for (const [file, im] of expected) {
    const p = path.join(imgDir, file);
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      bad(`image ${q(file)} is missing`);
      continue;
    }
    if (!st.isFile()) { bad(`image ${q(file)} is not a regular file`); continue; }
    if (st.size > LIMITS.imageBytesMax) { bad(`image ${q(file)} is larger than ${Math.round(LIMITS.imageBytesMax / 1024)} KB`); continue; }
    total += st.size;
    const role = im.id === doc.cover.image ? 'cover' : 'body';
    const bytes = new Uint8Array(fs.readFileSync(p));
    const info = inspectImage(bytes, role);
    if (!info.ok) { bad(`image ${q(file)} ${info.error}`); continue; }
    if (info.type !== im.type) bad(`image ${q(file)} is really ${info.type}, not ${im.type}`);
    if (info.width !== im.width || info.height !== im.height || info.bytes !== im.bytes) {
      bad(`image ${q(file)} does not match its size entry in submission.json`);
    }
    out.push({ id: im.id, ext: IMAGE_TYPES[im.type], file: p });
  }
  if (total > LIMITS.totalImageBytesMax) bad(`images are ${(total / 1048576).toFixed(2)} MB in total; the limit is ${(LIMITS.totalImageBytesMax / 1048576).toFixed(1)} MB`);
  return done(doc, out);
}
