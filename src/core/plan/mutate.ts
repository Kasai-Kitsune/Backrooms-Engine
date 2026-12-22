// Bad-copy mutations applied to a copy of a clean template.
// mirror / materialSwap / deleteElement / mergeRooms / scaleDrift.
import {
  CELL_COLUMN,
  CELL_FLOOR,
  CELL_WALL,
  type KitDef,
  type SuperChunkPlan,
  type TemplateMutation,
} from '../types';
import { collectWallPairs, type WallPairInfo } from './grid';

/** Renumber rooms so ids are contiguous again (after a room is removed). */
export function renumberRooms(plan: { roomId: Int16Array; rooms: SuperChunkPlan['rooms'] }): void {
  const map = new Map<number, number>();
  plan.rooms.forEach((room, i) => map.set(room.id, i));
  for (let c = 0; c < plan.roomId.length; c++) {
    const r = plan.roomId[c];
    if (r < 0) continue;
    const nr = map.get(r);
    plan.roomId[c] = nr === undefined ? -1 : nr;
  }
  plan.rooms.forEach((room, i) => {
    room.id = i;
  });
}

function mirror(plan: SuperChunkPlan, rng: { chance(p: number): boolean }): string {
  const N = plan.size;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const flipX = rng.chance(0.5);
  if (flipX) {
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N / 2; x++) {
        const a = y * N + x;
        const b = y * N + (N - 1 - x);
        const tc = ct[a];
        ct[a] = ct[b];
        ct[b] = tc;
        const tr = rid[a];
        rid[a] = rid[b];
        rid[b] = tr;
      }
    }
    for (const room of plan.rooms) {
      const nx0 = N - 1 - room.x1;
      const nx1 = N - 1 - room.x0;
      room.x0 = nx0;
      room.x1 = nx1;
    }
  } else {
    for (let y = 0; y < N / 2; y++) {
      for (let x = 0; x < N; x++) {
        const a = y * N + x;
        const b = (N - 1 - y) * N + x;
        const tc = ct[a];
        ct[a] = ct[b];
        ct[b] = tc;
        const tr = rid[a];
        rid[a] = rid[b];
        rid[b] = tr;
      }
    }
    for (const room of plan.rooms) {
      const ny0 = N - 1 - room.y1;
      const ny1 = N - 1 - room.y0;
      room.y0 = ny0;
      room.y1 = ny1;
    }
  }
  return flipX ? 'mirror:horizontal' : 'mirror:vertical';
}

function materialSwap(plan: SuperChunkPlan, rng: { int(lo: number, hi: number): number; next(): number }, _kit: KitDef): string | null {
  const cands = plan.rooms.filter((r) => r.materialOverride === undefined && !r.siteId);
  if (!cands.length) return null;
  const room = cands[rng.int(0, cands.length - 1)];
  const base = plan.materialFamily.lower;
  const options = [0, 1, 2, 3, 4].filter((i) => i !== base && i !== room.materialOverride);
  room.materialOverride = options[rng.int(0, options.length - 1)];
  return `materialSwap:room${room.id}->family${room.materialOverride}`;
}

function deleteElement(plan: SuperChunkPlan, rng: { int(lo: number, hi: number): number }): string | null {
  const N = plan.size;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const withColumns: Array<{ roomId: number; cells: number[] }> = [];
  for (const room of plan.rooms) {
    const cells: number[] = [];
    for (let c = 0; c < N * N; c++) {
      if (ct[c] === CELL_COLUMN && rid[c] === room.id) cells.push(c);
    }
    if (cells.length) withColumns.push({ roomId: room.id, cells });
  }
  if (!withColumns.length) return null;
  const pick = withColumns[rng.int(0, withColumns.length - 1)];
  for (const c of pick.cells) ct[c] = CELL_FLOOR;
  return `deleteElement:columns:room${pick.roomId}:(${pick.cells.length})`;
}

