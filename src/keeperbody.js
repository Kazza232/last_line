// The goalkeeper's own body, seen from behind: torso, head and legs as ONE skinned mesh with its
// own small texture atlas (one draw call plus shadow passes). The arms are not here: they are the
// glove + sleeve meshes in gloves.js, which plug into this body's shoulders.
//
// The body is not animated by clips. Each frame the caller gives the chest (the midpoint between
// the shoulder joints) and the orientation of the rib cage; the pelvis, head and legs are worked
// out from that: feet planted with two-bone IK while he is upright and near the ground, legs
// trailing along the body's line once he is in the air or stretched out along the turf.
//
// Body space (the rest pose the mesh is modelled in): metres at life size, origin midway between
// the hip joints, +Y up the spine, the keeper faces -Z, his right is +X. Everything is scaled by
// BODY.scale when it is built.

import { DEG, clamp01, lerp, smooth, noise, circ, wave, put, layoutBands, makeAtlasMaterial, AX, AY, AZ, profile, roundCap, makeBuilder } from './modelkit.js';

export const KIT = {
  jersey: [0.17, 0.20, 0.25],
  dark: [0.085, 0.09, 0.105],
  volt: [0.80, 0.96, 0.16],
  skin: [0.74, 0.53, 0.40],
  hair: [0.09, 0.065, 0.05],
  boot: [0.90, 0.91, 0.92],
};

export const BODY = {
  scale: 1.08,              // a big keeper: about 1.9 m
  shoulderX: 0.185,         // shoulder joints: +-x, at shoulderY above the hip joints
  shoulderY: 0.50,
  chestY: 0.30,             // rib cage pivot
  neckY: 0.565,
  hipX: 0.09, hipY: -0.02,
  thigh: 0.44, shin: 0.43, ankle: 0.075,
};

const BONE = { hips: 0, chest: 1, head: 2, thighL: 3, shinL: 4, footL: 5, thighR: 6, shinR: 7, footR: 8 };
const KNEE_Y = BODY.hipY - BODY.thigh, ANKLE_Y = KNEE_Y - BODY.shin;

// ---------------------------------------------------------------------------------------------
// Texture
// ---------------------------------------------------------------------------------------------

const TEX_W = 512, TEX_H = 1024;

function cloth(u, v, o, base, k = 1) {
  const rib = wave(u * 110), fold = noise(u * 6, v * 9, 6), crease = noise(u * 3, v * 22, 3), blotch = noise(u * 12, v * 5, 12);
  put(o, base, k * (0.86 + 0.14 * rib) * (0.8 + 0.28 * fold) * (0.9 + 0.14 * crease) * (0.95 + 0.1 * blotch), 0.9, 0.3 + 0.3 * fold + 0.18 * crease + 0.05 * rib);
}

// A squad number 1, x and y within -1..1.
function numberOne(x, y) {
  if (Math.abs(y) > 1) return 0;
  if (Math.abs(x - 0.08) < 0.2) return 1;                                         // stem
  if (y < -0.72 && Math.abs(x - 0.08) < 0.58) return 1;                           // foot
  const along = (y - 0.42) / 0.58;                                                // flag
  return along > 0 && along < 1 && Math.abs(x - lerp(-0.56, -0.1, along)) < 0.2 && x < 0.08 ? 1 : 0;
}

// Jersey. u runs around the torso: 0 is his right side, 0.25 the middle of his back, 0.5 his left
// side, 0.75 his chest. v runs from the hem to the collar.
function paintJersey(u, v, o) {
  cloth(u, v, o, KIT.jersey);
  const side = Math.min(circ(u, 0), circ(u, 0.5)), back = circ(u, 0.25);
  if (side < 0.034 && v < 0.74) cloth(u, v, o, KIT.dark, 1.1);                    // side panels
  if (Math.abs(side - 0.04) < 0.005 && v < 0.74) put(o, KIT.volt, 0.9, 0.7, 0.55);
  const yoke = 0.80 + 0.05 * Math.cos(back * Math.PI * 4);                        // dark shoulders
  if (v > yoke) cloth(u, v, o, KIT.dark, 1.15);
  if (Math.abs(v - yoke) < 0.006) put(o, KIT.volt, 0.9, 0.7, 0.55);
  if (numberOne(-(u - 0.25) / 0.055, (v - 0.52) / 0.15)) put(o, KIT.volt, 0.92, 0.6, 0.62);
  if (v > 0.955) put(o, KIT.volt, 0.85, 0.75, 0.7);                               // collar
  if (v < 0.03) put(o, KIT.dark, 1.2, 0.85, 0.6);                                 // hem
}

