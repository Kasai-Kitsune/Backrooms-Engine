// Low-detail cutaway mesh and baked light map for the Inspector's bird's-eye map preview.
//
// The preview uses the same top-down orthographic alignment as the 2D map. A height shear in the
// projection lets low walls read as 3D: floors keep their exact map position while wall faces and
// wall tops rise up and to the right. The mesh keeps real materials (the same tinted PBR albedo
// sets as the Walk view), merges floor and wall-top runs into large quads, and drops ceilings,
// props, trims and detail. Lighting is baked per super-chunk into a 128 x 128 light map: room
// bounce ambient, fixture pools and simple contact darkening near walls.

import { CELL_FLOOR, kitById, type SuperChunk } from '../core/index';
import { hexToLinear, library } from './materials';
import { ArchBuilder, type ArchBatchData, type V3 } from './mesh';

/** Cut height for the preview walls (metres). */
export const MAP_WALL_H = 1.8;
/** Screen shift per metre of height, in metres (the oblique shear of the map camera). */
export const MAP_SHEAR = 0.5;

export interface MapLodOverride {
  lx: number;
  ly: number;
  type: number;
  roomId: number;
}

export interface MapLodCell {
  type: number;
  roomId: number;
}

export interface MapLodData {
  ox: number;
  oy: number;
  size: number;
  batches: ArchBatchData[];
  /** size * size RGBA: baked light rgb / 2, alpha 255. */
  light: Uint8Array;
}

const AMB_R = 1.0;
const AMB_G = 0.94;
const AMB_B = 0.84;
const LIGHT_WEIGHTS: Record<string, number> = { steady: 1, buzz: 0.95, flicker: 0.94, dead: 0.42 };
const NONE = -1;

const hashNum = (x: number): number => {
  const v = Math.sin(x * 12.9898 + 4.1414) * 43758.5453;
  return v - Math.floor(v);
};

const unitTint = (r: number, g: number, b: number): [number, number, number] => {
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 1e-4 ? [r / lum, g / lum, b / lum] : [1, 1, 1];
};

const DEFAULT_AMB = unitTint(AMB_R, AMB_G, AMB_B);

const clampByte = (v: number): number => (v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0);

