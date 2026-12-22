// Shared types for the Backrooms engine core.

export type KitId =
  | 'common_backrooms'
  | 'office_retail'
  | 'service_industrial'
  | 'pool_rooms'
  | 'false_outside';

export type RoomFunction =
  | 'office'
  | 'meeting_room'
  | 'break_room'
  | 'stockroom'
  | 'restroom'
  | 'janitor_closet'
  | 'electrical_room'
  | 'loading_bay'
  | 'stairwell'
  | 'corridor'
  | 'lobby'
  | 'store_floor'
  | 'checkout'
  | 'pool_hall'
  | 'locker_room';

export type LightState = 'steady' | 'flicker' | 'buzz' | 'dead';

export type ErrorType =
  | 'rescale'
  | 'clone'
  | 'mismatch'
  | 'warp'
  | 'decay'
  | 'bad_copy'
  | 'omit'
  | 'fuse'
  | 'populate';

export type Severity = 'minor' | 'major';

export const CELL_FLOOR = 0;
export const CELL_WALL = 1;
export const CELL_COLUMN = 2;
export type CellType = 0 | 1 | 2;

export type WallPattern = 'floral' | 'stripe' | 'tile' | 'block' | 'concrete' | 'pooltile';
export type FloorPattern = 'carpet' | 'vinyl' | 'concrete' | 'tile' | 'grass';

export interface SurfaceDef {
  id: string;
  color: string;
  pattern: string;
}

export interface FamilyDef {
  name: string;
  wall: SurfaceDef;
  floor: SurfaceDef;
  ceiling: SurfaceDef;
}

export interface FunctionRules {
  minArea: number;
  maxArea: number;
  minSide?: number;
}

/* ------------------------------------------------------------------ */
/* Data files                                                          */
/* ------------------------------------------------------------------ */

export interface KitErrorsDef {
  ratePerRoom: number;
  farMultiplier: number;
  weights: Partial<Record<ErrorType, number>>;
}

export interface KitDef {
  id: KitId;
  name: string;
  bias: number;
  color: string;
  palette: { wall: string; floor: string; ceiling: string };
  families: FamilyDef[];
  ceilingHeight: [number, number];
  ceilingByFunction?: Partial<Record<RoomFunction, [number, number]>>;
  plan: {
    roomMin: number;
    roomMax: number;
    wallDensity: [number, number];
    loopChance: number;
    openness: number;
    pillarChance: number;
    functions: Partial<Record<RoomFunction, number>>;
  };
  light: {
    states: Record<LightState, number>;
    tempRange: [number, number];
  };
  errors: KitErrorsDef;
  stability: { stableFraction: number };
}

export interface PropDef {
  id: string;
  name: string;
  kind: 'floor' | 'wall';
  size: [number, number];
  height: number;
  placement: 'wall' | 'center';
  collide: boolean;
  year: number;
  errorOnly?: boolean;
  sprite: string;
  z?: number;
}

export interface FunctionDressing {
  fill: number;
  items: Record<string, number>;
}

export interface PropsData {
  catalog: Record<string, PropDef>;
  byFunction: Record<RoomFunction, FunctionDressing>;
  kitProps?: Partial<Record<KitId, Partial<Record<RoomFunction, Record<string, number>>>>>;
}

export interface ErrorVariantDef {
  id: string;
  type: ErrorType;
  severity: Severity;
  weight: number;
  description: string;
}

export interface ErrorsData {
  mutationWeights: Record<string, number>;
  maxMutations: number;
  mutationsPerDepthStep: number; // one extra mutation per N super-chunks of depth
  warpPocketKits: Partial<Record<KitId, number>>;
  variants: ErrorVariantDef[];
}

