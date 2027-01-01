import './styles.css';
import {
  KIT_IDS,
  World,
  config,
  floorDiv,
  kitById,
  kits,
  type ChunkView,
  type ErrorRecord,
  type Room,
  type SuperChunk,
  type WorldGraph,
} from '../core/index';
import {
  FUNCTION_COLORS,
  FUNCTION_SHORT,
  Inspector,
  OVERLAYS,
  type InspectorSelection,
  type OverlayId,
} from './inspector';
import { MapPreview } from './mapPreview';
import { library } from './materials';
import { ScLoader } from './scLoader';
import { WalkMode, type WalkStatus } from './walk';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing element #${id}`);
  return el as T;
};

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const fmt = (n: number, digits = 2): string => (Number.isFinite(n) ? n.toFixed(digits) : '—');
const pct = (n: number): string => `${Math.round(n * 100)}%`;

/* ------------------------------------------------------------------ */
/* Elements                                                            */
/* ------------------------------------------------------------------ */

const tabMap = $<HTMLButtonElement>('tabMap');
const tabWalk = $<HTMLButtonElement>('tabWalk');
const worldForm = $<HTMLFormElement>('worldForm');
const seedInput = $<HTMLInputElement>('seedInput');
const entryModeSel = $<HTMLSelectElement>('entryMode');
const errorsToggle = $<HTMLInputElement>('errorsToggle');
const randomBtn = $<HTMLButtonElement>('randomBtn');

const mapPane = $('mapPane');
const walkPane = $('walkPane');
const mapWrap = $('mapWrap');
const viewSelect = $<HTMLSelectElement>('viewSelect');
const overlayField = $('overlayField');
const overlaySelect = $<HTMLSelectElement>('overlaySelect');
const markersToggle = $<HTMLInputElement>('markersToggle');
const gridToggle = $<HTMLInputElement>('gridToggle');
const entryBtn = $<HTMLButtonElement>('entryBtn');
const mapLegend = $('mapLegend');
const hoverInfo = $('hoverInfo');
const viewInfo = $('viewInfo');

const sidePanel = $('sidePanel');

const walkWrap = $('walkWrap');
const walkCanvas = $<HTMLCanvasElement>('walkCanvas');
const walkHudMain = $('walkHudMain');
const walkHint = $('walkHint');
const toastEl = $('toast');
const walkSoundBtn = $<HTMLButtonElement>('walkSoundBtn');
const walkVhsBtn = $<HTMLButtonElement>('walkVhsBtn');
const walkResetBtn = $<HTMLButtonElement>('walkResetBtn');

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

type Mode = 'map' | 'walk';
type PanelTab = 'sc' | 'errors' | 'links' | 'chunk' | 'graph';

// A larger cache keeps nearby super-chunks resident while the inspector and the walk view share them.
let world = new World({ seed: 'prototype-1', entryMode: 'per-run', applyErrors: true, cacheSize: 768 });
let scLoader: ScLoader | null = null;
let mode: Mode = 'map';
let panelTab: PanelTab = 'sc';
let selected: InspectorSelection | null = null;
let selectedSC: SuperChunk | null = null;
let selectedChunk: ChunkView | null = null;
let lastStatus: WalkStatus | null = null;
let obsTracked = 0;
let lastStepNote = '';

/* ------------------------------------------------------------------ */
/* Inspector & walk                                                    */
/* ------------------------------------------------------------------ */

let mapPreview: MapPreview | null = null;

const inspector = new Inspector($<HTMLCanvasElement>('mapCanvas'), {
  onSelect: (sc, gx, gy) => {
    selectCell(sc, gx, gy);
  },
  onHover: (text) => {
    hoverInfo.textContent = text ?? 'Hover or click a cell. Drag to pan, wheel to zoom.';
  },
  onDraw: (view) => {
    mapPreview?.onView(view);
  },
  onView: (cx, cy, radius) => {
    try {
      obsTracked = world.updateObservation({ x: cx, y: cy, angle: 0, fov: Math.PI * 2, range: radius });
    } catch (err) {
      console.warn('observation failed', err);
    }
    viewInfo.textContent = `zoom ${inspector.zoom.toFixed(2)} px/m · centre ${cx.toFixed(0)}, ${cy.toFixed(0)} · tracking ${obsTracked} chunks`;
  },
});

const walk = new WalkMode(walkCanvas, walkWrap, walkHudMain, walkHint, toastEl, world, {
  onStatus: (s) => {
    lastStatus = s;
    if (mode === 'walk') {
      renderPanel();
    }
  },
});

// Bird's-eye preview layer: shares the Walk canvas, graphics context and loaded textures.
mapPreview = new MapPreview(walkCanvas, mapWrap, walkWrap, walk);

/* ------------------------------------------------------------------ */
/* Background super-chunk generation                                   */
/* ------------------------------------------------------------------ */

/** Give a world its worker pool and attach both views. Plans are identical to main-thread ones. */
function attachLoader(w: World): ScLoader {
  const loader = new ScLoader(w, {
    seed: w.seedLabel,
    entryMode: w.entryMode,
    applyErrors: w.applyErrors,
    errorRateScale: w.errorRateScale,
  });
  inspector.setLoader(loader);
  walk.setLoader(loader);
  mapPreview?.setLoader(loader);
  return loader;
}

/* ------------------------------------------------------------------ */
/* Legend                                                              */
/* ------------------------------------------------------------------ */

const RAMP_CSS: Record<string, string> = {
  depth: 'linear-gradient(90deg,#2f7d74,#5d9a55 14%,#c2b34a 28%,#d98d3c 42%,#c2553a 62%,#a13b6e 80%,#7a3fb8)',
  budget: 'linear-gradient(90deg,#20315a,#2b6d80 28%,#b6a13c 50%,#c95c2f 76%,#932f6a)',
  decay: 'linear-gradient(90deg,#1f2e26,#385342 35%,#6d6a3c 60%,#7d5236 80%,#5e3450)',
};

