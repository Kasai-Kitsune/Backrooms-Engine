// World: the public engine entry point. Streams super-chunks, cuts them into chunks, applies
// deltas, runs the line-of-sight gate, resolves pocket links and exports graphs and sound sources.
import { config, kitById } from './data';
import { AreaFields } from './fields';
import { chunkKey, floorDiv, idx, mod } from './geometry';
import { generatePocket, parsePocketId, validatePocket } from './pockets';
import { generateSuperChunk } from './pipeline';
import { DeltaStore, LIGHT_SWAPS, ObservationTracker, chunkStable } from './stability';
import type { CameraView } from './stability-types';
import { buildWorldGraph, type GraphOptions } from './graph';
import { Rng, hashParts, resolveSeed } from './rng';
import { planSites } from './sites';
import { collectRoomCells, countFloor, floodFloor, isBoundaryCell } from './plan/grid';
import {
  CELL_FLOOR,
  CELL_WALL,
  type CellType,
  type ChunkView,
  type EntryPoint,
  type ErrorRecord,
  type LinkEnd,
  type Pocket,
  type PocketLink,
  type PocketSpec,
  type SiteInstance,
  type SoundSourceWorld,
  type SpaceRef,
  type SuperChunk,
  type UnstableChange,
  type WorldGraph,
} from './types';

export interface WorldOptions {
  seed: number | string;
  entryMode?: 'canonical' | 'per-run';
  /** Turn the error layer off (layout is unchanged; used to judge presentation without errors). */
  applyErrors?: boolean;
  /** Playtest tuning: scales the error budget only. Layout, dressing and stability are unchanged. */
  errorRateScale?: number;
  cacheSize?: number;
}

export interface CellInfo {
  type: CellType;
  roomId: number;
  sx: number;
  sy: number;
  lx: number;
  ly: number;
  solid: boolean;
}

export interface TriggerResult {
  linkId: string;
  link: PocketLink;
  destSpace: SpaceRef;
  destCell: number;
  destWorld?: { sx: number; sy: number; cell: number };
}

export interface UnstableStepResult {
  cx: number;
  cy: number;
  change: UnstableChange;
}

interface LinkRecord {
  sx: number;
  sy: number;
  link: PocketLink;
}

const VIEW_RADIUS = 96;

export class World {
  readonly seed: number;
  readonly seedLabel: string;
  readonly entryMode: 'canonical' | 'per-run';
  readonly applyErrors: boolean;
  readonly errorRateScale: number;
  readonly sites: SiteInstance[];
  readonly entries: EntryPoint[];
  readonly fields: AreaFields;
  readonly deltas = new DeltaStore();
  readonly observation = new ObservationTracker();
  private readonly cacheSize: number;
  private readonly scCache = new Map<string, SuperChunk>();
  private readonly pocketCache = new Map<string, Pocket>();
  private readonly chunkCache = new Map<string, ChunkView>();
  private readonly gridOverride = new Map<string, { type: CellType; roomId: number }>();
  private overrideRev = 0;
  private readonly linkIndex = new Map<string, LinkRecord>();
  private readonly triggerIndex = new Map<string, { linkId: string; end: 'a' | 'b' }>();
  private readonly scLinkIds = new Map<string, string[]>();
  private readonly scTriggerKeys = new Map<string, string[]>();
  private readonly errorLog = new Map<string, ErrorRecord>();
  private readonly scErrorIds = new Map<string, string[]>();

  constructor(opts: WorldOptions) {
    this.seedLabel = String(opts.seed);
    this.seed = resolveSeed(opts.seed);
    this.entryMode = opts.entryMode ?? 'canonical';
    this.applyErrors = opts.applyErrors ?? true;
    this.errorRateScale = opts.errorRateScale ?? 1;
    this.cacheSize = opts.cacheSize ?? 24;
    const planned = planSites(this.entryMode);
    this.sites = planned.sites;
    this.entries = planned.entries;
    this.fields = new AreaFields(this.seed, this.entries.map((e) => ({ x: e.x, y: e.y })));
  }