export interface WorldConfig {
  grid: {
    cell: number;
    chunk: number;
    chunksPerSuperChunk: number;
    superChunk: number;
    siteBlock: number;
    siteSpacing: number;
  };
  plan: {
    roomMin: number;
    roomMax: number;
    leafMinSide: number;
    leafMaxSide: number;
    targetAreaOpen: number;
    targetAreaDense: number;
    maxAttempts: number;
    seamOpenings: { min: number; max: number; widthMin: number; widthMax: number };
    templatesPerKit: number;
  };
  fields: {
    kitScale: number;
    densityScale: number;
    materialScale: number;
    decayScale: number;
    templateScale: number;
    errorNoiseScale: number;
    densityMin: number;
    densityMax: number;
  };
  errors: {
    noErrorRadius: number;
    noMajorRadius: number;
    farDistance: number;
    majorRatePerRoom: number;
  };
  stability: { minHiddenTicks: number };
  pockets: {
    defaultSize: number;
    warpHallSize: number;
    templateDensity: number;
    maxAttempts: number;
  };
  unstable: { alcoveLength: number };
  entries: { canonical: Array<[number, number]> };
  unlockDepth: { cleanDepth: number };
}

export interface SiteDef {
  id: string;
  name: string;
  kind: 'entry' | 'hand_built';
  footprint: [number, number];
  builder: string;
  built: boolean;
}

export interface SitesData {
  sites: SiteDef[];
}

/* ------------------------------------------------------------------ */
/* Area layer                                                          */
/* ------------------------------------------------------------------ */

export interface KitWeight {
  kit: KitId;
  weight: number;
}

export interface AreaSample {
  kit: KitId;
  kits: KitWeight[];
  blend: { kit: KitId; mix: number } | null;
  wallDensity: number;
  densityT: number;
  densityBucket: number;
  material: { pos: number; lower: number; upper: number; blend: number };
  decay: number;
  errorMul: number;
  distEntry: number;
}

/* ------------------------------------------------------------------ */
/* Plan                                                                */
/* ------------------------------------------------------------------ */

export interface Room {
  id: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  width: number;
  height: number;
  area: number;
  fn: RoomFunction;
  ceiling: number;
  pillarHall: boolean;
  materialOverride?: number;
  ceilingOverride?: number;
  siteId?: string;
  tags?: string[];
}

export type TemplateMutation = 'mirror' | 'scaleDrift' | 'deleteElement' | 'mergeRooms' | 'materialSwap';

export interface CopyInfo {
  templateIndex: number;
  templateKey: string;
  copyDepth: number;
  mutations: TemplateMutation[];
  mutationDetails: string[];
}

export interface SeamDoor {
  edge: 'W' | 'E' | 'N' | 'S';
  pos: number;
  width: number;
  cells: number[];
  inward: number[];
}

export interface Passage {
  id: string;
  a: number;
  b: number;
  pairs: number;
  cells: number[];
  kind: 'door' | 'opening';
}

export interface PassageOverride {
  id: string;
  cells: number[];
  doorHeight?: number;
  widenedCells?: number[];
  errorId?: string;
}

export interface TemplatePlan {
  key: string;
  kind: 'sc' | 'pocket';
  size: number;
  kitId: KitId;
  templateIndex: number;
  densityT: number;
  cellType: Uint8Array;
  roomId: Int16Array;
  rooms: Room[];
}

export interface SuperChunkPlan {
  sx: number;
  sy: number;
  seed: number;
  baseSeed: number;
  attempt: number;
  size: 128;
  cellType: Uint8Array;
  roomId: Int16Array;
  rooms: Room[];
  seams: SeamDoor[];
  reserved: number[];
  copy: CopyInfo;
  site?: SiteStamp;
  kit: KitId;
  kitMix: { kit: KitId; mix: number } | null;
  fields: AreaSample;
  passages: Passage[];
  passageOverrides: PassageOverride[];
  materialFamily: { lower: number; upper: number; blend: number };
}

export interface SiteStamp {
  id: string;
  name: string;
  entry: boolean;
  entryPoint: { x: number; y: number }; // world cell coords (center)
  chamber: { x0: number; y0: number; x1: number; y1: number };
}

