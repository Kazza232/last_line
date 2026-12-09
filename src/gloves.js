// The goalkeeper's own gloves and arms, seen from behind him.
//
// Each arm is ONE skinned mesh (glove + wristband + sleeve to the shoulder) sharing one material
// and one procedurally painted texture atlas, so both arms cost two draw calls (plus shadow
// passes). His body (keeperbody.js) is a third mesh that lives in the same group.
//
// Hand-local space (what the game orients): palm faces -Z, fingers point +Y, the origin is the
// centre of the palm. The left hand is modelled with the thumb at +X; the right hand is the
// exact mirror image (geometry and skeleton are reflected in X).
//
// The game sets left/right position and quaternion, says where the body is (setBody) and how the
// hands are shaped (setShape), then calls update(dt), then renders. update() solves each arm from
// its shoulder to its wrist with a real elbow; arms have fixed human lengths, so if the hands are
// out of reach it is the body that moves.

import { KEEPER, PITCH } from './world.js';
import { DEG, clamp01, lerp, smooth, noise, circ, wave, put, layoutBands, makeAtlasMaterial, AX, AY, AZ, profile, ring, roundCap, makeBuilder } from './modelkit.js';
import { createBody } from './keeperbody.js';


// ---------------------------------------------------------------------------------------------
// Anatomy (metres, left hand). A gloved hand is 0.21 long and 0.13 wide.
// ---------------------------------------------------------------------------------------------

// x/y: knuckle position; len/w: finger length and width; splay: degrees about Z [relaxed, splayed];
// curl: how much this finger curls when relaxed; rate: easing speed (each finger lags a little).
const FINGERS = [
  { x: 0.0455, y: 0.046, len: 0.094, w: 0.0295, splay: [-1, -15], curl: 0.85, rate: 17 },   // index
  { x: 0.0150, y: 0.050, len: 0.103, w: 0.0300, splay: [0, -4.5], curl: 0.95, rate: 19 },   // middle
  { x: -0.0150, y: 0.046, len: 0.096, w: 0.0290, splay: [1, 7], curl: 1.05, rate: 16 },     // ring
  { x: -0.0445, y: 0.036, len: 0.080, w: 0.0270, splay: [2.5, 20], curl: 1.2, rate: 14 },   // little
];
const FINGER_Z = 0.001;
const SEG = [0.44, 0.30];                 // proximal and middle phalanx as fractions of finger length

// Finger joint angles in degrees about X (negative curls toward the palm): [relaxed, splayed].
const CURL = { mcp: [-13, 7], pip: [-24, -3], dip: [-15, -2] };

const THUMB = {
  pos: [0.036, -0.034, -0.004],           // base joint, inside the heel of the palm
  rest: [-40, -14, 32],                   // degrees: lean toward +X, lean toward the palm, roll
  j1: 0.044, j2: 0.080, len: 0.114, w: 0.034,
  abduct: [13, -15],                      // degrees about local Z [relaxed, splayed]
  flex: [[-4, 3], [-20, -2], [-22, -3]],
  rate: 15,
};

// Palm body cross-sections: [y, half width, back depth, palm depth].
const PALM = [
  [-0.068, 0.0340, 0.0240, 0.0220],
  [-0.050, 0.0410, 0.0262, 0.0232],
  [-0.030, 0.0525, 0.0282, 0.0240],
  [-0.005, 0.0605, 0.0290, 0.0240],
  [0.020, 0.0642, 0.0280, 0.0230],
  [0.040, 0.0650, 0.0240, 0.0210],
  [0.053, 0.0635, 0.0185, 0.0175],
];
const PALM_N = 3.0;                       // superellipse exponent: 2 = ellipse, higher = boxier
const PALM_TILT = 7 * DEG;                // the knuckle line slopes down toward the little finger

// Elastic wristband: [y, half width, half depth].
const CUFF = [
  [-0.042, 0.0405, 0.0262],
  [-0.060, 0.0378, 0.0265],
  [-0.085, 0.0384, 0.0282],
  [-0.115, 0.0402, 0.0302],
  [-0.139, 0.0422, 0.0318],
];
const STRAP = { y0: -0.079, y1: -0.121, proud: 0.0030 };

// The arm, at life size: wrist to elbow 0.27, elbow to shoulder 0.30. Bones sit at these distances
// from the wrist (closer together round the elbow); the sleeve is lofted through them.
const WRIST_Y = -0.060;
const FOREARM = 0.27;
const ARM_R = [0, 0.03, 0.06, 0.09, 0.125, 0.16, 0.20, 0.235, 0.255, FOREARM, 0.285, 0.305, 0.34, 0.39, 0.44, 0.49, 0.53, 0.57];
const ELBOW = ARM_R.indexOf(FOREARM);
const ARM_LEN = ARM_R[ARM_R.length - 1];
const ARM_SHAPE = [                       // loose sleeve: [distance from the wrist, half width, half depth]
  [0.020, 0.0330, 0.0240],
  [0.080, 0.0372, 0.0280],
  [0.140, 0.0450, 0.0385],
  [0.200, 0.0500, 0.0460],                // forearm
  [0.250, 0.0475, 0.0450],
  [0.275, 0.0490, 0.0480],                // elbow
  [0.330, 0.0515, 0.0510],
  [0.420, 0.0580, 0.0570],                // upper arm
  [0.500, 0.0625, 0.0600],
  [0.570, 0.0650, 0.0630],                // shoulder
];
const ELBOW_ROUND = 0.032;                // the elbow turns over this much arm either side of the joint
const ELBOW_POLE = [0.45, -1, 0.5];     // where elbows like to go, in body space: out, down toward the hips, back
const GHOST = 0.3;                        // how solid the body stays when it is in the way of the view
const MAX_REACH = 0.994;                  // shoulder to wrist never exceeds this much of the arm's length


// Skeleton layout (indices into the bone list).
const BONE = {
  hand: 0,
  finger: (f, j) => 1 + f * 3 + j,
  thumb: j => 13 + j,
  arm: i => 16 + i,
};

