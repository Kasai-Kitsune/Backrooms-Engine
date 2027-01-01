// CPU-side mesh builders for the geometry walk renderer.
//
// Two vertex formats:
//  - Architecture (walls, floors, ceilings, trims): 20 bytes / vertex
//      pos    : 3 x float32            (offset 0)
//      normal : 4 x int8 normalized    (offset 12)
//      tint   : 4 x uint8 normalized   (offset 16, bounce light colour / 2)
//    UVs are derived in the shader from world position + normal, in metres.
//  - Props and fixtures: 28 bytes / vertex
//      pos    : 3 x float32            (offset 0)
//      normal : 4 x int8 normalized    (offset 12)
//      uv     : 2 x float32            (offset 16, metres or 0..1 for art faces)
//      colour : 4 x uint8 normalized   (offset 24, baked shade / AO multiplier)
//
// Builders hold plain JS arrays while emitting and pack typed arrays in build().

export type V3 = [number, number, number];
export type Corner4 = [V3, V3, V3, V3];

export interface ArchBatchData {
  matId: number;
  vertices: ArrayBuffer;
  indices: Uint32Array;
  /** bounds x0,y0,z0,x1,y1,z1 */
  bounds: [number, number, number, number, number, number];
}

export interface PropBatchData {
  matId: number;
  vertices: ArrayBuffer;
  indices: Uint32Array;
  bounds: [number, number, number, number, number, number];
}

interface ArrGroup {
  pos: number[];
  nrm: number[];
  aux: number[]; // arch: tint rgb | prop: uv(u,v) pairs
  col: number[]; // prop only: rgb per vertex
  idx: number[];
}

