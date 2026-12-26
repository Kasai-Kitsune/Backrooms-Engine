// Procedural sprite textures for props, wall items and actors in the walk raycaster.
// Each prop is drawn once into a small RGBA texture with gradients, panel details, edges and
// grain (instead of flat coloured rectangles), then billboarded with alpha blending and
// per-sprite lighting in walk.ts.

import { propsData } from '../core/index';
import { hash2, smoothstep } from './textures';

export interface SpriteTex {
  w: number;
  h: number;
  r: Uint8Array;
  g: Uint8Array;
  b: Uint8Array;
  a: Uint8Array;
}

type C3 = [number, number, number];

const rgb = (r: number, g: number, b: number): C3 => [r / 255, g / 255, b / 255];
const mix3 = (a: C3, b: C3, t: number): C3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const mul3 = (a: C3, k: number): C3 => [Math.min(1, a[0] * k), Math.min(1, a[1] * k), Math.min(1, a[2] * k)];

const metal = (k: number): C3 => rgb(128 * k, 134 * k, 136 * k);
const wood = (k: number): C3 => rgb(142 * k, 106 * k, 70 * k);
const card = (k: number): C3 => rgb(170 * k, 132 * k, 86 * k);

class Art {
  readonly W: number;
  readonly H: number;
  readonly R: Float32Array;
  readonly G: Float32Array;
  readonly B: Float32Array;
  readonly A: Float32Array;

  constructor(w: number, h: number) {
    this.W = w;
    this.H = h;
    this.R = new Float32Array(w * h);
    this.G = new Float32Array(w * h);
    this.B = new Float32Array(w * h);
    this.A = new Float32Array(w * h);
  }

  private blend(i: number, c: C3, a: number): void {
    if (a <= 0.001) return;
    if (a > 1) a = 1;
    const da = this.A[i];
    const oa = a + da * (1 - a);
    if (oa <= 0) return;
    const k = da * (1 - a);
    this.R[i] = (c[0] * a + this.R[i] * k) / oa;
    this.G[i] = (c[1] * a + this.G[i] * k) / oa;
    this.B[i] = (c[2] * a + this.B[i] * k) / oa;
    this.A[i] = oa;
  }

  rect(x0: number, y0: number, x1: number, y1: number, c: C3, a = 1): void {
    const px0 = Math.max(0, Math.round(x0 * this.W));
    const px1 = Math.min(this.W - 1, Math.round(x1 * this.W) - 1);
    const py0 = Math.max(0, Math.round(y0 * this.H));
    const py1 = Math.min(this.H - 1, Math.round(y1 * this.H) - 1);
    for (let y = py0; y <= py1; y++) for (let x = px0; x <= px1; x++) this.blend(y * this.W + x, c, a);
  }

  /** Linear gradient over a rect. horiz=false: top → bottom; horiz=true: left → right. */
  grad(x0: number, y0: number, x1: number, y1: number, c0: C3, c1: C3, horiz = false, a = 1): void {
    const px0 = Math.max(0, Math.round(x0 * this.W));
    const px1 = Math.min(this.W - 1, Math.round(x1 * this.W) - 1);
    const py0 = Math.max(0, Math.round(y0 * this.H));
    const py1 = Math.min(this.H - 1, Math.round(y1 * this.H) - 1);
    if (px1 < px0 || py1 < py0) return;
    const span = horiz ? Math.max(1, px1 - px0) : Math.max(1, py1 - py0);
    for (let y = py0; y <= py1; y++) {
      for (let x = px0; x <= px1; x++) {
        const t = horiz ? (x - px0) / span : (y - py0) / span;
        this.blend(y * this.W + x, mix3(c0, c1, t), a);
      }
    }
  }

  /** Ellipse; rx and ry are fractions of the texture width / height. */
  ellipse(cx: number, cy: number, rx: number, ry: number, c: C3, a = 1, soft = 0.14): void {
    const px0 = Math.max(0, Math.floor((cx - rx * (1 + soft)) * this.W));
    const px1 = Math.min(this.W - 1, Math.ceil((cx + rx * (1 + soft)) * this.W));
    const py0 = Math.max(0, Math.floor((cy - ry * (1 + soft)) * this.H));
    const py1 = Math.min(this.H - 1, Math.ceil((cy + ry * (1 + soft)) * this.H));
    for (let y = py0; y <= py1; y++) {
      for (let x = px0; x <= px1; x++) {
        const dx = ((x + 0.5) / this.W - cx) / rx;
        const dy = ((y + 0.5) / this.H - cy) / ry;
        const r = Math.hypot(dx, dy);
        const cov = smoothstep(1 + soft, 1 - soft, r);
        this.blend(y * this.W + x, c, a * cov);
      }
    }
  }

  /** Shaded sphere-like blob (for foliage, lamps, bottles): ellipse with a lit top-left side. */
  orb(cx: number, cy: number, rx: number, ry: number, c: C3, a = 1): void {
    const px0 = Math.max(0, Math.floor((cx - rx * 1.1) * this.W));
    const px1 = Math.min(this.W - 1, Math.ceil((cx + rx * 1.1) * this.W));
    const py0 = Math.max(0, Math.floor((cy - ry * 1.1) * this.H));
    const py1 = Math.min(this.H - 1, Math.ceil((cy + ry * 1.1) * this.H));
    for (let y = py0; y <= py1; y++) {
      for (let x = px0; x <= px1; x++) {
        const dx = ((x + 0.5) / this.W - cx) / rx;
        const dy = ((y + 0.5) / this.H - cy) / ry;
        const r = Math.hypot(dx, dy);
        const cov = smoothstep(1.06, 0.9, r);
        if (cov <= 0.001) continue;
        const lit = 0.62 + 0.5 * Math.max(0, -dx * 0.6 - dy * 0.7) - 0.18 * r;
        this.blend(y * this.W + x, mul3(c, lit), a * cov);
      }
    }
  }

