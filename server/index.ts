/**
 * Commonwealth Frontier RP: server entry point.
 *
 * Owns the command router and the resource lifecycle. Feature modules register their own event
 * handlers when imported and their commands through `init(router)`; they never import this file
 * at runtime (only its types), so there is no circular load order.
 */
import { AUDIT, CHAT_COLORS, CHAT_UI, COMMONWEALTH, COMMUNITY_NAME, DIAMOND_CITY_WORLD, GAMEPLAY, LOCATIONS, RESOURCE_NAME, SERVER_BRAND } from "../shared/config.js";
import type { UiTab } from "../shared/types.js";
import {
  audit,
  bindOwnerAccount,
  closeStorage,
  countStoredAccounts,
  flushAll,
  pruneAudit,
  flushDirtyAccounts,
  isStaff,
  openStorage,
  rebuildNames,
  resolveLocation,
  saveWorld,
  setBan,
  setLocationOverride,
  storageStatus,
  unbindOwnerAccount,
} from "./database.js";
import * as players from "./players.js";
import * as characters from "./characters.js";
import * as auth from "./auth.js";
import * as medical from "./medical.js";
import * as factions from "./factions.js";
import * as activities from "./activities.js";
import * as careers from "./careers.js";
import * as vendors from "./vendors.js";
import * as jobs from "./jobs.js";
import * as guide from "./guide.js";
import * as gangs from "./gangs.js";
import * as levels from "./levels.js";
import * as admin from "./admin.js";
import * as quests from "./quests.js";
import * as needs from "./needs.js";
import * as reports from "./reports.js";
import * as stash from "./stash.js";
import * as police from "./police.js";
import * as trade from "./trade.js";
import * as holotape from "./holotape.js";
import * as examine from "./examine.js";
import * as rooms from "./rooms.js";
import * as disease from "./disease.js";
import * as placement from "./placement.js";
import * as tracking from "./tracking.js";
import * as billboards from "./billboards.js";
import * as owner from "./owner.js";
import * as eye from "./eye.js";
import * as poses from "./poses.js";
import * as worldtext from "./worldtext.js";
import "./eyespots.js";
import "./policespots.js";

// ---------------------------------------------------------------------------------------------
// Command router
// ---------------------------------------------------------------------------------------------

export type CommandCategory = "General" | "Roleplay" | "Law" | "Medical" | "Activities" | "Gangs" | "Admin";

export interface CommandContext {
  player: Player;
  command: string;
  args: string[];
}

export interface CommandDefinition {
  name: string;
  aliases?: string[];
  usage: string;
  description: string;
  category: CommandCategory;
  adminOnly?: boolean;
  allowWhileDowned?: boolean;
  allowWhileCuffed?: boolean;
  /** Usable on the character screen, before a character is in the world. */
  allowInLobby?: boolean;
  handler: (context: CommandContext) => void | Promise<void>;
}

export interface CommandRouter {
  register(definition: CommandDefinition): void;
}

const commands = new Map<string, CommandDefinition>();
const definitions: CommandDefinition[] = [];
const COMMAND_COOLDOWN_MS = 300;
const lastCommandAt = new Map<number, number>();

const router: CommandRouter = {
  register(definition) {
    for (const name of [definition.name, ...(definition.aliases ?? [])]) {
      const key = name.toLowerCase();
      if (commands.has(key)) {
        console.warn(`[cfrp] command /${key} registered twice; keeping the first`);
        continue;
      }
      commands.set(key, definition);
    }
    definitions.push(definition);
  },
};

