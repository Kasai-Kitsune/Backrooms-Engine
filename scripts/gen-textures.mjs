#!/usr/bin/env node
// Offline PBR texture generator for the Backrooms Engine walk renderer.
//
// Patterns that Poly Haven does not carry (damask wallpaper, grasscloth wallpaper, painted
// cinderblock, acoustic drop ceiling, artificial turf) are generated here as neutral-albedo PBR
// sets: albedo (sRGB, neutral base so the renderer can tint it to each kit colour), an OpenGL
// tangent-space normal map derived from a height field, and an ORM map (R = AO, G = roughness,
// B = metal = 0). Output is 1024x1024 JPEG (512x512 for `micro`).
//
// Usage: node scripts/gen-textures.mjs [floral stripe cinderblock dropceil turf micro]
// Deterministic: every set uses fixed seeds. Requires `ffmpeg` on PATH (JPEG encoding only).

import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'public', 'tex', 'gen');
mkdirSync(OUT, { recursive: true });

/* ------------------------------------------------------------------ */
/* Deterministic noise                                                 */
/* ------------------------------------------------------------------ */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const mix = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => {
  if (a === b) return x < a ? 0 : 1;
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

const hash2 = (x, y, seed) => {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
};

/** Smooth value noise on a wrapping integer lattice (period in lattice cells). */
const pnoise = (x, y, period, seed) => {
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
const fbm = (u, v, freq, octaves, seed, gain = 0.5) => {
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

/* ------------------------------------------------------------------ */
/* Set builders                                                        */
/* ------------------------------------------------------------------ */

const newSet = (N) => ({
  N,
  br: new Float32Array(N * N),
  bg: new Float32Array(N * N),
  bb: new Float32Array(N * N),
  h: new Float32Array(N * N),
  ro: new Float32Array(N * N),
});

/** Yellow / cream damask wallpaper: half-drop floral medallion, paper strips, seams, damp. */
function genFloral(N) {
  const seed = 11;
  const baseR = 0.8;
  const baseG = 0.8;
  const baseB = 0.8;
  const s = newSet(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u0 = (px + 0.5) / N;
      const v0 = (py + 0.5) / N;
      const i = py * N + px;
      // Slight ink-edge wobble so the print does not read as vector art.
      const wob = (fbm(u0, v0, 16, 2, seed + 31) - 0.5) * 0.0035;
      const u = u0 + wob;
      const v = v0 + wob * 0.7;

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
      const petalR = 0.072 + 0.036 * Math.cos(ang * 4);
      let pat = smoothstep(petalR + 0.014, petalR - 0.008, r);
      // Rosette inner ring and core dot for crisp damask detail.
      pat = Math.max(pat, smoothstep(0.034, 0.022, Math.abs(r - 0.115)) * 0.85);
      pat = Math.max(pat, smoothstep(0.03, 0.018, r) * 0.95);
      // Ogee medallion: a double ring around the rosette.
      const med = Math.hypot(ax / 0.34, ay / 0.44);
      pat = Math.max(pat, smoothstep(0.055, 0.02, Math.abs(med - 1)));
      pat = Math.max(pat, smoothstep(0.04, 0.016, Math.abs(med - 0.66)) * 0.85);
      pat = Math.max(pat, smoothstep(0.028, 0.012, Math.abs(med - 1.16)) * 0.6);
      // Curved scroll leaves left and right.
      const leaf = Math.abs(ay - (0.37 - 1.0 * ax * ax));
      pat = Math.max(pat, smoothstep(0.04, 0.012, leaf) * smoothstep(0.46, 0.32, ax) * smoothstep(0.06, 0.12, ax) * 0.92);
      // Leaf spine highlight line (embossed vein).
      const vein = Math.max(
        smoothstep(0.012, 0.004, Math.abs(ay - (0.33 - 1.0 * ax * ax))) * smoothstep(0.4, 0.3, ax) * smoothstep(0.08, 0.14, ax),
        0,
      );
      // Corner buds that join the neighbouring motifs.
      const cr = Math.hypot(0.5 - ax, 0.5 - ay);
      pat = Math.max(pat, smoothstep(0.06, 0.028, cr) * 0.9);
      pat = Math.max(pat, smoothstep(0.018, 0.008, Math.abs(cr - 0.105)) * 0.7);
      // Small diamond dots on the diagonals.
      const dd = Math.abs(ax - ay * 0.85);
      pat = Math.max(pat, smoothstep(0.018, 0.006, dd) * smoothstep(0.09, 0.04, Math.abs(ay - 0.25)) * 0.75);
      // Four small diamond accent dots between the medallion rings.
      const dot = Math.hypot(ax - 0.255, ay - 0.255);
      pat = Math.max(pat, smoothstep(0.026, 0.014, dot) * 0.8);
      pat = clamp01(pat * 0.94 - vein * 0.35);

      // Paper: fine grain, mottling, soft vertical paper fibre.
      const grain = (hash2(px, py, seed + 1) - 0.5) * 0.045;
      const mott = (fbm(u0, v0, 3, 3, seed + 3) - 0.5) * 0.09;
      const fibre = (pnoise(u0 * 170, v0 * 9, 170, seed + 5) - 0.5) * 0.035;
      let m = 1 + grain + mott + fibre;
      // Inked motif: deeper gold with a slightly stronger olive pull (relative channel shift).
      const inkR = baseR * 0.8 + 0.02;
      const inkG = baseG * 0.78;
      const inkB = baseB * 0.56;
      let colR = baseR * m;
      let colG = baseG * m;
      let colB = baseB * m;
      // Ink takes the paper grain a little less than the ground.
      colR += (inkR - colR) * pat;
      colG += (inkG - colG) * pat;
      colB += (inkB - colB) * pat;
      // Subtle sheen on the embossed motif crest.
      const sheen = pat * (0.5 + 0.5 * Math.sin(Math.hypot(ax, ay) * 150)) * 0.03;
      colR += sheen;
      colG += sheen * 0.9;
      colB += sheen * 0.55;

      // Paper strips: a tone step and a hairline seam every half repeat.
      const strip = Math.floor(u0 * 2);
      const stripTone = 1 + (hash2(strip, 5, seed) - 0.5) * 0.06;
      colR *= stripTone;
      colG *= stripTone;
      colB *= stripTone;
      const sd = Math.abs(u0 * 2 - Math.round(u0 * 2));
      const seam = smoothstep(0.016, 0.004, sd);
      colR *= 1 - 0.2 * seam;
      colG *= 1 - 0.21 * seam;
      colB *= 1 - 0.23 * seam;
      // Slight lifted paper edge next to the seam.
      const lift = smoothstep(0.045, 0.02, sd) * (1 - seam) * 0.025;
      colR += lift;
      colG += lift;
      colB += lift;

      // Damp stains: soft blotches with a darker tide mark.
      const sn = fbm(u0 + 0.31, v0 + 0.17, 2, 4, seed + 11);
      const st = smoothstep(0.58, 0.7, sn);
      const ring = smoothstep(0.53, 0.58, sn) * (1 - st);
      const damp = clamp01(st + 0.65 * ring);
      colR *= 1 - 0.18 * damp;
      colG *= 1 - 0.22 * damp;
      colB *= 1 - 0.32 * damp;
      // Mildew specks inside the damp patches.
      const mold = smoothstep(0.84, 0.94, pnoise(u0 * 190, v0 * 190, 190, seed + 51)) * smoothstep(0.56, 0.64, sn);
      colR *= 1 - 0.32 * mold;
      colG *= 1 - 0.28 * mold;
      colB *= 1 - 0.34 * mold;
      // A few faint scuffs and a tiny scratch.
      const scuff = smoothstep(0.7, 0.8, fbm(u0 + 0.6, v0 + 0.3, 5, 3, seed + 61)) * 0.06;
      colR += scuff;
      colG += scuff;
      colB += scuff * 0.9;

      s.br[i] = colR;
      s.bg[i] = colG;
      s.bb[i] = colB;
      s.h[i] = 0.42 + 0.2 * pat + 0.022 * grain + 0.03 * fibre + 0.06 * seam - 0.12 * lift - 0.022 * damp - 0.02 * clamp01(mold * 2);
      s.ro[i] = 0.87 + 0.05 * grain - 0.11 * st - 0.08 * pat + 0.03 * fibre;
    }
  }
  return { ...s, bump: 0.62, ao: 0.46 };
}

/** Grasscloth / pinstripe wallpaper: vertical fibres, woven bands, seams, stains. */
function genStripe(N) {
  const seed = 29;
  const baseR = 0.8;
  const baseG = 0.8;
  const baseB = 0.8;
  const s = newSet(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const f1 = pnoise(u * 40, v * 3, 40, seed + 1);
      const f2 = pnoise(u * 96, v * 5, 96, seed + 2);
      const f3 = pnoise(u * 18, v * 2, 18, seed + 3);
      const f4 = pnoise(u * 180, v * 9, 180, seed + 6);
      const fibre = f1 * 0.36 + f2 * 0.26 + f3 * 0.2 + f4 * 0.18;
      const weave = pnoise(u * 6, v * 90, 90, seed + 4);
      const grain = (hash2(px, py, seed + 5) - 0.5) * 0.032;
      let m = 0.82 + 0.36 * (fibre * 0.8 + weave * 0.2) + grain;
      const band = Math.floor(u * 4);
      m *= band & 1 ? 0.955 : 1.03;
      const strip = Math.floor(u * 2);
      m *= 1 + (hash2(strip, 3, seed) - 0.5) * 0.055;
      // Thin pinstripe pair at the centre of each band.
      const bu = u * 4 - band;
      const pin = smoothstep(0.013, 0.003, Math.abs(bu - 0.5));
      const pin2 = smoothstep(0.011, 0.003, Math.abs(bu - 0.455));
      m *= 1 - 0.11 * pin - 0.06 * pin2;

      let r = baseR * m;
      let g = baseG * m;
      let b = baseB * m;
      // Warm fibre variation: highlights lean cream, lowlights lean brown.
      const warm = (fibre - 0.5) * 0.12;
      r += warm * 0.09;
      g += warm * 0.05;
      b -= warm * 0.02;
      // Thicker slub bundles in the weave.
      const slub = smoothstep(0.7, 0.86, pnoise(u * 64, v * 1.5, 64, seed + 7));
      r += slub * 0.03;
      g += slub * 0.028;
      b += slub * 0.02;

      const sd = Math.abs(u * 2 - Math.round(u * 2));
      const seam = smoothstep(0.018, 0.004, sd);
      r *= 1 - 0.2 * seam;
      g *= 1 - 0.21 * seam;
      b *= 1 - 0.23 * seam;

      const sn = fbm(u + 0.13, v + 0.57, 2, 4, seed + 11);
      const st = smoothstep(0.6, 0.72, sn);
      const ring = smoothstep(0.55, 0.6, sn) * (1 - st);
      const damp = clamp01(st + 0.65 * ring);
      r *= 1 - 0.17 * damp;
      g *= 1 - 0.21 * damp;
      b *= 1 - 0.31 * damp;
      const mold = smoothstep(0.85, 0.95, pnoise(u * 200, v * 200, 200, seed + 53)) * smoothstep(0.56, 0.64, sn);
      r *= 1 - 0.3 * mold;
      g *= 1 - 0.27 * mold;
      b *= 1 - 0.33 * mold;

      s.br[i] = r;
      s.bg[i] = g;
      s.bb[i] = b;
      s.h[i] = 0.44 + 0.24 * fibre + 0.05 * weave + 0.05 * seam + 0.03 * slub - 0.025 * pin - 0.012 * pin2 - 0.02 * damp;
      s.ro[i] = 0.85 + 0.05 * grain - 0.1 * st - 0.04 * slub;
    }
  }
  return { ...s, bump: 0.82, ao: 0.4 };
}

/** Painted cinderblock: running bond 4 x 8 blocks per repeat, mortar, stipple, chips, grime. */
function genBlock(N) {
  const seed = 53;
  const baseR = 0.8;
  const baseG = 0.8;
  const baseB = 0.8;
  const s = newSet(N);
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
      const stip2 = pnoise(u * 210, v * 210, 210, seed + 23) - 0.5;
      const fine = hash2(px, py, seed + 3) - 0.5;
      const mott = fbm(u, v, 4, 3, seed + 4) - 0.5;
      const dampN = fbm(u + 0.2, v + 0.6, 2, 4, seed + 12);
      const damp = smoothstep(0.57, 0.7, dampN);
      const streak = smoothstep(0.58, 0.78, pnoise(u * 44, v * 2.5, 44, seed + 8));
      const nearJoint = 1 - smoothstep(0.1, 0.95, dj);
      // Paint chips exposed at the edges of blocks.
      const chipN = fbm(u + 0.23, v + 0.71, 9, 3, seed + 6);
      const chip = smoothstep(0.628, 0.69, chipN) * (1 - smoothstep(0.3, 0.85, bev)) * bev;
      // Occasional pinholes / pitting in the paint coat.
      const pit = smoothstep(0.15, 0.07, pnoise(u * 150, v * 150, 150, seed + 22));
      let crack = 0;
      if (bh2 < 0.075) {
        // Short jagged hairline crack that starts at the mortar joint and wanders partway down.
        const wob =
          (pnoise(fy * 14 + bh * 7, bh * 9, 14, seed + 31) - 0.5) * 0.085 +
          Math.sin(fy * 60 + bh * 17) * 0.011 +
          Math.sin(fy * 19 + bh * 5) * 0.022;
        const cd = Math.abs(fx - 0.3 - bh * 0.35 - (fy - 0.2) * 0.22 + wob);
        crack = smoothstep(0.014, 0.003, cd) * smoothstep(0.07, 0.14, fy) * smoothstep(0.66, 0.44, fy) * (0.7 + 0.3 * pnoise(fx * 34, fy * 34, 34, seed + 32));
      }

      let r;
      let g;
      let b;
      let h;
      let ro;
      if (dj < 0.55) {
        // Mortar joint: same paint family, greyer and a tone darker, granular.
        const mn = 0.72 + 0.26 * pnoise(u * 92, v * 92, 92, seed + 14) + fine * 0.08;
        r = (baseR * 0.7 + 0.42 * 0.3) * mn;
        g = (baseG * 0.7 + 0.41 * 0.3) * mn;
        b = (baseB * 0.7 + 0.38 * 0.3) * mn;
        // Damp mortar wicks water into the joint.
        r *= 1 - 0.1 * damp;
        g *= 1 - 0.11 * damp;
        b *= 1 - 0.14 * damp;
        h = 0.2 + 0.045 * mn;
        ro = 0.93;
      } else {
        let m = 0.95 + (bh - 0.5) * 0.06 + stip * 0.085 + stip2 * 0.05 + fine * 0.028 + mott * 0.09;
        r = baseR * m;
        g = baseG * m;
        b = baseB * m;
        // Paint edge bevel: darker line where the block meets the joint.
        const edge = (1 - bev) * 0.08;
        r *= 1 - edge;
        g *= 1 - edge;
        b *= 1 - edge;
        // Grime and damp streaks running down from joints.
        const gr = clamp01(streak * nearJoint * 0.9 + nearJoint * 0.09 + damp * 0.52);
        r *= 1 - 0.12 * gr;
        g *= 1 - 0.14 * gr;
        b *= 1 - 0.2 * gr;
        r *= 1 - 0.1 * pit;
        g *= 1 - 0.1 * pit;
        b *= 1 - 0.1 * pit;
        // Chip: bare concrete grey.
        r = mix(r, 0.52, chip * 0.85);
        g = mix(g, 0.51, chip * 0.85);
        b = mix(b, 0.48, chip * 0.85);
        r *= 1 - 0.26 * crack;
        g *= 1 - 0.26 * crack;
        b *= 1 - 0.27 * crack;
        h = 0.3 + 0.26 * bev + 0.035 * stip + 0.02 * stip2 + 0.02 * mott - 0.1 * chip - 0.14 * crack - 0.03 * pit;
        ro = 0.56 + (bh - 0.5) * 0.08 + 0.05 * mott - 0.16 * damp + 0.3 * chip + 0.3 * crack + 0.08 * pit;
      }
      s.br[i] = r;
      s.bg[i] = g;
      s.bb[i] = b;
      s.h[i] = h;
      s.ro[i] = ro;
    }
  }
  return { ...s, bump: 1.12, ao: 0.42 };
}

