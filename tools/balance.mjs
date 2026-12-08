// Dev tool: plans a few hundred penalties per difficulty, flies each through the real ball physics and
// prints a balance table per shot type. No browser needed.
// usage: node tools/balance.mjs [penalties per difficulty = 600] [difficulty ...]
// "reachable" = a keeper whose hands start at the centre (0, 1.25), wait 0.25 s after the strike and then
// travel at 9.5 m/s gets within the difficulty's reach radius of where the ball crosses the glove plane.
import { register } from 'node:module';
const three = new URL('../vendor/three/three.module.js', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(
  `export async function resolve(s, c, n) { return s === 'three' ? { url: ${JSON.stringify(three)}, format: 'module', shortCircuit: true } : n(s, c); }
   export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.js') ? n(u, { ...c, format: 'module' }) : n(u, c); }`));
const THREE = await import('three');
const { createBall } = await import('../src/ball.js');
const shots = await import('../src/shots.js');
const { KEEPER } = await import('../src/world.js');

const N = +(process.argv[2] || 600), which = process.argv.slice(3);
const TOTAL = 10, HAND = 9.5, REACT = 0.25, DT = 1 / 240;
const ball = createBall();
const f2 = v => v.toFixed(2), pct = (a, b) => (b ? (100 * a / b).toFixed(0) + '%' : '-');

function fly(plan) {
  ball.placeOnSpot();
  ball.launch(ball.solveLaunch(plan.target, plan.time, plan.spin, plan.launch), plan.spin);
  let t = 0, glove = null, line = null, post = false, bounceZ = null, out = null, apex = 0;
  const v0 = ball.vel.length(), prev = new THREE.Vector3(), dir0 = ball.vel.x / ball.vel.z * 11;
  while (t < 3.2 && !out) {
    prev.copy(ball.pos);
    const ev = ball.update(DT); t += DT;
    apex = Math.max(apex, ball.pos.y);
    if (!glove && prev.z < KEEPER.gloveZ && ball.pos.z >= KEEPER.gloveZ) glove = { x: ball.pos.x, y: ball.pos.y, t };
    if (!line && prev.z < 0 && ball.pos.z >= 0) line = { x: ball.pos.x, y: ball.pos.y, t };
    for (const e of ev) {
      if (e === 'post') post = true;
      if (e === 'bounce' && bounceZ === null && !line) bounceZ = ball.pos.z;
      if (e === 'net') out = post ? 'in-off' : 'goal';
    }
    if (!out && ball.pos.z > 0.3 && !ball.inNet) out = post ? 'post-out' : 'wide';
    if (!out && post && ball.vel.z < 0) out = 'post-out';
  }
  return { out: out || 'short', glove, line, t, v0, bounceZ, apex, dir0 };
}
function reachable(g, reach) {
  if (!g) return false;
  const R = KEEPER.reach, hx = Math.min(R.maxX, Math.max(R.minX, g.x)), hy = Math.min(R.maxY, Math.max(R.minY, g.y));
  if (Math.hypot(g.x - hx, g.y - hy) > reach) return false;              // outside where the hands can go at all
  return slack(g, reach) >= 0;
}
// seconds to spare for that keeper (negative: cannot get there)
const slack = (g, reach) => (g.t - REACT) - (Math.hypot(g.x, g.y - 1.25) - reach) / HAND;

