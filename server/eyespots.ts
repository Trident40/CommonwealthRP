/**
 * Commonwealth Frontier RP: what the third eye (server/eye.ts) lights up on besides people.
 *
 *   places      job boards, workstations, safes, chem labs, caravan dispatch, stash lockers and
 *               rentable rooms: the same things G and the commands already use, so every rule of
 *               theirs still applies.
 *   placements  staff only: any placed prop, sign or billboard, with the placement tools.
 */
import { CARAVAN_ROUTES, CHEM_LABS, HEIST_SAFES, ROOMS, STASH } from "../shared/config.js";
import { STATIONS } from "../shared/careers.js";
import { JOB_BOARDS } from "../shared/jobs.js";
import type { EyeSpotDTO, WorldLocation } from "../shared/types.js";
import { useContext } from "./activities.js";
import { resolveLocation } from "./database.js";
import { addEyeSpots, command, type EyeAction } from "./eye.js";
import { all as allPlacements } from "./placement.js";
import { isAdmin, type Session } from "./players.js";

const RANGE = 1600;
/** How close the aim must land to a place's spot (a board or a bench is not a point). */
const AIM_SLACK = 160;

interface Place {
  key: string;
  label: string;
  kind: string;
  locationKey: string;
  r: number;
  actions: () => EyeAction[];
}

const use = (label: string): EyeAction => ({ id: "use", label, run: (s) => useContext(s) });

function places(): Place[] {
  const out: Place[] = [];
  for (const b of JOB_BOARDS) out.push({ key: `board:${b.id}`, label: b.name, kind: "job board", locationKey: b.locationKey, r: AIM_SLACK, actions: () => [use("See the jobs")] });
  for (const st of STATIONS) out.push({ key: `station:${st.id}`, label: st.name, kind: "workstation", locationKey: st.locationKey, r: AIM_SLACK, actions: () => [use("Work here")] });
  for (const safe of HEIST_SAFES) out.push({ key: `safe:${safe.id}`, label: safe.name, kind: "safe", locationKey: safe.locationKey, r: 120, actions: () => [{ ...use("Crack it"), tone: "danger" }] });
  for (const lab of CHEM_LABS) out.push({ key: `lab:${lab.id}`, label: lab.name, kind: "chem lab", locationKey: lab.locationKey, r: AIM_SLACK, actions: () => [use("Cook")] });
  const seenDispatch = new Set<string>();
  for (const route of CARAVAN_ROUTES) {
    if (seenDispatch.has(route.startKey)) continue;
    seenDispatch.add(route.startKey);
    out.push({ key: `caravan:${route.startKey}`, label: "Caravan dispatch", kind: "caravans", locationKey: route.startKey, r: 200, actions: () => [use("See the contracts")] });
  }
  for (const k of STASH.locations) {
    out.push({ key: `stash:${k}`, label: "Stash locker", kind: "stash", locationKey: k, r: AIM_SLACK, actions: () => [{ id: "stash", label: "Open your stash", run: command("/stash") }] });
  }
  ROOMS.list.forEach((room, i) => {
    out.push({
      key: `room:${room.id}`,
      label: room.name,
      kind: "room",
      locationKey: room.locationKey,
      r: AIM_SLACK,
      actions: () => [
        { id: "rent1", label: `Rent for a day (${room.pricePerDay} caps)`, run: command(`/rent ${i + 1} 1`) },
        { id: "rentn", label: "Rent for some days", input: "amount", placeholder: "Days", run: command(`/rent ${i + 1} {amount}`) },
        { id: "room", label: "Your room", run: command("/room") },
      ],
    });
  });
  return out;
}

function spaceMatch(session: Session, space: WorldLocation["space"] | { worldSpace: number } | { interiorCell: number }): boolean {
  const here = session.player.getSpace();
  if (!here) return false;
  if ("interiorCell" in space && space.interiorCell) return here.interiorCell === space.interiorCell;
  return !here.interiorCell && "worldSpace" in space && here.worldSpace === space.worldSpace;
}

function near(session: Session, p: { x: number; y: number; z: number }): boolean {
  const me = session.player.position;
  return Math.hypot(p.x - me.x, p.y - me.y, p.z - me.z) <= RANGE;
}

addEyeSpots({
  spots(session) {
    const out: EyeSpotDTO[] = [];
    for (const place of places()) {
      const loc = resolveLocation(place.locationKey);
      if (!loc || !spaceMatch(session, loc.space) || !near(session, loc.position)) continue;
      // Spots sit about chest high so a look at the thing itself lands on them.
      out.push({ key: place.key, label: place.label, kind: place.kind, x: loc.position.x, y: loc.position.y, z: loc.position.z + 60, r: place.r });
    }
    return out;
  },
  menu(_session, key) {
    const place = places().find((p) => p.key === key);
    if (!place) return null;
    return { title: place.label, subtitle: place.kind, actions: place.actions() };
  },
});

addEyeSpots({
  spots(session) {
    if (!isAdmin(session.player)) return [];
    const out: EyeSpotDTO[] = [];
    for (const p of allPlacements()) {
      if (!spaceMatch(session, p.space) || !near(session, p.position)) continue;
      if (p.image) {
        // The picture itself, where it hangs.
        const fx = Math.sin(p.heading);
        const fy = Math.cos(p.heading);
        out.push({ key: `place:${p.id}`, label: `${p.id} ${p.label || "billboard"}`, kind: "staff: billboard", x: p.position.x + fx * p.image.fwd, y: p.position.y + fy * p.image.fwd, z: p.position.z + p.image.up, r: Math.max(80, Math.max(p.image.w, p.image.h) / 2) });
      }
      out.push({ key: `place:${p.id}`, label: `${p.id} ${p.label || p.kind}`, kind: `staff: ${p.kind}`, x: p.position.x, y: p.position.y, z: p.position.z + 50, r: 110 });
    }
    return out;
  },
  menu(session, key) {
    if (!key.startsWith("place:") || !isAdmin(session.player)) return null;
    const id = key.slice(6);
    const p = allPlacements().find((q) => q.id === id);
    if (!p) return null;
    const actions: EyeAction[] = [
      { id: "edit", label: "Move it (ghost preview)", tone: "staff", run: command(`/editplace ${p.id}`) },
      { id: "here", label: "Move it to where I stand", tone: "staff", run: command(`/moveplace ${p.id}`) },
      { id: "rot", label: "Turn it (degrees)", tone: "staff", input: "amount", placeholder: "Degrees (1-359)", run: command(`/rotplace ${p.id} {amount}`) },
      { id: "pic", label: p.image ? "Change the picture (Imgur link)" : "Hang a picture (Imgur link)", tone: "staff", input: "reason", placeholder: "https://i.imgur.com/....png", run: command(`/billboard ${p.id} {reason}`) },
    ];
    if (p.image) {
      actions.push({ id: "picoff", label: "Take the picture down", tone: "staff", run: command(`/billboard ${p.id} off`) });
      actions.push({ id: "debug", label: "Picture debug", tone: "staff", run: command(`/billboard debug ${p.id}`) });
    }
    actions.push({ id: "del", label: "Delete it (no undo)", tone: "danger", run: command(`/delplace ${p.id}`) });
    return { title: `${p.id} ${p.label || p.kind}`, subtitle: `${p.kind}${p.role ? ` · ${p.role}` : ""}`, actions };
  },
});

export {};