function mergeRooms(plan: SuperChunkPlan, rng: { shuffle<T>(a: T[]): T[]; next(): number }): string | null {
  const N = plan.size;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const { pairs, cellPairKeys } = collectWallPairs(ct, rid, N);
  const cands = [...pairs.values()].filter((w) => {
    const A = plan.rooms[w.a];
    const B = plan.rooms[w.b];
    if (!A || !B) return false;
    if (A.siteId || B.siteId) return false;
    if (A.fn === 'stairwell' || B.fn === 'stairwell') return false;
    return true;
  });
  if (!cands.length) return null;
  rng.shuffle(cands);
  cands.sort((a, b) => b.cells.length - a.cells.length);
  for (const w of cands) {
    const A = plan.rooms[w.a];
    const B = plan.rooms[w.b];
    const keepId = A.area >= B.area ? w.a : w.b;
    const dropId = keepId === w.a ? w.b : w.a;
    const keep = plan.rooms[keepId];
    const drop = plan.rooms[dropId];
    const carve = w.cells.filter((c) => (cellPairKeys.get(c.cell)?.length ?? 0) === 1).map((c) => c.cell);
    if (!carve.length) continue;
    for (const c of carve) {
      ct[c] = CELL_FLOOR;
      rid[c] = keepId;
    }
    for (let c = 0; c < N * N; c++) {
      if (rid[c] === dropId) rid[c] = keepId;
    }
    keep.x0 = Math.min(keep.x0, drop.x0);
    keep.y0 = Math.min(keep.y0, drop.y0);
    keep.x1 = Math.max(keep.x1, drop.x1);
    keep.y1 = Math.max(keep.y1, drop.y1);
    keep.width = keep.x1 - keep.x0 + 1;
    keep.height = keep.y1 - keep.y0 + 1;
    keep.tags = [...(keep.tags ?? []), 'bad_copy_merged'];
    plan.rooms = plan.rooms.filter((r) => r.id !== dropId);
    renumberRooms(plan);
    return `mergeRooms:${keepId}+${dropId}(carved ${carve.length})`;
  }
  return null;
}

interface WallRunInfo {
  orient: 'v' | 'h';
  fixed: number; // x for 'v', y for 'h'
  start: number; // along-axis start
  end: number;
  A: number; // left / above
  B: number; // right / below
}

