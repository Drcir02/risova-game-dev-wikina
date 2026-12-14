// The path and change-type rules of a submission pull request, shared by scripts/validate-submission.mjs (CI check)
// and worker/src/admin.js (review and approve). Pure ES module: no Node-only imports.

export const SUBMISSION_PATH_RE = /^submissions\/([0-9a-f]{16})\/(submission\.json|images\/[a-z][a-z0-9]{0,11}\.(?:webp|jpg))$/;
const show = (s) => JSON.stringify(String(s).slice(0, 120)); // never echo raw paths

/**
 * Check a list of changes [{ status, path, extra }] against the submission rules: only ADDED files, each one
 * submissions/<id>/submission.json or submissions/<id>/images/<imgId>.<webp|jpg>, exactly one <id>.
 * Returns { problems: string[], ids: Set<string>, listed: Set<string> }.
 */
export function checkSubmissionPaths(changes) {
  const problems = [];
  const bad = (m) => problems.push(m);
  const ids = new Set();
  const listed = new Set();
  for (const c of changes) {
    if (c.status !== 'A' || c.extra) {
      bad(`${show(c.path)}: only added files are allowed (change type ${show(c.status)}); nothing existing may be edited, deleted or renamed`);
      continue;
    }
    const m = SUBMISSION_PATH_RE.exec(c.path);
    if (!m) {
      bad(`${show(c.path)}: is outside submissions/<id>/ or is not submission.json / images/<id>.webp|jpg`);
      continue;
    }
    ids.add(m[1]);
    if (listed.has(c.path)) bad(`${show(c.path)}: listed twice`);
    listed.add(c.path);
  }
  return { problems, ids, listed };
}