// ---------------------------------------------------------------------------------------------
// Texture atlas: horizontal bands, each tiling in U. Colour in one texture; bump height (R) and
// roughness (G) in another.
// ---------------------------------------------------------------------------------------------

const TEX_W = 1024, TEX_H = 2048;
const COL = {
  white: [0.93, 0.94, 0.95],
  latex: [0.92, 0.92, 0.90],
  ridge: [0.74, 0.76, 0.79],
  black: [0.085, 0.09, 0.105],
  volt: [0.80, 0.96, 0.16],
  sleeve: [0.17, 0.20, 0.25],
};

// The invented club mark: two stacked chevrons. x, y roughly within -1..1; returns 1 inside.
function chevronMark(x, y) {
  const ax = Math.abs(x);
  if (ax > 1) return 0;
  const yy = y + ax * 0.75;
  return (yy > 0.15 && yy < 0.55) || (yy > -0.55 && yy < -0.15) ? 1 : 0;
}

// Stretch mesh used for finger gussets: black, very matte, visibly woven.
function paintMesh(u, v, o, cells) {
  const weave = wave(u * cells) * wave(v * cells * 0.25);
  put(o, COL.black, 0.75 + 0.6 * weave, 0.96, 0.22 + 0.2 * weave);
}

// Fingers and thumb. u runs around the finger: 0..0.5 is the back, 0.5..1 the latex palm side,
// with a mesh gusset down each side. v runs along the finger.
function paintFinger(u, v, o) {
  const side = Math.min(circ(u, 0), circ(u, 0.5));
  if (side < 0.05) return paintMesh(u, v, o, 110);
  const back = u < 0.5, grain = noise(u * 128, v * 40, 128);
  const shade = (0.93 + 0.07 * grain) * (0.82 + 0.18 * smooth(0.05, 0.1, side));
  if (back) put(o, COL.white, shade, 0.74, 0.6 + 0.06 * grain);
  else put(o, COL.latex, shade, 0.9, 0.6 + 0.06 * grain - 0.05 * wave(u * 24) * wave(v * 9));
  if (side > 0.058 && side < 0.066 && (v * 34) % 1 < 0.6) put(o, COL.black, 3.2, 0.8, 0.75);  // stitching
}

// Palm body. Same wrap as the fingers; v runs from the wrist to the knuckles.
function paintBody(u, v, o) {
  const side = Math.min(circ(u, 0), circ(u, 0.5));
  if (side < 0.028) return paintMesh(u, v, o, 220);
  const grain = noise(u * 256, v * 96, 256);
  const shade = (0.94 + 0.06 * grain) * (0.85 + 0.15 * smooth(0.028, 0.07, side));
  if (u < 0.5) {
    // backhand: white latex with shallow embossed flex grooves fanning toward the knuckles
    const x = (u - 0.25) * 4, groove = smooth(0.42, 0.5, Math.abs(((v * 7 + x * x * 0.9) % 1) - 0.5));
    put(o, COL.white, shade * (1 - 0.1 * groove), 0.74, 0.62 + 0.05 * grain - 0.3 * groove);
    return;
  }
  // palm: matte contact latex, dimpled, with the mark printed across the middle
  const x = (u - 0.75) * 4.6, dimple = wave(u * 64) * wave(v * 20);
  put(o, COL.latex, shade, 0.92, 0.6 + 0.05 * grain - 0.05 * dimple);
  if (chevronMark(x * 1.5, (v - 0.5) * 4.2)) put(o, COL.volt, 0.92, 0.8, 0.66);
  if (v < 0.16) put(o, COL.black, 1.1, 0.85, 0.5);
}

// Moulded rubber punch pads (planar mapping): black, ribbed, a little sheen.
function paintRubber(u, v, o) {
  const rib = smooth(0.2, 0.8, wave(v * 4));
  put(o, COL.black, 0.8 + 0.5 * rib, 0.46 - 0.14 * rib, 0.35 + 0.5 * rib);
}

// Finger pads (planar): the same moulding in pale grey, so the fingers stay clean and white.
function paintRidge(u, v, o) {
  const rib = smooth(0.2, 0.8, wave(v * 3));
  put(o, COL.ridge, 0.8 + 0.3 * rib, 0.5 - 0.12 * rib, 0.35 + 0.5 * rib);
}

// Raised backhand panel (planar): white, chevron-embossed, the mark in the accent colour.
function paintPanel(u, v, o) {
  const x = (u - 0.5) * 2, y = (v - 0.5) * 2;
  const groove = smooth(0.38, 0.5, Math.abs(((y * 1.6 + Math.abs(x) * 1.3) * 1.5 % 1 + 1) % 1 - 0.5));
  const grain = noise(u * 128, v * 32, 128);
  put(o, COL.white, (0.95 + 0.05 * grain) * (1 - 0.14 * groove), 0.62, 0.7 - 0.45 * groove);
  if (Math.abs(x) < 0.3 && Math.abs(y) < 0.62) put(o, COL.black, 1, 0.5, 0.8);
  if (chevronMark(x / 0.2, y / 0.42)) put(o, COL.volt, 1, 0.5, 0.95);
}

// Strap fastening tab (planar): accent colour with the mark in black.
function paintTab(u, v, o) {
  const x = (u - 0.5) * 2, y = (v - 0.5) * 2;
  put(o, COL.volt, 0.96, 0.5, 0.7);
  if (chevronMark(x / 0.5, y / 0.6)) put(o, COL.black, 1, 0.45, 0.85);
}

// Elastic wristband: black knit with ribs running around the wrist and two thin accent hoops.
function paintCuff(u, v, o) {
  const rib = wave(v * 20), knit = wave(u * 180);
  put(o, COL.black, 1.15 * (0.7 + 0.45 * rib) * (0.92 + 0.08 * knit), 0.93, 0.3 + 0.35 * rib + 0.05 * knit);
  if (Math.abs(v - 0.9) < 0.012 || Math.abs(v - 0.85) < 0.012) put(o, COL.volt, 0.9, 0.8, 0.6);
}

