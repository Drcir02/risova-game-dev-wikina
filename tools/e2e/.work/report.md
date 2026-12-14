# e2e report

| Area | Test | Result | Detail |
|---|---|---|---|
| worker | all Worker tests (2 blocker(s)) | SKIP | Worker does not read GITHUB_APP_ID / GITHUB_APP_KEY / GITHUB_INSTALLATION_ID (it reads: ALLOWED_ORIGIN, GITHUB_TOKEN, GITHUB_REPO, GITHUB_BRANCH, TURNSTILE_SECRET) - it still authenticates the old way (PAT) or is not contract v1 ; Worker has no GitHub API base-URL override (looked for GITHUB_API_URL |

**0 passed, 0 failed, 1 skipped** (1 total)
