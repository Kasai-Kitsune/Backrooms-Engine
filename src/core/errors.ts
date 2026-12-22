// Error layer: typed errors placed last, within a per-area budget that rises with distance from
// entry points. Every placed error is tagged and logged. None is explained in-world.
import { config, errorsData, kitById, KIT_IDS, propsData } from './data';
import type { DressingSession } from './dressing';
import { distToEntries } from './fields';
import { clamp, floorDiv, idx } from './geometry';
import { Rng, hashParts, stochasticRound } from './rng';
import {
  carveDoorGap,
  collectRoomCells,
  collectWallPairs,
  countFloor,
  exclusiveRuns,
  extractPassages,
  floodFloor,
  passageGapCells,
} from './plan/grid';
import { renumberRooms } from './plan/mutate';
import { pocketIdOf } from './pockets';
import {
  CELL_COLUMN,
  CELL_FLOOR,
  CELL_WALL,
  type ActorSlotRecord,
  type EntryPoint,
  type ErrorBudget,
  type ErrorRecord,
  type ErrorType,
  type ErrorVariantDef,
  type KitDef,
  type KitId,
  type Passage,
  type Pocket,
  type PocketLink,
  type PocketSpec,
  type Prop,
  type Room,
  type Severity,
  type SuperChunkPlan,
  type WearMark,
} from './types';

export interface ErrorContext {
  worldSeed: number;
  sx: number;
  sy: number;
  attempt: number;
  plan: SuperChunkPlan;
  kit: KitDef;
  kitMix: KitDef | null;
  session: DressingSession;
  links: PocketLink[];
  rng: Rng;
  actorsRng: Rng;
  entries: readonly EntryPoint[];
  budget: ErrorBudget;
  majorChunks: Set<string>;
  errors: ErrorRecord[];
  errorSeq: number;
  pocketSeq: number;
  actorSlots: ActorSlotRecord[];
  pendingId: string;
  createPocket: (spec: PocketSpec) => Pocket | null;
}

export interface ErrorOutcome {
  lx: number;
  ly: number;
  roomId?: number;
  params?: Record<string, unknown>;
  description?: string;
}

type VariantApply = (ctx: ErrorContext) => ErrorOutcome | null;

const N = 128;

/* ------------------------------------------------------------------ */
/* Budget                                                              */
/* ------------------------------------------------------------------ */

export function roomCentroid(session: { N: number; roomCells: number[][] }, roomId: number): { lx: number; ly: number; cell: number } | null {
  const cells = session.roomCells[roomId];
  if (!cells || !cells.length) return null;
  const size = session.N;
  let sx = 0;
  let sy = 0;
  for (const c of cells) {
    sx += c % size;
    sy += (c / size) | 0;
  }
  const tx = sx / cells.length;
  const ty = sy / cells.length;
  let best = cells[0];
  let bd = Infinity;
  for (const c of cells) {
    const d = (c % size - tx) ** 2 + (((c / size) | 0) - ty) ** 2;
    if (d < bd) {
      bd = d;
      best = c;
    }
  }
  return { lx: best % size, ly: (best / size) | 0, cell: best };
}

export function computeErrorBudget(
  plan: SuperChunkPlan,
  kit: KitDef,
  entries: readonly EntryPoint[],
  roomCells: number[][],
  rateScale = 1,
): ErrorBudget {
  const cx = plan.sx * 128 + 64;
  const cy = plan.sy * 128 + 64;
  const mul = plan.fields.errorMul;
  const far = distToEntries(entries, cx, cy) > config.errors.farDistance ? kit.errors.farMultiplier : 1;
  let eligibleMinor = 0;
  let eligibleMajor = 0;
  for (const room of plan.rooms) {
    const c = roomCentroid({ N: plan.size, roomCells }, room.id);
    if (!c) continue;
    const dist = distToEntries(entries, plan.sx * 128 + c.lx + 0.5, plan.sy * 128 + c.ly + 0.5);
    if (dist >= config.errors.noErrorRadius) eligibleMinor++;
    if (dist >= config.errors.noMajorRadius) eligibleMajor++;
  }
  const rng = new Rng(hashParts(plan.seed, 'budget'));
  const scale = Math.max(0, rateScale);
  const minorAllowed = stochasticRound(rng, eligibleMinor * kit.errors.ratePerRoom * mul * far * scale);
  const majorAllowed = stochasticRound(rng, eligibleMajor * config.errors.majorRatePerRoom * mul * scale);
  return {
    minorAllowed,
    majorAllowed,
    minorPlaced: 0,
    majorPlaced: 0,
    eligibleMinorRooms: eligibleMinor,
    eligibleMajorRooms: eligibleMajor,
    fieldMultiplier: mul,
    farFactor: far,
  };
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

function syncGrid(ctx: ErrorContext): void {
  const plan = ctx.plan;
  plan.passages = extractPassages(plan.cellType, plan.roomId, plan.size, 'p');
  ctx.session.rooms = plan.rooms;
  ctx.session.roomCells = collectRoomCells(plan.cellType, plan.roomId, plan.rooms, plan.size);
}

function canPlace(ctx: ErrorContext, lx: number, ly: number, severity: Severity): boolean {
  const gx = ctx.sx * 128 + lx;
  const gy = ctx.sy * 128 + ly;
  const dist = distToEntries(ctx.entries, gx + 0.5, gy + 0.5);
  const radius = severity === 'major' ? config.errors.noMajorRadius : config.errors.noErrorRadius;
  if (dist < radius) return false;
  if (severity === 'major') {
    const ck = `${floorDiv(gx, 32)},${floorDiv(gy, 32)}`;
    if (ctx.majorChunks.has(ck)) return false;
  }
  return true;
}

function sealedRoomsOf(ctx: Pick<ErrorContext, 'errors'>): Set<number> {
  const out = new Set<number>();
  for (const e of ctx.errors) {
    if (e.variant === 'omit_sealed_room' && typeof e.params.sealedRoomId === 'number') out.add(e.params.sealedRoomId);
  }
  return out;
}

function roomIsSealed(room: Room | undefined, sealed: Set<number>): boolean {
  if (!room) return true;
  return sealed.has(room.id) || !!room.tags?.includes('sealed');
}

interface CellSnap {
  c: number;
  ct: number;
  rid: number;
}

function snapshotCells(ctx: ErrorContext, cells: number[]): CellSnap[] {
  return cells.map((c) => ({ c, ct: ctx.plan.cellType[c], rid: ctx.plan.roomId[c] }));
}

function restoreCells(ctx: ErrorContext, snap: CellSnap[]): void {
  for (const s of snap) {
    ctx.plan.cellType[s.c] = s.ct as 0 | 1 | 2;
    ctx.plan.roomId[s.c] = s.rid;
  }
  syncGrid(ctx);
}

function connectivityOk(ctx: ErrorContext, excludeRooms: Set<number>): boolean {
  const ct = ctx.plan.cellType;
  const rid = ctx.plan.roomId;
  let start = -1;
  let allowed = 0;
  for (let c = 0; c < N * N; c++) {
    if (ct[c] !== CELL_FLOOR) continue;
    if (excludeRooms.has(rid[c])) continue;
    allowed++;
    if (start < 0) start = c;
  }
  if (start < 0) return true;
  const flood = floodFloor(ct, rid, N, [start], (c) => !excludeRooms.has(rid[c]));
  return flood.count === allowed;
}

function shuffledRooms(ctx: ErrorContext, filter?: (r: Room) => boolean): Room[] {
  const rooms = ctx.plan.rooms.filter((r) => !filter || filter(r));
  return ctx.rng.shuffle(rooms);
}

function uniqueCells(cells: number[]): number[] {
  return [...new Set(cells)];
}

function cellXY(cell: number): { x: number; y: number } {
  return { x: cell % N, y: (cell / N) | 0 };
}

function wrapWearId(ctx: ErrorContext, mark: WearMark): WearMark {
  if (!mark.errorId) mark.errorId = ctx.pendingId;
  return mark;
}

function findArriveCell(ctx: ErrorContext, roomId: number, trigger: number[], minDist: number): number {
  const ct = ctx.plan.cellType;
  const rid = ctx.plan.roomId;
  const trig = new Set(trigger);
  const dist = new Map<number, number>();
  const queue: number[] = [];
  for (const t of trigger) {
    dist.set(t, 0);
    queue.push(t);
  }
  let head = 0;
  let fallback = -1;
  while (head < queue.length) {
    const c = queue[head++];
    const d = dist.get(c)!;
    if (d >= minDist && rid[c] === roomId && !trig.has(c) && !ctx.session.occ[c]) {
      if (!ctx.session.blocked[c]) return c;
      if (fallback < 0) fallback = c;
    }
    if (d >= minDist + 2) continue;
    const x = c % N;
    const y = (c / N) | 0;
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const px = x + dx;
      const py = y + dy;
      if (px < 1 || py < 1 || px > N - 2 || py > N - 2) continue;
      const n = idx(px, py, N);
      if (dist.has(n)) continue;
      if (ct[n] !== CELL_FLOOR) continue;
      if (rid[n] !== roomId) continue;
      dist.set(n, d + 1);
      queue.push(n);
    }
  }
  return fallback;
}

