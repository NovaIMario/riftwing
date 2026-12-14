// GLSL for Riftwing. The canyon shader's mapRock() is world.js's sdf() step for step; its
// constants (octaves, rotations, margins) are generated from world.js so they can't drift.

import {
  PATH_N, OBS_N, CELL, OBS_MARGIN, WATER_H, STRATA_H, STRATA_A, DISP_MAX, OCTAVES, ROT,
} from "./world.js";

export const QUALITY = {
  low: { steps: 100, shadow: 0, ao: 0, refl: 0, far: 950, maxScale: 0.55 },
  medium: { steps: 130, shadow: 14, ao: 3, refl: 0, far: 1300, maxScale: 0.8 },
  high: { steps: 170, shadow: 22, ao: 4, refl: 16, far: 1700, maxScale: 1.0 },
};

const f = (x) => {
  const s = Number(x).toPrecision(9);
  return /[.e]/.test(s) ? s : s + ".0";
};

/** GLSL for the rock roughness, one texture lookup per octave (row-major ROT -> column-major mat3). */
function displaceGLSL() {
  const lines = OCTAVES.map((o, i) => {
    const m = ROT[i];
    const cols = [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]].map(f).join(", ");
    return `  s += ${f(o.a)} * (texture(uNoise, mat3(${cols}) * vec3(p.x, p.y * ${f(o.sy)}, p.z) * ${f(o.f)}).r * 2.0 - 1.0);`;
  });
  return `float displace(vec3 p) {\n  float s = 0.0;\n${lines.join("\n")}\n  return s;\n}`;
}

export const FULLSCREEN_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/** Everything map() needs: the tables, the shapes and the field itself. */
function commonGLSL() {
  return `
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;

#define PATH_N ${PATH_N}
#define OBS_N ${OBS_N}
#define CELL ${f(CELL)}
#define OBS_MARGIN ${f(OBS_MARGIN)}
#define WATER_H ${f(WATER_H)}
#define STRATA_H ${f(STRATA_H)}
#define STRATA_A ${f(STRATA_A)}
#define DISP_MAX ${f(DISP_MAX)}

uniform sampler2D uPath;   // PATH_N x 3: (cx cy dcx dcy) (hw depth rim flare) (disp strata biome diff)
uniform sampler2D uObs;    // OBS_N x 2: obstacles of cells uObsK0...
uniform sampler3D uNoise;
uniform float uPathZ0;
uniform int uObsK0;

vec4 P0, P1, P2;
void pathAt(float z) {
  float u = clamp(z - uPathZ0, 0.0, float(PATH_N - 1) - 0.001);
  int i = int(u);
  float t = u - float(i);
  P0 = mix(texelFetch(uPath, ivec2(i, 0), 0), texelFetch(uPath, ivec2(i + 1, 0), 0), t);
  P1 = mix(texelFetch(uPath, ivec2(i, 1), 0), texelFetch(uPath, ivec2(i + 1, 1), 0), t);
  P2 = mix(texelFetch(uPath, ivec2(i, 2), 0), texelFetch(uPath, ivec2(i + 1, 2), 0), t);
}

${displaceGLSL()}

float strata(float y) {
  float s = fract(y / STRATA_H);
  return STRATA_A * (s < 0.8 ? s / 0.8 - 0.5 : 0.5 - (s - 0.8) / 0.2);
}

float sdPillar(vec4 a, vec4 b, vec3 p) {        // a = (1, zc, x, r), b = (y0, y1, cap, 0)
  float h = clamp((p.y - b.x) / (b.y - b.x), 0.0, 1.0);
  float r = a.w * (1.15 - 0.3 * h);
  float d = max(length(vec2(p.x - a.z, p.z - a.y)) - r, p.y - b.y);
  if (b.z > 0.5) {
    vec3 e = vec3((p.x - a.z) / (a.w * 1.6), (p.y - b.y) / (a.w * 0.7), (p.z - a.y) / (a.w * 1.6));
    d = min(d, (length(e) - 1.0) * a.w * 0.7);
  }
  return d;
}

float sdArch(vec4 a, vec4 b, vec3 p) {          // a = (2, zc, x, yc), b = (th, tz, 0, 0)
  float dx = min(abs(p.x - a.z), 30.0);
  float yc = a.w - 0.006 * dx * dx, th = b.x + 0.004 * dx * dx;
  vec2 q = vec2(abs(p.y - yc) - (th - 1.0), abs(p.z - a.y) - (b.y - 1.0));
  return (length(max(q, 0.0)) + min(max(q.x, q.y), 0.0)) * 0.8 - 1.0;
}

float obstacle(vec3 p) {
  float k = floor(p.z / CELL);
  float edge = min(p.z - k * CELL, (k + 1.0) * CELL - p.z) + OBS_MARGIN;
  int j = int(k) - uObsK0;
  if (j < 0 || j >= OBS_N) return edge;
  vec4 a = texelFetch(uObs, ivec2(j, 0), 0);
  if (a.x < 0.5) return edge;
  vec4 b = texelFetch(uObs, ivec2(j, 1), 0);
  return min(edge, a.x < 1.5 ? sdPillar(a, b, p) : sdArch(a, b, p));
}

// 1 rock, 2 liquid; set by mapRock(). Far from the rock it skips the roughness and returns a
// lower bound, which is all a ray needs there.
float gMat;
float mapRock(vec3 p) {
  pathAt(p.z);
  float qx = p.x - P0.x, qy = p.y - P0.y, yb = qy + P1.y;
  float kx = inversesqrt(1.0 + P0.z * P0.z + P1.w * P1.w);
  float ky = inversesqrt(1.0 + P0.w * P0.w);
  float w = P1.x + max(yb, 0.0) * P1.w;
  float d = max((qy - P1.z) * ky, min((w - abs(qx)) * kx, yb * ky));
  d = min(d, obstacle(p));
  float amp = DISP_MAX * P2.x + 0.5 * STRATA_A * P2.y;
  if (d < amp + 1.0) d += displace(p) * P2.x + strata(p.y) * P2.y * smoothstep(3.0, 9.0, yb);
  else d -= amp;
  float water = (yb - WATER_H) * ky;
  gMat = 1.0;
  if (water < d) { d = water; gMat = 2.0; }
  return d;
}
`;
}