  private readonly obsWorld: {
    cellTypeAt(gx: number, gy: number): number;
    chunkStable(cx: number, cy: number): boolean;
  } = {
    cellTypeAt: (gx, gy) => this.cellTypeAt(gx, gy),
    chunkStable: (cx, cy) => this.chunkStable(cx, cy),
  };

  /* ---------------- super-chunks ---------------- */

  getSuperChunk(sx: number, sy: number): SuperChunk {
    const key = `${sx},${sy}`;
    const hit = this.scCache.get(key);
    if (hit) {
      this.scCache.delete(key);
      this.scCache.set(key, hit);
      return hit;
    }
    const sc = generateSuperChunk(
      {
        worldSeed: this.seed,
        fields: this.fields,
        sites: this.sites,
        entries: this.entries,
        applyErrors: this.applyErrors,
        errorRateScale: this.errorRateScale,
        createPocket: (spec) => this.ensurePocket(spec),
      },
      sx,
      sy,
    );
    this.scCache.set(key, sc);
    if (this.scCache.size > this.cacheSize) {
      const first = this.scCache.keys().next().value;
      if (first !== undefined) this.scCache.delete(first);
    }
    this.registerSuperChunk(sc);
    return sc;
  }

  /** Return a cached super-chunk without generating one (null when it is not loaded). */
  peekSuperChunk(sx: number, sy: number): SuperChunk | null {
    return this.scCache.get(`${sx},${sy}`) ?? null;
  }

  /**
   * Take in a super-chunk generated elsewhere (for example by a worker) and make it the cached
   * plan for its coordinates: its trigger, link and error indexes replace any older record.
   * Plans are pure functions of the world options, so a worker result equals a local result.
   */
  adoptSuperChunk(sc: SuperChunk): SuperChunk {
    const key = `${sc.sx},${sc.sy}`;
    const existing = this.scCache.get(key);
    if (existing && existing.seed === sc.seed && existing.attempt === sc.attempt) {
      // Same plan: keep the instance already known to callers and refresh its cache order.
      this.scCache.delete(key);
      this.scCache.set(key, existing);
      return existing;
    }
    this.scCache.set(key, sc);
    while (this.scCache.size > this.cacheSize) {
      const first = this.scCache.keys().next().value;
      if (first === undefined) break;
      this.scCache.delete(first);
    }
    this.registerSuperChunk(sc);
    return sc;
  }

  private registerSuperChunk(sc: SuperChunk): void {
    const sk = `${sc.sx},${sc.sy}`;
    // Drop link indexes of an older attempt of this super-chunk.
    for (const key of this.scTriggerKeys.get(sk) ?? []) this.triggerIndex.delete(key);
    for (const id of this.scLinkIds.get(sk) ?? []) this.linkIndex.delete(id);
    const trigKeys: string[] = [];
    const linkIds: string[] = [];
    const indexEnd = (link: PocketLink, end: 'a' | 'b', ref: LinkEnd): void => {
      const spaceKey = ref.space === 'world' ? `w:${ref.sx},${ref.sy}` : `p:${ref.pocketId}`;
      for (const c of ref.trigger) {
        const k = `${spaceKey}:${c}`;
        this.triggerIndex.set(k, { linkId: link.id, end });
        trigKeys.push(k);
      }
    };
    for (const link of sc.links) {
      this.linkIndex.set(link.id, { sx: sc.sx, sy: sc.sy, link });
      linkIds.push(link.id);
      indexEnd(link, 'a', link.a);
      indexEnd(link, 'b', link.b);
    }
    this.scTriggerKeys.set(sk, trigKeys);
    this.scLinkIds.set(sk, linkIds);

    // Error log replaces the records of this super-chunk.
    for (const id of this.scErrorIds.get(sk) ?? []) this.errorLog.delete(id);
    const ids: string[] = [];
    for (const e of sc.errors) {
      this.errorLog.set(e.id, e);
      ids.push(e.id);
    }
    this.scErrorIds.set(sk, ids);
  }

  /* ---------------- pockets & links ---------------- */

