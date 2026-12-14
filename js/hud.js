// The heads-up display and the menus, in plain DOM over the canvas.

const GRAZE_WORDS = ["", "CLOSE", "CLOSER", "RAZOR"];

export function createHud(doc) {
  const $ = (id) => doc.getElementById(id);
  const el = {
    hud: $("hud"), score: $("score"), mult: $("mult"), combo: $("combo"), dist: $("dist"),
    speed: $("speed"), boost: $("boostFill"), boostBox: $("boostBox"), popups: $("popups"),
    banner: $("banner"), warn: $("warn"), fps: $("fps"), biome: $("biomeName"),
  };
  const last = {};
  const set = (key, text) => {
    if (last[key] !== text) {
      el[key].textContent = text;
      last[key] = text;
    }
  };
  let bannerTimer = 0;

  const hud = {
    show(on) { el.hud.hidden = !on; },

    update(run, biomeName) {
      set("score", Math.floor(run.score).toLocaleString("en-US"));
      set("mult", `×${run.mult.toFixed(1)}`);
      set("combo", run.combo > 1 ? `RING CHAIN ×${run.combo}` : "");
      set("dist", (run.f.z / 1000).toFixed(2));
      set("speed", String(Math.round(run.f.v * 3.6)));
      set("biome", biomeName.toUpperCase());
      el.mult.classList.toggle("hot", run.mult > 2.5);
      el.mult.style.setProperty("--heat", ((run.mult - 1) / 4).toFixed(2));
      el.boost.style.transform = `scaleX(${run.boost.toFixed(3)})`;
      el.boostBox.classList.toggle("on", run.boosting);
      el.warn.hidden = !run.high;
    },

    fps(text) { if (el.fps) set("fps", text); },

    popup(text, cls = "") {
      const d = doc.createElement("div");
      d.className = `pop ${cls}`;
      d.textContent = text;
      el.popups.prepend(d);
      while (el.popups.children.length > 3) el.popups.lastChild.remove();
      setTimeout(() => d.remove(), 1400);
    },

    banner(text, sub = "") {
      el.banner.innerHTML = "";
      const b = doc.createElement("div");
      b.className = "big";
      b.textContent = text;
      el.banner.append(b);
      if (sub) {
        const s = doc.createElement("div");
        s.className = "sub";
        s.textContent = sub;
        el.banner.append(s);
      }
      el.banner.classList.remove("show");
      void el.banner.offsetWidth;  // restart the animation
      el.banner.classList.add("show");
      clearTimeout(bannerTimer);
      bannerTimer = setTimeout(() => el.banner.classList.remove("show"), 2600);
    },

    /** Turn a game event into a popup or a banner. */
    event(e) {
      if (e.type === "graze") hud.popup(`${GRAZE_WORDS[e.level]} +${e.bonus}`, `graze g${e.level}`);
      else if (e.type === "ring") hud.popup(`RING ×${e.combo}  +${e.bonus}`, "ring");
      else if (e.type === "comboLost") hud.popup(`CHAIN LOST (${e.combo})`, "lost");
      else if (e.type === "milestone") hud.banner(`${e.km} KM`);
      else if (e.type === "biome") hud.banner(e.name.toUpperCase(), "entering");
    },

    clear() {
      el.popups.innerHTML = "";
      el.banner.classList.remove("show");
    },
  };
  return hud;
}

/** Show one of the full-screen panels (or none). */
export function showScreen(doc, id) {
  for (const s of doc.querySelectorAll(".screen")) s.hidden = s.id !== id;
}
