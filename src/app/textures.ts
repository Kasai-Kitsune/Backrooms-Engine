// Procedural surface textures for the walk raycaster: every wall, floor and ceiling material is
// generated once into an albedo + roughness + normal-map mip chain, then cached by surface id,
// colour and pattern. Generation is deterministic and runs on the CPU with no image assets.
//
// Realism: each material bakes micro variation (grain, fibres, mottling), cavity ambient
// occlusion (crevices darken), per-tile / per-block tone drift, stains and wear into the
// albedo, keeps a separate roughness map (glossy tile vs matte carpet), and derives a tangent
// space normal map from its height field for bump lighting in the raycaster.

export type RGB = [number, number, number];

export interface SurfaceDefLike {
  id: string;
  color: string;
  pattern: string;
}

export type SurfaceKind = 'wall' | 'floor' | 'ceil';

export interface SurfLevel {
  n: number;
  r: Uint8Array;
  g: Uint8Array;
  b: Uint8Array;
  rough: Uint8Array; // 0 = mirror smooth, 255 = fully rough
  nx: Int8Array; // tangent-space normal x (-127..127)
  ny: Int8Array; // tangent-space normal y (-127..127)
}

export interface SurfaceTexture {
  levels: SurfLevel[]; // mip chain, base level first
  maxLevel: number;
  tile: number; // metres per texture repeat
  lodK: number; // log2(base texels per metre) + mip bias: lod = max(0, log2(footprint)) + lodK
  spec: number; // specular response 0..1 (roughness map scales it per texel)
  skirt: number; // wall baseboard strength (0 on tile-to-floor pool walls)
  avg: RGB; // sRGB average colour (0..255)
}

export interface FamTextures {
  wall: SurfaceTexture;
  floor: SurfaceTexture;
  ceil: SurfaceTexture;
}

/* ------------------------------------------------------------------ */
/* Deterministic noise                                                 */
/* ------------------------------------------------------------------ */

export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

export const smoothstep = (a: number, b: number, x: number): number => {
  if (a === b) return x < a ? 0 : 1;
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

export const hash2 = (x: number, y: number, seed: number): number => {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
};

/** Smooth value noise on a wrapping integer lattice (period in lattice cells). */
const pnoise = (x: number, y: number, period: number, seed: number): number => {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  let x0 = xi % period;
  if (x0 < 0) x0 += period;
  let y0 = yi % period;
  if (y0 < 0) y0 += period;
  const x1 = x0 + 1 === period ? 0 : x0 + 1;
  const y1 = y0 + 1 === period ? 0 : y0 + 1;
  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);
  const top = a + (b - a) * u;
  const bot = c + (d - c) * u;
  return top + (bot - top) * v;
};

/** Wrapping fractal value noise. u, v in [0, 1); freq = lattice cells per repeat. */
const fbm = (u: number, v: number, freq: number, octaves: number, seed: number, gain = 0.5): number => {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let f = freq;
  for (let o = 0; o < octaves; o++) {
    sum += amp * pnoise(u * f, v * f, f, seed + o * 131);
    norm += amp;
    amp *= gain;
    f *= 2;
  }
  return sum / norm;
};

export const hexToRgb01 = (s: string): RGB => {
  const h = s.replace('#', '');
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
};

/** Black-body-ish colour for a fixture temperature (K), returned as linear RGB scaled to max 1. */
export const kelvinRGB = (k: number): RGB => {
  const t = Math.max(1800, Math.min(9000, k)) / 100;
  let r: number;
  let g: number;
  let b: number;
  if (t <= 66) {
    r = 1;
    g = (99.4708025861 * Math.log(t) - 161.1195681661) / 255;
    b = t <= 19 ? 0 : (138.5177312231 * Math.log(t - 10) - 305.0447927307) / 255;
  } else {
    r = (329.698727446 * Math.pow(t - 60, -0.1332047592)) / 255;
    g = (288.1221695283 * Math.pow(t - 60, -0.0755148492)) / 255;
    b = 1;
  }
  r = clamp01(r);
  g = clamp01(g);
  b = clamp01(b);
  // Normalise to unit luminance-ish scale so warm and cool lamps give the same brightness.
  const m = Math.max(r, g, b, 0.001);
  return [r / m, g / m, b / m];
};

/* ------------------------------------------------------------------ */
/* Build context and finishing (AO + normals + mips)                   */
/* ------------------------------------------------------------------ */

interface Ctx {
  N: number;
  br: Float32Array;
  bg: Float32Array;
  bb: Float32Array;
  h: Float32Array; // height field 0..1
  ro: Float32Array; // roughness 0..1
}

interface Built {
  ctx: Ctx;
  tile: number;
  spec: number;
  bump: number;
  ao: number;
}

const newCtx = (N: number): Ctx => ({
  N,
  br: new Float32Array(N * N),
  bg: new Float32Array(N * N),
  bb: new Float32Array(N * N),
  h: new Float32Array(N * N),
  ro: new Float32Array(N * N),
});