async function dispatch(player: Player, rawCommand: string, args: string[]): Promise<void> {
  const name = rawCommand.toLowerCase();
  const definition = commands.get(name);
  if (!definition) return; // not ours: another resource may handle it

  const session = players.getSession(player);
  if (!session) return;
  if (!session.characterLoaded && !definition.allowInLobby) {
    players.chatTo(player, "Your character is still loading. Try again in a moment. Stuck? Type /unstuck.", CHAT_COLORS.warning);
    return;
  }
  const now = Date.now();
  if (now - (lastCommandAt.get(player.id) ?? 0) < COMMAND_COOLDOWN_MS) {
    players.chatTo(player, "Slow down a little.", CHAT_COLORS.warning);
    return;
  }
  lastCommandAt.set(player.id, now);
  session.lastActiveAt = now;

  if (definition.adminOnly && !isStaff(session.accountId, player.discordId)) {
    players.chatTo(player, owner.adminRefusal(), CHAT_COLORS.danger);
    return;
  }
  if (session.downed && !definition.allowWhileDowned) {
    players.chatTo(player, "You are bleeding out. (/giveup, /me, /do, /ooc still work)", CHAT_COLORS.warning);
    return;
  }
  if (session.cuffedBy !== null && !definition.allowWhileCuffed) {
    players.chatTo(player, "Your hands are cuffed.", CHAT_COLORS.warning);
    return;
  }
  try {
    await definition.handler({ player, command: name, args: args.map((a) => a.trim()).filter((a) => a.length > 0) });
  } catch (error) {
    console.error(`[cfrp] /${name} by ${player.nickname} failed: ${String(error)}`);
    players.chatTo(player, "That command failed. Staff have been notified.", CHAT_COLORS.danger);
  }
}

Events.on("playerCommand", (player, command, args) => dispatch(player, command, args));

// ---------------------------------------------------------------------------------------------
// General and admin commands owned by the entry point
// ---------------------------------------------------------------------------------------------

router.register({
  name: "help",
  aliases: ["commands"],
  usage: "/help [category]",
  description: "List commands.",
  category: "General",
  allowWhileDowned: true,
  allowWhileCuffed: true,
  handler: ({ player, args }) => {
    const admin = players.isAdmin(player);
    const wanted = (args[0] ?? "").toLowerCase();
    const visible = definitions.filter((d) => admin || !d.adminOnly);
    const categories = [...new Set(visible.map((d) => d.category))];
    if (!wanted) {
      players.chatTo(player, `${SERVER_BRAND} (${COMMUNITY_NAME}). Categories: ${categories.join(", ")}. Use /help <category>.`, CHAT_COLORS.amber);
      players.chatTo(player, "Keys: F2 terminal, Y interact, G use nearby job, B hold for faction radio.", CHAT_COLORS.amber);
      return;
    }
    const matching = visible.filter((d) => d.category.toLowerCase() === wanted);
    if (matching.length === 0) return players.chatTo(player, `No category "${wanted}".`, CHAT_COLORS.warning);
    for (const d of matching) players.chatTo(player, `${d.usage}  ${d.description}`, CHAT_COLORS.amber);
  },
});

router.register({
  name: "announce",
  usage: "/announce <message>",
  description: "Admin: server-wide announcement.",
  category: "Admin",
  adminOnly: true,
  allowWhileDowned: true,
  allowWhileCuffed: true,
  handler: ({ player, args }) => {
    const text = players.asText(args.join(" "), 200);
    if (!text) return players.chatTo(player, "Usage: /announce <message>", CHAT_COLORS.warning);
    Chat.sendToAll(text, { author: "ANNOUNCEMENT", color: CHAT_COLORS.admin });
    for (const session of players.allSessions()) players.send(session.player, "cfrp:notify", { text, kind: "warning" });
    audit("admin", `${player.nickname} announced: ${text}`);
  },
});

router.register({
  name: "kick",
  usage: "/kick <id|name> [reason]",
  description: "Admin: kick a player.",
  category: "Admin",
  adminOnly: true,
  allowWhileDowned: true,
  allowWhileCuffed: true,
  handler: ({ player, args }) => {
    const found = players.findPlayer(args[0], true);
    if ("error" in found) return players.chatTo(player, found.error, CHAT_COLORS.warning);
    const reason = players.asText(args.slice(1).join(" "), 120) ?? "Kicked by staff";
    audit("admin", `${player.nickname} kicked ${found.player.accountId} (${found.player.nickname}): ${reason}`);
    players.kickPlayer(found.player, reason);
  },
});

