// Deciding each penalty: who takes it, what kind of shot it is, where it goes, how it bends and how he runs up.
//
// The ten penalties are shared by a squad of five, each stepping up twice in an order that is drawn once per
// match. Every taker has habits a watchful keeper can learn: a favourite side, favourite kinds of shot, his own
// run-up, and a way of reacting to how his first one went.
import * as THREE from 'three';
import { GOAL } from './world.js';

// flight = seconds from boot to goal line for an ordinary shot (first..last penalty), corner = how often shots
// hunt the corners, spin = how much they bend, reach = how close a glove must be (metres), guide = show where the
// ball is heading, runUp = seconds from the whistle to the strike for a plain run-up, miss = how often they get it
// wrong, disguise = how much the approach hides the direction (0..1), tricks = how often the stutterers stutter
export const DIFFICULTY = {
  easy:   { label: 'Easy',   flight: [0.98, 0.84], corner: 0.30, spin: 0.25, reach: 0.44, guide: true,  runUp: [1.9, 2.2], miss: 0.06, disguise: 0.0, tricks: 0.6 },
  normal: { label: 'Normal', flight: [0.80, 0.66], corner: 0.60, spin: 0.60, reach: 0.34, guide: false, runUp: [1.6, 2.0], miss: 0.07, disguise: 0.5, tricks: 1.0 },
  hard:   { label: 'Hard',   flight: [0.64, 0.52], corner: 0.85, spin: 1.00, reach: 0.28, guide: false, runUp: [1.3, 1.8], miss: 0.08, disguise: 1.0, tricks: 1.0 },
};

/* The kinds of shot, with the name a HUD or a replay caption can show. */
export const SHOT_TYPES = {
  placed: 'Placed',                 // side-foot into a corner
  power: 'Power drive',             // fast, straighter, often high
  low: 'Low drive',                 // skids, bouncing short of the line
  chip: 'Chip',                     // floated down the middle, arrives late
  curler: 'Curler',                 // starts outside the post and bends in
  woodwork: 'Off the woodwork',     // clips a post or the bar: in off it, or out
  miss: 'Off target',               // wide or over
};

/* The squad. All names are invented.
   side: favourite side as the keeper sees it (-1 = keeper's left, +1 = keeper's right), sideBias: how often he goes there
   types: how often he chooses each kind of shot, high: how often he goes high rather than low
   run: his run-up (style is one of taker.js's styles; chance = how often a stutterer really stutters)
   again: how likely his second penalty repeats the first (same side, same kind), after scoring / after being kept out;
          when he does change, he goes the other way
   wild: how error-prone he is (scales the misses and the woodwork), disguise: how well his approach hides the side
   look / build / celebrate are for the taker module. */
export const SQUAD = [
  { number: 9, name: 'KORVALD', foot: 'right', side: 1, sideBias: 0.72, high: 0.65,
    types: { power: 55, low: 20, placed: 20, chip: 5 }, run: { style: 'sprint' },
    again: { goal: 0.9, saved: 0.7 }, wild: 1.2, disguise: 0.3,
    look: { skin: 0xe2b594, hair: 0xc8a45c, boots: 0xf1f1ee }, build: { height: 1.035, girth: 1.03 }, celebrate: { pace: 1.05, dir: 1 },
    habit: 'Long straight sprint, then hits it hard and usually high to your right. Stubborn: does the same again.' },
  { number: 10, name: 'TESSARO', foot: 'left', side: -1, sideBias: 0.65, high: 0.55,
    types: { curler: 45, placed: 35, chip: 10, low: 10 }, run: { style: 'walk' },
    again: { goal: 0.75, saved: 0.35 }, wild: 0.7, disguise: 0.8,
    look: { skin: 0xc99670, hair: 0x1b1410, boots: 0xff6a1f }, build: { height: 0.975, girth: 0.97 }, celebrate: { pace: 0.85, dir: -1 },
    habit: 'Left-footed. Strolls up and explodes late. His curlers always bend into your right-hand side; his placed ones mostly go left.' },
  { number: 21, name: 'IZARO', foot: 'right', side: -1, sideBias: 0.5, high: 0.35,
    types: { chip: 34, placed: 38, low: 16, curler: 12 }, run: { style: 'stutter', chance: 0.7 },
    again: { goal: 0.3, saved: 0.15 }, wild: 0.9, disguise: 1.0,
    look: { skin: 0x9c6a45, hair: 0x100d0b, boots: 0xd8ff3c }, build: { height: 0.945, girth: 0.96 }, celebrate: { pace: 0.95, dir: -1 },
    habit: 'The trickster: stutters in his run-up, loves a chip down the middle, and almost never does the same thing twice.' },
  { number: 4, name: 'BRANNOCK', foot: 'right', side: -1, sideBias: 0.85, high: 0.12,
    types: { low: 55, power: 30, placed: 15 }, run: { style: 'normal' },
    again: { goal: 0.92, saved: 0.8 }, wild: 1.0, disguise: 0.0,
    look: { skin: 0x6f4a30, hair: 0x4a3222, boots: 0x15171c }, build: { height: 1.06, girth: 1.05 }, celebrate: { pace: 0.9, dir: 1 },
    habit: 'Big centre-back. No nonsense: low and hard to your left, both times.' },
  { number: 7, name: 'ADEKORA', foot: 'left', side: 1, sideBias: 0.6, high: 0.7,
    types: { placed: 45, curler: 20, power: 20, low: 10, chip: 5 }, run: { style: 'normal' },
    again: { goal: 0.85, saved: 0.12 }, wild: 1.5, disguise: 0.6,
    look: { skin: 0x7d5136, hair: 0xe4d6a4, boots: 0x45b8ff }, build: { height: 1.0, girth: 0.985 }, celebrate: { pace: 1.1, dir: -1 },
    habit: 'Left-footed. Aims for the top corners and often finds the frame. Repeats what worked, switches sides if you stopped him.' },
].map(t => Object.freeze({ ...t, label: 'No. ' + t.number + ' ' + t.name }));

