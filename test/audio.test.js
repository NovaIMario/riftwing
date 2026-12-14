// node --test: the audio engine without a browser.
// 1. Without WebAudio every method is a no-op and never throws.
// 2. With a mock AudioContext that counts the nodes it creates: the graph is built once, by
//    unlock(); after warm-up, 600 update() calls create no nodes; 50 rapid ring() calls stay under
//    the voice cap; no parameter ever gets a non-finite value; a broken WebAudio never escapes.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createAudio } from "../js/audio.js";

const VOICE_CAP = 12;

// ----------------------------------------------- a mock of the parts of WebAudio audio.js uses
function finite(ctx, ...xs) {
  for (const x of xs) {
    if (typeof x !== "number" || !Number.isFinite(x)) {
      ctx.bad.push(`non-finite value ${x}`);
      throw new TypeError("The provided float value is non-finite.");
    }
  }
}

class MockParam {
  constructor(ctx, name, value) { this.ctx = ctx; this.name = name; this.value = value; }
  setValueAtTime(v, t) {
    finite(this.ctx, v, t);
    this.value = v;
    this.ctx.events++;
    if (this.name === "oscillator.frequency") this.ctx.freqLog.push(v);
    return this;
  }
  setTargetAtTime(v, t, tc) {
    finite(this.ctx, v, t, tc);
    if (tc < 0) { this.ctx.bad.push("negative timeConstant"); throw new RangeError("timeConstant < 0"); }
    this.value = v;
    this.ctx.events++;
    return this;
  }
  linearRampToValueAtTime(v, t) { finite(this.ctx, v, t); this.value = v; this.ctx.events++; return this; }
  exponentialRampToValueAtTime(v, t) {
    finite(this.ctx, v, t);
    if (!(v > 0)) { this.ctx.bad.push("exponential ramp to a non-positive value"); throw new RangeError("value must be positive"); }
    this.value = v;
    this.ctx.events++;
    return this;
  }
  cancelScheduledValues(t) { finite(this.ctx, t); return this; }
  cancelAndHoldAtTime(t) { finite(this.ctx, t); return this; }
}

class MockNode {
  constructor(ctx, kind, params = {}) {
    ctx.created++;
    ctx.kinds[kind] = (ctx.kinds[kind] || 0) + 1;
    this.context = ctx;
    this.kind = kind;
    for (const [k, v] of Object.entries(params)) this[k] = new MockParam(ctx, `${kind}.${k}`, v);
  }
  connect(to) {
    if (!to) { this.context.bad.push(`${this.kind}.connect(${to})`); throw new TypeError("connect() needs a destination"); }
    return to;
  }
  disconnect() {}
}

class MockSource extends MockNode {
  start() {
    if (this.started) { this.context.bad.push(`${this.kind} started twice`); throw new Error("start() called twice"); }
    this.started = true;
    this.context.sources++;
  }
  stop() { this.context.sources--; }
}

class MockAudioContext {
  static made = [];
  constructor() {
    this.created = 0;       // nodes created
    this.sources = 0;       // oscillators and buffer sources started
    this.events = 0;        // parameter automation calls
    this.freqLog = [];      // every oscillator.frequency setValueAtTime value, in order
    this.bad = [];          // misuse: non-finite values, bad ramps, double starts
    this.kinds = {};
    this.currentTime = 0;
    this.sampleRate = 8000;
    this.state = "suspended";
    this.destination = { kind: "destination" };
    MockAudioContext.made.push(this);
  }
  resume() { this.state = "running"; return Promise.resolve(); }
  suspend() { this.state = "suspended"; return Promise.resolve(); }
  createGain() { return new MockNode(this, "gain", { gain: 1 }); }
  createBiquadFilter() {
    const n = new MockNode(this, "filter", { frequency: 350, Q: 1, detune: 0, gain: 0 });
    n.type = "lowpass";
    return n;
  }
  createOscillator() {
    const n = new MockSource(this, "oscillator", { frequency: 440, detune: 0 });
    n.type = "sine";
    return n;
  }
  createBufferSource() {
    const n = new MockSource(this, "bufferSource", { playbackRate: 1, detune: 0 });
    n.buffer = null;
    n.loop = false;
    return n;
  }
  createBuffer(channels, length, sampleRate) {
    const data = new Float32Array(length);
    return { numberOfChannels: channels, length, sampleRate, getChannelData: () => data };
  }
  createStereoPanner() { return new MockNode(this, "panner", { pan: 0 }); }
  createDynamicsCompressor() {
    return new MockNode(this, "compressor", { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 });
  }
  createDelay() { return new MockNode(this, "delay", { delayTime: 0 }); }
  createWaveShaper() {
    const n = new MockNode(this, "shaper");
    n.curve = null;
    n.oversample = "none";
    return n;
  }
}