const newGroup = (): ArrGroup => ({ pos: [], nrm: [], aux: [], col: [], idx: [] });
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function cross(a: V3, b: V3): V3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function sub(a: V3, b: V3): V3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function dot(a: V3, b: V3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** Returns the four corners wound CCW when seen from the side the normal points to. */
function orient(c: Corner4, n: V3): Corner4 {
  const cr = cross(sub(c[1], c[0]), sub(c[2], c[0]));
  if (dot(cr, n) < 0) return [c[0], c[3], c[2], c[1]];
  return c;
}

function growBounds(b: [number, number, number, number, number, number], p: V3, first: boolean): void {
  if (first) {
    b[0] = b[3] = p[0];
    b[1] = b[4] = p[1];
    b[2] = b[5] = p[2];
    return;
  }
  if (p[0] < b[0]) b[0] = p[0];
  if (p[1] < b[1]) b[1] = p[1];
  if (p[2] < b[2]) b[2] = p[2];
  if (p[0] > b[3]) b[3] = p[0];
  if (p[1] > b[4]) b[4] = p[1];
  if (p[2] > b[5]) b[5] = p[2];
}

/* ------------------------------------------------------------------ */
/* Architecture builder                                                */
/* ------------------------------------------------------------------ */

export const ARCH_STRIDE = 20;
export const PROP_STRIDE = 28;

export class ArchBuilder {
  private groups = new Map<number, ArrGroup>();

  private group(matId: number): ArrGroup {
    let g = this.groups.get(matId);
    if (!g) {
      g = newGroup();
      this.groups.set(matId, g);
    }
    return g;
  }

  /** Add a raw triangle-soup quad. Tint is bounce light colour (linear, ~0.3..1.8); aux4 is a free flag byte. */
  addQuad(matId: number, corners: Corner4, normal: V3, tint: V3, aux4 = 0): void {
    const g = this.group(matId);
    const c = orient(corners, normal);
    const base = g.pos.length / 3;
    const nx = Math.round(clamp(normal[0], -1, 1) * 127);
    const ny = Math.round(clamp(normal[1], -1, 1) * 127);
    const nz = Math.round(clamp(normal[2], -1, 1) * 127);
    const tr = Math.round(clamp(tint[0] * 0.5, 0, 1) * 255);
    const tg = Math.round(clamp(tint[1] * 0.5, 0, 1) * 255);
    const tb = Math.round(clamp(tint[2] * 0.5, 0, 1) * 255);
    const ta = Math.round(clamp(aux4, 0, 1) * 255);
    for (let i = 0; i < 4; i++) {
      g.pos.push(c[i][0], c[i][1], c[i][2]);
      g.nrm.push(nx, ny, nz, 0);
      g.aux.push(tr, tg, tb, ta);
    }
    g.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /** Axis-aligned box from min to max corner. faceMask bits: 1 -x, 2 +x, 4 -y, 8 +y, 16 -z, 32 +z. */
  addBox(matId: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, tint: V3, faceMask = 63): void {
    if (faceMask & 2) this.addQuad(matId, [[x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0]], [1, 0, 0], tint);
    if (faceMask & 1) this.addQuad(matId, [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], [-1, 0, 0], tint);
    if (faceMask & 8) this.addQuad(matId, [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], [0, 1, 0], tint);
    if (faceMask & 4) this.addQuad(matId, [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], [0, -1, 0], tint);
    if (faceMask & 32) this.addQuad(matId, [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], [0, 0, 1], tint);
    if (faceMask & 16) this.addQuad(matId, [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]], [0, 0, -1], tint);
  }

  build(): ArchBatchData[] {
    const out: ArchBatchData[] = [];
    for (const [matId, g] of this.groups) {
      if (!g.idx.length) continue;
      const n = g.pos.length / 3;
      const buf = new ArrayBuffer(n * ARCH_STRIDE);
      const f32 = new Float32Array(buf);
      const i8 = new Int8Array(buf);
      const u8 = new Uint8Array(buf);
      const b: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let i = 0; i < n; i++) {
        const p: V3 = [g.pos[i * 3], g.pos[i * 3 + 1], g.pos[i * 3 + 2]];
        growBounds(b, p, i === 0);
        const fb = i * 5;
        f32[fb] = p[0];
        f32[fb + 1] = p[1];
        f32[fb + 2] = p[2];
        const bb = i * ARCH_STRIDE;
        i8[bb + 12] = g.nrm[i * 4];
        i8[bb + 13] = g.nrm[i * 4 + 1];
        i8[bb + 14] = g.nrm[i * 4 + 2];
        u8[bb + 16] = g.aux[i * 4];
        u8[bb + 17] = g.aux[i * 4 + 1];
        u8[bb + 18] = g.aux[i * 4 + 2];
        u8[bb + 19] = g.aux[i * 4 + 3];
      }
      out.push({ matId, vertices: buf, indices: new Uint32Array(g.idx), bounds: b });
    }
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* Prop / fixture builder                                              */
/* ------------------------------------------------------------------ */

export interface PropOpts {
  /** face mask for boxes: 1 -x, 2 +x, 4 -y, 8 +y, 16 -z, 32 +z (default 63) */
  faces?: number;
  /** words/units uv scale: default 1 = metres */
  uvScale?: number;
  /** cap cylinders (default true) */
  caps?: boolean;
}

export class PropBuilder {
  private groups = new Map<number, ArrGroup>();
  private origin: V3 = [0, 0, 0];
  private yaw = 0;
  private cosYaw = 1;
  private sinYaw = 0;

  /** Set the local→world transform for following primitives. Position is the local origin in world space; yaw rotates around Y. */
  setTransform(x: number, y: number, z: number, yaw: number): void {
    this.origin = [x, y, z];
    this.yaw = yaw;
    this.cosYaw = Math.cos(yaw);
    this.sinYaw = Math.sin(yaw);
  }

  private world(lx: number, ly: number, lz: number): V3 {
    return [
      this.origin[0] + lx * this.cosYaw + lz * this.sinYaw,
      this.origin[1] + ly,
      this.origin[2] - lx * this.sinYaw + lz * this.cosYaw,
    ];
  }

  private worldN(nx: number, ny: number, nz: number): V3 {
    const x = nx * this.cosYaw + nz * this.sinYaw;
    const z = -nx * this.sinYaw + nz * this.cosYaw;
    const l = Math.hypot(x, ny, z) || 1;
    return [x / l, ny / l, z / l];
  }

  private group(matId: number): ArrGroup {
    let g = this.groups.get(matId);
    if (!g) {
      g = newGroup();
      this.groups.set(matId, g);
    }
    return g;
  }

  private pushQuad(matId: number, corners: Corner4, normal: V3, uvs: [number, number][], color: V3): void {
    const g = this.group(matId);
    const c = orient(corners, normal);
    // orient() may swap indices 1 and 3; swap uvs to match
    const cr = cross(sub(corners[1], corners[0]), sub(corners[2], corners[0]));
    let uv = uvs;
    if (dot(cr, normal) < 0) uv = [uvs[0], uvs[3], uvs[2], uvs[1]];
    const base = g.pos.length / 3;
    const nx = Math.round(clamp(normal[0], -1, 1) * 127);
    const ny = Math.round(clamp(normal[1], -1, 1) * 127);
    const nz = Math.round(clamp(normal[2], -1, 1) * 127);
    const r = Math.round(clamp(color[0], 0, 1) * 255);
    const gg = Math.round(clamp(color[1], 0, 1) * 255);
    const b = Math.round(clamp(color[2], 0, 1) * 255);
    for (let i = 0; i < 4; i++) {
      g.pos.push(c[i][0], c[i][1], c[i][2]);
      g.nrm.push(nx, ny, nz, 0);
      g.aux.push(uv[i][0], uv[i][1]);
      g.col.push(r, gg, b, 255);
    }
    g.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /** Local-space quad with explicit unit UVs (for art-textured faces). */
  quad(matId: number, corners: Corner4, normal: V3, uvs: [number, number][], color: V3 = [1, 1, 1]): void {
    const wc = corners.map((p) => this.world(p[0], p[1], p[2])) as Corner4;
    this.pushQuad(matId, wc, this.worldN(normal[0], normal[1], normal[2]), uvs, color);
  }

  /**
   * Axis-aligned local box by centre + size. Colour multiplies the material albedo (linear,
   * 1 = no change); use it for baked shade like darker undersides or dirt gradients.
   */
  box(matId: number, cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: V3 = [1, 1, 1], opts: PropOpts = {}): void {
    this.boxMM(matId, cx - sx / 2, cy - sy / 2, cz - sz / 2, cx + sx / 2, cy + sy / 2, cz + sz / 2, color, opts);
  }

  /** Axis-aligned local box by min/max corners. */
  boxMM(matId: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, color: V3 = [1, 1, 1], opts: PropOpts = {}): void {
    const faces = opts.faces ?? 63;
    const s = opts.uvScale ?? 1;
    const emit = (c: Corner4, n: V3, uv: [number, number][]): void => {
      const wc = c.map((p) => this.world(p[0], p[1], p[2])) as Corner4;
      this.pushQuad(matId, wc, this.worldN(n[0], n[1], n[2]), uv, color);
    };
    if (faces & 2) emit([[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]], [1, 0, 0], [[z1 * s, y0 * s], [z0 * s, y0 * s], [z0 * s, y1 * s], [z1 * s, y1 * s]]);
    if (faces & 1) emit([[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], [-1, 0, 0], [[z0 * s, y0 * s], [z1 * s, y0 * s], [z1 * s, y1 * s], [z0 * s, y1 * s]]);
    if (faces & 8) emit([[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]], [0, 1, 0], [[x0 * s, z1 * s], [x1 * s, z1 * s], [x1 * s, z0 * s], [x0 * s, z0 * s]]);
    if (faces & 4) emit([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], [0, -1, 0], [[x0 * s, z0 * s], [x1 * s, z0 * s], [x1 * s, z1 * s], [x0 * s, z1 * s]]);
    if (faces & 32) emit([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], [0, 0, 1], [[x0 * s, y0 * s], [x1 * s, y0 * s], [x1 * s, y1 * s], [x0 * s, y1 * s]]);
    if (faces & 16) emit([[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]], [0, 0, -1], [[x1 * s, y0 * s], [x0 * s, y0 * s], [x0 * s, y1 * s], [x1 * s, y1 * s]]);
  }

  /**
   * Tapered cylinder along an axis. `start` is the coordinate on the axis of the first cap;
   * the cylinder extends `len` along +axis (or -axis if len is negative).
   */
  cylinder(
    matId: number,
    axis: 'x' | 'y' | 'z',
    a: number,
    b: number,
    c: number, // the two fixed coordinates (local), depending on axis: x-axis → (y? no) see below
    len: number,
    r0: number,
    r1: number,
    segs = 12,
    color: V3 = [1, 1, 1],
    opts: PropOpts = {},
  ): void {
    // axis 'y': (a, b, c) = (cx, yStart, cz)
    // axis 'z': (a, b, c) = (cx, cy, zStart)
    // axis 'x': (a, b, c) = (xStart, cy, cz)
    const s = opts.uvScale ?? 1;
    const startT = axis === 'y' ? b : axis === 'z' ? c : a;
    const P = (t: number, dir: number, rad: number, ang: number): V3 => {
      const u = Math.cos(ang) * rad;
      const v = Math.sin(ang) * rad;
      if (axis === 'y') return [a + u, t, c + v];
      if (axis === 'z') return [a + u, b + v, t];
      return [t, b + v, c + u];
    };
    const N = (dir: number, ang: number): V3 => {
      const u = Math.cos(ang);
      const v = Math.sin(ang);
      if (axis === 'y') return [u, 0, v];
      if (axis === 'z') return [u, v, 0];
      return [0, v, u];
    };
    const capN = (dir: number): V3 => (axis === 'y' ? [0, dir, 0] : axis === 'z' ? [0, 0, dir] : [dir, 0, 0]);
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const p00 = P(startT, -1, r0, a0), p01 = P(startT, -1, r0, a1);
      const p10 = P(startT + len, -1, r1, a0), p11 = P(startT + len, -1, r1, a1);
      const n0 = N(1, a0), n1 = N(1, a1);
      const nm: V3 = [(n0[0] + n1[0]) / 2, (n0[1] + n1[1]) / 2, (n0[2] + n1[2]) / 2];
      const nl = Math.hypot(nm[0], nm[1], nm[2]) || 1;
      const normal = this.worldN(nm[0] / nl, nm[1] / nl, nm[2] / nl);
      const per = Math.max(r0, r1) * 2 * Math.PI;
      const uv: [number, number][] = [
        [(i / segs) * per * s, 0],
        [((i + 1) / segs) * per * s, 0],
        [((i + 1) / segs) * per * s, Math.abs(len) * s],
        [(i / segs) * per * s, Math.abs(len) * s],
      ];
      const wc: Corner4 = [this.world(...p00), this.world(...p01), this.world(...p11), this.world(...p10)];
      this.pushQuad(matId, wc, normal, uv, color);
    }
    if (opts.caps !== false) {
      const addCap = (t: number, r: number, dir: number): void => {
        if (r <= 0) return;
        const center = P(t, dir, 0, 0);
        const n = this.worldN(...capN(dir));
        const wcenter = this.world(...center);
        const g = this.group(matId);
        const cr = Math.round(clamp(color[0], 0, 1) * 255);
        const cg = Math.round(clamp(color[1], 0, 1) * 255);
        const cb = Math.round(clamp(color[2], 0, 1) * 255);
        const nx = Math.round(n[0] * 127), ny = Math.round(n[1] * 127), nz = Math.round(n[2] * 127);
        const base = g.pos.length / 3;
        g.pos.push(wcenter[0], wcenter[1], wcenter[2]);
        g.nrm.push(nx, ny, nz, 0);
        g.aux.push(0.5, 0.5);
        g.col.push(cr, cg, cb, 255);
        for (let i = 0; i <= segs; i++) {
          const ang = (i / segs) * Math.PI * 2 * (dir > 0 ? 1 : -1);
          const p = this.world(...P(t, dir, r, ang));
          g.pos.push(p[0], p[1], p[2]);
          g.nrm.push(nx, ny, nz, 0);
          g.aux.push(0.5 + Math.cos(ang) * r * s, 0.5 + Math.sin(ang) * r * s);
          g.col.push(cr, cg, cb, 255);
        }
        for (let i = 0; i < segs; i++) {
          const i0 = base + 1 + i, i1 = base + 2 + i;
          // orientation: ensure the fan triangle faces along n
          const pa: V3 = [g.pos[i0 * 3], g.pos[i0 * 3 + 1], g.pos[i0 * 3 + 2]];
          const pb: V3 = [g.pos[i1 * 3], g.pos[i1 * 3 + 1], g.pos[i1 * 3 + 2]];
          const crs = cross(sub(pa, wcenter), sub(pb, wcenter));
          if (dot(crs, n) >= 0) g.idx.push(base, i0, i1);
          else g.idx.push(base, i1, i0);
        }
      };
      addCap(startT, r0, -1);
      addCap(startT + len, r1, 1);
    }
  }

  build(): PropBatchData[] {
    const out: PropBatchData[] = [];
    for (const [matId, g] of this.groups) {
      if (!g.idx.length) continue;
      const n = g.pos.length / 3;
      const buf = new ArrayBuffer(n * PROP_STRIDE);
      const f32 = new Float32Array(buf);
      const i8 = new Int8Array(buf);
      const u8 = new Uint8Array(buf);
      const b: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let i = 0; i < n; i++) {
        const p: V3 = [g.pos[i * 3], g.pos[i * 3 + 1], g.pos[i * 3 + 2]];
        growBounds(b, p, i === 0);
        const fb = i * 7;
        f32[fb] = p[0];
        f32[fb + 1] = p[1];
        f32[fb + 2] = p[2];
        f32[fb + 4] = g.aux[i * 2];
        f32[fb + 5] = g.aux[i * 2 + 1];
        const bb = i * PROP_STRIDE;
        i8[bb + 12] = g.nrm[i * 4];
        i8[bb + 13] = g.nrm[i * 4 + 1];
        i8[bb + 14] = g.nrm[i * 4 + 2];
        u8[bb + 24] = g.col[i * 4];
        u8[bb + 25] = g.col[i * 4 + 1];
        u8[bb + 26] = g.col[i * 4 + 2];
      }
      out.push({ matId, vertices: buf, indices: new Uint32Array(g.idx), bounds: b });
    }
    return out;
  }
}
