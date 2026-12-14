// One run down the canyon: flight, collisions, the proximity multiplier, grazes, rings, boost.
// Pure logic with a fixed time step, so it runs the same in node (tests) and in the browser.
// Things the HUD and the audio react to are pushed onto run.events.

import { createFlyer, stepFlyer, flyerBasis } from "./flight.js";
import { PLAYER_R, biomeAt, biomeOf, cruiseAt } from "./world.js";
import { clamp, smooth } from "./util.js";

export const STEP = 1 / 120;
export const SCORE = {
  perMetre: 1,
  ring: 150,                // times the combo
  graze: [0, 60, 160, 400], // by level, scaled by speed / 50 m/s
};
export const MULT_MAX = 5;
export const BOOST_DRAIN = 0.3;  // of a full bar per second
export const BOOST_RING = 0.3;
export const GRAZE_IN = 3.5;     // a graze starts within this gap (m)...
export const GRAZE_OUT = 5.5;    // ...and pays out when the gap opens past this

const pathScratch = {};

export function createRun(world) {
  const p = world.path(0, {});
  const f = createFlyer(p.cx, p.cy + 2, 0, Math.atan(p.dcx), 46);
  return {
    world, f, t: 0,
    score: 0, mult: 1, combo: 0, bestCombo: 0, rings: 0, ringsMissed: 0, grazes: 0, topSpeed: 0,
    boost: 0.5, boosting: false,
    crashed: false, crashT: 0,
    gap: 99, pan: 0, high: false,
    nextRing: 1, ringGot: new Map(),  // ring k -> time collected (for the glow fading out)
    km: 0, biome: 0,
    graze: { on: false, min: 99 },
    events: [],
  };
}

function emit(run, type, data) {
  run.events.push({ type, t: run.t, ...data });
}

/** Advance one fixed step. inp: {steer, pitch, boost} with steer/pitch in -1..1. */
export function stepRun(run, inp, dt = STEP) {
  if (run.crashed) return;
  const { f, world } = run;
  run.t += dt;

  const cruise = cruiseAt(f.z);
  if (inp.boost && !run.boosting && run.boost > 0.08) {
    run.boosting = true;
    emit(run, "boost");
  }
  if (!inp.boost || run.boost <= 0) run.boosting = false;
  if (run.boosting) run.boost = Math.max(0, run.boost - BOOST_DRAIN * dt);

  stepFlyer(f, inp.steer, inp.pitch, run.boosting, cruise, dt);

  // Stay in the canyon: a downdraft near the rim, and no turning back up the canyon.
  const p = world.path(f.z, pathScratch);
  const roof = p.cy + p.rim - 10;
  run.high = f.y > roof - 8;
  if (run.high) f.pitch -= Math.min(1, (f.y - (roof - 8)) / 8) * 2.5 * dt;
  if (f.y > roof) f.y = roof;
  const along = Math.atan(p.dcx);
  f.yaw = clamp(f.yaw, along - 1.2, along + 1.2);

  // Rock: crash, or score for flying close to it.
  const d = world.sdf(f.x, f.y, f.z);
  run.gap = d - PLAYER_R;
  if (run.gap < 0) {
    run.crashed = true;
    run.crashT = run.t;
    emit(run, "crash");
    return;
  }
  run.mult = 1 + (MULT_MAX - 1) * smooth(10, 1, run.gap);
  const metres = f.v * dt;
  run.score += metres * SCORE.perMetre * run.mult;
  run.topSpeed = Math.max(run.topSpeed, f.v);

  // Which side the rock is on, for the audio's panning.
  if (run.gap < 14) {
    const e = 0.6, { right } = flyerBasis(f);
    const gx = world.sdf(f.x + right[0] * e, f.y + right[1] * e, f.z + right[2] * e) -
      world.sdf(f.x - right[0] * e, f.y - right[1] * e, f.z - right[2] * e);
    run.pan = clamp(-gx / (2 * e), -1, 1);
  } else run.pan *= 0.98;

  // A graze pays out when you pull away from the rock you skimmed.
  const g = run.graze;
  if (run.gap < GRAZE_IN) {
    g.on = true;
    g.min = Math.min(g.min, run.gap);
  } else if (g.on && run.gap > GRAZE_OUT) {
    const level = g.min < 1 ? 3 : g.min < 2 ? 2 : 1;
    const bonus = Math.round((SCORE.graze[level] * f.v) / 50);
    run.score += bonus;
    run.grazes++;
    run.boost = Math.min(1, run.boost + 0.04 * level);
    emit(run, "graze", { level, bonus });
    g.on = false;
    g.min = 99;
  }

  checkRings(run);

  const km = Math.floor(f.z / 1000);
  if (km > run.km) {
    run.km = km;
    emit(run, "milestone", { km });
  }
  const b = biomeAt(f.z + 280);  // announce a biome as its crossfade begins
  if (Math.floor(b) > run.biome) {
    run.biome = Math.floor(b);
    emit(run, "biome", { name: biomeOf(b).name, index: run.biome });
  }
}

function checkRings(run) {
  const { f, world } = run;
  let r = world.ring(run.nextRing);
  for (let i = 0; r === null && i < 8; i++) r = world.ring(++run.nextRing);
  if (!r) return;
  const s0 = (f.px - r.x) * r.nx + (f.py - r.y) * r.ny + (f.pz - r.z) * r.nz;
  const s1 = (f.x - r.x) * r.nx + (f.y - r.y) * r.ny + (f.z - r.z) * r.nz;
  if (s0 < 0 && s1 >= 0) {
    const t = s0 / (s0 - s1);
    const dx = f.px + (f.x - f.px) * t - r.x, dy = f.py + (f.y - f.py) * t - r.y, dz = f.pz + (f.z - f.pz) * t - r.z;
    if (Math.hypot(dx, dy, dz) < r.R) {
      run.combo++;
      run.bestCombo = Math.max(run.bestCombo, run.combo);
      run.rings++;
      run.boost = Math.min(1, run.boost + BOOST_RING);
      const bonus = SCORE.ring * run.combo;
      run.score += bonus;
      run.ringGot.set(r.k, run.t);
      emit(run, "ring", { combo: run.combo, bonus });
    } else missRing(run);
    run.nextRing++;
  } else if (s1 > 30) {
    missRing(run);
    run.nextRing++;
  }
}

function missRing(run) {
  run.ringsMissed++;
  if (run.combo > 0) emit(run, "comboLost", { combo: run.combo });
  run.combo = 0;
}
