// The stadium: pitch, goals, stands, crowd, floodlights, LED boards, sky and
// the scene lighting for a floodlit night match.
//
// Everything is built procedurally at load time (the only file read is the
// grass photo). See world.js for the coordinate system: you are the keeper at
// the origin looking down -Z.
//
//   const stadium = await createStadium(ctx);
//   scene.add(stadium.group);  stadium.update(dt, t);  stadium.setHype(0..1);

import { GOAL, PITCH, KITS } from './world.js';

let THREE; // taken from ctx so this module needs no import map

// ---------------------------------------------------------------- layout ---

const TURF_TILE = 2.2;        // metres covered by one repeat of the grass photo
const STRIPE = 5.5;           // mowing stripe width
const LINE_HALF = 0.06;       // pitch markings are 12 cm wide
const GRASS_X = 40.5;         // grass runs this far sideways, then tarmac
const GRASS_Z0 = 7.0;         // ... and this far behind the near goal line
const BOARD_X = 38;           // touchline LED boards
const BOARD_LEN = 32;         // metres of board covered by the LED texture

// The bowl is a cross-section swept round a rounded rectangle. `d` is the
// distance outward from the front wall, `y` the height.
const BOWL = {
  sideGap: 9, endGap: 11, cornerRadius: 20,
  wallTop: 2.4,
  lower: { d0: 0, y0: 2.4, d1: 19, y1: 11.9 },
  upper: { d0: 15, y0: 14.8, d1: 40, y1: 31 },
  fasciaY: 13.2,
  backTop: 37, roofFront: 7, roofFrontY: 35.5, roofThick: 1.2, outer: 41,
  rowDepth: 0.8, seatWidth: 0.55, aisles: 44,
};

const FLOOD_COLOR = 0xf1f5ff;

// ----------------------------------------------------------- small utils ---

const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/** Deterministic random numbers so the stadium is identical on every load. */
function makeRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return [c, c.getContext('2d')];
}

function canvasTexture(canvas, { srgb = true, repeat = false } = {}) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  if (repeat) tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

/** A ShaderMaterial that takes part in scene fog. */
function shaderMaterial(options, uniforms) {
  return new THREE.ShaderMaterial({
    ...options, fog: true,
    uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), ...uniforms },
  });
}

/**
 * Collects quads into one non-indexed geometry (position, normal, uv, color).
 * Winding is fixed automatically so every quad faces its stated normal.
 */
class Builder {
  constructor() { this.p = []; this.n = []; this.uv = []; this.c = []; }

  quad(a, b, c, d, normal, { uvs, color, normals } = {}) {
    let v = [a, b, c, d];
    let t = uvs || [[0, 0], [1, 0], [1, 1], [0, 1]];
    let ns = normals || [normal, normal, normal, normal];
    const g = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a));
    if (g.dot(normal) < 0) { v = [a, d, c, b]; t = [t[0], t[3], t[2], t[1]]; ns = [ns[0], ns[3], ns[2], ns[1]]; }
    const col = color || WHITE;
    for (const i of [0, 1, 2, 0, 2, 3]) {
      this.p.push(v[i].x, v[i].y, v[i].z);
      this.n.push(ns[i].x, ns[i].y, ns[i].z);
      this.uv.push(t[i][0], t[i][1]);
      this.c.push(col.r, col.g, col.b);
    }
  }

  /** A box running from p0 to p1, `w` wide and `h` deep. */
  beam(p0, p1, w, h, color) {
    const axis = new THREE.Vector3().subVectors(p1, p0);
    const side = new THREE.Vector3().crossVectors(axis, UP);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    side.normalize().multiplyScalar(w / 2);
    const up = new THREE.Vector3().crossVectors(side, axis).normalize().multiplyScalar(h / 2);
    const corner = (p, i, j) => p.clone().addScaledVector(side, i).addScaledVector(up, j);
    for (const [i, j, k, l] of [[1, 1, 1, -1], [-1, -1, -1, 1], [-1, 1, 1, 1], [1, -1, -1, -1]]) {
      const n = side.clone().multiplyScalar(i + k).addScaledVector(up, j + l).normalize();
      this.quad(corner(p0, i, j), corner(p0, k, l), corner(p1, k, l), corner(p1, i, j), n, { color });
    }
    const along = axis.clone().normalize();
    for (const [p, s] of [[p0, -1], [p1, 1]]) {
      this.quad(corner(p, -1, -1), corner(p, 1, -1), corner(p, 1, 1), corner(p, -1, 1), along.clone().multiplyScalar(s), { color });
    }
  }

  build() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    return geo;
  }
}

let WHITE, UP;

/** Concatenates geometries that all have position, normal and uv. */
function mergeGeometries(list) {
  const parts = list.map(g => (g.index ? g.toNonIndexed() : g));
  const total = parts.reduce((n, g) => n + g.attributes.position.count, 0);
  const out = new THREE.BufferGeometry();
  for (const [name, size] of [['position', 3], ['normal', 3], ['uv', 2]]) {
    const array = new Float32Array(total * size);
    let offset = 0;
    for (const g of parts) { array.set(g.attributes[name].array, offset); offset += g.attributes[name].array.length; }
    out.setAttribute(name, new THREE.BufferAttribute(array, size));
  }
  return out;
}

// ------------------------------------------------------------ bowl path ---

/**
 * The line of the stand's front wall: a rounded rectangle round the pitch,
 * described as eight pieces. `u` is the distance along it in metres.
 */
function makeBowlPath() {
  const cz = -PITCH.length / 2;
  const hx = PITCH.halfWidth + BOWL.sideGap, hz = PITCH.length / 2 + BOWL.endGap, r = BOWL.cornerRadius;
  const sx = hx - r, sz = hz - r;
  const line = (p0, p1, n) => ({
    len: Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), steps: 2,
    lenAt() { return this.len; },
    at: t => ({ x: lerp(p0[0], p1[0], t), z: lerp(p0[1], p1[1], t), nx: n[0], nz: n[1] }),
  });
  const arc = (c, n0, n1) => ({
    len: Math.PI * r / 2, steps: 10,
    lenAt: d => Math.PI * (r + d) / 2,
    at: t => {
      const a = t * Math.PI / 2, nx = n0[0] * Math.cos(a) + n1[0] * Math.sin(a), nz = n0[1] * Math.cos(a) + n1[1] * Math.sin(a);
      return { x: c[0] + nx * r, z: c[1] + nz * r, nx, nz };
    },
  });
  const pieces = [
    line([hx, cz + sz], [hx, cz - sz], [1, 0]),      // 0 right side
    arc([sx, cz - sz], [1, 0], [0, -1]),             // 1 far right corner
    line([sx, cz - hz], [-sx, cz - hz], [0, -1]),    // 2 far end
    arc([-sx, cz - sz], [0, -1], [-1, 0]),           // 3 far left corner
    line([-hx, cz - sz], [-hx, cz + sz], [-1, 0]),   // 4 left side
    arc([-sx, cz + sz], [-1, 0], [0, 1]),            // 5 near left corner
    line([-sx, cz + hz], [sx, cz + hz], [0, 1]),     // 6 near end (behind the keeper)
    arc([sx, cz + sz], [0, 1], [1, 0]),              // 7 near right corner
  ];
  let u = 0;
  for (const p of pieces) { p.u0 = u; u += p.len; }
  const total = u;

  // Frames used to sweep the cross-section: closed loop, last = first.
  const frames = [];
  for (const p of pieces) for (let i = 0; i < p.steps; i++) frames.push({ ...p.at(i / p.steps), u: p.u0 + p.len * i / p.steps });
  frames.push({ ...frames[0], u: total });

  const frameAt = u => {
    const w = ((u % total) + total) % total;
    const p = pieces.find(q => w < q.u0 + q.len) || pieces[0];
    return { ...p.at((w - p.u0) / p.len), u: w };
  };
  return { pieces, frames, total, frameAt };
}

const framePoint = (f, d, y) => new THREE.Vector3(f.x + f.nx * d, y, f.z + f.nz * d);

/**
 * Sweeps the profile segment A->B ([d, y] pairs) round the bowl. The visible
 * side is on the left of A->B when outward is to the right and up is up.
 */