// Shorts. One band wraps the pelvis and each leg; v runs downward to the hem.
function paintShorts(u, v, o) {
  cloth(u, v, o, KIT.dark, 1.25);
  if (v > 0.93) put(o, KIT.volt, 0.85, 0.75, 0.6);
}

function paintSkin(u, v, o) {
  const n = noise(u * 16, v * 12, 16);
  put(o, KIT.skin, 0.93 + 0.1 * n, 0.62, 0.5 + 0.04 * n);
}

// Short hair: strands run along v (from the crown down).
function paintHair(u, v, o) {
  const strand = noise(u * 180, v * 7, 180), clump = noise(u * 22, v * 5, 22);
  put(o, KIT.hair, 0.85 + 0.22 * strand + 0.2 * clump, 0.6, 0.3 + 0.4 * strand + 0.2 * clump);
}

// Socks, pulled up to the knee: v runs from the top to the ankle.
function paintSock(u, v, o) {
  const rib = wave(u * 60), fold = noise(u * 5, v * 14, 5);
  put(o, KIT.jersey, (0.84 + 0.16 * rib) * (0.85 + 0.22 * fold), 0.92, 0.35 + 0.25 * rib + 0.2 * fold);
  if (v > 0.06 && v < 0.15) put(o, KIT.volt, 0.9, 0.8, 0.6);
}

// Boots: u runs around the foot (0.25 is the top), v from heel to toe.
function paintBoot(u, v, o) {
  const top = circ(u, 0.25), n = noise(u * 32, v * 16, 32);
  put(o, KIT.dark, 1.5 + 0.3 * n, 0.38, 0.55);
  if (circ(u, 0.75) < 0.17) put(o, KIT.boot, 0.8, 0.6, 0.4);                      // soleplate
  else if (top < 0.05 && v > 0.3 && v < 0.75) put(o, KIT.boot, 0.9, 0.7, 0.4 + 0.3 * wave(v * 22));   // laces
  else if (Math.min(circ(u, 0), circ(u, 0.5)) < 0.075 && Math.abs(v - 0.3 - top * 1.2) < 0.06) put(o, KIT.volt, 0.9, 0.5, 0.6);   // a flash down each side
}

const BANDS = layoutBands([['jersey', 448, paintJersey], ['shorts', 128, paintShorts], ['skin', 64, paintSkin], ['hair', 128, paintHair],
  ['sock', 128, paintSock], ['boot', 128, paintBoot]], TEX_H);

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

// A cross-section perpendicular to Y, centred on (x, y, z).
const hoop = (x, y, z, rx, rzb, rzp, n, w, v) => ({ c: [x, y, z], ax: AX, az: AZ, rx, rzb, rzp, n, w, v });
const blend = (a, b, t) => [[a, 1 - t], [b, t]].filter(k => k[1] > 1e-4);

// Torso sections: [y, half width, depth to the back, depth to the chest].
const TORSO = [
  [-0.085, 0.172, 0.118, 0.108],
  [-0.02, 0.168, 0.116, 0.106],
  [0.08, 0.158, 0.106, 0.100],
  [0.17, 0.156, 0.102, 0.098],
  [0.27, 0.170, 0.114, 0.106],
  [0.37, 0.192, 0.126, 0.112],
  [0.44, 0.206, 0.126, 0.108],
  [0.485, 0.208, 0.114, 0.096],
  [0.52, 0.170, 0.096, 0.082],
  [0.548, 0.110, 0.078, 0.068],
  [0.572, 0.066, 0.066, 0.060],
];

function buildTorso(B, m) {
  const rings = [], y0 = TORSO[0][0], y1 = TORSO[TORSO.length - 1][0], count = 30;
  for (let i = 0; i <= count; i++) {
    const y = lerp(y0, y1, i / count), [, rx, rzb, rzp] = profile(TORSO, y);
    // rounder at the waist, squarer across the shoulder blades
    rings.push(hoop(0, y, 0.004, rx, rzb, rzp, lerp(2.3, 2.9, smooth(0.2, 0.45, y)), blend(BONE.hips, BONE.chest, smooth(0.06, 0.30, y)), 0.96 * i / count));
  }
  // the collar turns in toward the neck
  rings.push(hoop(0, y1 + 0.004, 0.004, 0.058, 0.058, 0.054, 2.3, [[BONE.chest, 1]], 0.975));
  rings.push(hoop(0, y1 - 0.01, 0.004, 0.052, 0.052, 0.05, 2.3, [[BONE.chest, 1]], 1));
  B.loft(rings, { segs: 40, band: BANDS.jersey, matrix: m });
}