  /** Line segment with round caps. Endpoints normalised, width in texture pixels. */
  line(x0: number, y0: number, x1: number, y1: number, wPx: number, c: C3, a = 1): void {
    const ax = x0 * this.W;
    const ay = y0 * this.H;
    const bx = x1 * this.W;
    const by = y1 * this.H;
    const len = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(len * 2));
    const rad = Math.max(0.5, wPx * 0.5);
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const cx = ax + (bx - ax) * t;
      const cy = ay + (by - ay) * t;
      const px0 = Math.max(0, Math.floor(cx - rad - 1));
      const px1 = Math.min(this.W - 1, Math.ceil(cx + rad + 1));
      const py0 = Math.max(0, Math.floor(cy - rad - 1));
      const py1 = Math.min(this.H - 1, Math.ceil(cy + rad + 1));
      for (let y = py0; y <= py1; y++) {
        for (let x = px0; x <= px1; x++) {
          const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
          const cov = smoothstep(rad + 0.6, rad - 0.4, d);
          this.blend(y * this.W + x, c, a * cov);
        }
      }
    }
  }

  /** Multiply RGB by hashed micro-noise inside a rect (only where something is drawn). */
  speckle(x0: number, y0: number, x1: number, y1: number, amt: number, seed: number): void {
    const px0 = Math.max(0, Math.floor(x0 * this.W));
    const px1 = Math.min(this.W - 1, Math.ceil(x1 * this.W));
    const py0 = Math.max(0, Math.floor(y0 * this.H));
    const py1 = Math.min(this.H - 1, Math.ceil(y1 * this.H));
    for (let y = py0; y <= py1; y++) {
      for (let x = px0; x <= px1; x++) {
        const i = y * this.W + x;
        if (this.A[i] < 0.03) continue;
        const f = 1 + (hash2(x, y, seed) - 0.5) * amt;
        this.R[i] *= f;
        this.G[i] *= f;
        this.B[i] *= f;
      }
    }
  }

  finish(): SpriteTex {
    const n = this.W * this.H;
    const r = new Uint8Array(n);
    const g = new Uint8Array(n);
    const b = new Uint8Array(n);
    const a = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const al = this.A[i];
      if (al <= 0.01) continue;
      r[i] = Math.round(Math.max(0, Math.min(1, this.R[i])) * 255);
      g[i] = Math.round(Math.max(0, Math.min(1, this.G[i])) * 255);
      b[i] = Math.round(Math.max(0, Math.min(1, this.B[i])) * 255);
      a[i] = Math.round(Math.min(1, al) * 255);
    }
    return { w: this.W, h: this.H, r, g, b, a };
  }
}

/* ------------------------------------------------------------------ */
/* Art                                                                 */
/* ------------------------------------------------------------------ */

type DrawFn = (art: Art, defId: string) => void;

const drawDesk: DrawFn = (a) => {
  // Top surface strip, front edge, pedestal drawers, modesty panel, legs.
  a.grad(0.02, 0.1, 0.98, 0.3, rgb(182, 166, 134), rgb(142, 126, 98));
  a.rect(0.02, 0.1, 0.98, 0.13, rgb(206, 194, 164), 0.8);
  a.rect(0.02, 0.3, 0.98, 0.37, rgb(88, 78, 62));
  a.rect(0.06, 0.37, 0.6, 0.92, rgb(62, 58, 52));
  a.grad(0.6, 0.37, 0.92, 0.96, rgb(136, 128, 112), rgb(92, 86, 76));
  for (const yy of [0.42, 0.66]) {
    a.rect(0.62, yy, 0.9, yy + 0.018, rgb(54, 50, 44));
    a.rect(0.62, yy + 0.25, 0.9, yy + 0.27, rgb(54, 50, 44));
    a.grad(0.72, yy + 0.06, 0.8, yy + 0.1, rgb(196, 192, 178), rgb(120, 116, 106), true);
  }
  a.grad(0.06, 0.58, 0.6, 0.96, rgb(104, 96, 82), rgb(60, 54, 46));
  a.rect(0.06, 0.4, 0.1, 1.0, rgb(56, 52, 46));
  a.rect(0.56, 0.4, 0.6, 1.0, rgb(56, 52, 46));
};

const drawCabinet: DrawFn = (a) => {
  a.grad(0.08, 0.02, 0.92, 1.0, rgb(132, 140, 132), rgb(80, 88, 84));
  a.rect(0.06, 0.02, 0.94, 0.07, rgb(158, 164, 154), 0.85);
  for (const [y0, y1] of [
    [0.1, 0.5],
    [0.54, 0.95],
  ] as Array<[number, number]>) {
    a.grad(0.13, y0, 0.87, y1, rgb(118, 126, 120), rgb(82, 90, 86));
    a.rect(0.13, y0, 0.87, y0 + 0.012, rgb(50, 56, 54));
    a.rect(0.13, y1 - 0.012, 0.87, y1, rgb(50, 56, 54));
    a.rect(0.13, y0, 0.142, y1, rgb(54, 60, 58));
    a.rect(0.858, y0, 0.87, y1, rgb(54, 60, 58));
    // Pull handle and label holder.
    a.grad(0.37, y0 + 0.1, 0.63, y0 + 0.14, rgb(196, 198, 190), rgb(110, 112, 106));
    a.rect(0.36, y0 + 0.09, 0.64, y0 + 0.105, rgb(54, 58, 56));
    a.rect(0.56, y0 + 0.21, 0.7, y0 + 0.26, rgb(206, 200, 176), 0.9);
    a.rect(0.58, y0 + 0.23, 0.68, y0 + 0.24, rgb(70, 66, 58), 0.8);
  }
  a.rect(0.08, 0.96, 0.92, 1.0, rgb(36, 38, 38), 0.7);
  a.ellipse(0.74, 0.9, 0.05, 0.025, rgb(120, 78, 48), 0.6);
};

const drawTable: DrawFn = (a) => {
  a.grad(0.02, 0.04, 0.98, 0.34, rgb(186, 170, 140), rgb(148, 132, 104));
  a.rect(0.02, 0.04, 0.98, 0.075, rgb(212, 200, 172), 0.8);
  a.rect(0.02, 0.34, 0.98, 0.5, rgb(86, 74, 58));
  a.grad(0.1, 0.02, 0.17, 1.0, rgb(176, 180, 176), rgb(84, 88, 88), true);
  a.grad(0.83, 0.02, 0.9, 1.0, rgb(176, 180, 176), rgb(84, 88, 88), true);
  a.rect(0.4, 0.52, 0.6, 0.66, rgb(84, 86, 82));
};

const drawOfficeChair: DrawFn = (a) => {
  a.grad(0.16, 0.04, 0.84, 0.54, rgb(96, 84, 72), rgb(54, 46, 40));
  a.ellipse(0.5, 0.28, 0.24, 0.15, rgb(88, 76, 64), 0.5);
  a.rect(0.16, 0.4, 0.84, 0.56, rgb(44, 38, 34));
  a.grad(0.12, 0.56, 0.88, 0.7, rgb(104, 90, 76), rgb(60, 52, 44));
  a.rect(0.46, 0.7, 0.54, 0.86, rgb(58, 60, 62));
  a.grad(0.46, 0.7, 0.54, 0.86, rgb(128, 130, 130), rgb(52, 54, 56), true);
  a.ellipse(0.5, 0.9, 0.34, 0.05, rgb(48, 50, 52));
  a.ellipse(0.2, 0.95, 0.05, 0.03, rgb(26, 26, 28));
  a.ellipse(0.8, 0.95, 0.05, 0.03, rgb(26, 26, 28));
  a.rect(0.14, 0.6, 0.86, 0.63, rgb(38, 32, 28), 0.7);
};