// Latex wrist strap: white with black bound edges.
function paintStrap(u, v, o) {
  const grain = noise(u * 256, v * 24, 256), edge = Math.min(v, 1 - v);
  put(o, COL.white, 0.93 + 0.07 * grain, 0.7, 0.62 + 0.05 * grain);
  if (edge < 0.11) put(o, COL.black, 1.2, 0.8, 0.5);
}

// Jersey sleeve. Everything fine runs ALONG the arm (constant in v) so it survives the arm being
// stretched; only soft folds vary along the length. A piping stripe runs down the outside.
function paintSleeve(u, v, o) {
  const rib = wave(u * 150), fold = noise(u * 5, v * 34, 5), blotch = noise(u * 12, v * 9, 12);
  put(o, COL.sleeve, (0.84 + 0.16 * rib) * (0.8 + 0.3 * fold) * (0.94 + 0.12 * blotch), 0.9, 0.35 + 0.4 * fold + 0.07 * rib);
  const stripe = circ(u, 0.42);
  if (stripe < 0.016) put(o, COL.volt, 0.85 + 0.15 * fold, 0.7, 0.5 + 0.4 * fold);
  else if (stripe < 0.021) put(o, COL.black, 1, 0.8, 0.4);
}

const BANDS = layoutBands([['finger', 192, paintFinger], ['body', 512, paintBody], ['rubber', 128, paintRubber], ['ridge', 128, paintRidge], ['panel', 256, paintPanel],
  ['tab', 128, paintTab], ['cuff', 128, paintCuff], ['strap', 128, paintStrap], ['sleeve', 448, paintSleeve]], TEX_H);

const makeMaterial = (THREE, renderer) => makeAtlasMaterial(THREE, renderer, BANDS, TEX_W, TEX_H);

// ---------------------------------------------------------------------------------------------
// The parts of one (left) arm.
// ---------------------------------------------------------------------------------------------

// Bone weights for a point on a three-bone digit, blending over a short span at each joint.
function digitWeights(y, j1, j2, bones) {
  const blend = 0.008, a = smooth(j1 - blend, j1 + blend, y), b = smooth(j2 - blend, j2 + blend, y);
  return [[bones[0], 1 - a], [bones[1], a * (1 - b)], [bones[2], a * b]].filter(w => w[1] > 1e-4);
}

// Bone weights for a point at height y (hand space) on the wristband or sleeve.
function armWeights(y) {
  const r = WRIST_Y - y;
  let i = 0;
  while (i < ARM_R.length - 2 && r > ARM_R[i + 1]) i++;
  const t = clamp01((r - ARM_R[i]) / (ARM_R[i + 1] - ARM_R[i]));
  return [[BONE.arm(i), 1 - t], [BONE.arm(i + 1), t]].filter(w => w[1] > 1e-4);
}

// Height of the padded backhand surface above the palm plane at (x, y).
function backhandZ(x, y) {
  const [, rx, rzb] = profile(PALM, y);
  return rzb * Math.max(0, 1 - Math.abs(x / rx) ** PALM_N) ** (1 / PALM_N);
}

function buildPalm(B) {
  const rings = [], y0 = PALM[0][0], y1 = PALM[PALM.length - 1][0];
  for (let i = 0; i <= 20; i++) {
    const y = lerp(y0, y1, i / 20), [, rx, rzb, rzp] = profile(PALM, y);
    const toArm = smooth(-0.036, -0.066, y);            // the heel of the glove follows the forearm
    const w = [[BONE.hand, 1 - toArm], [BONE.arm(0), toArm]].filter(k => k[1] > 1e-4);
    rings.push(ring(y, rx, rzb, rzp, PALM_N, w, 0.9 * i / 20, PALM_TILT * smooth(-0.03, 0.05, y)));
  }
  roundCap(rings, [-Math.sin(PALM_TILT), Math.cos(PALM_TILT), 0], 0.011, 4);
  B.loft(rings, { segs: 40, band: BANDS.body });
}

function buildBackhand(B) {
  // one punch pad over each knuckle
  FINGERS.forEach(f => {
    const y = f.y - 0.0125;
    B.pad({ x: f.x, y, z: backhandZ(f.x, y) - 0.0005, w: f.w * 0.86, h: 0.024, t: 0.0052, n: 3.4, edge: 0.003,
      bone: BONE.hand, band: BANDS.rubber });
  });
  // the main raised panel carrying the mark
  B.pad({ x: -0.002, y: -0.0105, z: backhandZ(0.03, -0.0105) - 0.001, w: 0.084, h: 0.05, t: 0.0042, n: 4.5, edge: 0.003,
    sink: 0.01, bone: BONE.hand, band: BANDS.panel });
}

// One finger, modelled along +Y from its knuckle and baked into hand space by `matrix`.
function buildFinger(B, f, index, matrix) {
  const bones = [0, 1, 2].map(j => BONE.finger(index, j));
  const j1 = f.len * SEG[0], j2 = f.len * (SEG[0] + SEG[1]), capLen = f.w * 0.5, yEnd = f.len - capLen;
  const y0 = -0.014, count = Math.round((yEnd - y0) / 0.0045), rings = [];
  for (let i = 0; i <= count; i++) {
    const y = lerp(y0, yEnd, i / count), t = y / f.len;
    // gentle taper, and a slight swell over each joint
    const fat = (1 - 0.09 * smooth(0.2, 1, t)) * (1 + 0.035 * (Math.exp(-(((y - j1) / 0.007) ** 2)) + Math.exp(-(((y - j2) / 0.007) ** 2))));
    rings.push(ring(y, f.w * 0.5 * fat, f.w * 0.43 * fat, f.w * 0.40 * fat, 2.7, digitWeights(y, j1, j2, bones), clamp01(t)));
  }
  roundCap(rings, AY, capLen);
  B.loft(rings, { segs: 20, band: BANDS.finger, matrix });

  // a punch pad on the back of each phalanx
  [[0.004, j1], [j1, j2], [j2, f.len - capLen * 0.45]].forEach(([a, b], j) => {
    const taper = 1 - 0.09 * smooth(0.2, 1, (a + b) / 2 / f.len);
    B.pad({ x: 0, y: (a + b) / 2, z: f.w * 0.43 * taper - 0.0012, w: f.w * 0.64 * taper, h: b - a - 0.0055, t: 0.0042,
      n: 3.6, bone: bones[j], band: BANDS.ridge, matrix });
  });
}

