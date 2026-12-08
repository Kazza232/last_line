// Deciding each penalty: where it goes, how fast, how it bends and how the taker runs up.
import * as THREE from 'three';
import { GOAL } from './world.js';

// flight = seconds from boot to goal line (first..last shot range), corner = how often shots hunt the corners,
// spin = how much they bend, reach = how close a glove must be (metres), guide = show where the ball is heading
export const DIFFICULTY = {
  easy:   { label: 'Easy',   flight: [0.98, 0.84], corner: 0.30, spin: 0.25, reach: 0.44, guide: true,  runUp: [1.9, 2.2], miss: 0.06 },
  normal: { label: 'Normal', flight: [0.80, 0.66], corner: 0.60, spin: 0.60, reach: 0.34, guide: false, runUp: [1.6, 2.0], miss: 0.07 },
  hard:   { label: 'Hard',   flight: [0.64, 0.52], corner: 0.85, spin: 1.00, reach: 0.28, guide: false, runUp: [1.3, 1.8], miss: 0.08 },
};

const rand = (a, b) => a + Math.random() * (b - a);

/* Returns { target (Vector3 on the goal plane), time (seconds of flight), spin (Vector3, rad/s),
   runUp (seconds from the taker starting to the strike), runUpOptions (extra fields passed
   straight to taker.startRunUp, optional) }. */
export function planShot({ difficulty: diff, shot, total }) {
  const p = (shot - 1) / Math.max(1, total - 1);                       // shots get nastier as the match goes on
  const time = THREE.MathUtils.lerp(diff.flight[0], diff.flight[1], p) * rand(0.96, 1.04);
  const side = Math.random() < 0.5 ? -1 : 1;
  const x = side * (Math.random() < diff.corner ? rand(2.3, 3.35) : rand(0.2, 2.3));
  const r = Math.random();
  const y = r < 0.45 ? rand(0.22, 0.75) : r < 0.65 ? rand(0.9, 1.5) : rand(1.6, 2.22);
  const target = new THREE.Vector3(x, y, 0);
  if (Math.random() < diff.miss) {                                      // now and then they get it wrong
    if (Math.random() < 0.5) target.x = side * rand(GOAL.halfWidth - 0.02, GOAL.halfWidth + 0.7);
    else target.y = rand(GOAL.height, GOAL.height + 0.6);
  }
  const spin = new THREE.Vector3(rand(-12, 12), rand(-70, 70) * diff.spin, 0);
  return { target, time, spin, runUp: rand(diff.runUp[0], diff.runUp[1]) };
}
