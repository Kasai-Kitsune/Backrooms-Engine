import { World, errorsData, missingErrorImplementations } from '../src/core/index';

console.log('missing', missingErrorImplementations());
const w = new World({ seed: 'coverage-1', entryMode: 'per-run' });
const variants: Record<string, number> = {};
const types: Record<string, number> = {};
let totalErrors = 0;
let minor = 0;
let major = 0;
let totalRooms = 0;
let failed = 0;
let attempts = 0;
let pockets = 0;
let linkIssue = 0;
let stairs = 0;
let warp = 0;
let portal = 0;
const t0 = performance.now();
let n = 0;
for (let sy = -6; sy <= 6; sy++) {
  for (let sx = -5; sx <= 5; sx++) {
    const sc = w.getSuperChunk(sx, sy);
    n++;
    attempts += sc.validation.attempts;
    if (!sc.validation.ok) failed++;
    totalRooms += sc.rooms.length;
    for (const e of sc.errors) {
      variants[e.variant] = (variants[e.variant] ?? 0) + 1;
      types[e.type] = (types[e.type] ?? 0) + 1;
      totalErrors++;
      if (e.severity === 'minor') minor++;
      else major++;
    }
    for (const p of sc.pocketIds) pockets++;
    for (const l of sc.links) {
      if (l.kind === 'stairs') stairs++;
      if (l.kind === 'warp_pocket') warp++;
      if (l.kind === 'corner_portal') portal++;
    }
    for (const l of sc.links) {
      const r = w.resolveLink(l.id);
      if (!r.ok) {
        linkIssue++;
        if (linkIssue < 6) console.log('link issue', l.id, r.issues, 'tagged', !!l.taggedError);
      }
    }
  }
}
console.log(`SCs ${n}, rooms ${totalRooms}, errors ${totalErrors} (minor ${minor}, major ${major}), rate/room ${(totalErrors / totalRooms).toFixed(3)}, failed ${failed}, attempts ${attempts}, pockets ${pockets}, stairs ${stairs}, warp ${warp}, portal ${portal}, linkIssues ${linkIssue}, ms ${(performance.now() - t0).toFixed(0)}`);
console.log('types', types);
console.log('variants:');
for (const v of errorsData.variants) console.log(' ', v.id.padEnd(24), v.severity.padEnd(5), variants[v.id] ?? 0);