router.register({
  name: "ban",
  usage: "/ban <id|name> <reason>",
  description: "Admin: ban a player's account.",
  category: "Admin",
  adminOnly: true,
  allowWhileDowned: true,
  allowWhileCuffed: true,
  handler: ({ player, args }) => {
    const found = players.findPlayer(args[0], true);
    if ("error" in found) return players.chatTo(player, found.error, CHAT_COLORS.warning);
    const reason = players.asText(args.slice(1).join(" "), 120);
    if (!reason) return players.chatTo(player, "Usage: /ban <id|name> <reason>", CHAT_COLORS.warning);
    if (isStaff(found.player.accountId, found.player.discordId)) return players.chatTo(player, "You cannot ban an owner account.", CHAT_COLORS.warning);
    setBan(found.player.accountId, { reason, by: player.nickname, at: Date.now() });
    audit("admin", `${player.nickname} banned ${found.player.accountId} (${found.player.nickname}): ${reason}`);
    players.kickPlayer(found.player, `Banned: ${reason}`);
  },
});

router.register({
  name: "unban",
  usage: "/unban <accountId>",
  description: "Admin: lift a ban (account id from the audit log).",
  category: "Admin",
  adminOnly: true,
  handler: ({ player, args }) => {
    const accountId = (args[0] ?? "").toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(accountId)) return players.chatTo(player, "Usage: /unban <32-hex account id>", CHAT_COLORS.warning);
    setBan(accountId, null);
    audit("admin", `${player.nickname} unbanned ${accountId}`);
    players.chatTo(player, "Ban lifted.", CHAT_COLORS.success);
  },
});

router.register({
  name: "save",
  usage: "/save",
  description: "Admin: save every character now.",
  category: "Admin",
  adminOnly: true,
  allowWhileDowned: true,
  allowWhileCuffed: true,
  handler: async ({ player }) => {
    players.snapshotAll();
    await flushAll();
    players.chatTo(player, `Saved. ${storageStatus()}`, CHAT_COLORS.success);
  },
});

// ---------------------------------------------------------------------------------------------
// Server console: bind the owner account (staff access is Discord ID + bound account)
// ---------------------------------------------------------------------------------------------

