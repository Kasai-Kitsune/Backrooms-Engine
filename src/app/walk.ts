// Walk prototype: first-person software raycaster on the 1 m grid. It consumes the same public API
// as any game would: chunk views, cell queries, triggers, deltas and observation memory.
//
// Performance notes:
// - Super-chunks near the player come from background workers (ScLoader); the engine's World
//   adopts them. The player's own super-chunk is loaded synchronously on spawn and pocket return.
//   Neighbour plans are treated as solid dark until they arrive, so a frame never waits on one.
// - Floor, ceiling and wall shading use integer hashes and fixed-point colour maths; no sines
//   and no Map lookups per pixel.
// - Flicker is per fixture: one lamp drops out and dims only a small pool about its own footprint
//   (2.7 m). There is no global flicker multiplier, so the whole screen never flashes.
// - While nothing moves, the view redraws only a few times a second (flicker and audio stay alive).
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
import type { ScLoader } from './scLoader';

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
  pitch: number;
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

// Look up/down uses a horizon shear (fast and stable). Limit pitch to about 45 degrees so the
// shift stays plausible for the 75 degree field of view, and never feels locked.
const PITCH_LIMIT = 0.8;
const MOUSE_SENS = 0.0023;
const TOUCH_LOOK_SENS = 0.0042;
const KEY_LOOK_RATE = 1.5;
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const hex = (s: string): RGB => {
  const h = s.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};

const hashNum = (x: number): number => {
  const v = Math.sin(x * 12.9898 + 4.1414) * 43758.5453;
  return v - Math.floor(v);
};

