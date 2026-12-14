// The wingsuit's flight model: arcade, but with the trade a glider makes. Diving buys speed,
// climbing spends it, and drag pulls the speed back towards the canyon's cruise speed.
// Steering banks the suit; the bank turns it, and turns are tighter at speed.

import { clamp } from "./util.js";

export const FLIGHT = {
  maxRoll: 1.1,     // bank (rad) at full stick
  rollRate: 6,      // how fast the bank follows the stick (1/s)
  turn: 0.85,       // yaw rate (rad/s) at a full bank...
  turnPerV: 0.009,  // ...plus this much per m/s of speed
  maxPitch: 0.6,    // nose up/down (rad) at full stick
  pitchRate: 3,
  glide: -0.06,     // with the stick centred the nose sits this far down
  g: 9.8,
  drag: 0.3,        // pull towards the cruise speed (1/s)
  boost: 14,        // m/s^2 while boosting
  vMin: 26,
  vMax: 150,
};

export function createFlyer(x, y, z, yaw, v) {
  return { x, y, z, px: x, py: y, pz: z, yaw, pitch: FLIGHT.glide, roll: 0, v, yawRate: 0 };
}

/** One fixed step. steer and pitchIn are -1..1 (right and up positive). */
export function stepFlyer(f, steer, pitchIn, boosting, cruise, dt) {
  f.px = f.x; f.py = f.y; f.pz = f.z;
  const follow = (rate) => 1 - Math.exp(-rate * dt);
  f.roll += (clamp(steer, -1, 1) * FLIGHT.maxRoll - f.roll) * follow(FLIGHT.rollRate);
  f.yawRate = (FLIGHT.turn + FLIGHT.turnPerV * f.v) * Math.sin(f.roll);
  f.yaw += f.yawRate * dt;
  let target = clamp(pitchIn, -1, 1) * FLIGHT.maxPitch + FLIGHT.glide;
  const stall = (f.v - FLIGHT.vMin) / 8;   // out of speed, the nose drops
  if (stall < 1) target = Math.min(target, -0.35 * (1 - Math.max(stall, 0)));
  f.pitch += (target - f.pitch) * follow(FLIGHT.pitchRate);
  const acc = -FLIGHT.g * Math.sin(f.pitch) - FLIGHT.drag * (f.v - cruise) + (boosting ? FLIGHT.boost : 0);
  f.v = clamp(f.v + acc * dt, FLIGHT.vMin, FLIGHT.vMax);
  const cp = Math.cos(f.pitch);
  f.x += Math.sin(f.yaw) * cp * f.v * dt;
  f.y += Math.sin(f.pitch) * f.v * dt;
  f.z += Math.cos(f.yaw) * cp * f.v * dt;
}

/** The suit's frame: right, up and forward unit vectors, banked by the roll. */
export function flyerBasis(f) {
  const cy = Math.cos(f.yaw), sy = Math.sin(f.yaw), cp = Math.cos(f.pitch), sp = Math.sin(f.pitch);
  const fw = [sy * cp, sp, cy * cp];
  const r0 = [cy, 0, -sy];                                   // level right
  const u0 = [-sy * sp, cp, -cy * sp];                       // up, before the bank
  const cr = Math.cos(f.roll), sr = Math.sin(f.roll);
  const right = [r0[0] * cr - u0[0] * sr, r0[1] * cr - u0[1] * sr, r0[2] * cr - u0[2] * sr];
  const up = [u0[0] * cr + r0[0] * sr, u0[1] * cr + r0[1] * sr, u0[2] * cr + r0[2] * sr];
  return { right, up, fw };
}