/* ------------------------------------------------------------------ */
/* Variant implementations                                             */
/* ------------------------------------------------------------------ */

const rescale_door: VariantApply = (ctx) => {
  const plan = ctx.plan;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const passages = ctx.rng.shuffle(
    plan.passages.filter((p) => p.kind === 'door' && !plan.passageOverrides.some((o) => o.id === p.id && !o.widenedCells)),
  );
  for (const p of passages) {
    const gap = passageGapCells(p, ct, rid, N);
    if (!gap.length) continue;
    const anchor = gap[0];
    const { x: ax, y: ay } = cellXY(anchor);
    if (!canPlace(ctx, ax, ay, 'minor')) continue;
    const ca = p.cells[0];
    const cb = p.cells[1];
    const dx = (cb % N) - (ca % N);
    const dy = ((cb / N) | 0) - ((ca / N) | 0);
    const widened: number[] = [];
    const gapSet = new Set(gap);
    for (const g of [...gap]) {
      const gx = g % N;
      const gy = (g / N) | 0;
      for (const s of [1, -1]) {
        const px = gx - dy * s;
        const py = gy + dx * s;
        if (px < 1 || py < 1 || px > N - 2 || py > N - 2) continue;
        const c = idx(px, py, N);
        if (ct[c] !== CELL_WALL || gapSet.has(c)) continue;
        const lx = px - dx;
        const ly = py - dy;
        const rx = px + dx;
        const ry = py + dy;
        if (lx < 0 || ly < 0 || lx >= N || ly >= N || rx < 0 || ry < 0 || rx >= N || ry >= N) continue;
        const l = idx(lx, ly, N);
        const r = idx(rx, ry, N);
        if (ct[l] !== CELL_FLOOR || ct[r] !== CELL_FLOOR) continue;
        const rl = rid[l];
        const rr = rid[r];
        if ((rl === p.a && rr === p.b) || (rl === p.b && rr === p.a)) {
          ct[c] = CELL_FLOOR;
          rid[c] = rl;
          widened.push(c);
          gapSet.add(c);
        }
      }
    }
    plan.passageOverrides.push({
      id: p.id,
      cells: gap,
      doorHeight: 3.0,
      widenedCells: widened,
      errorId: ctx.pendingId,
    });
    syncGrid(ctx);
    return {
      lx: ax,
      ly: ay,
      roomId: p.a,
      params: { passageId: p.id, doorHeight: 3.0, widenedCells: widened.length },
      description: widened.length ? 'A doorway widened past 3 m.' : 'A doorway built 3 m tall under a lower ceiling.',
    };
  }
  return null;
};

function ceilingVariant(high: boolean): VariantApply {
  return (ctx) => {
    const rooms = shuffledRooms(
      ctx,
      (r) => !r.siteId && r.ceilingOverride === undefined && r.area >= (high ? 180 : 250),
    );
    for (const room of rooms) {
      if (!high && room.fn === 'pool_hall') continue;
      const c = roomCentroid(ctx.session, room.id);
      if (!c) continue;
      if (!canPlace(ctx, c.lx, c.ly, 'major')) continue;
      const base = room.ceiling;
      if (!high && base < 2.3) continue;
      room.ceilingOverride = high ? Math.round(Math.max(base * 2.15, 5.6) * 10) / 10 : 1.9;
      return {
        lx: c.lx,
        ly: c.ly,
        roomId: room.id,
        params: { ceiling: room.ceilingOverride, base },
      };
    }
    return null;
  };
}

const clone_stain: VariantApply = (ctx) => {
  const rooms = ctx.plan.rooms.filter((r) => (ctx.session.roomCells[r.id]?.length ?? 0) > 0);
  if (rooms.length < 2) return null;
  const anchorRoom = ctx.rng.pick(rooms);
  const ac = roomCentroid(ctx.session, anchorRoom.id);
  if (!ac) return null;
  const ox = ctx.rng.int(-3, 3);
  const oy = ctx.rng.int(-3, 3);
  if (!canPlace(ctx, clamp(ac.lx + ox, 0, N - 1), clamp(ac.ly + oy, 0, N - 1), 'minor')) return null;
  const kind: WearMark['kind'] = ctx.rng.chance(0.5) ? 'damp_patch' : 'floor_stain';
  const intensity = ctx.rng.float(0.45, 0.8);
  let placed = 0;
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c) continue;
    const cells = ctx.session.roomCells[room.id];
    const tx = clamp(c.lx + ox, 0, N - 1);
    const ty = clamp(c.ly + oy, 0, N - 1);
    let best = cells[0];
    let bd = Infinity;
    for (const cell of cells) {
      const d = Math.abs((cell % N) - tx) + Math.abs(((cell / N) | 0) - ty);
      if (d < bd) {
        bd = d;
        best = cell;
      }
    }
    wrapWearId(ctx, ctx.session.addWear(kind, best, intensity, 'clone', ctx.pendingId, ox, oy));
    placed++;
  }
  if (!placed) return null;
  return { lx: ac.lx, ly: ac.ly, roomId: anchorRoom.id, params: { rooms: placed, mark: kind, ox, oy, intensity } };
};

