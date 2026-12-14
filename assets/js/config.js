/*
  Site configuration for the Contribute page (plain script, no module system).
  Shared by assets/js/blocks.js, assets/js/contribute/*.js. The Worker (worker/) and the
  publish scripts (scripts/) mirror the `limits` below; keep them in sync.

  endpoint          URL of the Cloudflare Worker that receives submissions. Empty = sending is
                    not switched on yet (the page says so and keeps the draft).
  turnstileSiteKey  Cloudflare Turnstile site key. Empty = the widget is not loaded at all.
  contactEmail      Where removal / takedown requests go (shown in the contributor notice).
*/
window.WIKI_CONFIG = {
  endpoint: "https://wiki-submit.janisrisa.workers.dev",
  turnstileSiteKey: "",
  contactEmail: "janisrisa@seznam.cz",
  limits: {
    titleMin: 3, titleMax: 100, authorMax: 40, introMax: 1500, resultMax: 1500,
    blocksMax: 40, headingMax: 100, textMax: 3000, listItemsMax: 12, listItemMax: 200, totalTextMax: 20000,
    imagesMax: 9, bodyImagesMax: 8, imageBytesMax: 307200, totalImageBytesMax: 2621440,
    coverMaxSide: 1600, bodyMaxSide: 1400, inputBytesMax: 10485760,
    filesMax: 8, fileLabelMax: 60, fileUrlMax: 300, appsMax: 8, appMax: 40
  },
  license: {
    id: "CC-BY-SA-4.0",
    label: "Creative Commons Attribution-ShareAlike 4.0 (CC BY-SA 4.0)"
  }
};

/*
  Backward-compatible alias: an earlier version of this file exposed window.SITE_CONFIG
  { submitUrl, turnstileSiteKey }. Read-only views onto WIKI_CONFIG so nothing can drift apart.
*/
window.SITE_CONFIG = {
  get submitUrl() { return window.WIKI_CONFIG.endpoint; },
  get turnstileSiteKey() { return window.WIKI_CONFIG.turnstileSiteKey; }
};
