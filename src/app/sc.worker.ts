// Worker that builds super-chunks off the main thread for the browser prototype.
// It runs the same engine code as the page with the same seed and options.
import { World } from '../core/index';
import type { ScLoaderOptions } from './scLoader';

interface InitMsg {
  type: 'init';
  opts: ScLoaderOptions;
}

interface GenMsg {
  type: 'gen';
  id: number;
  sx: number;
  sy: number;
}

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent) => void) | null;
  postMessage: (msg: unknown) => void;
};

let world: World | null = null;

ctx.onmessage = (e: MessageEvent) => {
  const msg = e.data as InitMsg | GenMsg;
  if (msg.type === 'init') {
    world = new World(msg.opts);
    return;
  }
  if (msg.type === 'gen' && world) {
    try {
      const sc = world.getSuperChunk(msg.sx, msg.sy);
      ctx.postMessage({ type: 'sc', id: msg.id, sc });
    } catch (err) {
      ctx.postMessage({ type: 'err', id: msg.id, message: String(err) });
    }
  }
};
