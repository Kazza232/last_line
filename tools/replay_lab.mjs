// Dev tool: plays the real game until a replay starts, freezes it at chosen moments and screenshots each.
// usage: PORT=8772 node tools/replay_lab.mjs <out prefix> [perfect|still|parry] [difficulty] [camera] [fractions] [which replay]
//   parry      like perfect, but the hands arrive a little off the ball, so it is pushed away instead of held
//   camera     high | side | net | front | auto (let the game choose)          default auto
//   fractions  comma-separated points through the replay, 0..1                  default 0.1,0.45,0.7,0.9
//   which      take the n-th replay of the match (1 = first), or the first one that is a
//              goal | save | catch | post | dive (kept out more than 2 m from the middle)  default 1
// Every penalty is replayed (?replays=always), whatever happened. Writes <prefix>-<camera>-<nn>.png.
// Needs the static server (python3 -m http.server from the repo root; PORT picks the port, default 8765).
import { createRequire } from 'module';
const { chromium } = createRequire(import.meta.url)('playwright');
const [prefix, auto = 'perfect', difficulty = 'normal', cam = 'auto', fractions = '0.1,0.45,0.7,0.9', which = '1'] = process.argv.slice(2);
if (!prefix) { console.log('usage: node tools/replay_lab.mjs <out prefix> [perfect|still] [difficulty] [camera] [fractions] [which replay]'); process.exit(1); }
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
const errs = [];
page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
page.on('console', m => { if (m.type() === 'error' || (m.type() === 'warning' && /stand-in/.test(m.text()))) errs.push(m.text()); });
await page.goto('http://localhost:' + (process.env.PORT || 8765) + '/index.html?pr=1&speed=1&replays=always&auto=' + (auto === 'parry' ? 'perfect' : auto) + (cam === 'auto' ? '' : '&replaycam=' + cam));
await page.waitForFunction(() => window.__ready === true, null, { timeout: 180000 });
if (auto === 'parry') await page.evaluate(() => { const g = window.__game; g.keeper.setAuto(() => (g.game.state === 'flight' && g.game.predicted ? { x: g.game.predicted.point.x * 0.92, y: g.game.predicted.point.y - 0.1 } : null)); });
await page.evaluate(d => window.__game.play(d), difficulty);
const frames = () => page.evaluate(n => new Promise(done => { const tick = () => (n-- > 0 ? requestAnimationFrame(tick) : done()); tick(); }), 4);
for (let n = 1; n <= 10; n++) {
  await page.waitForFunction(() => window.__game.replay.active, null, { timeout: 240000, polling: 50 });
  await page.evaluate(() => window.__game.replay.debug.hold(0));
  const info = await page.evaluate(() => window.__game.replay.debug.info());
  const wanted = /^\d+$/.test(which) ? n === +which : which === 'dive' ? info.outcome !== 'goal' && Math.abs(info.end[0]) > 2 : info.outcome === which;
  if (!wanted) {                                 // not this one: let it run out
    await page.evaluate(() => { window.__game.replay.debug.end(); });
    await page.waitForFunction(() => !window.__game.replay.active, null, { timeout: 180000, polling: 50 });
    continue;
  }
  console.log(JSON.stringify(info));
  let i = 0;
  for (const p of fractions.split(',')) {
    await page.evaluate(v => window.__game.replay.debug.hold(v), +p);
    await frames();
    await page.screenshot({ path: `${prefix}-${cam}-${String(++i).padStart(2, '0')}.png` });
  }
  await page.evaluate(() => window.__game.replay.debug.end());
  break;
}
await page.waitForFunction(() => !window.__game.replay.active, null, { timeout: 180000 });
await page.waitForTimeout(1500);
console.log('after the replay:', await page.evaluate(() => JSON.stringify({ state: window.__game.game.state, shot: window.__game.game.shot, score: window.__game.game.score })));
console.log('errors/warnings:', errs.length ? errs : 'none');
await browser.close();