/** Bake cavity AO into albedo, derive normals from height, and build the mip chain. */
function finish(ctx: Ctx, bump: number, aoStrength: number): SurfLevel[] {
  const N = ctx.N;
  const { br, bg, bb, h, ro } = ctx;
  const blur = new Float32Array(N * N);
  for (let y = 0; y < N; y++) {
    const ym = (y - 1 + N) % N;
    const yp = (y + 1) % N;
    for (let x = 0; x < N; x++) {
      const xm = (x - 1 + N) % N;
      const xp = (x + 1) % N;
      blur[y * N + x] =
        (h[ym * N + xm] + h[ym * N + x] + h[ym * N + xp] + h[y * N + xm] + h[y * N + x] + h[y * N + xp] + h[yp * N + xm] + h[yp * N + x] + h[yp * N + xp]) / 9;
    }
  }
  for (let i = 0; i < N * N; i++) {
    const cav = clamp01((blur[i] - h[i]) * 3.5);
    const f = 1 - aoStrength * cav;
    br[i] = clamp01(br[i] * f);
    bg[i] = clamp01(bg[i] * f);
    bb[i] = clamp01(bb[i] * f);
  }

  const levels: SurfLevel[] = [];
  let n = N;
  let R = br;
  let G = bg;
  let B = bb;
  let H = h;
  let RO = ro;
  const k = bump * 5.6;
  for (;;) {
    const lv: SurfLevel = {
      n,
      r: new Uint8Array(n * n),
      g: new Uint8Array(n * n),
      b: new Uint8Array(n * n),
      rough: new Uint8Array(n * n),
      nx: new Int8Array(n * n),
      ny: new Int8Array(n * n),
    };
    for (let y = 0; y < n; y++) {
      const ym = (y - 1 + n) % n;
      const yp = (y + 1) % n;
      for (let x = 0; x < n; x++) {
        const xm = (x - 1 + n) % n;
        const xp = (x + 1) % n;
        const i = y * n + x;
        lv.r[i] = (clamp01(R[i]) * 255 + 0.5) | 0;
        lv.g[i] = (clamp01(G[i]) * 255 + 0.5) | 0;
        lv.b[i] = (clamp01(B[i]) * 255 + 0.5) | 0;
        lv.rough[i] = (clamp01(RO[i]) * 255 + 0.5) | 0;
        const dx = (H[y * n + xp] - H[y * n + xm]) * 0.5;
        const dy = (H[yp * n + x] - H[ym * n + x]) * 0.5;
        const nxv = -dx * k;
        const nyv = -dy * k;
        lv.nx[i] = Math.max(-127, Math.min(127, Math.round(nxv * 127)));
        lv.ny[i] = Math.max(-127, Math.min(127, Math.round(nyv * 127)));
      }
    }
    levels.push(lv);
    if (n === 1) break;
    const m = n >> 1;
    const R2 = new Float32Array(m * m);
    const G2 = new Float32Array(m * m);
    const B2 = new Float32Array(m * m);
    const H2 = new Float32Array(m * m);
    const RO2 = new Float32Array(m * m);
    for (let y = 0; y < m; y++) {
      const y0 = y * 2 * n;
      const y1 = y0 + n;
      for (let x = 0; x < m; x++) {
        const x0 = x * 2;
        const i00 = y0 + x0;
        const i10 = i00 + 1;
        const i01 = y1 + x0;
        const i11 = i01 + 1;
        const o = y * m + x;
        R2[o] = (R[i00] + R[i10] + R[i01] + R[i11]) * 0.25;
        G2[o] = (G[i00] + G[i10] + G[i01] + G[i11]) * 0.25;
        B2[o] = (B[i00] + B[i10] + B[i01] + B[i11]) * 0.25;
        H2[o] = (H[i00] + H[i10] + H[i01] + H[i11]) * 0.25;
        RO2[o] = (RO[i00] + RO[i10] + RO[i01] + RO[i11]) * 0.25;
      }
    }
    R = R2;
    G = G2;
    B = B2;
    H = H2;
    RO = RO2;
    n = m;
  }
  return levels;
}

function pack(built: Built): SurfaceTexture {
  const levels = finish(built.ctx, built.bump, built.ao);
  const lv = levels[0];
  let ar = 0;
  let ag = 0;
  let ab = 0;
  const n = lv.n * lv.n;
  for (let i = 0; i < n; i++) {
    ar += lv.r[i];
    ag += lv.g[i];
    ab += lv.b[i];
  }
  ar /= n;
  ag /= n;
  ab /= n;
  const avg: RGB = [Math.round(ar), Math.round(ag), Math.round(ab)];
  // Mip selection constant: log2(texels per metre) + the constant sharpness bias used by the renderer.
  const lodK = Math.log2(lv.n / built.tile) + 0.35;
  return { levels, maxLevel: levels.length - 1, tile: built.tile, lodK, spec: built.spec, skirt: 1, avg };
}

/* ------------------------------------------------------------------ */
/* Wall materials                                                      */
/* ------------------------------------------------------------------ */

/** Yellow / cream damask wallpaper: half-drop floral medallion, papers seams, damp stains. */
function genFloral(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;

      // Half-drop motif grid: 2 x 2 motifs per repeat.
      const row = Math.floor(v * 2);
      const cx = u * 2 + (row & 1 ? 0.5 : 0);
      const lx = cx - Math.floor(cx) - 0.5;
      const ly = v * 2 - row - 0.5;
      const ax = Math.abs(lx);
      const ay = Math.abs(ly);
      const r = Math.hypot(ax, ay);
      const ang = Math.atan2(ly, lx);
      // Central quatrefoil rosette with a small core.
      const petalR = 0.07 + 0.034 * Math.cos(ang * 4);
      let pat = smoothstep(petalR + 0.02, petalR - 0.012, r);
      pat = Math.min(pat, 1 - smoothstep(0.022, 0.012, r) * 0.0);
      // Ogee medallion: a double ring around the rosette.
      const med = Math.hypot(ax / 0.34, ay / 0.44);
      pat = Math.max(pat, smoothstep(0.07, 0.025, Math.abs(med - 1)));
      pat = Math.max(pat, smoothstep(0.045, 0.02, Math.abs(med - 0.66)) * 0.85);
      // Curved scroll leaves left and right.
      const leaf = Math.abs(ay - (0.37 - 1.0 * ax * ax));
      pat = Math.max(pat, smoothstep(0.045, 0.014, leaf) * smoothstep(0.46, 0.32, ax) * smoothstep(0.06, 0.12, ax) * 0.92);
      // Corner buds that join the neighbouring motifs.
      const cr = Math.hypot(0.5 - ax, 0.5 - ay);
      pat = Math.max(pat, smoothstep(0.075, 0.04, cr) * 0.9);
      // Small diamond dots on the diagonals.
      const dd = Math.abs(ax - ay * 0.85);
      pat = Math.max(pat, smoothstep(0.022, 0.008, dd) * smoothstep(0.09, 0.04, Math.abs(ay - 0.25)) * 0.75);
      pat *= 0.94;

      const grain = (hash2(px, py, seed + 1) - 0.5) * 0.05;
      const mott = (fbm(u, v, 3, 3, seed + 3) - 0.5) * 0.09;
      let m = 1 + grain + mott;
      // Inked motif: deeper gold with a slightly stronger olive pull.
      const inkR = base[0] * 0.8 + 0.02;
      const inkG = base[1] * 0.78;
      const inkB = base[2] * 0.56;
      let cr2 = base[0] * m;
      let cg2 = base[1] * m;
      let cb2 = base[2] * m;
      cr2 += (inkR - cr2) * pat;
      cg2 += (inkG - cg2) * pat;
      cb2 += (inkB - cb2) * pat;
      // Slight sheen on the embossed motif crest.
      const sheen = pat * (0.5 + 0.5 * Math.sin(r * 90)) * 0.035;
      cr2 += sheen;
      cg2 += sheen * 0.9;
      cb2 += sheen * 0.55;

      // Paper strips: a tone step and a hairline seam every half repeat.
      const strip = Math.floor(u * 2);
      const stripTone = 1 + (hash2(strip, 5, seed) - 0.5) * 0.055;
      cr2 *= stripTone;
      cg2 *= stripTone;
      cb2 *= stripTone;
      const sd = Math.abs(u * 2 - Math.round(u * 2));
      const seam = smoothstep(0.022, 0.006, sd);
      cr2 *= 1 - 0.17 * seam;
      cg2 *= 1 - 0.18 * seam;
      cb2 *= 1 - 0.2 * seam;

      // Damp stains: soft blotches with a darker tide mark.
      const sn = fbm(u + 0.31, v + 0.17, 2, 4, seed + 11);
      const st = smoothstep(0.58, 0.7, sn);
      const ring = smoothstep(0.53, 0.58, sn) * (1 - st);
      const damp = clamp01(st + 0.6 * ring);
      cr2 *= 1 - 0.17 * damp;
      cg2 *= 1 - 0.21 * damp;
      cb2 *= 1 - 0.3 * damp;

      ctx.br[i] = cr2;
      ctx.bg[i] = cg2;
      ctx.bb[i] = cb2;
      ctx.h[i] = 0.45 + 0.17 * pat + 0.025 * grain + 0.05 * seam - 0.02 * damp;
      ctx.ro[i] = 0.86 + 0.06 * grain - 0.12 * st - 0.05 * pat;
    }
  }
  return { ctx, tile: 1.0, spec: 0.12, bump: 0.55, ao: 0.4 };
}

