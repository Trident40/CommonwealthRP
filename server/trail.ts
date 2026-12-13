/**
 * Glue between the route tracker (server/tracking.ts) and navmesh path-finding (server/pathing.ts):
 * keeps each tracking player's current route, decides when to search again (new leg, the player
 * wandered off the route, or they're near the end of one stretch of a far trip), and spends a fixed
 * time budget per tracker tick so 200 players can't stall the server.
 *
 * Staff: /navmesh shows whether the navmesh loaded and how searches are doing; /navmesh here checks
 * the spot you stand on; /navmesh reload reads it again.
 */
import { CHAT_COLORS } from "../shared/config.js";
import type { GuideDTO } from "../shared/types.js";
import { doorsIn, loadNavmesh, locate, navmeshStatus, reloadNavmesh, worldMesh } from "./navmesh.js";
import { clearPathCache, distanceToPath, findPath, pathingStats } from "./pathing.js";
import { addDisconnectHook, chatTo, getSession, type Session } from "./players.js";
import type { CommandRouter } from "./index.js";

export const TRAIL = {
  /** Search again when the player is this far (units) from their route. */
  strayDistance: 450,
  /** ...but not more often than this per player (ms). */
  minRepathMs: 2500,
  /** On a stretch of a far trip, ask for the next stretch this close (units) to its end. */
  nextStretchAt: 3500,
  /** Search time (ms) the tracker may spend per tick (1 s) across all players. */
  tickBudgetMs: 40,
};

interface Route {
  /** The leg it was found for (target and worldspace). */
  key: string;
  points: number[];
  partial: boolean;
  found: boolean;
  /** Nearest segment last time, to search forward from. */
  seg: number;
  at: number;
  reason: string;
  ms: number;
  /** The leg it leads to, for /navmesh route. */
  label: string;
}

/** One log line per worldspace and reason per 10 minutes: why trails fell back to a straight line. */
const logged = new Map<string, number>();
function logFallback(world: number, reason: string, from: number[], to: number[]): void {
  const key = `${world}:${reason}`;
  const now = Date.now();
  if ((logged.get(key) ?? 0) > now - 600_000) return;
  logged.set(key, now);
  console.warn(`[cfrp] navmesh: straight-line trail in worldspace 0x${world.toString(16)}: ${reason} (from ${from.map(Math.round).join(",")} to ${to.map(Math.round).join(",")}). Staff: /navmesh here at both spots.`);
}

const routes = new Map<number, Route>();
let budgetLeft = TRAIL.tickBudgetMs;

/** Call at the start of each tracker tick. */
export function newTick(): void {
  budgetLeft = TRAIL.tickBudgetMs;
}

export function startNavmesh(): void {
  void loadNavmesh();
}

export function forgetRoute(session: Session): void {
  routes.delete(session.id);
}

/**
 * Adds `path` to a leg when the player and the leg's target share an outdoor worldspace and the
 * navmesh is loaded. Leaves the leg as it was (straight trail) otherwise.
 */
export function withPath(session: Session, g: GuideDTO | null, force = false): GuideDTO | null {
  if (!g || g.interiorCell) {
    routes.delete(session.id);
    return g;
  }
  const space = session.player.getSpace();
  if (!space || space.interiorCell || space.worldSpace !== g.worldSpace || !worldMesh(g.worldSpace)) {
    routes.delete(session.id);
    return g;
  }
  const p = session.player.position;
  const key = `${g.worldSpace}:${Math.round(g.x)}:${Math.round(g.y)}:${Math.round(g.z)}`;
  let r = routes.get(session.id);
  let need = !r || r.key !== key;
  const now = Date.now();
  if (r && !need) {
    const near = distanceToPath(r.points, p.x, p.y, Math.max(0, r.seg - 2));
    r.seg = near.seg;
    const n = r.points.length / 3;
    const endD = Math.hypot(r.points[(n - 1) * 3]! - p.x, r.points[(n - 1) * 3 + 1]! - p.y);
    if (now - r.at >= TRAIL.minRepathMs) {
      if (near.d > TRAIL.strayDistance) need = true;
      else if (r.partial && endD < TRAIL.nextStretchAt) need = true;
      else if (!r.found && now - r.at > 10_000) need = true; // off the navmesh earlier: try again now and then
    }
  }
  if (need && (force || budgetLeft > 0)) {
    const res = findPath(g.worldSpace, [p.x, p.y, p.z], [g.x, g.y, g.z]);
    budgetLeft -= Math.max(1, res.ms);
    if (!res.found) logFallback(g.worldSpace, res.reason, [p.x, p.y, p.z], [g.x, g.y, g.z]);
    r = { key, points: res.points, partial: res.partial, found: res.found, seg: 0, at: now, reason: res.reason, ms: res.ms, label: g.label };
    routes.set(session.id, r);
  }
  if (!r || !r.found || r.key !== key) return g;
  return { ...g, path: r.points };
}

