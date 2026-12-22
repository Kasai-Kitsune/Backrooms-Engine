// Walk prototype: first-person software raycaster on the 1 m grid. It consumes the same public API
// as any game would: chunk views, cell queries, triggers, deltas and observation memory.
import {
  World,
  floorDiv,
  kitById,
  propsData,
  type KitId,
  type LightState,
  type Pocket,
  type Room,
  type SuperChunk,
  type TriggerResult,
} from '../core/index';
import { HumAudio, type AudioVoice } from './audio';
import { FUNCTION_SHORT } from './inspector';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export interface WalkStatus {
  space: 'world' | 'pocket';
  pocketId?: string;
  pocketSize?: number;
  pocketRooms?: number;
  x: number;
  y: number;
  angle: number;
  gx: number;
  gy: number;
  sx?: number;
  sy?: number;
  cx?: number;
  cy?: number;
  chunkStable?: boolean;
  roomId: number;
  roomFn: string;
  roomArea?: number;
  ceiling?: number;
  kit: string;
  copyDepth?: number;
  mutations?: string[];
  scErrors: number;
  nearbyErrors: number;
  liveFixtures: number;
  deadFixtures: number;
  linksNearby: number;
  pendingUnstable: number;
  seenChunks: number;
  trigger: string | null;
  vhs: boolean;
  soundOn: boolean;
}

export interface WalkCallbacks {
  onStatus: (status: WalkStatus) => void;
}

type RGB = [number, number, number];

interface FamColors {
  wall: RGB;
  floor: RGB;
  ceil: RGB;
  wallPat: string;
  floorPat: string;
  ceilPat: string;
}

interface Prepared {
  empty: boolean;
  pocket: boolean;
  ox: number;
  oy: number;
  size: number;
  kitId: KitId;
  cellType: Uint8Array;
  roomId: Int16Array;
  fam: Int16Array;
  ceil: Float32Array;
  colors: FamColors[];
}

interface Sprite {
  x: number;
  y: number;
  zBase: number;
  zTop: number;
  halfW: number;
  color: RGB;
  glow: boolean;
  light: number;
}

const EYE = 1.62;
const NOMINAL_CEIL = 2.8;
const FOV = (75 * Math.PI) / 180;
const MAX_DIST = 42;

const hex = (s: string): RGB => {
  const h = s.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};

const hashNum = (x: number): number => {
  const v = Math.sin(x * 12.9898 + 4.1414) * 43758.5453;
  return v - Math.floor(v);
};

const PROP_PALETTE: RGB[] = [
  [150, 128, 96],
  [122, 106, 86],
  [98, 92, 84],
  [138, 120, 94],
  [108, 116, 122],
  [142, 126, 106],
  [88, 98, 86],
  [130, 98, 80],
  [176, 160, 128],
  [92, 84, 78],
  [112, 102, 112],
  [160, 140, 110],
];

const PROP_COLORS = new Map<string, RGB>();
const propColor = (defId: string): RGB => {
  let c = PROP_COLORS.get(defId);
  if (c) return c;
  let h = 0;
  for (let i = 0; i < defId.length; i++) h = (h * 31 + defId.charCodeAt(i)) >>> 0;
  c = PROP_PALETTE[h % PROP_PALETTE.length];
  PROP_COLORS.set(defId, c);
  return c;
};

// Rooms stay bright and flat; dead or missing fixtures only take the edge off.
const LIGHT_WEIGHTS: Record<LightState, number> = { steady: 1, buzz: 0.95, flicker: 0.84, dead: 0.42 };

/** Numeric key for a delta grid override cell (supports negative world coordinates). */
const OV_STRIDE = 1 << 22;
const ovKey = (gx: number, gy: number): number => gy * OV_STRIDE + gx;

const CUE_TEXT: Record<string, string> = {
  vent_groan: 'A vent groans somewhere.',
  pipe_tick: 'A pipe ticks.',
  distant_thud: 'A distant thud.',
};

/* ------------------------------------------------------------------ */
/* WalkMode                                                            */
/* ------------------------------------------------------------------ */

export class WalkMode {
  private world: World;
  private ctx: CanvasRenderingContext2D;
  private W = 320;
  private H = 180;
  private img: ImageData | null = null;
  private buf: Uint32Array = new Uint32Array(0);
  private zbuf: Float32Array = new Float32Array(0);

  private space: { kind: 'world' } | { kind: 'pocket'; pocket: Pocket } = { kind: 'world' };
  private px = 64.5;
  private py = 64.5;
  private angle = 0;
  private running = false;
  private raf = 0;
  private lastT = 0;
  private time = 0;
  private bobPhase = 0;
  private bob = 0;

  private keys = new Set<string>();
  private locked = false;
  private audio = new HumAudio();
  vhs = false;

  // world streaming near the player
  private grid: Array<SuperChunk | null> = [];
  private gridSx = NaN;
  private gridSy = NaN;
  private prepCache = new WeakMap<SuperChunk, Prepared>();
  private currentSC: SuperChunk | null = null;
  private currentPrep: Prepared | null = null;
  private pocketPrep: Prepared | null = null;
  private voidPrep: Prepared;

  private overrides = new Map<number, { type: number; roomId: number }>();
  private bright = new Map<number, number>();
  private flickerRooms = new Set<number>();
  private flickerOn = true;
  private flickerMul = 1;

  private trigger: TriggerResult | null = null;
  private triggerLabel: string | null = null;
  private pocketReturn = false;
  private activeLinkId: string | null = null;
  private lastCellKey = '';
  private announced = new Set<string>();
  private nearby = { errors: 0, links: 0, live: 0, dead: 0 };

  private obsTimer = 0;
  private stepTimer = 0;
  private statusTimer = 0;
  private toastTimer = 0;
  private ro: ResizeObserver;

