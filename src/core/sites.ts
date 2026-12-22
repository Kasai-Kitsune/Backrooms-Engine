// Sites: reserved footprints placed before anything else. Entry points are reserved sites.
// The Threshold chamber (the one built site) is stamped over a generated plan: the chamber keeps
// its sockets, and the surrounding generated rooms attach to them.
import { config, kitById, sitesData } from './data';
import { idx, roundTo } from './geometry';
import {
  CELL_FLOOR,
  CELL_WALL,
  type EntryPoint,
  type SiteInstance,
  type SuperChunkPlan,
  type SuperChunkPlan as Plan,
} from './types';

export const ENTRY_SITE_DEF = sitesData.sites.find((s) => s.id === 'threshold_chamber')!;

/** Reserve entry sites. Canonical: eight entry sites from config. Per-run: one entry at origin. */
export function planSites(entryMode: 'canonical' | 'per-run'): {
  sites: SiteInstance[];
  entries: EntryPoint[];
} {
  const positions = entryMode === 'canonical' ? config.entries.canonical : ([[0, 0]] as Array<[number, number]>);
  const sites: SiteInstance[] = [];
  const entries: EntryPoint[] = [];
  positions.forEach(([sx, sy], i) => {
    const def = ENTRY_SITE_DEF;
    const x = sx * 128 + 64;
    const y = sy * 128 + 64;
    sites.push({
      defId: def.id,
      name: def.name,
      kind: 'entry',
      sx,
      sy,
      w: def.footprint[0],
      h: def.footprint[1],
      entry: true,
      built: true,
      entryPoint: { x, y },
    });
    entries.push({
      siteId: def.id,
      name: def.name,
      sx,
      sy,
      x,
      y,
      label: `Entry ${i + 1}`,
    });
  });
  return { sites, entries };
}

export function siteAt(sites: readonly SiteInstance[], sx: number, sy: number): SiteInstance | null {
  for (const s of sites) {
    if (sx >= s.sx && sx < s.sx + s.w && sy >= s.sy && sy < s.sy + s.h) return s;
  }
  return null;
}

interface SocketDef {
  wall: 'N' | 'S' | 'E' | 'W';
  from: number; // along coordinate start
  width: number;
}

const THRESHOLD = {
  // Chamber interior (cells local to the super-chunk), centred on cell centre (64, 64).
  x0: 56,
  y0: 57,
  x1: 71,
  y1: 70,
  wallX0: 55,
  wallY0: 56,
  wallX1: 72,
  wallY1: 71,
  sockets: [
    { wall: 'W', from: 63, width: 2 },
    { wall: 'E', from: 63, width: 2 },
    { wall: 'N', from: 62, width: 2 },
    { wall: 'S', from: 62, width: 2 },
  ] as SocketDef[],
};

/**
 * Stamp the hand-built Threshold chamber into an SC plan. Returns the room id of the chamber.
 * Ring walls block the generated rooms; sockets are cut through the ring and attach to the
 * nearest generated room by carving a 3-cell approach.
 */