const drawFoldingChair: DrawFn = (a) => {
  // Back legs and frame.
  a.line(0.28, 0.05, 0.28, 0.72, 2.4, rgb(128, 124, 114));
  a.line(0.72, 0.05, 0.72, 0.72, 2.4, rgb(128, 124, 114));
  a.line(0.28, 0.72, 0.78, 0.97, 2.2, rgb(104, 100, 92));
  a.line(0.72, 0.72, 0.22, 0.97, 2.2, rgb(104, 100, 92));
  // Padded back and seat.
  a.grad(0.24, 0.07, 0.76, 0.36, rgb(120, 92, 66), rgb(74, 56, 42));
  a.rect(0.24, 0.07, 0.76, 0.1, rgb(140, 112, 82), 0.8);
  a.grad(0.2, 0.46, 0.8, 0.58, rgb(126, 98, 70), rgb(78, 60, 44));
  a.rect(0.28, 0.05, 0.35, 0.09, rgb(110, 106, 98));
  a.rect(0.65, 0.05, 0.72, 0.09, rgb(110, 106, 98));
};

const drawBoxes: DrawFn = (a) => {
  const box = (x0: number, y0: number, x1: number, y1: number, k: number, taped: boolean) => {
    a.grad(x0, y0, x1, y1, card(k * 1.1), card(k * 0.78));
    a.rect(x0, y0, x1, y0 + (y1 - y0) * 0.12, card(k * 1.28), 0.9);
    a.rect(x0, y0, x1, y0 + (y1 - y0) * 0.027, rgb(60, 44, 28), 0.85);
    a.rect(x0, y1 - (y1 - y0) * 0.03, x1, y1, rgb(52, 38, 24), 0.8);
    if (taped) a.rect((x0 + x1) / 2 - (x1 - x0) * 0.05, y0, (x0 + x1) / 2 + (x1 - x0) * 0.05, y1, rgb(196, 168, 122), 0.6);
    a.rect(x0 + (x1 - x0) * 0.1, y0 + (y1 - y0) * 0.4, x0 + (x1 - x0) * 0.4, y0 + (y1 - y0) * 0.62, rgb(222, 214, 192), 0.85);
    a.rect(x0 + (x1 - x0) * 0.14, y0 + (y1 - y0) * 0.46, x0 + (x1 - x0) * 0.36, y0 + (y1 - y0) * 0.5, rgb(70, 62, 52), 0.7);
    a.line(x0, y0, x0, y1, 1.6, rgb(64, 46, 28), 0.75);
    a.line(x1, y0, x1, y1, 1.6, rgb(56, 40, 24), 0.8);
  };
  box(0.04, 0.66, 0.56, 0.98, 0.86, false);
  box(0.52, 0.6, 0.96, 0.98, 0.8, true);
  box(0.1, 0.36, 0.66, 0.68, 0.95, true);
  box(0.24, 0.12, 0.74, 0.4, 1.04, false);
};

const drawShelf: DrawFn = (a, defId) => {
  const retail = defId === 'display_shelf';
  a.rect(0.03, 0.02, 0.97, 0.99, rgb(46, 48, 48));
  const shelfY = [0.24, 0.48, 0.72, 0.96];
  const itemColours: C3[] = [rgb(120, 92, 66), rgb(98, 110, 120), rgb(150, 130, 92), rgb(108, 96, 88), rgb(84, 98, 84), rgb(140, 112, 84), rgb(102, 104, 128)];
  // Back panel gradient.
  a.grad(0.08, 0.06, 0.92, 0.96, rgb(70, 72, 70), rgb(38, 40, 40));
  for (let s = 0; s < 3; s++) {
    const top = s === 0 ? 0.06 : shelfY[s - 1] + 0.02;
    const bot = shelfY[s];
    let x = 0.1;
    let k = 0;
    while (x < 0.88) {
      const w = 0.08 + 0.1 * hash2(s * 7 + k, 3, 41);
      const h = (bot - top) * (0.55 + 0.35 * hash2(k, s, 77));
      if (x + w > 0.9) break;
      const c = itemColours[(s * 3 + k * 2 + defId.length) % itemColours.length];
      a.grad(x, bot - h, x + w, bot, mul3(c, 1.12), mul3(c, 0.74));
      a.rect(x, bot - h, x + w, bot - h + 0.08, mul3(c, 1.3), 0.6);
      a.rect(x + w - 0.012, bot - h, x + w, bot, rgb(24, 24, 24), 0.55);
      x += w + 0.025;
      k++;
    }
    // Shelf board with a lit front edge.
    a.grad(0.05, shelfY[s] - 0.03, 0.95, shelfY[s] + 0.02, retail ? rgb(176, 176, 168) : rgb(120, 122, 122), rgb(64, 66, 68));
    a.rect(0.05, shelfY[s] - 0.03, 0.95, shelfY[s] - 0.018, rgb(150, 152, 150), 0.8);
  }
  // Uprights.
  a.grad(0.03, 0.02, 0.085, 1.0, rgb(142, 146, 146), rgb(74, 78, 80));
  a.grad(0.915, 0.02, 0.97, 1.0, rgb(142, 146, 146), rgb(74, 78, 80));
  if (retail) {
    a.rect(0.3, 0.01, 0.7, 0.07, rgb(158, 62, 48));
    a.rect(0.34, 0.03, 0.66, 0.05, rgb(232, 222, 198), 0.8);
  }
};

const drawPallet: DrawFn = (a) => {
  a.rect(0.02, 0.16, 0.98, 0.98, rgb(34, 26, 18), 0.55);
  for (const [y0, y1, k] of [
    [0.12, 0.36, 1.02],
    [0.4, 0.64, 0.94],
    [0.68, 0.92, 0.88],
  ] as Array<[number, number, number]>) {
    a.grad(0.0, y0, 1.0, y1, wood(k * 1.12), wood(k * 0.84));
    a.rect(0.0, y0, 1.0, y0 + 0.035, wood(k * 1.3), 0.75);
  }
  for (const x of [0.14, 0.48, 0.82]) {
    a.rect(x - 0.035, 0.2, x + 0.035, 0.44, wood(0.72), 0.85);
    a.rect(x - 0.035, 0.48, x + 0.035, 0.72, wood(0.66), 0.85);
  }
};

