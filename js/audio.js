// Riftwing audio: a WebAudio synthesizer behind the contract in docs/AUDIO.md. No sound files:
// every sound is made from oscillators and one looping buffer of white noise.
//
//   continuous  wind and air rush that rise with speed; a wall whoosh panned to the nearest rock
//               and swelling with proximity; procedural music: each biome has its own scale,
//               4-bar chord loop, tempo, step patterns and timbre, and speedNorm sets the tempo and
//               how many layers play (pad, bass, arp, kick, hats, then a wandering lead). A
//               fractional biome crossfades the timbre; the harmony moves over at a bar line.
//   events      ring chimes that climb the biome's scale with the combo (a long combo plays a
//               melody), near-miss zips, a boost swell, a crash impact, a milestone sting.
//
// Cost rules: every node is created once, in unlock(). A fixed pool of 12 voices plays all notes
// and effects by re-triggering parameter envelopes, so update() (60 times a second) and the event
// methods only schedule parameter changes: they create no nodes and can't exceed the voice cap.
// Without WebAudio every method is a no-op, and no method ever throws.

const VOICE_CAP = 12;     // pad x2, bass, arp, kick, hat, chime x3, zip, boost, crash
const LOOKAHEAD = 0.12;   // seconds of music scheduled ahead of the audio clock
const LEAD_AT = 0.72;     // above this intensity the arp becomes a wandering lead line
const EMPTY = {};

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const lerp = (a, b, f) => a + (b - a) * f;
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
const band = (x, lo, hi) => clamp((x - lo) / (hi - lo), 0, 1);   // how far x is into [lo, hi]
function num(x, d) {                                              // a finite number, else d
  x = +x;
  return x === x && x > -Infinity && x < Infinity ? x : d;
}
function pattern(s) {                                             // "2010..." -> 16 steps (0 rest, 1 hit, 2 accent)
  const a = new Uint8Array(16);
  for (let i = 0; i < 16; i++) a[i] = s.charCodeAt(i) - 48;
  return a;
}

// The five biomes. root: MIDI note; scale: semitones above the root; prog: the 4-bar chord loop as
// scale degrees (triads stacked in the scale); bpm: tempo at the slowest speed (+56 at the
// fastest). Timbre: saw (sawtooth vs triangle mix), cut and q (filter), det (detune spread, cents),
// drive (bass distortion), echo, swing, pluck (filter snap on each note, cents), hatHz, kickHz.
const BIOMES = [
  // 0 desert: Phrygian dominant on D. Warm plucks over a hand-drum pulse, a lazy swing.
  { root: 50, scale: [0, 1, 4, 5, 7, 8, 10], prog: [0, 1, 0, 6], bpm: 84,
    saw: 0.3, cut: 1700, q: 5, det: 5, drive: 0.05, echo: 0.3, swing: 0.14, pluck: 2400, hatHz: 5200, kickHz: 52,
    kick: "2000001000100000", hat: "0010011000100111", bass: "2001001010010010", arp: "1010010110100100" },
  // 1 glacier: Lydian on F. Glassy, almost pure tones, long echoes, a sparse pulse.
  { root: 53, scale: [0, 2, 4, 6, 7, 9, 11], prog: [0, 1, 4, 0], bpm: 74,
    saw: 0.04, cut: 4800, q: 1.2, det: 2, drive: 0, echo: 0.55, swing: 0.04, pluck: 1200, hatHz: 9500, kickHz: 48,
    kick: "2000000000100000", hat: "0000100000001000", bass: "2000000010000000", arp: "1001001001001010" },
  // 2 dusk: Dorian on A. A soft saw pad, a rolling bass, gentle swing.
  { root: 45, scale: [0, 2, 3, 5, 7, 9, 10], prog: [0, 3, 6, 4], bpm: 80,
    saw: 0.6, cut: 1250, q: 2, det: 6, drive: 0.1, echo: 0.38, swing: 0.08, pluck: 1500, hatHz: 6500, kickHz: 50,
    kick: "2000001000002000", hat: "0010001000100010", bass: "2000100020001000", arp: "1010101010101010" },
  // 3 volcanic: harmonic minor on C. Distorted bass, a heavy syncopated kick, dark filter.
  { root: 48, scale: [0, 2, 3, 5, 7, 8, 11], prog: [0, 5, 4, 0], bpm: 88,
    saw: 0.9, cut: 900, q: 6, det: 8, drive: 0.75, echo: 0.16, swing: 0, pluck: 3000, hatHz: 4200, kickHz: 44,
    kick: "2001002000102000", hat: "1010101010101010", bass: "2202002022020020", arp: "1000100110001001" },
  // 4 neon night: natural minor on E. Bright detuned saws, galloping bass, 16th-note arps.
  { root: 52, scale: [0, 2, 3, 5, 7, 8, 10], prog: [0, 5, 2, 6], bpm: 92,
    saw: 1, cut: 2600, q: 7, det: 14, drive: 0.2, echo: 0.42, swing: 0, pluck: 2000, hatHz: 8000, kickHz: 50,
    kick: "2000200020002000", hat: "0110011101100111", bass: "1101110111011101", arp: "2111211121112111" },
];
for (const b of BIOMES) for (const k of ["kick", "hat", "bass", "arp"]) b[k] = pattern(b[k]);

