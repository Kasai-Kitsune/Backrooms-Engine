// Grid helpers shared by the planner, mutations, errors and the world.
import { CELL_COLUMN, CELL_FLOOR, CELL_WALL, type Passage, type Room, type SuperChunkPlan } from '../types';

export interface UnionFind {
  parent: Int32Array;
  find(a: number): number;
  union(a: number, b: number): boolean;
  same(a: number, b: number): boolean;
}

export function makeUnionFind(n: number): UnionFind {
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (a: number): number => {
    let r = a;
    while (parent[r] !== r) r = parent[r];
    while (parent[a] !== r) {
      const next = parent[a];
      parent[a] = r;
      a = next;
    }
    return r;
  };
  return {
    parent,
    find,
    same(a, b) {
      return find(a) === find(b);
    },
    union(a, b) {
      const ra = find(a);
      const rb = find(b);
      if (ra === rb) return false;
      parent[rb] = ra;
      return true;
    },
  };
}

/**
 * Derive room passages from the floor grid. A passage exists wherever two orthogonally adjacent
 * FLOOR cells belong to different rooms (a door gap or a wide opening).
 * `cells` holds adjacent cell pairs: [cellInRoomA, cellInRoomB, ...].
 */
export function extractPassages(
  cellType: Uint8Array,
  roomId: Int16Array,
  size: number,
  prefix = 'p',
): Passage[] {
  const map = new Map<number, { a: number; b: number; cells: number[] }>();
  const addPair = (c1: number, r1: number, c2: number, r2: number) => {
    if (r1 < 0 || r2 < 0 || r1 === r2) return;
    const a = Math.min(r1, r2);
    const b = Math.max(r1, r2);
    const key = a * 4096 + b;
    let entry = map.get(key);
    if (!entry) {
      entry = { a, b, cells: [] };
      map.set(key, entry);
    }
    if (r1 === a) entry.cells.push(c1, c2);
    else entry.cells.push(c2, c1);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = y * size + x;
      if (cellType[c] !== CELL_FLOOR) continue;
      const r = roomId[c];
      if (r < 0) continue;
      if (x + 1 < size) {
        const n = c + 1;
        if (cellType[n] === CELL_FLOOR) addPair(c, r, n, roomId[n]);
      }
      if (y + 1 < size) {
        const n = c + size;
        if (cellType[n] === CELL_FLOOR) addPair(c, r, n, roomId[n]);
      }
    }
  }

  const out: Passage[] = [];
  const keys = [...map.keys()].sort((k1, k2) => {
    const e1 = map.get(k1)!;
    const e2 = map.get(k2)!;
    return e1.a - e2.a || e1.b - e2.b;
  });
  for (const key of keys) {
    const e = map.get(key)!;
    const pairs = e.cells.length / 2;
    out.push({
      id: `${prefix}${e.a}_${e.b}`,
      a: e.a,
      b: e.b,
      pairs,
      cells: e.cells,
      kind: pairs >= 4 ? 'opening' : 'door',
    });
  }
  return out;
}

export function refreshPassages(plan: SuperChunkPlan): void {
  plan.passages = extractPassages(plan.cellType, plan.roomId, plan.size, 'p');
}

/**
 * Recompute each room's rectangle and floor area from the grid. Rooms with no floor cells are
 * dropped and the remaining rooms are renumbered so ids stay contiguous.
 */
export function refreshRooms(plan: { cellType: Uint8Array; roomId: Int16Array; rooms: Room[]; size: number }, floorOnly = false): void {
  const n = plan.rooms.length;
  if (n === 0) return;
  const minX = new Int32Array(n).fill(1e9);
  const minY = new Int32Array(n).fill(1e9);
  const maxX = new Int32Array(n).fill(-1);
  const maxY = new Int32Array(n).fill(-1);
  const floorCount = new Int32Array(n);
  for (let y = 0; y < plan.size; y++) {
    for (let x = 0; x < plan.size; x++) {
      const c = y * plan.size + x;
      const r = plan.roomId[c];
      if (r < 0 || r >= n) continue;
      const ct = plan.cellType[c];
      if (floorOnly && ct !== CELL_FLOOR) continue;
      if (ct === CELL_FLOOR) floorCount[r]++;
      if (ct === CELL_FLOOR || ct === CELL_COLUMN) {
        if (x < minX[r]) minX[r] = x;
        if (x > maxX[r]) maxX[r] = x;
        if (y < minY[r]) minY[r] = y;
        if (y > maxY[r]) maxY[r] = y;
      }
    }
  }
  const keep = new Map<number, number>();
  const kept: Room[] = [];
  for (const room of plan.rooms) {
    if (floorCount[room.id] > 0) {
      keep.set(room.id, kept.length);
      room.x0 = minX[room.id];
      room.y0 = minY[room.id];
      room.x1 = maxX[room.id];
      room.y1 = maxY[room.id];
      room.width = room.x1 - room.x0 + 1;
      room.height = room.y1 - room.y0 + 1;
      room.area = floorCount[room.id];
      room.id = kept.length;
      kept.push(room);
    }
  }
  if (keep.size !== n) {
    for (let c = 0; c < plan.roomId.length; c++) {
      const r = plan.roomId[c];
      if (r < 0) continue;
      const nr = keep.get(r);
      plan.roomId[c] = nr === undefined ? -1 : nr;
    }
  }
  plan.rooms = kept;
}

