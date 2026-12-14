// Riftwing's world: an endless canyon with pillars, arches and rings, as one signed distance
// field in metres (positive in the air, negative in rock or liquid).
//
// The physics calls sdf() here. The GPU draws the same field: render.js uploads the tables
// this file fills (fillPath, fillObstacles, the noise volume) and the shader's map() in
// shaders.js repeats sdf() step for step, with its constants generated from this file.
// Change both together; scripts/browser_check.py compares them on a real GPU.
//
// Axes: +z runs down the canyon, +y is up, +x is to the right when looking down +z.

import { BIOMES } from "./biomes.js";
import { hash32, h01, vn, VN, noiseVolume, sampleVolume } from "./noise.js";
import { clamp, lerp, smooth, smoothD } from "./util.js";

export const PATH_N = 2048;     // samples in the GPU's path table, one per metre
export const CELL = 90;         // the canyon is cut into cells with at most one obstacle each
export const OBS_N = 32;        // obstacle cells in the GPU's table
export const OBS_MARGIN = 18;   // an obstacle keeps this far from its cell's ends
export const RING_GAP = 150;
export const RING_IN = 30, RING_OUT = 35;  // a ring has this much straight clear air before and after it
export const BIOME_LEN = 1500;
export const DESCENT = 0.06;    // the canyon drops 6 m every 100 m
export const WATER_H = 1.0;     // the river's surface above the unroughened floor
export const PLAYER_R = 0.45;
export const STRATA_H = 5.5;    // height of one rock layer
export const STRATA_A = 0.7;    // how far a ledge sticks out (times the biome's strata)

// Rock roughness: octaves of the noise volume. f in tiles per metre, a in metres;
// sy < 1 stretches the features vertically (canyon walls have vertical fins and buttresses).
// Finer detail than these is only shading (the shader bumps the normals), which keeps the field
// close to a true distance so rays can take long steps.
export const OCTAVES = [
  { f: 1 / 230, a: 4.2, sy: 0.45 },
  { f: 1 / 78, a: 2.0, sy: 0.6 },
  { f: 1 / 26, a: 0.75, sy: 1 },
  { f: 1 / 9, a: 0.22, sy: 1 },
];
export const DISP_MAX = OCTAVES.reduce((s, o) => s + o.a, 0);

// Each octave samples the volume through a different rotation, so the lattices don't line up.
const R = [0, 0.8, 0.6, -0.8, 0.36, -0.48, -0.6, -0.48, 0.64]; // orthonormal, row-major
function mul3(a, b) {
  const o = [];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) o.push(a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j]);
  }
  return o;
}
export const ROT = [[1, 0, 0, 0, 1, 0, 0, 0, 1]];
for (let i = 1; i < OCTAVES.length; i++) ROT.push(mul3(R, ROT[i - 1]));

const VOL = noiseVolume();

/** Rock roughness at a point, in metres (|value| <= DISP_MAX). */
export function displace(x, y, z) {
  let s = 0;
  for (let i = 0; i < OCTAVES.length; i++) {
    const o = OCTAVES[i], m = ROT[i], ys = y * o.sy;
    const u = (m[0] * x + m[1] * ys + m[2] * z) * o.f;
    const v = (m[3] * x + m[4] * ys + m[5] * z) * o.f;
    const w = (m[6] * x + m[7] * ys + m[8] * z) * o.f;
    s += o.a * (sampleVolume(VOL, u, v, w) * 2 - 1);
  }
  return s;
}

/** Sandstone ledges: each layer recedes slowly going up, then juts out again (|value| <= STRATA_A/2). */
export function strata(y) {
  const s = y / STRATA_H - Math.floor(y / STRATA_H);
  return STRATA_A * (s < 0.8 ? s / 0.8 - 0.5 : 0.5 - (s - 0.8) / 0.2);
}

/** 0 at the start, rising towards 1: wider swings, narrower walls, more obstacles, more speed. */
export const difficulty = (z) => (z > 0 ? 1 - Math.exp(-z / 4000) : 0);
const difficultyD = (z) => (z > 0 ? Math.exp(-z / 4000) / 4000 : 0);

/** The flyer's cruise speed (m/s) at a distance down the canyon. */
export const cruiseAt = (z) => 44 + 36 * difficulty(z);

