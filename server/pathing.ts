/**
 * Path-finding over the game's navmesh (server/navmesh.ts): A* across triangles, then the "funnel"
 * pass that pulls the path tight around corners, so it reads as a route rather than a zigzag.
 *
 * Cost control for 150-200 players: one search scratch per worldspace (no allocation per search), a
 * cap on how many triangles one search may open, a small cache of recent answers (many players walk
 * to the same traders from the same spawn), and a time budget per second that server/tracking.ts
 * spends; a player whose turn hasn't come keeps their current trail for another second.
 */
import { heightOn, locate, TRI_DELETED, TRI_PREFERRED, TRI_WATER, worldMesh, type WorldMesh } from "./navmesh.js";

export const PATHING = {
  /** A search that opens more triangles than this gives up (the trail falls back to a straight line). */
  maxExpanded: 250_000,
  /** Over 1 favours the goal: much faster, paths a little less than shortest. */
  heuristicWeight: 1.2,
  /** Extra cost for swimming, and a small discount for roads and paths the level designers marked. */
  waterCost: 4,
  preferredCost: 0.85,
  /** Corners are cut this far (units) inside a doorway or gap, so the trail doesn't hug walls. */
  cornerInset: 40,
  /** Points closer together than this are merged. */
  minSpacing: 60,
  /** Recent answers kept. */
  cacheSize: 400,
  /**
   * Beyond this distance a search first picks the cells to cross (a few thousand nodes) and then
   * only opens triangles in those cells and their neighbours, so a cross-map trip stays cheap.
   */
  corridorBeyond: 12_000,
  /** Cells either side of the cell route that the triangle search may also use. */
  corridorWidth: 1,
  /**
   * A far trip is searched this far (units along the cell route) at a time: the trail only shows the
   * next few thousand units anyway, and the tracker asks for the next stretch as the player nears the
   * end of this one. Keeps every search small however far the place is.
   */
  horizon: 20_000,
};

export interface PathResult {
  /** x, y, z per point, start to goal. */
  points: number[];
  /** True when both ends were on the navmesh and joined; false: a straight-line stand-in. */
  found: boolean;
  /** True when this is only the next stretch of a far trip (ask again near its end). */
  partial: boolean;
  /** Why no route was found (for the log and /navmesh route). Empty when found. */
  reason: string;
  /** Triangles opened (for /navmesh stats). */
  expanded: number;
  ms: number;
}

interface Scratch {
  allowed: Uint32Array;
  rg: Float32Array;
  rparent: Int32Array;
  rstamp: Uint32Array;
  rclosed: Uint32Array;
  g: Float32Array;
  parent: Int32Array;
  stamp: Uint32Array;
  closed: Uint32Array;
  gen: number;
  heapNode: Int32Array;
  heapF: Float32Array;
}

const scratch = new Map<number, Scratch>();
function scratchFor(m: WorldMesh): Scratch {
  const n = m.flags.length;
  let s = scratch.get(m.world);
  if (!s || s.g.length !== n) {
    const nr = m.regionCenters.length / 3;
    s = {
      allowed: new Uint32Array(nr),
      rg: new Float32Array(nr),
      rparent: new Int32Array(nr),
      rstamp: new Uint32Array(nr),
      rclosed: new Uint32Array(nr),
      g: new Float32Array(n),
      parent: new Int32Array(n),
      stamp: new Uint32Array(n),
      closed: new Uint32Array(n),
      gen: 0,
      heapNode: new Int32Array(1024),
      heapF: new Float32Array(1024),
    };
    scratch.set(m.world, s);
  }
  return s;
}

const stats = { searches: 0, cacheHits: 0, totalMs: 0, maxMs: 0, failed: 0 };
export function pathingStats(): typeof stats {
  return stats;
}

// Small LRU of recent answers, by (world, start triangle, goal triangle).
const cache = new Map<string, { tris: Int32Array | null; partial: boolean }>();

