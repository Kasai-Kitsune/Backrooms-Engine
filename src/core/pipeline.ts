// Super-chunk generation pipeline: plan -> dressing -> stairs links -> errors -> links checked ->
// validation; invalid attempts regenerate with a new plan sub-seed.
import { config, kitById } from './data';
import { createDressingSession } from './dressing';
import { applyErrors, computeErrorBudget } from './errors';
import type { AreaFields } from './fields';
import { chunkKey, floorDiv, mod } from './geometry';
import { Rng, hashParts } from './rng';
import { buildScPlan } from './plan/scPlan';
import { extractPassages } from './plan/grid';
import { pocketIdOf } from './pockets';
import { chunkStable } from './stability';
import { validateSuperChunk } from './validation';
import {
  CELL_FLOOR,
  type ActorSlotRecord,
  type Dressing,
  type EntryPoint,
  type ErrorBudget,
  type ErrorRecord,
  type LinkEnd,
  type Pocket,
  type PocketLink,
  type PocketSpec,
  type SiteInstance,
  type SuperChunk,
  type SuperChunkPlan,
  type SuperChunkStats,
  type ValidationIssue,
} from './types';

export interface PipelineDeps {
  worldSeed: number;
  fields: AreaFields;
  sites: SiteInstance[];
  entries: EntryPoint[];
  applyErrors: boolean;
  errorRateScale: number;
  createPocket: (spec: PocketSpec) => Pocket | null;
}

function checkEnd(end: LinkEnd, label: string, plan: SuperChunkPlan, pockets: Map<string, Pocket>, issues: string[]): void {
  if (end.space === 'world') {
    if (end.sx !== plan.sx || end.sy !== plan.sy) {
      issues.push(`${label}:foreign_world`);
      return;
    }
    for (const c of end.trigger) {
      if (c < 0 || c >= 16384 || plan.cellType[c] !== CELL_FLOOR || plan.roomId[c] < 0) {
        issues.push(`${label}:trigger_blocked@${c % 128},${(c / 128) | 0}`);
      }
    }
    for (const c of end.arrive) {
      if (c < 0 || c >= 16384 || plan.cellType[c] !== CELL_FLOOR || plan.roomId[c] < 0) {
        issues.push(`${label}:arrive_blocked@${c % 128},${(c / 128) | 0}`);
      }
    }
  } else {
    const p = pockets.get(end.pocketId ?? '');
    if (!p) {
      issues.push(`${label}:pocket_missing`);
      return;
    }
    const n = p.size;
    for (const c of end.trigger) {
      if (c < 0 || c >= n * n || p.cellType[c] !== CELL_FLOOR) issues.push(`${label}:pocket_trigger_blocked`);
    }
    for (const c of end.arrive) {
      if (c < 0 || c >= n * n || p.cellType[c] !== CELL_FLOOR || p.roomId[c] < 0) issues.push(`${label}:pocket_arrive_blocked`);
    }
  }
}

/** Resolve a link's sockets against the final plan and the pocket it points to. */
export function validateLinkCells(link: PocketLink, plan: SuperChunkPlan, pockets: Map<string, Pocket>): string[] {
  const issues: string[] = [];
  if (!link.a.trigger.length || !link.a.arrive.length || !link.b.trigger.length || !link.b.arrive.length) {
    issues.push('empty_socket');
  }
  checkEnd(link.a, 'a', plan, pockets, issues);
  checkEnd(link.b, 'b', plan, pockets, issues);
  return issues;
}

export function computeStats(plan: SuperChunkPlan, dressing: Dressing, errors: ErrorRecord[]): SuperChunkStats {
  const functions: SuperChunkStats['functions'] = {};
  for (const r of plan.rooms) functions[r.fn] = (functions[r.fn] ?? 0) + 1;
  const degree = new Int16Array(plan.rooms.length);
  let doors = 0;
  let openings = 0;
  for (const p of plan.passages) {
    degree[p.a]++;
    degree[p.b]++;
    if (p.kind === 'door') doors++;
    else openings++;
  }
  const openRooms = plan.rooms.filter((r) => !r.tags?.includes('sealed'));
  const deadEnds = openRooms.filter((r) => degree[r.id] === 1).length;
  const openTotal = openRooms.filter((r) => degree[r.id] >= 0).length;
  return {
    rooms: plan.rooms.length,
    functions,
    doors,
    openings,
    deadEnds,
    deadEndRatio: openTotal ? deadEnds / openTotal : 0,
    seams: plan.seams.length,
    fixtures: dressing.fixtures.length,
    deadFixtures: dressing.fixtures.filter((f) => f.state === 'dead').length,
    props: dressing.props.length,
    minorErrors: errors.filter((e) => e.severity === 'minor').length,
    majorErrors: errors.filter((e) => e.severity === 'major').length,
  };
}

