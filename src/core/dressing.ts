// Dressing: fixtures on the global ceiling grid, props by room function, normal wear, sound
// sources and sparse cues. Exposed as a session so the error layer can add props and wear.
import { clamp, clamp01, idx, roundTo } from './geometry';
import { propsData } from './data';
import { Rng, hashParts } from './rng';
import { valueNoise2 } from './fields';
import { collectRoomCells, extractPassages } from './plan/grid';
import {
  CELL_FLOOR,
  CELL_WALL,
  type Dressing,
  type Fixture,
  type KitDef,
  type LightState,
  type Prop,
  type PropDef,
  type PropTag,
  type Room,
  type SoundSource,
  type SparseCue,
  type WearMark,
} from './types';

export type WallSide = 'N' | 'S' | 'E' | 'W';

export interface StairPlacement {
  roomId: number;
  propId: string;
  trigger: number[];
  arrive: number;
}

export interface DressInput {
  kind: 'sc' | 'pocket';
  size: number;
  cellType: Uint8Array;
  roomId: Int16Array;
  rooms: Room[];
  reserved: number[];
  kit: KitDef;
  /** Second kit at a soft border: some rooms draw their props from this kit's tables. */
  mixKit?: KitDef | null;
  mix?: number;
  decay: number;
  rngSeed: number;
}

export interface DressedSession {
  dressing: Dressing;
  stairs: StairPlacement[];
}

export interface PlaceOptions {
  tag?: PropTag;
  errorId?: string;
  wall?: WallSide;
  meta?: Record<string, unknown>;
  allowBlocked?: boolean;
  includeErrorOnly?: boolean;
  attempts?: number;
}

const WALL_NEIGHBOR: Record<WallSide, [number, number]> = {
  N: [0, -1],
  S: [0, 1],
  W: [-1, 0],
  E: [1, 0],
};

export class DressingSession {
  readonly N: number;
  readonly ct: Uint8Array;
  readonly rid: Int16Array;
  rooms: Room[];
  readonly kit: KitDef;
  readonly mixKit: KitDef | null;
  readonly mix: number;
  readonly kind: 'sc' | 'pocket';
  readonly rngSeed: number;
  readonly reserved: Set<number>;
  readonly occ: Uint8Array;
  readonly blocked: Uint8Array;
  roomCells: number[][];
  readonly props: Prop[] = [];
  readonly wears: WearMark[] = [];
  readonly fixtures: Fixture[] = [];
  readonly stairs: StairPlacement[] = [];
  cues: SparseCue[] = [];
  private propCounter = 0;
  private wearCounter = 0;
  private statePickRng: Rng;