Events.on("consoleCommand", (command, args) => {
  const target = (): Player | null => {
    const id = Number(args[0]);
    return Number.isInteger(id) ? Player.getById(id) : null;
  };
  switch (command) {
    case "cfrp-bind-owner": {
      const player = target();
      if (!player) return console.log("usage: cfrp-bind-owner <serverId>");
      if (!bindOwnerAccount(player.discordId, player.accountId)) {
        return console.log(`[cfrp] refused: ${player.nickname} has no valid account id yet (still joining?)`);
      }
      audit("admin", `console bound owner account ${player.accountId} (${player.nickname}) to Discord ${player.discordId}`);
      players.pushProfile(player);
      return console.log(`[cfrp] ${player.nickname} bound as owner; staff commands unlocked`);
    }
    case "cfrp-setloc": {
      // cfrp-setloc <key> <x> <y> <z> [dc|cw|0xWORLDSPACE] [heading]  or  cfrp-setloc <key> here <serverId>
      const key = args[0] ?? "";
      if (!/^[a-z0-9_.]{2,64}$/.test(key)) return console.log("usage: cfrp-setloc <key> <x> <y> <z> [dc|cw|0xWORLDSPACE] [heading] | cfrp-setloc <key> here <serverId>");
      if (args[1] === "here") {
        const p = Player.getById(Number(args[2]));
        if (!p) return console.log("no player with that server id");
        const sp = p.getSpace() as unknown as { worldSpace?: number; interiorCell?: number } | null;
        const space = sp && sp.interiorCell ? { interiorCell: Number(sp.interiorCell) } : { worldSpace: Number(sp?.worldSpace ?? COMMONWEALTH) || COMMONWEALTH };
        setLocationOverride(key, { position: { x: p.position.x, y: p.position.y, z: p.position.z }, heading: p.heading, space, estimated: false });
        void saveWorld();
        return console.log(`[cfrp] ${key} set to where ${p.nickname} stands (${Math.round(p.position.x)}, ${Math.round(p.position.y)}, ${Math.round(p.position.z)})`);
      }
      const [x, y, z] = [Number(args[1]), Number(args[2]), Number(args[3])];
      if (![x, y, z].every(Number.isFinite)) return console.log("usage: cfrp-setloc <key> <x> <y> <z> [dc|cw|0xWORLDSPACE] [heading]");
      const wsArg = (args[4] ?? (resolveLocation(key) && "worldSpace" in resolveLocation(key)!.space ? String((resolveLocation(key)!.space as { worldSpace: number }).worldSpace) : "cw")).toLowerCase();
      const worldSpace = wsArg === "dc" ? DIAMOND_CITY_WORLD : wsArg === "cw" ? COMMONWEALTH : Number(wsArg);
      if (!Number.isFinite(worldSpace) || worldSpace <= 0) return console.log("worldspace: dc, cw, or a form ID like 0xF94");
      const heading = Number(args[5] ?? 0) || 0;
      setLocationOverride(key, { position: { x, y, z }, heading, space: { worldSpace }, estimated: false });
      void saveWorld();
      return console.log(`[cfrp] ${key} set to ${x}, ${y}, ${z} in worldspace 0x${worldSpace.toString(16).toUpperCase()}${key in LOCATIONS ? "" : " (not a key the gamemode uses yet)"}`);
    }
    case "cfrp-locs": {
      for (const key of Object.keys(LOCATIONS).filter((k) => !args[0] || k.includes(args[0]!))) {
        const l = resolveLocation(key)!;
        const ws = "worldSpace" in l.space ? `ws 0x${Number(l.space.worldSpace).toString(16)}` : `cell 0x${Number(l.space.interiorCell).toString(16)}`;
        console.log(`  ${key}: ${Math.round(l.position.x)}, ${Math.round(l.position.y)}, ${Math.round(l.position.z)} ${ws}${l.estimated ? " (estimated)" : ""}`);
      }
      return;
    }
    case "cfrp-char": {
      // cfrp-char <info|delete|free> <First Last>   or   cfrp-char rename <Old Name> | <New Name>
      const op = (args[0] ?? "").toLowerCase();
      const [oldName, newName] = args.slice(1).join(" ").split("|").map((x) => x.trim()) as [string, string | undefined];
      void characters.characterAdmin(op, oldName ?? "", newName ?? "", "console").then((lines) => lines.forEach((l) => console.log(`[cfrp] ${l}`)));
      return;
    }
    case "cfrp-names-rebuild": {
      void rebuildNames().then((n) => console.log(`[cfrp] name list rebuilt from storage: ${n} names`));
      return;
    }
    case "cfrp-owner-code": {
      owner.consoleOwnerCode();
      return;
    }
    case "cfrp-unbind-owner": {
      const player = target();
      if (!player) return console.log("usage: cfrp-unbind-owner <serverId>");
      unbindOwnerAccount(player.accountId);
      audit("admin", `console unbound owner account ${player.accountId} (${player.nickname})`);
      players.pushProfile(player);
      return console.log(`[cfrp] ${player.nickname} unbound`);
    }
    case "cfrp-save": {
      players.snapshotAll();
      void flushAll().then(() => console.log(`[cfrp] saved. ${storageStatus()}`));
      return undefined;
    }
    case "cfrp-audit-prune": {
      void flushAll()
        .then(() => pruneAudit())
        .then((n) => console.log(`[cfrp] audit prune done: ${n} removed`));
      return undefined;
    }
    case "cfrp-status": {
      const online = players.everySession().length;
      const inWorld = players.allSessions().length;
      void countStoredAccounts()
        .then((stored) => {
          console.log(`[cfrp] ${online} online (${inWorld} in the world, ${online - inWorld} on the character screen), ${factions.onDutyLawmen().length} lawmen on duty, ${stored} accounts stored`);
          console.log(`[cfrp] storage: ${storageStatus()}`);
        })
        .catch((error: unknown) => console.log(`[cfrp] storage: ${storageStatus()} (count failed: ${String(error)})`));
      return undefined;
    }
    case "cfrp-reset-pin": {
      if (!args[0]) return console.log("usage: cfrp-reset-pin <serverId|username|accountId>");
      void auth.resetPin(args[0], "console").then((result) => console.log(`[cfrp] ${result}`), (error: unknown) => console.log(`[cfrp] failed: ${String(error)}`));
      return undefined;
    }
    case "cfrp-unlock-login": {
      if (!args[0]) return console.log("usage: cfrp-unlock-login <serverId|username|accountId>");
      void auth.unlockLogin(args[0], "console").then((result) => console.log(`[cfrp] ${result}`), (error: unknown) => console.log(`[cfrp] failed: ${String(error)}`));
      return undefined;
    }
    case "cfrp-vendor": {
      vendors.consoleVendor(args);
      return undefined;
    }
    case "cfrp-career": {
      careers.consoleCareer(args);
      return undefined;
    }
    default:
      return undefined;
  }
});

