// Real 3D prop geometry for the Walk view. Every prop in data/props.json is built from
// boxes, cylinders and leaf quads with plausible 1980s office detail: drawer fronts and
// pulls, shelving with stock, cushioned seating, a live stair flight, wall art with
// canvas-drawn faces. Props are built in a local frame where +Z faces into the room and
// the wall-placed props keep their back against the local -Z side.

import { propsData } from '../core/index';
import type { Prop } from '../core/types';
import { PropBuilder, type Corner4, type V3 } from './mesh';
import { library } from './materials';

const pm = (key: string): number => library.propMaterial(key);

const MAT = {
  steel_dark: pm('steel_dark'),
  steel: pm('steel'),
  chrome: pm('chrome'),
  steel_green: pm('steel_green'),
  steel_white: pm('steel_white'),
  wood_dark: pm('wood_dark'),
  laminate: pm('laminate'),
  laminate_grey: pm('laminate_grey'),
  laminate_light: pm('laminate_light'),
  plastic_beige: pm('plastic_beige'),
  plastic_dark: pm('plastic_dark'),
  plastic_white: pm('plastic_white'),
  plastic_red: pm('plastic_red'),
  plastic_blue: pm('plastic_blue'),
  plastic_yellow: pm('plastic_yellow'),
  vinyl_brown: pm('vinyl_brown'),
  vinyl_teal: pm('vinyl_teal'),
  vinyl_ochre: pm('vinyl_ochre'),
  fabric_grey: pm('fabric_grey'),
  fabric_blue: pm('fabric_blue'),
  fabric_red: pm('fabric_red'),
  cardboard: pm('cardboard'),
  cardboard_dark: pm('cardboard_dark'),
  pallet_wood: pm('pallet_wood'),
  plant_green: pm('plant_green'),
  plant_dark: pm('plant_dark'),
  pot_terracotta: pm('pot_terracotta'),
  pot_dark: pm('pot_dark'),
  water_blue: pm('water_blue'),
  paper: pm('paper'),
  cork: pm('cork'),
  rubber_dark: pm('rubber_dark'),
  brass: pm('brass'),
  lamp_glow: pm('lamp_glow'),
  light_lens: pm('light_lens'),
  art_clock: pm('art_clock'),
  art_calendar: pm('art_calendar'),
  art_calendar_feb29: pm('art_calendar_feb29'),
  art_notice: pm('art_notice'),
  art_print: pm('art_print'),
  art_whiteboard: pm('art_whiteboard'),
  art_exit: pm('art_exit'),
  art_monitor: pm('art_monitor'),
  art_can: pm('art_can'),
  art_label: pm('art_label'),
};

const C1: V3 = [1, 1, 1];
const AO: V3 = [0.58, 0.58, 0.58];
const AO_SOFT: V3 = [0.8, 0.8, 0.8];
const SHADE: V3 = [0.9, 0.9, 0.9];
const SHADE2: V3 = [0.78, 0.78, 0.78];

const prand = (seed: number): number => {
  const v = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return v - Math.floor(v);
};

interface Ctx {
  pb: PropBuilder;
  /** world origin of the current prop's local frame */
  cx: number;
  cz: number;
  yaw: number;
  /** words */
}

function reset(pb: PropBuilder, ctx: Ctx): void {
  pb.setTransform(ctx.cx, 0, ctx.cz, ctx.yaw);
}

/** World position of a local point in a prop frame. */
function worldOf(ctx: Ctx, lx: number, ly: number, lz: number): V3 {
  const c = Math.cos(ctx.yaw);
  const s = Math.sin(ctx.yaw);
  return [ctx.cx + lx * c + lz * s, ly, ctx.cz - lx * s + lz * c];
}

/** Run fn in a sub-frame at local (lx, ly, lz) rotated by extraYaw relative to the prop frame. */
function sub(ctx: Ctx, lx: number, ly: number, lz: number, extraYaw: number, fn: () => void): void {
  const w = worldOf(ctx, lx, ly, lz);
  ctx.pb.setTransform(w[0], w[1], w[2], ctx.yaw + extraYaw);
  fn();
  reset(ctx.pb, ctx);
}

/** Front-facing art quad with unit UVs; canvas top maps to the top of the face. */
function artQuad(pb: PropBuilder, matId: number, cx: number, cy: number, z: number, w: number, h: number, color: V3 = C1): void {
  pb.quad(
    matId,
    [
      [cx - w / 2, cy + h / 2, z],
      [cx + w / 2, cy + h / 2, z],
      [cx + w / 2, cy - h / 2, z],
      [cx - w / 2, cy - h / 2, z],
    ],
    [0, 0, 1],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    color,
  );
}

/** A pointed leaf blade from (x,y,z) toward `angle` (around +Y), length `len`, half-width `width`. */
function leaf(pb: PropBuilder, matId: number, x: number, y: number, z: number, angle: number, len: number, width: number, droop: number, color: V3): void {
  const ux = Math.cos(angle);
  const uz = Math.sin(angle);
  const tip: V3 = [x + ux * len, y + droop, z + uz * len];
  const mx = x + ux * len * 0.45;
  const my = y + droop * 0.35 + 0.04;
  const mz = z + uz * len * 0.45;
  const wx = -uz * width;
  const wz = ux * width;
  const c0: V3 = [x, y, z];
  const c1: V3 = [mx - wx, my, mz - wz];
  const c2: V3 = tip;
  const c3: V3 = [mx + wx, my, mz + wz];
  const ax = c1[0] - c0[0], ay = c1[1] - c0[1], az = c1[2] - c0[2];
  const bx = c2[0] - c0[0], by = c2[1] - c0[1], bz = c2[2] - c0[2];
  let nx = ay * bz - az * by;
  let ny = az * bx - ax * bz;
  let nz = ax * by - ay * bx;
  const nl = Math.hypot(nx, ny, nz);
  if (nl < 1e-6) {
    nx = 0;
    ny = 1;
    nz = 0;
  } else {
    nx /= nl;
    ny /= nl;
    nz /= nl;
  }
  const corners: Corner4 = [c0, c1, c2, c3];
  const uvs: [number, number][] = [
    [0, 1],
    [0.1, 0.45],
    [0.5, 0],
    [0.9, 0.45],
  ];
  pb.quad(matId, corners, [nx, ny, nz], uvs, color);
}

/**
 * Tapered cylinder along an axis, emitted with explicit quads.
 * Conventions (local coordinates): axis 'y' → (a,b,c) = (cx, yStart, cz);
 * axis 'z' → (a,b,c) = (cx, cy, zStart); axis 'x' → (a,b,c) = (xStart, cy, cz).
 * The cylinder extends `len` along the positive axis from the start coordinate.
 */