/** Biome as a number: the integer part is the biome (mod 5), the fraction the crossfade to the next. */
export function biomeAt(z) {
  const b = Math.max(z, 0) / BIOME_LEN, i = Math.floor(b);
  return i + smooth(0.82, 1, b - i);
}

export const biomeOf = (b) => BIOMES[((Math.floor(b) % BIOMES.length) + BIOMES.length) % BIOMES.length];

const NONE = Object.freeze({ type: 0 });
export const PILLAR = 1, ARCH = 2;

export function createWorld(seed = 1) {
  seed >>>= 0;
  const S = [];
  for (let k = 0; k < 24; k++) S.push(hash32(seed ^ hash32(k * 0x9e3779b9 + 0x51ed27)));
  const scratch = {};
  const obsMemo = new Map(), ringMemo = new Map();

  /** The canyon's shape at z. Writes into `o` and returns it. */
  function path(z, o = scratch) {
    const D = difficulty(z), dD = difficultyD(z);
    // slot canyons: narrow, steep-walled stretches after the first kilometre, with gentle bends
    // (the suit can't turn tighter than about 60 m at speed and there is no room to cut corners)
    const v4 = vn(z / 430, S[3]), dv4 = VN.d / 430;
    const s1 = smooth(0.6, 0.88, v4), s2 = smooth(900, 2400, z);
    const slot = s1 * s2, dslot = smoothD(0.6, 0.88, v4) * dv4 * s2 + s1 * smoothD(900, 2400, z);
    const a1 = 28 + 42 * D, a2 = 4 + 8 * D, k1 = 1 - 0.45 * slot, k2 = 1 - 0.9 * slot;
    const n1 = vn(z / 260, S[0]) * 2 - 1, d1 = (VN.d * 2) / 260;
    const n2 = vn(z / 90, S[1]) * 2 - 1, d2 = (VN.d * 2) / 90;
    o.cx = a1 * k1 * n1 + a2 * k2 * n2;                 // centreline
    o.dcx = a1 * k1 * d1 + a2 * k2 * d2 +
      (42 * dD * k1 - a1 * 0.45 * dslot) * n1 + (8 * dD * k2 - a2 * 0.9 * dslot) * n2;
    const B = 5 + 12 * D;
    const n3 = vn(z / 210, S[2]) * 2 - 1, d3 = (VN.d * 2) / 210;
    o.cy = -DESCENT * z + B * n3;
    o.dcy = -DESCENT + B * d3 + 12 * dD * n3;
    const open = (24 - 11 * D) * (0.72 + 0.56 * vn(z / 140, S[4]));
    o.hw = open + (6 - open) * slot;                    // half width at the floor
    o.flare = 0.34 - 0.26 * slot;                       // walls lean back this much per metre up
    o.depth = 15 + 7 * vn(z / 180, S[5]);               // floor below the centreline
    o.rim = 52 + 44 * vn(z / 330, S[6]);                // plateau above the centreline
    o.disp = clamp((o.hw - 4) / 14, 0.35, 1);           // narrow places get smoother rock
    const b = biomeAt(z), i = Math.floor(b);
    o.strata = lerp(biomeOf(i).strata, biomeOf(i + 1).strata, b - i);
    o.biome = b;
    o.diff = D;
    return o;
  }

  function makeObstacle(k) {
    if (k < 3) return NONE;
    const zc = k * CELL + 28 + 34 * h01(k, S[7]);
    const q = path(zc, {});
    if (h01(k, S[8]) > 0.16 + 0.5 * q.diff) return NONE;
    const wf = q.hw + q.depth * q.flare;                // half width at flight height
    if (h01(k, S[9]) < 0.55 && wf > 15) {
      const side = h01(k, S[10]) < 0.5 ? -1 : 1;
      const r = 2.6 + 2.4 * h01(k, S[11]);
      const off = (0.12 + 0.4 * h01(k, S[12])) * wf;
      return {
        type: PILLAR, zc, x: q.cx + side * off, r,
        y0: q.cy - q.depth - 6, y1: q.cy + 6 + 46 * h01(k, S[13]),
        cap: h01(k, S[14]) < 0.5 ? 1 : 0,
      };
    }
    return {
      type: ARCH, zc, x: q.cx,
      yc: q.cy - 3 + 15 * h01(k, S[15]),
      th: 2.2 + 2.3 * h01(k, S[16]),
      tz: 2.4 + 1.6 * h01(k, S[17]),
    };
  }

  /** The obstacle of cell k (z from k*CELL to (k+1)*CELL), or {type: 0}. */
  function obstacle(k) {
    let o = obsMemo.get(k);
    if (o === undefined) {
      if (obsMemo.size > 4096) obsMemo.clear();
      o = makeObstacle(k);
      obsMemo.set(k, o);
    }
    return o;
  }

  function obstacleSd(x, y, z) {
    const k = Math.floor(z / CELL);
    // the neighbouring cells' obstacles are at least this far away
    const edge = Math.min(z - k * CELL, (k + 1) * CELL - z) + OBS_MARGIN;
    const o = obstacle(k);
    if (o.type === PILLAR) return Math.min(edge, sdPillar(o, x, y, z));
    if (o.type === ARCH) return Math.min(edge, sdArch(o, x, y, z));
    return edge;
  }

  /** Distance to the nearest rock or liquid (negative inside). */
  function sdf(x, y, z) {
    const p = path(z, scratch);
    const qx = x - p.cx, qy = y - p.cy, yb = qy + p.depth;
    const kx = 1 / Math.sqrt(1 + p.dcx * p.dcx + p.flare * p.flare);
    const ky = 1 / Math.sqrt(1 + p.dcy * p.dcy);
    const w = p.hw + Math.max(yb, 0) * p.flare;
    let d = Math.max((qy - p.rim) * ky, Math.min((w - Math.abs(qx)) * kx, yb * ky));
    const disp = p.disp, st = p.strata * smooth(3, 9, yb);
    const water = (yb - WATER_H) * ky;
    d = Math.min(d, obstacleSd(x, y, z));
    d += displace(x, y, z) * disp + strata(y) * st;
    return Math.min(d, water);
  }

  function makeRing(k) {
    if (k < 1) return null;
    const z0 = k * RING_GAP + 24 * (h01(k, S[18]) - 0.5);
    let z = z0, x, y;
    const R = 5.2 - 1.7 * difficulty(z0);
    const o = obstacle(Math.floor(z0 / CELL));
    if (o.type === ARCH && Math.abs(o.zc - z0) < 45) {
      // thread the arch: under it when there's room, else over it
      z = o.zc;
      const q = path(z, {});
      const floorY = q.cy - q.depth + WATER_H;
      const under = o.yc - o.th - 0.3 - floorY;
      x = o.x;
      y = under > 2 * R + 5 ? floorY + under / 2 : o.yc + o.th + R + 3;
    } else {
      const q = path(z, {}), wf = q.hw + q.depth * q.flare;
      x = q.cx + (h01(k, S[19]) * 2 - 1) * (0.2 + 0.4 * q.diff) * wf;
      y = q.cy + (h01(k, S[20]) * 2 - 1) * (3 + 6 * q.diff);
    }
    // Slide towards the centreline until the ring clears the rock and has a straight way in and
    // out: a pillar just behind a ring is a trap, not a challenge.
    const q = path(z, {});
    const l = Math.hypot(q.dcx, q.dcy, 1), nx = q.dcx / l, ny = q.dcy / l, nz = 1 / l;
    const fits = () => sdf(x, y, z) >= R + 1.5 &&
      lineClearance(x - nx * RING_IN, y - ny * RING_IN, z - nz * RING_IN, x + nx * RING_OUT, y + ny * RING_OUT, z + nz * RING_OUT) >= 2.5;
    for (let i = 0; i < 12 && !fits(); i++) {
      x += (q.cx - x) * 0.35;
      y += (q.cy - y) * 0.35;
    }
    if (!fits()) return null;
    return { k, x, y, z, R, nx, ny, nz };
  }

  /** Least clearance along a segment, sphere-traced: steps shrink near rock, so none is skipped. */
  function lineClearance(x0, y0, z0, x1, y1, z1) {
    const len = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    const ux = (x1 - x0) / len, uy = (y1 - y0) / len, uz = (z1 - z0) / len;
    let c = sdf(x0, y0, z0);
    for (let s = clamp(c * 0.7, 0.8, 10); s < len && c >= 0; ) {
      const d = sdf(x0 + ux * s, y0 + uy * s, z0 + uz * s);
      if (d < c) c = d;
      s += clamp(d * 0.7, 0.8, 10);
    }
    return Math.min(c, sdf(x1, y1, z1));
  }

  /** Ring k (about k*RING_GAP down the canyon), or null where none fits. */
  function ring(k) {
    let r = ringMemo.get(k);
    if (r === undefined) {
      if (ringMemo.size > 4096) ringMemo.clear();
      r = makeRing(k);
      ringMemo.set(k, r);
    }
    return r;
  }

  /**
   * The GPU's path table: PATH_N samples from z0, one per metre, as 3 rows of RGBA floats:
   * (cx, cy, dcx, dcy), (hw, depth, rim, flare), (disp, strata, biome, diff).
   * Returns the highest the rock reaches in that stretch (the shader stops rays above it).
   */
  function fillPath(z0, out) {
    let top = -Infinity;
    for (let i = 0; i < PATH_N; i++) {
      const p = path(z0 + i, scratch);
      let j = i * 4;
      out[j] = p.cx; out[j + 1] = p.cy; out[j + 2] = p.dcx; out[j + 3] = p.dcy;
      j += PATH_N * 4;
      out[j] = p.hw; out[j + 1] = p.depth; out[j + 2] = p.rim; out[j + 3] = p.flare;
      j += PATH_N * 4;
      out[j] = p.disp; out[j + 1] = p.strata; out[j + 2] = p.biome; out[j + 3] = p.diff;
      top = Math.max(top, p.cy + p.rim);
    }
    return top + DISP_MAX + STRATA_A;
  }

  /**
   * The GPU's obstacle table: OBS_N cells from cell k0, 2 rows of RGBA floats.
   * Pillar: (1, zc, x, r), (y0, y1, cap, 0). Arch: (2, zc, x, yc), (th, tz, 0, 0). None: zeros.
   */
  function fillObstacles(k0, out) {
    out.fill(0);
    for (let j = 0; j < OBS_N; j++) {
      const o = obstacle(k0 + j), a = j * 4, b = (OBS_N + j) * 4;
      if (o.type === PILLAR) {
        out[a] = 1; out[a + 1] = o.zc; out[a + 2] = o.x; out[a + 3] = o.r;
        out[b] = o.y0; out[b + 1] = o.y1; out[b + 2] = o.cap;
      } else if (o.type === ARCH) {
        out[a] = 2; out[a + 1] = o.zc; out[a + 2] = o.x; out[a + 3] = o.yc;
        out[b] = o.th; out[b + 1] = o.tz;
      }
    }
  }

  return { seed, path, obstacle, sdf, ring, lineClearance, fillPath, fillObstacles };
}

