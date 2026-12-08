// The goalkeeper's own gloves and forearms, seen in first person.
//
// Each arm is ONE skinned mesh (glove + wristband + sleeve) sharing one material and one
// procedurally painted texture atlas, so both arms cost two draw calls (plus shadow passes).
//
// Hand-local space (what the game orients): palm faces -Z, fingers point +Y, the origin is the
// centre of the palm. The left hand is modelled with the thumb at +X; the right hand is the
// exact mirror image (geometry and skeleton are reflected in X).
//
// The game should set left/right position and quaternion, then call update(dt), then render.

import { KEEPER } from './world.js';

const DEG = Math.PI / 180;
const clamp01 = x => Math.min(1, Math.max(0, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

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

// The arm: bones sit at these rest distances from the wrist; the sleeve is lofted through them.
const WRIST_Y = -0.060;
const ARM_R = [0, 0.03, 0.06, 0.09, 0.125, 0.16, 0.21, 0.27, 0.33, 0.39, 0.45, 0.50, 0.55, 0.60];
const ARM_LEN = ARM_R[ARM_R.length - 1];
const ARM_NEAR = 0.16;                    // this much of the arm next to the wrist never stretches
const ARM_SHAPE = [                       // [rest distance, half width, half depth]
  [0.020, 0.0330, 0.0240],
  [0.080, 0.0368, 0.0272],
  [0.140, 0.0430, 0.0360],
  [0.250, 0.0500, 0.0450],
  [0.360, 0.0475, 0.0440],
  [0.500, 0.0540, 0.0500],
  [0.600, 0.0560, 0.0520],
];
const MAX_WRIST_BEND = 58 * DEG;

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

const TEX_W = 1024, TEX_H = 2048, BAND_PAD = 3;
const COL = {
  white: [0.93, 0.94, 0.95],
  latex: [0.92, 0.92, 0.90],
  ridge: [0.74, 0.76, 0.79],
  black: [0.085, 0.09, 0.105],
  volt: [0.80, 0.96, 0.16],
  sleeve: [0.17, 0.20, 0.25],
};

function hash(ix, iy) {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

// Value noise that repeats every `period` cells in x, so bands tile around a limb.
function noise(x, y, period) {
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const xa = ((x0 % period) + period) % period, xb = (xa + 1) % period;
  return lerp(lerp(hash(xa, y0), hash(xb, y0), sx), lerp(hash(xa, y0 + 1), hash(xb, y0 + 1), sx), sy);
}

const circ = (u, c) => { const d = Math.abs(u - c) % 1; return Math.min(d, 1 - d); };
const wave = x => 0.5 + 0.5 * Math.sin(x * Math.PI * 2);

function put(o, c, k, rough, h) {
  o.r = c[0] * k; o.g = c[1] * k; o.b = c[2] * k; o.rough = rough; o.h = h;
}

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

const BANDS = {};
[['finger', 192, paintFinger], ['body', 512, paintBody], ['rubber', 128, paintRubber], ['ridge', 128, paintRidge], ['panel', 256, paintPanel],
  ['tab', 128, paintTab], ['cuff', 128, paintCuff], ['strap', 128, paintStrap], ['sleeve', 448, paintSleeve]]
  .reduce((y0, [name, rows, paint]) => {
    BANDS[name] = { y0, rows, paint, v0: (y0 + BAND_PAD) / TEX_H, v1: (y0 + rows - BAND_PAD) / TEX_H };
    return y0 + rows;
  }, 0);

function paintAtlas() {
  const color = new Uint8Array(TEX_W * TEX_H * 4), data = new Uint8Array(TEX_W * TEX_H * 4);
  const o = { r: 0, g: 0, b: 0, rough: 0, h: 0 };
  const byte = x => Math.max(0, Math.min(255, Math.round(x * 255)));
  for (const band of Object.values(BANDS)) {
    for (let row = 0; row < band.rows; row++) {
      const v = (row + 0.5) / band.rows;
      for (let x = 0; x < TEX_W; x++) {
        band.paint((x + 0.5) / TEX_W, v, o);
        const i = ((band.y0 + row) * TEX_W + x) * 4;
        color[i] = byte(o.r); color[i + 1] = byte(o.g); color[i + 2] = byte(o.b); color[i + 3] = 255;
        data[i] = byte(o.h); data[i + 1] = byte(o.rough); data[i + 3] = 255;
      }
    }
  }
  return { color, data };
}

function makeMaterial(THREE, renderer) {
  const { color, data } = paintAtlas();
  const aniso = renderer ? Math.min(8, renderer.capabilities.getMaxAnisotropy()) : 1;
  const texture = (pixels, colorSpace) => {
    const t = new THREE.DataTexture(pixels, TEX_W, TEX_H, THREE.RGBAFormat);
    t.colorSpace = colorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.anisotropy = aniso;
    t.needsUpdate = true;
    return t;
  };
  const map = texture(color, THREE.SRGBColorSpace), detail = texture(data, THREE.NoColorSpace);
  return new THREE.MeshStandardMaterial({
    map, roughnessMap: detail, bumpMap: detail, bumpScale: 2.2, roughness: 1, metalness: 0,
    // a whisper of self-light keeps the white latex from going muddy when the floodlights are
    // all in front of the keeper and the backs of the hands are in shade
    emissive: 0xffffff, emissiveMap: map, emissiveIntensity: 0.035,
  });
}

// ---------------------------------------------------------------------------------------------
// Geometry kit: everything is a loft through superellipse rings, with rounded caps.
// ---------------------------------------------------------------------------------------------

const AX = [1, 0, 0], AY = [0, 1, 0], AZ = [0, 0, 1];

// Catmull-Rom through rows of numbers keyed (and sorted) by their first column.
function profile(keys, x) {
  let i = 0;
  while (i < keys.length - 2 && x > keys[i + 1][0]) i++;
  const k0 = keys[Math.max(i - 1, 0)], k1 = keys[i], k2 = keys[i + 1], k3 = keys[Math.min(i + 2, keys.length - 1)];
  const t = clamp01((x - k1[0]) / (k2[0] - k1[0])), t2 = t * t, t3 = t2 * t;
  return k1.map((_, c) => 0.5 * (2 * k1[c] + (k2[c] - k0[c]) * t + (2 * k0[c] - 5 * k1[c] + 4 * k2[c] - k3[c]) * t2
    + (3 * k1[c] - k0[c] - 3 * k2[c] + k3[c]) * t3));
}

// A ring perpendicular to Y. rzb / rzp are the depths toward the back (+Z) and the palm (-Z).
function ring(y, rx, rzb, rzp, n, w, v, tilt = 0, z = 0) {
  const ax = tilt ? [Math.cos(tilt), Math.sin(tilt), 0] : AX;
  return { c: [0, y, z], ax, az: AZ, rx, rzb, rzp, n, w, v };
}

// Close the end of a loft with a quarter-ellipse dome running `len` along `dir`.
function roundCap(rings, dir, len, steps = 5) {
  const last = rings[rings.length - 1];
  for (let k = 1; k <= steps; k++) {
    const a = k / steps * Math.PI / 2, s = k === steps ? 0 : Math.cos(a), h = Math.sin(a) * len;
    rings.push({ ...last, c: last.c.map((c, i) => c + dir[i] * h), rx: last.rx * s, rzb: last.rzb * s, rzp: last.rzp * s,
      v: lerp(last.v, 1, k / steps) });
  }
}

function makeBuilder(THREE) {
  const out = { pos: [], nor: [], uv: [], si: [], sw: [], idx: [] };
  const p = new THREE.Vector3();

  // Smooth normals for a (rows x cols) grid whose first and last columns coincide.
  function gridNormals(P, rows, cols) {
    const N = new Float32Array(P.length);
    const face = (a, b, c) => {
      const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
      const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
      const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      for (const i of [a, b, c]) { N[i * 3] += n[0]; N[i * 3 + 1] += n[1]; N[i * 3 + 2] += n[2]; }
    };
    for (let i = 0; i < rows - 1; i++) {
      for (let j = 0; j < cols - 1; j++) {
        const a = i * cols + j, b = a + cols;
        face(a, b, b + 1); face(a, b + 1, a + 1);
      }
    }
    const weld = ids => {
      const s = [0, 0, 0];
      for (const i of ids) for (let k = 0; k < 3; k++) s[k] += N[i * 3 + k];
      for (const i of ids) for (let k = 0; k < 3; k++) N[i * 3 + k] = s[k];
    };
    for (let i = 0; i < rows; i++) weld([i * cols, i * cols + cols - 1]);
    return N;
  }

  // Signed volume about the centroid: negative means the grid winds inside out.
  function insideOut(P, rows, cols) {
    const c = [0, 0, 0], count = P.length / 3;
    for (let i = 0; i < P.length; i++) c[i % 3] += P[i] / count;
    let vol = 0;
    const tri = (a, b, d) => {
      const ax = P[a * 3] - c[0], ay = P[a * 3 + 1] - c[1], az = P[a * 3 + 2] - c[2];
      const bx = P[b * 3] - c[0], by = P[b * 3 + 1] - c[1], bz = P[b * 3 + 2] - c[2];
      const dx = P[d * 3] - c[0], dy = P[d * 3 + 1] - c[1], dz = P[d * 3 + 2] - c[2];
      vol += ax * (by * dz - bz * dy) + ay * (bz * dx - bx * dz) + az * (bx * dy - by * dx);
    };
    for (let i = 0; i < rows - 1; i++) {
      for (let j = 0; j < cols - 1; j++) {
        const a = i * cols + j, b = a + cols;
        tri(a, b, b + 1); tri(a, b + 1, a + 1);
      }
    }
    return vol < 0;
  }

  // rings: [{ c, ax, az, rx, rzb, rzp, n, w: [[bone, weight], ...], v }]
  // opt: segs, band, uRepeat, matrix (bakes the rings into hand space), planar [halfW, halfH]
  function loft(rings, { segs, band, uRepeat = 1, matrix = null, planar = null }) {
    const cols = segs + 1, rows = rings.length, base = out.pos.length / 3;
    const P = new Float32Array(rows * cols * 3);
    rings.forEach((r, i) => {
      const e = 2 / r.n;
      for (let j = 0; j < cols; j++) {
        const a = (j % segs) / segs * Math.PI * 2, cs = Math.cos(a), sn = Math.sin(a);
        const lx = r.rx * Math.sign(cs) * Math.abs(cs) ** e;
        const lz = (sn >= 0 ? r.rzb : r.rzp) * Math.sign(sn) * Math.abs(sn) ** e;
        p.set(r.c[0] + r.ax[0] * lx + r.az[0] * lz, r.c[1] + r.ax[1] * lx + r.az[1] * lz, r.c[2] + r.ax[2] * lx + r.az[2] * lz);
        if (matrix) p.applyMatrix4(matrix);
        P.set([p.x, p.y, p.z], (i * cols + j) * 3);
        const u = planar ? 0.5 + 0.5 * lx / planar[0] : j / segs * uRepeat;
        const v = planar ? 0.5 + 0.5 * lz / planar[1] : r.v;
        out.uv.push(u, lerp(band.v0, band.v1, clamp01(v)));
        for (let k = 0; k < 4; k++) {
          out.si.push(r.w[k] ? r.w[k][0] : 0);
          out.sw.push(r.w[k] ? r.w[k][1] : 0);
        }
      }
    });
    const N = gridNormals(P, rows, cols), flip = insideOut(P, rows, cols);
    for (let i = 0; i < rows * cols; i++) {
      const l = Math.hypot(N[i * 3], N[i * 3 + 1], N[i * 3 + 2]) * (flip ? -1 : 1) || 1;
      out.pos.push(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
      out.nor.push(N[i * 3] / l, N[i * 3 + 1] / l, N[i * 3 + 2] / l);
    }
    for (let i = 0; i < rows - 1; i++) {
      for (let j = 0; j < segs; j++) {
        const a = base + i * cols + j, b = a + cols;
        if (flip) out.idx.push(a, b + 1, b, a, a + 1, b + 1);
        else out.idx.push(a, b, b + 1, a, b + 1, a + 1);
      }
    }
  }

  // A moulded pad: a flat-topped rounded rectangle standing `t` proud of the XY plane at z.
  function pad({ x, y, z, w, h, t, n = 4, edge = 0.002, sink = 0.004, bone, band, matrix = null }) {
    const rx = w / 2, ry = h / 2, wts = typeof bone === 'number' ? [[bone, 1]] : bone;
    const at = (dz, shrink) => ({ c: [x, y, z + dz], ax: AX, az: AY, rx: rx - shrink, rzb: ry - shrink, rzp: ry - shrink, n, w: wts, v: 0 });
    const rings = [at(-sink, 0), at(t - edge, 0)];
    for (let k = 1; k <= 3; k++) {
      const a = k / 3 * Math.PI / 2;
      rings.push(at(t - edge + edge * Math.sin(a), edge * (1 - Math.cos(a)) * 1.6));
    }
    rings.push({ ...at(t + 0.0005, 0), rx: 0, rzb: 0, rzp: 0 });
    loft(rings, { segs: 24, band, planar: [rx, ry], matrix });
  }

  function geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(out.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(out.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(out.uv, 2));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(out.si, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(out.sw, 4));
    g.setIndex(out.idx);
    return g;
  }

  return { loft, pad, geometry };
}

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
    const v = r < ARM_NEAR ? 0.3 * r / ARM_NEAR : 0.3 + 0.7 * (r - ARM_NEAR) / (ARM_LEN - ARM_NEAR);
    rings.push(ring(y, rx, rz, rz, 2.15, armWeights(y), v));
  };
  add(0.02);
  for (let i = 1; i < ARM_R.length; i++) {
    add((ARM_R[i - 1] + ARM_R[i]) / 2);
    add(ARM_R[i]);
  }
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
    shoulder: new THREE.Vector3(),
    spread: FINGERS.map(() => 0.3), thumbSpread: 0.3,   // eased per digit
    hit: 0, hitVel: 0,                                   // impact spring
  };
}

function makeAnimator(THREE) {
  const X = new THREE.Vector3(1, 0, 0), Z = new THREE.Vector3(0, 0, 1);
  const qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), rest = thumbRest(THREE);
  const v = () => new THREE.Vector3();
  const wrist = v(), hy = v(), hz = v(), d = v(), f = v(), axis = v(), p1 = v(), p2 = v(), pos = v(), tan = v();
  const yPrev = v(), yNow = v(), xAxis = v(), zAxis = v(), shoulder = v();
  const basis = new THREE.Matrix4(), qFrame = new THREE.Quaternion(), qStep = new THREE.Quaternion();
  const SAMPLES = 24, table = new Float32Array(SAMPLES + 1);

  const flex = (bone, deg, mirror) => setRotation(bone, qa.setFromAxisAngle(X, deg * DEG), mirror);

  // Ease each digit toward the target spread and run the impact spring (settles in ~0.25 s).
  function advance(arm, target, dt) {
    FINGERS.forEach((fd, i) => { arm.spread[i] += (target - arm.spread[i]) * (1 - Math.exp(-fd.rate * dt)); });
    arm.thumbSpread += (target - arm.thumbSpread) * (1 - Math.exp(-THUMB.rate * dt));
    const stiffness = 1700, damping = 36;
    for (let left = Math.min(dt, 0.1); left > 1e-6; left -= 1 / 240) {
      const h = Math.min(left, 1 / 240);
      arm.hitVel += (-stiffness * arm.hit - damping * arm.hitVel) * h;
      arm.hit += arm.hitVel * h;
    }
  }

  function poseHand(arm) {
    const m = arm.mirror, hit = arm.hit;
    FINGERS.forEach((fd, i) => {
      const s = arm.spread[i], curl = lerp(fd.curl, 1, s), [b0, b1, b2] = arm.fingers[i];
      qa.setFromAxisAngle(Z, lerp(fd.splay[0], fd.splay[1], s) * (1 + 0.5 * hit) * DEG);
      qb.setFromAxisAngle(X, (lerp(CURL.mcp[0] * curl, CURL.mcp[1], s) + 13 * hit) * DEG);
      setRotation(b0, qa.multiply(qb), m);
      flex(b1, lerp(CURL.pip[0] * curl, CURL.pip[1], s) + 9 * hit, m);
      flex(b2, lerp(CURL.dip[0] * curl, CURL.dip[1], s) + 7 * hit, m);
    });
    const s = arm.thumbSpread, T = THUMB;
    qa.copy(rest).multiply(qb.setFromAxisAngle(Z, (lerp(T.abduct[0], T.abduct[1], s) - 6 * hit) * DEG));
    qa.multiply(qb.setFromAxisAngle(X, (lerp(T.flex[0][0], T.flex[0][1], s) + 6 * hit) * DEG));
    setRotation(arm.thumb[0], qa, m);
    flex(arm.thumb[1], lerp(T.flex[1][0], T.flex[1][1], s) + 8 * hit, m);
    flex(arm.thumb[2], lerp(T.flex[2][0], T.flex[2][1], s) + 6 * hit, m);
    // the ball squashes the padding flat and shoves the hand back toward the keeper
    arm.palm.scale.set(1 + 0.07 * hit, 1 + 0.05 * hit, 1 - 0.24 * hit);
    arm.palm.position.z = 0.03 * hit;
    arm.palm.rotation.x = 0.16 * hit;
  }

  const bezier = (out, a, b, c, e, t) => {
    const s = 1 - t;
    return out.set(0, 0, 0).addScaledVector(a, s * s * s).addScaledVector(b, 3 * s * s * t).addScaledVector(c, 3 * s * t * t).addScaledVector(e, t * t * t);
  };
  const bezierTangent = (out, a, b, c, e, t) => {
    const s = 1 - t;
    return out.set(0, 0, 0).addScaledVector(a, -s * s).addScaledVector(b, s * s - 2 * s * t).addScaledVector(c, 2 * s * t - t * t).addScaledVector(e, t * t).normalize();
  };

  // Curve parameter at arc length `len`, from the cumulative length table.
  function paramAt(len) {
    let i = 1;
    while (i < SAMPLES && table[i] < len) i++;
    const span = table[i] - table[i - 1] || 1;
    return (i - 1 + clamp01((len - table[i - 1]) / span)) / SAMPLES;
  }

  // Lay the arm bones along a curve from the wrist to the shoulder. The forearm leaves the glove
  // within a believable wrist bend of the hand's axis, then sweeps back to the shoulder; the part
  // next to the wrist keeps its true length and the rest stretches to cover the distance.
  function solveArm(arm, group) {
    const hand = arm.hand, scale = hand.scale.y;
    hand.updateMatrix();
    wrist.set(0, WRIST_Y, 0).applyMatrix4(hand.matrix);
    hy.set(0, 1, 0).applyQuaternion(hand.quaternion);
    hz.set(0, 0, 1).applyQuaternion(hand.quaternion);
    group.worldToLocal(shoulder.copy(arm.shoulder));
    d.subVectors(shoulder, wrist);
    const dist = Math.max(d.length(), 0.05);
    d.divideScalar(dist);

    f.copy(hy).negate();
    const bend = Math.min(f.angleTo(d) * 0.85, MAX_WRIST_BEND);
    axis.crossVectors(f, d);
    if (axis.lengthSq() < 1e-8) axis.copy(hz);
    f.applyAxisAngle(axis.normalize(), bend);
    p1.copy(wrist).addScaledVector(f, Math.min(0.26 * scale, dist * 0.4));
    p2.copy(shoulder).addScaledVector(d, -dist * 0.35);

    table[0] = 0;
    yPrev.copy(wrist);
    for (let i = 1; i <= SAMPLES; i++) {
      bezier(pos, wrist, p1, p2, shoulder, i / SAMPLES);
      table[i] = table[i - 1] + pos.distanceTo(yPrev);
      yPrev.copy(pos);
    }
    const total = table[SAMPLES], near = Math.min(ARM_NEAR * scale, total * 0.5);

    arm.armBones.forEach((bone, i) => {
      const r = ARM_R[i];
      const len = r <= ARM_NEAR ? near * r / ARM_NEAR : near + (total - near) * (r - ARM_NEAR) / (ARM_LEN - ARM_NEAR);
      const t = paramAt(len);
      bezier(bone.position, wrist, p1, p2, shoulder, t);
      bezierTangent(tan, wrist, p1, p2, shoulder, t);
      yNow.copy(tan).negate();                    // bone +Y points back toward the hand
      if (i === 0) {
        zAxis.copy(hz).addScaledVector(yNow, -hz.dot(yNow));
        if (zAxis.lengthSq() < 1e-6) zAxis.crossVectors(X, yNow);
        zAxis.normalize();
        xAxis.crossVectors(yNow, zAxis);
        qFrame.setFromRotationMatrix(basis.makeBasis(xAxis, yNow, zAxis));
      } else {
        qFrame.premultiply(qStep.setFromUnitVectors(yPrev, yNow));   // carry the frame along without twisting
      }
      yPrev.copy(yNow);
      bone.quaternion.copy(qFrame);
      bone.scale.setScalar(lerp(scale, 1, smooth(0.08, 0.3, r)));
    });
  }

  return { advance, poseHand, solveArm };
}