export function stampThresholdSite(plan: Plan, site: SiteInstance): void {
  const N = plan.size;
  const ct = plan.cellType;
  const rid = plan.roomId;
  const T = THRESHOLD;
  const kit = kitById(plan.kit);

  const chamberId = plan.rooms.length;
  const chamber = {
    id: chamberId,
    x0: T.x0,
    y0: T.y0,
    x1: T.x1,
    y1: T.y1,
    width: T.x1 - T.x0 + 1,
    height: T.y1 - T.y0 + 1,
    area: (T.x1 - T.x0 + 1) * (T.y1 - T.y0 + 1),
    fn: 'lobby' as const,
    ceiling: roundTo((kit.ceilingByFunction?.lobby?.[0] ?? kit.ceilingHeight[0]) + 0.15, 0.05),
    pillarHall: false,
    siteId: site.defId,
    tags: ['site', 'entry'],
  };
  plan.rooms.push(chamber);

  // Ring walls first (overwrites whatever the template had here), then interior floor.
  for (let y = T.wallY0; y <= T.wallY1; y++) {
    for (let x = T.wallX0; x <= T.wallX1; x++) {
      const c = idx(x, y, N);
      const isInterior = x >= T.x0 && x <= T.x1 && y >= T.y0 && y <= T.y1;
      if (isInterior) {
        ct[c] = CELL_FLOOR;
        rid[c] = chamberId;
      } else if (x === T.wallX0 || x === T.wallX1 || y === T.wallY0 || y === T.wallY1) {
        ct[c] = CELL_WALL;
        rid[c] = -1;
      }
    }
  }

  const reserved = new Set<number>(plan.reserved);

  for (const socket of T.sockets) {
    let wx = 0;
    let wy = 0;
    let dx = 0;
    let dy = 0;
    if (socket.wall === 'W') {
      wx = T.wallX0;
      dx = -1;
    } else if (socket.wall === 'E') {
      wx = T.wallX1;
      dx = 1;
    } else if (socket.wall === 'N') {
      wy = T.wallY0;
      dy = -1;
    } else {
      wy = T.wallY1;
      dy = 1;
    }
    for (let k = 0; k < socket.width; k++) {
      const along = socket.from + k;
      const sx = socket.wall === 'W' || socket.wall === 'E' ? wx : along;
      const sy = socket.wall === 'N' || socket.wall === 'S' ? wy : along;
      // The socket cell in the ring opens into the chamber.
      const sc = idx(sx, sy, N);
      ct[sc] = CELL_FLOOR;
      rid[sc] = chamberId;
      // Carve the approach outward and attach it to whichever generated room is there.
      const approach: number[] = [];
      for (let d = 1; d <= 3; d++) approach.push(idx(sx + dx * d, sy + dy * d, N));
      let donor = -1;
      for (const c of approach) {
        if (ct[c] === CELL_FLOOR && rid[c] >= 0 && rid[c] !== chamberId) {
          donor = rid[c];
          break;
        }
      }
      if (donor < 0) {
        outer: for (let radius = 2; radius <= 12; radius++) {
          for (let ddy = -radius; ddy <= radius; ddy++) {
            for (let ddx = -radius; ddx <= radius; ddx++) {
              const px = sx + dx * 2 + ddx;
              const py = sy + dy * 2 + ddy;
              if (px < 1 || py < 1 || px >= N - 1 || py >= N - 1) continue;
              const c = idx(px, py, N);
              if (ct[c] === CELL_FLOOR && rid[c] >= 0 && rid[c] !== chamberId) {
                donor = rid[c];
                break outer;
              }
            }
          }
        }
      }
      const owner = donor >= 0 ? donor : chamberId;
      for (const c of approach) {
        ct[c] = CELL_FLOOR;
        rid[c] = owner;
        reserved.add(c);
        const cx = c % N;
        const cy = (c / N) | 0;
        reserved.add(idx(cx - 1, cy, N));
        reserved.add(idx(cx + 1, cy, N));
        reserved.add(idx(cx, cy - 1, N));
        reserved.add(idx(cx, cy + 1, N));
      }
      reserved.add(sc);
    }
  }

  plan.reserved = [...reserved].sort((a, b) => a - b);
  plan.site = {
    id: site.defId,
    name: site.name,
    entry: site.entry,
    entryPoint: { x: site.entryPoint.x, y: site.entryPoint.y },
    chamber: { x0: T.x0, y0: T.y0, x1: T.x1, y1: T.y1 },
  };
}

/** World cell coordinate of the entry point (chamber centre). */
export function entryCellOf(sx: number, sy: number): { x: number; y: number } {
  return { x: sx * 128 + 64, y: sy * 128 + 64 };
}

export { CELL_WALL };
