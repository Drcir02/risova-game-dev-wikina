# Owner checklist: turn on article submissions

Do this once, in order. You need Node 18 or newer and a free Cloudflare account. Never paste a key or password into a chat or into a file in this repository.

1. **Sign in to Cloudflare.** In a terminal: `cd worker`, then `npm install`, then `node node_modules\wrangler\bin\wrangler.js login`. A browser tab opens; click Allow.
   > Windows note: this folder is named `Portfolio&Wiki`, and the `&` breaks `npx` and `npm run` (cmd splits the PATH it builds). That is why every command here calls `node node_modules\wrangler\bin\wrangler.js ...` directly. Run them from `worker/` after `npm install`.


2. **Create and install the GitHub App (two clicks on GitHub).**
   - Run `node setup/github-app/serve.mjs` in the project folder and open <http://127.0.0.1:8765/>.
   - Click **Create the GitHub App**. On GitHub check the permissions (Contents: read and write, Pull requests: read and write, Metadata: read) and click the green **Create GitHub App** button.
   - Back on the page, click **Save the private key file** (you get `key-pkcs8.pem`). Then click **Install the App**, choose "Only select repositories", pick `Drcir02/risova-game-dev-wikina` and click **Install**.
   - The page now shows two lines. If it could not finish: on GitHub open Settings, Developer settings, GitHub Apps, your App, "Generate a private key", and use step 4's `openssl` command on that file.

3. **Put the two numbers into `worker/wrangler.toml`**, under `[vars]` (they are not secret): `GITHUB_APP_ID` and `GITHUB_INSTALLATION_ID`.

4. **Deploy the Worker.** In `worker/`: `node node_modules\wrangler\bin\wrangler.js deploy`. The first time it asks you to pick a free `workers.dev` name. Copy the address it prints (`https://wiki-submit.<name>.workers.dev`). Opening it in a browser should show a line of plain text.

5. **Add the private key to Cloudflare** (still in `worker/`, with the key file in the same folder or give its path):
   - The helper's file is already in the right form (first line `-----BEGIN PRIVATE KEY-----`). If you got the key from GitHub's settings page instead (first line `-----BEGIN RSA PRIVATE KEY-----`), convert it first: `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem`
   - Git Bash or cmd: `node node_modules\wrangler\bin\wrangler.js secret put GITHUB_APP_KEY < key-pkcs8.pem`
   - PowerShell: `Get-Content -Raw key-pkcs8.pem | node node_modules\wrangler\bin\wrangler.js secret put GITHUB_APP_KEY`
   - Then delete the key file (a lost key is not a problem: generate a new one in the App's settings and repeat this step).

6. **Point the site at the Worker.** Set `endpoint` in `assets/js/config.js` to the address from step 4, then commit and push.

7. **GitHub settings, once** (after the workflows are pushed to `main`, because the rule needs the `paths-guard` check to exist):
   - Settings, Pages, Source: **GitHub Actions**.
   - Branch protection: `gh auth login` (once), then `gh api -X POST repos/Drcir02/risova-game-dev-wikina/rulesets --input setup/ruleset.json`. Without `gh`: Settings, Rules, Rulesets, New ruleset, Import a ruleset, choose `setup/ruleset.json`.
   - This makes `main` require a pull request, one approval and a green `paths-guard`. You (the repository admin) can still push to `main` and bypass the rule for your own changes; your own PRs are not submissions, so `paths-guard` will be red for them, which is expected.

8. **Review a submission.** GitHub, Pull requests, open "Article: ...", tab **Files changed**. Read `submission.json` (title, text, links) and look at the images. Only one folder `submissions/<id>/` may change; `paths-guard` turns green when that holds and the files are valid.
   - Approve and publish: Review changes, Approve, **Merge pull request**. The site rebuilds in about a minute and the article appears.
   - Reject: **Close pull request** (and delete the branch). Nothing is published.
   - Take a published article down: delete its `submissions/<id>/` folder in a commit (or revert the merge).

9. **Kill switch.** In `worker/wrangler.toml` set `PAUSED = "1"` and run `node node_modules\wrangler\bin\wrangler.js deploy`; every submission now gets a polite "closed" answer. Set it back to `""` and deploy to reopen. To see what the Worker is doing: `node node_modules\wrangler\bin\wrangler.js tail`.

10. **Free-tier limits.** Cloudflare Workers Free: 100,000 requests a day, 10 ms of CPU and 50 outgoing calls per request (a submission uses about 15 to 25 calls). Built-in caps: 30 new submissions a day, 5 an hour per visitor, at most 20 unreviewed pull requests (change with `DAILY_LIMIT`, `IP_LIMIT_PER_HOUR`, `MAX_OPEN_PRS`). GitHub: Actions and Pages are free for a public repository. If very large articles fail with a Cloudflare "1102" error in `wrangler tail`, the 10 ms CPU limit was hit: ask Claude to switch to the lighter upload variant, or use the $5 paid plan.

If Cloudflare ever stops working or you delete the Worker, the site stays up on GitHub Pages exactly as it is and all published articles stay. Only new submissions stop (visitors see an error message).
