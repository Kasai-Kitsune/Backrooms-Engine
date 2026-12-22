import { World, missingErrorImplementations } from '../src/core/index';

console.log('missing impls:', missingErrorImplementations());
const t0 = performance.now();
const world = new World({ seed: 'smoke-1', entryMode: 'per-run' });
console.log('entries', world.entries.map((e) => `${e.label}@${e.sx},${e.sy}`).join(' | '));
const sc0 = world.getSuperChunk(0, 0);
console.log('entry SC', sc0.kit, 'rooms', sc0.rooms.length, 'passages', sc0.passages.length, 'ok', sc0.validation.ok, sc0.validation.attempts, 'ms', (performance.now() - t0).toFixed(1));
console.log('issues', sc0.validation.issues);
console.log('stats', sc0.stats);
console.log('copy', sc0.copy);
console.log('site', sc0.site);
for (const [sx, sy] of [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [2, 0],
  [-2, 1],
  [3, 3],
  [4, -1],
  [-3, -3],
]) {
  const t = performance.now();
  const sc = world.getSuperChunk(sx, sy);
  const fatal = sc.validation.issues.filter((i) => i.severity === 'fatal');
  console.log(
    `SC ${sx},${sy} kit=${sc.kit} rooms=${sc.rooms.length} passages=${sc.passages.length} err=${sc.errors.length} (maj ${sc.stats.majorErrors}) att=${sc.validation.attempts} ok=${sc.validation.ok} t=${(performance.now() - t).toFixed(1)}ms muts=${sc.copy.mutations.join(',') || '-'} fatal=${fatal.map((f) => f.code + ':' + f.message.slice(0, 60)).join(' | ')}`,
  );
}
console.log('total errors', world.getErrors().length);
const g = world.getGraph([[0, 0], [1, 0]]);
console.log('graph nodes', g.nodes.length, 'edges', g.edges.length);
