import test from "node:test";
import assert from "node:assert/strict";
import { hash32, h01, noiseVolume, sampleVolume, NOISE_N } from "../js/noise.js";
import {
  createWorld, PATH_N, OBS_N, CELL, OBS_MARGIN, RING_GAP, DISP_MAX, ROT, OCTAVES,
  biomeAt, difficulty, sdPillar, sdArch, PILLAR, ARCH,
} from "../js/world.js";

test("hash32 is a stable 32-bit hash and h01 stays in [0, 1)", () => {
  assert.equal(hash32(0), hash32(0));
  assert.notEqual(hash32(1), hash32(2));
  for (let i = -50; i < 50; i++) {
    const h = hash32(i);
    assert.ok(Number.isInteger(h) && h >= 0 && h < 2 ** 32);
    const u = h01(i, 12345);
    assert.ok(u >= 0 && u < 1);
  }
});

test("the noise volume is deterministic, centred and tiles", () => {
  const v = noiseVolume();
  assert.equal(v.length, NOISE_N ** 3);
  let mean = 0;
  for (const x of v) mean += x;
  mean /= v.length * 255;
  assert.ok(Math.abs(mean - 0.5) < 0.01, `mean ${mean}`);
  for (const [u, w, s] of [[0.13, 0.7, 0.29], [-3.2, 5.5, 0.01], [100.4, -7.25, 2.5]]) {
    assert.ok(Math.abs(sampleVolume(v, u, w, s) - sampleVolume(v, u + 1, w - 2, s + 3)) < 1e-9);
  }
});

test("octave rotations are orthonormal", () => {
  assert.equal(ROT.length, OCTAVES.length);
  for (const m of ROT) {
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        const dot = m[i * 3] * m[j * 3] + m[i * 3 + 1] * m[j * 3 + 1] + m[i * 3 + 2] * m[j * 3 + 2];
        assert.ok(Math.abs(dot - (i === j ? 1 : 0)) < 1e-9);
      }
    }
  }
});

test("the same seed makes the same canyon; another seed another", () => {
  const a = createWorld(7), b = createWorld(7), c = createWorld(8);
  let same = true, differ = false;
  for (let z = 0; z < 3000; z += 97) {
    const p = [a.path(z, {}).cx, b.path(z, {}).cx, c.path(z, {}).cx];
    if (p[0] !== p[1]) same = false;
    if (Math.abs(p[0] - p[2]) > 1) differ = true;
    assert.equal(a.sdf(p[0] + 3, -0.06 * z, z), b.sdf(p[0] + 3, -0.06 * z, z));
  }
  assert.ok(same && differ);
});

test("path derivatives match finite differences", () => {
  const w = createWorld(3);
  for (let z = 5; z < 9000; z += 173.3) {
    const p = w.path(z, {}), a = w.path(z - 0.01, {}), b = w.path(z + 0.01, {});
    assert.ok(Math.abs(p.dcx - (b.cx - a.cx) / 0.02) < 1e-3, `dcx at ${z}`);
    assert.ok(Math.abs(p.dcy - (b.cy - a.cy) / 0.02) < 1e-3, `dcy at ${z}`);
  }
});

test("the field is close to a distance near the rock, where the shader takes its small steps", () => {
  // The shader steps 0.6 of the distance near rock, so it is safe where the field changes no
  // faster than 1/0.6 = 1.67 m per metre. The roughness makes a few spots steeper (it then lands
  // a little inside the rock and stops there, which is harmless for surfaces this thick).
  const w = createWorld(11);
  const near = [];
  let worst = 0;
  for (let i = 0; i < 20000; i++) {
    const z = 50 + ((i * 7.31) % 6000);
    const p = w.path(z, {});
    const x = p.cx + ((i * 0.618) % 1 - 0.5) * 60, y = p.cy + ((i * 0.414) % 1 - 0.4) * 50;
    const dx = Math.sin(i) * 0.3, dy = Math.cos(i * 1.7) * 0.3, dz = Math.sin(i * 2.3) * 0.3;
    const d = w.sdf(x, y, z);
    const g = Math.abs(w.sdf(x + dx, y + dy, z + dz) - d) / Math.hypot(dx, dy, dz);
    worst = Math.max(worst, g);
    if (Math.abs(d) < 3) near.push(g);
  }
  near.sort((a, b) => a - b);
  const p99 = near[Math.floor(near.length * 0.99)];
  assert.ok(near.length > 2000);
  assert.ok(p99 < 1.67, `near-surface p99 ${p99.toFixed(3)}`);
  assert.ok(worst < 3, `steepest ${worst.toFixed(3)}: a jump in the field?`);
});

