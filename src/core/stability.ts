// Stability, deltas, observation and the line-of-sight gate.
// About 90% of chunks are stable. Unstable chunks may change one small thing at a time, but only
// while fully out of sight; each change is saved as a delta and survives regeneration.
import { config } from './data';
import { CHUNK_SIZE, chunkKey, floorDiv, mod } from './geometry';
import { hashNorm, hashParts } from './rng';
import type { CameraView } from './stability-types';
import type { ChunkDelta, LightState, UnstableChange } from './types';

export type { CameraView } from './stability-types';

/** A chunk is stable unless its stability hash falls in the unstable fraction. */
export function chunkStable(worldSeed: number, cx: number, cy: number, stableFraction: number): boolean {
  const v = hashNorm(worldSeed, 'stability', cx, cy);
  return v >= 1 - stableFraction;
}

/* ------------------------------------------------------------------ */
/* Deltas                                                              */
/* ------------------------------------------------------------------ */

export function emptyDelta(): ChunkDelta {
  return { openedDoors: [], takenItems: [], movedProps: [], usedLinks: [], changes: [] };
}

export class DeltaStore {
  private map = new Map<string, ChunkDelta>();

  get(key: string): ChunkDelta | undefined {
    return this.map.get(key);
  }

  ensure(key: string): ChunkDelta {
    let d = this.map.get(key);
    if (!d) {
      d = emptyDelta();
      this.map.set(key, d);
    }
    return d;
  }

  appendChange(key: string, change: UnstableChange): void {
    this.ensure(key).changes.push(change);
  }

  addOpenedDoor(key: string, cell: number): void {
    const d = this.ensure(key);
    if (!d.openedDoors.includes(cell)) d.openedDoors.push(cell);
  }

  addTakenItem(key: string, propId: string): void {
    const d = this.ensure(key);
    if (!d.takenItems.includes(propId)) d.takenItems.push(propId);
  }

  addMovedProp(key: string, propId: string, x: number, y: number): void {
    const d = this.ensure(key);
    const i = d.movedProps.findIndex((m) => m.propId === propId);
    if (i >= 0) d.movedProps[i] = { propId, x, y };
    else d.movedProps.push({ propId, x, y });
  }

  clear(): void {
    this.map.clear();
  }

  addUsedLink(key: string, linkId: string): void {
    const d = this.ensure(key);
    if (!d.usedLinks.includes(linkId)) d.usedLinks.push(linkId);
  }

  entries(): Array<[string, ChunkDelta]> {
    return [...this.map.entries()];
  }

  serialize(): string {
    return JSON.stringify({ version: 1, chunks: Object.fromEntries(this.map) });
  }

  static deserialize(json: string): DeltaStore {
    const store = new DeltaStore();
    const parsed = JSON.parse(json) as { version?: number; chunks?: Record<string, ChunkDelta> };
    if (parsed && parsed.chunks) {
      for (const [key, raw] of Object.entries(parsed.chunks)) {
        store.map.set(key, {
          openedDoors: raw.openedDoors ?? [],
          takenItems: raw.takenItems ?? [],
          movedProps: raw.movedProps ?? [],
          usedLinks: raw.usedLinks ?? [],
          changes: raw.changes ?? [],
        });
      }
    }
    return store;
  }
}

/* ------------------------------------------------------------------ */
/* Observation and the line-of-sight gate                              */
/* ------------------------------------------------------------------ */

export interface ChunkObs {
  key: string;
  cx: number;
  cy: number;
  stable: boolean;
  seen: boolean;
  visible: boolean;
  inFrustum: boolean;
  sightline: boolean;
  lastSeenTick: number;
  hiddenTicks: number;
  mutations: number;
}

export interface ObservationWorld {
  cellTypeAt(gx: number, gy: number): number;
  chunkStable(cx: number, cy: number): boolean;
}

