// Inspector: 2D map of the endless world with field overlays, room labels and engine markers.
//
// Performance notes:
// - Super-chunks are generated in background workers (ScLoader). The draw loop never generates a
//   plan; chunks that are not ready yet show as dark placeholder tiles and fill in when they arrive.
// - Tiles are drawn once per (overlay, plan, override version) with integer math into a Uint32
//   buffer, then cached. At most a few new tiles are built per frame so arrivals never cause a stall.
// - View changes (pan, zoom) only ask for a new observation update after they settle for a moment.
import {
  CELL_COLUMN,
  CELL_FLOOR,
  World,
  floorDiv,
  kits,
  type Room,
  type RoomFunction,
  type SuperChunk,
} from '../core/index';
import type { ScLoader } from './scLoader';

export type OverlayId = 'kit' | 'function' | 'material' | 'depth' | 'budget' | 'decay' | 'stability' | 'errors';

export const OVERLAYS: Array<{ id: OverlayId; label: string }> = [
  { id: 'kit', label: 'Kit and soft borders' },
  { id: 'function', label: 'Room function' },
  { id: 'material', label: 'Material drift' },
  { id: 'depth', label: 'Copy depth and mutations' },
  { id: 'budget', label: 'Error budget field' },
  { id: 'decay', label: 'Decay field' },
  { id: 'stability', label: 'Stable and unstable chunks' },
  { id: 'errors', label: 'Rooms that carry errors' },
];

type RGB = [number, number, number];

const fn = (s: string): RGB => {
  const h = s.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const shade = (c: RGB, f: number): RGB => [c[0] * f, c[1] * f, c[2] * f];

/** Fast integer hash in [0, 1). Used for per-cell dither instead of a sine hash. */
const ihash = (x: number, y: number): number => {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
};

export const FUNCTION_COLORS: Record<RoomFunction, string> = {
  office: '#5b7fb8',
  meeting_room: '#8570bd',
  break_room: '#c98a4b',
  stockroom: '#94815d',
  restroom: '#4fa3a5',
  janitor_closet: '#6b8f5a',
  electrical_room: '#b8a53c',
  loading_bay: '#a3624f',
  stairwell: '#b56a93',
  corridor: '#5c6a7a',
  lobby: '#c7a85c',
  store_floor: '#5fa182',
  checkout: '#ad8f6c',
  pool_hall: '#4faacb',
  locker_room: '#7099ad',
};

export const FUNCTION_SHORT: Record<RoomFunction, string> = {
  office: 'office',
  meeting_room: 'meeting',
  break_room: 'break',
  stockroom: 'stock',
  restroom: 'wc',
  janitor_closet: 'janitor',
  electrical_room: 'elec',
  loading_bay: 'loading',
  stairwell: 'stairs',
  corridor: 'corridor',
  lobby: 'lobby',
  store_floor: 'store',
  checkout: 'checkout',
  pool_hall: 'pool',
  locker_room: 'locker',
};

const ramp = (stops: Array<[number, RGB]>, t: number): RGB => {
  if (t <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1];
      const [t1, c1] = stops[i];
      return mix(c0, c1, (t - t0) / (t1 - t0));
    }
  }
  return stops[stops.length - 1][1];
};

const DEPTH_RAMP: Array<[number, RGB]> = [
  [0, fn('#2f7d74')],
  [2, fn('#5d9a55')],
  [4, fn('#c2b34a')],
  [6, fn('#d98d3c')],
  [9, fn('#c2553a')],
  [12, fn('#a13b6e')],
  [16, fn('#7a3fb8')],
];
const BUDGET_RAMP: Array<[number, RGB]> = [
  [0.5, fn('#20315a')],
  [0.9, fn('#2b6d80')],
  [1.2, fn('#b6a13c')],
  [1.6, fn('#c95c2f')],
  [2.2, fn('#932f6a')],
];
const DECAY_RAMP: Array<[number, RGB]> = [
  [0, fn('#1f2e26')],
  [0.35, fn('#385342')],
  [0.6, fn('#6d6a3c')],
  [0.8, fn('#7d5236')],
  [1, fn('#5e3450')],
];

const LINK_COLORS: Record<string, string> = {
  stairs: '#b47cf0',
  corner_portal: '#ef7fd6',
  warp_pocket: '#ff8258',
  pit_drop: '#ff8258',
  stairwell_door: '#b47cf0',
  warp: '#ff8258',
};

export interface InspectorOptions {
  onSelect: (sc: SuperChunk, gx: number, gy: number) => void;
  onHover: (text: string | null) => void;
  onView: (cx: number, cy: number, radiusMeters: number) => void;
  /** Called after each draw with the current view, for the WebGL bird's-eye layer. */
  onDraw?: (view: { cx: number; cy: number; ppm: number; w: number; h: number }) => void;
}

export interface InspectorSelection {
  sx: number;
  sy: number;
  cx: number;
  cy: number;
  gx: number;
  gy: number;
}

const TILE = 128;
const MIN_ZOOM = 0.45;
const MAX_ZOOM = 16;
/** Visible super-chunk limit: the minimum zoom adapts so large canvases stay under the caches. */
const VIEW_SC_BUDGET = 360;
/** Aerial preview meshes are heavier than tiles, so its minimum zoom keeps fewer chunks on screen. */
const AERIAL_SC_BUDGET = 36;
const TILE_CACHE_LIMIT = 600;
const TILES_PER_FRAME = 4;
/** Fixed column, dark floor, dark wall colours (packed inputs). */
const COL_R = 232;
const COL_G = 197;
const COL_B = 71;
const DARK: RGB = [27, 29, 33];
const DWALL: RGB = [11, 13, 15];

const clamp255 = (v: number): number => (v > 255 ? 255 : v < 0 ? 0 : v | 0);

export class Inspector {
  private world: World | null = null;
  private loader: ScLoader | null = null;
  private ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private cx = 64;
  private cy = 64;
  private ppm = 3;
  overlay: OverlayId = 'kit';
  /** 'aerial' = WebGL cutaway preview under this canvas; 'plan' = opaque 2D overlay tiles. */
  viewMode: 'aerial' | 'plan' = 'aerial';
  showMarkers = true;
  showGrid = true;
  private selected: InspectorSelection | null = null;
  private player: { x: number; y: number; angle: number } | null = null;
  private tiles = new Map<string, HTMLCanvasElement>();
  private raf = 0;
  private drag: { px: number; py: number; cx: number; cy: number; moved: boolean; id: number } | null = null;
  private ro: ResizeObserver;
  private disposed = false;
  private active = true;
  private notifyTimer = 0;
  private tilesThisDraw = 0;
  private tileDeferred = false;
  private humDefault: number[] = [];
  private humBuzz: number[] = [];
  private errMinor: number[] = [];

