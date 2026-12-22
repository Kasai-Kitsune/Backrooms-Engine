// Clean super-chunk / pocket templates: open-plan room graphs with unaligned doors, cut before
// any bad-copy mutation or error is applied. Templates depend only on (world seed, kind, size,
// kit, template index, density bucket) so neighbouring copies can be identical near entries.
import {
  config,
  DEAD_END_FUNCTIONS,
  FUNCTION_RULES,
  KIT_IDS,
  kitById,
} from '../data';
import { alignUp, clamp, clamp01, idx, lerp, roundTo } from '../geometry';
import { hashParts, Rng } from '../rng';
import {
  CELL_COLUMN,
  CELL_FLOOR,
  CELL_WALL,
  type KitDef,
  type KitId,
  type Room,
  type RoomFunction,
  type TemplatePlan,
} from '../types';
import {
  carveDoorGap,
  collectWallPairs,
  exclusiveRuns,
  extractPassages,
  makeUnionFind,
  type WallPairInfo,
} from './grid';

const templateCache = new Map<string, TemplatePlan>();
const MAX_TEMPLATE_CACHE = 500;

export function clearTemplateCache(): void {
  templateCache.clear();
}

export interface TemplateRequest {
  worldSeed: number;
  kind: 'sc' | 'pocket';
  size: number;
  kitId: KitId;
  templateIndex: number;
  densityT: number; // already quantized to a bucket (0..1)
}

export function templateKey(req: Omit<TemplateRequest, 'worldSeed'>): string {
  return `${req.kind}:${req.size}:${req.kitId}:${req.templateIndex}:${Math.round(req.densityT * 16)}`;
}

export function getTemplate(worldSeed: number, req: Omit<TemplateRequest, 'worldSeed'>): TemplatePlan {
  const key = templateKey(req);
  const cacheKey = `${worldSeed}|${key}`;
  const hit = templateCache.get(cacheKey);
  if (hit) return hit;
  const tpl = buildTemplate({ worldSeed, ...req, cacheKey: key });
  if (templateCache.size >= MAX_TEMPLATE_CACHE) {
    const first = templateCache.keys().next().value;
    if (first !== undefined) templateCache.delete(first);
  }
  templateCache.set(cacheKey, tpl);
  return tpl;
}

interface Region {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  pillar: boolean;
}

interface GapRef {
  cell: number;
  lowCell: number;
}

const FALLBACK_FUNCTIONS: RoomFunction[] = ['janitor_closet', 'restroom', 'office', 'stockroom', 'corridor', 'lobby'];

function fitsRule(fn: RoomFunction, room: Room): boolean {
  const rule = FUNCTION_RULES[fn];
  if (!rule) return false;
  if (room.area < rule.minArea || room.area > rule.maxArea) return false;
  if (rule.minSide && (room.width < rule.minSide || room.height < rule.minSide)) return false;
  return true;
}

function pickFunction(room: Room, kit: KitDef, rng: Rng): RoomFunction {
  const options: Array<{ fn: RoomFunction; score: number }> = [];
  for (const [fn, weight] of Object.entries(kit.plan.functions) as Array<[RoomFunction, number | undefined]>) {
    if (!weight || weight <= 0) continue;
    if (!fitsRule(fn, room)) continue;
    const rule = FUNCTION_RULES[fn];
    const sizeFit = clamp(rule.maxArea / Math.max(room.area, 1), 0.3, 1.15);
    options.push({ fn, score: weight * sizeFit });
  }
  const pick = rng.weighted(options, (o) => o.score);
  if (pick) return pick.fn;
  for (const fn of FALLBACK_FUNCTIONS) {
    if (fitsRule(fn, room)) return fn;
  }
  return room.area < 60 ? 'janitor_closet' : 'lobby';
}

function largestWhere(rooms: Room[], test: (r: Room) => boolean): Room | null {
  let best: Room | null = null;
  for (const r of rooms) {
    if (!test(r)) continue;
    if (!best || r.area > best.area || (r.area === best.area && r.id < best.id)) best = r;
  }
  return best;
}