const clone_props: VariantApply = (ctx) => {
  const session = ctx.session;
  const plan = ctx.plan;
  const roomsWithProps = ctx.rng.shuffle(
    plan.rooms.filter((r) => session.props.some((p) => p.roomId === r.id && p.place === 'floor' && p.tag === 'normal')),
  );
  for (const A of roomsWithProps) {
    if (A.siteId) continue;
    const propsA = session.props.filter((p) => p.roomId === A.id && p.place === 'floor' && p.tag === 'normal');
    if (!propsA.length) continue;
    const targets = ctx.rng.shuffle(
      plan.rooms.filter(
        (B) =>
          B.id !== A.id &&
          B.fn === A.fn &&
          !B.siteId &&
          Math.abs(B.width - A.width) <= 3 &&
          Math.abs(B.height - A.height) <= 3 &&
          !session.props.some((p) => p.roomId === B.id && p.place === 'floor'),
      ),
    );
    for (const B of targets) {
      const bc = roomCentroid(session, B.id);
      if (!bc) continue;
      // Must fit inside a single major-error chunk.
      const chunkKey = `${floorDiv(ctx.sx * 128 + bc.lx, 32)},${floorDiv(ctx.sy * 128 + bc.ly, 32)}`;
      if (ctx.majorChunks.has(chunkKey)) continue;
      if (!canPlace(ctx, bc.lx, bc.ly, 'major')) continue;
      const copiedCells: number[] = [];
      let copied = 0;
      for (const pA of propsA) {
        const nx = clamp(B.x0 + (pA.x - A.x0), B.x0, Math.max(B.x0, B.x1 - pA.w + 1));
        const ny = clamp(B.y0 + (pA.y - A.y0), B.y0, Math.max(B.y0, B.y1 - pA.h + 1));
        const nx2 = clamp(B.x0 + Math.round(((pA.x - A.x0) / Math.max(1, A.width)) * B.width), B.x0, Math.max(B.x0, B.x1 - pA.w + 1));
        const ny2 = clamp(B.y0 + Math.round(((pA.y - A.y0) / Math.max(1, A.height)) * B.height), B.y0, Math.max(B.y0, B.y1 - pA.h + 1));
        let placedProp: Prop | null = null;
        if (session.footprintValid(B.id, nx2, ny2, pA.w, pA.h, false)) {
          placedProp = session.addRawProp(pA.defId, B.id, nx2, ny2, pA.w, pA.h, {
            tag: 'clone',
            errorId: ctx.pendingId,
            rot: pA.rot,
            wall: pA.wall,
            meta: { clonedFrom: pA.id },
          });
        } else if (session.footprintValid(B.id, nx, ny, pA.w, pA.h, false)) {
          placedProp = session.addRawProp(pA.defId, B.id, nx, ny, pA.w, pA.h, {
            tag: 'clone',
            errorId: ctx.pendingId,
            rot: pA.rot,
            wall: pA.wall,
            meta: { clonedFrom: pA.id },
          });
        }
        if (placedProp) {
          copied++;
          copiedCells.push(idx(placedProp.x, placedProp.y, N));
        }
      }
      if (copied > 0) {
        return {
          lx: bc.lx,
          ly: bc.ly,
          roomId: B.id,
          params: { fromRoom: A.id, toRoom: B.id, copied, props: copiedCells.length },
        };
      }
    }
  }
  return null;
};

const mismatch_calendar: VariantApply = (ctx) => {
  const fns = ['office', 'break_room', 'meeting_room', 'stockroom', 'lobby', 'corridor', 'checkout', 'locker_room'];
  const rooms = shuffledRooms(ctx, (r) => fns.includes(r.fn) && !r.siteId && !r.tags?.includes('sealed'));
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'minor')) continue;
    const prop = ctx.session.placeProp('calendar_feb29_1990', room.id, {
      tag: 'error',
      errorId: ctx.pendingId,
      includeErrorOnly: true,
      attempts: 3,
      meta: { printedDate: 'February 1990', page: 29 },
    });
    if (prop) {
      return { lx: prop.x, ly: prop.y, roomId: room.id, params: { propId: prop.id, date: '1990-02-29', validDate: false } };
    }
  }
  return null;
};

const mismatch_label: VariantApply = (ctx) => {
  const rooms = shuffledRooms(ctx, (r) => !r.siteId && !r.tags?.includes('sealed'));
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'minor')) continue;
    const prop = ctx.session.placeProp('label_1973', room.id, {
      tag: 'error',
      errorId: ctx.pendingId,
      includeErrorOnly: true,
      attempts: 3,
      meta: { labelYear: 1973, fixtureYear: 1989 },
    });
    if (prop) {
      return { lx: prop.x, ly: prop.y, roomId: room.id, params: { propId: prop.id, labelYear: 1973, fixtureYear: 1989 } };
    }
  }
  return null;
};

const mismatch_anachronism: VariantApply = (ctx) => {
  const ids = Object.values(propsData.catalog)
    .filter((d) => d.year > 1990 && d.errorOnly && d.kind === 'floor')
    .map((d) => d.id);
  if (!ids.length) return null;
  const rooms = shuffledRooms(ctx, (r) => !r.siteId && !r.tags?.includes('sealed'));
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'major')) continue;
    const id = ctx.rng.pick(ids);
    const def = propsData.catalog[id];
    const prop = ctx.session.placeProp(id, room.id, {
      tag: 'anachronism',
      errorId: ctx.pendingId,
      includeErrorOnly: true,
      attempts: 4,
      meta: { year: def.year, timeSlip: true },
    });
    if (prop) {
      return { lx: prop.x, ly: prop.y, roomId: room.id, params: { propId: prop.id, objectYear: def.year, timeSlip: true } };
    }
  }
  return null;
};