// ----------------------------------------------------------------------------------- helpers
function withWebAudio(Ctor) { globalThis.AudioContext = Ctor; }
function withoutWebAudio() { delete globalThis.AudioContext; delete globalThis.webkitAudioContext; }

function frame(over = {}) {
  return { state: "play", speed: 84, speedNorm: 0.4, proximity: 0, pan: 0, boosting: false, biome: 0, dt: 1 / 60, ...over };
}

async function started(over) {        // an unlocked engine on a fresh mock, warmed up
  withWebAudio(MockAudioContext);
  const a = createAudio();
  await a.unlock();
  const ctx = MockAudioContext.made.at(-1);
  frames(a, ctx, 60, () => frame(over));
  return { a, ctx };
}

function frames(a, ctx, count, make) {
  for (let i = 0; i < count; i++) {
    ctx.currentTime += 1 / 60;
    a.update(make(i));
  }
}

// The engine swallows its own errors (and warns once), so a test also checks that nothing was
// swallowed: an error hidden by the engine's try/catch would otherwise pass unseen.
const realWarn = console.warn;
let warnings = [];
beforeEach(() => {
  warnings = [];
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
});
afterEach(() => {
  console.warn = realWarn;
  withoutWebAudio();
  delete globalThis.document;
  MockAudioContext.made.length = 0;
});
function noErrors(ctx) {
  assert.deepEqual(warnings, [], "the engine swallowed an error");
  if (ctx) assert.deepEqual(ctx.bad, [], "invalid WebAudio calls");
}

// ------------------------------------------------------------------------------------- tests
test("without WebAudio every method is a no-op and never throws", async () => {
  withoutWebAudio();
  const a = createAudio();
  const p = a.unlock();
  assert.ok(p instanceof Promise, "unlock() returns a Promise");
  await p;
  for (const s of [undefined, null, {}, 5, frame(), frame({ speedNorm: NaN, biome: Infinity, pan: "left", proximity: -3 }),
    frame({ state: "crash" }), frame({ state: "paused" }), frame({ state: "title" })]) {
    a.update(s);
  }
  a.ring(1); a.ring(); a.ring(-3); a.ring(1e9); a.ring("x");
  a.nearMiss(1); a.nearMiss(3); a.nearMiss(0); a.nearMiss(); a.nearMiss(NaN);
  a.boost(); a.crash(); a.milestone(1); a.milestone(); a.milestone(-1);
  assert.equal(a.activeVoices, 0);

  assert.equal(a.muted, false);
  assert.equal(a.volume, 0.8);
  a.setMuted(true); assert.equal(a.muted, true);
  a.setMuted(0); assert.equal(a.muted, false);
  a.setVolume(0.5); assert.equal(a.volume, 0.5);
  a.setVolume(3); assert.equal(a.volume, 1);
  a.setVolume(-1); assert.equal(a.volume, 0);
  a.setVolume("0.25"); assert.equal(a.volume, 0.25);
  a.setVolume("loud"); assert.equal(a.volume, 0);
  noErrors();
});

test("no context before unlock(), exactly one after", async () => {
  withWebAudio(MockAudioContext);
  const a = createAudio();
  a.update(frame()); a.ring(1); a.crash();
  assert.equal(MockAudioContext.made.length, 0, "browsers block sound until a gesture: build on unlock()");
  await a.unlock();
  await a.unlock();
  assert.equal(MockAudioContext.made.length, 1);
  const ctx = MockAudioContext.made[0];
  assert.equal(ctx.state, "running");
  assert.ok(ctx.created > 0);
  noErrors(ctx);
});

