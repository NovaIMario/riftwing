// Hashing and noise shared by the physics and the renderer. Everything here is integer math or
// plain arithmetic, so node, every browser and the GPU tables agree.

/** lowbias32 (Chris Wellons): a 32-bit integer hash with good avalanche. */
export function hash32(x) {
  x >>>= 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return (x ^ (x >>> 16)) >>> 0;
}

/** A uniform number in [0, 1) for integer i under a salt: 24 bits, exact everywhere. */
export function h01(i, salt) {
  return (hash32((i ^ salt) >>> 0) >>> 8) / 16777216;
}

/** VN.d is the derivative (per unit x) of the last vn() call. */
export const VN = { d: 0 };

/** Smooth 1D value noise in [0, 1], C2 at the lattice points (quintic fade). */
export function vn(x, salt) {
  const i = Math.floor(x), f = x - i;
  const a = h01(i, salt), b = h01(i + 1, salt);
  const u = f * f * f * (f * (f * 6 - 15) + 10);
  VN.d = (b - a) * 30 * f * f * (f * (f - 2) + 1);
  return a + (b - a) * u;
}

export const NOISE_N = 64;

let volume = null;

/**
 * A tiling 3D noise volume, NOISE_N^3 bytes (x fastest, then y, then z): white noise blurred
 * twice along each axis, then scaled to mean 0.5 and spread 0.17. The GPU samples it as an R8
 * texture with LINEAR filtering and REPEAT wrapping; sampleVolume() is the same lookup.
 */
export function noiseVolume() {
  if (volume) return volume;
  const N = NOISE_N, M = N - 1, size = N * N * N;
  let a = new Float32Array(size), b = new Float32Array(size);
  for (let i = 0; i < size; i++) a[i] = hash32(i ^ 0x5bd1e995) / 4294967296;
  const K = [1, 4, 6, 4, 1];
  for (let pass = 0; pass < 2; pass++) {
    for (let axis = 0; axis < 3; axis++) {
      const stride = axis === 0 ? 1 : axis === 1 ? N : N * N;
      for (let i = 0; i < size; i++) {
        const c = ((i / stride) | 0) & M, base = i - c * stride;
        let s = 0;
        for (let k = -2; k <= 2; k++) s += K[k + 2] * a[base + ((c + k) & M) * stride];
        b[i] = s / 16;
      }
      const t = a; a = b; b = t;
    }
  }
  let mean = 0;
  for (let i = 0; i < size; i++) mean += a[i];
  mean /= size;
  let sq = 0;
  for (let i = 0; i < size; i++) sq += (a[i] - mean) ** 2;
  const sd = Math.sqrt(sq / size);
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const v = 0.5 + ((a[i] - mean) / sd) * 0.17;
    out[i] = Math.max(0, Math.min(255, Math.round(v * 255)));
  }
  volume = out;
  return out;
}

/** Trilinear lookup at (u, v, w) in tiles (1 = the volume's width), wrapping: GL's LINEAR + REPEAT. */
export function sampleVolume(vol, u, v, w) {
  const N = NOISE_N, M = N - 1;
  const x = u * N - 0.5, y = v * N - 0.5, z = w * N - 0.5;
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const fx = x - xi, fy = y - yi, fz = z - zi;
  const x0 = xi & M, x1 = (xi + 1) & M;
  const y0 = (yi & M) * N, y1 = ((yi + 1) & M) * N;
  const z0 = (zi & M) * N * N, z1 = ((zi + 1) & M) * N * N;
  const c00 = vol[x0 + y0 + z0] + (vol[x1 + y0 + z0] - vol[x0 + y0 + z0]) * fx;
  const c10 = vol[x0 + y1 + z0] + (vol[x1 + y1 + z0] - vol[x0 + y1 + z0]) * fx;
  const c01 = vol[x0 + y0 + z1] + (vol[x1 + y0 + z1] - vol[x0 + y0 + z1]) * fx;
  const c11 = vol[x0 + y1 + z1] + (vol[x1 + y1 + z1] - vol[x0 + y1 + z1]) * fx;
  const c0 = c00 + (c10 - c00) * fy, c1 = c01 + (c11 - c01) * fy;
  return (c0 + (c1 - c0) * fz) / 255;
}
