import { describe, expect, it, beforeAll } from 'vitest';
import {
  CELL_FLOOR,
  CELL_WALL,
  ERROR_IMPLS,
  World,
  collectRoomCells,
  computeErrorBudget,
  config,
  countFloor,
  distToEntries,
  errorsData,
  extractPassages,
  kits,
  validateSuperChunk,
  type EntryPoint,
  type ErrorRecord,
  type SuperChunk,
} from '../src/core/index';

function layoutSignatureOf(sc: SuperChunk): string {
  return JSON.stringify({
    kit: sc.kit,
    copy: sc.copy,
    copyDepth: sc.copyDepth,
    entrySite: sc.entrySite,
    stable: sc.stableChunks,
    site: sc.site,
    seams: sc.seams,
    normProps: sc.dressing.props.filter((p) => p.tag === 'normal').map((p) => [p.defId, p.x, p.y, p.place, p.wall]),
    baseFixtures: sc.dressing.fixtures.map((f) => [f.x, f.y, f.baseState, f.colorTemp]),
    baseWears: sc.dressing.wears.filter((w) => w.tag === 'normal').map((w) => [w.kind, w.cell, w.intensity]),
    cues: sc.dressing.cues,
  });
}

describe('error layer', () => {
  let world: World;
  const grid: SuperChunk[] = [];

  beforeAll(() => {
    world = new World({ seed: 'errors-1', entryMode: 'per-run' });
    for (let sy = -3; sy <= 3; sy++) {
      for (let sx = -3; sx <= 3; sx++) grid.push(world.getSuperChunk(sx, sy));
    }
  });

  it('places errors only inside the budget, per chunk and outside entry buffers', () => {
    let total = 0;
    for (const sc of grid) {
      const minor = sc.errors.filter((e) => e.severity === 'minor').length;
      const major = sc.errors.filter((e) => e.severity === 'major').length;
      expect(minor).toBe(sc.stats.minorErrors);
      expect(major).toBe(sc.stats.majorErrors);
      expect(minor).toBeLessThanOrEqual(sc.errorBudget.minorAllowed);
      expect(major).toBeLessThanOrEqual(sc.errorBudget.majorAllowed);
      expect(sc.validation.ok).toBe(true);
      expect(sc.errorBudget.minorPlaced).toBe(minor);
      expect(sc.errorBudget.majorPlaced).toBe(major);
      const majorsByChunk = new Map<string, number>();
      for (const e of sc.errors) {
        total++;
        expect(e.sc).toEqual([sc.sx, sc.sy]);
        expect(e.tagged).toBe(true);
        expect(e.read).toBe('second_look');
        expect(e.description.length).toBeGreaterThan(4);
        expect(e.params).toBeTypeOf('object');
        const def = errorsData.variants.find((v) => v.id === e.variant);
        expect(def, e.variant).toBeDefined();
        expect(def!.severity).toBe(e.severity);
        expect(def!.type).toBe(e.type);
        const gx = sc.sx * 128 + e.lx;
        const gy = sc.sy * 128 + e.ly;
        expect(e.gx).toBe(gx);
        expect(e.gy).toBe(gy);
        const dist = distToEntries(world.entries, gx + 0.5, gy + 0.5);
        if (e.severity === 'minor') expect(dist).toBeGreaterThanOrEqual(config.errors.noErrorRadius);
        else expect(dist).toBeGreaterThanOrEqual(config.errors.noMajorRadius);
        const key = `${e.chunk[0]},${e.chunk[1]}`;
        if (e.severity === 'major') majorsByChunk.set(key, (majorsByChunk.get(key) ?? 0) + 1);
      }
      for (const n of majorsByChunk.values()) expect(n).toBeLessThanOrEqual(1);
    }
    expect(total).toBeGreaterThan(40);
  });

  it('keeps far regions denser with minor errors than near regions (far multiplier)', () => {
    const w = new World({ seed: 'far-test-7', entryMode: 'per-run' });
    const band = (dLo: number, dHi: number) => {
      let errors = 0;
      let eligible = 0;
      for (let sy = -10; sy <= 10; sy++) {
        for (let sx = -10; sx <= 10; sx++) {
          const d = Math.hypot(sx, sy);
          if (d < dLo || d > dHi) continue;
          const sc = w.getSuperChunk(sx, sy);
          errors += sc.errorBudget.minorPlaced;
          eligible += sc.errorBudget.eligibleMinorRooms;
        }
      }
      return { errors, eligible, rate: errors / Math.max(1, eligible) };
    };
    const near = band(2.2, 3.2); // roughly 280-410 m: inside far distance, outside 120 m buffer
    const far = band(6.2, 7.5); // roughly 790-960 m: doubled by the far multiplier
    expect(near.eligible).toBeGreaterThan(200);
    expect(far.eligible).toBeGreaterThan(200);
    // Data rate is 1 minor per 8 rooms near, doubled far away, scaled by the error-budget field.
    expect(near.rate).toBeLessThan(0.2);
    expect(far.rate).toBeGreaterThan(near.rate * 1.8);
  });

  it('has zero errors inside entry buffers in canonical mode, including all eight entries', () => {
    const w = new World({ seed: 'canonical-3', entryMode: 'canonical' });
    let checked = 0;
    for (const e of w.entries) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const sc = w.getSuperChunk(e.sx + dx, e.sy + dy);
          checked++;
          for (const err of sc.errors) {
            const dist = distToEntries(w.entries, err.gx + 0.5, err.gy + 0.5);
            if (err.severity === 'major') expect(dist).toBeGreaterThanOrEqual(250);
            else expect(dist).toBeGreaterThanOrEqual(120);
          }
          if (dx === 0 && dy === 0) expect(sc.errors).toHaveLength(0);
        }
      }
    }
    expect(checked).toBe(8 * 9);
  });

  it('places every variant type across a normal region (populate is tested separately)', () => {
    // Deterministic sweep: 11 x 13 super-chunks around a per-run entry.
    const w = new World({ seed: 'coverage-2', entryMode: 'per-run' });
    const seen: Record<string, number> = {};
    let rooms = 0;
    let errors = 0;
    for (let sy = -6; sy <= 6; sy++) {
      for (let sx = -5; sx <= 5; sx++) {
        const sc = w.getSuperChunk(sx, sy);
        expect(sc.validation.ok, `SC ${sx},${sy}`).toBe(true);
        rooms += sc.rooms.length;
        for (const e of sc.errors) {
          seen[e.variant] = (seen[e.variant] ?? 0) + 1;
          errors++;
        }
      }
    }
    const expected = errorsData.variants.filter((v) => v.id !== 'populate_slot').map((v) => v.id);
    for (const id of expected) expect(seen[id] ?? 0, `variant ${id}`).toBeGreaterThan(0);
    expect(errors / rooms).toBeGreaterThan(0.1);
    expect(errors / rooms).toBeLessThan(0.5);
  });

  it('places a populate slot when its weight is high, from the actors sub-seed only', () => {
    const originals = Object.values(kits).map((k) => k.errors.weights.populate);
    for (const k of Object.values(kits)) k.errors.weights.populate = 500;
    try {
      const w = new World({ seed: 'populate-test-1', entryMode: 'per-run' });
      let found: { slot: SuperChunk['actorSlots'][number]; err: ErrorRecord; sc: SuperChunk } | null = null;
      outer: for (let sy = -4; sy <= 4; sy++) {
        for (let sx = -4; sx <= 4; sx++) {
          if (sx === 0 && sy === 0) continue;
          const sc = w.getSuperChunk(sx, sy);
          for (const err of sc.errors) {
            if (err.variant !== 'populate_slot') continue;
            const slot = sc.actorSlots.find((s) => s.errorId === err.id);
            if (slot) {
              found = { slot, err, sc };
              break outer;
            }
          }
        }
      }
      expect(found).not.toBeNull();
      const { slot, err, sc } = found!;
      expect(slot.shape).toBe('human');
      expect(['standing', 'seated', 'facing_wall']).toContain(slot.pose);
      expect(['distant', 'half_seen', 'still']).toContain(slot.hint);
      expect(slot.facing).toBeGreaterThanOrEqual(0);
      expect(slot.facing).toBeLessThanOrEqual(3);
      const cell = slot.y * 128 + slot.x;
      expect(sc.cellType[cell]).toBe(CELL_FLOOR);
      expect(sc.roomId[cell]).toBe(slot.roomId);
      expect(err.severity).toBe('major');
      expect(err.params.slotId).toBe(slot.id);
      // Only the slot exists; the engine never creates an actor entity.
      expect(sc.stats.majorErrors).toBeLessThanOrEqual(sc.errorBudget.majorAllowed);
    } finally {
      Object.values(kits).forEach((k, i) => {
        k.errors.weights.populate = originals[i];
      });
    }
  });

  it('keeps every room reference valid after bad_copy_merge renumbers rooms', () => {
    const w = new World({ seed: 'coverage-2', entryMode: 'per-run' });
    let merges = 0;
    for (let sy = -6; sy <= 6 && merges < 4; sy++) {
      for (let sx = -5; sx <= 5 && merges < 4; sx++) {
        const sc = w.getSuperChunk(sx, sy);
        const merged = sc.errors.filter((e) => e.variant === 'bad_copy_merge');
        if (!merged.length) continue;
        merges += merged.length;
        expect(sc.validation.ok, `SC ${sx},${sy}: ${sc.validation.issues.map((i) => i.code).join(',')}`).toBe(true);
        // Ids are contiguous and every reference held outside the grid resolves to an existing room.
        expect(sc.rooms.map((r) => r.id)).toEqual(sc.rooms.map((_, i) => i));
        const ids = new Set(sc.rooms.map((r) => r.id));
        for (const f of sc.dressing.fixtures) expect(ids.has(f.roomId), 'fixture room').toBe(true);
        for (const p of sc.dressing.props) expect(ids.has(p.roomId), 'prop room').toBe(true);
        for (const e of sc.errors) if (e.roomId !== undefined) expect(ids.has(e.roomId), 'error room').toBe(true);
        for (const l of sc.links) {
          if (l.a.roomId !== undefined) expect(ids.has(l.a.roomId), 'link a room').toBe(true);
          if (l.b.roomId !== undefined) expect(ids.has(l.b.roomId), 'link b room').toBe(true);
        }
        for (const a of sc.actorSlots) expect(ids.has(a.roomId), 'actor room').toBe(true);
        let badCells = 0;
        for (let c = 0; c < 16384; c++) if (sc.roomId[c] >= 0 && !ids.has(sc.roomId[c])) badCells++;
        expect(badCells).toBe(0);
        const mergedRoom = sc.rooms.find((r) => r.tags?.includes('bad_copy_merged'));
        expect(mergedRoom).toBeDefined();
      }
    }
    expect(merges).toBeGreaterThan(0);
  });

  it('does not place errors when errorRateScale is zero or errors are off', () => {
    const a = new World({ seed: 'off-1', entryMode: 'per-run', applyErrors: false });
    const b = new World({ seed: 'off-1', entryMode: 'per-run', errorRateScale: 0 });
    for (const [sx, sy] of [
      [0, 0],
      [1, 0],
      [2, 1],
      [-2, 3],
    ] as Array<[number, number]>) {
      const sa = a.getSuperChunk(sx, sy);
      const sb = b.getSuperChunk(sx, sy);
      expect(sa.errors).toHaveLength(0);
      expect(sb.errors).toHaveLength(0);
      expect(sa.errorBudget.minorAllowed).toBe(0);
      expect(sb.errorBudget.minorAllowed).toBe(0);
      expect(layoutSignatureOf(sa)).toBe(layoutSignatureOf(sb));
      expect(Array.from(sa.cellType)).toEqual(Array.from(sb.cellType));
    }
  });

  it('tuning the error rate never changes the base layout, base dressing or stability', () => {
    const off = new World({ seed: 'tune-1', entryMode: 'per-run', applyErrors: false });
    const hot = new World({ seed: 'tune-1', entryMode: 'per-run', errorRateScale: 4 });
    for (const [sx, sy] of [
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 1],
      [-2, 2],
      [0, 4],
    ] as Array<[number, number]>) {
      const a = off.getSuperChunk(sx, sy);
      const b = hot.getSuperChunk(sx, sy);
      expect(layoutSignatureOf(a), `SC ${sx},${sy}`).toBe(layoutSignatureOf(b));
    }
    // And the clean plan seed / template choice are unchanged too.
    expect(hot.getSuperChunk(3, 1).copy).toEqual(off.getSuperChunk(3, 1).copy);
  });

  it('adds concrete, inspectable changes for error variants', () => {
    const scs: SuperChunk[] = grid;
    const byVariant = new Map<string, { sc: SuperChunk; err: ErrorRecord }>();
    for (const sc of scs) for (const e of sc.errors) if (!byVariant.has(e.variant)) byVariant.set(e.variant, { sc, err: e });

    const sealed = byVariant.get('omit_sealed_room');
    if (sealed) {
      const roomId = sealed.err.params.sealedRoomId as number;
      expect(sealed.sc.rooms[roomId].tags).toContain('sealed');
      expect(sealed.sc.passages.some((p) => p.a === roomId || p.b === roomId)).toBe(false);
    }
    const door = byVariant.get('rescale_door');
    if (door) {
      const ov = door.sc.passageOverrides.find((o) => o.errorId === door.err.id);
      expect(ov).toBeDefined();
      expect(ov!.doorHeight).toBe(3.0);
    }
    const warp = byVariant.get('warp_pocket_room');
    if (warp) {
      const link = warp.sc.links.find((l) => l.id === warp.err.params.linkId);
      expect(link).toBeDefined();
      expect(link!.b.space).toBe('pocket');
      const pocket = world.getPocket(link!.b.pocketId!);
      expect(pocket).not.toBeNull();
      expect(pocket!.size).toBeGreaterThan(32);
      expect(pocket!.rooms.some((r) => r.fn === 'pool_hall' || r.fn === 'lobby' || r.fn === 'office' || r.fn === 'corridor')).toBe(true);
      const res = world.resolveLink(link!.id);
      expect(res.ok).toBe(true);
      expect(link!.b.trigger).toEqual(pocket!.returnCells);
    }
    const ceiling = byVariant.get('rescale_ceiling_high') ?? byVariant.get('rescale_ceiling_low');
    if (ceiling) {
      const room = ceiling.sc.rooms[ceiling.err.roomId!];
      expect(room.ceilingOverride).toBeDefined();
      expect(room.ceilingOverride).not.toBeCloseTo(room.ceiling, 1);
    }
    const anach = byVariant.get('mismatch_anachronism');
    if (anach) {
      const prop = anach.sc.dressing.props.find((p) => p.id === anach.err.params.propId);
      expect(prop).toBeDefined();
      expect(prop!.tag).toBe('anachronism');
      expect(prop!.errorId).toBe(anach.err.id);
    }
    const clone = byVariant.get('clone_stain');
    if (clone) {
      const marks = clone.sc.dressing.wears.filter((w) => w.tag === 'clone' && w.errorId === clone.err.id);
      expect(marks.length).toBe(clone.err.params.rooms);
      expect(new Set(marks.map((m) => m.kind)).size).toBe(1);
    }
    const sealedSign = byVariant.get('omit_sign_misdirected');
    if (sealedSign) {
      const prop = sealedSign.sc.dressing.props.find((p) => p.id === sealedSign.err.params.propId);
      expect(prop?.meta?.misdirected).toBe(true);
    }
  });
});

