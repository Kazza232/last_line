// You: the pointer moves your gloves across the goal mouth, and the camera (your head)
// leans, drops and rolls with them so a wide reach feels like a dive.
import * as THREE from 'three';
import { KEEPER } from './world.js';

const READY_Y = 1.25;            // glove height when the pointer is at the middle of the screen
const MAX_SPEED = 9.5;           // m/s: how fast a keeper's hands can travel
const SMOOTH = 0.075;            // seconds: lower is snappier
const GLOVE_SCALE = 1.2;         // slightly larger than life so the hands read clearly from behind

/* Critically damped follow with a speed limit (per axis state kept by the caller). */
function smoothDamp(cur, target, velRef, key, smoothTime, maxSpeed, dt) {
  const omega = 2 / smoothTime, x = omega * dt, exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  let change = cur - target;
  const maxChange = maxSpeed * smoothTime;
  change = THREE.MathUtils.clamp(change, -maxChange, maxChange);
  const tgt = cur - change;
  const temp = (velRef[key] + omega * change) * dt;
  velRef[key] = (velRef[key] - omega * temp) * exp;
  let out = tgt + (change + temp) * exp;
  if ((target - cur > 0) === (out > target)) { out = target; velRef[key] = 0; }
  return out;
}

export function createKeeper(camera, gloves, dom) {
  const R = KEEPER.reach;
  const pointer = { x: 0, y: 0 };                 // -1..1 across the window, +y is up
  const target = new THREE.Vector3(0, READY_Y, KEEPER.gloveZ);
  const centre = target.clone();                  // midpoint between the hands
  const vel = { x: 0, y: 0 };
  const camPos = new THREE.Vector3(0, KEEPER.eyeHeight, KEEPER.camZ), camVel = { x: 0, y: 0 };
  const look = new THREE.Vector3(), shoulderL = new THREE.Vector3(), shoulderR = new THREE.Vector3();
  const qRoll = new THREE.Quaternion(), zAxis = new THREE.Vector3(0, 0, 1), tmp = new THREE.Vector3();
  const qTiltL = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.24, 0.17, 0, 'YXZ'));
  const qTiltR = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.24, -0.17, 0, 'YXZ'));
  const keys = new Set();
  if (gloves) { gloves.left.scale.setScalar(GLOVE_SCALE); gloves.right.scale.setScalar(GLOVE_SCALE); }
  let enabled = false, closing = 0, shake = 0, time = 0, auto = null, roll = 0;
  const hand = { left: new THREE.Vector3(), right: new THREE.Vector3() };

  function onMove(e) {
    pointer.x = THREE.MathUtils.clamp((e.clientX / innerWidth) * 2 - 1, -1, 1);
    pointer.y = THREE.MathUtils.clamp(1 - (e.clientY / innerHeight) * 2, -1, 1);
  }
  addEventListener('pointermove', onMove);
  addEventListener('pointerdown', onMove);
  const KEY = { ArrowLeft: 'L', a: 'L', A: 'L', ArrowRight: 'R', d: 'R', D: 'R', ArrowUp: 'U', w: 'U', W: 'U', ArrowDown: 'D', s: 'D', S: 'D' };
  addEventListener('keydown', e => { if (KEY[e.key] && enabled) { keys.add(KEY[e.key]); e.preventDefault(); } });
  addEventListener('keyup', e => keys.delete(KEY[e.key]));
  addEventListener('blur', () => keys.clear());

  function update(dt, ballInfo) {
    time += dt;
    // held keys slide the pointer
    if (keys.size) {
      pointer.x = THREE.MathUtils.clamp(pointer.x + ((keys.has('R') ? 1 : 0) - (keys.has('L') ? 1 : 0)) * 2.6 * dt, -1, 1);
      pointer.y = THREE.MathUtils.clamp(pointer.y + ((keys.has('U') ? 1 : 0) - (keys.has('D') ? 1 : 0)) * 2.6 * dt, -1, 1);
    }
    // where the pointer says the hands should be, on the glove plane
    if (enabled) {
      target.x = pointer.x * R.maxX;
      target.y = pointer.y >= 0 ? THREE.MathUtils.lerp(READY_Y, R.maxY, pointer.y) : THREE.MathUtils.lerp(READY_Y, R.minY, -pointer.y);
    } else target.set(0, READY_Y, KEEPER.gloveZ);
    if (auto) { const a = auto(); if (a) { target.x = a.x; target.y = a.y; } }       // test driver
    target.x = THREE.MathUtils.clamp(target.x, R.minX, R.maxX);
    target.y = THREE.MathUtils.clamp(target.y, R.minY, R.maxY);

    centre.x = smoothDamp(centre.x, target.x, vel, 'x', SMOOTH, MAX_SPEED, dt);
    centre.y = smoothDamp(centre.y, target.y, vel, 'y', SMOOTH, MAX_SPEED, dt);

    // your body goes with your hands, but gently: the view drifts about half as far as the gloves,
    // sinks a little when you go low and wide, and barely tilts, so the ball stays easy to follow
    const wide = Math.abs(centre.x) / R.maxX, low = 1 - THREE.MathUtils.clamp(centre.y / 1.4, 0, 1);
    const wantX = centre.x * 0.5;
    const wantY = KEEPER.eyeHeight + (centre.y - READY_Y) * 0.22 - wide * (0.06 + 0.22 * low);
    camPos.x = smoothDamp(camPos.x, wantX, camVel, 'x', 0.24, 6, dt);
    camPos.y = smoothDamp(camPos.y, Math.max(0.6, wantY), camVel, 'y', 0.24, 4, dt);
    roll += ((-centre.x / R.maxX) * 0.05 - roll) * (1 - Math.exp(-dt / 0.3));

    shake *= Math.exp(-dt / 0.12);
    const breathe = Math.sin(time * 1.7) * 0.006;
    camera.position.set(camPos.x + (Math.random() - 0.5) * shake, camPos.y + breathe + (Math.random() - 0.5) * shake, camPos.z);
    look.set(camPos.x * 0.9, 2.2 + (camPos.y - KEEPER.eyeHeight) * 0.6, -11);   // tilted up a touch so the crossbar stays in view
    camera.up.set(0, 1, 0);
    camera.lookAt(look);
    camera.rotateZ(roll);

    // hands: side by side, closing together as the ball arrives
    const want = ballInfo && ballInfo.arriving ? 1 : 0;
    closing += (want - closing) * (1 - Math.exp(-dt / 0.09));
    const gap = THREE.MathUtils.lerp(0.22, 0.125, closing);
    // fingers point away from the chest: up for high balls, out for wide ones, down for low ones
    const chestX = camPos.x, chestY = camPos.y - 0.5;
    const ang = Math.atan2(-(centre.x - chestX), Math.max(-0.6, centre.y - chestY) + 0.35);
    qRoll.setFromAxisAngle(zAxis, ang);
    tmp.set(gap, 0, 0).applyQuaternion(qRoll);
    hand.left.set(centre.x - tmp.x, centre.y - tmp.y, KEEPER.gloveZ);
    hand.right.set(centre.x + tmp.x, centre.y + tmp.y, KEEPER.gloveZ);
    if (gloves) {
      gloves.left.position.copy(hand.left); gloves.right.position.copy(hand.right);
      // fingers lean a little outward and tip away from you; palms turn slightly inward
      gloves.left.quaternion.setFromAxisAngle(zAxis, ang + 0.17 * (1 - closing)).multiply(qTiltL);
      gloves.right.quaternion.setFromAxisAngle(zAxis, ang - 0.17 * (1 - closing)).multiply(qTiltR);
      const speed = Math.hypot(vel.x, vel.y);
      gloves.setSpread(THREE.MathUtils.clamp(0.25 + speed / 6 + closing * 0.5, 0, 1));
      // the arms rise from below the hands rather than slanting across the view
      const lead = (centre.x - camPos.x) * 0.7, drop = -0.8 + Math.min(0, centre.y - camPos.y) * 0.5;
      shoulderL.set(-0.26 + lead, drop, -0.6).applyAxisAngle(zAxis, roll).add(camera.position);
      shoulderR.set(0.26 + lead, drop, -0.6).applyAxisAngle(zAxis, roll).add(camera.position);
      gloves.setShoulders(shoulderL, shoulderR);
    }
  }

  return {
    update, centre, hand, velocity: vel,
    setEnabled(v) { enabled = v; dom.style.cursor = v ? 'none' : ''; },
    addShake(v) { shake = Math.max(shake, v); },
    setAuto(fn) { auto = fn; },
  };
}
