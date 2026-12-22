// Builds the base plan for one super-chunk attempt: template copy -> bad-copy mutations -> seams
// -> site stamp -> derived passages. Dressing, links and errors are added by later stages.
import { config, errorsData, kitById } from '../data';
import type { AreaFields } from '../fields';
import { hashParts, Rng } from '../rng';
import {
  type EntryPoint,
  type SiteInstance,
  type SuperChunkPlan,
  type TemplateMutation,
} from '../types';
import { refreshPassages, refreshRooms } from './grid';
import { applyCopyMutation } from './mutate';
import { stampSeams } from './seams';
import { getTemplate } from './template';
import { siteAt, stampThresholdSite } from '../sites';

export interface PlanBuildInput {
  worldSeed: number;
  sx: number;
  sy: number;
  attempt: number;
  fields: AreaFields;
  sites: readonly SiteInstance[];
  entries: readonly EntryPoint[];
  errorRateScale?: number;
}

/** Copy depth = distance in super-chunks from the nearest entry point. */
export function copyDepthFor(sx: number, sy: number, entries: readonly Pick<EntryPoint, 'x' | 'y'>[]): number {
  if (!entries.length) return 0;
  const cx = sx * 128 + 64;
  const cy = sy * 128 + 64;
  let best = Infinity;
  for (const e of entries) {
    const dx = cx - e.x;
    const dy = cy - e.y;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < best) best = d;
  }
  return Math.max(0, Math.round(best / 128));
}

export function buildScPlan(inp: PlanBuildInput): SuperChunkPlan {
  const { worldSeed, sx, sy, attempt, fields, sites, entries } = inp;
  const kitCfg = config.plan;
  const baseSeed = hashParts(worldSeed, 'sc', sx, sy);
  const seed = hashParts(baseSeed, 'plan', attempt);
  const rng = new Rng(seed);
  const cx = sx * 128 + 64;
  const cy = sy * 128 + 64;
  const area = fields.sample(cx, cy);
  const site = siteAt(sites, sx, sy);

  const kitId = site ? 'common_backrooms' : area.kit;
  const kit = kitById(kitId);
  const kitMix = site ? null : area.blend;

  const copyDepth = site ? 0 : copyDepthFor(sx, sy, entries);
  const templateIndex = site ? 0 : fields.templateIndex(kitId, cx, cy, kitCfg.templatesPerKit);
  const densityT = site ? 0.35 : area.densityBucket;

  const template = getTemplate(worldSeed, {
    kind: 'sc',
    size: 128,
    kitId,
    templateIndex,
    densityT,
  });

  const plan: SuperChunkPlan = {
    sx,
    sy,
    seed,
    baseSeed,
    attempt,
    size: 128,
    cellType: template.cellType.slice(),
    roomId: template.roomId.slice(),
    rooms: template.rooms.map((r) => ({
      ...r,
      tags: undefined,
      materialOverride: undefined,
      ceilingOverride: undefined,
      siteId: undefined,
    })),
    seams: [],
    reserved: [],
    copy: {
      templateIndex,
      templateKey: template.key,
      copyDepth,
      mutations: [],
      mutationDetails: [],
    },
    kit: kitId,
    kitMix,
    fields: area,
    passages: [],
    passageOverrides: [],
    materialFamily: {
      lower: area.material.lower,
      upper: area.material.upper,
      blend: area.material.blend,
    },
  };

  // ---- Bad-copy mutations: more as copy depth rises ----
  if (!site) {
    const perStep = Math.max(1, errorsData.mutationsPerDepthStep);
    const count = Math.min(errorsData.maxMutations, Math.floor(copyDepth / perStep));
    const kinds = Object.keys(errorsData.mutationWeights) as TemplateMutation[];
    // Draw without replacement: each kind is used at most once per super-chunk.
    const saved: Array<[string, number]> = [];
    for (let i = 0; i < count; i++) {
      const kind = rng.weighted(kinds, (k) => errorsData.mutationWeights[k] ?? 0);
      if (!kind) break;
      saved.push([kind, errorsData.mutationWeights[kind] ?? 0]);
      errorsData.mutationWeights[kind] = 0;
      const detail = applyCopyMutation(plan, kind, rng, kit);
      plan.copy.mutations.push(kind);
      plan.copy.mutationDetails.push(detail ?? `${kind}:skipped`);
    }
    for (const [k, w] of saved) errorsData.mutationWeights[k] = w;
    if (plan.copy.mutations.length) refreshRooms(plan);
  }

  // ---- Seams on world-shared border coordinates ----
  stampSeams(plan, worldSeed);

  // ---- Site stamp (entry chamber) and attachment through its sockets ----
  if (site) {
    stampThresholdSite(plan, site);
  }

  refreshRooms(plan);
  refreshPassages(plan);
  return plan;
}