const warp_corner_loop: VariantApply = (ctx) => {
  const ct = ctx.plan.cellType;
  const rid = ctx.plan.roomId;
  const session = ctx.session;
  const isFree = (c: number): boolean => {
    if (ct[c] !== CELL_FLOOR || rid[c] < 0) return false;
    if (session.occ[c] || session.blocked[c]) return false;
    return true;
  };
  const isCorner = (c: number): boolean => {
    const { x, y } = cellXY(c);
    if (x < 2 || y < 2 || x > N - 3 || y > N - 3) return false;
    const n = ct[idx(x, y - 1, N)] !== CELL_FLOOR;
    const s = ct[idx(x, y + 1, N)] !== CELL_FLOOR;
    const w = ct[idx(x - 1, y, N)] !== CELL_FLOOR;
    const e = ct[idx(x + 1, y, N)] !== CELL_FLOOR;
    return (n && w) || (n && e) || (s && w) || (s && e);
  };
  const cornerCells: number[] = [];
  const openCells: number[] = [];
  for (let c = 0; c < N * N; c++) {
    if (!isFree(c)) continue;
    if (isCorner(c)) cornerCells.push(c);
    else openCells.push(c);
  }
  if (!cornerCells.length || !openCells.length) return null;
  ctx.rng.shuffle(cornerCells);
  ctx.rng.shuffle(openCells);
  const neighbourFree = (c: number, avoid: Set<number>): number => {
    const { x, y } = cellXY(c);
    for (const [dx, dy] of ctx.rng.shuffle([
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as Array<[number, number]>)) {
      const px = x + dx;
      const py = y + dy;
      if (px < 1 || py < 1 || px > N - 2 || py > N - 2) continue;
      const n = idx(px, py, N);
      if (isFree(n) && !avoid.has(n) && rid[n] === rid[c]) return n;
    }
    return -1;
  };
  for (const t of cornerCells) {
    const { x: tx, y: ty } = cellXY(t);
    if (!canPlace(ctx, tx, ty, 'minor')) continue;
    const tAdj = neighbourFree(t, new Set([t]));
    if (tAdj < 0) continue;
    for (let tries = 0; tries < 40; tries++) {
      const j = openCells[ctx.rng.int(0, openCells.length - 1)];
      const { x: jx, y: jy } = cellXY(j);
      if (Math.abs(jx - tx) + Math.abs(jy - ty) < 14) continue;
      const jAdj = neighbourFree(j, new Set([j, tAdj]));
      if (jAdj < 0) continue;
      const linkId = `L:${ctx.sx},${ctx.sy},${ctx.attempt}:portal:${ctx.errorSeq}`;
      const link: PocketLink = {
        id: linkId,
        kind: 'corner_portal',
        a: { space: 'world', sx: ctx.sx, sy: ctx.sy, trigger: [t], arrive: [tAdj], roomId: rid[t] },
        b: { space: 'world', sx: ctx.sx, sy: ctx.sy, trigger: [j], arrive: [jAdj], roomId: rid[j] },
        taggedError: ctx.pendingId,
        errorId: ctx.pendingId,
        label: 'silent corner portal',
      };
      ctx.links.push(link);
      return {
        lx: tx,
        ly: ty,
        roomId: rid[t],
        params: { linkId, triggerA: [tx, ty], triggerB: [jx, jy] },
      };
    }
  }
  return null;
};

const warp_pocket_room: VariantApply = (ctx) => {
  const plan = ctx.plan;
  const rid = plan.roomId;
  const sealed = sealedRoomsOf(ctx);
  const takenTriggers = new Set<number>();
  for (const l of ctx.links) {
    if (l.taggedError && l.a.space === 'world' && l.a.sx === ctx.sx && l.a.sy === ctx.sy) for (const c of l.a.trigger) takenTriggers.add(c);
  }
  const passages = ctx.rng.shuffle(
    plan.passages.filter(
      (p) =>
        p.kind === 'door' &&
        !roomIsSealed(plan.rooms[p.a], sealed) &&
        !roomIsSealed(plan.rooms[p.b], sealed) &&
        plan.rooms[p.a]?.fn !== 'stairwell' &&
        plan.rooms[p.b]?.fn !== 'stairwell' &&
        !p.cells.some((c) => takenTriggers.has(c)),
    ),
  );
  for (const p of passages) {
    const trigger = uniqueCells(p.cells);
    const anchor = cellXY(trigger[0]);
    if (!canPlace(ctx, anchor.x, anchor.y, 'major')) continue;
    const arriveA = findArriveCell(ctx, p.a, trigger, 2) >= 0 ? findArriveCell(ctx, p.a, trigger, 2) : findArriveCell(ctx, p.b, trigger, 2);
    if (arriveA < 0) continue;
    const roomForArrive = rid[arriveA];
    const kitChoices = (Object.keys(errorsData.warpPocketKits) as KitId[]).filter(
      (k) => k !== ctx.kit.id && (errorsData.warpPocketKits[k] ?? 0) > 0 && KIT_IDS.includes(k),
    );
    const pocketKit: KitId = kitChoices.length
      ? ctx.rng.weighted(kitChoices, (k) => errorsData.warpPocketKits[k] ?? 0)!
      : ctx.kit.id === 'pool_rooms'
        ? 'false_outside'
        : 'pool_rooms';
    const size = config.pockets.warpHallSize;
    const seq = ctx.pocketSeq++;
    const baseSpec = {
      sx: ctx.sx,
      sy: ctx.sy,
      attempt: ctx.attempt,
      seq,
      kit: pocketKit,
      size,
      salt: `warp${ctx.errorSeq}`,
    };
    const spec: PocketSpec = { id: pocketIdOf(baseSpec), ...baseSpec };
    const pocket = ctx.createPocket(spec);
    if (!pocket) continue;
    const linkId = `L:${ctx.sx},${ctx.sy},${ctx.attempt}:warp:${ctx.errorSeq}`;
    const link: PocketLink = {
      id: linkId,
      kind: 'warp_pocket',
      a: { space: 'world', sx: ctx.sx, sy: ctx.sy, trigger, arrive: [arriveA], roomId: roomForArrive },
      b: { space: 'pocket', pocketId: pocket.id, trigger: pocket.returnCells, arrive: [pocket.arriveCell], roomId: pocket.returnRoomId },
      taggedError: ctx.pendingId,
      errorId: ctx.pendingId,
      label: 'plain door to a pocket room',
    };
    ctx.links.push(link);
    return {
      lx: anchor.x,
      ly: anchor.y,
      roomId: p.a,
      params: { linkId, pocketId: pocket.id, pocketKit, pocketSize: pocket.size, passageId: p.id },
    };
  }
  return null;
};

const warp_extra_flights: VariantApply = (ctx) => {
  const links = ctx.rng.shuffle(ctx.links.filter((l) => l.kind === 'stairs' && !l.taggedError));
  for (const link of links) {
    const cell = link.a.trigger[0];
    const { x, y } = cellXY(cell);
    if (!canPlace(ctx, x, y, 'major')) continue;
    link.flights = ctx.rng.int(5, 9);
    link.label = 'stairwell: too many flights';
    return { lx: x, ly: y, roomId: link.a.roomId, params: { linkId: link.id, flights: link.flights } };
  }
  return null;
};

function roomCornerCells(ctx: ErrorContext, room: Room): number[] {
  const cells = ctx.session.roomCells[room.id];
  if (!cells || !cells.length) return [];
  const targets: Array<[number, number]> = [
    [room.x0, room.y0],
    [room.x1, room.y0],
    [room.x0, room.y1],
    [room.x1, room.y1],
  ];
  const out: number[] = [];
  for (const [tx, ty] of targets) {
    let best = -1;
    let bd = Infinity;
    for (const c of cells) {
      const d = Math.abs((c % N) - tx) + Math.abs(((c / N) | 0) - ty);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    if (best >= 0 && !out.includes(best)) out.push(best);
  }
  return out;
}

const decay_mold: VariantApply = (ctx) => {
  const rooms = shuffledRooms(ctx, (r) => !r.siteId && !r.tags?.includes('sealed') && (ctx.session.roomCells[r.id]?.length ?? 0) >= 9);
  for (const room of rooms) {
    const corners = roomCornerCells(ctx, room);
    if (corners.length < 2) continue;
    const anchor = corners[0];
    const a = cellXY(anchor);
    if (!canPlace(ctx, a.x, a.y, 'minor')) continue;
    ctx.rng.shuffle(corners);
    const take = ctx.rng.int(1, Math.min(3, corners.length));
    const cells = ctx.session.roomCells[room.id];
    let marks = 0;
    for (const corner of corners.slice(0, take)) {
      const cx = corner % N;
      const cy = (corner / N) | 0;
      const local: number[] = [corner];
      // Spread the mold 1-2 cells along the walls into the room.
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const px = cx + dx;
        const py = cy + dy;
        if (px < 1 || py < 1 || px > N - 2 || py > N - 2) continue;
        const n = idx(px, py, N);
        if (cells.includes(n) && local.length < 3) local.push(n);
      }
      for (const c of local) {
        wrapWearId(ctx, ctx.session.addWear('mold', c, ctx.rng.float(0.55, 0.9), 'decay', ctx.pendingId));
        marks++;
      }
    }
    if (!marks) continue;
    return { lx: a.x, ly: a.y, roomId: room.id, params: { corners: take, marks } };
  }
  return null;
};

const decay_dead_light: VariantApply = (ctx) => {
  const fixtures = ctx.session.fixtures;
  const byXY = new Map<string, (typeof fixtures)[number]>();
  for (const f of fixtures) byXY.set(`${f.x},${f.y}`, f);
  const live = ctx.rng.shuffle(fixtures.filter((f) => f.state !== 'dead'));
  for (const f of live) {
    const mates = [byXY.get(`${f.x + 4},${f.y}`), byXY.get(`${f.x - 4},${f.y}`), byXY.get(`${f.x},${f.y + 4}`), byXY.get(`${f.x},${f.y - 4}`)];
    const mate = mates.find((m) => m && m.state !== 'dead');
    if (!mate) continue;
    if (!canPlace(ctx, f.x, f.y, 'minor')) continue;
    const from = f.state;
    f.state = 'dead';
    return {
      lx: f.x,
      ly: f.y,
      roomId: f.roomId,
      params: { fixtureId: f.id, from, rowMate: mate.id },
    };
  }
  return null;
};

const decay_bloom: VariantApply = (ctx) => {
  const rooms = shuffledRooms(ctx, (r) => !r.siteId && !r.tags?.includes('sealed') && (ctx.session.roomCells[r.id]?.length ?? 0) >= 40);
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'major')) continue;
    const cells = ctx.session.roomCells[room.id];
    const corners = roomCornerCells(ctx, room);
    const count = Math.min(cells.length, ctx.rng.int(9, 16));
    let marks = 0;
    for (let i = 0; i < count; i++) {
      const cell = i < corners.length ? corners[i] : cells[ctx.rng.int(0, cells.length - 1)];
      const kind: WearMark['kind'] = ctx.rng.chance(0.72) ? 'mold' : 'ceiling_stain';
      wrapWearId(ctx, ctx.session.addWear(kind, cell, ctx.rng.float(0.6, 0.95), 'decay', ctx.pendingId));
      marks++;
    }
    // Spread damp around the room centre too.
    wrapWearId(ctx, ctx.session.addWear('damp_patch', c.cell, 0.8, 'decay', ctx.pendingId));
    return { lx: c.lx, ly: c.ly, roomId: room.id, params: { marks: marks + 1 } };
  }
  return null;
};

