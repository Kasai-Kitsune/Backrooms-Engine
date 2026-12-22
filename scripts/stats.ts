import { AreaFields, KIT_IDS, World, clearTemplateCache, getTemplate, extractPassages } from '../src/core/index';

// 1. Kit coverage over a large canonical world.
const fields = new AreaFields(12345, []);
const dist: Record<string, number> = {};
let soft = 0;
let N = 0;
for (let sy = -40; sy < 40; sy++) {
  for (let sx = -40; sx < 40; sx++) {
    const s = fields.sample(sx * 128 + 64, sy * 128 + 64);
    dist[s.kit] = (dist[s.kit] ?? 0) + 1;
    if (s.blend) soft++;
    N++;
  }
}
console.log('kit distribution (no entries):', Object.fromEntries(KIT_IDS.map((k) => [k, (((dist[k] ?? 0) / N) * 100).toFixed(1) + '%'])), 'soft border', ((soft / N) * 100).toFixed(1) + '%');

// 2. Template quality per kit / index.
for (const kit of KIT_IDS) {
  const counts: string[] = [];
  for (let ti = 0; ti < 6; ti++) {
    const t = getTemplate(999, { kind: 'sc', size: 128, kitId: kit, templateIndex: ti, densityT: 0.5 });
    const degMap = new Map<number, number>();
    for (const p of extractPassages(t.cellType, t.roomId, 128)) {
      degMap.set(p.a, (degMap.get(p.a) ?? 0) + 1);
      degMap.set(p.b, (degMap.get(p.b) ?? 0) + 1);
    }
    let deadEnds = 0;
    for (const r of t.rooms) if ((degMap.get(r.id) ?? 0) === 1) deadEnds++;
    const sizes = t.rooms.map((r) => r.area).sort((a, b) => a - b);
    counts.push(`${t.rooms.length}r/${deadEnds}de/${sizes[0]}-${sizes[sizes.length - 1]}`);
  }
  console.log(kit.padEnd(18), counts.join(' '));
}

// 3. Timing over a block of super-chunks.
clearTemplateCache();
const w = new World({ seed: 'perf-1', entryMode: 'per-run' });
w.getSuperChunk(0, 0); // warm
let total = 0;
let n = 0;
let attempts = 0;
let failed = 0;
let errors = 0;
let rooms = 0;
const t0 = performance.now();
for (let sy = -2; sy <= 2; sy++) {
  for (let sx = -3; sx <= 3; sx++) {
    const t = performance.now();
    const sc = w.getSuperChunk(sx, sy);
    total += performance.now() - t;
    n++;
    attempts += sc.validation.attempts;
    if (!sc.validation.ok) failed++;
    errors += sc.errors.length;
    rooms += sc.rooms.length;
  }
}
console.log(`perf: ${n} SCs in ${(performance.now() - t0).toFixed(0)}ms, avg ${(total / n).toFixed(1)}ms, attempts ${attempts}, failed ${failed}, errors ${errors}, rooms/SC ${(rooms / n).toFixed(1)}`);
console.log('per-SC timing:');
for (const [sx, sy] of [
  [1, 0],
  [2, 0],
  [3, 1],
  [-2, -1],
] as Array<[number, number]>) {
  const t = performance.now();
  const sc = w.getSuperChunk(sx, sy);
  console.log(` ${sx},${sy} ${sc.kit} rooms=${sc.rooms.length} att=${sc.validation.attempts} ok=${sc.validation.ok} fatal=${sc.validation.issues.filter((i) => i.severity === 'fatal').map((i) => i.code).join(',')} t=${(performance.now() - t).toFixed(1)}ms`);
}