export function buildMapLod(
  sc: SuperChunk,
  overrides: readonly MapLodOverride[] = [],
  neighbor?: (gx: number, gy: number) => MapLodCell | null,
): MapLodData {
  const N = sc.size;
  const ox = sc.sx * N;
  const oy = sc.sy * N;
  const kit = kitById(sc.kit);
  const famCount = Math.max(1, kit.families.length);
  const { lower, upper, blend } = sc.materialFamily;
  const defaultFam = Math.max(0, Math.min(famCount - 1, blend < 0.5 ? lower : upper));

  // Material ids and room bounce ambient (normalised to unit luminance).
  const floorMatOfFam: number[] = [];
  const wallMatOfFam: number[] = [];
  for (let f = 0; f < famCount; f++) {
    const fd = kit.families[f];
    floorMatOfFam.push(library.surfaceMaterial(fd.floor, 'floor'));
    wallMatOfFam.push(library.surfaceMaterial(fd.wall, 'wall'));
  }

  let maxRoom = 0;
  for (const r of sc.rooms) if (r.id > maxRoom) maxRoom = r.id;
  const famOf = new Int16Array(maxRoom + 1);
  const amb = new Float32Array((maxRoom + 1) * 3);
  for (let i = 0; i <= maxRoom; i++) amb.set(DEFAULT_AMB, i * 3);
  for (const r of sc.rooms) {
    let f = r.materialOverride;
    if (f === undefined) {
      f = blend <= 0.02 ? lower : blend >= 0.98 ? upper : hashNum(r.id * 7.13 + 1.7) < blend ? upper : lower;
    }
    f = Math.max(0, Math.min(famCount - 1, f));
    famOf[r.id] = f;
    const fd = kit.families[f];
    if (!fd) continue;
    const wl = hexToLinear(fd.wall.color);
    const fl = hexToLinear(fd.floor.color);
    const cl = hexToLinear(fd.ceiling.color);
    const rl = wl[0] * 0.42 + fl[0] * 0.36 + cl[0] * 0.22;
    const gl = wl[1] * 0.42 + fl[1] * 0.36 + cl[1] * 0.22;
    const bl = wl[2] * 0.42 + fl[2] * 0.36 + cl[2] * 0.22;
    const lum = 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
    if (lum > 1e-4) {
      const t = unitTint((rl / lum) * 0.55 + AMB_R * 0.45, (gl / lum) * 0.55 + AMB_G * 0.45, (bl / lum) * 0.55 + AMB_B * 0.45);
      amb[r.id * 3] = t[0];
      amb[r.id * 3 + 1] = t[1];
      amb[r.id * 3 + 2] = t[2];
    }
  }
  const famAt = (rid: number): number => (rid >= 0 && rid <= maxRoom ? famOf[rid] : defaultFam);
  const ambOf = (rid: number): [number, number, number] =>
    rid >= 0 && rid <= maxRoom ? [amb[rid * 3], amb[rid * 3 + 1], amb[rid * 3 + 2]] : DEFAULT_AMB;

  // Per-room average fixture state, like the Walk view's room brightness.
  const fixtures = sc.dressing.fixtures;
  const sum = new Float32Array(maxRoom + 1);
  const cnt = new Float32Array(maxRoom + 1);
  for (const fx of fixtures) {
    if (fx.roomId < 0 || fx.roomId > maxRoom) continue;
    sum[fx.roomId] += LIGHT_WEIGHTS[fx.state] ?? 0.85;
    cnt[fx.roomId]++;
  }
  const brightOf = (rid: number): number => (rid >= 0 && rid <= maxRoom && cnt[rid] > 0 ? sum[rid] / cnt[rid] : 0.82);

  // Cell types after unstable-alcove overrides.
  const ovMap = new Map<number, MapLodOverride>();
  for (const o of overrides) {
    if (o.lx >= 0 && o.ly >= 0 && o.lx < N && o.ly < N) ovMap.set(o.ly * N + o.lx, o);
  }
  const typeOf = new Uint8Array(N * N);
  const ridOf = new Int16Array(N * N);
  const floorMat = new Int16Array(N * N).fill(NONE);
  const famCell = new Uint8Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = y * N + x;
      const ov = ovMap.get(i);
      const t = ov ? ov.type : sc.cellType[i];
      const rid = ov ? ov.roomId : sc.roomId[i];
      typeOf[i] = t;
      ridOf[i] = rid;
      if (t === CELL_FLOOR) {
        const f = famAt(rid);
        famCell[i] = f;
        floorMat[i] = floorMatOfFam[f] ?? floorMatOfFam[0];
      }
    }
  }

  // Solid cells (walls and columns) become wall tops, tinted by the nearest room's wall material.
  const solidMat = new Int16Array(N * N).fill(NONE);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = y * N + x;
      if (floorMat[i] !== NONE) continue;
      let f = -1;
      if (y > 0 && floorMat[i - N] !== NONE) f = famCell[i - N];
      else if (x + 1 < N && floorMat[i + 1] !== NONE) f = famCell[i + 1];
      else if (y + 1 < N && floorMat[i + N] !== NONE) f = famCell[i + N];
      else if (x > 0 && floorMat[i - 1] !== NONE) f = famCell[i - 1];
      if (f < 0) f = famAt(ridOf[i]);
      solidMat[i] = wallMatOfFam[f] ?? wallMatOfFam[0];
    }
  }

  const solidInside = (x: number, y: number): boolean => {
    if (x >= 0 && y >= 0 && x < N && y < N) return floorMat[y * N + x] === NONE;
    if (!neighbor) return true;
    const nb = neighbor(ox + x, oy + y);
    return !nb || nb.type !== CELL_FLOOR;
  };

  // ---------------- baked light map ----------------
  const L = new Float32Array(N * N * 3);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const i = y * N + x;
      let rid = ridOf[i];
      let scale: number;
      if (floorMat[i] !== NONE) {
        let occ = 0;
        if (solidInside(x - 1, y)) occ += 1;
        if (solidInside(x + 1, y)) occ += 1;
        if (solidInside(x, y - 1)) occ += 1;
        if (solidInside(x, y + 1)) occ += 1;
        if (solidInside(x - 1, y - 1)) occ += 0.4;
        if (solidInside(x + 1, y - 1)) occ += 0.4;
        if (solidInside(x - 1, y + 1)) occ += 0.4;
        if (solidInside(x + 1, y + 1)) occ += 0.4;
        const ao = Math.max(0.56, 1 - 0.105 * occ);
        scale = (0.22 + 0.24 * brightOf(rid)) * ao;
      } else {
        // Walls borrow the room ambient of an adjacent floor cell; deep wall mass uses its own id.
        let lr = -1;
        if (y > 0 && floorMat[i - N] !== NONE) lr = ridOf[i - N];
        else if (x + 1 < N && floorMat[i + 1] !== NONE) lr = ridOf[i + 1];
        else if (y + 1 < N && floorMat[i + N] !== NONE) lr = ridOf[i + N];
        else if (x > 0 && floorMat[i - 1] !== NONE) lr = ridOf[i - 1];
        if (lr < 0) lr = rid;
        rid = lr;
        scale = 0.56 * (0.22 + 0.24 * brightOf(rid));
      }
      const a = ambOf(rid);
      L[i * 3] = a[0] * scale;
      L[i * 3 + 1] = a[1] * scale;
      L[i * 3 + 2] = a[2] * scale;
    }
  }

  // Warm pools under live fixtures (the fixture covers (x, y) and (x, y + 1)).
  const R = 5.5;
  const invR2 = 1 / (R * R);
  for (const fx of fixtures) {
    if (fx.state === 'dead') continue;
    const w = LIGHT_WEIGHTS[fx.state] ?? 0.85;
    const cx = fx.x + 0.5;
    const cy = fx.y + 1.0;
    const x0 = Math.max(0, Math.floor(cx - R));
    const x1 = Math.min(N - 1, Math.floor(cx + R));
    const y0 = Math.max(0, Math.floor(cy - R));
    const y1 = Math.min(N - 1, Math.floor(cy + R));
    for (let yy = y0; yy <= y1; yy++) {
      const dz = yy + 0.5 - cy;
      for (let xx = x0; xx <= x1; xx++) {
        const dx = xx + 0.5 - cx;
        const t = 1 - (dx * dx + dz * dz) * invR2;
        if (t <= 0) continue;
        const fall = t * t * (0.4 + 0.6 * t);
        const add = w * 0.26 * fall;
        const j = (yy * N + xx) * 3;
        L[j] += add;
        L[j + 1] += add * 0.94;
        L[j + 2] += add * 0.84;
      }
    }
  }

  const light = new Uint8Array(N * N * 4);
  for (let i = 0; i < N * N; i++) {
    light[i * 4] = clampByte(Math.min(2, Math.max(0, L[i * 3])) * 127.5);
    light[i * 4 + 1] = clampByte(Math.min(2, Math.max(0, L[i * 3 + 1])) * 127.5);
    light[i * 4 + 2] = clampByte(Math.min(2, Math.max(0, L[i * 3 + 2])) * 127.5);
    light[i * 4 + 3] = 255;
  }

  // ---------------- cutaway geometry ----------------
  const ab = new ArchBuilder();
  const used = new Uint8Array(N * N);
  const FLOOR_TINT: V3 = [1, 1, 1];
  const CAP_TINT: V3 = [0.42, 0.42, 0.42];
  const WALL_TINT: V3 = [0.95, 0.95, 0.95];

  // Greedy runs of equal material into big quads (floors at y = 0, wall tops at y = MAP_WALL_H).
  const greedy = (matOf: Int16Array, yTop: number, tint: V3, capFlag: number): void => {
    used.fill(0);
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const i = y * N + x;
        const m = matOf[i];
        if (m === NONE || used[i]) continue;
        let w = 1;
        while (x + w < N && matOf[i + w] === m && !used[i + w]) w++;
        let h = 1;
        grow: while (y + h < N) {
          const row = (y + h) * N + x;
          for (let k = 0; k < w; k++) {
            if (matOf[row + k] !== m || used[row + k]) break grow;
          }
          h++;
        }
        for (let yy = 0; yy < h; yy++) used.fill(1, (y + yy) * N + x, (y + yy) * N + x + w);
        const x0 = ox + x;
        const x1 = x0 + w;
        const z0 = oy + y;
        const z1 = z0 + h;
        ab.addQuad(m, [[x0, yTop, z0], [x0, yTop, z1], [x1, yTop, z1], [x1, yTop, z0]], [0, 1, 0], tint, capFlag);
      }
    }
  };
  greedy(floorMat, 0, FLOOR_TINT, 0);
  greedy(solidMat, MAP_WALL_H, CAP_TINT, 1);

  // Vertical wall faces at floor / solid boundaries, cut at MAP_WALL_H.
  const H = MAP_WALL_H;
  for (let y = 0; y < N; y++) {
    const z0 = oy + y;
    const z1 = z0 + 1;
    for (let x = 0; x < N; x++) {
      const i = y * N + x;
      if (floorMat[i] === NONE) continue;
      const wm = wallMatOfFam[famCell[i]] ?? wallMatOfFam[0];
      const x0 = ox + x;
      const x1 = x0 + 1;
      if (solidInside(x + 1, y)) ab.addQuad(wm, [[x1, 0, z0], [x1, 0, z1], [x1, H, z1], [x1, H, z0]], [-1, 0, 0], WALL_TINT);
      if (solidInside(x - 1, y)) ab.addQuad(wm, [[x0, 0, z0], [x0, 0, z1], [x0, H, z1], [x0, H, z0]], [1, 0, 0], WALL_TINT);
      if (solidInside(x, y + 1)) ab.addQuad(wm, [[x0, 0, z1], [x1, 0, z1], [x1, H, z1], [x0, H, z1]], [0, 0, -1], WALL_TINT);
      if (solidInside(x, y - 1)) ab.addQuad(wm, [[x0, 0, z0], [x1, 0, z0], [x1, H, z0], [x0, H, z0]], [0, 0, 1], WALL_TINT);
    }
  }

  return { ox, oy, size: N, batches: ab.build(), light };
}
