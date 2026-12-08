// The penalty taker.
//
// Look:  the Mixamo X Bot mannequin, repainted per pixel from its bind pose (shirt, shorts, socks, boots,
//        skin, hair, a hint of a face) and wrapped in three generated skinned tubes (a shirt body that hides
//        the mannequin's ball-joint waist, and two loose shorts legs). Everything is one draw call.
// Move:  mocap clips (idle / walk / run) give the body its life; the code owns the root motion, pins every
//        footfall to the turf with two-bone IK so nothing skates, and layers a keyframed kick on top
//        (pelvis, spine, arms and the kicking leg) that is timed backwards from the contact instant.
//
// Conventions inside this file: the model faces +Z at yaw 0 (toward the keeper), its left is +X.
// All bones of this rig have an identity rest rotation, so a bone's local axes are the model's axes.
// Plans are authored for a right-footed taker and mirrored in X for a left-footed one.
//
// Contract (what the game relies on):
//   group, update(dt), reset({ foot }?), react('goal' | 'saved'), getState() -> 'ready' | 'runup' | 'strike' | 'follow' | 'react'
//   setTaker(profile)   who is up next: { number, name, foot, look: { skin, hair, boots }, build: { height, girth },
//                       run: { style, mark }, celebrate: { pace, dir } }, all optional. Repaints him, sizes him, and stands
//                       him on his own mark (mirrored for a left-footer). Call it before reset() while he is out of shot.
//   getTaker()          the profile last set (null before the first)
//   startRunUp({ duration, aimX, aimY, power, foot, style, disguise })
//                       the boot meets the ball exactly `duration` seconds later (at least 1 s), whatever the style:
//                       'normal'   accelerating run from the mark
//                       'stutter'  jogs in, all but stops half a second before the last strides, then bursts
//                       'walk'     strolls most of the way and explodes over the last strides
//                       'sprint'   a long, straight, fast run (the taker's mark is far back)
//                       A style only changes the TIMING of the approach. `disguise` (0..1) flattens the approach angle
//                       toward neutral so it gives less away; it never points the other way. The plant foot, the hips
//                       and the swing always tell the truth about the side.

import { PITCH, BALL, KITS, GOAL } from './world.js';

const D2R = Math.PI / 180;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const smoother = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * t * (t * (t * 6 - 15) + 10); };
const fwd = th => [Math.sin(th), Math.cos(th)];          // (x, z) facing direction for a yaw
const lft = th => [Math.cos(th), -Math.sin(th)];         // (x, z) left-hand direction for a yaw
const add2 = (p, d, k) => [p[0] + d[0] * k, p[1] + d[1] * k];
const wrapPi = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

// Monotone cubic (PCHIP) through knots: smooth, never overshoots, flat where the data is flat.
function curve(ts, ys, m0, m1) {
  const n = ts.length;
  if (n === 1) return () => ys[0];
  const d = [], m = new Array(n);
  for (let i = 0; i < n - 1; i++) d[i] = (ys[i + 1] - ys[i]) / (ts[i + 1] - ts[i]);
  m[0] = m0 !== undefined ? m0 : d[0];
  m[n - 1] = m1 !== undefined ? m1 : d[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) m[i] = 0;
    else {
      const h0 = ts[i] - ts[i - 1], h1 = ts[i + 1] - ts[i], w1 = 2 * h1 + h0, w2 = h1 + 2 * h0;
      m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
    }
  }
  return t => {
    if (t <= ts[0]) return ys[0];
    if (t >= ts[n - 1]) return ys[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ts[mid] <= t) lo = mid; else hi = mid; }
    const h = ts[hi] - ts[lo], u = (t - ts[lo]) / h, u2 = u * u, u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * ys[lo] + (u3 - 2 * u2 + u) * h * m[lo] + (-2 * u3 + 3 * u2) * ys[hi] + (u3 - u2) * h * m[hi];
  };
}
// keys: [[t, v0, v1, ...], ...] -> function(t, out[]) filling one value per column
function keyed(keys) {
  const ts = keys.map(k => k[0]), fs = [];
  for (let c = 1; c < keys[0].length; c++) fs.push(curve(ts, keys.map(k => k[c])));
  return (t, out) => { for (let c = 0; c < fs.length; c++) out[c] = fs[c](t); return out; };
}

// Gait clip facts measured from the asset (normalised clip time at which each foot lands).
const GAIT = {
  walk: { cL: 0.31, cR: 0.83, stance: 0.50 },
  run: { cL: 0.34, cR: 0.87, stance: 0.30 },
};
const TOE = [0, -0.0873, 0.1071];      // foot bone -> ball of the foot (toe base), metres, foot space
const TOE_LEN = 0.0928;
const HEEL = [0, -0.0873, -0.055];
const STAND_TOE = [0.24, 0.065];       // idle pose: toe-base offset from the root (lateral, forward)
// start marks relative to the ball (right-footer: to the keeper's right), by the taker's habitual run-up
const MARKS = { normal: [1.6, -3.2], stutter: [1.7, -3.6], walk: [1.75, -3.9], sprint: [1.7, -5.4] };
// Run-up speed shapes over u = 0..1 (first step .. push-off): speed = dip(t) * (pushOffSpeed * g(u) + c * h(u)),
// where c is solved so the distance comes out right. cMin keeps the pace from sagging (he waits on his mark instead).
const RUN_STYLES = {
  stutter: { g: u => 0.55 * smooth(0, 0.35, u) + 0.45 * smooth(0.75, 1, u), h: u => smooth(0, 0.2, u) * (1 - smooth(0.3, 0.65, u)), cMin: 0, dip: 0.9 },
  walk: { g: u => smooth(0.68, 1, u), h: u => smooth(0, 0.15, u) * (1 - smooth(0.7, 0.98, u)), cMin: 1.0, dip: 0 },
  sprint: { g: u => smooth(0, 0.45, u), h: u => smooth(0.05, 0.5, u) * (1 - smooth(0.6, 1, u)), cMin: 0.6, dip: 0 },
};