const drawCounter: DrawFn = (a, defId) => {
  const checkout = defId === 'checkout_counter';
  a.rect(0.03, 0.2, 0.97, 0.88, rgb(86, 78, 68));
  a.grad(0.04, 0.22, 0.96, 0.86, rgb(126, 112, 94), rgb(82, 72, 60));
  // Cabinet doors with handles.
  const doors = checkout ? 3 : 4;
  for (let d = 1; d < doors; d++) {
    const x = 0.04 + ((0.92 / doors) * d);
    a.rect(x - 0.006, 0.24, x + 0.006, 0.84, rgb(50, 44, 38), 0.85);
  }
  for (let d = 0; d < doors; d++) {
    const xc = 0.04 + (0.92 / doors) * (d + 0.5);
    a.grad(xc - 0.04, 0.36, xc + 0.04, 0.42, rgb(190, 188, 176), rgb(100, 98, 90));
  }
  a.rect(0.03, 0.86, 0.97, 0.99, rgb(44, 42, 40));
  // Countertop with lit front edge.
  a.grad(0.01, 0.1, 0.99, 0.22, rgb(196, 186, 162), rgb(152, 140, 118));
  a.rect(0.01, 0.1, 0.99, 0.13, rgb(220, 212, 190), 0.8);
  a.rect(0.01, 0.2, 0.99, 0.25, rgb(62, 54, 44));
  if (checkout) {
    // Cash register.
    a.grad(0.6, 0.0, 0.86, 0.12, rgb(112, 114, 112), rgb(64, 66, 68));
    a.rect(0.63, 0.04, 0.83, 0.085, rgb(56, 60, 52));
    a.rect(0.6, 0.09, 0.86, 0.13, rgb(84, 86, 84));
    for (let r = 0; r < 2; r++) for (let c = 0; c < 5; c++) a.rect(0.64 + c * 0.04, 0.03 + r * 0.018, 0.66 + c * 0.04, 0.042 + r * 0.018, rgb(192, 190, 176), 0.8);
  }
};

const drawLocker: DrawFn = (a) => {
  a.grad(0.02, 0.03, 0.98, 0.99, rgb(108, 122, 126), rgb(64, 76, 80));
  const n = 4;
  for (let k = 0; k < n; k++) {
    const x0 = 0.02 + (0.96 / n) * k + 0.012;
    const x1 = 0.02 + (0.96 / n) * (k + 1) - 0.012;
    a.grad(x0, 0.06, x1, 0.97, rgb(124, 138, 140 + (k % 2) * 4), rgb(74, 86, 90));
    a.rect(x0, 0.06, x1, 0.075, rgb(150, 164, 166), 0.8);
    a.rect(x0, 0.06, x0 + 0.008, 0.97, rgb(40, 48, 52), 0.8);
    a.rect(x1 - 0.008, 0.06, x1, 0.97, rgb(40, 48, 52), 0.8);
    // Vents.
    for (let v = 0; v < 3; v++) a.rect(x0 + 0.02, 0.12 + v * 0.035, x1 - 0.02, 0.132 + v * 0.035, rgb(34, 40, 44), 0.9);
    // Number plate, handle and hinge.
    a.rect((x0 + x1) / 2 - 0.022, 0.3, (x0 + x1) / 2 + 0.022, 0.33, rgb(206, 200, 178), 0.9);
    a.rect(x1 - 0.035, 0.44, x1 - 0.022, 0.56, rgb(178, 182, 178));
    a.rect(x0 + 0.006, 0.12, x0 + 0.02, 0.2, rgb(56, 62, 64));
    a.rect(x0 + 0.006, 0.8, x0 + 0.02, 0.88, rgb(56, 62, 64));
  }
  a.rect(0.02, 0.97, 0.98, 1.0, rgb(28, 32, 34), 0.65);
};

const drawBench: DrawFn = (a) => {
  for (const [y0, y1, k] of [
    [0.12, 0.22, 1.06],
    [0.26, 0.36, 0.98],
    [0.4, 0.5, 1.02],
  ] as Array<[number, number, number]>) {
    a.grad(0.03, y0, 0.97, y1, wood(k * 1.12), wood(k * 0.82));
    a.rect(0.03, y0, 0.97, y0 + 0.025, wood(k * 1.3), 0.75);
  }
  a.grad(0.07, 0.5, 0.13, 1.0, rgb(124, 128, 128), rgb(58, 60, 64), true);
  a.grad(0.87, 0.5, 0.93, 1.0, rgb(124, 128, 128), rgb(58, 60, 64), true);
  a.rect(0.13, 0.72, 0.87, 0.77, rgb(56, 58, 62));
};

const drawLoungeChair: DrawFn = (a, defId) => {
  const pool = defId === 'pool_chair';
  const body = pool ? rgb(222, 230, 228) : rgb(104, 88, 74);
  const dark = pool ? rgb(150, 164, 166) : rgb(58, 48, 42);
  const light = pool ? rgb(246, 250, 248) : rgb(138, 118, 98);
  a.grad(0.22, 0.06, 0.78, 0.58, light, body);
  a.grad(0.16, 0.56, 0.84, 0.72, body, dark);
  a.rect(0.16, 0.62, 0.84, 0.74, dark, 0.85);
  // Arm rests.
  a.grad(0.05, 0.44, 0.19, 0.64, light, dark);
  a.grad(0.81, 0.44, 0.95, 0.64, light, dark);
  if (pool) {
    // Slats across the back.
    for (let k = 0; k < 5; k++) a.rect(0.27, 0.15 + k * 0.085, 0.73, 0.175 + k * 0.085, dark, 0.5);
    a.grad(0.2, 0.72, 0.26, 1.0, rgb(206, 216, 214), rgb(140, 152, 154), true);
    a.grad(0.74, 0.72, 0.8, 1.0, rgb(206, 216, 214), rgb(140, 152, 154), true);
  } else {
    a.ellipse(0.5, 0.3, 0.2, 0.16, light, 0.25);
    a.rect(0.2, 0.72, 0.26, 1.0, rgb(48, 46, 44));
    a.rect(0.74, 0.72, 0.8, 1.0, rgb(48, 46, 44));
  }
};

const drawPlant: DrawFn = (a) => {
  // Stems.
  a.line(0.5, 0.72, 0.34, 0.3, 2.2, rgb(72, 86, 48));
  a.line(0.5, 0.72, 0.64, 0.24, 2.2, rgb(78, 92, 52));
  a.line(0.5, 0.72, 0.52, 0.12, 2.4, rgb(70, 84, 48));
  a.line(0.5, 0.72, 0.24, 0.5, 2.0, rgb(66, 80, 46));
  a.line(0.5, 0.72, 0.78, 0.48, 2.0, rgb(66, 80, 46));
  // Foliage: dark leaves first, lighter ones in front.
  const greens: C3[] = [rgb(56, 82, 42), rgb(72, 100, 50), rgb(92, 118, 58), rgb(44, 68, 36), rgb(104, 128, 66)];
  for (let k = 0; k < 34; k++) {
    const ang = hash2(k, 1, 19) * Math.PI * 2;
    const rad = 0.1 + 0.26 * hash2(k, 2, 23);
    const cx = 0.5 + Math.cos(ang) * rad;
    const cy = 0.36 + Math.sin(ang) * rad * 0.95;
    const rx = 0.07 + 0.05 * hash2(k, 3, 29);
    const ry = rx * (a.W / a.H) * 1.55;
    const g = greens[(k + Math.floor(hash2(k, 4, 31) * 3)) % greens.length];
    a.orb(cx, cy, rx, ry, g, 0.94);
  }
  // Pot.
  a.grad(0.3, 0.74, 0.7, 0.99, rgb(156, 96, 68), rgb(96, 58, 42));
  a.grad(0.27, 0.72, 0.73, 0.79, rgb(176, 112, 80), rgb(118, 72, 52));
  a.rect(0.47, 0.78, 0.6, 0.99, rgb(255, 220, 190), 0.1);
  a.ellipse(0.5, 0.735, 0.2, 0.02, rgb(46, 36, 28), 0.9);
};

