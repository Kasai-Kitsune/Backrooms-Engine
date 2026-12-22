import { describe, expect, it } from 'vitest';
import {
  CELL_FLOOR,
  CellInfo,
  ChunkView,
  DeltaStore,
  World,
  buildWorldGraph,
  countFloor,
  floorDiv,
  mod,
  validatePocket,
  validatePocketGrid,
  type SuperChunk,
} from '../src/core/index';

function signature(sc: SuperChunk): string {
  return JSON.stringify({
    kit: sc.kit,
    copy: sc.copy,
    site: sc.site,
    seams: sc.seams,
    cells: Array.from(sc.cellType).join(''),
    rooms: sc.rooms.map((r) => [r.id, r.fn, r.x0, r.y0, r.x1, r.y1, r.ceiling, r.materialOverride ?? null, r.ceilingOverride ?? null]),
    overrides: sc.passageOverrides,
    errors: sc.errors.map((e) => [e.id, e.variant, e.severity, e.gx, e.gy, e.params]),
    props: sc.dressing.props.map((p) => [p.id, p.defId, p.roomId, p.x, p.y, p.w, p.h, p.place, p.wall ?? null, p.tag, p.errorId ?? null]),
    fixtures: sc.dressing.fixtures.map((f) => [f.id, f.x, f.y, f.state, f.colorTemp]),
    wears: sc.dressing.wears.map((w) => [w.kind, w.cell, w.intensity, w.tag]),
    links: sc.links.map((l) => l.id),
    actorSlots: sc.actorSlots,
    stable: sc.stableChunks,
    stats: sc.stats,
  });
}

describe('world determinism', () => {
  it('regenerates every super-chunk identically from the seed', () => {
    const a = new World({ seed: 'determinism-1', entryMode: 'per-run' });
    const b = new World({ seed: 'determinism-1', entryMode: 'per-run' });
    for (const [sx, sy] of [
      [0, 0],
      [1, 0],
      [-1, 0],
      [2, 2],
      [3, -1],
      [-2, -3],
    ] as Array<[number, number]>) {
      expect(signature(a.getSuperChunk(sx, sy)), `SC ${sx},${sy}`).toBe(signature(b.getSuperChunk(sx, sy)));
    }
  });

  it('changes when the seed or entry mode changes', () => {
    const a = new World({ seed: 'determinism-1', entryMode: 'per-run' });
    const c = new World({ seed: 'determinism-2', entryMode: 'per-run' });
    const d = new World({ seed: 'determinism-1', entryMode: 'canonical' });
    expect(d.entries).toHaveLength(8);
    expect(a.entries).toHaveLength(1);
    const sa = signature(a.getSuperChunk(2, 2));
    const sc = signature(c.getSuperChunk(2, 2));
    expect(sa).not.toBe(sc);
    // A canonical world at (0,0) holds the same entry chamber as per-run, but neighbours differ
    // because the error budget and copy depth use the nearest of eight entries.
    expect(d.entries[0].sx).toBe(0);
    expect(d.entries[0].x).toBe(64);
    // Numeric and text seeds resolve deterministically.
    expect(signature(new World({ seed: 42, entryMode: 'per-run' }).getSuperChunk(1, 1))).toBe(
      signature(new World({ seed: 42, entryMode: 'per-run' }).getSuperChunk(1, 1)),
    );
  });

  it('serves identical results when a super-chunk is regenerated after cache eviction', () => {
    const w = new World({ seed: 'evict-1', entryMode: 'per-run', cacheSize: 2 });
    const first = signature(w.getSuperChunk(2, 1));
    w.getSuperChunk(3, 1);
    w.getSuperChunk(4, 1);
    w.getSuperChunk(5, 1); // evicts (2,1)
    const again = signature(w.getSuperChunk(2, 1));
    expect(again).toBe(first);
  });
});

