// Fixed geometry constants and small grid helpers.

export const SC_SIZE = 128;
export const CHUNK_SIZE = 32;
export const CHUNKS_PER_SC = 4; // 4 x 4 chunks per super-chunk
export const CHUNK_AREA = CHUNK_SIZE * CHUNK_SIZE;
export const SITE_BLOCK_SC = 4; // 512 m / 128 m

export function idx(x: number, y: number, size: number = SC_SIZE): number {
  return y * size + x;
}

export function idxX(cell: number, size: number = SC_SIZE): number {
  return cell % size;
}

export function idxY(cell: number, size: number = SC_SIZE): number {
  return Math.floor(cell / size);
}

/** Floor division that works for negative numbers. */
export function floorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

/** Positive modulo that works for negative numbers. */
export function mod(a: number, b: number): number {
  return ((a % b) + b) % b;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function alignUp(v: number, step: number): number {
  return Math.ceil(v / step) * step;
}

export function alignDown(v: number, step: number): number {
  return Math.floor(v / step) * step;
}

export function roundTo(v: number, step: number): number {
  return Math.round(v / step) * step;
}

/** World cell coordinates -> chunk coordinates. */
export function chunkOfCell(gx: number, gy: number): [number, number] {
  return [floorDiv(gx, CHUNK_SIZE), floorDiv(gy, CHUNK_SIZE)];
}

export function chunkOfSuperChunk(cx: number, cy: number): [number, number] {
  return [floorDiv(cx, CHUNKS_PER_SC), floorDiv(cy, CHUNKS_PER_SC)];
}

export function superChunkOfCell(gx: number, gy: number): [number, number] {
  return [floorDiv(gx, SC_SIZE), floorDiv(gy, SC_SIZE)];
}

export function chunkKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

export function scKey(sx: number, sy: number): string {
  return `${sx},${sy}`;
}

/** Distance from a point to an axis-aligned rectangle. */
export function distToRect(
  px: number,
  py: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  const dx = px < x0 ? x0 - px : px > x1 ? px - x1 : 0;
  const dy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
  return Math.hypot(dx, dy);
}

export function manhattan(ax: number, ay: number, bx: number, by: number): number {
  return Math.abs(ax - bx) + Math.abs(ay - by);
}
