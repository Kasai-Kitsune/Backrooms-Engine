// Pocket spaces: separately seeded room sets reached through stairs, pit drops, stairwell doors
// and warp errors. A pocket may be larger inside than the doorway that leads to it.
import { config, kitById } from './data';
import { DressingSession } from './dressing';
import { clamp, idx, roundTo } from './geometry';
import { Rng, hashParts } from './rng';
import { collectRoomCells, countFloor, extractPassages, floodFloor, refreshRooms } from './plan/grid';
import { getTemplate } from './plan/template';
import {
  CELL_FLOOR,
  CELL_WALL,
  type KitId,
  type Pocket,
  type PocketSpec,
  type Room,
} from './types';

export function pocketIdOf(spec: Omit<PocketSpec, 'id'> & { id?: string }): string {
  return `pk:${spec.sx}:${spec.sy}:${spec.attempt}:${spec.seq}:${spec.kit}:${spec.size}:${spec.salt}`;
}

export function parsePocketId(id: string): PocketSpec | null {
  const parts = id.split(':');
  if (parts.length !== 8 || parts[0] !== 'pk') return null;
  const kit = parts[5] as KitId;
  if (!kitById(kit)) return null;
  return {
    id,
    sx: Number(parts[1]),
    sy: Number(parts[2]),
    attempt: Number(parts[3]),
    seq: Number(parts[4]),
    kit,
    size: Number(parts[6]),
    salt: parts[7],
  };
}

function forcePoolHall(rooms: Room[], kitId: KitId): void {
  if (kitId !== 'pool_rooms') return;
  if (rooms.some((r) => r.fn === 'pool_hall')) return;
  const kit = kitById(kitId);
  const range = kit.ceilingByFunction?.pool_hall ?? kit.ceilingHeight;
  let best: Room | null = null;
  for (const r of rooms) {
    if (r.area < 100) continue;
    if (!best || r.area > best.area) best = r;
  }
  if (best) {
    best.fn = 'pool_hall';
    best.ceiling = roundTo((range[0] + range[1]) / 2, 0.05);
  }
}

