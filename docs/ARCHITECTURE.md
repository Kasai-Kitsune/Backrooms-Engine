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
| `src/app/inspector.ts` | Canvas map: cached Uint32 super-chunk tiles per overlay (at most 4 new tiles per frame), batched vector markers, pan/zoom/select (wheel zoom, two-finger pinch zoom and pan on touch), debounced view callback that drives observation memory. Missing plans draw as placeholders, never generated in the draw loop. In `aerial` view it clears to transparent, skips the overlay tiles and room captions, draws only grid/labels/selection/markers/player over the WebGL preview (hum markers only at zoom >= 10 px/m) and calls `onDraw`. Minimum zoom adapts to canvas area: about 360 super-chunks of tiles in `plan` view, about 36 LOD meshes in `aerial` view. |
| `src/app/mapLod.ts` | Cutaway LOD mesher and baked light map for the aerial preview: greedy merged floor and wall-top quads, 1.8 m wall faces at floor/solid boundaries (open super-chunk borders are skipped through a neighbour peek), kit-family tinted surfaces, per-room ambient and fixture light pools with contact darkening. Returns vertex batches for floors, wall faces and flagged wall tops. |
| `src/app/mapPreview.ts` | Aerial preview manager: reparents the single Walk canvas between the Walk and map hosts, selects visible super-chunks, builds missing meshes nearest-first in 4.5 ms frame slices, invalidates on world override version or neighbour arrival (with delta overrides applied to the peeked border), trims the cache (96 entries; 24 built meshes while walking) and calls `WalkRenderer.renderMap`. |
| `src/app/walk.ts` | First-person geometry walk: input, movement and collision, sprint, triggers and pockets, observation + capped unstable stepping, HUD. Builds `Prepared` render plans (families, ambient tints, wear grids, fixture tints) and gathers per-frame lights, actors and audio voices for the renderer. Uses a 3x3 grid of prepared plans (super-chunks from background workers, neighbour plans closed until they arrive) and dirty-flag rendering. |
| `src/app/prep.ts` | Shared `Prepared` plan interface between walk, geometry and renderer. |
| `src/app/geometry.ts` | Architecture mesher: floors, ceilings, walls with riser faces toward lower neighbours, baseboards, troffer frames, 32 m tiles; calls the prop builders. |
| `src/app/mesh.ts` | CPU mesh builders (`ArchBuilder`, `PropBuilder`) with packed vertex formats. |
| `src/app/props3d.ts` | Real 3D prop geometry for every catalog prop and for populator actors. |
| `src/app/propArt.ts` | Canvas2D-drawn faces for clocks, calendars, notices, prints, signs and screens. |
| `src/app/materials.ts` | PBR material library: loads `public/tex/manifest.json`, maps kit surface patterns to sets and tiles, re-colours by target albedo, prop palette. |
| `src/app/renderer.ts` | Hand-written WebGL2 deferred renderer (no dependencies): shadow maps, G-buffer, SSAO, planar reflection, Cook-Torrance lighting with haze, bloom, ACES composite, FXAA; uploads PBR sets and per-plan tile geometry. Also owns the map LOD program and GPU resources (`uploadMapLod` returns a `MapLodHandle`, `dropMapLod` frees it, `renderMap` draws the handles). |
| `src/app/rendererShaders.ts` | GLSL ES 3.00 sources for every renderer pass. |
| `src/app/gl.ts` | Matrix, frustum, shader and image helpers. |
| `src/app/scLoader.ts` | Background super-chunk loader: worker pool, priority queues per view (`walk`, `inspector`), ready cache, LRU, main-thread fallback when workers are unavailable. |
| `src/app/sc.worker.ts` | Worker entry: builds one `World` from the shared options and returns its plans. |
| `src/app/audio.ts` | WebAudio 120 Hz hum with four positional voices, buzz/flicker modulation and a brown-noise bed. |
| `src/app/styles.css` | Layout, panel, walk HUD, VHS overlay, Poly Haven splash. |
| `public/tex/` | Poly Haven 1K PBR sets (CC0, see `CREDITS.md`) and generated sets; `scripts/gen-textures.mjs` regenerates the generated ones. |
| `CREDITS.md` | Texture sources, authors and licences. |

## Walk renderer

`WalkMode.buildPrepared` builds one `Prepared` plan per super-chunk or pocket: the plan grid, material family and ceiling height per room, fixtures with their light tint (from `colorTemp`, kept near white) and current lit level, a bounce ambient colour per room derived from the kit family's wall, floor and ceiling colours, and baked wear grids on the 1 m cell grid (floor wear, wetness, wall scuffs/mold, ceiling stains). `buildPreparedGeometry` (with `props3d.ts`) turns it into triangle meshes per 32 m tile: floor and ceiling quads, wall faces toward solid neighbours or lower-ceiling risers, open neighbours resolved across super-chunk borders through `neighborAt`, baseboards, troffer frames and 3D props. Delta-grid overrides (unstable alcoves) are applied through `overrideAt`; when overrides or neighbouring plans change, `geoVersion` bumps and the renderer rebuilds that plan's meshes.

A frame in `WalkRenderer.render`:

