/**
 * Waypoints: /track and the MAP tab lead a player to a trader, workstation, job board, clinic,
 * stash, their rented room or their career quest. The server picks the leg (the place itself, or the
 * doorway into its area first) and sends it as `cfrp:guide`; the client (client/guide.ts) puts a quest
 * marker on the compass and map and draws a trail of chevrons on the ground, from the game camera's
 * own projection. The beacon on the place (a column of light with its name and distance) is drawn
 * by the game itself (server/worldtext.ts). The server watches for arrival and switches it off.
 *
 *   /track <name>   /track off   /track (opens the MAP tab)
 */
import { CLINICS, COMMONWEALTH, DIAMOND_CITY_WORLD, STASH, TRACKING } from "../shared/config.js";
import { STATIONS, CAREERS } from "../shared/careers.js";
import { JOB_BOARDS } from "../shared/jobs.js";
import { VENDORS } from "../shared/vendors.js";
import type { GuideDTO, TrackStateDTO, WorldLocation } from "../shared/types.js";
import { resolveLocation } from "./database.js";
import { addDisconnectHook, allSessions, getSession, handleClient, notify, send, type Session } from "./players.js";
import { questPlaces } from "./careers.js";
import { myRoom } from "./rooms.js";
import { forgetRoute, initNavmeshCommands, newTick, startNavmesh, withPath } from "./trail.js";
import { doorLabel, firstDoorTowards } from "./doors.js";
import type { CommandRouter } from "./index.js";
import { refreshBeacon, setBeacon } from "./worldtext.js";

/** Sends the leg to the client (compass marker and trail) and stands the game-drawn beacon on it. */
function guideTo(session: Session, g: GuideDTO | null): void {
  send(session.player, "cfrp:guide", g);
  setBeacon(session, g);
}

interface Dest {
  id: string;
  group: string;
  label: string;
  key: string;
}

interface Tracked {
  id: string;
  label: string;
  /** JSON of the last leg sent, to send only changes. */
  sent: string;
}

const tracked = new Map<number, Tracked>();

function areaName(space: WorldLocation["space"] | { worldSpace: number; interiorCell: number } | null): string {
  if (!space) return "elsewhere";
  if ("interiorCell" in space && space.interiorCell) return "indoors";
  const ws = "worldSpace" in space ? space.worldSpace : 0;
  if (ws === DIAMOND_CITY_WORLD) return "Diamond City";
  if (ws === COMMONWEALTH) return "the Commonwealth";
  return "elsewhere";
}