/* ------------------------------------------------------------------ */
/* Dressing                                                            */
/* ------------------------------------------------------------------ */

export interface Fixture {
  id: string;
  x: number; // SC-local anchor cell x (fixture covers (x,y) and (x,y+1))
  y: number;
  cells: [number, number];
  roomId: number;
  state: LightState;
  baseState: LightState;
  colorTemp: number;
  phase: number;
}

export interface WearMark {
  id: string;
  kind: 'damp_patch' | 'floor_stain' | 'worn_path' | 'ceiling_stain' | 'wall_scuff' | 'mold';
  cell: number;
  intensity: number;
  tag: 'normal' | 'decay' | 'clone' | 'error';
  errorId?: string;
  ox?: number;
  oy?: number;
}

export type PropTag =
  | 'normal'
  | 'error'
  | 'fuse'
  | 'anachronism'
  | 'clone'
  | 'omit'
  | 'bad_copy';

export interface Prop {
  id: string;
  defId: string;
  roomId: number;
  x: number;
  y: number;
  w: number;
  h: number;
  rot: 0 | 1;
  place: 'floor' | 'wall';
  wall?: 'N' | 'S' | 'E' | 'W';
  z?: number;
  tag: PropTag;
  errorId?: string;
  meta?: Record<string, unknown>;
}

export interface SoundSource {
  id: string;
  fixtureId: string;
  kind: 'hum';
  x: number; // super-chunk-local metres; World.getSoundSources adds the world offset
  y: number;
  z: number;
  state: LightState;
  colorTemp: number;
  freq: number;
  gain: number;
  phase: number;
}

export interface SparseCue {
  id: string;
  kind: 'vent_groan' | 'pipe_tick' | 'distant_thud';
  x: number;
  y: number;
  delaySec: number;
  gain: number;
}

export interface ActorSlot {
  id: string;
  roomId: number;
  x: number;
  y: number;
  facing: 0 | 1 | 2 | 3;
  pose: 'standing' | 'seated' | 'facing_wall';
  shape: 'human';
  hint: 'distant' | 'half_seen' | 'still';
}

export interface Dressing {
  fixtures: Fixture[];
  props: Prop[];
  wears: WearMark[];
  soundSources: SoundSource[];
  cues: SparseCue[];
}

/* ------------------------------------------------------------------ */
/* Links, pockets, errors                                              */
/* ------------------------------------------------------------------ */

export type LinkKind =
  | 'stairs'
  | 'pit_drop'
  | 'stairwell_door'
  | 'warp_pocket'
  | 'corner_portal';

export interface LinkEnd {
  space: 'world' | 'pocket';
  sx?: number;
  sy?: number;
  pocketId?: string;
  trigger: number[];
  arrive: number[];
  roomId?: number;
}

export interface PocketLink {
  id: string;
  kind: LinkKind;
  a: LinkEnd;
  b: LinkEnd;
  oneWay?: boolean;
  taggedError?: string;
  errorId?: string;
  flights?: number;
  label?: string;
}

export interface ResolvedLink {
  id: string;
  link: PocketLink;
  ok: boolean;
  issues: string[];
}

export interface PocketSpec {
  id: string;
  sx: number;
  sy: number;
  attempt: number;
  seq: number;
  kit: KitId;
  size: number;
  salt: string;
}

export interface Pocket {
  id: string;
  spec: PocketSpec;
  kit: KitId;
  size: number;
  templateIndex: number;
  templateAttempts: number;
  cellType: Uint8Array;
  roomId: Int16Array;
  rooms: Room[];
  passages: Passage[];
  fixtures: Fixture[];
  props: Prop[];
  wears: WearMark[];
  soundSources: SoundSource[];
  cues: SparseCue[];
  materialFamily: { lower: number; upper: number; blend: number };
  returnCells: number[];
  arriveCell: number;
  returnRoomId: number;
}

