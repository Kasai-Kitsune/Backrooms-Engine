// Plan validation: reachability, leaks, links, budgets and buffer radii.
// A failed validation sends the super-chunk back to planning with a new plan sub-seed.
import { config } from './data';
import { distToEntries } from './fields';
import { floorDiv } from './geometry';
import { countFloor, floodFloor, isBoundaryCell } from './plan/grid';
import {
  CELL_FLOOR,
  type Dressing,
  type EntryPoint,
  type ErrorBudget,
  type ErrorRecord,
  type PocketLink,
  type SuperChunkPlan,
  type ValidationIssue,
} from './types';

export interface ValidateInput {
  plan: SuperChunkPlan;
  errors: ErrorRecord[];
  budget: ErrorBudget;
  links: PocketLink[];
  linkIssues: Map<string, string[]>;
  entries: readonly EntryPoint[];
  dressing: Dressing;
  poolHallRequired?: boolean;
}

const N = 128;

export function validateSuperChunk(inp: ValidateInput): { ok: boolean; issues: ValidationIssue[] } {
  const { plan, errors, budget, links, linkIssues, entries } = inp;
  const issues: ValidationIssue[] = [];
  const fatal = (code: string, message: string) => issues.push({ code, severity: 'fatal', message });
  const warn = (code: string, message: string) => issues.push({ code, severity: 'warn', message });
  const ct = plan.cellType;
  const rid = plan.roomId;

  // ---- Boundary: only registered seam cells may be floor on the outer ring ----
  const seamCells = new Set<number>();
  for (const s of plan.seams) for (const c of s.cells) seamCells.add(c);
  for (let c = 0; c < N * N; c++) {
    if (!isBoundaryCell(c, N)) continue;
    if (ct[c] === CELL_FLOOR && !seamCells.has(c)) {
      fatal('boundary_leak', `Boundary cell ${c % N},${(c / N) | 0} is floor but not a seam doorway.`);
      break;
    }
  }

  // ---- Seams must exist and connect ----
  for (const s of plan.seams) {
    for (const c of s.cells) {
      if (ct[c] !== CELL_FLOOR) fatal('seam_missing', `Seam doorway cell ${c % N},${(c / N) | 0} is not floor.`);
    }
    for (const c of s.inward) {
      if (ct[c] !== CELL_FLOOR) fatal('seam_blocked', `Seam approach cell ${c % N},${(c / N) | 0} is blocked.`);
    }
  }
  if (!plan.seams.length) fatal('seam_missing', 'Super-chunk has no seam doorways.');

  // ---- Sealed rooms (tagged omit errors) ----
  const sealedRooms = new Set<number>();
  for (const e of errors) {
    if (e.variant === 'omit_sealed_room' && typeof e.params.sealedRoomId === 'number') sealedRooms.add(e.params.sealedRoomId);
  }

  // ---- Reachability ----
  const totalFloor = countFloor(ct);
  const starts = plan.seams.flatMap((s) => s.cells);
  const flood = floodFloor(ct, rid, N, starts);
  if (flood.count < totalFloor) {
    let untagged = 0;
    for (let c = 0; c < N * N; c++) {
      if (ct[c] !== CELL_FLOOR || flood.visited[c]) continue;
      if (!sealedRooms.has(rid[c])) untagged++;
    }
    if (untagged > 0) {
      fatal('unreachable', `${untagged} floor cells are cut off from the seam doorways without a tagged omit error.`);
    }
  } else {
    // A sealed room that is still reachable means the seal did not hold.
    for (const roomId of sealedRooms) {
      const cells = [];
      for (let c = 0; c < N * N; c++) if (ct[c] === CELL_FLOOR && rid[c] === roomId) cells.push(c);
      if (cells.some((c) => flood.visited[c])) {
        fatal('sealed_room_leak', `Sealed room ${roomId} is still reachable.`);
      }
    }
  }

  // ---- Room reference integrity ----
  const roomIds = new Set(plan.rooms.map((r) => r.id));
  const dangling = new Set<string>();
  for (let c = 0; c < N * N; c++) {
    const r = rid[c];
    if (r >= 0 && !roomIds.has(r)) dangling.add(`cell:${r}`);
  }
  for (const f of inp.dressing.fixtures) if (f.roomId >= 0 && !roomIds.has(f.roomId)) dangling.add(`fixture:${f.roomId}`);
  for (const p of inp.dressing.props) if (p.roomId >= 0 && !roomIds.has(p.roomId)) dangling.add(`prop:${p.roomId}`);
  for (const e of errors) if (e.roomId !== undefined && !roomIds.has(e.roomId)) dangling.add(`error:${e.roomId}`);
  for (const l of links) {
    for (const end of [l.a, l.b]) if (end.roomId !== undefined && !roomIds.has(end.roomId)) dangling.add(`link:${end.roomId}`);
  }
  if (dangling.size) {
    fatal('room_ref_invalid', `References to missing rooms: ${[...dangling].sort().join(', ')}.`);
  }

  // ---- Links ----
  for (const link of links) {
    const list = linkIssues.get(link.id) ?? [];
    if (!list.length) continue;
    if (link.taggedError) {
      warn('tagged_link_issue', `${link.id}: ${list.join('; ')}`);
    } else {
      fatal('link_unresolved', `${link.id}: ${list.join('; ')}`);
    }
  }
  const linkIds = new Set<string>();
  for (const l of links) {
    if (linkIds.has(l.id)) fatal('link_duplicate', `Duplicate link id ${l.id}.`);
    linkIds.add(l.id);
  }

  // ---- Budget limits ----
  const minors = errors.filter((e) => e.severity === 'minor').length;
  const majors = errors.filter((e) => e.severity === 'major').length;
  if (minors > budget.minorAllowed) fatal('budget_minor', `Minor errors ${minors} exceed budget ${budget.minorAllowed}.`);
  if (majors > budget.majorAllowed) fatal('budget_major', `Major errors ${majors} exceed budget ${budget.majorAllowed}.`);
  const majorPerChunk = new Map<string, number>();
  for (const e of errors) {
    const key = `${e.chunk[0]},${e.chunk[1]}`;
    if (e.severity === 'major') majorPerChunk.set(key, (majorPerChunk.get(key) ?? 0) + 1);
  }
  for (const [key, n] of majorPerChunk) {
    if (n > 1) fatal('major_per_chunk', `Chunk ${key} holds ${n} major errors.`);
  }

  // ---- Entry buffers ----
  for (const e of errors) {
    const dist = distToEntries(entries, e.gx + 0.5, e.gy + 0.5);
    const radius = e.severity === 'major' ? config.errors.noMajorRadius : config.errors.noErrorRadius;
    if (dist < radius) {
      fatal('error_in_buffer', `Error ${e.id} (${e.variant}) sits ${dist.toFixed(1)} m from an entry point (min ${radius} m).`);
    }
    if (e.chunk[0] !== floorDiv(e.gx, 32) || e.chunk[1] !== floorDiv(e.gy, 32)) {
      fatal('error_chunk_mismatch', `Error ${e.id} has a wrong chunk coordinate.`);
    }
  }

  // ---- Dressing sanity (floor props that are not fused must sit on their room floor) ----
  for (const p of inp.dressing.props) {
    if (p.place !== 'floor' || p.tag === 'fuse') continue;
    let bad = 0;
    for (let yy = p.y; yy < p.y + p.h; yy++) {
      for (let xx = p.x; xx < p.x + p.w; xx++) {
        if (xx < 0 || yy < 0 || xx >= N || yy >= N) {
          bad++;
          continue;
        }
        const c = yy * N + xx;
        if (ct[c] !== CELL_FLOOR || rid[c] !== p.roomId) bad++;
      }
    }
    if (bad > 0) warn('prop_overlap', `Prop ${p.id} (${p.defId}) overlaps ${bad} non-floor cells.`);
  }

  // ---- Stats-derived warnings ----
  const degrees = new Int16Array(plan.rooms.length);
  for (const p of plan.passages) {
    degrees[p.a]++;
    degrees[p.b]++;
  }
  const deadEnds = plan.rooms.filter((r) => degrees[r.id] === 1).length;
  if (plan.rooms.length >= 6 && deadEnds / plan.rooms.length > 0.3) {
    warn('dead_end_ratio', `${deadEnds}/${plan.rooms.length} rooms are dead ends.`);
  }

  if (inp.poolHallRequired && !plan.rooms.some((r) => r.fn === 'pool_hall')) {
    fatal('pool_hall_missing', 'Pocket kit pool_rooms has no pool_hall room.');
  }

  return { ok: !issues.some((i) => i.severity === 'fatal'), issues };
}

/** Validate the floor grid of a pocket: single connected component from the return portal, no ring leaks. */
export function validatePocketGrid(pocket: {
  size: number;
  cellType: Uint8Array;
  roomId: Int16Array;
  returnCells: number[];
}): string[] {
  const issues: string[] = [];
  const n = pocket.size;
  const total = countFloor(pocket.cellType);
  const flood = floodFloor(pocket.cellType, pocket.roomId, n, [pocket.returnCells[0]]);
  if (flood.count !== total) issues.push(`pocket_unreachable:${total - flood.count}`);
  const allowed = new Set(pocket.returnCells);
  for (let c = 0; c < n * n; c++) {
    if (!isBoundaryCell(c, n)) continue;
    if (pocket.cellType[c] === CELL_FLOOR && !allowed.has(c)) {
      issues.push('pocket_ring_leak');
      break;
    }
  }
  for (const c of pocket.returnCells) {
    if (pocket.cellType[c] !== CELL_FLOOR) issues.push('pocket_return_missing');
  }
  return issues;
}
