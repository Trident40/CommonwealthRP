/**
 * Commonwealth Frontier RP: staff tools and the ADMIN panel.
 *
 *  - New staff commands: /heal, /freeze, /givecaps, /giveitem, /settime, /setweather (plus
 *    /spectate in players.ts). Every one is adminOnly, so the command router refuses anyone who
 *    isn't a bound owner account.
 *  - The ADMIN terminal tab (F10 or /admin) is a front end for the same commands: each button sends
 *    `cfrp:admin:run` with a command name from ALLOWED and its arguments, and the server runs it
 *    through the normal command router as that player. So the panel can never do more than the
 *    player could type, every action is checked on the server twice (here and in the router), and
 *    the commands keep working on their own.
 */
import { CHAT_COLORS, FACTIONS, LOCATIONS } from "../shared/config.js";
import { VENDOR_ITEMS, VENDOR_ITEM_BY_KEY } from "../shared/vendors.js";
import { VENDORS } from "../shared/vendors.js";
import type { AdminPlayerDTO, AdminStateDTO } from "../shared/types.js";
import {
  addCharacterLoadedHook,
  addDisconnectHook,
  adminFrozen,
  allSessions,
  asObject,
  asText,
  characterName,
  findPlayer,
  getCaps,
  getSession,
  giveCaps,
  isAdmin,
  notify,
  pushProfile,
  send,
  staffToggles,
  takeCaps,
  type Session,
} from "./players.js";
import { allGangs, audit, getBounty, isStaff, markAccountDirty, uncalibratedLocationKeys } from "./database.js";
import { wastelandLevel } from "./levels.js";
import { placementsFor, setPlacementRefresher } from "./placement.js";
import { greetStaff, setPanelRefresher, ticketsForPanel, warningsOf } from "./reports.js";
import type { CommandRouter } from "./index.js";

/** Commands the panel may run. Anything else is dropped. */
const ALLOWED = new Set([
  "heal", "arevive", "freeze", "spectate", "goto", "bring", "kick", "ban", "unban", "givecaps", "giveitem",
  "alevel", "setfaction", "clearbounty", "achar", "acareer", "alook", "resetpin", "unlocklogin",
  "noclip", "god", "tpm", "tp", "tploc", "setloc", "locs", "pos", "save", "announce", "avendor",
  "agang", "settime", "setweather", "testnpc", "setneeds", "questsweep",
  "claim", "closeticket", "treply", "warn", "delwarn", "aroom", "ailment", "place", "moveplace", "rotplace", "delplace", "placements", "billboard", "placeghost", "editplace", "propsearch",
]);

const WEATHERS: { id: string; label: string }[] = [
  { id: "auto", label: "Natural" },
  { id: "CommonwealthClear", label: "Clear" },
  { id: "CommonwealthOvercast", label: "Overcast" },
  { id: "CommonwealthRain", label: "Rain" },
  { id: "CommonwealthFoggy", label: "Fog" },
  { id: "CommonwealthRadstorm", label: "Radstorm" },
];

const frozen = adminFrozen;
let runCommand: ((player: Player, line: string) => Promise<void>) | null = null;

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const LIMBS = ["PerceptionCondition", "EnduranceCondition", "LeftAttackCondition", "RightAttackCondition", "LeftMobilityCondition", "RightMobilityCondition", "BrainCondition"];

/** Full health, no rads, every limb mended. Each part is tried on its own; one the game refuses is skipped. */
function healFully(target: Player): string[] {
  const failed: string[] = [];
  const attempt = (what: string, fn: () => unknown): void => {
    try {
      if (fn() === false) failed.push(what);
    } catch {
      failed.push(what);
    }
  };
  attempt("health", () => target.restoreValue("Health", 100000));
  attempt("health", () => {
    target.health = target.maxHealth;
  });
  attempt("rads", () => target.restoreValue("Rads", 100000));
  for (const limb of LIMBS) attempt(limb, () => target.restoreValue(limb, 100000));
  return [...new Set(failed)];
}

function target(player: Player, query: string | undefined): Session | null {
  if (!query) {
    const self = getSession(player);
    return self?.characterLoaded ? self : null;
  }
  const found = findPlayer(query);
  if ("error" in found) {
    notify(player, found.error, "warning", "admin");
    return null;
  }
  const s = getSession(found.player);
  if (!s?.characterLoaded) {
    notify(player, "They have no character in the world.", "warning", "admin");
    return null;
  }
  return s;
}

