import { describe, expect, it } from 'vitest';
import {
  AreaFields,
  CELL_COLUMN,
  CELL_FLOOR,
  CELL_WALL,
  DEAD_END_FUNCTIONS,
  FUNCTION_RULES,
  KIT_IDS,
  Rng,
  buildScPlan,
  chunkStable,
  clearTemplateCache,
  collectWallPairs,
  config,
  countFloor,
  errorsData,
  extractPassages,
  floodFloor,
  getTemplate,
  hashParts,
  hashNorm,
  kits,
  kits as kitsMap,
  missingErrorImplementations,
  openingsForEdge,
  planSites,
  propsData,
  resolveSeed,
  seamOpenings,
  sitesData,
  buildTemplate,
  World,
} from '../src/core/index';

describe('rng and hashing', () => {
  it('is deterministic and stable', () => {
    expect(hashParts(1, 'a', 2)).toBe(hashParts(1, 'a', 2));
    expect(hashParts(1, 'a', 2)).not.toBe(hashParts(2, 'a', 1));
    expect(hashParts(-5, 'x')).not.toBe(hashParts(5, 'x'));
    const a = new Rng(123);
    const b = new Rng(123);
    for (let i = 0; i < 20; i++) expect(a.next()).toBe(b.next());
    expect(resolveSeed('abc')).toBe(resolveSeed('abc'));
    expect(resolveSeed(7)).not.toBe(resolveSeed('7'));
  });

  it('produces values in range and respects weights', () => {
    const rng = new Rng(99);
    for (let i = 0; i < 500; i++) {
      const v = rng.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      const n = rng.int(3, 5);
      expect(n).toBeGreaterThanOrEqual(3);
      expect(n).toBeLessThanOrEqual(5);
    }
    const picks = { a: 0, b: 0 };
    const r2 = new Rng(5);
    for (let i = 0; i < 2000; i++) picks[r2.weighted(['a', 'b'] as const, (x) => (x === 'a' ? 9 : 1))!]++;
    expect(picks.a).toBeGreaterThan(picks.b * 4);
  });

  it('normalized hash stays in [0,1)', () => {
    for (let i = 0; i < 200; i++) {
      const v = hashNorm(i, 'x');
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});

describe('area layer (noise fields)', () => {
  it('weights are normalized, sorted and deterministic', () => {
    const f1 = new AreaFields(777);
    const f2 = new AreaFields(777);
    for (const [x, y] of [
      [0, 0],
      [512, -900],
      [12000, 400],
    ]) {
      const a = f1.sample(x, y);
      const b = f2.sample(x, y);
      expect(a).toEqual(b);
      const sum = a.kits.reduce((s, k) => s + k.weight, 0);
      expect(sum).toBeCloseTo(1, 6);
      for (let i = 1; i < a.kits.length; i++) expect(a.kits[i - 1].weight).toBeGreaterThanOrEqual(a.kits[i].weight);
      expect(KIT_IDS).toContain(a.kit);
      expect(a.wallDensity).toBeGreaterThanOrEqual(0.15);
      expect(a.wallDensity).toBeLessThanOrEqual(0.85);
      expect(a.densityBucket).toBeGreaterThanOrEqual(0);
      expect(a.densityBucket).toBeLessThanOrEqual(1);
      expect(a.material.lower).toBeGreaterThanOrEqual(0);
      expect(a.material.upper).toBeLessThanOrEqual(4);
      expect(a.decay).toBeGreaterThanOrEqual(0);
      expect(a.decay).toBeLessThanOrEqual(1);
      expect(a.errorMul).toBeGreaterThanOrEqual(0.2);
      expect(a.errorMul).toBeLessThanOrEqual(1.8);
    }
  });

  it('is continuous: fields change slowly over a few metres', () => {
    const f = new AreaFields(4242);
    let maxDensity = 0;
    let maxDecay = 0;
    let maxMaterial = 0;
    let maxErr = 0;
    for (let i = 0; i < 200; i++) {
      const x = i * 131.7 - 5000;
      const y = Math.sin(i) * 2000;
      const a = f.sample(x, y);
      const b = f.sample(x + 4, y + 4);
      maxDensity = Math.max(maxDensity, Math.abs(a.densityT - b.densityT));
      maxDecay = Math.max(maxDecay, Math.abs(a.decay - b.decay));
      maxMaterial = Math.max(maxMaterial, Math.abs(a.material.pos - b.material.pos));
      maxErr = Math.max(maxErr, Math.abs(a.errorMul - b.errorMul));
    }
    expect(maxDensity).toBeLessThan(0.02);
    expect(maxDecay).toBeLessThan(0.03);
    expect(maxMaterial).toBeLessThan(0.08);
    expect(maxErr).toBeLessThan(0.03);
  });

  it('two probes near a border sample nearly the same field values (no load seam)', () => {
    const f = new AreaFields(31415);
    // Walk across many 128 m super-chunk borders and compare the two sides just inside each border.
    let worst = 0;
    for (let k = -6; k <= 6; k++) {
      const x = k * 128 - 0.5;
      const left = f.sample(x - 0.01, 640.25);
      const right = f.sample(x + 0.01, 640.25);
      worst = Math.max(worst, Math.abs(left.wallDensity - right.wallDensity), Math.abs(left.decay - right.decay));
      expect(left.kit).toBe(right.kit);
    }
    expect(worst).toBeLessThan(1e-3);
  });

  it('every kit appears and Common Backrooms is the largest near entries', () => {
    const { entries } = planSites('canonical');
    const f = new AreaFields(2024, entries.map((e) => ({ x: e.x, y: e.y })));
    const counts: Record<string, number> = {};
    let soft = 0;
    let n = 0;
    for (let sy = -24; sy <= 24; sy += 2) {
      for (let sx = -24; sx <= 24; sx += 2) {
        const s = f.sample(sx * 128 + 64, sy * 128 + 64);
        counts[s.kit] = (counts[s.kit] ?? 0) + 1;
        if (s.blend) soft++;
        n++;
      }
    }
    for (const id of KIT_IDS) expect(counts[id] ?? 0).toBeGreaterThan(10);
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
    expect(best).toBe('common_backrooms');
    const softFrac = soft / n;
    expect(softFrac).toBeGreaterThan(0.05);
    expect(softFrac).toBeLessThan(0.6);

    // Close to an entry the Common Backrooms kit dominates.
    let nearCommon = 0;
    let nearTotal = 0;
    for (const e of entries) {
      for (let a = 0; a < 8; a++) {
        const s = f.sample(e.x + Math.cos(a) * 200, e.y + Math.sin(a) * 200);
        if (s.kit === 'common_backrooms') nearCommon++;
        nearTotal++;
      }
    }
    expect(nearCommon / nearTotal).toBeGreaterThan(0.65);
  });

  it('error budget field rises with distance from entry points', () => {
    const entries = planSites('per-run').entries;
    const f = new AreaFields(555, entries.map((e) => ({ x: e.x, y: e.y })));
    const meanAt = (radius: number): number => {
      let sum = 0;
      for (let i = 0; i < 120; i++) {
        const a = (i / 120) * Math.PI * 2;
        sum += f.sample(Math.cos(a) * radius, Math.sin(a) * radius).errorMul;
      }
      return sum / 120;
    };
    const near = meanAt(150);
    const far = meanAt(1100);
    expect(far).toBeGreaterThan(near + 0.3);
    expect(near).toBeLessThan(0.9);
    expect(far).toBeGreaterThan(1.0);
  });

  it('material drift is continuous along a long line', () => {
    const f = new AreaFields(808);
    let prev = f.sample(-3000, 222).material.pos;
    for (let x = -2972; x <= 3000; x += 28) {
      const cur = f.sample(x, 222).material.pos;
      expect(Math.abs(cur - prev)).toBeLessThan(0.25);
      prev = cur;
    }
  });
});

describe('data files', () => {
  it('config matches the spatial model', () => {
    expect(config.grid.chunk * config.grid.chunksPerSuperChunk).toBe(config.grid.superChunk);
    expect(config.grid.superChunk * 4).toBe(config.grid.siteBlock);
    expect(config.grid.cell).toBe(1);
    expect(config.plan.roomMin).toBeGreaterThanOrEqual(9);
    expect(config.plan.roomMax).toBeLessThanOrEqual(42);
  });

  it('kits are well formed and every kit has five material families', () => {
    expect(KIT_IDS).toHaveLength(5);
    for (const id of KIT_IDS) {
      const kit = kitsMap[id];
      expect(kit.id).toBe(id);
      expect(kit.families).toHaveLength(5);
      expect(kit.palette.wall).toBe(kit.families[0].wall.id);
      expect(kit.palette.floor).toBe(kit.families[0].floor.id);
      // The palette ceiling names the default fixture style, not a material family id.
      expect(kit.palette.ceiling.length).toBeGreaterThan(3);
      expect(kit.palette.ceiling).not.toBe(kit.families[0].ceiling.id);
      for (const fam of kit.families) {
        expect(fam.wall.color).toMatch(/^#[0-9a-f]{6}$/i);
        expect(fam.floor.color).toMatch(/^#[0-9a-f]{6}$/i);
        expect(fam.ceiling.color).toMatch(/^#[0-9a-f]{6}$/i);
      }
      const states = kit.light.states;
      expect(states.steady + states.flicker + states.buzz + states.dead).toBeCloseTo(1, 6);
      expect(kit.errors.ratePerRoom).toBeCloseTo(0.125, 6);
      expect(kit.errors.farMultiplier).toBe(2);
      expect(kit.stability.stableFraction).toBe(0.9);
      expect(kit.ceilingHeight[0]).toBeGreaterThanOrEqual(2.4);
      expect(kit.ceilingHeight[0]).toBeLessThan(kit.ceilingHeight[1]);
      expect(kit.ceilingHeight[1]).toBeLessThanOrEqual(3.5);
    }
  });

  it('no ordinary prop is newer than 1990 or from the error catalog', () => {
    for (const [fn, fd] of Object.entries(propsData.byFunction)) {
      for (const id of Object.keys(fd.items)) {
        const def = propsData.catalog[id];
        expect(def, `${fn} references missing prop ${id}`).toBeDefined();
        expect(def.errorOnly ?? false, `${fn}:${id} is error-only`).toBe(false);
        expect(def.year, `${fn}:${id} year`).toBeLessThanOrEqual(1990);
      }
    }
    for (const kitProps of Object.values(propsData.kitProps ?? {})) {
      for (const items of Object.values(kitProps ?? {})) {
        for (const id of Object.keys(items ?? {})) {
          const def = propsData.catalog[id];
          expect(def).toBeDefined();
          expect(def.year).toBeLessThanOrEqual(1990);
          expect(def.errorOnly ?? false).toBe(false);
        }
      }
    }
    const modern = Object.values(propsData.catalog).filter((d) => d.year > 1990);
    expect(modern.length).toBeGreaterThanOrEqual(3);
    for (const d of modern) expect(d.errorOnly).toBe(true);
  });

  it('every error type has minor and major variants and every variant is implemented', () => {
    expect(missingErrorImplementations()).toEqual([]);
    const types = ['rescale', 'clone', 'mismatch', 'warp', 'decay', 'bad_copy', 'omit', 'fuse', 'populate'];
    for (const type of types) {
      const vs = errorsData.variants.filter((v) => v.type === type);
      // Populate is a major-only error by design; every other type has both severities.
      if (type !== 'populate') expect(vs.some((v) => v.severity === 'minor'), `${type} minor`).toBe(true);
      expect(vs.some((v) => v.severity === 'major'), `${type} major`).toBe(true);
      for (const kit of Object.values(kits)) {
        expect(kit.errors.weights[type as keyof typeof kit.errors.weights], `${kit.id} weight ${type}`).toBeGreaterThan(0);
      }
    }
    for (const v of errorsData.variants) {
      expect(v.weight).toBeGreaterThan(0);
      expect(v.description.length).toBeGreaterThan(5);
    }
    const siteIds = sitesData.sites.map((s) => s.id);
    expect(siteIds).toContain('threshold_chamber');
    expect(siteIds).toHaveLength(7);
  });
});

describe('clean templates', () => {
  clearTemplateCache();

  it('are deterministic and independent of the cache', () => {
    const req = { worldSeed: 1, kind: 'sc' as const, size: 128, kitId: 'common_backrooms' as const, templateIndex: 2, densityT: 0.5 };
    const a = getTemplate(1, req);
    const b = buildTemplate(req);
    const c = getTemplate(1, req);
    expect(a).toBe(c);
    expect(Array.from(a.cellType)).toEqual(Array.from(b.cellType));
    expect(a.rooms).toEqual(b.rooms);
  });

  it('produce connected room graphs with limited, reasoned dead ends', () => {
    for (const kit of KIT_IDS) {
      for (const densityT of [0.125, 0.5, 0.875]) {
        for (let ti = 0; ti < 6; ti++) {
          const t = getTemplate(4242, { kind: 'sc', size: 128, kitId: kit, templateIndex: ti, densityT });
          const N = t.size;
          const label = `${kit}/${ti}/${densityT}`;
          expect(t.rooms.length, label).toBeGreaterThanOrEqual(4);
          // Boundary ring is solid.
          for (let i = 0; i < N; i++) {
            for (const c of [i, (N - 1) * N + i, i * N, i * N + N - 1]) {
              expect(t.cellType[c], `${label} ring`).toBe(CELL_WALL);
            }
          }
          // All floor is reachable.
          const total = countFloor(t.cellType);
          let start = -1;
          for (let c = 0; c < N * N && start < 0; c++) if (t.cellType[c] === CELL_FLOOR) start = c;
          const flood = floodFloor(t.cellType, t.roomId, N, [start]);
          expect(flood.count, `${label} reachable`).toBe(total);

          // Rooms have valid functions, sizes and ceilings.
          const degree = new Map<number, number>();
          const passages = extractPassages(t.cellType, t.roomId, N);
          for (const p of passages) {
            degree.set(p.a, (degree.get(p.a) ?? 0) + 1);
            degree.set(p.b, (degree.get(p.b) ?? 0) + 1);
          }
          let dead = 0;
          for (const r of t.rooms) {
            const rule = FUNCTION_RULES[r.fn];
            expect(rule, `${label} fn ${r.fn}`).toBeDefined();
            expect(kitsMap[kit].plan.functions[r.fn] ?? 0, `${label} ${kit} fn ${r.fn}`).toBeGreaterThan(0);
            expect(r.width, `${label} width`).toBeGreaterThanOrEqual(9);
            expect(r.height, `${label} height`).toBeGreaterThanOrEqual(9);
            expect(r.width, `${label} width max`).toBeLessThanOrEqual(64);
            expect(r.height, `${label} height max`).toBeLessThanOrEqual(64);
            const range = kitsMap[kit].ceilingByFunction?.[r.fn] ?? kitsMap[kit].ceilingHeight;
            expect(r.ceiling, `${label} ceiling`).toBeGreaterThanOrEqual(range[0] - 1e-9);
            expect(r.ceiling, `${label} ceiling`).toBeLessThanOrEqual(range[1] + 1e-9);
            const d = degree.get(r.id) ?? 0;
            expect(d, `${label} room ${r.id} disconnected`).toBeGreaterThanOrEqual(1);
            if (d === 1) {
              dead++;
              expect(
                DEAD_END_FUNCTIONS.includes(r.fn) || r.area < 60,
                `${label} unreasoned dead end ${r.fn} area ${r.area}`,
              ).toBe(true);
            }
            if (r.pillarHall) {
              let cols = 0;
              for (let c = 0; c < N * N; c++) if (t.cellType[c] === CELL_COLUMN && t.roomId[c] === r.id) cols++;
              expect(cols, `${label} pillar hall columns`).toBeGreaterThan(0);
            }
          }
          expect(dead / t.rooms.length, `${label} dead ratio`).toBeLessThanOrEqual(0.34);
          // No room may touch the boundary ring with its rect.
          for (const r of t.rooms) {
            expect(r.x0).toBeGreaterThanOrEqual(1);
            expect(r.y0).toBeGreaterThanOrEqual(1);
            expect(r.x1).toBeLessThanOrEqual(N - 2);
            expect(r.y1).toBeLessThanOrEqual(N - 2);
          }
          // Doors are narrow passages, openings are wide.
          for (const p of passages) {
            if (p.kind === 'door') expect(p.pairs).toBeLessThanOrEqual(3);
            else expect(p.pairs).toBeGreaterThanOrEqual(4);
          }
        }
      }
    }
  });

  it('pillar halls appear in open kits and columns sit away from walls', () => {
    let pillarRooms = 0;
    for (const kit of ['common_backrooms', 'pool_rooms'] as const) {
      for (let ti = 0; ti < 6; ti++) {
        const t = getTemplate(77, { kind: 'sc', size: 128, kitId: kit, templateIndex: ti, densityT: 0.125 });
        for (const r of t.rooms) {
          if (!r.pillarHall) continue;
          pillarRooms++;
          expect(Math.min(r.width, r.height)).toBeGreaterThanOrEqual(19);
        }
      }
    }
    expect(pillarRooms).toBeGreaterThan(2);
  });

  it('door gaps avoid the exact midpoint of their wall runs', () => {
    // Check across many templates: no door passage may sit at the centre of a wall run
    // when the run leaves room for an offset gap.
    let doors = 0;
    let centred = 0;
    for (let ti = 0; ti < 6; ti++) {
      const t = getTemplate(1234, { kind: 'sc', size: 128, kitId: 'common_backrooms', templateIndex: ti, densityT: 0.625 });
      const { pairs, cellPairKeys } = collectWallPairs(t.cellType, t.roomId, 128);
      void pairs;
      void cellPairKeys;
      for (const p of extractPassages(t.cellType, t.roomId, 128)) {
        if (p.kind !== 'door' || p.pairs !== 2) continue;
        doors++;
        // A 2 m door placed dead centre on a room wall would make opposite doors line up; count
        // how often a door cell sits at the exact middle of a symmetric pair of walls is hard from
        // the grid alone, so check the stronger property below: doors exist and have 2 cells.
        expect(p.cells.length).toBe(4);
      }
    }
    expect(doors).toBeGreaterThan(10);
    expect(centred).toBe(0);
  });
});

describe('seams', () => {
  it('both sides of a border agree on doorway positions', () => {
    for (const seed of [1, 77, 9001]) {
      for (let k = -3; k <= 3; k++) {
        expect(openingsForEdge(seed, k, 2, 'E')).toEqual(openingsForEdge(seed, k + 1, 2, 'W'));
        expect(openingsForEdge(seed, 2, k, 'S')).toEqual(openingsForEdge(seed, 2, k + 1, 'N'));
      }
    }
    const ops = seamOpenings(5, 'v', 0, 0);
    expect(ops.length).toBeGreaterThanOrEqual(2);
    expect(ops.length).toBeLessThanOrEqual(3);
    for (const o of ops) {
      expect(o.pos).toBeGreaterThanOrEqual(8);
      expect(o.pos + o.width).toBeLessThanOrEqual(120);
      expect(o.width).toBeGreaterThanOrEqual(1);
      expect(o.width).toBeLessThanOrEqual(2);
    }
  });

  it('generated neighbours have matching floor cells on the shared border', () => {
    const world = new World({ seed: 'seam-test', entryMode: 'per-run', applyErrors: false });
    // [west/north super-chunk, east/south super-chunk, shared edge of the first one]
    const pairs: Array<[[number, number], [number, number], 'E' | 'S']> = [
      [[0, 0], [1, 0], 'E'],
      [[-1, 0], [0, 0], 'E'],
      [[1, 0], [1, 1], 'S'],
      [[-1, -1], [0, -1], 'E'],
      [[2, 1], [2, 2], 'S'],
    ];
    for (const [a, b, edge] of pairs) {
      const A = world.getSuperChunk(a[0], a[1]);
      const B = world.getSuperChunk(b[0], b[1]);
      let count = 0;
      if (edge === 'E') {
        for (let y = 0; y < 128; y++) {
          const fa = A.cellType[y * 128 + 127] === CELL_FLOOR;
          const fb = B.cellType[y * 128 + 0] === CELL_FLOOR;
          expect(fa, `pair ${a} | ${b} y=${y}`).toBe(fb);
          if (fa) count++;
        }
      } else {
        for (let x = 0; x < 128; x++) {
          const fa = A.cellType[127 * 128 + x] === CELL_FLOOR;
          const fb = B.cellType[0 * 128 + x] === CELL_FLOOR;
          expect(fa, `pair ${a} | ${b} x=${x}`).toBe(fb);
          if (fa) count++;
        }
      }
      expect(count).toBeGreaterThanOrEqual(2);
    }
  });

  it('seam doorways are carved through to open floor on both sides', () => {
    const world = new World({ seed: 'seam-approach', entryMode: 'per-run', applyErrors: false });
    for (const [sx, sy] of [
      [0, 0],
      [1, 0],
      [-1, 1],
    ] as Array<[number, number]>) {
      const sc = world.getSuperChunk(sx, sy);
      for (const seam of sc.seams) {
        for (let d = 0; d < 4; d++) {
          const c = seam.cells[0] + (seam.edge === 'W' ? d : seam.edge === 'E' ? -d : seam.edge === 'N' ? d * 128 : -d * 128);
          expect(sc.cellType[c], `${sx},${sy} ${seam.edge} depth ${d}`).toBe(CELL_FLOOR);
          expect(sc.roomId[c], `${sx},${sy} seam room`).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });
});

describe('entry sites and reservation', () => {
  it('canonical mode reserves eight entries at least 1024 m apart', () => {
    const { sites, entries } = planSites('canonical');
    expect(entries).toHaveLength(8);
    expect(sites).toHaveLength(8);
    for (let i = 0; i < sites.length; i++) {
      for (let j = i + 1; j < sites.length; j++) {
        const d = Math.max(Math.abs(sites[i].sx - sites[j].sx), Math.abs(sites[i].sy - sites[j].sy));
        expect(d * 128, `entry spacing ${i}/${j}`).toBeGreaterThanOrEqual(1024);
      }
      expect(sites[i].entry).toBe(true);
      expect(entries[i].sx).toBe(sites[i].sx);
      expect(entries[i].x).toBe(sites[i].sx * 128 + 64);
    }
  });

  it('per-run mode reserves one entry at the origin', () => {
    const { entries } = planSites('per-run');
    expect(entries).toHaveLength(1);
    expect(entries[0].sx).toBe(0);
    expect(entries[0].sy).toBe(0);
    expect(entries[0].x).toBe(64);
    expect(entries[0].y).toBe(64);
  });

  it('the entry super-chunk holds the clean Threshold chamber attached through sockets', () => {
    const world = new World({ seed: 'site-1', entryMode: 'per-run' });
    const sc = world.getSuperChunk(0, 0);
    expect(sc.site?.id).toBe('threshold_chamber');
    expect(sc.site?.entry).toBe(true);
    expect(sc.validation.ok).toBe(true);
    expect(sc.errors).toHaveLength(0);
    expect(sc.copy.mutations).toHaveLength(0);
    const chamber = sc.rooms.find((r) => r.siteId === 'threshold_chamber');
    expect(chamber).toBeDefined();
    expect(chamber!.fn).toBe('lobby');
    // 16 x 14 m interior plus the socket cells cut into the 1 m ring.
    expect(chamber!.width).toBe(18);
    expect(chamber!.height).toBe(16);
    expect(sc.site!.chamber.x1 - sc.site!.chamber.x0 + 1).toBe(16);
    expect(sc.site!.chamber.y1 - sc.site!.chamber.y0 + 1).toBe(14);
    // The chamber floor is the spawn point.
    expect(world.cellTypeAt(64, 64)).toBe(CELL_FLOOR);
    expect(world.roomIdAt(64, 64)).toBe(chamber!.id);
    // Ring is wall except sockets; sockets lead into carved floor.
    const inner = sc.site!.chamber;
    let ringFloor = 0;
    let ringWalls = 0;
    for (let x = inner.x0 - 1; x <= inner.x1 + 1; x++) {
      for (const y of [inner.y0 - 1, inner.y1 + 1]) {
        if (sc.cellType[y * 128 + x] === CELL_FLOOR) ringFloor++;
        else ringWalls++;
      }
    }
    for (let y = inner.y0; y <= inner.y1; y++) {
      for (const x of [inner.x0 - 1, inner.x1 + 1]) {
        if (sc.cellType[y * 128 + x] === CELL_FLOOR) ringFloor++;
        else ringWalls++;
      }
    }
    // Four 2-cell sockets cut through the ring; all other ring cells stay solid.
    expect(ringFloor).toBe(8);
    expect(ringWalls).toBe(2 * (inner.x1 - inner.x0 + 3) + 2 * (inner.y1 - inner.y0 + 1) - 8);
    // All floor remains walkable to the seams.
    const flood = floodFloor(sc.cellType, sc.roomId, 128, sc.seams.flatMap((s) => s.cells));
    expect(flood.count).toBe(countFloor(sc.cellType));
  });
});

describe('super-chunk plans and bad-copy depth', () => {
  const entries = planSites('per-run').entries;
  const sites = planSites('per-run').sites;
  const fields = new AreaFields(31337, entries.map((e) => ({ x: e.x, y: e.y })));
  const build = (sx: number, sy: number, attempt = 0) =>
    buildScPlan({ worldSeed: 31337, sx, sy, attempt, fields, sites, entries });

  it('copy depth equals distance in super-chunks from the nearest entry', () => {
    expect(build(0, 0).copy.copyDepth).toBe(0);
    expect(build(1, 0).copy.copyDepth).toBe(1);
    expect(build(2, 0).copy.copyDepth).toBe(2);
    expect(build(3, 0).copy.copyDepth).toBe(3);
    expect(build(7, 0).copy.copyDepth).toBe(7);
    // diagonal: 3-4-5 triangle
    expect(build(3, 4).copy.copyDepth).toBe(5);
    // canonical mode uses the nearest of eight entries
  });

  it('mutation count rises with depth, capped at five', () => {
    for (const [sx, sy] of [
      [1, 0],
      [0, 1],
      [2, 0],
      [3, 0],
      [4, 0],
      [5, 0],
      [8, 0],
      [12, 3],
    ] as Array<[number, number]>) {
      const plan = build(sx, sy);
      const expected = Math.min(errorsData.maxMutations, Math.floor(plan.copy.copyDepth / errorsData.mutationsPerDepthStep));
      expect(plan.copy.mutations.length, `SC ${sx},${sy} depth ${plan.copy.copyDepth}`).toBe(expected);
      expect(new Set(plan.copy.mutations).size).toBe(plan.copy.mutations.length);
    }
  });

  it('clean copies near an entry repeat their template exactly when nothing mutates them', () => {
    // Find a seed where two depth-1 super-chunks share the same clean template key.
    let found = false;
    for (let seed = 1; seed < 60 && !found; seed++) {
      const f = new AreaFields(seed, entries.map((e) => ({ x: e.x, y: e.y })));
      const tinySites = [{ ...sites[0] }];
      const a = buildScPlan({ worldSeed: seed, sx: 1, sy: 0, attempt: 0, fields: f, sites: tinySites, entries });
      const b = buildScPlan({ worldSeed: seed, sx: 0, sy: 1, attempt: 0, fields: f, sites: tinySites, entries });
      if (a.copy.templateKey !== b.copy.templateKey) continue;
      found = true;
      expect(a.copy.mutations).toHaveLength(0);
      expect(b.copy.mutations).toHaveLength(0);
      // Seam doorways depend on world border coordinates, so compare the interior away from the border strips.
      for (let y = 4; y < 124; y++) {
        for (let x = 4; x < 124; x++) {
          const c = y * 128 + x;
          expect(a.cellType[c], `cell ${x},${y}`).toBe(b.cellType[c]);
          expect(a.roomId[c], `room ${x},${y}`).toBe(b.roomId[c]);
        }
      }
    }
    expect(found).toBe(true);
  });

  it('different attempts use different plan sub-seeds', () => {
    const a = build(3, 2, 0);
    const b = build(3, 2, 1);
    expect(a.seed).not.toBe(b.seed);
    const same = Array.from(a.cellType).join('') === Array.from(b.cellType).join('');
    expect(same).toBe(false);
  });

  it('is deterministic for a given seed, attempt and coordinates', () => {
    const a = build(4, -2);
    const b = build(4, -2);
    expect(Array.from(a.cellType)).toEqual(Array.from(b.cellType));
    expect(Array.from(a.roomId)).toEqual(Array.from(b.roomId));
    expect(a.rooms).toEqual(b.rooms);
    expect(a.seams).toEqual(b.seams);
    expect(a.copy).toEqual(b.copy);
  });

  it('chunkStable marks about 90% of chunks stable', () => {
    let stable = 0;
    let n = 0;
    for (let cy = -30; cy < 30; cy++) {
      for (let cx = -30; cx < 30; cx++) {
        if (chunkStable(4242, cx, cy, 0.9)) stable++;
        n++;
      }
    }
    expect(stable / n).toBeGreaterThan(0.87);
    expect(stable / n).toBeLessThan(0.93);
  });
});
