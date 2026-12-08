// Dev tool: screenshot the real game with the pointer held at a spot.
// usage: node tools/frame.mjs <out.png> [pointer x 0..1] [pointer y 0..1] [wait ms] [extra query]
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
const [out, px = '0.5', py = '0.5', wait = '2500', extra = ''] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errs = [];
page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errs.push(m.text().slice(0, 200)); });
await page.goto('http://localhost:' + (process.env.PORT || 8765) + '/index.html?pr=1' + (extra ? '&' + extra : ''));
await page.waitForFunction(() => window.__ready === true, null, { timeout: 180000 });
await page.evaluate(() => window.__game.play('easy'));
await page.mouse.move(1280 * +px, 720 * +py);
await page.waitForTimeout(+wait);
await page.screenshot({ path: out });
console.log('state:', await page.evaluate(() => window.__game.game.state), '| errors/warnings:', errs.length ? errs : 'none');
await browser.close();