/** The canyon, the suit and the rings, ray-marched; writes colour, a glow mask (alpha) and depth. */
export function marchFS(q) {
  return `#version 300 es
${commonGLSL()}
#define STEPS ${q.steps}
#define SH_STEPS ${q.shadow}
#define AO_N ${q.ao}
#define REFL_STEPS ${q.refl}
#define FAR ${f(q.far)}

uniform vec2 uRes;
uniform vec3 uCamPos, uCamR, uCamU, uCamF;
uniform vec2 uTan;
uniform vec2 uDepthAB;
uniform float uTime, uMaxY;
uniform vec3 uSunDir, uSunCol, uSkyTop, uSkyHor, uFogCol;
uniform float uFogDen, uNight, uExposure, uCloud;
uniform vec3 uRockA[5], uRockB[5], uTop[5], uGlow[5], uLiquid[5];
uniform vec4 uBioA[5];   // glowAmt, wet, liquid reflectivity, liquid emission
uniform vec4 uBioB[5];   // liquid crust, strata contrast, -, -
uniform vec3 uSuitP;
uniform mat3 uSuitM;     // columns: right, up, forward
uniform float uSuitOn;
uniform vec3 uSuitCol, uSuitGlow;
uniform vec4 uRing[6];   // centre, radius (0 = none)
uniform vec4 uRingN[6];  // normal, collected glow
uniform vec3 uRingCol;
uniform sampler3D uNoiseS;  // the same noise through a mip-mapped sampler, for shading
uniform float uPix;         // the angle one pixel covers at the centre of the view
uniform int uZero;          // always 0. Loops that start from it can't be unrolled, so map() is
                            // compiled once per loop instead of once per step: much faster builds.

out vec4 outColor;

// Shading noise at the mip level a pixel's footprint calls for (gFp: metres per pixel where we
// shade), so distant rock doesn't sparkle. Only mapRock() needs exact level-0 lookups (it must
// match world.sdf()); everything else filters.
float gFp = 0.0;
float nzS(vec3 q, float s) { return textureLod(uNoiseS, q, log2(max(gFp * s * 64.0, 1e-4))).r; }

float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0)) - r;
}

float sdTri(vec2 p, vec2 a, vec2 b, vec2 c) {
  vec2 e0 = b - a, e1 = c - b, e2 = a - c;
  vec2 v0 = p - a, v1 = p - b, v2 = p - c;
  vec2 q0 = v0 - e0 * clamp(dot(v0, e0) / dot(e0, e0), 0.0, 1.0);
  vec2 q1 = v1 - e1 * clamp(dot(v1, e1) / dot(e1, e1), 0.0, 1.0);
  vec2 q2 = v2 - e2 * clamp(dot(v2, e2) / dot(e2, e2), 0.0, 1.0);
  float s = sign(e0.x * e2.y - e0.y * e2.x);
  vec2 d = min(min(vec2(dot(q0, q0), s * (v0.x * e0.y - v0.y * e0.x)),
                   vec2(dot(q1, q1), s * (v1.x * e1.y - v1.y * e1.x))),
                   vec2(dot(q2, q2), s * (v2.x * e2.y - v2.y * e2.x)));
  return -sqrt(d.x) * sign(d.y);
}

// The wingsuit, in its own frame (x right, y up, z forward), lying flat in the air.
float gPart;  // 4 suit, 5 wing, 6 helmet
float suitSd(vec3 p) {
  vec3 q = p - uSuitP;
  float bb = dot(q, q);
  if (uSuitOn < 0.5) return 1e9;
  if (bb > 3.0) return sqrt(bb) - 1.25;
  q = q * uSuitM;
  vec3 m = vec3(abs(q.x), q.y, q.z);
  float body = sdCapsule(q, vec3(0.0, 0.0, -0.28), vec3(0.0, 0.02, 0.40), 0.15);
  float head = length(q - vec3(0.0, 0.05, 0.60)) - 0.12;
  float legs = sdCapsule(m, vec3(0.09, -0.01, -0.30), vec3(0.25, -0.04, -0.98), 0.07);
  float arms = sdCapsule(m, vec3(0.14, 0.03, 0.36), vec3(0.86, -0.03, 0.20), 0.045);
  float mem = min(sdTri(m.xz, vec2(0.12, 0.38), vec2(0.86, 0.19), vec2(0.13, -0.32)),
                  sdTri(m.xz, vec2(0.0, -0.16), vec2(0.26, -0.99), vec2(0.0, -0.99)));
  float wing = length(vec2(max(mem, 0.0), m.y + 0.05 * m.x * m.x + 0.01)) - 0.02;
  float d = min(min(body, legs), arms);
  gPart = 4.0;
  if (head < d) { d = head; gPart = 6.0; }
  if (wing < d) { d = wing; gPart = 5.0; }
  return d;
}

float ringSd(vec3 p, vec4 c, vec3 n) {
  if (c.w <= 0.0) return 1e9;
  vec3 q = p - c.xyz;
  float b = length(q) - c.w - 0.4;
  if (b > 0.6) return b;
  float h = dot(q, n);
  return length(vec2(length(q - n * h) - c.w, h)) - 0.2;
}

// Everything: rock, liquid, the suit, and (on camera rays) the rings. 10+i = ring i.
float map(vec3 p, bool rings) {
  float d = mapRock(p);
  float s = suitSd(p);
  if (s < d) { d = s; gMat = gPart; }
  if (rings) {
    for (int i = uZero; i < 6; i++) {
      float r = ringSd(p, uRing[i], uRingN[i].xyz);
      if (r < d) { d = r; gMat = 10.0 + float(i); }
    }
  }
  return d;
}

// the tetrahedron of samples, in a loop: one copy of map() in the compiled shader, not four
vec3 calcNormal(vec3 p, float t) {
  float e = 0.002 + 0.0007 * t;
  vec3 n = vec3(0.0);
  for (int i = uZero; i < 4; i++) {
    vec3 k = 2.0 * vec3(float(((i + 3) >> 1) & 1), float((i >> 1) & 1), float(i & 1)) - 1.0;
    n += k * map(p + k * e, true);
  }
  return normalize(n);
}

// Fine rock detail as shading only: tilt the normal along a small noise's gradient.
vec3 bump(vec3 p, vec3 n, float t, float amt) {
  amt *= 1.0 - smoothstep(25.0, 140.0, t);
  if (amt <= 0.0) return n;
  const float s = 1.0 / 3.4;
  float e = max(0.12, gFp);
  float c = nzS(p * s, s);
  vec3 g = vec3(nzS((p + vec3(e, 0.0, 0.0)) * s, s) - c,
                nzS((p + vec3(0.0, e, 0.0)) * s, s) - c,
                nzS((p + vec3(0.0, 0.0, e)) * s, s) - c) / e;
  g -= n * dot(g, n);
  return normalize(n - g * amt);
}

float softShadow(vec3 ro, vec3 rd) {
#if SH_STEPS > 0
  float res = 1.0, t = 0.3;
  for (int i = uZero; i < SH_STEPS; i++) {
    vec3 p = ro + rd * t;
    float h = min(mapRock(p), suitSd(p));
    res = min(res, 8.0 * h / t);
    t += clamp(h * 0.9, 0.4, 16.0);
    if (res < 0.02 || t > 180.0 || p.y > uMaxY) break;
  }
  return smoothstep(0.0, 1.0, clamp(res, 0.0, 1.0));
#else
  return 1.0;
#endif
}

float calcAO(vec3 p, vec3 n) {
#if AO_N > 0
  float occ = 0.0, w = 1.0, tot = 0.0;
  for (int i = uZero + 1; i <= AO_N; i++) {
    float h = 0.6 * float(i * i);
    occ += clamp((h - mapRock(p + n * h)) / h, 0.0, 1.0) * w;
    tot += w;
    w *= 0.7;
  }
  return clamp(1.0 - occ / tot, 0.0, 1.0);
#else
  return 1.0;
#endif
}

float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

vec3 skyCol(vec3 rd) {
  float y = max(rd.y, 0.0);
  vec3 c = mix(uSkyHor, uSkyTop, pow(y, 0.45));
  float s = max(dot(rd, uSunDir), 0.0);
  c += uSunCol * (0.16 * pow(s, 4.0) + 0.4 * pow(s, 48.0));
  c += uSunCol * 5.0 * smoothstep(0.9993, 0.9996, s) * (1.0 - 0.6 * uNight);
  if (rd.y > 0.0) {
    vec2 uv = rd.xz / (rd.y + 0.12);
    vec3 cq = vec3(uv * 0.3 + vec2(uTime * 0.002, 0.0), 0.37);
    float lod = log2(max(uPix * 0.3 * 64.0 / ((rd.y + 0.12) * (rd.y + 0.12)), 1e-4));
    float cl = textureLod(uNoiseS, cq, lod).r * 0.65 + textureLod(uNoiseS, cq * 2.7 + 0.13, lod + 1.43).r * 0.35;
    cl = smoothstep(0.5, 0.7, cl) * smoothstep(0.0, 0.2, rd.y) * uCloud;
    vec3 cc = mix(uFogCol * 1.05, uSunCol * 0.6 + uSkyHor * 0.45, 0.35 + 0.65 * s) * (1.0 - 0.8 * uNight);
    c = mix(c, cc, cl * (0.8 - 0.35 * uNight));
    if (uNight > 0.0) {
      vec3 sp = rd * 260.0, cell = floor(sp);
      float h = hash13(cell);
      float star = smoothstep(0.12, 0.0, length(fract(sp) - 0.5)) * step(0.993, h);
      c += vec3(0.75, 0.85, 1.0) * star * uNight * 2.5 * smoothstep(0.0, 0.25, rd.y) * (1.0 - cl);
    }
  }
  return c;
}

vec3 fogCol(vec3 rd) {
  float s = max(dot(rd, uSunDir), 0.0);
  return uFogCol + uSunCol * 0.3 * pow(s, 8.0);
}

vec3 applyFog(vec3 c, float t, vec3 rd) {
  return mix(c, fogCol(rd), 1.0 - exp(-t * uFogDen));
}

// biome palettes, crossfaded along the canyon
vec3 pA, pB, pT, pG, pL;
vec4 pX, pY;
void palette(float b) {
  float fb = floor(b);
  int i0 = int(mod(fb, 5.0)), i1 = int(mod(fb + 1.0, 5.0));
  float t = b - fb;
  pA = mix(uRockA[i0], uRockA[i1], t);
  pB = mix(uRockB[i0], uRockB[i1], t);
  pT = mix(uTop[i0], uTop[i1], t);
  pG = mix(uGlow[i0], uGlow[i1], t);
  pL = mix(uLiquid[i0], uLiquid[i1], t);
  pX = mix(uBioA[i0], uBioA[i1], t);
  pY = mix(uBioB[i0], uBioB[i1], t);
}

// n: the smooth normal (the bumped one only lights it; using it here sprinkled sand on every grain)
vec3 rockAlbedo(vec3 p, vec3 n, out float cover, out float vein) {
  float w = nzS(p * 0.013, 0.013);
  float band = p.y / 2.3 + w * 3.0;
  float bh = fract(sin(floor(band) * 91.7) * 4375.85);
  vec3 c = mix(pA, pB, bh * pY.y);
  c = mix(c, pA * 0.75, smoothstep(0.55, 0.75, nzS(p * 0.045, 0.045)) * 0.5);
  c *= 0.84 + 0.32 * nzS(p * 0.17, 0.17);
  cover = smoothstep(0.66, 0.9, n.y + (w - 0.5) * 0.4);
  // glowing cracks, in patches rather than everywhere; where a pixel spans several of them
  // they widen and dim, so far walls glow evenly instead of sparkling
  float v = nzS(p * vec3(0.03, 0.011, 0.03), 0.03);
  float wv = 0.013 * max(1.0, gFp * 0.03 * 64.0);
  float patchy = smoothstep(0.5, 0.66, nzS(p * 0.0071 + 0.3, 0.0071));
  vein = (1.0 - smoothstep(0.0, wv, abs(v - 0.5))) * (0.013 / wv) * patchy * pX.x;
  return mix(c, pT, cover);
}

vec3 lightRock(vec3 p, vec3 n, vec3 rd, vec3 alb, float wet, float sh, float ao) {
  float sun = max(dot(n, uSunDir), 0.0) * sh;
  vec3 amb = mix(uSkyHor * 0.55, uSkyTop, 0.5 + 0.5 * n.y) * 0.42;
  vec3 bounce = alb * uSunCol * 0.16 * clamp(1.0 - n.y, 0.0, 1.0);
  vec3 c = alb * (uSunCol * sun + (amb + bounce) * ao);
  // a sheen on wet rock, but not at grazing angles (rough rock hides it there) or far away,
  // where it would only glint on single pixels along the rims
  vec3 h = normalize(uSunDir - rd);
  float keep = smoothstep(0.08, 0.4, dot(n, -rd)) * (1.0 - smoothstep(0.08, 0.5, gFp));
  c += uSunCol * sh * wet * pow(max(dot(n, h), 0.0), 40.0) * 0.6 * keep;
  return c;
}

// What a water surface reflects: the rock, cheaply lit, or the sky.
vec3 reflection(vec3 p, vec3 rr) {
#if REFL_STEPS > 0
  float t = 0.4;
  for (int i = uZero; i < REFL_STEPS; i++) {
    vec3 q = p + rr * t;
    float d = mapRock(q);
    if (d < 0.02 + 0.01 * t) {
      float cover, vein, keep = gFp;
      gFp += t * uPix * 2.0;
      vec3 alb = rockAlbedo(q, vec3(0.0, 0.3, 0.0), cover, vein);
      gFp = keep;
      vec3 c = alb * (uSunCol * 0.35 + mix(uSkyHor, uSkyTop, 0.5) * 0.4) + pG * vein * 2.0;
      return applyFog(c, t, rr);
    }
    t += max(d, 0.05 * t);   // a rippled reflection forgives coarse steps
    if (t > 300.0 || q.y > uMaxY) break;
  }
  return skyCol(rr);
#else
  vec3 rockish = pA * (uSunCol * 0.3 + uSkyTop * 0.3);
  return mix(rockish, skyCol(rr), smoothstep(0.05, 0.45, rr.y));
#endif
}

vec3 aces(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes * 2.0 - 1.0;
  vec3 rd = normalize(uCamF + uCamR * uv.x * uTan.x + uCamU * uv.y * uTan.y);
  vec3 ro = uCamPos;

  float t = 0.05, d = 1e9, mat = 0.0, tPrev = 0.05;
  bool hit = false;
  for (int i = uZero; i < STEPS; i++) {
    vec3 p = ro + rd * t;
    d = map(p, true);
    if (d < 0.0004 * t + 0.0015) { hit = true; mat = gMat; break; }
    tPrev = t;
    // Careful near rock, where roughness can overstate d. Far out, always move at least about a
    // pixel's width: a ray skimming a wall would otherwise run out of steps half way down the
    // canyon and leave a dotted line where it gave up.
    t += max(d * clamp(0.3 + 0.1 * d, 0.6, 0.95), t * 0.006 * smoothstep(20.0, 60.0, t));
    if (t > FAR || (p.y > uMaxY && rd.y > 0.0)) break;
  }
  if (hit && d < 0.0) {   // a long step went into the rock: find the surface between the last two
    float a = tPrev, b = t;
    for (int k = uZero; k < 5; k++) {
      float m = 0.5 * (a + b);
      if (map(ro + rd * m, true) < 0.0) b = m; else a = m;
    }
    t = b;
    d = map(ro + rd * t, true);
    mat = gMat;
  }
  // a ray that ran out of steps close to rock counts as a hit: no sky showing through walls
  // ...unless it was skimming over a rim. It is far down the canyon, so it gets the haze there:
  // lit as rock at a point in mid-air it would sparkle in dotted lines along the far walls.
  bool lost = false;
  if (!hit && t < FAR && d < 1.5 + 0.01 * t) {
    vec3 pe = ro + rd * t;
    pathAt(pe.z);
    lost = pe.y < P0.y + P1.z - 0.5;
  }

  vec3 col;
  float glow = 0.0;
  if (lost) {
    palette(P2.z);
    col = applyFog(pA * (uSunCol * 0.45 + uSkyTop * 0.35), t, rd);
  } else if (hit) {
    vec3 p = ro + rd * t;
    pathAt(p.z);
    palette(P2.z);
    vec3 n = calcNormal(p, t);
    gFp = t * uPix / max(abs(dot(n, rd)), 0.3);
    // one shadow ray for every material, so the shader holds one copy of its loop
    float sh = mat < 6.5 ? softShadow(p + n * 0.07, uSunDir) : 1.0;
    if (mat < 1.5) {                                   // rock
      float cover, vein;
      vec3 alb = rockAlbedo(p, n, cover, vein);
      n = bump(p, n, t, 0.3);
      float ao = calcAO(p, n);
      col = lightRock(p, n, rd, alb, pX.y * (0.3 + 0.7 * cover), sh, ao);
      col += pG * vein * (0.6 + 0.4 * sin(uTime * 1.3 + p.z * 0.05));
      glow = vein * 0.8;
    } else if (mat < 2.5) {                            // river: water, lava or glowing liquid
      gFp = t * uPix / max(-rd.y, 0.08);               // flat: footprints stretch at low angles
      vec3 fl = vec3(p.x * 0.08, p.z * 0.08 - uTime * 0.25, uTime * 0.03);
      float a = nzS(fl, 0.08), b = nzS(fl * 2.3 + 0.4, 0.18);
      float rip = 0.35 * (1.0 - 0.75 * pY.x);           // lava is thick: hardly any ripples
      vec3 wn = normalize(vec3((a - 0.5) * rip, 1.0, (b - 0.5) * rip));
      float fres = 0.03 + 0.97 * pow(1.0 - max(dot(-rd, wn), 0.0), 5.0);
      vec3 refl = reflection(p + wn * 0.05, reflect(rd, wn));
      vec3 deep = pL * (0.2 + 0.5 * sh) * (1.0 - pX.w) + pL * pX.w * 0.03;
      col = mix(deep, refl, fres * pX.z);
      // emissive liquids: light flowing under (for lava) a crust of dark plates, hot at the seams
      vec3 lq = vec3(p.x * 0.018, p.z * 0.018 - uTime * 0.035, uTime * 0.006);
      float pl = nzS(lq, 0.018) * 0.7 + nzS(lq * 2.6 + 0.21, 0.047) * 0.3;
      float crust = smoothstep(0.48, 0.56, pl) * pY.x;
      float seam = (1.0 - smoothstep(0.0, 0.035, abs(pl - 0.5))) * pY.x;
      float flow = 0.5 + 1.0 * nzS(lq * 3.3 + vec3(0.0, -uTime * 0.04, 0.0), 0.06);
      col += pL * pX.w * flow * (1.0 - crust) * (0.85 + 0.15 * sin(uTime * 2.0 + p.z * 0.2));
      vec3 basalt = vec3(0.045, 0.032, 0.028) * (uSunCol * 0.7 * sh + uSkyHor * 0.25 + pL * 0.12);
      col = mix(col, basalt, crust * 0.94);
      col += pL * pX.w * seam * 1.6;
      glow = pX.w * ((1.0 - crust) * 0.85 + seam);
    } else if (mat < 6.5) {                            // the suit
      vec3 alb = mat < 4.5 ? vec3(0.035, 0.04, 0.05) : mat < 5.5 ? uSuitCol : vec3(0.85);
      vec3 q = (p - uSuitP) * uSuitM;
      if (mat > 4.5 && mat < 5.5 && abs(q.x) > 0.62) alb = vec3(0.9);   // white wingtips
      float sun = max(dot(n, uSunDir), 0.0) * sh;
      vec3 amb = mix(uSkyHor, uSkyTop, 0.5 + 0.5 * n.y) * 0.5;
      col = alb * (uSunCol * sun + amb);
      vec3 h = normalize(uSunDir - rd);
      col += uSunCol * sh * pow(max(dot(n, h), 0.0), mat > 5.5 ? 60.0 : 18.0) * (mat > 5.5 ? 0.8 : 0.15);
      float rim = pow(1.0 - max(dot(-rd, n), 0.0), 3.0);
      col += uSuitGlow * rim * 0.6 + mix(uSkyHor, uSunCol, 0.5) * rim * 0.12;
      glow = length(uSuitGlow) * rim * 0.5;
    } else {                                           // a ring
      int i = int(mat - 10.0 + 0.5);
      float got = 0.0;
      for (int j = 0; j < 6; j++) if (j == i) got = uRingN[j].w;
      vec3 c = mix(uRingCol, vec3(1.0), got * 0.6);
      float pulse = 0.75 + 0.25 * sin(uTime * 6.0 + float(i));
      col = c * (0.85 + 2.0 * got) * pulse + c * max(dot(n, uSunDir), 0.0) * 0.3;
      glow = 0.8;
    }
    col = applyFog(col, t, rd);
  } else {
    col = skyCol(rd);
    float s = max(dot(rd, uSunDir), 0.0);
    glow = smoothstep(0.995, 1.0, s) * (1.0 - uNight) * 0.8;
  }

  col = aces(col * uExposure);
  outColor = vec4(pow(col, vec3(0.4545)), clamp(glow, 0.0, 1.0));
  float zv = max(t * dot(rd, uCamF), 0.01);
  gl_FragDepth = hit || lost ? clamp((uDepthAB.x + uDepthAB.y / zv) * 0.5 + 0.5, 0.0, 1.0) : 1.0;
}
`;
}

