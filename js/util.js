// Small math helpers shared by every module.

export const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
export const lerp = (a, b, t) => a + (b - a) * t;

/** Hermite smoothstep; unlike GLSL's it also works with e0 > e1 (a falling edge). */
export function smooth(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** d/dx of smooth(e0, e1, x). */
export function smoothD(e0, e1, x) {
  const t = (x - e0) / (e1 - e0);
  return t <= 0 || t >= 1 ? 0 : (6 * t * (1 - t)) / (e1 - e0);
}

/** An angle folded into (-pi, pi]. */
export function wrapAngle(a) {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

export const mix3 = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

export function norm3(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
