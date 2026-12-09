// The goalkeeper's body, for outside views only.
//
// In first person you are a pair of gloves on sleeved arms; a replay camera needs a whole keeper
// in the goal. This is the same rigged mannequin as the taker (Mixamo X Bot), repainted from its
// bind pose with a keeper's kit: the slate-navy long-sleeved jersey and volt stripe of the
// first-person sleeves (see gloves.js), dark shorts, and big white gloves for hands.
// One skinned mesh, one draw call; hidden unless a replay shows it.
//
// It has no animation clips. Every pose is built from what the replay recorded of YOUR hands:
//   bake(samples, info)   one pass over the recording works out where the body has to be at each
//                         moment (feet, shoulders, lean, when it leaves the ground and how it lands)
//   pose(time, input)     poses the skeleton at a recorded instant: trunk first, then two-bone IK
//                         puts the hands on the recorded gloves and the feet on the turf (or lets
//                         them trail when the keeper is in the air)
// Because bake sees the whole recording it can time the dive to the save: before the ball is on
// its way the body stays on its feet however far the hands wander, and once the save (or the goal)
// has happened it lets go of the recorded hands and falls and lands under gravity.
//
// World frame as in world.js: the keeper stands on the goal line facing -Z, +X is the keeper's
// right. The model faces +Z with its left at +X, so the group is turned half a turn; every bone
// of this rig has an identity rest rotation.

import { KEEPER } from './world.js';

const D2R = Math.PI / 180;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// Kit colours (sRGB 0..1). Sleeve, volt, white and black are the ones gloves.js paints with.
const KIT = {
  shirt: [0.17, 0.20, 0.25], volt: [0.80, 0.96, 0.16], glove: [0.93, 0.94, 0.95], black: [0.085, 0.09, 0.105],
  shorts: [0.10, 0.115, 0.15], socks: [0.17, 0.20, 0.25], skin: [0.76, 0.58, 0.45], hair: [0.20, 0.13, 0.07], boots: [0.80, 0.96, 0.16],
};

// Body proportions that the planning needs (metres; measured from the rig).
const READY_SHOULDER_Y = 1.25;     // shoulder line in the crouched ready stance
const ARM_REACH = 0.56;            // shoulder joint to wrist, arm straight
const PALM = 0.10;                 // wrist to the middle of the palm
const HAND_BEHIND_BALL = 0.12;     // the recorded gloves sit on the plane the ball crosses; a hand goes behind the ball
const GLOVE_SCALE = 1.3;           // gloves are bulkier than bare hands
const LIE_SHOULDER_Y = 0.26;       // shoulder line when lying on one side
const STATE = 6;                   // baked floats per sample: feet x, shoulder x, shoulder y, lean, attach, shuffle