const bad_copy_material: VariantApply = (ctx) => {
  const rooms = shuffledRooms(
    ctx,
    (r) => !r.siteId && r.materialOverride === undefined && !r.tags?.includes('sealed'),
  );
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'minor')) continue;
    const base = ctx.plan.materialFamily.lower;
    const options = [0, 1, 2, 3, 4].filter((i) => i !== base && i !== room.materialOverride);
    room.materialOverride = ctx.rng.pick(options);
    room.tags = [...(room.tags ?? []), 'bad_copy'];
    return {
      lx: c.lx,
      ly: c.ly,
      roomId: room.id,
      params: { materialFamily: room.materialOverride, baseFamily: base },
    };
  }
  return null;
};

const bad_copy_door_moved: VariantApply = (ctx) => {
  const plan = ctx.plan;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const sealed = sealedRoomsOf(ctx);
  const rooms = shuffledRooms(
    ctx,
    (r) => !r.siteId && !roomIsSealed(r, sealed) && r.fn !== 'stairwell',
  );
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'minor')) continue;
    const own = plan.passages.filter(
      (p) => (p.a === room.id || p.b === room.id) && p.kind === 'door' && !roomIsSealed(plan.rooms[p.a === room.id ? p.b : p.a], sealed),
    );
    if (!own.length) continue;
    for (const p of ctx.rng.shuffle(own)) {
      const other = p.a === room.id ? p.b : p.a;
      const sealCells = uniqueCells(p.cells).filter((cc) => rid[cc] === other);
      if (!sealCells.length) continue;
      const snap = snapshotCells(ctx, sealCells);
      for (const cc of sealCells) {
        ct[cc] = CELL_WALL;
        rid[cc] = -1;
      }
      syncGrid(ctx);
      if (plan.passages.some((q) => (q.a === room.id && q.b === other) || (q.b === room.id && q.a === other))) {
        restoreCells(ctx, snap);
        continue;
      }
      if (!connectivityOk(ctx, sealed)) {
        restoreCells(ctx, snap);
        continue;
      }
      // Open a new door from this room to a different neighbour.
      const { pairs, cellPairKeys } = collectWallPairs(ct, rid, N);
      const cands = ctx.rng.shuffle(
        [...pairs.values()].filter((w) => {
          if (w.a !== room.id && w.b !== room.id) return false;
          const otherRoom = w.a === room.id ? w.b : w.a;
          if (otherRoom === other) return false;
          return !roomIsSealed(plan.rooms[otherRoom], sealed);
        }),
      );
      let opened: number[] | null = null;
      let newNeighbour = -1;
      for (const w of cands) {
        const runs = exclusiveRuns(w, cellPairKeys, N).filter((r) => r.cells.length >= 1);
        if (!runs.length) continue;
        const run = ctx.rng.pick(runs);
        const width = run.cells.length >= 2 && ctx.rng.chance(0.7) ? 2 : 1;
        opened = carveDoorGap(ct, rid, run, width, room.id, ctx.rng, false);
        if (opened) {
          newNeighbour = w.a === room.id ? w.b : w.a;
          break;
        }
      }
      if (!opened) {
        restoreCells(ctx, snap);
        continue;
      }
      syncGrid(ctx);
      return {
        lx: c.lx,
        ly: c.ly,
        roomId: room.id,
        params: { roomId: room.id, sealedDoorTo: other, sealedCells: sealCells, openedCells: opened, movedToRoom: newNeighbour },
      };
    }
  }
  return null;
};