function buildThumb(B, matrix) {
  const T = THUMB, bones = [0, 1, 2].map(BONE.thumb), capLen = T.w * 0.5, yEnd = T.len - capLen;
  const shape = [
    [-0.014, 0.0235, 0.0210, 0.0210],
    [0.010, 0.0245, 0.0218, 0.0214],
    [0.036, 0.0210, 0.0186, 0.0180],
    [0.060, 0.0184, 0.0160, 0.0155],
    [0.085, 0.0176, 0.0152, 0.0146],
    [yEnd, 0.0170, 0.0146, 0.0140],
  ];
  const rings = [];
  for (let i = 0; i <= 24; i++) {
    const y = lerp(shape[0][0], yEnd, i / 24), [, rx, rzb, rzp] = profile(shape, y);
    rings.push(ring(y, rx, rzb, rzp, 2.6, digitWeights(y, T.j1, T.j2, bones), clamp01(y / T.len)));
  }
  roundCap(rings, AY, capLen);
  B.loft(rings, { segs: 20, band: BANDS.finger, matrix });

  [[T.j1 + 0.002, T.j2], [T.j2, T.len - capLen * 0.45]].forEach(([a, b], j) => {
    const y = (a + b) / 2, [, , rzb] = profile(shape, y);
    B.pad({ x: 0, y, z: rzb - 0.0012, w: 0.021, h: b - a - 0.0055, t: 0.0042, n: 3.6, bone: bones[j + 1], band: BANDS.ridge, matrix });
  });
}

function buildWristband(B) {
  // elastic bandage, ending in a rolled lip the sleeve disappears into
  const y0 = CUFF[0][0], y1 = CUFF[CUFF.length - 1][0], rings = [];
  for (let i = 0; i <= 16; i++) {
    const y = lerp(y0, y1, i / 16), [, rx, rz] = profile(CUFF, y);
    rings.push(ring(y, rx, rz, rz, 2.3, armWeights(y), 0.92 * i / 16));
  }
  const [, ex, ez] = CUFF[CUFF.length - 1];
  [[-0.0022, -0.0012], [-0.0026, -0.0042], [0.002, -0.0068], [0.012, -0.0072]].forEach(([dy, dr], k) => {
    rings.push(ring(y1 + dy, ex + dr, ez + dr, ez + dr, 2.3, armWeights(y1 + dy), 0.94 + 0.02 * k));
  });
  B.loft(rings, { segs: 32, band: BANDS.cuff, uRepeat: 2 });

  // the latex strap wrapped over it
  const strap = [], steps = 8, edge = 0.004;
  for (let i = 0; i <= steps; i++) {
    const y = lerp(STRAP.y0, STRAP.y1, i / steps), [, rx, rz] = profile(CUFF, y);
    const lift = STRAP.proud * Math.min(1, Math.sin(Math.min(1, Math.min(y - STRAP.y1, STRAP.y0 - y) / edge) * Math.PI / 2) + 0.05) - 0.0006;
    strap.push(ring(y, rx + lift, rz + lift, rz + lift, 2.3, armWeights(y), i / steps));
  }
  B.loft(strap, { segs: 32, band: BANDS.strap });

  // fastening tab on the back of the wrist
  const y = (STRAP.y0 + STRAP.y1) / 2, [, , rz] = profile(CUFF, y);
  B.pad({ x: 0.006, y, z: rz + STRAP.proud - 0.001, w: 0.038, h: 0.03, t: 0.0034, n: 4.5, sink: 0.007, bone: armWeights(y), band: BANDS.tab });
}

function buildSleeve(B) {
  const rings = [];
  const add = r => {
    const [, rx, rz] = profile(ARM_SHAPE, r), y = WRIST_Y - r;
    rings.push(ring(y, rx, rz, rz, 2.15, armWeights(y), r / (ARM_LEN + 0.06)));
  };
  add(0.02);
  for (let i = 1; i < ARM_R.length; i++) {
    add((ARM_R[i - 1] + ARM_R[i]) / 2);
    add(ARM_R[i]);
  }
  roundCap(rings, [0, -1, 0], 0.06, 5);     // the point of the shoulder, tucked into the jersey
  B.loft(rings, { segs: 24, band: BANDS.sleeve });
}


function buildArmGeometry(THREE) {
  const B = makeBuilder(THREE), m = new THREE.Matrix4();
  buildPalm(B);
  buildBackhand(B);
  FINGERS.forEach((f, i) => buildFinger(B, f, i, m.makeTranslation(f.x, f.y, FINGER_Z)));
  buildThumb(B, m.compose(new THREE.Vector3(...THUMB.pos), thumbRest(THREE), new THREE.Vector3(1, 1, 1)));
  buildWristband(B);
  buildSleeve(B);
  return B.geometry();
}

// Reflect a geometry in X (for the right arm): flip positions, normals and triangle winding.
function mirrorGeometry(source) {
  const g = source.clone(), pos = g.attributes.position, nor = g.attributes.normal, idx = g.index;
  for (let i = 0; i < pos.count; i++) { pos.setX(i, -pos.getX(i)); nor.setX(i, -nor.getX(i)); }
  for (let i = 0; i < idx.count; i += 3) {
    const b = idx.getX(i + 1);
    idx.setX(i + 1, idx.getX(i + 2));
    idx.setX(i + 2, b);
  }
  return g;
}

// ---------------------------------------------------------------------------------------------
// Skeleton and animation.
// ---------------------------------------------------------------------------------------------