/** Grasscloth / pinstripe wallpaper: vertical fibres, woven bands, seams, stains. */
function genStripe(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const f1 = pnoise(u * 40, v * 3, 40, seed + 1);
      const f2 = pnoise(u * 96, v * 5, 96, seed + 2);
      const f3 = pnoise(u * 18, v * 2, 18, seed + 3);
      const fibre = f1 * 0.45 + f2 * 0.3 + f3 * 0.25;
      const weave = pnoise(u * 6, v * 90, 90, seed + 4);
      const grain = (hash2(px, py, seed + 5) - 0.5) * 0.035;
      let m = 0.83 + 0.34 * (fibre * 0.82 + weave * 0.18) + grain;
      const band = Math.floor(u * 4);
      m *= band & 1 ? 0.955 : 1.03;
      const strip = Math.floor(u * 2);
      m *= 1 + (hash2(strip, 3, seed) - 0.5) * 0.05;
      // Thin pinstripe pair at the centre of each band.
      const bu = u * 4 - band;
      const pin = smoothstep(0.016, 0.004, Math.abs(bu - 0.5));
      m *= 1 - 0.1 * pin;

      let r = base[0] * m;
      let g = base[1] * m;
      let b = base[2] * m;
      // Warm fibre variation: highlights lean cream, lowlights lean brown.
      const warm = (fibre - 0.5) * 0.1;
      r += warm * 0.09;
      g += warm * 0.05;
      b -= warm * 0.02;

      const sd = Math.abs(u * 2 - Math.round(u * 2));
      const seam = smoothstep(0.022, 0.006, sd);
      r *= 1 - 0.18 * seam;
      g *= 1 - 0.19 * seam;
      b *= 1 - 0.21 * seam;

      const sn = fbm(u + 0.13, v + 0.57, 2, 4, seed + 11);
      const st = smoothstep(0.6, 0.72, sn);
      const ring = smoothstep(0.55, 0.6, sn) * (1 - st);
      const damp = clamp01(st + 0.6 * ring);
      r *= 1 - 0.16 * damp;
      g *= 1 - 0.2 * damp;
      b *= 1 - 0.3 * damp;

      ctx.br[i] = r;
      ctx.bg[i] = g;
      ctx.bb[i] = b;
      ctx.h[i] = 0.45 + 0.22 * fibre + 0.05 * weave + 0.04 * seam - 0.02 * pin;
      ctx.ro[i] = 0.84 + 0.05 * grain - 0.1 * st;
    }
  }
  return { ctx, tile: 0.8, spec: 0.1, bump: 0.7, ao: 0.35 };
}

/** Glazed ceramic wall tile (20 cm tiles in a 1.2 m repeat): grout, bevels, glaze, cracks. */
function genTile(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  const TN = 6;
  const g = 0.06;
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const tx = u * TN;
      const ty = v * TN;
      const ix = Math.floor(tx);
      const iy = Math.floor(ty);
      const fx = tx - ix;
      const fy = ty - iy;
      const e = Math.min(fx, 1 - fx, fy, 1 - fy);
      const th = hash2(ix, iy, seed);
      const th2 = hash2(ix, iy, seed + 9);
      if (e < g) {
        const gn = pnoise(u * 96, v * 96, 96, seed + 5);
        const gm = 0.78 + 0.36 * gn + (hash2(px, py, seed + 6) - 0.5) * 0.1;
        ctx.br[i] = (base[0] * 0.42 + 0.42 * 0.58) * gm;
        ctx.bg[i] = (base[1] * 0.42 + 0.4 * 0.58) * gm;
        ctx.bb[i] = (base[2] * 0.42 + 0.36 * 0.58) * gm;
        ctx.h[i] = 0.16 + 0.04 * gn;
        ctx.ro[i] = 0.93;
      } else {
        const cush = smoothstep(g, g + 0.095, e);
        const mott = (fbm(u, v, 9, 3, seed + 21) - 0.5) * 0.055;
        let m = 0.965 + (th - 0.5) * 0.075 + mott;
        // A few tiles are slightly glossier or cloudier than the rest.
        if (th2 < 0.16) m *= 0.955;
        let r = base[0] * m;
        let gg = base[1] * m;
        let b = base[2] * m;
        const edgeDark = (1 - cush) * 0.12;
        r *= 1 - edgeDark;
        gg *= 1 - edgeDark;
        b *= 1 - edgeDark;
        // Grime gathers in the glaze edge next to grout.
        const grime = (1 - smoothstep(g, g + 0.17, e)) * 0.07 * (0.4 + pnoise(u * 70, v * 70, 70, seed + 31));
        r = mix(r, r * 0.82, grime * 1.6);
        gg = mix(gg, gg * 0.82, grime * 1.6);
        b = mix(b, b * 0.76, grime * 1.6);
        let crack = 0;
        if (th2 > 0.9) {
          const slope = th < 0.5 ? 0.9 : -0.7;
          const cd = Math.abs(fx - 0.5 - (fy - 0.5) * slope + (th - 0.5) * 0.3);
          crack = smoothstep(0.02, 0.004, cd) * smoothstep(0.05, 0.12, fy) * smoothstep(0.95, 0.88, fy);
          r *= 1 - 0.28 * crack;
          gg *= 1 - 0.28 * crack;
          b *= 1 - 0.3 * crack;
        }
        ctx.br[i] = r;
        ctx.bg[i] = gg;
        ctx.bb[i] = b;
        ctx.h[i] = 0.4 + 0.4 * cush + 0.03 * mott - 0.12 * crack;
        ctx.ro[i] = 0.11 + 0.1 * th2 + 0.06 * mott + 0.2 * (1 - cush) + 0.4 * crack;
      }
    }
  }
  return { ctx, tile: 1.2, spec: 0.82, bump: 1.05, ao: 0.45 };
}

