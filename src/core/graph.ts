// Room-and-door graph export: rooms are nodes, doors, openings, seam doorways and pocket links
// are edges. Pockets are included as their own room nodes with link edges and return sockets.
import { idx } from './geometry';
import type {
  GraphEdge,
  GraphNode,
  KitId,
  Passage,
  Pocket,
  PocketLink,
  Room,
  SuperChunk,
  WorldGraph,
} from './types';

export interface GraphWorld {
  getSuperChunk(sx: number, sy: number): SuperChunk;
  getPocket(id: string): Pocket | null;
}

export interface GraphOptions {
  /** Add the east and south neighbour super-chunks so seam edges across them are included. */
  includeNeighbors?: boolean;
  includePockets?: boolean;
}

export function roomNodeId(sx: number, sy: number, roomId: number): string {
  return `sc:${sx},${sy}:r${roomId}`;
}

export function pocketNodeId(pocketId: string, roomId: number): string {
  return `pocket:${pocketId}:r${roomId}`;
}

export function buildWorldGraph(world: GraphWorld, scList: Array<[number, number]>, opts: GraphOptions = {}): WorldGraph {
  const includeNeighbors = opts.includeNeighbors ?? true;
  const includePockets = opts.includePockets ?? true;
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const pocketsDone = new Set<string>();

  const addScRooms = (sc: SuperChunk): void => {
    for (const r of sc.rooms) {
      const id = roomNodeId(sc.sx, sc.sy, r.id);
      if (nodes.has(id)) continue;
      nodes.set(id, {
        id,
        kind: 'room',
        space: 'world',
        roomId: r.id,
        fn: r.fn,
        cx: sc.sx * 128 + (r.x0 + r.x1) / 2,
        cy: sc.sy * 128 + (r.y0 + r.y1) / 2,
        area: r.area,
        sc: [sc.sx, sc.sy],
        sealed: r.tags?.includes('sealed') || undefined,
      });
    }
    for (const p of sc.passages) {
      const a = roomNodeId(sc.sx, sc.sy, p.a);
      const b = roomNodeId(sc.sx, sc.sy, p.b);
      const id = `edge:${sc.sx},${sc.sy}:${p.id}`;
      edges.set(id, { id, a, b, kind: p.kind });
    }
  };

  const core: Array<[number, number]> = [];
  const all = new Map<string, [number, number]>();
  for (const [sx, sy] of scList) {
    core.push([sx, sy]);
    all.set(`${sx},${sy}`, [sx, sy]);
  }
  if (includeNeighbors) {
    for (const [sx, sy] of scList) {
      all.set(`${sx + 1},${sy}`, [sx + 1, sy]);
      all.set(`${sx},${sy + 1}`, [sx, sy + 1]);
    }
  }
  const allList = [...all.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const scByKey = new Map<string, SuperChunk>();
  for (const [sx, sy] of allList) {
    const sc = world.getSuperChunk(sx, sy);
    scByKey.set(`${sx},${sy}`, sc);
    addScRooms(sc);
  }

  const addPocket = (p: Pocket): void => {
    if (pocketsDone.has(p.id)) return;
    pocketsDone.add(p.id);
    for (const r of p.rooms) {
      const id = pocketNodeId(p.id, r.id);
      nodes.set(id, {
        id,
        kind: 'pocket_room',
        space: 'pocket',
        roomId: r.id,
        fn: r.fn,
        cx: r.x0 + (r.x1 - r.x0) / 2,
        cy: r.y0 + (r.y1 - r.y0) / 2,
        area: r.area,
        pocketId: p.id,
      });
    }
    for (const pas of p.passages) {
      const a = pocketNodeId(p.id, pas.a);
      const b = pocketNodeId(p.id, pas.b);
      const id = `pedge:${p.id}:${pas.id}`;
      edges.set(id, { id, a, b, kind: pas.kind });
    }
  };

  // ---- Seam edges between core super-chunks and their east / south neighbours ----
  for (const [sx, sy] of scList) {
    const sc = world.getSuperChunk(sx, sy);
    for (const seam of sc.seams) {
      if (seam.edge !== 'E' && seam.edge !== 'S') continue;
      const nb = seam.edge === 'E' ? scByKey.get(`${sx + 1},${sy}`) : scByKey.get(`${sx},${sy + 1}`);
      if (!nb) continue;
      for (const c of seam.cells) {
        const x = c % 128;
        const y = (c / 128) | 0;
        const nc = seam.edge === 'E' ? idx(0, y, 128) : idx(x, 0, 128);
        if (nb.cellType[nc] !== 0) continue; // neighbour has no matching doorway here
        const ra = sc.roomId[c];
        const rb = nb.roomId[nc];
        if (ra < 0 || rb < 0) continue;
        const gx = sx * 128 + x;
        const gy = sy * 128 + y;
        const id = `seam:${gx},${gy}`;
        if (edges.has(id)) continue;
        edges.set(id, {
          id,
          a: roomNodeId(sx, sy, ra),
          b: roomNodeId(nb.sx, nb.sy, rb),
          kind: 'seam',
        });
      }
    }
  }

  // ---- Link edges (stairs, warps, corner portals) ----
  for (const [sx, sy] of scList) {
    const sc = world.getSuperChunk(sx, sy);
    for (const link of sc.links) {
      const worldEnd = link.a.space === 'world' ? link.a : link.b.space === 'world' ? link.b : null;
      if (!worldEnd || worldEnd.sx !== sx || worldEnd.sy !== sy) continue;
      const ed = roomIdOfEnd(worldEnd.trigger, worldEnd.arrive, worldEnd.roomId, sc);
      if (ed < 0) continue;
      const fromId = roomNodeId(sx, sy, ed);
      if (link.b.space === 'pocket') {
        if (!includePockets) continue;
        const p = world.getPocket(link.b.pocketId ?? '');
        if (!p) continue;
        addPocket(p);
        const toRoom = p.roomId[link.b.arrive[0]];
        if (toRoom === undefined || toRoom < 0) continue;
        edges.set(`link:${link.id}`, {
          id: `link:${link.id}`,
          a: fromId,
          b: pocketNodeId(p.id, toRoom),
          kind: link.kind,
          linkId: link.id,
          returnSocket: link.b.arrive.length > 0,
          oneWay: link.oneWay,
        });
      } else {
        const toEnd = link.b;
        const toRoom = roomIdOfEnd(toEnd.trigger, toEnd.arrive, toEnd.roomId, sc);
        if (toRoom < 0) continue;
        edges.set(`link:${link.id}`, {
          id: `link:${link.id}`,
          a: fromId,
          b: roomNodeId(sx, sy, toRoom),
          kind: link.kind,
          linkId: link.id,
          returnSocket: link.b.arrive.length > 0,
          oneWay: link.oneWay,
        });
      }
    }
  }

  const adjacency: Record<string, string[]> = {};
  for (const id of nodes.keys()) adjacency[id] = [];
  for (const e of edges.values()) {
    if (!adjacency[e.a]) adjacency[e.a] = [];
    if (!adjacency[e.b]) adjacency[e.b] = [];
    adjacency[e.a].push(e.b);
    adjacency[e.b].push(e.a);
  }
  const sortedNodes = [...nodes.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sortedEdges = [...edges.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { nodes: sortedNodes, edges: sortedEdges, adjacency };
}

function roomIdOfEnd(trigger: number[], arrive: number[], roomId: number | undefined, sc: SuperChunk): number {
  if (typeof roomId === 'number' && roomId >= 0) return roomId;
  for (const c of arrive) if (sc.roomId[c] >= 0) return sc.roomId[c];
  for (const c of trigger) if (sc.roomId[c] >= 0) return sc.roomId[c];
  return -1;
}

export type { KitId, Passage, Room, PocketLink };