function thumbRest(THREE) {
  const q = (axis, deg) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...axis), deg * DEG);
  return q(AZ, THUMB.rest[0]).multiply(q(AX, THUMB.rest[1])).multiply(q(AY, THUMB.rest[2]));
}

// Copy a rotation authored for the left hand onto a bone, reflecting it for the right hand.
function setRotation(bone, q, mirror) {
  if (mirror < 0) bone.quaternion.set(q.x, -q.y, -q.z, q.w);
  else bone.quaternion.copy(q);
}

// mirror: +1 for the left arm, -1 for the right.
function makeArm(THREE, geometry, material, mirror) {
  const hand = new THREE.Object3D(), palm = new THREE.Bone();
  hand.add(palm);
  const chain = (parent, offsets) => offsets.map(o => {
    const b = new THREE.Bone();
    b.position.set(o[0] * mirror, o[1], o[2]);
    parent.add(b);
    parent = b;
    return b;
  });
  const fingers = FINGERS.map(f => chain(palm, [[f.x, f.y, FINGER_Z], [0, f.len * SEG[0], 0], [0, f.len * SEG[1], 0]]));
  const thumb = chain(palm, [THUMB.pos, [0, THUMB.j1, 0], [0, THUMB.j2 - THUMB.j1, 0]]);
  setRotation(thumb[0], thumbRest(THREE), mirror);
  const armBones = ARM_R.map(r => {
    const b = new THREE.Bone();
    b.position.set(0, WRIST_Y - r, 0);
    return b;
  });

  const mesh = new THREE.SkinnedMesh(geometry, material);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.frustumCulled = false;             // the bones roam far from the bind pose
  return {
    mirror, hand, palm, fingers, thumb, armBones, mesh,
    bones: [palm, ...fingers.flat(), ...thumb, ...armBones],
    shoulder: new THREE.Vector3(), pole: new THREE.Vector3(-mirror, -1, 0.4), wrist: new THREE.Vector3(), elbow: new THREE.Vector3(),
    len: new Float32Array(ARM_R.length), scale: new Float32Array(ARM_R.length),   // per bone: distance along the arm, size
    want: { splay: 0.3, curl: 0.7, thumb: 0.3 },                                   // the shape asked for
    splay: FINGERS.map(() => 0.3), curl: FINGERS.map(() => 0.7), thumbOut: 0.3, thumbCurl: 0.7,   // eased per digit
    hit: 0, hitVel: 0,                                                             // impact spring
  };
}