/** Painted cinderblock: running bond, recessed mortar, roller stipple, chips, grime, cracks. */
function genBlock(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const tx = u * 4;
      const ty = v * 8;
      const row = Math.floor(ty);
      const off = row & 1 ? 0.5 : 0;
      const cx = tx + off;
      const col = Math.floor(cx);
      const fx = cx - col;
      const fy = ty - row;
      const jw = 0.03;
      const jh = 0.065;
      const dj = Math.min(Math.min(fx, 1 - fx) / jw, Math.min(fy, 1 - fy) / jh);
      const bev = smoothstep(0.55, 1.9, dj);
      const bh = hash2(col, row, seed);
      const bh2 = hash2(col, row, seed + 7);
      const stip = pnoise(u * 110, v * 110, 110, seed + 2) - 0.5;
      const fine = hash2(px, py, seed + 3) - 0.5;
      const mott = fbm(u, v, 4, 3, seed + 4) - 0.5;
      const dampN = fbm(u + 0.2, v + 0.6, 2, 4, seed + 12);
      const damp = smoothstep(0.57, 0.7, dampN);
      const streak = smoothstep(0.6, 0.78, pnoise(u * 44, v * 2.5, 44, seed + 8));
      const nearJoint = 1 - smoothstep(0.1, 0.95, dj);
      // Paint chips exposed at the edges of blocks.
      const chipN = fbm(u + 0.23, v + 0.71, 9, 3, seed + 6);
      const chip = smoothstep(0.63, 0.7, chipN) * (1 - smoothstep(0.3, 0.85, bev)) * bev;
      let crack = 0;
      if (bh2 < 0.1) {
        const cd = Math.abs(fx - 0.5 + (fy - 0.5) * 0.55 - (bh - 0.5) * 0.35);
        crack = smoothstep(0.026, 0.006, cd) * smoothstep(0.06, 0.16, fy) * smoothstep(0.94, 0.84, fy);
      }

      let r: number;
      let g: number;
      let b: number;
      let h: number;
      let ro: number;
      if (dj < 0.55) {
        // Mortar joint: same paint family, greyer and a tone darker, granular.
        const mn = 0.74 + 0.26 * pnoise(u * 92, v * 92, 92, seed + 14) + fine * 0.07;
        r = (base[0] * 0.7 + 0.42 * 0.3) * mn;
        g = (base[1] * 0.7 + 0.41 * 0.3) * mn;
        b = (base[2] * 0.7 + 0.38 * 0.3) * mn;
        h = 0.22 + 0.04 * mn;
        ro = 0.93;
      } else {
        let m = 0.95 + (bh - 0.5) * 0.055 + stip * 0.08 + fine * 0.03 + mott * 0.08;
        r = base[0] * m;
        g = base[1] * m;
        b = base[2] * m;
        // Paint edge bevel: darker line where the block meets the joint.
        const edge = (1 - bev) * 0.075;
        r *= 1 - edge;
        g *= 1 - edge;
        b *= 1 - edge;
        // Grime and damp streaks running down from joints.
        const gr = clamp01(streak * nearJoint * 0.9 + nearJoint * 0.08 + damp * 0.5);
        r *= 1 - 0.12 * gr;
        g *= 1 - 0.14 * gr;
        b *= 1 - 0.2 * gr;
        // Chip: bare concrete grey.
        r = mix(r, 0.52, chip * 0.85);
        g = mix(g, 0.51, chip * 0.85);
        b = mix(b, 0.48, chip * 0.85);
        r *= 1 - 0.24 * crack;
        g *= 1 - 0.24 * crack;
        b *= 1 - 0.25 * crack;
        h = 0.3 + 0.24 * bev + 0.035 * stip + 0.02 * mott - 0.1 * chip - 0.12 * crack;
        ro = 0.56 + (bh - 0.5) * 0.08 + 0.05 * mott - 0.14 * damp + 0.3 * chip + 0.3 * crack;
      }
      ctx.br[i] = r;
      ctx.bg[i] = g;
      ctx.bb[i] = b;
      ctx.h[i] = h;
      ctx.ro[i] = ro;
    }
  }
  return { ctx, tile: 1.6, spec: 0.3, bump: 1.0, ao: 0.25 };
}

/** Small glossy pool mosaic (10 cm tiles in a 0.8 m repeat): dome glaze, mildew grout, wet film. */
function genPoolTile(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  const TN = 8;
  const g = 0.06;
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const tx = u * TN;
      const ty = v * TN;
      const ix = Math.floor(tx);
      const iy = Math.floor(ty);
      const fx = tx - ix;
      const fy = ty - iy;
      const e = Math.min(fx, 1 - fx, fy, 1 - fy);
      const th = hash2(ix, iy, seed);
      const th2 = hash2(ix, iy, seed + 5);
      const wet = smoothstep(0.52, 0.66, fbm(u + 0.37, v + 0.19, 2, 4, seed + 15));
      if (e < g) {
        const gn = pnoise(u * 100, v * 100, 100, seed + 4);
        const mildew = hash2(px, py, seed + 6) < 0.05 ? 0.72 : 1;
        const gm = (0.8 + 0.28 * gn) * mildew;
        ctx.br[i] = (base[0] * 0.5 + 0.45 * 0.5) * gm;
        ctx.bg[i] = (base[1] * 0.5 + 0.44 * 0.5) * gm;
        ctx.bb[i] = (base[2] * 0.5 + 0.4 * 0.5) * gm;
        ctx.h[i] = 0.14 + 0.03 * gn;
        ctx.ro[i] = 0.86 - 0.4 * wet;
      } else {
        const cush = smoothstep(g, 0.3, e);
        const dome = Math.pow(cush, 0.72);
        const haze = (fbm(u, v, 6, 3, seed + 8) - 0.5) * 0.06;
        let m = 0.965 + (th - 0.5) * 0.065 + haze;
        let r = base[0] * m;
        let gg = base[1] * m;
        let b = base[2] * m;
        // Accent tiles: a share are deeper aqua / blue.
        if (th2 < 0.24) {
          const l = base[1] * 0.5 + base[2] * 0.5;
          r = mix(r, l * 0.74, 0.55);
          gg = mix(gg, l * 0.92, 0.55);
          b = mix(b, l * 1.0, 0.55);
        }
        const edgeDark = (1 - cush) * 0.15;
        r *= 1 - edgeDark;
        gg *= 1 - edgeDark;
        b *= 1 - edgeDark;
        // Mineral scale: pale chalky film.
        const scale = smoothstep(0.62, 0.76, fbm(u + 0.5, v + 0.1, 5, 3, seed + 18)) * 0.12;
        r = mix(r, 0.9, scale);
        gg = mix(gg, 0.9, scale);
        b = mix(b, 0.88, scale);
        ctx.br[i] = r;
        ctx.bg[i] = gg;
        ctx.bb[i] = b;
        ctx.h[i] = 0.3 + 0.5 * dome + 0.02 * haze;
        ctx.ro[i] = 0.055 + 0.08 * th + 0.22 * (1 - cush) + 0.2 * scale;
        ctx.ro[i] *= 1 - 0.45 * wet;
      }
    }
  }
  return { ctx, tile: 0.8, spec: 0.95, bump: 1.15, ao: 0.45 };
}

