// Shared description of a prepared render plan (one super-chunk or one pocket).
// walk.ts builds it, geometry.ts + renderer.ts turn it into GPU meshes and draw it.

import type { Fixture, KitId, Prop, WearMark } from '../core/index';

export interface NeighborCell {
  type: number;
  rid: number;
  fam: number;
  ceil: number;
}

export interface Prepared {
  pocket: boolean;
  ox: number;
  oy: number;
  size: number;
  kitId: KitId;
  cellType: Uint8Array;
  roomId: Int16Array;
  /** material family per room id */
  fam: Int16Array;
  /** ceiling height per room id */
  ceil: Float32Array;
  fixtures: Fixture[];
  props: Prop[];
  wears: WearMark[];
  /** per-room bounce ambient tint (linear rgb, luminance ~1) */
  ambR: Float32Array;
  ambG: Float32Array;
  ambB: Float32Array;
  /** baked wear decal grids on the size x size metre grid (cell centres), null when clean */
  wearFloor: Float32Array | null;
  wearWet: Float32Array | null;
  wearWall: Float32Array | null;
  wearCeil: Float32Array | null;
  /** per-fixture light tint (half-strength around white) and current lit level */
  fixR: Float32Array;
  fixG: Float32Array;
  fixB: Float32Array;
  fixLit: Float32Array;
  /** world-cell lookup across super-chunk borders (world preps only) */
  neighborAt?: (gx: number, gy: number) => NeighborCell | null;
  /** local-cell delta overrides (unstable alcoves) */
  overrideAt?: (lx: number, ly: number) => { type: number; roomId: number } | null;
  /** bump to force a GPU geometry rebuild (overrides changed, neighbour arrived) */
  geoVersion: number;
}