/** Apply an old-to-new room id map to dressing, links, actor slots and earlier error records. */
function remapRoomRefs(ctx: ErrorContext, remap: Map<number, number>): void {
  const map = (id: number): number => remap.get(id) ?? id;
  for (const f of ctx.session.fixtures) f.roomId = map(f.roomId);
  for (const p of ctx.session.props) p.roomId = map(p.roomId);
  for (const s of ctx.session.stairs) s.roomId = map(s.roomId);
  for (const e of ctx.errors) {
    if (e.roomId !== undefined) e.roomId = map(e.roomId);
    if (typeof e.params.sealedRoomId === 'number') e.params.sealedRoomId = map(e.params.sealedRoomId);
    if (typeof e.params.roomId === 'number') e.params.roomId = map(e.params.roomId);
  }
  for (const l of ctx.links) {
    if (l.a.roomId !== undefined) l.a.roomId = map(l.a.roomId);
    if (l.b.roomId !== undefined) l.b.roomId = map(l.b.roomId);
  }
  for (const s of ctx.actorSlots) s.roomId = map(s.roomId);
}

const bad_copy_merge: VariantApply = (ctx) => {
  const plan = ctx.plan;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const sealed = sealedRoomsOf(ctx);
  const { pairs, cellPairKeys } = collectWallPairs(ct, rid, N);
  const cands = ctx.rng.shuffle(
    [...pairs.values()].filter((w) => {
      const A = plan.rooms[w.a];
      const B = plan.rooms[w.b];
      if (!A || !B || A.siteId || B.siteId) return false;
      if (roomIsSealed(A, sealed) || roomIsSealed(B, sealed)) return false;
      if (A.fn === 'stairwell' || B.fn === 'stairwell') return false;
      return w.cells.filter((cc) => (cellPairKeys.get(cc.cell)?.length ?? 0) === 1).length >= 2;
    }),
  );
  if (!cands.length) return null;
  cands.sort((a, b) => b.cells.length - a.cells.length);
  for (const w of cands) {
    const A = plan.rooms[w.a];
    const B = plan.rooms[w.b];
    const aCentroid = roomCentroid(ctx.session, A.id);
    if (!aCentroid || !canPlace(ctx, aCentroid.lx, aCentroid.ly, 'major')) continue;
    const keepId = A.area >= B.area ? w.a : w.b;
    const dropId = keepId === w.a ? w.b : w.a;
    const keep = plan.rooms[keepId];
    const drop = plan.rooms[dropId];
    const carve = w.cells.filter((cc) => (cellPairKeys.get(cc.cell)?.length ?? 0) === 1).map((cc) => cc.cell);
    if (!carve.length) continue;
    for (const cc of carve) {
      ct[cc] = CELL_FLOOR;
      rid[cc] = keepId;
    }
    for (let c = 0; c < N * N; c++) if (rid[c] === dropId) rid[c] = keepId;
    keep.x0 = Math.min(keep.x0, drop.x0);
    keep.y0 = Math.min(keep.y0, drop.y0);
    keep.x1 = Math.max(keep.x1, drop.x1);
    keep.y1 = Math.max(keep.y1, drop.y1);
    keep.width = keep.x1 - keep.x0 + 1;
    keep.height = keep.y1 - keep.y0 + 1;
    keep.tags = [...(keep.tags ?? []), 'bad_copy_merged'];
    const base = plan.materialFamily.lower;
    const options = [0, 1, 2, 3, 4].filter((i) => i !== base && i !== A.materialOverride && i !== B.materialOverride);
    keep.materialOverride = ctx.rng.pick(options);
    plan.rooms = plan.rooms.filter((r) => r.id !== dropId);
    // Room ids shift when a room is removed: remap every room reference held outside the plan grid.
    const remap = new Map<number, number>();
    plan.rooms.forEach((r, i) => remap.set(r.id, i));
    remap.set(dropId, remap.get(keepId) ?? 0);
    renumberRooms(plan);
    remapRoomRefs(ctx, remap);
    syncGrid(ctx);
    const newId = plan.roomId[idx(aCentroid.lx, aCentroid.ly, N)];
    return {
      lx: aCentroid.lx,
      ly: aCentroid.ly,
      roomId: newId >= 0 ? newId : 0,
      params: { keptRoom: newId, removedRoom: dropId, carvedCells: carve.length, materialFamily: keep.materialOverride },
    };
  }
  return null;
};

const omit_sign_misdirected: VariantApply = (ctx) => {
  const rooms = shuffledRooms(ctx, (r) => !r.siteId && !r.tags?.includes('sealed'));
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'minor')) continue;
    const prop = ctx.session.placeProp('exit_sign', room.id, {
      tag: 'omit',
      errorId: ctx.pendingId,
      attempts: 3,
      meta: { misdirected: true, facing: 'wall' },
    });
    if (prop) {
      return { lx: prop.x, ly: prop.y, roomId: room.id, params: { propId: prop.id, misdirected: true } };
    }
  }
  return null;
};

const omit_sealed_room: VariantApply = (ctx) => {
  const plan = ctx.plan;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const sealed = sealedRoomsOf(ctx);
  const prefOrder = ['break_room', 'restroom', 'stockroom', 'meeting_room', 'janitor_closet', 'electrical_room', 'checkout'];
  const candidates: Room[] = [];
  for (const fn of prefOrder) {
    const list = ctx.rng.shuffle(
      plan.rooms.filter(
        (r) =>
          r.fn === fn &&
          !r.siteId &&
          !roomIsSealed(r, sealed) &&
          !ctx.links.some((l) => l.a.roomId === r.id || l.b.roomId === r.id),
      ),
    );
    candidates.push(...list);
  }
  for (const room of candidates) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'major')) continue;
    const own = plan.passages.filter((p) => p.a === room.id || p.b === room.id);
    if (!own.length) continue;
    const wallCells = new Set<number>();
    let bad = false;
    for (const p of own) {
      const other = p.a === room.id ? p.b : p.a;
      if (roomIsSealed(plan.rooms[other], sealed)) {
        bad = true;
        break;
      }
      for (const cc of uniqueCells(p.cells)) if (rid[cc] === other) wallCells.add(cc);
    }
    if (bad || !wallCells.size) continue;
    const snap = snapshotCells(ctx, [...wallCells]);
    for (const cc of wallCells) {
      ct[cc] = CELL_WALL;
      rid[cc] = -1;
    }
    syncGrid(ctx);
    if (plan.passages.some((p) => p.a === room.id || p.b === room.id)) {
      restoreCells(ctx, snap);
      continue;
    }
    const exclude = new Set(sealed);
    exclude.add(room.id);
    if (!connectivityOk(ctx, exclude)) {
      restoreCells(ctx, snap);
      continue;
    }
    room.tags = [...(room.tags ?? []), 'sealed'];
    return {
      lx: c.lx,
      ly: c.ly,
      roomId: room.id,
      params: { sealedRoomId: room.id, sealedPassages: own.length, sealedCells: wallCells.size, roomFunction: room.fn },
    };
  }
  return null;
};

