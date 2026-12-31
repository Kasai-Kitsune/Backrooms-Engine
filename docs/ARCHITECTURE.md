# Architecture

The engine is split into a pure data/planning core under `src/core` and a browser prototype under `src/app`. The core has no DOM dependencies and runs in Node (tests, scripts) and in the browser.

## Spatial model

```
1 m cell -> 32 x 32 cell chunk (32 m) -> 4 x 4 chunks super-chunk (128 m)
        -> 4 x 4 super-chunk site block (512 m) -> entries >= 1024 m apart
```

World coordinates are integer cell indices with `floorDiv` / `mod` helpers so negative coordinates behave like positive ones. A super-chunk is the generation unit; a chunk is the streaming, stability and delta unit.

## Generation pipeline

`generateSuperChunk(worldSeed, fields, sites, entries, ...)` in `pipeline.ts` runs, for each attempt (up to `config.plan.maxAttempts = 4`):

1. **Plan** (`plan/scPlan.ts: buildScPlan`)
   - Sample the area fields at the super-chunk centre: kit, soft-border mix, wall density, density bucket, material drift, decay, error multiplier, distance to nearest entry.
   - Entry site: stamp the Threshold chamber at the super-chunk centre (16 x 14 m interior, solid 1 m ring, four 2-cell sockets) and force `common_backrooms`.
   - Otherwise: pick one of the kit's clean templates by density bucket, then apply copy-depth mutations (draw without replacement).
   - Stamp seam doorways from shared world border coordinates, attach the entry site, refresh rooms and passages.
2. **Dressing** (`dressing.ts`): fixtures on a global 4 m ceiling grid (2-cell troffers every 16 m²), light states from the kit, wear marks, props by room function and kit, stairs prop in stairwell rooms, sparse cues, hum sound sources.
3. **Stairs links**: each stairwell gets a stairs link to a pocket of the same kit, seeded as `pk:sx:sy:attempt:seq:kit:size:salt`. Pockets are validated before use.
4. **Errors** (`errors.ts: applyErrors`): budget computed per super-chunk from eligible rooms, kit rate, field multiplier, far factor (doubled beyond 500 m) and `errorRateScale`. Minor then major variants are drawn from the kit weights, placed with guards for buffer radius, one major per chunk, sealed rooms and link tagging, then the grid and passages are resynced. Actor slots come from the separate actors sub-seed.
5. **Link checks and validation** (`validation.ts`): unreachable floor, boundary leaks, seam mismatches, unresolved untagged links, budget overruns, major-per-chunk, errors inside buffers, sealed-room leaks. A fatal issue sends the attempt to the next plan sub-seed; warnings (for example a tagged warp link) are kept.
6. **Stability and stats**: each of the 16 chunks is marked stable (~90%) or unstable (~10%) from the stability sub-seed; stats are collected.

Attempts use distinct sub-seeds derived from the plan seed, so a retry produces a different layout while the world seed stays deterministic.

## Determinism and sub-seeds

`rng.ts` provides `resolveSeed` (text or number to a 32-bit seed), `hashParts` (order-sensitive integer hash), `Rng` (int, float, chance, pick, shuffle, weighted) and `stochasticRound`. Sub-seeds are derived by hashing the world seed or plan seed with labels: `plan`, `props`, `errors`, `actors`, `stability`, `flights`, `pockets`, `budget`, `unstable`. The template cache key is `worldSeed|kind:size:kitId:templateIndex:densityBucket`; results do not depend on cache state (tested).

## Templates, seams and mutations

