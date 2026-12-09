// Slow-motion replays of the moments worth seeing again, from a TV camera.
//
// Record: every frame of the run-up, the flight and the first second after the outcome goes into
//         a rolling buffer: the ball, both gloves, and the pose of every bone of the taker (so the
//         replay does not depend on how taker.js animates him).
// Judge:  when the match decides a penalty it asks outcome(); goals, catches, woodwork and saves
//         where the gloves had to travel are worth a replay, routine stops and misses are not.
// Play:   the match hands over with play() once the live moment has landed and the screen has
//         dipped to black. The first-person gloves and the live taker are hidden; a stand-in taker
//         (a clone sharing his mesh), the ball and the keeper's body (replayKeeper.js) are driven
//         from the buffer, slowed to about a third of real speed through the strike and the
//         save or goal, and seen from a broadcast camera that only ever drifts. The crowd and the
//         stadium stay live. It ends on black with everything put back exactly as it was, and
//         the match carries on to the next penalty. Nothing here touches the score or the ball's
//         physics: the replay only ever moves what is drawn.
//
//   const replay = createReplay({ scene, camera, ball, keeper, taker, gloves, stadium, ui, body });
//   createGame({ ..., replay });                 // game.js calls outcome(), ballEvent() and play()
//   replay.update(dt, game.state);               // every frame, after the taker and gloves have updated

import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { BALL, KEEPER } from './world.js';

const CAPACITY = 560;            // samples kept (at most 75 a second, so about 7.5 s)
const MIN_STEP = 1 / 75;         // do not sample faster than this on high-refresh screens
const TAIL = 1.0;                // seconds recorded after the outcome
const LEAD_IN = 0.7;             // seconds of run-up shown before the strike
const LEAD_OUT = 0.75;           // seconds shown after the outcome
const SLOW = 0.3;                // playback speed through the strike and the save or goal
const MIN_LENGTH = 2.5, MAX_LENGTH = 4.0;   // seconds a replay lasts on screen
const FADE = 0.32;               // dip to black at the end (matches the #fade transition)
const HEAD = 24;                 // floats per sample before the taker's bones: t, ball p+q, left p+q, right p+q, spread, spare
const STORE_KEY = 'lastline.replays';

const clamp = THREE.MathUtils.clamp, lerp = THREE.MathUtils.lerp;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/* The broadcast cameras. Each returns where it stands and what it looks at for a replay that is
   `p` (0..1, eased) of the way through; `s` is the side the ball went (+1 = the keeper's right),
   `end` is where the ball was when the penalty was decided. They push in or track by a metre or
   so over the whole replay and nothing more: fast camera moves made the owner dizzy. */
const CAMERAS = {
  // high behind the taker, looking down the shot at the goal
  high: { fov: 21, follow: 0.12, at(p, s, end, pos, look) { pos.set(-s * lerp(3.4, 3.0, p), lerp(5.4, 5.0, p), lerp(-25.5, -23.5, p)); look.set(end.x * 0.3, 1.15, -1.5); } },
  // low beside the goal on the side the ball went, so the dive comes toward the lens
  side: { fov: 31, follow: 0.22, at(p, s, end, pos, look) { pos.set(s * lerp(8.2, 7.4, p), lerp(0.75, 0.85, p), lerp(-4.4, -3.9, p)); look.set(s * 0.9, 1.2, -0.5); } },
  // behind the net: the ball comes at the lens and the net stops it
  net: { fov: 40, follow: 0.10, at(p, s, end, pos, look) { pos.set(end.x * 0.45 + s * lerp(0.5, 0.2, p), lerp(1.55, 1.45, p), lerp(5.6, 4.9, p)); look.set(end.x * 0.35, 1.05, -6); } },
  // on the pitch, raised, across the face of the goal: the whole dive in profile
  front: { fov: 27, follow: 0.18, at(p, s, end, pos, look) { pos.set(-s * lerp(6.8, 6.1, p), lerp(2.5, 2.3, p), lerp(-11.2, -10.2, p)); look.set(end.x * 0.45, 1.2, -0.2); } },
};
const CAMERA_FOR = { goal: ['net', 'high', 'side'], save: ['front', 'side'], catch: ['front', 'high'], post: ['side', 'front'], wide: ['high'] };

