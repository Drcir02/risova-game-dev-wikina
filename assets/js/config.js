/*
  Public site configuration (safe to commit: contains no secrets).
  submitUrl        - URL of the deployed Cloudflare Worker that receives article submissions
                     (see docs/SETUP.md). Leave empty until the Worker is deployed.
  turnstileSiteKey - optional Cloudflare Turnstile *site* key (public). Empty = no CAPTCHA.
*/
window.SITE_CONFIG = {
  submitUrl: "",
  turnstileSiteKey: "",
};