- **Templates** (`plan/template.ts`): BSP leaves in 9-44 m, partial walls, wide openings, pillar halls (open kits, capped so they never fill a super-chunk), Kruskal spanning tree plus loop edges, off-centre door gaps, and dead-end reduction that keeps dead ends only for reasoned functions. Six clean templates per kit by density bucket.
- **Seams** (`plan/seams.ts`): openings on a shared border are a pure function of `(worldSeed, axis, borderLineWorld, span)`: 2-3 openings, 1-2 cells wide, carved through the boundary ring and three cells inward. Neighbours agree without communication.
- **Mutations** (`plan/mutate.ts`): mirror, scale drift, delete element, merge rooms, material swap; weights in `data/errors.json`; count = min(5, floor(copyDepth / 2)).
- **Copy depth** = rounded distance in super-chunks from the nearest entry (Euclidean in super-chunk units).

## Rooms, passages and graph

Passages are derived from the floor grid: adjacent floor cells with different room ids form a passage (`door` or `opening`). `graph.ts` exports rooms as nodes (`sc:sx,sy:rN`) and edges for passages, seam doorways, links and warp portals; pockets become `pocket:<id>:rN` nodes with link edges that carry `linkId`, `returnSocket` and `oneWay`. `includeNeighbors` adds the east and south super-chunk so seam edges on those borders are included.

## Pockets and links

A `PocketLink` has two ends (`a`, `b`), each with `trigger` cells and `arrive` cells (plus space, super-chunk or pocket id and room id). Kinds: `stairs`, `corner_portal`, `warp_pocket` (plus typed placeholders `pit_drop`, `stairwell_door`).

- Stairs: world trigger in the stairwell to a same-kit pocket (64 m, `pool_hall` rooms force a large hall); the pocket's boundary ring has a floor portal whose cells are the return socket (`returnCells`), and the arrival cell is at least two cells away.
- `warp_pocket` (major error): a plain door leads to a separately seeded pocket of another kit, size 96 m; all passage pair cells are trigger cells; the link is tagged with the error id.
- `corner_portal` (minor error): two blind-corner cells loop between two world cells; optional `oneWay`.
- `warp_extra_flights` (major error): raises a stairs link's `flights` to 5-9.

`World.ensurePocket` validates a pocket before caching. `World.resolveLink` checks trigger and arrive cells against live plans, pocket existence and return-socket length. Triggers are indexed per space and cell (`findTriggerWorld`, `findTriggerPocket`).

## Errors

`data/errors.json` lists mutations and variants. `errors.ts` implements each variant in `ERROR_IMPLS`; the main loop computes the budget (`computeErrorBudget`), shuffles eligible variants per severity, draws weighted without repeats per slot (up to 14 tries), and applies hard guards (entry radius, one major per chunk) before writing the log record and mutating the plan/dressing.

Variants either change the plan grid (rescale ceilings, bad-copy material/door/merge, omit sealed room, warp portals) or add dressing (clone stains/props, mismatch props, decay props/wears, fuse props, populate actor slot). Placement and dressing variants are checked with `validateSuperChunk` by every test sweep.

## Validation

`validateSuperChunk` checks: reachability flood fill from the entry or from seam sockets, boundary ring solidity (except seams), seam cells agreeing with `seamOpenings`, sealed-room contacts, room reference integrity (cells, fixtures, props, errors, links and actor slots must point to an existing room; `room_ref_invalid`), unresolved links (fatal unless tagged), error budget overruns, overlapping majors, errors in entry buffers, and errors anchored in sealed rooms whose omit record is missing. When `bad_copy_merge` removes a room, it remaps all room references before validation. `validatePocketGrid` does the same for pockets (boundary, floor reachability, return portal).

## Stability, observation and deltas

