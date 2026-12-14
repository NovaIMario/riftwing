// Controls: keyboard, a touch stick (left side) with a boost pad (right side), and gamepads.
// poll() blends them into {steer, pitch, boost}: steer and pitch in -1..1, right and up positive.

import { clamp } from "./util.js";

const LEFT = ["ArrowLeft", "KeyA"], RIGHT = ["ArrowRight", "KeyD"];
const UPK = ["ArrowUp", "KeyW"], DOWN = ["ArrowDown", "KeyS"];
const BOOST = ["Space", "ShiftLeft", "ShiftRight"];
const GAME_KEYS = new Set([...LEFT, ...RIGHT, ...UPK, ...DOWN, ...BOOST]);
const DEAD = 0.14;

export function createInput(touchLayer) {
  const keys = new Set();
  const st = {
    steer: 0, pitch: 0, boost: false,
    invert: false, sens: 1,
    enabled: false,          // true while flying: arrow keys and space belong to the game
    usingTouch: false, usingPad: false,
    padPause: false,
  };
  let ks = 0, kp = 0;
  const touch = { id: null, ox: 0, oy: 0, x: 0, y: 0, boostIds: new Set() };

  window.addEventListener("keydown", (e) => {
    if (st.enabled && GAME_KEYS.has(e.code)) e.preventDefault();
    keys.add(e.code);
  });
  window.addEventListener("keyup", (e) => keys.delete(e.code));
  window.addEventListener("blur", () => keys.clear());

  const stickEl = touchLayer?.querySelector(".stick"), knobEl = touchLayer?.querySelector(".knob");
  const boostEl = touchLayer?.querySelector(".boost-pad");
  function place() {
    if (!stickEl) return;
    stickEl.style.transform = `translate(${touch.ox - 60}px, ${touch.oy - 60}px)`;
    const dx = clamp(touch.x - touch.ox, -60, 60), dy = clamp(touch.y - touch.oy, -60, 60);
    knobEl.style.transform = `translate(${dx}px, ${dy}px)`;
  }
  if (touchLayer) {
    touchLayer.addEventListener("touchstart", (e) => {
      st.usingTouch = true;
      for (const t of e.changedTouches) {
        if (t.clientX < window.innerWidth * 0.55 && touch.id === null) {
          touch.id = t.identifier;
          touch.ox = touch.x = t.clientX;
          touch.oy = touch.y = t.clientY;
          stickEl?.classList.add("on");
          place();
        } else {
          touch.boostIds.add(t.identifier);
          boostEl?.classList.add("on");
        }
      }
      e.preventDefault();
    }, { passive: false });
    touchLayer.addEventListener("touchmove", (e) => {
      for (const t of e.changedTouches) {
        if (t.identifier === touch.id) {
          touch.x = t.clientX;
          touch.y = t.clientY;
          place();
        }
      }
      e.preventDefault();
    }, { passive: false });
    const end = (e) => {
      for (const t of e.changedTouches) {
        if (t.identifier === touch.id) {
          touch.id = null;
          stickEl?.classList.remove("on");
        }
        touch.boostIds.delete(t.identifier);
      }
      if (!touch.boostIds.size) boostEl?.classList.remove("on");
    };
    touchLayer.addEventListener("touchend", end);
    touchLayer.addEventListener("touchcancel", end);
  }

  const any = (list) => list.some((c) => keys.has(c));
  const pickBig = (...v) => v.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
  const dead = (x) => (Math.abs(x) < DEAD ? 0 : Math.sign(x) * (Math.abs(x) - DEAD) / (1 - DEAD));
  let padPauseWas = false;

  st.poll = (dt) => {
    // keys are on/off; ease them in so a tap is a nudge and a hold a full bank
    const k = 1 - Math.exp(-dt * 8);
    ks += ((any(RIGHT) ? 1 : 0) - (any(LEFT) ? 1 : 0) - ks) * k;
    kp += ((any(UPK) ? 1 : 0) - (any(DOWN) ? 1 : 0) - kp) * k;
    let tx = 0, ty = 0;
    if (touch.id !== null) {
      tx = clamp((touch.x - touch.ox) / 60, -1, 1);
      ty = clamp(-(touch.y - touch.oy) / 60, -1, 1);
    }
    let px = 0, py = 0, pb = false, pause = false;
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const g of pads) {
      if (!g || !g.connected) continue;
      px = pickBig(px, dead(g.axes[0] || 0));
      py = pickBig(py, -dead(g.axes[1] || 0));
      const b = (i) => g.buttons[i] && (g.buttons[i].pressed || g.buttons[i].value > 0.4);
      pb ||= b(0) || b(5) || b(7);
      pause ||= b(9);
      if (px || py || pb) st.usingPad = true;
    }
    st.padPause = pause && !padPauseWas;
    padPauseWas = pause;
    st.steer = clamp(pickBig(ks, tx, px) * st.sens, -1, 1);
    st.pitch = clamp(pickBig(kp, ty, py) * st.sens * (st.invert ? -1 : 1), -1, 1);
    st.boost = any(BOOST) || touch.boostIds.size > 0 || pb;
  };
  st.reset = () => { ks = kp = 0; keys.clear(); };
  return st;
}