/** Poured concrete wall: mottling, pores, form tie holes, panel seams, drips, efflorescence, cracks. */
function genConcreteWall(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const n1 = fbm(u, v, 3, 5, seed);
      const n2 = fbm(u + 0.4, v + 0.2, 11, 3, seed + 2);
      const fine = hash2(px, py, seed + 3) - 0.5;
      const p = pnoise(u * 96, v * 96, 96, seed + 6);
      const pore = smoothstep(0.13, 0.055, p);
      const pore2 = smoothstep(0.15, 0.06, pnoise(u * 52, v * 52, 52, seed + 7));
      // Form tie holes on a 1 m grid.
      const lx = ((u * 2) % 1) - 0.5;
      const ly = ((v * 2) % 1) - 0.5;
      const tr = Math.hypot(lx, ly);
      const hole = smoothstep(0.034, 0.017, tr);
      const rust = smoothstep(0.08, 0.032, tr) * (1 - hole);
      // Formwork panel lines.
      const su = Math.abs(u * 2 - Math.round(u * 2)) * 0.5;
      const sv = Math.abs(v * 2 - Math.round(v * 2)) * 0.5;
      const seam = Math.max(smoothstep(0.011, 0.002, su), smoothstep(0.011, 0.002, sv));
      // Drips and damp patches.
      const drip = smoothstep(0.58, 0.76, pnoise(u * 36, v * 2.2, 36, seed + 17));
      const damp = smoothstep(0.55, 0.68, fbm(u + 0.17, v + 0.43, 2, 4, seed + 13));
      const eff = smoothstep(0.63, 0.74, fbm(u + 0.5, v + 0.1, 3, 4, seed + 19));
      // Hairline crack: one wavy vertical line with a short diagonal branch.
      const cxw = 0.5 + 0.075 * Math.sin(v * Math.PI * 2) + 0.07 * (pnoise(v * 4 + 0.5, 0.5, 4, seed + 23) - 0.5);
      const cwin = smoothstep(0.03, 0.16, v) * smoothstep(0.97, 0.84, v);
      const crackMain = smoothstep(0.0065, 0.0015, Math.abs(u - cxw)) * cwin;
      const bx = 0.5 + 0.2 * (v - 0.5) + 0.05;
      const bwin = smoothstep(0.44, 0.52, v) * smoothstep(0.72, 0.6, v);
      const crackBr = smoothstep(0.0055, 0.0015, Math.abs(u - bx)) * bwin * 0.8;
      const crack = Math.max(crackMain, crackBr);

      let m = 0.74 + 0.36 * n1 + 0.16 * n2 + fine * 0.045;
      let r = base[0] * m;
      let g = base[1] * m;
      let b = base[2] * m;
      // Cool grey / warm grey drift.
      const drift = (n1 - 0.5) * 0.1;
      r *= 1 + drift * 0.4;
      b *= 1 + drift * 0.9;
      r *= 1 - 0.26 * pore - 0.15 * pore2;
      g *= 1 - 0.26 * pore - 0.15 * pore2;
      b *= 1 - 0.26 * pore - 0.15 * pore2;
      r *= 1 - 0.5 * hole;
      g *= 1 - 0.5 * hole;
      b *= 1 - 0.5 * hole;
      r = mix(r, r * 1.0 + 0.01, rust * 0.32);
      g = mix(g, g * 0.9, rust * 0.32);
      b = mix(b, b * 0.78, rust * 0.32);
      r = mix(r, r * 0.84, seam);
      g = mix(g, g * 0.84, seam);
      b = mix(b, b * 0.85, seam);
      r *= 1 - 0.11 * drip - 0.12 * damp;
      g *= 1 - 0.12 * drip - 0.14 * damp;
      b *= 1 - 0.14 * drip - 0.18 * damp;
      r = mix(r, r + 0.09, eff);
      g = mix(g, g + 0.09, eff);
      b = mix(b, b + 0.085, eff);
      r *= 1 - 0.3 * crack;
      g *= 1 - 0.3 * crack;
      b *= 1 - 0.3 * crack;

      ctx.br[i] = r;
      ctx.bg[i] = g;
      ctx.bb[i] = b;
      ctx.h[i] = 0.5 + 0.08 * (n2 - 0.5) - 0.28 * pore - 0.14 * pore2 - 0.16 * seam - 0.55 * hole - 0.22 * crack + 0.03 * eff;
      ctx.ro[i] = 0.86 - 0.18 * n1 - 0.26 * damp + 0.05 * eff + 0.06 * pore;
    }
  }
  return { ctx, tile: 2.0, spec: 0.15, bump: 0.75, ao: 0.45 };
}

/* ------------------------------------------------------------------ */
/* Floor materials                                                     */
/* ------------------------------------------------------------------ */