export function collectRoomCells(cellType: Uint8Array, roomId: Int16Array, rooms: Room[], size: number): number[][] {
  const out: number[][] = rooms.map(() => []);
  for (let c = 0; c < size * size; c++) {
    if (cellType[c] !== CELL_FLOOR) continue;
    const r = roomId[c];
    if (r >= 0 && r < out.length) out[r].push(c);
  }
  return out;
}

/** Breadth-first flood over FLOOR cells. */
export function floodFloor(
  cellType: Uint8Array,
  roomId: Int16Array,
  size: number,
  starts: number[],
  passable?: (cell: number) => boolean,
): { visited: Uint8Array; count: number; reached: number[] } {
  const visited = new Uint8Array(size * size);
  const queue: number[] = [];
  for (const s of starts) {
    if (s < 0 || s >= size * size) continue;
    if (cellType[s] !== CELL_FLOOR) continue;
    if (passable && !passable(s)) continue;
    if (visited[s]) continue;
    visited[s] = 1;
    queue.push(s);
  }
  let head = 0;
  const reached: number[] = [];
  while (head < queue.length) {
    const c = queue[head++];
    reached.push(c);
    const x = c % size;
    const y = (c / size) | 0;
    if (x > 0) tryPush(c - 1);
    if (x + 1 < size) tryPush(c + 1);
    if (y > 0) tryPush(c - size);
    if (y + 1 < size) tryPush(c + size);
  }
  function tryPush(n: number) {
    if (visited[n]) return;
    if (cellType[n] !== CELL_FLOOR) return;
    if (passable && !passable(n)) return;
    visited[n] = 1;
    queue.push(n);
  }
  return { visited, count: queue.length, reached };
}

export function countFloor(cellType: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < cellType.length; i++) if (cellType[i] === CELL_FLOOR) n++;
  return n;
}

export function isBoundaryCell(cell: number, size: number): boolean {
  const x = cell % size;
  const y = (cell / size) | 0;
  return x === 0 || y === 0 || x === size - 1 || y === size - 1;
}

export interface WallPairInfo {
  a: number;
  b: number;
  cells: Array<{ cell: number; orient: 'v' | 'h' }>;
}

/**
 * Find WALL cells that separate exactly two rooms. For a 'v' wall cell, rooms sit to its left and
 * right (wall line runs vertically). For an 'h' wall cell, rooms sit above and below.
 */
export function collectWallPairs(
  cellType: Uint8Array,
  roomId: Int16Array,
  size: number,
): { pairs: Map<number, WallPairInfo>; cellPairKeys: Map<number, number[]> } {
  const pairs = new Map<number, WallPairInfo>();
  const cellPairKeys = new Map<number, number[]>();
  const add = (cell: number, r1: number, r2: number, orient: 'v' | 'h') => {
    const a = Math.min(r1, r2);
    const b = Math.max(r1, r2);
    const key = a * 4096 + b;
    let info = pairs.get(key);
    if (!info) {
      info = { a, b, cells: [] };
      pairs.set(key, info);
    }
    info.cells.push({ cell, orient });
    let list = cellPairKeys.get(cell);
    if (!list) {
      list = [];
      cellPairKeys.set(cell, list);
    }
    if (!list.includes(key)) list.push(key);
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = y * size + x;
      if (cellType[c] !== CELL_WALL) continue;
      if (x > 0 && x + 1 < size) {
        const cl = c - 1;
        const cr = c + 1;
        if (cellType[cl] === CELL_FLOOR && cellType[cr] === CELL_FLOOR) {
          const rl = roomId[cl];
          const rr = roomId[cr];
          if (rl >= 0 && rr >= 0 && rl !== rr) add(c, rl, rr, 'v');
        }
      }
      if (y > 0 && y + 1 < size) {
        const cu = c - size;
        const cd = c + size;
        if (cellType[cu] === CELL_FLOOR && cellType[cd] === CELL_FLOOR) {
          const ru = roomId[cu];
          const rd = roomId[cd];
          if (ru >= 0 && rd >= 0 && ru !== rd) add(c, ru, rd, 'h');
        }
      }
    }
  }
  return { pairs, cellPairKeys };
}

