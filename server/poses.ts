/**
 * Commonwealth Frontier RP: poses. A cuffed player is put in the bound-hands captive pose (the one
 * raider camps' prisoners use, hands tied behind the back) with a base-game idle
 * (Player.playIdle, seen by everyone around), replayed every few seconds while the cuffs are on
 * and stopped when they come off.
 *
 * Which idle: one the staff picked with /cuffpose (saved), otherwise the first of CANDIDATES the
 * game knows, otherwise the best match from Fallout4.esm's idle list (server/esmprops.ts). playIdle
 * throws for a name the game has no IDLE record for, so every name is tried safely. An idle's own
 * conditions apply: one that doesn't suit a standing player simply does nothing, which is why
 * staff can test any idle on themselves with /idle <name> and pick another.
 */
import { getDoc, putDoc } from "./database.js";
import { idleCount, onPropCatalogReady, searchIdles } from "./esmprops.js";
import { allSessions, getSession, isAdmin, notify, type Session } from "./players.js";
import type { CommandRouter } from "./index.js";

/** Tried in order before the idle list is read (and when it can't be); bound hands first, hands-up last. */
const CANDIDATES = [
  "IdleCaptiveStanding",
  "IdleCaptive",
  "IdlePrisonerStanding",
  "IdleBoundHands",
  "IdleHandsBound",
  "IdleHandsBehindBack",
  "IdleSurrender",
  "IdleSurrenderLoop",
  "IdleHandsUp",
];
/** Words that make a good cuffed pose, best first: bound/tied hands and captives before surrender. */
const PATTERNS: RegExp[] = [
  /(bound|tied|shackle).*hand|hand.*(bound|tied|shackle)/i,
  /captive|prisoner|shackle|restrain|cuff/i,
  /handsbehind/i,
  /surrender/i,
  /handsup/i,
];
/** Transitions and reactions, not a held pose. */
const NOT_A_HOLD = /(start|enter|exit|end|out|break|free|release|escape|react|flinch|hit|death|die|talk)$/i;
const REPLAY_MS = 6000;

let chosen: string | null = null;
let chosenFrom = "none";
let timer: Timeout | null = null;
const posed = new Set<number>();

function tryIdle(session: Session, idle: string): boolean {
  try {
    return session.player.playIdle(idle);
  } catch {
    return false;
  }
}

function pickFromCatalogue(): void {
  if (getDoc<{ idle: string }>("setting", "cuffpose")?.idle) return;
  const all = searchIdles("", 100000).filter((e) => !NOT_A_HOLD.test(e.edid));
  for (const pattern of PATTERNS) {
    const matches = all.filter((e) => pattern.test(e.edid));
    // A standing loop holds best on a player who can still be walked around; kneeling or sitting
    // ones need furniture and often don't play on a standing player.
    const score = (edid: string): number => (/loop|idle$/i.test(edid) ? 0 : 1) + (/stand/i.test(edid) ? 0 : 1) + (/kneel|sit|furn|chair|floor/i.test(edid) ? 2 : 0);
    const hit = matches.sort((a, b) => score(a.edid) - score(b.edid) || a.edid.length - b.edid.length)[0];
    if (hit) {
      chosen = hit.edid;
      chosenFrom = "Fallout4.esm search";
      console.log(`[cfrp] cuff pose: using ${chosen} (${idleCount()} idles in the game; other bound-hands ones: ${matches.slice(1, 6).map((e) => e.edid).join(", ") || "none"}; staff can change it with /cuffpose)`);
      return;
    }
  }
}

function cuffIdle(session: Session): string | null {
  const saved = getDoc<{ idle: string }>("setting", "cuffpose")?.idle;
  if (saved) return saved;
  if (chosen) return chosen;
  // No catalogue (or nothing matched): find the first candidate the game has, once.
  for (const name of CANDIDATES) {
    try {
      session.player.playIdle(name);
      chosen = name;
      chosenFrom = "built-in list";
      console.log(`[cfrp] cuff pose: using ${name}`);
      return name;
    } catch {
      /* not an idle in this game */
    }
  }
  chosen = "";
  chosenFrom = "none found";
  console.warn("[cfrp] cuff pose: none of the built-in idle names exist here; pick one with /idle search and /cuffpose");
  return null;
}

