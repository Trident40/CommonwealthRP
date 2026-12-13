/**
 * Police stations on the third eye (ALT): the terminal, the armoury and the uniform locker, for
 * lawmen and staff. Kept apart from server/police.ts because eye.ts imports factions.ts, which
 * imports police.ts: registering from there would be an import cycle.
 */
import { POLICE } from "../shared/police.js";
import type { EyeSpotDTO } from "../shared/types.js";
import { resolveLocation } from "./database.js";
import { addEyeSpots, command } from "./eye.js";
import { lawmanOrStaff } from "./police.js";

const RANGE = 1600;

addEyeSpots({
  spots(session) {
    if (!lawmanOrStaff(session)) return [];
    const here = session.player.getSpace();
    const me = session.player.position;
    const out: EyeSpotDTO[] = [];
    for (const station of POLICE.stations) {
      const loc = resolveLocation(station.key);
      if (!loc || !here) continue;
      const space = loc.space as { worldSpace?: number; interiorCell?: number };
      const same = space.interiorCell ? here.interiorCell === space.interiorCell : !here.interiorCell && here.worldSpace === space.worldSpace;
      if (!same) continue;
      if (Math.hypot(loc.position.x - me.x, loc.position.y - me.y, loc.position.z - me.z) > RANGE) continue;
      out.push({ key: `police:${station.key}`, label: station.name, kind: "police station", x: loc.position.x, y: loc.position.y, z: loc.position.z + 60, r: 160 });
    }
    return out;
  },
  menu(session, key) {
    if (!key.startsWith("police:") || !lawmanOrStaff(session)) return null;
    const station = POLICE.stations.find((s) => `police:${s.key}` === key);
    if (!station) return null;
    return {
      title: station.name,
      subtitle: "police station",
      actions: [
        { id: "mdt", label: "Police terminal (records)", run: command("/mdt") },
        { id: "armoury", label: "Armoury", run: command("/armoury") },
        { id: "uniform", label: "Uniform locker", run: command("/uniform") },
        { id: "duty", label: "Clock on / off (/duty)", run: command("/duty") },
      ],
    };
  },
});

export {};