function renderLegend(): void {
  const ov = inspector.overlay;
  const chips: string[] = [];
  const chip = (color: string, label: string): string => `<span class="chip"><span class="swatch" style="background:${color}"></span>${esc(label)}</span>`;
  const grad = (gradient: string, lo: string, hi: string): string =>
    `<span class="chip"><span class="swatch" style="width:74px;background:${gradient}"></span>${esc(lo)} → ${esc(hi)}</span>`;

  if (inspector.viewMode === 'aerial') {
    chips.push(`<span class="chip">bird's-eye preview · real materials, cutaway walls</span>`);
    if (inspector.showMarkers) {
      chips.push(chip('#f0a63a', 'minor error'));
      chips.push(chip('#ff5555', 'major error'));
      chips.push(chip('#b47cf0', 'link trigger'));
      chips.push(chip('#e8c547', 'entry'));
    }
    mapLegend.innerHTML = chips.join('');
    return;
  }

  if (ov === 'kit') {
    for (const id of KIT_IDS) chips.push(chip(kits[id].color, kits[id].name));
  } else if (ov === 'function') {
    for (const fn of Object.keys(FUNCTION_COLORS)) chips.push(chip(FUNCTION_COLORS[fn as keyof typeof FUNCTION_COLORS], FUNCTION_SHORT[fn as keyof typeof FUNCTION_SHORT]));
  } else if (ov === 'material') {
    chips.push(`<span class="chip">floor and wall colour = material family · per-cell dither = drift blend</span>`);
    chips.push(chip('#e8c547', 'column'));
  } else if (ov === 'depth') {
    chips.push(grad(RAMP_CSS.depth, 'depth 0 (clean)', '16+ super-chunks'));
    chips.push(`<span class="chip">label = copy depth and template mutations</span>`);
  } else if (ov === 'budget') {
    chips.push(grad(RAMP_CSS.budget, '×0.5 near entry', '×2.2 far'));
  } else if (ov === 'decay') {
    chips.push(grad(RAMP_CSS.decay, 'clean', 'decayed'));
  } else if (ov === 'stability') {
    chips.push(chip('#23443d', 'stable (~90%)'));
    chips.push(chip('#b9792a', 'unstable (~10%)'));
    chips.push(`<span class="chip">one small change when fully out of sight</span>`);
  } else if (ov === 'errors') {
    chips.push(chip('#75521c', 'room with minor error'));
    chips.push(chip('#8a2c2c', 'room with major error'));
  }

  if (inspector.showMarkers && ov !== 'stability' && ov !== 'errors') {
    chips.push(chip('#f0a63a', 'minor error'));
    chips.push(chip('#ff5555', 'major error'));
    chips.push(chip('#b47cf0', 'link trigger'));
    chips.push(chip('#e8c547', 'entry'));
    chips.push(chip('#6fd3e6', 'hum source'));
  }
  mapLegend.innerHTML = chips.join('');
}

/* ------------------------------------------------------------------ */
/* Selection & panel                                                   */
/* ------------------------------------------------------------------ */

function selectCell(sc: SuperChunk, gx: number, gy: number): void {
  const cx = floorDiv(gx, 32);
  const cy = floorDiv(gy, 32);
  selected = { sx: sc.sx, sy: sc.sy, cx, cy, gx, gy };
  selectedSC = sc;
  selectedChunk = world.getChunk(cx, cy);
  inspector.setSelection(selected);
  renderPanel();
}

function jumpTo(gx: number, gy: number, zoom?: number): void {
  inspector.focusOn(gx, gy, zoom);
  const info = world.cellAt(gx, gy);
  const sc = world.getSuperChunk(info.sx, info.sy);
  selectCell(sc, info.sx * 128 + info.lx, info.sy * 128 + info.ly);
}

function tabButton(tab: PanelTab, label: string, count?: string): string {
  const active = panelTab === tab ? ' active' : '';
  return `<button class="ptab${active}" data-tab="${tab}">${esc(label)}${count !== undefined ? `<span class="count">${esc(count)}</span>` : ''}</button>`;
}

function roomRow(sc: SuperChunk, roomId: number | undefined): Room | undefined {
  if (roomId === undefined) return undefined;
  return sc.rooms.find((r) => r.id === roomId);
}

function kvRow(k: string, v: string, cls = ''): string {
  return `<dt>${esc(k)}</dt><dd${cls ? ` class="${cls}"` : ''}>${v}</dd>`;
}