// ---------------------------------------------------------------------------------------------
// UI bridge requests shared by several modules
// ---------------------------------------------------------------------------------------------

const UI_TABS: readonly UiTab[] = ["character", "interact", "bounties", "caravans", "fence", "chems", "career", "vendor", "jobs", "gang", "stash", "barter", "holo", "map", "guide", "admin", "police"];

/**
 * The HUD settings, including whether this player is staff (their game console and noclip need it).
 * Sent when their page loads AND whenever a character enters the world: the page usually loads on
 * the character screen, where world events are not accepted yet, so relying on that alone left
 * owners without staff rights on their client after a reconnect.
 */
function sendHudConfig(session: players.Session): void {
  const staff = isStaff(session.accountId, session.player.discordId);
  players.send(session.player, "cfrp:hudconfig", { ...vendors.hudConfig(), staff, customChat: CHAT_UI.custom });
  players.send(
    session.player,
    "cfrp:commands",
    definitions
      .filter((d) => staff || !d.adminOnly)
      .map((d) => ({ name: d.name, aliases: [...(d.aliases ?? [])], usage: d.usage, description: d.description })),
  );
}

players.addCharacterLoadedHook((session) => {
  sendHudConfig(session);
  if (isStaff(session.accountId, session.player.discordId)) console.log(`[cfrp] ${session.player.nickname} (${session.record.characterName}) is staff`);
});

players.handleClient("cfrp:ui:ready", 2000, (session) => {
  players.pushProfile(session.player);
  if (session.safeZone) players.send(session.player, "cfrp:safezone", { inside: true, name: session.safeZone });
  medical.resendState(session);
  factions.resendState(session);
  activities.resendState(session);
  careers.resendState(session);
  jobs.resendState(session);
  gangs.resendState(session);
  sendHudConfig(session);
});

players.handleClient("cfrp:ui:refresh", 250, (session, payload) => {
  const tab = UI_TABS.find((t) => t === players.asObject(payload)?.["tab"]);
  switch (tab) {
    case "character":
      return players.pushProfile(session.player);
    case "interact":
      return players.send(session.player, "cfrp:interaction:targets", factions.interactionTargets(session, null));
    case "bounties":
      return players.send(session.player, "cfrp:bounties", factions.bountyBoard());
    case "caravans":
      return activities.sendCaravans(session);
    case "fence":
      return activities.sendFence(session);
    case "chems":
      return activities.sendChems(session);
    case "career":
      return careers.sendCareer(session);
    case "vendor":
      return vendors.sendVendor(session);
    case "jobs":
      return jobs.sendJobs(session);
    case "gang":
      return gangs.sendGang(session);
    case "admin":
      return admin.resendState(session);
    case "stash":
      return stash.sendStash(session);
    case "barter":
      return trade.sendTrade(session);
    case "holo":
      return holotape.sendHolo(session);
    case "map":
      return tracking.sendTrack(session);
    case "police":
      return police.sendPolice(session);
    default:
      return undefined;
  }
});

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

players.init(router);
characters.init(router);
auth.init(router);
medical.init(router);
factions.init(router);
activities.init(router);
careers.init(router);
vendors.init(router);
jobs.init(router);
gangs.init(router);
levels.init(router);
quests.init(router);
needs.init(router);
reports.init(router);
stash.init(router);
police.init(router);
trade.init(router);
holotape.init(router);
examine.init(router);
rooms.init(router);
disease.init(router);
placement.init(router);
tracking.init(router);
billboards.init(router);
admin.init(router, (player, line) => {
  const [command, ...args] = line.slice(1).split(" ");
  return dispatch(player, command ?? "", args);
});
owner.init(router);
poses.init(router);
eye.init((player, line) => {
  const [command, ...args] = line.slice(1).split(" ").filter((part, i) => i === 0 || part.length > 0);
  return dispatch(player, command ?? "", args);
});
guide.init(router);
// Back on the character screen (or gone): their native labels, eye target and beacon go too.
players.addDisconnectHook((session) => worldtext.forgetPlayer(session.id));