/** For scripts/browser_check.py: the shader's mapRock() at the points in uProbe (one per pixel). */
export function probeFS() {
  return `#version 300 es
${commonGLSL()}
uniform sampler2D uProbe;
out vec4 outColor;
void main() {
  vec3 p = texelFetch(uProbe, ivec2(gl_FragCoord.xy), 0).xyz;
  outColor = vec4(mapRock(p), gMat, 0.0, 1.0);
}
`;
}

export const BLOOM_DOWN_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 o;
vec3 bright(vec2 uv) {
  vec4 c = texture(uSrc, uv);
  return c.rgb * c.a + max(c.rgb - 0.82, 0.0) * 0.6;
}
void main() {
  vec2 e = uTexel;
  o = vec4((bright(vUv + vec2(-e.x, -e.y)) + bright(vUv + vec2(e.x, -e.y)) +
            bright(vUv + vec2(-e.x, e.y)) + bright(vUv + vec2(e.x, e.y))) * 0.25, 1.0);
}`;

export const BLUR_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uDir;
in vec2 vUv;
out vec4 o;
void main() {
  vec3 c = texture(uSrc, vUv).rgb * 0.227027;
  c += (texture(uSrc, vUv + uDir * 1.384615).rgb + texture(uSrc, vUv - uDir * 1.384615).rgb) * 0.316216;
  c += (texture(uSrc, vUv + uDir * 3.230769).rgb + texture(uSrc, vUv - uDir * 3.230769).rgb) * 0.070270;
  o = vec4(c, 1.0);
}`;

