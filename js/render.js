// The WebGL 2 renderer. Each frame: ray-march the canyon at a reduced resolution (adapted to
// hold the frame rate) into a colour + glow + depth target; draw dust streaks and contrails
// into it, depth-tested against the rock; blur the glowing parts for bloom; composite with
// speed blur, vignette and grain at full resolution.

import {
  QUALITY, marchFS, probeFS, FULLSCREEN_VS, BLOOM_DOWN_FS, BLUR_FS, COMPOSITE_FS,
  PARTICLE_VS, PARTICLE_FS, RIBBON_VS, RIBBON_FS,
} from "./shaders.js";
import { PATH_N, OBS_N, CELL } from "./world.js";
import { BIOMES } from "./biomes.js";
import { noiseVolume, NOISE_N, hash32 } from "./noise.js";

const NEAR = 0.1, FAR_Z = 3000;
const DEPTH_A = (FAR_Z + NEAR) / (FAR_Z - NEAR), DEPTH_B = (-2 * FAR_Z * NEAR) / (FAR_Z - NEAR);
const PARTICLES = 900;
export const RIBBON_MAX = 256;  // vertices per ribbon

export function createRenderer(canvas, { quality = "auto", onQuality } = {}) {
  const gl = canvas.getContext("webgl2", {
    antialias: false, alpha: false, depth: false, stencil: false,
    powerPreference: "high-performance", preserveDrawingBuffer: false,
  });
  if (!gl) return null;
  const canFloatTarget = !!gl.getExtension("EXT_color_buffer_float");

  // ---------------------------------------------------------------- programs
  // The canyon shader takes seconds to compile on some GPUs. With KHR_parallel_shader_compile the
  // driver compiles on its own threads: start a build, keep drawing, and use the program once it
  // reports done. That keeps the page alive while it loads and quality changes free of freezes.
  const par = gl.getExtension("KHR_parallel_shader_compile");
  function start(vs, fs) {
    const p = gl.createProgram();
    const v = gl.createShader(gl.VERTEX_SHADER), f = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(v, vs);
    gl.compileShader(v);
    gl.shaderSource(f, fs);
    gl.compileShader(f);
    gl.attachShader(p, v);
    gl.attachShader(p, f);
    gl.linkProgram(p);
    return { p, v, f, ok: false };
  }
  const isReady = (job) => job.ok || !par || gl.getProgramParameter(job.p, par.COMPLETION_STATUS_KHR);
  function finish(job) {                       // blocks if the build isn't done yet
    if (job.ok) return job.p;
    const { p, v, f } = job;
    for (const s of [v, f]) {
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`shader compile failed: ${gl.getShaderInfoLog(s)}`);
    }
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`link failed: ${gl.getProgramInfoLog(p)}`);
    const locs = new Map();
    p.u = (name) => {
      if (!locs.has(name)) locs.set(name, gl.getUniformLocation(p, name));
      return locs.get(name);
    };
    job.ok = true;
    return p;
  }
  const program = (vs, fs) => finish(start(vs, fs));
  const marchJobs = {};
  const marchJob = (name) => (marchJobs[name] ||= start(FULLSCREEN_VS, marchFS(QUALITY[name])));
  const marchProg = (name) => finish(marchJob(name));
  marchJob(quality === "auto" || !QUALITY[quality] ? "medium" : quality);   // the slow one first
  const progDown = program(FULLSCREEN_VS, BLOOM_DOWN_FS);
  const progBlur = program(FULLSCREEN_VS, BLUR_FS);
  const progComp = program(FULLSCREEN_VS, COMPOSITE_FS);
  const progPart = program(PARTICLE_VS, PARTICLE_FS);
  const progRib = program(RIBBON_VS, RIBBON_FS);
  let progProbe = null;

  // ---------------------------------------------------------------- textures
  function dataTexture(w, h) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    return t;
  }
  const pathTex = dataTexture(PATH_N, 3), obsTex = dataTexture(OBS_N, 2);
  const pathData = new Float32Array(PATH_N * 12), obsData = new Float32Array(OBS_N * 8);

  const noiseTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_3D, noiseTex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, NOISE_N, NOISE_N, NOISE_N, 0, gl.RED, gl.UNSIGNED_BYTE, noiseVolume());
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
    [gl.TEXTURE_WRAP_S, gl.REPEAT], [gl.TEXTURE_WRAP_T, gl.REPEAT], [gl.TEXTURE_WRAP_R, gl.REPEAT]]) gl.texParameteri(gl.TEXTURE_3D, k, v);
  // The field reads level 0 only (the texture's own LINEAR filter, matching sampleVolume); shading
  // reads the mip chain through this sampler on another unit.
  gl.generateMipmap(gl.TEXTURE_3D);
  const mipSampler = gl.createSampler();
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
    [gl.TEXTURE_WRAP_S, gl.REPEAT], [gl.TEXTURE_WRAP_T, gl.REPEAT], [gl.TEXTURE_WRAP_R, gl.REPEAT]]) gl.samplerParameteri(mipSampler, k, v);

  function colorTarget(w, h, depth) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    let rb = null;
    if (depth) {
      rb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fb, rb, w, h };
  }
  function freeTarget(t) {
    if (!t) return;
    gl.deleteTexture(t.tex);
    gl.deleteFramebuffer(t.fb);
    if (t.rb) gl.deleteRenderbuffer(t.rb);
  }

  // ---------------------------------------------------------------- geometry
  const emptyVao = gl.createVertexArray();
  const partVao = gl.createVertexArray();
  gl.bindVertexArray(partVao);
  const seeds = new Float32Array(PARTICLES * 8);
  for (let i = 0; i < PARTICLES; i++) {
    const a = hash32(i * 3 + 1) / 4294967296, b = hash32(i * 3 + 2) / 4294967296, c = hash32(i * 3 + 3) / 4294967296;
    seeds.set([a, b, c, 0, a, b, c, 1], i * 8);
  }
  const partBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, partBuf);
  gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);

  const ribVao = gl.createVertexArray();
  gl.bindVertexArray(ribVao);
  const ribBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, ribBuf);
  gl.bufferData(gl.ARRAY_BUFFER, RIBBON_MAX * 4 * 4, gl.DYNAMIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);

  // ---------------------------------------------------------------- palette (static)
  const flat = (key) => new Float32Array(BIOMES.flatMap((b) => b[key]));
  const LIQ = [
    { refl: 1, emis: 0, crust: 0 },      // water
    { refl: 0.15, emis: 1, crust: 1 },   // lava
    { refl: 0.7, emis: 0.45, crust: 0 }, // glowing
  ];
  const pal = {
    rockA: flat("rockA"), rockB: flat("rockB"), top: flat("top"), glow: flat("glow"), liquid: flat("liquid"),
    bioA: new Float32Array(BIOMES.flatMap((b) => [b.glowAmt, b.wet, LIQ[b.liquidKind].refl, LIQ[b.liquidKind].emis])),
    bioB: new Float32Array(BIOMES.flatMap((b) => [LIQ[b.liquidKind].crust, Math.min(1, 0.3 + b.strata), 0, 0])),
  };

  // ---------------------------------------------------------------- state
  let qName = quality === "auto" || !QUALITY[quality] ? "medium" : quality, auto = quality === "auto";
  let pendingQ = null;      // a preset chosen while its shader was still building
  let scale = QUALITY[qName].maxScale * 0.85;
  let scene = null, bloomA = null, bloomB = null;
  let outW = 0, outH = 0;
  let tables = { world: null, z0: NaN, k0: NaN, maxY: 0 };
  const perf = { ema: 16.7, acc: 0, good: 0, fps: 60, cool: 4000, frozen: false };

  // Resolves once the first preset can draw; then the others build in the background, so the
  // automatic quality can move between them without a pause.
  const ready = new Promise((resolve, reject) => {
    const poll = () => {
      try {
        if (!isReady(marchJob(qName))) { setTimeout(poll, 25); return; }
        marchProg(qName);
        resolve();
        if (par) setTimeout(() => { for (const q of Object.keys(QUALITY)) marchJob(q); }, 400);
      } catch (err) { reject(err); }
    };
    setTimeout(poll, 0);
  });

  function sizeTargets() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    outW = w; outH = h;
    // the march's own resolution: scaled down, and never more than ~2.2 megapixels
    const s = Math.min(scale, Math.sqrt(2.2e6 / (w * h)));
    const sw = Math.max(64, Math.round(w * s)), sh = Math.max(36, Math.round(h * s));
    if (!scene || scene.w !== sw || scene.h !== sh) {
      freeTarget(scene); freeTarget(bloomA); freeTarget(bloomB);
      scene = colorTarget(sw, sh, true);
      const bw = Math.max(16, Math.round(sw / 4)), bh = Math.max(9, Math.round(sh / 4));
      bloomA = colorTarget(bw, bh, false);
      bloomB = colorTarget(bw, bh, false);
    }
  }

  function updateTables(world, camZ) {
    const fresh = tables.world !== world;
    if (fresh || camZ > tables.z0 + 900 || camZ < tables.z0 + 120) {
      tables.world = world;
      tables.z0 = Math.floor(camZ) - 256;
      tables.maxY = world.fillPath(tables.z0, pathData);
      gl.bindTexture(gl.TEXTURE_2D, pathTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PATH_N, 3, gl.RGBA, gl.FLOAT, pathData);
      const k0 = Math.floor(tables.z0 / CELL);
      if (fresh || k0 !== tables.k0) {
        tables.k0 = k0;
        world.fillObstacles(k0, obsData);
        gl.bindTexture(gl.TEXTURE_2D, obsTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, OBS_N, 2, gl.RGBA, gl.FLOAT, obsData);
      }
    }
  }

  function bindWorld(p) {
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, pathTex); gl.uniform1i(p.u("uPath"), 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, obsTex); gl.uniform1i(p.u("uObs"), 1);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_3D, noiseTex); gl.uniform1i(p.u("uNoise"), 2);
    gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_3D, noiseTex); gl.bindSampler(4, mipSampler);
    gl.uniform1i(p.u("uNoiseS"), 4);
    gl.uniform1f(p.u("uPathZ0"), tables.z0);
    gl.uniform1i(p.u("uObsK0"), tables.k0);
  }

  function cameraUniforms(p, cam) {
    gl.uniform3fv(p.u("uCamPos"), cam.pos);
    gl.uniform3fv(p.u("uCamR"), cam.r);
    gl.uniform3fv(p.u("uCamU"), cam.u);
    gl.uniform3fv(p.u("uCamF"), cam.f);
    gl.uniform2f(p.u("uTan"), cam.tanX, cam.tanY);
    gl.uniform2f(p.u("uDepthAB"), DEPTH_A, DEPTH_B);
  }

  function blit(prog, target) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
    gl.viewport(0, 0, target ? target.w : outW, target ? target.h : outH);
    gl.bindVertexArray(emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // Frame times can't show spare capacity on a display capped at 60 Hz, so keep probing: while
  // frames arrive on time, step the resolution up now and then; when they slip, step down and
  // wait a while before probing again.
  function adapt(dtMs) {
    if (perf.frozen || !(dtMs > 0) || dtMs > 120) return;
    perf.ema += (dtMs - perf.ema) * 0.08;
    perf.fps = 1000 / perf.ema;
    perf.acc += dtMs;
    perf.cool -= dtMs;
    if (perf.acc < 500) return;
    perf.acc = 0;
    const max = QUALITY[qName].maxScale;
    if (perf.ema > 19.5) {
      perf.good = 0;
      perf.cool = 12000;
      if (scale > 0.42) scale = Math.max(0.4, scale * 0.88);
      else if (auto && qName !== "low") autoSwitch(qName === "high" ? "medium" : "low", true);
    } else if (perf.ema < 17.6 && perf.cool <= 0) {
      if (scale < max) {
        scale = Math.min(max, scale * 1.05);
        perf.cool = 2500;
      } else if (auto && qName !== "high" && ++perf.good >= 6) autoSwitch(qName === "low" ? "medium" : "high", false);
    }
  }

  // Move to another preset once its shader is built. Without parallel compiling a build blocks,
  // so then only step down (once, when the GPU can't keep up even at low resolution).
  function autoSwitch(name, down) {
    if (!par && !down) return;
    if (isReady(marchJob(name))) apply(name);
  }

  function setQuality(name, keepAuto = false) {
    if (name === "auto") { auto = true; onQuality?.(qName, auto); return; }
    if (!QUALITY[name]) return;
    if (!keepAuto) auto = false;
    if (!isReady(marchJob(name))) { pendingQ = name; return; }   // render() switches when it's built
    pendingQ = null;
    apply(name);
  }

  function apply(name) {
    const prev = qName;
    marchProg(name);
    qName = name;
    const max = QUALITY[name].maxScale;
    scale = prev === name ? scale : Math.min(max, name === "low" ? max : max * 0.7);
    perf.good = 0;
    perf.cool = 3000;
    onQuality?.(name, auto);
  }

  // ---------------------------------------------------------------- frame
  /**
   * fr: { world, cam: {pos, r, u, f, tanX, tanY}, time, dtMs, light, suit: {pos, m (9, columns
   * right/up/forward), on, col, glow}, rings: [{x,y,z,R,nx,ny,nz,got}], ringCol,
   * dust: {vel, streak, color, alpha}, ribbons: [{data, count, color}], fx: {speed, boost, danger, flash, dim} }
   */
  function render(fr) {
    if (pendingQ && isReady(marchJob(pendingQ))) { const q = pendingQ; pendingQ = null; apply(q); }
    adapt(fr.dtMs);
    sizeTargets();
    updateTables(fr.world, fr.cam.pos[2]);
    const L = fr.light;

    // 1. the canyon
    const p = marchProg(qName);
    gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, scene.fb);
    gl.viewport(0, 0, scene.w, scene.h);
    gl.disable(gl.BLEND);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.ALWAYS);
    gl.depthMask(true);
    bindWorld(p);
    cameraUniforms(p, fr.cam);
    gl.uniform2f(p.u("uRes"), scene.w, scene.h);
    gl.uniform1f(p.u("uPix"), 2 * fr.cam.tanY / scene.h);
    gl.uniform1i(p.u("uZero"), 0);
    gl.uniform1f(p.u("uTime"), fr.time);
    gl.uniform1f(p.u("uMaxY"), tables.maxY);
    gl.uniform3fv(p.u("uSunDir"), L.sunDir);
    gl.uniform3fv(p.u("uSunCol"), L.sunCol);
    gl.uniform3fv(p.u("uSkyTop"), L.skyTop);
    gl.uniform3fv(p.u("uSkyHor"), L.skyHor);
    gl.uniform3fv(p.u("uFogCol"), L.fog);
    gl.uniform1f(p.u("uFogDen"), L.fogDen);
    gl.uniform1f(p.u("uNight"), L.night);
    gl.uniform1f(p.u("uExposure"), L.exposure);
    gl.uniform1f(p.u("uCloud"), L.cloud ?? 1);
    gl.uniform3fv(p.u("uRockA"), pal.rockA);
    gl.uniform3fv(p.u("uRockB"), pal.rockB);
    gl.uniform3fv(p.u("uTop"), pal.top);
    gl.uniform3fv(p.u("uGlow"), pal.glow);
    gl.uniform3fv(p.u("uLiquid"), pal.liquid);
    gl.uniform4fv(p.u("uBioA"), pal.bioA);
    gl.uniform4fv(p.u("uBioB"), pal.bioB);
    const s = fr.suit;
    gl.uniform3fv(p.u("uSuitP"), s.pos);
    gl.uniformMatrix3fv(p.u("uSuitM"), false, s.m);
    gl.uniform1f(p.u("uSuitOn"), s.on ? 1 : 0);
    gl.uniform3fv(p.u("uSuitCol"), s.col);
    gl.uniform3fv(p.u("uSuitGlow"), s.glow);
    const ring = new Float32Array(24), ringN = new Float32Array(24);
    fr.rings.slice(0, 6).forEach((r, i) => {
      ring.set([r.x, r.y, r.z, r.R], i * 4);
      ringN.set([r.nx, r.ny, r.nz, r.got], i * 4);
    });
    gl.uniform4fv(p.u("uRing"), ring);
    gl.uniform4fv(p.u("uRingN"), ringN);
    gl.uniform3fv(p.u("uRingCol"), fr.ringCol);
    gl.bindVertexArray(emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2. dust streaks and contrails, behind the rock where the rock is nearer
    gl.depthFunc(gl.LESS);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
    if (fr.dust && fr.dust.alpha > 0.001) {
      gl.useProgram(progPart);
      cameraUniforms(progPart, fr.cam);
      gl.uniform3f(progPart.u("uBox"), 70, 44, 120);
      gl.uniform3fv(progPart.u("uVel"), fr.dust.vel);
      gl.uniform1f(progPart.u("uStreak"), fr.dust.streak);
      gl.uniform3fv(progPart.u("uColor"), fr.dust.color);
      gl.uniform1f(progPart.u("uAlpha"), fr.dust.alpha);
      gl.bindVertexArray(partVao);
      gl.drawArrays(gl.LINES, 0, PARTICLES * 2);
    }
    if (fr.ribbons?.length) {
      gl.useProgram(progRib);
      cameraUniforms(progRib, fr.cam);
      gl.bindVertexArray(ribVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, ribBuf);
      for (const r of fr.ribbons) {
        if (r.count < 4) continue;
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, r.data, 0, r.count * 4);
        gl.uniform3fv(progRib.u("uColor"), r.color);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, r.count);
      }
    }
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(true);

    // 3. bloom
    gl.useProgram(progDown);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    gl.uniform1i(progDown.u("uSrc"), 0);
    gl.uniform2f(progDown.u("uTexel"), 1 / scene.w, 1 / scene.h);
    blit(progDown, bloomA);
    gl.useProgram(progBlur);
    gl.uniform1i(progBlur.u("uSrc"), 0);
    for (let i = 0; i < 2; i++) {
      gl.bindTexture(gl.TEXTURE_2D, bloomA.tex);
      gl.uniform2f(progBlur.u("uDir"), (1 + i) / bloomA.w, 0);
      blit(progBlur, bloomB);
      gl.bindTexture(gl.TEXTURE_2D, bloomB.tex);
      gl.uniform2f(progBlur.u("uDir"), 0, (1 + i) / bloomA.h);
      blit(progBlur, bloomA);
    }

    // 4. composite
    gl.useProgram(progComp);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scene.tex);
    gl.uniform1i(progComp.u("uScene"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, bloomA.tex);
    gl.uniform1i(progComp.u("uBloom"), 1);
    const fx = fr.fx;
    gl.uniform1f(progComp.u("uSpeed"), fx.speed);
    gl.uniform1f(progComp.u("uBoost"), fx.boost);
    gl.uniform1f(progComp.u("uDanger"), fx.danger);
    gl.uniform1f(progComp.u("uFlash"), fx.flash);
    gl.uniform1f(progComp.u("uDim"), fx.dim);
    gl.uniform1f(progComp.u("uTime"), fr.time);
    gl.uniform2f(progComp.u("uTexel"), 1 / scene.w, 1 / scene.h);
    gl.uniform1f(progComp.u("uSharp"), Math.min(0.6, Math.max(0, (1 - scene.w / outW) * 1.2)));
    blit(progComp, null);
  }

  /** The shader's mapRock() at the given points (xyz triples), as [distance, material] pairs. */
  function probe(world, points, camZ) {
    if (!canFloatTarget) throw new Error("EXT_color_buffer_float is not available");
    progProbe ||= program(FULLSCREEN_VS, probeFS());
    updateTables(world, camZ);
    const n = points.length / 3, w = Math.min(n, 256), h = Math.ceil(n / w);
    const src = new Float32Array(w * h * 4);
    for (let i = 0; i < n; i++) src.set([points[i * 3], points[i * 3 + 1], points[i * 3 + 2], 1], i * 4);
    const inTex = dataTexture(w, h);
    gl.bindTexture(gl.TEXTURE_2D, inTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.FLOAT, src);
    const outTex = dataTexture(w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTex, 0);
    gl.useProgram(progProbe);
    bindWorld(progProbe);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, inTex);
    gl.uniform1i(progProbe.u("uProbe"), 3);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const out = new Float32Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(inTex);
    gl.deleteTexture(outTex);
    const res = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { res[i * 2] = out[i * 4]; res[i * 2 + 1] = out[i * 4 + 1]; }
    return res;
  }

  /** GPU milliseconds per frame for this frame at a fixed quality and scale (blocks; debug only). */
  function bench(fr, name, s, n = 20) {
    const keep = { qName, scale, auto };
    perf.frozen = true;
    marchProg(name);
    qName = name; scale = s; auto = false;
    const px = new Uint8Array(4);
    render({ ...fr, dtMs: 0 });
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const t0 = performance.now();
    for (let i = 0; i < n; i++) render({ ...fr, dtMs: 0 });
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const ms = (performance.now() - t0) / n;
    const size = scene ? [scene.w, scene.h] : [0, 0];
    ({ qName, scale, auto } = keep);
    perf.frozen = false;
    return { quality: name, scale: s, size, ms };
  }

  return {
    gl,
    ready,
    render,
    probe,
    bench,
    setQuality,
    get quality() { return (auto ? `auto (${qName})` : qName) + (pendingQ ? `, loading ${pendingQ}` : ""); },
    get scale() { return scale; },
    get fps() { return perf.fps; },
    get size() { return scene ? [scene.w, scene.h] : [0, 0]; },
  };
}
