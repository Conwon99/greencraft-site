// Builds a static copy of a Webflow template site into ./dist.
// Runs on Cloudflare Pages at build time: crawls every internal page from
// SITE_URL, downloads CSS/JS/images/fonts from Webflow's CDN, and rewrites
// links so the deployed site is self-contained.
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(new URL('./site.config.json', import.meta.url)));
const SITE = new URL(cfg.siteUrl);
const ORIGIN = SITE.origin;
const OUT = 'dist';
const MAX_PAGES = 400;
const ASSET_HOSTS = /^(cdn\.prod\.website-files\.com|[\w-]*\.website-files\.com|uploads-ssl\.webflow\.com|d3e54v103j8qbb\.cloudfront\.net)$/;
const ASSET_RE = /https?:\/\/(?:cdn\.prod\.website-files\.com|[\w-]*\.website-files\.com|uploads-ssl\.webflow\.com|d3e54v103j8qbb\.cloudfront\.net)\/[^"'()\s,<>\\]+/g;
const EXTRA_CSS = '<style>.w-webflow-badge{display:none!important}</style>';

const assets = new Map(); // remote url -> local path (site-root relative)
const pages = new Map();  // path -> html

async function get(url, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (site build)' } });
      return r;
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((res) => setTimeout(res, 800 * i));
    }
  }
}

function normPagePath(href, base) {
  if (!href || /^(#|mailto:|tel:|javascript:|data:)/i.test(href)) return null;
  let u;
  try { u = new URL(href, base); } catch { return null; }
  if (u.origin !== ORIGIN) return null;
  let p = u.pathname.replace(/\/+$/, '') || '/';
  if (/\.[a-z0-9]{2,5}$/i.test(p) && !p.endsWith('.html')) return null; // a file, not a page
  return p;
}

function localAssetPath(url) {
  const u = new URL(url);
  const segs = u.pathname.split('/').filter(Boolean).map((s) => {
    let d; try { d = decodeURIComponent(s); } catch { d = s; }
    return d.replace(/[^\w.\-]+/g, '-');
  });
  return '/_assets/' + u.hostname.split('.')[0] + '/' + segs.join('/');
}

function collectAssets(text) {
  for (const m of text.matchAll(ASSET_RE)) {
    const url = m[0].replace(/&amp;/g, '&');
    if (!assets.has(url)) assets.set(url, localAssetPath(url));
  }
}

function rewrite(text) {
  // longest first so a URL that prefixes another doesn't clobber it
  const urls = [...assets.keys()].sort((a, b) => b.length - a.length);
  for (const url of urls) {
    const local = assets.get(url);
    text = text.split(url).join(local);
    const amp = url.replace(/&/g, '&amp;');
    if (amp !== url) text = text.split(amp).join(local);
  }
  return text;
}

async function crawl() {
  const queue = ['/'];
  const seen = new Set(queue);
  for (const extra of cfg.extraPages || []) if (!seen.has(extra)) { seen.add(extra); queue.push(extra); }
  while (queue.length && pages.size < MAX_PAGES) {
    const batch = queue.splice(0, 6);
    await Promise.all(batch.map(async (p) => {
      const r = await get(ORIGIN + p);
      const type = r.headers.get('content-type') || '';
      if (!r.ok || !type.includes('text/html')) { console.log('skip', r.status, p); return; }
      const html = await r.text();
      pages.set(p, html);
      console.log('page', p);
      for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
        const np = normPagePath(m[1].replace(/&amp;/g, '&'), ORIGIN + p);
        if (np && !seen.has(np)) { seen.add(np); queue.push(np); }
      }
    }));
  }
}

async function main() {
  await rm(OUT, { recursive: true, force: true });
  await crawl();
  if (!pages.has('/')) throw new Error('Homepage could not be fetched from ' + ORIGIN);

  for (const html of pages.values()) collectAssets(html);

  // Download assets; CSS files can reference more assets (fonts, backgrounds).
  const done = new Set();
  let pending = [...assets.keys()];
  const cssBodies = new Map();
  while (pending.length) {
    const next = [];
    for (let i = 0; i < pending.length; i += 8) {
      await Promise.all(pending.slice(i, i + 8).map(async (url) => {
        if (done.has(url)) return; done.add(url);
        try {
          const r = await get(url);
          if (!r.ok) { console.log('asset missing', r.status, url); return; }
          const buf = Buffer.from(await r.arrayBuffer());
          const local = assets.get(url);
          if (/\.css($|\?)/i.test(new URL(url).pathname) || (r.headers.get('content-type') || '').includes('text/css')) {
            const css = buf.toString('utf8');
            const before = assets.size;
            collectAssets(css);
            for (const u of [...assets.keys()].slice(before)) next.push(u);
            cssBodies.set(local, css);
          } else {
            const file = join(OUT, local);
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, buf);
          }
        } catch (e) { console.log('asset error', url, e.message); }
      }));
    }
    pending = next;
  }
  for (const [local, css] of cssBodies) {
    const file = join(OUT, local);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, rewrite(css));
  }

  const hostRe = new RegExp(ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[/"\'#?])', 'g');
  for (const [p, html] of pages) {
    let out = rewrite(html).replace(hostRe, '').replace(/\s(integrity|crossorigin)="[^"]*"/g, '');
    out = out.replace('</head>', EXTRA_CSS + '</head>');
    const file = p === '/' ? join(OUT, 'index.html')
      : p === '/404' ? join(OUT, '404.html')
      : join(OUT, p.replace(/\.html$/, ''), 'index.html');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, out);
  }

  // Webflow's own 404 page, if it has one
  if (!pages.has('/404')) {
    try {
      const r = await get(ORIGIN + '/this-page-does-not-exist-404');
      const html = await r.text();
      if (html.includes('<html')) { collectAssets(html); await writeFile(join(OUT, '404.html'), rewrite(html).replace(hostRe, '')); }
    } catch {}
  }
  console.log(`Built ${pages.size} pages, ${assets.size} assets into ${OUT}/`);
}

main().catch((e) => { console.error(e); process.exit(1); });
