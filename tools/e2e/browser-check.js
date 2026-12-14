// Paste into the DevTools console (or run via a browser tool's javascript executor) on
//   http://127.0.0.1:8127/#/wiki/<slug>      (after `node tools/e2e/run.mjs --serve`)
// Returns a JSON-able result; `pass` is true only when hostile strings are inert text.
(() => {
  const art = document.querySelector('#article');
  const out = { hash: location.hash, articleVisible: !!art && !art.hidden };
  out.xssFlag = typeof window.__xss; // must be "undefined"
  out.title = (document.querySelector('#a-title') || {}).textContent;
  const text = art ? art.innerText : '';
  out.literal = {
    imgTag: text.includes('<img src=x onerror="window.__xss=1">'),
    scriptTag: text.includes('<script>window.__xss=1</script>'),
    svgPayload: text.includes('"><svg onload=window.__xss=1>'),
  };
  // Elements an HTML injection would have created inside the article panel
  const bad = art ? art.querySelectorAll('script, iframe, object, embed, svg, img[src="x"], img[src="x" i], [onerror], [onload], [onclick], a[href^="javascript:" i], style') : [];
  out.injectedElements = [...bad].map((n) => n.outerHTML.slice(0, 80));
  // Every <img> in the panel must point at our own article assets
  out.imgSrcs = art ? [...art.querySelectorAll('img')].map((i) => i.getAttribute('src')) : [];
  out.badImgSrcs = out.imgSrcs.filter((s) => s && !/^content\/articles\/[a-z0-9-]+\/(cover|card|images\/[a-z0-9]+)\.(webp|jpg)$/.test(s));
  out.links = art ? [...art.querySelectorAll('a')].map((a) => a.getAttribute('href')) : [];
  out.badLinks = out.links.filter((h) => !/^https:\/\//.test(h || ''));
  out.sections = {
    intro: (document.querySelector('#a-intro') || {}).textContent,
    result: (document.querySelector('#a-result') || {}).textContent,
    toc: [...document.querySelectorAll('#a-toc li')].map((l) => l.textContent),
    apps: [...document.querySelectorAll('#a-apps li')].map((l) => l.textContent),
    files: [...document.querySelectorAll('#a-files li')].map((l) => l.textContent),
    headings: [...document.querySelectorAll('#a-content h2')].map((l) => l.textContent),
    listItems: [...document.querySelectorAll('#a-content li')].map((l) => l.textContent),
  };
  out.pass = out.articleVisible && out.xssFlag === 'undefined' && out.injectedElements.length === 0 && out.badImgSrcs.length === 0 && out.badLinks.length === 0 && out.literal.imgTag && out.literal.scriptTag;
  return out;
})();
