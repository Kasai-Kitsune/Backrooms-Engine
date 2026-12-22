# back rooms engine plan v0.3

Dec 19, 2026 · @Peter Espe

## Scope and constraints

A deterministic engine that generates one endless, ordinary 1989 to 1990 American commercial interior and then spends a small, controlled budget of errors on it. Gameplay, creatures and narrative are currently out of scope; the engine only exposes the data they would need.

The lore reduces to six constraints the generator enforces:

1. **Sources.** Only the 2019 creepypasta and Kane Pixels' canon. No fan-wiki levels, creatures or items.
2. **Content.** Copies of 1970s to 1990 commercial places: yellow wallpaper, damp carpet, drop ceilings, 2x4 fluorescent troffers, plus offices, stockrooms, service halls, pool rooms, and a rare indoor street piece, etc.
3. **Emptiness.** Rooms show use but never users.
4. **Anachronism.** Anything newer than 1990 appears only as a tagged time-slip error.
5. **No explanation.** No generated text, sign or prop says what the place is.
6. **One place.** No numbered levels; areas blend through soft borders.

What the engine must expose for any later game layer: the room-and-door graph (pocket links included), per-chunk observation state, a log of every error placed, and positioned sound sources.

## Spatial model

The world is one flat, endless floor on a 1 m cell grid, planned in 128 m super-chunks and streamed in 32 m chunks. Depth and impossible space come from links to pocket spaces, not from stacked floors.

| Unit | Size | Use |
| --- | --- | --- |
| Cell | 1 m x 1 m | Logic grid for walls, openings, props, walking |
| Room | 10 to 40 m across | One function on the plan; open halls may be larger |
| Chunk | 32 m x 32 m | Loaded around the player |
| Super-chunk | 128 m x 128 m (4 x 4 chunks) | Planning unit; one plan, cut into chunks |
| Site block | 512 m x 512 m (4 x 4 super-chunks) | Holds at most one hand-built or entry site |

Rules:

- **Modules snap to 1 m multiples**, mostly 2 m or 4 m long, and connect only through sockets (doors, walls, openings).
- **Pockets** are separately seeded sets of rooms reached through stairs, pit drops, stairwell doors and warp errors. A pocket may be larger inside than its doorway.
- **Every link has an ID and a return socket.** Validation resolves each link before a plan is used.
- **Site footprints are reserved first.** Overlapping super-chunks attach to the site's sockets and generate the rest. Sites sit at least 1,024 m apart, and entry points are reserved sites.
- **Scale defaults:** drop ceilings 2.4 to 2.8 m, doors about 2 m, halls 30 to 100 m long, pool halls taller. A low ceiling over a huge open room is the signature proportion; use it often.

## Area layer

Slow noise fields, computed from the world seed and coordinates alone, choose and blend the kit for every super-chunk, so both sides of a border agree without loading each other. This replaces BLANK HUM's discrete kit picks with continuous drift.

- **Kit weight field:** one low-frequency field per kit. The highest weight picks the dominant kit; near-ties produce a soft border where props and materials from both appear.
- **Wall density field (0.15 to 0.85):** moves a region from open pillar halls to dense partitioned rooms and narrow service halls.
- **Material drift field:** shifts wallpaper to beige tile to painted block to concrete to pool tile without a load seam.
- **Decay field:** sets damp, stain, dead-light rate and conduit density.
- **Error budget field:** the local error rate, rising with distance from entry points (see Error layer).

Kits: Common Backrooms (default and largest), office and retail copies, service and industrial, pool rooms, false outside (a lamp, a bench, fake grass under a low ceiling). Each kit is a data file (see Config layer).

## Floor plan and dressing

Each super-chunk gets a room-and-door graph first, then props by room function. WFC is limited to trim, seams and ceiling alignment.