/** Suspended acoustic tile ceiling: 2 x 2 fissured tiles per repeat, T-bar grid, stains. */
function genDropCeiling(N) {
  const seed = 83;
  const baseR = 0.8;
  const baseG = 0.8;
  const baseB = 0.8;
  const s = newSet(N);
  const TN = 2;
  const bar = 0.03;
  // Painted steel grid: clearly lighter than the tile, so the grid reads without heavy lines.
  const barR = mix(baseR, 0.88, 0.72);
  const barG = mix(baseG, 0.87, 0.72);
  const barB = mix(baseB, 0.83, 0.72);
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
        const bm = 0.9 + 0.13 * edge - 0.06 * pnoise(u * 8, v * 8, 8, seed + 40) + (hash2(px, py, seed + 42) - 0.5) * 0.03;
        s.br[i] = barR * bm;
        s.bg[i] = barG * bm;
        s.bb[i] = barB * bm;
        s.h[i] = 0.4 + 0.1 * bt;
        s.ro[i] = 0.47 + 0.1 * pnoise(u * 30, v * 30, 30, seed + 41);
      } else {
        const th = hash2(ix, iy, seed);
        const th2 = hash2(ix, iy, seed + 5);
        const f1 = pnoise(u * 24, v * 24, 24, seed + 2);
        const f2 = pnoise(u * 56, v * 56, 56, seed + 3);
        const f3 = pnoise(u * 120, v * 120, 120, seed + 4);
        const f4 = pnoise(u * 230, v * 230, 230, seed + 24);
        const fine = hash2(px, py, seed + 6) - 0.5;
        const fis = clamp01(smoothstep(0.62, 0.78, f1) + smoothstep(0.64, 0.8, f2) * 0.8 + smoothstep(0.66, 0.82, f4) * 0.45);
        const pin = smoothstep(0.24, 0.11, f3);
        let m = 0.965 + (th - 0.5) * 0.05 + fine * 0.028;
        // Tile sag: a soft gradient toward the tile centre.
        const sag = 1 - 0.025 * Math.sin(fx * Math.PI) * Math.sin(fy * Math.PI);
        // Fine fissures and pin holes (low contrast: acoustic board, not marble).
        m *= 1 - 0.065 * fis - 0.05 * pin;
        // The tile sits in the grid flange: a soft groove shadow next to the T-bar.
        const cush = smoothstep(bar, bar + 0.055, e);
        m *= (0.78 + 0.22 * cush) * sag;
        let r = baseR * m;
        let g = baseG * m;
        let b = baseB * m;
        // Water stains on a few tiles: tan disc with a darker tide ring.
        let stain = 0;
        if (th2 < 0.16) {
          const sxp = 0.3 + 0.4 * hash2(ix, iy, seed + 11);
          const syp = 0.3 + 0.4 * hash2(ix, iy, seed + 12);
          const rad = Math.hypot(fx - sxp, fy - syp);
          const R = 0.07 + 0.07 * hash2(ix, iy, seed + 13);
          const inside = smoothstep(R, R - 0.03, rad);
          const ring = smoothstep(R + 0.03, R, rad) * smoothstep(R - 0.045, R, rad);
          stain = inside * 0.4 + ring * 0.6;
          r *= 1 - 0.08 * stain;
          g *= 1 - 0.13 * stain;
          b *= 1 - 0.24 * stain;
        }
        s.br[i] = r;
        s.bg[i] = g;
        s.bb[i] = b;
        s.h[i] = 0.56 + sag * 0.04 + (f3 - 0.5) * 0.07 - pin * 0.08 - fis * 0.055 + (cush - 1) * 0.05;
        s.ro[i] = 0.95 - 0.18 * stain + 0.03 * fis;
      }
    }
  }
  return { ...s, bump: 0.95, ao: 0.44 };
}