const fuse_desk_wall: VariantApply = (ctx) => {
  const ct = ctx.plan.cellType;
  const rid = ctx.plan.roomId;
  const session = ctx.session;
  const fns = ['office', 'meeting_room', 'break_room', 'lobby', 'stockroom', 'store_floor', 'checkout', 'locker_room'];
  const rooms = shuffledRooms(ctx, (r) => fns.includes(r.fn) && !r.siteId && !r.tags?.includes('sealed'));
  for (const room of rooms) {
    const c = roomCentroid(session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'minor')) continue;
    interface Spot {
      x: number;
      y: number;
      wallCells: number[];
      floorCells: number[];
    }
    const spots: Spot[] = [];
    const cells = session.roomCells[room.id] ?? [];
    const cellSet = new Set(cells);
    for (let y = room.y0; y < room.y1; y++) {
      for (let x = room.x0; x < room.x1; x++) {
        const c00 = idx(x, y, N);
        const c10 = idx(x + 1, y, N);
        const c01 = idx(x, y + 1, N);
        const c11 = idx(x + 1, y + 1, N);
        const blocks: Array<{ wall: number[]; floor: number[] }> = [
          { wall: [c00, c10], floor: [c01, c11] }, // wall on top, desk sinks up into it
          { wall: [c01, c11], floor: [c00, c10] }, // wall on bottom
          { wall: [c00, c01], floor: [c10, c11] }, // wall on left
          { wall: [c10, c11], floor: [c00, c01] }, // wall on right
        ];
        for (const b of blocks) {
          if (!b.wall.every((cc) => ct[cc] === CELL_WALL)) continue;
          if (!b.floor.every((cc) => ct[cc] === CELL_FLOOR && rid[cc] === room.id && cellSet.has(cc))) continue;
          if (!b.floor.every((cc) => !session.occ[cc] && !session.blocked[cc])) continue;
          spots.push({ x, y, wallCells: b.wall, floorCells: b.floor });
        }
      }
    }
    if (!spots.length) continue;
    const spot = spots[ctx.rng.int(0, spots.length - 1)];
    const prop = session.addRawProp('desk', room.id, spot.x, spot.y, 2, 2, {
      tag: 'fuse',
      errorId: ctx.pendingId,
      meta: { sunkIntoWall: true, wallCells: spot.wallCells, floorCells: spot.floorCells },
    });
    if (!prop) continue;
    const wc = cellXY(spot.wallCells[0]);
    return {
      lx: wc.x,
      ly: wc.y,
      roomId: room.id,
      params: { propId: prop.id, sunkCells: spot.wallCells.length, floorCells: spot.floorCells },
    };
  }
  return null;
};

