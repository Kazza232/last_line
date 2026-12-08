// Boot: renderer, post-processing, loading the parts, the frame loop and the screens.
import * as THREE from 'three';
import { createGltfLoader, loadEnvironment } from './assets.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GOAL, KEEPER, PITCH } from './world.js';
import { createBall } from './ball.js';
import { createKeeper } from './keeper.js';
import { createAudio } from './audio.js';
import { createGame, DIFFICULTY } from './game.js';
import { createReplay } from './replay.js';

const $ = id => document.getElementById(id);
const Q = new URLSearchParams(location.search);

/* ---------- screens and HUD ---------- */
const ui = {
  show(name) { for (const el of document.querySelectorAll('.screen')) el.classList.toggle('on', el.id === name); $('hud').classList.toggle('on', name === null); },
  setScore(you, them) { $('score-you').textContent = you; $('score-them').textContent = them; },
  setShot(n, total) { $('shot').textContent = 'Penalty ' + n + ' of ' + total; },
  setStreak(k) { [...$('streak').children].forEach((el, i) => el.classList.toggle('on', i < k)); },
  setStatus(text) { $('status').textContent = text; },
  fade(on) { $('fade').classList.toggle('on', on); },
  /** Where your gloves are in the goal mouth, as fractions (0..1 across, 0..1 up). */
  setRadar(fx, fy) { $('radar-dot').style.transform = 'translate(' + (fx * 132 - 6).toFixed(1) + 'px,' + ((1 - fy) * 44 - 6).toFixed(1) + 'px)'; },
  flash(text, kind, sub) {
    const el = $('flash'); el.className = ''; void el.offsetWidth;
    $('flash-main').textContent = text; $('flash-sub').textContent = sub || '';
    el.className = 'go ' + kind;
  },
  showResult(r) {
    const verdict = r.you > r.them ? 'You win' : r.you < r.them ? 'You lose' : 'Draw';
    $('res-verdict').textContent = verdict;
    $('res-score').textContent = r.you + ' – ' + r.them;
    $('res-detail').textContent = r.saves + ' saves from ' + r.shots + ' penalties · best run ' + r.bestStreak + ' · ' + r.difficulty;
    let best = null;
    try {
      const key = 'lastline.best.' + r.difficulty, margin = r.you - r.them, old = localStorage.getItem(key);
      if (old === null || margin > +old) { localStorage.setItem(key, margin); best = old === null ? null : 'New best result on ' + r.difficulty; }
    } catch (e) { /* storage unavailable: nothing to remember */ }
    $('res-best').textContent = best || '';
    ui.show('s-result');
  },
};

/* ---------- renderer ---------- */
const canvas = $('view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, Q.get('pr') ? +Q.get('pr') : 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x05070d);
const camera = new THREE.PerspectiveCamera(72, 1, 0.05, 600);
camera.position.set(0, KEEPER.eyeHeight, KEEPER.camZ);
camera.lookAt(0, 1.05, PITCH.spotZ);

// multisampled, high-range target: smooths the crowd and grass edges and lets the lamps bloom
const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.5, 0.6, 0.9);
composer.addPass(bloom);
composer.addPass(new OutputPass());

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false); composer.setSize(w, h);
  camera.aspect = w / h;
  // keep the sideways view generous on narrow windows
  camera.fov = THREE.MathUtils.clamp(72 * Math.max(1, 1.6 / camera.aspect) ** 0.6, 72, 95);
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize); resize();

/* ---------- stand-ins, used only if a part fails to load ---------- */
function fallbackStadium() {
  const group = new THREE.Group();
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 300), new THREE.MeshStandardMaterial({ color: 0x2f7d3c, roughness: 0.95 }));
  ground.rotation.x = -Math.PI / 2; ground.position.z = -50; ground.receiveShadow = true;
  const sun = new THREE.DirectionalLight(0xf2f6ff, 2.4); sun.position.set(20, 40, 6); sun.castShadow = true;
  group.add(ground, sun, new THREE.HemisphereLight(0x8fa4c8, 0x1d3a22, 0.5));
  return { group, update() {}, setHype() {}, netHit() {} };
}
function fallbackTaker() {
  const group = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.25, 1.3, 6, 12), new THREE.MeshStandardMaterial({ color: 0xd32f2f }));
  body.position.set(0.3, 0.9, PITCH.spotZ - 0.4); body.castShadow = true; group.add(body);
  return { group, update() {}, reset() {}, startRunUp() {}, react() {}, getState: () => 'ready' };
}
function fallbackGloves() {
  const group = new THREE.Group(), mk = c => new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.21, 0.05), new THREE.MeshStandardMaterial({ color: c }));
  const left = mk(0xffffff), right = mk(0xffffff); group.add(left, right);
  return { group, left, right, setShoulders() {}, setSpread() {}, impact() {}, update() {} };
}