/** Damp commercial carpet tile: fibres, pile seams, damp stains, worn paths. */
function genCarpet(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  const TN = 4;
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const tx = u * TN;
      const ty = v * TN;
      const ix = Math.floor(tx);
      const iy = Math.floor(ty);
      const fx = tx - ix;
      const fy = ty - iy;
      const e = Math.min(fx, 1 - fx, fy, 1 - fy);
      const seam = smoothstep(0.028, 0.0, e);
      const th = hash2(ix, iy, seed);
      const f1 = pnoise(u * 110, v * 16, 110, seed + 1);
      const f2 = pnoise(u * 28, v * 36, 28, seed + 2);
      const f3 = pnoise(u * 150, v * 150, 150, seed + 3);
      const speck = hash2(px, py, seed + 4);
      const fib = f1 * 0.42 + f2 * 0.27 + f3 * 0.19 + speck * 0.12;

      let m = 0.84 + 0.34 * fib;
      m *= 1 + (th - 0.5) * 0.05;
      // Alternating tile pile direction: a slight tone flip, not a checkerboard.
      m *= (ix + iy) & 1 ? 1.01 : 0.992;

      // Damp patches with a faint tide mark.
      const sn = fbm(u + 0.2, v + 0.4, 3, 4, seed + 7);
      const st = smoothstep(0.6, 0.73, sn);
      const ring = smoothstep(0.56, 0.6, sn) * (1 - st);
      const damp = clamp01(st + 0.4 * ring);
      m *= 1 - 0.12 * damp;
      m *= 1 + 0.05 * smoothstep(0.63, 0.74, fbm(u + 0.6, v + 0.15, 4, 3, seed + 9)) * (1 - damp);
      m *= 1 - 0.13 * seam;

      let r = base[0] * m;
      let g = base[1] * m;
      let b = base[2] * m;
      g *= 1 - 0.1 * damp;
      b *= 1 - 0.24 * damp;
      r *= 1 + 0.05 * fib * (1 - damp);
      ctx.br[i] = r;
      ctx.bg[i] = g;
      ctx.bb[i] = b;
      ctx.h[i] = 0.44 + (fib - 0.5) * 0.38 + speck * 0.06 - seam * 0.38 - damp * 0.05;
      ctx.ro[i] = 0.96 - 0.32 * damp - 0.05 * (fib - 0.5);
    }
  }
  return { ctx, tile: 2.0, spec: 0.06, bump: 0.85, ao: 0.3 };
}

/** Vinyl composition tile: composite flecks, marble mottling, seams, scuffs, patchy wax sheen. */
function genVinyl(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  const TN = 4;
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const tx = u * TN;
      const ty = v * TN;
      const ix = Math.floor(tx);
      const iy = Math.floor(ty);
      const fx = tx - ix;
      const fy = ty - iy;
      const e = Math.min(fx, 1 - fx, fy, 1 - fy);
      const seam = smoothstep(0.026, 0.004, e);
      const th = hash2(ix, iy, seed);
      const th2 = hash2(ix, iy, seed + 15);
      const mottle = (fbm(u + 0.13, v + 0.37, 5, 4, seed + 2) - 0.5) * 0.08;
      const fleck1 = pnoise(u * 70, v * 70, 70, seed + 3);
      const fleck2 = pnoise(u * 124, v * 124, 124, seed + 4);
      const fl = smoothstep(0.62, 0.72, fleck1) * 0.7 + smoothstep(0.64, 0.74, fleck2) * 0.5;
      const darkF = smoothstep(0.38, 0.28, fleck1) * 0.6 + smoothstep(0.36, 0.26, fleck2) * 0.3;
      // Long, faint scratches (abrasion) and a patchy wax layer.
      const sw = fbm(u * 1.2, v * 1.2, 6, 3, seed + 8);
      const sl = Math.abs(((u * 3 + v * 0.7) % 1) - 0.5);
      const scuff = smoothstep(0.012, 0.002, sl) * smoothstep(0.55, 0.68, sw);
      const dn = smoothstep(0.56, 0.72, fbm(u + 0.33, v + 0.11, 3, 4, seed + 11));
      const wax = fbm(u, v, 4, 3, seed + 5);

      let m = 0.96 + (th - 0.5) * 0.06 + mottle + 0.07 * fl - 0.075 * darkF;
      // The odd replacement tile is a slightly different batch.
      if (th2 < 0.09) m *= 1.045;
      m *= 1 - 0.05 * dn;
      m *= 1 + 0.07 * scuff;
      m *= 1 - 0.17 * seam;
      ctx.br[i] = base[0] * m;
      ctx.bg[i] = base[1] * m * (1 - 0.03 * fl);
      ctx.bb[i] = base[2] * m * (1 - 0.05 * dn);
      ctx.h[i] = 0.5 + (fleck2 - 0.5) * 0.04 - seam * 0.42 + scuff * 0.04;
      ctx.ro[i] = 0.3 + (wax - 0.5) * 0.2 + 0.12 * dn + 0.22 * scuff - 0.05 * fl + 0.3 * seam;
    }
  }
  return { ctx, tile: 2.0, spec: 0.5, bump: 0.4, ao: 0.3 };
}

/** Pool floor tile: glossy 20 cm ceramic, accent tiles, mineral haze, puddles. */
function genTileFloor(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  const TN = 6;
  const g = 0.055;
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const tx = u * TN;
      const ty = v * TN;
      const ix = Math.floor(tx);
      const iy = Math.floor(ty);
      const fx = tx - ix;
      const fy = ty - iy;
      const e = Math.min(fx, 1 - fx, fy, 1 - fy);
      const th = hash2(ix, iy, seed);
      const th2 = hash2(ix, iy, seed + 5);
      const wet = smoothstep(0.53, 0.65, fbm(u + 0.15, v + 0.45, 2, 4, seed + 9));
      if (e < g) {
        const gn = pnoise(u * 96, v * 96, 96, seed + 5);
        const gm = (0.8 + 0.3 * gn) * (wet > 0.5 ? 0.88 : 1);
        ctx.br[i] = (base[0] * 0.5 + 0.45 * 0.5) * gm;
        ctx.bg[i] = (base[1] * 0.5 + 0.45 * 0.5) * gm;
        ctx.bb[i] = (base[2] * 0.5 + 0.42 * 0.5) * gm;
        ctx.h[i] = 0.16 + 0.03 * gn;
        ctx.ro[i] = 0.82 - 0.5 * wet;
      } else {
        const cush = smoothstep(g, g + 0.1, e);
        const mott = (fbm(u, v, 8, 3, seed + 21) - 0.5) * 0.06;
        // Soft caustic-like light drift across the floor.
        const caust = (fbm(u + 0.3, v + 0.7, 5, 3, seed + 4) - 0.5) * 0.07;
        let m = 0.96 + (th - 0.5) * 0.08 + mott + caust;
        let r = base[0] * m;
        let gg = base[1] * m;
        let b = base[2] * m;
        if (th2 < 0.3) {
          const d = 0.35 + 0.3 * hash2(ix, iy, seed + 6);
          r = mix(r, base[2] * 0.72, d);
          gg = mix(gg, base[2] * 0.92, d);
          b = mix(b, base[2] * 1.06, d);
        }
        const edgeDark = (1 - cush) * 0.14;
        r *= 1 - edgeDark;
        gg *= 1 - edgeDark;
        b *= 1 - edgeDark;
        // Wet film darkens and saturates the tile.
        r *= 1 - 0.1 * wet;
        gg *= 1 - 0.07 * wet;
        b *= 1 - 0.04 * wet;
        // Mineral scale near grout.
        const scale = smoothstep(0.6, 0.74, fbm(u + 0.5, v + 0.2, 6, 3, seed + 12)) * 0.1;
        r = mix(r, 0.88, scale);
        gg = mix(gg, 0.9, scale);
        b = mix(b, 0.9, scale);
        ctx.br[i] = r;
        ctx.bg[i] = gg;
        ctx.bb[i] = b;
        ctx.h[i] = 0.3 + 0.5 * cush + 0.03 * mott;
        ctx.ro[i] = (0.08 + 0.07 * th + 0.25 * (1 - cush) + 0.2 * scale) * (1 - 0.72 * wet);
      }
    }
  }
  return { ctx, tile: 1.2, spec: 0.92, bump: 1.1, ao: 0.45 };
}