function semis(b, deg) {                 // semitones above the root for scale degree deg (>= 0)
  const n = b.scale.length, o = Math.floor(deg / n);
  return b.scale[deg - o * n] + 12 * o;
}

// Cut a parameter's future automation from t on, keeping the value it has at t.
function hold(p, t) {
  if (typeof p.cancelAndHoldAtTime === "function") p.cancelAndHoldAtTime(t);
  else p.cancelScheduledValues(t);
}
function quiet(p) {                      // ignore a promise's rejection (or a missing promise)
  if (p && typeof p.then === "function") p.then(undefined, () => {});
}
function settle(p, ms) {                 // resolve when p settles or after ms, whichever is first
  return new Promise((resolve) => {
    let id = 0, done = false;
    const end = () => { if (!done) { done = true; clearTimeout(id); resolve(); } };
    id = setTimeout(end, ms);
    Promise.resolve(p).then(end, end);
  });
}

export function createAudio() {
  let ctx = null;          // made by the first unlock(): browsers only allow sound after a gesture
  let n = null;            // the graph: nodes, voices and parameter handles
  let errors = 0, dead = false;
  let appliedMuted = null, appliedVolume = -1;

  // the latest update() input
  let state = "title", sn = 0, prox = 0, pan = 0, boosting = false, biome = 0, lastState = "";

  // music clock and memory
  let nextT = 0, step = 0, bar = 3, hb = 0, arpI = 0, leadDeg = 7, running = false;
  let appliedBiome = -1, bpmBase = BIOMES[0].bpm, swing = BIOMES[0].swing, pluck = BIOMES[0].pluck;
  let kickHz = BIOMES[0].kickHz, rng = 0x6d2b79f5;
  const chord = [0, 0, 0];

  // event state
  let chimeI = 0, boostAt = -10, boostOn = false;

  function fail(e) {
    errors++;
    if (errors === 1 && typeof console !== "undefined") console.warn("riftwing audio:", e);
    if (errors > 20) dead = true;          // something is badly wrong: stay silent
  }
  function rand() {                        // xorshift32 in [0, 1): the lead's wandering
    rng ^= rng << 13; rng ^= rng >>> 17; rng ^= rng << 5;
    return (rng >>> 0) / 4294967296;
  }

  // A handle on a continuously driven parameter: glide it towards a value, skipping repeats.
  const P = (param) => ({ p: param, v: NaN });
  function to(w, value, tc) {
    if (w.v === value || Math.abs(w.v - value) < 1e-4) return;
    w.v = value;
    w.p.setTargetAtTime(value, ctx.currentTime, tc);
  }

  // ------------------------------------------------------------------------------- the graph
  function build(AC) {
    const c = new AC();
    ctx = c;
    const rate = c.sampleRate || 44100;
    const gain = (v, out) => { const x = c.createGain(); x.gain.value = v; if (out) x.connect(out); return x; };
    const filter = (type, f, q, out) => {
      const x = c.createBiquadFilter();
      x.type = type; x.frequency.value = f; x.Q.value = q;
      if (out) x.connect(out);
      return x;
    };
    const osc = (type, f, out) => {
      const x = c.createOscillator();
      x.type = type; x.frequency.value = f;
      if (out) x.connect(out);
      x.start();
      return x;
    };
    const panner = (out) => {
      if (typeof c.createStereoPanner !== "function") return null;   // old browsers: centred
      const p = c.createStereoPanner();
      p.connect(out);
      return p;
    };

    // master: volume and mute -> a gentle limiter -> speakers. stage fades everything ("paused").
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -12; comp.knee.value = 8; comp.ratio.value = 6;
    comp.attack.value = 0.003; comp.release.value = 0.25;
    comp.connect(c.destination);
    const master = gain(0, comp);
    const stage = gain(1, master);
    const windBus = gain(1, stage);
    const sfx = gain(0.9, stage);
    const duck = gain(1, stage);           // the music drops out on a crash
    const music = gain(0, duck);           // music level (quieter on the title screen)
    const mix = gain(1, music);            // every music layer

    // one looping buffer of white noise feeds every noisy sound
    const len = Math.max(1, Math.floor(rate * 3));
    const buf = c.createBuffer(1, len, rate);
    const data = buf.getChannelData(0);
    let r = 0x9e3779b9 | 0;
    for (let i = 0; i < len; i++) {
      r ^= r << 13; r ^= r >>> 17; r ^= r << 5;
      data[i] = ((r >>> 0) / 4294967296) * 2 - 1;
    }
    const noise = c.createBufferSource();
    noise.buffer = buf; noise.loop = true;
    noise.start();

    // wind: low rumble with slow gusts, plus a brighter air rush at speed
    const windLp = filter("lowpass", 400, 0.4);
    noise.connect(windLp);
    const gusts = gain(1);
    windLp.connect(gusts);
    const windG = gain(0, windBus);
    gusts.connect(windG);
    const lfo = osc("sine", 0.11);
    const lfoDepth = gain(0.3);
    lfo.connect(lfoDepth); lfoDepth.connect(gusts.gain);
    const airBp = filter("bandpass", 1100, 0.8);
    noise.connect(airBp);
    const airG = gain(0, windBus);
    airBp.connect(airG);

    // wall whoosh: band-passed noise, panned to the rock
    const whBp = filter("bandpass", 900, 1.2);
    noise.connect(whBp);
    const whG = gain(0);
    whBp.connect(whG);
    const whPan = panner(stage);
    whG.connect(whPan || stage);

    // music echo: a dotted-eighth delay with darkening feedback
    const echoSend = gain(0.3), echoFb = gain(0.4), echoLp = filter("lowpass", 3200, 0.5);
    const delay = c.createDelay(1.5);
    delay.delayTime.value = 0.4;
    mix.connect(echoSend); echoSend.connect(delay);
    delay.connect(echoLp); echoLp.connect(echoFb); echoFb.connect(delay);
    delay.connect(music);

    // music layers
    const padBus = gain(0, mix), bassBus = gain(0, mix), arpBus = gain(0, mix);
    const kickBus = gain(0, mix), hatBus = gain(0, mix);

    // a tonal voice: sawtooth + triangle (the mix is the biome's timbre) -> lowpass -> envelope
    const tone = (out, cutMul, qMul) => {
      const env = gain(0, out);
      const f = filter("lowpass", 1200, 1, env);
      const gs = gain(0.25, f), gt = gain(0.25, f);
      const o1 = osc("sawtooth", 220, gs), o2 = osc("triangle", 220, gt);
      return {
        o1, o2, f, env, cutMul, qMul, busy: 0,
        gs: P(gs.gain), gt: P(gt.gain), cut: P(f.frequency), q: P(f.Q), d1: P(o1.detune), d2: P(o2.detune),
      };
    };
    // bass: a clean path and a distorted one (volcanic leans on it)
    const shaper = c.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) { const x = (i / 1023) * 2 - 1; curve[i] = Math.tanh(5 * x) / Math.tanh(5); }
    shaper.curve = curve; shaper.oversample = "2x";
    const bassIn = gain(1), bassDry = gain(1, bassBus), bassWet = gain(0, bassBus);
    bassIn.connect(bassDry); bassIn.connect(shaper); shaper.connect(bassWet);

    const pad1 = tone(padBus, 0.8, 0.4), pad2 = tone(padBus, 0.8, 0.4);
    const bass = tone(bassIn, 0.35, 0.7), arp = tone(arpBus, 1, 1);

    const kickEnv = gain(0, kickBus);
    const kick = { o: osc("sine", 50, kickEnv), env: kickEnv, busy: 0 };
    const hatF = filter("highpass", 7000, 0.8);
    noise.connect(hatF);
    const hatEnv = gain(0, hatBus);
    hatF.connect(hatEnv);
    const hat = { env: hatEnv, busy: 0 };

    // chimes (rings and milestones): a triangle tone with a quick bright partial on top
    const chimeBus = gain(0.75, sfx);
    const chime = () => {
      const env = gain(0, chimeBus);
      const o1 = osc("triangle", 880, env);
      const shimmer = gain(0, env);
      const o2 = osc("sine", 2640, shimmer);
      return { o1, o2, env, shimmer, busy: 0 };
    };
    const chimes = [chime(), chime(), chime()];

    // near-miss zip: band-passed noise falling in pitch, panned to the rock
    const zipBp = filter("bandpass", 3000, 6);
    noise.connect(zipBp);
    const zipEnv = gain(0);
    zipBp.connect(zipEnv);
    const zipPan = panner(sfx);
    zipEnv.connect(zipPan || sfx);
    const zip = { f: zipBp, env: zipEnv, pan: zipPan, busy: 0 };

    // boost: a rising filtered saw and a rising band of noise, then a steady jet while it lasts
    const boostEnv = gain(0, sfx);
    const boostLp = filter("lowpass", 300, 3, boostEnv);
    const boostO = osc("sawtooth", 90, boostLp);
    const boostNb = filter("bandpass", 600, 1.5);
    noise.connect(boostNb);
    const boostNg = gain(0.6, boostEnv);
    boostNb.connect(boostNg);
    const boost = { o: boostO, lp: boostLp, nb: boostNb, env: boostEnv, busy: 0 };

    // crash: a falling sine thump and a long lowpassed burst of rock noise
    const crashEnv = gain(0, sfx);
    const crashO = osc("sine", 60, crashEnv);
    const crashLp = filter("lowpass", 1500, 0.7);
    noise.connect(crashLp);
    const crashNe = gain(0, sfx);
    crashLp.connect(crashNe);
    const crash = { o: crashO, env: crashEnv, lp: crashLp, ne: crashNe, busy: 0 };

    n = {
      tones: [pad1, pad2, bass, arp], pad1, pad2, bass, arp, kick, hat, chimes, zip, boost, crash,
      voices: [pad1, pad2, bass, arp, kick, hat, chimes[0], chimes[1], chimes[2], zip, boost, crash],
      wMaster: P(master.gain), wStage: P(stage.gain), wMusic: P(music.gain), wDuck: P(duck.gain),
      wWind: P(windG.gain), wWindF: P(windLp.frequency), wAir: P(airG.gain), wAirF: P(airBp.frequency),
      wWh: P(whG.gain), wWhF: P(whBp.frequency), wWhQ: P(whBp.Q), wPan: whPan ? P(whPan.pan) : null,
      wPad: P(padBus.gain), wBass: P(bassBus.gain), wArp: P(arpBus.gain), wKick: P(kickBus.gain), wHat: P(hatBus.gain),
      wEchoSend: P(echoSend.gain), wEchoFb: P(echoFb.gain), wDelay: P(delay.delayTime),
      wBassDry: P(bassDry.gain), wBassWet: P(bassWet.gain), wHatF: P(hatF.frequency),
    };
    applyMaster();
    applyBiome(0);

    if (typeof document !== "undefined" && document && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibility);
    }
  }

  function onVisibility() {
    try {
      if (!ctx || dead) return;
      if (document.hidden) { if (ctx.state === "running") quiet(ctx.suspend()); }
      else if (ctx.state === "suspended") quiet(ctx.resume());
    } catch (e) { fail(e); }
  }

  function applyMaster() {
    appliedMuted = a.muted;
    appliedVolume = a.volume;
    if (n) to(n.wMaster, a.muted ? 0 : a.volume * a.volume, 0.04);
  }

  // The timbre of a (possibly fractional) biome: interpolate the two neighbouring presets. The
  // canyon cycles, so 4..5 crossfades neon night back into the desert.
  function applyBiome(x) {
    appliedBiome = x;
    const fl = Math.floor(x), f = x - fl, i = fl % 5;
    const A = BIOMES[i], B = BIOMES[(i + 1) % 5];
    const saw = lerp(A.saw, B.saw, f), cut = lerp(A.cut, B.cut, f), q = lerp(A.q, B.q, f), det = lerp(A.det, B.det, f);
    for (let k = 0; k < n.tones.length; k++) {
      const v = n.tones[k];
      to(v.gs, 0.45 * saw, 0.3);
      to(v.gt, 0.45 * (1 - saw) + 0.1, 0.3);
      to(v.cut, cut * v.cutMul, 0.3);
      to(v.q, Math.max(0.3, q * v.qMul), 0.3);
      to(v.d1, det, 0.5);
      to(v.d2, -det, 0.5);
    }
    const drive = lerp(A.drive, B.drive, f), echo = lerp(A.echo, B.echo, f);
    to(n.wBassWet, 0.55 * drive, 0.3);
    to(n.wBassDry, 1 - 0.6 * drive, 0.3);
    to(n.wEchoSend, echo, 0.4);
    to(n.wEchoFb, 0.25 + 0.5 * echo, 0.4);
    to(n.wHatF, lerp(A.hatHz, B.hatHz, f), 0.3);
    bpmBase = lerp(A.bpm, B.bpm, f);
    swing = lerp(A.swing, B.swing, f);
    pluck = lerp(A.pluck, B.pluck, f);
    kickHz = lerp(A.kickHz, B.kickHz, f);
  }

  // ------------------------------------------------------------------------- music sequencer
  function schedule(now, inten) {
    const sd = 15 / (bpmBase + 56 * inten);          // one 16th note at this tempo
    if (nextT < now - 0.25) nextT = now + 0.02;      // a long stall: skip ahead, don't burst
    let k = 0;
    while (nextT < now + LOOKAHEAD && k++ < 8) {
      if (step === 0) startBar(sd);
      const t = Math.max(now, nextT + (step & 1 ? swing * sd : 0));
      playStep(t, inten);
      nextT += sd;
      step = (step + 1) & 15;
    }
  }

  function startBar(sd) {
    hb = Math.round(biome) % 5;                      // the harmony follows the nearer biome
    bar = (bar + 1) & 3;
    const b = BIOMES[hb], deg = b.prog[bar];
    for (let i = 0; i < 3; i++) chord[i] = b.root + semis(b, deg + 2 * i);
    to(n.wDelay, clamp(sd * 3, 0.12, 0.9), 0.5);     // a dotted-eighth echo at this tempo
  }

  function playStep(t, inten) {
    const b = BIOMES[hb];
    let x;
    if ((x = b.kick[step]) && inten > 0.38) kickAt(t, x === 2 ? 1 : 0.7);
    if ((x = b.hat[step]) && inten > 0.52) hatAt(t, x === 2 ? 1 : 0.55);
    if ((x = b.bass[step]) && inten > 0.12) {
      toneAt(n.bass, chord[0] - 12, t, x === 2 ? 0.9 : 0.65, 0.004, 0.09 + 0.12 * (1 - inten), pluck * 0.5);
    }
    if (step === 0 || (step === 8 && inten > 0.6)) {
      toneAt(n.pad1, chord[1] + 12, t, 0.3, 0.18, 0.7, 0);
      toneAt(n.pad2, chord[2] + 12, t, 0.26, 0.2, 0.7, 0);
    }
    if ((x = b.arp[step]) && inten > 0.28) {
      let m;
      if (inten > LEAD_AT) m = leadNote(b);
      else { m = chord[arpI % 3] + 24 + (arpI % 6 >= 3 ? 12 : 0); arpI++; }
      toneAt(n.arp, m, t, x === 2 ? 0.5 : 0.36, 0.003, 0.06 + 0.08 * (1 - inten), pluck);
    }
  }

  function leadNote(b) {                             // a melody that wanders the scale
    const r = rand();
    leadDeg += r < 0.35 ? 1 : r < 0.6 ? -1 : r < 0.75 ? 2 : r < 0.9 ? -2 : 0;
    leadDeg = clamp(leadDeg, 2, 13);
    return b.root + 24 + semis(b, leadDeg);
  }

  function toneAt(v, m, t, vel, att, dec, pl) {
    const f = mtof(m);
    v.o1.frequency.setValueAtTime(f, t);
    v.o2.frequency.setValueAtTime(f, t);
    const g = v.env.gain;
    hold(g, t);
    g.setTargetAtTime(vel, t, att);
    g.setTargetAtTime(0, t + att * 3, dec);
    if (pl) {                                        // a quick filter snap: the pluck
      const d = v.f.detune;
      hold(d, t);
      d.setValueAtTime(pl, t);
      d.setTargetAtTime(0, t, dec * 0.6);
    }
    v.busy = t + att * 3 + dec * 6;
  }

  function kickAt(t, vel) {
    const v = n.kick, f = v.o.frequency, g = v.env.gain;
    hold(f, t);
    f.setValueAtTime(kickHz * 3.2, t);
    f.exponentialRampToValueAtTime(kickHz, t + 0.08);
    hold(g, t);
    g.setTargetAtTime(0.9 * vel, t, 0.002);
    g.setTargetAtTime(0, t + 0.012, 0.09);
    v.busy = t + 0.6;
  }

  function hatAt(t, vel) {
    const g = n.hat.env.gain;
    hold(g, t);
    g.setTargetAtTime(0.32 * vel, t, 0.001);
    g.setTargetAtTime(0, t + 0.004, 0.018 + 0.01 * vel);
    n.hat.busy = t + 0.15;
  }

  function strike(v, m, t, vel, decay) {             // one chime
    const f = mtof(m);
    hold(v.o1.frequency, t);
    v.o1.frequency.setValueAtTime(f, t);
    hold(v.o2.frequency, t);
    v.o2.frequency.setValueAtTime(f * 3, t);
    const g = v.env.gain;
    hold(g, t);
    g.setTargetAtTime(vel, t, 0.002);
    g.setTargetAtTime(0, t + 0.01, decay / 3);
    const s = v.shimmer.gain;
    hold(s, t);
    s.setTargetAtTime(0.35, t, 0.001);
    s.setTargetAtTime(0, t + 0.005, 0.06);
    v.busy = t + 0.01 + decay * 2;
  }
  function nextChime() {
    const v = n.chimes[chimeI];
    chimeI = (chimeI + 1) % n.chimes.length;
    return v;
  }

  function boostSustain(on, t) {                     // the steady jet while boosting
    const g = n.boost.env.gain;
    hold(g, t);
    g.setTargetAtTime(on ? 0.07 : 0, t, on ? 0.2 : 0.15);
    boostOn = on;
    n.boost.busy = on ? Infinity : t + 0.8;
  }

  // ------------------------------------------------------------------------------ the object
  const a = {
    muted: false,
    volume: 0.8,

    async unlock() {
      try {
        if (dead) return;
        if (!ctx) {
          const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
          if (typeof AC !== "function") return;      // no WebAudio: stay silent
          build(AC);
        }
        const hidden = typeof document !== "undefined" && document && document.hidden;
        if (ctx && ctx.state !== "running" && !hidden && typeof ctx.resume === "function") {
          await settle(ctx.resume(), 400);
        }
      } catch (e) { fail(e); }
    },

    update(s) {
      if (!n || dead) return;
      try {
        s = s || EMPTY;
        state = typeof s.state === "string" ? s.state : "play";
        sn = clamp(num(s.speedNorm, 0), 0, 1);
        prox = clamp(num(s.proximity, 0), 0, 1);
        pan = clamp(num(s.pan, 0), -1, 1);
        boosting = !!s.boosting;
        biome = num(s.biome, 0) % 5;                  // [0, 5): 4..5 is neon night turning back into desert
        if (biome < 0) biome += 5;
        if (a.muted !== appliedMuted || a.volume !== appliedVolume) applyMaster();

        const now = ctx.currentTime;
        const play = state === "play", title = state === "title";
        const paused = state === "paused", crashed = state === "crash";
        if (state !== lastState) {
          if (play && lastState !== "paused") { step = 0; bar = 3; arpI = 0; leadDeg = 7; nextT = now + 0.05; }
          lastState = state;
        }

        // everything fades down while paused
        to(n.wStage, paused ? 0 : 1, paused ? 0.12 : 0.06);

        // wind and air rush rise with speed; a steady breeze on the title screen
        const ws = title ? 0.18 : sn;
        const windOn = crashed ? 0.25 : 1;
        to(n.wWind, (0.06 + 0.2 * ws) * windOn, 0.3);
        to(n.wWindF, 300 + 2200 * ws * ws, 0.4);
        to(n.wAir, (play ? 0.2 * ws * ws : 0.03) * windOn, 0.25);
        to(n.wAirF, 800 + 2600 * ws, 0.4);

        // the wall whoosh swells with proximity, on the rock's side
        const near = play ? prox : 0;
        to(n.wWh, 0.6 * near * near, 0.04);
        to(n.wWhF, 600 + 2400 * near + 900 * sn, 0.05);
        to(n.wWhQ, 0.8 + 3 * near, 0.08);
        if (n.wPan) to(n.wPan, pan, 0.05);

        // music: quiet under the title, layers join as speed rises, out on a crash
        const inten = title ? 0.22 : sn;
        to(n.wMusic, title ? 0.3 : 0.5, 0.6);
        to(n.wDuck, crashed ? 0 : 1, crashed ? 0.3 : 0.5);
        to(n.wPad, 0.5 + 0.2 * inten, 0.5);
        to(n.wBass, 0.75 * band(inten, 0.12, 0.3), 0.4);
        to(n.wArp, 0.5 * band(inten, 0.28, 0.45), 0.4);
        to(n.wKick, 0.85 * band(inten, 0.38, 0.52), 0.3);
        to(n.wHat, 0.5 * band(inten, 0.52, 0.68), 0.3);
        const bq = Math.round(biome * 50) / 50;       // crossfade the timbre in small steps
        if (bq !== appliedBiome) applyBiome(bq);

        // the boost jet holds while boosting (after boost()'s swell) and stops with it
        const wantJet = boosting && play;
        if (boostOn && !wantJet && now > boostAt + 0.05) boostSustain(false, now);
        else if (!boostOn && wantJet && now > boostAt + 0.9) boostSustain(true, now);

        if (!paused && !crashed) {
          if (!running) { nextT = now + 0.05; running = true; }
          schedule(now, inten);
        } else running = false;
      } catch (e) { fail(e); }
    },

    ring(combo) {
      if (!n || dead) return;
      try {
        const k = Math.max(1, Math.floor(num(combo, 1)));
        const b = BIOMES[hb];
        const span = 2 * b.scale.length + 1;          // two octaves and the top note, then again
        strike(nextChime(), b.root + 24 + semis(b, (k - 1) % span), ctx.currentTime + 0.004,
          0.42 + Math.min(0.25, 0.015 * k), 0.55 + Math.min(0.5, 0.03 * k));
      } catch (e) { fail(e); }
    },

    nearMiss(level) {
      if (!n || dead) return;
      try {
        const L = clamp(Math.round(num(level, 1)), 1, 3);
        const t = ctx.currentTime + 0.003, v = n.zip, d = 0.24 - 0.04 * L;
        const f = v.f.frequency;
        hold(f, t);
        f.setValueAtTime(2600 + 1900 * L, t);
        f.exponentialRampToValueAtTime(700 + 300 * L, t + d);
        hold(v.f.Q, t);
        v.f.Q.setValueAtTime(2 + 3 * L, t);
        if (v.pan) { hold(v.pan.pan, t); v.pan.pan.setValueAtTime(pan, t); }
        const g = v.env.gain;
        hold(g, t);
        g.setTargetAtTime(0.16 + 0.1 * L, t, 0.008);
        g.setTargetAtTime(0, t + d * 0.45, d * 0.22);
        v.busy = t + d * 2;
      } catch (e) { fail(e); }
    },

    boost() {
      if (!n || dead) return;
      try {
        const t = ctx.currentTime + 0.005, v = n.boost;
        hold(v.o.frequency, t);
        v.o.frequency.setValueAtTime(80, t);
        v.o.frequency.exponentialRampToValueAtTime(240, t + 0.9);
        hold(v.lp.frequency, t);
        v.lp.frequency.setValueAtTime(220, t);
        v.lp.frequency.exponentialRampToValueAtTime(4200, t + 0.85);
        hold(v.nb.frequency, t);
        v.nb.frequency.setValueAtTime(400, t);
        v.nb.frequency.exponentialRampToValueAtTime(3000, t + 0.9);
        const g = v.env.gain;
        hold(g, t);
        g.setTargetAtTime(0.32, t, 0.22);
        g.setTargetAtTime(0.07, t + 0.9, 0.25);       // settles into the jet; update() ends it
        boostAt = t;
        boostOn = true;
        v.busy = Infinity;
      } catch (e) { fail(e); }
    },

    crash() {
      if (!n || dead) return;
      try {
        const t = ctx.currentTime + 0.003, v = n.crash;
        hold(v.o.frequency, t);
        v.o.frequency.setValueAtTime(120, t);
        v.o.frequency.exponentialRampToValueAtTime(30, t + 0.55);
        hold(v.env.gain, t);
        v.env.gain.setTargetAtTime(1, t, 0.002);
        v.env.gain.setTargetAtTime(0, t + 0.03, 0.32);
        hold(v.lp.frequency, t);
        v.lp.frequency.setValueAtTime(3000, t);
        v.lp.frequency.exponentialRampToValueAtTime(160, t + 1.5);
        hold(v.ne.gain, t);
        v.ne.gain.setTargetAtTime(0.85, t, 0.002);
        v.ne.gain.setTargetAtTime(0, t + 0.04, 0.55);
        v.busy = t + 3.2;
        to(n.wDuck, 0, 0.25);                         // the music drops out under the impact
        if (boostOn) boostSustain(false, t);
      } catch (e) { fail(e); }
    },

    milestone(km) {
      if (!n || dead) return;
      try {
        const b = BIOMES[hb], t = ctx.currentTime + 0.004, base = b.root + 24;
        const big = Math.floor(num(km, 1)) % 5 === 0; // every 5 km the sting reaches higher
        strike(nextChime(), base + semis(b, 4), t, 0.5, 0.7);
        strike(nextChime(), base + semis(b, big ? 9 : 7), t + 0.13, 0.55, 1.3);
      } catch (e) { fail(e); }
    },

    setMuted(m) {
      a.muted = !!m;
      try { if (n && !dead) applyMaster(); } catch (e) { fail(e); }
    },

    setVolume(v) {
      a.volume = Math.max(0, Math.min(1, Number(v) || 0));
      try { if (n && !dead) applyMaster(); } catch (e) { fail(e); }
    },

    // Diagnostics, not part of the contract: voices sounding now (never more than VOICE_CAP).
    get activeVoices() {
      if (!n || dead) return 0;
      try {
        const now = ctx.currentTime;
        let k = 0;
        for (let i = 0; i < n.voices.length; i++) if (n.voices[i].busy > now) k++;
        return k;
      } catch (e) { return 0; }
    },
  };
  return a;
}