function tryShiftWall(
  plan: SuperChunkPlan,
  rng: { next(): number; sign(): number; shuffle<T>(a: T[]): T[] },
): string | null {
  const N = plan.size;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const at = (x: number, y: number): number => y * N + x;
  const isSepV = (x: number, y: number): { A: number; B: number } | null => {
    if (x < 1 || x >= N - 1 || y < 0 || y >= N) return null;
    const c = at(x, y);
    if (ct[c] !== CELL_WALL) return null;
    const cl = c - 1;
    const cr = c + 1;
    if (ct[cl] !== CELL_FLOOR || ct[cr] !== CELL_FLOOR) return null;
    const A = rid[cl];
    const B = rid[cr];
    if (A < 0 || B < 0 || A === B) return null;
    return { A, B };
  };
  const isSepH = (x: number, y: number): { A: number; B: number } | null => {
    if (y < 1 || y >= N - 1 || x < 0 || x >= N) return null;
    const c = at(x, y);
    if (ct[c] !== CELL_WALL) return null;
    const cu = c - N;
    const cd = c + N;
    if (ct[cu] !== CELL_FLOOR || ct[cd] !== CELL_FLOOR) return null;
    const A = rid[cu];
    const B = rid[cd];
    if (A < 0 || B < 0 || A === B) return null;
    return { A, B };
  };

  const runs: WallRunInfo[] = [];
  // vertical wall lines
  for (let x = 1; x < N - 1; x++) {
    let y = 0;
    while (y < N) {
      const s = isSepV(x, y);
      if (!s) {
        y++;
        continue;
      }
      const start = y;
      let end = y;
      while (end + 1 < N) {
        const n = isSepV(x, end + 1);
        if (!n || n.A !== s.A || n.B !== s.B) break;
        end++;
      }
      if (end - start + 1 >= 4) runs.push({ orient: 'v', fixed: x, start, end, A: s.A, B: s.B });
      y = end + 1;
    }
  }
  // horizontal wall lines
  for (let y = 1; y < N - 1; y++) {
    let x = 0;
    while (x < N) {
      const s = isSepH(x, y);
      if (!s) {
        x++;
        continue;
      }
      const start = x;
      let end = x;
      while (end + 1 < N) {
        const n = isSepH(end + 1, y);
        if (!n || n.A !== s.A || n.B !== s.B) break;
        end++;
      }
      if (end - start + 1 >= 4) runs.push({ orient: 'h', fixed: y, start, end, A: s.A, B: s.B });
      x = end + 1;
    }
  }
  if (!runs.length) return null;
  rng.shuffle(runs);
  runs.sort((a, b) => b.end - b.start - (a.end - a.start));
  const delta = 2;

  for (const run of runs) {
    const A = plan.rooms[run.A];
    const B = plan.rooms[run.B];
    if (!A || !B || A.siteId || B.siteId) continue;
    if (A.fn === 'stairwell' || B.fn === 'stairwell') continue;
    const dirs = rng.next() < 0.5 ? [1, -1] : [-1, 1];
    for (const dir of dirs) {
      if (run.orient === 'v') {
        const x = run.fixed;
        if (dir === 1) {
          // A (left) grows right, B (right) shrinks
          if (B.x1 - (x + delta) < 8) continue;
          let ok = true;
          for (let y = run.start; y <= run.end && ok; y++) {
            for (let d = 1; d <= delta; d++) {
              const c = at(x + d, y);
              if (ct[c] !== CELL_FLOOR || rid[c] !== run.B) {
                ok = false;
                break;
              }
            }
          }
          if (ok) {
            for (let d = 0; d <= delta; d++) {
              for (const yy of [run.start - 1, run.end + 1]) {
                if (yy < 0 || yy >= N) continue;
                const c = at(x + d, yy);
                if (ct[c] === CELL_FLOOR) {
                  ok = false;
                  break;
                }
              }
              if (!ok) break;
            }
          }
          if (!ok) continue;
          for (let y = run.start; y <= run.end; y++) {
            for (let d = 0; d < delta; d++) {
              const c = at(x + d, y);
              ct[c] = CELL_FLOOR;
              rid[c] = run.A;
            }
            const c = at(x + delta, y);
            ct[c] = CELL_WALL;
            rid[c] = -1;
          }
          A.x1 = Math.max(A.x1, x + delta - 1);
          B.x0 = x + delta + 1;
          A.width = A.x1 - A.x0 + 1;
          B.width = B.x1 - B.x0 + 1;
          return `scaleDrift:wall@${x}+${run.start}-${run.end}:+${delta}`;
        } else {
          // B (right) grows left, A (left) shrinks
          if (x - delta - A.x0 < 8) continue;
          let ok = true;
          for (let y = run.start; y <= run.end && ok; y++) {
            for (let d = 1; d <= delta; d++) {
              const c = at(x - d, y);
              if (ct[c] !== CELL_FLOOR || rid[c] !== run.A) {
                ok = false;
                break;
              }
            }
          }
          if (ok) {
            for (let d = 0; d <= delta; d++) {
              for (const yy of [run.start - 1, run.end + 1]) {
                if (yy < 0 || yy >= N) continue;
                const c = at(x - d, yy);
                if (ct[c] === CELL_FLOOR) {
                  ok = false;
                  break;
                }
              }
              if (!ok) break;
            }
          }
          if (!ok) continue;
          for (let y = run.start; y <= run.end; y++) {
            for (let d = 0; d < delta; d++) {
              const c = at(x - d, y);
              ct[c] = CELL_FLOOR;
              rid[c] = run.B;
            }
            const c = at(x - delta, y);
            ct[c] = CELL_WALL;
            rid[c] = -1;
          }
          B.x0 = Math.min(B.x0, x - delta + 1);
          A.x1 = x - delta - 1;
          A.width = A.x1 - A.x0 + 1;
          B.width = B.x1 - B.x0 + 1;
          return `scaleDrift:wall@${x}+${run.start}-${run.end}:-${delta}`;
        }
      } else {
        const y = run.fixed;
        if (dir === 1) {
          // A (above) grows down, B (below) shrinks
          if (B.y1 - (y + delta) < 8) continue;
          let ok = true;
          for (let x = run.start; x <= run.end && ok; x++) {
            for (let d = 1; d <= delta; d++) {
              const c = at(x, y + d);
              if (ct[c] !== CELL_FLOOR || rid[c] !== run.B) {
                ok = false;
                break;
              }
            }
          }
          if (ok) {
            for (let d = 0; d <= delta; d++) {
              for (const xx of [run.start - 1, run.end + 1]) {
                if (xx < 0 || xx >= N) continue;
                const c = at(xx, y + d);
                if (ct[c] === CELL_FLOOR) {
                  ok = false;
                  break;
                }
              }
              if (!ok) break;
            }
          }
          if (!ok) continue;
          for (let x = run.start; x <= run.end; x++) {
            for (let d = 0; d < delta; d++) {
              const c = at(x, y + d);
              ct[c] = CELL_FLOOR;
              rid[c] = run.A;
            }
            const c = at(x, y + delta);
            ct[c] = CELL_WALL;
            rid[c] = -1;
          }
          A.y1 = Math.max(A.y1, y + delta - 1);
          B.y0 = y + delta + 1;
          A.height = A.y1 - A.y0 + 1;
          B.height = B.y1 - B.y0 + 1;
          return `scaleDrift:hwall@${y}+${run.start}-${run.end}:+${delta}`;
        } else {
          if (y - delta - A.y0 < 8) continue;
          let ok = true;
          for (let x = run.start; x <= run.end && ok; x++) {
            for (let d = 1; d <= delta; d++) {
              const c = at(x, y - d);
              if (ct[c] !== CELL_FLOOR || rid[c] !== run.A) {
                ok = false;
                break;
              }
            }
          }
          if (ok) {
            for (let d = 0; d <= delta; d++) {
              for (const xx of [run.start - 1, run.end + 1]) {
                if (xx < 0 || xx >= N) continue;
                const c = at(xx, y - d);
                if (ct[c] === CELL_FLOOR) {
                  ok = false;
                  break;
                }
              }
              if (!ok) break;
            }
          }
          if (!ok) continue;
          for (let x = run.start; x <= run.end; x++) {
            for (let d = 0; d < delta; d++) {
              const c = at(x, y - d);
              ct[c] = CELL_FLOOR;
              rid[c] = run.B;
            }
            const c = at(x, y - delta);
            ct[c] = CELL_WALL;
            rid[c] = -1;
          }
          B.y0 = Math.min(B.y0, y - delta + 1);
          A.y1 = y - delta - 1;
          A.height = A.y1 - A.y0 + 1;
          B.height = B.y1 - B.y0 + 1;
          return `scaleDrift:hwall@${y}+${run.start}-${run.end}:-${delta}`;
        }
      }
    }
  }
  return null;
}

/** Apply one bad-copy mutation. Returns a detail string, or null when it did not apply. */
export function applyCopyMutation(
  plan: SuperChunkPlan,
  mutation: TemplateMutation,
  rng: { next(): number; int(lo: number, hi: number): number; chance(p: number): boolean; sign(): number; shuffle<T>(a: T[]): T[] },
  kit: KitDef,
): string | null {
  switch (mutation) {
    case 'mirror':
      return mirror(plan, rng);
    case 'materialSwap':
      return materialSwap(plan, rng, kit);
    case 'deleteElement':
      return deleteElement(plan, rng);
    case 'mergeRooms':
      return mergeRooms(plan, rng);
    case 'scaleDrift':
      return tryShiftWall(plan, rng);
    default:
      return null;
  }
}

export type { WallPairInfo };
