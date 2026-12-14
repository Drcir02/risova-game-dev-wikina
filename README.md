# Richard Janiš – portfolio & "Risova game dev wikina"

Static site (plain HTML/CSS/JS, no build step, no framework) built 1:1 from the Figma design.
Two screens plus an article panel, switched instantly by a hash router:

| Route | Screen |
| --- | --- |
| `#/` | Portfolio (projects) |
| `#/wiki` | Wiki index |
| `#/wiki/<slug>` | Article panel over the wiki index |

There are no transitions or animations anywhere – screens switch instantly, as requested.

## Run locally

```powershell
python -m http.server 8123
```

Open <http://localhost:8123/>.

## Layout

```
index.html                    the three screens
assets/css/                   fonts.css, style.css (shared), portfolio.css, wiki.css, article.css
assets/js/app.js              scale-to-width, hash router, card grid, article panel
assets/img/ assets/fonts/     images and web fonts
content/articles.json         GENERATED manifest the site reads (see "Articles")
content/articles/<slug>/      one folder per article: article.json + its images
tools/compare.py              dev tool: screenshot vs a Figma export, prints the hottest differing areas
```

The canvas is authored in Figma pixels at 1920 px wide; `app.js` scales the whole stage to the
viewport width. A mobile layout was not part of the design, so there is none yet.

## Articles

* Every article lives in `content/articles/<slug>/article.json` (+ images next to it).
* The published site is built into `dist/` by `scripts/build.mjs` (run automatically on deploy by
  `.github/workflows/pages.yml`, and runnable locally with `node scripts/build.mjs`). It adds every valid,
  approved `submissions/<id>/` folder as an article; invalid ones are skipped.
* Article text is always inserted with `textContent`; raw HTML in a submission is shown as text, never executed.

### Public submissions with your approval

Anyone can write an article from the wiki's **Contribute** page. It does **not** go live:
a free Cloudflare Worker validates it and opens a **pull request** in this repository.
You read it on GitHub; **merging the PR approves it** (a GitHub Action republishes the site),
**closing the PR rejects it**. Setup steps (Cloudflare account, GitHub token, Pages) are in
[`setup/OWNER-CHECKLIST.md`](setup/OWNER-CHECKLIST.md).

## Fonts

* **Poppins** – SIL Open Font License 1.1 (`assets/fonts/OFL-Poppins.txt`).
* **General Sans** – Indian Type Foundry, Fontshare Free License.
* **Passenger Sans** – Indian Type Foundry, commercial licence held by the site owner for web embedding.
  The files in `assets/fonts/` are covered by that licence and are not under the repository's own licence.
