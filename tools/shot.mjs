// Dev tool: screenshot a page served from the repo root.
// usage: node tools/shot.mjs <url path + query> <out.png> [width] [height] [wait ms]
// Start a server first:  python3 -m http.server 8765   (from the repo root)
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
const [path, out, w = '1280', h = '720', wait = '1500'] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: +w, height: +h } });
const errs = [];
page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
await page.goto('http://localhost:' + (process.env.PORT || 8765) + '/' + path);
await page.waitForFunction(() => window.__ready === true, null, { timeout: 60000 }).catch(() => errs.push('never became ready'));
await page.waitForTimeout(+wait);
await page.screenshot({ path: out });
const info = await page.evaluate(() => (document.getElementById('info') || {}).textContent || '');
if (info) console.log(info);
console.log('errors:', errs.length ? errs : 'none');
await browser.close();