describe('chunks and cells', () => {
  const world = new World({ seed: 'chunk-1', entryMode: 'per-run', applyErrors: false });

  it('cuts each super-chunk into 16 chunks that match the plan exactly', () => {
    const sc = world.getSuperChunk(1, 0);
    for (let ly = 0; ly < 4; ly++) {
      for (let lx = 0; lx < 4; lx++) {
        const view = world.getChunk(1 * 4 + lx, 0 * 4 + ly);
        expect(view.cx).toBe(4 + lx);
        expect(view.cy).toBe(ly);
        expect(view.sx).toBe(1);
        expect(view.sy).toBe(0);
        expect(view.lx).toBe(lx);
        expect(view.ly).toBe(ly);
        for (let y = 0; y < 32; y++) {
          for (let x = 0; x < 32; x++) {
            const src = (ly * 32 + y) * 128 + (lx * 32 + x);
            expect(view.cellType[y * 32 + x]).toBe(sc.cellType[src]);
            expect(view.roomId[y * 32 + x]).toBe(sc.roomId[src]);
          }
        }
        expect(view.stable).toBe(sc.stableChunks[ly * 4 + lx]);
      }
    }
  });

  it('handles negative coordinates with floor division', () => {
    const sc = world.getSuperChunk(-1, -1);
    for (const [cx, cy] of [
      [-4, -4],
      [-1, -1],
      [-1, -4],
      [-4, -1],
    ] as Array<[number, number]>) {
      expect(floorDiv(cx, 4)).toBe(-1);
      const view = world.getChunk(cx, cy);
      expect(view.sx).toBe(-1);
      expect(view.sy).toBe(-1);
      const lx = mod(cx, 4);
      const ly = mod(cy, 4);
      expect(view.lx).toBe(lx);
      expect(view.ly).toBe(ly);
      const px = mod(cx, 4);
      const py = mod(cy, 4);
      for (let y = 0; y < 32; y++) {
        for (let x = 0; x < 32; x++) {
          const src = (py * 32 + y) * 128 + (px * 32 + x);
          expect(view.cellType[y * 32 + x]).toBe(sc.cellType[src]);
          expect(view.roomId[y * 32 + x]).toBe(sc.roomId[src]);
        }
      }
    }
    // World cell (-1, 7) lives in super-chunk (-1, 0), local (127, 7).
    const info = world.cellAt(-1, 7);
    expect(info.sx).toBe(-1);
    expect(info.sy).toBe(0);
    expect(info.lx).toBe(127);
    expect(info.ly).toBe(7);
    expect(info.solid).toBe(info.type !== CELL_FLOOR);
  });

  it('cellAt, cellTypeAt and roomIdAt agree with the chunk view', () => {
    const view = world.getChunk(5, 2);
    for (let i = 0; i < 60; i++) {
      const lx = (i * 7) % 32;
      const ly = (i * 11) % 32;
      const gx = 5 * 32 + lx;
      const gy = 2 * 32 + ly;
      const info: CellInfo = world.cellAt(gx, gy);
      expect(info.sx).toBe(1);
      expect(info.sy).toBe(0);
      expect(info.type).toBe(view.cellType[ly * 32 + lx]);
      expect(info.roomId).toBe(view.roomId[ly * 32 + lx]);
      expect(world.cellTypeAt(gx, gy)).toBe(info.type);
      expect(world.roomIdAt(gx, gy)).toBe(info.roomId);
    }
  });

  it('keeps spawn and chamber floor walkable and connected to neighbours', () => {
    const spawn = world.getSpawn();
    expect(world.cellTypeAt(Math.floor(spawn.x), Math.floor(spawn.y))).toBe(CELL_FLOOR);
    const sc = world.getSuperChunk(0, 0);
    expect(sc.passages.length).toBeGreaterThan(5);
    expect(sc.rooms.every((r) => r.area >= 9)).toBe(true);
  });
});