export const COMPOSITE_FS = `#version 300 es
precision highp float;
uniform sampler2D uScene, uBloom;
uniform float uSpeed, uBoost, uDanger, uFlash, uTime, uDim, uSharp;
uniform vec2 uTexel;   // one texel of the scene, which is drawn smaller than the screen
in vec2 vUv;
out vec4 o;
void main() {
  vec2 dc = vUv - 0.5;
  float r2 = dot(dc, dc);
  float blur = uSpeed * 0.04 * smoothstep(0.02, 0.3, r2);
  float j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  vec3 c = vec3(0.0);
  for (int i = 0; i < 6; i++) c += texture(uScene, vUv - dc * blur * (float(i) + j) / 6.0).rgb;
  c /= 6.0;
  if (uSharp > 0.0) {
    vec3 c0 = texture(uScene, vUv).rgb;
    vec3 nb = texture(uScene, vUv + vec2(uTexel.x, 0.0)).rgb + texture(uScene, vUv - vec2(uTexel.x, 0.0)).rgb +
              texture(uScene, vUv + vec2(0.0, uTexel.y)).rgb + texture(uScene, vUv - vec2(0.0, uTexel.y)).rgb;
    c += (c0 - nb * 0.25) * uSharp * (1.0 - smoothstep(0.0, 0.015, blur));
  }
  if (uBoost > 0.001) {
    float ca = uBoost * 0.006 * smoothstep(0.0, 0.25, r2);
    c.r = mix(c.r, texture(uScene, vUv - dc * (blur * 0.5 + ca)).r, 0.8);
    c.b = mix(c.b, texture(uScene, vUv + dc * ca).b, 0.8);
  }
  c += texture(uBloom, vUv).rgb * 0.85;
  c *= mix(0.5, 1.0, smoothstep(0.62, 0.1, r2));
  c = mix(c, vec3(1.0, 0.18, 0.1), uDanger * 0.4 * smoothstep(0.06, 0.42, r2));
  float n = fract(sin(dot(gl_FragCoord.xy + fract(uTime) * 91.0, vec2(12.9898, 78.233))) * 43758.5453);
  c += (n - 0.5) * 0.022;
  float grey = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(c, vec3(grey) * 0.6, uDim);
  c = mix(c, vec3(1.0, 0.95, 0.9), uFlash);
  o = vec4(c, 1.0);
}`;