function makeAnimator(THREE, armScale) {
  const X = new THREE.Vector3(1, 0, 0), Z = new THREE.Vector3(0, 0, 1);
  const qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), rest = thumbRest(THREE);
  const v = () => new THREE.Vector3();
  const hy = v(), hz = v(), d = v(), f = v(), g = v(), perp = v(), tan = v();
  const yPrev = v(), yNow = v(), xAxis = v(), zAxis = v();
  const basis = new THREE.Matrix4(), qFrame = new THREE.Quaternion(), qStep = new THREE.Quaternion();
  const N = ARM_R.length;

  const flex = (bone, deg, mirror) => setRotation(bone, qa.setFromAxisAngle(X, deg * DEG), mirror);

  // Ease each digit toward the shape asked for and run the impact spring (settles in ~0.3 s).
  function advance(arm, dt) {
    const w = arm.want;
    FINGERS.forEach((fd, i) => {
      const k = 1 - Math.exp(-fd.rate * dt);
      arm.splay[i] += (w.splay - arm.splay[i]) * k;
      arm.curl[i] += (w.curl - arm.curl[i]) * k;
    });
    const k = 1 - Math.exp(-THUMB.rate * dt);
    arm.thumbOut += (w.thumb - arm.thumbOut) * k;
    arm.thumbCurl += (w.curl - arm.thumbCurl) * k;
    const stiffness = 1300, damping = 30;
    for (let left = Math.min(dt, 0.1); left > 1e-6; left -= 1 / 240) {
      const h = Math.min(left, 1 / 240);
      arm.hitVel += (-stiffness * arm.hit - damping * arm.hitVel) * h;
      arm.hit += arm.hitVel * h;
    }
  }

  function poseHand(arm) {
    const m = arm.mirror, hit = arm.hit;
    FINGERS.forEach((fd, i) => {
      const s = arm.splay[i], c = arm.curl[i], [b0, b1, b2] = arm.fingers[i];
      qa.setFromAxisAngle(Z, lerp(fd.splay[0], fd.splay[1], s) * (1 + 0.6 * hit) * DEG);
      qb.setFromAxisAngle(X, (lerp(CURL.mcp[1], CURL.mcp[0] * fd.curl, c) + 20 * hit) * DEG);
      setRotation(b0, qa.multiply(qb), m);
      flex(b1, lerp(CURL.pip[1], CURL.pip[0] * fd.curl, c) + 12 * hit, m);
      flex(b2, lerp(CURL.dip[1], CURL.dip[0] * fd.curl, c) + 9 * hit, m);
    });
    const s = arm.thumbOut, c = arm.thumbCurl, T = THUMB;
    qa.copy(rest).multiply(qb.setFromAxisAngle(Z, (lerp(T.abduct[0], T.abduct[1], s) - 8 * hit) * DEG));
    qa.multiply(qb.setFromAxisAngle(X, (lerp(T.flex[0][1], T.flex[0][0], c) + 8 * hit) * DEG));
    setRotation(arm.thumb[0], qa, m);
    flex(arm.thumb[1], lerp(T.flex[1][1], T.flex[1][0], c) + 10 * hit, m);
    flex(arm.thumb[2], lerp(T.flex[2][1], T.flex[2][0], c) + 8 * hit, m);
    // the ball squashes the padding flat, snaps the hand back at the wrist and shoves it toward
    // the keeper; the forearm follows (see findWrist), so the elbow gives too
    arm.palm.scale.set(1 + 0.09 * hit, 1 + 0.06 * hit, 1 - 0.26 * hit);
    arm.palm.position.z = 0.085 * hit;
    arm.palm.rotation.x = 0.42 * hit;
  }

  // How far along the arm each bone sits (from the wrist) and how big it is: the glove's own scale
  // at the wrist, easing to the body's scale up the forearm. Returns the arm's full length.
  function measure(arm) {
    const hs = arm.hand.scale.y;
    arm.scale[0] = hs;
    arm.len[0] = 0;
    for (let i = 1; i < N; i++) {
      arm.scale[i] = lerp(hs, armScale, smooth(0.05, 0.2, ARM_R[i]));
      arm.len[i] = arm.len[i - 1] + (ARM_R[i] - ARM_R[i - 1]) * (arm.scale[i] + arm.scale[i - 1]) / 2;
    }
    return arm.len[N - 1];
  }

  // The wrist joint in the gloves' group space. It rides on the palm, which recoils on impact.
  function findWrist(arm) {
    arm.hand.updateMatrix();
    return arm.wrist.set(0, WRIST_Y, 0).applyQuaternion(arm.palm.quaternion).add(arm.palm.position).applyMatrix4(arm.hand.matrix);
  }

  // Two-bone IK from arm.shoulder to arm.wrist with the elbow pushed toward arm.pole, then the arm
  // bones are laid along forearm and upper arm at their true distances, rounding the elbow a
  // little. Nothing stretches unless the shoulder is out of reach (the caller keeps it in reach).
  function solveArm(arm) {
    const hand = arm.hand, wrist = arm.wrist, total = arm.len[N - 1];
    hy.set(0, 1, 0).applyQuaternion(hand.quaternion);
    hz.set(0, 0, 1).applyQuaternion(hand.quaternion);
    d.subVectors(arm.shoulder, wrist);
    let dist = d.length();
    if (dist < 1e-4) { d.set(0, -1, 0); dist = 1e-4; }
    d.divideScalar(dist);
    const stretch = Math.max(1, dist / (total * 0.9995));
    const fore = arm.len[ELBOW] * stretch, upper = total * stretch - fore;
    const reach = Math.max(dist, Math.abs(upper - fore) + 0.02);
    const along = (fore * fore + reach * reach - upper * upper) / (2 * reach);
    const out = Math.sqrt(Math.max(0, fore * fore - along * along));
    perp.copy(arm.pole).addScaledVector(d, -arm.pole.dot(d));
    if (perp.lengthSq() < 1e-8) perp.copy(hz).addScaledVector(d, -hz.dot(d));
    perp.normalize();
    arm.elbow.copy(wrist).addScaledVector(d, along).addScaledVector(perp, out);
    f.subVectors(arm.elbow, wrist).normalize();
    g.subVectors(arm.shoulder, arm.elbow).normalize();
    const round = Math.min(ELBOW_ROUND * armScale, fore * 0.4);

    arm.armBones.forEach((bone, i) => {
      const L = arm.len[i] * stretch;
      if (L <= fore - round) { bone.position.copy(wrist).addScaledVector(f, L); tan.copy(f); }
      else if (L >= fore + round) { bone.position.copy(arm.elbow).addScaledVector(g, L - fore); tan.copy(g); }
      else {
        const t = (L - fore + round) / (2 * round), s = 1 - t;
        bone.position.copy(arm.elbow).addScaledVector(f, -round * s * s).addScaledVector(g, round * t * t);
        tan.copy(f).lerp(g, t).normalize();
      }
      yNow.copy(tan).negate();                    // bone +Y points back toward the hand
      if (i === 0) {
        zAxis.copy(hz).addScaledVector(yNow, -hz.dot(yNow));
        if (zAxis.lengthSq() < 0.02) zAxis.copy(hy).negate().addScaledVector(yNow, hy.dot(yNow));
        zAxis.normalize();
        xAxis.crossVectors(yNow, zAxis);
        qFrame.setFromRotationMatrix(basis.makeBasis(xAxis, yNow, zAxis));
      } else {
        qFrame.premultiply(qStep.setFromUnitVectors(yPrev, yNow));   // carry the frame along without twisting
      }
      yPrev.copy(yNow);
      // the wristband eases from the forearm's line toward the hand's, so the wrist bends over a
      // few centimetres instead of creasing
      const soften = 0.45 * (1 - smooth(0, 0.075, ARM_R[i]));
      if (soften > 0.001) bone.quaternion.copy(qFrame).slerp(hand.quaternion, soften);
      else bone.quaternion.copy(qFrame);
      bone.scale.set(arm.scale[i], arm.scale[i] * stretch, arm.scale[i]);
    });
  }

  return { advance, poseHand, measure, findWrist, solveArm };
}