function remember(key: string, tris: Int32Array | null, partial: boolean): void {
  cache.set(key, { tris, partial });
  if (cache.size > PATHING.cacheSize) cache.delete(cache.keys().next().value as string);
}

export function clearPathCache(): void {
  cache.clear();
  scratch.clear();
}

function nextGen(s: Scratch): number {
  s.gen = (s.gen + 1) >>> 0;
  if (s.gen === 0) {
    s.stamp.fill(0);
    s.closed.fill(0);
    s.rstamp.fill(0);
    s.rclosed.fill(0);
    s.allowed.fill(0);
    s.gen = 1;
  }
  return s.gen;
}

/** Binary heap over the scratch's arrays. */
function makeHeap(s: Scratch): { push(node: number, f: number): void; pop(): number; size(): number } {
  let size = 0;
  return {
    size: () => size,
    push(node, f) {
      if (size === s.heapNode.length) {
        const hn = new Int32Array(size * 2);
        hn.set(s.heapNode);
        const hf = new Float32Array(size * 2);
        hf.set(s.heapF);
        s.heapNode = hn;
        s.heapF = hf;
      }
      let i = size++;
      const hn = s.heapNode, hf = s.heapF;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (hf[p]! <= f) break;
        hn[i] = hn[p]!;
        hf[i] = hf[p]!;
        i = p;
      }
      hn[i] = node;
      hf[i] = f;
    },
    pop() {
      const hn = s.heapNode, hf = s.heapF;
      const top = hn[0]!;
      const lastN = hn[--size]!;
      const lastF = hf[size]!;
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= size) break;
        if (c + 1 < size && hf[c + 1]! < hf[c]!) c++;
        if (hf[c]! >= lastF) break;
        hn[i] = hn[c]!;
        hf[i] = hf[c]!;
        i = c;
      }
      hn[i] = lastN;
      hf[i] = lastF;
      return top;
    },
  };
}

/**
 * A* over cells (regions). Marks the cells on the first `horizon` units of the route, and `width`
 * rings around them, as allowed (s.allowed[r] === gen). Returns the last cell marked on the route
 * (the goal's own cell when the whole route fits), or -1 when no cell route exists.
 */
function corridor(m: WorldMesh, s: Scratch, gen: number, from: number, to: number): number {
  const rc = m.regionCenters;
  const heap = makeHeap(s);
  const gx = rc[to * 3]!, gy = rc[to * 3 + 1]!;
  s.rstamp[from] = gen;
  s.rg[from] = 0;
  s.rparent[from] = -1;
  heap.push(from, 0);
  while (heap.size() > 0) {
    const r = heap.pop();
    if (s.rclosed[r] === gen) continue;
    s.rclosed[r] = gen;
    if (r === to) break;
    const rx = rc[r * 3]!, ry = rc[r * 3 + 1]!;
    for (let i = m.regionStart[r]!; i < m.regionStart[r + 1]!; i++) {
      const n = m.regionItems[i]!;
      if (s.rclosed[n] === gen) continue;
      const g = s.rg[r]! + Math.hypot(rc[n * 3]! - rx, rc[n * 3 + 1]! - ry);
      if (s.rstamp[n] === gen && g >= s.rg[n]!) continue;
      s.rstamp[n] = gen;
      s.rg[n] = g;
      s.rparent[n] = r;
      heap.push(n, g + Math.hypot(gx - rc[n * 3]!, gy - rc[n * 3 + 1]!));
    }
  }
  if (s.rclosed[to] !== gen) return -1;
  const route: number[] = [];
  for (let r = to; r >= 0; r = s.rparent[r]!) route.push(r);
  route.reverse();
  let ring: number[] = [];
  let last = from;
  for (const r of route) {
    s.allowed[r] = gen;
    ring.push(r);
    last = r;
    if (s.rg[r]! > PATHING.horizon) break;
  }
  for (let w = 0; w < PATHING.corridorWidth; w++) {
    const next: number[] = [];
    for (const r of ring) {
      for (let i = m.regionStart[r]!; i < m.regionStart[r + 1]!; i++) {
        const n = m.regionItems[i]!;
        if (s.allowed[n] !== gen) {
          s.allowed[n] = gen;
          next.push(n);
        }
      }
    }
    ring = next;
  }
  return last;
}