  ensurePocket(spec: PocketSpec): Pocket | null {
    const hit = this.pocketCache.get(spec.id);
    if (hit) return hit;
    const pocket = generatePocket(this.seed, spec);
    if (!pocket) return null;
    if (validatePocket(pocket).length) return null;
    this.pocketCache.set(pocket.id, pocket);
    if (this.pocketCache.size > 64) {
      const first = this.pocketCache.keys().next().value;
      if (first !== undefined) this.pocketCache.delete(first);
    }
    return pocket;
  }

  getPocket(id: string): Pocket | null {
    const hit = this.pocketCache.get(id);
    if (hit) return hit;
    const spec = parsePocketId(id);
    if (!spec) return null;
    return this.ensurePocket(spec);
  }

  getLink(linkId: string): PocketLink | null {
    return this.linkIndex.get(linkId)?.link ?? null;
  }

  /** Resolve a link against live plans. Checks both sockets and the pocket it points to. */
  resolveLink(linkId: string): { id: string; ok: boolean; issues: string[]; link: PocketLink | null } {
    const rec = this.linkIndex.get(linkId);
    if (!rec) return { id: linkId, ok: false, issues: ['link_unknown'], link: null };
    const link = rec.link;
    const issues: string[] = [];
    const sc = this.getSuperChunk(rec.sx, rec.sy);
    const ends: Array<['a' | 'b', LinkEnd]> = [
      ['a', link.a],
      ['b', link.b],
    ];
    for (const [label, end] of ends) {
      if (end.space === 'world') {
        if (end.sx !== rec.sx || end.sy !== rec.sy) issues.push(`${label}:foreign_world`);
        for (const c of end.trigger) {
          if (c < 0 || c >= 16384 || sc.cellType[c] !== CELL_FLOOR || sc.roomId[c] < 0) issues.push(`${label}:trigger_blocked`);
        }
        for (const c of end.arrive) {
          if (c < 0 || c >= 16384 || sc.cellType[c] !== CELL_FLOOR || sc.roomId[c] < 0) issues.push(`${label}:arrive_blocked`);
        }
      } else {
        const p = this.getPocket(end.pocketId ?? '');
        if (!p) {
          issues.push(`${label}:pocket_missing`);
          continue;
        }
        for (const c of end.trigger) if (c < 0 || c >= p.size * p.size || p.cellType[c] !== CELL_FLOOR) issues.push(`${label}:pocket_trigger_blocked`);
        for (const c of end.arrive) if (c < 0 || c >= p.size * p.size || p.cellType[c] !== CELL_FLOOR || p.roomId[c] < 0) issues.push(`${label}:pocket_arrive_blocked`);
        if (p.returnCells.length !== end.trigger.length) issues.push(`${label}:return_socket_mismatch`);
      }
    }
    return { id: linkId, ok: issues.length === 0, issues, link };
  }

  private resolveTriggerKey(key: string): TriggerResult | null {
    const entry = this.triggerIndex.get(key);
    if (!entry) return null;
    const rec = this.linkIndex.get(entry.linkId);
    if (!rec) return null;
    const link = rec.link;
    if (entry.end === 'b' && link.oneWay) return null;
    const dest = entry.end === 'a' ? link.b : link.a;
    const destCell = dest.arrive[0];
    if (destCell === undefined) return null;
    const destSpace: SpaceRef = dest.space === 'pocket' ? { kind: 'pocket', pocketId: dest.pocketId! } : { kind: 'world' };
    return {
      linkId: link.id,
      link,
      destSpace,
      destCell,
      destWorld: dest.space === 'world' ? { sx: dest.sx!, sy: dest.sy!, cell: destCell } : undefined,
    };
  }

  findTriggerWorld(sx: number, sy: number, localCell: number): TriggerResult | null {
    return this.resolveTriggerKey(`w:${sx},${sy}:${localCell}`);
  }

  findTriggerPocket(pocketId: string, cell: number): TriggerResult | null {
    return this.resolveTriggerKey(`p:${pocketId}:${cell}`);
  }

  /* ---------------- chunks & cells ---------------- */

  cellTypeAt(gx: number, gy: number): CellType {
    const ov = this.gridOverride.get(`${gx},${gy}`);
    if (ov) return ov.type;
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    const sc = this.getSuperChunk(sx, sy);
    return sc.cellType[(gy - sy * 128) * 128 + (gx - sx * 128)] as CellType;
  }