  constructor(input: DressInput) {
    this.N = input.size;
    this.ct = input.cellType;
    this.rid = input.roomId;
    this.rooms = input.rooms;
    this.kit = input.kit;
    this.mixKit = input.mixKit ?? null;
    this.mix = input.mixKit ? Math.max(0, Math.min(1, input.mix ?? 0)) : 0;
    this.kind = input.kind;
    this.rngSeed = input.rngSeed;
    const rng = new Rng(hashParts(input.rngSeed, 'dress'));
    this.statePickRng = new Rng(hashParts(input.rngSeed, 'fixture-state'));
    this.reserved = new Set(input.reserved);
    this.occ = new Uint8Array(this.N * this.N);
    this.blocked = new Uint8Array(this.N * this.N);
    this.roomCells = collectRoomCells(this.ct, this.rid, this.rooms, this.N);

    for (const c of this.reserved) if (c >= 0 && c < this.blocked.length) this.blocked[c] = 1;

    // Door zones: keep props 2 cells clear of doorways and 1 cell clear of wide openings.
    const passages = extractPassages(this.ct, this.rid, this.N, 'p');
    for (const p of passages) {
      const radius = p.kind === 'door' ? 2 : 1;
      for (let i = 0; i < p.cells.length; i++) {
        const c = p.cells[i];
        const cx = c % this.N;
        const cy = (c / this.N) | 0;
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            const px = cx + dx;
            const py = cy + dy;
            if (px < 1 || py < 1 || px > this.N - 2 || py > this.N - 2) continue;
            this.blocked[idx(px, py, this.N)] = 1;
          }
        }
      }
    }

    this.buildFixtures(input, rng);
    this.buildWears(input, rng);
    this.buildStairsAndProps(rng);
    this.buildCues(rng);
  }

  roomIdAt(cell: number): number {
    return this.rid[cell];
  }

  isFloorInRoom(cell: number, roomId: number): boolean {
    return this.ct[cell] === CELL_FLOOR && this.rid[cell] === roomId;
  }

  // ---- fixtures ----

  private buildFixtures(input: DressInput, _rng: Rng): void {
    const N = this.N;
    const kit = this.kit;
    const light = kit.light;
    const clusterSalt = hashParts(this.rngSeed, 'dead-cluster');
    for (let gy = 0; gy + 1 <= N - 2; gy += 4) {
      for (let gx = 2; gx <= N - 2; gx += 4) {
        const c1 = idx(gx, gy, N);
        const c2 = idx(gx, gy + 1, N);
        if (this.ct[c1] !== CELL_FLOOR || this.ct[c2] !== CELL_FLOOR) continue;
        const r1 = this.rid[c1];
        if (r1 < 0 || this.rid[c2] !== r1) continue;
        if (this.reserved.has(c1) || this.reserved.has(c2)) continue;
        const room = this.rooms[r1];
        if (!room) continue;
        const base = light.states;
        const noise = valueNoise2(gx / 18, gy / 18, clusterSalt);
        const localDecay = clamp01(input.decay * (0.7 + 0.6 * valueNoise2(gx / 40 + 7, gy / 40 + 3, clusterSalt ^ 0x2545f491)));
        const deadW = base.dead * clamp(0.35 + localDecay * 1.5 + (noise - 0.5) * 1.15, 0.05, 3);
        const total = base.steady + base.flicker + base.buzz + deadW;
        let roll = this.statePickRng.next() * total;
        let state: LightState = 'steady';
        if ((roll -= base.steady) < 0) state = 'steady';
        else if ((roll -= base.flicker) < 0) state = 'flicker';
        else if ((roll -= base.buzz) < 0) state = 'buzz';
        else state = 'dead';
        const tempRoll = this.statePickRng.next();
        const colorTemp = roundTo(light.tempRange[0] + (light.tempRange[1] - light.tempRange[0]) * tempRoll, 50);
        const phase = this.statePickRng.next() * Math.PI * 20;
        this.fixtures.push({
          id: `f${this.fixtures.length}`,
          x: gx,
          y: gy,
          cells: [c1, c2],
          roomId: r1,
          state,
          baseState: state,
          colorTemp,
          phase,
        });
      }
    }
  }

  // ---- normal wear ----

  private buildWears(input: DressInput, rng: Rng): void {
    const kinds: Array<{ kind: WearMark['kind']; w: number }> = [
      { kind: 'damp_patch', w: 3 },
      { kind: 'floor_stain', w: 2 },
      { kind: 'worn_path', w: 1.5 },
      { kind: 'ceiling_stain', w: 2 },
      { kind: 'wall_scuff', w: 1.3 },
    ];
    for (const room of this.rooms) {
      const cells = this.roomCells[room.id];
      if (!cells || !cells.length) continue;
      const decay = clamp01(input.decay * (0.7 + 0.6 * rng.next()) + 0.04);
      const expected = decay * cells.length * 0.035;
      let count = Math.floor(expected);
      if (rng.next() < expected - count) count++;
      count = Math.min(count, 14);
      for (let i = 0; i < count; i++) {
        const chosen = rng.weighted(kinds, (k) => k.w)!;
        let cell = cells[rng.int(0, cells.length - 1)];
        if (chosen.kind === 'worn_path') {
          // Worn path: a cell near the room's long centre line.
          const cy = Math.round((room.y0 + room.y1) / 2);
          const cx = Math.round((room.x0 + room.x1) / 2);
          if (room.width >= room.height) cell = idx(rng.int(room.x0, room.x1), clamp(cy + rng.int(-1, 1), room.y0, room.y1), this.N);
          else cell = idx(clamp(cx + rng.int(-1, 1), room.x0, room.x1), rng.int(room.y0, room.y1), this.N);
          if (!this.isFloorInRoom(cell, room.id)) cell = cells[rng.int(0, cells.length - 1)];
        }
        this.wears.push({
          id: `w${this.wearCounter++}`,
          kind: chosen.kind,
          cell,
          intensity: roundTo(rng.float(0.25, 0.85), 0.05),
          tag: 'normal',
        });
      }
    }
  }

  // ---- props and stairs ----

  private candidatesFor(room: Room, w: number, h: number, wall?: WallSide): Array<{ x: number; y: number; side?: WallSide }> {
    const N = this.N;
    const out: Array<{ x: number; y: number; side?: WallSide }> = [];
    const xMin = Math.max(1, room.x0);
    const xMax = Math.min(N - 2, room.x1);
    const yMin = Math.max(1, room.y0);
    const yMax = Math.min(N - 2, room.y1);
    const sides: WallSide[] = wall ? [wall] : ['N', 'S', 'W', 'E'];
    for (let y = yMin; y + h - 1 <= yMax; y++) {
      for (let x = xMin; x + w - 1 <= xMax; x++) {
        if (wall) {
          // Wall-backed check along the back edge.
          const [wx, wy] = WALL_NEIGHBOR[wall];
          let ok = true;
          if (wall === 'N' || wall === 'S') {
            const by = wall === 'N' ? y - 1 : y + h;
            if (by < 0 || by >= N) ok = false;
            else for (let k = 0; k < w && ok; k++) if (this.ct[idx(x + k, by, N)] !== CELL_WALL) ok = false;
          } else {
            const bx = wall === 'W' ? x - 1 : x + w;
            if (bx < 0 || bx >= N) ok = false;
            else for (let k = 0; k < h && ok; k++) if (this.ct[idx(bx, y + k, N)] !== CELL_WALL) ok = false;
          }
          void wx;
          void wy;
          if (!ok) continue;
        }
        if (this.footprintValid(room.id, x, y, w, h, wall !== undefined)) out.push({ x, y, side: wall });
      }
    }
    return out;
  }

  footprintValid(roomId: number, x0: number, y0: number, w: number, h: number, allowBlocked = false): boolean {
    const N = this.N;
    if (x0 < 1 || y0 < 1 || x0 + w > N - 1 || y0 + h > N - 1) return false;
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        const c = idx(x, y, N);
        if (this.ct[c] !== CELL_FLOOR || this.rid[c] !== roomId) return false;
        if (this.occ[c]) return false;
        if (!allowBlocked && this.blocked[c]) return false;
      }
    }
    // One cell clearance around the footprint (no touching props).
    for (let y = y0 - 1; y <= y0 + h; y++) {
      for (let x = x0 - 1; x <= x0 + w; x++) {
        if (x < 0 || y < 0 || x >= N || y >= N) continue;
        if (this.occ[idx(x, y, N)]) return false;
      }
    }
    return true;
  }

  /** Place one catalog prop in a room. Returns the new prop or null when no spot fits. */
  placeProp(defId: string, roomId: number, opts: PlaceOptions = {}): Prop | null {
    const def = propsData.catalog[defId];
    const room = this.rooms.find((r) => r.id === roomId);
    if (!def || !room) return null;
    if (def.errorOnly && !opts.includeErrorOnly) return null;
    const rng = new Rng(hashParts(this.rngSeed, 'place', defId, roomId, this.propCounter, opts.tag ?? 'normal'));
    const attempts = opts.attempts ?? 2;
    for (let a = 0; a < attempts; a++) {
      const sideOrder: WallSide[] = opts.wall ? [opts.wall] : rng.shuffle(['N', 'S', 'E', 'W'] as WallSide[]);
      if (def.kind === 'wall') {
        const len = def.size[0];
        for (const side of sideOrder) {
          const w = side === 'E' || side === 'W' ? 1 : len;
          const h = side === 'E' || side === 'W' ? len : 1;
          const cands = this.candidatesFor(room, w, h, side);
          if (!cands.length) continue;
          const pick = cands[rng.int(0, cands.length - 1)];
          return this.commitProp(def, roomId, pick.x, pick.y, w, h, side, opts, side === 'E' || side === 'W' ? 1 : 0);
        }
        return null;
      }
      if (def.placement === 'wall' || opts.wall) {
        const sides = opts.wall ? [opts.wall] : sideOrder;
        for (const side of sides) {
          const w = side === 'E' || side === 'W' ? def.size[1] : def.size[0];
          const h = side === 'E' || side === 'W' ? def.size[0] : def.size[1];
          const cands = this.candidatesFor(room, w, h, side);
          if (!cands.length) continue;
          const pick = cands[rng.int(0, cands.length - 1)];
          return this.commitProp(def, roomId, pick.x, pick.y, w, h, side, opts, side === 'E' || side === 'W' ? 1 : 0);
        }
      } else {
        const w = def.size[0];
        const h = def.size[1];
        const cands = this.candidatesFor(room, w, h);
        if (!cands.length) return null;
        const pick = cands[rng.int(0, cands.length - 1)];
        return this.commitProp(def, roomId, pick.x, pick.y, w, h, undefined, opts, 0);
      }
    }
    return null;
  }

  private commitProp(
    def: PropDef,
    roomId: number,
    x: number,
    y: number,
    w: number,
    h: number,
    wall: WallSide | undefined,
    opts: PlaceOptions,
    rot: 0 | 1,
  ): Prop {
    const N = this.N;
    const prop: Prop = {
      id: `p${this.propCounter++}`,
      defId: def.id,
      roomId,
      x,
      y,
      w,
      h,
      rot,
      place: def.kind === 'wall' ? 'wall' : 'floor',
      wall: def.kind === 'wall' ? wall : wall,
      z: def.kind === 'wall' ? def.z : undefined,
      tag: opts.tag ?? 'normal',
      errorId: opts.errorId,
      meta: opts.meta,
    };
    this.markOcc(x, y, w, h);
    this.props.push(prop);
    return prop;
  }

  /** Add a raw prop footprint (used by fused errors that overlap walls). */
  addRawProp(
    defId: string,
    roomId: number,
    x: number,
    y: number,
    w: number,
    h: number,
    opts: { tag: PropTag; errorId?: string; meta?: Record<string, unknown>; rot?: 0 | 1; wall?: WallSide },
  ): Prop | null {
    const def = propsData.catalog[defId];
    if (!def) return null;
    const prop: Prop = {
      id: `p${this.propCounter++}`,
      defId,
      roomId,
      x,
      y,
      w,
      h,
      rot: opts.rot ?? 0,
      place: def.kind === 'wall' ? 'wall' : 'floor',
      wall: opts.wall,
      z: def.kind === 'wall' ? def.z : undefined,
      tag: opts.tag,
      errorId: opts.errorId,
      meta: opts.meta,
    };
    this.markOcc(x, y, w, h);
    this.props.push(prop);
    return prop;
  }

  /** Add a wear mark (used by the error layer and normal wear). */
  addWear(
    kind: WearMark['kind'],
    cell: number,
    intensity: number,
    tag: WearMark['tag'],
    errorId?: string,
    ox?: number,
    oy?: number,
  ): WearMark {
    const w: WearMark = {
      id: `w${this.wearCounter++}`,
      kind,
      cell,
      intensity: roundTo(intensity, 0.05),
      tag,
      errorId,
      ox,
      oy,
    };
    this.wears.push(w);
    return w;
  }

  private markOcc(x: number, y: number, w: number, h: number): void {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        if (xx >= 0 && yy >= 0 && xx < this.N && yy < this.N) this.occ[idx(xx, yy, this.N)] = 1;
      }
    }
  }

  private buildStairsAndProps(rng: Rng): void {
    const catalog = propsData.catalog;
    for (const room of this.rooms) {
      // Stairs for stairwell rooms in super-chunks (pockets never link further).
      if (this.kind === 'sc' && room.fn === 'stairwell' && room.area >= 16) {
        const stairProp = this.placeStairs(room);
        if (stairProp) {
          const trigger: number[] = [];
          for (let yy = stairProp.y; yy < stairProp.y + stairProp.h; yy++) {
            for (let xx = stairProp.x; xx < stairProp.x + stairProp.w; xx++) trigger.push(idx(xx, yy, this.N));
          }
          const arrive = this.findArriveCell(room, trigger);
          if (arrive >= 0) {
            this.stairs.push({ roomId: room.id, propId: stairProp.id, trigger, arrive });
          } else {
            // No free cell to land on: remove the stairs prop again.
            this.props.pop();
            for (const c of trigger) this.occ[c] = 0;
          }
        }
      }
      const fd = propsData.byFunction[room.fn];
      if (!fd) continue;
      // Soft borders: a share of rooms borrow the second kit's prop table (separate rng, so the
      // main dressing stream is unchanged when there is no border).
      const useMix = this.mixKit !== null && this.mix > 0 && new Rng(hashParts(this.rngSeed, 'mix', room.id)).chance(this.mix);
      const kitTable = useMix && this.mixKit ? this.mixKit : this.kit;
      const merged: Record<string, number> = { ...fd.items, ...(propsData.kitProps?.[kitTable.id]?.[room.fn] ?? {}) };
      const ids = Object.keys(merged).filter((id) => catalog[id] && !catalog[id].errorOnly);
      if (!ids.length) continue;
      const slots = Math.max(1, Math.floor(room.area / 26));
      for (let s = 0; s < slots; s++) {
        if (!rng.chance(fd.fill)) continue;
        for (let attempt = 0; attempt < 3; attempt++) {
          const id = rng.weighted(ids, (k) => merged[k] ?? 0);
          if (!id) break;
          const def = catalog[id];
          if (def.kind === 'wall') {
            const placed = this.placeProp(id, room.id);
            if (placed) break;
          } else {
            const placed = this.placeProp(id, room.id);
            if (placed) break;
          }
        }
      }
    }
  }

  private placeStairs(room: Room): Prop | null {
    const def = propsData.catalog['stairs'];
    if (!def) return null;
    const rng = new Rng(hashParts(this.rngSeed, 'stairs', room.id));
    const cands = this.candidatesFor(room, 2, 2);
    if (!cands.length) return null;
    // Prefer a spot near the room centre.
    const cx = (room.x0 + room.x1) / 2;
    const cy = (room.y0 + room.y1) / 2;
    cands.sort((a, b) => Math.hypot(a.x + 1 - cx, a.y + 1 - cy) - Math.hypot(b.x + 1 - cx, b.y + 1 - cy));
    const top = cands.slice(0, Math.max(1, Math.min(6, cands.length)));
    const pick = top[rng.int(0, top.length - 1)];
    return this.commitProp(def, room.id, pick.x, pick.y, 2, 2, undefined, { tag: 'normal', includeErrorOnly: true }, 0);
  }

  private findArriveCell(room: Room, trigger: number[]): number {
    const trig = new Set(trigger);
    const N = this.N;
    for (let c = 0; c < N * N; c++) {
      if (!this.isFloorInRoom(c, room.id) || trig.has(c) || this.occ[c]) continue;
      const x = c % N;
      const y = (c / N) | 0;
      // Adjacent to the stairs footprint.
      let adjacent = false;
      for (const t of trigger) {
        const tx = t % N;
        const ty = (t / N) | 0;
        if (Math.abs(tx - x) + Math.abs(ty - y) === 1) {
          adjacent = true;
          break;
        }
      }
      if (adjacent && !this.blocked[c]) return c;
    }
    for (const t of trigger) {
      const tx = t % N;
      const ty = (t / N) | 0;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const px = tx + dx;
        const py = ty + dy;
        if (px < 1 || py < 1 || px > N - 2 || py > N - 2) continue;
        const c = idx(px, py, N);
        if (this.isFloorInRoom(c, room.id) && !trig.has(c)) return c;
      }
    }
    return -1;
  }

  private buildCues(rng: Rng): void {
    const kinds: SparseCue['kind'][] = ['vent_groan', 'pipe_tick', 'distant_thud'];
    if (!rng.chance(0.14)) return;
    const floors: number[] = [];
    for (const cells of this.roomCells) for (let i = 0; i < cells.length; i += 7) floors.push(cells[i]);
    if (!floors.length) return;
    const cell = floors[rng.int(0, floors.length - 1)];
    this.cues.push({
      id: 'cue0',
      kind: rng.pick(kinds),
      x: (cell % this.N) + 0.5,
      y: ((cell / this.N) | 0) + 0.5,
      delaySec: roundTo(rng.float(8, 38), 0.1),
      gain: roundTo(rng.float(0.3, 0.8), 0.05),
    });
  }

  // ---- sound sources and finish ----

  buildSoundSources(): SoundSource[] {
    const out: SoundSource[] = [];
    for (const f of this.fixtures) {
      if (f.state === 'dead') continue; // a dead fixture drops the hum locally
      const room = this.rooms.find((r) => r.id === f.roomId);
      out.push({
        id: `s_${f.id}`,
        fixtureId: f.id,
        kind: 'hum',
        x: f.x + 0.5,
        y: f.y + 1.0,
        z: room?.ceiling ?? 2.6,
        state: f.state,
        colorTemp: f.colorTemp,
        freq: 120,
        gain: f.state === 'buzz' ? 1.15 : 1,
        phase: f.phase,
      });
    }
    return out;
  }

  finish(): DressedSession {
    return {
      dressing: {
        fixtures: this.fixtures,
        props: this.props,
        wears: this.wears,
        soundSources: this.buildSoundSources(),
        cues: this.cues,
      },
      stairs: this.stairs,
    };
  }
}

export function createDressingSession(input: DressInput): DressingSession {
  return new DressingSession(input);
}