describe('sound sources', () => {
  it('exposes one positioned hum source per live fixture and none for dead fixtures', () => {
    const world = new World({ seed: 'sound-1', entryMode: 'per-run', applyErrors: false });
    for (const [sx, sy] of [
      [0, 0],
      [1, 0],
      [2, 1],
    ] as Array<[number, number]>) {
      const sc = world.getSuperChunk(sx, sy);
      const sources = world.getSoundSources(sx, sy);
      const live = sc.dressing.fixtures.filter((f) => f.state !== 'dead');
      expect(sources).toHaveLength(live.length);
      expect(sc.dressing.soundSources).toHaveLength(live.length);
      for (const s of sources) {
        expect(s.kind).toBe('hum');
        expect(s.freq).toBe(120);
        expect(s.sx).toBe(sx);
        expect(s.sy).toBe(sy);
        expect(s.x).toBeGreaterThanOrEqual(sx * 128);
        expect(s.x).toBeLessThan(sx * 128 + 128);
        expect(s.y).toBeGreaterThanOrEqual(sy * 128);
        expect(s.y).toBeLessThan(sy * 128 + 128);
        expect(s.z).toBeGreaterThanOrEqual(1.8);
        const fixture = sc.dressing.fixtures.find((f) => f.id === s.fixtureId)!;
        expect(fixture.state).not.toBe('dead');
        expect(s.gain).toBe(fixture.state === 'buzz' ? 1.15 : 1);
      }
      // Fixtures sit on one global 4 m ceiling grid (x = 2 mod 4, y = 0 mod 4 in world cells).
      for (const f of sc.dressing.fixtures) {
        expect(mod(f.x, 4)).toBe(2);
        expect(mod(f.y, 4)).toBe(0);
        expect(f.y + 1).toBeLessThan(128);
      }
      // Dead fixtures cluster mildly: the dead rate stays in a plausible band.
      const deadRate = sc.stats.deadFixtures / Math.max(1, sc.stats.fixtures);
      expect(deadRate).toBeGreaterThan(0.01);
      expect(deadRate).toBeLessThan(0.3);
      // Sparse cues are rare: at most one per super-chunk.
      expect(sc.dressing.cues.length).toBeLessThanOrEqual(1);
    }
  });

  it('dead fixtures drop their local hum source', () => {
    const world = new World({ seed: 'sound-2', entryMode: 'per-run', applyErrors: false });
    let found = false;
    for (let sy = 1; sy <= 4 && !found; sy++) {
      for (let sx = 1; sx <= 4 && !found; sx++) {
        const sc = world.getSuperChunk(sx, sy);
        const dead = sc.dressing.fixtures.filter((f) => f.state === 'dead');
        if (!dead.length) continue;
        found = true;
        const sources = world.getSoundSources(sx, sy);
        for (const d of dead) expect(sources.some((s) => s.fixtureId === d.id)).toBe(false);
      }
    }
    expect(found).toBe(true);
  });
});

describe('pockets and links', () => {
  const world = new World({ seed: 'link-1', entryMode: 'per-run' });
  const scs: SuperChunk[] = [];
  for (let sy = -4; sy <= 4; sy++) for (let sx = -4; sx <= 4; sx++) scs.push(world.getSuperChunk(sx, sy));

  it('generates pockets that validate and are larger than their doorway', () => {
    let pockets = 0;
    for (const sc of scs) {
      for (const link of sc.links) {
        const pocketEnd = link.a.space === 'pocket' ? link.a : link.b.space === 'pocket' ? link.b : null;
        if (!pocketEnd) continue;
        const pocket = world.getPocket(pocketEnd.pocketId!);
        expect(pocket, pocketEnd.pocketId).not.toBeNull();
        expect(validatePocket(pocket!)).toEqual([]);
        expect(validatePocketGrid(pocket!)).toEqual([]);
        pockets++;
      }
    }
    expect(pockets).toBeGreaterThan(5);
  });

  it('resolves every link with a matching return socket', () => {
    let stairs = 0;
    let portals = 0;
    let warps = 0;
    for (const sc of scs) {
      for (const link of sc.links) {
        const res = world.resolveLink(link.id);
        expect(res.ok, `${link.id}: ${res.issues.join(',')}`).toBe(true);
        expect(link.a.trigger.length).toBeGreaterThan(0);
        expect(link.a.arrive.length).toBeGreaterThan(0);
        expect(link.b.trigger.length).toBeGreaterThan(0);
        expect(link.b.arrive.length).toBeGreaterThan(0);
        // Every link has an id and a return socket.
        expect(link.id.length).toBeGreaterThan(4);
        if (link.kind === 'stairs') {
          stairs++;
          const err = sc.errors.find((e) => e.params.linkId === link.id);
          if (err) {
            // A warp error may turn a stairwell into one with too many flights.
            expect(err.variant).toBe('warp_extra_flights');
            expect(link.flights!).toBeGreaterThanOrEqual(5);
            expect(link.flights!).toBeLessThanOrEqual(9);
          } else {
            expect(link.flights === 1 || link.flights === 2).toBe(true);
          }
          const pocket = world.getPocket(link.b.pocketId!)!;
          expect(pocket.returnCells).toEqual(link.b.trigger);
        }
        if (link.kind === 'corner_portal') {
          portals++;
          expect(link.taggedError).toBeDefined();
          expect(link.a.space).toBe('world');
          expect(link.b.space).toBe('world');
        }
        if (link.kind === 'warp_pocket') {
          warps++;
          expect(link.taggedError).toBeDefined();
          const pocket = world.getPocket(link.b.pocketId!)!;
          expect(pocket.size).toBe(96);
          expect(link.b.trigger).toEqual(pocket.returnCells);
        }
      }
    }
    expect(stairs).toBeGreaterThan(3);
    expect(portals).toBeGreaterThan(3);
    expect(warps).toBeGreaterThan(0);
  });

  it('routes a body from a trigger cell to the other socket and back', () => {
    // Stairs link: world triggers -> pocket return socket -> world again.
    const stairsLink = scs.flatMap((sc) => sc.links).find((l) => l.kind === 'stairs')!;
    expect(stairsLink).toBeDefined();
    const worldEnd = stairsLink.a;
    const pocket = world.getPocket(stairsLink.b.pocketId!)!;
    const trig = worldEnd.trigger[0];
    const res = world.findTriggerWorld(worldEnd.sx!, worldEnd.sy!, trig);
    expect(res).not.toBeNull();
    expect(res!.linkId).toBe(stairsLink.id);
    expect(res!.destSpace).toEqual({ kind: 'pocket', pocketId: pocket.id });
    expect(res!.destCell).toBe(pocket.arriveCell);
    const back = world.findTriggerPocket(pocket.id, pocket.returnCells[0]);
    expect(back).not.toBeNull();
    expect(back!.linkId).toBe(stairsLink.id);
    expect(back!.destSpace).toEqual({ kind: 'world' });
    expect(back!.destWorld).toEqual({ sx: worldEnd.sx, sy: worldEnd.sy, cell: worldEnd.arrive[0] });
    // Arrival cells never sit on their own trigger.
    expect(worldEnd.trigger.includes(worldEnd.arrive[0])).toBe(false);
    expect(pocket.returnCells.includes(pocket.arriveCell)).toBe(false);
    // Using the link is saved as a delta.
    world.useLink(stairsLink.id);
    const anyDelta = world.deltas.entries().some(([, d]) => d.usedLinks.includes(stairsLink.id));
    expect(anyDelta).toBe(true);
  });

  it('corner portals loop between two open cells and can be one-way only when stated', () => {
    const portal = scs.flatMap((sc) => sc.links).find((l) => l.kind === 'corner_portal')!;
    expect(portal).toBeDefined();
    const a = portal.a;
    const b = portal.b;
    const fwd = world.findTriggerWorld(a.sx!, a.sy!, a.trigger[0])!;
    expect(fwd.linkId).toBe(portal.id);
    expect(fwd.destSpace).toEqual({ kind: 'world' });
    expect(fwd.destWorld!.cell).toBe(b.arrive[0]);
    const back = world.findTriggerWorld(b.sx!, b.sy!, b.trigger[0])!;
    expect(back.linkId).toBe(portal.id);
    expect(back.destWorld!.cell).toBe(a.arrive[0]);
    // Not one-way by default.
    expect(portal.oneWay).toBeFalsy();
    // Arrival cells are distinct from every trigger cell of the link.
    const triggers = new Set([...a.trigger, ...b.trigger]);
    expect(triggers.has(a.arrive[0])).toBe(false);
    expect(triggers.has(b.arrive[0])).toBe(false);
  });
});

