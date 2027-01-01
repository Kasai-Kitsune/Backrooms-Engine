// Architecture mesher: turns a prepared super-chunk / pocket plan into real triangle geometry,
// split into 32 m tiles so the renderer can frustum-cull them.
//
// Walls, floors, ceilings and columns are emitted per floor cell with the cell's room material
// family and bounce-light tint; stepped ceilings get a riser face; wall bases get a baseboard;
// ceiling troffers get a real metal frame. Props are built in props3d.ts.

import { kitById, type KitId } from '../core/index';
import { library, FIXTURE_FRAME_MAT_KEY, TRIM_MAT_KEY } from './materials';
import { ArchBuilder, PropBuilder, type ArchBatchData, type PropBatchData, type V3 } from './mesh';
import { buildPropGeometry } from './props3d';
import type { Prepared } from './prep';

export const GEO_TILE = 32;

export interface TileGeo {
  tx: number;
  ty: number;
  arch: ArchBatchData[];
  props: PropBatchData[];
}

interface Cell {
  solid: boolean;
  type: number;
  rid: number;
  ceil: number;
  fam: number;
}

const NOMINAL_CEIL = 2.8;
const SKIRT_H = 0.11;
const SKIRT_D = 0.022;

/** Build all geometry (architecture, fixture frames, props) for one prepared plan. */
export function buildPreparedGeometry(prep: Prepared): TileGeo[] {
  const N = prep.size;
  const tw = Math.ceil(N / GEO_TILE);
  const kit = kitById(prep.kitId);
  const famCount = kit.families.length;

  // Material ids per family.
  const wallMat: number[] = [];
  const floorMat: number[] = [];
  const ceilMat: number[] = [];
  const skirt: boolean[] = [];
  for (let f = 0; f < famCount; f++) {
    const fd = kit.families[f];
    wallMat[f] = library.surfaceMaterial(fd.wall, 'wall');
    floorMat[f] = library.surfaceMaterial(fd.floor, 'floor');
    ceilMat[f] = library.surfaceMaterial(fd.ceiling, 'ceil');
    skirt[f] = library.materials[wallMat[f]]?.skirt ?? true;
  }
  const trimMat = library.propMaterial(TRIM_MAT_KEY);
  const frameMat = library.propMaterial(FIXTURE_FRAME_MAT_KEY);

  const archTiles: Array<ArchBuilder | null> = new Array(tw * tw).fill(null);
  const propTiles: Array<PropBuilder | null> = new Array(tw * tw).fill(null);
  const getArch = (t: number): ArchBuilder => {
    let b = archTiles[t];
    if (!b) {
      b = new ArchBuilder();
      archTiles[t] = b;
    }
    return b;
  };
  const getProp = (t: number): PropBuilder => {
    let b = propTiles[t];
    if (!b) {
      b = new PropBuilder();
      propTiles[t] = b;
    }
    return b;
  };
  const tileOf = (lx: number, ly: number): number => {
    const tx = Math.max(0, Math.min(tw - 1, lx >> 5));
    const ty = Math.max(0, Math.min(tw - 1, ly >> 5));
    return ty * tw + tx;
  };

  const { cellType, roomId, fam, ceil, ox, oy } = prep;

  const cellAt = (lx: number, ly: number): Cell => {
    if (lx < 0 || ly < 0 || lx >= N || ly >= N) {
      if (!prep.pocket && prep.neighborAt) {
        const n = prep.neighborAt(ox + lx, oy + ly);
        if (n && n.type === 0) {
          return { solid: false, type: 0, rid: n.rid, ceil: n.ceil || NOMINAL_CEIL, fam: Math.max(0, Math.min(famCount - 1, n.fam)) };
        }
      }
      return { solid: true, type: 1, rid: -1, ceil: 0, fam: 0 };
    }
    const idx = ly * N + lx;
    let type = cellType[idx];
    let rid = roomId[idx];
    if (prep.overrideAt) {
      const ov = prep.overrideAt(lx, ly);
      if (ov) {
        type = ov.type;
        rid = ov.roomId;
      }
    }
    if (type !== 0) return { solid: true, type, rid: -1, ceil: 0, fam: 0 };
    const f = rid >= 0 ? fam[rid] ?? 0 : 0;
    const c = rid >= 0 ? ceil[rid] ?? NOMINAL_CEIL : NOMINAL_CEIL;
    return { solid: false, type: 0, rid, ceil: c, fam: Math.max(0, Math.min(famCount - 1, f)) };
  };

  const roomTint = (rid: number): V3 => {
    if (rid < 0 || rid >= prep.ambR.length) return [1, 1, 1];
    return [prep.ambR[rid], prep.ambG[rid], prep.ambB[rid]];
  };

  // ---------------- architecture ----------------
  for (let ly = 0; ly < N; ly++) {
    const z0 = oy + ly;
    const z1 = z0 + 1;
    for (let lx = 0; lx < N; lx++) {
      const P = cellAt(lx, ly);
      if (P.solid) continue;
      const x0 = ox + lx;
      const x1 = x0 + 1;
      const h = P.ceil;
      const tint = roomTint(P.rid);
      const t = tileOf(lx, ly);
      const ab = getArch(t);

      // Floor + ceiling.
      ab.addQuad(floorMat[P.fam], [[x0, 0, z0], [x0, 0, z1], [x1, 0, z1], [x1, 0, z0]], [0, 1, 0], tint);
      ab.addQuad(ceilMat[P.fam], [[x0, h, z0], [x0, h, z1], [x1, h, z1], [x1, h, z0]], [0, -1, 0], tint);

      const wm = wallMat[P.fam];
      const base = skirt[P.fam];

      // +X east
      {
        const Q = cellAt(lx + 1, ly);
        if (Q.solid) {
          ab.addQuad(wm, [[x1, 0, z0], [x1, 0, z1], [x1, h, z1], [x1, h, z0]], [-1, 0, 0], tint);
          if (base) addBaseboard(ab, trimMat, 'x', x1, -SKIRT_D, z0, z1, tint);
        } else if (Q.ceil < h - 0.02) {
          ab.addQuad(wm, [[x1, Q.ceil, z0], [x1, Q.ceil, z1], [x1, h, z1], [x1, h, z0]], [-1, 0, 0], tint);
        }
      }
      // -X west
      {
        const Q = cellAt(lx - 1, ly);
        if (Q.solid) {
          ab.addQuad(wm, [[x0, 0, z0], [x0, 0, z1], [x0, h, z1], [x0, h, z0]], [1, 0, 0], tint);
          if (base) addBaseboard(ab, trimMat, 'x', x0, SKIRT_D, z0, z1, tint);
        } else if (Q.ceil < h - 0.02) {
          ab.addQuad(wm, [[x0, Q.ceil, z0], [x0, Q.ceil, z1], [x0, h, z1], [x0, h, z0]], [1, 0, 0], tint);
        }
      }
      // +Z south
      {
        const Q = cellAt(lx, ly + 1);
        if (Q.solid) {
          ab.addQuad(wm, [[x0, 0, z1], [x1, 0, z1], [x1, h, z1], [x0, h, z1]], [0, 0, -1], tint);
          if (base) addBaseboard(ab, trimMat, 'z', z1, -SKIRT_D, x0, x1, tint);
        } else if (Q.ceil < h - 0.02) {
          ab.addQuad(wm, [[x0, Q.ceil, z1], [x1, Q.ceil, z1], [x1, h, z1], [x0, h, z1]], [0, 0, -1], tint);
        }
      }
      // -Z north
      {
        const Q = cellAt(lx, ly - 1);
        if (Q.solid) {
          ab.addQuad(wm, [[x0, 0, z0], [x1, 0, z0], [x1, h, z0], [x0, h, z0]], [0, 0, 1], tint);
          if (base) addBaseboard(ab, trimMat, 'z', z0, SKIRT_D, x0, x1, tint);
        } else if (Q.ceil < h - 0.02) {
          ab.addQuad(wm, [[x0, Q.ceil, z0], [x1, Q.ceil, z0], [x1, h, z0], [x0, h, z0]], [0, 0, 1], tint);
        }
      }
    }
  }

  // ---------------- troffer frames ----------------
  for (const f of prep.fixtures) {
    const cx = ox + f.x + 0.5;
    const cz = oy + f.y + 1.0;
    const c = ceil[f.roomId] || NOMINAL_CEIL;
    const pb = getProp(tileOf(f.x, f.y));
    buildTrofferFrame(pb, frameMat, cx, c, cz);
  }

  // ---------------- props ----------------
  for (const p of prep.props) {
    const t = tileOf(Math.max(0, Math.min(N - 1, Math.floor(p.x + p.w / 2))), Math.max(0, Math.min(N - 1, Math.floor(p.y + p.h / 2))));
    const pb = getProp(t);
    try {
      buildPropGeometry(pb, p, ox, oy);
    } catch (err) {
      console.warn('geometry: prop build failed', p.defId, err);
    }
  }

  // ---------------- pack ----------------
  const tiles: TileGeo[] = [];
  for (let i = 0; i < tw * tw; i++) {
    const arch = archTiles[i]?.build() ?? [];
    const props = propTiles[i]?.build() ?? [];
    if (!arch.length && !props.length) continue;
    tiles.push({ tx: i % tw, ty: Math.floor(i / tw), arch, props });
  }
  return tiles;
}