test("600 update() calls after warm-up create no nodes", async () => {
  const { a, ctx } = await started({ state: "title", speedNorm: 0 });
  const before = ctx.created, events = ctx.events, notes = ctx.freqLog.length;
  const states = ["play", "play", "play", "paused", "play", "crash", "title", "play"];
  frames(a, ctx, 600, (i) => frame({
    state: states[Math.floor(i / 75)],
    speedNorm: (i % 200) / 199,
    speed: 40 + 110 * ((i % 200) / 199),
    proximity: Math.abs(Math.sin(i / 23)),
    pan: Math.sin(i / 37),
    boosting: i % 150 < 40,
    biome: (i / 600) * 5,   // through every crossfade, including neon night back into desert
  }));
  assert.equal(ctx.created - before, 0, "update() must not create nodes");
  noErrors(ctx);
  assert.ok(ctx.events > events, "update() ramps parameters");
  assert.ok(ctx.freqLog.length > notes + 50, "the music plays notes");
  assert.ok(a.activeVoices <= VOICE_CAP);
});

test("50 rapid ring() calls create no nodes and stay under the voice cap", async () => {
  const { a, ctx } = await started({ speedNorm: 0.9 });
  const before = ctx.created;
  for (let i = 1; i <= 50; i++) a.ring(i);
  assert.equal(ctx.created - before, 0);
  assert.ok(a.activeVoices <= VOICE_CAP, `${a.activeVoices} voices sounding`);
  noErrors(ctx);
});

test("every event creates no nodes, and the voices stay under the cap", async () => {
  const { a, ctx } = await started({ speedNorm: 1, proximity: 0.8, pan: -0.6 });
  const before = ctx.created;
  for (let i = 0; i < 20; i++) {
    a.ring(i + 1); a.nearMiss(1 + (i % 3)); a.boost(); a.milestone(i); a.crash();
    assert.ok(a.activeVoices <= VOICE_CAP);
  }
  frames(a, ctx, 240, (i) => frame({ state: i < 120 ? "play" : "crash", speedNorm: 1, proximity: 1, boosting: i < 60 }));
  assert.equal(ctx.created - before, 0);
  assert.ok(a.activeVoices <= VOICE_CAP);
  noErrors(ctx);
});

test("ring() climbs the scale with the combo", async () => {
  const { a, ctx } = await started({ speedNorm: 0.2, biome: 1 });
  const pitches = [];
  for (let k = 1; k <= 15; k++) {
    const i = ctx.freqLog.length;
    a.ring(k);
    pitches.push(ctx.freqLog[i]);                    // the chime's fundamental
  }
  for (let k = 1; k < pitches.length; k++) {
    assert.ok(pitches[k] > pitches[k - 1], `combo ${k + 1} (${pitches[k]} Hz) above combo ${k} (${pitches[k - 1]} Hz)`);
  }
  assert.ok(pitches[14] / pitches[0] > 3.9 && pitches[14] / pitches[0] < 4.1, "two octaves over 15 steps");
  noErrors(ctx);
});

test("suspends while the page is hidden, resumes when it shows", async () => {
  const listeners = {};
  globalThis.document = { hidden: false, addEventListener: (type, fn) => { listeners[type] = fn; } };
  withWebAudio(MockAudioContext);
  const a = createAudio();
  await a.unlock();
  const ctx = MockAudioContext.made[0];
  assert.equal(typeof listeners.visibilitychange, "function");
  assert.equal(ctx.state, "running");
  globalThis.document.hidden = true;
  listeners.visibilitychange();
  assert.equal(ctx.state, "suspended");
  globalThis.document.hidden = false;
  listeners.visibilitychange();
  assert.equal(ctx.state, "running");
  noErrors(ctx);
});

test("a failing WebAudio never throws out of the engine", async () => {
  class NoOscillators extends MockAudioContext { createOscillator() { throw new Error("no oscillators"); } }
  class Refuses { constructor() { throw new Error("too many contexts"); } }
  for (const Ctor of [NoOscillators, Refuses]) {
    warnings = [];
    withWebAudio(Ctor);
    const a = createAudio();
    await a.unlock();
    a.update(frame()); a.ring(2); a.nearMiss(2); a.boost(); a.crash(); a.milestone(3);
    a.setVolume(0.3); a.setMuted(true);
    assert.equal(a.activeVoices, 0);
    assert.equal(warnings.length, 1, "one warning, then silence");
  }
});