// A burst of spray off the wet latex when the ball hits: a few dozen additive specks that fly
// out across the palm and fall. One draw call, nothing while idle.
function makeSpray(THREE) {
  const N = 48, pos = new Float32Array(N * 3), col = new Float32Array(N * 3), vel = new Float32Array(N * 3), life = new Float32Array(N), span = new Float32Array(N);
  const dot = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    const a = clamp01(1 - Math.hypot(x - 7.5, y - 7.5) / 7.5);
    dot.set([255, 255, 255, Math.round(255 * a * a)], (y * 16 + x) * 4);
  }
  const map = new THREE.DataTexture(dot, 16, 16, THREE.RGBAFormat);
  map.magFilter = map.minFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const points = new THREE.Points(geometry, new THREE.PointsMaterial({
    size: 0.07, map, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
  }));
  points.frustumCulled = false;
  points.visible = false;
  points.renderOrder = 30;
  let next = 0, alive = 0;
  const v = new THREE.Vector3(), ax = new THREE.Vector3(), ay = new THREE.Vector3(), az = new THREE.Vector3();

  // origin: palm centre; quat: the hand's orientation (palm faces its -Z); all in the group's space
  function burst(origin, quat, strength) {
    ax.set(1, 0, 0).applyQuaternion(quat); ay.set(0, 1, 0).applyQuaternion(quat); az.set(0, 0, 1).applyQuaternion(quat);
    const count = Math.round(10 + 18 * strength);
    for (let k = 0; k < count; k++) {
      const i = next; next = (next + 1) % N;
      const a = Math.random() * Math.PI * 2, r = 0.02 + 0.05 * Math.random(), speed = (1.2 + 2.8 * Math.random()) * (0.5 + 0.5 * strength);
      v.copy(ax).multiplyScalar(Math.cos(a)).addScaledVector(ay, Math.sin(a));
      pos.set([origin.x + v.x * r - az.x * 0.03, origin.y + v.y * r - az.y * 0.03, origin.z + v.z * r - az.z * 0.03], i * 3);
      v.multiplyScalar(speed).addScaledVector(az, -0.6 + 1.6 * Math.random());      // out across the palm, a little back at the keeper
      vel.set([v.x, v.y + 0.6, v.z], i * 3);
      life[i] = span[i] = 0.16 + 0.2 * Math.random();
    }
    alive = Math.max(alive, 0.4);
    points.visible = true;
  }

  function update(dt) {
    if (!points.visible) return;
    alive -= dt;
    for (let i = 0; i < N; i++) {
      if (life[i] <= 0) { col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = 0; continue; }
      life[i] -= dt;
      const drag = Math.exp(-4 * dt);
      vel[i * 3] *= drag; vel[i * 3 + 1] = vel[i * 3 + 1] * drag - 7 * dt; vel[i * 3 + 2] *= drag;
      for (let k = 0; k < 3; k++) pos[i * 3 + k] += vel[i * 3 + k] * dt;
      const c = 0.7 * clamp01(life[i] / span[i]);
      col[i * 3] = c; col[i * 3 + 1] = c; col[i * 3 + 2] = c * 1.05;
    }
    geometry.attributes.position.needsUpdate = geometry.attributes.color.needsUpdate = true;
    if (alive <= 0) points.visible = false;
  }

  return { points, burst, update };
}

// ---------------------------------------------------------------------------------------------
// Public API.
// ---------------------------------------------------------------------------------------------

