# greencraft-site

Static copy of the greencraft Webflow template (https://greencraft-template.webflow.io/), hosted on Cloudflare Pages.

`npm run build` crawls the template, downloads its assets and writes a self-contained site to `dist/`.

Cloudflare Pages settings: framework preset **None**, build command `npm run build`, output directory `dist`.

Note: Webflow forms post to Webflow and won't submit from this host; swap them for Formspree before using the site live.