/** The triangle of region r nearest its centre that links onward (a stand-in goal for a stretch). */
function regionAnchor(m: WorldMesh, r: number): number {
  let best = -1, bd = Infinity;
  const x = m.regionCenters[r * 3]!, y = m.regionCenters[r * 3 + 1]!;
  for (let t = m.regionFirst[r]!; t < m.regionFirst[r + 1]!; t++) {
    if (m.flags[t]! & TRI_DELETED) continue;
    if (m.links[t * 3]! < 0 && m.links[t * 3 + 1]! < 0 && m.links[t * 3 + 2]! < 0) continue;
    const d = Math.hypot(m.centers[t * 3]! - x, m.centers[t * 3 + 1]! - y);
    if (d < bd) {
      bd = d;
      best = t;
    }
  }
  return best;
}

/** A* over triangles. Returns the triangle chain start..goal, or null. */
function search(m: WorldMesh, start: number, goalTri: number, counter: { expanded: number; partial: boolean }, useCorridor: boolean, weight = PATHING.heuristicWeight): Int32Array | null {
  const s = scratchFor(m);
  const gen = nextGen(s);
  let goal = goalTri;
  let limit = false;
  if (useCorridor) {
    const stop = corridor(m, s, gen, m.region[start]!, m.region[goalTri]!);
    limit = stop >= 0;
    if (stop >= 0 && stop !== m.region[goalTri]) {
      const anchor = regionAnchor(m, stop);
      if (anchor >= 0) {
        goal = anchor;
        counter.partial = true;
      }
    }
  }
  const cx = m.centers;
  const gx = cx[goal * 3]!, gy = cx[goal * 3 + 1]!, gz = cx[goal * 3 + 2]!;
  const w = weight;
  const heap = makeHeap(s);
  const push = heap.push;
  const pop = heap.pop;
  s.stamp[start] = gen;
  s.g[start] = 0;
  s.parent[start] = -1;
  push(start, 0);
  while (heap.size() > 0) {
    const t = pop();
    if (s.closed[t] === gen) continue;
    s.closed[t] = gen;
    if (t === goal) break;
    if (++counter.expanded > PATHING.maxExpanded) return null;
    const tx = cx[t * 3]!, ty = cx[t * 3 + 1]!, tz = cx[t * 3 + 2]!;
    const gt = s.g[t]!;
    for (let k = 0; k < 3; k++) {
      const n = m.links[t * 3 + k]!;
      if (n < 0 || s.closed[n] === gen) continue;
      if (limit && s.allowed[m.region[n]!] !== gen) continue;
      const fl = m.flags[n]!;
      if (fl & TRI_DELETED) continue;
      const nx = cx[n * 3]!, ny = cx[n * 3 + 1]!, nz = cx[n * 3 + 2]!;
      let step = Math.hypot(nx - tx, ny - ty, (nz - tz) * 1.5);
      if (fl & TRI_WATER) step *= PATHING.waterCost;
      else if (fl & TRI_PREFERRED) step *= PATHING.preferredCost;
      const g = gt + step;
      if (s.stamp[n] === gen && g >= s.g[n]!) continue;
      s.stamp[n] = gen;
      s.g[n] = g;
      s.parent[n] = t;
      push(n, g + w * Math.hypot(gx - nx, gy - ny, gz - nz));
    }
  }
  if (s.closed[goal] !== gen) return null;
  const chain: number[] = [];
  for (let t = goal; t >= 0; t = s.parent[t]!) chain.push(t);
  return Int32Array.from(chain.reverse());
}

type P = [number, number, number];