function sweep(builder, path, A, B, { color, vA = 0, vB = 1, uScale = 1 } = {}) {
  const nd = -(B[1] - A[1]), ny = B[0] - A[0], nl = Math.hypot(nd, ny);
  const normalAt = f => new THREE.Vector3(f.nx * nd / nl, ny / nl, f.nz * nd / nl);
  for (let i = 0; i < path.frames.length - 1; i++) {
    const f0 = path.frames[i], f1 = path.frames[i + 1];
    const n0 = normalAt(f0), n1 = normalAt(f1);
    builder.quad(
      framePoint(f0, A[0], A[1]), framePoint(f1, A[0], A[1]), framePoint(f1, B[0], B[1]), framePoint(f0, B[0], B[1]),
      n0.clone().add(n1),
      { color, normals: [n0, n1, n1, n0], uvs: [[f0.u * uScale, vA], [f1.u * uScale, vA], [f1.u * uScale, vB], [f0.u * uScale, vB]] },
    );
  }
}

// ----------------------------------------------------------- GLSL: turf ---

/** Shared by the pitch and the grass blades so their colours always agree. */
function turfGLSL() {
  const f = n => n.toFixed(3);
  return /* glsl */`
    float slHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float slNoise(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(slHash(i), slHash(i + vec2(1, 0)), f.x), mix(slHash(i + vec2(0, 1)), slHash(i + vec2(1, 1)), f.x), f.y);
    }
    float slFbm(vec2 p) { return 0.5 * slNoise(p) + 0.3 * slNoise(p * 2.13 + 7.1) + 0.2 * slNoise(p * 4.37 + 3.3); }

    // Turf albedo from a fine and a coarse sample of the grass photo:
    // mowing stripes, large patchiness and wear in the goal mouths.
    vec3 slTurf(vec3 fine, vec3 coarse, vec2 xz, float stripeAA) {
      vec3 g = fine * (0.45 + 2.6 * dot(coarse, vec3(0.3, 0.6, 0.1)));
      float tri = abs(fract(xz.y / ${f(STRIPE * 2)}) - 0.5) * 2.0;
      float stripe = smoothstep(0.5 - stripeAA, 0.5 + stripeAA, tri);
      g *= mix(vec3(0.74, 0.78, 0.74), vec3(1.06, 1.02, 0.94), stripe);
      float patchy = slFbm(xz * 0.045);
      g *= mix(0.80, 1.14, patchy);
      g = mix(g, g * vec3(1.18, 1.04, 0.72), smoothstep(0.55, 0.9, slFbm(xz * 0.11 + 31.0)) * 0.45);
      float zl = ${f(PITCH.length / 2)} - abs(xz.y + ${f(PITCH.length / 2)});
      float wear = (1.0 - smoothstep(0.3, 1.0, length(vec2(xz.x / 4.2, (zl - 1.6) / 3.0)))) * (0.35 + 0.65 * slFbm(xz * 0.9));
      wear = max(wear, (1.0 - smoothstep(0.2, 1.0, length(vec2(xz.x, zl - ${f(-PITCH.spotZ)}) / 1.3))) * 0.6);
      return mix(g, vec3(0.115, 0.125, 0.05) * (0.7 + 0.6 * fine.g * 4.0), wear * 0.42);
    }

    float slBox(vec2 p, vec2 b) { vec2 q = abs(p) - b; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0); }
    // Exact coverage of a pixel of width px by a band of half-width hw at distance d.
    float slBand(float d, float hw, float px) {
      float h = max(px, 1e-4) * 0.5;
      return max(0.0, min(d + h, hw) - max(d - h, -hw)) / (2.0 * h);
    }
    #define SL_LINE(d) slBand(d, ${f(LINE_HALF)}, SL_PX(d))

    // Coverage of the white markings at world xz.
    float slLines(vec2 xz) {
      float x = xz.x, zc = xz.y + ${f(PITCH.length / 2)};
      float zl = ${f(PITCH.length / 2)} - abs(zc);          // distance in from the nearest goal line
      float d, m;
      d = slBox(vec2(x, zc), vec2(${f(PITCH.halfWidth)}, ${f(PITCH.length / 2)})); m = SL_LINE(d);
      d = zc; m = max(m, SL_LINE(d));
      d = length(vec2(x, zc)) - ${f(PITCH.arcRadius)}; m = max(m, SL_LINE(d));
      d = length(vec2(x, zc)); m = max(m, slBand(d, 0.15, SL_PX(d)));
      d = slBox(vec2(x, zl), vec2(${f(PITCH.boxHalfWidth)}, ${f(PITCH.boxDepth)})); m = max(m, SL_LINE(d));
      d = slBox(vec2(x, zl), vec2(${f(PITCH.sixHalfWidth)}, ${f(PITCH.sixDepth)})); m = max(m, SL_LINE(d));
      vec2 spot = vec2(x, zl - ${f(-PITCH.spotZ)});
      d = length(spot); m = max(m, slBand(d, 0.11, SL_PX(d)));
      d = length(spot) - ${f(PITCH.arcRadius)}; m = max(m, SL_LINE(d) * step(${f(PITCH.boxDepth)}, zl));
      d = length(vec2(${f(PITCH.halfWidth)} - abs(x), zl)) - 1.0; m = max(m, SL_LINE(d));
      float inside = step(abs(x), ${f(PITCH.halfWidth + LINE_HALF)}) * step(${f(-LINE_HALF)}, zl);
      return m * inside;
    }
    vec3 slPaint(vec3 turf, float cover) { return mix(turf, vec3(0.80, 0.82, 0.80) * (0.8 + turf.g * 1.2), cover * 0.94); }
  `;
}

// ----------------------------------------------------------------- pitch ---