1. **Shadow maps**: the two strongest nearby live lamps render 1024² depth maps (PCF 3×3 in the lighting pass); every caster is real geometry.
2. **G-buffer**: architecture and props draw into four RGBA8 targets: albedo (sRGB) + AO, oct-encoded world normal + roughness + metal, emissive, bounce tint. Architecture UVs come from world position and face axis; props use metre UVs on a neutral detail set or canvas art UVs. Troffer diffuser lenses are dynamic per-frame quads coloured by each fixture's tint and lit level. The architecture shader layers geometry-aware procedural dirt decals on a fixed seed (wall runoff streaks, leak runs, mold, scuff bands, floor grime, dried spill rings, skid marks, gum specks, ceiling water-stain rings) over the baked engine wear grid, and computes random puddles with animated drop ripples, damp patches and glazed-tile condensation films.
3. **Planar reflection**: the same G-buffer and lighting run at half resolution with a mirrored camera (`viewProj * diag(1,-1,1,1)`, mirrored lights, flipped normals); the result gets mipmaps used for roughness blur.
4. **SSAO + blur**: half-resolution view-space hemisphere AO from depth and normals, then a depth-aware 3×3 blur.
5. **Lighting**: fullscreen pass reconstructing world position from depth; Cook-Torrance GGX diffuse + specular from up to 24 lights, PCF shadows for the two key lamps, bounce ambient, half-res SSAO, planar reflection on floors (Fresnel and roughness weighted; puddle ripple normals wobble the reflection), drifting fog-bank density with exponential warm haze and lamp in-scatter halos, emissive.
6. **Post**: quarter-resolution bright pass and separable blur, ACES tone mapping with saturation, vignette and grain into an LDR texture, then FXAA to the canvas.

Materials come from `MaterialLibrary`: Poly Haven sets for carpet, concrete wall/floor, linoleum, pool tile and ceramic wall tiles; generated sets for damask floral wallpaper, pinstripe, painted cinderblock, acoustic drop ceiling, artificial turf and a neutral prop detail set. Sets are multiplied by a tint computed at load from the kit family colour divided by the set's average linear albedo, so the engine palette survives while the PBR detail is real. Wear grids lower albedo and roughness; puddles on hard floors drop roughness to near zero so they mirror the scene through the planar reflection. All shading is linear HDR until the composite pass. A "Powered by Poly Haven" splash always shows on load; sources are listed in `CREDITS.md`.

Realism items from the skill list that the walk renderer does not implement: **HDRI sky** (the world has no sky or exterior view) and **water caustics** (the engine has no water bodies; wet floors only add reflections and roughness changes).

## Map preview (aerial LOD)

The Inspector's `aerial` view is a cheap bird's-eye LOD of the same Walk world. `buildMapLod(sc, overrides, neighbor)` in `src/app/mapLod.ts` turns one prepared plan into a few merged quads: floors at `y = 0` (greedy by material family and room), solid cells (walls and columns) as wall tops at `MAP_WALL_H = 1.8`, and vertical wall faces on floor/solid boundaries (open boundaries against a peeking neighbour are skipped). Ceilings, props, trims, troffers, wear maps and error layers are not built. Each floor region computes a 128×128 RGBA light map (rgb = light / 2) from the same room ambient formula as the Walk view, fixture lit levels and colours (warm pools with radius 5.5 m), and contact darkening near walls; wall tops sample the nearest room. Vertex tint carries per-room brightness on floors and wall faces; wall tops carry a vertex flag (`aTint.a`) that the shader uses to mute and desaturate them, independent of the vertex tint value.

`MapPreview` (`src/app/mapPreview.ts`) shares the Walk renderer's canvas, WebGL2 context and `MaterialLibrary`, so the PBR textures are already on the GPU and no extra graphics memory is spent on them. It moves `walkCanvas` into the map host while the map is visible, sets a lower-resolution buffer (`0.82 × min(devicePixelRatio, 1.25)`, capped at 1600 px), and restores the Walk canvas size on return. Visible super-chunks are picked with a margin. The Inspector's aerial minimum zoom keeps about 36 super-chunks on screen, so with the margin the visible set (about 80 super-chunks at most) always fits the 96-mesh cache limit. Missing meshes are built nearest-first within a 4.5 ms per-frame budget (at most 80 builds per frame), and invalidation happens when `world.overrideVersion` changes (all meshes) or a neighbour plan arrives (it and its four neighbours). Neighbour peek applies that super-chunk's own delta overrides. `WalkRenderer.uploadMapLod` returns an opaque `MapLodHandle` and releases the CPU arrays. While the Walk view runs no builds happen and the cache drops unbuilt shells and trims to 24 built meshes. `WalkRenderer.renderMap` draws the LOD batches straight to the default framebuffer with an orthographic camera aligned to the Inspector's world-to-screen mapping plus a height shear (`MAP_SHEAR = 0.5`, so a 1.8 m wall leans 0.9 m up-right while floors stay exact), then the transparent 2D overlay canvas draws grid, labels, selection, markers and the player on top. The preview redraws only on view changes or while the queue drains.

The walker does not import private engine state. It uses `getChunk`, `getSuperChunk`, `peekSuperChunk`, `getPocket`, `cellTypeAt`, `roomIdAt`, `findTriggerWorld`, `useLink`, `updateObservation`, `stepUnstable`, `overridesInSuperChunk` and `pendingUnstableChunks`.

## Extending the data

- **Kit**: add `data/kits/<id>.json` (id, bias, colours, palette, five material families with wall/floor/ceiling colours and patterns, ceiling heights, plan block, light states, error weights, stability fraction) and register it in `src/core/data.ts` and `KitId` in `types.ts`. Partitions of the unit square for light states and plan functions must sum to 1 (tested).
- **Prop**: add to `data/props.json` `catalog` and to function or kit tables. Ordinary props must be from 1990 or earlier; `errorOnly` props (stairs, anachronisms) sit outside normal tables.
- **Error variant**: add an entry to `data/errors.json` and an implementation in `ERROR_IMPLS` (`errors.ts`). `missingErrorImplementations()` checks coverage.
- **Site**: add to `data/sites.json`. Built sites need a stamp function in `sites.ts`; the entry site is stamped by `stampThresholdSite`.
