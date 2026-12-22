# Backrooms Engine (plan v0.3)

A deterministic, endless-interior world-generation engine for an abandoned-office Backrooms space, built from scratch in TypeScript with zero runtime dependencies. It covers the full engine described in [the plan](docs/backrooms-engine-plan.md) (v0.3): area fields, super-chunk copies, room-and-door graphs, pockets and links, the error layer, stability and deltas, sound sources, and validation with retry.

A small browser prototype sits on top of the engine: a 2D **Inspector** (map overlays, error log, links, chunks, graph export) and a first-person **Walk** view (software raycaster, hum audio, pocket links, VHS filter). Neither one is a game; there is no playable content.

**Run it in your browser:** https://kasai-kitsune.github.io/Backrooms-Engine/

The site is built by GitHub Actions and deployed from `dist/` to GitHub Pages on every push to `main` (`.github/workflows/deploy.yml`, Node 22, tests must pass first). Keep **Settings → Pages → Build and deployment → Source** set to **GitHub Actions**. If it is set to "Deploy from a branch: main", GitHub serves the raw source and the page stays blank. The build uses relative asset paths, so the same `dist/` works at a domain root or under the project path.

## Quick start

Needs Node.js 20.19 or newer (required by Vite 7).

```bash
npm install
npm run dev        # http://localhost:3000  (Inspector + Walk prototype)
npm test           # 68 engine tests (Vitest)
npm run typecheck  # tsc --noEmit
npm run build      # typecheck + production bundle in dist/
```

If port 3000 is in use, run `npm run dev -- --port 3001` (or any free port).

Dev-only probes (not part of the build):

```bash
npx vite-node scripts/stats.ts      # kit / template / timing statistics
npx vite-node scripts/coverage.ts   # 143-super-chunk error and validation sweep
npx vite-node scripts/ascii.ts      # prints the entry super-chunk as ASCII
npx vite-node scripts/smoke.ts      # one-super-chunk smoke test
```

## Using the engine

Sketch of the main calls (not a full program; check the types for each return value):

```ts
import { World } from './src/core';

const world = new World({ seed: 'prototype-1', entryMode: 'per-run' });

const sc = world.getSuperChunk(2, 1);     // 128 m super-chunk: plan, dressing, links, errors, validation
const chunk = world.getChunk(9, 5);       // 32 m chunk view with deltas applied
const graph = world.getGraph([[0, 0]]);   // room-and-door graph, pockets included as room nodes
const errors = world.getErrors();         // log of every placed error
const hum = world.getSoundSources(0, 0);  // positioned 120 Hz hum per live fixture (world metres)

world.updateObservation({ x: 64.5, y: 64.5, angle: 0 }); // camera: frustum + open sightlines
world.stepUnstable();                     // one small change per unstable chunk out of sight
world.stepUnstable(2);                    // optional cap: at most 2 changes in this call

const info = world.cellAt(300, -40);      // type, room, super-chunk coordinates
const hit = world.findTriggerWorld(info.sx, info.sy, info.ly * 128 + info.lx);
if (hit) world.useLink(hit.linkId);       // saved as a delta

world.openDoor(65, 64);
const item = world.getChunk(3, 2).props[0];
if (item) {
  world.takeItem(item.id, 3, 2);
  world.moveProp(item.id, 3, 2, item.x, item.y); // x, y are chunk-local cells
}
const saved = world.serializeRuntime();   // deltas + observation memory only
```

`WorldOptions`: `seed` (text or number), `entryMode: 'canonical' | 'per-run'`, `applyErrors`, `errorRateScale` (scales the error budget only), `cacheSize`.

## What is implemented

| Plan item | Where | Notes |
| --- | --- | --- |
| Endless 1 m grid, 32 m chunks, 128 m super-chunks, 512 m site blocks, entries >= 1024 m apart | `config.json`, `sites.ts`, `world.ts` | Negative coordinates supported everywhere. |
| Clean seed modes | `sites.ts` | Canonical: 8 entries. Per-run: 1 entry at the origin. |
| Area layer: kit weights, soft borders, wall density, material drift, decay, error multiplier | `fields.ts`, `dressing.ts` | Slow FBM fields; the sample is stored on every plan. At a soft border, a share of rooms (equal to the mix) draws props from the second kit's tables. Room materials stay on the primary kit palette. |
| Kits and data files | `data/kits/*.json`, `data/props.json`, `data/errors.json`, `data/sites.json` | Five kits: common_backrooms (default, largest), office_retail, service_industrial, pool_rooms, false_outside. |
| Rooms 10-40 m, open halls larger, 15 functions, partial walls, pillar halls, unaligned doors, loops, rare dead ends | `plan/template.ts`, `plan/grid.ts` | BSP with spanning tree + loop edges; dead ends only for reasoned functions. |
| Seamless neighbours | `plan/seams.ts` | Openings are a pure function of shared world border coordinates. |
| Bad copy: template per kit, copy depth = distance in super-chunks, mutations rise with depth | `plan/scPlan.ts`, `plan/mutate.ts` | Mirror, scale drift, delete element, merge rooms, material swap; drawn without replacement, capped at 5. |
| Error layer, placed last and budgeted | `errors.ts` | 23 variants over 9 types. Minor 1/8 rooms; major 1/50 rooms and at most one per chunk. No errors under 120 m, no majors under 250 m. Every placement has a log record. |
| Pockets: stairs, stairwell doors, warps | `pockets.ts`, `pipeline.ts`, `errors.ts` | Stairwell rooms carry a stairs link to a pocket of the same kit. Warp errors add corner portals and warp pockets. Every link has an id, trigger cells, arrival cells and a return socket. |
| Validation and regeneration | `validation.ts`, `pipeline.ts` | Reachability, boundary leaks, seam checks, room reference integrity, link resolution, budget and buffer checks, sealed-room rule. Retries use a new plan sub-seed (up to 4 attempts). |
| Stability (~90% stable, ~10% unstable) | `stability.ts`, `world.ts` | Unstable chunks mutate only when fully out of sight: one small change (bulb swap, exit shift, prop shift, alcove), saved as a delta. |
| Deltas | `stability.ts`, `world.ts` | Opened doors, taken items, moved props, used links, unstable changes; runtime snapshot and restore. Restore replaces all runtime state (deltas, grid overrides, observation memory) and recreates observation chunks from the snapshot. |
| Graph export | `graph.ts` | Rooms are nodes; doors, openings, seam doorways and links are edges; pocket rooms are nodes; return sockets flagged. |
| Positioned sound sources | `dressing.ts`, `world.ts` | 120 Hz hum per live fixture (super-chunk-local metres, offset to world metres by `World.getSoundSources`); dead fixtures drop their source. Sparse cues per super-chunk. |
| Presentation hooks | `dressing.ts`, `data/kits` | Bright flat troffer lights with steady / flicker / buzz / dead states, wear marks, props, ceiling heights, material families. |

