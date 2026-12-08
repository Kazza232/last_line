// How the keeper holds his hands and where his body is, worked out from where the middle of his
// hands has been put, how fast they are moving and whether a ball is about to arrive.
//
// The five shapes it blends between:
//   ready      hands apart in front of the chest, palms to the ball, fingers relaxed
//   high catch hands together with the thumbs nearly touching (a "W"), fingers up and spread
//   low scoop  fingers pointing down, little fingers together, palms tipped up under the ball
//   wide dive  both hands' fingers point along the dive; the near hand leads, the far hand comes
//              over the top a little behind it; the body lies out along the same line
//   tip over   near the crossbar the hands flatten and tilt back to turn the ball over the top
//
// The midpoint of the two palms is ALWAYS exactly the centre it was given, and both palms stay on
// the glove plane, so save detection (which measures to the centre and to each palm) is untouched
// by how the hands are dressed.
//
// Angles: a hand's roll is about the camera's line of sight (+Z), counter-clockwise seen from
// behind the keeper, 0 = fingers up. Rest pose of a hand: palm faces -Z, fingers +Y.
import * as THREE from 'three';

const DEG = Math.PI / 180;
const sat = x => Math.min(1, Math.max(0, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const wrap = d => d - 360 * Math.round(d / 360);                 // degrees, to -180..180
const angLerp = (a, b, t) => a + wrap(b - a) * t;                 // the short way round
// piecewise-linear through [[x, y], ...]
function keyed(keys, x) {
  if (x <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) if (x <= keys[i][0]) return lerp(keys[i - 1][1], keys[i][1], (x - keys[i - 1][0]) / (keys[i][0] - keys[i - 1][0]));
  return keys[keys.length - 1][1];
}

const WAIST = 0.95;            // above this height the fingers point up, below it they point down
const ARM = [0.64, 0.69];      // distance from chest to the middle of the hands: arms a little bent .. at full stretch
const SHOULDER_HALF = 0.2;
// how far below the hands the chest sits, by hand height (negative: the chest is above the hands)
const CHEST_DROP = [[0.12, -0.08], [0.5, 0.06], [0.9, 0.28], [1.25, 0.45], [1.8, 0.56], [2.75, 0.62]];
// how far the trunk pitches forward (degrees), by hand height: flat out behind a ball on the turf,
// crouched when ready, arched back under a high one
const TRUNK_PITCH = [[0.12, 78], [0.6, 50], [1.25, 22], [2.0, 6], [2.75, -5]];

export function createPose({ gloveZ }) {
  const mk = () => ({ pos: new THREE.Vector3(0, 1.25, gloveZ), quat: new THREE.Quaternion(), shape: { splay: 0.3, curl: 0.9, thumb: 0.4 } });
  const out = {
    left: mk(), right: mk(),
    chest: new THREE.Vector3(0, 0.8, 0), bodyQuat: new THREE.Quaternion(),
    shoulderL: new THREE.Vector3(), shoulderR: new THREE.Vector3(),
  };
  // eased values
  const cur = { ox: 0.235, oy: 0, rollL: 12, rollR: -12, pitch: 14, yaw: 10, started: false };
  const chestWant = new THREE.Vector3(), quatWant = new THREE.Quaternion();
  const qz = new THREE.Quaternion(), qx = new THREE.Quaternion(), qy = new THREE.Quaternion();
  const Z = new THREE.Vector3(0, 0, 1), Xa = new THREE.Vector3(1, 0, 0), Ya = new THREE.Vector3(0, 1, 0), v = new THREE.Vector3();

  function orient(q, roll, pitch, yaw) {
    q.setFromAxisAngle(Z, roll * DEG).multiply(qx.setFromAxisAngle(Xa, -pitch * DEG)).multiply(qy.setFromAxisAngle(Ya, yaw * DEG));
  }

  /**
   * centre: midpoint of the hands (x, y); vel: its velocity { x, y } in m/s; closing: 0..1, rises as
   * a ball is about to arrive; ballSpeed: m/s if known (a hard shot is parried with flat, stiff hands,
   * a soft one is gathered into cupped ones).
   */
  function update(dt, centre, vel, closing, ballSpeed) {
    const X = centre.x, Y = centre.y, aX = Math.abs(X);
    const wide = smooth(0.5, 1.6, aX), side = Math.max(-1, Math.min(1, X / 0.4));
    const hi = smooth(1.55, 2.15, Y), lo = smooth(1.05, 0.6, Y), tip = smooth(2.3, 2.62, Y);
    const speed = Math.hypot(vel.x, vel.y), k = sat(closing);
    const hard = ballSpeed === undefined ? 0.5 : smooth(16, 24, ballSpeed);

    // --- which way the fingers point
    const alpha = lerp(lerp(12, 24, hi), 172, lo);                        // each hand turned outward: up .. out .. down
    const phi = Math.atan2(-X, Math.max(Y - WAIST, -0.4)) / DEG;           // the line of a dive
    const rollL = angLerp(alpha, phi + 7, wide), rollR = angLerp(-alpha, phi - 7, wide);
    const pitch = lerp(lerp(lerp(lerp(14, -6, hi), 30, lo), 6, wide), -30, tip) + 4 * k * (1 - lo);
    const yaw = lerp(lerp(lerp(10, 22, hi), 8, lo), 4, wide) + 6 * k;

    // --- where the palms sit about the centre (the right hand's offset; the left's is its opposite)
    const open = lerp(lerp(0.235, 0.165, hi), 0.115, lo), shut = lerp(0.14, 0.098, lo);
    let gap = lerp(lerp(open, shut, k), 0.086, wide);
    gap += 0.07 * lo * 4 * wide * (1 - wide);                             // room for the hands to turn over between scoop and low dive
    const psi = phi * wide * DEG;                                         // side by side when central, stacked across the line of a dive
    // the near hand leads a dive, more so while it is still travelling; right under the bar the far
    // (top) hand is the one that gets there
    const lead = side * wide * (0.045 + 0.05 * sat(speed / 7)) * (1 - 1.7 * tip);
    const ox = gap * Math.cos(psi) - Math.sin(phi * DEG) * lead, oy = gap * Math.sin(psi) + Math.cos(phi * DEG) * lead;

    // --- ease (hands turn over quickly but not instantly)
    const f = cur.started ? 1 - Math.exp(-dt / 0.055) : 1;
    cur.started = true;
    cur.ox += (ox - cur.ox) * f; cur.oy += (oy - cur.oy) * f;
    cur.rollL += wrap(rollL - cur.rollL) * f; cur.rollR += wrap(rollR - cur.rollR) * f;
    cur.pitch += (pitch - cur.pitch) * f; cur.yaw += (yaw - cur.yaw) * f;

    out.left.pos.set(X - cur.ox, Y - cur.oy, gloveZ);
    out.right.pos.set(X + cur.ox, Y + cur.oy, gloveZ);
    const near = sat(0.5 + side * 0.5);                                   // 1: the right hand is the near (leading) one
    orient(out.left.quat, cur.rollL, cur.pitch, -(cur.yaw + 10 * wide * near));
    orient(out.right.quat, cur.rollR, cur.pitch, cur.yaw + 10 * wide * (1 - near));

    // --- fingers
    for (const [hand, isNear] of [[out.left, 1 - near], [out.right, near]]) {
      const s = hand.shape;
      let splay = lerp(lerp(0.3, 0.8, hi), 0.3, lo), curl = lerp(lerp(0.9, 0.6, hi), 1.0, lo), thumb = lerp(lerp(0.4, 1.1, hi), 0.5, lo);
      // a ball is coming: open up; gather a soft one, stiffen for a hard one
      splay = lerp(splay, lerp(0.9, 0.45, lo), k);
      curl = lerp(curl, lerp(lerp(0.85, 0.3, hard), 1.15, lo), k);
      thumb = lerp(thumb, lerp(1.1, 0.6, lo), k);
      // stretching: the near hand is flat out, the far one follows a little softer
      splay = lerp(splay, lerp(0.7, 1, isNear), wide);
      curl = lerp(curl, lerp(0.55, 0.15, isNear), wide);
      thumb = lerp(thumb, 0.85, wide);
      // tipping over: flat blades
      curl = lerp(curl, 0.02, tip); splay = lerp(splay, 0.6, tip);
      s.splay = sat(splay + speed / 9); s.curl = curl; s.thumb = thumb;
    }

    // --- body: the chest sits an arm's length back from the hands, below them when they are up,
    // behind them when they are down, and trailing them along the line of a dive
    let vx = 0.62 * Math.tanh(X / 1.1), vy = keyed(CHEST_DROP, Y);
    const lean = Math.atan2(X, Math.max(0.25, Y - 0.9)) * smooth(0.25, 1.6, aX);     // radians, + to his right
    const arm = lerp(ARM[0], ARM[1], Math.max(wide, hi)), most = Math.sqrt(arm * arm - 0.25 * 0.25);
    // in a dive the arms carry on along the line of the body, so both reach equally
    vx = lerp(vx, Math.sin(lean) * most, wide * 0.85); vy = lerp(vy, Math.cos(lean) * most, wide * 0.85);
    const flat = Math.hypot(vx, vy);
    if (flat > most) { vx *= most / flat; vy *= most / flat; }
    const vz = Math.sqrt(Math.max(arm * arm - vx * vx - vy * vy, 0.25 * 0.25));
    const pitchBody = keyed(TRUNK_PITCH, Y) * (1 - 0.75 * wide) * DEG;
    chestWant.set(X - vx, Math.max(Y - vy, 0.14 + SHOULDER_HALF * Math.abs(Math.sin(lean))), gloveZ + vz);
    // the shoulder behind the leading hand goes with it, so neither arm has to fold
    const turn = lean - Math.asin(Math.max(-0.6, Math.min(0.6, lead / SHOULDER_HALF))) * wide;
    quatWant.setFromAxisAngle(Z, -turn).multiply(qx.setFromAxisAngle(Xa, -pitchBody));
    const fb = out.bodyStarted ? 1 - Math.exp(-dt / 0.07) : 1;
    out.bodyStarted = true;
    out.chest.lerp(chestWant, fb);
    out.bodyQuat.slerp(quatWant, fb);
    v.set(SHOULDER_HALF, 0, 0).applyQuaternion(out.bodyQuat);
    out.shoulderL.copy(out.chest).sub(v); out.shoulderR.copy(out.chest).add(v);
    return out;
  }

  return { update };
}