describe('room-and-door graph', () => {
  it('exports rooms as nodes and doors, openings, seams and links as edges', () => {
    const world = new World({ seed: 'graph-1', entryMode: 'per-run', applyErrors: false });
    // Find a super-chunk pair where the west one carries at least one link.
    let core: [number, number] | null = null;
    outer: for (let sy = -4; sy <= 4; sy++) {
      for (let sx = -4; sx <= 4; sx++) {
        const sc = world.getSuperChunk(sx, sy);
        if (sc.links.length > 0) {
          core = [sx, sy];
          break outer;
        }
      }
    }
    expect(core).not.toBeNull();
    const [csx, csy] = core!;
    const g = world.getGraph([core!, [csx + 1, csy]]);
    const nodeIds = new Set(g.nodes.map((n) => n.id));
    for (const e of g.edges) {
      expect(nodeIds.has(e.a), `edge ${e.id} a`).toBe(true);
      expect(nodeIds.has(e.b), `edge ${e.id} b`).toBe(true);
      expect(g.adjacency[e.a]).toContain(e.b);
      expect(g.adjacency[e.b]).toContain(e.a);
    }
    const kinds = new Set(g.edges.map((e) => e.kind));
    expect(kinds.has('door') || kinds.has('opening')).toBe(true);
    expect(kinds.has('seam')).toBe(true);
    // Every room of the core and neighbour super-chunks is a node.
    let roomNodes = 0;
    for (const [sx, sy] of [
      [csx, csy],
      [csx + 1, csy],
      [csx + 2, csy],
      [csx, csy + 1],
      [csx + 1, csy + 1],
    ] as Array<[number, number]>) {
      const sc = world.getSuperChunk(sx, sy);
      for (const r of sc.rooms) {
        expect(nodeIds.has(`sc:${sx},${sy}:r${r.id}`)).toBe(true);
        roomNodes++;
      }
    }
    const worldNodes = g.nodes.filter((n) => n.kind === 'room');
    expect(worldNodes).toHaveLength(roomNodes);
    // Links of the west core super-chunk appear as edges to pocket room nodes.
    const linkEdges = g.edges.filter((e) => e.linkId);
    expect(linkEdges.length).toBeGreaterThan(0);
    for (const e of linkEdges) {
      const target = g.nodes.find((n) => n.id === e.b)!;
      expect(target.kind).toBe('pocket_room');
      expect(e.returnSocket).toBe(true);
    }
  });

  it('can omit pockets and neighbour super-chunks', () => {
    const world = new World({ seed: 'graph-1', entryMode: 'per-run', applyErrors: false });
    const g = buildWorldGraph(world, [[0, 0]], { includeNeighbors: false, includePockets: false });
    expect(g.nodes.every((n) => n.kind === 'room' && n.sc![0] === 0 && n.sc![1] === 0)).toBe(true);
    expect(g.edges.every((e) => !e.linkId)).toBe(true);
    expect(g.edges.some((e) => e.kind === 'seam')).toBe(false);
    // Internal room graph of the entry super-chunk is connected.
    const start = g.nodes[0].id;
    const seen = new Set<string>([start]);
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const nb of g.adjacency[cur] ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          stack.push(nb);
        }
      }
    }
    expect(seen.size).toBe(g.nodes.length);
  });
});