/** Artificial turf: dense blades, colour ramp, infill specks, seams, worn patches. */
function genGrass(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const b1 = pnoise(u * 130, v * 7, 130, seed + 1);
      const b2 = pnoise(u * 9, v * 120, 120, seed + 2);
      const b3 = pnoise(u * 64, v * 64, 64, seed + 3);
      const b4 = pnoise(u * 30, v * 30, 30, seed + 4);
      const g = b1 * 0.42 + b2 * 0.17 + b3 * 0.28 + b4 * 0.13;
      const t = clamp01((g - 0.5) * 2.6 + 0.5);
      const spk = smoothstep(0.8, 0.93, hash2(px, py, seed + 6));
      let r = mix(base[0] * 0.66, base[0] * 1.13, t) + 0.03 * t + spk * 0.05;
      let gg = mix(base[1] * 0.72, base[1] * 1.1, t) + spk * 0.045;
      let b = mix(base[2] * 0.66, base[2] * 1.04, t) + spk * 0.035;
      // Worn, flattened, slightly brown patches.
      const wn = smoothstep(0.6, 0.72, fbm(u + 0.4, v + 0.3, 3, 3, seed + 8));
      r *= 1 - 0.03 * wn;
      gg *= 1 - 0.08 * wn;
      b *= 1 - 0.09 * wn;
      // Turf seams every half repeat.
      const su = Math.abs(u - Math.round(u)) * 2;
      const sv = Math.abs(v - Math.round(v)) * 2;
      const seam = Math.max(smoothstep(0.02, 0.004, su), smoothstep(0.012, 0.002, sv));
      r *= 1 - 0.22 * seam;
      gg *= 1 - 0.24 * seam;
      b *= 1 - 0.24 * seam;
      ctx.br[i] = r;
      ctx.bg[i] = gg;
      ctx.bb[i] = b;
      ctx.h[i] = 0.45 + (g - 0.5) * 0.62 - seam * 0.3 - wn * 0.08;
      ctx.ro[i] = 0.97 - 0.05 * g;
    }
  }
  return { ctx, tile: 1.5, spec: 0.04, bump: 0.95, ao: 0.25 };
}

/** Sealed concrete floor: aggregate, saw-cut joints, oil / damp stains, scuffs, hairline cracks. */
function genConcreteFloor(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const n1 = fbm(u, v, 3, 5, seed);
      const n2 = fbm(u + 0.3, v + 0.6, 10, 3, seed + 2);
      const fine = hash2(px, py, seed + 3) - 0.5;
      const ag = pnoise(u * 80, v * 80, 80, seed + 5);
      const pebL = smoothstep(0.72, 0.82, ag);
      const pebD = smoothstep(0.28, 0.18, ag);
      const p = pnoise(u * 100, v * 100, 100, seed + 6);
      const pore = smoothstep(0.125, 0.05, p);
      // Saw-cut expansion joints on the repeat edge.
      const su = Math.abs(u - Math.round(u));
      const sv = Math.abs(v - Math.round(v));
      const joint = Math.max(smoothstep(0.011, 0.002, su), smoothstep(0.011, 0.002, sv));
      // Damp / oil stains with darker tide rings.
      const sn = fbm(u + 0.25, v + 0.6, 3, 4, seed + 7);
      const st = smoothstep(0.58, 0.7, sn);
      const ring = smoothstep(0.53, 0.58, sn) * (1 - st);
      const damp = clamp01(st + 0.55 * ring);
      // Scuffs and a hairline crack (one wavy line with a short branch).
      const scuff = smoothstep(0.66, 0.76, fbm(u * 1.1 + 0.3, v * 1.1 + 0.2, 7, 3, seed + 9));
      const cxw = 0.42 + 0.08 * Math.sin(v * Math.PI * 2) + 0.08 * (pnoise(v * 4 + 0.5, 0.5, 4, seed + 23) - 0.5);
      const cwin = smoothstep(0.04, 0.18, v) * smoothstep(0.94, 0.8, v);
      const crackMain = smoothstep(0.006, 0.0015, Math.abs(u - cxw)) * cwin;
      const bx = 0.42 - 0.22 * (v - 0.42) + 0.06;
      const bwin = smoothstep(0.36, 0.44, v) * smoothstep(0.66, 0.54, v);
      const crackBr = smoothstep(0.005, 0.0015, Math.abs(u - bx)) * bwin * 0.8;
      const crack = Math.max(crackMain, crackBr);

      let m = 0.83 + 0.24 * n1 + 0.1 * n2 + fine * 0.04 + 0.07 * pebL - 0.08 * pebD;
      let r = base[0] * m;
      let g = base[1] * m;
      let b = base[2] * m;
      const drift = (n1 - 0.5) * 0.1;
      r *= 1 + drift * 0.4;
      b *= 1 + drift * 0.85;
      r *= 1 - 0.35 * pore;
      g *= 1 - 0.35 * pore;
      b *= 1 - 0.35 * pore;
      r *= 1 - 0.24 * joint - 0.07 * scuff - 0.25 * crack;
      g *= 1 - 0.24 * joint - 0.07 * scuff - 0.25 * crack;
      b *= 1 - 0.24 * joint - 0.06 * scuff - 0.26 * crack;
      r *= 1 - 0.16 * damp;
      g *= 1 - 0.17 * damp;
      b *= 1 - 0.18 * damp;

      ctx.br[i] = r;
      ctx.bg[i] = g;
      ctx.bb[i] = b;
      ctx.h[i] = 0.5 + 0.07 * (n2 - 0.5) - 0.2 * pore - 0.34 * joint + 0.05 * pebL - 0.2 * crack;
      const dry = 0.41 + 0.24 * (n1 - 0.5) + 0.12 * (n2 - 0.5) + 0.3 * joint + 0.16 * scuff + 0.35 * crack;
      ctx.ro[i] = mix(dry, 0.13, clamp01(damp * 1.15));
    }
  }
  return { ctx, tile: 2.0, spec: 0.46, bump: 0.55, ao: 0.35 };
}