export interface ObservationSnapshot {
  chunks: Record<string, { seen: boolean; hiddenTicks: number; mutations: number }>;
}

export const FLOOR_CELL = 0;

export class ObservationTracker {
  states = new Map<string, ChunkObs>();
  tick = 0;
  readonly minHiddenTicks: number;

  constructor(minHiddenTicks: number = config.stability.minHiddenTicks) {
    this.minHiddenTicks = minHiddenTicks;
  }

  get(cx: number, cy: number): ChunkObs | undefined {
    return this.states.get(chunkKey(cx, cy));
  }

  clear(): void {
    this.states.clear();
    this.tick = 0;
  }

  private ensure(cx: number, cy: number, world: ObservationWorld): ChunkObs {
    const key = chunkKey(cx, cy);
    let s = this.states.get(key);
    if (!s) {
      s = {
        key,
        cx,
        cy,
        stable: world.chunkStable(cx, cy),
        seen: false,
        visible: false,
        inFrustum: false,
        sightline: false,
        lastSeenTick: -1,
        hiddenTicks: 0,
        mutations: 0,
      };
      this.states.set(key, s);
    }
    return s;
  }

  /** Update visibility for every chunk near the camera. Returns the chunks touched. */
  update(cam: CameraView, world: ObservationWorld): ChunkObs[] {
    this.tick++;
    const range = cam.range;
    const halfFov = cam.fov / 2;
    const cosHalf = Math.cos(halfFov);
    const dirX = Math.cos(cam.angle);
    const dirY = Math.sin(cam.angle);
    const cxLo = floorDiv(Math.floor(cam.x - range), CHUNK_SIZE);
    const cxHi = floorDiv(Math.floor(cam.x + range), CHUNK_SIZE);
    const cyLo = floorDiv(Math.floor(cam.y - range), CHUNK_SIZE);
    const cyHi = floorDiv(Math.floor(cam.y + range), CHUNK_SIZE);
    const touched = new Map<string, ChunkObs>();
    // Chunks outside the current range are no longer in view: drop their flags and count a hidden tick.
    for (const s of this.states.values()) {
      if (s.cx < cxLo || s.cx > cxHi || s.cy < cyLo || s.cy > cyHi) {
        s.visible = false;
        s.inFrustum = false;
        s.sightline = false;
        s.hiddenTicks++;
      }
    }
    const inCone = (px: number, py: number): boolean => {
      const dx = px - cam.x;
      const dy = py - cam.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > range * range) return false;
      if (d2 < 0.25) return true;
      const d = Math.sqrt(d2);
      return (dx * dirX + dy * dirY) / d >= cosHalf;
    };

    // Coarse frustum test over each chunk rectangle.
    for (let cy = cyLo; cy <= cyHi; cy++) {
      for (let cx = cxLo; cx <= cxHi; cx++) {
        const x0 = cx * CHUNK_SIZE;
        const y0 = cy * CHUNK_SIZE;
        const x1 = x0 + CHUNK_SIZE;
        const y1 = y0 + CHUNK_SIZE;
        const inside =
          cam.x >= x0 && cam.x <= x1 && cam.y >= y0 && cam.y <= y1;
        const points: Array<[number, number]> = [
          [x0, y0],
          [x0, y1],
          [x1, y0],
          [x1, y1],
          [(x0 + x1) / 2, (y0 + y1) / 2],
          [(x0 + x1) / 2, y0],
          [(x0 + x1) / 2, y1],
          [x0, (y0 + y1) / 2],
          [x1, (y0 + y1) / 2],
        ];
        const s = this.ensure(cx, cy, world);
        touched.set(s.key, s);
        s.inFrustum = inside || points.some(([px, py]) => inCone(px, py));
        s.sightline = false;
      }
    }

