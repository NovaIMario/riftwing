// Riftwing: the loop and the states (title demo, play, pause, crash), wiring together the world,
// the run, the camera, the renderer, the HUD and the audio.

import { createWorld, biomeAt, biomeOf, RING_GAP } from "./world.js";
import { createRun, stepRun, STEP } from "./game.js";
import { createPilot, pilotControls } from "./pilot.js";
import { createRenderer } from "./render.js";
import { createCamera, updateCamera } from "./camera.js";
import { createInput } from "./input.js";
import { createAudio } from "./audio.js";
import { createHud, showScreen } from "./hud.js";
import { buildFrame, createTrails } from "./view.js";
import { load, save, dailySeed } from "./store.js";
import { clamp } from "./util.js";

const params = new URLSearchParams(location.search);
const DEBUG = params.has("debug");
const TITLE_SEED = 3;

const $ = (id) => document.getElementById(id);
const canvas = $("view");
const data = load();
const settings = data.settings;
const hud = createHud(document);
const input = createInput($("touch"));
const audio = createAudio();
const cam = createCamera();
const trails = createTrails();
const coarse = matchMedia("(pointer: coarse)").matches;

let renderer = null;
try {
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));   // paint the loading screen first
  renderer = createRenderer(canvas, {
    quality: settings.quality,
    onQuality: () => { if (renderer && $("qualityNow")) $("qualityNow").textContent = renderer.quality; },
  });
  if (renderer) await renderer.ready;
} catch (err) {
  console.error(err);
  renderer = null;
  $("noglMsg").textContent = `The renderer failed to start: ${err.message}`;
}
function hideLoading() {
  document.body.classList.add("ready");
  setTimeout(() => $("loading")?.remove(), 700);
}
if (!renderer) {
  hideLoading();
  showScreen(document, "nogl");
  throw new Error("no WebGL 2");
}

const game = {
  state: "title",          // title | play | paused | crash
  mode: "random",          // random | daily | seed
  seed: params.has("seed") ? Number(params.get("seed")) >>> 0 : 0,
  world: null, run: null, pilot: createPilot(), auto: params.has("autopilot"),
  acc: 0, time: 0, stateT: 0, flash: 0, shown: false, newBest: false,
  inp: { steer: 0, pitch: 0, boost: false },
  backTo: "title",
};

// ------------------------------------------------------------------ settings
function applySettings() {
  input.invert = settings.invert;
  input.sens = settings.sens;
  audio.setVolume(settings.volume);
  audio.setMuted(settings.muted);
  $("fps").hidden = !settings.fps;
  $("setQuality").value = settings.quality;
  $("setInvert").checked = settings.invert;
  $("setSens").value = settings.sens;
  $("setCam").value = settings.cam;
  $("setVolume").value = settings.volume;
  $("setMuted").checked = settings.muted;
  $("setFps").checked = settings.fps;
  $("qualityNow").textContent = renderer.quality;
}
function persist() { save(data); }
$("setQuality").onchange = (e) => { settings.quality = e.target.value; renderer.setQuality(settings.quality); persist(); applySettings(); };
$("setInvert").onchange = (e) => { settings.invert = e.target.checked; persist(); applySettings(); };
$("setSens").oninput = (e) => { settings.sens = Number(e.target.value); persist(); applySettings(); };
$("setCam").onchange = (e) => { settings.cam = e.target.value; persist(); };
$("setVolume").oninput = (e) => { settings.volume = Number(e.target.value); persist(); applySettings(); };
$("setMuted").onchange = (e) => { settings.muted = e.target.checked; persist(); applySettings(); };
$("setFps").onchange = (e) => { settings.fps = e.target.checked; persist(); applySettings(); };

// ------------------------------------------------------------------ states
function bestKey(mode) { return mode === "daily" ? `daily:${dailySeed().day}` : mode === "seed" ? `seed:${game.seed}` : "random"; }
function bestOf(mode) { return data.best[bestKey(mode)] || null; }

function refreshTitle() {
  const r = bestOf("random"), d = bestOf("daily");
  const parts = [];
  if (r) parts.push(`Best: ${Math.floor(r.score).toLocaleString("en-US")} (${(r.dist / 1000).toFixed(2)} km)`);
  if (d) parts.push(`Today's canyon: ${Math.floor(d.score).toLocaleString("en-US")}`);
  $("bestLine").textContent = parts.join("   ·   ");
  $("seedLine").hidden = !params.has("seed");
  $("seedLine").textContent = `Shared canyon #${game.seed}`;
}