- `chunkStable(worldSeed, cx, cy, fraction)` marks about 90% of chunks stable per kit.
- `ObservationTracker.update(camera, world)` marks chunks in the 70° frustum or reached by 31 open sightline rays as visible and seen; other tracked chunks become hidden and count `hiddenTicks`. Chunks outside the camera range lose their flags and count a hidden tick.
- `due()` returns seen, non-visible, unstable chunks with `hiddenTicks >= 2`.
- `World.stepUnstable()` applies one change per due chunk: `bulb_swap` (0.34), `alcove` (0.24), `prop_shift` (0.18), `exit_shift` (0.14), chosen deterministically from a per-chunk mutation counter. Alcoves open two wall cells between two rooms and are recorded as grid overrides, exposed by `World.overridesInSuperChunk(sx, sy)` with an `overrideVersion` counter.
- `World.stepUnstable(maxChanges)` takes an optional cap (default: all due chunks). The walk view passes 2, because a far map view can mark hundreds of chunks seen and leave many due at once.
- `World.adoptSuperChunk(sc)` takes in a plan built elsewhere (for example a worker) and makes it the cached plan for its coordinates, keeping the known instance when an identical plan is already cached. `World.peekSuperChunk(sx, sy)` reads the cache without generating anything.
- `DeltaStore` keeps per-chunk `ChunkDelta` records: opened doors, taken items, moved props, used links, unstable changes. `World.getChunk` materializes the 16k-cell view from its super-chunk and re-applies the delta. `serializeRuntime` / `restoreRuntime` snapshot only deltas and observation memory. Restore first clears deltas, grid overrides, cached chunks and observation memory, then recreates observation chunks (`seen`, `hiddenTicks`, `mutations`) from the snapshot.

## Sound sources

Dressing emits one `SoundSource` per live fixture (kind `hum`, 120 Hz, gain 1 or 1.15 for buzz, state and colour temperature). Coordinates are stored super-chunk-local and exposed in world metres by `World.getSoundSources(sx, sy)`. Sparse cues (`vent_groan`, `pipe_tick`, `distant_thud`) are at most one per super-chunk.

## Prototype modules

| File | Role |
| --- | --- |
| `src/app/main.ts` | State, top bar, mode switch, side panel rendering, graph/runtime export, wiring. |
| `src/app/inspector.ts` | Canvas map: cached Uint32 super-chunk tiles per overlay (at most 4 new tiles per frame), batched vector markers, pan/zoom/select (wheel zoom, two-finger pinch zoom and pan on touch), debounced view callback that drives observation memory. Missing plans draw as placeholders, never generated in the draw loop. |
| `src/app/walk.ts` | Software raycaster (adaptive 300–400 columns, DDA walls, column ceiling casting at true room heights, row floor casting with zbuffer, alpha-blended billboard sprites, y-shear pitch for look up/down) with a linear-HDR lit pipeline (see below), movement and collision, sprint toggle, triggers and pockets, observation + capped unstable stepping, HUD. Input: pointer lock mouse look (yaw + pitch), drag look fallback, arrow keys, and touch virtual controls (stick, look drag, RUN / USE buttons). Uses a 3x3 grid of prepared plans, integer hashes and dirty-flag rendering. |
| `src/app/textures.ts` | Procedural surface textures: each material `pattern` (floral, stripe, tile, block, pool tile, concrete wall, carpet, vinyl, tile floor, grass, concrete floor, drop ceiling) is generated once per colour/pattern into a mip chain of albedo + roughness + tangent-space normal maps, with baked cavity AO, tone drift, grout, joints, stains and wear, then cached. Also provides `kelvinRGB` for fixture tint. |
| `src/app/sprites.ts` | Pre-rendered prop and actor sprite textures (alpha, emissive flags), keyed by `defId` and billboard size, cached. |
| `src/app/scLoader.ts` | Background super-chunk loader: worker pool, priority queues per view (`walk`, `inspector`), ready cache, LRU, main-thread fallback when workers are unavailable. |
| `src/app/sc.worker.ts` | Worker entry: builds one `World` from the shared options and returns its plans. |
| `src/app/audio.ts` | WebAudio 120 Hz hum with four positional voices, buzz/flicker modulation and a brown-noise bed. |
| `src/app/styles.css` | Layout, panel, walk HUD, VHS overlay. |

## Walk renderer