describe('deltas', () => {
  it('stores only player-visible changes and applies them when chunks are rebuilt', () => {
    const w = new World({ seed: 'delta-1', entryMode: 'per-run', applyErrors: false });
    const sc = w.getSuperChunk(0, 0);
    // Pick a chunk with a prop to take.
    let target: { cx: number; cy: number; propId: string } | null = null;
    for (let cy = 0; cy < 4 && !target; cy++) {
      for (let cx = 0; cx < 4 && !target; cx++) {
        const view = w.getChunk(cx, cy);
        const prop = view.props.find((p) => p.place === 'floor' && p.tag === 'normal' && p.defId !== 'stairs');
        if (prop) target = { cx, cy, propId: prop.id };
      }
    }
    expect(target).not.toBeNull();
    const { cx, cy, propId } = target!;
    expect(w.getChunk(cx, cy).props.some((p) => p.id === propId)).toBe(true);

    w.openDoor(65, 64);
    w.takeItem(propId, cx, cy);
    w.moveProp('some-prop', cx, cy, 60, 60);

    const key = `${cx},${cy}`;
    const d = w.deltas.get(key)!;
    expect(d.takenItems).toContain(propId);
    expect(d.movedProps).toEqual([{ propId: 'some-prop', x: 60, y: 60 }]);
    const doorKey = `2,2`;
    expect(w.deltas.get(doorKey)!.openedDoors.length).toBe(1);

    // Rebuild: the taken item is gone.
    const view = w.getChunk(cx, cy);
    expect(view.props.some((p) => p.id === propId)).toBe(false);
    expect(view.unstableMutationCount).toBe(0);
    expect(view.delta?.takenItems).toContain(propId);

    // Only deltas are stored: serialization round-trip.
    const json = w.deltas.serialize();
    const restored = DeltaStore.deserialize(json);
    expect(restored.get(key)!.takenItems).toEqual(d.takenItems);
    expect(restored.get(key)!.movedProps).toEqual(d.movedProps);
    expect(restored.get(doorKey)!.openedDoors).toEqual(w.deltas.get(doorKey)!.openedDoors);
    // The plan itself is untouched by gameplay deltas.
    expect(sc.dressing.props.some((p) => p.id === propId)).toBe(true);
  });

  it('restores runtime state on a fresh world with the same seed', () => {
    const w1 = new World({ seed: 'restore-1', entryMode: 'per-run', applyErrors: false });
    w1.openDoor(65, 64);
    const prop = w1.getChunk(2, 2).props[0];
    expect(prop).toBeDefined();
    w1.takeItem(prop.id, 2, 2);
    const snap = w1.serializeRuntime();

    const w2 = new World({ seed: 'restore-1', entryMode: 'per-run', applyErrors: false });
    w2.restoreRuntime(snap);
    expect(w2.deltas.get('2,2')!.openedDoors).toEqual(w1.deltas.get('2,2')!.openedDoors);
    expect(w2.getChunk(2, 2).props.some((p) => p.id === prop.id)).toBe(false);
  });

  it('restores observation memory and pending unstable chunks on a fresh world', () => {
    const w1 = new World({ seed: 'obs-restore-1', entryMode: 'per-run', applyErrors: false });
    let target: { cx: number; cy: number } | null = null;
    for (let cy = -5; cy <= 5 && !target; cy++) {
      for (let cx = -5; cx <= 5 && !target; cx++) {
        if (!w1.chunkStable(cx, cy)) target = { cx, cy };
      }
    }
    expect(target).not.toBeNull();
    const t = target!;
    // Look around the target, then leave it out of sight for a few ticks.
    w1.updateObservation({ x: t.cx * 32 + 16.5, y: t.cy * 32 + 16.5, angle: 0, fov: Math.PI * 2, range: 32 });
    for (let i = 0; i < 3; i++) w1.updateObservation({ x: 5000, y: 5000, angle: 0, fov: 1.2, range: 32 });
    const snap = w1.serializeRuntime();
    const dueBefore = w1.pendingUnstableChunks().map((c) => `${c.cx},${c.cy}`);
    expect(dueBefore).toContain(`${t.cx},${t.cy}`);

    const w2 = new World({ seed: 'obs-restore-1', entryMode: 'per-run', applyErrors: false });
    expect(w2.pendingUnstableChunks()).toHaveLength(0);
    w2.restoreRuntime(snap);
    expect(w2.pendingUnstableChunks().map((c) => `${c.cx},${c.cy}`)).toEqual(dueBefore);
    const obs = w2.getObservation(t.cx, t.cy)!;
    expect(obs.seen).toBe(true);
    expect(obs.hiddenTicks).toBeGreaterThanOrEqual(2);

    // Both worlds apply the same change to the restored chunk.
    const hit1 = w1.stepUnstable().filter((r) => r.cx === t.cx && r.cy === t.cy);
    const hit2 = w2.stepUnstable().filter((r) => r.cx === t.cx && r.cy === t.cy);
    expect(hit1).toHaveLength(1);
    expect(hit2).toHaveLength(1);
    expect(hit2[0].change).toEqual(hit1[0].change);
    expect(w2.getChunk(t.cx, t.cy).unstableMutationCount).toBe(w1.getChunk(t.cx, t.cy).unstableMutationCount);

    // Restoring an empty snapshot replaces runtime state instead of merging into it.
    w1.takeItem('x', 2, 2);
    const empty = JSON.stringify({ version: 1, seed: w1.seedLabel, deltas: { version: 1, chunks: {} }, observation: { chunks: {} } });
    w2.restoreRuntime(empty);
    expect(w2.pendingUnstableChunks()).toHaveLength(0);
    expect(w2.deltas.entries()).toHaveLength(0);
    expect(w2.getChunk(t.cx, t.cy).unstableMutationCount).toBe(0);
  });
});