for (const key of Object.keys(shots.DIFFICULTY)) {
  if (which.length && !which.includes(key)) continue;
  const diff = shots.DIFFICULTY[key], rows = {}, all = [];
  for (let i = 0; i < N; i++) {
    const shot = (i % TOTAL) + 1;
    if (shots.takerFor) shots.takerFor({ shot, total: TOTAL });
    const plan = shots.planShot({ difficulty: diff, shot, total: TOTAL });
    const r = fly(plan);
    r.type = plan.type || 'shot'; r.reach = reachable(r.glove, diff.reach); r.slack = r.glove ? slack(r.glove, diff.reach) : 0; r.plan = plan;
    r.scores = r.out === 'goal' || r.out === 'in-off';
    // a stand-in keeper so the takers' reactions to the first attempt get exercised
    if (shots.noteOutcome) shots.noteOutcome(r.scores && !(r.reach && Math.random() < 0.7) ? 'goal' : r.scores ? 'save' : r.out === 'wide' ? 'wide' : 'post');
    (rows[r.type] = rows[r.type] || []).push(r); all.push(r);
  }
  console.log(`\n== ${diff.label}: ${N} penalties, reach radius ${diff.reach} m`);
  const head = ['type', 'share', 'flight s min/avg/max', 'launch m/s', 'first aimed at |x| avg', '|x| at line avg/max', 'y at line min/avg/max', 'apex m', 'bounces', 'scores', 'in off wood', 'wood, out', 'wide/over', 'reachable (of scoring)', 'unreachable goals (of all)', 'spare s avg', 'tight <0.12 s'];
  const table = [head];
  const line = (name, rs) => {
    const L = rs.filter(r => r.line), on = rs.filter(r => r.scores);
    const st = a => (a.length ? [Math.min(...a), a.reduce((s, v) => s + v, 0) / a.length, Math.max(...a)] : [NaN, NaN, NaN]);
    const tt = st(L.map(r => r.line.t)), xx = st(L.map(r => Math.abs(r.line.x))), yy = st(L.map(r => r.line.y)), vv = st(rs.map(r => r.v0)), ap = st(rs.map(r => r.apex));
    table.push([name, pct(rs.length, all.length), tt.map(f2).join('/'), f2(vv[1]), f2(st(rs.map(r => Math.abs(r.dir0)))[1]), f2(xx[1]) + '/' + f2(xx[2]), yy.map(f2).join('/'), f2(ap[1]),
      pct(rs.filter(r => r.bounceZ !== null).length, rs.length), pct(on.length, rs.length), pct(rs.filter(r => r.out === 'in-off').length, rs.length),
      pct(rs.filter(r => r.out === 'post-out').length, rs.length), pct(rs.filter(r => r.out === 'wide' || r.out === 'short').length, rs.length),
      pct(on.filter(r => r.reach).length, on.length), pct(on.filter(r => !r.reach).length, rs.length),
      f2(st(on.map(r => r.slack))[1]), pct(on.filter(r => r.slack < 0.12).length, on.length)]);
  };
  for (const k of Object.keys(rows).sort((a, b) => rows[b].length - rows[a].length)) line(k, rows[k]);
  line('ALL', all);
  const w = head.map((_, c) => Math.max(...table.map(r => r[c].length)));
  for (const r of table) console.log(r.map((s, c) => s.padEnd(w[c])).join('  '));
  if (shots.SQUAD) for (const tk of shots.SQUAD) {
    const rs = all.filter(r => r.plan.taker && r.plan.taker.number === tk.number), on = rs.filter(r => r.scores), types = {};
    for (const r of rs) types[r.type] = (types[r.type] || 0) + 1;
    const right = rs.filter(r => r.plan.target.x > 0.6).length, left = rs.filter(r => r.plan.target.x < -0.6).length;
    let pairs = 0, same = 0, sameSide = 0;
    for (let i = 0; i < rs.length; i++) if (rs[i].plan.attempt === 2 && i > 0 && rs[i - 1].plan.attempt === 1) {
      pairs++; if (rs[i].plan.side === rs[i - 1].plan.side) { sameSide++; if (rs[i].plan.intent === rs[i - 1].plan.intent) same++; }
    }
    console.log(`  No. ${tk.number} ${tk.name}: ${rs.length} taken, keeper's left/middle/right ${pct(left, rs.length)}/${pct(rs.length - left - right, rs.length)}/${pct(right, rs.length)}, reachable ${pct(on.filter(r => r.reach).length, on.length)}, second penalty same side ${pct(sameSide, pairs)} (same side and kind ${pct(same, pairs)}), ` +
      Object.entries(types).sort((a, b) => b[1] - a[1]).map(([k, n]) => k + ' ' + pct(n, rs.length)).join(', '));
  }
}