export function generateSuperChunk(deps: PipelineDeps, sx: number, sy: number): SuperChunk {
  const maxAttempts = Math.max(1, config.plan.maxAttempts);
  let last: SuperChunk | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const plan = buildScPlan({
      worldSeed: deps.worldSeed,
      sx,
      sy,
      attempt,
      fields: deps.fields,
      sites: deps.sites,
      entries: deps.entries,
    });
    const kit = kitById(plan.kit);
    const kitMix = plan.kitMix ? kitById(plan.kitMix.kit) : null;

    // ---- Dressing ----
    const session = createDressingSession({
      kind: 'sc',
      size: plan.size,
      cellType: plan.cellType,
      roomId: plan.roomId,
      rooms: plan.rooms,
      reserved: plan.reserved,
      kit,
      mixKit: kitMix,
      mix: plan.kitMix?.mix ?? 0,
      decay: plan.fields.decay,
      rngSeed: hashParts(plan.baseSeed, 'props', attempt),
    });

    // ---- Stairwell links to same-kit pockets ----
    const links: PocketLink[] = [];
    const pockets = new Map<string, Pocket>();
    const createPocket = (spec: PocketSpec): Pocket | null => {
      const p = deps.createPocket(spec);
      if (p) pockets.set(p.id, p);
      return p;
    };
    const flightRng = new Rng(hashParts(plan.seed, 'flights'));
    session.stairs.forEach((st, i) => {
      const baseSpec = {
        sx,
        sy,
        attempt,
        seq: 200 + i,
        kit: plan.kit,
        size: config.pockets.defaultSize,
        salt: `stairs${i}`,
      };
      const spec: PocketSpec = { id: pocketIdOf(baseSpec), ...baseSpec };
      const pocket = createPocket(spec);
      if (!pocket) return;
      links.push({
        id: `L:${sx},${sy},${attempt}:stairs:${i}`,
        kind: 'stairs',
        a: { space: 'world', sx, sy, trigger: st.trigger, arrive: [st.arrive], roomId: st.roomId },
        b: { space: 'pocket', pocketId: pocket.id, trigger: pocket.returnCells, arrive: [pocket.arriveCell], roomId: pocket.returnRoomId },
        flights: flightRng.chance(0.35) ? 2 : 1,
        label: 'stairwell',
      });
    });

    // ---- Errors (placed last) ----
    const actorSlots: ActorSlotRecord[] = [];
    let errors: ErrorRecord[] = [];
    let budget: ErrorBudget;
    if (deps.applyErrors) {
      const res = applyErrors({
        worldSeed: deps.worldSeed,
        sx,
        sy,
        attempt,
        plan,
        kit,
        kitMix,
        session,
        links,
        entries: deps.entries,
        errorRateScale: deps.errorRateScale,
        createPocket,
        actorSlots,
      });
      errors = res.errors;
      budget = res.budget;
    } else {
      budget = computeErrorBudget(plan, kit, deps.entries, session.roomCells, 0);
    }

    plan.passages = extractPassages(plan.cellType, plan.roomId, plan.size, 'p');
    const { dressing } = session.finish();

    // ---- Resolve every link before the plan is used ----
    const linkIssues = new Map<string, string[]>();
    for (const link of links) linkIssues.set(link.id, validateLinkCells(link, plan, pockets));

    // ---- Validation ----
    const validation = validateSuperChunk({
      plan,
      errors,
      budget,
      links,
      linkIssues,
      entries: deps.entries,
      dressing,
    });

    // ---- Chunk stability (16 chunks, 90% / 10% by default) ----
    const stabKit = kitById(plan.fields.kit);
    const stableChunks: boolean[] = [];
    for (let ly = 0; ly < 4; ly++) {
      for (let lx = 0; lx < 4; lx++) {
        stableChunks.push(chunkStable(deps.worldSeed, sx * 4 + lx, sy * 4 + ly, stabKit.stability.stableFraction));
      }
    }

    const pocketIds = [...pockets.keys()];
    const sc: SuperChunk = {
      ...plan,
      dressing,
      links,
      errors,
      actorSlots,
      errorBudget: budget,
      validation: { ok: validation.ok, issues: validation.issues, attempts: attempt + 1 },
      copyDepth: plan.copy.copyDepth,
      entrySite: !!plan.site?.entry,
      pocketIds,
      stableChunks,
      stats: computeStats(plan, dressing, errors),
    };
    last = sc;
    if (validation.ok) return sc;
  }

  // All attempts failed validation: return the last result, flagged, so callers can inspect it.
  if (last) {
    const fatal: ValidationIssue[] = last.validation.issues.filter((i) => i.severity === 'fatal');
    last.validation.ok = false;
    if (!fatal.length) last.validation.issues.push({ code: 'exhausted', severity: 'fatal', message: 'No valid attempt.' });
    return last;
  }
  throw new Error(`Failed to generate super-chunk ${sx},${sy}`);
}

export { chunkKey, floorDiv, mod };