Each prepared super-chunk (`buildPrepared`) keeps the plan grid, the material family per room, its texture set (only the families the plan uses), a per-cell fixture overlay (`fixIdx`) that maps each ceiling cell to the troffer resting on it (with the lamp's colour tint from `colorTemp`, kept near white), a bounce ambient tint per room derived from its wall, floor and ceiling albedo, and baked decal grids: floor wear and wetness, wall scuffs and mold, ceiling stains, plus soft contact and directional prop shadows on a half-metre grid (2x resolution).

A frame fills a float RGB linear buffer in four passes:

1. **Walls**: DDA columns with the height of the host room's ceiling, baseboard strip, bevel normal and crease AO on convex corners, contact AO at floor and ceiling, splash grime at the base, baked wall wear, mip-selected albedo/roughness/normal sample, lit by the room ambient and fixtures.
2. **Ceilings**: column-wise plane casting at each cell's true room ceiling height against the wall zbuffer, per-cell cached material and light lookup, with a ceiling riser face where a taller room steps down into a lower room. Ceiling cells that hold a troffer draw a recessed panel (metal frame, prismatic diffuser, lit or dark per fixture state) instead of the tile texture and add to the bloom buffer.
2b. **Floors**: row-wise plane casting against the wall zbuffer with per-cell caching of material, light and wall adjacency. Floor pixels apply baked wear decals, wetness, prop shadows and contact AO; glossy or wet pixels add a planar reflection sampled from the mirrored scene above the horizon, blurred by roughness.
3. **Sprites**: props, exit signs, screens, work lights, anachronisms and populator actors as alpha-blended billboards sampled from `sprites.ts` textures; emissive ones ignore scene light and add a bloom halo. Thin translucent props (plants, plastic chairs, the water cooler bottle) add backlit subsurface glow from lights behind them.
4. **Post**: quarter-resolution separable bloom blur, then composite, ACES filmic tone map, vignette, grain and sRGB output; a light edge-directed anti-aliasing pass (FXAA style) blends along luma edges into the display buffer.

Lighting: each frame `collectSprites` picks up to 8 fixtures (in view, closest first) as light sources, grouped into per-room lists. Shading sums the pixel room's ambient (scaled by the room's fixture brightness and bounce tint, and by AO) and those lights within 15 m: inverse-square falloff, N·L diffuse on the normal-mapped surface, Schlick Fresnel rim light, and a roughness-driven Blinn-style specular for the nearest two. Fixture light also scatters into the haze along the view ray; distant surfaces fade into lit haze through a precomputed extinction table, and pixels beyond the draw distance start as haze colour. Flicker only affects fixtures in the `flicker` state: a short, eased dip of that fixture's light and panel, while `steady` and `buzz` lamps stay constant and `dead` ones stay off.

Realism items from the skill list that the walk renderer does not implement: **HDRI sky** (the world has no sky or exterior view) and **water caustics** (the engine has no water bodies; wet floors only add reflections and roughness changes).

The walker does not import private engine state. It uses `getChunk`, `getSuperChunk`, `peekSuperChunk`, `getPocket`, `cellTypeAt`, `roomIdAt`, `findTriggerWorld`, `useLink`, `updateObservation`, `stepUnstable`, `overridesInSuperChunk` and `pendingUnstableChunks`.

## Extending the data

- **Kit**: add `data/kits/<id>.json` (id, bias, colours, palette, five material families with wall/floor/ceiling colours and patterns, ceiling heights, plan block, light states, error weights, stability fraction) and register it in `src/core/data.ts` and `KitId` in `types.ts`. Partitions of the unit square for light states and plan functions must sum to 1 (tested).
- **Prop**: add to `data/props.json` `catalog` and to function or kit tables. Ordinary props must be from 1990 or earlier; `errorOnly` props (stairs, anachronisms) sit outside normal tables.
- **Error variant**: add an entry to `data/errors.json` and an implementation in `ERROR_IMPLS` (`errors.ts`). `missingErrorImplementations()` checks coverage.
- **Site**: add to `data/sites.json`. Built sites need a stamp function in `sites.ts`; the entry site is stamped by `stampThresholdSite`.