const drawBasket: DrawFn = (a) => {
  for (let y = 0.16; y < 0.98; y += 0.045) {
    const t = (y - 0.1) / 0.9;
    const half = 0.3 - 0.13 * t;
    a.grad(0.5 - half, y, 0.5 + half, y + 0.038, rgb(74, 76, 82), rgb(42, 44, 50), true);
    a.rect(0.5 - half, y, 0.5 + half, y + 0.012, rgb(108, 110, 114), 0.6);
  }
  for (let k = 1; k < 8; k++) {
    const x = 0.2 + k * 0.075;
    a.rect(x, 0.14, x + 0.012, 0.96, rgb(24, 26, 30), 0.5);
  }
  a.ellipse(0.5, 0.14, 0.31, 0.055, rgb(112, 114, 118));
  a.ellipse(0.5, 0.14, 0.26, 0.036, rgb(22, 22, 26));
};

const drawCooler: DrawFn = (a) => {
  // Bottle.
  a.grad(0.34, 0.02, 0.66, 0.44, rgb(150, 196, 226), rgb(70, 124, 168));
  a.ellipse(0.5, 0.03, 0.12, 0.025, rgb(166, 204, 230));
  a.rect(0.39, 0.08, 0.44, 0.4, rgb(226, 240, 250), 0.4);
  a.rect(0.34, 0.16, 0.66, 0.2, rgb(50, 100, 140), 0.5);
  // Cabinet.
  a.grad(0.16, 0.44, 0.84, 0.99, rgb(216, 220, 216), rgb(148, 154, 154));
  a.rect(0.16, 0.44, 0.84, 0.5, rgb(240, 242, 238), 0.85);
  a.rect(0.16, 0.86, 0.84, 0.99, rgb(80, 86, 90));
  a.rect(0.56, 0.58, 0.76, 0.86, rgb(114, 122, 126), 0.8);
  a.rect(0.58, 0.62, 0.74, 0.66, rgb(46, 52, 56));
  a.rect(0.58, 0.72, 0.74, 0.76, rgb(46, 52, 56));
  // Taps.
  a.rect(0.32, 0.44, 0.4, 0.5, rgb(72, 100, 150));
  a.rect(0.44, 0.44, 0.52, 0.5, rgb(170, 70, 60));
};

const drawBucket: DrawFn = (a) => {
  a.grad(0.12, 0.42, 0.66, 0.93, rgb(232, 198, 58), rgb(164, 126, 30));
  a.rect(0.12, 0.42, 0.66, 0.47, rgb(250, 226, 110), 0.8);
  a.rect(0.12, 0.86, 0.66, 0.93, rgb(110, 84, 22));
  // Wringer on the side.
  a.grad(0.5, 0.24, 0.92, 0.66, rgb(214, 150, 44), rgb(128, 82, 24));
  a.rect(0.56, 0.2, 0.86, 0.28, rgb(70, 52, 32));
  a.rect(0.56, 0.28, 0.86, 0.32, rgb(96, 70, 40), 0.8);
  // Mop handle.
  a.line(0.34, 0.46, 0.84, 0.02, 2.6, rgb(168, 132, 86));
  a.line(0.34, 0.46, 0.84, 0.02, 1.0, rgb(208, 176, 124), 0.6);
  a.ellipse(0.22, 0.96, 0.06, 0.035, rgb(34, 34, 36));
  a.ellipse(0.56, 0.96, 0.06, 0.035, rgb(34, 34, 36));
};

const drawRack: DrawFn = (a) => {
  const clothes: Array<[number, number, C3]> = [
    [0.07, 0.22, rgb(70, 84, 108)],
    [0.22, 0.38, rgb(120, 78, 70)],
    [0.38, 0.55, rgb(128, 118, 96)],
    [0.54, 0.7, rgb(76, 96, 78)],
    [0.69, 0.86, rgb(96, 92, 112)],
    [0.83, 0.93, rgb(136, 118, 92)],
  ];
  // Posts and top bar.
  a.grad(0.03, 0.04, 0.075, 1.0, rgb(186, 190, 190), rgb(84, 86, 90), true);
  a.grad(0.925, 0.04, 0.97, 1.0, rgb(186, 190, 190), rgb(84, 86, 90), true);
  a.grad(0.03, 0.08, 0.97, 0.16, rgb(206, 210, 210), rgb(98, 100, 104));
  for (const [x0, x1, c] of clothes) {
    a.line((x0 + x1) / 2, 0.14, (x0 + x1) / 2, 0.22, 1.4, rgb(150, 152, 156));
    a.grad(x0, 0.22, x1, 0.84, mul3(c, 1.14), mul3(c, 0.7));
    a.rect(x0 + (x1 - x0) * 0.15, 0.2, x0 + (x1 - x0) * 0.42, 0.84, rgb(255, 255, 255), 0.07);
    a.rect(x0 + (x1 - x0) * 0.62, 0.22, x0 + (x1 - x0) * 0.7, 0.84, rgb(0, 0, 0), 0.2);
  }
  a.rect(0.03, 0.97, 0.97, 1.0, rgb(28, 28, 30), 0.6);
};

const drawLamp: DrawFn = (a) => {
  a.grad(0.46, 0.24, 0.54, 0.95, rgb(64, 74, 68), rgb(26, 32, 30), true);
  a.grad(0.3, 0.93, 0.7, 1.0, rgb(56, 62, 58), rgb(22, 26, 26));
  // Lantern cap and glass.
  a.rect(0.26, 0.02, 0.74, 0.1, rgb(40, 46, 44));
  a.ellipse(0.5, 0.02, 0.12, 0.02, rgb(58, 66, 62));
  a.grad(0.32, 0.1, 0.68, 0.27, rgb(244, 232, 184), rgb(178, 156, 98));
  a.rect(0.32, 0.1, 0.68, 0.115, rgb(36, 42, 40));
  a.rect(0.32, 0.255, 0.68, 0.275, rgb(36, 42, 40));
  for (const x of [0.32, 0.5, 0.68]) a.rect(x - 0.012, 0.1, x + 0.012, 0.275, rgb(36, 42, 40));
  a.ellipse(0.5, 0.18, 0.1, 0.05, rgb(255, 248, 220), 0.5);
};

