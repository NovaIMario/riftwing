// An autopilot: flies the title screen's demo run and proves, in the tests, that the canyon
// can be flown. Ten times a second it scores targets ahead: the clearance along a straight line
// from the suit (traced through the distance field, so thin arches aren't skipped), how far
// ahead they are, how hard a turn they need, and whether they keep to the plan it already has
// (dithering between over and under an arch is how it used to crash). Rings are a bonus.

import { FLIGHT } from "./flight.js";
import { clamp, wrapAngle } from "./util.js";

const LOOK = [1, 0.7, 0.45];
const XS = [-0.6, -0.3, 0, 0.3, 0.6];
const YS = [-10, -5, 0, 5, 11, 18];

export function createPilot({ rings = true, boost = true } = {}) {
  return { tx: 0, ty: 0, tz: 0, ox: 0, oy: 0, clear: 0, wait: 0, rings, boost, p: {} };
}

function plan(pl, run) {
  const { f, world } = run;
  // aim from slightly ahead of the suit, where it will be once a turn takes hold
  const lead = f.v * 0.12;
  const ax = f.x + Math.sin(f.yaw) * lead, ay = f.y + Math.sin(f.pitch) * lead, az = f.z + Math.cos(f.yaw) * lead;
  const L = clamp(f.v * 1.2, 50, 140);
  const margin = 2 + f.v / 50;   // the clearance a line needs, more at speed
  let best = null;
  const score = (tx, ty, tz, ox, oy, bonus) => {
    const c = world.lineClearance(ax, ay, az, tx, ty, tz);
    const dist = Math.hypot(tx - ax, ty - ay, tz - az);
    const yawNeed = Math.abs(wrapAngle(Math.atan2(tx - ax, tz - az) - f.yaw));
    const pitchNeed = Math.abs(Math.asin(clamp((ty - ay) / dist, -1, 1)) - f.pitch);
    const keep = 1.5 * Math.exp(-((ox - pl.ox) ** 2 + (oy - pl.oy) ** 2) / 60);
    return { tx, ty, tz, ox, oy, c, s: Math.min(c, 9) + bonus + keep - 2 * yawNeed - 1.5 * pitchNeed };
  };
  // The farthest lookahead with a clear line wins: a near target that's clear says nothing about
  // the arch just past it. Nearer ones are for when the canyon bends out of sight.
  for (const frac of LOOK) {
    const z = f.z + L * frac;
    const p = world.path(z, pl.p), wf = p.hw + p.depth * p.flare;
    let tierBest = null;
    for (const ox of XS) {
      for (const oy of YS) {
        const c = score(p.cx + ox * wf, p.cy + oy, z, ox * wf, oy, 0);
        if (!tierBest || c.s > tierBest.s) tierBest = c;
      }
    }
    if (!best || tierBest.c > best.c) best = tierBest;
    if (tierBest.c >= margin) { best = tierBest; break; }
  }
  if (pl.rings) {
    const r = world.ring(run.nextRing);
    if (r && r.z > f.z + 15 && r.z < f.z + L * 1.3) {
      const p = world.path(r.z, pl.p);
      const c = score(r.x, r.y, r.z, r.x - p.cx, r.y - p.cy, 0);
      // and the way out of it, at the speed it will be going
      const out = f.v * 0.6;
      c.c = Math.min(c.c, world.lineClearance(r.x, r.y, r.z, r.x + r.nx * out, r.y + r.ny * out, r.z + r.nz * out));
      if (c.c > margin) best = c;
    }
  }
  pl.tx = best.tx; pl.ty = best.ty; pl.tz = best.tz; pl.clear = best.c;
  pl.ox = best.ox; pl.oy = best.oy;
}

/** Controls for this step: {steer, pitch, boost}. */
export function pilotControls(pl, run, dt, out = { steer: 0, pitch: 0, boost: false }) {
  const { f } = run;
  pl.wait -= dt;
  if (pl.wait <= 0) {
    plan(pl, run);
    pl.wait = 0.1;
  }
  const dx = pl.tx - f.x, dy = pl.ty - f.y, dz = pl.tz - f.z;
  const yawErr = wrapAngle(Math.atan2(dx, dz) - f.yaw);
  const k = FLIGHT.turn + FLIGHT.turnPerV * f.v;
  const rate = clamp(yawErr * 2.6, -0.97 * k, 0.97 * k);
  out.steer = clamp(Math.asin(rate / k) / FLIGHT.maxRoll, -1, 1);
  const pitchT = Math.atan2(dy, Math.hypot(dx, dz));
  out.pitch = clamp((pitchT - FLIGHT.glide) / FLIGHT.maxPitch, -1, 1);
  out.boost = pl.boost && pl.clear > 7 && run.boost > 0.5;
  return out;
}