function renderPanel(): void {
  if (mode === 'walk') {
    renderWalkPanel();
    return;
  }
  const sc = selectedSC;
  if (!sc) {
    sidePanel.innerHTML = `<div class="panel-head"><div class="panel-title">Inspector</div><div class="panel-sub">click a cell on the map</div></div><div class="panel-body"><div class="empty">No super-chunk selected.</div></div>`;
    return;
  }
  const kit = kits[sc.kit];
  const sel = selected;
  const selRoom = sel ? roomRow(sc, world.roomIdAt(sel.gx, sel.gy)) : undefined;
  const selKind = sel ? (world.cellTypeAt(sel.gx, sel.gy) === 0 ? 'floor' : world.cellTypeAt(sel.gx, sel.gy) === 2 ? 'column' : 'wall') : '—';

  const valPill = sc.validation.ok
    ? `<span class="pill ok">valid · attempt ${sc.validation.attempts}</span>`
    : `<span class="pill bad">${sc.validation.issues.length} issue${sc.validation.issues.length === 1 ? '' : 's'}</span>`;
  const kitPill = `<span class="pill kit" style="border-color:${kit.color}66;color:${kit.color}">${esc(kit.name)}</span>`;
  const mixTxt = sc.kitMix ? ` · soft border + ${esc(kits[sc.kitMix.kit].name)} ${pct(sc.kitMix.mix)}` : '';

  let body = '';
  if (panelTab === 'sc') body = renderScTab(sc, selRoom, selKind);
  else if (panelTab === 'errors') body = renderErrorsTab(sc);
  else if (panelTab === 'links') body = renderLinksTab(sc);
  else if (panelTab === 'chunk') body = renderChunkTab(sc);
  else body = renderGraphTab(sc);

  sidePanel.innerHTML = `
    <div class="panel-head">
      <div class="panel-title">Super-chunk <span class="coords">${sc.sx},${sc.sy}</span> ${kitPill} ${valPill}</div>
      <div class="panel-sub">seed “${esc(world.seedLabel)}” · ${world.entryMode} · ${world.applyErrors ? 'errors on' : 'errors off'}${mixTxt}</div>
    </div>
    <div class="panel-tabs">
      ${tabButton('sc', 'super-chunk')}
      ${tabButton('errors', 'errors', String(sc.errors.length))}
      ${tabButton('links', 'links', String(sc.links.length))}
      ${tabButton('chunk', 'chunk')}
      ${tabButton('graph', 'graph')}
    </div>
    <div class="panel-body">${body}</div>`;
}