test("the start is open sky ahead: no obstacles in the first cells, clear spawn", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const w = createWorld(seed);
    for (let k = 0; k < 3; k++) assert.equal(w.obstacle(k).type, 0);
    const p = w.path(0, {});
    assert.ok(w.sdf(p.cx, p.cy + 2, 0) > 8, `seed ${seed}`);
  }
});

test("obstacles stay inside their cells, so one cell's lookup is enough", () => {
  for (const seed of [1, 2, 3]) {
    const w = createWorld(seed);
    for (let k = 3; k < 300; k++) {
      const o = w.obstacle(k);
      if (o.type === 0) continue;
      const lo = k * CELL + OBS_MARGIN, hi = (k + 1) * CELL - OBS_MARGIN;
      // probe the obstacle's surface along z: nothing of it may reach the margins
      const sd = o.type === PILLAR ? sdPillar : sdArch;
      for (const x of [o.x - 12, o.x - 4, o.x, o.x + 4, o.x + 12]) {
        for (let y = (o.y0 ?? o.yc - 20); y < (o.y1 ?? o.yc + 20) + 10; y += 1.5) {
          assert.ok(sd(o, x, y, lo) > 0 && sd(o, x, y, hi) > 0, `seed ${seed} cell ${k} type ${o.type}`);
        }
      }
    }
  }
});

test("rings sit in open air, clear of the rock by more than their radius", () => {
  for (const seed of [1, 2, 3, 4]) {
    const w = createWorld(seed);
    let made = 0, underArch = 0;
    for (let k = 1; k <= 80; k++) {
      const r = w.ring(k);
      if (!r) continue;
      made++;
      assert.ok(w.sdf(r.x, r.y, r.z) >= r.R + 1.5 - 1e-9, `seed ${seed} ring ${k}`);
      // a straight, clear way in and out
      const c = w.lineClearance(r.x - r.nx * 30, r.y - r.ny * 30, r.z - r.nz * 30, r.x + r.nx * 35, r.y + r.ny * 35, r.z + r.nz * 35);
      assert.ok(c >= 2.5, `seed ${seed} ring ${k} approach ${c}`);
      assert.ok(Math.abs(Math.hypot(r.nx, r.ny, r.nz) - 1) < 1e-9);
      assert.ok(Math.abs(r.z - k * RING_GAP) < 60);
      const o = w.obstacle(Math.floor(r.z / CELL));
      if (o.type === ARCH && r.z === o.zc && r.y < o.yc) underArch++;
    }
    assert.ok(made >= 60, `seed ${seed}: only ${made} rings`);
  }
});

test("the GPU tables hold exactly what path() and obstacle() say", () => {
  const w = createWorld(5);
  const z0 = 1234;
  const path = new Float32Array(PATH_N * 12);
  const top = w.fillPath(z0, path);
  for (const i of [0, 1, 700, PATH_N - 1]) {
    const p = w.path(z0 + i, {});
    const row = (r, c) => path[(r * PATH_N + i) * 4 + c];
    assert.equal(row(0, 0), Math.fround(p.cx));
    assert.equal(row(0, 3), Math.fround(p.dcy));
    assert.equal(row(1, 0), Math.fround(p.hw));
    assert.equal(row(1, 3), Math.fround(p.flare));
    assert.equal(row(2, 2), Math.fround(p.biome));
    assert.ok(top > p.cy + p.rim + DISP_MAX - 1e-3);
  }
  const obs = new Float32Array(OBS_N * 8);
  w.fillObstacles(20, obs);
  for (let j = 0; j < OBS_N; j++) {
    const o = w.obstacle(20 + j);
    assert.equal(obs[j * 4], o.type);
    if (o.type) assert.equal(obs[j * 4 + 1], Math.fround(o.zc));
  }
});

test("difficulty and biomes progress along the canyon", () => {
  assert.equal(difficulty(0), 0);
  assert.ok(difficulty(1000) > 0.2 && difficulty(1000) < 0.25);
  assert.ok(difficulty(20000) > 0.99);
  assert.equal(biomeAt(0), 0);
  assert.equal(biomeAt(1499.999).toFixed(2), "1.00");
  assert.equal(biomeAt(2000), 1);
});