function startAttract() {
  game.state = "title";
  game.world = createWorld(TITLE_SEED);
  game.run = createRun(game.world);
  game.pilot = createPilot();
  cam.offset = null;
  trails.reset();
  hud.show(false);
  hud.clear();
  input.enabled = false;
  $("touch").hidden = true;
  showScreen(document, "title");
  refreshTitle();
}

function startRun(mode, seed) {
  audio.unlock();
  game.mode = mode;
  game.seed = seed >>> 0;
  game.world = createWorld(game.seed);
  game.run = createRun(game.world);
  game.pilot = createPilot();
  game.acc = 0;
  game.stateT = 0;
  game.flash = 0;
  game.shown = false;
  game.state = "play";
  cam.offset = null;
  trails.reset();
  input.reset();
  input.enabled = true;
  hud.clear();
  hud.show(true);
  $("touch").hidden = !coarse;
  showScreen(document, null);
  const label = mode === "daily" ? "TODAY'S CANYON" : mode === "seed" ? `CANYON #${game.seed}` : biomeOf(0).name.toUpperCase();
  hud.banner(label, mode === "random" ? "fly close · thread the rings" : dailySeed().day);
  data.runs = (data.runs || 0) + 1;
  persist();
}

const randomSeed = () => (Math.random() * 2 ** 32) >>> 0;
function playRandom() { startRun(params.has("seed") ? "seed" : "random", params.has("seed") ? game.seed : randomSeed()); }
function playDaily() { startRun("daily", dailySeed().seed); }
function retry() { startRun(game.mode, game.seed); }

function pause(on) {
  if (on && game.state === "play") {
    game.state = "paused";
    input.enabled = false;
    showScreen(document, "pause");
  } else if (!on && game.state === "paused") {
    game.state = "play";
    input.enabled = true;
    input.reset();
    showScreen(document, null);
  }
}

function crashed() {
  game.state = "crash";
  game.stateT = 0;
  game.flash = 1;
  input.enabled = false;
  $("touch").hidden = true;
  const r = game.run, key = bestKey(game.mode);
  const prev = data.best[key];
  game.newBest = !prev || r.score > prev.score;
  if (game.newBest) data.best[key] = { score: Math.floor(r.score), dist: Math.floor(r.f.z), at: Date.now() };
  persist();
}

function showResults() {
  const r = game.run;
  $("rScore").textContent = Math.floor(r.score).toLocaleString("en-US");
  $("rDist").textContent = `${(r.f.z / 1000).toFixed(2)} km`;
  $("rRings").textContent = `${r.rings}`;
  $("rChain").textContent = `×${r.bestCombo}`;
  $("rGrazes").textContent = `${r.grazes}`;
  $("rTop").textContent = `${Math.round(r.topSpeed * 3.6)} km/h`;
  $("rBest").hidden = !game.newBest;
  const b = bestOf(game.mode);
  $("rPrev").textContent = b && !game.newBest ? `best ${b.score.toLocaleString("en-US")}` : "";
  $("rWhere").textContent = game.mode === "daily" ? `Today's canyon · ${dailySeed().day}` : `Canyon #${game.seed}`;
  showScreen(document, "crash");
}

async function share() {
  const r = game.run;
  const url = `${location.origin}${location.pathname}?seed=${game.seed}`;
  const text = `Riftwing: ${(r.f.z / 1000).toFixed(2)} km, ${Math.floor(r.score).toLocaleString("en-US")} points in canyon #${game.seed}. Beat it: ${url}`;
  try {
    await navigator.clipboard.writeText(text);
    $("share").textContent = "Copied";
  } catch {
    $("share").textContent = "Couldn't copy";
  }
  setTimeout(() => { $("share").textContent = "Copy result"; }, 1600);
}