function buildPitch(group, grass, maxAniso) {
  grass.wrapS = grass.wrapT = THREE.RepeatWrapping;
  grass.colorSpace = THREE.SRGBColorSpace;
  grass.anisotropy = maxAniso;

  // One big quad: grass, markings and the tarmac surround are all shaded
  // analytically, so nothing is layered and nothing can z-fight.
  const b = new Builder();
  const x = PITCH.halfWidth + BOWL.sideGap + 2, z0 = BOWL.endGap + 2, z1 = -PITCH.length - BOWL.endGap - 2;
  const uv = (px, pz) => [px / TURF_TILE, pz / TURF_TILE];
  b.quad(new THREE.Vector3(-x, 0, z0), new THREE.Vector3(x, 0, z0), new THREE.Vector3(x, 0, z1), new THREE.Vector3(-x, 0, z1), UP,
    { uvs: [uv(-x, z0), uv(x, z0), uv(x, z1), uv(-x, z1)] });

  const material = new THREE.MeshStandardMaterial({ map: grass, roughness: 0.86, metalness: 0 });
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSlWorld;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSlWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vSlWorld;
        #define SL_PX(d) fwidth(d)
        ${turfGLSL()}`)
      .replace('#include <map_fragment>', /* glsl */`
        vec2 slXZ = vSlWorld.xz;
        vec3 slFine = texture2D(map, vMapUv).rgb;
        vec3 slCoarse = texture2D(map, vMapUv * 0.19 + vec2(0.37, 0.11)).rgb;
        float slTri = abs(fract(slXZ.y / ${(STRIPE * 2).toFixed(2)}) - 0.5) * 2.0;
        vec3 slCol = slTurf(slFine, slCoarse, slXZ, clamp(fwidth(slTri), 0.004, 0.5));
        slCol = slPaint(slCol, slLines(slXZ));
        // tarmac surround beyond the grass
        float slEdge = slBox(slXZ - vec2(0.0, ${((GRASS_Z0 - PITCH.length - GRASS_Z0) / 2).toFixed(2)}), vec2(${GRASS_X.toFixed(2)}, ${(PITCH.length / 2 + GRASS_Z0).toFixed(2)}));
        vec3 slTarmac = vec3(0.05, 0.052, 0.058) * (0.75 + 0.5 * slFbm(slXZ * 1.7));
        slCol = mix(slCol, slTarmac, smoothstep(-0.03, 0.03, slEdge));
        diffuseColor.rgb *= slCol;`);
  };
  material.customProgramCacheKey = () => 'last-line-pitch';

  const mesh = new THREE.Mesh(b.build(), material);
  mesh.receiveShadow = true;
  mesh.name = 'pitch';
  group.add(mesh);
}

/**
 * Short instanced grass tufts round the near goal mouth, where the camera is
 * close enough to the ground for a flat texture to give itself away.
 */
function buildGrassBlades(group, grass) {
  const rand = makeRandom(7);
  const tuft = new Builder();
  for (let k = 0; k < 2; k++) {
    const a = k * 1.7 + rand() * 3, w = 0.0028, lean = 0.25 + rand() * 0.3;
    const dir = new THREE.Vector3(Math.cos(a), 0, Math.sin(a)), out = new THREE.Vector3(-dir.z, 0, dir.x);
    const base = out.clone().multiplyScalar(0.016 * (k - 0.5));
    const at = (s, h) => base.clone().addScaledVector(dir, s).addScaledVector(out, lean * h * h * 0.02).setY(h);
    const dark = new THREE.Color(0.74, 0.74, 0.74), mid = new THREE.Color(0.95, 0.95, 0.95), tip = new THREE.Color(1.18, 1.18, 1.18);
    const tri = (p, c) => p.forEach((v, i) => { tuft.p.push(v.x, v.y, v.z); tuft.n.push(0, 1, 0); tuft.uv.push(0, 0); tuft.c.push(c[i].r, c[i].g, c[i].b); });
    tri([at(-w, 0), at(w, 0), at(w * 0.7, 0.55)], [dark, dark, mid]);
    tri([at(-w, 0), at(w * 0.7, 0.55), at(-w * 0.7, 0.55)], [dark, mid, mid]);
    tri([at(-w * 0.7, 0.55), at(w * 0.7, 0.55), at(0, 1)], [mid, mid, tip]);
  }

  const area = { x: 6.4, z0: 2.7, z1: -5.2 }, cell = 0.05;
  const matrices = [];
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
  for (let x = -area.x; x < area.x; x += cell) {
    for (let z = area.z1; z < area.z0; z += cell) {
      // shrink to nothing towards the edge of the patch so it has no visible border
      const fade = smooth(area.x, area.x - 2, Math.abs(x)) * smooth(area.z1, area.z1 + 2.5, z) * smooth(area.z0, area.z0 - 0.4, z);
      if (fade < 0.05 || rand() > 0.35 + 0.65 * fade) continue;
      p.set(x + rand() * cell, 0, z + rand() * cell);
      q.setFromAxisAngle(UP, rand() * Math.PI * 2);
      const size = 0.8 + rand() * 0.6;
      s.set(size, (0.02 + rand() * 0.022) * fade, size);
      matrices.push(m.compose(p, q, s).toArray());
    }
  }

  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  material.onBeforeCompile = shader => {
    shader.uniforms.slGrass = { value: grass };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vSlRoot;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSlRoot = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D slGrass;
        varying vec2 vSlRoot;
        #define SL_PX(d) 0.03
        ${turfGLSL()}`)
      .replace('#include <color_fragment>', /* glsl */`#include <color_fragment>
        vec2 slUv = vSlRoot / ${TURF_TILE.toFixed(2)};
        // the root is constant over a blade, so pick the mip levels by hand
        vec3 slFine = textureLod(slGrass, slUv, 6.0).rgb * (0.84 + 0.36 * slHash(vSlRoot * 91.7));
        vec3 slCoarse = textureLod(slGrass, slUv * 0.19 + vec2(0.37, 0.11), 3.0).rgb;
        diffuseColor.rgb *= slPaint(slTurf(slFine, slCoarse, vSlRoot, 0.01), slLines(vSlRoot));`)
      // blades are lit like the ground they grow from, whichever way they face
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal = normalize(vNormal);');
  };
  material.customProgramCacheKey = () => 'last-line-blades';

  const mesh = new THREE.InstancedMesh(tuft.build(), material, matrices.length);
  matrices.forEach((arr, i) => mesh.instanceMatrix.array.set(arr, i * 16));
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  mesh.name = 'grass-blades';
  group.add(mesh);
}

// ----------------------------------------------------------------- goals ---

const NET = { backTop: 2.18, sag: 0.16, ropeSag: 0.1, billow: 0.14, cell: 0.12 };

function tube(p0, p1, radius, segments = 16) {
  const dir = new THREE.Vector3().subVectors(p1, p0), len = dir.length();
  const geo = new THREE.CylinderGeometry(radius, radius, len, segments, 1, true);
  geo.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, dir.normalize()));
  geo.translate((p0.x + p1.x) / 2, (p0.y + p1.y) / 2, (p0.z + p1.z) / 2);
  return geo;
}

/** Posts, crossbar and the rear net supports of one goal, in goal-local space. */
function goalFrameGeometry() {
  const r = GOAL.postRadius, x = GOAL.halfWidth + r, top = GOAL.height + r, V = (a, b, c) => new THREE.Vector3(a, b, c);
  const parts = [];
  for (const s of [-1, 1]) {
    parts.push(tube(V(s * x, -0.05, 0), V(s * x, top, 0), r, 24));
    parts.push(new THREE.SphereGeometry(r, 24, 12).translate(s * x, top, 0));   // rounded elbow
    // free-standing rear pole and the cords that hold the net's top corners up
    const pole = V(s * (x + 0.75), 0, GOAL.depth + 0.95), poleTop = pole.clone().setY(2.6);
    parts.push(tube(pole, poleTop, 0.028, 10));
    parts.push(tube(poleTop, V(s * x, NET.backTop, GOAL.depth), 0.007, 5));
    parts.push(tube(V(s * x, top, 0), V(s * x, NET.backTop, GOAL.depth), 0.006, 5));
    parts.push(tube(V(s * x, 0.012, 0), V(s * x, 0.012, GOAL.depth), 0.012, 6));       // ground bar, side
  }
  parts.push(tube(V(-x, top, 0), V(x, top, 0), r, 24));
  parts.push(tube(V(-x, 0.012, GOAL.depth), V(x, 0.012, GOAL.depth), 0.012, 6));        // ground bar, back
  return mergeGeometries(parts);
}

/**
 * The net of one goal as a single grid mesh: top, back and two sides that
 * share their edges. uv is in metres (the mesh pattern is procedural),
 * `normal` points away from the goal's inside and `aPin` is 0 where the net
 * is tied to the frame or pegged down.
 */
function goalNetGeometry() {
  const hw = GOAL.halfWidth + GOAL.postRadius, zf = GOAL.postRadius, D = GOAL.depth, yF = GOAL.height + GOAL.postRadius;
  const pos = [], nrm = [], uvs = [], pin = [], index = [];
  const centre = new THREE.Vector3(0, 1.1, D * 0.45);
  const panel = (nu, nv, fn) => {
    const base = pos.length / 3;
    for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) {
      const { p, uv } = fn(i / nu, j / nv);
      const n = p.clone().sub(centre).normalize();
      pos.push(p.x, p.y, p.z); nrm.push(n.x, n.y, n.z); uvs.push(uv[0], uv[1]);
      pin.push(smooth(zf, zf + 0.8, p.z) * smooth(0, 0.5, p.y));
    }
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      const a = base + j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1;
      index.push(a, b, d, a, d, c);
    }
  };
  const depthZ = a => zf + a * (D - zf);
  const edgeY = a => lerp(yF, NET.backTop, a);                // height of the side panels' top edge
  const ropeY = s => NET.backTop - NET.ropeSag * (1 - s * s); // top back edge hangs between the cords
  // top: s across (-1..1), a front to back
  panel(36, 10, (u, a) => {
    const s = u * 2 - 1, round = 1 - s * s;
    return { p: new THREE.Vector3(s * hw, edgeY(a) - (NET.sag * Math.sin(Math.PI * a) + NET.ropeSag * a) * round, depthZ(a)), uv: [s * hw, a * D] };
  });
  // back: v from the ground up
  panel(36, 12, (u, v) => {
    const s = u * 2 - 1;
    return { p: new THREE.Vector3(s * hw, v * ropeY(s), D + NET.billow * Math.sin(Math.PI * v) * (1 - s * s)), uv: [s * hw, v * NET.backTop] };
  });
  for (const side of [-1, 1]) {
    panel(10, 12, (a, v) => ({
      p: new THREE.Vector3(side * (hw + 0.09 * Math.sin(Math.PI * a) * Math.sin(Math.PI * v)), v * edgeY(a), depthZ(a)),
      uv: [a * D, v * edgeY(a)],
    }));
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('aPin', new THREE.Float32BufferAttribute(pin, 1));
  geo.setIndex(index);
  return geo;
}

