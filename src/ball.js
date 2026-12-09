// The match ball: how it looks and how it flies.
import * as THREE from 'three';
import { BALL, GOAL, PITCH } from './world.js';

const GRAVITY = 9.81;
const DRAG = 0.0133;        // 0.5 * air density * drag coefficient * area / mass
const MAGNUS = 0.005;       // sideways/dipping acceleration per (rad/s * m/s) of spin x speed
const STEP = 1 / 240;       // fixed physics step

/* A classic panelled ball: dark patches at the twelve corners of an icosahedron. */
function buildBallMesh() {
  const geo = new THREE.SphereGeometry(BALL.radius, 48, 32);
  const t = (1 + Math.sqrt(5)) / 2;
  const corners = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
    .map(c => new THREE.Vector3(...c).normalize());
  const pos = geo.attributes.position, colors = new Float32Array(pos.count * 3), v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    let best = -1;
    for (const c of corners) best = Math.max(best, v.dot(c));
    const patch = THREE.MathUtils.smoothstep(best, 0.928, 0.94);      // inside a patch
    const shade = THREE.MathUtils.lerp(0.93, 0.035, patch);
    colors.set([shade, shade, shade * 1.02], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const mat = new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.42, clearcoat: 0.35, clearcoatRoughness: 0.4 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  return mesh;
}

export function createBall() {
  const mesh = buildBallMesh();
  const pos = new THREE.Vector3(), vel = new THREE.Vector3(), spin = new THREE.Vector3();
  const tmp = new THREE.Vector3(), axis = new THREE.Vector3(), force = new THREE.Vector3();
  let live = false;            // false = resting or held; physics off
  let acc = 0;
  let inNet = false;
  const events = [];           // 'bounce' | 'post' | 'net' collected during a step, read by the game

  function place(p) { pos.copy(p); vel.set(0, 0, 0); spin.set(0, 0, 0); live = false; inNet = false; mesh.position.copy(pos); }
  function placeOnSpot() { place(tmp.set(0, BALL.radius, PITCH.spotZ)); mesh.rotation.set(0.4, 0.2, 0); }

  function accel(p, v, out) {
    const speed = v.length();
    out.set(0, -GRAVITY, 0).addScaledVector(v, -DRAG * speed);
    out.addScaledVector(tmp.crossVectors(spin, v), MAGNUS);
    return out;
  }

  /* Bounce off a round bar running along `dir` through point `a` (posts and crossbar). */
  function hitBar(ax, ay, alongX) {
    // posts run along Y at (ax, *, 0); the crossbar runs along X at (*, ay, 0)
    const dx = alongX ? 0 : pos.x - ax, dy = alongX ? pos.y - ay : 0, dz = pos.z;
    if (alongX ? Math.abs(pos.x) > GOAL.halfWidth + GOAL.postRadius : pos.y > GOAL.height + GOAL.postRadius) return false;
    const d = Math.hypot(dx, dy, dz), min = BALL.radius + GOAL.postRadius;
    if (d >= min || d === 0) return false;
    const n = tmp.set(dx, dy, dz).divideScalar(d);
    const vn = vel.dot(n);
    if (vn < 0) vel.addScaledVector(n, -1.65 * vn);       // lose a little energy
    pos.addScaledVector(n, min - d);
    events.push('post');
    return true;
  }

  function step(dt) {
    const a = accel(pos, vel, force);
    vel.addScaledVector(a, dt);
    pos.addScaledVector(vel, dt);
    spin.multiplyScalar(1 - 0.25 * dt);

    // turf
    if (pos.y < BALL.radius) {
      pos.y = BALL.radius;
      if (vel.y < -0.6) { vel.y *= -0.55; vel.x *= 0.86; vel.z *= 0.86; events.push('bounce'); }
      else { vel.y = 0; const f = Math.max(0, 1 - 1.6 * dt); vel.x *= f; vel.z *= f; }
    }
    // the keeper's goal frame
    if (Math.abs(pos.z) < 0.4 && !inNet) {
      hitBar(-GOAL.halfWidth, 0, false); hitBar(GOAL.halfWidth, 0, false); hitBar(0, GOAL.height, true);
    }
    // inside the net: it catches the ball
    const inMouth = Math.abs(pos.x) < GOAL.halfWidth && pos.y < GOAL.height;
    if (pos.z > 0.25 && inMouth && !inNet) { inNet = true; events.push('net'); }
    if (inNet) {
      const f = Math.max(0, 1 - 6 * dt); vel.x *= f; vel.z *= f;
      const back = GOAL.depth - 0.25, side = GOAL.halfWidth - 0.15;
      if (pos.z > back) { pos.z = back; vel.z = Math.min(0, vel.z) * 0.2; }
      if (pos.x > side) { pos.x = side; vel.x = 0; } else if (pos.x < -side) { pos.x = -side; vel.x = 0; }
    }
  }

  function update(dt) {
    events.length = 0;
    if (!live) return events;
    acc += dt;
    while (acc >= STEP) { step(STEP); acc -= STEP; }
    mesh.position.copy(pos);
    // roll/spin the mesh so the panels visibly turn
    const speed = vel.length();
    if (spin.lengthSq() > 0.01) { mesh.rotateOnWorldAxis(axis.copy(spin).normalize(), spin.length() * dt); }
    else if (speed > 0.05) { axis.set(vel.z, 0, -vel.x).normalize(); mesh.rotateOnWorldAxis(axis, (speed / BALL.radius) * dt); }
    return events;
  }

  /* Work out the launch velocity that carries the ball from where it is to `target`
     (a point on the goal plane) in about `time` seconds, including drag and spin. */
  function solveLaunch(target, time, spinVec, opts) {
    const p0 = pos.clone(), v0 = target.clone().sub(p0).divideScalar(time);
    v0.y += 0.5 * GRAVITY * time;
    // opts.bounceZ: a skidding shot. Its height is set by where it first lands (this z, short of the goal),
    // not by target.y; it still crosses the line at target.x on time, at whatever height the bounce gives it.
    // (Meant for bounces within about 3 m of the line.)
    const skid = opts && opts.bounceZ !== undefined;
    const p = new THREE.Vector3(), v = new THREE.Vector3(), a = new THREE.Vector3(), s = spin.clone();
    spin.copy(spinVec);
    for (let iter = 0; iter < (skid ? 12 : 8); iter++) {
      if (skid) {                                          // the lift that drops it on the chosen patch of turf
        let lo = 0, hi = 0.75 * GRAVITY * time;
        for (let k = 0; k < 14; k++) {
          v0.y = (lo + hi) / 2; p.copy(p0); v.copy(v0);
          let t = 0;
          while (p.z < opts.bounceZ && t < 3 && !(p.y < BALL.radius && v.y < 0)) { accel(p, v, a); v.addScaledVector(a, STEP); p.addScaledVector(v, STEP); t += STEP; }
          if (p.z < opts.bounceZ) lo = v0.y; else hi = v0.y;
        }
      }
      p.copy(p0); v.copy(v0);
      let t = 0;
      while (p.z < target.z && t < 3) {
        accel(p, v, a); v.addScaledVector(a, STEP); p.addScaledVector(v, STEP); t += STEP;
        if (p.y < BALL.radius && v.y < 0) { p.y = BALL.radius; v.y *= -0.55; v.x *= 0.86; v.z *= 0.86; }
      }
      v0.x += (target.x - p.x) / time;
      if (!skid) v0.y += (target.y - p.y) / time;
      v0.z *= t / time;                                    // arrive on time
    }
    spin.copy(s);
    return v0;
  }

  function launch(velocity, spinVec) { vel.copy(velocity); spin.copy(spinVec); live = true; acc = 0; inNet = false; }

  /* Where and when the ball will cross the plane z = planeZ if nothing touches it. */
  function predict(planeZ) {
    const p = pos.clone(), v = vel.clone(), a = new THREE.Vector3();
    let t = 0;
    while (p.z < planeZ && t < 3) {
      accel(p, v, a); v.addScaledVector(a, STEP); p.addScaledVector(v, STEP); t += STEP;
      if (p.y < BALL.radius && v.y < 0) { p.y = BALL.radius; v.y *= -0.55; v.x *= 0.86; v.z *= 0.86; }
    }
    return { point: p, time: t };
  }

  return {
    mesh, pos, vel, spin,
    get live() { return live; }, set live(v) { live = v; },
    get inNet() { return inNet; },
    place, placeOnSpot, update, solveLaunch, launch, predict,
  };
}