function tick(): void {
  for (const s of allSessions()) {
    const want = s.characterLoaded && s.cuffedBy !== null && !s.downed;
    if (want) {
      const idle = cuffIdle(s);
      if (idle && tryIdle(s, idle)) posed.add(s.id);
    } else if (posed.has(s.id)) {
      posed.delete(s.id);
      try {
        s.player.stopIdle();
      } catch {
        /* gone */
      }
    }
  }
}

export function start(): void {
  onPropCatalogReady(pickFromCatalogue);
  if (timer === null) timer = setInterval(tick, REPLAY_MS);
}

export function stop(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
}

/** Cuffs went on or off: pose (or let go) now instead of at the next tick. */
export function refreshPose(): void {
  tick();
}

export function init(router: CommandRouter): void {
  router.register({
    name: "idle",
    usage: "/idle <name> | search <words> | stop",
    description: "Admin: play a base-game idle animation on yourself (to test poses).",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session || !isAdmin(player)) return;
      const sub = (args[0] ?? "").toLowerCase();
      if (sub === "stop") {
        player.stopIdle();
        return notify(player, "Idle stopped.", "info", "admin");
      }
      if (sub === "search") {
        if (idleCount() === 0) return notify(player, "The idle list isn't loaded (Fallout4.esm not found or still reading).", "warning", "admin");
        const hits = searchIdles(args.slice(1).join(" "), 20);
        return notify(player, hits.length ? hits.map((h) => h.edid).join(", ") : "No idle matches.", "info", "admin");
      }
      if (!args[0]) return notify(player, "Usage: /idle <name> | search <words> | stop", "warning", "admin");
      try {
        const ok = player.playIdle(args[0]);
        notify(player, ok ? `Playing ${args[0]} (if nothing moves, its conditions don't suit you right now).` : "Not sent.", "info", "admin");
      } catch {
        notify(player, `The game has no idle called ${args[0]}. Try /idle search <word>.`, "warning", "admin");
      }
    },
  });

  router.register({
    name: "cuffpose",
    usage: "/cuffpose [idle name | default | list]",
    description: "Admin: show or set the idle cuffed players are held in.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      if (!isAdmin(player)) return;
      const saved = getDoc<{ idle: string }>("setting", "cuffpose")?.idle;
      if (!args[0]) {
        return notify(player, `Cuff pose: ${saved ?? chosen ?? "not chosen yet"} (${saved ? "set by staff" : chosenFrom}).`, "info", "admin");
      }
      if (args[0].toLowerCase() === "list") {
        if (idleCount() === 0) return notify(player, "The idle list isn't loaded (Fallout4.esm not found or still reading).", "warning", "admin");
        const hits = searchIdles("", 100000)
          .filter((e) => !NOT_A_HOLD.test(e.edid) && PATTERNS.slice(0, 3).some((p) => p.test(e.edid)))
          .slice(0, 25)
          .map((e) => e.edid);
        return notify(player, hits.length ? `Bound-hands / captive idles: ${hits.join(", ")}. Try one with /idle <name>, set it with /cuffpose <name>.` : "No bound-hands idles found in Fallout4.esm.", "info", "admin");
      }
      if (args[0].toLowerCase() === "default") {
        putDoc("setting", "cuffpose", {});
        return notify(player, "Cuff pose back to the automatic choice.", "success", "admin");
      }
      try {
        player.playIdle(args[0]);
        player.stopIdle();
      } catch {
        return notify(player, `The game has no idle called ${args[0]}.`, "warning", "admin");
      }
      putDoc("setting", "cuffpose", { idle: args[0] });
      notify(player, `Cuffed players now use ${args[0]}.`, "success", "admin");
    },
  });
}
