/**
 * Commonwealth Frontier RP: the Wasteland level runtime (dials in shared/levels.ts).
 *
 *  - `addWastelandXp` is the one way XP is earned. Jobs, caravans, heists, arrests, revives, career
 *    quests and founding a gang call it; repeatable pairs (the same arrest, the same revive) carry a
 *    once-key so two friends can't farm each other.
 *  - Playtime: once a minute every character in the world is sampled. A minute only counts if they
 *    moved, typed a command or chat line, or used the terminal; sitting AFK earns nothing. Every
 *    few active minutes pays playtime XP, more on duty or with a gang mate nearby.
 *  - A new level sends the big level-up banner, a profile refresh, and tells careers.ts so the
 *    S.P.E.C.I.A.L./perk point counter updates (points come from levels now, not careers).
 *  - `levelBlock` is the gate helper: gangs, heists and vendors ask it.
 */
import { LEVEL_GATES, WASTELAND, WASTELAND_XP, levelForXp, levelProgress, levelUnlocks, xpForLevel } from "../shared/levels.js";
import { CHAT_COLORS } from "../shared/config.js";
import {
  addCharacterLoadedHook,
  addDisconnectHook,
  chatTo,
  findPlayer,
  gangInfo,
  getSession,
  isNear,
  notify,
  onlineLoadedSessions,
  pushProfile,
  send,
  toast,
  type Session,
} from "./players.js";
import { audit, markAccountDirty } from "./database.js";
import type { CommandRouter } from "./index.js";

const TICK_MS = 60 * 1000;
const MAX_XP = xpForLevel(WASTELAND.maxLevel);

/** `<characterKey>|<onceKey>` -> epoch ms until which that award can't repeat. */
const onceUntil = new Map<string, number>();
/** Per player: last sampled position and active minutes toward the next playtime award. */
const activity = new Map<number, { x: number; y: number; z: number; minutes: number }>();
let ticker: ReturnType<typeof setInterval> | null = null;

function wasteland(session: Session): { xp: number; activeMinutes: number } {
  if (!session.record.wasteland) session.record.wasteland = { xp: 0, activeMinutes: 0 };
  return session.record.wasteland;
}

export function wastelandLevel(session: Session): number {
  return levelForXp(wasteland(session).xp);
}

/** "" if they are at `need`, else the refusal to show. */
export function levelBlock(session: Session, need: number, what: string): string {
  const level = wastelandLevel(session);
  return level >= need ? "" : `${what} needs Wasteland level ${need}. You are level ${level}.`;
}

export interface XpOptions {
  /** Stops the same award repeating within `onceMinutes` (e.g. "arrest:<target key>"). */
  onceKey?: string;
  onceMinutes?: number;
  /** No toast (the caller's own message already mentions it). */
  quiet?: boolean;
}

/** Awards Wasteland XP. Returns the XP actually given (0 if blocked or capped). */
export function addWastelandXp(session: Session, amount: number, reason: string, options: XpOptions = {}): number {
  if (!session.characterLoaded || !Number.isFinite(amount)) return 0;
  amount = Math.floor(amount);
  if (amount <= 0) return 0;
  const now = Date.now();
  if (options.onceKey) {
    const key = `${session.characterKey}|${options.onceKey}`;
    if ((onceUntil.get(key) ?? 0) > now) return 0;
    onceUntil.set(key, now + (options.onceMinutes ?? 30) * 60 * 1000);
  }
  const w = wasteland(session);
  const before = levelForXp(w.xp);
  const given = Math.min(amount, MAX_XP - w.xp);
  if (given <= 0) return 0;
  w.xp += given;
  markAccountDirty(session.accountId);
  const after = levelForXp(w.xp);
  if (!options.quiet) toast(session.player, "xp", `+${given} XP`, reason);
  if (after > before) levelUp(session, before, after, reason);
  else pushProfile(session.player);
  return given;
}

function levelUp(session: Session, before: number, after: number, why: string): void {
  const unlocks = levelUnlocks()
    .filter((u) => u.level > before && u.level <= after)
    .map((u) => u.text);
  const points = (after - before) * WASTELAND.pointsPerLevel;
  send(session.player, "cfrp:levelup", { level: after, points, unlocks });
  toast(
    session.player,
    "level",
    `Wasteland level ${after}`,
    `+${points} level point${points === 1 ? "" : "s"} to spend in CAREER.${unlocks.length ? ` Unlocked: ${unlocks.join(", ")}.` : ""}`,
    "success",
  );
  if (after % 10 === 0) Chat.sendToAll(`${session.record.characterName} reached Wasteland level ${after}.`, { author: "COMMONWEALTH", color: CHAT_COLORS.amber });
  audit("level", `${session.characterKey} ${before} -> ${after} (${why})`);
  pushProfile(session.player);
  void Events.emitLocal("cfrp:level:changed", session.id);
}

/** Staff: set the XP outright (to a level's floor with `setLevel`). */
function setXp(session: Session, xp: number, by: string): void {
  const w = wasteland(session);
  const before = levelForXp(w.xp);
  w.xp = Math.max(0, Math.min(MAX_XP, Math.floor(xp)));
  markAccountDirty(session.accountId);
  const after = levelForXp(w.xp);
  audit("level", `staff ${by} set ${session.characterKey} xp=${w.xp} (level ${before} -> ${after})`);
  if (after > before) levelUp(session, before, after, `staff ${by}`);
  else {
    pushProfile(session.player);
    void Events.emitLocal("cfrp:level:changed", session.id);
  }
}