addDisconnectHook((session) => {
  routes.delete(session.id);
});

export function initNavmeshCommands(router: CommandRouter): void {
  router.register({
    name: "navmesh",
    usage: "/navmesh [here | route | doors | reload]",
    description: "Route tracker path-finding: whether the game's navmesh loaded, search stats, or a check of the spot you stand on.",
    category: "Admin",
    adminOnly: true,
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const sub = (args[0] ?? "").toLowerCase();
      const say = (text: string): void => chatTo(player, text, CHAT_COLORS.system, "Navmesh");
      if (sub === "reload") {
        clearPathCache();
        routes.clear();
        say("Reading the navmesh again (the server log says when it's done).");
        void reloadNavmesh().then(() => say(`Navmesh: ${navmeshStatus().state}, ${navmeshStatus().detail}.`));
        return;
      }
      if (sub === "route") {
        const session = getSession(player);
        const r = session ? routes.get(session.id) : undefined;
        if (!r) return say("You have no navmesh route right now (not tracking, indoors, or the place is in another area with no known door).");
        const n = r.points.length / 3;
        const p = player.position;
        const near = distanceToPath(r.points, p.x, p.y, 0);
        say(`Route to ${r.label}: ${r.found ? `${n} points${r.partial ? ", first stretch of a far trip" : ""}, found in ${r.ms} ms` : `straight line: ${r.reason}`}.`);
        say(`  You are ${Math.round(near.d)}u from it (segment ${near.seg}). Ends at ${r.points.slice(-3).join(", ")}.`);
        return;
      }
      if (sub === "doors") {
        const sp = player.getSpace();
        if (!sp) return;
        const id = sp.interiorCell || sp.worldSpace;
        const p = player.position;
        const list = doorsIn(id)
          .map((d) => ({ d, dist: Math.hypot(d.x - p.x, d.y - p.y, d.z - p.z) }))
          .sort((a, b) => a.dist - b.dist)
          .slice(0, 6);
        if (!list.length) return say(`No load doors known in this ${sp.interiorCell ? "interior" : "worldspace"} (0x${id.toString(16)}).`);
        say(`Nearest load doors here (0x${id.toString(16)}):`);
        for (const { d, dist } of list) say(`  ${Math.round(dist)}u at ${Math.round(d.x)}, ${Math.round(d.y)}, ${Math.round(d.z)} -> ${d.destSpace ? `${d.destInterior ? "interior" : "worldspace"} 0x${d.destSpace.toString(16)}` : "somewhere not read"}`);
        return;
      }
      if (sub === "here") {
        const sp = player.getSpace();
        if (!sp || sp.interiorCell) return say("Indoors: the tracker leads by straight line inside buildings.");
        const m = worldMesh(sp.worldSpace);
        if (!m) return say(`No navmesh loaded for worldspace 0x${sp.worldSpace.toString(16)}.`);
        const p = player.position;
        const t = locate(m, p.x, p.y, p.z);
        if (t < 0) return say("Off the navmesh here (nothing walkable within 700 units). Routes from here fall back to a straight line.");
        const dz = Math.round(p.z - m.centers[t * 3 + 2]!);
        let links = 0;
        for (let k = 0; k < 3; k++) if (m.links[t * 3 + k]! >= 0) links++;
        return say(`On navmesh triangle ${t} (cell navmesh ${m.region[t]}), ${links} of 3 edges lead on, feet ${dz}u from its centre height.`);
      }
      const st = navmeshStatus();
      const ps = pathingStats();
      say(`Navmesh: ${st.state} (${st.detail}). Files: ${st.files.join(", ") || "none"}. Load doors: ${st.doors} (${st.doorsLinked} linked).`);
      const sp = player.getSpace();
      if (sp) say(`  You are in ${sp.interiorCell ? `interior 0x${sp.interiorCell.toString(16)}` : `worldspace 0x${sp.worldSpace.toString(16)}`}${!sp.interiorCell && !worldMesh(sp.worldSpace) ? " (no navmesh loaded here)" : ""}.`);
      for (const w of st.worlds) say(`  worldspace 0x${w.world.toString(16)}: ${w.triangles.toLocaleString()} triangles, ${w.mb} MB`);
      if (st.state === "ready") say(`  loaded ${st.fromCache ? "from cache" : "from the esm"} in ${(st.ms / 1000).toFixed(1)}s${st.rejected ? `, ${st.rejected} records skipped` : ""}.`);
      say(`Searches: ${ps.searches} (${ps.cacheHits} cached, ${ps.failed} no route), avg ${ps.searches ? (ps.totalMs / ps.searches).toFixed(1) : 0} ms, worst ${ps.maxMs} ms. Players on a route now: ${routes.size}.`);
    },
  });
}
