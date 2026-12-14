// Settings and best scores in localStorage. Every access is guarded: private windows and
// blocked storage just mean nothing is remembered.

const KEY = "riftwing.v1";

export const DEFAULTS = {
  quality: "auto", invert: false, sens: 1, cam: "chase", volume: 0.8, muted: false, fps: false,
};

export function load() {
  let d = {};
  try { d = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { d = {}; }
  return { settings: { ...DEFAULTS, ...(d.settings || {}) }, best: d.best || {}, runs: d.runs || 0 };
}

export function save(data) {
  try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* not remembered */ }
}

/** Today's canyon (UTC), the same for everyone: FNV-1a of the date. */
export function dailySeed(date = new Date()) {
  const s = date.toISOString().slice(0, 10);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return { seed: h >>> 0, day: s };
}
