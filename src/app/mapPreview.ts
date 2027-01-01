// Bird's-eye preview layer for the Inspector map.
//
// The WebGL layer lives on the same canvas and in the same graphics context as the Walk view, so
// the loaded texture sets are shared with no second copy. It draws a cutaway LOD mesh of the real
// world (real materials, baked room light, low-detail geometry) aligned to the 2D map. Work is
// demand driven: super-chunk meshes are built in small time slices only while the map is visible
// in aerial mode, and a frame is drawn only when the view, a chunk or an override changes.

import { floorDiv, type SuperChunk, type World } from '../core/index';
import { buildMapLod, MAP_SHEAR, MAP_WALL_H, type MapLodCell, type MapLodOverride } from './mapLod';
import type { MapLodHandle, WalkRenderer } from './renderer';
import type { ScLoader } from './scLoader';
import type { WalkMode } from './walk';

export interface MapPreviewView {
  cx: number;
  cy: number;
  w: number;
  h: number;
  ppm: number;
}

const CACHE_LIMIT = 96;
const QUEUE_LIMIT = 80;
const BUILD_BUDGET_MS = 4.5;
const KEEP_ON_WALK = 24;
const NEIGHBOR_OFFSETS: Array<[number, number]> = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]];

interface Entry {
  sx: number;
  sy: number;
  sc: SuperChunk;
  gpu: MapLodHandle | null;
}

export class MapPreview {
  private loader: ScLoader | null = null;
  private world: World | null = null;
  private unsubscribe: (() => void) | null = null;
  private view: MapPreviewView | null = null;
  private active = false;
  private aerial = true;
  private raf = 0;
  private entries = new Map<string, Entry>();
  private lastOverrideVersion = -1;

  constructor(
    private canvas: HTMLCanvasElement,
    private mapWrap: HTMLElement,
    private walkWrap: HTMLElement,
    private walk: WalkMode,
  ) {
    void walk
      .whenRendererReady()
      .then(() => {
        if (this.active && this.aerial) {
          this.ensureVisible();
          this.requestRender();
        }
      })
      .catch(() => undefined);
  }

  /* ---------------- lifecycle ---------------- */