// ------------------------------------------------------------------ menus
$("play").onclick = playRandom;
$("daily").onclick = playDaily;
$("retry").onclick = retry;
$("newCanyon").onclick = () => startRun("random", randomSeed());
$("toTitle").onclick = startAttract;
$("share").onclick = share;
$("resume").onclick = () => pause(false);
$("restart").onclick = retry;
$("quit").onclick = startAttract;
$("openSettings").onclick = () => { game.backTo = "title"; showScreen(document, "settings"); };
$("pauseSettings").onclick = () => { game.backTo = "pause"; showScreen(document, "settings"); };
$("closeSettings").onclick = () => showScreen(document, game.backTo);
$("openHelp").onclick = () => showScreen(document, "help");
$("closeHelp").onclick = () => showScreen(document, "title");

window.addEventListener("keydown", (e) => {
  if (e.repeat) return;
  audio.unlock();
  const s = game.state;
  const visible = (id) => !$(id).hidden;
  if (visible("settings") || visible("help")) {
    if (e.code === "Escape") showScreen(document, visible("settings") ? game.backTo : "title");
    return;
  }
  if (s === "title") {
    if (e.code === "Enter" || e.code === "Space") { e.preventDefault(); playRandom(); }
    else if (e.code === "KeyD") playDaily();
  } else if (s === "play") {
    if (e.code === "Escape" || e.code === "KeyP") pause(true);
    else if (e.code === "KeyC") { settings.cam = settings.cam === "chase" ? "helmet" : "chase"; persist(); applySettings(); }
    else if (e.code === "KeyM") { settings.muted = !settings.muted; persist(); applySettings(); }
  } else if (s === "paused") {
    if (e.code === "Escape" || e.code === "KeyP" || e.code === "Enter") pause(false);
  } else if (s === "crash" && game.shown) {
    if (e.code === "KeyR" || e.code === "Enter" || e.code === "Space") { e.preventDefault(); retry(); }
    else if (e.code === "KeyN") startRun("random", randomSeed());
    else if (e.code === "Escape") startAttract();
  }
});
document.addEventListener("pointerdown", () => audio.unlock(), { passive: true });
document.addEventListener("visibilitychange", () => { if (document.hidden) pause(true); });

// ------------------------------------------------------------------ loop
let lastT = performance.now();
let fpsT = 0;

function frame(now) {
  const dtMs = Math.min(now - lastT, 250);
  lastT = now;
  const dt = Math.min(dtMs / 1000, 0.1);
  game.time += dt;
  game.stateT += dt;
  input.poll(dt);
  if (input.padPause) {
    if (game.state === "play") pause(true);
    else if (game.state === "paused") pause(false);
  }

  const run = game.run;
  if (game.state === "play" || game.state === "title") {
    game.acc += dt;
    let n = 0;
    while (game.acc >= STEP && n < 12) {
      const flyBySelf = game.state === "title" || game.auto;
      const inp = flyBySelf ? pilotControls(game.pilot, run, STEP, game.inp) : input;
      stepRun(run, inp, STEP);
      game.acc -= STEP;
      n++;
      if (run.crashed) break;
    }
    if (n === 12) game.acc = 0;
  }

  // events: HUD and sound
  for (const e of run.events) {
    if (game.state === "play" || game.state === "crash") {
      hud.event(e);
      if (e.type === "ring") audio.ring(e.combo);
      else if (e.type === "graze") audio.nearMiss(e.level);
      else if (e.type === "boost") audio.boost();
      else if (e.type === "milestone") audio.milestone(e.km);
      else if (e.type === "crash") { audio.crash(); crashed(); }
    }
  }
  run.events.length = 0;

  if (game.state === "title" && (run.crashed || run.f.z > 7000)) {
    if (!game.restartAt) game.restartAt = game.time + 1.2;
    if (game.time > game.restartAt) { game.restartAt = 0; startAttract(); }
  }
  if (game.state === "crash" && !game.shown && game.stateT > 1.1) {
    game.shown = true;
    showResults();
  }
  game.flash = Math.max(0, game.flash - dt * 2.5);

  // camera and picture
  const r = game.run, f = r.f;
  const speedNorm = clamp((f.v - 40) / 80, 0, 1);
  updateCamera(cam, {
    flyer: f, world: game.world, dt, aspect: canvas.clientWidth / Math.max(1, canvas.clientHeight),
    speedNorm, boost: r.boosting ? 1 : 0, gap: r.gap,
    mode: game.state === "title" ? "orbit" : settings.cam,
    crashed: r.crashed, t: game.stateT,
  });
  const paused = game.state === "paused";
  const fx = {
    speed: r.crashed ? 0 : speedNorm * (game.state === "title" ? 0.5 : 1),
    boost: r.boosting && !paused ? 1 : 0,
    danger: game.state === "play" ? clamp(1 - r.gap / 2.5, 0, 1) : 0,
    flash: game.flash,
    dim: paused || (game.state === "crash" && game.shown) ? 0.55 : game.state === "title" ? 0.12 : 0,
  };
  const frameData = buildFrame({
    run: r, world: game.world, cam, time: game.time, dtMs,
    alpha: game.state === "play" || game.state === "title" ? clamp(game.acc / STEP, 0, 1) : 1,
    fx, paused, suitOn: !(settings.cam === "helmet" && game.state !== "title" && !r.crashed),
  }, trails);
  renderer.render(frameData);
  game.lastFrame = frameData;

  if (game.state === "play" || game.state === "crash" || game.state === "paused") {
    hud.update(r, biomeOf(biomeAt(f.z)).name);
  }
  audio.update({
    state: game.state, speed: f.v, speedNorm,
    proximity: r.crashed ? 0 : clamp((12 - r.gap) / 10.5, 0, 1),
    pan: r.pan, boosting: r.boosting, biome: biomeAt(f.z) % 5, dt,
  });
  fpsT += dt;
  if (settings.fps && fpsT > 0.5) {
    fpsT = 0;
    const [w, h] = renderer.size;
    hud.fps(`${Math.round(renderer.fps)} fps · ${renderer.quality} · ${w}×${h}`);
  }
  requestAnimationFrame(frame);
}