function buildHead(B, m) {
  const N = BODY.neckY;
  // neck
  const neck = [];
  for (let i = 0; i <= 6; i++) {
    const y = lerp(N - 0.03, N + 0.085, i / 6), fat = 1 + 0.12 * (1 - smooth(0, 0.4, i / 6));
    neck.push(hoop(0, y, 0.012 - 0.02 * (i / 6), 0.05 * fat, 0.052 * fat, 0.05 * fat, 2.2, blend(BONE.chest, BONE.head, smooth(0.1, 0.8, i / 6)), i / 6));
  }
  B.loft(neck, { segs: 20, band: BANDS.skin, matrix: m });

  // skull: an egg, fuller at the back
  const cy = N + 0.148, cz = -0.022, ry = 0.116, skull = [];
  for (let i = 1; i <= 15; i++) {
    const a = lerp(-1.25, Math.PI / 2, i / 16), s = Math.cos(a), y = cy + ry * Math.sin(a);
    const jaw = 1 - 0.2 * smooth(0.1, -0.9, Math.sin(a));
    skull.push(hoop(0, y, cz, 0.079 * s * jaw, 0.104 * s, 0.096 * s * jaw, 2.15, [[BONE.head, 1]], i / 16));
  }
  roundCap(skull, AY, 0.004, 2);
  B.loft(skull, { segs: 24, band: BANDS.skin, matrix: m });

  // hair: a cap over the crown and the back of the head, cut away over the face
  const hair = [];
  for (let i = 0; i <= 13; i++) {
    const a = lerp(-0.95, 1.5, i / 13), s = Math.cos(a), y = cy + (ry + 0.007) * Math.sin(a);
    const front = smooth(0.05, 0.8, Math.sin(a));           // how far the hair comes round to the front
    const thick = 0.0015 + 0.0065 * smooth(-0.8, 0.3, a);      // cropped close at the nape, fuller on top
    hair.push(hoop(0, y, cz + 0.002, (0.079 + thick) * s, (0.104 + thick * 1.2) * s, lerp(0.012, 0.096 + thick, front) * s, 2.15, [[BONE.head, 1]], 1 - i / 13));
  }
  roundCap(hair, AY, 0.003, 2);
  B.loft(hair, { segs: 24, band: BANDS.hair, matrix: m });

  // ears
  for (const sx of [-1, 1]) {
    const ear = [];
    for (let i = 1; i <= 5; i++) {
      const a = lerp(-Math.PI / 2, Math.PI / 2, i / 6), s = Math.cos(a);
      ear.push(hoop(sx * 0.081, cy - 0.012 + 0.03 * Math.sin(a), cz + 0.012, 0.011 * s, 0.017 * s, 0.014 * s, 2, [[BONE.head, 1]], 0.5));
    }
    B.loft(ear, { segs: 10, band: BANDS.skin, matrix: m });
  }
}