function cyl(
  pb: PropBuilder,
  matId: number,
  axis: 'x' | 'y' | 'z',
  a: number,
  b: number,
  c: number,
  len: number,
  r0: number,
  r1: number,
  segs = 12,
  color: V3 = C1,
  caps = true,
): void {
  const P = (t: number, rad: number, ang: number): V3 => {
    const u = Math.cos(ang) * rad;
    const v = Math.sin(ang) * rad;
    if (axis === 'y') return [a + u, t, c + v];
    if (axis === 'z') return [a + u, b + v, t];
    return [t, b + v, c + u];
  };
  const N = (ang: number): V3 => {
    const u = Math.cos(ang);
    const v = Math.sin(ang);
    if (axis === 'y') return [u, 0, v];
    if (axis === 'z') return [u, v, 0];
    return [0, v, u];
  };
  const t0 = axis === 'y' ? b : axis === 'z' ? c : a;
  const t1 = t0 + len;
  const dir = len >= 0 ? 1 : -1;
  const per = Math.max(r0, r1) * 2 * Math.PI;
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const p00 = P(t0, r0, a0), p01 = P(t0, r0, a1), p10 = P(t1, r1, a0), p11 = P(t1, r1, a1);
    const n = N((a0 + a1) / 2);
    pb.quad(
      matId,
      [p00, p01, p11, p10],
      n,
      [
        [(i / segs) * per, 0],
        [((i + 1) / segs) * per, 0],
        [((i + 1) / segs) * per, Math.abs(len)],
        [(i / segs) * per, Math.abs(len)],
      ],
      color,
    );
  }
  if (caps) {
    const cap = (t: number, r: number, sign: number): void => {
      if (r <= 0) return;
      const cn: V3 = axis === 'y' ? [0, sign, 0] : axis === 'z' ? [0, 0, sign] : [sign, 0, 0];
      const center: V3 = axis === 'y' ? [a, t, c] : axis === 'z' ? [a, b, t] : [t, b, c];
      for (let i = 0; i < segs; i++) {
        const a0 = ((i / segs) * Math.PI * 2) * sign;
        const a1 = (((i + 1) / segs) * Math.PI * 2) * sign;
        const q0 = P(t, r, a0);
        const q1 = P(t, r, a1);
        pb.quad(
          matId,
          [center, q0, q1, center],
          cn,
          [
            [0.5, 0.5],
            [0.5 + Math.cos(a0) * r, 0.5 + Math.sin(a0) * r],
            [0.5 + Math.cos(a1) * r, 0.5 + Math.sin(a1) * r],
            [0.5, 0.5],
          ],
          color,
        );
      }
    };
    cap(t0, r0, -dir);
    cap(t1, r1, dir);
  }
}

/* ------------------------------------------------------------------ */
/* Wall-mounted props                                                  */
/* ------------------------------------------------------------------ */

