// Dev tool: plays a whole match headlessly and reports the result.
// usage: node tools/playtest.mjs <perfect|still> [difficulty] [screenshot prefix] [speed]
// Needs the static server on port 8765 (python3 -m http.server 8765 from the repo root).
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
const [auto = 'perfect', difficulty = 'normal', shots = '', speed = '1'] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 800, height: 450 } });
const errs = [];
page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
page.on('console', m => { if (m.type() === 'error' || (m.type() === 'warning' && /stand-in/.test(m.text()))) errs.push(m.text()); });
await page.goto('http://localhost:' + (process.env.PORT || 8765) + '/index.html?pr=1&speed=' + speed + '&auto=' + auto);
await page.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
await page.evaluate(d => window.__game.play(d), difficulty);
const seen = new Set();
const t0 = Date.now();
while (Date.now() - t0 < 600000) {
  const s = await page.evaluate(() => ({ state: window.__game.game.state, shot: window.__game.game.shot, score: window.__game.game.score }));
  const key = s.shot + ':' + s.state;
  if (shots && !seen.has(key) && ['runup', 'flight', 'aftermath'].includes(s.state) && s.shot <= 2) {
    seen.add(key); await page.screenshot({ path: `${shots}_${s.shot}_${s.state}.png` });
  }
  if (s.state === 'done') break;
  await page.waitForTimeout(150);
}
const result = await page.evaluate(() => ({ verdict: document.getElementById('res-verdict').textContent, score: document.getElementById('res-score').textContent, detail: document.getElementById('res-detail').textContent, shown: document.getElementById('s-result').classList.contains('on') }));
console.log(JSON.stringify(result));
console.log('errors/warnings:', errs.length ? errs : 'none');
await browser.close();
