// The camera: a chase view that swings wide in turns, a helmet view, a slow cinematic orbit for
// the title screen, and a pull-back after a crash. It never ends up inside the rock.

import { flyerBasis } from "./flight.js";
import { clamp, lerp } from "./util.js";

const UP = [0, 1, 0];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => mul(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));

export function createCamera() {
  return {
    pos: [0, 0, -8], f: [0, 0, 1], r: [1, 0, 0], u: [0, 1, 0],
    tanX: 1, tanY: 0.6, fov: 70, roll: 0,
    offset: null, crashAt: null, t: 0,
  };
}

/**
 * opts: {flyer, world, dt, aspect, speedNorm, boost, gap, mode: "chase" | "helmet" | "orbit",
 *        crashed, t}
 */
export function updateCamera(cam, o) {
  const { flyer: fl, world, dt } = o;
  cam.t += dt;
  const k = (rate) => 1 - Math.exp(-rate * dt);
  const { right, up, fw } = flyerBasis(fl);
  const here = [fl.x, fl.y, fl.z];
  // heading without the bank: the chase camera rides level and only leans into turns a little
  const hf = norm([Math.sin(fl.yaw) * Math.cos(fl.pitch), Math.sin(fl.pitch), Math.cos(fl.yaw) * Math.cos(fl.pitch)]);
  const hr = norm(cross(UP, hf));

  let pos, look, rollT, fovT;
  if (o.crashed) {
    cam.crashAt ||= { pos: cam.pos.slice(), at: here };
    const away = norm(sub(cam.crashAt.pos, cam.crashAt.at));
    const tt = Math.min(o.t, 6);
    pos = add(add(cam.crashAt.at, mul(away, 7 + tt * 2.2)), [0, 2 + tt * 1.6, 0]);
    look = cam.crashAt.at;
    rollT = 0;
    fovT = 60;
  } else if (o.mode === "helmet") {
    cam.crashAt = null;
    pos = add(add(here, mul(up, 0.22)), mul(fw, 0.75));
    look = add(pos, fw);
    rollT = fl.roll;
    fovT = 78 + 22 * o.speedNorm + 8 * o.boost;
  } else {
    cam.crashAt = null;
    let back = 6.2 + 1.6 * o.speedNorm, high = 1.55;
    let side = 0;
    if (o.mode === "orbit") {
      back = 8.5 + 2.5 * Math.sin(cam.t * 0.11);
      high = 1.2 + 1.3 * Math.sin(cam.t * 0.17 + 1);
      side = 4.5 * Math.sin(cam.t * 0.13);
    }
    // swing out wide in a turn, like a camera on a long arm
    side += -fl.yawRate * 2.2;
    const target = add(add(mul(hf, -back), mul(UP, high)), mul(hr, side));
    if (!cam.offset) cam.offset = target;
    cam.offset = add(cam.offset, mul(sub(target, cam.offset), k(o.mode === "orbit" ? 2 : 5)));
    pos = add(here, cam.offset);
    look = add(here, mul(hf, 13));
    rollT = fl.roll * 0.35;
    fovT = 64 + 26 * o.speedNorm + 7 * o.boost;
  }

  // shake when skimming the rock, or boosting
  const shake = clamp(1 - o.gap / 3, 0, 1) * 0.16 + o.boost * 0.03;
  if (shake > 0 && !o.crashed) {
    const t = cam.t;
    look = add(look, [
      Math.sin(t * 37.1) * shake + Math.sin(t * 61.7) * shake * 0.5,
      Math.sin(t * 43.3 + 1.3) * shake + Math.sin(t * 71.9) * shake * 0.5,
      0,
    ]);
  }

  // keep out of the rock: slide towards the suit until clear
  if (o.mode !== "helmet" && world.sdf(pos[0], pos[1], pos[2]) < 0.8) {
    let lo = 0, hi = 1;
    const from = o.crashed ? cam.crashAt.at : here;
    for (let i = 0; i < 6; i++) {
      const m = (lo + hi) / 2, q = add(from, mul(sub(pos, from), m));
      if (world.sdf(q[0], q[1], q[2]) < 0.8) hi = m; else lo = m;
    }
    pos = add(from, mul(sub(pos, from), Math.max(lo, 0.15)));
  }

  cam.pos = pos;
  cam.roll = lerp(cam.roll, rollT, k(6));
  cam.fov = lerp(cam.fov, fovT, k(3));
  const f = norm(sub(look, pos));
  let r = norm(cross(UP, f));
  let u = cross(f, r);
  const c = Math.cos(cam.roll), s = Math.sin(cam.roll);
  [r, u] = [norm(sub(mul(r, c), mul(u, s))), norm(add(mul(u, c), mul(r, s)))];
  cam.f = f; cam.r = r; cam.u = u;
  cam.tanY = Math.tan((cam.fov * Math.PI) / 360);
  // portrait screens: widen until the view is about 58 degrees across
  cam.tanY = Math.max(cam.tanY, Math.min(1.25, 0.55 / o.aspect));
  cam.tanX = cam.tanY * o.aspect;
  return cam;
}