function title(s: string): string {
  return s.replace(/[_.]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Everything this player can be led to, grouped for the MAP tab. */
function destinations(session: Session): Dest[] {
  const out: Dest[] = [];
  for (const q of questPlaces(session)) out.push({ id: `quest:${q.key}`, group: "Your quest", label: q.label, key: q.key });
  const room = myRoom(session);
  if (room) out.push({ id: "room", group: "Your quest", label: `Your room: ${room.name}`, key: room.locationKey });
  for (const v of VENDORS) out.push({ id: `vendor:${v.id}`, group: "Traders", label: `${v.trade} (${v.name}, ${v.hub})`, key: v.locationKey });
  for (const b of JOB_BOARDS) out.push({ id: `board:${b.id}`, group: "Job boards", label: b.name, key: b.locationKey });
  for (const c of CLINICS) out.push({ id: `clinic:${c.id}`, group: "Clinics and stashes", label: c.name, key: c.locationKey });
  for (const k of STASH.locations) out.push({ id: `stash:${k}`, group: "Clinics and stashes", label: `Stash locker, ${title(k.replace(/^stash\./, ""))}`, key: k });
  for (const s of STATIONS) out.push({ id: `station:${s.id}`, group: "Workstations", label: `${s.name} (${CAREERS[s.career].name})`, key: s.locationKey });
  return out;
}

function spaceOf(player: Player): { worldSpace: number; interiorCell: number } | null {
  const s = player.getSpace();
  return s ? { worldSpace: s.worldSpace, interiorCell: s.interiorCell } : null;
}

function sameSpace(a: { worldSpace: number; interiorCell: number } | null, b: WorldLocation["space"]): boolean {
  if (!a) return false;
  if ("interiorCell" in b) return a.interiorCell === b.interiorCell;
  return !a.interiorCell && a.worldSpace === b.worldSpace;
}

function distanceTo(player: Player, loc: WorldLocation): number | null {
  if (!sameSpace(spaceOf(player), loc.space)) return null;
  const p = player.position;
  return Math.round(Math.hypot(p.x - loc.position.x, p.y - loc.position.y, p.z - loc.position.z));
}

function find(session: Session, id: string): { dest: Dest; loc: WorldLocation } | null {
  const all = destinations(session);
  let dest = all.find((d) => d.id === id);
  if (!dest && id === "quest") {
    // The nearest unfinished quest place.
    const quests = all.filter((d) => d.id.startsWith("quest:"));
    let best: { d: Dest; n: number } | null = null;
    for (const d of quests) {
      const loc = resolveLocation(d.key);
      const n = loc ? distanceTo(session.player, loc) ?? 1e9 : 1e12;
      if (!best || n < best.n) best = { d, n };
    }
    dest = best?.d;
  }
  if (!dest) return null;
  const loc = resolveLocation(dest.key);
  return loc ? { dest, loc } : null;
}

/** The leg to draw now: the place, or the doorway into its area. Null: no way to lead them there. */
function leg(session: Session, t: Tracked): GuideDTO | null {
  const found = find(session, t.id);
  if (!found) return null;
  const { loc } = found;
  const here = spaceOf(session.player);
  if (!here) return null;
  const to = (l: WorldLocation, label: string, final: boolean): GuideDTO => ({
    id: t.id,
    label,
    x: l.position.x,
    y: l.position.y,
    z: l.position.z,
    worldSpace: "worldSpace" in l.space ? l.space.worldSpace : 0,
    interiorCell: "interiorCell" in l.space ? l.space.interiorCell : 0,
    final,
  });
  if (sameSpace(here, loc.space)) return to(loc, t.label, true);
  // Another area: the game's own load doors (server/doors.ts) pick the way out, or in.
  const targetSpace = "interiorCell" in loc.space ? loc.space.interiorCell : loc.space.worldSpace;
  const p = session.player.position;
  const door = firstDoorTowards(here, p.x, p.y, p.z, targetSpace, loc.position.x, loc.position.y, loc.position.z);
  if (door) {
    const names = [
      { world: COMMONWEALTH, name: "the Commonwealth" },
      { world: DIAMOND_CITY_WORLD, name: "Diamond City" },
    ];
    return to(
      { position: { x: door.x, y: door.y, z: door.z }, heading: 0, space: door.interior ? { interiorCell: door.space } : { worldSpace: door.space } } as WorldLocation,
      `${doorLabel(door, names)} (to ${t.label})`,
      false,
    );
  }
  if (here.interiorCell || "interiorCell" in loc.space) return null;
  const gate = TRACKING.gateways.find((g) => g.from === here.worldSpace && g.to === (loc.space as { worldSpace: number }).worldSpace);
  const gateLoc = gate ? resolveLocation(gate.key) : null;
  if (!gate || !gateLoc || !sameSpace(here, gateLoc.space)) return null;
  return to(gateLoc, `${gate.label} (to ${t.label})`, false);
}

function push(session: Session, t: Tracked | undefined, force = false): void {
  // withPath (server/trail.ts) adds the navmesh route when there is one.
  const g = t ? withPath(session, leg(session, t), force) : null;
  const json = JSON.stringify(g);
  if (t && t.sent === json) return;
  if (t) t.sent = json;
  guideTo(session, g);
}

export function trackState(session: Session): TrackStateDTO {
  const t = tracked.get(session.id);
  const groups = new Map<string, TrackStateDTO["groups"][number]>();
  for (const d of destinations(session)) {
    const loc = resolveLocation(d.key);
    if (!loc) continue;
    const g = groups.get(d.group) ?? { name: d.group, items: [] };
    const distance = distanceTo(session.player, loc);
    g.items.push({ id: d.id, label: d.label, distance, area: distance === null ? areaName(loc.space) : null });
    groups.set(d.group, g);
  }
  for (const g of groups.values()) g.items.sort((a, b) => (a.distance ?? 1e12) - (b.distance ?? 1e12));
  return { tracking: t ? { id: t.id, label: t.label } : null, groups: [...groups.values()] };
}

export function sendTrack(session: Session): void {
  if (session.characterLoaded) send(session.player, "cfrp:track", trackState(session));
}

export function stopTracking(session: Session, quiet = true): void {
  if (!tracked.delete(session.id)) return;
  forgetRoute(session);
  guideTo(session, null);
  if (!quiet) notify(session.player, "Waypoint cleared.", "info");
  sendTrack(session);
}

/** Starts leading a player to a destination id (MAP tab ids, or "quest"). False: unknown here. */
export function startTracking(session: Session, id: string): boolean {
  const found = find(session, id);
  if (!found) return false;
  const t: Tracked = { id: found.dest.id, label: found.dest.label, sent: "" };
  tracked.set(session.id, t);
  push(session, t, true);
  const d = distanceTo(session.player, found.loc);
  const g = leg(session, t);
  notify(
    session.player,
    g ? `Tracking ${t.label}${d !== null ? ` (${d}u)` : g.final ? "" : `, through ${g.label.split(" (")[0]}`}. Follow the chevrons.` : `Tracking ${t.label}. It's ${areaName(found.loc.space)}: head there and the trail picks up.`,
    "info",
  );
  sendTrack(session);
  return true;
}

let timer: ReturnType<typeof setInterval> | null = null;

function tick(): void {
  newTick();
  for (const session of allSessions()) {
    const t = tracked.get(session.id);
    if (!t) continue;
    if (!session.characterLoaded) {
      tracked.delete(session.id);
      continue;
    }
    const found = find(session, t.id);
    if (!found) {
      // A quest step got done, or the room lease ran out.
      tracked.delete(session.id);
      guideTo(session, null);
      notify(session.player, `${t.label} is no longer on your list. Waypoint cleared.`, "info");
      continue;
    }
    const d = distanceTo(session.player, found.loc);
    if (d !== null && d <= TRACKING.arriveRadius) {
      tracked.delete(session.id);
      guideTo(session, null);
      notify(session.player, `You've arrived: ${t.label}.`, "success");
      continue;
    }
    push(session, t);
    refreshBeacon(session);
  }
}

export function start(): void {
  startNavmesh();
  if (timer === null) timer = setInterval(tick, 1000);
}

export function stop(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
  tracked.clear();
}

addDisconnectHook((session) => {
  tracked.delete(session.id);
});

export function init(router: CommandRouter): void {
  initNavmeshCommands(router);
  handleClient("cfrp:track:set", 300, (session, payload) => {
    const id = (payload as { id?: unknown } | null)?.id;
    if (id === null) return stopTracking(session, false);
    if (typeof id !== "string" || id.length > 80) return;
    if (!startTracking(session, id)) notify(session.player, "Can't find that place.", "warning");
  });

  router.register({
    name: "track",
    aliases: ["waypoint", "nav"],
    usage: "/track [name | quest | off]",
    description: "Lead you to a trader, workstation, job board, clinic, your room or your quest. No name opens the MAP tab.",
    category: "General",
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const q = args.join(" ").trim().toLowerCase();
      if (!q) {
        sendTrack(session);
        send(player, "cfrp:ui:open", { tab: "map" });
        return;
      }
      if (q === "off" || q === "stop" || q === "clear") return stopTracking(session, false);
      if (q === "quest") {
        if (!startTracking(session, "quest")) notify(player, "Your career quest has nowhere to go right now.", "warning");
        return;
      }
      const all = destinations(session);
      const hit = all.find((d) => d.label.toLowerCase() === q) ?? all.find((d) => d.label.toLowerCase().includes(q)) ?? all.find((d) => d.id.toLowerCase().includes(q));
      if (!hit || !startTracking(session, hit.id)) notify(player, `Nothing called "${q}". /track alone opens the MAP list.`, "warning");
    },
  });
}