function playerRow(s: Session): AdminPlayerDTO {
  const faction = FACTIONS[s.record.faction];
  let health = 0;
  let maxHealth = 0;
  try {
    health = Math.round(s.player.health);
    maxHealth = Math.round(s.player.maxHealth);
  } catch {
    /* not reported yet */
  }
  return {
    serverId: s.id,
    name: s.characterLoaded ? s.record.characterName : `(${s.stage}) ${s.player.nickname}`,
    nickname: s.player.nickname,
    accountTag: s.accountId.slice(-6).toUpperCase(),
    inWorld: s.characterLoaded,
    faction: faction?.shortTag ?? s.record.faction,
    level: s.characterLoaded ? wastelandLevel(s) : 0,
    caps: s.characterLoaded ? getCaps(s) : 0,
    health,
    maxHealth,
    bounty: getBounty(s.characterKey)?.amount ?? 0,
    downed: s.downed,
    cuffed: s.cuffedBy !== null,
    jailed: s.record.jailSecondsRemaining > 0,
    frozen: frozen.has(s.id),
    ...(() => {
      const w = s.authenticated ? warningsOf(s.accountId) : { count: 0, latest: [] };
      return { warnCount: w.count, warnings: w.latest };
    })(),
    ailments: s.characterLoaded ? s.record.ailments.map((a) => a.id.replace(/_/g, " ")) : [],
    needs: s.characterLoaded ? { hunger: Math.round(s.record.needs.hunger), thirst: Math.round(s.record.needs.thirst), energy: Math.round(s.record.needs.energy) } : null,
    onDuty: s.onDuty,
    staff: isStaff(s.accountId, s.player.discordId),
  };
}

export function adminState(session: Session): AdminStateDTO {
  const uncalibrated = new Set(uncalibratedLocationKeys());
  return {
    you: staffToggles(session.id),
    tickets: ticketsForPanel(),
    ...placementsFor(session),
    players: allSessions()
      .map(playerRow)
      .sort((a, b) => Number(b.inWorld) - Number(a.inWorld) || a.serverId - b.serverId),
    items: VENDOR_ITEMS.map((i) => ({ key: i.key, name: i.name })).sort((a, b) => a.name.localeCompare(b.name)),
    factions: Object.values(FACTIONS).map((f) => ({ id: f.id, name: f.name })),
    locations: Object.keys(LOCATIONS)
      .sort()
      .map((key) => ({ key, calibrated: !uncalibrated.has(key) })),
    vendors: VENDORS.map((v) => ({ id: v.id, name: v.name })),
    gangs: allGangs().map((g) => ({ tag: g.tag, name: g.name, members: Object.keys(g.members).length, bank: g.bank })),
    weathers: WEATHERS,
    hour: (() => {
      try {
        return Math.floor(World.hour * 10) / 10;
      } catch {
        return null;
      }
    })(),
  };
}

export function sendAdmin(session: Session): void {
  if (!isAdmin(session.player)) return;
  send(session.player, "cfrp:admin", adminState(session));
}

function openPanel(session: Session): void {
  if (!isAdmin(session.player)) return notify(session.player, "The admin panel is for staff.", "danger");
  sendAdmin(session);
  send(session.player, "cfrp:ui:open", { tab: "admin" });
}