const fuse_cabinet_column: VariantApply = (ctx) => {
  const ct = ctx.plan.cellType;
  const rid = ctx.plan.roomId;
  const session = ctx.session;
  const sealed = sealedRoomsOf(ctx);
  const columns: number[] = [];
  for (let c = 0; c < N * N; c++) if (ct[c] === CELL_COLUMN) columns.push(c);
  ctx.rng.shuffle(columns);
  for (const col of columns) {
    const { x: cx, y: cy } = cellXY(col);
    if (!canPlace(ctx, cx, cy, 'minor')) continue;
    const dirs = ctx.rng.shuffle([
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as Array<[number, number]>);
    for (const [dx, dy] of dirs) {
      const fx = cx + dx;
      const fy = cy + dy;
      if (fx < 1 || fy < 1 || fx > N - 2 || fy > N - 2) continue;
      const fc = idx(fx, fy, N);
      if (ct[fc] !== CELL_FLOOR || rid[fc] < 0) continue;
      const room = ctx.plan.rooms[rid[fc]];
      if (!room || roomIsSealed(room, sealed)) continue;
      if (session.occ[fc] || session.blocked[fc]) continue;
      const prop = session.addRawProp('filing_cabinet', room.id, fx, fy, 1, 1, {
        tag: 'fuse',
        errorId: ctx.pendingId,
        meta: { embeddedInColumn: [cx, cy], direction: [dx, dy], shift: 0.5 },
      });
      if (prop) {
        return {
          lx: cx,
          ly: cy,
          roomId: room.id,
          params: { propId: prop.id, columnCell: [cx, cy], offsetHalfCell: [-dx, -dy] },
        };
      }
    }
  }
  return null;
};

const fuse_double_desk: VariantApply = (ctx) => {
  const ct = ctx.plan.cellType;
  const rid = ctx.plan.roomId;
  const session = ctx.session;
  const sealed = sealedRoomsOf(ctx);
  const fns = ['office', 'meeting_room', 'stockroom', 'lobby', 'break_room', 'store_floor'];
  const rooms = shuffledRooms(ctx, (r) => fns.includes(r.fn) && !r.siteId && !roomIsSealed(r, sealed));
  for (const room of rooms) {
    // Two 2x2 desks overlap in the middle of a free 3x2 block of floor.
    const spots: Array<{ x: number; y: number }> = [];
    for (let y = room.y0; y + 1 <= room.y1; y++) {
      for (let x = room.x0; x + 2 <= room.x1; x++) {
        let ok = true;
        for (let yy = y; yy <= y + 1 && ok; yy++) {
          for (let xx = x; xx <= x + 2 && ok; xx++) {
            const cc = idx(xx, yy, N);
            if (ct[cc] !== CELL_FLOOR || rid[cc] !== room.id || session.occ[cc] || session.blocked[cc]) ok = false;
          }
        }
        if (ok && canPlace(ctx, x + 1, y, 'major')) spots.push({ x, y });
      }
    }
    if (!spots.length) continue;
    const s = spots[ctx.rng.int(0, spots.length - 1)];
    const a = session.addRawProp('desk', room.id, s.x, s.y, 2, 2, { tag: 'fuse', errorId: ctx.pendingId, meta: { fused: true } });
    const b = session.addRawProp('desk', room.id, s.x + 1, s.y, 2, 2, { tag: 'fuse', errorId: ctx.pendingId, meta: { fused: true, fusedWith: a?.id } });
    if (!a || !b) return null;
    return { lx: s.x + 1, ly: s.y, roomId: room.id, params: { propIds: [a.id, b.id], overlapCells: 2, fused: true } };
  }
  return null;
};

const populate_slot: VariantApply = (ctx) => {
  const fns = ['office', 'corridor', 'lobby', 'store_floor', 'pool_hall', 'stockroom', 'meeting_room', 'break_room', 'locker_room', 'loading_bay'];
  const rooms = shuffledRooms(ctx, (r) => fns.includes(r.fn) && !r.siteId && !r.tags?.includes('sealed'));
  for (const room of rooms) {
    const c = roomCentroid(ctx.session, room.id);
    if (!c || !canPlace(ctx, c.lx, c.ly, 'major')) continue;
    const cells = (ctx.session.roomCells[room.id] ?? []).filter((cc) => !ctx.session.occ[cc] && !ctx.session.blocked[cc]);
    if (!cells.length) continue;
    const cell = cells[ctx.rng.int(0, cells.length - 1)];
    const { x, y } = cellXY(cell);
    const slotId = `slot:${ctx.sx},${ctx.sy},${ctx.attempt}:${ctx.actorSlots.length}`;
    const poses: ActorSlotRecord['pose'][] = ['standing', 'standing', 'seated', 'facing_wall'];
    const hints: ActorSlotRecord['hint'][] = ['distant', 'half_seen', 'still'];
    ctx.actorSlots.push({
      id: slotId,
      roomId: room.id,
      x,
      y,
      facing: ctx.actorsRng.int(0, 3) as 0 | 1 | 2 | 3,
      pose: ctx.actorsRng.pick(poses),
      shape: 'human',
      hint: ctx.actorsRng.pick(hints),
      errorId: ctx.pendingId,
    });
    return { lx: c.lx, ly: c.ly, roomId: room.id, params: { slotId, pose: ctx.actorSlots[ctx.actorSlots.length - 1].pose, hint: ctx.actorSlots[ctx.actorSlots.length - 1].hint } };
  }
  return null;
};

export const ERROR_IMPLS: Record<string, VariantApply> = {
  rescale_door,
  rescale_ceiling_high: ceilingVariant(true),
  rescale_ceiling_low: ceilingVariant(false),
  clone_stain,
  clone_props,
  mismatch_calendar,
  mismatch_label,
  mismatch_anachronism,
  warp_corner_loop,
  warp_pocket_room,
  warp_extra_flights,
  decay_mold,
  decay_dead_light,
  decay_bloom,
  bad_copy_material,
  bad_copy_door_moved,
  bad_copy_merge,
  omit_sign_misdirected,
  omit_sealed_room,
  fuse_desk_wall,
  fuse_cabinet_column,
  fuse_double_desk,
  populate_slot,
};

/* ------------------------------------------------------------------ */
/* Placement                                                           */
/* ------------------------------------------------------------------ */

export interface ApplyErrorsInput {
  worldSeed: number;
  sx: number;
  sy: number;
  attempt: number;
  plan: SuperChunkPlan;
  kit: KitDef;
  kitMix: KitDef | null;
  session: DressingSession;
  links: PocketLink[];
  entries: readonly EntryPoint[];
  errorRateScale: number;
  createPocket: (spec: PocketSpec) => Pocket | null;
  actorSlots: ActorSlotRecord[];
}

function variantWeight(ctx: ErrorContext, v: ErrorVariantDef): number {
  if (!ERROR_IMPLS[v.id]) return 0;
  const kitW = ctx.kit.errors.weights[v.type] ?? 0;
  return kitW * v.weight;
}

export function applyErrors(inp: ApplyErrorsInput): { errors: ErrorRecord[]; budget: ErrorBudget } {
  const plan = inp.plan;
  const session = inp.session;
  const budget = computeErrorBudget(plan, inp.kit, inp.entries, session.roomCells, inp.errorRateScale);
  const ctx: ErrorContext = {
    worldSeed: inp.worldSeed,
    sx: inp.sx,
    sy: inp.sy,
    attempt: inp.attempt,
    plan,
    kit: inp.kit,
    kitMix: inp.kitMix,
    session,
    links: inp.links,
    rng: new Rng(hashParts(plan.seed, 'errors', inp.attempt)),
    actorsRng: new Rng(hashParts(inp.worldSeed, 'actors', inp.sx, inp.sy, inp.attempt)),
    entries: inp.entries,
    budget,
    majorChunks: new Set<string>(),
    errors: [],
    errorSeq: 0,
    pocketSeq: 0,
    actorSlots: inp.actorSlots,
    pendingId: '',
    createPocket: inp.createPocket,
  };

  const all = errorsData.variants;
  for (const severity of ['minor', 'major'] as const) {
    const allowed = severity === 'minor' ? budget.minorAllowed : budget.majorAllowed;
    for (let slot = 0; slot < allowed; slot++) {
      let remaining = ctx.rng.shuffle(all.filter((v) => v.severity === severity && variantWeight(ctx, v) > 0));
      let placed = false;
      let guard = 0;
      while (remaining.length && !placed && guard++ < 14) {
        const v = ctx.rng.weighted(remaining, (x) => variantWeight(ctx, x));
        if (!v) break;
        remaining = remaining.filter((x) => x.id !== v.id);
        ctx.pendingId = `${ctx.sx},${ctx.sy},${ctx.attempt}#${ctx.errorSeq}`;
        const out = ERROR_IMPLS[v.id](ctx);
        if (!out) continue;
        const gx = ctx.sx * 128 + out.lx;
        const gy = ctx.sy * 128 + out.ly;
        // Hard guards: buffer radius and one major per chunk.
        const dist = distToEntries(ctx.entries, gx + 0.5, gy + 0.5);
        if (dist < (severity === 'major' ? config.errors.noMajorRadius : config.errors.noErrorRadius)) continue;
        const chunk: [number, number] = [floorDiv(gx, 32), floorDiv(gy, 32)];
        const ck = `${chunk[0]},${chunk[1]}`;
        if (severity === 'major' && ctx.majorChunks.has(ck)) continue;
        const rec: ErrorRecord = {
          id: ctx.pendingId,
          sc: [ctx.sx, ctx.sy],
          type: v.type,
          variant: v.id,
          severity,
          description: out.description ?? v.description,
          gx,
          gy,
          lx: out.lx,
          ly: out.ly,
          chunk,
          roomId: out.roomId,
          params: out.params ?? {},
          tagged: true,
          read: 'second_look',
        };
        ctx.errors.push(rec);
        ctx.errorSeq++;
        if (severity === 'major') ctx.majorChunks.add(ck);
        placed = true;
      }
    }
  }

  budget.minorPlaced = ctx.errors.filter((e) => e.severity === 'minor').length;
  budget.majorPlaced = ctx.errors.filter((e) => e.severity === 'major').length;
  syncGrid(ctx);
  return { errors: ctx.errors, budget };
}

/** Static data check: every variant listed in data/errors.json must have an implementation. */
export function missingErrorImplementations(): string[] {
  return errorsData.variants.filter((v) => !ERROR_IMPLS[v.id]).map((v) => v.id);
}

export function errorTypeOf(variantId: string): ErrorType | null {
  return errorsData.variants.find((v) => v.id === variantId)?.type ?? null;
}

export { KIT_IDS, kitById };