/** Fast integer hash in [0, 1). Replaces sine hashes in the per-pixel paths. */
const ihash = (x: number, y: number): number => {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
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
// Flicker keeps a high base because a dark lamp dims only its own pool of light (see flickerLit).
const LIGHT_WEIGHTS: Record<LightState, number> = { steady: 1, buzz: 0.95, flicker: 0.94, dead: 0.42 };

// Per-fixture flicker: every flickering lamp drops out on its own clock (about 7.5 steps per
// second, dark 12% of the time) and dims only a small pool about its own footprint. Most lamps
// are lit at any moment, so the room keeps its light and the screen never flashes as a whole.
const FLICKER_RATE = 7.5;
const FLICKER_OFF = 0.12;
const FLICKER_R2 = 7.3;
const FLICKER_STRENGTH = 0.42;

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
  private pitch = 0;
  private running = false;
  private raf = 0;
  private lastT = 0;
  private time = 0;
  private bobPhase = 0;
  private bob = 0;

  private keys = new Set<string>();
  private locked = false;
  private sprint = false;
  private lookPointer: number | null = null;
  private lastLookX = 0;
  private lastLookY = 0;
  private lastTouchAt = -1e9;
  private stickPointer: number | null = null;
  private joyFwd = 0;
  private joyStrafe = 0;
  private touchTipShown = false;
  private audio = new HumAudio();
  vhs = false;

  // Super-chunks near the player. Plans arrive from background workers (ScLoader); the 3x3 grid
  // around the player's super-chunk is prepared for the raycaster.
  private loader: ScLoader | null = null;
  private preps = new Map<string, Prepared>();
  private prepCache = new WeakMap<SuperChunk, Prepared>();
  private gridSx = NaN;
  private gridSy = NaN;
  private prepGrid: Array<Prepared | null> = [null, null, null, null, null, null, null, null, null];
  private currentSC: SuperChunk | null = null;
  private currentPrep: Prepared | null = null;
  private pocketPrep: Prepared | null = null;
  private voidPrep: Prepared;
  private brightScKey = '';

  private overrides = new Map<number, { type: number; roomId: number }>();
  private overrideVer = -1;
  /** Per-room base brightness for the current super-chunk, indexed by room id. */
  private bright = new Float32Array(0);
  /** Flickering fixtures that are dark this frame: local light pools, not a screen-wide flash. */
  private pools: Array<{ x: number; y: number; r2: number; strength: number }> = [];

  private trigger: TriggerResult | null = null;
  private triggerLabel: string | null = null;
  private pocketReturn = false;
  private activeLinkId: string | null = null;
  private lastCellKey = '';
  private lastHintShown = '';
  private announced = new Set<string>();
  private nearby = { errors: 0, links: 0, live: 0, dead: 0 };

  private dirty = true;
  private lastRenderT = -1;
  private obsTimer = 0;
  private stepTimer = 0;
  private statusTimer = 0;
  private toastTimer = 0;
  private ro: ResizeObserver;
  private touchStick: HTMLElement | null;
  private touchKnob: HTMLElement | null;
  private touchUse: HTMLButtonElement | null;
  private touchRun: HTMLButtonElement | null;
  private walkRunBtn: HTMLButtonElement | null;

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
    this.touchStick = document.getElementById('touchStick');
    this.touchKnob = document.getElementById('touchKnob');
    this.touchUse = document.getElementById('touchUse') as HTMLButtonElement | null;
    this.touchRun = document.getElementById('touchRun') as HTMLButtonElement | null;
    this.walkRunBtn = document.getElementById('walkRunBtn') as HTMLButtonElement | null;
    const dummy: FamColors = {
      wall: [60, 60, 60],
      floor: [40, 40, 40],
      ceil: [30, 30, 30],
      wallPat: 'concrete',
      floorPat: 'concrete',
      ceilPat: 'drop',
    };
    this.voidPrep = {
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
    this.preps.clear();
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.prepGrid.fill(null);
    this.currentSC = null;
    this.currentPrep = null;
    this.brightScKey = '';
    this.overrideVer = -1;
    this.announced.clear();
    this.resetToSpawn();
    this.callbacksStatus();
  }

  setLoader(loader: ScLoader | null): void {
    this.loader = loader;
    if (!loader) return;
    loader.subscribe((sc) => this.onScReady(sc));
  }

  private resetToSpawn(): void {
    const spawn = this.world.getSpawn();
    this.space = { kind: 'world' };
    this.pocketPrep = null;
    this.currentPrep = null;
    this.currentSC = null;
    this.px = spawn.x;
    this.py = spawn.y;
    this.angle = spawn.angle;
    this.pitch = 0;
    this.setSprint(false);
    this.resetStick();
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.activeLinkId = null;
    this.lastCellKey = '';
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.prepGrid.fill(null);
    this.dirty = true;
    this.ensureGrid(Math.floor(this.px), Math.floor(this.py));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.audio.setPaused(false);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('pointerdown', this.onPointerDetect, true);
    document.addEventListener('pointerlockchange', this.onLockChange);
    this.canvas.addEventListener('mousemove', this.onMouseMove);
    this.canvas.addEventListener('click', this.onCanvasClick);
    this.canvas.addEventListener('pointerdown', this.onCanvasPointerDown);
    this.canvas.addEventListener('pointermove', this.onCanvasPointerMove);
    this.canvas.addEventListener('pointerup', this.onCanvasPointerEnd);
    this.canvas.addEventListener('pointercancel', this.onCanvasPointerEnd);
    this.canvas.addEventListener('lostpointercapture', this.onCanvasPointerEnd);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
    this.bindControls();
    this.detectTouchLayout();
    this.dirty = true;
    this.issueWanted();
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
    window.removeEventListener('pointerdown', this.onPointerDetect, true);
    document.removeEventListener('pointerlockchange', this.onLockChange);
    this.canvas.removeEventListener('mousemove', this.onMouseMove);
    this.canvas.removeEventListener('click', this.onCanvasClick);
    this.canvas.removeEventListener('pointerdown', this.onCanvasPointerDown);
    this.canvas.removeEventListener('pointermove', this.onCanvasPointerMove);
    this.canvas.removeEventListener('pointerup', this.onCanvasPointerEnd);
    this.canvas.removeEventListener('pointercancel', this.onCanvasPointerEnd);
    this.canvas.removeEventListener('lostpointercapture', this.onCanvasPointerEnd);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    this.unbindControls();
    this.resetInputs();
    this.loader?.clearWanted('walk');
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
    this.dirty = true;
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

  /** Sprint is a toggle: press Shift (or RUN) once to run, again to walk. */
  toggleSprint(): void {
    this.setSprint(!this.sprint);
  }

  private setSprint(on: boolean): void {
    if (this.sprint === on) return;
    this.sprint = on;
    this.syncSprintUI();
    this.dirty = true;
  }

  private syncSprintUI(): void {
    const on = this.sprint;
    if (this.walkRunBtn) {
      this.walkRunBtn.textContent = `run: ${on ? 'on' : 'off'}`;
      this.walkRunBtn.classList.toggle('on', on);
      this.walkRunBtn.setAttribute('aria-pressed', String(on));
    }
    if (this.touchRun) {
      this.touchRun.classList.toggle('on', on);
      this.touchRun.setAttribute('aria-pressed', String(on));
    }
  }

  private resetInputs(): void {
    this.keys.clear();
    this.lookPointer = null;
    this.resetStick();
    this.setSprint(false);
    this.dirty = true;
  }

  /* Control buttons and the stick are bound only while walk mode is active. */

  private onTouchUse = (): void => {
    this.interact();
    this.touchUse?.blur();
    this.dirty = true;
  };

  private onTouchRun = (): void => {
    this.toggleSprint();
    this.touchRun?.blur();
  };

  private onWalkRun = (): void => {
    this.toggleSprint();
    this.walkRunBtn?.blur();
  };

  private bindControls(): void {
    this.touchUse?.addEventListener('click', this.onTouchUse);
    this.touchRun?.addEventListener('click', this.onTouchRun);
    this.walkRunBtn?.addEventListener('click', this.onWalkRun);
    if (this.touchStick) {
      this.touchStick.addEventListener('pointerdown', this.onStickDown);
      this.touchStick.addEventListener('pointermove', this.onStickMove);
      this.touchStick.addEventListener('pointerup', this.onStickUp);
      this.touchStick.addEventListener('pointercancel', this.onStickUp);
      this.touchStick.addEventListener('lostpointercapture', this.onStickUp);
    }
  }

  private unbindControls(): void {
    this.touchUse?.removeEventListener('click', this.onTouchUse);
    this.touchRun?.removeEventListener('click', this.onTouchRun);
    this.walkRunBtn?.removeEventListener('click', this.onWalkRun);
    if (this.touchStick) {
      this.touchStick.removeEventListener('pointerdown', this.onStickDown);
      this.touchStick.removeEventListener('pointermove', this.onStickMove);
      this.touchStick.removeEventListener('pointerup', this.onStickUp);
      this.touchStick.removeEventListener('pointercancel', this.onStickUp);
      this.touchStick.removeEventListener('lostpointercapture', this.onStickUp);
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
    this.dirty = true;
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
      pitch: this.pitch,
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
    if (this.touchActive()) {
      // Touch screens get a short readout so the view stays visible on small phones.
      if (s.space === 'pocket') {
        lines.push(`<span class="k">POCKET</span> ${s.pocketSize}×${s.pocketSize} m · ${s.pocketRooms} rooms`);
        lines.push(`pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)} · room ${s.roomFn}`);
        lines.push(`hum <span class="k">${this.nearby.live}</span>/${this.nearby.dead}`);
      } else {
        lines.push(`<span class="k">SC</span> ${s.sx ?? '—'},${s.sy ?? '—'} · chunk ${s.cx ?? '—'},${s.cy ?? '—'}`);
        lines.push(`${s.kit} · hum <span class="k">${s.liveFixtures}</span>/${s.deadFixtures}`);
        lines.push(`pos ${s.x.toFixed(1)}, ${s.y.toFixed(1)} · ${s.roomFn}${s.roomId >= 0 ? ` #${s.roomId}` : ''}${s.ceiling ? ` · ${s.ceiling.toFixed(1)} m` : ''}`);
        if (s.nearbyErrors > 0) lines.push(`<span class="bad">${s.nearbyErrors} error${s.nearbyErrors === 1 ? '' : 's'} near</span>`);
        if (s.pendingUnstable > 0) lines.push(`<span class="warn">${s.pendingUnstable} unstable due</span>`);
      }
      this.hudEl.innerHTML = lines.join('\n');
      return;
    }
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
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'PageUp', 'PageDown'].includes(e.key)) e.preventDefault();
    if (e.repeat) return;
    if (k === 'Shift') {
      // Shift+Tab (focus navigation) and modifier chords must not toggle sprint.
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (!e.ctrlKey && !e.metaKey && !e.altKey && tag !== 'BUTTON' && tag !== 'A') this.toggleSprint();
      return;
    }
    this.keys.add(k);
    this.dirty = true;
    if (k === 'e') this.interact();
    if (k === 'v') this.setVhs(!this.vhs);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    this.keys.delete(k);
    this.dirty = true;
  };

  private onBlur = (): void => {
    this.resetInputs();
  };

  private onContextMenu = (e: Event): void => {
    e.preventDefault();
  };

  /** Coarse pointers get touch controls at once; any real touch also switches them on. */
  private detectTouchLayout(): void {
    let coarse = false;
    try {
      coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    } catch {
      coarse = false;
    }
    if (coarse) this.enableTouchUI(false);
  }

  /** Single source of truth for the touch layout: the wrap's `touch` class. */
  private touchActive(): boolean {
    return this.wrap.classList.contains('touch');
  }

  private enableTouchUI(showTip: boolean): void {
    const changed = !this.touchActive();
    this.wrap.classList.add('touch');
    if (changed) {
      // Recompute the trigger hint so it names the USE button instead of E.
      this.lastCellKey = '';
      this.lastHintShown = '';
      this.dirty = true;
    }
    if (showTip && !this.touchTipShown) {
      this.touchTipShown = true;
      this.toast('Drag the view to look · stick moves · RUN toggles sprint · USE interacts', 4200);
    }
  }

  private onPointerDetect = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') this.enableTouchUI(!this.touchTipShown);
  };

  private onCanvasClick = (): void => {
    // A tap on a touch screen must not try to lock the pointer.
    if (performance.now() - this.lastTouchAt < 800) return;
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
    this.angle += e.movementX * MOUSE_SENS;
    this.pitch = clamp(this.pitch - e.movementY * MOUSE_SENS, -PITCH_LIMIT, PITCH_LIMIT);
    this.dirty = true;
  };

  /* Drag-to-look fallback (touch, or a mouse when pointer lock is not active). */

  private onCanvasPointerDown = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') this.lastTouchAt = performance.now();
    if (e.pointerType === 'mouse' && (this.locked || e.button !== 0)) return;
    if (this.lookPointer !== null) return;
    this.lookPointer = e.pointerId;
    this.lastLookX = e.clientX;
    this.lastLookY = e.clientY;
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  private onCanvasPointerMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.lookPointer || this.locked) return;
    const dx = e.clientX - this.lastLookX;
    const dy = e.clientY - this.lastLookY;
    this.lastLookX = e.clientX;
    this.lastLookY = e.clientY;
    if (dx === 0 && dy === 0) return;
    const sens = e.pointerType === 'touch' ? TOUCH_LOOK_SENS : MOUSE_SENS;
    this.angle += dx * sens;
    this.pitch = clamp(this.pitch - dy * sens, -PITCH_LIMIT, PITCH_LIMIT);
    this.dirty = true;
  };

  private onCanvasPointerEnd = (e: PointerEvent): void => {
    if (e.pointerId !== this.lookPointer) return;
    this.lookPointer = null;
    try {
      this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  /* Virtual stick (left thumb) and look drag (right thumb anywhere on the view). */

  private onStickDown = (e: PointerEvent): void => {
    if (!this.touchStick || this.stickPointer !== null) return;
    this.stickPointer = e.pointerId;
    try {
      this.touchStick.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    this.updateStick(e.clientX, e.clientY);
    e.preventDefault();
  };

  private onStickMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.stickPointer) return;
    this.updateStick(e.clientX, e.clientY);
    e.preventDefault();
  };

  private onStickUp = (e: PointerEvent): void => {
    if (e.pointerId !== this.stickPointer) return;
    this.resetStick();
  };

  private updateStick(clientX: number, clientY: number): void {
    const base = this.touchStick;
    if (!base) return;
    const rect = base.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const max = Math.max(8, rect.width / 2 - 8);
    let dx = (clientX - cx) / max;
    let dy = (clientY - cy) / max;
    const len = Math.hypot(dx, dy);
    if (len > 1) {
      dx /= len;
      dy /= len;
    }
    this.joyStrafe = dx;
    this.joyFwd = -dy;
    if (this.touchKnob) {
      const travel = Math.max(4, rect.width / 2 - 28);
      this.touchKnob.style.transform = `translate(-50%, -50%) translate(${(dx * travel).toFixed(1)}px, ${(dy * travel).toFixed(1)}px)`;
    }
    this.dirty = true;
  }

  private resetStick(): void {
    this.stickPointer = null;
    this.joyFwd = 0;
    this.joyStrafe = 0;
    if (this.touchKnob) this.touchKnob.style.transform = 'translate(-50%, -50%)';
  }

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

  /** Shared preparation for a world super-chunk plan or a pocket plan. */
  private buildPrepared(
    plan: {
      kit: KitId;
      rooms: Room[];
      materialFamily: { lower: number; upper: number; blend: number };
      cellType: Uint8Array;
      roomId: Int16Array;
    },
    size: number,
    ox: number,
    oy: number,
    pocket: boolean,
  ): Prepared {
    const colors = this.buildColors(plan.kit);
    let maxRoom = 0;
    for (const r of plan.rooms) maxRoom = Math.max(maxRoom, r.id);
    const fam = new Int16Array(maxRoom + 1);
    const ceil = new Float32Array(maxRoom + 1);
    ceil.fill(NOMINAL_CEIL);
    const { lower, upper, blend } = plan.materialFamily;
    for (const r of plan.rooms) {
      let f = r.materialOverride;
      if (f === undefined) {
        f = blend <= 0.02 ? lower : blend >= 0.98 ? upper : hashNum(r.id * 7.13 + 1.7) < blend ? upper : lower;
      }
      fam[r.id] = Math.max(0, Math.min(4, f));
      ceil[r.id] = r.ceiling;
    }
    return {
      pocket,
      ox,
      oy,
      size,
      kitId: plan.kit,
      cellType: plan.cellType,
      roomId: plan.roomId,
      fam,
      ceil,
      colors,
    };
  }

  private getPrep(sc: SuperChunk): Prepared {
    const hit = this.prepCache.get(sc);
    if (hit) return hit;
    const p = this.buildPrepared(sc, 128, sc.sx * 128, sc.sy * 128, false);
    this.prepCache.set(sc, p);
    return p;
  }

  private buildPocketPrep(pocket: Pocket): Prepared {
    return this.buildPrepared(pocket, pocket.size, 0, 0, true);
  }

  private scKey(sx: number, sy: number): string {
    return `${sx},${sy}`;
  }

  /** A background plan arrived: keep it if it belongs to the walker's 3x3 neighbourhood. */
  private onScReady(sc: SuperChunk): void {
    if (this.space.kind !== 'world' || !Number.isFinite(this.gridSx)) return;
    const dx = sc.sx - this.gridSx;
    const dy = sc.sy - this.gridSy;
    // Plans loaded for the map or another view are ignored here; they must not push ours out.
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return;
    // Refresh the World's cache order so getChunk never has to rebuild a nearby plan.
    this.world.adoptSuperChunk(sc);
    const prep = this.getPrep(sc);
    const key = this.scKey(sc.sx, sc.sy);
    this.preps.delete(key);
    this.preps.set(key, prep);
    while (this.preps.size > 24) {
      const first = this.preps.keys().next().value;
      if (first === undefined) break;
      this.preps.delete(first);
    }
    this.refreshOverrides();
    this.prepGrid[(dy + 1) * 3 + (dx + 1)] = prep;
    if (dx === 0 && dy === 0) this.setCurrentSc(sc, prep);
    this.dirty = true;
  }

  /** Build one super-chunk on this thread. Used only at spawn, pocket return and explicit jumps. */
  private loadScNow(sx: number, sy: number): Prepared | null {
    const key = this.scKey(sx, sy);
    const hit = this.preps.get(key);
    if (hit) return hit;
    let sc: SuperChunk | null = this.loader ? this.loader.peek(sx, sy) : null;
    if (!sc) {
      try {
        sc = this.world.getSuperChunk(sx, sy);
      } catch (err) {
        console.warn('walk: super-chunk failed', sx, sy, err);
        return null;
      }
    }
    const prep = this.getPrep(sc);
    this.preps.set(key, prep);
    return prep;
  }

  /** The 9 super-chunks around the player, with the centre first. */
  private currentWanted(): Map<string, number> {
    const wanted = new Map<string, number>();
    if (this.space.kind !== 'world' || !Number.isFinite(this.gridSx)) return wanted;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        wanted.set(this.scKey(this.gridSx + dx, this.gridSy + dy), Math.abs(dx) + Math.abs(dy));
      }
    }
    return wanted;
  }

  private issueWanted(): void {
    if (this.space.kind === 'world') this.loader?.setWanted('walk', this.currentWanted());
  }

  private setCurrentSc(sc: SuperChunk, prep: Prepared): void {
    const key = this.scKey(sc.sx, sc.sy);
    this.currentSC = sc;
    this.currentPrep = prep;
    if (this.brightScKey !== key) {
      this.brightScKey = key;
      this.computeBrightness(sc.rooms, sc.dressing.fixtures);
      const cueKey = `sc:${key},${sc.attempt}`;
      if (sc.dressing.cues.length && !this.announced.has(cueKey)) {
        this.announced.add(cueKey);
        this.toast(CUE_TEXT[sc.dressing.cues[0].kind] ?? 'A sound carries through the rooms.');
      }
    }
  }

  private ensureGrid(gx: number, gy: number): void {
    if (this.space.kind !== 'world') return;
    // Alcove overrides can change outside the walker (map "step unstable" while Walk is paused).
    if (this.overrideVer !== this.world.overrideVersion) {
      this.overrideVer = this.world.overrideVersion;
      this.refreshOverrides();
      this.dirty = true;
    }
    const sx = floorDiv(gx, 128);
    const sy = floorDiv(gy, 128);
    if (sx === this.gridSx && sy === this.gridSy) return;
    this.gridSx = sx;
    this.gridSy = sy;
    // The player's own super-chunk is always available: crossing into it never waits on a worker.
    this.loadScNow(sx, sy);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nsx = sx + dx;
        const nsy = sy + dy;
        const key = this.scKey(nsx, nsy);
        let prep = this.preps.get(key) ?? null;
        if (!prep) {
          // A neighbour can already sit in the loader or World cache (after map use, for example).
          // Take it over instead of showing dark until a worker delivers it again.
          const sc = this.loader?.peek(nsx, nsy) ?? this.world.peekSuperChunk(nsx, nsy) ?? null;
          if (sc) {
            this.world.adoptSuperChunk(sc);
            prep = this.getPrep(sc);
            this.preps.set(key, prep);
          }
        }
        this.prepGrid[(dy + 1) * 3 + (dx + 1)] = prep;
      }
    }
    while (this.preps.size > 24) {
      const first = this.preps.keys().next().value;
      if (first === undefined) break;
      this.preps.delete(first);
    }
    this.issueWanted();
    const curPrep = this.prepGrid[4];
    const curSc = this.world.peekSuperChunk(sx, sy) ?? this.loader?.peek(sx, sy) ?? null;
    if (curPrep && curSc) {
      this.setCurrentSc(curSc, curPrep);
    } else {
      this.currentSC = null;
      this.currentPrep = null;
    }
    this.refreshOverrides();
    this.dirty = true;
  }

  /** Cache the world's delta grid overrides (unstable alcoves) for the nearby super-chunks. */
  private refreshOverrides(): void {
    this.overrides.clear();
    if (this.space.kind !== 'world' || !Number.isFinite(this.gridSx)) return;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const sc = this.world.peekSuperChunk(this.gridSx + dx, this.gridSy + dy) ?? this.loader?.peek(this.gridSx + dx, this.gridSy + dy) ?? null;
        if (!sc) continue;
        for (const o of this.world.overridesInSuperChunk(sc.sx, sc.sy)) {
          this.overrides.set(ovKey(o.gx, o.gy), { type: o.type, roomId: o.roomId });
        }
      }
    }
  }

  private computeBrightness(rooms: Room[], fixtures: Array<{ roomId: number; state: LightState }>): void {
    let maxId = -1;
    for (const r of rooms) if (r.id > maxId) maxId = r.id;
    const sum = new Float32Array(maxId + 1);
    const cnt = new Float32Array(maxId + 1);
    for (const f of fixtures) {
      if (f.roomId < 0 || f.roomId > maxId) continue;
      sum[f.roomId] += LIGHT_WEIGHTS[f.state] ?? 0.85;
      cnt[f.roomId]++;
    }
    const out = new Float32Array(maxId + 1);
    for (let i = 0; i <= maxId; i++) out[i] = cnt[i] > 0 ? sum[i] / cnt[i] : 0.82;
    this.bright = out;
  }

  /** Prepared context for a world cell; never returns null (void context is solid). */
  private prepForCell(gx: number, gy: number): Prepared {
    const pk = this.pocketPrep;
    if (pk) return gx >= 0 && gy >= 0 && gx < pk.size && gy < pk.size ? pk : this.voidPrep;
    const ix = (gx >> 7) - this.gridSx + 1;
    const iy = (gy >> 7) - this.gridSy + 1;
    if (ix < 0 || ix > 2 || iy < 0 || iy > 2) return this.voidPrep;
    return this.prepGrid[iy * 3 + ix] ?? this.voidPrep;
  }

  private cellTypeReal(x: number, y: number): number {
    const gx = Math.floor(x);
    const gy = Math.floor(y);
    const pk = this.pocketPrep;
    if (pk) {
      if (gx < 0 || gy < 0 || gx >= pk.size || gy >= pk.size) return 1;
      return pk.cellType[gy * pk.size + gx];
    }
    const ix = (gx >> 7) - this.gridSx + 1;
    const iy = (gy >> 7) - this.gridSy + 1;
    if (ix < 0 || ix > 2 || iy < 0 || iy > 2) return 1;
    const prep = this.prepGrid[iy * 3 + ix];
    if (!prep) return 1;
    if (this.overrides.size) {
      const ov = this.overrides.get(ovKey(gx, gy));
      if (ov) return ov.type;
    }
    return prep.cellType[(gy & 127) * 128 + (gx & 127)];
  }

  private roomIdAtReal(gx: number, gy: number): number {
    const p = this.space.kind === 'pocket' ? this.space.pocket : null;
    if (p) {
      if (gx < 0 || gy < 0 || gx >= p.size || gy >= p.size) return -1;
      return p.roomId[gy * p.size + gx];
    }
    const prep = this.prepForCell(gx, gy);
    if (prep === this.voidPrep) return -1;
    if (this.overrides.size) {
      const ov = this.overrides.get(ovKey(gx, gy));
      if (ov) return ov.roomId;
    }
    return prep.roomId[(gy & 127) * 128 + (gx & 127)];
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
    this.loader?.clearWanted('walk');
    this.pocketPrep = this.buildPocketPrep(p);
    this.currentPrep = this.pocketPrep;
    this.computeBrightness(p.rooms, p.fixtures);
    const cell = p.arriveCell;
    this.px = (cell % p.size) + 0.5;
    this.py = Math.floor(cell / p.size) + 0.5;
    this.pitch = 0;
    this.activeLinkId = linkId;
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.lastCellKey = '';
    this.dirty = true;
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
    this.currentSC = null;
    const [wx, wy] = this.cellCenterWorld(sx, sy, localCell);
    this.px = wx;
    this.py = wy;
    this.pitch = 0;
    this.gridSx = NaN;
    this.gridSy = NaN;
    this.prepGrid.fill(null);
    this.trigger = null;
    this.triggerLabel = null;
    this.pocketReturn = false;
    this.lastCellKey = '';
    this.dirty = true;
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

  /** Trigger lookup runs only when the player's cell (or space) changes. */
  private updateTrigger(): void {
    const gx = Math.floor(this.px);
    const gy = Math.floor(this.py);
    let key: string;
    if (this.space.kind === 'world') {
      const info = this.world.getChunkAtCell(gx, gy);
      key = `w:${info.sx},${info.sy}:${info.cell}`;
      if (key === this.lastCellKey) return;
      this.lastCellKey = key;
      const tr = this.world.findTriggerWorld(info.sx, info.sy, info.cell);
      this.trigger = tr;
      if (tr) {
        const dest = tr.destSpace.kind === 'pocket' ? `pocket ${tr.link.b.pocketId?.split(':').slice(-1)[0] ?? ''}` : 'another room';
        const useKey = this.touchActive() ? 'USE' : 'E';
        this.triggerLabel = tr.link.taggedError
          ? `${useKey} · use corrupted ${tr.link.kind} → ${dest}`
          : `${useKey} · ${tr.link.kind === 'stairs' ? `climb ${tr.link.flights ?? 1} flight${(tr.link.flights ?? 1) > 1 ? 's' : ''}` : `use ${tr.link.kind}`} → ${dest}`;
      } else {
        this.triggerLabel = null;
      }
    } else {
      const p = this.space.pocket;
      const cell = gy * p.size + gx;
      key = `p:${p.id}:${cell}`;
      if (key === this.lastCellKey) return;
      this.lastCellKey = key;
      const back = p.returnCells.includes(cell);
      this.pocketReturn = back;
      this.trigger = null;
      this.triggerLabel = back ? `${this.touchActive() ? 'USE' : 'E'} · return to the world` : null;
    }
    this.syncHint();
  }

  /** Touch the hint element only when its text changes. */
  private syncHint(): void {
    const label = this.triggerLabel ?? '';
    if (label === this.lastHintShown) return;
    this.lastHintShown = label;
    if (label) {
      this.hintEl.textContent = label;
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
    // Full frame rate while something moves; an idle view ticks slowly for flicker and audio.
    if (this.dirty || this.lastRenderT < 0 || this.time - this.lastRenderT >= 0.12) {
      this.dirty = false;
      this.lastRenderT = this.time;
      this.render();
    }
    this.raf = requestAnimationFrame(this.loop);
  };

  private update(dt: number): void {
    const k = this.keys;
    const turn = (k.has('ArrowLeft') ? -1 : 0) + (k.has('ArrowRight') ? 1 : 0);
    if (turn) {
      this.angle += turn * 2.15 * dt;
      this.dirty = true;
    }
    let look = 0;
    if (k.has('PageUp')) look += 1;
    if (k.has('PageDown')) look -= 1;
    if (look) {
      this.pitch = clamp(this.pitch + look * KEY_LOOK_RATE * dt, -PITCH_LIMIT, PITCH_LIMIT);
      this.dirty = true;
    }

    let fwd = this.joyFwd;
    let strafe = this.joyStrafe;
    if (k.has('w') || k.has('ArrowUp')) fwd += 1;
    if (k.has('s') || k.has('ArrowDown')) fwd -= 1;
    if (k.has('d')) strafe += 1;
    if (k.has('a')) strafe -= 1;
    if (fwd > 1) fwd = 1;
    else if (fwd < -1) fwd = -1;
    if (strafe > 1) strafe = 1;
    else if (strafe < -1) strafe = -1;
    const speed = this.sprint ? 5.4 : 3.0;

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
      let moved = false;
      if (!this.collides(nx, this.py)) {
        this.px = nx;
        moved = true;
      }
      if (!this.collides(this.px, ny)) {
        this.py = ny;
        moved = true;
      }
      if (moved) {
        this.bobPhase += mag * 6.4;
        this.bob = Math.sin(this.bobPhase) * 1.25;
        this.dirty = true;
      }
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
          // At most two changes per step: a far map view can leave many chunks due at once.
          const res = this.world.stepUnstable(2);
          if (res.length) {
            this.refreshOverrides();
            this.dirty = true;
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

  /* ---------------- sprite gathering & lighting ---------------- */

  private lightForRoom(roomId: number, prep: Prepared): number {
    if (prep !== this.currentPrep) return 0.95;
    const b = this.bright;
    return roomId >= 0 && roomId < b.length ? b[roomId] : 0.82;
  }

  /** Deterministic per-fixture flicker: mostly on, with short independent dropouts. */
  private flickerLit(f: { x: number; y: number; phase: number }, prep: Prepared): boolean {
    const step = Math.floor(this.time * FLICKER_RATE + f.phase * 17.3);
    return ihash((prep.ox + f.x) * 7 + ((prep.oy + f.y) & 1023), step) > FLICKER_OFF;
  }

  private collectSprites(): { sprites: Sprite[]; voices: AudioVoice[] } {
    const sprites: Sprite[] = [];
    const voices: AudioVoice[] = [];
    const audioOn = this.audio.enabled;
    const pools = this.pools;
    pools.length = 0;
    const px = this.px;
    const py = this.py;
    const maxD2 = MAX_DIST * MAX_DIST;
    const near = (x: number, y: number): boolean => {
      const dx = x - px;
      const dy = y - py;
      return dx * dx + dy * dy < maxD2;
    };

    let scErrorsNear = 0;
    let linksNear = 0;
    let live = 0;
    let dead = 0;

    const addFixture = (prep: Prepared, ox: number, oy: number, f: { x: number; y: number; roomId: number; state: LightState; phase: number }): void => {
      const x = ox + f.x + 0.5;
      const y = oy + f.y + 1.0;
      if (!near(x, y)) return;
      if (audioOn) voices.push({ x, y, state: f.state, phase: f.phase });
      const ceil = prep.ceil[f.roomId] || NOMINAL_CEIL;
      const light = this.lightForRoom(f.roomId, prep);
      if (f.state === 'dead') {
        dead++;
        sprites.push({ x, y, zBase: ceil - 0.13, zTop: ceil - 0.01, halfW: 0.58, color: [52, 50, 46], glow: false, light: Math.max(0.5, light * 1.6) });
      } else {
        live++;
        let lit = true;
        if (f.state === 'flicker') {
          lit = this.flickerLit(f, prep);
          if (!lit) {
            // The lamp is dark: dim only its own small pool of floor, ceiling and wall.
            const dxp = x - px;
            const dyp = y - py;
            if (dxp * dxp + dyp * dyp < 32 * 32) pools.push({ x, y, r2: FLICKER_R2, strength: FLICKER_STRENGTH });
          }
        }
        if (!lit) {
          sprites.push({ x, y, zBase: ceil - 0.14, zTop: ceil - 0.01, halfW: 0.58, color: [92, 88, 78], glow: false, light: 0.72 });
        } else {
          const color: RGB = f.state === 'buzz' ? [255, 230, 168] : f.state === 'flicker' ? [255, 242, 205] : [255, 246, 220];
          sprites.push({ x, y, zBase: ceil - 0.14, zTop: ceil - 0.01, halfW: 0.58, color, glow: true, light: 1 });
        }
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
          const cx = pcx + dx;
          const cy = pcy + dy;
          // The 3x3 prepared grid is authoritative: it holds the plans this frame renders.
          const ix = (cx >> 2) - this.gridSx + 1;
          const iy = (cy >> 2) - this.gridSy + 1;
          if (ix < 0 || ix > 2 || iy < 0 || iy > 2) continue;
          const prep = this.prepGrid[iy * 3 + ix];
          if (!prep) continue;
          let view;
          try {
            view = this.world.getChunk(cx, cy);
          } catch {
            continue;
          }
          const ox = view.sx * 128;
          const oy = view.sy * 128;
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

    const px = this.px;
    const py = this.py;
    const dirX = Math.cos(this.angle);
    const dirY = Math.sin(this.angle);
    const tanHalf = Math.tan(FOV / 2);
    const planeX = -dirY * tanHalf;
    const planeY = dirX * tanHalf;
    const f = W / 2 / tanHalf;
    const horizon = H / 2 + this.bob + Math.tan(this.pitch) * f;
    const fog = (d: number): number => 1 / (1 + d * d * 0.0045);
    const pools = this.pools;

    // Sprite gathering comes first: it also finds the flickering fixtures that are dark this frame
    // and builds their local light pools for the wall, floor and ceiling passes.
    const { sprites, voices } = this.collectSprites();
    const poolCount = pools.length;

    // Clear first: pixels no pass writes to (open sky above low ceilings, out-of-world columns)
    // stay dark instead of holding the previous frame.
    buf.fill(0xff000000);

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
      if (side === -1) {
        // Out of the generated world: treat as a far dark wall.
        const perpV = MAX_DIST + 4;
        zbuf[x] = perpV;
        for (let y = 0; y < H; y++) buf[y * W + x] = 0xff08090b;
        continue;
      }
      let perp = side === 0 ? sideDistX - deltaX : sideDistY - deltaY;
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
      // The ceiling pass projects a plane at NOMINAL_CEIL. Walls reach at least that high so low
      // ceilings meet it without a dark band; taller rooms keep their full wall.
      const topH = ceilH > NOMINAL_CEIL ? ceilH : NOMINAL_CEIL;
      const br = this.lightForRoom(rid, hostPrep);
      const hitX = px + perp * rayX;
      const hitY = py + perp * rayY;
      let poolMul = 1;
      if (poolCount) {
        for (let pi = 0; pi < poolCount; pi++) {
          const pl = pools[pi];
          const ddx = hitX - pl.x;
          const ddy = hitY - pl.y;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 < pl.r2) {
            const tt = 1 - d2 / pl.r2;
            poolMul -= pl.strength * tt * tt;
          }
        }
        if (poolMul < 0.3) poolMul = 0.3;
      }
      let wallX = side === 0 ? hitY : hitX;
      wallX -= Math.floor(wallX);
      const sideShade = side === 1 ? 0.8 : 1;
      const baseLight = (0.06 + 0.94 * fog(perp)) * br * sideShade * poolMul;
      const top = horizon - (f * (topH - EYE)) / perp;
      const bottom = horizon + (f * EYE) / perp;
      let y0 = Math.ceil(top);
      if (y0 < 0) y0 = 0;
      let y1 = Math.floor(bottom);
      if (y1 > H - 1) y1 = H - 1;
      if (y0 > y1) continue;
      const pat = fc.wallPat;
      const seed = (mapX * 31 + mapY * 17) | 0;
      const zStep = perp / f;
      let z = EYE + ((horizon - y0) * perp) / f;
      const wr = fc.wall[0];
      const wg = fc.wall[1];
      const wb = fc.wall[2];
      let idx = y0 * W + x;
      for (let y = y0; y <= y1; y++, idx += W, z -= zStep) {
        let factor: number;
        if (pat === 'stripe' || pat === 'floral') {
          const band = Math.floor(wallX / 0.42);
          factor = band & 1 ? 0.87 : 1;
          if (pat === 'floral' && ihash(band * 8 + 3, Math.floor(z / 0.55) * 3 + 5) < 0.16) factor *= 0.84;
        } else if (pat === 'tile') {
          const fx = wallX * 2;
          const fz = z * 2;
          if (Math.abs(fx - Math.round(fx)) / 2 < 0.034 || Math.abs(fz - Math.round(fz)) / 2 < 0.04) factor = 0.72;
          else factor = 0.97 + 0.05 * ihash(Math.floor(fx) * 3 + seed, Math.floor(fz) * 5 + 1);
        } else if (pat === 'block') {
          const row = Math.floor(z / 0.42);
          const gz = Math.abs(z - row * 0.42 - 0.21);
          const off = row & 1 ? 0.5 : 0;
          const gx3 = Math.abs(wallX - Math.round(wallX - off) - off);
          if (gz > 0.185 || gx3 < 0.03) factor = 0.68;
          else factor = 0.94 + 0.08 * ihash(Math.floor(wallX * 2.2) + seed, row * 4 + 7);
        } else if (pat === 'pooltile') {
          const fx = wallX * 4;
          const fz = z * 4;
          if (Math.abs(fx - Math.round(fx)) / 4 < 0.03 || Math.abs(fz - Math.round(fz)) / 4 < 0.03) factor = 0.76;
          else factor = 0.95 + 0.08 * ihash(Math.floor(fx) * 2 + 1, Math.floor(fz) * 2 + 3);
        } else {
          factor = 0.92 + 0.12 * ihash(Math.floor(wallX * 5) * 2 + seed, Math.floor(z * 5) * 4 + 1);
        }
        const mult = baseLight * factor;
        let r = (wr * mult) | 0;
        if (r > 255) r = 255;
        let g = (wg * mult) | 0;
        if (g > 255) g = 255;
        let b = (wb * mult) | 0;
        if (b > 255) b = 255;
        buf[idx] = 0xff000000 | (b << 16) | (g << 8) | r;
      }
    }

    /* ----- pass 2: floor and ceiling casting (respects the wall zbuffer) ----- */

    const overrides = this.overrides;
    const hasOv = overrides.size > 0;
    const curPrep = this.currentPrep;
    const bright = this.bright;
    const brightLen = bright.length;
    const pocketPrep = this.pocketPrep;
    const gridSx = this.gridSx;
    const gridSy = this.gridSy;
    const prepGrid = this.prepGrid;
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
      const ceilMul = isCeil ? 1.07 : 1;
      const rowBase = y * W;
      for (let x = 0; x < W; x++, wx += stepWx, wy += stepWy) {
        if (rowDist >= zbuf[x]) continue;
        const gx = Math.floor(wx);
        const gy = Math.floor(wy);
        let prep: Prepared;
        if (pocketPrep) {
          if (gx < 0 || gy < 0 || gx >= pocketPrep.size || gy >= pocketPrep.size) continue;
          prep = pocketPrep;
        } else {
          const ix = (gx >> 7) - gridSx + 1;
          const iy = (gy >> 7) - gridSy + 1;
          if (ix < 0 || ix > 2 || iy < 0 || iy > 2) continue;
          const pp = prepGrid[iy * 3 + ix];
          if (!pp) continue;
          prep = pp;
        }
        const li = (gy - prep.oy) * prep.size + (gx - prep.ox);
        let ov: { type: number; roomId: number } | undefined;
        if (hasOv) {
          ov = overrides.get(ovKey(gx, gy));
          if (ov && ov.type !== 0) continue;
        }
        if (!ov && prep.cellType[li] !== 0) continue;
        const rid = ov ? ov.roomId : prep.roomId[li];
        const famIdx = rid >= 0 && rid < prep.fam.length ? prep.fam[rid] : 0;
        const fc = prep.colors[famIdx] ?? prep.colors[0];
        const col = isCeil ? fc.ceil : fc.floor;
        const pat = isCeil ? fc.ceilPat : fc.floorPat;
        let br: number;
        if (prep === curPrep) {
          br = rid >= 0 && rid < brightLen ? bright[rid] : 0.82;
        } else {
          br = 0.95;
        }
        let factor: number;
        if (isCeil) {
          const gxm = Math.abs(wx - Math.round(wx));
          const gym = Math.abs(wy - Math.round(wy));
          if (gxm < 0.03 || gym < 0.03) factor = 0.8;
          else factor = 0.93 + 0.07 * ihash(Math.floor(wx * 2) * 2 + 1, Math.floor(wy * 2) * 3 + 1);
        } else if (pat === 'carpet') {
          factor = 0.93 + 0.1 * ihash(Math.floor(wx * 3.1) * 3 + 1, Math.floor(wy * 2.7) * 5 + 1);
          if ((gx + gy) & 1) factor *= 0.96;
        } else if (pat === 'vinyl') {
          const fx = wx - gx;
          const fy = wy - gy;
          factor = (gx + gy) & 1 ? 0.93 : 1;
          if (fx < 0.04 || fy < 0.04) factor *= 0.85;
        } else if (pat === 'tile') {
          const fx = wx - gx;
          const fy = wy - gy;
          if (fx < 0.045 || fy < 0.045) factor = 0.76;
          else factor = (gx + gy) & 1 ? 0.9 : 1;
        } else if (pat === 'grass') {
          factor = 0.85 + 0.24 * ihash(Math.floor(wx * 4.3) * 3 + 1, Math.floor(wy * 4.1) * 7 + 1);
        } else {
          const fx = wx - gx;
          const fy = wy - gy;
          factor = 0.92 + 0.1 * ihash(Math.floor(wx * 3.7) * 2 + 3, Math.floor(wy * 3.3) * 2 + 1);
          if (fx < 0.035 || fy < 0.035) factor *= 0.87;
        }
        let mult = fogRow * br * factor * ceilMul;
        if (poolCount) {
          let pm = 1;
          for (let pi = 0; pi < poolCount; pi++) {
            const pl = pools[pi];
            const ddx = wx - pl.x;
            const ddy = wy - pl.y;
            const d2 = ddx * ddx + ddy * ddy;
            if (d2 < pl.r2) {
              const tt = 1 - d2 / pl.r2;
              pm -= pl.strength * tt * tt;
            }
          }
          if (pm < 0.3) pm = 0.3;
          mult *= pm;
        }
        let r = (col[0] * mult) | 0;
        if (r > 255) r = 255;
        let g = (col[1] * mult) | 0;
        if (g > 255) g = 255;
        let b = (col[2] * mult) | 0;
        if (b > 255) b = 255;
        buf[rowBase + x] = 0xff000000 | (b << 16) | (g << 8) | r;
      }
    }

    /* ----- pass 3: sprites (fixtures, props, signs, actors) ----- */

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
      const yTop = horizon - (f * (s.zTop - EYE)) / ty;
      const yBot = horizon - (f * (s.zBase - EYE)) / ty;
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