function applyKitGuarantees(rooms: Room[], kit: KitDef, rng: Rng, kind: 'sc' | 'pocket'): void {
  const has = (fn: RoomFunction) => rooms.some((r) => r.fn === fn);

  if (kit.id === 'pool_rooms') {
    if (!has('pool_hall')) {
      const r = largestWhere(rooms, (x) => x.area >= 110);
      if (r) r.fn = 'pool_hall';
    }
    if (!has('locker_room') && rooms.length >= 4) {
      const r = rooms.find((x) => x.fn !== 'pool_hall' && x.area >= 50 && x.area <= 360);
      if (r) r.fn = 'locker_room';
    }
  } else if (kit.id === 'office_retail') {
    if (!has('store_floor')) {
      const r = largestWhere(rooms, (x) => x.area >= 110);
      if (r) r.fn = 'store_floor';
    }
    if (!has('checkout') && rooms.length >= 4) {
      let best: Room | null = null;
      let bestD = Infinity;
      for (const r of rooms) {
        if (r.fn === 'store_floor' || r.area < 36 || r.area > 260) continue;
        const dd = Math.abs(r.area - 100);
        if (dd < bestD) {
          bestD = dd;
          best = r;
        }
      }
      if (best) best.fn = 'checkout';
    }
  } else if (kit.id === 'service_industrial') {
    if (!has('stockroom') && rooms.length >= 3) {
      const r = largestWhere(rooms, (x) => x.area >= 45);
      if (r) r.fn = 'stockroom';
    }
    if (!has('loading_bay')) {
      const r = largestWhere(rooms, (x) => x.fn !== 'stockroom' && x.area >= 120 && x.width >= 9 && x.height >= 9);
      if (r) r.fn = 'loading_bay';
    }
  } else if (kit.id === 'false_outside') {
    if (!has('lobby') && rooms.length >= 2) {
      const r = largestWhere(rooms, (x) => x.area >= 70);
      if (r) r.fn = 'lobby';
    }
    if (!has('corridor') && rooms.length >= 4) {
      const wide = rooms.find((x) => x.fn !== 'lobby' && (x.width / x.height >= 1.9 || x.height / x.width >= 1.9));
      if (wide) wide.fn = 'corridor';
    }
  }

  // Most larger plans get one stairwell so pocket links exist across the world.
  if (kind === 'sc' && !has('stairwell') && rooms.length >= 5) {
    const cands = rooms.filter(
      (x) =>
        (x.fn === 'stockroom' || x.fn === 'office' || x.fn === 'corridor' || x.fn === 'break_room') &&
        x.area >= 28 &&
        x.area <= 160 &&
        !x.pillarHall,
    );
    if (cands.length) rng.pick(cands).fn = 'stairwell';
  } else if (kind === 'pocket' && !has('stairwell') && rooms.length >= 5 && kit.id !== 'pool_rooms') {
    const cands = rooms.filter((x) => x.fn === 'office' && x.area >= 28 && x.area <= 160);
    if (cands.length && rng.chance(0.6)) rng.pick(cands).fn = 'stairwell';
  }
}

function assignFunctions(rooms: Room[], kit: KitDef, rng: Rng, kind: 'sc' | 'pocket'): void {
  const ordered = [...rooms].sort((a, b) => b.area - a.area || a.id - b.id);
  for (const room of ordered) room.fn = pickFunction(room, kit, rng);
  applyKitGuarantees(rooms, kit, rng, kind);
  for (const room of rooms) {
    const range = kit.ceilingByFunction?.[room.fn] ?? kit.ceilingHeight;
    room.ceiling = roundTo(lerp(range[0], range[1], rng.next()), 0.05);
  }
}

function doorWidthFor(rooms: Room[], a: number, b: number): number {
  const thinFns: RoomFunction[] = ['restroom', 'janitor_closet', 'electrical_room', 'stairwell'];
  if (thinFns.includes(rooms[a].fn) || thinFns.includes(rooms[b].fn)) return 1;
  return 2;
}

export interface BuiltTemplate extends TemplatePlan {
  key: string;
}

