// The match: ten penalties. Keep out three in a row and your team scores at the other
// end; every one that beats you is a goal for them.
import * as THREE from 'three';
import { BALL, GOAL, KEEPER } from './world.js';

export const SHOTS_PER_MATCH = 10;
export const STREAK_FOR_GOAL = 3;

// flight = seconds from boot to goal line (first..last shot range), corner = how often shots hunt the corners,
// spin = how much they bend, reach = how close a glove must be (metres), guide = show where the ball is heading
export const DIFFICULTY = {
  easy:   { label: 'Easy',   flight: [0.98, 0.84], corner: 0.30, spin: 0.25, reach: 0.44, guide: true,  runUp: [1.9, 2.2], miss: 0.06 },
  normal: { label: 'Normal', flight: [0.80, 0.66], corner: 0.60, spin: 0.60, reach: 0.34, guide: false, runUp: [1.6, 2.0], miss: 0.07 },
  hard:   { label: 'Hard',   flight: [0.64, 0.52], corner: 0.85, spin: 1.00, reach: 0.28, guide: false, runUp: [1.3, 1.8], miss: 0.08 },
};

const rand = (a, b) => a + Math.random() * (b - a);

export function createGame({ scene, ball, keeper, taker, stadium, gloves, audio, ui }) {
  let state = 'idle', timer = 0, diff = DIFFICULTY.normal;
  let shot = 0, streak = 0, hype = 0, flightTime = 0, held = false, touched = false, hitPost = false;
  const score = { you: 0, them: 0 }, stats = { saves: 0, bestStreak: 0, run: 0 };
  let plan = null, predicted = null;
  const prev = new THREE.Vector3(), tmp = new THREE.Vector3(), n = new THREE.Vector3();

  // easy-mode guide: a ring on the glove plane where the ball will arrive
  const guide = new THREE.Mesh(
    new THREE.RingGeometry(0.26, 0.30, 48),
    new THREE.MeshBasicMaterial({ color: 0xffd35c, transparent: true, opacity: 0.0, depthTest: false, side: THREE.DoubleSide }));
  guide.renderOrder = 10; guide.visible = false; scene.add(guide);

  function planShot() {
    const p = (shot - 1) / (SHOTS_PER_MATCH - 1);                       // shots get nastier as the match goes on
    const time = THREE.MathUtils.lerp(diff.flight[0], diff.flight[1], p) * rand(0.96, 1.04);
    const side = Math.random() < 0.5 ? -1 : 1;
    const x = side * (Math.random() < diff.corner ? rand(2.3, 3.35) : rand(0.2, 2.3));
    const r = Math.random();
    const y = r < 0.45 ? rand(0.22, 0.75) : r < 0.65 ? rand(0.9, 1.5) : rand(1.6, 2.22);
    const target = new THREE.Vector3(x, y, 0);
    if (Math.random() < diff.miss) {                                      // now and then they get it wrong
      if (Math.random() < 0.5) target.x = side * rand(GOAL.halfWidth - 0.02, GOAL.halfWidth + 0.7);
      else target.y = rand(GOAL.height, GOAL.height + 0.6);
    }
    const spin = new THREE.Vector3(rand(-12, 12), rand(-70, 70) * diff.spin, 0);
    return { target, time, spin, runUp: rand(diff.runUp[0], diff.runUp[1]) };
  }

  function nextShot() {
    shot++;
    held = false; touched = false; hitPost = false; plan = null; predicted = null; guide.visible = false;
    ball.placeOnSpot();
    taker.reset();
    keeper.setEnabled(true);
    ui.setShot(shot, SHOTS_PER_MATCH); ui.setStreak(streak); ui.setScore(score.you, score.them);
    ui.setStatus('Get set');
    state = 'settle'; timer = rand(1.3, 2.3);
  }

  function start(difficultyKey) {
    diff = DIFFICULTY[difficultyKey] || DIFFICULTY.normal;
    shot = 0; streak = 0; score.you = 0; score.them = 0; stats.saves = 0; stats.bestStreak = 0; stats.run = 0;
    nextShot();
  }

  function decide(outcome) {
    // outcome: 'goal' | 'save' | 'catch' | 'post' | 'wide'
    state = 'aftermath'; timer = outcome === 'goal' ? 3.6 : 3.2;
    guide.visible = false;
    const keptOut = outcome !== 'goal';
    if (keptOut) {
      streak++; stats.run++; stats.bestStreak = Math.max(stats.bestStreak, stats.run);
      if (outcome === 'save' || outcome === 'catch') stats.saves++;
      taker.react('saved');
      const words = { save: 'SAVE!', catch: 'CAUGHT!', post: 'OFF THE WOODWORK!', wide: 'OFF TARGET!' }[outcome];
      if (streak >= STREAK_FOR_GOAL) {
        streak = 0; score.you++;
        ui.flash(words, 'good', 'Three in a row. Your team scores!');
        hype = 1;
      } else {
        ui.flash(words, 'good');
        hype = Math.max(hype, outcome === 'wide' ? 0.5 : 0.8);
      }
    } else {
      streak = 0; stats.run = 0; score.them++;
      taker.react('goal');
      ui.flash('GOAL', 'bad');
      audio.groan();
      hype = Math.max(hype, 0.55);
      keeper.addShake(0.05);
    }
    ui.setScore(score.you, score.them); ui.setStreak(streak);
    ui.setStatus('');
  }

  /* Did the ball meet a glove as it crossed the plane the hands move on? */
  function checkGloves() {
    const z = KEEPER.gloveZ;
    if (touched || !(prev.z < z && ball.pos.z >= z)) return;
    const f = (z - prev.z) / (ball.pos.z - prev.z);
    tmp.lerpVectors(prev, ball.pos, f);                                   // where it crossed
    const d = Math.min(tmp.distanceTo(keeper.centre), tmp.distanceTo(keeper.hand.left), tmp.distanceTo(keeper.hand.right));
    if (d > diff.reach) return;
    touched = true;
    const speed = ball.vel.length();
    const side = tmp.x < keeper.centre.x - 0.05 ? 'left' : tmp.x > keeper.centre.x + 0.05 ? 'right' : 'both';
    gloves.impact(side, THREE.MathUtils.clamp(speed / 24, 0.3, 1));
    audio.glove(speed / 24);
    keeper.addShake(0.035);
    if (tmp.distanceTo(keeper.centre) < diff.reach * 0.5 && speed < 21) {
      held = true; ball.live = false;                                     // clean catch
      decide('catch');
    } else {
      // parry: push it back out, away from the hands, carrying some of the hands' own movement
      n.set((tmp.x - keeper.centre.x) * 2.2, (tmp.y - keeper.centre.y) * 2.2 + 0.25, -1).normalize();
      ball.pos.copy(tmp);
      ball.vel.copy(n.multiplyScalar(speed * 0.42));
      ball.vel.x += keeper.velocity.x * 0.35; ball.vel.y += keeper.velocity.y * 0.35;
      ball.vel.z = Math.min(ball.vel.z, -2.5);
      ball.spin.set(rand(-20, 20), rand(-20, 20), rand(-20, 20));
      decide('save');
    }
  }

  function update(dt) {
    hype *= Math.exp(-dt / 1.7);
    const tension = state === 'runup' || state === 'whistle' ? 0.22 : state === 'flight' ? 0.3 : 0.08;
    const level = Math.max(hype, tension);
    stadium.setHype(level); audio.setHype(level);

    prev.copy(ball.pos);
    const events = ball.update(dt);
    for (const e of events) {
      if (e === 'post') { audio.post(); hitPost = true; keeper.addShake(0.02); }
      else if (e === 'bounce') audio.bounce();
      else if (e === 'net') { audio.net(); stadium.netHit(ball.pos.clone(), ball.vel.length()); if (state === 'flight') decide('goal'); }
    }
    if (held) ball.place(tmp.copy(keeper.centre).setZ(KEEPER.gloveZ - BALL.radius * 0.9));

    timer -= dt;
    if (state === 'settle' && timer <= 0) {
      audio.whistle(); ui.setStatus('');
      state = 'whistle'; timer = rand(0.5, 1.3);
    } else if (state === 'whistle' && timer <= 0) {
      plan = planShot();
      taker.startRunUp({ duration: plan.runUp, aimX: plan.target.x / GOAL.halfWidth, aimY: plan.target.y / GOAL.height, power: 0.6 / plan.time, foot: 'right' });
      state = 'runup'; timer = plan.runUp;
    } else if (state === 'runup' && timer <= 0) {
      ball.launch(ball.solveLaunch(plan.target, plan.time, plan.spin), plan.spin);
      audio.kick(0.6 / plan.time);
      predicted = ball.predict(KEEPER.gloveZ);
      if (diff.guide) { guide.position.copy(predicted.point).setZ(KEEPER.gloveZ); guide.visible = true; }
      state = 'flight'; flightTime = 0;
    } else if (state === 'flight') {
      flightTime += dt;
      checkGloves();
      if (state === 'flight') {
        const past = ball.pos.z > 0.3 && !ball.inNet;
        const dead = flightTime > 3.2 || (hitPost && ball.vel.z < 0);
        if (past) decide(hitPost ? 'post' : 'wide');
        else if (dead) decide(hitPost ? 'post' : 'save');
      }
      if (guide.visible) guide.material.opacity = 0.35 + 0.35 * Math.sin(flightTime * 18);
    } else if (state === 'aftermath' && timer <= 0) {
      if (shot >= SHOTS_PER_MATCH) {
        state = 'done'; keeper.setEnabled(false); held = false; ball.placeOnSpot(); taker.reset();
        ui.showResult({ you: score.you, them: score.them, saves: stats.saves, bestStreak: stats.bestStreak, shots: SHOTS_PER_MATCH, difficulty: diff.label });
      } else { state = 'cut'; timer = 0.35; ui.fade(true); }        // cut away, like TV, while everyone resets
    } else if (state === 'cut' && timer <= 0) {
      nextShot(); ui.fade(false);
    }

    keeper.update(dt, { arriving: state === 'flight' && ball.pos.z > -5 && !touched });
  }

  return {
    start, update,
    get state() { return state; }, get score() { return score; }, get shot() { return shot; }, get predicted() { return predicted; },
  };
}