## Prototype

**Inspector**: top-down map. Drag to pan, wheel to zoom, click a cell to select its chunk. On touch screens, one finger pans and taps, and two fingers pinch to zoom. Overlays: kit, room function, material drift, copy depth + mutations, error-budget field, decay field, stable/unstable chunks, error rooms. Markers: errors (minor amber, major red), link triggers, entries, hum sources, player. The panel shows plan/copy data, validation, budget, stats, the error log, the link list with resolved sockets, chunk deltas and observation state, and a graph summary with JSON export. "Step unstable zone" runs the out-of-sight mutation step; the visible map counts as a full-circle view for observation memory.

Both views read delta grid overrides (`World.overridesInSuperChunk`), so an unstable alcove appears on the map and is walkable.

**Walk**: first-person software raycaster built only on the public engine API. WASD / arrows move; mouse look (click the view to lock the pointer) turns with X and looks up and down with Y; arrows ← → turn and PageUp / PageDown look up and down. Shift toggles sprint. `E` uses a link socket or pocket return, `V` toggles the VHS filter. On touch screens, virtual controls appear: a left stick moves, dragging the view looks around (yaw and pitch), and RUN / USE buttons toggle sprint and interact. Without pointer lock, dragging with the mouse also looks around. The walker feeds observation memory every frame and steps the unstable zone every 2.4 s. Sound (button) plays 120 Hz hum voices for the nearest live fixtures, with buzz and flicker behaviour. HUD and panel show live engine readouts (position, facing and pitch).

**Performance**: both views take super-chunk plans from background workers (`ScLoader`, `src/app/sc.worker.ts`); `World.adoptSuperChunk` puts each finished plan into the world cache. A frame never waits for a 128 m plan to be built. Missing plans draw as dark placeholders on the map and as solid dark in the walk view until they arrive. The map draws cached Uint32 tiles with integer hashes and updates observation memory only after the view settles. The walk view redraws only while something moves (a slow idle tick keeps flicker and audio alive) and uses integer hashes instead of sine hashes. Flicker is per fixture: one lamp drops out and dims only a small pool about its own footprint, so the room keeps its light and the screen never flashes as a whole. The walker caps `stepUnstable(2)` per 2.4 s step because a far map view can leave hundreds of chunks due at once.

## Layout

```
data/                 config, props, errors, sites, kits/*
src/core/             engine (no DOM dependencies)
  plan/               template, grid, seams, mutations, super-chunk plan
  world.ts            streaming, chunks, deltas, observation, links, graph
src/app/              browser prototype (inspector, walk, audio, scLoader + sc.worker, styles)
tests/                core.test.ts, errors.test.ts, world.test.ts
docs/ARCHITECTURE.md  module map, pipeline, seeds, extension guide
docs/backrooms-engine-plan.md  the v0.3 design plan
scripts/              dev probes
```

## Decisions and open points

- **Renderer is open.** The prototype uses Canvas 2D (pixel tiles and a 320-column software raycaster) to prove that the engine data is enough to draw a first-person view. A GPU renderer or a worker-side mesher is still a free choice.
- **Actors are slots, not entities.** `populate_slot` reserves a human-shaped slot (position, facing, pose, hint) from the actors sub-seed; no actor logic exists.
- **Hand-built sites.** `threshold_chamber` is built and stamped at every entry. The other six sites are registered in `data/sites.json` with `built: false`.
- **Sparse cues** are generated and exposed as data and HUD messages; only the fixture hum is synthesized as audio.
- **Error variants** follow the plan's list with a few added variants (for example `fuse_double_desk`, `bad_copy_merge`) to give every type a major form except `populate`.
