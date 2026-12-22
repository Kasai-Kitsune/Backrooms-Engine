import { getTemplate, extractPassages, World } from '../src/core/index';

const t = getTemplate(999, { kind: 'sc', size: 128, kitId: 'common_backrooms', templateIndex: 0, densityT: 0.5 });
const fnChar: Record<string, string> = {};
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
let li = 0;
for (const r of t.rooms) fnChar[r.fn] = fnChar[r.fn] ?? letters[li++ % 26];
const passages = extractPassages(t.cellType, t.roomId, 128);
const doorCells = new Set<number>();
for (const p of passages) for (const c of p.cells) doorCells.add(c);
let out = '';
for (let y = 0; y < 70; y += 1) {
  let line = '';
  for (let x = 0; x < 128; x += 2) {
    const c = y * 128 + x;
    const ct = t.cellType[c];
    if (ct === 1) line += '#';
    else if (ct === 2) line += 'o';
    else {
      const r = t.rooms[t.roomId[c]];
      line += r ? fnChar[r.fn] : '?';
    }
  }
  out += line + '\n';
}
console.log(out);
console.log('rooms', t.rooms.map((r) => `${r.id}:${r.fn}@${r.x0},${r.y0} ${r.width}x${r.height}${r.pillarHall ? ' PILLAR' : ''}`).join('\n'));
console.log('passages', passages.map((p) => `${p.a}-${p.b}:${p.kind}(${p.pairs})`).join(' '));
const w = new World({ seed: 'ascii', entryMode: 'per-run' });
const sc = w.getSuperChunk(0, 0);
console.log('entry SC errors', sc.errors.length, 'budget', sc.errorBudget, 'cues', sc.dressing.cues.length, 'stairs', sc.links.filter((l) => l.kind === 'stairs').length);
