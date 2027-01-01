// Walk prototype: first-person view on the 1 m grid, drawn with real geometry in WebGL2. It consumes
// the same public API as any game would: chunk views, cell queries, triggers, deltas and observation
// memory.
//
// Rendering notes:
// - Super-chunks near the player come from background workers (ScLoader); the engine's World
//   adopts them. The player's own super-chunk is loaded synchronously on spawn and pocket return.
//   Neighbours stay closed walls until their plan arrives, so a frame never waits on one.
// - Walls, floors, ceilings, trims, fixtures and props are triangle meshes (geometry.ts, props3d.ts)
//   shaded by the WebGL2 deferred renderer (renderer.ts): PBR texture sets with normal/roughness
//   maps, bounce-tinted per-room ambient, up to 24 real ceiling fixtures (Cook-Torrance, PCF shadow
//   maps for the two key lamps), SSAO, planar reflections on glossy floors, haze in-scatter,
//   emissive troffer lenses with bloom, ACES tone mapping and FXAA.
// - Lamps stay steady. Only the few flickering fixtures dim, and only slowly and briefly (no
//   strobing): the light source itself drops, so just its own pool dims.
// - While nothing moves, the view redraws only a few times a second (flicker and audio stay alive).
import {
  World,
  floorDiv,
  kitById,
  type Fixture,
  type KitId,
  type LightState,
  type Pocket,
  type Prop,
  type Room,
  type SuperChunk,
  type TriggerResult,
  type WearMark,
} from '../core/index';
import { HumAudio, type AudioVoice } from './audio';
import { FUNCTION_SHORT } from './inspector';
import { hexToLinear } from './materials';
import type { NeighborCell, Prepared } from './prep';
import { WalkRenderer, type RenderActor, type RenderLight } from './renderer';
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

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Hermite step from a to b (a may be larger than b for a falling edge). */
const smoothstep = (a: number, b: number, x: number): number => {
  if (a === b) return x < a ? 0 : 1;
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Black-body-ish colour for a fixture temperature (K), returned as linear RGB scaled to max 1. */
const kelvinRGB = (k: number): RGB => {
  const t = Math.max(1800, Math.min(9000, k)) / 100;
  let r: number;
  let g: number;
  let b: number;
  if (t <= 66) {
    r = 1;
    g = (99.4708025861 * Math.log(t) - 161.1195681661) / 255;
    b = t <= 19 ? 0 : (138.5177312231 * Math.log(t - 10) - 305.0447927307) / 255;
  } else {
    r = (329.698727446 * Math.pow(t - 60, -0.1332047592)) / 255;
    g = (288.1221695283 * Math.pow(t - 60, -0.0755148492)) / 255;
    b = 1;
  }
  r = clamp01(r);
  g = clamp01(g);
  b = clamp01(b);
  const m = Math.max(r, g, b, 0.001);
  return [r / m, g / m, b / m];
};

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

// Rooms stay bright; dead or missing fixtures only take the edge off the room's ambient light.
const LIGHT_WEIGHTS: Record<LightState, number> = { steady: 1, buzz: 0.95, flicker: 0.94, dead: 0.42 };

// Lighting constants shared with the WebGL renderer.
const LIGHT_INTEN = 4.8; // fixture radiance scale for the deferred lighting pass
const LIGHT_RADIUS = 16; // metres; a lamp's contribution fades to zero at this distance
const MAX_LIGHTS = 24; // closest / most in-view fixtures that become light sources
const AMB_BASE = 0.27; // room ambient at brightness 1.0
const AMB_R = 1.0;
const AMB_G = 0.94;
const AMB_B = 0.84;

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
  /** WebGL2 geometry renderer; created asynchronously once the texture library is ready. */
  private renderer: WalkRenderer | null = null;
  private rendererReady: Promise<void> = Promise.resolve();
  private cw = 0;
  private ch = 0;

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
  // around the player's super-chunk is prepared for the geometry renderer.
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
  private overrideSig = 0;
  /** Per-room base brightness for the current super-chunk, indexed by room id. */
  private bright = new Float32Array(0);
  /** Smoothed lit level of flickering fixtures (0..1), so dim episodes ease in and out. */
  private flicker = new Map<number, number>();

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
    this.world = worldIn;
    this.rendererReady = WalkRenderer.create(canvas)
      .then((r) => {
        this.renderer = r;
        if (this.canvas.width >= 2) r.resize(this.canvas.width, this.canvas.height);
        this.dirty = true;
      })
      .catch((err) => {
        console.error('walk: WebGL2 renderer unavailable', err);
        this.toast('WebGL2 is not available in this browser.');
      });
    this.touchStick = document.getElementById('touchStick');
    this.touchKnob = document.getElementById('touchKnob');
    this.touchUse = document.getElementById('touchUse') as HTMLButtonElement | null;
    this.touchRun = document.getElementById('touchRun') as HTMLButtonElement | null;
    this.walkRunBtn = document.getElementById('walkRunBtn') as HTMLButtonElement | null;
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
      fixtures: [],
      props: [],
      wears: [],
      fixR: new Float32Array(0),
      fixG: new Float32Array(0),
      fixB: new Float32Array(0),
      fixLit: new Float32Array(0),
      ambR: new Float32Array([1]),
      ambG: new Float32Array([1]),
      ambB: new Float32Array([1]),
      wearFloor: null,
      wearWet: null,
      wearWall: null,
      wearCeil: null,
      geoVersion: 0,
    };
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(wrap);
    this.resize();
    this.resetToSpawn();
  }

  /* ---------------- lifecycle ---------------- */

  setWorld(world: World): void {
    this.world = world;
    for (const p of this.preps.values()) this.renderer?.disposePrep(p);
    if (this.pocketPrep) {
      this.renderer?.disposePrep(this.pocketPrep);
      this.pocketPrep = null;
    }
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

  /** Resolves when the shared WebGL2 renderer is ready (or has failed to start). */
  whenRendererReady(): Promise<void> {
    return this.rendererReady;
  }

  /** Shared WebGL2 renderer, used by the Inspector's bird's-eye map preview. */
  getRenderer(): WalkRenderer | null {
    return this.renderer;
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
    // The shared canvas may have been sized for the map preview; restore the Walk resolution.
    this.resize();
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
    for (const p of this.preps.values()) this.renderer?.disposePrep(p);
    this.renderer?.dispose();
    this.renderer = null;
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
    // Render at device resolution up to a sane cap; the deferred pipeline handles the rest.
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    let W = Math.max(320, Math.round(rect.width * dpr));
    let H = Math.max(180, Math.round((W * rect.height) / rect.width));
    const cap = 1440;
    if (W > cap) {
      H = Math.max(180, Math.round((H * cap) / W));
      W = cap;
    }
    if (this.cw === W && this.ch === H && this.canvas.width === W && this.canvas.height === H) return;
    this.cw = W;
    this.ch = H;
    this.canvas.width = W;
    this.canvas.height = H;
    this.renderer?.resize(W, H);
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

  /** Shared preparation for a world super-chunk plan or a pocket plan. */
  private buildPrepared(
    plan: {
      kit: KitId;
      rooms: Room[];
      materialFamily: { lower: number; upper: number; blend: number };
      cellType: Uint8Array;
      roomId: Int16Array;
    },
    fixtures: Fixture[],
    props: Prop[],
    wears: WearMark[],
    size: number,
    ox: number,
    oy: number,
    pocket: boolean,
  ): Prepared {
    const kit = kitById(plan.kit);
    const N = size;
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
      f = Math.max(0, Math.min(4, f));
      fam[r.id] = f;
      ceil[r.id] = r.ceiling;
    }
    // Each troffer's light tint.
    const nFix = fixtures.length;
    const fixR = new Float32Array(nFix);
    const fixG = new Float32Array(nFix);
    const fixB = new Float32Array(nFix);
    const fixLit = new Float32Array(nFix).fill(1);
    for (let i = 0; i < nFix; i++) {
      const f = fixtures[i];
      const c = kelvinRGB(f.colorTemp);
      // Keep lamp colour variation without an orange cast: half-strength tint around white.
      fixR[i] = 0.55 + 0.45 * c[0];
      fixG[i] = (0.55 + 0.45 * c[1]) * (f.state === 'buzz' ? 0.97 : 1);
      fixB[i] = (0.55 + 0.45 * c[2]) * (f.state === 'buzz' ? 0.9 : 1);
    }

    // Bounce light: the room's ambient is tinted by the color of its wall, floor and ceiling.
    const ambR = new Float32Array(maxRoom + 1);
    const ambG = new Float32Array(maxRoom + 1);
    const ambB = new Float32Array(maxRoom + 1);
    ambR.fill(AMB_BASE);
    ambG.fill(AMB_BASE * AMB_G);
    ambB.fill(AMB_BASE * AMB_B);
    for (const r of plan.rooms) {
      const fd = kit.families[fam[r.id]];
      if (!fd) continue;
      const wl = hexToLinear(fd.wall.color);
      const fl = hexToLinear(fd.floor.color);
      const cl = hexToLinear(fd.ceiling.color);
      const rl = wl[0] * 0.42 + fl[0] * 0.36 + cl[0] * 0.22;
      const gl = wl[1] * 0.42 + fl[1] * 0.36 + cl[1] * 0.22;
      const bl = wl[2] * 0.42 + fl[2] * 0.36 + cl[2] * 0.22;
      const lum = 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
      if (lum > 1e-4) {
        // Normalise to unit luminance, then mix halfway back to the warm fluorescent tint.
        const nr = (rl / lum) * 0.55 + AMB_R * 0.45;
        const ng = (gl / lum) * 0.55 + AMB_G * 0.45;
        const nb = (bl / lum) * 0.55 + AMB_B * 0.45;
        const lm = 0.2126 * nr + 0.7152 * ng + 0.0722 * nb;
        const k = AMB_BASE / Math.max(lm, 1e-4);
        ambR[r.id] = nr * k;
        ambG[r.id] = ng * k;
        ambB[r.id] = nb * k;
      }
    }

    // Baked wear decals (damp patches, stains, worn paths, wall scuffs, mold).
    let wearFloor: Float32Array | null = null;
    let wearWet: Float32Array | null = null;
    let wearWall: Float32Array | null = null;
    let wearCeil: Float32Array | null = null;
    const stamp = (g: Float32Array, cx: number, cy: number, radius: number, intensity: number, seed: number): void => {
      const r = radius;
      const x0 = Math.max(0, Math.floor(cx - r));
      const x1 = Math.min(N - 1, Math.ceil(cx + r));
      const y0 = Math.max(0, Math.floor(cy - r));
      const y1 = Math.min(N - 1, Math.ceil(cy + r));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const d = Math.hypot(x - cx, y - cy);
          if (d >= r) continue;
          const fall = smoothstep(r, r * 0.3, d);
          const n = 0.55 + 0.75 * ihash(x * 7 + seed, y * 13 + seed * 3);
          const v = intensity * fall * n;
          const i = y * N + x;
          if (v > g[i]) g[i] = v > 1 ? 1 : v;
        }
      }
    };
    for (const w of wears) {
      const lx = w.cell % N;
      const ly = Math.floor(w.cell / N);
      if (lx < 0 || ly < 0 || lx >= N || ly >= N) continue;
      const seed = (lx * 31 + ly * 17) & 1023;
      if (w.kind === 'damp_patch' || w.kind === 'floor_stain' || w.kind === 'worn_path') {
        if (!wearFloor) wearFloor = new Float32Array(N * N);
        stamp(wearFloor, lx, ly, w.kind === 'worn_path' ? 2.6 : 1.9, w.intensity * (w.kind === 'worn_path' ? 0.6 : 1), seed);
        if (w.kind === 'damp_patch') {
          if (!wearWet) wearWet = new Float32Array(N * N);
          stamp(wearWet, lx, ly, 2.1, w.intensity * 0.95, seed + 5);
        }
      } else if (w.kind === 'ceiling_stain') {
        if (!wearCeil) wearCeil = new Float32Array(N * N);
        stamp(wearCeil, lx, ly, 2.1, w.intensity, seed);
      } else {
        // Wall scuffs and mold live on the wall cells around the marked cell.
        if (!wearWall) wearWall = new Float32Array(N * N);
        const isWall = (x: number, y: number): boolean => {
          if (x < 0 || y < 0 || x >= N || y >= N) return false;
          return plan.cellType[y * N + x] !== 0;
        };
        stamp(wearWall, lx, ly, 1.5, w.intensity * 0.9, seed);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          if (isWall(lx + dx, ly + dy)) stamp(wearWall, lx + dx, ly + dy, 1.35, w.intensity, seed + dx * 3 + dy * 7);
        }
        if (w.kind === 'mold') {
          if (!wearCeil) wearCeil = new Float32Array(N * N);
          stamp(wearCeil, lx, ly, 1.5, w.intensity * 0.7, seed + 11);
        }
      }
    }

    const prep: Prepared = {
      pocket,
      ox,
      oy,
      size,
      kitId: plan.kit,
      cellType: plan.cellType,
      roomId: plan.roomId,
      fam,
      ceil,
      fixtures,
      props,
      wears,
      ambR,
      ambG,
      ambB,
      wearFloor,
      wearWet,
      wearWall,
      wearCeil,
      fixR,
      fixG,
      fixB,
      fixLit,
      geoVersion: 0,
    };
    if (!pocket) {
      prep.overrideAt = (lx: number, ly: number) => this.overrides.get(ovKey(ox + lx, oy + ly)) ?? null;
      prep.neighborAt = (gx: number, gy: number) => this.neighborCell(gx, gy, prep);
    }
    return prep;
  }

  private getPrep(sc: SuperChunk): Prepared {
    const hit = this.prepCache.get(sc);
    if (hit) return hit;
    const p = this.buildPrepared(sc, sc.dressing.fixtures, sc.dressing.props, sc.dressing.wears, 128, sc.sx * 128, sc.sy * 128, false);
    this.prepCache.set(sc, p);
    return p;
  }

  private buildPocketPrep(pocket: Pocket): Prepared {
    return this.buildPrepared(pocket, pocket.fixtures, pocket.props, pocket.wears, pocket.size, 0, 0, true);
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
    this.trimPreps();
    this.refreshOverrides();
    this.setGridSlot((dy + 1) * 3 + (dx + 1), prep);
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
        this.setGridSlot((dy + 1) * 3 + (dx + 1), prep);
      }
    }
    this.trimPreps();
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
    let sig = this.overrides.size * 97;
    for (const [k, v] of this.overrides) {
      sig = (Math.imul(sig, 31) + Math.imul(k | 0, 7) + v.type * 3 + v.roomId) | 0;
    }
    if (sig !== this.overrideSig) {
      this.overrideSig = sig;
      for (const p of this.prepGrid) if (p) p.geoVersion++;
    }
  }

  /** Put a prepared plan in a 3x3 grid slot; border walls change, so touch up GPU versions. */
  private setGridSlot(idx: number, prep: Prepared | null): void {
    if (this.prepGrid[idx] === prep) return;
    this.prepGrid[idx] = prep;
    const ix = idx % 3;
    const iy = Math.floor(idx / 3);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = ix + dx;
        const ny = iy + dy;
        if (nx < 0 || nx > 2 || ny < 0 || ny > 2) continue;
        const p = this.prepGrid[ny * 3 + nx];
        if (p) p.geoVersion++;
      }
    }
  }

  /** Keep the prepared-plan cache bounded; never drop a plan that is still in the 3x3 grid. */
  private trimPreps(): void {
    if (this.preps.size <= 24) return;
    const inGrid = new Set<Prepared>();
    for (const p of this.prepGrid) if (p) inGrid.add(p);
    if (this.pocketPrep) inGrid.add(this.pocketPrep);
    for (const [key, prep] of this.preps) {
      if (this.preps.size <= 24) break;
      if (inGrid.has(prep)) continue;
      this.renderer?.disposePrep(prep);
      this.preps.delete(key);
    }
  }

  /** Open floor cell in a neighbouring prepared plan (for continuous walls across borders). */
  private neighborCell(gx: number, gy: number, self: Prepared | null): NeighborCell | null {
    const p = this.prepForCell(gx, gy);
    if (p === this.voidPrep || p === self || p === this.pocketPrep) return null;
    const li = (gy - p.oy) * p.size + (gx - p.ox);
    if (li < 0 || li >= p.cellType.length) return null;
    const ov = this.overrides.get(ovKey(gx, gy));
    const type = ov ? ov.type : p.cellType[li];
    if (type !== 0) return null;
    const rid = ov ? ov.roomId : p.roomId[li];
    if (rid < 0 || rid >= p.fam.length) return { type: 0, rid: -1, fam: 0, ceil: NOMINAL_CEIL };
    return { type: 0, rid, fam: p.fam[rid] ?? 0, ceil: p.ceil[rid] ?? NOMINAL_CEIL };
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

  /** True when a world/pocket cell is open floor (takes delta overrides into account). */
  private cellIsFloor(gx: number, gy: number): boolean {
    const prep = this.prepForCell(gx, gy);
    if (prep === this.voidPrep) return false;
    const li = (gy - prep.oy) * prep.size + (gx - prep.ox);
    if (li < 0 || li >= prep.cellType.length) return false;
    if (this.overrides.size) {
      const ov = this.overrides.get(ovKey(gx, gy));
      if (ov) return ov.type === 0;
    }
    return prep.cellType[li] === 0;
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
    if (this.pocketPrep) this.renderer?.disposePrep(this.pocketPrep);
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
      this.render(dt);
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

  /* ---------------- frame gathering ---------------- */

  private lightForRoom(roomId: number, prep: Prepared): number {
    if (prep !== this.currentPrep) return 0.95;
    const b = this.bright;
    return roomId >= 0 && roomId < b.length ? b[roomId] : 0.82;
  }

  /** Flicker target: most steps are fully lit; a rare step dims the lamp briefly. */
  private flickerTarget(prep: Prepared, f: Fixture): number {
    const step = Math.floor(this.time * 2.15 + f.phase * 3.7);
    const h = ihash(((prep.ox + f.x) & 4095) * 131 + ((prep.oy + f.y) & 4095), step + Math.floor(f.phase * 17));
    return h < 0.085 ? 0.16 : 1;
  }

  /**
   * Update fixture lit levels (lenses), collect lights, actors and audio voices for one frame.
   * Geometry is already on the GPU, so this stays cheap.
   */
  private collectFrame(dt: number): { lights: RenderLight[]; actors: RenderActor[]; voices: AudioVoice[] } {
    const voices: AudioVoice[] = [];
    const actors: RenderActor[] = [];
    const lights: RenderLight[] = [];
    const audioOn = this.audio.enabled;
    const px = this.px;
    const py = this.py;
    const maxD2 = MAX_DIST * MAX_DIST;
    const camDirX = Math.cos(this.angle);
    const camDirY = Math.sin(this.angle);
    const near = (x: number, y: number): boolean => {
      const dx = x - px;
      const dy = y - py;
      return dx * dx + dy * dy < maxD2;
    };
    let scErrorsNear = 0;
    let linksNear = 0;
    let live = 0;
    let dead = 0;
    const cands: Array<{ l: RenderLight; score: number }> = [];

    const scanPrep = (prep: Prepared): void => {
      const ox = prep.ox;
      const oy = prep.oy;
      const fx = prep.fixtures;
      for (let i = 0; i < fx.length; i++) {
        const f = fx[i];
        const wx = ox + f.x + 0.5;
        const wz = oy + f.y + 1.0;
        const ddx = wx - px;
        const ddz = wz - py;
        const d2 = ddx * ddx + ddz * ddz;
        if (d2 > maxD2) {
          prep.fixLit[i] = f.state === 'dead' ? 0 : 1;
          continue;
        }
        if (audioOn) voices.push({ x: wx, y: wz, state: f.state, phase: f.phase });
        if (f.state === 'dead') {
          dead++;
          prep.fixLit[i] = 0;
          continue;
        }
        live++;
        let lit = 1;
        if (f.state === 'flicker') {
          const key = ((ox + f.x) & 1023) * 4096 + ((oy + f.y) & 1023) * 4 + (f.roomId & 3);
          const target = this.flickerTarget(prep, f);
          let cur = this.flicker.get(key);
          if (cur === undefined) cur = target;
          cur += (target - cur) * Math.min(1, dt * 12);
          if (Math.abs(target - cur) < 0.004) cur = target;
          this.flicker.set(key, cur);
          lit = cur;
        }
        prep.fixLit[i] = lit;
        if (d2 > 30 * 30) continue;
        const light = this.lightForRoom(f.roomId, prep);
        const dist = Math.sqrt(d2);
        // Prefer lights ahead of the camera so the room in view keeps its lamps.
        const facing = (ddx * camDirX + ddz * camDirY) / Math.max(0.5, dist);
        const score = dist * (facing > -0.15 ? 1 : 2.4);
        const ceil = prep.ceil[f.roomId] || NOMINAL_CEIL;
        cands.push({
          l: {
            x: wx,
            y: ceil - 0.42,
            z: wz,
            r: prep.fixR[i],
            g: prep.fixG[i],
            b: prep.fixB[i],
            intensity: LIGHT_INTEN * lit * (0.86 + 0.14 * light),
            radius: LIGHT_RADIUS,
          },
          score,
        });
      }
    };

    if (this.space.kind === 'world') {
      for (const prep of this.prepGrid) if (prep) scanPrep(prep);
      const sc = this.currentSC;
      if (sc) {
        for (const e of sc.errors) {
          const ex = sc.sx * 128 + e.lx + 0.5;
          const ez = sc.sy * 128 + e.ly + 0.5;
          if (near(ex, ez)) scErrorsNear++;
        }
        const seenLinks = new Set<string>();
        for (const l of sc.links) {
          const end = l.a.space === 'world' ? l.a : l.b;
          if (!end.trigger.length) continue;
          const cx = sc.sx * 128 + (end.trigger[0] % 128) + 0.5;
          const cz = sc.sy * 128 + Math.floor(end.trigger[0] / 128) + 0.5;
          if (near(cx, cz) && !seenLinks.has(l.id)) {
            seenLinks.add(l.id);
            linksNear++;
          }
        }
        // Facing: 0 north (-Z), 1 east (+X), 2 south (+Z), 3 west (-X) in grid coordinates.
        const FACING_YAW = [Math.PI, 0, -Math.PI / 2, Math.PI / 2];
        for (const a of sc.actorSlots) {
          const ax = sc.sx * 128 + a.x + 0.5;
          const az = sc.sy * 128 + a.y + 0.5;
          if (near(ax, az)) actors.push({ x: ax, z: az, yaw: FACING_YAW[a.facing & 3] });
        }
      }
    } else {
      const p = this.space.pocket;
      if (p) {
        if (this.pocketPrep) scanPrep(this.pocketPrep);
        for (const c of p.returnCells) {
          const cx = (c % p.size) + 0.5;
          const cy = Math.floor(c / p.size) + 0.5;
          if (near(cx, cy)) linksNear++;
        }
      }
    }

    // Keep the closest, most in-view lights for this frame.
    cands.sort((a, b) => a.score - b.score);
    const nl = Math.min(MAX_LIGHTS, cands.length);
    for (let i = 0; i < nl; i++) lights.push(cands[i].l);
    if (this.flicker.size > 400) this.flicker.clear();
    this.nearby = { errors: scErrorsNear, links: linksNear, live, dead };
    return { lights, actors, voices };
  }

  /* ---------------- rendering ---------------- */

  private render(dt: number): void {
    const renderer = this.renderer;
    if (!renderer) return;
    const { lights, actors, voices } = this.collectFrame(dt);
    const preps: Prepared[] = [];
    if (this.space.kind === 'world') {
      for (const p of this.prepGrid) if (p) preps.push(p);
    } else if (this.pocketPrep) {
      preps.push(this.pocketPrep);
    }
    renderer.render({
      cam: { x: this.px, eyeY: EYE + this.bob * 0.018, z: this.py, yaw: this.angle, pitch: this.pitch, fovY: FOV },
      preps,
      lights,
      actors,
      time: this.time,
    });
    // Hum voices (world space) and audio update.
    this.audio.update(voices, { x: this.px, y: this.py, angle: this.angle });
  }
}
