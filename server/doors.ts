/**
 * Which door to head for when the place you're tracking is in another area: out of a building,
 * out of Diamond City into the Commonwealth, or through several (a back room, the market, the gate).
 *
 * The doors are the game's own load doors, read from the esm with the navmesh (server/navmesh.ts):
 * each knows where it stands and where it puts you. A search over them (Dijkstra; walking distance as
 * the crow flies, plus a small cost per door so fewer doors win a close call) picks the whole chain,
 * and the tracker leads to its first door. When the player comes out the other side, it asks again.
 */
import { allDoors, doorsIn, navmeshStatus, type LoadDoor } from "./navmesh.js";

export const DOOR_ROUTING = {
  /** Extra cost (units) per door, so a route through fewer doors wins a close call. */
  doorCost: 800,
  /** A search gives up after this many steps. */
  maxSteps: 30_000,
  cacheSize: 300,
};

export interface Here {
  worldSpace: number;
  interiorCell: number;
}

const spaceId = (h: Here): number => (h.interiorCell ? h.interiorCell : h.worldSpace);
const dist = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): number => Math.hypot(ax - bx, ay - by, az - bz);

const cache = new Map<string, LoadDoor | null>();
let indexOf = new Map<LoadDoor, number>();
let indexedFrom: LoadDoor[] | null = null;

function index(): LoadDoor[] {
  const all = allDoors();
  if (indexedFrom !== all) {
    indexedFrom = all;
    indexOf = new Map(all.map((d, i) => [d, i]));
    cache.clear();
  }
  return all;
}

/**
 * The first door on the way from `here` (at x, y, z) to `target` (a space and a point), or null when
 * no chain of known doors joins them (or the doors weren't read).
 */
export function firstDoorTowards(here: Here, x: number, y: number, z: number, targetSpace: number, tx: number, ty: number, tz: number): LoadDoor | null {
  if (navmeshStatus().state !== "ready") return null;
  const all = index();
  if (!all.length) return null;
  const from = spaceId(here);
  if (from === targetSpace) return null;
  const key = `${from}:${Math.round(x / 1024)}:${Math.round(y / 1024)}:${targetSpace}:${Math.round(tx / 512)}:${Math.round(ty / 512)}`;
  if (cache.has(key)) return cache.get(key)!;

  const n = all.length;
  const g = new Float64Array(n + 1).fill(Infinity);
  const parent = new Int32Array(n + 1).fill(-1);
  const done = new Uint8Array(n + 1);
  const GOAL = n;
  // A plain binary heap of [cost, node].
  const heap: [number, number][] = [];
  const push = (c: number, node: number): void => {
    heap.push([c, node]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p]![0] <= c) break;
      [heap[p], heap[i]] = [heap[i]!, heap[p]!];
      i = p;
    }
  };
  const pop = (): [number, number] => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= heap.length) break;
        if (c + 1 < heap.length && heap[c + 1]![0] < heap[c]![0]) c++;
        if (heap[c]![0] >= heap[i]![0]) break;
        [heap[c], heap[i]] = [heap[i]!, heap[c]!];
        i = c;
      }
    }
    return top;
  };
  const relax = (node: number, cost: number, via: number): void => {
    if (cost < g[node]!) {
      g[node] = cost;
      parent[node] = via;
      push(cost, node);
    }
  };

  for (const d of doorsIn(from)) {
    if (!d.destSpace) continue;
    relax(indexOf.get(d)!, dist(x, y, z, d.x, d.y, d.z) + DOOR_ROUTING.doorCost, -1);
  }
  let steps = 0;
  while (heap.length && steps++ < DOOR_ROUTING.maxSteps) {
    const [c, node] = pop();
    if (done[node] || c > g[node]!) continue;
    done[node] = 1;
    if (node === GOAL) break;
    const d = all[node]!;
    if (d.destSpace === targetSpace) relax(GOAL, c + dist(d.dx, d.dy, d.dz, tx, ty, tz), node);
    for (const e of doorsIn(d.destSpace)) {
      if (!e.destSpace || e.ref === d.destRef) continue; // not straight back out the door we came in
      const ei = indexOf.get(e)!;
      if (done[ei]) continue;
      relax(ei, c + dist(d.dx, d.dy, d.dz, e.x, e.y, e.z) + DOOR_ROUTING.doorCost, node);
    }
  }
  let first: LoadDoor | null = null;
  if (done[GOAL]) {
    let node = parent[GOAL]!;
    while (node >= 0 && parent[node]! >= 0) node = parent[node]!;
    first = node >= 0 ? all[node]! : null;
  }
  cache.set(key, first);
  if (cache.size > DOOR_ROUTING.cacheSize) cache.delete(cache.keys().next().value as string);
  return first;
}

/** What to call a door on the trail, by where it leads. */
export function doorLabel(d: LoadDoor, names: { world: number; name: string }[]): string {
  if (d.destInterior) return d.interior ? "Door" : "Doorway";
  const to = names.find((n) => n.world === d.destSpace);
  if (d.interior) return to ? `Way out (${to.name})` : "Way out";
  return to ? `Way to ${to.name}` : "Gate";
}