/** A pillar (hoodoo) rising from the floor, narrowing upwards, some with a cap rock. */
export function sdPillar(o, x, y, z) {
  const h = clamp((y - o.y0) / (o.y1 - o.y0), 0, 1);
  const r = o.r * (1.15 - 0.3 * h);
  let d = Math.max(Math.hypot(x - o.x, z - o.zc) - r, y - o.y1);
  if (o.cap) {
    const ex = (x - o.x) / (o.r * 1.6), ey = (y - o.y1) / (o.r * 0.7), ez = (z - o.zc) / (o.r * 1.6);
    d = Math.min(d, (Math.hypot(ex, ey, ez) - 1) * o.r * 0.7);
  }
  return d;
}

/** A natural arch across the canyon: sagging and thickening towards the walls. */
export function sdArch(o, x, y, z) {
  const dx = Math.min(Math.abs(x - o.x), 30);
  const yc = o.yc - 0.006 * dx * dx, th = o.th + 0.004 * dx * dx;
  const ay = Math.abs(y - yc) - (th - 1), az = Math.abs(z - o.zc) - (o.tz - 1);
  const outside = Math.hypot(Math.max(ay, 0), Math.max(az, 0)), inside = Math.min(Math.max(ay, az), 0);
  return (outside + inside) * 0.8 - 1;
}