// ---------------------------------------------------------------------------------------------
// Public API.
// ---------------------------------------------------------------------------------------------

export async function createGloves(ctx) {
  const { THREE, renderer } = ctx;
  const group = new THREE.Group();
  group.name = 'gloves';

  const material = makeMaterial(THREE, renderer);
  const leftGeometry = buildArmGeometry(THREE);
  const arms = {
    left: makeArm(THREE, leftGeometry, material, 1),
    right: makeArm(THREE, mirrorGeometry(leftGeometry), material, -1),
  };
  const both = [arms.left, arms.right];
  const anim = makeAnimator(THREE);
  let spread = 0.3;

  // Bind each skin in its rest pose (hand at the group origin, arm hanging straight down -Y).
  for (const arm of both) {
    group.add(arm.hand, arm.mesh, ...arm.armBones);
    group.updateMatrixWorld(true);
    arm.mesh.bind(new THREE.Skeleton(arm.bones));
  }

  function setShoulders(l, r) {
    arms.left.shoulder.copy(l);
    arms.right.shoulder.copy(r);
  }

  function setSpread(v) {
    spread = clamp01(v);
  }

  function impact(side, strength) {
    for (const arm of both) {
      if (side !== 'both' && arms[side] !== arm) continue;
      arm.hit = Math.max(arm.hit, clamp01(strength));
      arm.hitVel = 0;
    }
  }

  function update(dt) {
    group.updateWorldMatrix(true, false);
    for (const arm of both) {
      anim.advance(arm, spread, dt);
      anim.poseHand(arm);
      anim.solveArm(arm, group);
    }
  }

  // Jump straight to the settled pose (no easing, no impact wobble).
  function settle() {
    for (const arm of both) {
      arm.spread.fill(spread);
      arm.thumbSpread = spread;
      arm.hit = arm.hitVel = 0;
    }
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

  function shouldersAt(x, y, z) {
    setShoulders(new THREE.Vector3(-x, y, z), new THREE.Vector3(x, y, z));
  }

  const debug = {
    // ready stance: hands up in front of the chest, palms to the ball
    // (preview extras: &spread=0..1 overrides the finger spread, &hit=0..1 fires an impact, &scale=1.4 sizes the hands)
    pose(c) {
      const q = c && c.query;
      shouldersAt(0.24, KEEPER.eyeHeight - 0.25, KEEPER.camZ - 0.05);
      place(arms.left, -0.28, 1.25, 10, 14, 10);
      place(arms.right, 0.28, 1.25, 10, 14, 10);
      setSpread(q && q.get('spread') !== null ? +q.get('spread') : 0.35);
      if (q && q.get('scale')) both.forEach(arm => arm.hand.scale.setScalar(+q.get('scale')));
      settle();
      if (q && q.get('hit')) impact('both', +q.get('hit'));
    },
    // full stretch to the top right corner, fingers splayed
    reach() {
      shouldersAt(0.24, KEEPER.eyeHeight - 0.25, KEEPER.camZ - 0.05);
      place(arms.left, 1.12, 2.02, -62, 4, 6);
      place(arms.right, 1.5, 2.2, 48, 4, 0);
      setSpread(1);
      settle();
    },
    // low diving save to the keeper's left: fingers down and out, top hand over the ball
    low() {
      shouldersAt(0.24, KEEPER.eyeHeight - 0.25, KEEPER.camZ - 0.05);
      place(arms.left, -0.8, 0.5, 115, 15, 0);
      place(arms.right, -0.72, 0.69, -118, 15, 0);
      setSpread(0.85);
      settle();
    },
  };

  debug.pose();
  return { group, left: arms.left.hand, right: arms.right.hand, setShoulders, setSpread, impact, update, debug };
}