export async function createKeeperBody(ctx) {
  const THREE = ctx.THREE;
  const V3 = THREE.Vector3, Q4 = THREE.Quaternion;
  const gltf = await ctx.gltfLoader.loadAsync(ctx.assets + 'models/xbot.glb');
  const model = gltf.scene;
  const group = new THREE.Group();
  group.name = 'keeper_body';
  group.add(model);
  group.rotation.y = Math.PI;                       // face down the pitch
  group.visible = false;                            // only replays show it

  // ------------------------------------------------------------------ bones
  const bone = {};
  model.traverse(o => { if (o.isBone) bone[o.name.replace('mixamorig', '')] = o; });
  const armature = bone.Hips.parent;
  const SCALE = armature.scale.x;                   // the armature is in centimetres
  const limb = {};
  for (const s of ['L', 'R']) {
    const n = s === 'L' ? 'Left' : 'Right';
    const L = limb[s] = {
      up: bone[n + 'UpLeg'], lo: bone[n + 'Leg'], foot: bone[n + 'Foot'],
      sh: bone[n + 'Shoulder'], arm: bone[n + 'Arm'], fore: bone[n + 'ForeArm'], hand: bone[n + 'Hand'],
      mx: s === 'L' ? 1 : -1,                       // which way the limb points in model space
      wx: s === 'L' ? -1 : 1,                       // which side of the keeper it is on in the world
      palm: new V3(),
    };
    L.l1 = L.lo.position.length() * SCALE; L.l2 = L.foot.position.length() * SCALE;
    L.c1 = L.lo.position.clone().normalize(); L.c2 = L.foot.position.clone().normalize();
    L.a1 = L.fore.position.length() * SCALE; L.a2 = L.hand.position.length() * SCALE;
    L.hand.scale.setScalar(GLOVE_SCALE);
  }

  // ------------------------------------------------------------------ look
  const meshes = [];
  model.traverse(o => { if (o.isSkinnedMesh) meshes.push(o); });
  const skeleton = meshes[0].skeleton;
  const bi = name => skeleton.bones.indexOf(bone[name]);
  const body = buildBody();
  model.add(body);
  for (const m of meshes) { m.parent.remove(m); m.geometry.dispose(); }

  /* Both mannequin meshes plus three generated garments (a jersey body that hides the ball-joint
     waist, two loose shorts legs) merged into one skinned mesh and painted per pixel from the
     bind pose, the way taker.js dresses the taker. */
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
    // a generated garment: stacked rings, each skinned to at most two bones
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
      let flip = 0; for (let k = 0; k < seg; k++) flip += (gp[k * 3] - rings[0].cx) * tn[k * 3] + (gp[k * 3 + 2] - rings[0].cz) * tn[k * 3 + 2];
      const sgn = flip < 0 ? -1 : 1;                // normals must point away from the tube's axis
      for (let i = 0; i < gp.length; i++) { P.push(gp[i]); N.push(tn[i] * sgn); }
      for (let i = 0; i < gi.length; i += 3) I.push(gi[i] + base, gi[i + (sgn < 0 ? 2 : 1)] + base, gi[i + (sgn < 0 ? 1 : 2)] + base);
      tg.dispose();
    };
    // jersey body: hem over the shorts up to the armpits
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
    for (const s of [1, -1]) {                      // shorts legs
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

    const col = c => ({ value: new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace) });
    const uniforms = {
      uShirt: col(KIT.shirt), uVolt: col(KIT.volt), uGlove: col(KIT.glove), uBlack: col(KIT.black), uShorts: col(KIT.shorts),
      uSocks: col(KIT.socks), uSkin: col(KIT.skin), uHair: col(KIT.hair), uBoots: col(KIT.boots), uNumber: { value: numberTexture('1') },
    };
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0, side: THREE.DoubleSide });
    mat.onBeforeCompile = sh => {
      Object.assign(sh.uniforms, uniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float garb;\nvarying vec3 vRest;\nvarying float vGarb;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vRest = position; vGarb = garb;
          { // loosen the painted-on cloth, pad the gloves, give the hair some volume
            float ax = abs(position.x), y = position.y, puff = 0.0;
            if (garb < 0.5) {
              if (y > 1.0 && y < 1.5 && ax < 0.2) puff = 0.007;
              if (y > 1.3 && ax >= 0.2 && ax < 0.67) puff = 0.009;
              if (ax >= 0.67) puff = 0.007;
              if (y > 1.60 && ax < 0.2 && y > mix(1.60, 1.735, smoothstep(-0.05, 0.085, position.z))) puff = 0.009;
              if (y > 0.415 && y < 0.47) puff = 0.004;
            }
            transformed += normalize(normal) * puff;
          }`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec3 vRest; varying float vGarb;
          uniform vec3 uShirt, uVolt, uGlove, uBlack, uShorts, uSocks, uSkin, uHair, uBoots; uniform sampler2D uNumber;
          float kitRough;
          vec3 kitColour(vec3 p, float garb) {
            float ax = abs(p.x); vec3 c = uSkin; kitRough = 0.62;
            bool shirt = garb > 0.5 && garb < 1.5, shorts = garb > 1.5;
            if (garb < 0.5) {
              if (ax >= 0.2 && p.y > 1.25) {                                    // the arms, held out sideways in the bind pose
                if (ax < 0.655) { c = uShirt; kitRough = 0.86;                  // long sleeve with the volt stripe along the top
                  if (p.y > 1.44 && abs(p.z + 0.05) < 0.011) c = uVolt; }
                else if (ax < 0.70) { c = uGlove; kitRough = 0.7;               // wristband
                  if (abs(ax - 0.677) < 0.009) c = uVolt; }
                else { c = uGlove; kitRough = 0.55;                             // glove: white, volt flash on the back, dark finger tips
                  if (p.y > 1.44 && abs(p.z + 0.05) < 0.02 && ax < 0.80) c = uVolt;
                  if (ax > 0.875) c = mix(c, uBlack, 0.85); }
              }
              else if (p.y < 0.125) { c = uBoots; kitRough = 0.38; if (p.y < 0.016) c = uBlack; }
              else if (p.y < 0.47) { c = uSocks; kitRough = 0.9; if (p.y > 0.415) c = uVolt; }
              else if (p.y < 0.66) { c = uSkin; }
              else if (p.y < 1.0) shorts = true;
              else if (p.y < 1.5 && ax < 0.2) shirt = true;
              else if (p.y >= 1.5 && ax < 0.2) {
                float hairline = mix(1.60, 1.735, smoothstep(-0.05, 0.085, p.z));
                hairline -= 0.03 * smoothstep(0.055, 0.085, ax) * step(0.0, p.z);
                if (p.y > hairline) { c = uHair; kitRough = 0.5; }
                else if (p.z > 0.05) {
                  vec2 e = vec2(ax - 0.031, p.y - 1.662);
                  float eye = smoothstep(0.017, 0.007, length(e * vec2(1.0, 1.9)));
                  float brow = smoothstep(0.006, 0.002, abs(p.y - 1.682 + 0.08 * (ax - 0.03))) * smoothstep(0.062, 0.05, ax) * smoothstep(0.008, 0.016, ax);
                  float mouth = smoothstep(0.004, 0.001, abs(p.y - 1.598)) * smoothstep(0.028, 0.02, ax);
                  c = mix(c, uSkin * 0.25, max(max(eye * 0.8, brow * 0.7), mouth * 0.45));
                }
              }
            }
            if (shorts) { c = uShorts; kitRough = 0.82;
              if (abs(ax - 0.098) > 0.086 && ax > 0.098 && abs(p.z - 0.01) < 0.03) c = uVolt; }
            if (shirt) { c = uShirt; kitRough = 0.86;
              if (p.y > (garb > 0.5 ? 1.487 : 1.47) && ax < 0.125) c = uVolt;                // collar
              if (ax < 0.2) {
                vec2 uvF = vec2((p.x + 0.045) / 0.09, (p.y - 1.26) / 0.12);                // number, chest
                vec2 uvB = vec2((0.11 - p.x) / 0.22, (p.y - 1.13) / 0.28);                 // number, back
                vec2 uv = p.z > 0.0 ? uvF : uvB;
                if (uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0) c = mix(c, uVolt, texture2D(uNumber, uv).r);
              }
              float side = smoothstep(0.168, 0.18, ax) * smoothstep(0.035, 0.0, abs(p.z + 0.004)) * step(p.y, 1.36);
              c = mix(c, uVolt, side); }                                                   // volt piping down the flanks
            return c;
          }`)
        .replace('#include <color_fragment>', '#include <color_fragment>\n diffuseColor.rgb = kitColour(vRest, vGarb);')
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n roughnessFactor = kitRough;');
    };
    mat.customProgramCacheKey = () => 'lastline-keeper-kit';
    const mesh = new THREE.SkinnedMesh(geo, mat);
    mesh.name = 'keeper_body_mesh';
    mesh.bind(skeleton, meshes[0].bindMatrix);
    mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false;
    return mesh;
  }
  function numberTexture(txt) {
    if (typeof document === 'undefined') return new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, 128, 128);
    g.fillStyle = '#fff'; g.font = '900 122px "Arial Narrow", "Helvetica Neue", Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(txt, 64, 72);
    const t = new THREE.CanvasTexture(c); t.anisotropy = 4; t.generateMipmaps = true;
    return t;
  }

  // ------------------------------------------------------------------ planning (bake)
  // One row per recorded sample: where the feet are (x), where the middle of the shoulder line
  // has to be (x, y), how far the body leans (radians, + toward the keeper's right), how firmly the
  // hands follow the recording (1 before the save, 0 once the body is falling) and how busily
  // the feet are shuffling.
  let bakedT = new Float32Array(0), baked = new Float32Array(0), bakedN = 0;
  const pull = { on: false, t: 0, x: 0, y: 0 };      // at contact, draw the hands onto the ball

  /* Where the shoulder line wants to be so that hands at (hx, hy) are in comfortable reach of a
     keeper whose feet are at fx: the arms take up the first 30 cm and straighten as the reach grows. */
  function shoulderFor(fx, hx, hy, out) {
    const ex = hx - fx, ey = hy - READY_SHOULDER_Y, len = Math.hypot(ex, ey);
    const up = Math.max(0, ey) / (len || 1);                            // straight up the arms give their whole length
    const rho = lerp(0.30, 0.55 + 0.12 * up, smooth(0.3, 1.2 + 0.4 * (1 - up), len)), s = Math.max(0, len - rho) / (len || 1);
    out.x = fx + ex * s; out.y = READY_SHOULDER_Y + ey * s;
    return out;
  }

  /**
   * Work out the body's movement for a whole recording.
   * samples: [{ t, left: Vector3, right: Vector3 }, ...] in time order (the recorded gloves, world space)
   * info: { strike (time the ball was kicked), outcome (time the save or goal happened),
   *         contact: Vector3 or null (where the ball met the gloves),
   *         past: { t, x, y } or null (where and when the ball went through the gloves' plane on its way into the net) }
   */
  function bake(samples, info) {
    const n = samples.length, tO = info.outcome ?? Infinity, strike = info.strike ?? Infinity;
    if (bakedT.length < n) { bakedT = new Float32Array(n); baked = new Float32Array(n * STATE); }
    bakedN = n;
    // the nearer glove is drawn onto the ball around the instant of contact
    pull.on = false;
    if (info.contact && n) {
      let k = 0; while (k < n - 1 && samples[k].t < tO) k++;
      const L = samples[k].left, R = samples[k].right, c = info.contact;
      const dl = Math.hypot(c.x - L.x, c.y - L.y), dr = Math.hypot(c.x - R.x, c.y - R.y);
      const mx = (L.x + R.x) / 2, my = (L.y + R.y) / 2, dm = Math.hypot(c.x - mx, c.y - my);
      let dx = dm <= Math.min(dl, dr) ? c.x - mx : dl < dr ? c.x - L.x : c.x - R.x;
      let dy = dm <= Math.min(dl, dr) ? c.y - my : dl < dr ? c.y - L.y : c.y - R.y;
      const d = Math.hypot(dx, dy), max = 0.5;
      if (d > max) { dx *= max / d; dy *= max / d; }
      pull.on = true; pull.t = samples[k].t; pull.x = dx; pull.y = dy;
    }
    // beaten: if the ball went in within a glove's width of the hands, show daylight between them
    if (info.past && n) {
      let k = 0; while (k < n - 1 && samples[k].t < info.past.t) k++;
      const L = samples[k].left, R = samples[k].right, c = info.past, CLEAR = 0.36;
      const near = Math.hypot(c.x - L.x, c.y - L.y) < Math.hypot(c.x - R.x, c.y - R.y) ? L : R;
      let dx = near.x - c.x, dy = near.y - c.y; const d = Math.hypot(dx, dy);
      if (d < CLEAR) {
        if (d < 0.02) { dx = c.x > 0 ? -1 : 1; dy = 0; } else { dx /= d; dy /= d; }
        pull.on = true; pull.t = info.past.t; pull.x = dx * (CLEAR - d); pull.y = dy * (CLEAR - d);
      }
    }
    const S = { x: 0, y: 0 };
    let fx = 0, frozen = false, th = 0, sx = 0, sy = READY_SHOULDER_Y;
    let falling = false, judged = false, vx = 0, vy = 0, landY = READY_SHOULDER_Y, thLand = 0, attach = 1;
    for (let i = 0; i < n; i++) {
      const s = samples[i], t = s.t, dt = i ? Math.max(1e-4, t - samples[i - 1].t) : 0;
      const w = pullWeight(t);
      const hx = (s.left.x + s.right.x) / 2 + pull.x * w, hy = Math.max(0.1, (s.left.y + s.right.y) / 2 + pull.y * w);
      let shuffle = 0;
      if (i === 0) fx = clamp(hx * 0.9, -3.2, 3.2);
      if (!falling) {
        // feet: shuffle across under the hands, until the body commits to a dive
        // (briskly while the taker runs up; once the ball is struck there is only time for a step)
        if (!frozen) { const v = t < strike ? 2.6 : 1.1, want = clamp(hx * 0.9, -3.2, 3.2), step = clamp(want - fx, -v * dt, v * dt); fx += step; shuffle = dt ? Math.abs(step) / dt / 2.6 : 0; }
        shoulderFor(fx, hx, hy, S);
        // on its feet the body can only lean and crouch so far; the dive itself is allowed in the
        // last half second before the outcome, so that it peaks at the save
        const allow = tO === Infinity ? 0 : smooth(tO - 0.55, tO - 0.25, t);
        const gx = fx + clamp(S.x - fx, -0.5, 0.5), gy = clamp(S.y, 0.62, 1.46);
        sx = lerp(gx, S.x, allow); sy = lerp(gy, S.y, allow);
        const off = Math.abs(sx - fx);
        frozen = frozen ? off > 0.45 : off > 0.7;
        const lean = Math.atan2(sx - fx, Math.max(0.05, sy));
        th = i ? th + (lean - th) * (1 - Math.exp(-dt / 0.035)) : lean;
        sy = Math.max(sy, lerp(0.5, LIE_SHOULDER_Y, smooth(0.9, 1.45, Math.abs(th))));     // never through the turf
        if (t >= tO && !judged && i > 2) {
          // the save is made (or missed): if the body is off its feet at this instant, from here it falls,
          // wherever the recorded hands go next
          judged = true;
          const reach = Math.hypot(sx - fx, sy);
          if (reach > 1.55 || Math.abs(th) > 40 * D2R) {
            let j = i - 1; while (j > 0 && t - bakedT[j] < 0.06) j--;
            const span = Math.max(1e-3, t - bakedT[j]);
            vx = clamp((sx - baked[j * STATE + 1]) / span, -3, 3); vy = clamp((sy - baked[j * STATE + 2]) / span, -2.5, 2.5);
            const lying = Math.abs(th) > 20 * D2R ? 1 : 0;      // a dive ends on its side; a straight jump comes down on its feet
            thLand = Math.sign(th) * 86 * D2R * lying; landY = lerp(1.2, LIE_SHOULDER_Y, lying);
            falling = true;
          }
        }
      } else {
        vy -= 9.81 * dt; sx += vx * dt; sy += vy * dt;
        if (sy <= landY) { sy = landY; vy = 0; vx *= Math.exp(-8 * dt); }                  // down, and sliding to a stop
        th += (thLand - th) * (1 - Math.exp(-dt / 0.14));
        attach = Math.max(0, attach - dt / 0.1);
      }
      bakedT[i] = t;
      const o = i * STATE;
      baked[o] = fx; baked[o + 1] = sx; baked[o + 2] = sy; baked[o + 3] = th; baked[o + 4] = attach; baked[o + 5] = shuffle;
    }
  }
  const pullWeight = t => (pull.on ? smooth(pull.t - 0.2, pull.t - 0.02, t) * (1 - smooth(pull.t + 0.08, pull.t + 0.3, t)) : 0);

  const st = new Float32Array(STATE);
  function stateAt(t) {
    if (!bakedN) { st[0] = 0; st[1] = 0; st[2] = READY_SHOULDER_Y; st[3] = 0; st[4] = 1; st[5] = 0; return st; }
    let lo = 0, hi = bakedN - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (bakedT[mid] <= t) lo = mid; else hi = mid; }
    const f = hi === lo ? 0 : clamp((t - bakedT[lo]) / (bakedT[hi] - bakedT[lo] || 1), 0, 1);
    for (let k = 0; k < STATE; k++) st[k] = lerp(baked[lo * STATE + k], baked[hi * STATE + k], f);
    return st;
  }

  // ------------------------------------------------------------------ posing
  const X = new V3(1, 0, 0), Y = new V3(0, 1, 0), Z = new V3(0, 0, 1);
  const qTurn = new Q4().setFromAxisAngle(Y, Math.PI), qRoll = new Q4(), qW = new Q4(), q1 = new Q4(), q2 = new Q4(), qA = new Q4(), qB = new Q4(), qP = new Q4();
  const v1 = new V3(), v2 = new V3(), v3 = new V3(), v4 = new V3(), v5 = new V3(), u = new V3(), fwd = new V3(0, 0, -1);
  const bx = new V3(), by = new V3(), bz = new V3(), mA = new THREE.Matrix4(), mB = new THREE.Matrix4(), m1 = new THREE.Matrix4();
  const e1 = new THREE.Euler(), handsMid = new V3();
  const defaultFingers = new V3(0, 1, 0), defaultPalm = new V3(0, 0, -1);

  /* World rotation that takes a bone's hinge axis (local X) onto `hinge` and its rest child direction `c` onto `dir`. */
  function aimLeg(out, hinge, dir, c) {
    bz.crossVectors(hinge, dir).normalize(); bx.crossVectors(dir, bz).normalize();
    mA.makeBasis(bx, dir, bz);
    by.copy(c); bz.crossVectors(X, by).normalize();
    mB.makeBasis(X, by, bz);
    m1.multiplyMatrices(mA, mB.transpose());
    return out.setFromRotationMatrix(m1);
  }
  /* World rotation that lays an arm bone (rest direction mx along X, elbow hinge on Y) along `dir` with the hinge on `hinge`. */
  function aimArm(out, hinge, dir, mx) {
    bx.copy(dir).multiplyScalar(mx); bz.crossVectors(bx, hinge).normalize(); by.crossVectors(bz, bx).normalize();
    mA.makeBasis(bx, by, bz);
    return out.setFromRotationMatrix(mA);
  }

  /**
   * Pose the body at a recorded instant.
   * time: seconds, on the same clock as the samples given to bake
   * input: { left, right: Vector3 (the recorded gloves, world space), qLeft, qRight: Quaternion or null
   *          (their orientation: fingers along local +Y, palm facing local -Z), ball: Vector3 or null (to look at) }
   */
  function pose(time, input) {
    const s = stateAt(time), fx = s[0], th = s[3], attach = s[4], shuffle = s[5];
    const dive = smooth(15 * D2R, 60 * D2R, Math.abs(th));
    const low = (1 - dive) * smooth(1.2, 0.7, s[2]);                    // squatting behind a low ball
    const sign = s[1] >= fx ? 1 : -1;                                   // the side the body is going to
    u.set(Math.sin(th), Math.cos(th), 0);                               // feet-to-head direction
    const bob = (1 - dive) * Math.sin(time * 9.5) * 0.012;              // alive on its toes while it waits

    // 1. trunk: lean sideways about the goal-line normal, crouch forward at the hips and through the spine
    const pitch = (lerp(24, 5, dive) + 30 * low) * D2R;
    qRoll.setFromAxisAngle(Z, -th);
    qW.copy(qRoll).multiply(qTurn).multiply(q1.setFromAxisAngle(X, pitch * 0.5));
    bone.Hips.quaternion.copy(q1.copy(qTurn).invert()).multiply(qW);
    q1.setFromEuler(e1.set(pitch * 0.5 / 3, 0, sign * dive * 0.06, 'YXZ'));       // and bend a little toward the ball in a dive
    bone.Spine.quaternion.copy(q1); bone.Spine1.quaternion.copy(q1); bone.Spine2.quaternion.copy(q1);
    limb.L.sh.quaternion.identity(); limb.R.sh.quaternion.identity();
    // put the hips where they bring the shoulder line onto its planned spot
    bone.Hips.position.set(0, 0, 0);
    group.updateMatrixWorld(true);
    limb.L.arm.getWorldPosition(v1); limb.R.arm.getWorldPosition(v2);
    v1.add(v2).multiplyScalar(0.5);
    v3.set(s[1] - v1.x, Math.max(0.2, s[2] + bob - v1.y), lerp(-0.22, -0.34, dive) - v1.z);
    bone.Hips.position.copy(armature.worldToLocal(v3));
    group.updateMatrixWorld(true);

    // 2. head: eyes on the ball
    if (input.ball) {
      bone.Spine2.getWorldQuaternion(q1); bone.Head.getWorldPosition(v1);
      v2.copy(input.ball).sub(v1).normalize().applyQuaternion(q1.invert());
      const yw = clamp(Math.atan2(v2.x, v2.z), -1.2, 1.2), pt = clamp(-Math.asin(clamp(v2.y, -1, 1)), -0.9, 0.7);
      bone.Neck.quaternion.setFromEuler(e1.set(pt * 0.4, yw * 0.4, 0, 'YXZ'));
      bone.Head.quaternion.setFromEuler(e1.set(pt * 0.6, yw * 0.6, 0, 'YXZ'));
    }

    // 3. arms: two-bone IK from each shoulder to its glove
    const w = pullWeight(time);
    handsMid.set(0, 0, 0);
    for (const k of ['L', 'R']) {
      const A = limb[k], rec = k === 'L' ? input.left : input.right, qRec = k === 'L' ? input.qLeft : input.qRight;
      const sh = A.arm.getWorldPosition(v1);
      // where the palm goes: on the recorded glove (just behind the ball), or stretched out ahead once the body is falling
      const palm = v2.set(rec.x + pull.x * w, Math.max(0.07, rec.y + pull.y * w), rec.z + HAND_BEHIND_BALL);
      if (attach < 1) {
        v3.copy(sh).addScaledVector(u, 0.58).addScaledVector(fwd, 0.16); v3.x += A.wx * 0.03; v3.y = Math.max(0.07, v3.y);
        palm.lerpVectors(v3, palm, attach);
      }
      // fingers: partly the way the glove was turned, partly simply on along the arm
      const reach = v3.copy(palm).sub(sh).normalize();
      const fingers = v4.copy(qRec ? v4.copy(defaultFingers).applyQuaternion(qRec) : defaultFingers).multiplyScalar(0.5 * attach).addScaledVector(reach, 1 - 0.5 * attach).normalize();
      const wrist = v2.addScaledVector(fingers, -PALM * GLOVE_SCALE);
      A.palm.copy(wrist).addScaledVector(fingers, PALM * GLOVE_SCALE);
      const n = v3.copy(wrist).sub(sh), d = clamp(n.length(), 0.1, (A.a1 + A.a2) * 0.999);
      n.normalize();
      // the elbow points down and out from the trunk
      const pole = v5.set(A.wx * 0.6, -1, 0.3).applyQuaternion(qRoll);
      pole.addScaledVector(n, -pole.dot(n)).normalize();
      const a = (A.a1 * A.a1 - A.a2 * A.a2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, A.a1 * A.a1 - a * a));
      const upper = v5.copy(pole).multiplyScalar(h).addScaledVector(n, a);          // shoulder -> elbow
      const lower = v3.copy(n).multiplyScalar(d).sub(upper).normalize(); upper.normalize();
      const hinge = by.crossVectors(lower, upper).multiplyScalar(A.mx);
      if (hinge.lengthSq() < 1e-6) hinge.crossVectors(n, pole).multiplyScalar(-A.mx);
      const hg = v1.copy(hinge).normalize();
      aimArm(qA, hg, upper, A.mx); aimArm(qB, hg, lower, A.mx);
      A.sh.getWorldQuaternion(qP);
      A.arm.quaternion.copy(qP.invert()).multiply(qA);
      A.fore.quaternion.copy(q1.copy(qA).invert()).multiply(qB);
      // hand: fingers along `fingers`, palm toward the taker (or the way the glove faced)
      const palmN = v3.copy(defaultPalm); if (qRec) palmN.applyQuaternion(qRec).lerp(defaultPalm, 1 - attach).normalize();
      bx.copy(fingers).multiplyScalar(A.mx);
      by.copy(palmN).multiplyScalar(-1).addScaledVector(bx, palmN.dot(bx)).normalize();
      bz.crossVectors(bx, by);
      q2.setFromRotationMatrix(mA.makeBasis(bx, by, bz));
      A.hand.quaternion.copy(q1.copy(qB).invert()).multiply(q2);
      handsMid.addScaledVector(A.palm, 0.5);
    }

    // 4. legs: feet on the turf while they can reach it, trailing behind the body when it flies
    bone.Hips.getWorldQuaternion(qW);
    const lean = smooth(0.25, 0.9, Math.abs(s[1] - fx));
    for (const k of ['L', 'R']) {
      const L = limb[k], near = L.wx === sign;
      const H = L.up.getWorldPosition(v1);
      // on the ground: a wide stance, the foot nearer the ball stepping out under the body as it leans
      const lift = shuffle * 0.06 * Math.max(0, Math.sin(fx * 9 + (k === 'L' ? 0 : Math.PI)));
      const ground = v2.set(fx + L.wx * 0.27 + sign * lean * (near ? 0.5 : 0.08), 0.084 + lift, near ? -0.03 - 0.12 * lean : -0.03);
      // in the air: the lower leg trails straight, the upper knee comes through
      const air = v3.copy(H).addScaledVector(u, near ? -0.80 : -lerp(0.74, 0.54, dive)).addScaledVector(fwd, near ? 0.10 : lerp(0.2, 0.42, dive));
      const fly = smooth(0.97, 1.12, ground.distanceTo(H) / (L.l1 + L.l2));
      const ank = v2.lerp(air, fly); ank.y = Math.max(ank.y, 0.07);
      const n = v3.copy(ank).sub(H); let d = n.length();
      const full = (L.l1 + L.l2) * 0.997; if (d > full) { n.multiplyScalar(full / d); d = full; ank.copy(H).add(n); }
      n.multiplyScalar(1 / d);
      const pole = v4.set(L.wx * 0.3, 0, -1).applyQuaternion(qRoll);                // knees forward and a little out
      const hinge = v5.crossVectors(pole, n);
      if (hinge.lengthSq() < 1e-8) hinge.set(-1, 0, 0).applyQuaternion(qRoll);
      hinge.normalize();
      const out = bx.crossVectors(n, hinge);                                        // which way the knee goes
      const a = (L.l1 * L.l1 - L.l2 * L.l2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, L.l1 * L.l1 - a * a));
      const knee = v4.copy(H).addScaledVector(n, a).addScaledVector(out, h);
      const hg = v5;                                                                 // aimLeg uses bx/by/bz, so keep the hinge in v5
      aimLeg(qA, hg, by.copy(knee).sub(H).normalize(), L.c1);
      aimLeg(qB, hg, by.copy(ank).sub(knee).normalize(), L.c2);
      L.up.quaternion.copy(q1.copy(qW).invert()).multiply(qA);
      L.lo.quaternion.copy(q1.copy(qA).invert()).multiply(qB);
      // foot: flat and slightly turned out on the turf, toes pointed in the air
      q1.copy(qTurn).multiply(q2.setFromAxisAngle(Y, L.mx * 0.22));
      q2.copy(qB).multiply(qP.setFromAxisAngle(X, 0.5));
      q1.slerp(q2, fly);
      L.foot.quaternion.copy(q2.copy(qB).invert()).multiply(q1);
    }
    group.updateMatrixWorld(true);
  }

  // ------------------------------------------------------------------ dev previews
  // tools/preview.html?mod=replayKeeper&neutral=1&drive=diveRight[&at=1.0]  (tools/keeper_sheet.html shows several at once)
  function demo(tx, ty, c) {
    const q = c && c.query, at = q && q.get('at') !== null ? +q.get('at') : 1.0;
    const samples = [], hit = 1.0;
    for (let t = 0; t <= 2.2; t += 1 / 60) {
      const k = smooth(0.62, 0.98, t), cx = lerp(0, tx, k), cy = lerp(1.25, ty, k);
      // hands side by side, turning to point away from the chest, the way keeper.js lays them out
      const ang = Math.atan2(-(cx - cx * 0.5), Math.max(-0.6, cy - 1.1) + 0.35), gx = Math.cos(ang) * 0.2, gy = Math.sin(ang) * 0.2;
      samples.push({ t, left: new V3(cx - gx, cy - gy, KEEPER.gloveZ), right: new V3(cx + gx, cy + gy, KEEPER.gloveZ), q: new Q4().setFromAxisAngle(Z, ang) });
    }
    const still = tx === 0 && ty === 1.25;
    bake(samples, { strike: 0.3, outcome: still ? Infinity : hit, contact: still ? null : new V3(tx, ty, KEEPER.gloveZ) });
    const i = clamp(Math.round(at * 60), 0, samples.length - 1), sm = samples[i];
    group.visible = true;
    pose(sm.t, { left: sm.left, right: sm.right, qLeft: sm.q, qRight: sm.q, ball: new V3(tx * 0.9, ty, -1.5) });
  }
  const debug = {
    ready: c => demo(0, 1.25, c),
    high: c => demo(0.3, 2.45, c),
    diveRight: c => demo(3.3, 1.9, c),
    diveLeft: c => demo(-3.3, 1.9, c),
    low: c => demo(-2.9, 0.3, c),
    lowRight: c => demo(2.9, 0.3, c),
    step: c => demo(1.3, 1.2, c),
  };

  return {
    group, bake, pose, debug,
    /** Middle of the two palms after the last pose (world space): where a held ball sits. */
    get handsMid() { return handsMid; },
  };
}