export async function createGloves(ctx) {
  const { THREE, renderer, camera } = ctx;
  const group = new THREE.Group();
  group.name = 'gloves';

  const material = makeMaterial(THREE, renderer);
  const leftGeometry = buildArmGeometry(THREE);
  const arms = {
    left: makeArm(THREE, leftGeometry, material, 1),
    right: makeArm(THREE, mirrorGeometry(leftGeometry), material, -1),
  };
  const both = [arms.left, arms.right];
  const body = createBody(THREE, renderer);
  const anim = makeAnimator(THREE, body.scale);

  // Bind each skin in its rest pose (hand at the group origin, arm hanging straight down -Y).
  for (const arm of both) {
    group.add(arm.hand, arm.mesh, ...arm.armBones);
    group.updateMatrixWorld(true);
    arm.mesh.bind(new THREE.Skeleton(arm.bones));
  }
  body.addTo(group);
  const spray = makeSpray(THREE);
  group.add(spray.points);

  // where the game wants the body (world space): chest = midpoint between the shoulder joints
  const want = { chest: new THREE.Vector3(0, 0.8, 0.05), quat: new THREE.Quaternion() };
  const chest = new THREE.Vector3(), reachTo = new THREE.Vector3(), sL = new THREE.Vector3(), sR = new THREE.Vector3();
  const bx = new THREE.Vector3(), by = new THREE.Vector3(), bz = new THREE.Vector3(), basis = new THREE.Matrix4();
  // (the modelling preview passes its query string: keep him solid there unless it asks for ghost=1)
  const view = { on: true, watch: 0, fade: !(ctx.query && !ctx.query.get('ghost')), solid: 1, spot: new THREE.Vector3(), p: new THREE.Vector3() };

  /** Put the keeper's body somewhere: chest is the point midway between his shoulder joints, quat
   *  turns the rib cage from its rest pose (spine up +Y, facing -Z, his right +X). World space. */
  function setBody(chestPoint, quat) {
    want.chest.copy(chestPoint);
    want.quat.copy(quat);
  }

  /** Older way to place the body: just the two shoulder joints. He stays as upright as they allow. */
  function setShoulders(l, r) {
    want.chest.addVectors(l, r).multiplyScalar(0.5);
    bx.subVectors(r, l);
    if (bx.lengthSq() < 1e-8) bx.set(1, 0, 0);
    bx.normalize();
    by.set(0, 1, 0).addScaledVector(bx, -bx.y);
    if (by.lengthSq() < 1e-6) by.set(0, 0, -1);
    by.normalize();
    bz.crossVectors(bx, by);
    want.quat.setFromRotationMatrix(basis.makeBasis(bx, by, bz));
  }

  /** Shape one hand ('left' | 'right' | 'both'). Any of: splay 0..1 (fingers together .. fanned),
   *  curl 0..2.2 (0 flat and stiff, 1 relaxed, 2 cupped round a ball), thumb 0..1.4 (tucked .. wide). */
  function setShape(side, shape) {
    for (const arm of both) {
      if (side !== 'both' && arms[side] !== arm) continue;
      if (shape.splay !== undefined) arm.want.splay = clamp01(shape.splay);
      if (shape.curl !== undefined) arm.want.curl = Math.min(2.2, Math.max(0, shape.curl));
      if (shape.thumb !== undefined) arm.want.thumb = Math.min(1.4, Math.max(0, shape.thumb));
    }
  }

  /** One number for both hands: 0 relaxed .. 1 fingers splayed stiff. */
  function setSpread(v) {
    v = clamp01(v);
    setShape('both', { splay: v, curl: 1 - v, thumb: v });
  }

  function impact(side, strength) {
    for (const arm of both) {
      if (side !== 'both' && arms[side] !== arm) continue;
      arm.hit = Math.max(arm.hit, clamp01(strength));
      arm.hitVel = 0;
      spray.burst(arm.hand.position, arm.hand.quaternion, clamp01(strength));
    }
  }

  function update(dt) {
    group.updateWorldMatrix(true, false);
    for (const arm of both) {
      anim.advance(arm, dt);
      anim.poseHand(arm);
      anim.measure(arm);
      anim.findWrist(arm);
    }
    // the body goes where it was asked, then as much nearer the hands as their reach demands,
    // so the arms are never longer than arms
    group.worldToLocal(chest.copy(want.chest));
    for (let pass = 0; pass < 8; pass++) {
      for (const arm of both) {
        body.shouldersFor(chest, want.quat, sL, sR);
        reachTo.subVectors(arm.wrist, arm === arms.left ? sL : sR);
        const len = reachTo.length(), max = arm.len[arm.len.length - 1] * MAX_REACH;
        if (len > max) chest.addScaledVector(reachTo, (len - max) / len);
      }
    }
    body.pose(chest, want.quat, dt, -group.position.y);
    for (const arm of both) {
      arm.shoulder.copy(arm === arms.left ? body.shoulder.left : body.shoulder.right);
      arm.pole.set(-arm.mirror * ELBOW_POLE[0], ELBOW_POLE[1], ELBOW_POLE[2]).applyQuaternion(want.quat);
      anim.solveArm(arm);
    }
    spray.update(dt);
    seeThrough(dt);
  }

  // The camera sits behind the keeper, so his back can hide the taker and the ball. Whenever his
  // body comes between the camera and the penalty spot, and whenever a ball is on its way
  // (setBallWatch), it turns see-through; the gloves and arms stay solid. Otherwise it is solid.
  function seeThrough(dt) {
    let solid = 1;
    if (camera && view.on && view.fade) {
      camera.updateMatrixWorld();
      view.spot.set(0, 0.6, PITCH.spotZ).project(camera);
      let cover = view.watch;
      for (const bone of body.watch) {
        bone.getWorldPosition(view.p).project(camera);
        if (view.p.z > 1) continue;
        cover = Math.max(cover, smooth(0.34, 0.15, Math.abs(view.p.x - view.spot.x)) * smooth(-0.34, -0.06, view.p.y - view.spot.y));
      }
      solid = 1 - (1 - GHOST) * cover;
    }
    view.solid = dt > 0 ? view.solid + (solid - view.solid) * (1 - Math.exp(-dt / 0.1)) : solid;
    body.setOpacity(view.on ? view.solid : 0);
  }

  /** 0..1: how much a ball in flight needs the view kept clear (1 = the body goes see-through). */
  function setBallWatch(v) {
    view.watch = clamp01(v);
  }

  /** Show or hide the body (the arms then end at the shoulders). */
  function setBodyVisible(on) {
    view.on = !!on;
  }

  // Jump straight to the settled pose (no easing, no impact wobble, feet under the body).
  function settle() {
    for (const arm of both) {
      arm.splay.fill(arm.want.splay);
      arm.curl.fill(arm.want.curl);
      arm.thumbOut = arm.want.thumb;
      arm.thumbCurl = arm.want.curl;
      arm.hit = arm.hitVel = 0;
    }
    body.reset();
    update(0);
  }

  // Orient a hand from the keeper's point of view. roll: fingers lean toward the thumb side's
  // opposite (outward); pitch: fingertips tip away from the keeper; yaw: palm turns inward.
  const qz = new THREE.Quaternion(), qx = new THREE.Quaternion(), qy = new THREE.Quaternion();
  function place(arm, x, y, roll, pitch, yaw) {
    const m = arm.mirror;
    arm.hand.position.set(x, y, KEEPER.gloveZ);
    qz.setFromAxisAngle(new THREE.Vector3(0, 0, 1), roll * m * DEG);
    qx.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -pitch * DEG);
    qy.setFromAxisAngle(new THREE.Vector3(0, 1, 0), -yaw * m * DEG);
    arm.hand.quaternion.copy(qz).multiply(qx).multiply(qy);
  }

  // Body for the preview drives: chest point, lean to his right and forward pitch in degrees.
  function bodyAt(x, y, z, lean, pitch) {
    qz.setFromAxisAngle(new THREE.Vector3(0, 0, 1), -lean * DEG);
    qx.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -pitch * DEG);
    setBody(new THREE.Vector3(x, y, z), qz.multiply(qx));
  }

  // Poses for tools/preview.html?mod=gloves&drive=... (the game poses the keeper itself, see pose.js;
  // tools/arms.html shows that).
  const debug = {
    // ready stance: hands up in front of the chest, palms to the ball
    // (preview extras: &spread=0..1 overrides the finger spread, &hit=0..1 fires an impact, &scale=1.4 sizes the hands)
    pose(c) {
      const q = c && c.query;
      bodyAt(0, 0.8, 0.02, 0, 22);
      place(arms.left, -0.24, 1.25, 10, 14, 10);
      place(arms.right, 0.24, 1.25, 10, 14, 10);
      setSpread(q && q.get('spread') !== null ? +q.get('spread') : 0.35);
      if (q && q.get('scale')) both.forEach(arm => arm.hand.scale.setScalar(+q.get('scale')));
      settle();
      if (q && q.get('hit')) impact('both', +q.get('hit'));
    },
    // full stretch to the top right corner, fingers splayed
    reach() {
      bodyAt(0.93, 2.0, -0.25, 62, 2);
      place(arms.left, 1.46, 2.35, -58, 0, 12);
      place(arms.right, 1.54, 2.19, 72, 0, 4);
      setSpread(1);
      settle();
    },
    // low diving save to the keeper's left: fingers down and out, top hand over the ball
    low() {
      bodyAt(-0.27, 0.46, -0.25, -80, 8);
      place(arms.left, -0.83, 0.30, 122, 8, 4);
      place(arms.right, -0.87, 0.46, -108, 8, 12);
      setSpread(0.85);
      settle();
    },
  };

  debug.arms = arms;       // internals, for the dev tools
  debug.pose();
  return {
    group, left: arms.left.hand, right: arms.right.hand,
    setBody, setBodyVisible, setBallWatch, setShoulders, setShape, setSpread, impact, update, debug,
  };
}
