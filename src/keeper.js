// You: the pointer moves your gloves across the goal mouth, and the camera (your head)
// leans, drops and rolls with them so a wide reach feels like a dive.
import * as THREE from 'three';
import { KEEPER } from './world.js';
import { createPose } from './pose.js';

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
  const look = new THREE.Vector3();
  const pose = createPose({ gloveZ: KEEPER.gloveZ });
  const keys = new Set();
  if (gloves) { gloves.left.scale.setScalar(GLOVE_SCALE); gloves.right.scale.setScalar(GLOVE_SCALE); }
  let enabled = false, closing = 0, watching = 0, shake = 0, time = 0, auto = null, roll = 0;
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

    // hands: side by side, closing together as the ball arrives; pose.js dresses them (ready, catch,
    // scoop, dive, tip-over) and says where the body behind them is
    const want = ballInfo && ballInfo.arriving ? 1 : 0;
    closing += (want - closing) * (1 - Math.exp(-dt / 0.09));
    const p = pose.update(dt, centre, vel, closing, ballInfo ? ballInfo.speed : undefined);
    hand.left.copy(p.left.pos); hand.right.copy(p.right.pos);
    if (gloves) {
      gloves.left.position.copy(hand.left); gloves.right.position.copy(hand.right);
      gloves.left.quaternion.copy(p.left.quat); gloves.right.quaternion.copy(p.right.quat);
      if (gloves.setShape) { gloves.setShape('left', p.left.shape); gloves.setShape('right', p.right.shape); }
      else gloves.setSpread(THREE.MathUtils.clamp((p.left.shape.splay + p.right.shape.splay) / 2, 0, 1));
      if (gloves.setBody) gloves.setBody(p.chest, p.bodyQuat);
      else gloves.setShoulders(p.shoulderL, p.shoulderR);
      // his body turns see-through while a ball is on its way, so it never hides the ball from you
      // (ballInfo.flight, if the game passes it, covers the whole flight; arriving only the last few metres)
      watching += ((ballInfo && (ballInfo.flight || ballInfo.arriving) ? 1 : 0) - watching) * (1 - Math.exp(-dt / 0.08));
      if (gloves.setBallWatch) gloves.setBallWatch(watching);
    }
  }

  return {
    update, centre, hand, velocity: vel,
    setEnabled(v) { enabled = v; dom.style.cursor = v ? 'none' : ''; },
    addShake(v) { shake = Math.max(shake, v); },
    setAuto(fn) { auto = fn; },
  };
}
