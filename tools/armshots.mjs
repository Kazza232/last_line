// Dev tool: screenshots of the real game with the gloves held at a list of spots, one page load.
// usage: PORT=8771 node tools/armshots.mjs <out prefix> <pose> [pose ...]
//   pose = name:x:y[:a]   x, y are pointer fractions 0..1 (as tools/frame.mjs); add ":a" to pose the
//                         hands as if a ball were arriving
//   env:  PORT (default 8765), W, H (viewport, default 1280x720), WAIT (ms before checking the hands have settled, default 300),
//         QUERY (extra query string for index.html)
// The match is not started (no ball is struck), so every picture is the same view of a held pose.
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
const [prefix, ...poses] = process.argv.slice(2);
const W = +(process.env.W || 1280), H = +(process.env.H || 720), WAIT = +(process.env.WAIT || 300);
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: W, height: H } });
const errs = [];
page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errs.push(m.text().slice(0, 200)); });
await page.goto('http://localhost:' + (process.env.PORT || 8765) + '/index.html?pr=1' + (process.env.QUERY ? '&' + process.env.QUERY : ''));
await page.waitForFunction(() => window.__ready === true, null, { timeout: 180000 });
await page.evaluate(() => {
  for (const el of document.querySelectorAll('.screen')) el.classList.remove('on');
  const k = window.__game.keeper, update = k.update;
  window.__arriving = false;
  k.update = (dt, info) => update(dt, window.__arriving ? { ...info, arriving: true } : info);
  k.setEnabled(true);
});
for (const pose of poses) {
  const [name, px, py, ...flags] = pose.split(':');
  await page.evaluate(a => { window.__arriving = a; }, flags.includes('a'));
  await page.mouse.move(W * +px, H * +py);
  // the software renderer runs the game in slow motion: wait for the hands to arrive and settle
  // in game frames, not wall-clock time
  await page.waitForTimeout(WAIT);
  await page.evaluate(() => new Promise(done => {
    const k = window.__game.keeper; let still = 0, n = 0;
    const tick = () => { still = Math.hypot(k.velocity.x, k.velocity.y) < 0.02 ? still + 1 : 0; if (still > 12 || ++n > 300) done(); else requestAnimationFrame(tick); };
    tick();
  }));
  await page.screenshot({ path: prefix + name + '.png' });
}
console.log('errors/warnings:', errs.length ? errs : 'none');
await browser.close();