/** Baseboard front + top strip along a wall face. axis 'x': face is at x=plane running z from a..b. */
function addBaseboard(ab: ArchBuilder, mat: number, axis: 'x' | 'z', plane: number, dir: number, a: number, b: number, tint: V3): void {
  const front = plane + dir;
  if (axis === 'x') {
    const n: V3 = [dir > 0 ? 1 : -1, 0, 0];
    ab.addQuad(mat, [[front, 0, a], [front, 0, b], [front, SKIRT_H, b], [front, SKIRT_H, a]], n, tint);
    ab.addQuad(mat, [[plane, SKIRT_H, a], [plane, SKIRT_H, b], [front, SKIRT_H, b], [front, SKIRT_H, a]], [0, 1, 0], tint);
  } else {
    const n: V3 = [0, 0, dir > 0 ? 1 : -1];
    ab.addQuad(mat, [[a, 0, front], [b, 0, front], [b, SKIRT_H, front], [a, SKIRT_H, front]], n, tint);
    ab.addQuad(mat, [[a, SKIRT_H, plane], [b, SKIRT_H, plane], [b, SKIRT_H, front], [a, SKIRT_H, front]], [0, 1, 0], tint);
  }
}

/** 2x4 ft recessed troffer frame hanging just below the ceiling plane (lens is drawn dynamically). */
function buildTrofferFrame(pb: PropBuilder, mat: number, cx: number, ceilY: number, cz: number): void {
  const lensW = 0.61;
  const lensL = 1.22;
  const rim = 0.055;
  const outerW = lensW + rim * 2;
  const outerL = lensL + rim * 2;
  const depth = 0.05;
  const yTop = ceilY - 0.004;
  const yBot = ceilY - depth;
  const shade: V3 = [0.88, 0.88, 0.86];
  pb.setTransform(cx, 0, cz, 0);
  // Long side rails (+x / -x) and end rails (+z / -z) around the lens opening.
  pb.boxMM(mat, -outerW / 2, yBot, -outerL / 2, -lensW / 2, yTop, outerL / 2, shade);
  pb.boxMM(mat, lensW / 2, yBot, -outerL / 2, outerW / 2, yTop, outerL / 2, shade);
  pb.boxMM(mat, -lensW / 2, yBot, -outerL / 2, lensW / 2, yTop, -lensL / 2, shade);
  pb.boxMM(mat, -lensW / 2, yBot, lensL / 2, lensW / 2, yTop, outerL / 2, shade);
  // Dark inner lip so the lens reads recessed.
  const lip: V3 = [0.42, 0.42, 0.4];
  pb.boxMM(mat, -lensW / 2 - 0.006, yBot, -lensL / 2 - 0.006, -lensW / 2 + 0.012, yBot + 0.012, lensL / 2 + 0.006, lip);
  pb.boxMM(mat, lensW / 2 - 0.012, yBot, -lensL / 2 - 0.006, lensW / 2 + 0.006, yBot + 0.012, lensL / 2 + 0.006, lip);
  pb.boxMM(mat, -lensW / 2, yBot, -lensL / 2 - 0.006, lensW / 2, yBot + 0.012, -lensL / 2 + 0.012, lip);
  pb.boxMM(mat, -lensW / 2, yBot, lensL / 2 - 0.012, lensW / 2, yBot + 0.012, lensL / 2 + 0.006, lip);
}

/** Static troffer lens dimensions shared with the renderer's dynamic diffuser pass. */
export const TROFFER_LENS = { w: 0.6, l: 1.2, drop: 0.034 };