1. **Room graph.** Rooms are nodes, openings are edges. Functions: office, meeting room, break room, stockroom, restroom, janitor closet, electrical room, loading bay, stairwell, corridor, lobby, store floor, checkout, pool hall, locker room.
2. **Open plans.** Prefer long runs, loops, pillar halls and wide openings over corridor, room, corridor rhythm. Segment large floors with partial walls, offset corners and column rows.
3. **Unaligned doors.** Decide door gaps independently per wall side, so doorways rarely line up and paths zigzag.
4. **Connectivity.** Keep the plan connected; dead ends need a reason (closet, blocked service door) and stay rare.
5. **Dressing by function.** A small, heavily reused set of 1970s to 1990 commercial objects. Most rooms are empty or nearly empty.
6. **Alignment.** Lights, ceiling tiles, columns and door frames sit on one grid.
7. **Wear.** Damp patches, yellowed tiles, worn carpet, stained ceiling tiles. Show use, never people.

## Error layer

Errors are added last, from a fixed list of types, under a per-area budget that rises with distance from entry points. Most rooms have none, and none is explained.

| Type | Effect | Example |
| --- | --- | --- |
| Rescale | Wrong size or proportion | 3 m door; huge hall under a low ceiling |
| Clone | Too-perfect repetition | Same stain in every room |
| Omit | Removes what a thing needs | Break room with no door; exit sign facing a wall |
| Fuse | One object embedded in another | Desk half sunk into a wall |
| Mismatch | Breaks time, pattern or material | 1973 label beside 1989 fixtures; February 29, 1990 on a calendar |
| Warp | Breaks space via pocket links | Corridor returns to the same junction; stairwell with too many flights; a pool hall behind a plain office door |
| Decay | Damp and biology | Black mold in corners; one dead light in a working row |
| Bad copy | Regions are mutated copies of earlier regions | Same office again with a door moved, a room merged, a material swapped |
| Populate | Very rare living or human-shaped error | Hook for a game layer; engine only places the slot |

**Bad copy** is the main graft. Each super-chunk derives from a clean template chosen by its kit; the copy depth is its distance in super-chunks from the nearest entry point. Mutation count per copy rises with depth, drawn from: mirror, scale drift, delete element, merge rooms, material swap. Near entry points the place is a clean, repetitive, almost boring copy.

**Starting budget (tune in playtests):**

- One small error per 8 rooms in the Common Backrooms; doubled beyond 500 m from an entry point.
- One major error per 50 rooms, never two in one chunk.
- No errors within 120 m of an entry point, no major errors within 250 m.
- An error must read as normal from the doorway and show on a second look.

## Determinism, deltas and stability

Every chunk regenerates identically from the seed; only player-visible changes are stored, and only unobserved chunks may change.

- **Seeds.** Super-chunk seed = hash(world seed, super-chunk coordinates). Derive separate sub-seeds for plan, props, errors and actors, so tuning error rates never changes layout.
- **Seams.** The 16 chunks of a super-chunk share one plan. Doorway state on a border comes from the shared border coordinates; generate a one-cell margin and cut it. A plan never depends on another loaded super-chunk.
- **Deltas only.** Store per-chunk records of opened doors, taken items, moved props, used pocket links and unstable-zone changes. Rebuild everything else on each visit.
- **Stability.** About 90% of chunks are stable. About 10% are unstable zones that may change one small thing at a time.
- **Line-of-sight gate.** A chunk tracks whether any part of it is inside the camera frustum or an open sightline. Unstable zones mutate only while fully out of sight, and each mutation is saved as a delta, for example an exit shifted one bay, two extra corridor segments on return, a dead bulb swapped with a flickering one.
- **Silent corner portals.** Pocket links placed behind blind 90 degree turns allow loops such as four right turns that take five corridors to close, with no visible pop.
- **Validation.** Before use, check reachability, overlaps, leaks, links to nowhere (allowed only as tagged errors) and budget limits. On failure, regenerate the super-chunk with a new plan sub-seed.
- **Creature graph.** Build the room-and-door graph from the final plan, with pocket links as edges.