export function createReplay({ scene, camera, ball, keeper, taker, gloves, stadium, ui, body }) {
  const Q = new URLSearchParams(location.search);
  const hud = document.getElementById('hud'), button = document.getElementById('btn-replays');

  /* ---------- the on/off switch on the title screen ---------- */
  let enabled = true;
  try { enabled = localStorage.getItem(STORE_KEY) !== 'off'; } catch (e) { /* storage unavailable: replays stay on */ }
  if (Q.get('replays') === 'off') enabled = false;
  const always = Q.get('replays') === 'always';            // dev: replay every penalty, whatever happened
  function setEnabled(v) {
    enabled = v;
    if (button) button.textContent = 'Replays: ' + (v ? 'on' : 'off');
    try { localStorage.setItem(STORE_KEY, v ? 'on' : 'off'); } catch (e) { /* fine */ }
  }
  if (button) { button.textContent = 'Replays: ' + (enabled ? 'on' : 'off'); button.addEventListener('click', () => setEnabled(!enabled)); }

  /* ---------- actors ---------- */
  // The stand-in taker: same geometry and material, its own skeleton, posed from recorded bones.
  const puppet = cloneSkinned(taker.group);
  puppet.visible = false; scene.add(puppet);
  const liveNodes = [], puppetNodes = [];
  taker.group.traverse(o => { if (o === taker.group || o.isBone) liveNodes.push(o); });
  puppet.traverse(o => { if (o === puppet || o.isBone) puppetNodes.push(o); });
  const NODES = liveNodes.length === puppetNodes.length ? liveNodes.length : 0;
  if (body) scene.add(body.group);

  /* ---------- the rolling buffer ---------- */
  const STRIDE = HEAD + NODES * 7;
  const buf = new Float32Array(CAPACITY * STRIDE);
  let first = 0, count = 0;                      // ring: oldest sample and how many are held
  let recording = false, clock = 0, lastT = -1, lastState = 'idle';
  let tStrike = -1, tOutcome = -1, outcomeKind = null, outcomePending = false;
  const contact = new THREE.Vector3(); let hasContact = false;
  const endBall = new THREE.Vector3();
  const events = [], pendingEvents = [];         // { t, type, pos, speed } for 'net' and 'post'
  const at = i => ((first + i) % CAPACITY) * STRIDE;

  function beginRecording() {
    recording = true; clock = 0; lastT = -1; first = 0; count = 0;
    tStrike = -1; tOutcome = -1; outcomeKind = null; outcomePending = false; hasContact = false;
    events.length = 0; pendingEvents.length = 0;
  }

  function writeSample() {
    if (count === CAPACITY) { first = (first + 1) % CAPACITY; count--; }
    let o = at(count++);
    buf[o++] = clock;
    ball.mesh.position.toArray(buf, o); o += 3; ball.mesh.quaternion.toArray(buf, o); o += 4;
    for (const side of ['left', 'right']) {
      const g = gloves && gloves[side];
      keeper.hand[side].toArray(buf, o); o += 3;
      if (g && g.quaternion) g.quaternion.toArray(buf, o); else { buf[o] = buf[o + 1] = buf[o + 2] = 0; buf[o + 3] = 1; }
      o += 4;
    }
    buf[o++] = gloves && typeof gloves.getSpread === 'function' ? gloves.getSpread() : 0;   // finger spread, if the gloves can say
    buf[o++] = 0;
    for (let k = 0; k < NODES; k++) { const n = liveNodes[k]; n.position.toArray(buf, o); n.quaternion.toArray(buf, o + 3); o += 7; }
    lastT = clock;
  }

  function record(dt, state) {
    if (state === 'runup' && lastState !== 'runup') beginRecording();
    lastState = state;
    if (!recording) return;
    clock += dt;
    let force = false;
    if (state === 'flight' && tStrike < 0) { tStrike = clock; force = true; }
    if (outcomePending) { tOutcome = clock; outcomePending = false; force = true; }
    for (const e of pendingEvents) { e.t = clock; events.push(e); }
    pendingEvents.length = 0;
    const live = state === 'runup' || state === 'flight' || (state === 'aftermath' && clock - tOutcome <= TAIL);
    if (!live) { recording = false; return; }
    if (force || clock - lastT >= MIN_STEP) writeSample();
  }

  /* ---------- what the match tells us ---------- */
  /** A ball event from the physics ('bounce' | 'post' | 'net'), as it happens. */
  function ballEvent(type) {
    if (!recording || (type !== 'net' && type !== 'post')) return;
    pendingEvents.push({ t: 0, type, pos: ball.pos.clone(), speed: ball.vel.length() });
  }

  /** The penalty has just been decided. Returns true if it deserves a replay (the match then calls play()). */
  function outcome(kind) {
    if (!recording || tStrike < 0) return false;
    outcomeKind = kind; outcomePending = true;
    endBall.copy(ball.pos);
    // a save or a catch happens where the ball met the gloves
    hasContact = kind === 'catch' || (kind === 'save' && Math.abs(ball.pos.z - KEEPER.gloveZ) < 0.3);
    if (hasContact) contact.copy(kind === 'catch' ? keeper.centre : ball.pos);
    if (!enabled || !body || count < 8) return false;
    if (always) return true;
    if (kind === 'goal' || kind === 'catch' || kind === 'post') return true;
    if (kind !== 'save') return false;                       // off target: nothing to see
    // a save is worth another look if the gloves had to go a long way, or went there in a hurry
    let far = 0, fast = 0, sx = 0, sy = 0, px = 0, py = 0, pt = 0, started = false;
    for (let i = 0; i < count; i++) {
      const o = at(i), t = buf[o];
      if (t < tStrike) continue;
      const x = (buf[o + 8] + buf[o + 15]) / 2, y = (buf[o + 9] + buf[o + 16]) / 2;
      if (!started) { sx = x; sy = y; started = true; }
      else if (t > pt) fast = Math.max(fast, Math.hypot(x - px, y - py) / (t - pt));
      far = Math.max(far, Math.hypot(x - sx, y - sy));
      px = x; py = y; pt = t;
    }
    return far > 1.1 || (far > 0.7 && fast > 7);
  }

  /* ---------- playback ---------- */
  let active = false, wall = 0, length = 0, ending = false, held = -1, resized = false;
  let c0 = 0, c1 = 0, cam = CAMERAS.high, side = 1, lastC = 0, plays = 0;
  const TABLE = 256, wallAt = new Float32Array(TABLE + 1);       // seconds on screen at evenly spaced recorded times
  const saved = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), fov: 0, ballPos: new THREE.Vector3(), ballQuat: new THREE.Quaternion(), gloves: true, taker: true };
  const pos = new THREE.Vector3(), look = new THREE.Vector3(), ballNow = new THREE.Vector3(), heldAt = new THREE.Vector3();
  const input = { left: new THREE.Vector3(), right: new THREE.Vector3(), qLeft: new THREE.Quaternion(), qRight: new THREE.Quaternion(), ball: ballNow };
  const tmp4 = [0, 0, 0, 0];

  /* How fast the recording plays at recorded time c: real speed in the run-up, slow through the
     strike, quicker while the ball travels, slow again from just before the outcome until it has sunk in. */
  function rate(c) {
    const strike = lerp(SLOW + 0.03, 1, smooth(0.08, 0.26, Math.abs(c - tStrike)));
    const end = c < tOutcome ? lerp(SLOW, 1, smooth(0.22, 0.45, tOutcome - c)) : lerp(SLOW, 1, smooth(0.15, 0.45, c - tOutcome));
    return Math.min(strike, end);
  }

  /** Start the replay of the penalty just recorded. The screen should be black; it fades in by itself. */
  function play() {
    if (active || count < 2) return;
    recording = false;
    const tFirst = buf[at(0)], tLast = buf[at(count - 1)];
    if (tOutcome < 0) tOutcome = tLast;
    c0 = Math.max(tFirst, tStrike - LEAD_IN); c1 = Math.min(tLast, tOutcome + LEAD_OUT);
    // time on screen for each recorded instant, then stretched or squeezed to a sensible length
    wallAt[0] = 0;
    for (let k = 1; k <= TABLE; k++) { const c = lerp(c0, c1, (k - 0.5) / TABLE); wallAt[k] = wallAt[k - 1] + (c1 - c0) / TABLE / rate(c); }
    length = clamp(wallAt[TABLE], MIN_LENGTH, MAX_LENGTH);
    for (let k = 1; k <= TABLE; k++) wallAt[k] *= length / wallAt[TABLE];

    // the keeper's body works out its whole movement from the recorded gloves
    const samples = [];
    for (let i = 0; i < count; i++) { const o = at(i); samples.push({ t: buf[o], left: new THREE.Vector3().fromArray(buf, o + 8), right: new THREE.Vector3().fromArray(buf, o + 15) }); }
    body.bake(samples, { strike: tStrike, outcome: tOutcome, contact: hasContact ? contact : null, past: outcomeKind === 'goal' ? crossing() : null });

    // which camera: one that suits what happened, varied from replay to replay
    side = endBall.x >= 0 ? 1 : -1;
    const choices = CAMERA_FOR[outcomeKind] || CAMERA_FOR.save;
    cam = CAMERAS[Q.get('replaycam')] || CAMERAS[choices[plays++ % choices.length]];

    // remember everything the replay is about to borrow
    saved.pos.copy(camera.position); saved.quat.copy(camera.quaternion); saved.fov = camera.fov;
    saved.ballPos.copy(ball.mesh.position); saved.ballQuat.copy(ball.mesh.quaternion);
    saved.taker = taker.group.visible; saved.gloves = gloves ? gloves.group.visible : true;
    if (gloves) gloves.group.visible = false;
    if (NODES) { taker.group.visible = false; puppet.visible = true; }
    body.group.visible = true;
    if (hud) hud.classList.add('replay');
    // the same generous sideways view on narrow windows as the match camera gets
    camera.fov = clamp(cam.fov * Math.max(1, 1.6 / camera.aspect) ** 0.6, cam.fov, 70);
    camera.updateProjectionMatrix();
    active = true; wall = 0; ending = false; resized = false; lastC = c0; held = -1;
    show(c0, 0);
    ui.fade(false);
  }

  /* Where and when the ball went through the plane the gloves move on (it beat them there), or null. */
  function crossing() {
    for (let i = 1; i < count; i++) {
      const a = at(i - 1), b = at(i);
      if (buf[a] < tStrike || !(buf[a + 3] < KEEPER.gloveZ && buf[b + 3] >= KEEPER.gloveZ)) continue;
      const f = (KEEPER.gloveZ - buf[a + 3]) / (buf[b + 3] - buf[a + 3]);
      return { t: lerp(buf[a], buf[b], f), x: lerp(buf[a + 1], buf[b + 1], f), y: lerp(buf[a + 2], buf[b + 2], f) };
    }
    return null;
  }

  function contentAt(w) {
    let k = 1; while (k < TABLE && wallAt[k] < w) k++;
    const f = (w - wallAt[k - 1]) / (wallAt[k] - wallAt[k - 1] || 1);
    return lerp(c0, c1, (k - 1 + clamp(f, 0, 1)) / TABLE);
  }

  /* Draw the recorded instant c: ball, stand-in taker, keeper's body, and the camera at progress p. */
  function show(c, p) {
    // the two samples either side of c
    let lo = 0, hi = count - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (buf[at(mid)] <= c) lo = mid; else hi = mid; }
    const a = at(lo), b = at(hi), f = clamp((c - buf[a]) / (buf[b] - buf[a] || 1), 0, 1);
    const vec = (out, o) => out.set(lerp(buf[a + o], buf[b + o], f), lerp(buf[a + o + 1], buf[b + o + 1], f), lerp(buf[a + o + 2], buf[b + o + 2], f));
    const quat = (out, o) => { THREE.Quaternion.slerpFlat(tmp4, 0, buf, a + o, buf, b + o, f); return out.fromArray(tmp4); };

    vec(ballNow, 1);
    vec(input.left, 8); quat(input.qLeft, 11); vec(input.right, 15); quat(input.qRight, 18);
    for (let k = 0, o = HEAD; k < NODES; k++, o += 7) { vec(puppetNodes[k].position, o); quat(puppetNodes[k].quaternion, o + 3); }
    body.pose(c, input);

    ball.mesh.position.copy(ballNow); quat(ball.mesh.quaternion, 4);
    if (outcomeKind === 'catch' && c > tOutcome) {
      // a held ball stays in the keeper's hands, wherever the body takes them
      heldAt.copy(body.handsMid); heldAt.z -= BALL.radius * 0.9;
      ball.mesh.position.lerp(heldAt, smooth(tOutcome, tOutcome + 0.1, c));
    }
    // the net bulges again as the replayed ball reaches it
    if (held < 0) for (const e of events) if (e.type === 'net' && e.t > lastC && e.t <= c) stadium.netHit(e.pos.clone(), e.speed * 0.8);
    lastC = c;

    const ease = p * p * (3 - 2 * p);
    cam.at(ease, side, endBall, pos, look);
    look.x += (ball.mesh.position.x - look.x) * cam.follow; look.y += (ball.mesh.position.y - look.y) * cam.follow * 0.6;
    camera.position.copy(pos); camera.up.set(0, 1, 0); camera.lookAt(look);
  }

  /* Put back everything the replay borrowed. The screen is black when this runs. */
  function finish() {
    camera.position.copy(saved.pos); camera.quaternion.copy(saved.quat); camera.fov = saved.fov; camera.updateProjectionMatrix();
    ball.mesh.position.copy(saved.ballPos); ball.mesh.quaternion.copy(saved.ballQuat);
    if (gloves) gloves.group.visible = saved.gloves;
    taker.group.visible = saved.taker; puppet.visible = false;
    body.group.visible = false;
    if (hud) hud.classList.remove('replay');
    active = false;
    if (resized) dispatchEvent(new Event('resize'));          // the window changed shape meanwhile: let main.js set the view again
  }

  function advance(dt) {
    if (held >= 0) { show(contentAt(held * length), held); return; }        // dev: frozen for a screenshot
    wall += dt;
    if (!ending && wall >= length - FADE) { ending = true; ui.fade(true); }
    if (wall >= length) { finish(); return; }
    show(contentAt(wall), wall / length);
  }

  function skip() { if (active && !ending && wall > 0.2) wall = length - FADE; }
  addEventListener('pointerdown', skip);
  addEventListener('keydown', e => { if (active && (e.key === ' ' || e.code === 'Space')) { e.preventDefault(); skip(); } });
  addEventListener('resize', () => { if (active) resized = true; });

  return {
    /** Call once a frame after everything live has updated: records, or plays. */
    update(dt, state) { if (active) advance(dt); else record(dt, state); },
    outcome, ballEvent, play, skip,
    get active() { return active; },
    get enabled() { return enabled; },
    setEnabled,
    // for the dev tools (tools/replay_lab.mjs): freeze the running replay at a fraction of its length, or let it go
    debug: {
      hold(p) { held = p; },
      end() { held = -1; wall = Math.max(wall, length - FADE); },
      info: () => ({ active, length, end: endBall.toArray(), camera: Object.keys(CAMERAS).find(k => CAMERAS[k] === cam), outcome: outcomeKind, samples: count, strike: tStrike, at: tOutcome, events: events.map(e => e.type) }),
    },
  };
}