/** Artificial turf: dense blades, colour ramp, infill specks, seams, worn patches. */
function genTurf(N) {
  const seed = 47;
  // Slightly green-biased neutral so a kit-colour tint lands on a living turf green.
  const baseR = 0.78;
  const baseG = 0.84;
  const baseB = 0.72;
  const s = newSet(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const b1 = pnoise(u * 130, v * 7, 130, seed + 1);
      const b2 = pnoise(u * 9, v * 120, 120, seed + 2);
      const b3 = pnoise(u * 64, v * 64, 64, seed + 3);
      const b4 = pnoise(u * 30, v * 30, 30, seed + 4);
      const b5 = pnoise(u * 230, v * 16, 230, seed + 5);
      const g = b1 * 0.34 + b2 * 0.14 + b3 * 0.24 + b4 * 0.12 + b5 * 0.16;
      const t = clamp01((g - 0.5) * 2.7 + 0.5);
      // Light sand infill and dark rubber granules.
      const spk = smoothstep(0.82, 0.94, hash2(px, py, seed + 6));
      const gran = smoothstep(0.86, 0.94, hash2(px, py, seed + 61));
      let r = mix(baseR * 0.64, baseR * 1.14, t) + 0.035 * t + spk * 0.06;
      let gg = mix(baseG * 0.7, baseG * 1.12, t) + spk * 0.055;
      let b = mix(baseB * 0.64, baseB * 1.05, t) + spk * 0.045;
      // Worn, flattened, slightly brown patches.
      const wn = smoothstep(0.6, 0.72, fbm(u + 0.4, v + 0.3, 3, 3, seed + 8));
      r *= 1 + 0.0 * wn;
      gg *= 1 - 0.09 * wn;
      b *= 1 - 0.1 * wn;
      // Rubber infill granules sit dark between the blades.
      r = mix(r, r * 0.42, gran * 0.8);
      gg = mix(gg, gg * 0.42, gran * 0.8);
      b = mix(b, b * 0.42, gran * 0.8);
      // Turf seams every half repeat.
      const su = Math.abs(u - Math.round(u)) * 2;
      const sv = Math.abs(v - Math.round(v)) * 2;
      const seam = Math.max(smoothstep(0.018, 0.004, su), smoothstep(0.012, 0.002, sv));
      r *= 1 - 0.22 * seam;
      gg *= 1 - 0.25 * seam;
      b *= 1 - 0.25 * seam;
      s.br[i] = r;
      s.bg[i] = gg;
      s.bb[i] = b;
      s.h[i] = 0.46 + (g - 0.5) * 0.66 - seam * 0.32 - wn * 0.08 - gran * 0.06;
      s.ro[i] = 0.93 - 0.09 * g + 0.035 * gran + 0.05 * spk + 0.04 * wn;
    }
  }
  return { ...s, bump: 1.0, ao: 0.32 };
}