  setLoader(loader: ScLoader | null): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.loader = loader;
    if (loader) this.unsubscribe = loader.subscribe((sc) => this.onScReady(sc));
  }

  setWorld(world: World): void {
    this.world = world;
    this.lastOverrideVersion = world.overrideVersion;
    this.clearCache();
    if (this.active && this.aerial) this.requestRender();
  }

  /** Show or hide the WebGL layer. Inactive moves the shared canvas back to the Walk view. */
  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    if (active) {
      this.mapWrap.insertBefore(this.canvas, this.mapWrap.firstChild);
      if (this.aerial) {
        this.ensureVisible();
        this.requestRender();
      }
    } else {
      if (this.raf) {
        cancelAnimationFrame(this.raf);
        this.raf = 0;
      }
      // Free map meshes while the Walk view runs: unbuilt shells first, then all but the last 24
      // built meshes, so returning to the map does not rebuild the whole view.
      for (const [key, e] of this.entries) {
        if (!e.gpu) this.entries.delete(key);
      }
      this.trimCache(KEEP_ON_WALK);
      this.walkWrap.insertBefore(this.canvas, this.walkWrap.firstChild);
    }
  }

  /** Aerial = textured bird's-eye preview; plan = the 2D overlay tiles cover the layer. */
  setAerial(on: boolean): void {
    if (this.aerial === on) return;
    this.aerial = on;
    if (on && this.active) {
      this.ensureVisible();
      this.requestRender();
    }
  }

  /** Called by the Inspector after each 2D map draw with its current view. */
  onView(view: MapPreviewView): void {
    this.view = view;
    if (!this.active || !this.aerial) return;
    this.ensureVisible();
    this.requestRender();
  }

  private onScReady(sc: SuperChunk): void {
    // A new neighbour can open seam doorways in cached border meshes, so drop it and its neighbours.
    for (const [dx, dy] of NEIGHBOR_OFFSETS) {
      const key = `${sc.sx + dx},${sc.sy + dy}`;
      const e = this.entries.get(key);
      if (!e) continue;
      if (e.gpu) this.walk.getRenderer()?.dropMapLod(e.gpu);
      this.entries.delete(key);
    }
    if (this.active && this.aerial && this.view) {
      this.ensureVisible();
      this.requestRender();
    }
  }

  private clearCache(): void {
    const r = this.walk.getRenderer();
    for (const e of this.entries.values()) if (e.gpu) r?.dropMapLod(e.gpu);
    this.entries.clear();
  }

  /** Drop cached meshes (oldest first), optionally protecting keys that are still on screen. */
  private trimCache(limit: number, keep?: Set<string>): void {
    if (this.entries.size <= limit) return;
    const r = this.walk.getRenderer();
    for (const [key, e] of this.entries) {
      if (this.entries.size <= limit) break;
      if (keep?.has(key)) continue;
      if (e.gpu) r?.dropMapLod(e.gpu);
      this.entries.delete(key);
    }
  }

  /* ---------------- visibility and build queue ---------------- */

  private visible(): Array<{ key: string; sx: number; sy: number; sc: SuperChunk }> {
    const v = this.view;
    const loader = this.loader;
    const world = this.world;
    if (!v || !loader || !world) return [];
    // Expand by the largest wall shear so raised walls entering from just outside are included.
    const margin = MAP_WALL_H * MAP_SHEAR + 1.5;
    const wl = v.cx - v.w / (2 * v.ppm) - margin;
    const wr = v.cx + v.w / (2 * v.ppm) + margin;
    const wt = v.cy - v.h / (2 * v.ppm) - margin;
    const wb = v.cy + v.h / (2 * v.ppm) + margin;
    const sx0 = floorDiv(Math.floor(wl), 128);
    const sx1 = floorDiv(Math.ceil(wr), 128);
    const sy0 = floorDiv(Math.floor(wt), 128);
    const sy1 = floorDiv(Math.ceil(wb), 128);
    const out: Array<{ key: string; sx: number; sy: number; sc: SuperChunk }> = [];
    if ((sx1 - sx0 + 1) * (sy1 - sy0 + 1) > 600 || !Number.isFinite(sx0 + sx1 + sy0 + sy1)) return out;
    for (let sy = sy0; sy <= sy1; sy++) {
      for (let sx = sx0; sx <= sx1; sx++) {
        const sc = loader.peek(sx, sy);
        if (sc) out.push({ key: `${sx},${sy}`, sx, sy, sc });
      }
    }
    return out;
  }

  /**
   * Sync cache entries with what is on screen and drop meshes that scrolled far away. The Inspector
   * limits the aerial zoom so the visible set stays inside the cache limit.
   */
  private ensureVisible(): Entry[] {
    const world = this.world;
    const view = this.view;
    if (!world || !view) return [];
    if (world.overrideVersion !== this.lastOverrideVersion) {
      this.lastOverrideVersion = world.overrideVersion;
      this.clearCache();
    }
    const vis = this.visible();
    const visKeys = new Set<string>();
    const entries: Entry[] = [];
    for (const item of vis) {
      visKeys.add(item.key);
      let e = this.entries.get(item.key);
      if (e && e.sc !== item.sc) {
        if (e.gpu) this.walk.getRenderer()?.dropMapLod(e.gpu);
        this.entries.delete(item.key);
        e = undefined;
      }
      if (!e) {
        e = { sx: item.sx, sy: item.sy, sc: item.sc, gpu: null };
        this.entries.set(item.key, e);
      }
      entries.push(e);
    }
    this.trimCache(CACHE_LIMIT, visKeys);
    return entries;
  }

  /* ---------------- rendering ---------------- */

  private requestRender(): void {
    if (!this.active || !this.aerial || this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.frame();
    });
  }

  private frame(): void {
    if (!this.active || !this.aerial) return;
    const r = this.walk.getRenderer();
    const view = this.view;
    if (!r || !view || !this.world) return;
    const entries = this.ensureVisible();

    // Build the nearest missing meshes in small time slices so panning never stalls.
    const cx = view.cx;
    const cy = view.cy;
    const dist = (e: Entry): number => {
      const dx = e.sx * 128 + 64 - cx;
      const dy = e.sy * 128 + 64 - cy;
      return dx * dx + dy * dy;
    };
    const pending = entries.filter((e) => !e.gpu);
    if (pending.length > 1) pending.sort((a, b) => dist(a) - dist(b));
    const t0 = performance.now();
    let builds = 0;
    for (const e of pending) {
      if (builds >= QUEUE_LIMIT) break;
      this.build(e, r);
      builds++;
      if (performance.now() - t0 >= BUILD_BUDGET_MS) break;
    }

    // Lower-resolution buffer: dpr capped at 1.25 and scaled to 0.82, capped at 1600 px wide.
    const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
    let cw = Math.max(2, Math.round(view.w * dpr * 0.82));
    let ch = Math.max(2, Math.round(view.h * dpr * 0.82));
    if (cw > 1600) {
      ch = Math.max(2, Math.round((ch * 1600) / cw));
      cw = 1600;
    }
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }

    const lods: MapLodHandle[] = [];
    for (const e of entries) if (e.gpu) lods.push(e.gpu);
    r.renderMap({ cam: { cx: view.cx, cy: view.cy, w: view.w, h: view.h, ppm: view.ppm }, lods });
    if (entries.some((e) => !e.gpu)) this.requestRender();
  }

  private build(e: Entry, r: WalkRenderer): void {
    const world = this.world;
    const loader = this.loader;
    if (!world || !loader) return;
    const sc = e.sc;
    const overrides = world.overridesInSuperChunk(sc.sx, sc.sy);
    // Neighbour border cells, with that super-chunk's own delta overrides applied.
    const ovCache = new Map<string, Map<number, MapLodOverride> | null>();
    const neighbor = (gx: number, gy: number): MapLodCell | null => {
      const sx = floorDiv(gx, 128);
      const sy = floorDiv(gy, 128);
      if (sx === sc.sx && sy === sc.sy) return null;
      const nsc = loader.peek(sx, sy);
      if (!nsc) return null;
      const lx = gx - sx * 128;
      const ly = gy - sy * 128;
      const li = ly * 128 + lx;
      const key = `${sx},${sy}`;
      let ovs = ovCache.get(key);
      if (ovs === undefined) {
        const list = world.overridesInSuperChunk(sx, sy);
        if (list.length) {
          ovs = new Map();
          for (const o of list) if (o.lx >= 0 && o.ly >= 0 && o.lx < 128 && o.ly < 128) ovs.set(o.ly * 128 + o.lx, o);
        } else {
          ovs = null;
        }
        ovCache.set(key, ovs);
      }
      const ov = ovs?.get(li);
      return { type: ov ? ov.type : nsc.cellType[li], roomId: ov ? ov.roomId : nsc.roomId[li] };
    };
    const data = buildMapLod(sc, overrides, neighbor);
    e.gpu = r.uploadMapLod(data);
  }
}
