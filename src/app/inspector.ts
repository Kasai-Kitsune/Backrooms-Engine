// Inspector: 2D map of the endless world with field overlays, room labels and engine markers.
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
const css = (c: RGB): string => `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`;
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const shade = (c: RGB, f: number): RGB => [c[0] * f, c[1] * f, c[2] * f];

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

const hash2 = (x: number, y: number): number => {
  const v = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return v - Math.floor(v);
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

export class Inspector {
  private world: World | null = null;
  private ctx: CanvasRenderingContext2D;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private cx = 64;
  private cy = 64;
  private ppm = 3;
  overlay: OverlayId = 'kit';
  showMarkers = true;
  showGrid = true;
  private selected: InspectorSelection | null = null;
  private player: { x: number; y: number; angle: number } | null = null;
  private tiles = new Map<string, HTMLCanvasElement>();
  private raf = 0;
  private drag: { px: number; py: number; cx: number; cy: number; moved: boolean; id: number } | null = null;
  private ro: ResizeObserver;
  private disposed = false;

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

  /* ---------------- public API ---------------- */

  setWorld(world: World): void {
    this.world = world;
    this.tiles.clear();
    this.selected = null;
    const spawn = world.getSpawn();
    this.cx = spawn.x;
    this.cy = spawn.y;
    this.ppm = 3;
    this.requestDraw();
    this.notifyView();
  }

  setOverlay(id: OverlayId): void {
    this.overlay = id;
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
    if (ppm !== undefined) this.ppm = Math.max(0.35, Math.min(16, ppm));
    this.requestDraw();
    this.notifyView();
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
    this.ppm = Math.max(0.35, Math.min(16, this.ppm * factor));
    this.requestDraw();
    this.notifyView();
  }

  destroy(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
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
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.requestDraw();
    this.notifyView();
  }

  private screenOf(wx: number, wy: number): [number, number] {
    return [(wx - this.cx) * this.ppm + this.w / 2, (wy - this.cy) * this.ppm + this.h / 2];
  }

  private worldOf(px: number, py: number): [number, number] {
    return [(px - this.w / 2) / this.ppm + this.cx, (py - this.h / 2) / this.ppm + this.cy];
  }

  private bindEvents(): void {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      c.setPointerCapture(e.pointerId);
      this.drag = { px: e.clientX, py: e.clientY, cx: this.cx, cy: this.cy, moved: false, id: e.pointerId };
    });
    c.addEventListener('pointermove', (e) => {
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
      if (!this.drag || this.drag.id !== e.pointerId) return;
      const wasClick = !this.drag.moved;
      this.drag = null;
      c.classList.remove('dragging');
      if (wasClick) {
        const rect = c.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        this.clickAt(px, py);
      } else {
        this.notifyView();
      }
    };
    c.addEventListener('pointerup', endDrag);
    c.addEventListener('pointercancel', () => {
      this.drag = null;
      c.classList.remove('dragging');
    });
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
        this.ppm = Math.max(0.35, Math.min(16, this.ppm * factor));
        // Keep the world point under the cursor fixed.
        this.cx = wx - (px - this.w / 2) / this.ppm;
        this.cy = wy - (py - this.h / 2) / this.ppm;
        this.requestDraw();
        this.notifyView();
      },
      { passive: false },
    );
    c.addEventListener('dblclick', (e) => {
      const rect = c.getBoundingClientRect();
      const [wx, wy] = this.worldOf(e.clientX - rect.left, e.clientY - rect.top);
      this.focusOn(Math.floor(wx), Math.floor(wy), Math.min(10, this.ppm * 1.8));
    });
  }

  private emitHover(px: number, py: number): void {
    const w = this.world;
    if (!w) return;
    const [wx, wy] = this.worldOf(px, py);
    const gx = Math.floor(wx);
    const gy = Math.floor(wy);
    const info = w.cellAt(gx, gy);
    const sc = w.getSuperChunk(info.sx, info.sy);
    const room = info.roomId >= 0 ? sc.rooms.find((r) => r.id === info.roomId) : undefined;
    const kind = info.type === CELL_FLOOR ? 'floor' : info.type === CELL_COLUMN ? 'column' : 'wall';
    const fnName = room ? FUNCTION_SHORT[room.fn] : '—';
    const parts = [
      `cell ${gx},${gy}`,
      `chunk ${floorDiv(gx, 32)},${floorDiv(gy, 32)}`,
      `SC ${info.sx},${info.sy}`,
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
    const info = w.cellAt(gx, gy);
    const sc = w.getSuperChunk(info.sx, info.sy);
    this.opts.onSelect(sc, gx, gy);
  }

  private notifyView(): void {
    if (!this.world || this.w < 2 || this.h < 2) return;
    const radius = Math.min(this.w, this.h) / (2 * this.ppm) + 12;
    this.opts.onView(this.cx, this.cy, radius);
  }

  private requestDraw(): void {
    if (this.disposed || this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  /* ---------------- tile rendering ---------------- */

  private tileFor(sc: SuperChunk): HTMLCanvasElement {
    const w = this.world!;
    const key = `${this.overlay}|${sc.seed}|${w.overrideVersion}`;
    const hit = this.tiles.get(key);
    if (hit) return hit;
    const tile = document.createElement('canvas');
    tile.width = TILE;
    tile.height = TILE;
    const tctx = tile.getContext('2d')!;
    const img = tctx.createImageData(TILE, TILE);
    const data = img.data;
    // Unstable alcoves are delta grid overrides on top of the immutable plan.
    const overrideAt = new Map<number, { type: number; roomId: number }>();
    for (const o of w.overridesInSuperChunk(sc.sx, sc.sy)) overrideAt.set(o.ly * TILE + o.lx, { type: o.type, roomId: o.roomId });
    const kit = kits[sc.kit];
    const blendKit = sc.kitMix ? kits[sc.kitMix.kit] : null;
    const kitRgb = fn(kit.color);
    const kitColor = blendKit && sc.kitMix ? mix(kitRgb, fn(blendKit.color), sc.kitMix.mix) : kitRgb;
    const baseFamily = kit.families[sc.materialFamily.blend < 0.5 ? sc.materialFamily.lower : sc.materialFamily.upper] ?? kit.families[0];

    const roomById = new Map<number, Room>();
    for (const r of sc.rooms) roomById.set(r.id, r);

    // Per-room colours for overlays that depend on the room.
    const roomFloor = new Map<number, RGB>();
    const roomWall = new Map<number, RGB>();
    const roomJitter = new Map<number, number>();
    const roomLabel = new Map<number, string>();

    if (this.overlay === 'function') {
      for (const r of sc.rooms) {
        const base = fn(FUNCTION_COLORS[r.fn]);
        roomFloor.set(r.id, shade(base, 0.82));
        roomWall.set(r.id, shade(base, 0.34));
      }
    } else if (this.overlay === 'errors') {
      const sev = new Map<number, 'minor' | 'major'>();
      for (const e of sc.errors) {
        if (e.roomId === undefined) continue;
        if (e.severity === 'major' || !sev.has(e.roomId)) sev.set(e.roomId, e.severity);
      }
      for (const r of sc.rooms) {
        const s = sev.get(r.id);
        roomFloor.set(r.id, fn(s === 'major' ? '#8a2c2c' : s === 'minor' ? '#75521c' : '#24272d'));
        roomWall.set(r.id, fn('#0d0f12'));
      }
    } else if (this.overlay === 'budget' || this.overlay === 'decay') {
      for (const r of sc.rooms) {
        const mx = sc.sx * 128 + (r.x0 + r.x1) / 2;
        const my = sc.sy * 128 + (r.y0 + r.y1) / 2;
        const s = w.sampleArea(mx, my);
        const c = this.overlay === 'budget' ? ramp(BUDGET_RAMP, s.errorMul) : ramp(DECAY_RAMP, s.decay);
        roomFloor.set(r.id, c);
        roomWall.set(r.id, shade(c, 0.32));
      }
    }

    const depthColor = ramp(DEPTH_RAMP, sc.copyDepth);
    const stableFloor: RGB = fn('#23443d');
    const stableWall: RGB = fn('#0b0f0e');
    const unstableFloor: RGB = fn('#b9792a');
    const unstableWall: RGB = fn('#3a270d');

    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const c = y * TILE + x;
        const ov = overrideAt.size ? overrideAt.get(c) : undefined;
        const t = ov ? ov.type : sc.cellType[c];
        const rid = ov && ov.type === CELL_FLOOR ? ov.roomId : sc.roomId[c];
        const o = c * 4;
        let col: RGB;

        if (this.overlay === 'stability') {
          const chunk = (y >> 5) * 4 + (x >> 5);
          const stable = sc.stableChunks[chunk];
          if (t === CELL_FLOOR) {
            col = stable ? stableFloor : unstableFloor;
            if (!stable) {
              // Diagonal hatch marks unstable chunks.
              const h = (x + y) % 6;
              if (h < 2) col = mix(col, fn('#f0c060'), 0.22);
            } else if ((x + y) % 2 === 0) {
              col = shade(col, 0.93);
            }
            const j = 1 + (hash2(x, y) - 0.5) * 0.05;
            col = shade(col, j);
          } else {
            col = t === CELL_COLUMN ? fn('#e8c547') : stable ? stableWall : unstableWall;
          }
        } else if (this.overlay === 'depth') {
          if (t === CELL_FLOOR) {
            col = shade(depthColor, rid >= 0 ? 0.86 + (hash2(x, y) - 0.5) * 0.07 : 0.8);
          } else {
            col = t === CELL_COLUMN ? fn('#e8c547') : shade(depthColor, 0.3);
          }
        } else if (this.overlay === 'budget' || this.overlay === 'decay' || this.overlay === 'function' || this.overlay === 'errors') {
          if (t === CELL_FLOOR) {
            const base = (rid >= 0 ? roomFloor.get(rid) : undefined) ?? fn('#1b1d21');
            const j = 1 + (hash2(x, y) - 0.5) * 0.06;
            col = shade(base, j);
          } else {
            const base = (rid >= 0 ? roomWall.get(rid) : undefined) ?? fn('#0b0d0f');
            col = t === CELL_COLUMN ? fn('#e8c547') : base;
          }
        } else if (this.overlay === 'kit') {
          if (t === CELL_FLOOR) {
            const room = roomById.get(rid);
            let base: RGB;
            if (room?.materialOverride !== undefined) {
              const f = kit.families[room.materialOverride] ?? baseFamily;
              base = mix(fn(f.floor.color), kitColor, 0.3);
            } else {
              base = mix(fn(baseFamily.floor.color), kitColor, 0.62);
            }
            // Soft second kit bleeds in as a fine dither.
            const j = 1 + (hash2(x, y) - 0.5) * 0.08;
            col = shade(base, j);
          } else if (t === CELL_COLUMN) {
            col = fn('#e8c547');
          } else {
            const room = roomById.get(rid);
            const baseWall = room?.materialOverride !== undefined ? fn((kit.families[room.materialOverride] ?? baseFamily).wall.color) : fn(baseFamily.wall.color);
            col = shade(mix(baseWall, kitColor, 0.25), 0.42);
          }
        } else {
          // material drift: per-cell dither between the lower and upper families.
          const room = roomById.get(rid);
          let fam: number;
          if (room?.materialOverride !== undefined) fam = room.materialOverride;
          else {
            const { lower, upper, blend } = sc.materialFamily;
            fam = blend <= 0.02 ? lower : blend >= 0.98 ? upper : hash2(x * 1.3 + 11, y * 1.7 + 5) < blend ? upper : lower;
          }
          const f = kit.families[Math.max(0, Math.min(4, fam))] ?? baseFamily;
          if (t === CELL_FLOOR) {
            const noise = 1 + (hash2(x, y) - 0.5) * 0.08;
            col = shade(fn(f.floor.color), noise);
          } else if (t === CELL_COLUMN) {
            col = fn('#e8c547');
          } else {
            col = shade(fn(f.wall.color), 0.42 + (hash2(x, y) - 0.5) * 0.04);
          }
        }

        data[o] = Math.max(0, Math.min(255, col[0]));
        data[o + 1] = Math.max(0, Math.min(255, col[1]));
        data[o + 2] = Math.max(0, Math.min(255, col[2]));
        data[o + 3] = 255;
      }
    }
    tctx.putImageData(img, 0, 0);

    if (this.tiles.size > 240) {
      const first = this.tiles.keys().next().value;
      if (first !== undefined) this.tiles.delete(first);
    }
    this.tiles.set(key, tile);
    return tile;
  }

  /* ---------------- drawing ---------------- */

  private draw(): void {
    const w = this.world;
    const ctx = this.ctx;
    if (!w || this.w < 2 || this.h < 2) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#07080a';
    ctx.fillRect(0, 0, this.w, this.h);

    // Visible super-chunk range.
    const [wl, wt] = this.worldOf(0, 0);
    const [wr, wb] = this.worldOf(this.w, this.h);
    const sx0 = floorDiv(Math.floor(wl), 128);
    const sx1 = floorDiv(Math.ceil(wr), 128);
    const sy0 = floorDiv(Math.floor(wt), 128);
    const sy1 = floorDiv(Math.ceil(wb), 128);

    const visible: SuperChunk[] = [];
    for (let sy = sy0; sy <= sy1; sy++) {
      for (let sx = sx0; sx <= sx1; sx++) {
        try {
          visible.push(w.getSuperChunk(sx, sy));
        } catch (err) {
          // Keep the map alive; show the failure in the console.
          console.error('super-chunk generation failed', sx, sy, err);
        }
      }
    }

    // Base tiles (1 px per metre). Crisp blocks when zoomed in, filtered when zoomed far out.
    const smooth = this.ppm < 1.25;
    ctx.imageSmoothingEnabled = smooth;
    if (smooth) ctx.imageSmoothingQuality = 'high';
    for (const sc of visible) {
      const [x0, y0] = this.screenOf(sc.sx * 128, sc.sy * 128);
      const size = Math.ceil(128 * this.ppm);
      ctx.drawImage(this.tileFor(sc), Math.round(x0), Math.round(y0), size, size);
    }
    ctx.imageSmoothingEnabled = true;

    // Room labels for the function overlay.
    if (this.overlay === 'function' && this.ppm >= 1.6 && 128 * this.ppm >= 46) {
      ctx.font = '600 9.5px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const sc of visible) {
        for (const r of sc.rooms) {
          const rw = (r.x1 - r.x0 + 1) * this.ppm;
          const rh = (r.y1 - r.y0 + 1) * this.ppm;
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

    // Grid: chunk and super-chunk borders.
    if (this.showGrid) {
      ctx.lineWidth = 1;
      if (32 * this.ppm >= 16) {
        const chunkMinX = Math.floor(wl / 32);
        const chunkMaxX = Math.ceil(wr / 32);
        const chunkMinY = Math.floor(wt / 32);
        const chunkMaxY = Math.ceil(wb / 32);
        ctx.strokeStyle = 'rgba(255,255,255,0.06)';
        ctx.beginPath();
        for (let cx = chunkMinX; cx <= chunkMaxX; cx++) {
          const [px] = this.screenOf(cx * 32, 0);
          ctx.moveTo(Math.round(px) + 0.5, 0);
          ctx.lineTo(Math.round(px) + 0.5, this.h);
        }
        for (let cy = chunkMinY; cy <= chunkMaxY; cy++) {
          const [, py] = this.screenOf(0, cy * 32);
          ctx.moveTo(0, Math.round(py) + 0.5);
          ctx.lineTo(this.w, Math.round(py) + 0.5);
        }
        ctx.stroke();
      }

      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.beginPath();
      for (let sx = sx0; sx <= sx1 + 1; sx++) {
        const [px] = this.screenOf(sx * 128, 0);
        ctx.moveTo(Math.round(px) + 0.5, 0);
        ctx.lineTo(Math.round(px) + 0.5, this.h);
      }
      for (let sy = sy0; sy <= sy1 + 1; sy++) {
        const [, py] = this.screenOf(0, sy * 128);
        ctx.moveTo(0, Math.round(py) + 0.5);
        ctx.lineTo(this.w, Math.round(py) + 0.5);
      }
      ctx.stroke();

      // Super-chunk labels (and copy depth summary).
      ctx.font = '10px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      for (const sc of visible) {
        if (128 * this.ppm < 58) break;
        const [px, py] = this.screenOf(sc.sx * 128, sc.sy * 128);
        if (px < -100 || py < -20 || px > this.w || py > this.h) continue;
        const compact = 128 * this.ppm < 190;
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

    // Depth overlay: large depth labels in the middle of each super-chunk.
    if (this.overlay === 'depth' && this.ppm >= 0.85) {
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
    if (this.overlay === 'stability' && this.ppm * 32 >= 62) {
      ctx.font = '600 9.5px ui-monospace, Menlo, Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const sc of visible) {
        for (let ly = 0; ly < 4; ly++) {
          for (let lx = 0; lx < 4; lx++) {
            const stable = sc.stableChunks[ly * 4 + lx];
            const cxw = sc.sx * 128 + lx * 32 + 16;
            const cyw = sc.sy * 128 + ly * 32 + 16;
            const [px, py] = this.screenOf(cxw, cyw);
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
      ctx.strokeRect(Math.round(qx) + 0.5, Math.round(qy) + 0.5, 128 * this.ppm, 128 * this.ppm);
    }

    if (this.showMarkers) this.drawMarkers(visible);

    if (this.selected) {
      const [qx, qy] = this.screenOf(this.selected.cx * 32, this.selected.cy * 32);
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(232,197,71,0.95)';
      ctx.strokeRect(Math.round(qx) + 0.5, Math.round(qy) + 0.5, 32 * this.ppm, 32 * this.ppm);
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
  }

  private drawMarkers(visible: SuperChunk[]): void {
    const w = this.world!;
    const ctx = this.ctx;

    // Sound sources (live fixtures, SC-local in the plan). Hidden when far zoomed out.
    if (this.ppm >= 1.25) {
      for (const sc of visible) {
        for (const s of sc.dressing.soundSources) {
          if (this.ppm < 2 && s.state === 'steady') continue;
        const [px, py] = this.screenOf(sc.sx * 128 + s.x, sc.sy * 128 + s.y);
        if (px < -8 || py < -8 || px > this.w + 8 || py > this.h + 8) continue;
        ctx.beginPath();
        ctx.arc(px, py, 3.4, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(111,211,230,0.13)';
        ctx.fill();
          ctx.beginPath();
          ctx.arc(px, py, 1.3, 0, Math.PI * 2);
          ctx.fillStyle = s.state === 'buzz' ? 'rgba(255,214,120,0.9)' : 'rgba(111,211,230,0.88)';
          ctx.fill();
        }
      }
    }

    // Errors.
    for (const sc of visible) {
      for (const e of sc.errors) {
        const [px, py] = this.screenOf(e.gx + 0.5, e.gy + 0.5);
        if (px < -12 || py < -12 || px > this.w + 12 || py > this.h + 12) continue;
        const major = e.severity === 'major';
        if (!major && this.ppm < 0.95) continue;
        if (major) {
          ctx.beginPath();
          ctx.arc(px, py, 6.5, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(255,85,85,0.55)';
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(px, py, 3.6, 0, Math.PI * 2);
          ctx.fillStyle = '#ff5555';
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = 'rgba(20,4,4,0.9)';
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.arc(px, py, 2.6, 0, Math.PI * 2);
          ctx.fillStyle = '#f0a63a';
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = 'rgba(20,12,2,0.9)';
          ctx.stroke();
        }
      }
    }

    // Links and their trigger sockets in the world.
    ctx.font = '600 9.5px ui-monospace, Menlo, Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    for (const sc of visible) {
      for (const link of sc.links) {
        for (const end of [link.a, link.b]) {
          if (end.space !== 'world' || end.sx === undefined || end.sy === undefined) continue;
          if (end.sx !== sc.sx || end.sy !== sc.sy) continue;
          const color = LINK_COLORS[link.kind] ?? '#b47cf0';
          let lx = 0;
          let ly = 0;
          for (const c of end.trigger) {
            const tx = end.sx * 128 + (c % 128) + 0.5;
            const ty = end.sy * 128 + ((c / 128) | 0) + 0.5;
            const [px, py] = this.screenOf(tx, ty);
            if (px < -10 || py < -10 || px > this.w + 10 || py > this.h + 10) continue;
            const size = Math.max(3, this.ppm * 0.8);
            ctx.fillStyle = color;
            ctx.strokeStyle = 'rgba(8,6,12,0.85)';
            ctx.lineWidth = 1;
            ctx.fillRect(px - size / 2, py - size / 2, size, size);
            ctx.strokeRect(px - size / 2, py - size / 2, size, size);
            lx = px;
            ly = py;
          }
          if (this.ppm >= 2.4 && lx && 128 * this.ppm >= 58) {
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
      const [px, py] = this.screenOf(e.x, e.y);
      if (px < -20 || py < -20 || px > this.w + 20 || py > this.h + 20) continue;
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