function netMaterial(shared) {
  return shaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    vertexShader: /* glsl */`
      uniform float uTime, uHitPower;
      uniform vec4 uHit;                 // xyz = where the ball struck, w = when
      attribute float aPin;
      varying vec2 vUv;
      #include <fog_pars_vertex>
      void main() {
        vUv = uv;
        vec3 p = position;
        float age = uTime - uHit.w, r = distance(p, uHit.xyz);
        // a bulge where the ball lands, then a ring that runs out and dies away
        float bulge = exp(-r * r * 1.6) * exp(-age * 2.6) * 1.7;
        float ring = cos(r * 6.5 - age * 15.0) * exp(-r * 0.9) * exp(-age * 2.0);
        float hit = uHitPower * step(0.0, age) * smoothstep(0.0, 0.05, age) * (bulge + ring) * 0.2;
        float breeze = 0.012 * sin(uTime * 1.6 + p.x * 2.1 + p.y * 1.3);
        p += normal * aPin * (hit + breeze);
        vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      varying vec2 vUv;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        // box-filtered grid: crisp cords up close, an even veil far away
        const float N = ${(NET.cell / 0.0042).toFixed(1)};
        vec2 g = vUv / ${NET.cell.toFixed(3)};
        vec2 w = max(abs(dFdx(g)), abs(dFdy(g))) + 0.002;
        vec2 a = g + 0.5 * w, b = g - 0.5 * w;
        vec2 i = (floor(a) + min(fract(a) * N, 1.0) - floor(b) - min(fract(b) * N, 1.0)) / (N * w);
        float cover = 1.0 - (1.0 - i.x) * (1.0 - i.y);
        float tone = 0.62 + 0.2 * sin(vUv.y * 2.3 + vUv.x * 0.7);
        gl_FragColor = vec4(vec3(0.95, 0.97, 1.0) * tone, clamp(cover, 0.0, 1.0) * 0.92);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  }, { uTime: shared.time, uHit: shared.netHit, uHitPower: shared.netPower });
}

function buildGoals(group, shared) {
  const far = new THREE.Matrix4().makeRotationY(Math.PI).setPosition(0, 0, -PITCH.length);
  const frameGeo = goalFrameGeometry(), netGeo = goalNetGeometry().toNonIndexed();
  const withPin = (near, away) => {
    const merged = mergeGeometries([near, away]);
    const pin = near.attributes.aPin.array;
    merged.setAttribute('aPin', new THREE.Float32BufferAttribute([...pin, ...pin], 1));
    return merged;
  };

  const frame = new THREE.Mesh(
    mergeGeometries([frameGeo, frameGeo.clone().applyMatrix4(far)]),
    new THREE.MeshStandardMaterial({ color: 0xd9dbde, roughness: 0.34, metalness: 0.05 }),
  );
  frame.castShadow = frame.receiveShadow = true;
  frame.name = 'goal-frames';

  const net = new THREE.Mesh(withPin(netGeo, netGeo.clone().applyMatrix4(far)), netMaterial(shared));
  net.renderOrder = 2;
  net.name = 'goal-nets';
  group.add(frame, net);
}

// -------------------------------------------------------------- textures ---

/** One 9 m bay of one seating row: an aisle step, then plastic seats. */
function seatTexture() {
  const [c, g] = makeCanvas(128, 32);
  g.fillStyle = '#4b4e55'; g.fillRect(0, 0, 128, 32);
  g.fillStyle = '#143d7a'; g.fillRect(15, 3, 113, 20);
  g.fillStyle = '#1d59ad'; g.fillRect(15, 3, 113, 7);
  g.fillStyle = '#0c1a30';
  for (let x = 15; x < 128; x += 8) g.fillRect(x, 3, 1, 20);
  g.fillStyle = '#6d7078'; g.fillRect(0, 0, 14, 32);
  g.fillStyle = '#c9b037'; g.fillRect(0, 27, 14, 3);
  return canvasTexture(c, { repeat: true });
}

const BOARD_WORDS = [
  { text: 'LAST LINE', bg: '#0b3f9c', fg: '#ffffff' },
  { text: 'KEEP IT OUT', bg: '#f2f4f7', fg: '#0b2f78' },
  { text: 'SAFE HANDS', bg: '#07090d', fg: '#ffd23c' },
  { text: 'MERIDIAN DIVISION', bg: '#0a6d5c', fg: '#eafff8' },
];

/** The LED strip shared by the pitch-side boards and the ribbon on the tier. */
function boardTexture() {
  const W = 2048, H = 128, n = BOARD_WORDS.length, [c, g] = makeCanvas(W, H);
  const squeeze = (W / BOARD_LEN) / (H / 0.9);       // canvas is narrower than the board it covers
  BOARD_WORDS.forEach((b, i) => {
    const x0 = i * W / n, w = W / n;
    g.fillStyle = b.bg; g.fillRect(x0, 0, w, H);
    g.fillStyle = b.fg; g.globalAlpha = 0.85; g.fillRect(x0 + 6, 8, w - 12, 5); g.fillRect(x0 + 6, H - 13, w - 12, 5); g.globalAlpha = 1;
    g.save();
    g.translate(x0 + w / 2, H / 2 + 4); g.scale(squeeze, 1);
    g.font = '900 84px "Arial Black", Arial, Helvetica, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    const tw = g.measureText(b.text).width, fit = Math.min(1, (w / squeeze - 60) / tw);
    g.scale(fit, 1); g.fillText(b.text, 0, 0);
    g.restore();
  });
  const tex = canvasTexture(c, { repeat: true });
  tex.anisotropy = 8;
  return tex;
}

function screenTexture() {
  const [c, g] = makeCanvas(512, 192);
  const grad = g.createLinearGradient(0, 0, 0, 192);
  grad.addColorStop(0, '#0d2f7a'); grad.addColorStop(1, '#061433');
  g.fillStyle = grad; g.fillRect(0, 0, 512, 192);
  g.fillStyle = '#ffffff'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = '900 78px "Arial Black", Arial, sans-serif'; g.fillText('LAST LINE', 256, 78);
  g.fillStyle = '#ffd23c'; g.fillRect(60, 124, 392, 4);
  g.font = '700 30px Arial, sans-serif'; g.fillText('MERIDIAN DIVISION', 256, 156);
  return canvasTexture(c);
}

/** A bank of sixteen floodlight lamps in a black housing. */
function lampTexture() {
  const [c, g] = makeCanvas(256, 64);
  g.fillStyle = '#010101'; g.fillRect(0, 0, 256, 64);
  for (let i = 0; i < 8; i++) for (let j = 0; j < 2; j++) {
    const x = 16 + i * 32, y = 16 + j * 32, grad = g.createRadialGradient(x, y, 2, x, y, 13);
    grad.addColorStop(0, '#ffffff'); grad.addColorStop(0.7, '#e8eeff'); grad.addColorStop(1, 'rgba(120,130,150,0)');
    g.fillStyle = grad; g.beginPath(); g.arc(x, y, 13, 0, Math.PI * 2); g.fill();
  }
  return canvasTexture(c);
}

const FAN = { cellW: 48, cellH: 128, height: 2.1, poses: 4 };

/**
 * Four supporters side by side: seated, standing, arms up, scarf held up.
 * Channels are data, not colour: R = shading, G = shirt mask, B = skin mask.
 */
function fanAtlas() {
  const { cellW, cellH, height, poses } = FAN, S = cellH / height, [c, g] = makeCanvas(cellW * poses, cellH);
  const ink = (kind, shade) => { g.fillStyle = g.strokeStyle = `rgb(${shade},${kind === 'shirt' ? 255 : 0},${kind === 'skin' ? 255 : 0})`; };
  for (let pose = 0; pose < poses; pose++) {
    const cx = cellW * (pose + 0.5), X = m => cx + m * S, Y = m => cellH - m * S;
    const rect = (x0, y0, x1, y1) => g.fillRect(X(x0), Y(y1), (x1 - x0) * S, (y1 - y0) * S);
    const disc = (x, y, r) => { g.beginPath(); g.arc(X(x), Y(y), r * S, 0, Math.PI * 2); g.fill(); };
    const limb = (x0, y0, x1, y1, w) => { g.lineWidth = w * S; g.lineCap = 'round'; g.beginPath(); g.moveTo(X(x0), Y(y0)); g.lineTo(X(x1), Y(y1)); g.stroke(); };
    const lift = pose === 0 ? 0 : 0.42;                    // standing bodies sit higher in the cell
    ink('legs', 95);
    if (pose === 0) { rect(-0.22, 0, -0.05, 0.5); rect(0.05, 0, 0.22, 0.5); rect(-0.24, 0.42, 0.24, 0.6); }
    else { rect(-0.2, 0, -0.03, 0.95); rect(0.03, 0, 0.2, 0.95); }
    ink('shirt', 240); rect(-0.24, 0.55 + lift, 0.24, 1.06 + lift);
    ink('shirt', 205); disc(-0.2, 1.02 + lift, 0.09); disc(0.2, 1.02 + lift, 0.09);
    if (pose < 2) {
      limb(-0.29, 1.0 + lift, -0.3, 0.66 + lift, 0.11); limb(0.29, 1.0 + lift, 0.3, 0.66 + lift, 0.11);
      ink('skin', 225); disc(-0.3, 0.6 + lift, 0.055); disc(0.3, 0.6 + lift, 0.055);
    } else {
      limb(-0.26, 1.02 + lift, -0.34, 1.52 + lift, 0.11); limb(0.26, 1.02 + lift, 0.34, 1.52 + lift, 0.11);
      ink('skin', 225); limb(-0.34, 1.5 + lift, -0.36, 1.62 + lift, 0.09); limb(0.34, 1.5 + lift, 0.36, 1.62 + lift, 0.09);
    }
    ink('skin', 235); rect(-0.05, 1.04 + lift, 0.05, 1.12 + lift); disc(0, 1.2 + lift, 0.115);
    ink('legs', 55); g.beginPath(); g.arc(X(0), Y(1.22 + lift), 0.118 * S, Math.PI, 0); g.fill();
    if (pose === 3) { ink('shirt', 255); rect(-0.46, 1.96, 0.46, 2.09); ink('shirt', 150); rect(-0.14, 1.96, 0.14, 2.09); }
  }
  return canvasTexture(c, { srgb: false });
}

// ------------------------------------------------------------- the bowl ---

/** Concrete, steel and paint: everything about the stands that is not seats or lights. */
function buildStands(group, path, textures) {
  const B = BOWL, col = h => new THREE.Color(h);
  const tiers = new Builder(), shell = new Builder(), ribbon = new Builder();
  const uSeat = B.aisles / path.total, rows = t => (t.d1 - t.d0) / B.rowDepth;

  sweep(tiers, path, [B.lower.d0, B.lower.y0], [B.lower.d1, B.lower.y1], { uScale: uSeat, vB: rows(B.lower) });
  sweep(tiers, path, [B.upper.d0, B.upper.y0], [B.upper.d1, B.upper.y1], { uScale: uSeat, vB: rows(B.upper) });

  const blue = col(KITS.home.shirt).multiplyScalar(0.55);
  sweep(shell, path, [0, 0], [0, B.wallTop - 0.25], { color: blue });                          // pitch-side wall
  sweep(shell, path, [0, B.wallTop - 0.25], [0, B.wallTop + 0.9], { color: col(0xd9dde4) });   // its white rail band
  sweep(shell, path, [0, B.wallTop + 0.9], [0.25, B.wallTop + 0.9], { color: col(0x8a8f99) });
  sweep(shell, path, [B.lower.d1, B.lower.y1], [B.lower.d1, B.fasciaY], { color: col(0x08090c) });      // concourse shadow
  sweep(shell, path, [B.lower.d1, B.fasciaY], [B.upper.d0, B.fasciaY], { color: col(0x2a2d33) });       // soffit
  sweep(shell, path, [B.upper.d0, B.upper.y0], [B.upper.d0, B.upper.y0 + 0.9], { color: col(0xcfd4dc) }); // upper parapet
  sweep(shell, path, [B.upper.d1, B.upper.y1], [B.upper.d1, B.backTop], { color: col(0x1b2330) });      // back wall
  sweep(shell, path, [B.upper.d1, B.backTop], [B.roofFront, B.roofFrontY], { color: col(0x565c68) });   // roof underside
  sweep(shell, path, [B.roofFront, B.roofFrontY], [B.roofFront, B.roofFrontY + B.roofThick], { color: col(0xb9c0cc) });
  sweep(shell, path, [B.roofFront, B.roofFrontY + B.roofThick], [B.outer, B.backTop + 1.2], { color: col(0x30343c) });
  sweep(shell, path, [B.outer, B.backTop + 1.2], [B.outer, 0], { color: col(0x20242c) });

  // LED ribbon on the face of the upper tier (u reversed so the text reads from the pitch)
  sweep(ribbon, path, [B.upper.d0, B.fasciaY], [B.upper.d0, B.upper.y0], { uScale: -12 / path.total });

  // roof trusses, vomitories, towers
  const steel = col(0x3b4150);
  for (let u = 0; u < path.total - 1; u += path.total / 48) {
    const f = path.frameAt(u);
    shell.beam(framePoint(f, B.upper.d1, B.backTop - 1.1), framePoint(f, B.roofFront + 0.4, B.roofFrontY - 0.45), 0.5, 1.5, steel);
  }
  const dark = col(0x030405);
  for (const tier of [B.lower, B.upper]) {
    for (let k = 0; k < B.aisles; k += 3) {
      const u = (k + 1.5) * path.total / B.aisles, slope = (tier.y1 - tier.y0) / (tier.d1 - tier.d0);
      const d = lerp(tier.d0, tier.d1, 0.42), f0 = path.frameAt(u - 1.5), f1 = path.frameAt(u + 1.5);
      const y = tier.y0 + (d - tier.d0) * slope + 0.3;
      shell.quad(framePoint(f0, d, y), framePoint(f1, d, y), framePoint(f1, d + 2.6, y + 2.6 * slope), framePoint(f0, d + 2.6, y + 2.6 * slope),
        new THREE.Vector3(-f0.nx * slope, 1, -f0.nz * slope).normalize(), { color: dark });
    }
  }
  for (const corner of [1, 3, 5, 7]) {
    const f = path.frameAt(path.pieces[corner].u0 + path.pieces[corner].len / 2);
    shell.beam(framePoint(f, 49.5, 0), framePoint(f, 49.5, 58), 2.0, 2.0, col(0x2a2e36));
    shell.beam(framePoint(f, 48.8, 45), framePoint(f, 48.8, 58.4), 13.5, 0.6, col(0x14161a));
  }
  buildPitchSideProps(shell);

  const lit = new THREE.Mesh(tiers.build(), new THREE.MeshLambertMaterial({ map: textures.seats }));
  lit.name = 'tiers';
  const structure = new THREE.Mesh(shell.build(), new THREE.MeshLambertMaterial({ vertexColors: true }));
  structure.name = 'stands';
  const led = new THREE.Mesh(ribbon.build(), textures.ribbonMaterial);
  led.name = 'ribbon';
  group.add(lit, structure, led);
}

/** Corner flags and the dark casings of the LED boards. */
function buildPitchSideProps(shell) {
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const pole = new THREE.Color(0xe8e8e0), flag = new THREE.Color(0xe7c531);
  for (const sx of [-1, 1]) for (const z of [0, -PITCH.length]) {
    const x = sx * PITCH.halfWidth, away = z === 0 ? -1 : 1;
    shell.beam(V(x, 0, z), V(x, 1.5, z), 0.035, 0.035, pole);
    for (const n of [1, -1]) {
      shell.quad(V(x, 1.5, z), V(x, 1.16, z), V(x - sx * 0.38, 1.3, z + away * 0.1), V(x - sx * 0.38, 1.36, z + away * 0.1), V(0, 0, n), { color: flag });
    }
  }
  const casing = new THREE.Color(0x050608);
  for (const b of boardRuns()) {
    const back = b.normal.clone().multiplyScalar(-0.09);
    shell.beam(b.left.clone().add(back).setY(0.5), b.right.clone().add(back).setY(0.5), 0.14, 1.0, casing);
  }
}

/** Where the pitch-side LED boards stand; left/right as seen from the pitch. */
function boardRuns() {
  const V = (x, z) => new THREE.Vector3(x, 0, z), zEnd = 4.6, zFar = -PITCH.length - zEnd, half = 31;
  return [
    { left: V(BOARD_X, -PITCH.length + 2), right: V(BOARD_X, -2), normal: new THREE.Vector3(-1, 0, 0) },
    { left: V(-BOARD_X, -2), right: V(-BOARD_X, -PITCH.length + 2), normal: new THREE.Vector3(1, 0, 0) },
    { left: V(-half, zFar), right: V(half, zFar), normal: new THREE.Vector3(0, 0, 1) },
    { left: V(half, zEnd), right: V(-half, zEnd), normal: new THREE.Vector3(0, 0, -1) },
  ];
}

function buildBoards(group, path, textures) {
  const b = new Builder();
  let u = 0;
  for (const run of boardRuns()) {
    const len = run.left.distanceTo(run.right) / BOARD_LEN;
    b.quad(run.left.clone().setY(0.04), run.right.clone().setY(0.04), run.right.clone().setY(0.96), run.left.clone().setY(0.96), run.normal,
      { uvs: [[u, 0], [u + len, 0], [u + len, 1], [u, 1]] });
    u += len + 0.31;
  }
  const boards = new THREE.Mesh(b.build(), textures.boardMaterial);
  boards.name = 'led-boards';

  // big screens under the roof at both ends
  const s = new Builder();
  for (const piece of [2, 6]) {
    const p = path.pieces[piece], mid = p.u0 + p.len / 2, f0 = path.frameAt(mid + 11), f1 = path.frameAt(mid - 11), d = BOWL.upper.d1 - 0.6;
    s.quad(framePoint(f0, d, 31.6), framePoint(f1, d, 31.6), framePoint(f1, d, 36.4), framePoint(f0, d, 36.4), new THREE.Vector3(-f0.nx, 0, -f0.nz));
  }
  const screens = new THREE.Mesh(s.build(), new THREE.MeshBasicMaterial({ map: textures.screen, color: new THREE.Color(1.5, 1.5, 1.5) }));
  screens.name = 'screens';
  group.add(boards, screens);
}

// ----------------------------------------------------------------- crowd ---

/** Walks every seat of the bowl, calling visit(seat) for the occupied ones. */
function forEachSeat(path, rand, visit) {
  const B = BOWL, aisle = path.total / B.aisles;
  const away = { u0: path.pieces[1].u0 - 6, u1: path.pieces[2].u0 + 15 };     // far right corner
  [B.lower, B.upper].forEach((tier, tierIndex) => {
    const rowCount = Math.floor((tier.d1 - tier.d0 - 0.6) / B.rowDepth);
    for (let row = 0; row < rowCount; row++) {
      const d = tier.d0 + 0.8 + row * B.rowDepth, depth = row / (rowCount - 1);
      const y = tier.y0 + (d - tier.d0) * (tier.y1 - tier.y0) / (tier.d1 - tier.d0) - 0.12;
      const inVomitory = depth > 0.36 && depth < 0.52;
      for (const piece of path.pieces) {
        const n = Math.floor(piece.lenAt(d) / B.seatWidth);
        for (let i = 0; i < n; i++) {
          const t = (i + 0.5) / n, u = piece.u0 + t * piece.len, bay = u / aisle;
          if (bay % 1 < 1.05 / aisle) continue;                                     // stairs
          if (inVomitory && Math.floor(bay) % 3 === 1 && Math.abs(bay % 1 - 0.5) < 2.1 / aisle) continue;
          const gap = Math.min(Math.abs(u - away.u0), Math.abs(u - away.u1));
          if (gap < 2.2 || rand() < 0.045) continue;                                // segregation gap, empty seats
          const f = piece.at(t);
          visit({ x: f.x + f.nx * d, y, z: f.z + f.nz * d, nx: f.nx, nz: f.nz, u, depth, tier: tierIndex, away: u > away.u0 && u < away.u1 });
        }
      }
    }
  });
}

function pickShirt(rand, away, out) {
  const r = rand(), kit = away ? KITS.away : KITS.home;
  if (r < (away ? 0.74 : 0.6)) out.set(kit.shirt).offsetHSL((rand() - 0.5) * 0.02, 0, (rand() - 0.5) * 0.1);
  else if (r < (away ? 0.84 : 0.76)) out.set(away ? 0x16181d : 0xe9edf2);
  else out.setHSL(rand(), 0.15 + rand() * 0.25, 0.08 + rand() * 0.3);        // coats and jackets
  return out;
}

function buildCrowd(group, path, textures, shared) {
  const rand = makeRandom(1234), color = new THREE.Color();
  const pos = [], dir = [], shirt = [], misc = [], seats = [];
  forEachSeat(path, rand, s => {
    pos.push(s.x, s.y, s.z); dir.push(s.nx, s.nz);
    pickShirt(rand, s.away, color);
    shirt.push(color.r * 255, color.g * 255, color.b * 255);
    // floodlight falls off towards the back of each tier, under the overhang and the roof
    const light = s.tier === 0 ? lerp(1.0, 0.72, s.depth) * (s.depth > 0.8 ? 0.6 : 1) : lerp(0.95, 0.5, s.depth);
    misc.push(rand() * 255, rand() * 255, rand() * 255, light * 255);
    seats.push(s);
  });

  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  geo.setAttribute('iPos', new THREE.InstancedBufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('iDir', new THREE.InstancedBufferAttribute(new Float32Array(dir), 2));
  geo.setAttribute('iShirt', new THREE.InstancedBufferAttribute(new Uint8Array(shirt), 3, true));
  geo.setAttribute('iMisc', new THREE.InstancedBufferAttribute(new Uint8Array(misc), 4, true));
  geo.instanceCount = seats.length;

  const material = shaderMaterial({
    vertexShader: /* glsl */`
      uniform float uTime, uHype;
      attribute vec3 iPos, iShirt;
      attribute vec2 iDir;
      attribute vec4 iMisc;            // seed, phase, second seed, light
      varying vec2 vUv;
      varying vec3 vShirt, vSkin;
      varying float vLight;
      #include <fog_pars_vertex>
      void main() {
        float seed = iMisc.x, phase = iMisc.y * 6.283;
        // each fan joins in at their own level of excitement
        float excited = clamp((uHype * 1.3 - seed * 0.9) * 4.0, 0.0, 1.0);
        float beat = sin(uTime * 7.2 + phase * 0.35 + iPos.x * 0.05);
        float fidget = sin(uTime * (0.3 + seed * 0.4) + phase);
        float pose = iMisc.z > 0.8 ? 1.0 : 0.0;                         // some always stand
        if (iMisc.z < 0.03 && fidget > 0.6) pose = 2.0;                 // the odd idle cheer
        if (excited > 0.02) pose = iMisc.z < 0.12 ? 3.0 : (beat > -0.2 ? 2.0 : 1.0);
        float jump = excited * abs(beat) * 0.3 + 0.012 * sin(uTime * 1.3 + phase);
        vec3 side = vec3(-iDir.y, 0.0, iDir.x);
        vec3 p = iPos + side * (position.x * ${(FAN.cellW / FAN.cellH * FAN.height).toFixed(3)} + 0.02 * fidget)
               + vec3(0.0, position.y * ${FAN.height.toFixed(2)} + jump, 0.0);
        vUv = vec2((uv.x + pose) / ${FAN.poses.toFixed(1)}, uv.y);
        vShirt = iShirt;
        vSkin = mix(vec3(0.78, 0.55, 0.42), vec3(0.30, 0.19, 0.13), step(0.6, fract(seed * 7.3)) * fract(seed * 3.1));
        vLight = iMisc.w * (1.0 + 0.25 * excited);
        vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D uAtlas;
      varying vec2 vUv;
      varying vec3 vShirt, vSkin;
      varying float vLight;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        vec4 t = texture2D(uAtlas, vUv);
        // far away the figure melts into its mipmaps; keep it solid rather than let it vanish
        float texels = length(fwidth(vUv * vec2(${(FAN.cellW * FAN.poses).toFixed(1)}, ${FAN.cellH.toFixed(1)})));
        if (t.a < mix(0.5, 0.2, clamp((texels - 5.0) / 16.0, 0.0, 1.0))) discard;
        vec3 m = min(t.rgb / max(t.a, 0.02), 1.0);
        vec3 col = mix(mix(vec3(0.05, 0.055, 0.07), vShirt, m.g), vSkin, m.b) * m.r * vLight * 1.15;
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  }, { uTime: shared.time, uHype: shared.hype, uAtlas: { value: textures.fans } });

  const crowd = new THREE.Mesh(geo, material);
  crowd.frustumCulled = false;
  crowd.name = 'crowd';
  group.add(crowd);
  return seats;
}

