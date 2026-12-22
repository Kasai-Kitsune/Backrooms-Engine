// Background super-chunk generation for the browser prototype.
// A super-chunk is a pure function of the world options and its coordinates, so a worker can
// build one and the main World adopts it with no difference in the result. Generation of a
// 128 m plan takes tens of milliseconds; doing it on the main thread caused frame drops while
// panning the map and walking into new ground.
import type { SuperChunk, World } from '../core/index';

export interface ScLoaderOptions {
  seed: string | number;
  entryMode: 'canonical' | 'per-run';
  applyErrors: boolean;
  errorRateScale?: number;
}

export type WantedOwner = 'walk' | 'inspector';

type Listener = (sc: SuperChunk) => void;

interface WorkerJob {
  id: number;
  key: string;
}

interface WorkerReply {
  type: string;
  id?: number;
  sc?: SuperChunk;
  message?: string;
}

const READY_LIMIT = 400;
const KEY_SEP = ',';

/** Parse "sx,sy" into coordinates. */
function parseKey(key: string): [number, number] | null {
  const comma = key.indexOf(KEY_SEP);
  if (comma < 0) return null;
  const sx = Number(key.slice(0, comma));
  const sy = Number(key.slice(comma + 1));
  return Number.isFinite(sx) && Number.isFinite(sy) ? [sx, sy] : null;
}

export class ScLoader {
  private workers: Worker[] = [];
  private idle: Worker[] = [];
  private jobs = new Map<Worker, WorkerJob>();
  private wanted: Partial<Record<WantedOwner, Map<string, number>>> = {};
  private ready = new Map<string, SuperChunk>();
  private inFlight = new Set<string>();
  private failed = new Set<string>();
  private listeners = new Set<Listener>();
  private seq = 1;
  private disposed = false;
  private fallback = typeof Worker === 'undefined';

  constructor(
    private world: World,
    private opts: ScLoaderOptions,
    maxWorkers?: number,
  ) {
    if (this.fallback) return;
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2;
    const count = maxWorkers ?? (cores >= 4 ? 2 : 1);
    try {
      for (let i = 0; i < count; i++) this.spawn();
    } catch (err) {
      console.warn('sc loader: worker unavailable, using the main thread', err);
      this.shutdownWorkers();
      this.fallback = true;
    }
  }

  /* ---------------- public API ---------------- */

  /** Look up a loaded super-chunk without generating one. */
  peek(sx: number, sy: number): SuperChunk | null {
    return this.peekKey(`${sx}${KEY_SEP}${sy}`);
  }

  has(sx: number, sy: number): boolean {
    return this.peek(sx, sy) !== null;
  }

  /** Replace the set of chunks one view wants, with a priority per key (lower builds first). */
  setWanted(owner: WantedOwner, wanted: Map<string, number>): void {
    if (this.disposed) return;
    this.wanted[owner] = wanted;
    this.pump();
  }

  clearWanted(owner: WantedOwner): void {
    if (this.disposed) return;
    delete this.wanted[owner];
    this.pump();
  }

  /** Add or refresh one wanted chunk. */
  request(owner: WantedOwner, sx: number, sy: number, priority = 0): void {
    if (this.disposed) return;
    let m = this.wanted[owner];
    if (!m) {
      m = new Map();
      this.wanted[owner] = m;
    }
    m.set(`${sx}${KEY_SEP}${sy}`, priority);
    this.pump();
  }

