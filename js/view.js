// Turns the game's state into what the renderer draws: the light of the biome the camera is
// in, the suit's pose, the rings ahead, contrails from the wingtips, and the screen effects.

import { BIOMES } from "./biomes.js";
import { biomeAt, biomeOf } from "./world.js";
import { flyerBasis, FLIGHT } from "./flight.js";
import { RIBBON_MAX } from "./render.js";
import { clamp, lerp, mix3, norm3 } from "./util.js";

export const SUIT_COLOR = [1.0, 0.26, 0.05];

/** Sky, sun and fog where the camera is: crossfaded between biomes. */
export function lightAt(z) {
  const b = biomeAt(z), i = Math.floor(b), t = b - i;
  const A = biomeOf(i), B = biomeOf(i + 1);
  return {
    biome: b,
    sunDir: norm3(mix3(norm3(A.sunDir), norm3(B.sunDir), t)),
    sunCol: mix3(A.sunCol, B.sunCol, t),
    skyTop: mix3(A.skyTop, B.skyTop, t),
    skyHor: mix3(A.skyHor, B.skyHor, t),
    fog: mix3(A.fog, B.fog, t),
    fogDen: lerp(A.fogDen, B.fogDen, t),
    night: lerp(A.night, B.night, t),
    exposure: lerp(A.exposure, B.exposure, t),
    accent: mix3(A.accent, B.accent, t),
    dust: mix3(A.dust, B.dust, t),
    cloud: 1,
  };
}

const HAND = [0.86, -0.03, 0.2];
const TRAIL_N = 46;

export function createTrails() {
  const tr = {
    pts: [[], []],
    bufs: [new Float32Array(RIBBON_MAX * 4), new Float32Array(RIBBON_MAX * 4)],
    reset() { tr.pts[0].length = 0; tr.pts[1].length = 0; },
  };
  return tr;
}

function sampleTrails(tr, f, pos) {
  const { right, up, fw } = flyerBasis(f);
  for (let s = 0; s < 2; s++) {
    const x = HAND[0] * (s ? 1 : -1);
    const p = [
      pos[0] + right[0] * x + up[0] * HAND[1] + fw[0] * HAND[2],
      pos[1] + right[1] * x + up[1] * HAND[1] + fw[1] * HAND[2],
      pos[2] + right[2] * x + up[2] * HAND[1] + fw[2] * HAND[2],
    ];
    const pts = tr.pts[s];
    pts.unshift(p);
    if (pts.length > TRAIL_N) pts.pop();
  }
}

function ribbon(pts, out, camPos, strength) {
  let n = 0;
  for (let i = 0; i < pts.length - 1 && n + 2 <= RIBBON_MAX; i++) {
    const p = pts[i], q = pts[i + 1];
    const d = [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
    const c = [camPos[0] - p[0], camPos[1] - p[1], camPos[2] - p[2]];
    let sx = d[1] * c[2] - d[2] * c[1], sy = d[2] * c[0] - d[0] * c[2], sz = d[0] * c[1] - d[1] * c[0];
    const l = Math.hypot(sx, sy, sz) || 1;
    const age = i / (pts.length - 1);
    const w = (0.035 + 0.2 * age) / l;
    const a = strength * (1 - age) * (1 - age) * Math.min(1, i / 2);
    sx *= w; sy *= w; sz *= w;
    out.set([p[0] - sx, p[1] - sy, p[2] - sz, a, p[0] + sx, p[1] + sy, p[2] + sz, a], n * 4);
    n += 2;
  }
  return n;
}

/**
 * Everything the renderer needs this frame.
 * s: {run, world, cam, time, dtMs, alpha (interpolation), fx}
 */
export function buildFrame(s, tr) {
  const { run, cam } = s;
  const f = run.f;
  const a = s.alpha;
  const pos = [f.px + (f.x - f.px) * a, f.py + (f.y - f.py) * a, f.pz + (f.z - f.pz) * a];
  const light = lightAt(cam.pos[2]);
  const { right, up, fw } = flyerBasis(f);
  const speedNorm = clamp((f.v - 40) / 80, 0, 1);

  // rings: the one just taken (fading out) and the next few
  const rings = [];
  for (let k = Math.max(1, run.nextRing - 1); rings.length < 6 && k < run.nextRing + 8; k++) {
    const r = s.world.ring(k);
    if (!r) continue;
    const t0 = run.ringGot.get(k);
    let got = 0, R = r.R;
    if (t0 !== undefined) {
      got = Math.max(0, 1 - (run.t - t0) * 1.6);
      if (got <= 0) continue;
      R = r.R * (1 + (1 - got) * 0.5);
    } else if (k < run.nextRing) continue;     // missed: gone
    rings.push({ x: r.x, y: r.y, z: r.z, R, nx: r.nx, ny: r.ny, nz: r.nz, got });
  }

  // contrails: always faint, bright at speed and when boosting
  if (!run.crashed && !s.paused) sampleTrails(tr, f, pos);
  const strength = run.crashed ? 0 : clamp(0.06 + 0.2 * speedNorm + (run.boosting ? 0.25 : 0), 0, 0.5);
  const trailCol = mix3([0.75, 0.82, 0.9], light.accent, 0.35 + 0.65 * light.night);
  const ribbons = tr.pts.map((pts, i) => ({ data: tr.bufs[i], count: ribbon(pts, tr.bufs[i], cam.pos, strength), color: trailCol }));

  const vel = [fw[0] * f.v, fw[1] * f.v, fw[2] * f.v];
  return {
    world: s.world,
    cam,
    time: s.time,
    dtMs: s.dtMs,
    light,
    suit: {
      pos, on: s.suitOn !== false,
      m: [right[0], right[1], right[2], up[0], up[1], up[2], fw[0], fw[1], fw[2]],
      col: SUIT_COLOR,
      glow: light.accent.map((c) => c * light.night * 0.9),
    },
    rings,
    ringCol: light.accent,
    dust: {
      vel, streak: run.crashed ? 0 : 0.01 + 0.035 * speedNorm + (run.boosting ? 0.02 : 0),
      color: light.dust.map((c) => c * (0.35 + 0.4 * light.night)),
      alpha: run.crashed ? 0.08 : 0.1 + 0.3 * speedNorm,
    },
    ribbons,
    fx: s.fx,
  };
}

export { BIOMES, FLIGHT };