describe('stability gate and observation', () => {
  it('tracks frustum and open sightlines per chunk', () => {
    const w = new World({ seed: 'obs-frustum', entryMode: 'per-run', applyErrors: false });
    // Camera at (100.5, 64.5) in chunk (3, 2), facing east (angle 0), 70 degree cone, range 64 m.
    w.updateObservation({ x: 100.5, y: 64.5, angle: 0, fov: (70 * Math.PI) / 180, range: 64 });
    const here = w.getObservation(3, 2)!;
    expect(here.visible).toBe(true);
    expect(here.seen).toBe(true);
    expect(here.inFrustum).toBe(true);
    // Chunk directly behind the camera is not in the frustum and has no sightline.
    const behind = w.getObservation(2, 2)!;
    expect(behind).toBeDefined();
    expect(behind.inFrustum).toBe(false);
    expect(behind.sightline).toBe(false);
    expect(behind.visible).toBe(false);
    expect(behind.seen).toBe(false);
    // Chunk ahead inside the cone is seen even before any ray reaches its far edge.
    const ahead = w.getObservation(4, 2)!;
    expect(ahead).toBeDefined();
    expect(ahead.visible).toBe(true);
    expect(ahead.seen).toBe(true);
    // A chunk far outside the range is not tracked.
    expect(w.getObservation(8, 2)).toBeUndefined();
  });

  it('mutates unstable chunks only while fully out of sight, one change at a time, saved as deltas', () => {
    const w = new World({ seed: 'obs-gate-1', entryMode: 'per-run', applyErrors: false });
    // Find an unstable chunk near the origin and confirm the stability fraction holds locally.
    let target: { cx: number; cy: number } | null = null;
    let stableCount = 0;
    let total = 0;
    for (let cy = -6; cy <= 6; cy++) {
      for (let cx = -6; cx <= 6; cx++) {
        total++;
        const stable = w.chunkStable(cx, cy);
        if (stable) stableCount++;
        if (!stable && !target && Math.abs(cx) <= 4 && Math.abs(cy) <= 4) target = { cx, cy };
      }
    }
    expect(target).not.toBeNull();
    expect(stableCount / total).toBeGreaterThan(0.8);
    expect(stableCount / total).toBeLessThan(0.97);
    const { cx, cy } = target!;
    const sc = w.getSuperChunk(floorDiv(cx, 4), floorDiv(cy, 4));
    expect(sc.stableChunks[mod(cy, 4) * 4 + mod(cx, 4)]).toBe(false);

    // 1. Look at the chunk: it becomes seen and cannot mutate while visible.
    const vx = cx * 32 + 16.5;
    const vy = cy * 32 + 16.5;
    w.updateObservation({ x: vx, y: vy, angle: 0, fov: 1.2, range: 32 });
    const obs = w.getObservation(cx, cy)!;
    expect(obs.seen).toBe(true);
    expect(obs.visible).toBe(true);
    const before = w.getChunk(cx, cy).unstableMutationCount;
    const visibleStep = w.stepUnstable();
    expect(visibleStep.some((r) => r.cx === cx && r.cy === cy)).toBe(false);
    expect(w.getChunk(cx, cy).unstableMutationCount).toBe(before);

    // 2. Walk far away (no frustum, no sightline) and let a few ticks pass.
    const farX = vx + 500;
    const farY = vy + 500;
    for (let i = 0; i < 3; i++) w.updateObservation({ x: farX, y: farY, angle: 0, fov: 1.2, range: 40 });
    const hidden = w.getObservation(cx, cy)!;
    expect(hidden.visible).toBe(false);
    expect(hidden.hiddenTicks).toBeGreaterThanOrEqual(2);

    // 3. Step the unstable zone: exactly one small thing changes in this chunk.
    const step1 = w.stepUnstable();
    const mine = step1.filter((r) => r.cx === cx && r.cy === cy);
    expect(mine).toHaveLength(1);
    const change = mine[0].change;
    expect(['bulb_swap', 'exit_shift', 'prop_shift', 'alcove']).toContain(change.kind);
    // Every mutated chunk is an unstable chunk.
    for (const r of step1) expect(w.chunkStable(r.cx, r.cy)).toBe(false);

    const view = w.getChunk(cx, cy);
    expect(view.unstableMutationCount).toBe(before + 1);
    expect(view.delta!.changes[view.delta!.changes.length - 1]).toEqual(change);
    // The chunk view reflects the change.
    if (change.kind === 'bulb_swap') {
      expect(view.fixtures.find((f) => f.id === change.fixtureId)!.state).toBe(change.to);
    } else if (change.kind === 'exit_shift' || change.kind === 'prop_shift') {
      const p = view.props.find((x) => x.id === change.propId)!;
      expect(p.x).toBe(change.x);
      expect(p.y).toBe(change.y);
    } else if (change.kind === 'alcove') {
      for (const { cell, roomId } of change.cells) {
        const gx = sc.sx * 128 + (cell % 128);
        const gy = sc.sy * 128 + ((cell / 128) | 0);
        expect(w.cellTypeAt(gx, gy)).toBe(CELL_FLOOR);
        expect(w.roomIdAt(gx, gy)).toBe(roomId);
        const lx = cell % 128 - mod(cx, 4) * 32;
        const ly = ((cell / 128) | 0) - mod(cy, 4) * 32;
        expect(view.cellType[ly * 32 + lx]).toBe(CELL_FLOOR);
      }
    }

    // 4. One change at a time: an immediate second step does not touch the chunk again.
    const step2 = w.stepUnstable();
    expect(step2.some((r) => r.cx === cx && r.cy === cy)).toBe(false);
    expect(w.getChunk(cx, cy).unstableMutationCount).toBe(before + 1);

    // 5. Wait hidden again: the next change is appended, deterministic per mutation index.
    for (let i = 0; i < 4; i++) w.updateObservation({ x: farX, y: farY, angle: 0, fov: 1.2, range: 40 });
    const step3 = w.stepUnstable();
    const again = step3.find((r) => r.cx === cx && r.cy === cy);
    expect(again).toBeDefined();
    expect(w.getChunk(cx, cy).unstableMutationCount).toBe(before + 2);

    // 6. Deltas survive a runtime snapshot.
    const snap = w.serializeRuntime();
    const w2 = new World({ seed: 'obs-gate-1', entryMode: 'per-run', applyErrors: false });
    w2.restoreRuntime(snap);
    const restored = w2.getChunk(cx, cy);
    expect(restored.unstableMutationCount).toBe(before + 2);
    expect(w2.getChunk(cx, cy).unstableMutationCount).toBe(restored.unstableMutationCount);
  });

  it('never mutates stable chunks even when they are hidden', () => {
    const w = new World({ seed: 'obs-stable-1', entryMode: 'per-run', applyErrors: false });
    // Visit every chunk around the origin so they are all seen, then hide everything far away.
    for (let cy = -1; cy <= 1; cy++) {
      for (let cx = -1; cx <= 1; cx++) {
        w.updateObservation({ x: cx * 32 + 16, y: cy * 32 + 16, angle: 0, fov: 6.3, range: 48 });
      }
    }
    for (let i = 0; i < 3; i++) w.updateObservation({ x: 5000, y: 5000, angle: 0, fov: 1.2, range: 32 });
    let stableSeen = 0;
    for (let cy = -1; cy <= 1; cy++) {
      for (let cx = -1; cx <= 1; cx++) {
        if (!w.getObservation(cx, cy)?.seen) continue;
        if (w.chunkStable(cx, cy)) stableSeen++;
      }
    }
    const steps = w.stepUnstable();
    for (const r of steps) {
      expect(w.chunkStable(r.cx, r.cy)).toBe(false);
    }
    expect(stableSeen).toBeGreaterThan(2);
  });

  it('caps unstable changes per call and leaves the rest due', () => {
    let w: World | null = null;
    let due = 0;
    for (const seed of ['obs-cap-1', 'obs-cap-2', 'obs-cap-3', 'obs-cap-4', 'obs-cap-5']) {
      const cand = new World({ seed, entryMode: 'per-run', applyErrors: false });
      for (let cy = -2; cy <= 2; cy++) {
        for (let cx = -2; cx <= 2; cx++) cand.updateObservation({ x: cx * 32 + 16, y: cy * 32 + 16, angle: 0, fov: 6.3, range: 48 });
      }
      for (let i = 0; i < 3; i++) cand.updateObservation({ x: 5000, y: 5000, angle: 0, fov: 1.2, range: 32 });
      due = cand.pendingUnstableChunks().length;
      if (due > 1) {
        w = cand;
        break;
      }
    }
    expect(w).not.toBeNull();
    const ws = w!;
    const first = ws.stepUnstable(1);
    expect(first).toHaveLength(1);
    expect(ws.pendingUnstableChunks().length).toBe(due - 1);
    const rest = ws.stepUnstable();
    expect(rest.length).toBeGreaterThanOrEqual(1);
    expect(ws.pendingUnstableChunks()).toHaveLength(0);
  });

  it('adopts a super-chunk generated by another world with the same options', () => {
    const opts = { seed: 'adopt-1', entryMode: 'per-run' as const, applyErrors: true };
    const a = new World(opts);
    const b = new World(opts);
    expect(a.peekSuperChunk(2, 1)).toBeNull();
    const sc = b.getSuperChunk(2, 1);
    const adopted = a.adoptSuperChunk(sc);
    expect(adopted).toBe(sc);
    expect(a.peekSuperChunk(2, 1)).toBe(sc);
    // Served from the cache: no second generation.
    expect(a.getSuperChunk(2, 1)).toBe(sc);
    expect(a.getErrorsForSuperChunk(2, 1).length).toBe(sc.errors.length);
    for (const link of sc.links) {
      expect(a.getLink(link.id)).toBe(link);
      for (const end of [link.a, link.b]) {
        if (end.space !== 'world' || end.sx !== 2 || end.sy !== 1) continue;
        for (const cell of end.trigger) expect(a.findTriggerWorld(2, 1, cell)?.linkId).toBe(link.id);
      }
    }
    // Adopting the same plan again keeps the known instance.
    expect(a.adoptSuperChunk(sc)).toBe(sc);
    // A local rebuild equals the adopted plan.
    const local = new World(opts).getSuperChunk(2, 1);
    expect(local.seed).toBe(sc.seed);
    expect(local.attempt).toBe(sc.attempt);
    expect(local.rooms.map((r) => [r.id, r.fn, r.x0, r.y0, r.x1, r.y1])).toEqual(sc.rooms.map((r) => [r.id, r.fn, r.x0, r.y0, r.x1, r.y1]));
    expect(Array.from(local.cellType)).toEqual(Array.from(sc.cellType));
    expect(local.errors.map((e) => `${e.id}:${e.variant}`)).toEqual(sc.errors.map((e) => `${e.id}:${e.variant}`));
  });
});