export interface WallRun {
  orient: 'v' | 'h';
  cells: number[]; // in order along the run
}

/** Contiguous runs of exclusive wall cells (cells that separate only this pair of rooms). */
export function exclusiveRuns(info: WallPairInfo, cellPairKeys: Map<number, number[]>, size: number): WallRun[] {
  const out: WallRun[] = [];
  for (const orient of ['v', 'h'] as const) {
    const cells = info.cells
      .filter((c) => c.orient === orient && (cellPairKeys.get(c.cell)?.length ?? 0) === 1)
      .map((c) => c.cell);
    if (!cells.length) continue;
    const along = (c: number) => (orient === 'v' ? (c / size) | 0 : c % size);
    const across = (c: number) => (orient === 'v' ? c % size : (c / size) | 0);
    cells.sort((p, q) => across(p) - across(q) || along(p) - along(q));
    let run: number[] = [];
    for (const c of cells) {
      const prev = run[run.length - 1];
      if (prev !== undefined && across(prev) === across(c) && along(c) === along(prev) + 1) {
        run.push(c);
      } else {
        if (run.length) out.push({ orient, cells: run });
        run = [c];
      }
    }
    if (run.length) out.push({ orient, cells: run });
  }
  return out;
}

/** Carve a door gap of `width` cells in one exclusive run. Gap cells are assigned to room `owner`. */
export function carveDoorGap(
  cellType: Uint8Array,
  roomId: Int16Array,
  run: WallRun,
  width: number,
  owner: number,
  rng: { next(): number; int(lo: number, hi: number): number },
  avoidMidpoint = true,
): number[] | null {
  if (run.cells.length < width) return null;
  const maxStart = run.cells.length - width;
  const mid = (run.cells.length - 1) / 2;
  const starts: number[] = [];
  for (let s = 0; s <= maxStart; s++) starts.push(s);
  let chosen: number;
  if (avoidMidpoint && starts.length > 1) {
    const offset = starts.filter((s) => Math.abs(s + (width - 1) / 2 - mid) >= Math.min(2.5, mid));
    const pool = offset.length ? offset : starts;
    chosen = pool[rng.int(0, pool.length - 1)];
  } else {
    chosen = starts[rng.int(0, starts.length - 1)];
  }
  const cut: number[] = [];
  for (let k = 0; k < width; k++) {
    const cell = run.cells[chosen + k];
    cellType[cell] = CELL_FLOOR;
    roomId[cell] = owner;
    cut.push(cell);
  }
  return cut;
}

/** Find the straight gap cells of a small passage (the cells sitting in the wall line). */
export function passageGapCells(
  passage: Passage,
  cellType: Uint8Array,
  roomId: Int16Array,
  size: number,
): number[] {
  const gap: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < passage.cells.length; i += 2) {
    const ca = passage.cells[i];
    const cb = passage.cells[i + 1];
    const ax = ca % size;
    const ay = (ca / size) | 0;
    const bx = cb % size;
    const by = (cb / size) | 0;
    const dx = bx - ax;
    const dy = by - ay;
    // A wall-line cell has a WALL/COLUMN (or out of bounds) perpendicular neighbour.
    const pick = (c: number, x: number, y: number): boolean => {
      const px = x + dy;
      const py = y + dx;
      if (px < 0 || py < 0 || px >= size || py >= size) return true;
      const t = cellType[py * size + px];
      return t !== CELL_FLOOR;
    };
    const aIsGap = pick(ca, ax, ay);
    const bIsGap = pick(cb, bx, by);
    let cell: number;
    if (aIsGap && !bIsGap) cell = ca;
    else if (bIsGap && !aIsGap) cell = cb;
    else cell = roomId[ca] === passage.a ? ca : cb;
    if (!seen.has(cell)) {
      seen.add(cell);
      gap.push(cell);
    }
  }
  return gap;
}