const drawPlanter: DrawFn = (a) => {
  // Wooden box with vertical slats.
  a.grad(0.03, 0.46, 0.97, 0.98, rgb(136, 102, 68), rgb(84, 62, 42));
  for (let k = 1; k < 5; k++) a.rect(0.03 + k * 0.188, 0.46, 0.036 + k * 0.188, 0.98, rgb(46, 34, 24), 0.8);
  a.rect(0.03, 0.46, 0.97, 0.51, rgb(164, 128, 88), 0.8);
  a.rect(0.03, 0.42, 0.97, 0.48, rgb(50, 38, 28));
  // Hedge.
  const greens: C3[] = [rgb(62, 92, 46), rgb(84, 112, 54), rgb(100, 126, 64), rgb(48, 74, 38)];
  for (let k = 0; k < 40; k++) {
    const cx = 0.06 + 0.88 * hash2(k, 1, 53);
    const cy = 0.06 + 0.38 * hash2(k, 2, 59);
    const rx = 0.05 + 0.04 * hash2(k, 3, 61);
    a.orb(cx, cy, rx, rx * (a.W / a.H) * 1.3, greens[k % greens.length], 0.95);
  }
  a.rect(0.03, 0.38, 0.97, 0.43, rgb(54, 80, 42), 0.7);
};

const drawClock: DrawFn = (a) => {
  const ry = 0.47;
  const rx = ry * (a.H / a.W);
  a.ellipse(0.5, 0.5, rx * 1.08, ry * 1.08, rgb(46, 34, 26));
  a.ellipse(0.5, 0.5, rx * 0.98, ry * 0.98, rgb(112, 82, 54));
  a.ellipse(0.5, 0.5, rx * 0.86, ry * 0.86, rgb(224, 214, 190));
  a.ellipse(0.48, 0.46, rx * 0.5, ry * 0.5, rgb(240, 234, 214), 0.5);
  for (let k = 0; k < 12; k++) {
    const ang = (k / 12) * Math.PI * 2;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const r0 = 0.7;
    const r1 = k % 3 === 0 ? 0.82 : 0.78;
    a.line(0.5 + c * rx * r0, 0.5 + s * ry * r0, 0.5 + c * rx * r1, 0.5 + s * ry * r1, k % 3 === 0 ? 1.8 : 1.1, rgb(40, 34, 30));
  }
  // Hands at about 10:10.
  a.line(0.5, 0.5, 0.5 - rx * 0.42, 0.5 - ry * 0.3, 2.2, rgb(30, 26, 24));
  a.line(0.5, 0.5, 0.5 + rx * 0.52, 0.5 - ry * 0.44, 1.6, rgb(30, 26, 24));
  a.ellipse(0.5, 0.5, 0.03, 0.03, rgb(40, 32, 28));
};

const drawCalendar: DrawFn = (a, defId) => {
  const feb = defId === 'calendar_feb29_1990';
  a.rect(0.16, 0.06, 0.86, 0.97, rgb(40, 32, 24), 0.45);
  a.grad(0.14, 0.03, 0.84, 0.96, rgb(232, 226, 208), rgb(196, 188, 168));
  // Picture.
  a.grad(0.19, 0.08, 0.79, 0.4, rgb(150, 176, 190), rgb(216, 202, 172));
  a.ellipse(0.62, 0.2, 0.06, 0.05, rgb(244, 226, 170), 0.9);
  a.grad(0.19, 0.3, 0.79, 0.4, rgb(112, 128, 86), rgb(74, 92, 62));
  // Header and day grid.
  a.rect(0.14, 0.42, 0.84, 0.52, rgb(feb ? 150 : 162, 48, 42));
  a.rect(0.2, 0.45, 0.5, 0.49, rgb(238, 228, 208), 0.85);
  const redDay = feb ? 0 : hash2(defId.length, 3, 9);
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 7; c++) {
      const x = 0.2 + c * 0.082;
      const y = 0.58 + r * 0.074;
      const hot = c === 0 || (feb && r === 3 && c === 4);
      a.rect(x, y, x + 0.058, y + 0.048, hot ? rgb(170 + 20 * redDay, 70, 60) : rgb(92, 86, 76), 0.72);
    }
  }
  // Curled bottom corner.
  a.ellipse(0.8, 0.955, 0.06, 0.04, rgb(150, 142, 124), 0.5);
};

const drawNoticeBoard: DrawFn = (a, defId) => {
  const white = defId === 'whiteboard';
  a.grad(0.02, 0.04, 0.98, 0.96, rgb(92, 66, 44), rgb(60, 42, 28));
  if (white) {
    a.grad(0.07, 0.1, 0.93, 0.88, rgb(232, 236, 234), rgb(196, 204, 202));
    a.rect(0.07, 0.1, 0.93, 0.125, rgb(250, 252, 250), 0.8);
    a.line(0.14, 0.3, 0.46, 0.26, 1.3, rgb(40, 62, 128), 0.85);
    a.line(0.14, 0.4, 0.6, 0.42, 1.3, rgb(40, 44, 52), 0.8);
    a.line(0.14, 0.5, 0.4, 0.54, 1.3, rgb(40, 44, 52), 0.8);
    a.line(0.52, 0.28, 0.84, 0.62, 1.3, rgb(150, 52, 44), 0.8);
    a.rect(0.07, 0.9, 0.93, 0.97, rgb(150, 156, 156));
    a.rect(0.2, 0.905, 0.3, 0.94, rgb(52, 70, 140));
    a.rect(0.34, 0.905, 0.44, 0.94, rgb(160, 52, 46));
  } else {
    a.grad(0.07, 0.1, 0.93, 0.9, rgb(170, 120, 78), rgb(120, 82, 52));
    const papers: Array<[number, number, number, number, number]> = [
      [0.12, 0.16, 0.22, 0.2, 1],
      [0.4, 0.14, 0.2, 0.26, 0.94],
      [0.66, 0.18, 0.22, 0.18, 1.04],
      [0.18, 0.48, 0.24, 0.28, 0.9],
      [0.5, 0.46, 0.18, 0.22, 1.02],
      [0.72, 0.44, 0.16, 0.3, 0.96],
    ];
    for (const [x, y, w, h, k] of papers) {
      a.grad(x, y, x + w, y + h, rgb(232 * k, 224 * k, 204 * k), rgb(196 * k, 186 * k, 164 * k));
      a.rect(x + w * 0.15, y + h * 0.2, x + w * 0.85, y + h * 0.26, rgb(70, 66, 60), 0.65);
      a.rect(x + w * 0.15, y + h * 0.4, x + w * 0.7, y + h * 0.45, rgb(84, 80, 74), 0.5);
      a.rect(x + w * 0.15, y + h * 0.56, x + w * 0.78, y + h * 0.61, rgb(84, 80, 74), 0.5);
      a.ellipse(x + w * 0.5, y + 0.02, 0.02, 0.035, rgb(176, 52, 44));
    }
  }
};