function renderScTab(sc: SuperChunk, selRoom: Room | undefined, selKind: string): string {
  const kit = kits[sc.kit];
  const st = sc.stats;
  const stableCount = sc.stableChunks.filter(Boolean).length;
  const fam = kit.families;
  const materialTxt = `lower ${fam[sc.materialFamily.lower]?.name ?? sc.materialFamily.lower} → upper ${fam[sc.materialFamily.upper]?.name ?? sc.materialFamily.upper} · blend ${fmt(sc.materialFamily.blend)}`;
  const kitWeights = sc.fields.kits.map((k) => `${k.kit.replace('_', ' ')} ${pct(k.weight)}`).join(' · ');
  const budgetTxt = `<b>${sc.errorBudget.minorPlaced}</b>/${sc.errorBudget.minorAllowed} minor · <b>${sc.errorBudget.majorPlaced}</b>/${sc.errorBudget.majorAllowed} major · field ×${fmt(sc.errorBudget.fieldMultiplier)} · far ×${fmt(sc.errorBudget.farFactor)}`;
  const muts = sc.copy.mutations.length
    ? sc.copy.mutations.map((m) => `<span class="pill">${esc(m)}</span>`).join(' ')
    : '<span class="muted">none (clean copy)</span>';
  const mutDetails = sc.copy.mutationDetails.length
    ? `<div class="muted" style="margin-top:6px">${sc.copy.mutationDetails.map((d) => esc(d)).join('<br>')}</div>`
    : '';
  const issues = sc.validation.issues.length
    ? `<div class="list" style="margin-top:6px">${sc.validation.issues.map((i) => `<div class="row" style="cursor:default"><span class="pill ${i.severity === 'fatal' ? 'bad' : 'minor'}">${esc(i.severity)}</span><div class="grow"><div class="sub">${esc(i.code)}: ${esc(i.message)}</div></div></div>`).join('')}</div>`
    : '';
  const fnChips = Object.entries(st.functions)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([fn, n]) => `<span class="fn-chip">${esc(FUNCTION_SHORT[fn as keyof typeof FUNCTION_SHORT] ?? fn)} <b>${n}</b></span>`)
    .join('');
  const site = sc.site
    ? `<div class="sec"><div class="sec-title">Entry site</div><dl class="kv">${kvRow('site', `${esc(sc.site.name)} <span class="pill ok">built</span>`)}${kvRow('chamber', `${sc.site.chamber.x1 - sc.site.chamber.x0 + 1} × ${sc.site.chamber.y1 - sc.site.chamber.y0 + 1} m`)}${kvRow('entry point', `${fmt(sc.site.entryPoint.x, 0)}, ${fmt(sc.site.entryPoint.y, 0)} (world m)`)}</dl></div>`
    : '';
  const sel = selected!;
  const selTxt = selRoom
    ? `r${selRoom.id} · ${esc(FUNCTION_SHORT[selRoom.fn])} · ${selRoom.width}×${selRoom.height} m · ${selRoom.area} m² · ceil ${fmt(selRoom.ceiling, 1)} m${selRoom.pillarHall ? ' · pillar hall' : ''}${selRoom.materialOverride !== undefined ? ` · material ${selRoom.materialOverride}` : ''}${selRoom.ceilingOverride !== undefined ? ' · ceiling error' : ''}${selRoom.siteId ? ' · site' : ''}${selRoom.tags?.length ? ` · ${esc(selRoom.tags.join(','))}` : ''}`
    : 'no room (wall or solid cell)';
  const pending = world.pendingUnstableChunks();

  return `
    <div class="sec">
      <div class="sec-title">Selected cell</div>
      <dl class="kv">
        ${kvRow('cell', `${sel.gx}, ${sel.gy} · <b>${esc(selKind)}</b>`)}
        ${kvRow('chunk', `${sel.cx}, ${sel.cy} · ${world.chunkStable(sel.cx, sel.cy) ? 'stable' : '<span style="color:var(--amber)">unstable</span>'}`)}
        ${kvRow('room', esc(selTxt))}
      </dl>
    </div>
    <div class="sec">
      <div class="sec-title">Plan and copy</div>
      <dl class="kv">
        ${kvRow('kit', `${esc(kit.name)} · bias ${fmt(kit.bias)} · ceiling ${fmt(kit.ceilingHeight[0], 1)}–${fmt(kit.ceilingHeight[1], 1)} m`)}
        ${kvRow('kit field', esc(kitWeights))}
        ${kvRow('copy depth', `${sc.copyDepth} super-chunk${sc.copyDepth === 1 ? '' : 's'} from the nearest entry`)}
        ${kvRow('template', `#${sc.copy.templateIndex} · density bucket ${sc.fields.densityBucket}`)}
        ${kvRow('mutations', muts + mutDetails)}
        ${kvRow('area fields', `wall density ${fmt(sc.fields.wallDensity)} · decay ${fmt(sc.fields.decay)} · error ×${fmt(sc.fields.errorMul)} · dist ${fmt(sc.fields.distEntry, 0)} m`)}
        ${kvRow('material', esc(materialTxt))}
        ${kvRow('validation', `<span class="${sc.validation.ok ? 'good' : 'bad'}">${sc.validation.ok ? 'valid' : `${sc.validation.issues.length} issue(s)`}</span> on attempt ${sc.validation.attempts}${issues}`)}
      </dl>
    </div>
    <div class="sec">
      <div class="sec-title">Error layer</div>
      <dl class="kv">
        ${kvRow('budget', budgetTxt)}
        ${kvRow('errors', `${sc.errors.length} placed · ${sc.actorSlots.length} actor slot${sc.actorSlots.length === 1 ? '' : 's'}`)}
      </dl>
    </div>
    <div class="sec">
      <div class="sec-title">Stats</div>
      <div class="stat-grid">
        <div class="stat"><div class="v">${st.rooms}</div><div class="l">rooms</div></div>
        <div class="stat"><div class="v">${st.doors + st.openings}</div><div class="l">doors + openings</div></div>
        <div class="stat"><div class="v">${st.deadEnds}</div><div class="l">dead ends</div></div>
        <div class="stat"><div class="v">${st.seams}</div><div class="l">seam doorways</div></div>
        <div class="stat"><div class="v">${st.fixtures}</div><div class="l">fixtures (${st.deadFixtures} dead)</div></div>
        <div class="stat"><div class="v">${st.props}</div><div class="l">props</div></div>
        <div class="stat"><div class="v">${st.minorErrors}/${st.majorErrors}</div><div class="l">minor / major errors</div></div>
        <div class="stat"><div class="v">${stableCount}/16</div><div class="l">stable chunks</div></div>
        <div class="stat"><div class="v">${sc.links.length}</div><div class="l">links</div></div>
      </div>
      <div class="fn-table" style="margin-top:8px">${fnChips}</div>
    </div>
    ${site}
    <div class="sec">
      <div class="sec-title">Stability controls</div>
      <p class="muted">Chunks you viewed are remembered as seen. Unstable chunks get one small change after they leave your sight. The map counts as a full-circle view of what is on screen.</p>
      <div class="actions">
        <button class="btn small" data-action="stepUnstable">Step unstable zone</button>
        <button class="btn small" data-action="centerSC">Center on this super-chunk</button>
      </div>
      <p class="muted" style="margin-top:7px">${pending.length ? `${pending.length} unstable chunk${pending.length === 1 ? '' : 's'} due now.` : 'No unstable chunks due right now.'}${lastStepNote ? `<br>${esc(lastStepNote)}` : ''}</p>
    </div>`;
}

function errorRowHtml(e: ErrorRecord, sc: SuperChunk): string {
  const room = roomRow(sc, e.roomId);
  const sevCls = e.severity === 'major' ? 'major' : 'minor';
  return `<button class="row" data-jump-gx="${e.gx}" data-jump-gy="${e.gy}" title="Jump to this error">
    <span class="swatch-dot" style="background:${e.severity === 'major' ? '#ff5555' : '#f0a63a'}"></span>
    <div class="grow">
      <div class="name">${esc(e.variant)} <span class="pill ${sevCls}">${esc(e.severity)}</span> <span class="pill">${esc(e.type)}</span></div>
      <div class="sub">${esc(e.description)}</div>
      <div class="sub">cell ${e.gx}, ${e.gy} · chunk ${e.chunk[0]}, ${e.chunk[1]} · ${room ? `r${room.id} ${esc(FUNCTION_SHORT[room.fn])}` : 'no room'} · id ${esc(e.id)}</div>
    </div>
  </button>`;
}

function renderErrorsTab(sc: SuperChunk): string {
  const b = sc.errorBudget;
  const head = `<div class="sec"><div class="sec-title">Error log</div>
    <dl class="kv">
      ${kvRow('budget', `<b>${b.minorPlaced}</b>/${b.minorAllowed} minor · <b>${b.majorPlaced}</b>/${b.majorAllowed} major`)}
      ${kvRow('eligible rooms', `${b.eligibleMinorRooms} beyond ${config.errors.noErrorRadius} m · ${b.eligibleMajorRooms} beyond ${config.errors.noMajorRadius} m`)}
      ${kvRow('multipliers', `field ×${fmt(b.fieldMultiplier)} · far ×${fmt(b.farFactor)} · rate ${fmt(kitById(sc.kit).errors.ratePerRoom, 3)}/room`)}
    </dl></div>`;
  if (!sc.errors.length) {
    return head + `<div class="empty">No errors placed in this super-chunk.${world.applyErrors ? '' : ' The error layer is off.'}</div>`;
  }
  const rows = sc.errors.map((e) => errorRowHtml(e, sc)).join('');
  return head + `<div class="list">${rows}</div>`;
}

function renderLinksTab(sc: SuperChunk): string {
  if (!sc.links.length) {
    return `<div class="empty">No links in this super-chunk. Links come from stairwell rooms and warp errors; each has an id and a return socket.</div>`;
  }
  const rows: string[] = [];
  for (const link of sc.links) {
    const res = world.resolveLink(link.id);
    const worldEnd = link.a.space === 'world' ? link.a : link.b.space === 'world' ? link.b : null;
    const pocketEnd = link.a.space === 'pocket' ? link.a : link.b.space === 'pocket' ? link.b : null;
    let jumpGx = sc.sx * 128 + 64;
    let jumpGy = sc.sy * 128 + 64;
    if (worldEnd && worldEnd.trigger.length) {
      jumpGx = sc.sx * 128 + (worldEnd.trigger[0] % 128);
      jumpGy = sc.sy * 128 + Math.floor(worldEnd.trigger[0] / 128);
    }
    const pocket = pocketEnd ? world.getPocket(pocketEnd.pocketId ?? '') : null;
    const bits: string[] = [];
    bits.push(`${esc(link.id)}`);
    if (link.flights !== undefined) bits.push(`flights ${link.flights}`);
    if (link.taggedError) bits.push(`tagged error ${esc(link.taggedError)}`);
    if (link.oneWay) bits.push('one-way');
    const socketTxt = `world trigger ${worldEnd?.trigger.length ?? 0} cells → arrive ${worldEnd?.arrive.length ?? 0} cells`;
    const pocketTxt = pocket
      ? `pocket ${pocket.id.split(':').slice(-1)[0]} · ${pocket.size}×${pocket.size} m · ${pocket.rooms.length} rooms · kit ${pocket.kit} · return socket ${pocket.returnCells.length} cells · arrive cell ${pocket.arriveCell}`
      : pocketEnd
        ? `pocket ${esc(pocketEnd.pocketId)} (missing)`
        : 'world-to-world portal';
    rows.push(`<button class="row" data-jump-gx="${jumpGx}" data-jump-gy="${jumpGy}" title="Jump to the world trigger">
      <span class="swatch-dot" style="background:${link.taggedError ? '#ff8258' : '#b47cf0'}"></span>
      <div class="grow">
        <div class="name">${esc(link.kind)} <span class="pill ${res.ok ? 'ok' : 'bad'}">${res.ok ? 'resolved' : esc(res.issues.join(', '))}</span></div>
        <div class="sub">${socketTxt}</div>
        <div class="sub">${pocketTxt}</div>
        <div class="sub">${bits.join(' · ')}</div>
      </div>
    </button>`);
  }
  return `<div class="sec"><div class="sec-title">Links and return sockets</div><div class="list">${rows.join('')}</div></div>
    <p class="muted">A link resolves before use: both sockets are open floor cells and the pocket exists and validates. Stairs links without a pocket fail validation.</p>`;
}

function describeChange(c: ChunkView['delta'] extends infer D ? (D extends { changes: Array<infer C> } ? C : never) : never): string {
  if (c.kind === 'bulb_swap') return `bulb_swap · ${c.fixtureId} ${c.from} → ${c.to}`;
  if (c.kind === 'exit_shift') return `exit_shift · ${c.propId} → (${c.x}, ${c.y})`;
  if (c.kind === 'prop_shift') return `prop_shift · ${c.propId} → (${c.x}, ${c.y})`;
  return `alcove · 2 cells opened between rooms ${c.passage}`;
}

function renderChunkTab(sc: SuperChunk): string {
  const sel = selected!;
  const view = world.getChunk(sel.cx, sel.cy);
  selectedChunk = view;
  const obs = world.getObservation(sel.cx, sel.cy);
  const delta = view.delta;
  const liveFix = view.fixtures.filter((f) => f.state !== 'dead').length;
  const errProps = view.props.filter((p) => p.tag !== 'normal');
  const errsHere = sc.errors.filter((e) => e.chunk[0] === sel.cx && e.chunk[1] === sel.cy);
  const roomIds = new Set<number>();
  for (let i = 0; i < view.roomId.length; i++) if (view.roomId[i] >= 0) roomIds.add(view.roomId[i]);
  const changeList = delta?.changes.length
    ? `<div class="list" style="margin-top:6px">${delta.changes.map((c) => `<div class="row" style="cursor:default"><span class="swatch-dot" style="background:var(--amber)"></span><div class="grow"><div class="sub">${esc(describeChange(c))}</div></div></div>`).join('')}</div>`
    : '<span class="muted">none yet</span>';
  const openDoors = delta?.openedDoors.length ?? 0;
  const taken = delta?.takenItems.length ?? 0;
  const moved = delta?.movedProps.length ?? 0;
  const used = delta?.usedLinks.length ?? 0;
  const errRows = errsHere.length ? `<div class="list" style="margin-top:6px">${errsHere.map((e) => errorRowHtml(e, sc)).join('')}</div>` : '<span class="muted">no error anchors in this chunk</span>';

  return `
    <div class="sec">
      <div class="sec-title">Chunk ${sel.cx}, ${sel.cy}</div>
      <dl class="kv">
        ${kvRow('super-chunk', `${sc.sx}, ${sc.sy} · local tile ${view.lx}, ${view.ly}`)}
        ${kvRow('stability', view.stable ? '<span class="good">stable</span>' : '<span style="color:var(--amber)">unstable</span>')}
        ${kvRow('observation', obs ? `${obs.seen ? 'seen' : 'not seen'} · ${obs.visible ? '<span style="color:var(--cyan)">visible</span>' : 'out of sight'} · hidden ticks ${obs.hiddenTicks} · mutations ${obs.mutations}` : 'not tracked yet')}
        ${kvRow('mutation count', `${view.unstableMutationCount}`)}
        ${kvRow('deltas', `${openDoors} opened door(s) · ${taken} taken item(s) · ${moved} moved prop(s) · ${used} used link(s)`)}
        ${kvRow('unstable changes', changeList)}
        ${kvRow('fixtures', `${view.fixtures.length} (${liveFix} live, ${view.fixtures.length - liveFix} dead)`)}
        ${kvRow('props', `${view.props.length} (${errProps.length} error-tagged)`)}
        ${kvRow('links', `${view.links.length}`)}
        ${kvRow('rooms in chunk', `${roomIds.size}`)}
        ${kvRow('errors anchored', errRows)}
      </dl>
    </div>
    <div class="sec">
      <div class="sec-title">Delta store</div>
      <p class="muted">Runtime changes live in deltas next to the immutable plan: opened doors, taken items, moved props, used links and unstable changes. Rebuilding a chunk re-applies them.</p>
      <div class="actions">
        <button class="btn small" data-action="stepUnstable">Step unstable zone</button>
        <button class="btn small" data-action="saveRuntime">Download runtime JSON</button>
      </div>
      ${lastStepNote ? `<p class="muted" style="margin-top:7px">${esc(lastStepNote)}</p>` : ''}
    </div>`;
}

function componentsOf(g: WorldGraph): number {
  const seen = new Set<string>();
  let count = 0;
  for (const n of g.nodes) {
    if (seen.has(n.id)) continue;
    count++;
    const stack = [n.id];
    seen.add(n.id);
    while (stack.length) {
      const cur = stack.pop()!;
      for (const nb of g.adjacency[cur] ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          stack.push(nb);
        }
      }
    }
  }
  return count;
}

function renderGraphTab(sc: SuperChunk): string {
  let g: WorldGraph;
  try {
    g = world.getGraph([[sc.sx, sc.sy]]);
  } catch (err) {
    return `<div class="empty">Graph export failed: ${esc(String(err))}</div>`;
  }
  const roomNodes = g.nodes.filter((n) => n.kind === 'room').length;
  const pocketNodes = g.nodes.filter((n) => n.kind === 'pocket_room').length;
  const byKind = new Map<string, number>();
  for (const e of g.edges) byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
  const kindChips = [...byKind.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `<span class="fn-chip">${esc(k)} <b>${n}</b></span>`)
    .join('');
  const linkEdges = g.edges.filter((e) => e.linkId);
  const linkChips = linkEdges
    .slice(0, 12)
    .map((e) => `<span class="fn-chip">${esc(e.kind)}${e.kind === 'corner_portal' || e.kind === 'warp_pocket' ? ' ⚠' : ''}${e.oneWay ? ' one-way' : ''}</span>`)
    .join(' ');
  return `
    <div class="sec">
      <div class="sec-title">Room-and-door graph</div>
      <p class="muted">Core super-chunk plus its east and south neighbour for seam edges, with pocket rooms attached through link edges.</p>
      <div class="stat-grid" style="margin-top:8px">
        <div class="stat"><div class="v">${roomNodes}</div><div class="l">world room nodes</div></div>
        <div class="stat"><div class="v">${pocketNodes}</div><div class="l">pocket room nodes</div></div>
        <div class="stat"><div class="v">${g.edges.length}</div><div class="l">edges</div></div>
        <div class="stat"><div class="v">${linkEdges.length}</div><div class="l">link edges</div></div>
        <div class="stat"><div class="v">${componentsOf(g)}</div><div class="l">components</div></div>
        <div class="stat"><div class="v">${g.nodes.length ? fmt((g.edges.length * 2) / g.nodes.length, 1) : '0'}</div><div class="l">avg degree</div></div>
      </div>
      <div class="fn-table" style="margin-top:8px">${kindChips}</div>
      ${linkChips ? `<p class="muted" style="margin-top:8px">Link edges: ${linkChips}</p>` : ''}
      <div class="actions">
        <button class="btn small" data-action="exportGraph">Download graph JSON</button>
      </div>
    </div>
    <div class="sec">
      <div class="sec-title">Adjacency sample</div>
      <div class="list">${g.nodes
        .slice(0, 14)
        .map((n) => {
          const deg = (g.adjacency[n.id] ?? []).length;
          return `<div class="row" style="cursor:default"><div class="grow"><div class="name">${esc(n.id)}</div><div class="sub">${esc(n.kind)} · ${esc(FUNCTION_SHORT[n.fn] ?? n.fn)} · area ${n.area} m² · degree ${deg}${n.sealed ? ' · sealed' : ''}</div></div></div>`;
        })
        .join('')}</div>
    </div>`;
}

function renderWalkPanel(): void {
  const s = lastStatus;
  if (!s) {
    sidePanel.innerHTML = `<div class="panel-head"><div class="panel-title">Walk prototype</div></div><div class="panel-body"><div class="empty">Click inside the view to start.</div></div>`;
    return;
  }
  const spacePill = s.space === 'pocket' ? `<span class="pill" style="color:var(--violet);border-color:#4a3470">pocket</span>` : `<span class="pill ok">world</span>`;
  const trig = s.trigger ? `<div class="row" style="cursor:default;border-color:#5c4b17;background:#1a1608"><div class="grow"><div class="name" style="color:var(--accent)">${esc(s.trigger)}</div><div class="sub">Stand on the socket and press E.</div></div></div>` : '<span class="muted">not on a trigger socket</span>';
  sidePanel.innerHTML = `
    <div class="panel-head">
      <div class="panel-title">Walk prototype ${spacePill}</div>
      <div class="panel-sub">WebGL2 geometry renderer on the 1 m grid · seed “${esc(world.seedLabel)}”</div>
    </div>
    <div class="panel-body">
      <div class="sec">
        <div class="sec-title">Position</div>
        <dl class="kv">
          ${kvRow('space', s.space === 'pocket' ? `pocket ${esc(s.pocketId)} · ${s.pocketSize}×${s.pocketSize} m · ${s.pocketRooms} rooms` : 'endless world')}
          ${kvRow('position', `${fmt(s.x, 2)}, ${fmt(s.y, 2)} m · facing ${fmt((s.angle * 180) / Math.PI, 0)}° · pitch ${fmt((s.pitch * 180) / Math.PI, 0)}°`)}
          ${kvRow('cell', `${s.gx}, ${s.gy}`)}
          ${s.space === 'world' ? kvRow('chunk', `${s.cx}, ${s.cy} · ${s.chunkStable ? 'stable' : '<span style="color:var(--amber)">unstable</span>'}`) : ''}
          ${s.space === 'world' ? kvRow('super-chunk', `${s.sx}, ${s.sy} · depth ${s.copyDepth}`) : ''}
          ${kvRow('room', `${esc(s.roomFn)}${s.roomId >= 0 ? ` #${s.roomId}` : ''}${s.roomArea ? ` · ${s.roomArea} m²` : ''}${s.ceiling ? ` · ceil ${fmt(s.ceiling, 1)} m` : ''}`)}
          ${kvRow('kit', esc(s.kit))}
          ${s.space === 'world' ? kvRow('copy', s.mutations && s.mutations.length ? esc(s.mutations.join(', ')) : 'clean copy') : ''}
        </dl>
      </div>
      <div class="sec">
        <div class="sec-title">Trigger</div>
        ${trig}
      </div>
      <div class="sec">
        <div class="sec-title">Engine readout</div>
        <dl class="kv">
          ${kvRow('hum', `${s.liveFixtures} live fixtures · ${s.deadFixtures} dead`)}
          ${kvRow('links nearby', `${s.linksNearby}`)}
          ${kvRow('errors nearby', s.nearbyErrors ? `<span style="color:#ff8a8a">${s.nearbyErrors}</span> · SC total ${s.scErrors}` : `0 · SC total ${s.scErrors}`)}
          ${kvRow('observation', `${s.seenChunks} chunks tracked · ${s.pendingUnstable} unstable due`)}
          ${kvRow('audio', s.soundOn ? '<span class="good">on</span> (120 Hz hum from the nearest fixtures)' : 'off · press sound')}
          ${kvRow('VHS filter', s.vhs ? 'on' : 'off')}
        </dl>
      </div>
      <div class="sec">
        <div class="sec-title">Controls</div>
        <dl class="kv">
          ${kvRow('move', 'W A S D, ↑ ↓ or left stick')}
          ${kvRow('turn', 'mouse (click the view), ← → or drag the view')}
          ${kvRow('look', 'mouse up / down, drag or PageUp / PageDown')}
          ${kvRow('run', 'Shift toggles run · RUN button')}
          ${kvRow('use', 'E or USE on a link socket or pocket return')}
          ${kvRow('toggles', 'V = VHS filter')}
        </dl>
        <p class="muted" style="margin-top:8px">The walker updates observation memory every frame and steps the unstable zone every 2.4 s. Walk away from a room you have seen and a hidden unstable chunk may shift by one small thing.</p>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* Panel events                                                        */
/* ------------------------------------------------------------------ */

function doStepUnstable(): void {
  const res = world.stepUnstable();
  lastStepNote = res.length
    ? `${res.length} change${res.length === 1 ? '' : 's'} applied: ${res.map((r) => `chunk ${r.cx},${r.cy} ${r.change.kind}`).join(' · ')}`
    : 'No hidden unstable chunks are due. Look around the map or walk, then step again.';
  if (selected) {
    selectedChunk = world.getChunk(selected.cx, selected.cy);
    inspector.setSelection(selected);
  }
  // A step can add grid overrides even with no selection: redraw so the aerial preview rebuilds.
  inspector.refresh();
  renderLegend();
  renderPanel();
}

function exportGraph(sc: SuperChunk): void {
  const g = world.getGraph([[sc.sx, sc.sy]]);
  const payload = { engine: 'backrooms-engine plan v0.3', seed: world.seedLabel, entryMode: world.entryMode, superChunk: [sc.sx, sc.sy], nodes: g.nodes, edges: g.edges };
  download(`backrooms-graph-${world.seedLabel}-${sc.sx}_${sc.sy}.json`, JSON.stringify(payload, null, 2));
}

function download(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.replace(/[^\w.-]+/g, '_');
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

sidePanel.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const tabBtn = target.closest<HTMLElement>('[data-tab]');
  if (tabBtn) {
    panelTab = tabBtn.dataset.tab as PanelTab;
    renderPanel();
    return;
  }
  const jump = target.closest<HTMLElement>('[data-jump-gx]');
  if (jump) {
    const gx = Number(jump.dataset.jumpGx);
    const gy = Number(jump.dataset.jumpGy);
    jumpTo(gx, gy, Math.max(4, inspector.zoom));
    return;
  }
  const action = target.closest<HTMLElement>('[data-action]');
  if (!action) return;
  const act = action.dataset.action;
  if (act === 'stepUnstable') doStepUnstable();
  else if (act === 'centerSC' && selectedSC) inspector.focusOn(selectedSC.sx * 128 + 64, selectedSC.sy * 128 + 64, Math.min(inspector.zoom, 3.4));
  else if (act === 'exportGraph' && selectedSC) exportGraph(selectedSC);
  else if (act === 'saveRuntime') download(`backrooms-runtime-${world.seedLabel}.json`, world.serializeRuntime());
});

/* ------------------------------------------------------------------ */
/* Top bar & modes                                                     */
/* ------------------------------------------------------------------ */

function setMode(next: Mode): void {
  if (next === mode) return;
  mode = next;
  tabMap.classList.toggle('active', mode === 'map');
  tabWalk.classList.toggle('active', mode === 'walk');
  tabMap.setAttribute('aria-selected', String(mode === 'map'));
  tabWalk.setAttribute('aria-selected', String(mode === 'walk'));
  mapPane.hidden = mode !== 'map';
  walkPane.hidden = mode !== 'walk';
  document.body.classList.toggle('mode-walk', mode === 'walk');
  if (mode === 'walk') {
    inspector.setActive(false);
    mapPreview?.setActive(false);
    renderPanel();
    walk.start();
    // Return keyboard focus to the page so Shift toggles sprint right after clicking the Walk tab.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  } else {
    walk.stop();
    inspector.setActive(true);
    inspector.setPlayer(lastStatus && lastStatus.space === 'world' ? { x: lastStatus.x, y: lastStatus.y, angle: lastStatus.angle } : null);
    mapPreview?.setActive(true);
    renderPanel();
  }
}

function loadWorld(): void {
  const seed = seedInput.value.trim() || 'prototype-1';
  seedInput.value = seed;
  const entryMode = entryModeSel.value === 'canonical' ? 'canonical' : 'per-run';
  const applyErrors = errorsToggle.checked;
  lastStepNote = '';
  lastStatus = null;
  try {
    world = new World({ seed, entryMode, applyErrors, cacheSize: 768 });
  } catch (err) {
    hoverInfo.textContent = `World creation failed: ${String(err)}`;
    console.error(err);
    return;
  }
  selected = null;
  selectedSC = null;
  selectedChunk = null;
  panelTab = 'sc';
  inspector.setPlayer(null);
  scLoader?.dispose();
  scLoader = attachLoader(world);
  inspector.setWorld(world);
  walk.setWorld(world);
  mapPreview?.setWorld(world);
  // Select the entry super-chunk (or the super-chunk that holds the first entry).
  const spawn = world.getSpawn();
  const gx = Math.floor(spawn.x);
  const gy = Math.floor(spawn.y);
  const sc = world.getSuperChunk(floorDiv(gx, 128), floorDiv(gy, 128));
  selectCell(sc, gx, gy);
  renderLegend();
  if (mode === 'walk') {
    walk.start();
    renderPanel();
  }
}

tabMap.addEventListener('click', () => setMode('map'));
tabWalk.addEventListener('click', () => setMode('walk'));

worldForm.addEventListener('submit', (e) => {
  e.preventDefault();
  loadWorld();
});

randomBtn.addEventListener('click', () => {
  const words = ['damp', 'hum', 'static', 'vacant', 'floral', 'amber', 'mono', 'hollow', 'quiet', 'stale', 'lobby', 'spool'];
  const word = words[Math.floor(Math.random() * words.length)];
  seedInput.value = `${word}-${Math.floor(Math.random() * 9000 + 1000)}`;
  loadWorld();
});

overlaySelect.innerHTML = OVERLAYS.map((o) => `<option value="${o.id}">${esc(o.label)}</option>`).join('');
overlaySelect.value = inspector.overlay;
overlaySelect.addEventListener('change', () => {
  inspector.setOverlay(overlaySelect.value as OverlayId);
  renderLegend();
});
markersToggle.addEventListener('change', () => {
  inspector.showMarkers = markersToggle.checked;
  inspector.setOverlay(inspector.overlay);
  renderLegend();
});
gridToggle.addEventListener('change', () => {
  inspector.showGrid = gridToggle.checked;
  inspector.setOverlay(inspector.overlay);
});
entryBtn.addEventListener('click', () => inspector.centerOnEntry());

/** Aerial shows the textured cutaway preview and hides the 2D overlay tiles; plan shows them. */
function applyMapView(): void {
  const aerial = viewSelect.value !== 'plan';
  overlayField.hidden = aerial;
  inspector.setViewMode(aerial ? 'aerial' : 'plan');
  mapPreview?.setAerial(aerial);
  renderLegend();
}
viewSelect.addEventListener('change', applyMapView);

walkSoundBtn.addEventListener('click', async () => {
  walkSoundBtn.blur();
  await walk.toggleSound();
});

walkVhsBtn.addEventListener('click', () => {
  walkVhsBtn.blur();
  walk.setVhs(!walk.vhs);
});

walkResetBtn.addEventListener('click', () => {
  walkResetBtn.blur();
  walk.setWorld(world);
  renderPanel();
});

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

renderLegend();
scLoader = attachLoader(world);
inspector.setWorld(world);
walk.setWorld(world);
mapPreview?.setWorld(world);
applyMapView();
mapPreview?.setActive(true);
const bootSpawn = world.getSpawn();
const bootSc = world.getSuperChunk(0, 0);
selectCell(bootSc, Math.floor(bootSpawn.x), Math.floor(bootSpawn.y));

/* Poly Haven splash: always shown on load, removed once textures and the world are ready. */
{
  const splash = document.getElementById('phSplash');
  let done = false;
  const hide = (): void => {
    if (done || !splash) return;
    done = true;
    splash.classList.add('hide');
    window.setTimeout(() => splash.remove(), 700);
  };
  const minShow = new Promise<void>((resolve) => window.setTimeout(resolve, 1700));
  void Promise.all([library.whenReady(), minShow]).then(hide);
  window.setTimeout(hide, 9000);
}

// Development-only handles for profiling in the browser console.
if ((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV) {
  (window as unknown as { __br?: unknown }).__br = { get world() { return world; }, get mapPreview() { return mapPreview; }, inspector, walk, loader: () => scLoader };
}