/** Reject anything that isn't a plain argument: no spaces inside, sane length, no control characters. */
function cleanArgs(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > 12) return null;
  const out: string[] = [];
  for (const a of raw) {
    if (typeof a !== "string" && typeof a !== "number") return null;
    const text = String(a).trim();
    if (text.length > 160 || /[\u0000-\u001f]/.test(text)) return null;
    if (text) out.push(...text.split(/\s+/));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Client events
// ---------------------------------------------------------------------------------------------

Events.onClient("cfrp:admin:open", (player: Player) => {
  if (!(player instanceof Player)) return;
  const session = getSession(player);
  if (session?.characterLoaded) openPanel(session);
});

Events.onClient("cfrp:admin:run", async (player: Player, payload?: unknown) => {
  if (!(player instanceof Player)) return;
  const session = getSession(player);
  if (!session?.characterLoaded) return;
  // Checked here and again by the command router: the panel is never trusted.
  if (!isAdmin(player)) {
    audit("admin", `${player.nickname} (${session.accountId}) sent an admin panel action without staff rights`);
    return notify(player, "The admin panel is for staff.", "danger");
  }
  const now = Date.now();
  if (now - (session.throttle.get("cfrp:admin:run") ?? 0) < 350) return;
  session.throttle.set("cfrp:admin:run", now);
  const p = asObject(payload);
  const command = typeof p?.["command"] === "string" ? p["command"].toLowerCase() : "";
  const args = cleanArgs(p?.["args"] ?? []);
  if (!ALLOWED.has(command) || args === null) return notify(player, "That panel action isn't allowed.", "warning", "admin");
  if (!runCommand) return;
  await runCommand(player, `/${[command, ...args].join(" ")}`);
  // Fresh numbers after the action (health, caps, toggles).
  setTimeout(() => {
    const again = getSession(player);
    if (again) sendAdmin(again);
  }, 600);
});

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export function init(router: CommandRouter, run: (player: Player, line: string) => Promise<void>): void {
  runCommand = run;

  addDisconnectHook((session) => {
    frozen.delete(session.id);
  });
  setPanelRefresher(() => {
    for (const s of allSessions()) if (isAdmin(s.player)) sendAdmin(s);
  });
  setPlacementRefresher(() => {
    for (const s of allSessions()) if (isAdmin(s.player)) sendAdmin(s);
  });
  addCharacterLoadedHook((session) => setTimeout(() => greetStaff(session), 6000));

  router.register({
    name: "admin",
    aliases: ["panel", "ap"],
    usage: "/admin",
    description: "Admin: open the admin panel (or press F10).",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (session) openPanel(session);
    },
  });

  router.register({
    name: "heal",
    usage: "/heal [id|name]",
    description: "Admin: full health, no rads, every limb mended (yourself without a name). /arevive gets someone up from bleeding out.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const t = target(player, args[0]);
      if (!t) return;
      if (t.downed) return notify(player, `${t.record.characterName} is bleeding out: use /arevive ${t.id} first.`, "warning", "admin");
      const failed = healFully(t.player);
      audit("admin", `${player.nickname} healed ${t.accountId} (${t.record.characterName})${failed.length ? ` (game refused: ${failed.join(", ")})` : ""}`);
      if (t.player.id !== player.id) notify(t.player, "Staff patched you up: full health, rads cleared, limbs mended.", "success", "medical");
      notify(player, `Healed ${t.player.id === player.id ? "yourself" : t.record.characterName}.${failed.length ? ` The game refused: ${failed.join(", ")}.` : ""}`, "success", "admin");
    },
  });

  router.register({
    name: "freeze",
    usage: "/freeze <id|name> [on|off]",
    description: "Admin: hold a player in place (toggle).",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      if (!args[0]) return notify(player, "Usage: /freeze <id|name> [on|off]", "warning", "admin");
      const t = target(player, args[0]);
      if (!t) return;
      const want = (args[1] ?? "").toLowerCase();
      const on = want === "on" ? true : want === "off" ? false : !frozen.has(t.id);
      if (on) frozen.add(t.id);
      else frozen.delete(t.id);
      // Cuffs hold them too: letting go of a freeze leaves cuffed players held.
      t.player.setRestrained(on || t.cuffedBy !== null);
      audit("admin", `${player.nickname} ${on ? "froze" : "unfroze"} ${t.accountId} (${t.record.characterName})`);
      notify(t.player, on ? "Staff froze you in place." : "Staff let you move again.", on ? "warning" : "info", "admin");
      notify(player, `${t.record.characterName} ${on ? "frozen" : "unfrozen"}.`, "success", "admin");
    },
  });

  router.register({
    name: "givecaps",
    usage: "/givecaps <id|name> <amount>",
    description: "Admin: give caps (a negative amount takes them).",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const amount = Math.trunc(Number(args[1]));
      if (!args[0] || !Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 100000) return notify(player, "Usage: /givecaps <id|name> <amount, up to 100000; negative takes>", "warning", "admin");
      const t = target(player, args[0]);
      if (!t) return;
      const ok = amount > 0 ? giveCaps(t, amount) : takeCaps(t, Math.min(-amount, getCaps(t)));
      if (!ok) return notify(player, "The game refused the caps change.", "warning", "admin");
      markAccountDirty(t.accountId);
      pushProfile(t.player);
      audit("admin", `${player.nickname} ${amount > 0 ? "gave" : "took"} ${Math.abs(amount)} caps ${amount > 0 ? "to" : "from"} ${t.accountId} (${t.record.characterName})`);
      if (t.player.id !== player.id) notify(t.player, `Staff ${amount > 0 ? "gave you" : "took"} ${Math.abs(amount)} caps.`, "info", "money");
      notify(player, `${t.record.characterName} now has ${getCaps(t)} caps.`, "success", "admin");
    },
  });

  router.register({
    name: "giveitem",
    usage: "/giveitem <id|name> <item key or 0xFORM> [count]",
    description: "Admin: give an item by trader key (stimpak, combat_rifle...) or form ID. A negative count takes it.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const t = target(player, args[0]);
      if (!t || !args[0]) return notify(player, "Usage: /giveitem <id|name> <item key or 0xFORM> [count]", "warning", "admin");
      const what = (args[1] ?? "").toLowerCase();
      const known = VENDOR_ITEM_BY_KEY.get(what);
      const form = known ? known.form : /^0x[0-9a-f]{1,8}$/.test(what) ? parseInt(what.slice(2), 16) : NaN;
      if (!Number.isFinite(form) || form <= 0) return notify(player, "Name a trader item key (see the panel list) or a form ID like 0x00033778.", "warning", "admin");
      const count = Math.trunc(Number(args[2] ?? 1));
      if (!Number.isFinite(count) || count === 0 || Math.abs(count) > 1000) return notify(player, "Count: 1 to 1000 (negative takes).", "warning", "admin");
      const label = known?.name ?? `0x${form.toString(16).padStart(8, "0")}`;
      let ok = false;
      try {
        ok = count > 0 ? t.player.giveItem(form, count) : t.player.removeItem(form, Math.min(-count, t.player.getItemCount(form)));
      } catch (error) {
        return notify(player, `The game refused ${label}: ${String(error)}`, "warning", "admin");
      }
      if (!ok) return notify(player, `The game refused ${label}.`, "warning", "admin");
      markAccountDirty(t.accountId);
      audit("admin", `${player.nickname} ${count > 0 ? "gave" : "took"} ${Math.abs(count)}x ${label} ${count > 0 ? "to" : "from"} ${t.accountId} (${t.record.characterName})`);
      if (t.player.id !== player.id) notify(t.player, `Staff ${count > 0 ? "gave you" : "took"} ${Math.abs(count)}x ${label}.`, "info", "admin");
      notify(player, `${count > 0 ? "Gave" : "Took"} ${Math.abs(count)}x ${label} ${count > 0 ? "to" : "from"} ${t.record.characterName}.`, "success", "admin");
    },
  });

  router.register({
    name: "settime",
    usage: "/settime <hour 0-23.9>",
    description: "Admin: set the time of day for everyone.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const hour = Number(args[0]);
      if (!Number.isFinite(hour) || hour < 0 || hour >= 24) return notify(player, "Usage: /settime <hour 0-23.9>", "warning", "admin");
      try {
        World.setHour(hour);
      } catch (error) {
        return notify(player, `The server refused: ${String(error)}`, "warning", "admin");
      }
      audit("admin", `${player.nickname} set the time to ${hour}`);
      notify(player, `Time set to ${String(Math.floor(hour)).padStart(2, "0")}:${String(Math.round((hour % 1) * 60)).padStart(2, "0")}.`, "success", "admin");
    },
  });

  router.register({
    name: "setweather",
    usage: "/setweather <auto | clear | overcast | rain | fog | radstorm | EditorID | 0xFORM>",
    description: "Admin: set the weather for everyone (auto gives it back to the game).",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const raw = (args[0] ?? "").trim();
      if (!raw) return notify(player, "Usage: /setweather <auto | clear | overcast | rain | fog | radstorm | EditorID>", "warning", "admin");
      const byLabel = WEATHERS.find((w) => w.label.toLowerCase() === raw.toLowerCase() || w.id.toLowerCase() === raw.toLowerCase());
      const id = byLabel?.id ?? raw;
      const value: string | number | null = id === "auto" ? null : /^0x[0-9a-f]+$/i.test(id) ? parseInt(id.slice(2), 16) : id;
      try {
        World.setWeather(value, true);
      } catch (error) {
        return notify(player, `The game has no weather "${raw}" (${String(error)}).`, "warning", "admin");
      }
      audit("admin", `${player.nickname} set the weather to ${String(value)}`);
      notify(player, value === null ? "Weather back to natural." : `Weather set to ${byLabel?.label ?? raw}.`, "success", "admin");
    },
  });

  router.register({
    name: "players",
    aliases: ["plist"],
    usage: "/players",
    description: "Admin: everyone online with their ids.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      for (const s of allSessions()) {
        const r = playerRow(s);
        Chat.sendToPlayer(player, `#${r.serverId} ${r.name} (${r.nickname}) ${r.faction} LV ${r.level} ${r.caps}c HP ${r.health}/${r.maxHealth}${r.downed ? " DOWN" : ""}${r.frozen ? " FROZEN" : ""}`, { color: CHAT_COLORS.admin });
      }
    },
  });
}

/** For index.ts: refresh the panel when its tab opens. */
export function resendState(session: Session): void {
  sendAdmin(session);
}

export { asText, characterName };