// ---------------------------------------------------------------------------------------------
// Playtime
// ---------------------------------------------------------------------------------------------

function tick(): void {
  const now = Date.now();
  for (const [key, until] of onceUntil) if (until <= now) onceUntil.delete(key);
  for (const session of onlineLoadedSessions()) {
    const { x, y, z } = session.player.position;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const last = activity.get(session.id);
    if (!last) {
      activity.set(session.id, { x, y, z, minutes: 0 });
      continue;
    }
    const moved = Math.hypot(x - last.x, y - last.y, z - last.z) >= WASTELAND_XP.activeMoveUnits;
    const acted = now - session.lastActiveAt < TICK_MS + 5000;
    last.x = x;
    last.y = y;
    last.z = z;
    // Jail time and bleeding out are not play.
    if (!(moved || acted) || session.downed || session.record.jailSecondsRemaining > 0) continue;
    wasteland(session).activeMinutes += 1;
    markAccountDirty(session.accountId);
    last.minutes += 1;
    if (last.minutes < WASTELAND_XP.playtimeMinutes) continue;
    last.minutes = 0;
    let amount: number = WASTELAND_XP.playtime;
    const extras: string[] = [];
    if (session.onDuty) {
      amount += WASTELAND_XP.onDutyBonus;
      extras.push("on duty");
    }
    const gang = gangInfo(session);
    if (gang) {
      const mate = onlineLoadedSessions().some((o) => o.id !== session.id && gangInfo(o)?.id === gang.id && isNear(session.player, o.player, WASTELAND_XP.gangBonusRange));
      if (mate) {
        amount += WASTELAND_XP.gangBonus;
        extras.push(`riding with ${gang.tag}`);
      }
    }
    addWastelandXp(session, amount, `Time in the wasteland${extras.length ? ` (${extras.join(", ")})` : ""}.`);
  }
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

function describe(session: Session): string {
  const w = wasteland(session);
  const p = levelProgress(w.xp);
  const next = levelUnlocks().find((u) => u.level > p.level);
  const bar = p.max ? "MAX" : `${p.into}/${p.needed} XP to ${p.level + 1}`;
  return `Wasteland level ${p.level} (${bar}). ${Math.floor(w.activeMinutes / 60)}h ${w.activeMinutes % 60}m active.${next ? ` Next unlock at ${next.level}: ${next.text}.` : ""}`;
}

export function init(router: CommandRouter): void {
  addCharacterLoadedHook((session) => {
    activity.delete(session.id);
    wasteland(session);
  });
  addDisconnectHook((session) => {
    activity.delete(session.id);
  });

  router.register({
    name: "level",
    aliases: ["lvl", "xp"],
    usage: "/level",
    description: "Your Wasteland level, XP and the next unlock.",
    category: "General",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session) return;
      toast(player, "level", "Wasteland level", describe(session));
      const unlocks = levelUnlocks();
      const level = wastelandLevel(session);
      chatTo(player, `Unlocks: ${unlocks.map((u) => `${u.level <= level ? "✓" : "·"} ${u.level} ${u.text}`).join("  ")}`, CHAT_COLORS.system);
    },
  });

  router.register({
    name: "alevel",
    usage: "/alevel <player> [info | set <level> | add <xp>]",
    description: "Admin: view or change a character's Wasteland level.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0]);
      if ("error" in found) return notify(player, found.error, "warning", "admin");
      const target = getSession(found.player);
      if (!target || !target.characterLoaded) return notify(player, "They have no character in the world.", "warning", "admin");
      const op = (args[1] ?? "info").toLowerCase();
      const by = getSession(player)?.characterKey ?? player.nickname;
      const n = Math.floor(Number(args[2]));
      if (op === "info") return chatTo(player, `${target.record.characterName}: ${describe(target)} Total XP ${wasteland(target).xp}.`, CHAT_COLORS.admin);
      if (op === "set") {
        if (!Number.isFinite(n) || n < 1 || n > WASTELAND.maxLevel) return notify(player, `Usage: /alevel <player> set <1-${WASTELAND.maxLevel}>`, "warning", "admin");
        setXp(target, xpForLevel(n), by);
        return notify(player, `${target.record.characterName} is now Wasteland level ${n}.`, "success", "admin");
      }
      if (op === "add") {
        if (!Number.isFinite(n) || n === 0 || Math.abs(n) > MAX_XP) return notify(player, "Usage: /alevel <player> add <xp> (negative takes away)", "warning", "admin");
        setXp(target, wasteland(target).xp + n, by);
        return notify(player, `${n > 0 ? "Gave" : "Took"} ${Math.abs(n)} XP ${n > 0 ? "to" : "from"} ${target.record.characterName}: now level ${wastelandLevel(target)}.`, "success", "admin");
      }
      notify(player, "Usage: /alevel <player> [info | set <level> | add <xp>]", "warning", "admin");
    },
  });
}

export function start(): void {
  if (ticker === null) ticker = setInterval(tick, TICK_MS);
}

export function stop(): void {
  if (ticker !== null) clearInterval(ticker);
  ticker = null;
  activity.clear();
}

export { LEVEL_GATES, WASTELAND_XP };