  constructor(
    private canvas: HTMLCanvasElement,
    private opts: InspectorOptions,
  ) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas not available');
    this.ctx = ctx;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas.parentElement ?? canvas);
    this.bindEvents();
    this.resize();
  }

  /** Smallest zoom allowed for this canvas: keeps visible super-chunks within the cache limits. */
  private minZoom(): number {
    const budget = this.viewMode === 'aerial' ? AERIAL_SC_BUDGET : VIEW_SC_BUDGET;
    const byArea = Math.sqrt((this.w * this.h) / (budget * 128 * 128));
    return Math.max(MIN_ZOOM, byArea);
  }

  /* ---------------- public API ---------------- */

  setLoader(loader: ScLoader | null): void {
    this.loader = loader;
    if (loader) {
      loader.subscribe(() => {
        if (this.active) this.requestDraw();
      });
    }
  }

  /** Pause or resume map work when the view is hidden. */
  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    if (!active) {
      this.loader?.clearWanted('inspector');
      if (this.notifyTimer) {
        window.clearTimeout(this.notifyTimer);
        this.notifyTimer = 0;
      }
    } else {
      this.requestDraw();
      this.notifyView(false);
    }
  }

  setWorld(world: World): void {
    this.world = world;
    this.tiles.clear();
    this.selected = null;
    const spawn = world.getSpawn();
    this.cx = spawn.x;
    this.cy = spawn.y;
    this.ppm = 3;
    this.requestDraw();
    this.notifyView(true);
  }

  setOverlay(id: OverlayId): void {
    this.overlay = id;
    this.requestDraw();
  }

  setViewMode(mode: 'aerial' | 'plan'): void {
    if (this.viewMode === mode) return;
    this.viewMode = mode;
    const min = this.minZoom();
    if (this.ppm < min) {
      this.ppm = min;
      this.notifyView(true);
    }
    this.requestDraw();
  }

  /** Redraw the map now (for example after a world override change). */
  refresh(): void {
    this.requestDraw();
  }

  setSelection(sel: InspectorSelection | null): void {
    this.selected = sel;
    this.requestDraw();
  }

  setPlayer(p: { x: number; y: number; angle: number } | null): void {
    this.player = p;
    this.requestDraw();
  }

  /** Center the map on a world cell and optionally set zoom (pixels per metre). */
  focusOn(gx: number, gy: number, ppm?: number): void {
    this.cx = gx + 0.5;
    this.cy = gy + 0.5;
    if (ppm !== undefined) this.ppm = Math.max(this.minZoom(), Math.min(MAX_ZOOM, ppm));
    else this.ppm = Math.max(this.minZoom(), this.ppm);
    this.requestDraw();
    this.notifyView(true);
  }

  centerOnEntry(): void {
    const w = this.world;
    if (!w) return;
    const e = w.entries[0];
    this.focusOn(Math.floor(e.x), Math.floor(e.y), 3);
  }

  get zoom(): number {
    return this.ppm;
  }

  get centerX(): number {
    return this.cx;
  }

  get centerY(): number {
    return this.cy;
  }

  zoomBy(factor: number): void {
    this.ppm = Math.max(this.minZoom(), Math.min(MAX_ZOOM, this.ppm * factor));
    this.requestDraw();
    this.notifyView(false);
  }

  destroy(): void {
    this.disposed = true;
    this.loader?.clearWanted('inspector');
    cancelAnimationFrame(this.raf);
    if (this.notifyTimer) window.clearTimeout(this.notifyTimer);
    this.ro.disconnect();
  }

  /* ---------------- sizing & events ---------------- */

  private resize(): void {
    const wrap = this.canvas.parentElement;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = rect.width;
    this.h = rect.height;
    this.ppm = Math.max(this.minZoom(), this.ppm);
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.requestDraw();
    this.notifyView(false);
  }

  private screenOf(wx: number, wy: number): [number, number] {
    return [(wx - this.cx) * this.ppm + this.w / 2, (wy - this.cy) * this.ppm + this.h / 2];
  }

  private worldOf(px: number, py: number): [number, number] {
    return [(px - this.w / 2) / this.ppm + this.cx, (py - this.h / 2) / this.ppm + this.cy];
  }

  private bindEvents(): void {
    const c = this.canvas;
    // Active pointers on the map. Two touches pinch-zoom (and pan) around their midpoint.
    const pointers = new Map<number, { x: number; y: number }>();
    let pinch: { dist: number; ppm: number; wx: number; wy: number } | null = null;
    let pinched = false;

    const beginPinch = (): void => {
      const pts = [...pointers.values()];
      if (pts.length < 2) {
        pinch = null;
        return;
      }
      const [a, b] = pts;
      const rect = c.getBoundingClientRect();
      const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const mx = (a.x + b.x) / 2 - rect.left;
      const my = (a.y + b.y) / 2 - rect.top;
      const [wx, wy] = this.worldOf(mx, my);
      pinch = { dist, ppm: this.ppm, wx, wy };
      pinched = true;
    };

    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        c.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic events have no active pointer to capture */
      }
      if (pointers.size >= 2) {
        // A second finger starts a pinch; drop the single-finger drag so no click fires.
        this.drag = null;
        c.classList.remove('dragging');
        beginPinch();
        return;
      }
      this.drag = { px: e.clientX, py: e.clientY, cx: this.cx, cy: this.cy, moved: false, id: e.pointerId };
    });
    c.addEventListener('pointermove', (e) => {
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size >= 2) {
        if (!pinch) {
          beginPinch();
          return;
        }
        const pts = [...pointers.values()];
        const [a, b] = pts;
        const rect = c.getBoundingClientRect();
        const dist = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
        const mx = (a.x + b.x) / 2 - rect.left;
        const my = (a.y + b.y) / 2 - rect.top;
        const ppm = Math.max(this.minZoom(), Math.min(MAX_ZOOM, pinch.ppm * (dist / pinch.dist)));
        this.ppm = ppm;
        // Keep the world point that started under the midpoint under the moving midpoint.
        this.cx = pinch.wx - (mx - this.w / 2) / ppm;
        this.cy = pinch.wy - (my - this.h / 2) / ppm;
        this.requestDraw();
        return;
      }
      const rect = c.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      if (this.drag && this.drag.id === e.pointerId) {
        const dx = e.clientX - this.drag.px;
        const dy = e.clientY - this.drag.py;
        if (Math.abs(dx) + Math.abs(dy) > 3) this.drag.moved = true;
        if (this.drag.moved) {
          c.classList.add('dragging');
          this.cx = this.drag.cx - dx / this.ppm;
          this.cy = this.drag.cy - dy / this.ppm;
          this.requestDraw();
        }
        return;
      }
      this.emitHover(px, py);
    });
    const endDrag = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (this.drag && this.drag.id === e.pointerId) {
        const wasClick = !this.drag.moved;
        this.drag = null;
        c.classList.remove('dragging');
        if (wasClick) {
          const rect = c.getBoundingClientRect();
          const px = e.clientX - rect.left;
          const py = e.clientY - rect.top;
          this.clickAt(px, py);
        } else {
          this.notifyView(false);
        }
        return;
      }
      // After a pinch, ignore the leftover finger until it lifts; notify once the map is free.
      if (pinched && pointers.size === 0) {
        pinched = false;
        this.notifyView(false);
      }
    };
    c.addEventListener('pointerup', endDrag);
    const cancelPointer = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (this.drag && this.drag.id === e.pointerId) {
        if (this.drag.moved) this.notifyView(false);
        this.drag = null;
        c.classList.remove('dragging');
      }
      if (pointers.size === 0) {
        if (pinched) this.notifyView(false);
        pinched = false;
      }
    };
    c.addEventListener('pointercancel', cancelPointer);
    c.addEventListener('lostpointercapture', cancelPointer);
    c.addEventListener('pointerleave', () => {
      if (!this.drag) this.opts.onHover(null);
    });
    c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = c.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const [wx, wy] = this.worldOf(px, py);
        const factor = Math.exp(-e.deltaY * 0.0014);
        this.ppm = Math.max(this.minZoom(), Math.min(MAX_ZOOM, this.ppm * factor));
        // Keep the world point under the cursor fixed.
        this.cx = wx - (px - this.w / 2) / this.ppm;
        this.cy = wy - (py - this.h / 2) / this.ppm;
        this.requestDraw();
        this.notifyView(false);
      },
      { passive: false },
    );
    c.addEventListener('dblclick', (e) => {
      const rect = c.getBoundingClientRect();
      const [wx, wy] = this.worldOf(e.clientX - rect.left, e.clientY - rect.top);
      this.focusOn(Math.floor(wx), Math.floor(wy), Math.min(10, this.ppm * 1.8));
    });
  }

  /** Loaded super-chunk for a cell label or hover, without ever generating one. */
  private peekSc(sx: number, sy: number): SuperChunk | null {
    if (this.loader) return this.loader.peek(sx, sy);
    const w = this.world;
    if (!w) return null;
    return w.peekSuperChunk(sx, sy);
  }

  private emitHover(px: number, py: number): void {
    const w = this.world;
    if (!w) return;
    const [wx, wy] = this.worldOf(px, py);
    const gx = Math.floor(wx);
    const gy = Math.floor(wy);
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    const sc = this.peekSc(sx, sy);
    if (!sc) {
      this.opts.onHover(`cell ${gx},${gy} · SC ${sx},${sy} · generating…`);
      return;
    }
    const lx = gx - sx * 128;
    const ly = gy - sy * 128;
    const c = ly * 128 + lx;
    let type: number = sc.cellType[c];
    let roomId = sc.roomId[c];
    if (w.overrideVersion) {
      for (const o of w.overridesInSuperChunk(sx, sy)) {
        if (o.lx === lx && o.ly === ly) {
          type = o.type;
          roomId = o.roomId;
          break;
        }
      }
    }
    const room = roomId >= 0 ? sc.rooms.find((r) => r.id === roomId) : undefined;
    const kind = type === CELL_FLOOR ? 'floor' : type === CELL_COLUMN ? 'column' : 'wall';
    const fnName = room ? FUNCTION_SHORT[room.fn] : '—';
    const parts = [
      `cell ${gx},${gy}`,
      `chunk ${floorDiv(gx, 32)},${floorDiv(gy, 32)}`,
      `SC ${sx},${sy}`,
      kind,
      room ? `r${room.id} ${fnName}` : 'no room',
      `kit ${sc.kit}`,
      `depth ${sc.copyDepth}`,
    ];
    this.opts.onHover(parts.join(' · '));
  }

  private clickAt(px: number, py: number): void {
    const w = this.world;
    if (!w) return;
    const [wx, wy] = this.worldOf(px, py);
    const gx = Math.floor(wx);
    const gy = Math.floor(wy);
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    let sc = this.peekSc(sx, sy);
    if (!sc) {
      // An explicit click may wait for one plan; generation is rare here (cached otherwise).
      try {
        sc = w.getSuperChunk(sx, sy);
      } catch (err) {
        console.error('super-chunk generation failed', sx, sy, err);
        return;
      }
    }
    this.opts.onSelect(sc, gx, gy);
  }

  /** View updates drive observation memory; debounce them so dragging and zooming stay smooth. */
  private notifyView(immediate: boolean): void {
    if (!this.world || this.w < 2 || this.h < 2) return;
    if (this.notifyTimer) {
      window.clearTimeout(this.notifyTimer);
      this.notifyTimer = 0;
    }
    if (immediate) {
      this.emitView();
      return;
    }
    this.notifyTimer = window.setTimeout(() => {
      this.notifyTimer = 0;
      this.emitView();
    }, 150);
  }

  private emitView(): void {
    if (!this.world || this.w < 2 || this.h < 2 || this.disposed) return;
    const radius = Math.min(this.w, this.h) / (2 * this.ppm) + 12;
    this.opts.onView(this.cx, this.cy, radius);
  }

  private requestDraw(): void {
    if (this.disposed || !this.active || this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  /* ---------------- tile rendering ---------------- */

  private tileFor(sc: SuperChunk): HTMLCanvasElement | null {
    const w = this.world!;
    const key = `${this.overlay}|${sc.seed}|${w.overrideVersion}`;
    const hit = this.tiles.get(key);
    if (hit) {
      this.tiles.delete(key);
      this.tiles.set(key, hit);
      return hit;
    }
    if (this.tilesThisDraw >= TILES_PER_FRAME) {
      this.tileDeferred = true;
      return null;
    }
    this.tilesThisDraw++;

    const tile = document.createElement('canvas');
    tile.width = TILE;
    tile.height = TILE;
    const tctx = tile.getContext('2d')!;
    const img = tctx.createImageData(TILE, TILE);
    const u32 = new Uint32Array(img.data.buffer);

    // Delta grid overrides (unstable alcoves) sit on top of the immutable plan grid.
    const ovMap = new Map<number, { type: number; roomId: number }>();
    for (const o of w.overridesInSuperChunk(sc.sx, sc.sy)) ovMap.set(o.ly * TILE + o.lx, { type: o.type, roomId: o.roomId });
    const hasOv = ovMap.size > 0;

    const kit = kits[sc.kit];
    const blendKit = sc.kitMix ? kits[sc.kitMix.kit] : null;
    const kitRgb = fn(kit.color);
    const kitColor = blendKit && sc.kitMix ? mix(kitRgb, fn(blendKit.color), sc.kitMix.mix) : kitRgb;
    const fams = kit.families.map((f) => ({ floor: fn(f.floor.color), wall: fn(f.wall.color) }));
    const { lower, upper, blend } = sc.materialFamily;
    const baseFam = fams[blend < 0.5 ? lower : upper] ?? fams[0];

    let maxId = -1;
    for (const r of sc.rooms) if (r.id > maxId) maxId = r.id;
    const n = maxId + 1;

    const overlay = this.overlay;
    const cellT = sc.cellType;
    const cellR = sc.roomId;

    if (overlay === 'kit') {
      const fR = new Uint8Array(n), fG = new Uint8Array(n), fB = new Uint8Array(n);
      const wR = new Uint8Array(n), wG = new Uint8Array(n), wB = new Uint8Array(n);
      const defFloor = mix(baseFam.floor, kitColor, 0.62);
      const defWall = shade(mix(baseFam.wall, kitColor, 0.25), 0.42);
      for (const r of sc.rooms) {
        const id = r.id;
        const fam = r.materialOverride !== undefined ? fams[r.materialOverride] ?? baseFam : baseFam;
        const fl = r.materialOverride !== undefined ? mix(fam.floor, kitColor, 0.3) : mix(baseFam.floor, kitColor, 0.62);
        const wl = shade(mix(fam.wall, kitColor, 0.25), 0.42);
        fR[id] = Math.round(fl[0]);
        fG[id] = Math.round(fl[1]);
        fB[id] = Math.round(fl[2]);
        wR[id] = Math.round(wl[0]);
        wG[id] = Math.round(wl[1]);
        wB[id] = Math.round(wl[2]);
      }
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) {
          const c = y * TILE + x;
          let t: number = cellT[c];
          let rid = cellR[c];
          if (hasOv) {
            const ov = ovMap.get(c);
            if (ov) {
              t = ov.type;
              if (ov.type === CELL_FLOOR) rid = ov.roomId;
            }
          }
          if (t === CELL_FLOOR) {
            const ok = rid >= 0 && rid < n;
            const br = ok ? fR[rid] : defFloor[0];
            const bg = ok ? fG[rid] : defFloor[1];
            const bb = ok ? fB[rid] : defFloor[2];
            const k = 256 + ((ihash(x, y) - 0.5) * 20.48);
            const r = clamp255((br * k) >> 8);
            const g = clamp255((bg * k) >> 8);
            const b = clamp255((bb * k) >> 8);
            u32[c] = 0xff000000 | (b << 16) | (g << 8) | r;
          } else if (t === CELL_COLUMN) {
            u32[c] = 0xff000000 | (COL_B << 16) | (COL_G << 8) | COL_R;
          } else {
            const ok = rid >= 0 && rid < n;
            const r = ok ? wR[rid] : defWall[0];
            const g = ok ? wG[rid] : defWall[1];
            const b = ok ? wB[rid] : defWall[2];
            u32[c] = 0xff000000 | (b << 16) | (g << 8) | r;
          }
        }
      }
    } else if (overlay === 'material') {
      const low = fams[lower] ?? fams[0];
      const up = fams[upper] ?? fams[0];
      const lfR = Math.round(low.floor[0]), lfG = Math.round(low.floor[1]), lfB = Math.round(low.floor[2]);
      const ufR = Math.round(up.floor[0]), ufG = Math.round(up.floor[1]), ufB = Math.round(up.floor[2]);
      const lwR = Math.round(low.wall[0]), lwG = Math.round(low.wall[1]), lwB = Math.round(low.wall[2]);
      const uwR = Math.round(up.wall[0]), uwG = Math.round(up.wall[1]), uwB = Math.round(up.wall[2]);
      // Per-room family choices: override -> one family for both, else lower (A) and upper (B).
      const fAR = new Uint8Array(n), fAG = new Uint8Array(n), fAB = new Uint8Array(n);
      const fBR = new Uint8Array(n), fBG = new Uint8Array(n), fBB = new Uint8Array(n);
      const wAR = new Uint8Array(n), wAG = new Uint8Array(n), wAB = new Uint8Array(n);
      const wBR = new Uint8Array(n), wBG = new Uint8Array(n), wBB = new Uint8Array(n);
      for (const r of sc.rooms) {
        const id = r.id;
        const famA = r.materialOverride !== undefined ? fams[r.materialOverride] ?? baseFam : low;
        const famB = r.materialOverride !== undefined ? fams[r.materialOverride] ?? baseFam : up;
        fAR[id] = Math.round(famA.floor[0]);
        fAG[id] = Math.round(famA.floor[1]);
        fAB[id] = Math.round(famA.floor[2]);
        fBR[id] = Math.round(famB.floor[0]);
        fBG[id] = Math.round(famB.floor[1]);
        fBB[id] = Math.round(famB.floor[2]);
        wAR[id] = Math.round(famA.wall[0]);
        wAG[id] = Math.round(famA.wall[1]);
        wAB[id] = Math.round(famA.wall[2]);
        wBR[id] = Math.round(famB.wall[0]);
        wBG[id] = Math.round(famB.wall[1]);
        wBB[id] = Math.round(famB.wall[2]);
      }
      const upAlways = blend >= 0.98;
      const lowAlways = blend <= 0.02;
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) {
          const c = y * TILE + x;
          let t: number = cellT[c];
          let rid = cellR[c];
          if (hasOv) {
            const ov = ovMap.get(c);
            if (ov) {
              t = ov.type;
              if (ov.type === CELL_FLOOR) rid = ov.roomId;
            }
          }
          if (t === CELL_COLUMN) {
            u32[c] = 0xff000000 | (COL_B << 16) | (COL_G << 8) | COL_R;
            continue;
          }
          const ok = rid >= 0 && rid < n;
          const useUpper = upAlways || (!lowAlways && ihash(x * 13 + 110, y * 17 + 50) < blend);
          if (t === CELL_FLOOR) {
            const br = ok ? (useUpper ? fBR[rid] : fAR[rid]) : useUpper ? ufR : lfR;
            const bg = ok ? (useUpper ? fBG[rid] : fAG[rid]) : useUpper ? ufG : lfG;
            const bb = ok ? (useUpper ? fBB[rid] : fAB[rid]) : useUpper ? ufB : lfB;
            const k = 256 + ((ihash(x, y) - 0.5) * 20.48);
            u32[c] = 0xff000000 | (clamp255((bb * k) >> 8) << 16) | (clamp255((bg * k) >> 8) << 8) | clamp255((br * k) >> 8);
          } else {
            const br = ok ? (useUpper ? wBR[rid] : wAR[rid]) : useUpper ? uwR : lwR;
            const bg = ok ? (useUpper ? wBG[rid] : wAG[rid]) : useUpper ? uwG : lwG;
            const bb = ok ? (useUpper ? wBB[rid] : wAB[rid]) : useUpper ? uwB : lwB;
            const k = 107 + (((ihash(x + 37, y + 91) - 0.5) * 10.24) | 0);
            u32[c] = 0xff000000 | (clamp255((bb * k) >> 8) << 16) | (clamp255((bg * k) >> 8) << 8) | clamp255((br * k) >> 8);
          }
        }
      }
    } else if (overlay === 'depth') {
      const dp = ramp(DEPTH_RAMP, sc.copyDepth).map((v) => Math.round(v)) as RGB;
      const floorK = 220; // 0.86 * 256
      const wallK = 77; // 0.30 * 256
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) {
          const c = y * TILE + x;
          let t: number = cellT[c];
          let rid = cellR[c];
          if (hasOv) {
            const ov = ovMap.get(c);
            if (ov) {
              t = ov.type;
              if (ov.type === CELL_FLOOR) rid = ov.roomId;
            }
          }
          if (t === CELL_FLOOR) {
            const k = rid >= 0 ? floorK + (((ihash(x, y) - 0.5) * 17.92) | 0) : 205; // 0.80 * 256
            u32[c] = 0xff000000 | (clamp255((dp[2] * k) >> 8) << 16) | (clamp255((dp[1] * k) >> 8) << 8) | clamp255((dp[0] * k) >> 8);
          } else if (t === CELL_COLUMN) {
            u32[c] = 0xff000000 | (COL_B << 16) | (COL_G << 8) | COL_R;
          } else {
            u32[c] = 0xff000000 | (clamp255((dp[2] * wallK) >> 8) << 16) | (clamp255((dp[1] * wallK) >> 8) << 8) | clamp255((dp[0] * wallK) >> 8);
          }
        }
      }
    } else if (overlay === 'stability') {
      const sf = fn('#23443d').map((v) => Math.round(v)) as RGB;
      const sw = fn('#0b0f0e').map((v) => Math.round(v)) as RGB;
      const uf = fn('#b9792a').map((v) => Math.round(v)) as RGB;
      const uw = fn('#3a270d').map((v) => Math.round(v)) as RGB;
      const hatch = mix(uf, [240, 192, 96], 0.22).map((v) => Math.round(v)) as RGB;
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) {
          const c = y * TILE + x;
          let t: number = cellT[c];
          if (hasOv) {
            const ov = ovMap.get(c);
            if (ov) t = ov.type;
          }
          const stable = sc.stableChunks[(y >> 5) * 4 + (x >> 5)];
          if (t === CELL_FLOOR) {
            let col: RGB = stable ? sf : uf;
            if (!stable) {
              if ((x + y) % 6 < 2) col = hatch;
            } else if ((x + y) % 2 === 0) {
              col = [sf[0] * 0.93, sf[1] * 0.93, sf[2] * 0.93];
            }
            const k = 256 + ((ihash(x, y) - 0.5) * 12.8);
            u32[c] = 0xff000000 | (clamp255((col[2] * k) >> 8) << 16) | (clamp255((col[1] * k) >> 8) << 8) | clamp255((col[0] * k) >> 8);
          } else if (t === CELL_COLUMN) {
            u32[c] = 0xff000000 | (COL_B << 16) | (COL_G << 8) | COL_R;
          } else {
            const col = stable ? sw : uw;
            u32[c] = 0xff000000 | (col[2] << 16) | (col[1] << 8) | col[0];
          }
        }
      }
    } else {
      // Room-colour overlays: function, errors, budget, decay.
      const fR = new Uint8Array(n), fG = new Uint8Array(n), fB = new Uint8Array(n);
      const wR = new Uint8Array(n), wG = new Uint8Array(n), wB = new Uint8Array(n);
      if (overlay === 'function') {
        for (const r of sc.rooms) {
          const base = fn(FUNCTION_COLORS[r.fn]);
          const fl = shade(base, 0.82);
          const wl = shade(base, 0.34);
          fR[r.id] = Math.round(fl[0]);
          fG[r.id] = Math.round(fl[1]);
          fB[r.id] = Math.round(fl[2]);
          wR[r.id] = Math.round(wl[0]);
          wG[r.id] = Math.round(wl[1]);
          wB[r.id] = Math.round(wl[2]);
        }
      } else if (overlay === 'errors') {
        const sev = new Map<number, 'minor' | 'major'>();
        for (const e of sc.errors) {
          if (e.roomId === undefined) continue;
          if (e.severity === 'major' || !sev.has(e.roomId)) sev.set(e.roomId, e.severity);
        }
        const major = fn('#8a2c2c'), minor = fn('#75521c'), none = fn('#24272d'), wall = fn('#0d0f12');
        for (const r of sc.rooms) {
          const s = sev.get(r.id);
          const fl = s === 'major' ? major : s === 'minor' ? minor : none;
          fR[r.id] = fl[0];
          fG[r.id] = fl[1];
          fB[r.id] = fl[2];
          wR[r.id] = wall[0];
          wG[r.id] = wall[1];
          wB[r.id] = wall[2];
        }
      } else {
        for (const r of sc.rooms) {
          const mx = sc.sx * 128 + (r.x0 + r.x1) / 2;
          const my = sc.sy * 128 + (r.y0 + r.y1) / 2;
          const s = w.sampleArea(mx, my);
          const c3 = overlay === 'budget' ? ramp(BUDGET_RAMP, s.errorMul) : ramp(DECAY_RAMP, s.decay);
          const wl = shade(c3, 0.32);
          fR[r.id] = Math.round(c3[0]);
          fG[r.id] = Math.round(c3[1]);
          fB[r.id] = Math.round(c3[2]);
          wR[r.id] = Math.round(wl[0]);
          wG[r.id] = Math.round(wl[1]);
          wB[r.id] = Math.round(wl[2]);
        }
      }
      for (let y = 0; y < TILE; y++) {
        for (let x = 0; x < TILE; x++) {
          const c = y * TILE + x;
          let t: number = cellT[c];
          let rid = cellR[c];
          if (hasOv) {
            const ov = ovMap.get(c);
            if (ov) {
              t = ov.type;
              if (ov.type === CELL_FLOOR) rid = ov.roomId;
            }
          }
          if (t === CELL_COLUMN) {
            u32[c] = 0xff000000 | (COL_B << 16) | (COL_G << 8) | COL_R;
            continue;
          }
          const ok = rid >= 0 && rid < n;
          const k = 256 + ((ihash(x, y) - 0.5) * 15.36);
          if (t === CELL_FLOOR) {
            const br = ok ? fR[rid] : DARK[0];
            const bg = ok ? fG[rid] : DARK[1];
            const bb = ok ? fB[rid] : DARK[2];
            u32[c] = 0xff000000 | (clamp255((bb * k) >> 8) << 16) | (clamp255((bg * k) >> 8) << 8) | clamp255((br * k) >> 8);
          } else {
            const br = ok ? wR[rid] : DWALL[0];
            const bg = ok ? wG[rid] : DWALL[1];
            const bb = ok ? wB[rid] : DWALL[2];
            u32[c] = 0xff000000 | (clamp255((bb * k) >> 8) << 16) | (clamp255((bg * k) >> 8) << 8) | clamp255((br * k) >> 8);
          }
        }
      }
    }

    tctx.putImageData(img, 0, 0);
    this.tiles.set(key, tile);
    while (this.tiles.size > TILE_CACHE_LIMIT) {
      const first = this.tiles.keys().next().value;
      if (first === undefined) break;
      this.tiles.delete(first);
    }
    return tile;
  }

  /* ---------------- drawing ---------------- */

  private draw(): void {
    const w = this.world;
    const ctx = this.ctx;
    if (!w || !this.active || this.w < 2 || this.h < 2) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const aerial = this.viewMode === 'aerial';
    this.tileDeferred = false;
    if (aerial) {
      // Transparent canvas: the WebGL bird's-eye layer shows through below the markers and grid.
      ctx.clearRect(0, 0, this.w, this.h);
    } else {
      ctx.fillStyle = '#07080a';
      ctx.fillRect(0, 0, this.w, this.h);
    }

    // Visible super-chunk range.
    const [wl, wt] = this.worldOf(0, 0);
    const [wr, wb] = this.worldOf(this.w, this.h);
    const sx0 = floorDiv(Math.floor(wl), 128);
    const sx1 = floorDiv(Math.ceil(wr), 128);
    const sy0 = floorDiv(Math.floor(wt), 128);
    const sy1 = floorDiv(Math.ceil(wb), 128);
    const csx = floorDiv(Math.floor(this.cx), 128);
    const csy = floorDiv(Math.floor(this.cy), 128);

    const visible: SuperChunk[] = [];
    const missing: Array<{ sx: number; sy: number }> = [];
    const wanted = new Map<string, number>();
    for (let sy = sy0; sy <= sy1; sy++) {
      for (let sx = sx0; sx <= sx1; sx++) {
        const sc = this.peekSc(sx, sy);
        if (sc) visible.push(sc);
        else {
          missing.push({ sx, sy });
          wanted.set(`${sx},${sy}`, Math.abs(sx - csx) + Math.abs(sy - csy));
        }
      }
    }
    // Ask the background loader for exactly what is on screen, nearest super-chunks first.
    if (this.loader) this.loader.setWanted('inspector', wanted);

    const ppm = this.ppm;
    const tileSize = Math.ceil(128 * ppm);

    // Dark placeholders under chunks that are still building.
    if (missing.length) {
      ctx.fillStyle = '#0b0d10';
      for (const m of missing) {
        const [x0, y0] = this.screenOf(m.sx * 128, m.sy * 128);
        ctx.fillRect(Math.round(x0), Math.round(y0), tileSize, tileSize);
      }
      if (missing.length <= 12 && tileSize >= 44) {
        ctx.font = '600 9.5px ui-monospace, Menlo, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(232,197,71,0.55)';
        for (const m of missing) {
          const [x0, y0] = this.screenOf(m.sx * 128 + 64, m.sy * 128 + 64);
          ctx.fillText('generating…', x0, y0);
        }
      }
    }

    // Base tiles (1 px per metre). Crisp blocks when zoomed in, filtered when zoomed far out.
    if (!aerial) {
      const smooth = ppm < 1.25;
      ctx.imageSmoothingEnabled = smooth;
      if (smooth) ctx.imageSmoothingQuality = 'high';
      this.tilesThisDraw = 0;
      this.tileDeferred = false;
      for (const sc of visible) {
        const [x0, y0] = this.screenOf(sc.sx * 128, sc.sy * 128);
        const tile = this.tileFor(sc);
        if (!tile) {
          ctx.fillStyle = '#0b0d10';
          ctx.fillRect(Math.round(x0), Math.round(y0), tileSize, tileSize);
          continue;
        }
        ctx.drawImage(tile, Math.round(x0), Math.round(y0), tileSize, tileSize);
      }
      ctx.imageSmoothingEnabled = true;

      // Room labels for the function overlay.
      if (this.overlay === 'function' && ppm >= 1.6 && 128 * ppm >= 46) {
        ctx.font = '600 9.5px ui-monospace, Menlo, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (const sc of visible) {
          for (const r of sc.rooms) {
            const rw = (r.x1 - r.x0 + 1) * ppm;
            const rh = (r.y1 - r.y0 + 1) * ppm;
            const label = FUNCTION_SHORT[r.fn];
            if (rw < label.length * 5.6 + 6 || rh < 12) continue;
            const cxLocal = sc.sx * 128 + (r.x0 + r.x1 + 1) / 2;
            const cyLocal = sc.sy * 128 + (r.y0 + r.y1 + 1) / 2;
            const [px, py] = this.screenOf(cxLocal, cyLocal);
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = 'rgba(6,8,10,0.82)';
            ctx.strokeText(label, px, py);
            ctx.fillStyle = 'rgba(255,255,255,0.92)';
            ctx.fillText(label, px, py);
          }
        }
      }
    }

    // Grid: chunk and super-chunk borders.
    if (this.showGrid) {
      ctx.lineWidth = 1;
      if (32 * ppm >= 16) {
        const chunkMinX = Math.floor(wl / 32);
        const chunkMaxX = Math.ceil(wr / 32);
        const chunkMinY = Math.floor(wt / 32);
        const chunkMaxY = Math.ceil(wb / 32);
        ctx.strokeStyle = 'rgba(255,255,255,0.06)';
        ctx.beginPath();
        for (let cx = chunkMinX; cx <= chunkMaxX; cx++) {
          const px = (cx * 32 - this.cx) * ppm + this.w / 2;
          ctx.moveTo(Math.round(px) + 0.5, 0);
          ctx.lineTo(Math.round(px) + 0.5, this.h);
        }
        for (let cy = chunkMinY; cy <= chunkMaxY; cy++) {
          const py = (cy * 32 - this.cy) * ppm + this.h / 2;
          ctx.moveTo(0, Math.round(py) + 0.5);
          ctx.lineTo(this.w, Math.round(py) + 0.5);
        }
        ctx.stroke();
      }

      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.beginPath();
      for (let sx = sx0; sx <= sx1 + 1; sx++) {
        const px = (sx * 128 - this.cx) * ppm + this.w / 2;
        ctx.moveTo(Math.round(px) + 0.5, 0);
        ctx.lineTo(Math.round(px) + 0.5, this.h);
      }
      for (let sy = sy0; sy <= sy1 + 1; sy++) {
        const py = (sy * 128 - this.cy) * ppm + this.h / 2;
        ctx.moveTo(0, Math.round(py) + 0.5);
        ctx.lineTo(this.w, Math.round(py) + 0.5);
      }
      ctx.stroke();

      // Super-chunk labels (and copy depth summary).
      if (128 * ppm >= 58) {
        ctx.font = '10px ui-monospace, Menlo, Consolas, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        const compact = 128 * ppm < 190;
        for (const sc of visible) {
          const [px, py] = this.screenOf(sc.sx * 128, sc.sy * 128);
          if (px < -100 || py < -20 || px > this.w || py > this.h) continue;
          let label = compact ? `SC ${sc.sx},${sc.sy} · d${sc.copyDepth}` : `SC ${sc.sx},${sc.sy} · ${sc.kit}`;
          if (!compact && sc.copyDepth > 0) label += ` · d${sc.copyDepth}`;
          if (!compact && sc.copy.mutations.length) label += ` · ${sc.copy.mutations.length} mut`;
          const tw = ctx.measureText(label).width;
          ctx.fillStyle = 'rgba(8,10,12,0.68)';
          ctx.fillRect(px + 3, py + 3, tw + 8, 15);
          ctx.fillStyle = 'rgba(255,255,255,0.72)';
          ctx.fillText(label, px + 7, py + 5.5);
        }
      }
    }

    // Depth overlay: large depth labels in the middle of each super-chunk.
    if (!aerial && this.overlay === 'depth' && ppm >= 0.85) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const sc of visible) {
        const [px, py] = this.screenOf(sc.sx * 128 + 64, sc.sy * 128 + 64);
        if (px < -80 || py < -40 || px > this.w + 80 || py > this.h + 40) continue;
        const big = `d${sc.copyDepth}`;
        ctx.font = '700 26px ui-monospace, Menlo, Consolas, monospace';
        ctx.lineWidth = 4;
        ctx.strokeStyle = 'rgba(5,6,8,0.78)';
        ctx.strokeText(big, px, py - 8);
        ctx.fillStyle = 'rgba(255,255,255,0.92)';
        ctx.fillText(big, px, py - 8);
        const muts = sc.copy.mutations.length ? sc.copy.mutations.join(' · ') : 'clean copy';
        ctx.font = '10.5px ui-monospace, Menlo, Consolas, monospace';
        ctx.lineWidth = 3;
        ctx.strokeText(muts, px, py + 13);
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        ctx.fillText(muts, px, py + 13);
      }
    }

    // Stability overlay chunk captions.
    if (!aerial && this.overlay === 'stability' && ppm * 32 >= 62) {
      ctx.font = '600 9.5px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const sc of visible) {
        for (let ly = 0; ly < 4; ly++) {
          for (let lx = 0; lx < 4; lx++) {
            const stable = sc.stableChunks[ly * 4 + lx];
            const [px, py] = this.screenOf(sc.sx * 128 + lx * 32 + 16, sc.sy * 128 + ly * 32 + 16);
            if (px < -40 || py < -20 || px > this.w + 40 || py > this.h + 20) continue;
            const label = stable ? 'stable' : 'unstable';
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = 'rgba(6,8,10,0.8)';
            ctx.strokeText(label, px, py);
            ctx.fillStyle = stable ? 'rgba(160,220,200,0.85)' : 'rgba(255,225,170,0.95)';
            ctx.fillText(label, px, py);
          }
        }
      }
    }

    // Selected super-chunk / chunk outline.
    if (this.selected) {
      const [qx, qy] = this.screenOf(this.selected.sx * 128, this.selected.sy * 128);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(232,197,71,0.4)';
      ctx.strokeRect(Math.round(qx) + 0.5, Math.round(qy) + 0.5, 128 * ppm, 128 * ppm);
    }

    if (this.showMarkers) this.drawMarkers(visible);

    if (this.selected) {
      const [qx, qy] = this.screenOf(this.selected.cx * 32, this.selected.cy * 32);
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(232,197,71,0.95)';
      ctx.strokeRect(Math.round(qx) + 0.5, Math.round(qy) + 0.5, 32 * ppm, 32 * ppm);
    }

    // Player marker (walk mode).
    if (this.player) {
      const [px, py] = this.screenOf(this.player.x, this.player.y);
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(this.player.angle);
      ctx.beginPath();
      ctx.moveTo(9, 0);
      ctx.lineTo(-6, -5.5);
      ctx.lineTo(-3, 0);
      ctx.lineTo(-6, 5.5);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.lineWidth = 1.5;
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    this.opts.onDraw?.({ cx: this.cx, cy: this.cy, ppm: this.ppm, w: this.w, h: this.h });
    if (this.tileDeferred) this.requestDraw();
  }

  private drawMarkers(visible: SuperChunk[]): void {
    const w = this.world!;
    const ctx = this.ctx;
    const TAU = Math.PI * 2;
    const ppm = this.ppm;
    const vw = this.w;
    const vh = this.h;
    const left = this.cx - vw / (2 * ppm);
    const top = this.cy - vh / (2 * ppm);
    const sxOf = (wx: number): number => (wx - left) * ppm;
    const syOf = (wy: number): number => (wy - top) * ppm;

    // Sound sources: batch arcs per style so a room full of fixtures costs two fills, not hundreds.
    // In the aerial preview they only appear when zoomed in, so they do not speckle the textures.
    if (ppm >= (this.viewMode === 'aerial' ? 10 : 1.25)) {
      const showSteady = ppm >= 2;
      const def = this.humDefault;
      const buzz = this.humBuzz;
      def.length = 0;
      buzz.length = 0;
      for (const sc of visible) {
        const ox = sc.sx * 128;
        const oy = sc.sy * 128;
        for (const s of sc.dressing.soundSources) {
          if (!showSteady && s.state === 'steady') continue;
          const px = sxOf(ox + s.x);
          if (px < -8 || px > vw + 8) continue;
          const py = syOf(oy + s.y);
          if (py < -8 || py > vh + 8) continue;
          const arr = s.state === 'buzz' ? buzz : def;
          arr.push(px, py);
        }
      }
      ctx.fillStyle = 'rgba(111,211,230,0.13)';
      ctx.beginPath();
      for (let i = 0; i < def.length; i += 2) {
        ctx.moveTo(def[i] + 3.4, def[i + 1]);
        ctx.arc(def[i], def[i + 1], 3.4, 0, TAU);
      }
      for (let i = 0; i < buzz.length; i += 2) {
        ctx.moveTo(buzz[i] + 3.4, buzz[i + 1]);
        ctx.arc(buzz[i], buzz[i + 1], 3.4, 0, TAU);
      }
      ctx.fill();
      ctx.fillStyle = 'rgba(111,211,230,0.88)';
      ctx.beginPath();
      for (let i = 0; i < def.length; i += 2) {
        ctx.moveTo(def[i] + 1.3, def[i + 1]);
        ctx.arc(def[i], def[i + 1], 1.3, 0, TAU);
      }
      ctx.fill();
      ctx.fillStyle = 'rgba(255,214,120,0.9)';
      ctx.beginPath();
      for (let i = 0; i < buzz.length; i += 2) {
        ctx.moveTo(buzz[i] + 1.3, buzz[i + 1]);
        ctx.arc(buzz[i], buzz[i + 1], 1.3, 0, TAU);
      }
      ctx.fill();
    }

    // Errors: batch the minor dots, draw the (few) major rings one by one.
    const minor = this.errMinor;
    minor.length = 0;
    for (const sc of visible) {
      const ox = sc.sx * 128;
      const oy = sc.sy * 128;
      for (const e of sc.errors) {
        const px = sxOf(ox + e.gx + 0.5);
        if (px < -12 || px > vw + 12) continue;
        const py = syOf(oy + e.gy + 0.5);
        if (py < -12 || py > vh + 12) continue;
        const major = e.severity === 'major';
        if (!major && ppm < 0.95) continue;
        if (!major) {
          minor.push(px, py);
          continue;
        }
        ctx.beginPath();
        ctx.arc(px, py, 6.5, 0, TAU);
        ctx.strokeStyle = 'rgba(255,85,85,0.55)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(px, py, 3.6, 0, TAU);
        ctx.fillStyle = '#ff5555';
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(20,4,4,0.9)';
        ctx.stroke();
      }
    }
    if (minor.length) {
      ctx.beginPath();
      for (let i = 0; i < minor.length; i += 2) {
        ctx.moveTo(minor[i] + 2.6, minor[i + 1]);
        ctx.arc(minor[i], minor[i + 1], 2.6, 0, TAU);
      }
      ctx.fillStyle = '#f0a63a';
      ctx.fill();
    }

    // Links and their trigger sockets in the world.
    const showLinkLabels = ppm >= 2.4 && 128 * ppm >= 58;
    ctx.font = '600 9.5px ui-monospace, Menlo, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    const size = Math.max(3, ppm * 0.8);
    const half = size / 2;
    for (const sc of visible) {
      for (const link of sc.links) {
        for (const end of [link.a, link.b]) {
          if (end.space !== 'world' || end.sx === undefined || end.sy === undefined) continue;
          if (end.sx !== sc.sx || end.sy !== sc.sy) continue;
          const color = LINK_COLORS[link.kind] ?? '#b47cf0';
          let lx = 0;
          let ly = 0;
          for (const c of end.trigger) {
            const px = sxOf(end.sx * 128 + (c % 128) + 0.5);
            if (px < -10 || px > vw + 10) continue;
            const py = syOf(end.sy * 128 + ((c / 128) | 0) + 0.5);
            if (py < -10 || py > vh + 10) continue;
            ctx.fillStyle = color;
            ctx.strokeStyle = 'rgba(8,6,12,0.85)';
            ctx.lineWidth = 1;
            ctx.fillRect(px - half, py - half, size, size);
            ctx.strokeRect(px - half, py - half, size, size);
            lx = px;
            ly = py;
          }
          if (showLinkLabels && lx) {
            const label = link.taggedError ? `${link.kind} (error)` : link.kind;
            const tw = ctx.measureText(label).width;
            ctx.fillStyle = 'rgba(8,6,12,0.72)';
            ctx.fillRect(lx - tw / 2 - 3, ly - 19, tw + 6, 12);
            ctx.fillStyle = color;
            ctx.textAlign = 'center';
            ctx.fillText(label, lx, ly - 8.5);
            ctx.textAlign = 'left';
          }
        }
      }
    }

    // Entries.
    for (const e of w.entries) {
      const px = sxOf(e.x);
      if (px < -20 || px > vw + 20) continue;
      const py = syOf(e.y);
      if (py < -20 || py > vh + 20) continue;
      ctx.beginPath();
      ctx.moveTo(px, py - 7);
      ctx.lineTo(px + 7, py);
      ctx.lineTo(px, py + 7);
      ctx.lineTo(px - 7, py);
      ctx.closePath();
      ctx.fillStyle = '#e8c547';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(20,16,3,0.9)';
      ctx.stroke();
      ctx.font = '600 10px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const label = `ENTRY · ${e.siteId}`;
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(10,9,4,0.75)';
      ctx.fillRect(px + 11, py - 8, tw + 6, 15);
      ctx.fillStyle = '#e8c547';
      ctx.fillText(label, px + 14, py);
    }
  }
}