/** Neutral micro-detail set for prop materials: soft mottling, fine grain, gentle roughness. */
function genMicro(N) {
  const seed = 97;
  const s = newSet(N);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const u = (px + 0.5) / N;
      const v = (py + 0.5) / N;
      const i = py * N + px;
      const mott = fbm(u, v, 4, 4, seed);
      const fine = fbm(u + 0.3, v + 0.7, 24, 2, seed + 5);
      const grain = hash2(px, py, seed + 3) - 0.5;
      let m = 0.78 * (1 + (mott - 0.5) * 0.12 + (fine - 0.5) * 0.05 + grain * 0.022);
      const scratch = smoothstep(0.72, 0.82, fbm(u * 1, v * 1, 9, 2, seed + 9)) * 0.03;
      s.br[i] = m + scratch;
      s.bg[i] = m + scratch * 0.98;
      s.bb[i] = m + scratch * 0.95;
      s.h[i] = 0.5 + (mott - 0.5) * 0.26 + (fine - 0.5) * 0.12 + grain * 0.04;
      s.ro[i] = 0.6 + (mott - 0.5) * 0.22 + (fine - 0.5) * 0.1;
    }
  }
  return { ...s, bump: 0.34, ao: 0.28 };
}

/* ------------------------------------------------------------------ */
/* Finishing: cavity AO, normal map, ORM, JPEG encode                  */
/* ------------------------------------------------------------------ */