applySettings();
startAttract();
requestAnimationFrame(frame);
hideLoading();

// ------------------------------------------------------------------ debug hooks (?debug)
if (DEBUG) {
  window.riftwing = {
    game, cam, renderer, settings, audio,
    ready: true,
    /** Jump the current run to z metres down the canyon. */
    warp(z) {
      const r = game.run, p = game.world.path(z, {});
      Object.assign(r.f, { x: p.cx, y: p.cy, z, px: p.cx, py: p.cy, pz: z - 0.5, yaw: Math.atan(p.dcx), pitch: -0.06, roll: 0 });
      r.nextRing = Math.max(1, Math.ceil((z + 40) / RING_GAP));
      r.km = Math.floor(z / 1000);
      r.biome = Math.floor(biomeAt(z + 280));
      cam.offset = null;
      trails.reset();
    },
    play: playRandom,
    seed: (s) => startRun("seed", s),
    autopilot(on = true) { game.auto = on; },
    /** GPU cost of the current view at each quality and resolution scale. */
    bench(n = 20) {
      const out = [];
      for (const q of ["low", "medium", "high"]) for (const s of [0.5, 0.7, 1.0]) out.push(renderer.bench(game.lastFrame, q, s, n));
      return out;
    },
    /** Compare the shader's field with world.sdf() at n points near the rock. */
    parity(n = 2000) {
      const w = game.world, z0 = game.run.f.z, pts = [], cpu = [];
      for (let i = 0; pts.length < n * 3 && i < n * 40; i++) {
        const z = z0 + 20 + ((i * 37.7) % 1400);
        const p = w.path(z, {});
        const x = p.cx + Math.sin(i * 12.9898) * 40, y = p.cy + Math.cos(i * 4.1414) * 30 + 5;
        const d = w.sdf(x, y, z);
        if (Math.abs(d) < 5) { pts.push(x, y, z); cpu.push(d); }
      }
      const gpu = renderer.probe(w, new Float32Array(pts), cam.pos[2]);
      // Within 1 m of the rock the shader computes the field exactly, so the two must agree.
      // Farther out it may return a lower bound (it skips the roughness), never more.
      let max = 0, sum = 0, near = 0, worst = null, over = 0;
      for (let i = 0; i < cpu.length; i++) {
        const g = gpu[i * 2], c = cpu[i];
        if (Math.abs(c) < 1) {
          const e = Math.abs(g - c);
          sum += e;
          near++;
          if (e > max) { max = e; worst = { x: pts[i * 3], y: pts[i * 3 + 1], z: pts[i * 3 + 2], cpu: c, gpu: g }; }
        } else if (g > c + 0.05) over = Math.max(over, g - c);
      }
      return { n: cpu.length, near, mean: sum / Math.max(1, near), max, over, worst };
    },
  };
}