/* ---------- load ---------- */
const ctx = { THREE, renderer, scene, camera, gltfLoader: createGltfLoader(), textureLoader: new THREE.TextureLoader(), assets: './assets/' };
async function loadPart(file, fn, fallback, label) {
  $('load-what').textContent = label;
  try { const mod = await import('./' + file); return await mod[fn](ctx); }
  catch (err) { console.warn('Using a stand-in for ' + file + ':', err); return fallback(); }
}

scene.environment = await loadEnvironment(ctx.assets + 'env/night.hdr'); scene.environmentIntensity = 0.6;

const stadium = await loadPart('stadium.js', 'createStadium', fallbackStadium, 'Building the stadium');
const taker = await loadPart('taker.js', 'createTaker', fallbackTaker, 'Warming up the taker');
const gloves = await loadPart('gloves.js', 'createGloves', fallbackGloves, 'Pulling on the gloves');
const keeperBody = await loadPart('keeperBody.js', 'createKeeperBody', () => null, 'Setting up the replay cameras');   // only seen in replays
const ball = createBall();
scene.add(stadium.group, taker.group, gloves.group, ball.mesh);

const audio = createAudio();
const keeper = createKeeper(camera, gloves, canvas);
const replay = createReplay({ scene, camera, ball, keeper, taker, gloves, stadium, ui, body: keeperBody });
const game = createGame({ scene, ball, keeper, taker, stadium, gloves, audio, ui, replay });
ball.placeOnSpot(); taker.reset();

/* ---------- menus ---------- */
let difficulty = 'normal';
try { difficulty = localStorage.getItem('lastline.difficulty') || 'normal'; } catch (e) { /* fine */ }
if (!DIFFICULTY[difficulty]) difficulty = 'normal';
function pickDifficulty(key) {
  difficulty = key;
  for (const b of document.querySelectorAll('[data-diff]')) b.classList.toggle('sel', b.dataset.diff === key);
  try { localStorage.setItem('lastline.difficulty', key); } catch (e) { /* fine */ }
}
for (const b of document.querySelectorAll('[data-diff]')) b.addEventListener('click', () => { audio.start(); audio.click(); pickDifficulty(b.dataset.diff); });
pickDifficulty(difficulty);
function play() { audio.start(); audio.click(); ui.show(null); game.start(difficulty); }
$('btn-play').addEventListener('click', play);
$('btn-again').addEventListener('click', play);
$('btn-menu').addEventListener('click', () => { audio.click(); ui.show('s-title'); });
$('btn-sound').addEventListener('click', () => { audio.start(); $('btn-sound').textContent = 'Sound: ' + (audio.toggle() ? 'on' : 'off'); });
addEventListener('keydown', e => { if (e.key === 'm' || e.key === 'M') $('btn-sound').click(); });

ui.show('s-title');

/* ---------- test hooks (used by the automated checks, harmless otherwise) ---------- */
if (Q.get('auto') === 'perfect') keeper.setAuto(() => game.state === 'flight' && game.predicted ? game.predicted.point : null);
if (Q.get('auto') === 'still') keeper.setAuto(() => ({ x: 0, y: 1.25 }));
window.__game = { game, ball, keeper, renderer, replay, play: d => { pickDifficulty(d || 'normal'); play(); } };

/* ---------- frame loop ---------- */
const clock = new THREE.Clock();
let t = 0;
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.05) * (Q.get('speed') ? +Q.get('speed') : 1);
  t += dt;
  game.update(dt);
  ui.setRadar((keeper.centre.x + GOAL.halfWidth) / (GOAL.halfWidth * 2), keeper.centre.y / GOAL.height);
  taker.update(dt);
  gloves.update(dt);
  stadium.update(dt, t);
  replay.update(dt, game.state);                 // records the action, or plays it back
  composer.render(dt);
  if (!window.__ready) { window.__ready = true; $('s-loading').classList.remove('on'); }
});