const drawExit: DrawFn = (a) => {
  a.rect(0.01, 0.04, 0.99, 0.96, rgb(34, 46, 40));
  a.grad(0.04, 0.12, 0.96, 0.88, rgb(36, 190, 104), rgb(18, 132, 74));
  a.ellipse(0.5, 0.5, 0.36, 0.32, rgb(120, 244, 164), 0.38);
  const white = rgb(236, 255, 240);
  const y0 = 0.26;
  const y1 = 0.76;
  const wd = 0.03;
  // E
  a.rect(0.16, y0, 0.16 + wd, y1, white);
  a.rect(0.16, y0, 0.3, y0 + wd, white);
  a.rect(0.16, 0.47, 0.28, 0.47 + wd, white);
  a.rect(0.16, y1 - wd, 0.3, y1, white);
  // X
  a.line(0.36, 0.28, 0.48, 0.74, 5.5, white);
  a.line(0.48, 0.28, 0.36, 0.74, 5.5, white);
  // I
  a.rect(0.59, y0, 0.59 + wd, y1, white);
  // T
  a.rect(0.68, y0, 0.86, y0 + wd, white);
  a.rect(0.755, y0, 0.755 + wd, y1, white);
};

const drawPrint: DrawFn = (a) => {
  a.grad(0.02, 0.03, 0.98, 0.97, rgb(112, 84, 54), rgb(62, 44, 28));
  a.rect(0.06, 0.07, 0.94, 0.93, rgb(186, 152, 92));
  a.grad(0.1, 0.11, 0.9, 0.89, rgb(226, 220, 200), rgb(196, 188, 168));
  a.grad(0.17, 0.18, 0.83, 0.82, rgb(134, 162, 180), rgb(222, 204, 168));
  a.ellipse(0.66, 0.32, 0.07, 0.07, rgb(246, 228, 176), 0.9);
  a.grad(0.17, 0.56, 0.83, 0.82, rgb(104, 122, 88), rgb(68, 86, 62));
  a.ellipse(0.34, 0.6, 0.2, 0.12, rgb(88, 106, 76), 0.85);
};

const drawPhone: DrawFn = (a) => {
  a.grad(0.08, 0.04, 0.92, 0.97, rgb(134, 138, 134), rgb(76, 80, 80));
  a.rect(0.08, 0.04, 0.92, 0.09, rgb(164, 168, 162), 0.8);
  // Keypad.
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 3; c++) {
      const x = 0.24 + c * 0.13;
      const y = 0.62 + r * 0.082;
      a.grad(x, y, x + 0.085, y + 0.058, rgb(196, 196, 186), rgb(120, 122, 116));
      a.rect(x + 0.02, y + 0.02, x + 0.065, y + 0.034, rgb(58, 60, 58), 0.7);
    }
  }
  // Handset.
  a.grad(0.2, 0.12, 0.8, 0.34, rgb(62, 66, 68), rgb(30, 32, 36));
  a.ellipse(0.24, 0.25, 0.09, 0.12, rgb(52, 56, 58));
  a.ellipse(0.76, 0.25, 0.09, 0.12, rgb(46, 50, 52));
  a.rect(0.28, 0.16, 0.72, 0.2, rgb(96, 100, 102), 0.5);
  // Coin slot and cord.
  a.rect(0.44, 0.44, 0.56, 0.47, rgb(30, 32, 34));
  a.rect(0.44, 0.5, 0.56, 0.53, rgb(170, 60, 50));
  a.line(0.16, 0.94, 0.1, 0.99, 2.0, rgb(28, 28, 30));
};

const drawExtinguisher: DrawFn = (a) => {
  // Hose.
  a.line(0.6, 0.14, 0.76, 0.3, 2.2, rgb(28, 28, 30));
  a.line(0.76, 0.3, 0.74, 0.62, 2.2, rgb(28, 28, 30));
  // Cylinder.
  a.grad(0.34, 0.22, 0.66, 0.94, rgb(212, 54, 42), rgb(112, 22, 18));
  a.ellipse(0.5, 0.24, 0.16, 0.11, rgb(190, 46, 36));
  a.rect(0.41, 0.28, 0.45, 0.9, rgb(255, 170, 150), 0.32);
  a.grad(0.34, 0.9, 0.66, 0.97, rgb(60, 62, 62), rgb(28, 30, 30));
  // Label.
  a.grad(0.4, 0.44, 0.6, 0.66, rgb(232, 226, 208), rgb(190, 182, 162));
  a.rect(0.43, 0.48, 0.57, 0.51, rgb(70, 66, 60), 0.75);
  a.rect(0.43, 0.54, 0.55, 0.565, rgb(70, 66, 60), 0.6);
  a.rect(0.43, 0.59, 0.57, 0.615, rgb(70, 66, 60), 0.6);
  // Valve and handle.
  a.rect(0.42, 0.06, 0.58, 0.2, rgb(42, 44, 46));
  a.rect(0.36, 0.04, 0.62, 0.085, rgb(24, 24, 26));
  a.rect(0.48, 0.02, 0.54, 0.06, rgb(140, 140, 136));
};

const drawStairs: DrawFn = (a) => {
  // Six steps climbing to the right.
  for (let k = 0; k < 6; k++) {
    const x0 = 0.04 + k * 0.155;
    const x1 = x0 + 0.155;
    const top = 0.94 - k * 0.15;
    a.grad(x0, top, x1, 0.99, rgb(96, 88, 76), rgb(52, 48, 42));
    a.grad(x0, top, x1, top + 0.035, rgb(186, 172, 146), rgb(138, 124, 102));
    a.rect(x0, top, x0 + 0.012, 0.99, rgb(32, 30, 28), 0.7);
    a.rect(x0, top + 0.035, x1, top + 0.05, rgb(30, 28, 26), 0.55);
  }
  // Handrail.
  a.line(0.06, 0.7, 0.94, 0.04, 3.0, rgb(70, 54, 38));
  a.line(0.06, 0.7, 0.94, 0.04, 1.2, rgb(128, 104, 78), 0.6);
  a.line(0.12, 0.76, 0.12, 0.98, 2.4, rgb(54, 42, 30));
  a.line(0.52, 0.4, 0.52, 0.58, 2.4, rgb(54, 42, 30));
  a.line(0.9, 0.1, 0.9, 0.24, 2.4, rgb(54, 42, 30));
};

const drawMonitor: DrawFn = (a) => {
  a.rect(0.42, 0.64, 0.58, 0.9, rgb(44, 46, 48));
  a.grad(0.3, 0.9, 0.7, 0.98, rgb(70, 72, 74), rgb(30, 32, 34));
  a.grad(0.05, 0.04, 0.95, 0.66, rgb(44, 46, 50), rgb(18, 20, 24));
  a.grad(0.1, 0.09, 0.9, 0.6, rgb(206, 234, 248), rgb(96, 150, 196));
  a.ellipse(0.5, 0.32, 0.22, 0.14, rgb(236, 248, 255), 0.55);
  a.rect(0.1, 0.555, 0.9, 0.6, rgb(40, 62, 92), 0.6);
  a.rect(0.46, 0.6, 0.54, 0.615, rgb(180, 200, 210), 0.7);
};