  roomIdAt(gx: number, gy: number): number {
    const ov = this.gridOverride.get(`${gx},${gy}`);
    if (ov) return ov.roomId;
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    const sc = this.getSuperChunk(sx, sy);
    return sc.roomId[(gy - sy * 128) * 128 + (gx - sx * 128)];
  }

  cellAt(gx: number, gy: number): CellInfo {
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    const lx = gx - sx * 128;
    const ly = gy - sy * 128;
    const ov = this.gridOverride.get(`${gx},${gy}`);
    if (ov) return { type: ov.type, roomId: ov.roomId, sx, sy, lx, ly, solid: ov.type !== CELL_FLOOR };
    const sc = this.getSuperChunk(sx, sy);
    const c = ly * 128 + lx;
    const type = sc.cellType[c] as CellType;
    return { type, roomId: sc.roomId[c], sx, sy, lx, ly, solid: type !== CELL_FLOOR };
  }

  getChunkAtCell(gx: number, gy: number): { cx: number; cy: number; sx: number; sy: number; lx: number; ly: number; cell: number } {
    const cx = floorDiv(gx, 32);
    const cy = floorDiv(gy, 32);
    const sx = floorDiv(cx, 4);
    const sy = floorDiv(cy, 4);
    return { cx, cy, sx, sy, lx: gx - sx * 128, ly: gy - sy * 128, cell: (gy - sy * 128) * 128 + (gx - sx * 128) };
  }

  chunkStable(cx: number, cy: number): boolean {
    const sx = floorDiv(cx, 4);
    const sy = floorDiv(cy, 4);
    const area = this.fields.sample(sx * 128 + 64, sy * 128 + 64);
    const kit = kitById(area.kit);
    return chunkStable(this.seed, cx, cy, kit.stability.stableFraction);
  }

  private invalidateChunk(key: string): void {
    this.chunkCache.delete(key);
  }