## Presentation

Rooms stay bright and flat; the wrongness comes from the plan, not from darkness or fog.

- **Light.** Fixtures sit on the ceiling grid. Each gets a slight color temperature offset (warm yellow to pale green-white) and its own flicker and buzz state: steady, flicker, buzz or dead. Dead fixtures cluster mildly. Keep long sightlines clear; no distance fog.
- **Hum.** A constant ballast hum around 120 Hz, spatialized per fixture. Volume, stereo width and reverb follow room openness and ceiling height. A dead fixture drops the sound locally.
- **Surfaces.** Carpet is acoustically dead with muffled, low-passed footsteps. Service areas and pool halls echo more.
- **Sparse cues.** Rare ventilation groans, pipe ticks and distant thuds, spaced far enough apart that silence stays heavy. No music.
- **VHS post (optional, toggleable).** Interlacing, chroma bleed, head-switching noise, tape warble, autofocus and exposure hunting, a timestamp. It is a camera style, kept out of the generator so it never affects geometry.

## Config layer

Kits, error weights and budgets are data files; adding or tuning an area means editing data. Illustrative kit file:

```json
{
  "id": "common_backrooms",
  "palette": { "wall": "yellow_floral_wallpaper", "floor": "damp_brown_carpet", "ceiling": "drop_tile_troffer_2x4" },
  "plan": { "room_min": 10, "room_max": 40, "wall_density": [0.15, 0.85], "loop_chance": 0.35 },
  "light": { "states": { "steady": 0.7, "flicker": 0.12, "buzz": 0.08, "dead": 0.1 } },
  "errors": {
    "rate_per_room": 0.125,
    "far_multiplier": 2.0,
    "weights": { "rescale": 3, "clone": 3, "mismatch": 3, "warp": 3, "decay": 3, "bad_copy": 3, "omit": 1, "fuse": 1, "populate": 0.2 }
  },
  "stability": { "stable_fraction": 0.9 }
}
```

## Build order

Each step has a gate; do not start the next until it passes.

1. **Walk prototype.** One kit, endless chunks, seeded plans, flat fluorescent lights, hum, carpet footsteps, no errors. *Gate:* ten empty minutes already feel uneasy.
2. **Plan quality.** Room functions, open plans, unaligned doors, normal props, validation and regeneration. *Gate:* players get lost because rooms look alike, not because the layout is unfair.
3. **Errors and deltas.** Typed errors, budgets, entry buffers, per-chunk deltas. *Gate:* errors are noticed on a second look, never from the doorway.
4. **Noise-field blending.** Add the other kits with soft borders. *Gate:* areas differ but the world still feels like one place.
5. **Bad copy and depth.** Template copying with mutation rising by distance. *Gate:* distance from an entry point is felt without any marker.
6. **Stability gate and portals.** Line-of-sight mutation tracking and corner portals. *Gate:* a player cannot catch a change happening, and still doubts a remembered route.
7. **Presentation pass.** Per-fixture light and audio, optional VHS post. *Gate:* the look holds up with all errors turned off.
8. **Restraint pass.** Remove props and lower error rates until the space reads as plausibly endless.

## Open decisions

- **Seed model:** one canonical seed with eight reserved entry sites, or a new world seed per run. The generator supports both.
- **Ratios:** error, stability and unstable-zone rates are starting values and need playtests.
- **Bad copy templates:** how many clean templates per kit before copies feel samey, and whether copies chain (copy of a copy) or always derive from the template.
- **Hand-built sites:** which of the seven (Threshold chamber, pit room, looping block, wall-drawing room, street-lamp corner, furniture-store copy, pool room) to build first.
- **Renderer:** the layout logic is a 2D grid, so it feeds a raycaster or a full 3D engine equally; pick one before the presentation pass.
- **Multiplayer:** out of scope; seeds and deltas would support it later.