/** Deterministically generate (or regenerate) a pocket from its spec. Returns null if all attempts fail. */
export function generatePocket(worldSeed: number, spec: PocketSpec): Pocket | null {
  const kit = kitById(spec.kit);
  if (!kit) return null;
  const N = clamp(Math.round(spec.size), 32, 128);
  const tplCount = Math.max(1, config.plan.templatesPerKit);
  const templateIndex = hashParts(worldSeed, 'pocket-tidx', spec.sx, spec.sy, spec.attempt, spec.seq, spec.salt) % tplCount;
  const maxAttempts = Math.max(1, config.pockets.maxAttempts);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rng = new Rng(hashParts(worldSeed, 'pocket-attempt', spec.id, attempt));
    const densityT = Math.round(clamp(config.pockets.templateDensity + (rng.next() - 0.5) * 0.3, 0.05, 0.95) * 16) / 16;
    const template = getTemplate(worldSeed, {
      kind: 'pocket',
      size: N,
      kitId: spec.kit,
      templateIndex,
      densityT,
    });
    const ct = template.cellType.slice();
    const rid = template.roomId.slice();
    const rooms: Room[] = template.rooms.map((r) => ({ ...r }));
    forcePoolHall(rooms, spec.kit);
    // refreshRoomStats expects a plan-like object.
    const holder = { cellType: ct, roomId: rid, rooms, size: N };
    refreshRooms(holder);
    forcePoolHall(holder.rooms, spec.kit);

    // Return portal: open one boundary ring cell that backs onto a room.
    const candidates: Array<{ bc: number; ic: number; roomId: number }> = [];
    for (let i = 2; i <= N - 3; i++) {
      const opts: Array<[number, number, number, number]> = [
        [i, 0, i, 1], // north edge -> inward south
        [i, N - 1, i, N - 2], // south edge
        [0, i, 1, i], // west edge
        [N - 1, i, N - 2, i], // east edge
      ];
      for (const [bx, by, ix, iy] of opts) {
        const bc = idx(bx, by, N);
        const ic = idx(ix, iy, N);
        if (ct[bc] !== CELL_WALL) continue;
        if (ct[ic] !== CELL_FLOOR) continue;
        const r = rid[ic];
        if (r < 0) continue;
        // Prefer a straight approach: the next cell inward should also be floor of the same room.
        candidates.push({ bc, ic, roomId: r });
      }
    }
    if (!candidates.length) continue;
    const pick = candidates[rng.int(0, candidates.length - 1)];
    ct[pick.bc] = CELL_FLOOR;
    rid[pick.bc] = pick.roomId;

    const reserved = new Set<number>([pick.bc, pick.ic]);
    {
      const bx = pick.bc % N;
      const by = (pick.bc / N) | 0;
      const ix = pick.ic % N;
      const iy = (pick.ic / N) | 0;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const px = ix + dx;
        const py = iy + dy;
        if (px >= 1 && py >= 1 && px <= N - 2 && py <= N - 2) {
          reserved.add(idx(px, py, N));
          const qx = px + dx;
          const qy = py + dy;
          if (qx >= 1 && qy >= 1 && qx <= N - 2 && qy <= N - 2) reserved.add(idx(qx, qy, N));
        }
      }
      reserved.add(idx(clamp(bx - 1, 0, N - 1), clamp(by - 1, 0, N - 1), N));
      reserved.add(idx(clamp(bx + 1, 0, N - 1), clamp(by + 1, 0, N - 1), N));
    }

    // Reachability: every floor cell must be reachable from the return portal.
    const total = countFloor(ct);
    const flood = floodFloor(ct, rid, N, [pick.bc]);
    if (flood.count !== total) continue;

    const materialPos = rng.next() * 4;
    const lower = clamp(Math.floor(materialPos), 0, 4);
    const materialFamily = { lower, upper: Math.min(4, lower + 1), blend: lower >= 4 ? 0 : materialPos - lower };

    const session = new DressingSession({
      kind: 'pocket',
      size: N,
      cellType: ct,
      roomId: rid,
      rooms: holder.rooms,
      reserved: [...reserved],
      kit,
      decay: clamp(0.32 + rng.next() * 0.4, 0, 1),
      rngSeed: hashParts(worldSeed, 'pocket-dress', spec.id, attempt),
    });
    const { dressing } = session.finish();
    const passages = extractPassages(ct, rid, N, 'q');

    return {
      id: spec.id,
      spec,
      kit: spec.kit,
      size: N,
      templateIndex,
      templateAttempts: attempt,
      cellType: ct,
      roomId: rid,
      rooms: holder.rooms,
      passages,
      fixtures: dressing.fixtures,
      props: dressing.props,
      wears: dressing.wears,
      soundSources: dressing.soundSources,
      cues: dressing.cues,
      materialFamily,
      returnCells: [pick.bc],
      arriveCell: pick.ic,
      returnRoomId: pick.roomId,
    };
  }
  return null;
}

/** Structural validation for a pocket (floor grid only). */
export function validatePocket(pocket: Pocket): string[] {
  const issues: string[] = [];
  const N = pocket.size;
  const total = countFloor(pocket.cellType);
  const flood = floodFloor(pocket.cellType, pocket.roomId, N, [pocket.returnCells[0]]);
  if (flood.count !== total) issues.push(`pocket_unreachable:${total - flood.count}`);
  for (const c of pocket.returnCells) {
    if (pocket.cellType[c] !== CELL_FLOOR) issues.push('pocket_return_missing');
    if (c % N !== 0 && c % N !== N - 1 && ((c / N) | 0) !== 0 && ((c / N) | 0) !== N - 1) issues.push('pocket_return_not_on_ring');
  }
  const ringFloor = new Set(pocket.returnCells);
  for (let i = 0; i < N; i++) {
    for (const c of [idx(i, 0, N), idx(i, N - 1, N), idx(0, i, N), idx(N - 1, i, N)]) {
      if (pocket.cellType[c] === CELL_FLOOR && !ringFloor.has(c)) issues.push('pocket_ring_leak');
    }
  }
  return issues;
}

export { collectRoomCells };