  /** Materialize a 32 m chunk from its super-chunk plan and apply its deltas. */
  getChunk(cx: number, cy: number): ChunkView {
    const key = chunkKey(cx, cy);
    const hit = this.chunkCache.get(key);
    if (hit) {
      this.chunkCache.delete(key);
      this.chunkCache.set(key, hit);
      return hit;
    }
    const sx = floorDiv(cx, 4);
    const sy = floorDiv(cy, 4);
    const lx = mod(cx, 4);
    const ly = mod(cy, 4);
    const sc = this.getSuperChunk(sx, sy);
    const ox = lx * 32;
    const oy = ly * 32;

    const ct = new Uint8Array(1024);
    const rid = new Int16Array(1024);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const src = (oy + y) * 128 + (ox + x);
        ct[y * 32 + x] = sc.cellType[src];
        rid[y * 32 + x] = sc.roomId[src];
      }
    }

    const delta = this.deltas.get(key);
    const fixtures = sc.dressing.fixtures
      .filter((f) => f.x >= ox && f.x < ox + 32 && f.y >= oy && f.y < oy + 32)
      .map((f) => ({ ...f }));
    let props = sc.dressing.props
      .filter((p) => p.x >= ox && p.x < ox + 32 && p.y >= oy && p.y < oy + 32)
      .map((p) => ({ ...p, meta: p.meta ? { ...p.meta } : undefined }));
    const wears = sc.dressing.wears
      .filter((w) => {
        const x = w.cell % 128;
        const y = (w.cell / 128) | 0;
        return x >= ox && x < ox + 32 && y >= oy && y < oy + 32;
      })
      .map((w) => ({ ...w }));
    const links = sc.links.filter((l) => {
      const worldEnd = l.a.space === 'world' ? l.a : l.b.space === 'world' ? l.b : null;
      if (!worldEnd || worldEnd.sx !== sx || worldEnd.sy !== sy) return false;
      return worldEnd.trigger.some((c) => {
        const x = c % 128;
        const y = (c / 128) | 0;
        return x >= ox && x < ox + 32 && y >= oy && y < oy + 32;
      });
    });

    if (delta) {
      for (const ch of delta.changes) {
        if (ch.kind === 'bulb_swap') {
          const f = fixtures.find((x) => x.id === ch.fixtureId);
          if (f) f.state = ch.to;
        } else if (ch.kind === 'exit_shift' || ch.kind === 'prop_shift') {
          const p = props.find((x) => x.id === ch.propId);
          if (p) {
            p.x = ch.x;
            p.y = ch.y;
          }
        } else if (ch.kind === 'alcove') {
          for (const { cell, roomId } of ch.cells) {
            const x = cell % 128;
            const y = (cell / 128) | 0;
            if (x >= ox && x < ox + 32 && y >= oy && y < oy + 32) {
              ct[(y - oy) * 32 + (x - ox)] = CELL_FLOOR;
              rid[(y - oy) * 32 + (x - ox)] = roomId;
            }
          }
        }
      }
      for (const mp of delta.movedProps) {
        const p = props.find((x) => x.id === mp.propId);
        if (p) {
          p.x = mp.x;
          p.y = mp.y;
        }
      }
      if (delta.takenItems.length) {
        const taken = new Set(delta.takenItems);
        props = props.filter((p) => !taken.has(p.id));
      }
    }

    const view: ChunkView = {
      cx,
      cy,
      sx,
      sy,
      lx,
      ly,
      cellType: ct,
      roomId: rid,
      rooms: sc.rooms,
      fixtures,
      props,
      wears,
      links,
      stable: sc.stableChunks[ly * 4 + lx],
      unstableMutationCount: delta?.changes.length ?? 0,
      delta: delta ?? null,
    };
    this.chunkCache.set(key, view);
    if (this.chunkCache.size > 96) {
      const first = this.chunkCache.keys().next().value;
      if (first !== undefined) this.chunkCache.delete(first);
    }
    return view;
  }

  /* ---------------- gameplay deltas ---------------- */

  openDoor(gx: number, gy: number): void {
    const info = this.getChunkAtCell(gx, gy);
    const key = chunkKey(info.cx, info.cy);
    this.deltas.addOpenedDoor(key, info.cell);
    this.invalidateChunk(key);
  }

  takeItem(propId: string, cx: number, cy: number): void {
    const key = chunkKey(cx, cy);
    this.deltas.addTakenItem(key, propId);
    this.invalidateChunk(key);
  }

  moveProp(propId: string, cx: number, cy: number, x: number, y: number): void {
    const key = chunkKey(cx, cy);
    this.deltas.addMovedProp(key, propId, x, y);
    this.invalidateChunk(key);
  }

  useLink(linkId: string): void {
    const rec = this.linkIndex.get(linkId);
    if (!rec) return;
    const link = rec.link;
    const worldEnd = link.a.space === 'world' ? link.a : link.b.space === 'world' ? link.b : null;
    if (!worldEnd) return;
    const sx = worldEnd.sx ?? rec.sx;
    const sy = worldEnd.sy ?? rec.sy;
    const cell = worldEnd.trigger[0] ?? 0;
    const gx = sx * 128 + (cell % 128);
    const gy = sy * 128 + ((cell / 128) | 0);
    const info = this.getChunkAtCell(gx, gy);
    const key = chunkKey(info.cx, info.cy);
    this.deltas.addUsedLink(key, linkId);
    this.invalidateChunk(key);
  }

  /* ---------------- observation & unstable zones ---------------- */

  updateObservation(camera: Partial<CameraView> = {}): number {
    const view: CameraView = {
      x: camera.x ?? this.entries[0].x,
      y: camera.y ?? this.entries[0].y,
      angle: camera.angle ?? 0,
      fov: camera.fov ?? (70 * Math.PI) / 180,
      range: camera.range ?? VIEW_RADIUS,
    };
    return this.observation.update(view, this.obsWorld).length;
  }

  getObservation(cx: number, cy: number) {
    return this.observation.get(cx, cy);
  }

  /**
   * Apply one small change to each unstable chunk that is currently fully out of sight.
   * maxChanges caps the work per call (the rest stay due for the next call).
   */
  stepUnstable(maxChanges = Infinity): UnstableStepResult[] {
    const due = this.observation.due(this.obsWorld);
    const out: UnstableStepResult[] = [];
    for (const st of due) {
      if (out.length >= maxChanges) break;
      const sx = floorDiv(st.cx, 4);
      const sy = floorDiv(st.cy, 4);
      const sc = this.getSuperChunk(sx, sy);
      if (sc.stableChunks[mod(st.cy, 4) * 4 + mod(st.cx, 4)]) {
        st.stable = true;
        continue;
      }
      const change = this.applyUnstableMutation(st.cx, st.cy);
      if (change) {
        this.observation.markMutated(st.key);
        st.mutations++;
        out.push({ cx: st.cx, cy: st.cy, change });
      } else {
        st.hiddenTicks = 0;
      }
    }
    return out;
  }

  private applyUnstableMutation(cx: number, cy: number): UnstableChange | null {
    const sx = floorDiv(cx, 4);
    const sy = floorDiv(cy, 4);
    const lx = mod(cx, 4);
    const ly = mod(cy, 4);
    const ox = lx * 32;
    const oy = ly * 32;
    const key = chunkKey(cx, cy);
    const sc = this.getSuperChunk(sx, sy);
    const view = this.getChunk(cx, cy);
    const prior = view.unstableMutationCount;
    const rng = new Rng(hashParts(this.seed, 'unstable', cx, cy, prior));

    const scLoc = (x: number, y: number): number => idx(x, y, 128);
    const inChunk = (x: number, y: number): boolean => x >= ox && x < ox + 32 && y >= oy && y < oy + 32;

    const tryBulb = (): UnstableChange | null => {
      if (!view.fixtures.length) return null;
      const f = view.fixtures[rng.int(0, view.fixtures.length - 1)];
      const from = f.state;
      return { kind: 'bulb_swap', fixtureId: f.id, from, to: LIGHT_SWAPS[from] };
    };

    const propCellsFree = (ignoreId: string, x: number, y: number, w: number, h: number, roomId: number): boolean => {
      if (!inChunk(x, y) || !inChunk(x + w - 1, y + h - 1)) return false;
      for (let yy = y; yy < y + h; yy++) {
        for (let xx = x; xx < x + w; xx++) {
          const c = scLoc(xx, yy);
          if (sc.cellType[c] !== CELL_FLOOR || sc.roomId[c] !== roomId) return false;
        }
      }
      for (const p of view.props) {
        if (p.id === ignoreId) continue;
        if (x < p.x + p.w && x + w > p.x && y < p.y + p.h && y + h > p.y) return false;
      }
      return true;
    };

    const tryExit = (): UnstableChange | null => {
      const signs = rng.shuffle(view.props.filter((p) => p.defId === 'exit_sign' && p.tag === 'normal'));
      for (const s of signs) {
        const alongX = s.wall === 'N' || s.wall === 'S' || s.wall === undefined;
        const first = 4 * rng.sign();
        for (const step of [first, -first]) {
          const nx = s.x + (alongX ? step : 0);
          const ny = s.y + (alongX ? 0 : step);
          if (!propCellsFree(s.id, nx, ny, s.w, s.h, s.roomId)) continue;
          // Keep the sign on the same wall side.
          if (s.wall) {
            const wx = s.wall === 'W' ? nx - 1 : s.wall === 'E' ? nx + s.w : nx;
            const wy = s.wall === 'N' ? ny - 1 : s.wall === 'S' ? ny + s.h : ny;
            let ok = true;
            const n = s.wall === 'N' || s.wall === 'S' ? s.w : s.h;
            for (let k = 0; k < n && ok; k++) {
              const c = scLoc(s.wall === 'N' || s.wall === 'S' ? wx + k : wx, s.wall === 'N' || s.wall === 'S' ? wy : wy + k);
              if (sc.cellType[c] !== CELL_WALL) ok = false;
            }
            if (!ok) continue;
          }
          return { kind: 'exit_shift', propId: s.id, x: nx, y: ny };
        }
      }
      return null;
    };

    const tryProp = (): UnstableChange | null => {
      const cands = rng.shuffle(view.props.filter((p) => p.place === 'floor' && p.tag === 'normal' && p.defId !== 'stairs'));
      for (const p of cands.slice(0, 8)) {
        for (let t = 0; t < 6; t++) {
          const dx = rng.int(-1, 1);
          const dy = rng.int(-1, 1);
          if (dx === 0 && dy === 0) continue;
          const nx = p.x + dx;
          const ny = p.y + dy;
          if (!propCellsFree(p.id, nx, ny, p.w, p.h, p.roomId)) continue;
          return { kind: 'prop_shift', propId: p.id, x: nx, y: ny };
        }
      }
      return null;
    };

    const tryAlcove = (): UnstableChange | null => {
      const reserved = new Set(sc.reserved);
      for (const s of sc.seams) for (const c of s.cells) reserved.add(c);
      const dirs: Array<[number, number]> = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      const cands: Array<{ c: number; n: number; ra: number; rb: number }> = [];
      for (let y = oy; y < oy + 32; y++) {
        for (let x = ox; x < ox + 32; x++) {
          const c = scLoc(x, y);
          if (sc.cellType[c] !== CELL_WALL) continue;
          if (reserved.has(c) || isBoundaryCell(c, 128)) continue;
          if (this.gridOverride.has(`${sx * 128 + x},${sy * 128 + y}`)) continue;
          for (const [dx, dy] of dirs) {
            const n = scLoc(x + dx, y + dy);
            const far = scLoc(x + 2 * dx, y + 2 * dy);
            const near = scLoc(x - dx, y - dy);
            if (!inChunk(x + dx, y + dy)) continue;
            if (x + 2 * dx < 0 || y + 2 * dy < 0 || x + 2 * dx >= 128 || y + 2 * dy >= 128) continue;
            if (x - dx < 0 || y - dy < 0 || x - dx >= 128 || y - dy >= 128) continue;
            if (sc.cellType[n] !== CELL_WALL || reserved.has(n)) continue;
            if (this.gridOverride.has(`${sx * 128 + x + dx},${sy * 128 + y + dy}`)) continue;
            if (sc.cellType[far] !== CELL_FLOOR || sc.cellType[near] !== CELL_FLOOR) continue;
            const rb = sc.roomId[far];
            const ra = sc.roomId[near];
            if (ra < 0 || rb < 0 || ra === rb) continue;
            cands.push({ c, n, ra, rb });
          }
        }
      }
      if (!cands.length) return null;
      const pick = cands[rng.int(0, cands.length - 1)];
      return {
        kind: 'alcove',
        cells: [
          { cell: pick.c, roomId: pick.ra },
          { cell: pick.n, roomId: pick.ra },
        ],
        passage: `${pick.ra}-${pick.rb}`,
      };
    };

    const options: Array<{ w: number; make: () => UnstableChange | null }> = [
      { w: 0.34, make: tryBulb },
      { w: 0.14, make: tryExit },
      { w: 0.18, make: tryProp },
      { w: 0.24, make: tryAlcove },
    ];
    let remaining = rng.shuffle(options);
    for (let i = 0; i < 4 && remaining.length; i++) {
      const opt = rng.weighted(remaining, (o) => o.w);
      if (!opt) break;
      remaining = remaining.filter((o) => o !== opt);
      const change = opt.make();
      if (!change) continue;
      this.deltas.appendChange(key, change);
      if (change.kind === 'alcove') {
        for (const { cell, roomId } of change.cells) {
          const gx = sx * 128 + (cell % 128);
          const gy = sy * 128 + ((cell / 128) | 0);
          this.gridOverride.set(`${gx},${gy}`, { type: CELL_FLOOR, roomId });
        }
        this.overrideRev++;
      }
      this.invalidateChunk(key);
      return change;
    }
    return null;
  }

  /** Introspection helper for tests and the inspector: would this chunk be a valid mutation target? */
  pendingUnstableChunks(): Array<{ cx: number; cy: number; mutations: number }> {
    return this.observation.due(this.obsWorld).map((s) => ({ cx: s.cx, cy: s.cy, mutations: s.mutations }));
  }

  /* ---------------- queries ---------------- */

  /** Bumped whenever delta grid overrides (unstable alcoves) change. */
  get overrideVersion(): number {
    return this.overrideRev;
  }

  /** Delta grid overrides inside one super-chunk, in super-chunk-local cell coordinates. */
  overridesInSuperChunk(sx: number, sy: number): Array<{ gx: number; gy: number; lx: number; ly: number; type: CellType; roomId: number }> {
    const out: Array<{ gx: number; gy: number; lx: number; ly: number; type: CellType; roomId: number }> = [];
    for (const [key, ov] of this.gridOverride) {
      const comma = key.indexOf(',');
      const gx = Number(key.slice(0, comma));
      const gy = Number(key.slice(comma + 1));
      if (floorDiv(gx, 128) !== sx || floorDiv(gy, 128) !== sy) continue;
      out.push({ gx, gy, lx: gx - sx * 128, ly: gy - sy * 128, type: ov.type, roomId: ov.roomId });
    }
    return out;
  }

  getErrors(): ErrorRecord[] {
    return [...this.errorLog.values()].sort(
      (a, b) => a.sc[0] - b.sc[0] || a.sc[1] - b.sc[1] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  getErrorsForSuperChunk(sx: number, sy: number): ErrorRecord[] {
    return this.getErrors().filter((e) => e.sc[0] === sx && e.sc[1] === sy);
  }

  getSoundSources(sx: number, sy: number): SoundSourceWorld[] {
    const sc = this.getSuperChunk(sx, sy);
    return sc.dressing.soundSources.map((s) => ({
      ...s,
      sx,
      sy,
      x: s.x + sx * 128,
      y: s.y + sy * 128,
    }));
  }

  getSpawn(): { x: number; y: number; angle: number } {
    const e = this.entries[0];
    return { x: e.x, y: e.y, angle: 0 };
  }

  sampleArea(worldX: number, worldY: number) {
    return this.fields.sample(worldX, worldY);
  }

  getGraph(scList: Array<[number, number]>, opts: GraphOptions = {}): WorldGraph {
    return buildWorldGraph(this, scList, opts);
  }

  /** Serialize only player-visible changes (deltas and observation memory). */
  serializeRuntime(): string {
    return JSON.stringify({ version: 1, seed: this.seedLabel, deltas: JSON.parse(this.deltas.serialize()), observation: JSON.parse(this.observation.serialize()) });
  }

  /** Replace runtime state (deltas, grid overrides, observation memory) with a snapshot. */
  restoreRuntime(json: string): void {
    const data = JSON.parse(json) as { deltas?: unknown; observation?: unknown };
    this.deltas.clear();
    this.observation.clear();
    this.gridOverride.clear();
    this.chunkCache.clear();
    this.overrideRev++;
    if (data.deltas) {
      const restored = DeltaStore.deserialize(JSON.stringify(data.deltas));
      for (const [key, delta] of restored.entries()) {
        for (const ch of delta.changes) {
          this.deltas.appendChange(key, ch);
          const [cx, cy] = key.split(',').map(Number);
          if (ch.kind === 'alcove') {
            const sx = floorDiv(cx, 4);
            const sy = floorDiv(cy, 4);
            for (const { cell, roomId } of ch.cells) {
              const gx = sx * 128 + (cell % 128);
              const gy = sy * 128 + ((cell / 128) | 0);
              this.gridOverride.set(`${gx},${gy}`, { type: CELL_FLOOR, roomId });
              this.overrideRev++;
            }
          }
        }
        for (const c of delta.openedDoors) this.deltas.addOpenedDoor(key, c);
        for (const t of delta.takenItems) this.deltas.addTakenItem(key, t);
        for (const m of delta.movedProps) this.deltas.addMovedProp(key, m.propId, m.x, m.y);
        for (const l of delta.usedLinks) this.deltas.addUsedLink(key, l);
        this.invalidateChunk(key);
      }
    }
    if (data.observation) this.observation.restore(JSON.stringify(data.observation), this.obsWorld);
  }
}

export { config, collectRoomCells, countFloor, floodFloor };