function vert(m: WorldMesh, v: number): P {
  return [m.verts[v * 3]!, m.verts[v * 3 + 1]!, m.verts[v * 3 + 2]!];
}

/** Twice the signed area of (a, b, c) on the ground plane: > 0 when c is left of a->b. */
function cross(a: P, b: P, c: P): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function same(a: P, b: P): boolean {
  return Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01;
}

/** The shared edge from triangle a into b, as [left, right] seen walking from a to b. */
function portal(m: WorldMesh, a: number, b: number): [P, P] | null {
  for (let k = 0; k < 3; k++) {
    if (m.links[a * 3 + k] !== b) continue;
    let p = vert(m, m.tris[a * 3 + k]!);
    let q = vert(m, m.tris[a * 3 + ((k + 1) % 3)]!);
    // Pull both ends in a little.
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const inset = Math.min(PATHING.cornerInset, len * 0.3);
    if (len > 0.01) {
      const ux = (q[0] - p[0]) / len, uy = (q[1] - p[1]) / len;
      p = [p[0] + ux * inset, p[1] + uy * inset, p[2]];
      q = [q[0] - ux * inset, q[1] - uy * inset, q[2]];
    }
    const c: P = [m.centers[a * 3]!, m.centers[a * 3 + 1]!, m.centers[a * 3 + 2]!];
    // From a's centre, the left end is the one counter-clockwise.
    return cross(c, p, q) > 0 ? [q, p] : [p, q];
  }
  return null;
}

/** Simple stupid funnel: the shortest line through the chain of portals. */
function funnel(start: P, goal: P, portals: [P, P][]): P[] {
  const all: [P, P][] = [[start, start], ...portals, [goal, goal]];
  const out: P[] = [start];
  let apex = start, left = start, right = start;
  let apexI = 0, leftI = 0, rightI = 0;
  for (let i = 1; i < all.length; i++) {
    const [l, r] = all[i]!;
    // Tighten the right side.
    if (cross(apex, right, r) >= 0) {
      if (same(apex, right) || cross(apex, left, r) < 0) {
        right = r;
        rightI = i;
      } else {
        out.push(left);
        apex = left;
        apexI = leftI;
        right = left = apex;
        rightI = leftI = apexI;
        i = apexI;
        continue;
      }
    }
    // Tighten the left side.
    if (cross(apex, left, l) <= 0) {
      if (same(apex, left) || cross(apex, right, l) > 0) {
        left = l;
        leftI = i;
      } else {
        out.push(right);
        apex = right;
        apexI = rightI;
        left = right = apex;
        leftI = rightI = apexI;
        i = apexI;
        continue;
      }
    }
  }
  if (!same(out[out.length - 1]!, goal)) out.push(goal);
  return out;
}

/**
 * Long straight runs over hills: add points along the chain's own heights so the trail's height hint
 * follows the ground (the client still drops every chevron onto the ground itself).
 */
function densify(m: WorldMesh, pts: P[], chain: Int32Array): P[] {
  const out: P[] = [];
  let ci = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    out.push(a);
    const b = pts[i + 1];
    if (!b) break;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.floor(len / 600);
    for (let k = 1; k <= n; k++) {
      const x = a[0] + ((b[0] - a[0]) * k) / (n + 1);
      const y = a[1] + ((b[1] - a[1]) * k) / (n + 1);
      // Walk the chain forward to the triangle nearest this point.
      let best = ci, bd = Infinity;
      for (let j = ci; j < Math.min(chain.length, ci + 200); j++) {
        const t = chain[j]!;
        const d = Math.hypot(m.centers[t * 3]! - x, m.centers[t * 3 + 1]! - y);
        if (d < bd) {
          bd = d;
          best = j;
        }
      }
      ci = best;
      out.push([x, y, heightOn(m, chain[best]!, x, y)]);
    }
  }
  return out;
}

