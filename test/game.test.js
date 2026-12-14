import test from "node:test";
import assert from "node:assert/strict";
import { createFlyer, stepFlyer, flyerBasis, FLIGHT } from "../js/flight.js";
import { createRun, stepRun, STEP, MULT_MAX, SCORE } from "../js/game.js";
import { createPilot, pilotControls } from "../js/pilot.js";
import { createWorld } from "../js/world.js";

/** A straight canyon with walls at x = +-20, the floor far below, and one ring. */
function mockWorld({ wall = 20, ring = { k: 1, x: 0, y: 0, z: 100, R: 4, nx: 0, ny: 0, nz: 1 } } = {}) {
  const p = { cx: 0, cy: 0, dcx: 0, dcy: 0, hw: wall, depth: 40, rim: 200, flare: 0 };
  return {
    path: (z, o = {}) => Object.assign(o, p),
    sdf: (x) => wall - Math.abs(x),
    ring: (k) => (ring && k === ring.k ? ring : null),
  };
}

const fly = (run, inp, seconds) => {
  for (let t = 0; t < seconds && !run.crashed; t += STEP) stepRun(run, inp, STEP);
};

test("diving buys speed, climbing spends it, drag returns it to cruise", () => {
  const dive = createFlyer(0, 0, 0, 0, 50), climb = createFlyer(0, 0, 0, 0, 50), level = createFlyer(0, 0, 0, 0, 80);
  for (let i = 0; i < 240; i++) {
    stepFlyer(dive, 0, -1, false, 50, STEP);
    stepFlyer(climb, 0, 1, false, 50, STEP);
    stepFlyer(level, 0, 0, false, 50, STEP);
  }
  assert.ok(dive.v > 55 && dive.y < -20, `dive ${dive.v}`);
  assert.ok(climb.v < 45 && climb.y > 20, `climb ${climb.v}`);
  assert.ok(level.v < 70, `drag ${level.v}`);
});

test("steering right banks right and turns towards +x; the suit frame stays orthonormal", () => {
  const f = createFlyer(0, 0, 0, 0, 60);
  for (let i = 0; i < 120; i++) stepFlyer(f, 1, 0, false, 60, STEP);
  assert.ok(f.roll > 0.9 && f.yaw > 0.5 && f.x > 5, `roll ${f.roll} yaw ${f.yaw} x ${f.x}`);
  const { right, up, fw } = flyerBasis(f);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  for (const [a, b] of [[right, up], [up, fw], [fw, right]]) assert.ok(Math.abs(dot(a, b)) < 1e-9);
  for (const v of [right, up, fw]) assert.ok(Math.abs(dot(v, v) - 1) < 1e-9);
  assert.ok(right[1] < 0, "the right wing dips in a right bank");
});

test("boost speeds the suit up and drains the bar; letting go stops it", () => {
  const run = createRun(mockWorld({ ring: null }));
  const v0 = run.f.v;
  fly(run, { steer: 0, pitch: 0, boost: true }, 1);
  assert.ok(run.boosting && run.f.v > v0 + 8);
  assert.ok(Math.abs(run.boost - 0.2) < 0.02, `bar ${run.boost}`);
  assert.equal(run.events.filter((e) => e.type === "boost").length, 1);
  fly(run, { steer: 0, pitch: 0, boost: false }, 0.1);
  assert.equal(run.boosting, false);
});

test("flying through a ring pays the combo and refills boost; missing one breaks the combo", () => {
  const run = createRun(mockWorld());
  run.f.x = 0; run.f.y = 0; run.f.yaw = 0; run.f.pitch = 0;
  run.combo = 2;
  fly(run, { steer: 0, pitch: 0.1, boost: false }, 3);
  assert.equal(run.rings, 1);
  assert.equal(run.combo, 3);
  const ev = run.events.find((e) => e.type === "ring");
  assert.equal(ev.bonus, SCORE.ring * 3);

  const miss = createRun(mockWorld());
  miss.f.x = 9; miss.f.y = 0; miss.f.yaw = 0; miss.f.pitch = 0;
  miss.combo = 4;
  fly(miss, { steer: 0, pitch: 0.1, boost: false }, 3);
  assert.equal(miss.rings, 0);
  assert.equal(miss.combo, 0);
  assert.ok(miss.events.some((e) => e.type === "comboLost"));
});

test("flying close to the rock multiplies the score; a graze pays out as you pull away", () => {
  const far = createRun(mockWorld({ ring: null })), near = createRun(mockWorld({ ring: null }));
  far.f.x = 0; near.f.x = 18.8;  // a 0.75 m gap
  for (const r of [far, near]) { r.f.yaw = 0; r.f.pitch = 0; }
  fly(far, { steer: 0, pitch: 0.1, boost: false }, 0.5);
  fly(near, { steer: 0, pitch: 0.1, boost: false }, 0.5);
  assert.ok(far.mult < 1.01 && near.mult > MULT_MAX - 0.5, `${far.mult} ${near.mult}`);
  assert.ok(near.score > far.score * 3);
  // now steer away from the wall
  fly(near, { steer: -0.6, pitch: 0.1, boost: false }, 2);
  const g = near.events.find((e) => e.type === "graze");
  assert.ok(g && g.level === 3 && g.bonus > 0, JSON.stringify(g));
});

test("rock ends the run", () => {
  const run = createRun(mockWorld({ ring: null }));
  run.f.yaw = 0.5;
  fly(run, { steer: 1, pitch: 0, boost: false }, 5);
  assert.ok(run.crashed);
  assert.equal(run.events.at(-1).type, "crash");
  const t = run.t;
  stepRun(run, { steer: 0, pitch: 0, boost: false });
  assert.equal(run.t, t, "a crashed run stays still");
});

test("the autopilot flies 3 km of real canyon on every seed it is tested on", () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const run = createRun(createWorld(seed));
    const pl = createPilot(), inp = {};
    while (!run.crashed && run.f.z < 3000) {
      pilotControls(pl, run, STEP, inp);
      stepRun(run, inp, STEP);
    }
    assert.ok(!run.crashed, `seed ${seed}: crashed at ${run.f.z.toFixed(0)} m`);
    assert.ok(run.rings >= 14, `seed ${seed}: ${run.rings} rings`);
  }
});
