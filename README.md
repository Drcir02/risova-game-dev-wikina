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

## Projects

Each project on the portfolio opens its own page at `#/project/<slug>`, read from `content/projects.json`:

```json
{ "slug": "last-breath", "title": "Last Breath", "itch": "https://vedasir.itch.io/", "blocks": [] }
```

* **Edit a project:** change `title`, `itch` (an https link, opens in a new tab) or fill `blocks`. `blocks` uses the
  same blocks as an article (`heading`, `text`, `list`, `image`) and is shown in a grey panel under the title;
  while it is empty only the title and the itch.io link appear. Image blocks use the article rule:
  `content/articles/<slug>/images/<id>.webp` (or `.jpg`).
* **Add a project:** add an entry to `content/projects.json` (slug: lowercase letters, digits, hyphens), and add a banner
  to the portfolio in `index.html`: copy one `<article class="project">` line, set its image and `href="#/project/<slug>`.
  A slug that is not in the JSON sends the visitor back to the portfolio.

## Project pages

A project can be a full write-up. Besides `title` and `itch`, an entry in `content/projects.json` takes:

```json
{ "slug": "last-breath", "title": "Last Breath", "tagline": "...", "status": "In development",
  "itch": "https://...", "hero": "content/projects/last-breath/hero.webp",
  "facts": [{ "label": "Team", "value": "6 people" }, { "label": "Engine", "value": "Unity" }],
  "tools": ["Unity", "Blender"],
  "links": [{ "label": "ArtStation", "url": "https://..." }],
  "sections": [{ "id": "level-design", "title": "Level design", "tools": ["Unity"],
                 "blocks": [ { "type": "text", "text": "..." } ] }] }
```

* `tagline`, `status`, `hero`, `facts`, `tools`, `links` and `sections` are all optional; whatever is missing is not shown.
  `links` and the itch link are https only (no credentials) and open in a new tab.
* `facts`: up to 8 `{label, value}` (label <= 30 chars, value <= 160), shown as a compact list under the tagline
  (Team, Duration, Type, Engine, Role ...). `tools`: up to 12 strings (<= 30 chars each), shown as bordered chips labelled "Tools".
* Every `sections[]` entry becomes a section with an anchored heading and an entry in the sticky **Overview** sidebar
  (scrolls inside itself when tall; a compact block above the sections on narrow screens). `id` is lowercase letters,
  digits, hyphens; max 20 sections, 40 blocks per section. `sections[].tools`: up to 8 strings shown as chips under the
  section heading. The old `blocks` array still works and is shown in its grey panel.
* Block types in `sections[].blocks` (invalid ones are dropped; `Wiki.projects.validate` lists why):
  `{type:"text", text}` (blank line = new paragraph, max 6000 chars), `{type:"heading", text}` (sub-heading),
  `{type:"list", items:[..]}`, `{type:"image", src, thumb?, alt, caption?}`, `{type:"gif", src, thumb?, alt, caption?}`,
  `{type:"gallery", images:[{src, thumb?, alt, caption?}], aspect?}` (up to 6; `aspect` is `"3:2"` (default), `"4:3"`,
  `"16:9"`, `"1:1"` or `"2:1"`), `{type:"video", provider:"youtube", id:"<11 chars>", title, poster?}` (a section may hold
  several; nothing is loaded from YouTube until the visitor clicks play, then `youtube-nocookie.com` is embedded),
  `{type:"link", label, url, note?}` (https card), `{type:"timeline", items:[{label, text}]}` (up to 12 steps, label <= 40,
  text <= 300; a row of steps that stacks on mobile) and `{type:"callout", title?, text}` (highlighted note, text <= 1500).
* Images: `src`, `thumb`, `poster` and `hero` must be `content/projects/<slug>/<file>` ending `.webp`, `.jpg`, `.png` or
  `.gif`, with no `..`. `src` is the full-resolution file; `thumb` (optional, a smaller WebP) is what the page shows, falling
  back to `src`. Gallery thumbnails and the hero fill their frame (`object-fit: cover`, so no borders or bars); single images keep
  their natural aspect and are never upscaled. A video `poster` fills the 16:9 frame; without one the box is dark with the title.
* **Photo library:** every image, gif, gallery item and the hero opens a lightbox with the `src` at full resolution
  (click or the 100% button toggles real-size with scrolling/dragging; Previous/Next and arrow keys walk all images of
  the page in reading order, counter "3 / 29"; Esc or Close returns focus to the clicked image; the page behind is locked).
* **Editor API** (`assets/js/projects.js`, `Wiki.projects`): `limits` (the caps above), `validate(project, opts)` ->
  `{ok, errors:[string], project:cleaned}` (same rules as rendering; `opts.allowBlob` accepts `blob:` image URLs), and
  `renderPage(container, project, opts)` -> `{destroy()}`, which builds the whole page body into any element (opts:
  `allowBlob`, `compact` to force the one-column layout, `scroller` for a non-window scroll container). The page itself uses
  the same renderer. It needs `style.css`, `fonts.css` and `project.css`.

## Fonts

* **Poppins** – SIL Open Font License 1.1 (`assets/fonts/OFL-Poppins.txt`).
* **General Sans** – Indian Type Foundry, Fontshare Free License.
* **Passenger Sans** – Indian Type Foundry, commercial licence held by the site owner for web embedding.
  The files in `assets/fonts/` are covered by that licence and are not under the repository's own licence.