const rand = (a, b) => a + Math.random() * (b - a);
const RUN_EXTRA = { normal: 0, stutter: 0.5, walk: 1.0, sprint: 0.3 };   // seconds the fancier run-ups add
const RUN_MIN = { normal: 1.0, stutter: 1.9, walk: 2.4, sprint: 1.75 };  // and the least time each needs to look right
const W = GOAL.halfWidth, H = GOAL.height;

function pick(weights, allow) {
  const keys = Object.keys(weights).filter(k => !allow || allow(k));
  let r = Math.random() * keys.reduce((s, k) => s + weights[k], 0);
  for (const k of keys) { r -= weights[k]; if (r <= 0) return k; }
  return keys[keys.length - 1];
}

// ------------------------------------------------------------------ the match: order and memory
let match = null;
function newMatch() {
  const order = SQUAD.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  match = { order, shot: 0, log: SQUAD.map(() => []), last: null };
}

/* Who takes penalty number `shot` (1-based). Asking for penalty 1 after a later one starts a new match
   (a new order, and the takers forget what they did). */
export function takerFor({ shot = 1 } = {}) {
  if (!match || shot < match.shot || (shot === 1 && match.shot !== 1)) newMatch();
  match.shot = shot;
  return SQUAD[match.order[(shot - 1) % SQUAD.length]];
}
/* The taker of the penalty in progress (null before the first). */
export function currentTaker() { return match && match.shot ? SQUAD[match.order[(match.shot - 1) % SQUAD.length]] : null; }
/* The order for this match, as it stands: an array of the five profiles. */
export function matchOrder() { if (!match) newMatch(); return match.order.map(i => SQUAD[i]); }
/* Tell the takers how the penalty just planned turned out ('goal' or anything else = kept out). */
export function noteOutcome(outcome) { if (match && match.last) match.last.scored = outcome === 'goal'; }

// ------------------------------------------------------------------ one penalty
/* Returns { target (Vector3 on the goal plane), time (seconds of flight), spin (Vector3, rad/s),
   runUp (seconds from the taker starting to the strike), runUpOptions (extra fields passed straight to
   taker.startRunUp), launch (optional 4th argument for ball.solveLaunch), type (a key of SHOT_TYPES),
   name (its display name), taker (the SQUAD profile), intent (the kind he meant: differs from type when he
   misses or finds the frame), side (-1 keeper's left, +1 right, 0 middle), attempt (1 or 2: his first or second) }. */