  /** Called on the main thread whenever a super-chunk becomes available. */
  subscribe(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  dispose(): void {
    this.disposed = true;
    this.shutdownWorkers();
    this.listeners.clear();
    this.wanted = {};
    this.ready.clear();
    this.inFlight.clear();
  }

  /* ---------------- workers ---------------- */

  private spawn(): void {
    const w = new Worker(new URL('./sc.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent) => this.onMessage(w, e.data as WorkerReply);
    w.onerror = (e: ErrorEvent) => {
      console.warn('sc worker error', e.message);
      this.onWorkerError(w);
    };
    w.postMessage({ type: 'init', opts: this.opts });
    this.workers.push(w);
    this.idle.push(w);
  }

  private shutdownWorkers(): void {
    for (const w of this.workers) {
      try {
        w.terminate();
      } catch {
        /* ignore */
      }
    }
    this.workers = [];
    this.idle = [];
    this.jobs.clear();
    this.inFlight.clear();
  }

  private onMessage(w: Worker, msg: WorkerReply): void {
    if (this.disposed || !this.workers.includes(w)) return;
    const job = this.jobs.get(w);
    if (!job) return;
    this.jobs.delete(w);
    this.inFlight.delete(job.key);
    this.idle.push(w);
    if (msg.type === 'sc' && msg.sc) {
      this.deliver(msg.sc, job.key);
    } else if (msg.type === 'err') {
      console.warn('sc worker could not build', job.key, msg.message);
      this.failed.add(job.key);
    }
    this.pump();
  }

  private onWorkerError(w: Worker): void {
    const job = this.jobs.get(w);
    this.jobs.delete(w);
    this.idle = this.idle.filter((x) => x !== w);
    this.workers = this.workers.filter((x) => x !== w);
    try {
      w.terminate();
    } catch {
      /* ignore */
    }
    if (job) {
      this.inFlight.delete(job.key);
      this.failed.add(job.key);
      // One synchronous retry on the main thread so the chunk still arrives.
      const at = parseKey(job.key);
      if (at) this.buildNow(at[0], at[1], job.key);
    }
    if (!this.workers.length) this.fallback = true;
    this.pump();
  }

  private deliver(sc: SuperChunk, key: string): void {
    const adopted = this.world.adoptSuperChunk(sc);
    this.ready.delete(key);
    this.ready.set(key, adopted);
    while (this.ready.size > READY_LIMIT) {
      const first = this.ready.keys().next().value;
      if (first === undefined) break;
      this.ready.delete(first);
    }
    for (const cb of this.listeners) {
      try {
        cb(adopted);
      } catch (err) {
        console.warn('sc listener failed', err);
      }
    }
  }

  private peekKey(key: string): SuperChunk | null {
    const hit = this.ready.get(key);
    if (hit) return hit;
    const at = parseKey(key);
    if (!at) return null;
    const sc = this.world.peekSuperChunk(at[0], at[1]);
    if (!sc) return null;
    // Keep it here too: this cache outlives the World's LRU while a view still shows the chunk.
    this.ready.set(key, sc);
    while (this.ready.size > READY_LIMIT) {
      const first = this.ready.keys().next().value;
      if (first === undefined) break;
      this.ready.delete(first);
    }
    return sc;
  }

  /** Lowest priority number wins; ties follow insertion order. */
  private nextWanted(): { key: string; sx: number; sy: number } | null {
    let bestKey = '';
    let bestP = Infinity;
    for (const owner of Object.keys(this.wanted) as WantedOwner[]) {
      const m = this.wanted[owner];
      if (!m) continue;
      for (const [key, p] of m) {
        if (p >= bestP) continue;
        if (this.inFlight.has(key) || this.failed.has(key)) continue;
        if (this.peekKey(key)) continue;
        bestP = p;
        bestKey = key;
      }
    }
    if (!bestKey) return null;
    const at = parseKey(bestKey);
    if (!at) return null;
    return { key: bestKey, sx: at[0], sy: at[1] };
  }

  private pump(): void {
    if (this.disposed) return;
    if (this.fallback) {
      this.pumpFallback();
      return;
    }
    while (this.idle.length) {
      const w = this.idle.pop()!;
      const next = this.nextWanted();
      if (!next) {
        this.idle.push(w);
        break;
      }
      const id = this.seq++;
      this.inFlight.add(next.key);
      this.jobs.set(w, { id, key: next.key });
      w.postMessage({ type: 'gen', id, sx: next.sx, sy: next.sy });
    }
  }

  /** Without workers, build wanted chunks on this thread (capped per call to limit long stalls). */
  private pumpFallback(): void {
    let budget = 4;
    for (const owner of Object.keys(this.wanted) as WantedOwner[]) {
      const m = this.wanted[owner];
      if (!m) continue;
      for (const key of m.keys()) {
        if (budget <= 0) return;
        if (this.peekKey(key)) continue;
        const at = parseKey(key);
        if (!at) continue;
        budget--;
        this.buildNow(at[0], at[1], key);
      }
    }
  }

  private buildNow(sx: number, sy: number, key: string): void {
    try {
      const sc = this.world.getSuperChunk(sx, sy);
      this.deliver(sc, key);
    } catch (err) {
      console.warn('sc build failed', key, err);
    }
  }
}