/* ------------------------------------------------------------------ */
/* Ceiling material                                                    */
/* ------------------------------------------------------------------ */

/** Suspended acoustic tile ceiling: 2 x 2 fissured tiles, T-bar grid, water stain rings. */
function genDropCeiling(N: number, base: RGB, seed: number): Built {
  const ctx = newCtx(N);
  const TN = 2;
  const bar = 0.03;
  // Painted steel grid: clearly lighter than the tile, so the grid reads without heavy lines.
  const barR = mix(base[0], 0.86, 0.72);
  const barG = mix(base[1], 0.85, 0.72);
  const barB = mix(base[2], 0.81, 0.72);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const tx = u * TN;
      const ty = v * TN;
      const ix = Math.floor(tx);
      const iy = Math.floor(ty);
      const fx = tx - ix;
      const fy = ty - iy;
      const e = Math.min(fx, 1 - fx, fy, 1 - fy);
      if (e < bar) {
        // T-bar: painted metal with a soft crown and a dust line on its edges.
        const bt = e / bar;
        const edge = 1 - Math.abs(bt * 2 - 1);
        const bm = 0.9 + 0.12 * edge - 0.06 * pnoise(u * 8, v * 8, 8, seed + 40);
        ctx.br[i] = barR * bm;
        ctx.bg[i] = barG * bm;
        ctx.bb[i] = barB * bm;
        ctx.h[i] = 0.42 + 0.08 * bt;
        ctx.ro[i] = 0.5 + 0.1 * pnoise(u * 30, v * 30, 30, seed + 41);
      } else {
        const th = hash2(ix, iy, seed);
        const th2 = hash2(ix, iy, seed + 5);
        const f1 = pnoise(u * 24, v * 24, 24, seed + 2);
        const f2 = pnoise(u * 56, v * 56, 56, seed + 3);
        const f3 = pnoise(u * 120, v * 120, 120, seed + 4);
        const fine = hash2(px, py, seed + 6) - 0.5;
        const fis = smoothstep(0.62, 0.78, f1) + smoothstep(0.64, 0.8, f2) * 0.8;
        const pin = smoothstep(0.24, 0.11, f3);
        let m = 0.965 + (th - 0.5) * 0.045 + fine * 0.025;
        // Fine fissures and pin holes (low contrast: acoustic board, not marble).
        m *= 1 - 0.05 * clamp01(fis) - 0.045 * pin;
        // The tile sits in the grid flange: a soft groove shadow next to the T-bar.
        const cush = smoothstep(bar, bar + 0.06, e);
        m *= 0.8 + 0.2 * cush;
        let r = base[0] * m;
        let g = base[1] * m;
        let b = base[2] * m;
        // Water stains on a few tiles: small tan disc with a darker ring.
        let stain = 0;
        if (th2 < 0.16) {
          const sxp = 0.3 + 0.4 * hash2(ix, iy, seed + 11);
          const syp = 0.3 + 0.4 * hash2(ix, iy, seed + 12);
          const rad = Math.hypot(fx - sxp, fy - syp);
          const R = 0.07 + 0.07 * hash2(ix, iy, seed + 13);
          const inside = smoothstep(R, R - 0.03, rad);
          const ring = smoothstep(R + 0.03, R, rad) * smoothstep(R - 0.045, R, rad);
          stain = inside * 0.4 + ring * 0.6;
          r *= 1 - 0.07 * stain;
          g *= 1 - 0.11 * stain;
          b *= 1 - 0.2 * stain;
        }
        ctx.br[i] = r;
        ctx.bg[i] = g;
        ctx.bb[i] = b;
        ctx.h[i] = 0.56 + (f3 - 0.5) * 0.06 - pin * 0.06 - clamp01(fis) * 0.04;
        ctx.ro[i] = 0.95 - 0.2 * stain;
      }
    }
  }
  return { ctx, tile: 1.2, spec: 0.08, bump: 0.85, ao: 0.35 };
}

const cushion = (t: number): number => t * t * (3 - 2 * t);

/* ------------------------------------------------------------------ */
/* Texture selection and cache                                         */
/* ------------------------------------------------------------------ */

const CACHE = new Map<string, SurfaceTexture>();
const N = 128;

/** Map an arbitrary kit pattern (+ surface kind) onto one of the generators. */
function generatorFor(pattern: string, kind: SurfaceKind): (N: number, base: RGB, seed: number) => Built {
  if (kind === 'ceil') return genDropCeiling;
  if (kind === 'wall') {
    switch (pattern) {
      case 'floral':
        return genFloral;
      case 'stripe':
        return genStripe;
      case 'tile':
        return genTile;
      case 'block':
        return genBlock;
      case 'pooltile':
        return genPoolTile;
      case 'concrete':
      default:
        return genConcreteWall;
    }
  }
  switch (pattern) {
    case 'carpet':
      return genCarpet;
    case 'vinyl':
      return genVinyl;
    case 'tile':
      return genPoolTileFloor;
    case 'grass':
      return genGrass;
    case 'concrete':
    default:
      return genConcreteFloor;
  }
}

function genPoolTileFloor(n: number, base: RGB, seed: number): Built {
  return genTileFloor(n, base, seed);
}

/** Get (or build once) the texture for a kit surface. Deterministic for id + colour + pattern. */
export function getSurfaceTexture(def: SurfaceDefLike, kind: SurfaceKind): SurfaceTexture {
  const key = `${kind}|${def.id}|${def.color}|${def.pattern}`;
  const hit = CACHE.get(key);
  if (hit) return hit;
  let seed = kind === 'wall' ? 11 : kind === 'floor' ? 47 : 83;
  for (let i = 0; i < def.id.length; i++) seed = (Math.imul(seed, 31) + def.id.charCodeAt(i)) | 0;
  const base = hexToRgb01(def.color);
  const tex = pack(generatorFor(def.pattern, kind)(N, base, seed));
  // Pool walls run tile to the floor; everything else gets a painted or rubber baseboard.
  tex.skirt = kind === 'wall' && def.pattern === 'pooltile' ? 0.18 : 1;
  CACHE.set(key, tex);
  return tex;
}

/** Number of generated base textures (for tests / debugging). */
export function textureCacheSize(): number {
  return CACHE.size;
}