const drawWorklight: DrawFn = (a) => {
  a.grad(0.46, 0.46, 0.54, 0.94, rgb(150, 152, 152), rgb(70, 72, 74), true);
  a.grad(0.28, 0.92, 0.72, 0.99, rgb(110, 112, 112), rgb(40, 42, 44));
  a.grad(0.06, 0.06, 0.94, 0.52, rgb(232, 188, 48), rgb(152, 108, 24));
  a.rect(0.06, 0.06, 0.94, 0.1, rgb(250, 216, 96), 0.8);
  a.grad(0.12, 0.15, 0.88, 0.27, rgb(255, 255, 246), rgb(236, 240, 228));
  a.grad(0.12, 0.32, 0.88, 0.44, rgb(255, 255, 246), rgb(236, 240, 228));
  for (const x of [0.12, 0.37, 0.62, 0.88]) a.rect(x - 0.012, 0.1, x + 0.012, 0.5, rgb(72, 62, 34), 0.75);
};

const drawCan: DrawFn = (a) => {
  a.grad(0.32, 0.08, 0.68, 0.96, rgb(156, 168, 172), rgb(64, 76, 84), true);
  a.rect(0.4, 0.12, 0.46, 0.92, rgb(234, 240, 242), 0.55);
  a.grad(0.32, 0.32, 0.68, 0.6, rgb(40, 140, 128), rgb(18, 88, 86));
  a.ellipse(0.5, 0.3, 0.04, 0.03, rgb(220, 236, 232), 0.8);
  a.ellipse(0.5, 0.09, 0.17, 0.025, rgb(186, 192, 194));
  a.rect(0.32, 0.92, 0.68, 0.97, rgb(40, 44, 48));
};

const drawLabel: DrawFn = (a) => {
  a.grad(0.1, 0.16, 0.9, 0.84, rgb(198, 178, 118), rgb(128, 108, 64));
  a.rect(0.1, 0.16, 0.9, 0.2, rgb(226, 208, 152), 0.8);
  a.rect(0.18, 0.32, 0.82, 0.38, rgb(62, 52, 34), 0.75);
  a.rect(0.2, 0.48, 0.7, 0.52, rgb(72, 62, 42), 0.65);
  a.rect(0.2, 0.58, 0.56, 0.62, rgb(72, 62, 42), 0.65);
  a.ellipse(0.14, 0.5, 0.025, 0.05, rgb(92, 84, 62));
  a.ellipse(0.86, 0.5, 0.025, 0.05, rgb(92, 84, 62));
};

const drawGeneric: DrawFn = (a) => {
  a.grad(0.12, 0.15, 0.88, 0.95, rgb(150, 140, 118), rgb(84, 78, 66));
  a.rect(0.12, 0.15, 0.88, 0.22, rgb(184, 174, 150), 0.8);
};

const ART: Record<string, DrawFn> = {
  desk: drawDesk,
  filing_cabinet: drawCabinet,
  conference_table: drawTable,
  break_table: drawTable,
  office_chair: drawOfficeChair,
  folding_chair: drawFoldingChair,
  box_stack: drawBoxes,
  metal_shelving: drawShelf,
  display_shelf: drawShelf,
  pallet: drawPallet,
  counter: drawCounter,
  checkout_counter: drawCounter,
  locker_bank: drawLocker,
  bench: drawBench,
  lounge_chair: drawLoungeChair,
  pool_chair: drawLoungeChair,
  potted_plant: drawPlant,
  wastebasket: drawBasket,
  water_cooler: drawCooler,
  mop_bucket: drawBucket,
  clothing_rack: drawRack,
  street_lamp: drawLamp,
  planter_box: drawPlanter,
  wall_clock: drawClock,
  calendar: drawCalendar,
  calendar_feb29_1990: drawCalendar,
  notice_board: drawNoticeBoard,
  whiteboard: drawNoticeBoard,
  exit_sign: drawExit,
  framed_print: drawPrint,
  payphone: drawPhone,
  fire_extinguisher: drawExtinguisher,
  stairs: drawStairs,
  lcd_monitor: drawMonitor,
  led_work_light: drawWorklight,
  energy_drink_can: drawCan,
  label_1973: drawLabel,
};

const SPRITE_CACHE = new Map<string, SpriteTex>();

/** Texture for a prop, sized to the billboard aspect (width 96 px, height from world size). */
export function propTexture(defId: string, worldW: number, worldH: number): SpriteTex {
  const tw = 96;
  const th = Math.max(18, Math.min(112, Math.round((tw * worldH) / Math.max(0.2, worldW))));
  const key = `${defId}|${tw}x${th}`;
  const hit = SPRITE_CACHE.get(key);
  if (hit) return hit;
  const art = new Art(tw, th);
  const def = propsData.catalog[defId];
  const draw = ART[defId] ?? (def ? ART[def.sprite] : undefined) ?? drawGeneric;
  draw(art, defId);
  art.speckle(0, 0, 1, 1, 0.09, 17 + defId.length * 13);
  const tex = art.finish();
  SPRITE_CACHE.set(key, tex);
  return tex;
}

let actorTex: SpriteTex | null = null;

/** Tall, dark human silhouette for populate errors. */
export function actorTexture(): SpriteTex {
  if (actorTex) return actorTex;
  const a = new Art(48, 112);
  const dark = rgb(20, 20, 24);
  const mid = rgb(32, 32, 38);
  // Legs.
  a.grad(0.3, 0.56, 0.46, 1.0, mid, dark);
  a.grad(0.54, 0.56, 0.7, 1.0, mid, dark);
  a.rect(0.46, 0.78, 0.54, 1.0, [0, 0, 0], 0.6);
  // Torso and arms.
  a.grad(0.24, 0.2, 0.76, 0.6, mid, dark);
  a.grad(0.14, 0.22, 0.28, 0.66, mid, dark);
  a.grad(0.72, 0.22, 0.86, 0.66, mid, dark);
  a.rect(0.65, 0.22, 0.72, 0.6, rgb(52, 52, 60), 0.35);
  // Neck and head.
  a.rect(0.44, 0.17, 0.56, 0.23, dark);
  a.ellipse(0.5, 0.11, 0.15, 0.075, rgb(26, 26, 30));
  a.ellipse(0.53, 0.1, 0.07, 0.045, rgb(44, 44, 50), 0.5);
  a.speckle(0, 0, 1, 1, 0.16, 91);
  actorTex = a.finish();
  return actorTex;
}