export function buildTemplate(req: TemplateRequest & { cacheKey?: string }): BuiltTemplate {
  const { worldSeed, kind, size, kitId, templateIndex } = req;
  const t = clamp01(req.densityT);
  const cfg = config.plan;
  const kit = kitById(kitId);
  const N = size;
  const seed = hashParts(worldSeed, 'template', kind, size, kitId, templateIndex, Math.round(t * 16));
  const rng = new Rng(seed);

  const ct = new Uint8Array(N * N).fill(CELL_WALL);
  const rid = new Int16Array(N * N).fill(-1);

  // ---- 1. Recursive split with partial walls, wide openings and pillar halls ----
  const minSide = cfg.leafMinSide;
  const maxSide = cfg.leafMaxSide;
  const scaleArea = (size / 128) * (size / 128);
  const kitScale = clamp((kit.plan.roomMin + kit.plan.roomMax) / 50, 0.62, 1.35);
  const targetArea = lerp(cfg.targetAreaOpen, cfg.targetAreaDense, t) * scaleArea * kitScale;
  const maxLeafArea = targetArea * 1.3;

  const leaves: Region[] = [];
  const gaps: GapRef[] = [];
  const stack: Region[] = [{ x0: 1, y0: 1, x1: N - 2, y1: N - 2, pillar: false }];

  while (stack.length) {
    const r = stack.pop()!;
    const w = r.x1 - r.x0 + 1;
    const h = r.y1 - r.y0 + 1;
    const area = w * h;
    const canV = w >= 2 * minSide + 1;
    const canH = h >= 2 * minSide + 1;
    if (!canV && !canH) {
      leaves.push(r);
      continue;
    }
    // Open pillar halls: one large hall (never the whole super-chunk) with a column grid
    // instead of more partition walls.
    if (
      area > targetArea * 1.7 &&
      area <= targetArea * 3.3 &&
      w >= 21 &&
      h >= 19 &&
      w <= 62 &&
      h <= 62 &&
      rng.next() < kit.plan.pillarChance * (1 - t * 0.72)
    ) {
      r.pillar = true;
      leaves.push(r);
      continue;
    }
    const tooWide = (w > maxSide && canV) || (h > maxSide && canH);
    const tooBig = area > maxLeafArea;
    if (!tooBig && !tooWide) {
      const splitProb = area > targetArea * 0.78 ? 0.4 : 0.08;
      if (!rng.chance(splitProb)) {
        leaves.push(r);
        continue;
      }
    }

    let vertical: boolean;
    if (canV && !canH) vertical = true;
    else if (canH && !canV) vertical = false;
    else if (w > h * 1.25) vertical = true;
    else if (h > w * 1.25) vertical = false;
    else vertical = rng.chance(0.5);

    const s0 = vertical ? r.x0 : r.y0;
    const s1 = vertical ? r.x1 : r.y1;
    const p0 = vertical ? r.y0 : r.x0;
    const p1 = vertical ? r.y1 : r.x1;
    const lo = s0 + minSide;
    const hi = s1 - minSide;
    const span = s1 - s0 + 1;
    const cLo = Math.max(lo, s0 + Math.floor(span * 0.34));
    const cHi = Math.min(hi, s0 + Math.ceil(span * 0.66) - 1);
    const pos = cLo <= cHi ? rng.int(cLo, cHi) : rng.int(lo, hi);

    const pOpen = clamp(kit.plan.openness * (1 - t) * 1.05, 0, 0.9);
    const styleRoll = rng.next();
    const len = p1 - p0 + 1;
    let gapLo = 1;
    let gapHi = 0;
    if (styleRoll < pOpen * 0.45) {
      // Partial wall: a wall stub from one end, the rest is a wide opening.
      const wallLen = clamp(Math.round(len * rng.float(0.4, 0.68)), 2, Math.max(2, len - 2));
      if (rng.chance(0.5)) {
        gapLo = p0 + wallLen;
        gapHi = p1;
      } else {
        gapLo = p0;
        gapHi = p1 - wallLen;
      }
    } else if (styleRoll < pOpen) {
      // Full wall line with one wide opening.
      const gapW = clamp(Math.round(3 + rng.next() * 5), 3, Math.max(3, len - 3));
      const startLo = p0 + 2;
      const startHi = p1 - gapW - 1;
      const gapStart = startHi >= startLo ? rng.int(startLo, startHi) : startLo;
      gapLo = gapStart;
      gapHi = gapStart + gapW - 1;
    }
    for (let along = p0; along <= p1; along++) {
      if (along >= gapLo && along <= gapHi) {
        const cell = vertical ? idx(pos, along, N) : idx(along, pos, N);
        ct[cell] = CELL_FLOOR;
        rid[cell] = -2;
        const lowCell = vertical ? idx(pos - 1, along, N) : idx(along, pos - 1, N);
        gaps.push({ cell, lowCell });
      }
    }
    const a: Region = vertical
      ? { x0: r.x0, y0: r.y0, x1: pos - 1, y1: r.y1, pillar: false }
      : { x0: r.x0, y0: r.y0, x1: r.x1, y1: pos - 1, pillar: false };
    const b: Region = vertical
      ? { x0: pos + 1, y0: r.y0, x1: r.x1, y1: r.y1, pillar: false }
      : { x0: r.x0, y0: pos + 1, x1: r.x1, y1: r.y1, pillar: false };
    stack.push(b, a);
  }

  // ---- 2. Leaves become rooms ----
  leaves.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  for (let i = 0; i < leaves.length; i++) {
    const r = leaves[i];
    for (let y = r.y0; y <= r.y1; y++) {
      for (let x = r.x0; x <= r.x1; x++) {
        const c = idx(x, y, N);
        ct[c] = CELL_FLOOR;
        rid[c] = i;
      }
    }
  }
  for (const g of gaps) {
    const owner = rid[g.lowCell];
    rid[g.cell] = owner >= 0 ? owner : -1;
  }

  // ---- 3. Column rows in pillar halls (aligned to the 2 m grid) ----
  for (let i = 0; i < leaves.length; i++) {
    const r = leaves[i];
    if (!r.pillar) continue;
    const spacing = rng.chance(0.5) ? 6 : 8;
    const xs = alignUp(r.x0 + 3, 2);
    const ys = alignUp(r.y0 + 3, 2);
    for (let gy = ys; gy <= r.y1 - 2; gy += spacing) {
      for (let gx = xs; gx <= r.x1 - 2; gx += spacing) {
        const c = idx(gx, gy, N);
        if (ct[c] === CELL_FLOOR) ct[c] = CELL_COLUMN;
      }
    }
  }

  const rooms: Room[] = leaves.map((r, i) => {
    const width = r.x1 - r.x0 + 1;
    const height = r.y1 - r.y0 + 1;
    return {
      id: i,
      x0: r.x0,
      y0: r.y0,
      x1: r.x1,
      y1: r.y1,
      width,
      height,
      area: width * height,
      fn: 'office' as RoomFunction,
      ceiling: 2.6,
      pillarHall: r.pillar,
    };
  });

  // ---- 4. Functions and ceilings ----
  assignFunctions(rooms, kit, rng, kind);

  // ---- 5. Room graph: spanning links + loops, then unaligned door gaps ----
  const initial = extractPassages(ct, rid, N);
  const uf = makeUnionFind(rooms.length);
  for (const p of initial) uf.union(p.a, p.b);

  const { pairs: wallPairs, cellPairKeys } = collectWallPairs(ct, rid, N);

  const cutBetween = (info: WallPairInfo, width: number, avoidMid = true): number[] | null => {
    const runs = exclusiveRuns(info, cellPairKeys, N).filter((r) => r.cells.length >= width);
    if (!runs.length) return null;
    const run = rng.pick(runs);
    return carveDoorGap(ct, rid, run, width, info.a, rng, avoidMid);
  };

  const tryConnect = (info: WallPairInfo, allowLoop = false): boolean => {
    if (!allowLoop && uf.same(info.a, info.b)) return false;
    const pref = doorWidthFor(rooms, info.a, info.b);
    const cut = cutBetween(info, pref) ?? (pref > 1 ? cutBetween(info, 1) : null);
    if (!cut) return false;
    uf.union(info.a, info.b);
    return true;
  };

  const candidates = [...wallPairs.values()];
  for (const info of candidates) rng.next(); // keep rng stream stable if candidate order changes
  const order = candidates
    .map((info) => ({ info, key: rng.next() }))
    .sort((a, b) => a.key - b.key || a.info.a - b.info.a || a.info.b - b.info.b);

  // Spanning connections first.
  for (const { info } of order) {
    if (!uf.same(info.a, info.b)) tryConnect(info);
  }
  // Extra links become loops.
  const loopChance = clamp(kit.plan.loopChance * (1.15 - t * 0.35), 0, 0.9);
  for (const { info } of order) {
    if (uf.same(info.a, info.b)) continue;
    if (rng.chance(loopChance)) tryConnect(info, true);
  }

  // ---- 6. Dead ends get reduced; only reasoned functions may keep one door ----
  for (let iter = 0; iter < 40; iter++) {
    const passages = extractPassages(ct, rid, N);
    const degree = new Int16Array(rooms.length);
    for (const p of passages) {
      degree[p.a]++;
      degree[p.b]++;
    }
    const bad = rooms.filter((r) => degree[r.id] === 1 && !DEAD_END_FUNCTIONS.includes(r.fn) && r.area >= 45);
    if (!bad.length) break;
    const room = rng.pick(bad);
    const allCands = [...wallPairs.values()].filter((w) => w.a === room.id || w.b === room.id);
    const fresh = allCands.filter((w) => !uf.same(w.a, w.b));
    rng.shuffle(fresh);
    rng.shuffle(allCands);
    let done = false;
    for (const info of [...fresh, ...allCands]) {
      if (tryConnect(info, true)) {
        done = true;
        break;
      }
    }
    if (!done) break;
  }

  const passages = extractPassages(ct, rid, N);
  return {
    key: req.cacheKey ?? templateKey(req),
    kind,
    size,
    kitId,
    templateIndex,
    densityT: t,
    cellType: ct,
    roomId: rid,
    rooms,
  };
}

/** Debug helper: which kit templates exist for a seed (used by tests). */
export function templateCountFor(kitId: KitId): number {
  return Math.max(1, config.plan.templatesPerKit);
}

export { KIT_IDS };