export interface ErrorRecord {
  id: string;
  sc: [number, number];
  type: ErrorType;
  variant: string;
  severity: Severity;
  description: string;
  gx: number;
  gy: number;
  lx: number;
  ly: number;
  chunk: [number, number];
  roomId?: number;
  params: Record<string, unknown>;
  tagged: true;
  read: 'second_look';
}

export interface ActorSlotRecord extends ActorSlot {
  errorId: string;
}

export interface ErrorBudget {
  minorAllowed: number;
  majorAllowed: number;
  minorPlaced: number;
  majorPlaced: number;
  eligibleMinorRooms: number;
  eligibleMajorRooms: number;
  fieldMultiplier: number;
  farFactor: number;
}

export interface ValidationIssue {
  code: string;
  severity: 'fatal' | 'warn';
  message: string;
}

export interface SuperChunk extends SuperChunkPlan {
  dressing: Dressing;
  links: PocketLink[];
  errors: ErrorRecord[];
  actorSlots: ActorSlotRecord[];
  errorBudget: ErrorBudget;
  validation: { ok: boolean; issues: ValidationIssue[]; attempts: number };
  copyDepth: number;
  entrySite?: boolean;
  pocketIds: string[];
  stableChunks: boolean[]; // 16 entries, index = ly*4+lx
  stats: SuperChunkStats;
}

export interface SuperChunkStats {
  rooms: number;
  functions: Partial<Record<RoomFunction, number>>;
  doors: number;
  openings: number;
  deadEnds: number;
  deadEndRatio: number;
  seams: number;
  fixtures: number;
  deadFixtures: number;
  props: number;
  minorErrors: number;
  majorErrors: number;
}

/* ------------------------------------------------------------------ */
/* Deltas, observation, chunks                                         */
/* ------------------------------------------------------------------ */

export type UnstableChange =
  | { kind: 'bulb_swap'; fixtureId: string; from: LightState; to: LightState }
  | { kind: 'exit_shift'; propId: string; x: number; y: number; glow?: boolean }
  | { kind: 'prop_shift'; propId: string; x: number; y: number }
  | { kind: 'alcove'; cells: Array<{ cell: number; roomId: number }>; passage: string };

export interface ChunkDelta {
  openedDoors: number[];
  takenItems: string[];
  movedProps: Array<{ propId: string; x: number; y: number }>;
  usedLinks: string[];
  changes: UnstableChange[];
}

export type SpaceRef = { kind: 'world' } | { kind: 'pocket'; pocketId: string };

export interface ChunkView {
  cx: number;
  cy: number;
  sx: number;
  sy: number;
  lx: number;
  ly: number;
  cellType: Uint8Array;
  roomId: Int16Array;
  rooms: Room[];
  fixtures: Fixture[];
  props: Prop[];
  wears: WearMark[];
  links: PocketLink[];
  stable: boolean;
  unstableMutationCount: number;
  delta: ChunkDelta | null;
}

export interface EntryPoint {
  siteId: string;
  name: string;
  sx: number;
  sy: number;
  x: number; // world meters (center of chamber, cell space)
  y: number;
  label: string;
}

export interface SiteInstance {
  defId: string;
  name: string;
  kind: 'entry' | 'hand_built';
  sx: number;
  sy: number;
  w: number;
  h: number;
  entry: boolean;
  entryPoint: { x: number; y: number };
  built: boolean;
}

export interface SoundSourceWorld extends SoundSource {
  sx: number;
  sy: number;
}

export interface GraphNode {
  id: string;
  kind: 'room' | 'pocket_room';
  space: 'world' | 'pocket';
  roomId: number;
  fn: RoomFunction;
  cx: number;
  cy: number;
  area: number;
  sc?: [number, number];
  pocketId?: string;
  sealed?: boolean;
}

export interface GraphEdge {
  id: string;
  a: string;
  b: string;
  kind: 'door' | 'opening' | 'seam' | LinkKind | 'warp';
  linkId?: string;
  returnSocket?: boolean;
  oneWay?: boolean;
}

export interface WorldGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  adjacency: Record<string, string[]>;
}