  constructor(
    private canvas: HTMLCanvasElement,
    private wrap: HTMLElement,
    private hudEl: HTMLElement,
    private hintEl: HTMLElement,
    private toastEl: HTMLElement,
    private worldIn: World,
    private cb: WalkCallbacks,
  ) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas not available');
    this.ctx = ctx;
    this.world = worldIn;
    const dummy: FamColors = {
      wall: [60, 60, 60],
      floor: [40, 40, 40],
      ceil: [30, 30, 30],
      wallPat: 'concrete',
      floorPat: 'concrete',
      ceilPat: 'drop',
    };
    this.voidPrep = {
      empty: true,
      pocket: false,
      ox: 0,
      oy: 0,
      size: 1,
      kitId: 'common_backrooms',
      cellType: new Uint8Array([1]),
      roomId: new Int16Array([-1]),
      fam: new Int16Array(1),
      ceil: new Float32Array([NOMINAL_CEIL]),
      colors: [dummy, dummy, dummy, dummy, dummy],
    };
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(wrap);
    this.resize();
    this.resetToSpawn();
  }

  /* ---------------- lifecycle ---------------- */

  setWorld(world: World): void {
    this.world = world;
    this.prepCache = new WeakMap();
    this.grid = [];
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.announced.clear();
    this.resetToSpawn();
    this.callbacksStatus();
  }

  private resetToSpawn(): void {
    const spawn = this.world.getSpawn();
    this.space = { kind: 'world' };
    this.pocketPrep = null;
    this.px = spawn.x;
    this.py = spawn.y;
    this.angle = spawn.angle;
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.activeLinkId = null;
    this.lastCellKey = '';
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.ensureGrid(Math.floor(this.px), Math.floor(this.py));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.audio.setPaused(false);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('pointerlockchange', this.onLockChange);
    this.canvas.addEventListener('mousemove', this.onMouseMove);
    this.canvas.addEventListener('click', this.onCanvasClick);
    this.lastT = performance.now();
    this.loop(this.lastT);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('pointerlockchange', this.onLockChange);
    this.canvas.removeEventListener('mousemove', this.onMouseMove);
    this.canvas.removeEventListener('click', this.onCanvasClick);
    this.keys.clear();
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
    this.audio.update([], { x: this.px, y: this.py, angle: this.angle });
    this.audio.setPaused(true);
  }

  destroy(): void {
    this.stop();
    this.ro.disconnect();
    this.audio.dispose();
  }

  async toggleSound(): Promise<boolean> {
    const on = await this.audio.toggle();
    const btn = document.getElementById('walkSoundBtn');
    if (btn) {
      btn.textContent = `sound: ${on ? 'on' : 'off'}`;
      btn.classList.toggle('on', on);
    }
    return on;
  }

  setVhs(on: boolean): void {
    this.vhs = on;
    this.wrap.classList.toggle('vhs', on);
    const btn = document.getElementById('walkVhsBtn');
    if (btn) {
      btn.textContent = `VHS: ${on ? 'on' : 'off'}`;
      btn.classList.toggle('on', on);
    }
  }

  private resize(): void {
    const rect = this.wrap.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) return;
    const W = 320;
    const H = Math.max(120, Math.min(340, Math.round((W * rect.height) / rect.width)));
    if (W === this.W && H === this.H && this.img) return;
    this.W = W;
    this.H = H;
    this.canvas.width = W;
    this.canvas.height = H;
    this.img = this.ctx.createImageData(W, H);
    this.buf = new Uint32Array(this.img.data.buffer);
    this.zbuf = new Float32Array(W);
  }

  /* ---------------- status ---------------- */

  private callbacksStatus(): void {
    const w = this.world;
    const gx = Math.floor(this.px);
    const gy = Math.floor(this.py);
    const base: WalkStatus = {
      space: this.space.kind,
      x: this.px,
      y: this.py,
      angle: this.angle,
      gx,
      gy,
      roomId: -1,
      roomFn: '—',
      kit: '—',
      scErrors: 0,
      nearbyErrors: this.nearby.errors,
      liveFixtures: this.nearby.live,
      deadFixtures: this.nearby.dead,
      linksNearby: this.nearby.links,
      pendingUnstable: 0,
      seenChunks: 0,
      trigger: this.triggerLabel,
      vhs: this.vhs,
      soundOn: this.audio.enabled,
    };
    try {
      base.pendingUnstable = w.pendingUnstableChunks().length;
      const obs = (w.observation as unknown as { states?: Map<string, unknown> }).states;
      base.seenChunks = obs ? obs.size : 0;
    } catch {
      /* ignore */
    }
    if (this.space.kind === 'pocket' && this.space.pocket) {
      const p = this.space.pocket;
      const room = p.rooms.find((r) => r.id === this.roomIdAtReal(gx, gy));
      base.pocketId = p.id;
      base.pocketSize = p.size;
      base.pocketRooms = p.rooms.length;
      base.kit = p.kit;
      base.roomId = room?.id ?? -1;
      base.roomFn = room ? FUNCTION_SHORT[room.fn] : '—';
      base.roomArea = room?.area;
      base.ceiling = room?.ceiling;
    } else {
      const sc = this.currentSC;
      if (sc) {
        const info = w.getChunkAtCell(gx, gy);
        const room = sc.rooms.find((r) => r.id === w.roomIdAt(gx, gy));
        base.sx = info.sx;
        base.sy = info.sy;
        base.cx = info.cx;
        base.cy = info.cy;
        base.chunkStable = w.chunkStable(info.cx, info.cy);
        base.kit = sc.kit + (sc.kitMix ? ` + ${sc.kitMix.kit} ${(sc.kitMix.mix * 100).toFixed(0)}%` : '');
        base.copyDepth = sc.copyDepth;
        base.mutations = sc.copy.mutations;
        base.scErrors = sc.errors.length;
        base.roomId = room?.id ?? -1;
        base.roomFn = room ? FUNCTION_SHORT[room.fn] : '—';
        base.roomArea = room?.area;
        base.ceiling = room?.ceiling;
      }
    }
    this.renderHud(base);
    this.cb.onStatus(base);
  }

  private renderHud(s: WalkStatus): void {
    const lines: string[] = [];
    if (s.space === 'pocket') {
      lines.push(`<span class="k">POCKET</span> ${s.pocketSize}×${s.pocketSize} m · ${s.pocketRooms} rooms · kit ${s.kit}`);
      lines.push(`pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)} · cell ${s.gx},${s.gy} · room ${s.roomFn}${s.ceiling ? ` · ceil ${s.ceiling.toFixed(1)} m` : ''}`);
      lines.push(`hum <span class="k">${this.nearby.live}</span> live / ${this.nearby.dead} dead`);
    } else {
      lines.push(`<span class="k">SC</span> ${s.sx},${s.sy} · chunk ${s.cx},${s.cy} · <span class="k">${s.kit}</span> · depth ${s.copyDepth}`);
      lines.push(`pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)} · cell ${s.gx},${s.gy} · room ${s.roomFn}${s.roomId >= 0 ? ` #${s.roomId}` : ''} · ceil ${s.ceiling?.toFixed(1) ?? '—'} m`);
      const stableTxt = s.chunkStable ? 'stable' : '<span class="warn">unstable</span>';
      const muts = s.mutations && s.mutations.length ? `copy mutations: ${s.mutations.join(', ')}` : 'clean copy';
      lines.push(`chunk ${stableTxt} · ${muts}`);
      const errTxt = s.nearbyErrors > 0 ? `<span class="bad">${s.nearbyErrors} error${s.nearbyErrors === 1 ? '' : 's'} near</span>` : 'no errors near';
      lines.push(`hum <span class="k">${s.liveFixtures}</span> live / ${s.deadFixtures} dead · ${s.linksNearby} link${s.linksNearby === 1 ? '' : 's'} near · ${errTxt}`);
      if (s.pendingUnstable > 0) lines.push(`<span class="warn">${s.pendingUnstable} unstable chunk${s.pendingUnstable === 1 ? '' : 's'} due to shift</span>`);
    }
    this.hudEl.innerHTML = lines.join('\n');
  }

  private toast(msg: string, ms = 2800): void {
    this.toastEl.textContent = msg;
    this.toastEl.hidden = false;
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.hidden = true;
    }, ms);
  }

  /* ---------------- input ---------------- */

  private isTyping(e: Event): boolean {
    const t = e.target as HTMLElement | null;
    if (!t) return false;
    const tag = t.tagName;
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || t.isContentEditable;
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.isTyping(e)) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(e.key)) e.preventDefault();
    this.keys.add(k);
    if (e.repeat) return;
    if (k === 'e') this.interact();
    if (k === 'v') this.setVhs(!this.vhs);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    this.keys.delete(k);
  };

  private onBlur = (): void => {
    this.keys.clear();
  };

  private onCanvasClick = (): void => {
    if (document.pointerLockElement !== this.canvas) {
      try {
        const res = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
        if (res && typeof res.catch === 'function') res.catch(() => undefined);
      } catch {
        /* pointer lock may be unavailable (headless browsers) */
      }
    }
  };

  private onLockChange = (): void => {
    this.locked = document.pointerLockElement === this.canvas;
    const hint = document.getElementById('walkClickHint');
    if (hint) hint.style.opacity = this.locked ? '0' : '1';
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (!this.locked) return;
    this.angle += e.movementX * 0.0023;
  };

  /* ---------------- space helpers ---------------- */

  private buildColors(kitId: KitId): FamColors[] {
    const kit = kitById(kitId);
    return kit.families.map((f) => ({
      wall: hex(f.wall.color),
      floor: hex(f.floor.color),
      ceil: hex(f.ceiling.color),
      wallPat: f.wall.pattern,
      floorPat: f.floor.pattern,
      ceilPat: f.ceiling.pattern,
    }));
  }

  private getPrep(sc: SuperChunk): Prepared {
    const hit = this.prepCache.get(sc);
    if (hit) return hit;
    const colors = this.buildColors(sc.kit);
    let maxRoom = 0;
    for (const r of sc.rooms) maxRoom = Math.max(maxRoom, r.id);
    const fam = new Int16Array(maxRoom + 1);
    const ceil = new Float32Array(maxRoom + 1);
    ceil.fill(NOMINAL_CEIL);
    const { lower, upper, blend } = sc.materialFamily;
    for (const r of sc.rooms) {
      let f = r.materialOverride;
      if (f === undefined) {
        f = blend <= 0.02 ? lower : blend >= 0.98 ? upper : hashNum(r.id * 7.13 + 1.7) < blend ? upper : lower;
      }
      fam[r.id] = Math.max(0, Math.min(4, f));
      ceil[r.id] = r.ceiling;
    }
    const p: Prepared = {
      empty: false,
      pocket: false,
      ox: sc.sx * 128,
      oy: sc.sy * 128,
      size: 128,
      kitId: sc.kit,
      cellType: sc.cellType,
      roomId: sc.roomId,
      fam,
      ceil,
      colors,
    };
    this.prepCache.set(sc, p);
    return p;
  }

  private buildPocketPrep(pocket: Pocket): Prepared {
    const colors = this.buildColors(pocket.kit);
    let maxRoom = 0;
    for (const r of pocket.rooms) maxRoom = Math.max(maxRoom, r.id);
    const fam = new Int16Array(maxRoom + 1);
    const ceil = new Float32Array(maxRoom + 1);
    ceil.fill(NOMINAL_CEIL);
    const { lower, upper, blend } = pocket.materialFamily;
    for (const r of pocket.rooms) {
      let f = r.materialOverride;
      if (f === undefined) {
        f = blend <= 0.02 ? lower : blend >= 0.98 ? upper : hashNum(r.id * 7.13 + 1.7) < blend ? upper : lower;
      }
      fam[r.id] = Math.max(0, Math.min(4, f));
      ceil[r.id] = r.ceiling;
    }
    return {
      empty: false,
      pocket: true,
      ox: 0,
      oy: 0,
      size: pocket.size,
      kitId: pocket.kit,
      cellType: pocket.cellType,
      roomId: pocket.roomId,
      fam,
      ceil,
      colors,
    };
  }

  private ensureGrid(gx: number, gy: number): void {
    if (this.space.kind !== 'world') return;
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    if (sx === this.gridSx && sy === this.gridSy && this.grid.length) return;
    this.gridSx = sx;
    this.gridSy = sy;
    this.grid = new Array(9).fill(null);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        try {
          const sc = this.world.getSuperChunk(sx + dx, sy + dy);
          this.grid[(dy + 1) * 3 + (dx + 1)] = sc;
          this.getPrep(sc);
        } catch (err) {
          console.warn('walk: super-chunk failed', sx + dx, sy + dy, err);
        }
      }
    }
    this.refreshOverrides();
    const cur = this.grid[4];
    this.currentSC = cur;
    if (cur) {
      this.currentPrep = this.getPrep(cur);
      this.computeBrightness(cur.rooms, cur.dressing.fixtures);
      const cueKey = `sc:${cur.sx},${cur.sy},${cur.attempt}`;
      if (cur.dressing.cues.length && !this.announced.has(cueKey)) {
        this.announced.add(cueKey);
        this.toast(CUE_TEXT[cur.dressing.cues[0].kind] ?? 'A sound carries through the rooms.');
      }
    } else {
      this.currentPrep = null;
    }
  }

  /** Cache the world's delta grid overrides (unstable alcoves) for the nearby super-chunks. */
  private refreshOverrides(): void {
    this.overrides.clear();
    if (this.space.kind !== 'world') return;
    for (const sc of this.grid) {
      if (!sc) continue;
      for (const o of this.world.overridesInSuperChunk(sc.sx, sc.sy)) {
        this.overrides.set(ovKey(o.gx, o.gy), { type: o.type, roomId: o.roomId });
      }
    }
  }

  private computeBrightness(rooms: Room[], fixtures: Array<{ roomId: number; state: LightState }>): void {
    const acc = new Map<number, { sum: number; n: number }>();
    for (const f of fixtures) {
      const a = acc.get(f.roomId) ?? { sum: 0, n: 0 };
      a.sum += LIGHT_WEIGHTS[f.state] ?? 0.8;
      a.n++;
      acc.set(f.roomId, a);
    }
    this.bright = new Map();
    this.flickerRooms = new Set();
    for (const r of rooms) {
      const a = acc.get(r.id);
      this.bright.set(r.id, a ? a.sum / a.n : 0.82);
    }
    for (const f of fixtures) if (f.state === 'flicker') this.flickerRooms.add(f.roomId);
  }

  /** Prepared context for a world cell; never returns null (void context is solid). */
  private prepForCell(gx: number, gy: number): Prepared {
    if (this.space.kind === 'pocket') {
      const p = this.pocketPrep;
      if (!p) return this.voidPrep;
      if (gx < 0 || gy < 0 || gx >= p.size || gy >= p.size) return this.voidPrep;
      return p;
    }
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    const ix = sx - this.gridSx + 1;
    const iy = sy - this.gridSy + 1;
    if (ix >= 0 && ix < 3 && iy >= 0 && iy < 3) {
      const sc = this.grid[iy * 3 + ix];
      if (!sc) return this.voidPrep;
      return this.getPrep(sc);
    }
    try {
      return this.getPrep(this.world.getSuperChunk(sx, sy));
    } catch {
      return this.voidPrep;
    }
  }

  private cellTypeReal(x: number, y: number): number {
    const gx = Math.floor(x);
    const gy = Math.floor(y);
    if (this.space.kind === 'pocket') {
      const p = this.space.pocket;
      if (!p) return 1;
      if (gx < 0 || gy < 0 || gx >= p.size || gy >= p.size) return 1;
      return p.cellType[gy * p.size + gx];
    }
    return this.world.cellTypeAt(gx, gy);
  }

  private roomIdAtReal(gx: number, gy: number): number {
    if (this.space.kind === 'pocket') {
      const p = this.space.pocket;
      if (!p) return -1;
      if (gx < 0 || gy < 0 || gx >= p.size || gy >= p.size) return -1;
      return p.roomId[gy * p.size + gx];
    }
    return this.world.roomIdAt(gx, gy);
  }

  private collides(x: number, y: number): boolean {
    const r = 0.2;
    return (
      this.cellTypeReal(x - r, y - r) !== 0 ||
      this.cellTypeReal(x + r, y - r) !== 0 ||
      this.cellTypeReal(x - r, y + r) !== 0 ||
      this.cellTypeReal(x + r, y + r) !== 0
    );
  }

  private cellCenterWorld(sx: number, sy: number, localCell: number): [number, number] {
    return [sx * 128 + (localCell % 128) + 0.5, sy * 128 + Math.floor(localCell / 128) + 0.5];
  }

  private enterPocket(p: Pocket, linkId: string, kind: string): void {
    this.space = { kind: 'pocket', pocket: p };
    this.overrides.clear();
    this.pocketPrep = this.buildPocketPrep(p);
    this.currentPrep = this.pocketPrep;
    this.computeBrightness(p.rooms, p.fixtures);
    const cell = p.arriveCell;
    this.px = (cell % p.size) + 0.5;
    this.py = Math.floor(cell / p.size) + 0.5;
    this.activeLinkId = linkId;
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.lastCellKey = '';
    const cueKey = `pk:${p.id}`;
    if (p.cues && p.cues.length && !this.announced.has(cueKey)) {
      this.announced.add(cueKey);
      this.toast(CUE_TEXT[p.cues[0].kind] ?? 'A sound carries through the rooms.');
    }
    this.toast(`Entered ${kind} pocket · ${p.rooms.length} rooms · ${p.size} × ${p.size} m`);
  }

  private leavePocketToWorld(sx: number, sy: number, localCell: number): void {
    this.space = { kind: 'world' };
    this.pocketPrep = null;
    this.currentPrep = null;
    const [wx, wy] = this.cellCenterWorld(sx, sy, localCell);
    this.px = wx;
    this.py = wy;
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.lastCellKey = '';
    this.ensureGrid(Math.floor(wx), Math.floor(wy));
  }

  private interact(): void {
    if (this.space.kind === 'world') {
      const tr = this.trigger;
      if (!tr) return;
      this.world.useLink(tr.linkId);
      if (tr.destSpace.kind === 'pocket') {
        const p = this.world.getPocket(tr.destSpace.pocketId);
        if (!p) {
          this.toast('Link did not resolve to a pocket.');
          return;
        }
        this.enterPocket(p, tr.linkId, tr.link.kind);
      } else if (tr.destWorld) {
        this.leavePocketToWorld(tr.destWorld.sx, tr.destWorld.sy, tr.destWorld.cell);
        this.toast(`${tr.link.kind}: the loop closes on itself.`);
        this.ensureGrid(Math.floor(this.px), Math.floor(this.py));
      }
    } else if (this.space.kind === 'pocket' && this.pocketReturn && this.activeLinkId) {
      const link = this.world.getLink(this.activeLinkId);
      this.world.useLink(this.activeLinkId);
      if (!link) return;
      const worldEnd = link.a.space === 'world' ? link.a : link.b.space === 'world' ? link.b : null;
      if (worldEnd && worldEnd.sx !== undefined && worldEnd.sy !== undefined && worldEnd.arrive.length) {
        this.leavePocketToWorld(worldEnd.sx, worldEnd.sy, worldEnd.arrive[0]);
        this.toast(`Back through the ${link.kind} to the world.`);
      }
    }
  }

  private updateTrigger(): void {
    const gx = Math.floor(this.px);
    const gy = Math.floor(this.py);
    if (this.space.kind === 'world') {
      const info = this.world.getChunkAtCell(gx, gy);
      const key = `w:${info.sx},${info.sy}:${info.cell}`;
      const tr = this.world.findTriggerWorld(info.sx, info.sy, info.cell);
      this.trigger = tr;
      if (tr) {
        const dest = tr.destSpace.kind === 'pocket' ? `pocket ${tr.link.b.pocketId?.split(':').slice(-1)[0] ?? ''}` : 'another room';
        this.triggerLabel = tr.link.taggedError
          ? `E · use corrupted ${tr.link.kind} → ${dest}`
          : `E · ${tr.link.kind === 'stairs' ? `climb ${tr.link.flights ?? 1} flight${(tr.link.flights ?? 1) > 1 ? 's' : ''}` : `use ${tr.link.kind}`} → ${dest}`;
      } else {
        this.triggerLabel = null;
      }
      this.lastCellKey = key;
    } else if (this.space.kind === 'pocket' && this.space.pocket) {
      const p = this.space.pocket;
      const cell = gy * p.size + gx;
      const back = p.returnCells.includes(cell);
      this.pocketReturn = back;
      this.trigger = null;
      this.triggerLabel = back ? 'E · return to the world' : null;
    }
    if (this.triggerLabel) {
      this.hintEl.textContent = this.triggerLabel;
      this.hintEl.hidden = false;
    } else {
      this.hintEl.hidden = true;
    }
  }

  /* ---------------- update ---------------- */

  private loop = (t: number): void => {
    if (!this.running) return;
    const dt = Math.min(0.05, Math.max(0.001, (t - this.lastT) / 1000));
    this.lastT = t;
    this.time += dt;
    this.update(dt);
    this.render();
    this.raf = requestAnimationFrame(this.loop);
  };

  private update(dt: number): void {
    const k = this.keys;
    const turn = (k.has('ArrowLeft') ? -1 : 0) + (k.has('ArrowRight') ? 1 : 0);
    if (turn) this.angle += turn * 2.15 * dt;

    let fwd = 0;
    let strafe = 0;
    if (k.has('w') || k.has('ArrowUp')) fwd += 1;
    if (k.has('s') || k.has('ArrowDown')) fwd -= 1;
    if (k.has('d')) strafe += 1;
    if (k.has('a')) strafe -= 1;
    const run = k.has('Shift');
    const speed = run ? 5.4 : 3.0;

    const dirX = Math.cos(this.angle);
    const dirY = Math.sin(this.angle);
    const rightX = -dirY;
    const rightY = dirX;
    let mx = (dirX * fwd + rightX * strafe) * speed * dt;
    let my = (dirY * fwd + rightY * strafe) * speed * dt;
    const mag = Math.hypot(mx, my);
    if (mag > 0) {
      const scale = Math.min(1, (speed * dt) / mag);
      mx *= scale;
      my *= scale;
      const nx = this.px + mx;
      const ny = this.py + my;
      if (!this.collides(nx, this.py)) this.px = nx;
      if (!this.collides(this.px, ny)) this.py = ny;
      this.bobPhase += mag * 6.4;
      this.bob = Math.sin(this.bobPhase) * 1.25;
    } else {
      this.bob *= Math.max(0, 0.9 - dt * 8);
    }

    const gx = Math.floor(this.px);
    const gy = Math.floor(this.py);
    if (this.space.kind === 'world') {
      this.ensureGrid(gx, gy);
      this.obsTimer += dt;
      if (this.obsTimer >= 0.15) {
        this.obsTimer = 0;
        try {
          this.world.updateObservation({ x: this.px, y: this.py, angle: this.angle, fov: FOV, range: 64 });
        } catch (err) {
          console.warn('observation update failed', err);
        }
      }
      this.stepTimer += dt;
      if (this.stepTimer >= 2.4) {
        this.stepTimer = 0;
        try {
          const res = this.world.stepUnstable();
          if (res.length) {
            this.refreshOverrides();
            this.toast(res.length === 1 ? 'Something small changed out of sight.' : `${res.length} small things changed out of sight.`);
          }
        } catch (err) {
          console.warn('unstable step failed', err);
        }
      }
    }
    this.updateTrigger();

    this.statusTimer += dt;
    if (this.statusTimer >= 0.2) {
      this.statusTimer = 0;
      this.callbacksStatus();
    }
  }

  /* ---------------- sprite gathering ---------------- */

  private lightForRoom(roomId: number, prep: Prepared): number {
    if (prep !== this.currentPrep) return 0.95;
    const br = this.bright.get(roomId) ?? 0.82;
    return br * (this.flickerRooms.has(roomId) ? this.flickerMul : 1);
  }

  private collectSprites(): { sprites: Sprite[]; voices: AudioVoice[] } {
    const sprites: Sprite[] = [];
    const voices: AudioVoice[] = [];
    const px = this.px;
    const py = this.py;
    const near = (x: number, y: number): boolean => {
      const dx = x - px;
      const dy = y - py;
      return dx * dx + dy * dy < MAX_DIST * MAX_DIST;
    };

    let scErrorsNear = 0;
    let linksNear = 0;
    let live = 0;
    let dead = 0;

    const addFixture = (prep: Prepared, ox: number, oy: number, f: { x: number; y: number; roomId: number; state: LightState; phase: number }): void => {
      const x = ox + f.x + 0.5;
      const y = oy + f.y + 1.0;
      if (!near(x, y)) return;
      voices.push({ x, y, state: f.state, phase: f.phase });
      const ceil = prep.ceil[f.roomId] || NOMINAL_CEIL;
      const light = this.lightForRoom(f.roomId, prep);
      if (f.state === 'dead') {
        dead++;
        sprites.push({ x, y, zBase: ceil - 0.13, zTop: ceil - 0.01, halfW: 0.58, color: [52, 50, 46], glow: false, light: Math.max(0.5, light * 1.6) });
      } else {
        live++;
        const flickOff = f.state === 'flicker' && !this.flickerOn;
        const color: RGB = flickOff ? [96, 92, 82] : f.state === 'buzz' ? [255, 230, 168] : f.state === 'flicker' ? [255, 242, 205] : [255, 246, 220];
        sprites.push({ x, y, zBase: ceil - 0.14, zTop: ceil - 0.01, halfW: 0.58, color, glow: !flickOff, light: flickOff ? 0.75 : 1 });
      }
    };

    const addProp = (
      prep: Prepared,
      ox: number,
      oy: number,
      p: { defId: string; x: number; y: number; w: number; h: number; place: 'floor' | 'wall'; z?: number; tag: string; roomId: number },
    ): void => {
      const def = propsData.catalog[p.defId];
      const x = ox + p.x + p.w / 2;
      const y = oy + p.y + p.h / 2;
      if (!near(x, y)) return;
      const light = this.lightForRoom(p.roomId, prep);
      let zBase: number;
      let zTop: number;
      let halfW: number;
      if (p.place === 'wall') {
        const c = p.z ?? def?.z ?? 1.8;
        const hh = def?.height ?? 0.45;
        zBase = c - hh / 2;
        zTop = c + hh / 2;
        halfW = 0.45;
      } else {
        zBase = 0;
        zTop = def?.height ?? 1;
        halfW = Math.max(0.28, Math.max(p.w, p.h) * 0.4);
      }
      let color = propColor(p.defId);
      let glow = false;
      if (p.defId === 'exit_sign') {
        color = [110, 240, 140];
        glow = true;
      } else if (p.defId === 'stairs') {
        color = [96, 80, 62];
      } else if (p.tag === 'anachronism') {
        color = [200, 242, 255];
        glow = true;
      } else if (p.tag !== 'normal') {
        // Error props are tinted so the error layer reads at a glance.
        color = [color[0] * 0.6 + 235 * 0.42, color[1] * 0.6 + 70 * 0.42, color[2] * 0.6 + 130 * 0.42];
      }
      sprites.push({ x, y, zBase, zTop, halfW, color, glow, light: glow ? 1 : light });
    };

    if (this.space.kind === 'world') {
      const pcx = floorDiv(Math.floor(px), 32);
      const pcy = floorDiv(Math.floor(py), 32);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          let view;
          try {
            view = this.world.getChunk(pcx + dx, pcy + dy);
          } catch {
            continue;
          }
          const ox = view.sx * 128;
          const oy = view.sy * 128;
          const prep = this.prepForCell(ox, oy);
          if (prep.empty) continue;
          for (const f of view.fixtures) addFixture(prep, ox, oy, f);
          for (const p of view.props) addProp(prep, ox, oy, p);
          linksNear += view.links.length;
        }
      }
      const sc = this.currentSC;
      if (sc) {
        for (const e of sc.errors) {
          const ex = sc.sx * 128 + e.lx + 0.5;
          const ey = sc.sy * 128 + e.ly + 0.5;
          if (near(ex, ey)) scErrorsNear++;
        }
        const seenLinks = new Set<string>();
        for (const l of sc.links) {
          const end = l.a.space === 'world' ? l.a : l.b;
          if (!end.trigger.length) continue;
          const cx = sc.sx * 128 + (end.trigger[0] % 128) + 0.5;
          const cy = sc.sy * 128 + Math.floor(end.trigger[0] / 128) + 0.5;
          if (near(cx, cy) && !seenLinks.has(l.id)) {
            seenLinks.add(l.id);
            linksNear++;
          }
        }
        for (const a of sc.actorSlots) {
          const ax = sc.sx * 128 + a.x + 0.5;
          const ay = sc.sy * 128 + a.y + 0.5;
          if (near(ax, ay)) sprites.push({ x: ax, y: ay, zBase: 0, zTop: 1.74, halfW: 0.26, color: [10, 10, 14], glow: false, light: 0.55 });
        }
      }
    } else {
      const p = this.space.pocket;
      if (p) {
        const prep = this.pocketPrep!;
        for (const f of p.fixtures) addFixture(prep, 0, 0, f);
        for (const pr of p.props) addProp(prep, 0, 0, pr);
        for (const c of p.returnCells) {
          const cx = (c % p.size) + 0.5;
          const cy = Math.floor(c / p.size) + 0.5;
          if (near(cx, cy)) linksNear++;
        }
      }
    }
    this.nearby = { errors: scErrorsNear, links: linksNear, live, dead };
    return { sprites, voices };
  }

  /* ---------------- rendering ---------------- */

  private render(): void {
    const ctx = this.ctx;
    const img = this.img;
    if (!img) return;
    const W = this.W;
    const H = this.H;
    const buf = this.buf;
    const zbuf = this.zbuf;
    buf.fill(0xff000000);

    // Flicker state for this frame.
    this.flickerOn = hashNum(Math.floor(this.time * 11.3)) > 0.2;
    this.flickerMul = this.flickerOn ? 0.96 : 0.52;

    const px = this.px;
    const py = this.py;
    const dirX = Math.cos(this.angle);
    const dirY = Math.sin(this.angle);
    const tanHalf = Math.tan(FOV / 2);
    const planeX = -dirY * tanHalf;
    const planeY = dirX * tanHalf;
    const f = W / 2 / tanHalf;
    const horizon = H / 2 + this.bob;
    const fog = (d: number): number => 1 / (1 + d * d * 0.0045);

    /* ----- pass 1: wall columns (DDA) ----- */

    for (let x = 0; x < W; x++) {
      const camX = (2 * (x + 0.5)) / W - 1;
      const rayX = dirX + planeX * camX;
      const rayY = dirY + planeY * camX;
      let mapX = Math.floor(px);
      let mapY = Math.floor(py);
      const deltaX = rayX === 0 ? 1e30 : Math.abs(1 / rayX);
      const deltaY = rayY === 0 ? 1e30 : Math.abs(1 / rayY);
      let stepX: number;
      let stepY: number;
      let sideDistX: number;
      let sideDistY: number;
      if (rayX < 0) {
        stepX = -1;
        sideDistX = (px - mapX) * deltaX;
      } else {
        stepX = 1;
        sideDistX = (mapX + 1 - px) * deltaX;
      }
      if (rayY < 0) {
        stepY = -1;
        sideDistY = (py - mapY) * deltaY;
      } else {
        stepY = 1;
        sideDistY = (mapY + 1 - py) * deltaY;
      }
      let side = 0;
      let hit = false;
      let guard = 0;
      while (!hit && guard++ < 160) {
        if (sideDistX < sideDistY) {
          sideDistX += deltaX;
          mapX += stepX;
          side = 0;
        } else {
          sideDistY += deltaY;
          mapY += stepY;
          side = 1;
        }
        const prep = this.prepForCell(mapX, mapY);
        if (prep === this.voidPrep) {
          hit = true;
          side = -1;
          break;
        }
        const li = (mapY - prep.oy) * prep.size + (mapX - prep.ox);
        const ov = this.overrides.size ? this.overrides.get(ovKey(mapX, mapY)) : undefined;
        if ((ov ? ov.type : prep.cellType[li]) !== 0) hit = true;
      }
      if (!hit) {
        zbuf[x] = 1e9;
        continue;
      }
      let perp: number;
      if (side === -1) {
        // Out of the generated world: treat as a far dark wall.
        perp = MAX_DIST + 4;
        zbuf[x] = perp;
        for (let y = 0; y < H; y++) buf[y * W + x] = 0xff08090b;
        continue;
      }
      perp = side === 0 ? sideDistX - deltaX : sideDistY - deltaY;
      if (perp < 0.03) perp = 0.03;
      zbuf[x] = perp;
      if (perp > MAX_DIST) continue;

      // Room behind the wall supplies the wall material and ceiling height.
      const priorX = side === 0 ? mapX - stepX : mapX;
      const priorY = side === 1 ? mapY - stepY : mapY;
      const behind = this.prepForCell(priorX, priorY);
      let rid = -1;
      if (behind !== this.voidPrep) {
        const bli = (priorY - behind.oy) * behind.size + (priorX - behind.ox);
        const bov = this.overrides.size ? this.overrides.get(ovKey(priorX, priorY)) : undefined;
        if (bov) rid = bov.roomId;
        else if (bli >= 0 && bli < behind.roomId.length) rid = behind.roomId[bli];
      }
      const hostPrep = behind !== this.voidPrep ? behind : this.prepForCell(mapX, mapY);
      const famIdx = rid >= 0 ? Math.max(0, Math.min(4, hostPrep.fam[rid] ?? 0)) : 0;
      const fc = hostPrep.colors[famIdx] ?? hostPrep.colors[0];
      const ceilH = rid >= 0 ? hostPrep.ceil[rid] || NOMINAL_CEIL : NOMINAL_CEIL;
      const br = this.lightForRoom(rid, hostPrep);
      let wallX = side === 0 ? py + perp * rayY : px + perp * rayX;
      wallX -= Math.floor(wallX);
      const sideShade = side === 1 ? 0.8 : 1;
      const baseLight = (0.06 + 0.94 * fog(perp)) * br * sideShade;
      const top = horizon - (f * (ceilH - EYE)) / perp;
      const bottom = horizon + (f * EYE) / perp;
      const y0 = Math.max(0, Math.ceil(top));
      const y1 = Math.min(H - 1, Math.floor(bottom));
      const pat = fc.wallPat;
      const seed = mapX * 31 + mapY * 17;
      for (let y = y0; y <= y1; y++) {
        const z = EYE + ((horizon - y) * perp) / f;
        let factor = 1;
        if (pat === 'stripe' || pat === 'floral') {
          const band = Math.floor(wallX / 0.42);
          factor = band & 1 ? 0.87 : 1;
          if (pat === 'floral' && hashNum(band * 7.7 + Math.floor(z / 0.55) * 3.1 + 0.5) < 0.16) factor *= 0.84;
        } else if (pat === 'tile') {
          const gx2 = Math.abs(wallX - Math.round(wallX * 2) / 2);
          const gz2 = Math.abs(z - Math.round(z * 2) / 2);
          if (gx2 < 0.034 || gz2 < 0.04) factor = 0.72;
          else factor = 0.97 + 0.05 * hashNum(Math.floor(wallX * 2) * 3.3 + Math.floor(z * 2) * 5.1 + seed);
        } else if (pat === 'block') {
          const row = Math.floor(z / 0.42);
          const gz = Math.abs(z - row * 0.42 - 0.21);
          const off = row & 1 ? 0.5 : 0;
          const gx3 = Math.abs(wallX * 1 - Math.round(wallX - off) - off);
          if (gz > 0.185 || gx3 < 0.03) factor = 0.68;
          else factor = 0.94 + 0.08 * hashNum(Math.floor(wallX * 2.2) + row * 3.7 + seed);
        } else if (pat === 'pooltile') {
          const gx4 = Math.abs(wallX - Math.round(wallX * 4) / 4);
          const gz4 = Math.abs(z - Math.round(z * 4) / 4);
          factor = gx4 < 0.03 || gz4 < 0.03 ? 0.76 : 0.95 + 0.08 * hashNum(Math.floor(wallX * 4) * 1.7 + Math.floor(z * 4) * 2.3);
        } else {
          factor = 0.92 + 0.12 * hashNum(Math.floor(wallX * 5) * 2.1 + Math.floor(z * 5) * 3.7 + seed);
        }
        const mult = baseLight * factor;
        const r = Math.min(255, fc.wall[0] * mult);
        const g = Math.min(255, fc.wall[1] * mult);
        const b = Math.min(255, fc.wall[2] * mult);
        buf[y * W + x] = 0xff000000 | ((b | 0) << 16) | ((g | 0) << 8) | (r | 0);
      }
    }

    /* ----- pass 2: floor and ceiling casting (respects the wall zbuffer) ----- */

    for (let y = 0; y < H; y++) {
      const dyRow = Math.abs(y + 0.5 - horizon);
      if (dyRow < 0.6) continue;
      const isCeil = y < horizon;
      const rowDist = isCeil ? (f * (NOMINAL_CEIL - EYE)) / dyRow : (f * EYE) / dyRow;
      if (rowDist > MAX_DIST) continue;
      const camX0 = -1 + 1 / W;
      const ray0X = dirX + planeX * camX0;
      const ray0Y = dirY + planeY * camX0;
      const stepWx = (rowDist * 2 * planeX) / W;
      const stepWy = (rowDist * 2 * planeY) / W;
      let wx = px + rowDist * ray0X;
      let wy = py + rowDist * ray0Y;
      const fogRow = 0.06 + 0.94 * fog(rowDist);
      const rowBase = y * W;
      for (let x = 0; x < W; x++, wx += stepWx, wy += stepWy) {
        if (rowDist >= zbuf[x]) continue;
        const gx = Math.floor(wx);
        const gy = Math.floor(wy);
        const prep = this.prepForCell(gx, gy);
        if (prep === this.voidPrep) continue;
        const li = (gy - prep.oy) * prep.size + (gx - prep.ox);
        const ov = this.overrides.size ? this.overrides.get(ovKey(gx, gy)) : undefined;
        if (ov) {
          if (ov.type !== 0) continue;
        } else if (prep.cellType[li] !== 0) continue;
        const rid = ov ? ov.roomId : prep.roomId[li];
        const famIdx = rid >= 0 ? Math.max(0, Math.min(4, prep.fam[rid] ?? 0)) : 0;
        const fc = prep.colors[famIdx] ?? prep.colors[0];
        const col = isCeil ? fc.ceil : fc.floor;
        const pat = isCeil ? fc.ceilPat : fc.floorPat;
        let br: number;
        if (prep === this.currentPrep) {
          br = (rid >= 0 ? this.bright.get(rid) ?? 0.82 : 0.82) * (rid >= 0 && this.flickerRooms.has(rid) ? this.flickerMul : 1);
        } else {
          br = 0.95;
        }
        let factor = 1;
        if (isCeil) {
          const gxm = Math.abs(wx - Math.round(wx));
          const gym = Math.abs(wy - Math.round(wy));
          if (gxm < 0.03 || gym < 0.03) factor = 0.8;
          else factor = 0.93 + 0.07 * hashNum(Math.floor(wx * 2) * 1.9 + Math.floor(wy * 2) * 2.7);
        } else if (pat === 'carpet') {
          factor = 0.93 + 0.1 * hashNum(Math.floor(wx * 3.1) * 1.3 + Math.floor(wy * 2.7) * 2.3);
          if ((Math.floor(wx) + Math.floor(wy)) & 1) factor *= 0.96;
        } else if (pat === 'vinyl') {
          factor = (Math.floor(wx) + Math.floor(wy)) & 1 ? 0.93 : 1;
          const fx = wx - Math.floor(wx);
          const fy = wy - Math.floor(wy);
          if (fx < 0.04 || fy < 0.04) factor *= 0.85;
        } else if (pat === 'tile') {
          factor = (Math.floor(wx) + Math.floor(wy)) & 1 ? 0.9 : 1;
          const fx = wx - Math.floor(wx);
          const fy = wy - Math.floor(wy);
          if (fx < 0.045 || fy < 0.045) factor = 0.76;
        } else if (pat === 'grass') {
          factor = 0.85 + 0.24 * hashNum(Math.floor(wx * 4.3) * 1.7 + Math.floor(wy * 4.1) * 2.9);
        } else {
          factor = 0.92 + 0.1 * hashNum(Math.floor(wx * 3.7) * 1.1 + Math.floor(wy * 3.3) * 2.1);
          const fx = wx - Math.floor(wx);
          const fy = wy - Math.floor(wy);
          if (fx < 0.035 || fy < 0.035) factor *= 0.87;
        }
        const mult = fogRow * br * factor * (isCeil ? 1.07 : 1);
        const r = Math.min(255, col[0] * mult);
        const g = Math.min(255, col[1] * mult);
        const b = Math.min(255, col[2] * mult);
        buf[rowBase + x] = 0xff000000 | ((b | 0) << 16) | ((g | 0) << 8) | (r | 0);
      }
    }

    /* ----- pass 3: sprites (fixtures, props, signs, actors) ----- */

    const { sprites, voices } = this.collectSprites();
    const invDet = 1 / (planeX * dirY - dirX * planeY);
    const drawList: Array<{ s: Sprite; tx: number; ty: number }> = [];
    for (const s of sprites) {
      const relX = s.x - px;
      const relY = s.y - py;
      const ty = invDet * (-planeY * relX + planeX * relY);
      if (ty <= 0.18 || ty > MAX_DIST) continue;
      const tx = invDet * (dirY * relX - dirX * relY);
      drawList.push({ s, tx, ty });
    }
    drawList.sort((a, b) => b.ty - a.ty);

    const plot = (x0: number, x1: number, y0: number, y1: number, ty: number, color: RGB, additive: number, mult: number): void => {
      if (y1 <= y0 || x1 <= x0) return;
      const xStart = Math.max(0, Math.round(x0));
      const xEnd = Math.min(W - 1, Math.round(x1));
      const yStart = Math.max(0, Math.round(y0));
      const yEnd = Math.min(H - 1, Math.round(y1));
      for (let y = yStart; y <= yEnd; y++) {
        const rowBase = y * W;
        for (let x = xStart; x <= xEnd; x++) {
          if (ty >= zbuf[x]) continue;
          const idx = rowBase + x;
          if (additive > 0) {
            const c = buf[idx];
            const cr = c & 255;
            const cg = (c >> 8) & 255;
            const cb = (c >> 16) & 255;
            const nr = Math.min(255, cr + color[0] * additive);
            const ng = Math.min(255, cg + color[1] * additive);
            const nb = Math.min(255, cb + color[2] * additive);
            buf[idx] = 0xff000000 | ((nb | 0) << 16) | ((ng | 0) << 8) | (nr | 0);
          } else {
            const r = Math.min(255, color[0] * mult);
            const g = Math.min(255, color[1] * mult);
            const b = Math.min(255, color[2] * mult);
            buf[idx] = 0xff000000 | ((b | 0) << 16) | ((g | 0) << 8) | (r | 0);
          }
        }
      }
    };

    for (const { s, tx, ty } of drawList) {
      const screenX = (W / 2) * (1 + tx / ty);
      const ppm = f / ty;
      const cx = Math.round(screenX);
      const halfPx = Math.max(1, Math.round(s.halfW * ppm));
      const yTop = horizon - f * (s.zTop - EYE) / ty;
      const yBot = horizon - f * (s.zBase - EYE) / ty;
      const fogV = 0.06 + 0.94 * fog(ty);
      const left = cx - halfPx;
      const right = cx + halfPx;
      const hPx = yBot - yTop;
      if (s.glow) {
        // Soft halo plus a bright core.
        const pad = Math.max(2, Math.round(halfPx * 0.55));
        plot(left - pad, right + pad, yTop - pad * 0.5, yBot + pad * 0.5, ty, s.color, 0.1, 0);
        plot(left, right, yTop, yBot, ty, s.color, 0.18, 0);
        const inset = Math.max(1, hPx * 0.14);
        plot(left + Math.max(1, halfPx * 0.12), right - Math.max(1, halfPx * 0.12), yTop + inset, yBot - inset, ty, s.color, 0, 1);
      } else {
        const mult = fogV * s.light;
        plot(left, right, yTop, yBot, ty, s.color, 0, mult);
        // Simple top highlight to separate stacked furniture.
        if (hPx > 8) {
          const hi = Math.max(1, Math.round(hPx * 0.06));
          const hl: RGB = [Math.min(255, s.color[0] * 1.18 + 10), Math.min(255, s.color[1] * 1.18 + 10), Math.min(255, s.color[2] * 1.18 + 10)];
          plot(left, right, yTop, yTop + hi, ty, hl, 0, mult);
        }
      }
    }

    ctx.putImageData(img, 0, 0);

    // Hum voices (world space) and audio update.
    this.audio.update(voices, { x: px, y: py, angle: this.angle });
  }
}