/** Lines through space around the camera: dust at cruise, streaks at speed. */
export const PARTICLE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 aSeed;   // xyz in [0, 1), w: 0 head, 1 tail
uniform vec3 uCamPos, uCamR, uCamU, uCamF;
uniform vec2 uTan, uDepthAB;
uniform vec3 uBox, uVel;
uniform float uStreak;
out float vA;
void main() {
  vec3 rel = mod(aSeed.xyz * uBox - uCamPos, uBox) - uBox * 0.5;
  vec3 qh = rel, qt = rel + uVel * uStreak;   // the speck, and where it was a moment ago
  vec3 q = aSeed.w > 0.5 ? qt : qh;
  float zv = dot(q, uCamF);
  gl_Position = vec4(dot(q, uCamR) / uTan.x, dot(q, uCamU) / uTan.y, uDepthAB.x * zv + uDepthAB.y, zv);
  // both ends on screen: a speck right at the lens would draw a line across half the view
  float zh = max(dot(qh, uCamF), 0.05), zt = max(dot(qt, uCamF), 0.05);
  vec2 sh = vec2(dot(qh, uCamR) / uTan.x, dot(qh, uCamU) / uTan.y) / zh;
  vec2 st = vec2(dot(qt, uCamR) / uTan.x, dot(qt, uCamU) / uTan.y) / zt;
  float len = length(sh - st);
  vec3 e = abs(rel) / (uBox * 0.5);
  vA = (1.0 - smoothstep(0.6, 1.0, max(max(e.x, e.y), e.z))) * smoothstep(2.0, 8.0, dot(qh, uCamF)) *
       (1.0 - smoothstep(0.05, 0.2, len)) * (1.0 - 0.7 * aSeed.w);
}`;

export const PARTICLE_FS = `#version 300 es
precision highp float;
uniform vec3 uColor;
uniform float uAlpha;
in float vA;
out vec4 o;
void main() { o = vec4(uColor * vA * uAlpha, 0.0); }`;

/** Contrails from the wingtips: camera-facing ribbons built on the CPU. */
export const RIBBON_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 aPos;    // xyz, w = alpha
uniform vec3 uCamPos, uCamR, uCamU, uCamF;
uniform vec2 uTan, uDepthAB;
out float vA;
void main() {
  vec3 q = aPos.xyz - uCamPos;
  float zv = dot(q, uCamF);
  gl_Position = vec4(dot(q, uCamR) / uTan.x, dot(q, uCamU) / uTan.y, uDepthAB.x * zv + uDepthAB.y, zv);
  vA = aPos.w * smoothstep(3.0, 14.0, zv);   // fade out near the lens: no beams past the camera
}`;

export const RIBBON_FS = `#version 300 es
precision highp float;
uniform vec3 uColor;
in float vA;
out vec4 o;
void main() { o = vec4(uColor * vA, 0.0); }`;