export function planShot({ difficulty: diff, shot, total }) {
  const tk = takerFor({ shot, total });
  const p = (shot - 1) / Math.max(1, total - 1);                       // shots get nastier as the match goes on
  const base = THREE.MathUtils.lerp(diff.flight[0], diff.flight[1], p);
  const bend = tk.foot === 'left' ? -1 : 1;                             // an inside-of-the-foot shot curls toward +X for a right-footer
  const index = match.order[(shot - 1) % SQUAD.length], prev = match.log[index][match.log[index].length - 1];

  // what he means to do
  let idea;
  if (prev && Math.random() < (prev.scored ? tk.again.goal : tk.again.saved)) idea = { type: prev.type, side: prev.side, high: prev.high };
  else {
    const side = prev && prev.type !== 'chip' ? -prev.side : Math.random() < tk.sideBias ? tk.side : -tk.side;
    const type = pick(tk.types, k => (k !== 'curler' || !prev || side === -bend) && !(prev && prev.type === 'chip' && k === 'chip'));
    idea = { type, side, high: Math.random() < tk.high };
  }
  if (idea.type === 'curler') idea.side = -bend;                        // it starts outside that post and comes back in
  match.last = { ...idea, scored: false }; match.log[index].push(match.last);

  // what actually comes off his boot
  let type = idea.type;
  const slip = Math.random() / tk.wild;
  if (type === 'chip') { if (slip < 0.03) type = 'miss'; }
  else if (slip < diff.miss * 0.55) type = 'miss';
  else if (slip < diff.miss * 0.55 + 0.06) type = 'woodwork';

  const c = diff.corner, side = idea.side, high = idea.high;
  const wide = (lo, mid, hi) => (Math.random() < c ? rand(mid, hi) : rand(lo, mid));
  let x, y, time, power, launch;
  const spin = new THREE.Vector3();
  if (type === 'placed') {
    x = side * wide(1.5, 2.5, 3.3); y = high ? rand(1.55, 2.12) : rand(0.22, 0.7);
    time = base * rand(1.0, 1.1); power = 0.5; spin.set(rand(-8, 4), bend * rand(4, 22) * diff.spin, 0);
  } else if (type === 'power') {
    x = side * wide(0.6, 1.5, 2.6); y = high ? rand(1.6, 2.2) : rand(0.8, 1.5);
    time = base * rand(0.8, 0.88); power = 1; spin.set(rand(2, 12), rand(-8, 8), 0);
  } else if (type === 'low') {
    x = side * wide(1.2, 2.0, 2.9); y = 0.2;
    time = base * rand(0.9, 0.98); power = 0.8; spin.set(-rand(10, 28), rand(-6, 6), 0);
    launch = { bounceZ: -rand(0.4, 3.2) };                              // skids in off the turf just short of the line
  } else if (type === 'chip') {
    x = rand(-0.5, 0.5); y = rand(1.5, 2.05);
    time = Math.min(base * rand(1.5, 1.7), rand(1.15, 1.3)); power = 0.2; spin.set(-rand(14, 28), rand(-4, 4), 0);
  } else if (type === 'curler') {
    x = side * wide(2.2, 2.8, 3.3); y = high ? rand(1.5, 2.1) : rand(0.6, 1.3);
    time = base * rand(1.08, 1.18); power = 0.6;
    spin.set(rand(-6, 6), bend * THREE.MathUtils.lerp(40, 80, diff.spin) * rand(0.9, 1.1), 0);
  } else if (type === 'woodwork') {
    const e = Math.random() < 0.5 ? rand(0.12, 0.165) : rand(-0.1, 0.09);   // how far inside the frame's axis the ball's centre passes
    if (Math.random() < 0.65) { x = side * (W - e); y = rand(0.3, 2.0); } else { x = side * rand(0.3, 2.6); y = H - e; }
    time = base * rand(0.9, 1.0); power = 0.8; spin.set(rand(-5, 5), rand(-8, 8), 0);
  } else {                                                              // miss: dragged wide or blazed over
    if (idea.type !== 'chip' && Math.random() < 0.5) { x = side * rand(W + 0.35, W + 1.4); y = rand(0.2, 2.2); }
    else { x = idea.type === 'chip' ? rand(-0.5, 0.5) : side * rand(0.3, 3.0); y = rand(H + 0.35, H + 1.3); }
    time = idea.type === 'chip' ? rand(1.1, 1.25) : base * rand(0.85, 1.0); power = idea.type === 'chip' ? 0.2 : 0.9;
    spin.set(rand(-6, 6), rand(-10, 10), 0);
  }

  // the run-up: his own style, and for a stutterer only some of the time
  const run = tk.run;
  let style = run.style;
  if (style === 'stutter' && Math.random() > (run.chance ?? 1) * diff.tricks) style = 'normal';
  const runUp = Math.max(RUN_MIN[style], rand(diff.runUp[0], diff.runUp[1]) + RUN_EXTRA[style]);
  const runUpOptions = { foot: tk.foot, style, power, disguise: tk.disguise * diff.disguise };

  return { target: new THREE.Vector3(x, y, 0), time, spin, runUp, runUpOptions, launch, type, name: SHOT_TYPES[type], taker: tk, intent: idea.type, side: idea.type === 'chip' ? 0 : side, attempt: match.log[index].length };
}