function finishAndWrite(name, set, opts) {
  const { N, br, bg, bb, h, ro, bump, ao } = set;
  const n = N * N;
  const albedo = new Uint8Array(n * 3);
  const normal = new Uint8Array(n * 3);
  const orm = new Uint8Array(n * 3);

  // Cavity AO from a 3x3 blur and a wider 5x5 (stride 2) blur of the height field.
  const b3 = new Float32Array(n);
  const b5 = new Float32Array(n);
  for (let y = 0; y < N; y++) {
    const ym = y === 0 ? N - 1 : y - 1;
    const yp = y === N - 1 ? 0 : y + 1;
    const y2m = (y - 2 + N) % N;
    const y2p = (y + 2) % N;
    for (let x = 0; x < N; x++) {
      const xm = x === 0 ? N - 1 : x - 1;
      const xp = x === N - 1 ? 0 : x + 1;
      const x2m = (x - 2 + N) % N;
      const x2p = (x + 2) % N;
      b3[y * N + x] =
        (h[ym * N + xm] + h[ym * N + x] + h[ym * N + xp] + h[y * N + xm] + h[y * N + x] + h[y * N + xp] + h[yp * N + xm] + h[yp * N + x] + h[yp * N + xp]) / 9;
      b5[y * N + x] =
        (h[y2m * N + x2m] + h[y2m * N + x] + h[y2m * N + x2p] + h[y * N + x2m] + h[y * N + x2p] + h[y2p * N + x2m] + h[y2p * N + x] + h[y2p * N + x2p]) / 8;
    }
  }

  const k = bump * 5.6 * (N / 128);
  let ar = 0;
  let ag = 0;
  let ab = 0;
  for (let y = 0; y < N; y++) {
    const ym = y === 0 ? N - 1 : y - 1;
    const yp = y === N - 1 ? 0 : y + 1;
    for (let x = 0; x < N; x++) {
      const xm = x === 0 ? N - 1 : x - 1;
      const xp = x === N - 1 ? 0 : x + 1;
      const i = y * N + x;
      const hi = h[i];
      const cav = clamp01((b3[i] - hi) * 3.4 + (b5[i] - hi) * 2.4);
      const aoV = clamp01(1 - ao * cav);
      const r = clamp01(br[i] * aoV);
      const g = clamp01(bg[i] * aoV);
      const b = clamp01(bb[i] * aoV);
      ar += r;
      ag += g;
      ab += b;
      const o = i * 3;
      albedo[o] = (r * 255 + 0.5) | 0;
      albedo[o + 1] = (g * 255 + 0.5) | 0;
      albedo[o + 2] = (b * 255 + 0.5) | 0;

      orm[o] = (clamp01(aoV) * 255 + 0.5) | 0;
      orm[o + 1] = (clamp01(ro[i]) * 255 + 0.5) | 0;
      orm[o + 2] = 0;

      // Tangent-space normal from the height field (OpenGL convention: -dH/du, -dH/dv).
      const dx = (h[y * N + xp] - h[y * N + xm]) * 0.5;
      const dy = (h[yp * N + x] - h[ym * N + x]) * 0.5;
      let nx = -dx * k;
      let ny = -dy * k;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      nx *= inv;
      ny *= inv;
      const nz = inv;
      normal[o] = ((nx * 0.5 + 0.5) * 255 + 0.5) | 0;
      normal[o + 1] = ((ny * 0.5 + 0.5) * 255 + 0.5) | 0;
      normal[o + 2] = ((nz * 0.5 + 0.5) * 255 + 0.5) | 0;
    }
  }
  const avg = [ar / n, ag / n, ab / n];
  const size = opts.size;
  const files = [];
  const enc = (suffix, buf) => {
    const file = join(OUT, `${name}_${suffix}.jpg`);
    const res = spawnSync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${N}x${N}`, '-i', 'pipe:0', '-frames:v', '1', '-q:v', String(opts.quality ?? 2), '-pix_fmt', 'yuvj444p', file],
      { input: Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength), maxBuffer: 16 * 1024 * 1024 },
    );
    if (res.status !== 0) {
      throw new Error(`ffmpeg failed for ${file}: ${res.stderr?.toString?.() ?? ''}`);
    }
    files.push({ file: `gen/${name}_${suffix}.jpg`, bytes: statSync(file).size });
  };
  enc('albedo', albedo);
  enc('normal', normal);
  enc('orm', orm);
  console.log(
    `  ${name.padEnd(12)} ${size.padEnd(5)} avg sRGB (${Math.round(avg[0] * 255)}, ${Math.round(avg[1] * 255)}, ${Math.round(avg[2] * 255)})  ${files
      .map((f) => `${f.file.split('_').pop()}=${(f.bytes / 1024).toFixed(0)}KB`)
      .join(' ')}`,
  );
  return { avg, files };
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

const SETS = [
  { name: 'floral', size: '1024x1024', N: 1024, gen: genFloral, tile: 1.0 },
  { name: 'stripe', size: '1024x1024', N: 1024, gen: genStripe, tile: 0.8 },
  { name: 'cinderblock', size: '1024x1024', N: 1024, gen: genBlock, tile: 1.6 },
  { name: 'dropceil', size: '1024x1024', N: 1024, gen: genDropCeiling, tile: 1.2 },
  { name: 'turf', size: '1024x1024', N: 1024, gen: genTurf, tile: 1.5 },
  { name: 'micro', size: '512x512', N: 512, gen: genMicro, tile: 0.5 },
];

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const run = SETS.filter((s) => !wanted.length || wanted.includes(s.name));
if (!run.length) {
  console.error('No matching sets. Available: ' + SETS.map((s) => s.name).join(', '));
  process.exit(1);
}
const t0 = Date.now();
for (const def of run) {
  const t = Date.now();
  const set = def.gen(def.N);
  finishAndWrite(def.name, set, { size: def.size, quality: 2 });
  console.log(`  -> ${def.name} in ${((Date.now() - t) / 1000).toFixed(1)}s`);
}
console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s. Output: ${OUT}`);