/** Snapshot every live character (game document + position) this often. */
let snapshotTimer: Timeout | null = null;
/** Write dirty accounts and world rows this often (cheap: only what changed). */
let flushTimer: Timeout | null = null;
let pruneTimer: Timeout | null = null;
let pruneFirst: Timeout | null = null;
const FLUSH_MS = 15 * 1000;
let started = false;

/**
 * A resource reload runs the new copy while the old one may still be writing its last saves.
 * The old copy leaves its final flush here, and the new one waits for it before reading anything.
 */
const shared = globalThis as unknown as { __cfrpLastFlush?: Promise<void> };

// A stray error in a timer or a promise is logged here instead of taking the resource down
// (package.json errorBehavior "restart" would restart it, dropping everyone mid-join).
declare const process: { on(event: string, listener: (error: unknown) => void): void };
const guardKey = "__cfrpErrorGuards";
const guardHost = globalThis as unknown as Record<string, unknown>;
if (!guardHost[guardKey]) {
  guardHost[guardKey] = true;
  try {
    process.on("uncaughtException", (error) => console.error(`[cfrp] uncaught error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`));
    process.on("unhandledRejection", (error) => console.error(`[cfrp] unhandled promise rejection: ${error instanceof Error ? error.stack ?? error.message : String(error)}`));
  } catch {
    /* no process object in this runtime */
  }
}

async function start(): Promise<void> {
  if (shared.__cfrpLastFlush) await shared.__cfrpLastFlush.catch(() => undefined);
  await openStorage();
  if (!started) return; // stopped while the database was being opened
  players.start();
  characters.start();
  medical.start();
  factions.start();
  activities.start();
  careers.start();
  vendors.start();
  jobs.start();
  gangs.start();
  levels.start();
  stash.start();
  police.start();
  placement.start();
  billboards.start();
  poses.start();
  tracking.start();
  owner.start();
  snapshotTimer = setInterval(() => players.snapshotAll(), GAMEPLAY.autosaveMs);
  // The audit prune: first a couple of minutes after start (not during the join rush), then hourly.
  pruneFirst = setTimeout(() => void pruneAudit(), 2 * 60_000);
  pruneTimer = setInterval(() => void pruneAudit(), AUDIT.pruneEveryMinutes * 60_000);
  flushTimer = setInterval(() => {
    void flushDirtyAccounts();
    void saveWorld();
  }, FLUSH_MS);
  const stored = await countStoredAccounts().catch(() => -1);
  console.log(`[cfrp] ${SERVER_BRAND} started: ${definitions.length} commands, ${stored} accounts stored`);
}

Events.on("resourceStart", (resourceName) => {
  if (resourceName !== RESOURCE_NAME || started) return;
  started = true;
  start().catch((error: unknown) => console.error(`[cfrp] start failed: ${String(error)}`));
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName !== RESOURCE_NAME || !started) return;
  started = false;
  if (snapshotTimer) clearInterval(snapshotTimer);
  if (flushTimer) clearInterval(flushTimer);
  if (pruneTimer) clearInterval(pruneTimer);
  if (pruneFirst) clearTimeout(pruneFirst);
  pruneTimer = null;
  pruneFirst = null;
  snapshotTimer = null;
  flushTimer = null;
  jobs.stop();
  gangs.stop();
  levels.stop();
  owner.stop();
  careers.stop();
  vendors.stop();
  placement.stop();
  billboards.stop();
  poses.stop();
  tracking.stop();
  eye.stop();
  worldtext.stopAll();
  activities.stop();
  factions.stop();
  medical.stop();
  characters.stop();
  players.stop(); // snapshots every live character
  lastCommandAt.clear();
  const finalFlush = closeStorage()
    .then(() => console.log(`[cfrp] ${SERVER_BRAND} stopped; everything saved`))
    .catch((error: unknown) => console.error(`[cfrp] final save failed: ${String(error)}`));
  shared.__cfrpLastFlush = finalFlush;
});

Events.on("playerDisconnect", (player) => {
  lastCommandAt.delete(player.id);
  eye.forget(player.id);
  worldtext.forgetPlayer(player.id);
});