/** Wall-mounted prop. Local frame: x along the wall, y up from the floor, z out of the wall (wall at z = -0.03). */
function buildWallProp(pb: PropBuilder, defId: string, yc: number): void {
  const Z = -0.03; // wall plane in local coordinates (origin sits 3 cm off the wall)
  switch (defId) {
    case 'wall_clock': {
      pb.box(MAT.steel_dark, 0, yc, Z + 0.008, 0.14, 0.14, 0.016, AO_SOFT);
      cyl(pb, MAT.steel_dark, 'z', 0, yc, Z + 0.014, 0.045, 0.196, 0.196, 24, C1);
      artQuad(pb, MAT.art_clock, 0, yc, Z + 0.061, 0.375, 0.375);
      break;
    }
    case 'calendar':
    case 'calendar_feb29_1990': {
      const art = defId === 'calendar_feb29_1990' ? MAT.art_calendar_feb29 : MAT.art_calendar;
      pb.box(MAT.wood_dark, 0, yc, Z + 0.007, 0.38, 0.48, 0.014, AO_SOFT);
      pb.box(MAT.paper, 0, yc, Z + 0.017, 0.36, 0.46, 0.008);
      artQuad(pb, art, 0, yc, Z + 0.022, 0.34, 0.44);
      pb.box(MAT.brass, 0, yc + 0.23, Z + 0.024, 0.026, 0.026, 0.014);
      break;
    }
    case 'notice_board': {
      pb.box(MAT.wood_dark, 0, yc, Z + 0.016, 1.12, 0.62, 0.032);
      pb.box(MAT.cork, 0, yc, Z + 0.031, 1.04, 0.54, 0.006, AO_SOFT);
      artQuad(pb, MAT.art_notice, 0, yc, Z + 0.035, 1.02, 0.52);
      // corner screws
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) pb.box(MAT.steel_dark, sx * 0.53, yc + sy * 0.28, Z + 0.033, 0.02, 0.02, 0.008, AO_SOFT);
      break;
    }
    case 'exit_sign': {
      pb.box(MAT.steel_dark, 0, yc + 0.14, Z + 0.02, 0.05, 0.07, 0.03, AO_SOFT);
      pb.box(MAT.steel_white, 0, yc, Z + 0.035, 0.48, 0.23, 0.07, SHADE);
      pb.box(MAT.plastic_white, 0, yc, Z + 0.005, 0.5, 0.03, 0.012, AO_SOFT);
      artQuad(pb, MAT.art_exit, 0, yc, Z + 0.0715, 0.43, 0.2);
      break;
    }
    case 'framed_print': {
      pb.box(MAT.wood_dark, 0, yc, Z + 0.013, 0.5, 0.64, 0.026, SHADE);
      pb.box(MAT.paper, 0, yc, Z + 0.026, 0.455, 0.595, 0.004, AO_SOFT);
      artQuad(pb, MAT.art_print, 0, yc, Z + 0.03, 0.44, 0.58);
      break;
    }
    case 'whiteboard': {
      pb.box(MAT.steel_white, 0, yc, Z + 0.012, 1.54, 0.94, 0.024, SHADE);
      pb.box(MAT.steel, 0, yc, Z + 0.024, 1.47, 0.87, 0.004, AO_SOFT);
      artQuad(pb, MAT.art_whiteboard, 0, yc, Z + 0.028, 1.44, 0.84);
      // marker tray + pens
      pb.box(MAT.steel_white, 0, yc - 0.485, Z + 0.05, 1.3, 0.02, 0.075, C1);
      pb.box(MAT.steel_white, 0, yc - 0.47, Z + 0.085, 1.3, 0.035, 0.012, SHADE);
      pb.box(MAT.plastic_red, -0.28, yc - 0.462, Z + 0.052, 0.11, 0.022, 0.022);
      pb.box(MAT.plastic_blue, 0.05, yc - 0.462, Z + 0.052, 0.12, 0.022, 0.022);
      pb.box(MAT.plastic_dark, 0.2, yc - 0.462, Z + 0.052, 0.11, 0.022, 0.022);
      pb.box(MAT.rubber_dark, 0.42, yc - 0.458, Z + 0.055, 0.12, 0.032, 0.05);
      break;
    }
    case 'payphone': {
      pb.box(MAT.steel_dark, 0, yc, Z + 0.012, 0.34, 0.5, 0.024, AO_SOFT);
      pb.box(MAT.steel, 0.03, yc, Z + 0.07, 0.26, 0.38, 0.1, SHADE);
      // handset on its hook (left)
      pb.box(MAT.steel, -0.145, yc + 0.155, Z + 0.06, 0.045, 0.045, 0.09, AO_SOFT);
      pb.box(MAT.plastic_dark, -0.15, yc + 0.03, Z + 0.1, 0.055, 0.25, 0.055);
      pb.box(MAT.plastic_dark, -0.15, yc + 0.14, Z + 0.112, 0.085, 0.062, 0.078);
      pb.box(MAT.plastic_dark, -0.15, yc - 0.08, Z + 0.112, 0.085, 0.062, 0.078);
      // cord
      pb.box(MAT.rubber_dark, -0.13, yc - 0.17, Z + 0.05, 0.022, 0.14, 0.022, AO);
      pb.box(MAT.rubber_dark, -0.055, yc - 0.235, Z + 0.05, 0.17, 0.022, 0.022, AO);
      // coin plate + slot
      pb.box(MAT.chrome, 0.085, yc + 0.08, Z + 0.123, 0.06, 0.13, 0.006);
      pb.box(MAT.plastic_dark, 0.085, yc + 0.1, Z + 0.127, 0.014, 0.05, 0.004, AO);
      // keypad 3 x 4
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 3; c++) {
          pb.box(MAT.plastic_beige, 0.0 + c * 0.044, yc - 0.01 - r * 0.037, Z + 0.122, 0.032, 0.026, 0.007, r === 3 && c === 1 ? AO_SOFT : C1);
        }
      }
      // instruction card
      pb.box(MAT.paper, 0.0, yc - 0.165, Z + 0.121, 0.18, 0.045, 0.004, SHADE);
      break;
    }
    case 'fire_extinguisher': {
      pb.box(MAT.steel_dark, 0, yc + 0.03, Z + 0.01, 0.17, 0.32, 0.02, AO_SOFT);
      pb.box(MAT.steel_dark, 0, yc + 0.09, Z + 0.034, 0.18, 0.03, 0.03, AO_SOFT);
      cyl(pb, MAT.rubber_dark, 'y', 0, yc - 0.28, Z + 0.05, 0.02, 0.076, 0.076, 14, AO);
      cyl(pb, MAT.plastic_red, 'y', 0, yc - 0.262, Z + 0.05, 0.4, 0.071, 0.071, 16, C1);
      cyl(pb, MAT.plastic_red, 'y', 0, yc + 0.138, Z + 0.05, 0.036, 0.068, 0.028, 16, SHADE);
      cyl(pb, MAT.chrome, 'y', 0, yc + 0.174, Z + 0.05, 0.032, 0.018, 0.018, 10);
      pb.box(MAT.chrome, 0, yc + 0.215, Z + 0.05, 0.07, 0.032, 0.045);
      pb.box(MAT.plastic_dark, 0.03, yc + 0.245, Z + 0.05, 0.11, 0.016, 0.032);
      pb.box(MAT.brass, -0.038, yc + 0.205, Z + 0.08, 0.024, 0.024, 0.012);
      pb.box(MAT.rubber_dark, 0.1, yc + 0.06, Z + 0.08, 0.018, 0.3, 0.018, AO);
      pb.box(MAT.rubber_dark, 0.045, yc + 0.205, Z + 0.075, 0.11, 0.018, 0.018, AO);
      break;
    }
    case 'label_1973': {
      pb.box(MAT.steel_dark, 0, yc, Z + 0.008, 0.22, 0.14, 0.016, AO_SOFT);
      artQuad(pb, MAT.art_label, 0, yc, Z + 0.018, 0.2, 0.12);
      break;
    }
    default: {
      // unknown wall prop: plain backing plate
      pb.box(MAT.steel_dark, 0, yc, Z + 0.015, 0.4, 0.4, 0.03, AO_SOFT);
      break;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Floor props                                                         */
/* ------------------------------------------------------------------ */

function buildFloorProp(pb: PropBuilder, ctx: Ctx, defId: string, lenX: number, depZ: number, height: number): void {
  const W = Math.max(0.3, lenX - 0.25);
  const D = Math.max(0.3, depZ - 0.22);
  switch (defId) {
    case 'desk': {
      const w = Math.min(lenX - 0.25, 1.72);
      const d = Math.min(depZ - 0.2, 0.82);
      pb.box(MAT.laminate, 0, 0.74, 0, w, 0.036, d);
      pb.box(MAT.wood_dark, 0, 0.718, 0, w - 0.02, 0.012, d - 0.02, SHADE);
      // left drawer pedestal
      const px = -w / 2 + 0.22;
      const pf = -0.02 + (d - 0.14) / 2;
      pb.box(MAT.steel_dark, px, 0.36, -0.02, 0.38, 0.69, d - 0.14, AO_SOFT);
      for (let i = 0; i < 3; i++) {
        const y = 0.16 + i * 0.2;
        pb.box(MAT.steel, px, y, pf + 0.005, 0.35, 0.175, 0.02, i === 0 ? SHADE : C1);
        pb.box(MAT.chrome, px, y + 0.045, pf + 0.022, 0.13, 0.018, 0.02);
      }
      // right side panel + foot
      const rx = w / 2 - 0.07;
      pb.box(MAT.steel_dark, rx, 0.36, 0, 0.04, 0.69, d - 0.16, AO_SOFT);
      pb.box(MAT.steel_dark, rx - 0.03, 0.025, 0, 0.1, 0.05, d - 0.36, AO);
      // modesty panel + centre drawer
      pb.box(MAT.steel_dark, 0, 0.44, -d / 2 + 0.09, w - 0.1, 0.5, 0.025, AO_SOFT);
      pb.box(MAT.steel, 0.07, 0.62, d / 2 - 0.16, 0.42, 0.1, 0.02);
      pb.box(MAT.chrome, 0.07, 0.62, d / 2 - 0.142, 0.16, 0.018, 0.018);
      break;
    }
    case 'filing_cabinet': {
      pb.box(MAT.steel_dark, 0, 0.03, 0, 0.44, 0.06, 0.5, AO);
      pb.box(MAT.steel_green, 0, 0.68, 0, 0.5, 1.24, 0.58, C1);
      pb.box(MAT.steel_green, 0, 1.305, 0, 0.51, 0.022, 0.59, SHADE);
      for (const y of [0.42, 1.0]) {
        pb.box(MAT.steel_green, 0, y, 0.295, 0.45, 0.53, 0.024, [0.95, 0.95, 0.95]);
        pb.box(MAT.chrome, 0, y + 0.05, 0.322, 0.16, 0.035, 0.02);
        pb.box(MAT.brass, 0, y + 0.17, 0.313, 0.1, 0.04, 0.01);
        pb.box(MAT.paper, 0, y + 0.17, 0.319, 0.07, 0.026, 0.004, SHADE);
      }
      break;
    }
    case 'conference_table':
    case 'break_table': {
      const w = lenX - 0.3;
      const d = depZ - 0.35;
      const topMat = defId === 'break_table' ? MAT.laminate_light : MAT.laminate;
      const legMat = defId === 'break_table' ? MAT.chrome : MAT.steel_dark;
      pb.box(topMat, 0, 0.74, 0, w, 0.04, d);
      pb.box(MAT.wood_dark, 0, 0.713, 0, w - 0.03, 0.014, d - 0.03, SHADE);
      const lx = w / 2 - 0.14;
      const lz = d / 2 - 0.14;
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) pb.box(legMat, sx * lx, 0.35, sz * lz, 0.05, 0.7, 0.05, AO_SOFT);
      }
      pb.box(legMat, 0, 0.16, -lz, w - 0.3, 0.035, 0.035, AO_SOFT);
      pb.box(legMat, 0, 0.16, lz, w - 0.3, 0.035, 0.035, AO_SOFT);
      pb.box(legMat, 0, 0.16, 0, 0.035, 0.035, d - 0.3, AO_SOFT);
      break;
    }
    case 'office_chair': {
      for (let i = 0; i < 5; i++) {
        sub(ctx, 0, 0, 0, (i / 5) * Math.PI * 2, () => {
          pb.box(MAT.steel_dark, 0.13, 0.085, 0, 0.25, 0.035, 0.045, AO_SOFT);
          pb.box(MAT.steel_dark, 0.25, 0.068, 0, 0.03, 0.045, 0.035, AO_SOFT);
          pb.box(MAT.rubber_dark, 0.262, 0.035, 0, 0.055, 0.06, 0.055, C1);
        });
      }
      cyl(pb, MAT.steel_dark, 'y', 0, 0.09, 0, 0.32, 0.032, 0.028, 10, AO_SOFT);
      pb.box(MAT.plastic_dark, 0, 0.41, 0, 0.26, 0.03, 0.26, AO_SOFT);
      pb.box(MAT.vinyl_brown, 0, 0.47, 0.02, 0.47, 0.1, 0.46, C1);
      pb.box(MAT.vinyl_brown, 0, 0.53, 0.02, 0.44, 0.035, 0.42, SHADE);
      pb.box(MAT.steel_dark, 0, 0.55, -0.23, 0.07, 0.2, 0.035, AO_SOFT);
      pb.box(MAT.vinyl_brown, 0, 0.75, -0.22, 0.43, 0.36, 0.09, C1);
      for (const sx of [-1, 1]) {
        pb.box(MAT.steel_dark, sx * 0.265, 0.6, 0.0, 0.035, 0.17, 0.035, AO_SOFT);
        pb.box(MAT.plastic_dark, sx * 0.265, 0.695, 0.03, 0.065, 0.032, 0.32, SHADE);
      }
      break;
    }
    case 'folding_chair': {
      pb.box(MAT.vinyl_ochre, 0, 0.45, 0.03, 0.42, 0.04, 0.4, C1);
      pb.box(MAT.vinyl_ochre, 0, 0.75, -0.17, 0.42, 0.24, 0.04, SHADE);
      for (const sx of [-1, 1]) {
        pb.box(MAT.chrome, sx * 0.205, 0.43, -0.185, 0.028, 0.82, 0.028, AO_SOFT);
        pb.box(MAT.chrome, sx * 0.205, 0.22, 0.16, 0.028, 0.44, 0.028, AO_SOFT);
        pb.box(MAT.chrome, sx * 0.205, 0.44, 0.0, 0.026, 0.028, 0.36, AO_SOFT);
      }
      pb.box(MAT.chrome, 0, 0.845, -0.185, 0.44, 0.028, 0.028);
      pb.box(MAT.chrome, 0, 0.022, 0.16, 0.44, 0.026, 0.03);
      pb.box(MAT.rubber_dark, 0, 0.016, -0.185, 0.44, 0.022, 0.032, AO);
      break;
    }
    case 'box_stack': {
      const boxAt = (x: number, yb: number, z: number, w: number, h: number, d: number, shade: number, tapeX: boolean): void => {
        const col: V3 = shade >= 1 ? C1 : [shade, shade, shade];
        pb.box(MAT.cardboard, x, yb + h / 2, z, w, h, d, col);
        pb.box(MAT.cardboard_dark, x, yb + h + 0.005, z, tapeX ? 0.07 : w, 0.01, tapeX ? d : 0.07, AO_SOFT);
        pb.box(MAT.cardboard_dark, x, yb + 0.012, z, w + 0.006, 0.02, d + 0.006, AO);
      };
      boxAt(-0.12, 0, 0.04, 0.52, 0.4, 0.46, 0.94, true);
      boxAt(0.17, 0, -0.06, 0.42, 0.34, 0.4, 1, false);
      boxAt(-0.08, 0.41, 0.02, 0.44, 0.34, 0.38, 1, true);
      boxAt(0.13, 0.35, -0.04, 0.34, 0.3, 0.32, 0.9, false);
      boxAt(-0.04, 0.76, 0.0, 0.36, 0.3, 0.3, 0.96, true);
      // an opened, leaning-looking carton flap on the top box
      pb.box(MAT.cardboard, -0.04, 1.08, 0.16, 0.3, 0.012, 0.12, SHADE);
      break;
    }
    case 'metal_shelving': {
      const w = lenX - 0.25;
      const d = 0.46;
      const h = 1.84;
      const px = w / 2 - 0.025;
      const pz = d / 2 - 0.025;
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) pb.box(MAT.steel_dark, sx * px, h / 2, sz * pz, 0.045, h, 0.045, AO_SOFT);
      }
      for (const y of [0.12, 0.56, 1.0, 1.44, 1.82]) pb.box(MAT.steel, 0, y, 0, w - 0.06, 0.035, d - 0.04, y === 0.12 ? AO_SOFT : C1);
      for (const y of [0.34, 0.78, 1.22, 1.64]) pb.box(MAT.steel_dark, 0, y, -pz, w - 0.1, 0.03, 0.025, AO_SOFT);
      const items: Array<[number, number, number, number, number]> = [
        [0, 0.138, 0.62, 0.34, 0.36],
        [-w / 2 + 0.42, 0.578, 0.38, 0.32, 0.36],
        [0.14, 0.578, 0.44, 0.28, 0.36],
        [w / 2 - 0.36, 0.578, 0.3, 0.34, 0.34],
        [-w / 2 + 0.52, 1.018, 0.52, 0.3, 0.38],
        [w / 2 - 0.78, 1.018, 0.34, 0.26, 0.32],
        [-w / 2 + 0.36, 1.458, 0.3, 0.28, 0.3],
        [0.35, 1.458, 0.46, 0.32, 0.33],
        [w / 2 - 0.42, 1.458, 0.36, 0.3, 0.36],
      ];
      for (const [x, yb, bw, bh, bd] of items) {
        pb.box(MAT.cardboard, x, yb + bh / 2, 0, bw, bh, bd, [0.96, 0.96, 0.96]);
        pb.box(MAT.cardboard_dark, x, yb + bh + 0.004, 0, bw, 0.008, 0.06, AO_SOFT);
      }
      break;
    }
    case 'pallet': {
      const w = Math.min(lenX - 0.4, 1.6);
      const d = Math.min(depZ - 0.5, 1.25);
      for (const x of [-w / 2 + 0.08, 0, w / 2 - 0.08]) pb.box(MAT.pallet_wood, x, 0.06, 0, 0.09, 0.09, d, AO_SOFT);
      for (const z of [-d / 2 + 0.06, d / 2 - 0.06]) pb.box(MAT.pallet_wood, 0, 0.02, z, w, 0.028, 0.1, AO);
      const n = 6;
      for (let i = 0; i < n; i++) {
        const z = -d / 2 + (d / n) * (i + 0.5);
        pb.box(MAT.pallet_wood, 0, 0.125, z, w, 0.026, (d / n) * 0.72, i % 2 ? C1 : SHADE);
      }
      break;
    }
    case 'counter': {
      const w = lenX - 0.25;
      const d = Math.min(depZ - 0.25, 0.72);
      const topY = 0.9;
      pb.box(MAT.laminate_grey, 0, 0.46, -0.02, w, 0.84, d - 0.06, AO_SOFT);
      pb.box(MAT.steel_dark, 0, 0.04, -0.02, w - 0.06, 0.08, d - 0.14, AO);
      pb.box(MAT.laminate, 0, topY, 0, w + 0.03, 0.04, d);
      pb.box(MAT.laminate, 0, topY + 0.055, -d / 2 + 0.03, w, 0.07, 0.025, SHADE);
      const doors = 4;
      const dw = (w - 0.1) / doors;
      for (let i = 0; i < doors; i++) {
        const x = -w / 2 + 0.05 + dw * (i + 0.5);
        pb.box(MAT.laminate_light, x, 0.48, d / 2 - 0.045, dw - 0.03, 0.62, 0.022, i % 2 ? SHADE : C1);
        pb.box(MAT.chrome, x + (i % 2 === 0 ? 1 : -1) * (dw / 2 - 0.07), 0.62, d / 2 - 0.028, 0.022, 0.15, 0.022);
      }
      const sx = -w / 2 + 0.68;
      pb.box(MAT.steel, sx, topY + 0.026, 0.02, 0.52, 0.012, 0.4);
      pb.box(MAT.steel_dark, sx, topY + 0.034, 0.02, 0.44, 0.012, 0.32, AO);
      cyl(pb, MAT.chrome, 'y', sx, topY + 0.02, -0.17, 0.12, 0.02, 0.017, 10);
      pb.box(MAT.chrome, sx, topY + 0.135, -0.1, 0.026, 0.026, 0.16);
      pb.box(MAT.chrome, sx, topY + 0.12, -0.03, 0.026, 0.04, 0.026);
      break;
    }
    case 'locker_bank': {
      const w = lenX - 0.2;
      const d = 0.46;
      const h = 1.82;
      const n = 3;
      const lw = w / n;
      pb.box(MAT.steel_dark, 0, 0.04, 0, w - 0.04, 0.08, d - 0.08, AO);
      for (let i = 0; i < n; i++) {
        const x = -w / 2 + lw * (i + 0.5);
        const body = i % 2 ? MAT.steel_green : MAT.steel_white;
        pb.box(body, x, h / 2 + 0.02, 0, lw - 0.02, h - 0.04, d, i % 2 ? C1 : [0.94, 0.94, 0.92]);
        pb.box(body, x, h / 2 + 0.02, d / 2 + 0.008, lw - 0.06, h - 0.1, 0.025, i % 2 ? SHADE : C1);
        for (let k = 0; k < 5; k++) pb.box(MAT.steel_dark, x, h - 0.16 - k * 0.035, d / 2 + 0.022, lw - 0.18, 0.014, 0.008, AO);
        pb.box(MAT.chrome, x + lw * 0.28, h * 0.5, d / 2 + 0.032, 0.028, 0.12, 0.025);
        pb.box(MAT.steel_dark, x + lw * 0.28, h * 0.5 + 0.08, d / 2 + 0.03, 0.05, 0.045, 0.02, AO_SOFT);
        pb.box(MAT.paper, x, h - 0.31, d / 2 + 0.023, 0.08, 0.045, 0.006, SHADE);
      }
      pb.box(MAT.steel_dark, 0, h + 0.015, 0, w, 0.03, d + 0.02, SHADE);
      for (const sx of [-1, 1]) pb.box(MAT.steel_dark, sx * (w / 2 - 0.01), h / 2 + 0.02, 0, 0.025, h - 0.04, d + 0.006, AO_SOFT);
      break;
    }
    case 'bench': {
      const w = lenX - 0.3;
      const d = 0.5;
      const slats = 4;
      for (let i = 0; i < slats; i++) {
        const z = -d / 2 + 0.07 + (i * (d - 0.14)) / (slats - 1);
        pb.box(MAT.pallet_wood, 0, 0.435, z, w - 0.06, 0.04, 0.095, i % 2 ? C1 : SHADE);
      }
      for (const sx of [-1, 1]) {
        const x = sx * (w / 2 - 0.08);
        pb.box(MAT.steel_dark, x, 0.21, -d / 2 + 0.07, 0.055, 0.42, 0.055, AO_SOFT);
        pb.box(MAT.steel_dark, x, 0.21, d / 2 - 0.07, 0.055, 0.42, 0.055, AO_SOFT);
        pb.box(MAT.steel_dark, x, 0.405, 0, 0.04, 0.045, d - 0.08, AO_SOFT);
        pb.box(MAT.steel_dark, x, 0.1, 0, 0.04, 0.035, d - 0.08, AO);
      }
      pb.box(MAT.steel_dark, 0, 0.1, -d / 2 + 0.07, w - 0.2, 0.035, 0.04, AO);
      pb.box(MAT.steel_dark, 0, 0.1, d / 2 - 0.07, w - 0.2, 0.035, 0.04, AO);
      break;
    }
    case 'lounge_chair': {
      pb.box(MAT.wood_dark, 0, 0.07, 0, 0.72, 0.1, 0.7, AO_SOFT);
      pb.box(MAT.vinyl_brown, 0, 0.28, 0.04, 0.74, 0.32, 0.72, C1);
      pb.box(MAT.vinyl_brown, 0, 0.475, 0.1, 0.5, 0.13, 0.54, SHADE);
      pb.box(MAT.vinyl_brown, 0, 0.58, -0.3, 0.74, 0.46, 0.16, C1);
      pb.box(MAT.vinyl_brown, 0, 0.7, -0.36, 0.76, 0.12, 0.06, SHADE);
      for (const sx of [-1, 1]) {
        pb.box(MAT.vinyl_brown, sx * 0.34, 0.48, 0.02, 0.14, 0.28, 0.72, SHADE);
        pb.box(MAT.wood_dark, sx * 0.34, 0.335, 0.02, 0.16, 0.04, 0.74, AO_SOFT);
      }
      break;
    }
    case 'checkout_counter': {
      const w = lenX - 0.25;
      const d = 0.72;
      const topY = 0.9;
      pb.box(MAT.laminate_grey, 0, 0.46, -0.02, w, 0.84, d - 0.06, AO_SOFT);
      pb.box(MAT.steel_dark, 0, 0.04, -0.02, w - 0.06, 0.08, d - 0.14, AO);
      pb.box(MAT.laminate, 0, topY, 0, w + 0.03, 0.04, d);
      const panels = 5;
      const pw = (w - 0.12) / panels;
      for (let i = 0; i < panels; i++) {
        const x = -w / 2 + 0.06 + pw * (i + 0.5);
        pb.box(MAT.laminate_light, x, 0.48, d / 2 - 0.045, pw - 0.03, 0.62, 0.022, i % 2 ? C1 : SHADE);
      }
      // checkstand belt
      const bx = -w / 2 + 0.78;
      pb.box(MAT.rubber_dark, bx, 0.926, 0.02, 0.92, 0.012, 0.42, AO_SOFT);
      pb.box(MAT.steel, bx, 0.932, 0.24, 0.94, 0.022, 0.035);
      pb.box(MAT.steel, bx, 0.932, -0.2, 0.94, 0.022, 0.035);
      // bag stand + bags
      pb.box(MAT.steel, -w / 2 + 0.14, 0.955, 0.0, 0.03, 0.07, 0.03, AO_SOFT);
      pb.box(MAT.steel, -w / 2 + 0.14, 1.0, 0.0, 0.032, 0.03, 0.06, AO_SOFT);
      pb.box(MAT.plastic_white, -w / 2 + 0.27, 0.975, 0.02, 0.2, 0.08, 0.02, SHADE);
      // cash register
      const rx = w / 2 - 1.05;
      pb.box(MAT.plastic_beige, rx, 1.0, -0.02, 0.42, 0.16, 0.34);
      pb.box(MAT.plastic_beige, rx, 1.085, 0.05, 0.38, 0.035, 0.22, SHADE);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 4; c++) {
          pb.box(MAT.paper, rx - 0.12 + c * 0.08, 1.108, 0.0 + r * 0.052, 0.055, 0.014, 0.038, r === 0 && c === 3 ? SHADE : C1);
        }
      }
      pb.box(MAT.plastic_beige, rx, 0.945, 0.155, 0.4, 0.05, 0.03, AO_SOFT);
      pb.box(MAT.steel, rx, 0.947, 0.172, 0.12, 0.025, 0.02);
      cyl(pb, MAT.paper, 'x', rx - 0.16, 1.115, -0.09, 0.09, 0.034, 0.034, 10);
      pb.box(MAT.plastic_beige, rx + 0.14, 1.12, -0.06, 0.04, 0.2, 0.04, AO_SOFT);
      pb.box(MAT.plastic_dark, rx + 0.14, 1.24, -0.04, 0.26, 0.11, 0.05);
      pb.box(MAT.plastic_dark, rx + 0.14, 1.24, -0.01, 0.22, 0.085, 0.02, AO);
      pb.box(MAT.lamp_glow, rx + 0.1, 1.255, 0.004, 0.05, 0.022, 0.008, SHADE);
      pb.box(MAT.lamp_glow, rx + 0.16, 1.255, 0.004, 0.05, 0.022, 0.008, SHADE);
      pb.box(MAT.lamp_glow, rx + 0.22, 1.255, 0.004, 0.02, 0.022, 0.008, SHADE);
      break;
    }
    case 'clothing_rack': {
      const w = lenX - 0.4;
      for (const sx of [-1, 1]) {
        const x = sx * (w / 2 - 0.04);
        pb.box(MAT.chrome, x, 0.76, -0.17, 0.035, 1.48, 0.035, AO_SOFT);
        pb.box(MAT.chrome, x, 0.76, 0.17, 0.035, 1.48, 0.035, AO_SOFT);
        pb.box(MAT.chrome, x, 0.035, 0, 0.035, 0.035, 0.42);
        pb.box(MAT.chrome, x, 1.48, 0, 0.035, 0.035, 0.42);
      }
      pb.box(MAT.chrome, 0, 1.49, 0, w, 0.032, 0.032);
      const cols = [MAT.fabric_blue, MAT.fabric_red, MAT.vinyl_ochre, MAT.fabric_grey, MAT.fabric_blue, MAT.fabric_grey, MAT.vinyl_teal, MAT.fabric_red];
      const n = 8;
      for (let i = 0; i < n; i++) {
        const x = -w / 2 + 0.3 + (i * (w - 0.6)) / (n - 1);
        const col: V3 = i % 2 ? SHADE : C1;
        pb.box(MAT.chrome, x, 1.455, 0, 0.012, 0.05, 0.22);
        pb.box(cols[i % cols.length], x, 1.12, 0.01, 0.06 + (i % 3) * 0.012, 0.62, 0.36, col);
        pb.box(cols[i % cols.length], x, 1.37, 0.01, 0.16, 0.05, 0.3, [0.82, 0.82, 0.82]);
      }
      break;
    }
    case 'display_shelf': {
      const w = lenX - 0.25;
      const d = 0.5;
      pb.box(MAT.steel_white, 0, 0.9, -d / 2 + 0.02, w, 1.0, 0.03, AO_SOFT);
      pb.box(MAT.steel_dark, 0, 0.06, 0, w, 0.12, d - 0.04, AO);
      for (const sx of [-1, 1]) pb.box(MAT.steel_white, sx * (w / 2 - 0.015), 0.72, 0, 0.03, 1.36, d, AO_SOFT);
      const shelves = [0.14, 0.52, 0.9, 1.28];
      for (const y of shelves) {
        pb.box(MAT.steel_white, 0, y, 0.02, w - 0.04, 0.035, d - 0.06, C1);
        pb.box(MAT.paper, 0, y - 0.004, d / 2 - 0.02, w - 0.08, 0.03, 0.012, SHADE);
      }
      const prodCols = [MAT.plastic_red, MAT.plastic_blue, MAT.plastic_yellow, MAT.paper, MAT.cardboard, MAT.fabric_blue, MAT.plastic_white, MAT.vinyl_ochre];
      let pi = 0;
      for (const y of shelves) {
        const top = y + 0.02;
        let x = -w / 2 + 0.14;
        while (x < w / 2 - 0.2) {
          const pw = 0.09 + prand(pi * 3.7) * 0.075;
          const ph = 0.15 + prand(pi * 5.3 + 1) * 0.12;
          const pd = 0.16 + prand(pi * 7.1 + 2) * 0.1;
          const col: V3 = pi % 3 === 0 ? SHADE : C1;
          pb.box(prodCols[pi % prodCols.length], x + pw / 2, top + ph / 2, 0.06, pw, ph, pd, col);
          x += pw + 0.04;
          pi++;
        }
      }
      break;
    }
    case 'pool_chair': {
      for (const sx of [-1, 1]) {
        for (const z of [-0.3, 0.3]) pb.box(MAT.plastic_white, sx * 0.3, 0.16, z, 0.045, 0.32, 0.05, AO_SOFT);
        pb.box(MAT.plastic_white, sx * 0.3, 0.49, 0.03, 0.055, 0.035, 0.52);
        pb.box(MAT.plastic_white, sx * 0.3, 0.4, 0.25, 0.045, 0.18, 0.045, AO_SOFT);
        pb.box(MAT.plastic_white, sx * 0.3, 0.4, -0.17, 0.045, 0.18, 0.045, AO_SOFT);
      }
      for (let i = 0; i < 5; i++) {
        const z = 0.1 + i * 0.085;
        pb.box(MAT.plastic_white, 0, 0.345, z, 0.56, 0.026, 0.06, C1);
      }
      for (let i = 0; i < 5; i++) {
        const y = 0.37 + i * 0.085;
        const z = -0.02 - i * 0.075;
        pb.box(MAT.plastic_white, 0, y, z, 0.56, 0.026, 0.078, i % 2 ? C1 : SHADE);
        for (const sx of [-1, 1]) pb.box(MAT.plastic_white, sx * 0.3, y - 0.02, z, 0.04, 0.1, 0.08, AO_SOFT);
      }
      break;
    }
    case 'street_lamp': {
      cyl(pb, MAT.rubber_dark, 'y', 0, 0, 0, 0.24, 0.15, 0.09, 14, AO_SOFT);
      cyl(pb, MAT.steel_dark, 'y', 0, 0.24, 0, 1.62, 0.046, 0.034, 12, C1);
      cyl(pb, MAT.steel_dark, 'y', 0, 1.86, 0, 0.06, 0.07, 0.06, 12, SHADE);
      pb.box(MAT.steel_dark, 0, 2.1, 0, 0.28, 0.06, 0.28, C1);
      pb.box(MAT.lamp_glow, 0, 2.01, 0, 0.2, 0.14, 0.2, C1);
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) pb.box(MAT.steel_dark, sx * 0.125, 2.01, sz * 0.125, 0.035, 0.16, 0.035, AO_SOFT);
      pb.box(MAT.steel_dark, 0, 2.155, 0, 0.32, 0.04, 0.32, SHADE);
      pb.box(MAT.steel_dark, 0, 2.195, 0, 0.18, 0.05, 0.18, C1);
      pb.box(MAT.steel_dark, 0, 2.235, 0, 0.06, 0.04, 0.06, AO_SOFT);
      break;
    }
    case 'planter_box': {
      const w = Math.min(lenX - 0.6, 2.0);
      const d = 0.5;
      pb.box(MAT.wood_dark, 0, 0.25, 0, w, 0.5, d, AO_SOFT);
      for (const y of [0.11, 0.26, 0.41]) pb.box(MAT.wood_dark, 0, y, 0, w + 0.04, 0.055, d + 0.04, y === 0.11 ? AO : SHADE);
      for (const sx of [-1, 1]) pb.box(MAT.steel_dark, sx * (w / 2 - 0.02), 0.27, 0, 0.07, 0.54, d + 0.03, AO_SOFT);
      pb.box(MAT.pot_dark, 0, 0.512, 0, w - 0.08, 0.03, d - 0.08, AO);
      pb.box(MAT.plant_dark, 0, 0.67, 0, w - 0.22, 0.28, d - 0.22, [0.7, 0.78, 0.68]);
      let li = 0;
      for (let x = -w / 2 + 0.14; x <= w / 2 - 0.09; x += 0.15) {
        for (let k = 0; k < 3; k++) {
          const z = -0.14 + k * 0.14;
          const top = 0.63 + prand(li * 3.3) * 0.2;
          const a = li * 2.1;
          leaf(pb, li % 2 ? MAT.plant_green : MAT.plant_dark, x + prand(li * 1.7) * 0.04, 0.52, z, a, 0.25, 0.062, top - 0.52, li % 3 ? C1 : [0.85, 0.9, 0.85]);
          leaf(pb, li % 2 ? MAT.plant_dark : MAT.plant_green, x, 0.55, z, a + 2.2, 0.27, 0.066, top - 0.55, li % 2 ? C1 : [0.88, 0.92, 0.86]);
          li++;
        }
      }
      break;
    }
    case 'potted_plant': {
      cyl(pb, MAT.pot_terracotta, 'y', 0, 0, 0, 0.3, 0.15, 0.2, 16, AO_SOFT);
      cyl(pb, MAT.pot_terracotta, 'y', 0, 0.27, 0, 0.07, 0.22, 0.22, 16, C1);
      cyl(pb, MAT.pot_dark, 'y', 0, 0.335, 0, 0.012, 0.19, 0.19, 16, AO);
      cyl(pb, MAT.wood_dark, 'y', 0, 0.33, 0, 0.44, 0.036, 0.024, 8, SHADE);
      cyl(pb, MAT.wood_dark, 'y', 0.07, 0.58, 0.03, 0.22, 0.02, 0.014, 6, SHADE);
      cyl(pb, MAT.wood_dark, 'y', -0.06, 0.6, -0.04, 0.22, 0.02, 0.014, 6, SHADE);
      for (let i = 0; i < 9; i++) {
        const a = (i / 9) * Math.PI * 2 + 0.4;
        const y = 0.72 + (i % 3) * 0.15;
        const r = 0.15 + (i % 2) * 0.08;
        const x = Math.cos(a) * r;
        const z = Math.sin(a) * r;
        leaf(pb, i % 2 ? MAT.plant_green : MAT.plant_dark, x, y, z, a, 0.3, 0.085, 0.1, i % 3 === 0 ? [0.86, 0.92, 0.84] : C1);
        leaf(pb, i % 2 ? MAT.plant_dark : MAT.plant_green, x * 0.6, y + 0.05, z * 0.6, a + 2.4, 0.3, 0.09, 0.12, C1);
      }
      for (let i = 0; i < 4; i++) {
        const a = i * 1.57 + 0.3;
        leaf(pb, MAT.plant_green, Math.cos(a) * 0.05, 1.0, Math.sin(a) * 0.05, a, 0.27, 0.08, 0.16, C1);
      }
      break;
    }
    case 'wastebasket': {
      cyl(pb, MAT.rubber_dark, 'y', 0, 0, 0, 0.42, 0.14, 0.17, 16, [0.9, 0.9, 0.9], false);
      cyl(pb, MAT.plastic_dark, 'y', 0, 0.395, 0, 0.028, 0.176, 0.176, 16, C1, false);
      cyl(pb, MAT.plastic_dark, 'y', 0, 0, 0, 0.012, 0.141, 0.141, 16, AO);
      cyl(pb, MAT.plastic_dark, 'y', 0, 0.33, 0, 0.012, 0.15, 0.15, 16, [0.32, 0.32, 0.3]);
      break;
    }
    case 'water_cooler': {
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) pb.box(MAT.rubber_dark, sx * 0.13, 0.02, sz * 0.13, 0.06, 0.04, 0.06, AO);
      pb.box(MAT.plastic_beige, 0, 0.43, 0, 0.36, 0.8, 0.36);
      pb.box(MAT.plastic_beige, 0, 0.845, 0, 0.38, 0.035, 0.38, SHADE);
      pb.box(MAT.plastic_dark, 0, 0.44, 0.168, 0.24, 0.2, 0.03, AO);
      pb.box(MAT.steel, 0, 0.442, 0.186, 0.2, 0.014, 0.024, SHADE);
      for (let i = 0; i < 4; i++) pb.box(MAT.steel_dark, -0.06 + i * 0.04, 0.45, 0.188, 0.008, 0.022, 0.022, AO);
      pb.box(MAT.plastic_blue, -0.05, 0.64, 0.185, 0.04, 0.055, 0.05, C1);
      pb.box(MAT.plastic_red, 0.05, 0.64, 0.185, 0.04, 0.055, 0.05, C1);
      pb.box(MAT.plastic_white, -0.05, 0.675, 0.2, 0.045, 0.022, 0.03, SHADE);
      pb.box(MAT.plastic_white, 0.05, 0.675, 0.2, 0.045, 0.022, 0.03, SHADE);
      pb.box(MAT.paper, 0, 0.765, 0.182, 0.2, 0.075, 0.006, [0.92, 0.94, 0.98]);
      cyl(pb, MAT.plastic_dark, 'y', 0, 0.862, 0, 0.035, 0.15, 0.15, 16, AO_SOFT);
      cyl(pb, MAT.water_blue, 'y', 0, 0.875, 0, 0.2, 0.125, 0.132, 18, [0.9, 0.95, 1]);
      cyl(pb, MAT.water_blue, 'y', 0, 1.075, 0, 0.04, 0.132, 0.05, 18, [0.86, 0.93, 1]);
      cyl(pb, MAT.plastic_blue, 'y', 0, 1.105, 0, 0.018, 0.045, 0.045, 12, SHADE);
      break;
    }
    case 'mop_bucket': {
      cyl(pb, MAT.plastic_yellow, 'y', 0, 0, 0, 0.34, 0.17, 0.21, 16, C1, false);
      cyl(pb, MAT.plastic_yellow, 'y', 0, 0, 0, 0.012, 0.171, 0.171, 16, AO);
      cyl(pb, MAT.plastic_yellow, 'y', 0, 0.25, 0, 0.012, 0.196, 0.196, 16, [0.5, 0.5, 0.42]);
      cyl(pb, MAT.plastic_yellow, 'y', 0, 0.33, 0, 0.025, 0.216, 0.216, 16, SHADE, false);
      pb.box(MAT.plastic_yellow, 0.05, 0.4, -0.02, 0.2, 0.13, 0.22, [0.82, 0.82, 0.84]);
      pb.box(MAT.plastic_dark, 0.05, 0.458, -0.02, 0.16, 0.03, 0.18, AO_SOFT);
      pb.box(MAT.wood_dark, 0.14, 0.36, -0.15, 0.035, 0.72, 0.035, C1);
      pb.box(MAT.fabric_grey, 0.14, 0.52, -0.15, 0.1, 0.2, 0.1, [0.78, 0.78, 0.76]);
      pb.box(MAT.fabric_grey, 0.14, 0.2, -0.15, 0.12, 0.16, 0.12, [0.68, 0.68, 0.66]);
      break;
    }
    case 'stairs': {
      const rise = 0.165;
      const run = 0.25;
      const startZ = -0.82;
      for (let i = 0; i < 6; i++) {
        const top = rise * (i + 1);
        const zc = startZ + run * (i + 0.5);
        pb.box(MAT.wood_dark, 0, top / 2, zc, 1.0, top, run, i % 2 ? SHADE : C1);
        pb.box(MAT.rubber_dark, 0, top + 0.007, zc, 1.03, 0.018, run + 0.025, AO_SOFT);
      }
      const landTop = rise * 6;
      const zLand = startZ + run * 6 + 0.16;
      pb.box(MAT.wood_dark, 0, (landTop - 0.025) / 2, zLand, 1.2, landTop - 0.025, 0.32, SHADE);
      pb.box(MAT.rubber_dark, 0, landTop + 0.005, zLand, 1.22, 0.018, 0.32, AO_SOFT);
      for (const sx of [-1, 1]) {
        pb.box(MAT.steel_dark, sx * 0.52, 0.42, 0.04, 0.04, 0.09, 1.7, AO_SOFT);
        pb.box(MAT.steel_dark, sx * 0.52, 0.3, startZ - 0.02, 0.04, 0.6, 0.04, AO_SOFT);
        pb.box(MAT.steel_dark, sx * 0.52, 0.75, 0.9, 0.04, 0.6, 0.04, AO_SOFT);
      }
      break;
    }
    case 'lcd_monitor': {
      const w = Math.min(lenX - 0.3, 0.44);
      pb.box(MAT.plastic_dark, 0, 0.012, 0.0, w - 0.1, 0.024, 0.22, AO_SOFT);
      pb.box(MAT.plastic_dark, 0, 0.09, -0.04, 0.06, 0.15, 0.04, AO_SOFT);
      pb.box(MAT.plastic_dark, 0, 0.285, -0.02, w, 0.31, 0.045, C1);
      pb.box(MAT.plastic_dark, 0, 0.285, 0.003, w - 0.03, 0.27, 0.012, AO);
      artQuad(pb, MAT.art_monitor, 0, 0.285, 0.011, w - 0.06, 0.235);
      break;
    }
    case 'led_work_light': {
      pb.box(MAT.rubber_dark, 0, 0.015, 0, 0.3, 0.03, 0.22, AO);
      for (const sx of [-1, 1]) {
        pb.box(MAT.steel_dark, sx * 0.12, 0.13, 0, 0.03, 0.22, 0.03, AO_SOFT);
        pb.box(MAT.steel_dark, sx * 0.12, 0.02, 0.05, 0.035, 0.02, 0.16, AO_SOFT);
      }
      pb.box(MAT.steel_dark, 0, 0.25, 0, 0.5, 0.14, 0.07, C1);
      pb.box(MAT.light_lens, 0, 0.25, 0.036, 0.46, 0.1, 0.012, C1);
      pb.box(MAT.steel_dark, 0, 0.33, 0, 0.34, 0.025, 0.025, SHADE);
      for (const sx of [-1, 1]) pb.box(MAT.steel_dark, sx * 0.16, 0.3, 0, 0.025, 0.06, 0.025, SHADE);
      break;
    }
    case 'energy_drink_can': {
      const s = 0.033;
      const h = 0.16;
      pb.box(MAT.plastic_blue, 0, h / 2, 0, s * 2, h, s * 2, SHADE);
      // front, side and back label faces with upright uvs
      pb.quad(MAT.art_can, [[s + 0.0006, h, -s], [s + 0.0006, h, s], [s + 0.0006, 0, s], [s + 0.0006, 0, -s]], [1, 0, 0], [[0, 0], [1, 0], [1, 1], [0, 1]]);
      pb.quad(MAT.art_can, [[-s - 0.0006, h, s], [-s - 0.0006, h, -s], [-s - 0.0006, 0, -s], [-s - 0.0006, 0, s]], [-1, 0, 0], [[0, 0], [1, 0], [1, 1], [0, 1]]);
      pb.quad(MAT.art_can, [[s, h, -s - 0.0006], [-s, h, -s - 0.0006], [-s, 0, -s - 0.0006], [s, 0, -s - 0.0006]], [0, 0, -1], [[0, 0], [1, 0], [1, 1], [0, 1]]);
      pb.box(MAT.chrome, 0, h + 0.006, 0, 0.056, 0.012, 0.056, C1);
      pb.box(MAT.chrome, 0, 0.004, 0, 0.062, 0.008, 0.062, AO);
      artQuad(pb, MAT.art_can, 0, h / 2, s + 0.0007, s * 2, h);
      break;
    }
    default: {
      // unknown prop: plain carton sized to the footprint
      const w = Math.min(lenX - 0.25, 0.8);
      const d = Math.min(depZ - 0.25, 0.6);
      const h = Math.min(height, 1.0);
      pb.box(MAT.cardboard, 0, h / 2, 0, w, h, d, C1);
      pb.box(MAT.cardboard_dark, 0, h + 0.004, 0, 0.07, 0.008, d, AO_SOFT);
      break;
    }
  }
  void W;
  void D;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Emit world-space geometry for one engine prop. `ox, oy` are the super-chunk's world-cell
 * origin (the props' x/y are super-chunk-local cell coordinates).
 */
export function buildPropGeometry(pb: PropBuilder, p: Prop, ox: number, oy: number): void {
  const def = propsData.catalog[p.defId];
  const height = def?.height ?? 1.0;
  const px0 = ox + p.x;
  const pz0 = oy + p.y;

  if (p.place === 'wall') {
    const side = p.wall ?? 'N';
    let wx = px0 + p.w / 2;
    let wz = pz0 + p.h / 2;
    let yaw = 0;
    if (side === 'N') {
      wz = pz0 + 0.03;
      yaw = 0;
    } else if (side === 'S') {
      wz = pz0 + p.h - 0.03;
      yaw = Math.PI;
    } else if (side === 'W') {
      wx = px0 + 0.03;
      yaw = Math.PI / 2;
    } else {
      wx = px0 + p.w - 0.03;
      yaw = -Math.PI / 2;
    }
    const yc = p.z ?? def?.z ?? 1.7;
    pb.setTransform(wx, 0, wz, yaw);
    buildWallProp(pb, p.defId, yc);
    return;
  }

  // Floor prop.
  let yaw = 0;
  if (p.wall === 'N') yaw = 0;
  else if (p.wall === 'S') yaw = Math.PI;
  else if (p.wall === 'W') yaw = Math.PI / 2;
  else if (p.wall === 'E') yaw = -Math.PI / 2;
  else yaw = p.rot ? Math.PI / 2 : 0;
  const rot90 = Math.abs(Math.abs(yaw) - Math.PI / 2) < 1e-6;
  const lenX = rot90 ? p.h : p.w;
  const depZ = rot90 ? p.w : p.h;
  const cx = px0 + p.w / 2;
  const cz = pz0 + p.h / 2;
  pb.setTransform(cx, 0, cz, yaw);
  const ctx: Ctx = { pb, cx, cz, yaw };
  buildFloorProp(pb, ctx, p.defId, lenX, depZ, height);
  reset(pb, ctx);
}

/** A still figure from one of the engine's actor slots. Stands at world (wx,wz), 1.74 m tall. */
export function buildActorGeometry(pb: PropBuilder, wx: number, wz: number, yaw: number): void {
  pb.setTransform(wx, 0, wz, yaw);
  const suit = MAT.fabric_grey;
  // shoes and legs
  for (const sx of [-1, 1]) {
    pb.box(MAT.plastic_dark, sx * 0.095, 0.035, 0.03, 0.14, 0.07, 0.27, AO);
    pb.box(suit, sx * 0.095, 0.46, 0, 0.14, 0.84, 0.16, [0.82, 0.82, 0.82]);
  }
  // torso / suit jacket
  pb.box(suit, 0, 1.11, 0, 0.44, 0.56, 0.23, C1);
  pb.box(suit, 0, 0.845, 0, 0.465, 0.035, 0.25, AO_SOFT);
  // shirt and tie
  pb.box(MAT.paper, 0, 1.25, 0.118, 0.1, 0.26, 0.012, [0.92, 0.92, 0.9]);
  pb.box(MAT.plastic_dark, 0, 1.22, 0.126, 0.036, 0.21, 0.01, AO_SOFT);
  // lapels
  for (const sx of [-1, 1]) pb.box(suit, sx * 0.085, 1.24, 0.121, 0.09, 0.25, 0.014, SHADE);
  // arms hanging at the sides
  for (const sx of [-1, 1]) {
    pb.box(suit, sx * 0.275, 1.11, 0, 0.11, 0.58, 0.14, [0.86, 0.86, 0.86]);
    pb.box(suit, sx * 0.275, 0.82, 0.0, 0.105, 0.04, 0.135, AO_SOFT);
    pb.box(MAT.paper, sx * 0.275, 0.71, 0.02, 0.075, 0.16, 0.085, [0.88, 0.86, 0.82]);
  }
  // neck and head
  cyl(pb, MAT.paper, 'y', 0, 1.39, 0, 0.09, 0.05, 0.048, 10, [0.82, 0.8, 0.76]);
  pb.box(MAT.paper, 0, 1.57, 0, 0.19, 0.25, 0.21, [0.9, 0.86, 0.8]);
  pb.box(MAT.paper, 0, 1.47, 0.075, 0.14, 0.08, 0.07, [0.84, 0.8, 0.74]);
  // hair
  pb.box(MAT.plastic_dark, 0, 1.705, -0.012, 0.2, 0.06, 0.22, SHADE);
  pb.box(MAT.plastic_dark, 0, 1.6, -0.108, 0.2, 0.19, 0.03, AO_SOFT);
  // eyes: two dark voids
  for (const sx of [-1, 1]) pb.box(MAT.plastic_dark, sx * 0.046, 1.585, 0.105, 0.036, 0.022, 0.004, AO);
  pb.box(MAT.plastic_dark, 0, 1.515, 0.105, 0.06, 0.008, 0.004, SHADE2);
}