function buildLegs(B, m) {
  // the seat of the shorts
  const seat = [];
  [[0.045, 0.166, 0.112, 0.104], [-0.01, 0.174, 0.122, 0.110], [-0.07, 0.180, 0.128, 0.112], [-0.125, 0.176, 0.122, 0.106]].forEach(([y, rx, rzb, rzp], i) => {
    seat.push(hoop(0, y, 0.004, rx, rzb, rzp, 2.5, [[BONE.hips, 1]], 0.1 + 0.12 * i));
  });
  roundCap(seat, [0, -1, 0], 0.035, 3);
  B.loft(seat, { segs: 32, band: BANDS.shorts, matrix: m });

  for (const sx of [-1, 1]) {
    const thigh = sx < 0 ? BONE.thighL : BONE.thighR, shin = thigh + 1, foot = thigh + 2, x = sx * BODY.hipX;
    // shorts leg: loose, hanging from the hip to mid thigh
    const leg = [];
    [[-0.035, 0.088, 0.108], [-0.10, 0.096, 0.112], [-0.17, 0.100, 0.110], [-0.235, 0.103, 0.108], [-0.268, 0.105, 0.108], [-0.262, 0.094, 0.097]].forEach(([y, rx, rz], i) => {
      leg.push(hoop(x + sx * 0.004, y, 0.006, rx, rz, rz * 0.94, 2.3, blend(BONE.hips, thigh, smooth(-0.03, -0.15, y)), Math.min(1, 0.3 + 0.15 * i)));
    });
    B.loft(leg, { segs: 20, band: BANDS.shorts, matrix: m });

    // bare thigh and knee
    const SKIN = [[-0.12, 0.084, 0.088], [-0.25, 0.076, 0.082], [-0.37, 0.061, 0.066], [KNEE_Y, 0.054, 0.058], [KNEE_Y - 0.07, 0.049, 0.052]];
    const skin = [];
    for (let i = 0; i <= 12; i++) {
      const y = lerp(SKIN[0][0], KNEE_Y - 0.07, i / 12), [, rx, rz] = profileDown(SKIN, y);
      skin.push(hoop(x, y, 0, rx, rz, rz * 0.95, 2.1, blend(thigh, shin, smooth(KNEE_Y + 0.04, KNEE_Y - 0.04, y)), i / 12));
    }
    B.loft(skin, { segs: 16, band: BANDS.skin, matrix: m });

    // sock over the calf
    const SOCK = [[KNEE_Y - 0.04, 0.052, 0.054, 0.052], [KNEE_Y - 0.14, 0.055, 0.066, 0.048], [KNEE_Y - 0.26, 0.047, 0.054, 0.044], [ANKLE_Y + 0.03, 0.037, 0.040, 0.038], [ANKLE_Y - 0.02, 0.038, 0.042, 0.040]];
    const sock = [];
    for (let i = 0; i <= 14; i++) {
      const y = lerp(SOCK[0][0], ANKLE_Y - 0.02, i / 14), [, rx, rzb, rzp] = profileDown(SOCK, y);
      sock.push(hoop(x, y, 0, rx, rzb, rzp, 2.1, blend(shin, foot, smooth(ANKLE_Y + 0.03, ANKLE_Y - 0.02, y)), i / 14));
    }
    B.loft(sock, { segs: 16, band: BANDS.sock, matrix: m });

    // boot: lofted from heel to toe, sole flat on the ground plane y = ANKLE_Y - ankle
    const sole = ANKLE_Y - BODY.ankle, boot = [];
    [[0.074, 0.004, 0.030, 0.2], [0.070, 0.018, 0.058, 0.25], [0.058, 0.030, 0.082, 0.4], [0.038, 0.037, 0.096, 0.7], [0.0, 0.042, 0.100, 0.9], [-0.045, 0.046, 0.082, 1], [-0.095, 0.050, 0.066, 1], [-0.14, 0.049, 0.056, 1], [-0.168, 0.044, 0.048, 1]]
      .forEach(([z, rx, h, flat], i) => {
        boot.push({ c: [x, sole + 0.012 * flat + 0.004, z], ax: AX, az: AY, rx, rzb: h - 0.012, rzp: 0.012 * flat + 0.004, n: 2.4, w: [[foot, 1]], v: i / 9 });
      });
    roundCap(boot, [0, 0, -1], 0.034, 4);
    B.loft(boot, { segs: 16, band: BANDS.boot, matrix: m });
  }
}

// profile() wants ascending keys; these tables run downward.
function profileDown(keys, y) {
  return profile(keys.map(k => [-k[0], ...k.slice(1)]), -y);
}

function buildGeometry(THREE) {
  const B = makeBuilder(THREE), m = new THREE.Matrix4().makeScale(BODY.scale, BODY.scale, BODY.scale);
  buildTorso(B, m);
  buildHead(B, m);
  buildLegs(B, m);
  return B.geometry();
}

// ---------------------------------------------------------------------------------------------
// The body
// ---------------------------------------------------------------------------------------------