export async function createTaker(ctx) {
  const THREE = ctx.THREE;
  const V3 = THREE.Vector3, Q4 = THREE.Quaternion;
  const gltf = await ctx.gltfLoader.loadAsync(ctx.assets + 'models/xbot.glb');
  const model = gltf.scene;
  const group = new THREE.Group();
  group.name = 'taker';
  group.add(model);

  // ------------------------------------------------------------------ bones
  const bone = {};
  model.traverse(o => { if (o.isBone) bone[o.name.replace('mixamorig', '')] = o; });
  const SCALE = bone.Hips.parent.scale.x;          // armature is in centimetres
  const leg = {};
  for (const s of ['L', 'R']) {
    const n = s === 'L' ? 'Left' : 'Right';
    leg[s] = {
      up: bone[n + 'UpLeg'], lo: bone[n + 'Leg'], foot: bone[n + 'Foot'], toe: bone[n + 'ToeBase'],
      sh: bone[n + 'Shoulder'], arm: bone[n + 'Arm'], fore: bone[n + 'ForeArm'], hand: bone[n + 'Hand'],
      sx: s === 'L' ? 1 : -1,
    };
    const L = leg[s];
    L.upOff = L.up.position.clone().multiplyScalar(SCALE);
    L.loOff = L.lo.position.clone().multiplyScalar(SCALE);
    L.ftOff = L.foot.position.clone().multiplyScalar(SCALE);
    L.l1 = L.loOff.length(); L.l2 = L.ftOff.length();
    L.c1 = L.loOff.clone().normalize(); L.c2 = L.ftOff.clone().normalize();
  }

  const ARM1 = bone.LeftForeArm.position.length() * SCALE, ARM2 = bone.LeftHand.position.length() * SCALE;

  // ------------------------------------------------------------------ look
  const meshes = [];
  model.traverse(o => { if (o.isSkinnedMesh) meshes.push(o); });
  const skeleton = meshes[0].skeleton;
  const bi = name => skeleton.bones.indexOf(bone[name]);
  const numberCache = {};
  const body = buildBody();
  model.add(body);
  for (const m of meshes) { m.parent.remove(m); m.geometry.dispose(); }

  function buildBody() {
    const P = [], N = [], SI = [], SW = [], G = [], I = [];
    for (const m of meshes) {
      const g = m.geometry, base = P.length / 3, p = g.attributes.position, nn = g.attributes.normal, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
      for (let i = 0; i < p.count; i++) {
        P.push(p.getX(i), p.getY(i), p.getZ(i)); N.push(nn.getX(i), nn.getY(i), nn.getZ(i));
        SI.push(si.getX(i), si.getY(i), si.getZ(i), si.getW(i)); SW.push(sw.getX(i), sw.getY(i), sw.getZ(i), sw.getW(i)); G.push(0);
      }
      const ix = g.index.array; for (let i = 0; i < ix.length; i++) I.push(ix[i] + base);
    }
    // A generated garment: stacked rings, skinned to at most two bones per ring.
    const tube = (rings, seg, garb, pw, minX) => {
      const gp = [], gi = [], base = P.length / 3;
      rings.forEach(r => {
        for (let k = 0; k < seg; k++) {
          const a = (k / seg) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
          let x = r.cx + r.rx * Math.sign(c) * Math.pow(Math.abs(c), 2 / pw);
          const z = r.cz + (s > 0 ? r.rf : r.rb) * Math.sign(s) * Math.pow(Math.abs(s), 2 / pw);
          if (minX !== undefined) x = minX > 0 ? Math.max(x, minX) : Math.min(x, minX);
          gp.push(x, r.y, z);
          SI.push(r.b0, r.b1, 0, 0); SW.push(r.w0, 1 - r.w0, 0, 0); G.push(garb);
        }
      });
      for (let j = 0; j < rings.length - 1; j++) for (let k = 0; k < seg; k++) {
        const a = j * seg + k, b = j * seg + (k + 1) % seg, c = a + seg, d = b + seg;
        gi.push(a, c, b, b, c, d);
      }
      const tg = new THREE.BufferGeometry();
      tg.setAttribute('position', new THREE.Float32BufferAttribute(gp, 3)); tg.setIndex(gi); tg.computeVertexNormals();
      const tn = tg.attributes.normal.array;
      // make sure normals point away from the tube's axis
      let flip = 0; for (let k = 0; k < seg; k++) flip += (gp[k * 3] - rings[0].cx) * tn[k * 3] + (gp[k * 3 + 2] - rings[0].cz) * tn[k * 3 + 2];
      const sgn = flip < 0 ? -1 : 1;
      for (let i = 0; i < gp.length; i++) { P.push(gp[i]); N.push(tn[i] * sgn); }
      for (let i = 0; i < gi.length; i += 3) I.push(gi[i] + base, gi[i + (sgn < 0 ? 2 : 1)] + base, gi[i + (sgn < 0 ? 1 : 2)] + base);
      tg.dispose();
    };
    // shirt body: hem over the shorts up to the armpits, where it tucks inside the chest plate
    const spineB = [bi('Hips'), bi('Spine'), bi('Spine1'), bi('Spine2')], spineY = [1.03, 1.142, 1.243, 1.345];
    const sw2 = y => {
      if (y <= spineY[0]) return [spineB[0], spineB[0], 1];
      for (let i = 0; i < 3; i++) if (y <= spineY[i + 1]) return [spineB[i], spineB[i + 1], 1 - (y - spineY[i]) / (spineY[i + 1] - spineY[i])];
      return [spineB[3], spineB[3], 1];
    };
    const shirt = [
      [0.945, 0.204, 0.152, 0.158], [1.0, 0.198, 0.152, 0.154], [1.06, 0.184, 0.148, 0.144], [1.14, 0.176, 0.142, 0.133],
      [1.22, 0.186, 0.152, 0.131], [1.30, 0.208, 0.160, 0.139], [1.38, 0.226, 0.158, 0.147], [1.435, 0.228, 0.130, 0.147],
      [1.47, 0.205, 0.092, 0.134], [1.492, 0.150, 0.068, 0.110], [1.506, 0.086, 0.056, 0.086],
    ].map(([y, rx, rf, rb]) => { const w = sw2(y); return { y, cx: 0, cz: -0.004, rx, rf, rb, b0: w[0], b1: w[1], w0: w[2] }; });
    tube(shirt, 32, 1, 2.2);
    // shorts legs
    for (const s of [1, -1]) {
      const hb = bi('Hips'), ub = bi(s > 0 ? 'LeftUpLeg' : 'RightUpLeg');
      const rings = [
        [0.935, 0.104, 0.126, -0.006, 1], [0.86, 0.108, 0.124, 0.0, 0.8], [0.78, 0.110, 0.118, 0.008, 0.32],
        [0.70, 0.113, 0.116, 0.012, 0.04], [0.64, 0.117, 0.119, 0.014, 0],
      ].map(([y, rx, rz, cz, wh]) => ({ y, cx: s * 0.098, cz, rx, rf: rz, rb: rz, b0: hb, b1: ub, w0: wh }));
      tube(rings, 20, 2, 2.2, s * 0.004);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
    geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(SI, 4));
    geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(SW, 4));
    geo.setAttribute('garb', new THREE.Float32BufferAttribute(G, 1));
    geo.setIndex(I);
    geo.boundingSphere = new THREE.Sphere(new V3(0, 0.9, 0), 2.5);

    const kit = KITS.away;
    const uniforms = {
      uShirt: { value: new THREE.Color(kit.shirt) }, uShorts: { value: new THREE.Color(kit.shorts) },
      uSocks: { value: new THREE.Color(kit.socks) }, uSkin: { value: new THREE.Color(kit.skin || 0xc68e6a) },
      uBoots: { value: new THREE.Color(kit.boots || 0x15171c) }, uHair: { value: new THREE.Color(0x17110c) },
      uTrim: { value: new THREE.Color(0xf2f2ee) }, uNumber: { value: numberTexture('9') },
    };
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0, side: THREE.DoubleSide });
    mat.onBeforeCompile = sh => {
      Object.assign(sh.uniforms, uniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float garb;\nvarying vec3 vRest;\nvarying float vGarb;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vRest = position; vGarb = garb;
          { // loosen the painted-on cloth a little, and give the hair some volume
            float ax = abs(position.x), y = position.y, puff = 0.0;
            if (garb < 0.5) {
              if (y > 1.0 && y < 1.5 && ax < 0.325) puff = 0.007 * smoothstep(0.325, 0.29, ax) + 0.012 * smoothstep(0.30, 0.325, ax) * step(ax, 0.325) * step(0.22, ax);
              if (y > 1.60 && y > mix(1.60, 1.735, smoothstep(-0.05, 0.085, position.z))) puff = 0.009;
              if (y > 0.415 && y < 0.47) puff = 0.004;
            }
            transformed += normalize(normal) * puff;
          }`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec3 vRest; varying float vGarb;
          uniform vec3 uShirt, uShorts, uSocks, uSkin, uBoots, uHair, uTrim; uniform sampler2D uNumber;
          float kitRough;
          vec3 kitColour(vec3 p, float garb) {
            float ax = abs(p.x); vec3 c = uSkin; kitRough = 0.62;
            bool shirt = garb > 0.5 && garb < 1.5, shorts = garb > 1.5;
            if (garb < 0.5) {
              if (p.y < 0.125) { c = uBoots; kitRough = 0.38;
                if (p.y < 0.016) c = vec3(0.75);
                else if (p.z > 0.0 && p.z < 0.045 && p.y > 0.03) c = mix(c, uTrim, 0.85); }
              else if (p.y < 0.47) { c = uSocks; kitRough = 0.9; if (p.y > 0.415) c = uTrim; }
              else if (p.y < 0.66) { c = uSkin; }
              else if (p.y < 1.0) shorts = true;
              else if (p.y < 1.5 && ax < 0.325) shirt = true;
              else if (p.y >= 1.5 && ax < 0.2) {
                float hairline = mix(1.60, 1.735, smoothstep(-0.05, 0.085, p.z));
                hairline -= 0.03 * smoothstep(0.055, 0.085, ax) * step(0.0, p.z);       // sideburns
                if (p.y > hairline) { c = uHair; kitRough = 0.5; }
                else if (p.z > 0.05) {
                  vec2 e = vec2(ax - 0.031, p.y - 1.662);
                  float eye = smoothstep(0.017, 0.007, length(e * vec2(1.0, 1.9)));
                  float brow = smoothstep(0.006, 0.002, abs(p.y - 1.682 + 0.08 * (ax - 0.03))) * smoothstep(0.062, 0.05, ax) * smoothstep(0.008, 0.016, ax);
                  float mouth = smoothstep(0.004, 0.001, abs(p.y - 1.598)) * smoothstep(0.028, 0.02, ax);
                  float nose = smoothstep(0.012, 0.004, ax) * smoothstep(1.615, 1.63, p.y) * smoothstep(1.66, 1.64, p.y);
                  c = mix(c, uSkin * 0.25, max(max(eye * 0.8, brow * 0.7), mouth * 0.45));
                  c = mix(c, uSkin * 0.75, nose * 0.5);
                  c = mix(c, uSkin * 0.72, smoothstep(1.625, 1.575, p.y) * smoothstep(0.03, 0.07, ax) * 0.5);  // stubble / jaw shade
                }
              }
            }
            if (shorts) { c = uShorts; kitRough = 0.82;
              if (abs(ax - 0.098) > 0.086 && ax > 0.098 && abs(p.z - 0.01) < 0.03) c = uTrim;
              if (p.y < 0.672 && garb > 1.5) c = mix(c, uTrim, 0.9); }
            if (shirt) { c = uShirt; kitRough = 0.86;
              if (ax > 0.295) c = uTrim;                                                   // sleeve cuffs
              if (p.y > (garb > 0.5 ? 1.487 : 1.47) && ax < 0.125) c = uTrim;                // collar
              if (ax < 0.2) {
                vec2 uvF = vec2((p.x + 0.07) / 0.14, (p.y - 1.17) / 0.18);                 // number, chest
                vec2 uvB = vec2((0.11 - p.x) / 0.22, (p.y - 1.13) / 0.28);                 // number, back
                vec2 uv = p.z > 0.0 ? uvF : uvB;
                if (uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0) c = mix(c, uTrim, texture2D(uNumber, uv).r);
              }
              float side = smoothstep(0.172, 0.182, ax) * smoothstep(0.03, 0.0, abs(p.z + 0.004)) * step(p.y, 1.36);
              c = mix(c, uShirt * 0.55, side); }
            return c;
          }`)
        .replace('#include <color_fragment>', '#include <color_fragment>\n diffuseColor.rgb = kitColour(vRest, vGarb);')
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n roughnessFactor = kitRough;');
    };
    mat.customProgramCacheKey = () => 'lastline-taker-kit';
    const mesh = new THREE.SkinnedMesh(geo, mat);
    mesh.name = 'taker_body';
    mesh.bind(skeleton, meshes[0].bindMatrix);
    mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false;
    mesh.userData.kit = uniforms;
    return mesh;
  }
  function numberTexture(txt) {
    return numberCache[txt] || (numberCache[txt] = drawNumber(txt));
  }
  function drawNumber(txt) {
    if (typeof document === 'undefined') return new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, 128, 128);
    g.fillStyle = '#fff'; g.font = '900 122px "Arial Narrow", "Helvetica Neue", Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(txt, 64, 72, 120);
    const t = new THREE.CanvasTexture(c); t.anisotropy = 4; t.generateMipmaps = true;
    return t;
  }

  // ------------------------------------------------------------------ clips
  const mixer = new THREE.AnimationMixer(model);
  const act = {};
  for (const name of ['idle', 'walk', 'run']) {
    const src = gltf.animations.find(a => a.name === name);
    const tracks = [];
    for (const tr of src.tracks) {
      if (tr.name.endsWith('.quaternion')) tracks.push(tr);
      else if (tr.name === 'mixamorigHips.position') {
        const c = tr.clone(); for (let i = 2; i < c.values.length; i += 3) c.values[i] = 0;   // in-place: no fore/aft offset
        tracks.push(c);
      }
    }
    const clip = new THREE.AnimationClip(name, src.duration, tracks);
    act[name] = mixer.clipAction(clip);
    act[name].play(); act[name].setEffectiveWeight(name === 'idle' ? 1 : 0);
  }
  const clipPhase = (g, p) => { p -= Math.floor(p); return p < 0.5 ? g.cL + (g.cR - g.cL) * p * 2 : g.cR + (g.cL + 1 - g.cR) * (p - 0.5) * 2; };

  // ------------------------------------------------------------------ runtime state
  const ballX = 0, ballZ = PITCH.spotZ;
  let hand = 1;                 // +1 right-footed, -1 left-footed
  let who = null;               // the current taker's profile (see setTaker)
  let mark = MARKS.normal;      // where he stands before the whistle (right-footer plan space)
  let plan = null, time = 0, clock = 0, state = 'ready';
  let strikeT = Infinity, reactAt = -1, pendingReact = null;
  let fadeT = 1e9, fadeDur = 0.3, fadeInit = false;
  const fadeBones = ['Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', 'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand', 'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand'].map(n => bone[n]);
  const fadeQ = fadeBones.map(() => new Q4()), fadeHips = new V3();
  const touched = fadeBones.concat(['Left', 'Right'].flatMap(n => ['UpLeg', 'Leg', 'Foot', 'ToeBase'].map(k => bone[n + k])));
  const mocapQ = touched.map(() => new Q4()), mocapHips = new V3();
  let mocapValid = false;
  const footState = { L: mkFoot(), R: mkFoot() };
  function mkFoot() { return { toe: new V3(), ank: new V3(), q: new Q4(), has: false, fadeT: 1e9, needOff: false, offP: new V3(), offQ: new Q4() }; }

  // pose channels a plan's layer fills every frame
  const P = {
    wHips: 0, hipsY: 1, hipsPitch: 0, hipsYaw: 0, hipsRoll: 0,
    wSpine: 0, spPitch: 0, spYaw: 0, spRoll: 0,
    addHipsX: 0, addHipsY: 0, addHipsZ: 0, addSpPitch: 0, addSpRoll: 0, addSpYaw: 0,
    // arms: either a direction + elbow bend, or (ik = true) a wrist position relative to the shoulder with an elbow pole,
    // both in the chest frame
    arm: { L: { w: 0, ik: false, dir: new V3(), bend: 0, hv: new V3(), pole: new V3() }, R: { w: 0, ik: false, dir: new V3(), bend: 0, hv: new V3(), pole: new V3() } },
    kick: { w: 0, side: 'R', pos: new V3(), pitch: 0, yaw: 0, toe: 0, pole: new V3() },
    head: { w: 0, target: new V3() },
  };
  function clearPose() {
    P.wHips = P.wSpine = 0; P.addHipsX = P.addHipsY = P.addHipsZ = P.addSpPitch = P.addSpRoll = P.addSpYaw = 0;
    P.arm.L.w = P.arm.R.w = 0; P.arm.L.ik = P.arm.R.ik = false; P.kick.w = 0; P.head.w = 0;
  }

  // temporaries
  const q1 = new Q4(), q2 = new Q4(), q3 = new Q4(), qHipsW = new Q4(), qYaw = new Q4(), qChest = new Q4();
  const v1 = new V3(), v2 = new V3(), v3 = new V3(), v4 = new V3(), hipsW = new V3();
  const e1 = new THREE.Euler(), m1 = new THREE.Matrix4(), mA = new THREE.Matrix4(), mB = new THREE.Matrix4();
  const X = new V3(1, 0, 0), Y = new V3(0, 1, 0), Z = new V3(0, 0, 1);
  const eul = (q, x, y, z) => q.setFromEuler(e1.set(x * D2R, y * D2R, z * D2R, 'YXZ'));

  // ------------------------------------------------------------------ plans
  const sideS = () => (hand > 0 ? 'L' : 'R'), sideK = () => (hand > 0 ? 'R' : 'L');
  const toWorld2 = p => [ballX + hand * p[0], ballZ + p[1]];       // right-footer plan space -> world (x, z)
  const step = (t, p, yaw, off) => ({ t, x: p[0], z: p[1], yaw, off });
  function standToes(rx, rz, yaw) {
    const f = fwd(yaw), l = lft(yaw);
    return { L: [rx + l[0] * STAND_TOE[0] + f[0] * STAND_TOE[1], rz + l[1] * STAND_TOE[0] + f[1] * STAND_TOE[1]],
             R: [rx - l[0] * STAND_TOE[0] + f[0] * STAND_TOE[1], rz - l[1] * STAND_TOE[0] + f[1] * STAND_TOE[1]] };
  }
  const markYaw = () => Math.atan2(-mark[0] + 0.25, -mark[1] - 0.45);   // at the mark he squares up to the ball, not the goal

  function readyPlan() {
    const m = toWorld2(mark), yaw = hand * markYaw(), st = standToes(m[0], m[1], yaw);
    const seed = Math.random() * 10;
    return {
      kind: 'ready', rx: () => m[0], rz: () => m[1], yaw: () => yaw, psi: () => 0, wRun: () => 0, wIdle: () => 1,
      steps: { L: [step(-1e9, st.L, yaw, 1e9)], R: [step(-1e9, st.R, yaw, 1e9)] },
      layer(t) {
        const b = Math.sin((t + seed) * 1.9);                           // breathing
        P.addSpPitch = -0.9 * b; P.addHipsY = 0.0035 * b;
        const s = Math.sin((t + seed) * 0.55) + 0.35 * Math.sin((t + seed) * 1.31 + 1);   // slow weight shifts
        P.addHipsX = 0.028 * s; P.addSpRoll = 1.6 * s; P.addHipsY -= 0.006 * s * s;
        // eyes: mostly the ball, now and then up at the keeper
        const g = smooth(0.55, 0.8, Math.sin((t + seed) * 0.8 + 2));
        P.head.w = 0.85; P.head.target.set(lerp(ballX, 0, g), lerp(0.1, 1.5, g), lerp(ballZ, 0.5, g));
      },
    };
  }

  // The kick. Everything is timed backwards from the contact instant T.
  function kickPlan(o) {
    const T = Math.max(1.0, o.duration), a = clamp(hand * o.aimX, -1, 1), ay = clamp(o.aimY, 0, 1), pw = clamp(o.power, 0, 1);
    const thS = Math.atan2(a * GOAL.halfWidth * 0.9, -PITCH.spotZ);    // where the shot goes
    const aTell = a * (1 - 0.7 * clamp(o.disguise || 0, 0, 1));        // a disguised approach gives less away (never the wrong way)
    const thA = -(22 + 8 * aTell) * D2R;                                // final approach heading: wider for the cross-body side
    const thK = thS + 0.25 * (thA - thS);                               // swing direction of the foot
    const thP = thS + 0.35 * (thA - thS);                               // plant foot points (nearly) at the target
    const thF = thS + 0.45 * (thA - thS);                               // direction the body carries on in
    const B = [0, 0];
    const plantAnk = add2(add2(B, lft(thK), 0.265), fwd(thK), -0.05);
    const plantToe = add2(plantAnk, fwd(thP), TOE[2]);
    const Rtd = add2(add2(plantAnk, fwd(thA), -0.40), lft(thA), -0.02);
    const Rc = add2(add2(plantAnk, fwd(thA), -0.14), lft(thA), -0.01);
    const Rto = add2(add2(plantAnk, fwd(thF), 0.24), lft(thF), -0.05);
    const landAnk = add2(add2(B, fwd(thF), 0.88), lft(thF), -0.03);
    const landToe = add2(landAnk, fwd(thF), TOE[2]);
    const Rland = add2(add2(landAnk, fwd(thF), -0.25), lft(thF), 0.07);
    const R2 = add2(Rland, fwd(thF), 0.55), R3 = add2(R2, fwd(thF), 0.36), R4 = add2(R3, fwd(thF), 0.15);
    const target = [a * GOAL.halfWidth * 0.9, -ballZ];                  // plan space: z is relative to the ball
    const yawEnd = Math.atan2(target[0] - R4[0], target[1] - R4[1]);

    // run-up path: from the mark, arcing onto the final approach heading
    const M = mark, dx = Rtd[0] - M[0], dz = Rtd[1] - M[1], Lc = Math.hypot(dx, dz);
    const t0 = [dx, dz], t1 = [Math.sin(thA) * Lc, Math.cos(thA) * Lc];
    const NS = 64, px = [], pz = [], ps = [0];
    for (let i = 0; i <= NS; i++) {
      const u = i / NS, u2 = u * u, u3 = u2 * u, h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
      px.push(h00 * M[0] + h10 * t0[0] + h01 * Rtd[0] + h11 * t1[0]); pz.push(h00 * M[1] + h10 * t0[1] + h01 * Rtd[1] + h11 * t1[1]);
      if (i) ps.push(ps[i - 1] + Math.hypot(px[i] - px[i - 1], pz[i] - pz[i - 1]));
    }
    const S = ps[NS];
    const path = s => {
      s = clamp(s, 0, S); let i = 1; while (i < NS && ps[i] < s) i++;
      const u = (s - ps[i - 1]) / (ps[i] - ps[i - 1] || 1);
      return [lerp(px[i - 1], px[i], u), lerp(pz[i - 1], pz[i], u), Math.atan2(px[i] - px[i - 1], pz[i] - pz[i - 1])];
    };
    const pathYaw = s => { const e = 0.06, A = path(s - e), Bp = path(s + e); return Math.atan2(Bp[0] - A[0], Bp[1] - A[1]); };

    // speed profile of the run-up proper: from rest at tGo to v1 at the push-off footfall
    const tPC = T - 0.42, lastRun = 1.10, v1s = lastRun / 0.30, S1 = S - lastRun;
    let tGo = clamp(0.25 * (T - 1.1), 0.04, 0.6), sPre;
    // (a plain run-up from a mark too far back to reach in time borrows the sprint's shape)
    const shape = RUN_STYLES[o.style] || (v1s * (tPC - tGo) / S1 < 1.15 ? RUN_STYLES.sprint : null);
    if (!shape) {
      if (v1s * (tPC - tGo) / S1 > 3) tGo = tPC - 3 * S1 / v1s;
      const Dp = tPC - tGo, pp = v1s * Dp / S1;
      sPre = t => {
        const u = clamp((t - tGo) / Dp, 0, 1);
        if (pp >= 2) return S1 * ((3 - pp) * u * u + (pp - 2) * u * u * u);
        const qq = 1 / (pp - 1); return v1s * Dp * (u + (Math.pow(1 - u, qq + 1) - 1) / (qq + 1));
      };
    } else {
      // a styled run-up: the speed shape is integrated numerically; the push-off instant and speed stay where they are
      const NP = 120, dipT = tPC - 0.5;
      const build = go => {
        const D = tPC - go, dip = shape.dip * smooth(0.75, 1.05, D), va = [], vb = [];
        let A = 0, Bq = 0;
        for (let i = 0; i <= NP; i++) {
          const u = i / NP, t = go + D * u, e = (t - dipT) / 0.14, d = 1 - dip * Math.exp(-e * e);
          va.push(v1s * shape.g(u) * d); vb.push(shape.h(u) * d);
          if (i) { A += (va[i] + va[i - 1]) * 0.5 * D / NP; Bq += (vb[i] + vb[i - 1]) * 0.5 * D / NP; }
        }
        return { D, va, vb, c: (S1 - A) / Bq };
      };
      let pr = build(tGo);
      if (pr.c < shape.cMin) {                               // too much time for the distance: wait on the mark a little longer
        let lo = tGo, hi = tPC - 0.3;
        for (let k = 0; k < 20; k++) { const mid = (lo + hi) / 2; if (build(mid).c < shape.cMin) lo = mid; else hi = mid; }
        tGo = hi; pr = build(tGo);
      }
      const ts = [], ss = [0];
      for (let i = 0; i <= NP; i++) {
        ts.push(tGo + pr.D * i / NP);
        if (i) ss.push(ss[i - 1] + Math.max(0.02, (pr.va[i] + pr.va[i - 1]) * 0.5 + pr.c * (pr.vb[i] + pr.vb[i - 1]) * 0.5) * pr.D / NP);
      }
      const k = S1 / ss[NP], f = curve(ts, ss.map(v => v * k), 0, v1s);
      sPre = t => f(t);
    }
    const Dp = tPC - tGo;
    const vPre = t => (sPre(t + 0.005) - sPre(t - 0.005)) / 0.01;
    const pPC = path(S1), pMid = path(S - 0.55), tanPC = fwd(pathYaw(S1));
    const kt = [tPC, T - 0.27, T - 0.12, T, T + 0.14, T + 0.30, T + 0.62, T + 1.0, T + 1.4, T + 2.4];
    const kp = [pPC, pMid, Rtd, Rc, Rto, Rland, R2, R3, R4, R4];
    const sx = curve(kt, kp.map(p => p[0]), v1s * tanPC[0]), sz = curve(kt, kp.map(p => p[1]), v1s * tanPC[1]);
    const rx0 = t => (t < tPC ? path(sPre(t))[0] : sx(t)), rz0 = t => (t < tPC ? path(sPre(t))[1] : sz(t));
    const yawPost = curve([tPC, T - 0.14, T, T + 0.14, T + 0.36, T + 0.9, T + 1.4, T + 2.4],
      [pathYaw(S1), thA, lerp(thA, thF, 0.35), lerp(thA, thF, 0.75), thF, lerp(thF, yawEnd, 0.6), yawEnd, yawEnd]);
    const yawStart = markYaw();
    const yaw0 = t => (t < tPC ? lerp(yawStart, pathYaw(sPre(t)), smooth(tGo, tGo + 0.45, t)) : yawPost(t));

    // gait phase: S-foot lands on integers, K-foot on halves; the plant is psi = 0
    const stepLen = v => 0.33 + 0.247 * v;
    const NT = 80, pt = [], pv = [0];
    for (let i = 0; i <= NT; i++) { pt.push(tGo + Dp * i / NT); if (i) { const v = vPre((pt[i] + pt[i - 1]) / 2); pv.push(pv[i - 1] + (v / (2 * stepLen(v))) * Dp / NT); } }
    const nat = pv[NT], lead0 = 0.3;
    const nHalf = clamp(Math.ceil((nat - lead0) / 0.5 - 0.25), 1, shape ? 12 : 4);
    const total = lead0 + 0.5 * nHalf, psi0 = -0.5 - total;
    const psiPre = curve(pt, pv.map(v => psi0 + v / nat * total));
    const ratePC = (pv[NT] - pv[NT - 1]) / (Dp / NT) / nat * total;
    const psiPost = curve([tPC, T - 0.12, T + 0.30, T + 0.62, T + 1.0, T + 1.38, T + 2.4], [-0.5, 0, 0.5, 1, 1.5, 2, 2], ratePC);
    const psi = t => (t < tPC ? psiPre(t) : psiPost(t));
    const wRun = t => (t < tPC ? smooth(1.2, 3.0, vPre(t)) : 1 - smooth(T + 0.28, T + 0.95, t));
    const wIdle = t => (t < T ? 1 - smooth(tGo, tGo + 0.32, t) : smooth(T + 1.15, T + 1.8, t));

    // footfalls
    const tAt = (k, lo, hi) => { for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (psi(mid) < k) lo = mid; else hi = mid; } return (lo + hi) / 2; };
    const SS = [], KK = [];
    const mk = standToesPlan(M, yawStart);
    const first = -0.5 - 0.5 * nHalf;                       // psi of the first footfall
    const firstIsK = Math.abs(first - Math.round(first)) > 0.25;
    SS.push(step(-1e9, mk.S, yawStart, 0)); KK.push(step(-1e9, mk.K, yawStart, 0));
    for (let k = first; k < -0.25; k += 0.5) {
      const isK = Math.abs(k - Math.round(k)) > 0.25, tc = tAt(k, tGo, tPC + 0.001), w = wRun(tc), v = vPre(tc);
      const yw = yaw0(tc), f = fwd(yw), l = lft(yw), lead = clamp(0.16 + 0.07 * v, 0.2, 0.36), lat = (isK ? -1 : 1) * lerp(0.075, 0.03, w);
      const p = [rx0(tc) + f[0] * lead + l[0] * lat, rz0(tc) + f[1] * lead + l[1] * lat];
      (isK ? KK : SS).push(step(tc, p, yw, 0));
    }
    SS.push(step(T - 0.12, plantToe, thP, T + 0.135));
    KK.push(step(T + 0.30, landToe, thF, 0));
    { const tc = T + 0.62, yw = yaw0(tc), f = fwd(yw), l = lft(yw); SS.push(step(tc, [rx0(tc) + f[0] * 0.30 + l[0] * 0.09, rz0(tc) + f[1] * 0.30 + l[1] * 0.09], yw, 0)); }
    const fin = standToesPlan(R4, yawEnd);
    KK.push(step(T + 1.0, fin.K, yawEnd, 1e9)); SS.push(step(T + 1.38, fin.S, yawEnd, 1e9));
    // lift-off times from the gait's own stance length
    const setOff = (list, other) => list.forEach((s, i) => {
      if (s.off !== 0) return;
      if (s.t < -1e8) {                                     // standing at the mark
        const nx = list[1]; const isFirstMover = nx && nx.t <= other[1].t;
        s.off = isFirstMover ? tGo + 0.02 : Math.max(tGo + 0.1, other[1].t - 0.03);
        return;
      }
      const w = wRun(s.t), st = lerp(GAIT.walk.stance, GAIT.run.stance, w), k = psi(s.t) + st;
      s.off = psi(s.t + 3) > k ? tAt(k, s.t, s.t + 3) : 1e9;
      const nx = list[i + 1]; if (nx) s.off = Math.min(s.off, nx.t - 0.14);
    });
    setOff(SS, KK); setOff(KK, SS);
    KK[KK.length - 3].off = T - 0.265;                      // the push-off before the long last stride

    // kicking-leg keys in the kick frame (along the swing, toward the standing side, height) for the ANKLE
    const reach = 0.82 + 0.18 * pw, lift = 0.85 + 0.15 * pw + 0.0;
    const soft = 1 - smooth(0.2, 0.5, pw), sb = 1 - 0.3 * soft, sf = 1 - 0.5 * soft;   // a dinked chip: short backswing, the foot stops under the ball
    const push = KK[KK.length - 3];
    const fK = fwd(thK), lK = lft(thK);
    const pushAnk = [push.x - fwd(push.yaw)[0] * 0.02, push.z - fwd(push.yaw)[1] * 0.02];
    const pAl = pushAnk[0] * fK[0] + pushAnk[1] * fK[1], pLa = pushAnk[0] * lK[0] + pushAnk[1] * lK[1];
    const cross = 0.10 + 0.14 * clamp(a, -1, 1);           // follow-through crosses the body more on the natural side
    const rLa = t => rx0(t) * lK[0] + rz0(t) * lK[1];       // the body's own lateral position in the kick frame
    const back = rLa(T - 0.12) - 0.20;                      // backswing: the foot trails outside the kicking hip
    const kk = keyed([
      // t,        along,                 lateral,         height,                    foot pitch, toe curl
      [T - 0.275, pAl,                    pLa,             0.16,                       35, 0],
      [T - 0.20,  lerp(pAl, -1.05, 0.45), lerp(pLa, back, 0.5), 0.38 * lift,           62, 0],
      [T - 0.12,  -1.0 * reach * sb,      back,            0.64 * lift * sb,           80, 0],
      [T - 0.06,  -0.78,                  lerp(back, -0.012, 0.4), 0.52,               72, 0],
      [T - 0.03,  -0.56,                  lerp(back, -0.012, 0.72), 0.34,              56, 8],
      [T,         -0.155,                 -0.012,          0.198 - 0.012 * ay,         38, 22],
      [T + 0.04,  0.42,                   0.03 + cross * 0.3, 0.31 + 0.05 * ay,        36, 15],
      [T + 0.10,  0.84 * reach * sb + 0.08, cross * 0.8,   (0.60 + 0.16 * ay) * lift * sf, 28, 5],
      [T + 0.16,  1.04 * sb,              cross,           (0.74 + 0.14 * ay) * lift * sf, 18, 0],
      [T + 0.23,  lerp(1.0, 0.86, soft),  cross * 0.6,     lerp(0.42, 0.3, soft),      10, 0],
      [T + 0.30,  0.88,                   -0.03,           0.10,                       0, 0],
    ]);
    // pelvis: height, pitch (+ forward), yaw relative to the root (+ = kicking hip forward), roll (+ = kicking hip up)
    const lean = 7 - 15 * ay;                              // chest over the ball for a low one, back for height
    const pk = keyed([
      [T - 0.32, 0.96, 10, -4, 0],
      [T - 0.20, 0.99, 7, -14, 0],
      [T - 0.12, 0.955, 3, -24, 2],
      [T - 0.05, 0.965, lean * 0.4 - 2, -16, 6],
      [T, 0.995, lean * 0.5 - 3, -2, 9],
      [T + 0.06, 1.02, lean * 0.3 + 2, 14, 8],
      [T + 0.14, 1.04, 7, 24, 5],
      [T + 0.22, 1.02, 9, 18, 2],
      [T + 0.32, 0.93, 10, 8, 0],
      [T + 0.5, 0.95, 8, 0, 0],
    ]);
    // spine (whole chain): pitch, twist toward the standing side, side-bend toward the standing side
    const sk = keyed([
      [T - 0.32, 8, 0, 0],
      [T - 0.20, 2, 14, 2],
      [T - 0.12, -7, 30, 5],
      [T - 0.05, lean * 0.5 - 2, 22, 9],
      [T, lean, 8, 8],
      [T + 0.06, lean + 8, -10, 7],
      [T + 0.14, 24, -26, 5],
      [T + 0.24, 22, -20, 2],
      [T + 0.36, 12, -8, 0],
      [T + 0.5, 8, 0, 0],
    ]);
    // arms: upper-arm direction in the chest frame (x toward the standing side, y up, z forward), elbow bend
    const aS = keyed([
      [T - 0.32, 0.30, -0.85, -0.25, 50],
      [T - 0.21, 0.62, -0.38, -0.52, 30],
      [T - 0.12, 0.76, 0.22, -0.60, 22],
      [T - 0.05, 0.88, 0.22, -0.30, 24],
      [T, 0.93, 0.10, 0.05, 30],
      [T + 0.07, 0.72, -0.15, 0.55, 46],
      [T + 0.15, 0.42, -0.42, 0.74, 62],
      [T + 0.26, 0.36, -0.72, 0.42, 58],
      [T + 0.42, 0.28, -0.88, 0.10, 50],
    ]);
    const aK = keyed([
      [T - 0.32, -0.25, -0.85, 0.35, 60],
      [T - 0.21, -0.30, -0.80, 0.42, 55],
      [T - 0.12, -0.42, -0.78, 0.32, 45],
      [T - 0.05, -0.55, -0.76, 0.05, 36],
      [T, -0.62, -0.68, -0.25, 30],
      [T + 0.07, -0.72, -0.48, -0.48, 30],
      [T + 0.15, -0.78, -0.30, -0.55, 34],
      [T + 0.26, -0.62, -0.62, -0.38, 42],
      [T + 0.42, -0.35, -0.90, -0.10, 50],
    ]);
    const o5 = [0, 0, 0, 0, 0], o4 = [0, 0, 0, 0], o3 = [0, 0, 0];
    const tgt = [ballX + hand * target[0], 0.25 + ay * 1.9, 0];

    return {
      kind: 'kick', T, tGo, target: tgt, aim: { a, ay, thS, thA, thF, yawEnd }, nSteps: nHalf + 2,
      rx: t => ballX + hand * rx0(t), rz: t => ballZ + rz0(t), yaw: t => hand * yaw0(t), psi, wRun, wIdle,
      steps: mirrorSteps(SS, KK),
      layer(t) {
        const tau = t - T;
        // anticipation before the first step: a breath in, a small drop of the hips
        const ant = smooth(0, tGo * 0.6 + 0.01, t) * (1 - smooth(tGo, tGo + 0.25, t));
        P.addHipsY = -0.018 * ant; P.addSpPitch = 4 * ant;
        const wU = smooth(-0.33, -0.15, tau) * (1 - smooth(0.24, 0.52, tau));
        if (wU > 0) {
          pk(t, o4); P.wHips = wU; P.hipsY = o4[0]; P.hipsPitch = o4[1]; P.hipsYaw = hand * o4[2]; P.hipsRoll = -hand * o4[3];
          sk(t, o3); P.wSpine = wU; P.spPitch = o3[0]; P.spYaw = hand * o3[1]; P.spRoll = -hand * o3[2];
          const AS = P.arm[sideS()], AK = P.arm[sideK()];
          aS(t, o4); AS.w = wU; AS.dir.set(hand * o4[0], o4[1], o4[2]).normalize(); AS.bend = o4[3];
          aK(t, o4); AK.w = wU; AK.dir.set(hand * o4[0], o4[1], o4[2]).normalize(); AK.bend = o4[3];
        }
        const wK = smooth(-0.275, -0.17, tau) * (1 - smooth(0.2, 0.3, tau));
        if (wK > 0) {
          kk(t, o5);
          const K = P.kick; K.w = wK; K.side = sideK();
          K.pos.set(ballX + hand * (fK[0] * o5[0] + lK[0] * o5[1]), o5[2], ballZ + fK[1] * o5[0] + lK[1] * o5[1]);
          K.pitch = o5[3]; K.toe = o5[4];
          K.yaw = hand * (thK - 14 * D2R * smooth(-0.1, 0, tau) * (1 - smooth(0.05, 0.2, tau)));   // foot turned out: laces through the ball
          const kneeOut = lerp(0.45, 0.12, smooth(-0.12, 0.0, tau));
          K.pole.set(hand * (fK[0] - lK[0] * kneeOut), 0, fK[1] - lK[1] * kneeOut);
        }
        // eyes on the ball, then follow where it went
        const g = smoother(0.04, 0.4, tau), look = smooth(tGo, tGo + 0.4, t);
        P.head.w = lerp(0.6, 0.9, look);
        P.head.target.set(lerp(ballX, tgt[0], g), lerp(0.11, tgt[1], g), lerp(ballZ, 0, g));
      },
    };
  }
  function standToesPlan(p, yaw) {              // plan space (right-footer): S is the left foot
    const st = standToes(p[0], p[1], yaw); return { S: st.L, K: st.R };
  }
  function mirrorSteps(SS, KK) {
    const conv = list => list.map(s => ({ t: s.t, x: ballX + hand * s.x, z: ballZ + s.z, yaw: hand * s.yaw, off: s.off }));
    const out = {}; out[sideS()] = conv(SS); out[sideK()] = conv(KK); return out;
  }

  // Free locomotion (the reactions): a speed profile and a turn-rate profile are integrated into a path, the gait
  // phase follows the distance covered, and the footfalls are read off the path. Starts from wherever he is now.
  function locoPlan(spec) {
    const old = plan, t0 = time, DT = 1 / 60, N = Math.ceil(spec.dur / DT);
    const stepLen = v => 0.33 + 0.247 * v;
    const xs = [group.position.x], zs = [group.position.z], ys = [old.yaw(t0)], vs = [], nat = [0];
    for (let i = 0; i < N; i++) {
      const t = (i + 0.5) * DT, v = Math.max(0, spec.v(t)), yw = ys[i] + spec.turn(t) * DT * 0.5;
      xs.push(xs[i] + Math.sin(yw) * v * DT); zs.push(zs[i] + Math.cos(yw) * v * DT); ys.push(ys[i] + spec.turn(t) * DT);
      vs.push(v); nat.push(nat[i] + v / (2 * stepLen(v)) * DT);
    }
    vs.push(0);
    // stretch each moving spell so it ends exactly on a footfall (feet together when he stops)
    const psis = [old.psi(t0)];
    let i = 0;
    const stops = [];
    while (i < N) {
      if (vs[i] <= 0.03) { psis.push(psis[i]); i++; continue; }
      let j = i; while (j < N && vs[j] > 0.03) j++;
      const a = psis[i], gain = nat[j] - nat[i];
      let K = Math.round((a + gain) * 2) / 2; if (K - a < 0.4) K += 0.5;
      for (let k = i + 1; k <= j; k++) psis.push(a + (nat[k] - nat[i]) / gain * (K - a));
      stops.push({ i: j, K });
      i = j;
    }
    const tab = arr => t => { const u = clamp(t / DT, 0, N), k = Math.min(N - 1, Math.floor(u)); return lerp(arr[k], arr[k + 1], u - k); };
    const rx = tab(xs), rz = tab(zs), yaw = tab(ys), psi = tab(psis), spd = tab(vs);
    const wRun = t => smooth(1.7, 3.1, spd(t)), wIdle = t => 1 - smooth(0.05, 0.6, spd(t));
    const firstIdx = k => { let lo = 0, hi = N; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (psis[m] < k) lo = m; else hi = m; } return hi; };
    // footfalls
    const lists = { L: [], R: [] }, S = sideS(), Kd = sideK();
    for (const s of ['L', 'R']) {                      // carry over what each foot is doing right now
      const ol = old.steps[s]; let c = ol.length - 1; while (c > 0 && ol[c].t > t0) c--;
      const cur = ol[c];
      lists[s].push({ t: -1e9, x: cur.x, z: cur.z, yaw: cur.yaw, off: t0 > cur.off ? cur.off - t0 : 0, init: true });
    }
    const eps = 1e-6;
    for (let k = Math.floor(psis[0] * 2 + eps) / 2 + 0.5; k <= psis[N] + eps; k += 0.5) {
      const isS = Math.abs(k - Math.round(k)) < 0.25, s = isS ? S : Kd;
      const stop = stops.find(st => Math.abs(st.K - k) < 0.01), preStop = stops.find(st => Math.abs(st.K - 0.5 - k) < 0.01);
      let idx = firstIdx(k - (stop ? 0.04 : 0) - eps), p, yw;
      const st = stop || preStop;
      if (st) {
        const e = standToes(xs[st.i], zs[st.i], ys[st.i]); p = e[s]; yw = ys[st.i];
        while (idx < st.i && Math.hypot(xs[idx] - p[0], zs[idx] - p[1]) > 0.42) idx++;     // do not reach for it from too far back
      }
      const tc = idx * DT;
      if (st) { /* placed above */ }
      else {
        const v = vs[Math.min(idx, N - 1)]; yw = ys[idx];
        const f = fwd(yw), l = lft(yw), lead = clamp(0.16 + 0.07 * v, 0.16, 0.36), lat = (s === 'L' ? 1 : -1) * lerp(0.085, 0.03, wRun(tc));
        p = [xs[idx] + f[0] * lead + l[0] * lat, zs[idx] + f[1] * lead + l[1] * lat];
      }
      lists[s].push({ t: tc, x: p[0], z: p[1], yaw: yw, off: 0, k });
    }
    for (const s of ['L', 'R']) lists[s].forEach((st, n) => {
      const nx = lists[s][n + 1];
      if (st.init) { if (st.off === 0) st.off = nx ? Math.max(0.03, nx.t - clamp(0.8 * (nx.t), 0.22, 0.42)) : 1e9; return; }
      const kOff = st.k + lerp(GAIT.walk.stance, GAIT.run.stance, wRun(st.t)) + 0.01;
      st.off = psis[N] > kOff ? firstIdx(kOff) * DT : 1e9;
      if (nx) st.off = Math.min(st.off, nx.t - 0.14);
    });
    return { kind: 'react', rx, rz, yaw, psi, wRun, wIdle, steps: lists, layer: spec.layer, dur: spec.dur, spd };
  }
  // arm keys for the reactions: [t, hx, hy, hz, px, py, pz] = wrist relative to the shoulder and elbow pole, x outward
  function armKeys(keys) {
    const f = keyed(keys), o = [0, 0, 0, 0, 0, 0];
    return (t, A, w) => { f(t, o); const sx = A === P.arm.L ? 1 : -1; A.w = w; A.ik = true; A.hv.set(sx * o[0], o[1], o[2]); A.pole.set(sx * o[3], o[4], o[5]); };
  }
  const HANG = [0.07, -0.52, 0.04, 0.6, 0, -1];

  function goalPlan() {
    const cel = (who && who.celebrate) || {}, pace = clamp(cel.pace || 1, 0.7, 1.2);
    const side = hand * (cel.dir < 0 ? -1 : 1);          // wheels away toward his standing-foot side (or his own favourite way)
    const v0 = currentSpeed();
    const v = curve([0, 0.35, 0.9, 1.6, 2.9, 3.9, 4.7, 5.1], [v0, Math.max(1.2, v0 * 0.8), 2.5 * pace, 3.5 * pace, 3.4 * pace, 1.9 * pace, 0.5, 0]);
    const turnK = curve([0, 0.45, 0.85, 2.05, 2.5, 6], [0, 0, 1.3, 1.3, 0, 0]);
    const aK = armKeys([    // kicking-side arm: up, then the pump, then out wide, up again at the end
      [0, ...HANG], [0.32, 0.20, 0.46, 0.10, 0.8, 0, -0.6], [0.6, 0.16, 0.50, 0.04, 0.8, 0, -0.6],
      [0.85, 0.10, 0.10, 0.30, 0.9, -0.4, -0.2], [1.05, 0.14, 0.52, 0.10, 0.8, 0, -0.6], [1.3, 0.10, 0.14, 0.30, 0.9, -0.4, -0.2],
      [1.5, 0.16, 0.52, 0.08, 0.8, 0, -0.6], [2.1, 0.50, 0.16, -0.04, 0, -1, -0.4], [3.6, 0.50, 0.20, -0.06, 0, -1, -0.4],
      [4.5, 0.26, 0.48, 0.02, 0.8, 0, -0.6], [5.8, 0.24, 0.48, 0.04, 0.8, 0, -0.6], [6.8, ...HANG],
    ]);
    const aS = armKeys([    // other arm: up, then out wide like a wing
      [0, ...HANG], [0.36, 0.22, 0.46, 0.08, 0.8, 0, -0.6], [0.7, 0.20, 0.48, 0.04, 0.8, 0, -0.6],
      [1.2, 0.44, 0.22, 0.10, 0, -1, -0.3], [2.1, 0.52, 0.10, -0.02, 0, -1, -0.4], [3.6, 0.52, 0.14, -0.04, 0, -1, -0.4],
      [4.5, 0.26, 0.48, 0.02, 0.8, 0, -0.6], [5.8, 0.24, 0.48, 0.04, 0.8, 0, -0.6], [6.8, ...HANG],
    ]);
    const hop = curve([0, 0.2, 0.42, 0.62, 0.8], [0, -0.03, 0.05, -0.02, 0]);
    const p = locoPlan({
      dur: 7.2, v, turn: t => side * turnK(t),
      layer(t) {
        const w = smooth(0, 0.22, t) * (1 - smooth(6.3, 7.0, t));
        aK(t, P.arm[sideK()], w); aS(t, P.arm[sideS()], w);
        P.addHipsY = hop(t);
        P.addSpPitch = -9 * smooth(0, 0.4, t) * (1 - smooth(0.9, 1.6, t)) - 7 * smooth(4.2, 4.8, t) * (1 - smooth(6.0, 6.8, t));
        P.addSpRoll = side * 5 * smooth(1.0, 1.4, t) * (1 - smooth(2.2, 2.6, t));          // banks into the turn
        const yw = p.yaw(t), f = fwd(yw), l = lft(yw), up = smooth(4.0, 4.8, t);
        P.head.w = 0.8; P.head.target.set(group.position.x + f[0] * 8 + l[0] * side * 2, lerp(2.0, 6, up), group.position.z + f[1] * 8 + l[1] * side * 2);
      },
    });
    return p;
  }

  function savedPlan() {
    const v0 = currentSpeed();
    const v = curve([0, 0.35, 0.85, 1.0, 2.7, 3.2, 4.6, 5.3, 5.6], [v0, v0 * 0.55, 0.12, 0, 0, 0.75, 0.95, 0.3, 0]);
    const turnK = curve([0, 2.7, 3.1, 4.5, 5.1, 6], [0, 0, 1.5, 1.5, 0, 0]);
    const turnSide = -hand;
    const hands = armKeys([   // both hands to the head, hold, then let them fall
      [0, ...HANG], [0.3, 0.10, 0.03, 0.24, 0.8, -0.7, -0.2], [0.6, -0.055, 0.285, 0.075, 1, 0.25, 0.25], [2.0, -0.055, 0.285, 0.07, 1, 0.3, 0.2],
      [2.4, 0.07, -0.10, 0.22, 0.5, -1, -0.3], [2.9, ...HANG], [4.9, 0.08, -0.5, 0.02, 0.6, 0, -1],
      [5.7, 0.085, -0.33, -0.04, 1, 0, -0.75], [8, 0.085, -0.33, -0.04, 1, 0, -0.75],      // ends hands on hips
    ]);
    const slump = curve([0, 0.5, 1.4, 2.2, 3.0, 6], [0, -8, -6, 12, 17, 14]);
    const p = locoPlan({
      dur: 7.0, v, turn: t => turnSide * turnK(t),
      layer(t) {
        const w = smooth(0, 0.2, t);
        hands(t + 0.03, P.arm.L, w); hands(t, P.arm.R, w);
        P.addSpPitch = slump(t); P.addHipsY = -0.02 * smooth(2.0, 3.0, t);
        const yw = p.yaw(t), f = fwd(yw);
        // eyes: at the keeper, up at the sky in disbelief, then down at the turf
        const a = smooth(0.4, 0.9, t), b = smooth(1.9, 2.6, t);
        P.head.w = 0.9;
        P.head.target.set(lerp(0, group.position.x + f[0] * 3, a), lerp(lerp(1.2, 7.5, a), -0.6, b), lerp(0, group.position.z + f[1] * 3, a));
        const b2 = Math.sin(t * 2.2); P.addSpRoll = 1.2 * b2 * (1 - smooth(2.2, 3, t));
      },
    });
    return p;
  }
  function currentSpeed() {
    const e = 0.02; return Math.hypot(plan.rx(time) - plan.rx(time - e), plan.rz(time) - plan.rz(time - e)) / e;
  }

  // A planted foot must let go before the leg runs out of length (otherwise the IK would drag it).
  function limitReach(p) {
    for (const s of ['L', 'R']) for (const st of p.steps[s]) {
      const a = Math.max(st.t, 0), b = Math.min(st.off, a + 4);
      for (let t = a; t < b; t += 1 / 60) {
        const yw = p.yaw(t), behind = (p.rx(t) - st.x) * Math.sin(yw) + (p.rz(t) - st.z) * Math.cos(yw);
        if (behind > 0.5) { st.off = t; break; }
      }
    }
    return p;
  }

  // ------------------------------------------------------------------ posing
  // Switch plans. With a fade, the old plan is posed one last time at this very instant, the new one is posed at its
  // t = 0, and the difference (upper body and airborne feet) is carried as an offset that decays over `fade` seconds.
  function setPlan(build, fade) {
    const blend = fade > 0 && plan;
    if (blend) {
      pose(time);
      fadeBones.forEach((b, i) => fadeQ[i].copy(b.quaternion)); fadeHips.copy(bone.Hips.position);
    }
    plan = limitReach(build()); time = 0;
    if (blend) {
      fadeT = 0; fadeDur = fade; fadeInit = true;
      for (const s of ['L', 'R']) { const F = footState[s]; F.fadeT = 0; F.needOff = F.has; }
    } else { fadeT = 1e9; fadeInit = false; footState.L.fadeT = footState.R.fadeT = 1e9; footState.L.needOff = footState.R.needOff = false; }
    pose(0);
  }

  function setArm(s, A) {
    const L = leg[s], rest = v1.set(L.sx, 0, 0);
    L.sh.quaternion.slerp(q2.identity(), A.w * 0.7);
    if (!A.ik) {
      q1.setFromUnitVectors(rest, A.dir);
      L.arm.quaternion.slerp(q1, A.w);
      L.fore.quaternion.slerp(q2.setFromAxisAngle(Y, -L.sx * A.bend * D2R), A.w);
    } else {
      // two-bone IK in the chest frame (the shoulder bone is treated as fixed)
      const l1 = ARM1, l2 = ARM2;
      let d = A.hv.length(); const n = v2.copy(A.hv);
      d = clamp(d, 0.12, (l1 + l2) * 0.995); n.normalize();
      const side = v3.crossVectors(A.pole, n); if (side.lengthSq() < 1e-8) side.set(0, 0, 1); side.normalize();
      const pp = v4.crossVectors(n, side);
      const aa = (l1 * l1 - l2 * l2 + d * d) / (2 * d), hh = Math.sqrt(Math.max(0, l1 * l1 - aa * aa));
      const u = tmpT.copy(n).multiplyScalar(aa).addScaledVector(pp, hh);            // elbow
      const f = tmpD.copy(n).multiplyScalar(d).sub(u).normalize(); u.normalize();
      const hinge = tmpM.crossVectors(f, u).multiplyScalar(L.sx);
      if (hinge.lengthSq() < 1e-6) hinge.copy(side).multiplyScalar(-L.sx);
      hinge.normalize();
      aimArm(qA, hinge, u, rest); aimArm(qB, hinge, f, rest);
      qT.copy(L.sh.quaternion).invert();
      L.arm.quaternion.slerp(q1.copy(qT).multiply(qA), A.w);
      L.fore.quaternion.slerp(q1.copy(qA).invert().multiply(qB), A.w);
    }
    L.hand.quaternion.slerp(q2.identity(), A.w * 0.6);
  }
  // rotation that maps the arm's rest direction `c` (±X) onto `dir` and its elbow hinge (Y) onto `hinge`
  function aimArm(out, hinge, dir, c) {
    bz.crossVectors(dir, hinge).normalize(); by.crossVectors(bz, dir).normalize();
    mA.makeBasis(dir, by, bz);
    bz.crossVectors(c, Y).normalize();
    mB.makeBasis(c, Y, bz);
    m1.multiplyMatrices(mA, mB.transpose());
    return out.setFromRotationMatrix(m1);
  }

  function solveLeg(s, t, yawNow) {
    const L = leg[s], F = footState[s];
    // FK of the mocap pose
    const H = v1.copy(L.upOff).applyQuaternion(qHipsW).add(hipsW);
    q1.copy(qHipsW).multiply(L.up.quaternion);
    const knee = v2.copy(L.loOff).applyQuaternion(q1).add(H);
    q2.copy(q1).multiply(L.lo.quaternion);
    const ank = v3.copy(L.ftOff).applyQuaternion(q2).add(knee);
    const qF = q3.copy(q2).multiply(L.foot.quaternion);
    const pole = v4.copy(knee).sub(H).addScaledVector(ank, -0.5).addScaledVector(H, 0.5);   // knee relative to the hip-ankle midpoint
    pole.addScaledVector(tmpF.set(0, 0, 0.12).applyQuaternion(qHipsW), 1);

    // pins
    const list = plan.steps[s];
    let i = list.length - 1; while (i > 0 && list[i].t > t) i--;
    const cur = list[i], nx = list[i + 1];
    let wC = 1, wN = 0, lockY = 1;
    if (t > cur.off) {
      const swing = nx ? Math.max(0.12, nx.t - cur.off) : 0.4;
      wC = 1 - smooth(cur.off, cur.off + Math.min(0.2, 0.42 * swing), t);
      lockY = 1 - smooth(cur.off, cur.off + 0.09, t);
      if (nx) { wN = smooth(nx.t - Math.min(0.26, 0.62 * swing), nx.t, t); lockY = Math.max(lockY, smooth(nx.t - 0.035, nx.t, t)); }
      const sum = wC + wN; if (sum > 1) { wC /= sum; wN /= sum; }
    }
    let yawFix = wC * wrapPi(cur.yaw - yawNow); if (nx) yawFix += wN * wrapPi(nx.yaw - yawNow);
    qF.premultiply(qT.setFromAxisAngle(Y, yawFix));
    const toeOff = tmpT.set(TOE[0], TOE[1], TOE[2]).applyQuaternion(qF);
    let tx = ank.x + toeOff.x, tz = ank.z + toeOff.z;
    tx += wC * (cur.x - tx) + (nx ? wN * (nx.x - tx) : 0);
    tz += wC * (cur.z - tz) + (nx ? wN * (nx.z - tz) : 0);
    // re-evaluate with both weights against the original point (the two corrections are disjoint in practice)
    ank.x = tx - toeOff.x; ank.z = tz - toeOff.z;

    // the keyed kicking leg
    const K = P.kick;
    let wK = 0;
    if (K.w > 0 && K.side === s) {
      wK = K.w;
      ank.lerp(K.pos, wK);
      eul(qT, K.pitch, K.yaw / D2R, 0);
      qF.slerp(qT, wK);
      pole.normalize().lerp(K.pole, wK);
      L.toe.quaternion.slerp(qT.setFromAxisAngle(X, -K.toe * D2R), wK);
    }
    // plan-switch smoothing: carry the difference between the old and the new plan's foot as a decaying offset
    if (F.needOff) { F.offP.copy(F.ank).sub(ank); F.offQ.copy(F.q).multiply(qT.copy(qF).invert()); F.needOff = false; }
    if (F.fadeT < 0.3) { const k = (1 - smoother(0, 0.3, F.fadeT)) * (1 - lockY); ank.addScaledVector(F.offP, k); qF.premultiply(qT.identity().slerp(F.offQ, k)); }

    // keep the sole on (and never under) the turf
    const toeY = ank.y + tmpT.set(TOE[0], TOE[1], TOE[2]).applyQuaternion(qF).y;
    const tipY = ank.y + tmpT.set(0, TOE[1], TOE[2] + TOE_LEN * 0.8).applyQuaternion(qF).y + (wK > 0 ? Math.sin(K.toe * D2R) * TOE_LEN * 0.8 * wK : 0);
    const heelY = ank.y + tmpT.set(HEEL[0], HEEL[1], HEEL[2]).applyQuaternion(qF).y;
    const low = Math.min(toeY, tipY, heelY);
    if (low < 0) ank.y -= low; else ank.y -= low * lockY * (1 - wK);

    // two-bone IK
    const dvec = tmpD.copy(ank).sub(H);
    let d = dvec.length();
    // soft reach: ease into full extension instead of snapping the knee straight
    const full = L.l1 + L.l2, soft0 = full * lerp(0.93, 0.985, lockY * (1 - wK)), span = full * 0.998 - soft0;
    if (d > soft0) { const d2 = soft0 + span * (1 - Math.exp(-(d - soft0) / span)); dvec.multiplyScalar(d2 / d); d = d2; ank.copy(H).add(dvec); }
    const n = dvec.multiplyScalar(1 / d);
    const hinge = tmpM.crossVectors(pole, n);
    if (hinge.lengthSq() < 1e-8) hinge.set(1, 0, 0).applyQuaternion(qHipsW);
    hinge.normalize();
    const pp = tmpP.crossVectors(n, hinge);
    const aa = (L.l1 * L.l1 - L.l2 * L.l2 + d * d) / (2 * d), hh = Math.sqrt(Math.max(0, L.l1 * L.l1 - aa * aa));
    knee.copy(H).addScaledVector(n, aa).addScaledVector(pp, hh);
    aim(qA, hinge, tmpT.copy(knee).sub(H).normalize(), L.c1);
    aim(qB, hinge, tmpT.copy(ank).sub(knee).normalize(), L.c2);
    L.up.quaternion.copy(qT.copy(qHipsW).invert()).multiply(qA);
    L.lo.quaternion.copy(qT.copy(qA).invert()).multiply(qB);
    L.foot.quaternion.copy(qT.copy(qB).invert()).multiply(qF);

    F.ank.copy(ank); F.q.copy(qF); F.has = true;
    F.toe.set(TOE[0], TOE[1], TOE[2]).applyQuaternion(qF).add(ank);
    F.knee = F.knee || new V3(); F.knee.copy(knee); F.hip = F.hip || new V3(); F.hip.copy(H);
    F.lock = t <= cur.off ? 1 : 0;
  }
  const tmpF = new V3(), tmpT = new V3(), tmpD = new V3(), tmpM = new V3(), tmpP = new V3(), qT = new Q4(), qA = new Q4(), qB = new Q4();
  const bx = new V3(), by = new V3(), bz = new V3();
  // world rotation that maps the bone's hinge axis (X) onto `hinge` and its rest child direction `c` onto `dir`
  function aim(out, hinge, dir, c) {
    bz.crossVectors(hinge, dir).normalize(); bx.crossVectors(dir, bz).normalize();
    mA.makeBasis(bx, dir, bz);
    by.copy(c); bz.crossVectors(X, by).normalize();
    mB.makeBasis(X, by, bz);
    m1.multiplyMatrices(mA, mB.transpose());
    return out.setFromRotationMatrix(m1);
  }

  function pose(t) {
    // 1. mocap
    const wI = plan.wIdle(t), wR = (1 - wI) * plan.wRun(t), wW = (1 - wI) * (1 - plan.wRun(t));
    const ph = plan.psi(t) + (hand > 0 ? 0 : 0.5);
    act.idle.setEffectiveWeight(wI); act.walk.setEffectiveWeight(wW); act.run.setEffectiveWeight(wR);
    act.idle.time = clock % act.idle.getClip().duration;
    act.walk.time = (clipPhase(GAIT.walk, ph) % 1) * act.walk.getClip().duration;
    act.run.time = (clipPhase(GAIT.run, ph) % 1) * act.run.getClip().duration;
    // The mixer only writes a bone when its own result changed, so first hand back last frame's mocap values:
    // otherwise the procedural edits below would pile up on bones the mixer chose to skip.
    if (mocapValid) { touched.forEach((b, i) => b.quaternion.copy(mocapQ[i])); bone.Hips.position.copy(mocapHips); }
    mixer.update(0);
    touched.forEach((b, i) => mocapQ[i].copy(b.quaternion)); mocapHips.copy(bone.Hips.position); mocapValid = true;

    // 2. root
    const yawNow = plan.yaw(t);
    group.position.set(plan.rx(t), 0, plan.rz(t));
    group.rotation.set(0, yawNow, 0);
    qYaw.setFromAxisAngle(Y, yawNow);

    // 3. procedural layers
    clearPose();
    plan.layer(t);
    const hips = bone.Hips;
    if (P.wHips > 0) {
      hips.position.y = lerp(hips.position.y, P.hipsY / SCALE, P.wHips);
      hips.position.x = lerp(hips.position.x, 0, P.wHips);
      hips.quaternion.slerp(eul(q1, P.hipsPitch, P.hipsYaw, P.hipsRoll), P.wHips);
    }
    hips.position.x += P.addHipsX / SCALE; hips.position.y += P.addHipsY / SCALE; hips.position.z += P.addHipsZ / SCALE;
    if (P.wSpine > 0) {
      eul(q1, P.spPitch / 3, P.spYaw / 3, P.spRoll / 3);
      bone.Spine.quaternion.slerp(q1, P.wSpine); bone.Spine1.quaternion.slerp(q1, P.wSpine); bone.Spine2.quaternion.slerp(q1, P.wSpine);
    }
    if (P.addSpPitch || P.addSpRoll || P.addSpYaw) {
      eul(q1, P.addSpPitch / 2, P.addSpYaw / 2, P.addSpRoll / 2);
      bone.Spine.quaternion.multiply(q1); bone.Spine2.quaternion.multiply(q1);
    }
    if (P.arm.L.w > 0) setArm('L', P.arm.L);
    if (P.arm.R.w > 0) setArm('R', P.arm.R);

    // 4. plan-switch crossfade of the upper body
    //    (the difference between the old and the new pose is kept as an offset that decays, so nothing freezes)
    if (fadeInit) {
      fadeBones.forEach((b, i) => fadeQ[i].multiply(q1.copy(b.quaternion).invert()));
      fadeHips.sub(hips.position); fadeInit = false;
    }
    if (fadeT < fadeDur) {
      const k = 1 - smoother(0, fadeDur, fadeT);
      fadeBones.forEach((b, i) => b.quaternion.premultiply(q1.identity().slerp(fadeQ[i], k)));
      hips.position.addScaledVector(fadeHips, k);
    }

    // 5. head
    qHipsW.copy(qYaw).multiply(hips.quaternion);
    hipsW.copy(hips.position).multiplyScalar(SCALE).applyQuaternion(qYaw).add(group.position);
    if (P.head.w > 0) {
      qChest.copy(qHipsW).multiply(bone.Spine.quaternion).multiply(bone.Spine1.quaternion).multiply(bone.Spine2.quaternion);
      const d = v1.copy(P.head.target).sub(v2.set(hipsW.x, hipsW.y + 0.62, hipsW.z)).normalize().applyQuaternion(q1.copy(qChest).invert());
      const yw = clamp(Math.atan2(d.x, d.z), -1.25, 1.25), pt = clamp(-Math.asin(clamp(d.y, -1, 1)), -0.6, 0.85);
      const k = fadeT < fadeDur ? P.head.w * smoother(0, fadeDur, fadeT) : P.head.w;
      bone.Neck.quaternion.slerp(q1.setFromEuler(e1.set(pt * 0.4, yw * 0.4, 0, 'YXZ')), k);
      bone.Head.quaternion.slerp(q1.setFromEuler(e1.set(pt * 0.6, yw * 0.6, 0, 'YXZ')), k);
    }

    // 6. legs
    solveLeg('L', t, yawNow); solveLeg('R', t, yawNow);
  }

  // ------------------------------------------------------------------ API
  function reset(opts) {
    if (opts && opts.foot) hand = opts.foot === 'left' ? -1 : 1;
    footState.L.has = footState.R.has = false;
    setPlan(readyPlan, 0);
    state = 'ready'; strikeT = Infinity; pendingReact = null; reactAt = -1;
  }
  /* Who is stepping up. Cheap: recolours the shared material, swaps the number texture, rescales the model. */
  function setTaker(profile) {
    who = profile || null;
    const p = who || {}, look = p.look || {}, build = p.build || {}, kit = body.userData.kit;
    kit.uSkin.value.set(look.skin ?? KITS.away.skin ?? 0xc68e6a);
    kit.uHair.value.set(look.hair ?? 0x17110c);
    kit.uBoots.value.set(look.boots ?? KITS.away.boots ?? 0x15171c);
    kit.uNumber.value = numberTexture(String(p.number ?? 9));
    const girth = clamp(build.girth ?? 1, 0.9, 1.1);
    model.scale.set(girth, clamp(build.height ?? 1, 0.9, 1.1), girth);
    hand = p.foot === 'left' ? -1 : 1;
    const run = p.run || {};
    mark = run.mark || MARKS[run.style] || MARKS.normal;
    if (plan && plan.kind === 'ready') reset();          // already waiting: move to his own mark
  }
  function startRunUp(o = {}) {
    const h = o.foot ? (o.foot === 'left' ? -1 : 1) : who ? hand : 1;
    if (o.mark) mark = o.mark;                           // (a mark that differs from where he is standing makes him jump there)
    if (h !== hand || o.mark || !plan || plan.kind !== 'ready') { hand = h; footState.L.has = footState.R.has = false; setPlan(readyPlan, 0); }
    setPlan(() => kickPlan({ duration: o.duration ?? 1.7, aimX: o.aimX ?? 0, aimY: o.aimY ?? 0.3, power: o.power ?? 0.7, style: o.style, disguise: o.disguise }), 0.3);
    strikeT = plan.T; state = 'runup'; pendingReact = null; reactAt = -1;
  }
  function react(kind) {
    if (!plan) return;
    if (plan.kind === 'kick' && time < strikeT + 0.45) { pendingReact = kind; reactAt = strikeT + 0.45; return; }   // let the follow-through land first
    setPlan(kind === 'goal' ? goalPlan : savedPlan, 0.3);
    state = 'react'; reactAt = -1; pendingReact = null;
  }
  function update(dt) {
    if (!plan) return;
    time += dt; clock += dt; fadeT += dt; footState.L.fadeT += dt; footState.R.fadeT += dt;
    if (plan.kind === 'kick') state = time < strikeT - 0.3 ? 'runup' : time < strikeT ? 'strike' : 'follow';
    if (reactAt >= 0 && plan.kind === 'kick' && time >= reactAt) { const k = pendingReact; reactAt = -1; react(k); }
    pose(time);
  }

  const api = {
    group, update, reset, startRunUp, react, setTaker,
    getState: () => state,
    getTaker: () => who,
    // extras (not part of the contract, handy for the integrator and for tests)
    getTimeToStrike: () => (plan && plan.kind === 'kick' ? strikeT - time : Infinity),   // seconds until contact (negative after)
    getHeadPosition: (out = new V3()) => bone.Head.getWorldPosition(out),               // needs the scene's matrices up to date
    getInfo: () => ({ state, time, plan, feet: footState, hand, hips: hipsW, bone }),
    debug: {
      kick() { reset(); startRunUp({ duration: 1.7, aimX: 0.6, aimY: 0.5, power: 0.8 }); },
      goal() { reset(); startRunUp({ duration: 1.7, aimX: 0.6, aimY: 0.5, power: 0.8 }); pendingReact = 'goal'; reactAt = 2.4; },
      saved() { reset(); startRunUp({ duration: 1.7, aimX: 0.6, aimY: 0.5, power: 0.8 }); pendingReact = 'saved'; reactAt = 2.4; },
    },
  };
  reset();
  return api;
}
