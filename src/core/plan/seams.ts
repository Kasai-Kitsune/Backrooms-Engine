// Super-chunk border seams. Doorway state on a border is a pure function of the shared world
// border coordinates, so both sides always agree without loading each other.
import { config } from '../data';
import { idx } from '../geometry';
import { Rng, hashParts } from '../rng';
import {
  CELL_FLOOR,
  CELL_WALL,
  type SeamDoor,
  type SuperChunkPlan,
} from '../types';

export interface SeamOpening {
  pos: number; // offset along the seam span (0..127)
  width: number;
}

const SEAM_SPAN = 128;
const USABLE_LO = 8;
const USABLE_HI = 119;

/**
 * Shared seam function. For a vertical border line at world x = lineWorld that separates
 * super-chunks along y, the span starts at spanStartSC * 128. For a horizontal border line at
 * world y = lineWorld, the span starts at spanStartSC * 128 along x.
 */
export function seamOpenings(
  worldSeed: number,
  axis: 'v' | 'h',
  lineWorld: number,
  spanStartSC: number,
): SeamOpening[] {
  const rng = new Rng(hashParts(worldSeed, 'seam', axis, lineWorld, spanStartSC));
  const { min, max, widthMin, widthMax } = config.plan.seamOpenings;
  const n = rng.int(min, max);
  const span = USABLE_HI - USABLE_LO + 1;
  const stratum = span / n;
  const out: SeamOpening[] = [];
  for (let i = 0; i < n; i++) {
    const lo = Math.floor(USABLE_LO + i * stratum);
    const hi = Math.floor(USABLE_LO + (i + 1) * stratum) - 1;
    const width = rng.int(widthMin, widthMax);
    const maxPos = hi - width + 1;
    const pos = maxPos >= lo ? rng.int(lo, maxPos) : lo;
    out.push({ pos, width });
  }
  return out;
}

/** Openings on the shared border between the super-chunk and its neighbour on `edge`. */
export function openingsForEdge(
  worldSeed: number,
  sx: number,
  sy: number,
  edge: 'W' | 'E' | 'N' | 'S',
): SeamOpening[] {
  switch (edge) {
    case 'W':
      return seamOpenings(worldSeed, 'v', sx * 128, sy);
    case 'E':
      return seamOpenings(worldSeed, 'v', (sx + 1) * 128, sy);
    case 'N':
      return seamOpenings(worldSeed, 'h', sy * 128, sx);
    case 'S':
      return seamOpenings(worldSeed, 'h', (sy + 1) * 128, sx);
  }
}

/** Carve the seam doorways (and their short approach) into a plan that already has rooms. */
export function stampSeams(plan: SuperChunkPlan, worldSeed: number): void {
  const N = plan.size;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const reserved = new Set<number>(plan.reserved);
  const seams: SeamDoor[] = [];

  const carveOpening = (edge: 'W' | 'E' | 'N' | 'S', pos: number, width: number): void => {
    // Geometry: boundary cell + inward direction.
    const horizontalEdge = edge === 'W' || edge === 'E';
    const bx = edge === 'W' ? 0 : edge === 'E' ? N - 1 : 0;
    const by = edge === 'N' ? 0 : edge === 'S' ? N - 1 : 0;
    const inDx = edge === 'W' ? 1 : edge === 'E' ? -1 : 0;
    const inDy = edge === 'N' ? 1 : edge === 'S' ? -1 : 0;
    const depthMax = 3;
    const boundaryCells: number[] = [];
    const inwardCells: number[] = [];

    for (let k = 0; k < width; k++) {
      const along = pos + k;
      const startX = horizontalEdge ? bx : along;
      const startY = horizontalEdge ? along : by;
      // Interior cells depth 1..depthMax. They are normally already floor inside some room.
      const depthCells: number[] = [];
      for (let d = 1; d <= depthMax; d++) depthCells.push(idx(startX + inDx * d, startY + inDy * d, N));
      // Pick the room that owns the deepest approach cell (fallback: nearest room).
      let donor = rid[depthCells[depthMax - 1]];
      if (donor < 0) {
        donor = rid[depthCells[0]];
      }
      if (donor < 0) {
        // Spiral search for a floor cell with a room id.
        outer: for (let radius = 1; radius <= 10; radius++) {
          for (let ddy = -radius; ddy <= radius; ddy++) {
            for (let ddx = -radius; ddx <= radius; ddx++) {
              const px = startX + inDx + ddx;
              const py = startY + inDy + ddy;
              if (px < 1 || py < 1 || px >= N - 1 || py >= N - 1) continue;
              const c = idx(px, py, N);
              if (ct[c] === CELL_FLOOR && rid[c] >= 0) {
                donor = rid[c];
                break outer;
              }
            }
          }
        }
      }
      if (donor < 0) continue;

      for (const c of depthCells) {
        ct[c] = CELL_FLOOR;
        rid[c] = donor;
        inwardCells.push(c);
        reserved.add(c);
        const cx = c % N;
        const cy = (c / N) | 0;
        for (const [ddx, ddy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ] as const) {
          const px = cx + ddx;
          const py = cy + ddy;
          if (px >= 0 && py >= 0 && px < N && py < N) reserved.add(idx(px, py, N));
        }
      }
      const boundary = idx(startX, startY, N);
      ct[boundary] = CELL_FLOOR;
      rid[boundary] = donor;
      boundaryCells.push(boundary);
      reserved.add(boundary);
    }

    // Clear space beside the opening on the inside so props never block a seam doorway.
    for (let k = -1; k <= width; k++) {
      const along = pos + k;
      if (along < 1 || along > N - 2) continue;
      for (let d = 1; d <= depthMax + 1; d++) {
        const px = horizontalEdge ? bx + inDx * d : along;
        const py = horizontalEdge ? along : by + inDy * d;
        if (px < 1 || py < 1 || px > N - 2 || py > N - 2) continue;
        reserved.add(idx(px, py, N));
      }
    }

    if (boundaryCells.length) seams.push({ edge, pos, width, cells: boundaryCells, inward: inwardCells });
  };

  for (const edge of ['W', 'E', 'N', 'S'] as const) {
    const openings = openingsForEdge(worldSeed, plan.sx, plan.sy, edge);
    for (const op of openings) carveOpening(edge, op.pos, op.width);
  }

  // Keep seam order deterministic regardless of carving details.
  const edgeOrder = { W: 0, N: 1, E: 2, S: 3 } as const;
  seams.sort((a, b) => edgeOrder[a.edge] - edgeOrder[b.edge] || a.pos - b.pos);
  plan.seams = seams;
  plan.reserved = [...reserved].sort((a, b) => a - b);
}

/** Debug helper: boundary cells of a super-chunk that are registered seam doors. */
export function seamCellSet(plan: { seams: SeamDoor[] }): Set<number> {
  const s = new Set<number>();
  for (const seam of plan.seams) for (const c of seam.cells) s.add(c);
  return s;
}

export { CELL_WALL };