export function createBody(THREE, renderer) {
  const S = BODY.scale, V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
  const material = makeAtlasMaterial(THREE, renderer, BANDS, TEX_W, TEX_H, { emissiveIntensity: 0.02 });
  const rest = [
    [0, 0, 0], [0, BODY.chestY, 0], [0, BODY.neckY, 0],
    [-BODY.hipX, BODY.hipY, 0], [-BODY.hipX, KNEE_Y, 0], [-BODY.hipX, ANKLE_Y, 0],
    [BODY.hipX, BODY.hipY, 0], [BODY.hipX, KNEE_Y, 0], [BODY.hipX, ANKLE_Y, 0],
  ];
  const bones = rest.map(p => { const b = new THREE.Bone(); b.position.set(p[0] * S, p[1] * S, p[2] * S); return b; });
  const mesh = new THREE.SkinnedMesh(buildGeometry(THREE), material);
  mesh.name = 'keeper_body';
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  mesh.renderOrder = 21;
  // Used only while the body is see-through: lays down the body's depth first, so the blended
  // pass that follows shows its nearest surface once instead of every layer of it.
  const veil = new THREE.SkinnedMesh(mesh.geometry, new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
  veil.frustumCulled = false;
  veil.renderOrder = 20;
  veil.visible = false;

  const chest = V(0, 1.0, 0), quat = new THREE.Quaternion();           // what the caller asked for (group space)
  const shoulder = { left: V(), right: V() };
  const state = { plantX: 0, plantZ: 0, started: false, ground: 0 };
  const qH = new THREE.Quaternion(), qHead = new THREE.Quaternion(), qa = new THREE.Quaternion(), qUp = new THREE.Quaternion();
  const ax = V(), ay = V(), az = V(), hips = V(), hip = V(), knee = V(), ankle = V(), plant = V(), dir = V(), pole = V(), t1 = V(), t2 = V();
  const basis = new THREE.Matrix4(), X = V(1, 0, 0);
  const thighLen = BODY.thigh * S, shinLen = BODY.shin * S, legLen = thighLen + shinLen;

  /** Attach: the bones live directly in `group` (flat, positioned in group space). Bind before posing. */
  function addTo(group) {
    group.add(mesh, veil, ...bones);
    group.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton(bones);
    mesh.bind(skeleton);
    veil.bind(skeleton, mesh.bindMatrix);
  }

  /** Shoulder joint positions (group space) for a chest point and rib cage orientation. */
  function shouldersFor(c, q, outL, outR) {
    ax.set(BODY.shoulderX * S, 0, 0).applyQuaternion(q);
    outL.copy(c).sub(ax); outR.copy(c).add(ax);
  }

  // Aim a bone whose rest direction is -Y from `from` to `to`, keeping its front (-Z) toward `fwd`.
  function aim(bone, from, to, fwd) {
    ay.subVectors(from, to).normalize();
    az.copy(fwd).addScaledVector(ay, -fwd.dot(ay)).negate();
    if (az.lengthSq() < 1e-8) az.set(0, 0, 1);
    az.normalize();
    ax.crossVectors(ay, az);
    bone.position.copy(from);
    bone.quaternion.setFromRotationMatrix(basis.makeBasis(ax, ay, az));
  }

  /**
   * Pose the body. c: chest point (midpoint of the shoulder joints), q: rib cage orientation, both
   * in the space of the group the body was added to, whose y = floorY plane is the turf.
   */
  function pose(c, q, dt, floorY = 0) {
    chest.copy(c); quat.copy(q);
    shouldersFor(c, q, shoulder.left, shoulder.right);
    const up = t1.set(0, 1, 0).applyQuaternion(q);                     // along the spine
    const fwd = t2.set(0, 0, -1).applyQuaternion(q);
    const lying = smooth(0.3, 0.75, 1 - up.y);

    // rib cage
    const cb = bones[BONE.chest];
    cb.quaternion.copy(q);
    cb.position.copy(c).addScaledVector(up, -(BODY.shoulderY - BODY.chestY) * S);
    // pelvis: follows the rib cage, a little straighter when he is bent well forward on his feet,
    // and sagging a little behind it in a dive so he is not a plank
    qH.copy(q).multiply(qa.setFromAxisAngle(X, (1 - lying) * 0.35 * Math.acos(clamp01(up.y)))).slerp(qUp.identity(), 0.13 * lying);
    const hb = bones[BONE.hips];
    hb.quaternion.copy(qH);
    hips.copy(cb.position).addScaledVector(up, -BODY.chestY * 0.5 * S).addScaledVector(ay.set(0, 1, 0).applyQuaternion(qH), -BODY.chestY * 0.5 * S);
    hb.position.copy(hips);
    // head: eyes stay on the ball, so it takes only part of the body's lean
    qHead.copy(q).slerp(qUp.identity(), 0.4);
    const head = bones[BONE.head];
    head.quaternion.copy(qHead);
    head.position.copy(c).addScaledVector(up, (BODY.neckY - BODY.shoulderY) * S);

    // where the feet would stand: under the hips, catching up slowly so the legs trail in a dive
    if (!state.started) { state.plantX = hips.x; state.plantZ = hips.z; state.started = true; }
    const k = 1 - Math.exp(-dt / 0.22);
    state.plantX += (hips.x - state.plantX) * k;
    state.plantZ += (hips.z + 0.05 - state.plantZ) * k;

    const lean = Math.atan2(up.x, Math.max(0.05, up.y));               // + leaning to his right
    for (const sx of [-1, 1]) {
      const i = sx < 0 ? BONE.thighL : BONE.thighR;
      hip.set(sx * BODY.hipX * S, BODY.hipY * S, 0).applyQuaternion(qH).add(hips);
      // grounded: ankle over its plant mark
      plant.set(state.plantX + sx * 0.17, floorY + BODY.ankle * S, state.plantZ + sx * 0.03);
      const far = hip.distanceTo(plant) / legLen;
      const air = Math.max(smooth(0.97, 1.22, far), lying);
      // in the air: legs trail along the body's line; the upper leg in a dive tucks its knee
      const top = clamp01(0.5 - sx * lean / (70 * DEG) * 0.5 + sx * 0.12);   // 1 = this is the upper leg
      const flex = lerp(6, 38, top) * DEG, splay = sx * lerp(5, 9, top) * DEG, bend = lerp(14, 62, top) * DEG;
      dir.set(Math.sin(splay), -Math.cos(splay) * Math.cos(flex), -Math.sin(flex)).normalize().applyQuaternion(qH);
      knee.copy(hip).addScaledVector(dir, thighLen);
      t1.set(Math.sin(splay), -Math.cos(flex - bend), -Math.sin(flex - bend)).normalize().applyQuaternion(qH);
      ankle.copy(knee).addScaledVector(t1, shinLen);
      ankle.lerpVectors(plant, ankle, air);
      ankle.y = Math.max(ankle.y, floorY + BODY.ankle * S * 0.8);
      // knees point forward and a little outward when standing, wherever the tuck put them in the air
      pole.set(sx * 0.45, 0.1, -1).applyQuaternion(qH);
      pole.lerp(t1.subVectors(knee, hip).addScaledVector(fwd, 0.15), air).normalize();
      // two-bone IK from hip to ankle
      dir.subVectors(ankle, hip);
      const d = Math.min(Math.max(dir.length(), Math.abs(thighLen - shinLen) + 0.02), legLen * 0.999);
      dir.normalize();
      ankle.copy(hip).addScaledVector(dir, d);
      const along = (thighLen * thighLen + d * d - shinLen * shinLen) / (2 * d), out = Math.sqrt(Math.max(0, thighLen * thighLen - along * along));
      pole.addScaledVector(dir, -pole.dot(dir));
      if (pole.lengthSq() < 1e-8) pole.copy(fwd);
      pole.normalize();
      knee.copy(hip).addScaledVector(dir, along).addScaledVector(pole, out);
      if (knee.y < floorY + 0.06) knee.y = floorY + 0.06;
      aim(bones[i], hip, knee, pole);
      aim(bones[i + 1], knee, ankle, pole);
      // foot: flat when planted, toes trailing when in the air
      const fb = bones[i + 2];
      fb.position.copy(ankle);
      t1.subVectors(ankle, knee).normalize();
      az.set(0, 0, -1).applyQuaternion(qH); az.y = 0;
      if (az.lengthSq() < 1e-6) az.set(0, 0, -1);
      az.normalize().lerp(t1, air * 0.55).normalize();                  // toe direction
      ay.set(0, 1, 0).addScaledVector(az, -az.y);
      if (ay.lengthSq() < 1e-4) ay.copy(fwd).negate().addScaledVector(az, fwd.dot(az));
      ay.normalize();
      ax.crossVectors(ay, az.negate());
      fb.quaternion.setFromRotationMatrix(basis.makeBasis(ax, ay, az));
    }
  }

  /** 1 = solid; less lets the pitch show through him (his shadow stays). 0 hides him. */
  function setOpacity(a) {
    const ghost = a < 0.995;
    if (material.transparent !== ghost) { material.transparent = ghost; material.needsUpdate = true; }
    material.opacity = ghost ? a : 1;
    veil.visible = ghost && a > 0.01;
    mesh.visible = a > 0.01;
  }

  /** Forget where the feet were (after a jump cut). */
  function reset() { state.started = false; }

  const watch = [bones[BONE.head], bones[BONE.chest], bones[BONE.hips]];        // points that say where the bulk of him is
  return { mesh, bones, watch, shoulder, chest, quat, addTo, shouldersFor, pose, reset, setOpacity, scale: S };
}