describe('validation', () => {
  const w = new World({ seed: 'val-1', entryMode: 'per-run', applyErrors: false });
  const sc = w.getSuperChunk(0, 0);
  const basePlan = () => ({
    ...sc,
    cellType: sc.cellType.slice(),
    roomId: sc.roomId.slice(),
    rooms: sc.rooms,
    passages: sc.passages,
  });
  const noIssues = () => new Map(sc.links.map((l) => [l.id, [] as string[]]));
  const baseBudget = { ...sc.errorBudget, minorAllowed: 0, majorAllowed: 0 };

  it('accepts the generated entry super-chunk', () => {
    const res = validateSuperChunk({
      plan: basePlan(),
      errors: [],
      budget: baseBudget,
      links: sc.links,
      linkIssues: noIssues(),
      entries: w.entries,
      dressing: sc.dressing,
    });
    expect(res.ok).toBe(true);
  });

  it('rejects a leak on the boundary ring', () => {
    const plan = basePlan();
    plan.cellType[60 * 128 + 0] = CELL_FLOOR;
    plan.roomId[60 * 128 + 0] = 0;
    const res = validateSuperChunk({
      plan,
      errors: [],
      budget: baseBudget,
      links: sc.links,
      linkIssues: noIssues(),
      entries: w.entries,
      dressing: sc.dressing,
    });
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === 'boundary_leak' && i.severity === 'fatal')).toBe(true);
  });

  it('rejects an unreachable area unless a tagged omit error covers it', () => {
    const plan = basePlan();
    // Seal the passage of a non-site room by walling the other side's cells.
    const room = plan.rooms.find((r) => !r.siteId && r.area > 100 && (sc.passages.filter((p) => p.a === r.id || p.b === r.id).length === 1));
    expect(room).toBeDefined();
    const p = sc.passages.find((q) => q.a === room!.id || q.b === room!.id)!;
    const other = p.a === room!.id ? p.b : p.a;
    const wall = [...new Set(p.cells)].filter((c) => plan.roomId[c] === other);
    for (const c of wall) {
      plan.cellType[c] = CELL_WALL;
      plan.roomId[c] = -1;
    }
    plan.passages = extractPassages(plan.cellType, plan.roomId, 128);
    const res = validateSuperChunk({
      plan,
      errors: [],
      budget: baseBudget,
      links: sc.links,
      linkIssues: noIssues(),
      entries: w.entries,
      dressing: sc.dressing,
    });
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === 'unreachable')).toBe(true);

    // The same plan passes once a tagged omit error covers the sealed room.
    const omitError: ErrorRecord = {
      id: 'test#0',
      sc: [0, 0],
      type: 'omit',
      variant: 'omit_sealed_room',
      severity: 'major',
      description: 'Sealed test room',
      // Placed far outside the entry buffer; only the sealed-room rule is under test.
      gx: 420,
      gy: 70,
      lx: 80,
      ly: 20,
      chunk: [13, 2],
      roomId: room!.id,
      params: { sealedRoomId: room!.id },
      tagged: true,
      read: 'second_look',
    };
    const budget = { ...sc.errorBudget, minorAllowed: 0, majorAllowed: 1 };
    const tagged = validateSuperChunk({
      plan,
      errors: [omitError],
      budget,
      links: sc.links,
      linkIssues: noIssues(),
      entries: w.entries,
      dressing: sc.dressing,
    });
    expect(tagged.ok).toBe(true);
  });

  it('rejects budget overruns, overlapping majors and errors in entry buffers', () => {
    const plan = basePlan();
    const mk = (id: string, severity: 'minor' | 'major', gx: number, gy: number): ErrorRecord => ({
      id,
      sc: [0, 0],
      type: 'decay',
      variant: 'decay_mold',
      severity,
      description: 'test',
      gx,
      gy,
      lx: gx,
      ly: gy,
      chunk: [Math.floor(gx / 32), Math.floor(gy / 32)],
      params: {},
      tagged: true,
      read: 'second_look',
    });
    const far = mk('t#1', 'major', 40, 40); // chunk (1,1), ~33 m from entry
    const far2 = mk('t#2', 'major', 44, 44); // same chunk
    const near = mk('t#3', 'minor', 64, 64); // 0 m from entry
    const run = (errors: ErrorRecord[], budget: typeof sc.errorBudget) =>
      validateSuperChunk({
        plan,
        errors,
        budget,
        links: sc.links,
        linkIssues: noIssues(),
        entries: w.entries,
        dressing: sc.dressing,
      });
    const over = run([far, far2, near], { ...sc.errorBudget, minorAllowed: 0, majorAllowed: 1 });
    expect(over.ok).toBe(false);
    const codes = over.issues.map((i) => i.code);
    expect(codes).toContain('budget_minor');
    expect(codes).toContain('budget_major');
    expect(codes).toContain('major_per_chunk');
    expect(codes).toContain('error_in_buffer');
  });

  it('rejects unresolved tagged-less links but allows tagged error links to be flagged', () => {
    const plan = basePlan();
    const mkLink = (id: string, tagged?: string) => ({
      id,
      kind: 'corner_portal' as const,
      a: { space: 'world' as const, sx: 0, sy: 0, trigger: [100], arrive: [101] },
      b: { space: 'world' as const, sx: 0, sy: 0, trigger: [200], arrive: [201] },
      taggedError: tagged,
    });
    const links = [mkLink('plain'), mkLink('tagged', 'x#1')];
    const issues = new Map<string, string[]>([
      ['plain', ['b:trigger_blocked']],
      ['tagged', ['b:trigger_blocked']],
    ]);
    const res = validateSuperChunk({
      plan,
      errors: [],
      budget: baseBudget,
      links,
      linkIssues: issues,
      entries: w.entries,
      dressing: sc.dressing,
    });
    expect(res.ok).toBe(false);
    expect(res.issues.filter((i) => i.code === 'link_unresolved')).toHaveLength(1);
    expect(res.issues.filter((i) => i.code === 'tagged_link_issue' && i.severity === 'warn')).toHaveLength(1);
  });

  it('computeErrorBudget respects entry buffers and far multiplier', () => {
    const entries: EntryPoint[] = w.entries;
    const near = w.getSuperChunk(0, 0);
    const cellsNear = collectRoomCells(near.cellType, near.roomId, near.rooms, 128);
    const bNear = computeErrorBudget(near, kits.common_backrooms, entries, cellsNear, 1);
    // Every room centre of the entry super-chunk is within 120 m of the entry point.
    expect(bNear.eligibleMinorRooms).toBe(0);
    expect(bNear.majorAllowed).toBe(0);
    const far = new World({ seed: 'val-1', entryMode: 'per-run' }).getSuperChunk(0, 7);
    const cellsFar = collectRoomCells(far.cellType, far.roomId, far.rooms, 128);
    const bFar = computeErrorBudget(far, kits.common_backrooms, entries, cellsFar, 1);
    expect(bFar.farFactor).toBe(2);
    expect(bFar.eligibleMajorRooms).toBeGreaterThan(0);
    expect(bFar.minorAllowed).toBeGreaterThan(bFar.majorAllowed);
  });

  it('exposes an implementation for every error variant', () => {
    for (const v of errorsData.variants) expect(typeof ERROR_IMPLS[v.id]).toBe('function');
    expect(countFloor(sc.cellType)).toBeGreaterThan(1000);
  });
});