function simplify(pts: P[]): number[] {
  const out: number[] = [];
  let last: P | null = null;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const isEnd = i === pts.length - 1;
    if (last && !isEnd && Math.hypot(p[0] - last[0], p[1] - last[1]) < PATHING.minSpacing) continue;
    out.push(Math.round(p[0]), Math.round(p[1]), Math.round(p[2]));
    last = p;
  }
  return out;
}

function straight(from: P, to: P, ms: number, reason: string, expanded = 0): PathResult {
  return { points: [from, to].flatMap((p) => p.map(Math.round)), found: false, partial: false, reason, expanded, ms };
}

/** A walkable route from `from` to `to` in a worldspace. Falls back to a straight line, never throws. */
export function findPath(world: number, from: P, to: P): PathResult {
  const t0 = Date.now();
  const m = worldMesh(world);
  if (!m) return straight(from, to, 0, `no navmesh loaded for worldspace 0x${world.toString(16)}`);
  const a = locate(m, from[0], from[1], from[2]);
  const b = locate(m, to[0], to[1], to[2]);
  if (a < 0 || b < 0) {
    const which = a < 0 && b < 0 ? "both ends are" : a < 0 ? "the player is" : "the target is";
    return straight(from, to, Date.now() - t0, `${which} off the navmesh (nothing walkable within 700 units)`);
  }
  const key = `${world}:${a}:${b}`;
  let chain: Int32Array | null;
  let expanded = 0;
  let partial = false;
  const hit = cache.get(key);
  if (hit) {
    stats.cacheHits++;
    cache.delete(key);
    cache.set(key, hit);
    chain = hit.tris;
    partial = hit.partial;
  } else {
    const counter = { expanded: 0, partial: false };
    const far = Math.hypot(to[0] - from[0], to[1] - from[1]) > PATHING.corridorBeyond;
    chain = a === b ? Int32Array.of(a) : search(m, a, b, counter, far);
    // The cell route can miss a way that exists (a cell joined to the next only through a part that
    // doesn't reach): try once more over everything, greedier.
    if (!chain && far && counter.expanded < PATHING.maxExpanded) {
      counter.partial = false;
      chain = search(m, a, b, counter, false, 2);
    }
    expanded = counter.expanded;
    partial = !!chain && counter.partial;
    remember(key, chain, partial);
    stats.searches++;
  }
  if (!chain) {
    stats.failed++;
    return straight(from, to, Date.now() - t0, expanded > PATHING.maxExpanded ? "search too big" : "no walkable connection between them", expanded);
  }
  const portals: [P, P][] = [];
  for (let i = 0; i + 1 < chain.length; i++) {
    const p = portal(m, chain[i]!, chain[i + 1]!);
    if (p) portals.push(p);
  }
  const last = chain[chain.length - 1]!;
  const end: P = partial ? [m.centers[last * 3]!, m.centers[last * 3 + 1]!, m.centers[last * 3 + 2]!] : to;
  const pts = densify(m, funnel(from, end, portals), chain);
  const ms = Date.now() - t0;
  stats.totalMs += ms;
  stats.maxMs = Math.max(stats.maxMs, ms);
  return { points: simplify(pts), found: true, partial, reason: "", expanded, ms };
}

/** How far (ground distance) a point is from a path, and the index of the nearest segment. */
export function distanceToPath(points: number[], x: number, y: number, fromSeg = 0): { d: number; seg: number } {
  let best = Infinity;
  let seg = fromSeg;
  const n = points.length / 3;
  for (let i = Math.max(0, fromSeg); i + 1 < n; i++) {
    const ax = points[i * 3]!, ay = points[i * 3 + 1]!;
    const bx = points[i * 3 + 3]!, by = points[i * 3 + 4]!;
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    const d = Math.hypot(ax + dx * t - x, ay + dy * t - y);
    if (d < best) {
      best = d;
      seg = i;
    }
  }
  if (n === 1) best = Math.hypot(points[0]! - x, points[1]! - y);
  return { d: best, seg };
}

export const __test = { funnel, search };