    // Open sightlines: DDA rays across the field of view.
    const rayCount = 31;
    for (let i = 0; i < rayCount; i++) {
      const a = cam.angle - halfFov + (cam.fov * i) / (rayCount - 1);
      const rdx = Math.cos(a);
      const rdy = Math.sin(a);
      let gx = Math.floor(cam.x);
      let gy = Math.floor(cam.y);
      const stepX = rdx > 0 ? 1 : -1;
      const stepY = rdy > 0 ? 1 : -1;
      const tDeltaX = rdx === 0 ? Infinity : Math.abs(1 / rdx);
      const tDeltaY = rdy === 0 ? Infinity : Math.abs(1 / rdy);
      let tMaxX = rdx === 0 ? Infinity : ((rdx > 0 ? gx + 1 - cam.x : cam.x - gx) * tDeltaX);
      let tMaxY = rdy === 0 ? Infinity : ((rdy > 0 ? gy + 1 - cam.y : cam.y - gy) * tDeltaY);
      let t = 0;
      let guard = 0;
      while (t <= range && guard++ < 512) {
        const ccx = floorDiv(gx, CHUNK_SIZE);
        const ccy = floorDiv(gy, CHUNK_SIZE);
        const s = touched.get(chunkKey(ccx, ccy)) ?? this.ensure(ccx, ccy, world);
        touched.set(s.key, s);
        s.sightline = true;
        if (world.cellTypeAt(gx, gy) !== FLOOR_CELL) break;
        if (tMaxX < tMaxY) {
          t = tMaxX;
          tMaxX += tDeltaX;
          gx += stepX;
        } else {
          t = tMaxY;
          tMaxY += tDeltaY;
          gy += stepY;
        }
      }
    }

    // Apply observation state.
    for (const s of touched.values()) {
      const visible = s.inFrustum || s.sightline;
      s.visible = visible;
      if (visible) {
        s.seen = true;
        s.lastSeenTick = this.tick;
        s.hiddenTicks = 0;
      } else {
        s.hiddenTicks++;
      }
    }
    return [...touched.values()];
  }

  /** Unstable chunks that are fully out of sight and ready for their next change. */
  due(world: ObservationWorld): ChunkObs[] {
    const out: ChunkObs[] = [];
    for (const s of this.states.values()) {
      if (s.visible || !s.seen) continue;
      if (s.stable && world.chunkStable(s.cx, s.cy)) continue;
      if (s.hiddenTicks >= this.minHiddenTicks) out.push(s);
    }
    out.sort((a, b) => a.cx - b.cx || a.cy - b.cy);
    return out;
  }

  markMutated(key: string): void {
    const s = this.states.get(key);
    if (!s) return;
    s.mutations++;
    s.hiddenTicks = 0;
  }

  serialize(): string {
    const snap: ObservationSnapshot = { chunks: {} };
    for (const [k, s] of this.states) {
      snap.chunks[k] = { seen: s.seen, hiddenTicks: s.hiddenTicks, mutations: s.mutations };
    }
    return JSON.stringify(snap);
  }

  /** Restore memory. With a world adapter, chunks not yet tracked are recreated from the snapshot. */
  restore(json: string, world?: ObservationWorld): void {
    const snap = JSON.parse(json) as ObservationSnapshot;
    if (!snap?.chunks) return;
    for (const [k, v] of Object.entries(snap.chunks)) {
      let s = this.states.get(k);
      if (!s) {
        if (!world) continue;
        const parts = k.split(',');
        const cx = Number(parts[0]);
        const cy = Number(parts[1]);
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
        s = this.ensure(cx, cy, world);
      }
      s.seen = s.seen || v.seen;
      s.hiddenTicks = Math.max(s.hiddenTicks, v.hiddenTicks ?? 0);
      s.mutations = Math.max(s.mutations, v.mutations);
    }
  }
}

export const LIGHT_SWAPS: Record<LightState, LightState> = {
  steady: 'buzz',
  buzz: 'steady',
  flicker: 'dead',
  dead: 'flicker',
};

export { mod };