/** Big flags that come out as the noise rises (a few wave all night). */
function buildFlags(group, seats, shared) {
  const rand = makeRandom(99), W = 2.6, H = 1.7, POLE = 3.6, nx = 8, ny = 3;
  const pos = [], uv = [], kind = [], index = [];
  const grid = (x0, x1, y0, y1, cols, rws, k) => {
    const base = pos.length / 3;
    for (let j = 0; j <= rws; j++) for (let i = 0; i <= cols; i++) {
      pos.push(lerp(x0, x1, i / cols), lerp(y0, y1, j / rws), 0); uv.push(i / cols, j / rws); kind.push(k);
    }
    for (let j = 0; j < rws; j++) for (let i = 0; i < cols; i++) {
      const a = base + j * (cols + 1) + i;
      index.push(a, a + 1, a + cols + 2, a, a + cols + 2, a + cols + 1);
    }
  };
  grid(-0.03, 0.03, 0, POLE, 1, 1, 0);
  grid(0, W, POLE - H, POLE, nx, ny, 1);

  const iPos = [], iData = [];
  const front = seats.filter(s => s.depth < 0.5), count = 110;
  for (let i = 0; i < count; i++) {
    const s = front[Math.floor(rand() * front.length)];
    iPos.push(s.x, s.y, s.z);
    iData.push(s.nx, s.nz, rand(), s.away ? 1 : 0);
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));
  geo.setIndex(index);
  geo.setAttribute('iPos', new THREE.InstancedBufferAttribute(new Float32Array(iPos), 3));
  geo.setAttribute('iData', new THREE.InstancedBufferAttribute(new Float32Array(iData), 4));
  geo.instanceCount = count;

  const c = h => { const k = new THREE.Color(h); return `vec3(${k.r.toFixed(3)}, ${k.g.toFixed(3)}, ${k.b.toFixed(3)})`; };
  const material = shaderMaterial({
    side: THREE.DoubleSide,
    vertexShader: /* glsl */`
      uniform float uTime, uHype;
      attribute vec3 iPos;
      attribute vec4 iData;            // facing xz, seed, away?
      attribute float aKind;           // 0 pole, 1 cloth
      varying vec2 vUv;
      varying float vKind, vAway, vSeed, vShade;
      #include <fog_pars_vertex>
      void main() {
        float seed = iData.z;
        float show = seed < 0.22 ? 1.0 : smoothstep(seed * 0.75, seed * 0.75 + 0.12, uHype);
        vec3 p = position;
        float ripple = sin(p.x * 3.2 - uTime * (6.0 + seed * 3.0) + seed * 40.0);
        p.z += aKind * ripple * 0.22 * p.x / ${W.toFixed(1)};
        p.y -= aKind * 0.12 * p.x * (1.0 - 0.6 * uHype);
        float swing = sin(uTime * (1.5 + seed) + seed * 50.0) * (0.3 + 0.5 * uHype);
        p.xy = mat2(cos(swing), sin(swing), -sin(swing), cos(swing)) * p.xy;
        p *= show;
        vec3 side = vec3(-iData.y, 0.0, iData.x);
        vec3 world = iPos + vec3(0.0, 1.1, 0.0) + side * p.x + vec3(0.0, p.y, 0.0) - vec3(iData.x, 0.0, iData.y) * (p.z + 0.4);
        vUv = uv; vKind = aKind; vAway = iData.w; vSeed = seed; vShade = 0.8 + 0.2 * ripple * aKind;
        vec4 mvPosition = modelViewMatrix * vec4(world, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      varying vec2 vUv;
      varying float vKind, vAway, vSeed, vShade;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        vec3 a = mix(${c(KITS.home.shirt)}, ${c(KITS.away.shirt)}, vAway);
        vec3 b = mix(${c(KITS.home.shorts)}, ${c(KITS.away.shorts)}, vAway);
        float pattern = vSeed < 0.4 ? step(0.5, fract(vUv.y * 2.5)) : (vSeed < 0.7 ? step(0.5, vUv.x) : step(0.5, fract(vUv.x * 2.0 + vUv.y)));
        vec3 col = mix(vec3(0.5), mix(a, b, pattern), vKind) * vShade;
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
  }, { uTime: shared.time, uHype: shared.hype });

  const flags = new THREE.Mesh(geo, material);
  flags.frustumCulled = false;
  flags.name = 'flags';
  group.add(flags);
}

/** Camera-phone flashes: points in the crowd that blink, more often with hype. */
function buildSparkles(group, seats, shared, renderer) {
  const rand = makeRandom(5), count = 4000, pos = [], seed = [];
  for (let i = 0; i < count; i++) {
    const s = seats[Math.floor(rand() * seats.length)];
    pos.push(s.x, s.y + 1.45, s.z); seed.push(rand());
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('aSeed', new THREE.Float32BufferAttribute(seed, 1));
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { uTime: shared.time, uHype: shared.hype, uSize: { value: 3.2 * renderer.getPixelRatio() } },
    vertexShader: /* glsl */`
      uniform float uTime, uHype, uSize;
      attribute float aSeed;
      varying float vOn;
      void main() {
        float slot = floor(uTime * 9.0 + aSeed * 37.0);
        float roll = fract(sin(slot * 12.9898 + aSeed * 78.233) * 43758.5453);
        vOn = step(1.0 - (0.004 + 0.07 * uHype * uHype), roll);
        gl_Position = vOn > 0.5 ? projectionMatrix * modelViewMatrix * vec4(position, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
        gl_PointSize = uSize;
      }`,
    fragmentShader: /* glsl */`
      varying float vOn;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        gl_FragColor = vec4(vec3(3.0, 3.1, 3.4) * smoothstep(0.5, 0.1, d), 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const points = new THREE.Points(geo, material);
  points.frustumCulled = false;
  points.name = 'phone-flashes';
  group.add(points);
}

// ---------------------------------------------------------- floodlights ---

/** Lamp banks along the roof edge and on the four corner towers, plus their haze. */
function buildFloodlights(group, path, textures) {
  const lamps = [], glows = [];
  const m = new THREE.Matrix4(), X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
  const addBank = (f, d, y, tilt, w, h) => {
    Z.set(-f.nx * Math.cos(tilt), -Math.sin(tilt), -f.nz * Math.cos(tilt));
    X.set(-f.nz, 0, f.nx); Y.crossVectors(Z, X);
    const p = framePoint(f, d, y);
    lamps.push(m.makeBasis(X, Y, Z).scale(new THREE.Vector3(w, h, 1)).setPosition(p).toArray());
    return p;
  };
  const bays = 56;
  for (let i = 0; i < bays; i++) {
    const p = addBank(path.frameAt((i + 0.5) * path.total / bays), BOWL.roofFront - 0.5, BOWL.roofFrontY - 0.5, 0.6, 4.4, 1.1);
    glows.push(p.x, p.y, p.z, 7, 0.5);
  }
  for (const corner of [1, 3, 5, 7]) {
    const f = path.frameAt(path.pieces[corner].u0 + path.pieces[corner].len / 2);
    for (let row = 0; row < 4; row++) addBank(f, 48.4, 47 + row * 3.1, 0.3, 12.5, 2.8);
    const p = framePoint(f, 47.5, 51.6);
    glows.push(p.x, p.y, p.z, 20, 1.0, p.x, p.y, p.z, 70, 0.22);
  }

  const banks = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshBasicMaterial({ map: textures.lamps, color: new THREE.Color(7, 7.4, 8), fog: false }),
    lamps.length,
  );
  lamps.forEach((arr, i) => banks.instanceMatrix.array.set(arr, i * 16));
  banks.frustumCulled = false;
  banks.name = 'floodlight-lamps';

  // haze: camera-facing soft discs, additive
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  geo.setAttribute('iGlow', new THREE.InstancedBufferAttribute(new Float32Array(glows), 5));
  // (a 5-wide attribute is not valid GLSL; split it)
  const data = new Float32Array(glows), n = data.length / 5, centre = new Float32Array(n * 3), size = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { centre.set(data.subarray(i * 5, i * 5 + 3), i * 3); size.set(data.subarray(i * 5 + 3, i * 5 + 5), i * 2); }
  geo.deleteAttribute('iGlow');
  geo.setAttribute('iCentre', new THREE.InstancedBufferAttribute(centre, 3));
  geo.setAttribute('iSize', new THREE.InstancedBufferAttribute(size, 2));
  geo.instanceCount = n;
  const haze = new THREE.Mesh(geo, new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */`
      attribute vec3 iCentre;
      attribute vec2 iSize;            // radius in metres, strength
      varying vec2 vP;
      varying float vStrength;
      void main() {
        vP = position.xy; vStrength = iSize.y;
        vec4 mv = modelViewMatrix * vec4(iCentre, 1.0);
        mv.xy += position.xy * iSize.x;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */`
      varying vec2 vP;
      varying float vStrength;
      void main() {
        float r = length(vP);
        float glow = pow(max(0.0, 1.0 - r), 3.0) * 0.55 + exp(-r * r * 40.0) * 0.6;
        gl_FragColor = vec4(vec3(0.82, 0.90, 1.0) * glow * vStrength, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }));
  haze.frustumCulled = false;
  haze.renderOrder = 3;
  haze.name = 'floodlight-haze';
  group.add(banks, haze);
}

/** Tightens a directional light's shadow camera round an axis-aligned box. */
function fitShadowCamera(light, min, max) {
  const view = new THREE.Matrix4().lookAt(light.position, light.target.position, UP).setPosition(light.position).invert();
  const lo = new THREE.Vector3(Infinity, Infinity, Infinity), hi = lo.clone().negate(), p = new THREE.Vector3();
  for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) {
    p.set(x, y, z).applyMatrix4(view); lo.min(p); hi.max(p);
  }
  const cam = light.shadow.camera;
  cam.left = lo.x - 0.3; cam.right = hi.x + 0.3; cam.bottom = lo.y - 0.3; cam.top = hi.y + 0.3;
  cam.near = Math.max(0.5, -hi.z - 3); cam.far = -lo.z + 3;
  cam.updateProjectionMatrix();
}

/**
 * The real lights. Four directional "towers" give the cross-lit look of a
 * floodlit ground; only the key (front right, behind the keeper's right
 * shoulder) casts shadows, fitted tightly round the penalty area action.
 */
function buildLights(group) {
  const add = (x, z, intensity) => {
    const light = new THREE.DirectionalLight(FLOOD_COLOR, intensity);
    light.position.set(x, 40, z);
    light.target.position.set(0, 0, z > 0 ? -9 : -30);
    group.add(light, light.target);
    return light;
  };
  const key = add(34, 22, 2.3);
  const fill = add(-36, 20, 1.7);
  const rimRight = add(40, -84, 1.0), rimLeft = add(-40, -84, 1.0);

  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.03;
  key.shadow.radius = 2.5;
  fitShadowCamera(key, new THREE.Vector3(-9, 0, -18), new THREE.Vector3(9, 3.4, 4));

  // sky glow from above, green bounce off the pitch from below
  const ambient = new THREE.HemisphereLight(0x54617c, 0x2c4a2a, 0.75);
  group.add(ambient);
  return { key, fill, rimRight, rimLeft, ambient };
}

// ------------------------------------------------------------------- sky ---

function buildSky(group) {
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(470, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false,
      vertexShader: /* glsl */`
        varying vec3 vDir;
        void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        varying vec3 vDir;
        float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
        void main() {
          vec3 d = normalize(vDir);
          float up = clamp(d.y, 0.0, 1.0);
          // light spilling out of the ground lifts the sky near the roof line
          vec3 col = mix(vec3(0.030, 0.038, 0.058), vec3(0.003, 0.004, 0.009), pow(up, 0.42));
          vec2 q = d.xz / (d.y + 0.35) * 2.2;
          float cloud = 0.55 * n(q) + 0.3 * n(q * 2.3 + 4.0) + 0.15 * n(q * 5.1);
          col += vec3(0.020, 0.022, 0.027) * smoothstep(0.42, 0.8, cloud) * (1.0 - up * 0.7);
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    }),
  );
  sky.position.set(0, -10, -PITCH.length / 2);
  sky.renderOrder = -10;
  sky.frustumCulled = false;
  sky.name = 'sky';
  group.add(sky);
}

// ------------------------------------------------------------- assembly ---

export async function createStadium(ctx) {
  THREE = ctx.THREE;
  WHITE = new THREE.Color(1, 1, 1);
  UP = new THREE.Vector3(0, 1, 0);
  const { renderer, scene, textureLoader, assets } = ctx;

  const group = new THREE.Group();
  group.name = 'stadium';
  const shared = {
    time: { value: 0 },
    hype: { value: 0 },
    netHit: { value: new THREE.Vector4(0, 0, 0, -100) },
    netPower: { value: 0 },
  };
  let hypeTarget = 0;

  const grass = await textureLoader.loadAsync(assets + 'textures/grass.jpg');
  const board = boardTexture();
  const textures = {
    seats: seatTexture(), fans: fanAtlas(), lamps: lampTexture(), screen: screenTexture(),
    boardMaterial: new THREE.MeshBasicMaterial({ map: board, color: new THREE.Color(1.45, 1.45, 1.45) }),
    ribbonMaterial: new THREE.MeshBasicMaterial({ map: board, color: new THREE.Color(0.8, 0.8, 0.8) }),
  };

  const path = makeBowlPath();
  buildSky(group);
  buildPitch(group, grass, renderer.capabilities.getMaxAnisotropy());
  buildGrassBlades(group, grass);
  buildGoals(group, shared);
  buildStands(group, path, textures);
  buildBoards(group, path, textures);
  const seats = buildCrowd(group, path, textures, shared);
  buildFlags(group, seats, shared);
  buildSparkles(group, seats, shared, renderer);
  buildFloodlights(group, path, textures);
  const lights = buildLights(group);

  // a little haze so the far stand sits back in the night air
  scene.fog = new THREE.FogExp2(0x0c1220, 0.0021);

  function update(dt, t) {
    shared.time.value = t;
    shared.hype.value += (hypeTarget - shared.hype.value) * Math.min(1, dt * 5);
    board.offset.x = (t * 0.02) % 1;             // the LED boards crawl sideways
  }

  /** v: 0 (settled) to 1 (bedlam). */
  function setHype(v) { hypeTarget = Math.min(1, Math.max(0, v || 0)); }

  /**
   * Ripples the keeper's net from `point` (world space). `power` is 0..1;
   * values above 2 are taken to be a ball speed in m/s.
   */
  function netHit(point, power = 1) {
    const strength = power > 2 ? power / 25 : power;
    shared.netHit.value.set(point.x, point.y, point.z, shared.time.value);
    shared.netPower.value = Math.min(1.6, Math.max(0.15, strength));
  }

  return {
    group, update, setHype, netHit, lights,
    // hooks for tools/preview.html (?drive=hype, ?drive=net)
    debug: {
      hype: () => { hypeTarget = 1; shared.hype.value = 1; },
      net: () => netHit(new THREE.Vector3(1.2, 1.3, GOAL.depth), 1),
    },
  };
}
