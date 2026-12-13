/**
 * Survival needs: hunger, thirst and energy, 0 to 100, saved with the character.
 *
 *  - Drain each minute of active play (NEEDS.drainPerMinute), a fifth of that while idle, none
 *    while down, jailed, on the character screen or offline. Sprinting tires faster.
 *  - Food and drink: the game reports an item used up (inventoryChange, a loss with no container
 *    on the other side and no drop or craft around it); NEED_ITEMS says what each one restores.
 *  - Sleep: a bed (the game's sleep menu, playerSleepWait) or /rest standing still in a safe zone.
 *  - Low: a warning. Empty: slow health loss that stops at NEEDS.healthFloor of max health, and no
 *    sprinting when exhausted. Nobody dies of it.
 */
import { NEEDS, NEED_ITEMS } from "../shared/config.js";
import type { NeedsDTO } from "../shared/types.js";
import { audit, markAccountDirty } from "./database.js";
import {
  addCharacterLoadedHook,
  addDisconnectHook,
  allSessions,
  findPlayer,
  getSession,
  getSessionById,
  isInSafeZone,
  notify,
  send,
  toast,
  type Session,
} from "./players.js";
import type { CommandRouter } from "./index.js";

export type Need = "hunger" | "thirst" | "energy";
const NEED_NAMES: Record<Need, string> = { hunger: "Hunger", thirst: "Thirst", energy: "Energy" };
const LOW_TEXT: Record<Need, string> = {
  hunger: "Your stomach is growling. Find something to eat.",
  thirst: "Your mouth is dry. Find something to drink.",
  energy: "You're worn out. Rest a while or find a bed.",
};
const EMPTY_TEXT: Record<Need, string> = {
  hunger: "You're starving. You're losing health until you eat.",
  thirst: "You're badly dehydrated. You're losing health until you drink.",
  energy: "You're exhausted: no sprinting, and you're losing health until you rest.",
};

interface Track {
  x: number;
  y: number;
  z: number;
  /** Which needs were already warned about at "low" and at "empty" (cleared when they recover). */
  warnedLow: Set<Need>;
  warnedEmpty: Set<Need>;
  sprintSamples: number;
  samples: number;
  lastDrop: number;
  lastCraft: number;
  rest: { timer: ReturnType<typeof setInterval>; left: number; x: number; y: number; z: number } | null;
  lastSent: string;
}

const tracks = new Map<number, Track>();

/** Called with each food or drink a player used (disease from raw meat and dirty water). */
const consumeHooks: ((session: Session, form: number) => void)[] = [];
export function onConsume(fn: (session: Session, form: number) => void): void {
  consumeHooks.push(fn);
}

/** Diseases scale the drain of a need (1 = normal). */
const drainModifiers: ((session: Session, need: Need) => number)[] = [];
export function addDrainModifier(fn: (session: Session, need: Need) => number): void {
  drainModifiers.push(fn);
}
function drainFactor(session: Session, need: Need): number {
  let f = 1;
  for (const fn of drainModifiers) f *= Math.max(0, fn(session, need));
  return f;
}

/** Ailments to show with the needs bars (server/disease.ts fills it). */
let ailmentsOf: (session: Session) => NeedsDTO["ailments"] = () => [];
export function setAilmentSource(fn: (session: Session) => NeedsDTO["ailments"]): void {
  ailmentsOf = fn;
}

/** Other modules (rented rooms) add places where /rest works besides the safe zones. */
const restSpots: ((session: Session) => boolean)[] = [];
export function addRestSpot(check: (session: Session) => boolean): void {
  restSpots.push(check);
}

function track(session: Session): Track {
  let t = tracks.get(session.id);
  if (!t) {
    const p = session.player.position;
    t = { x: p.x, y: p.y, z: p.z, warnedLow: new Set(), warnedEmpty: new Set(), sprintSamples: 0, samples: 0, lastDrop: 0, lastCraft: 0, rest: null, lastSent: "" };
    tracks.set(session.id, t);
  }
  return t;
}

const clamp = (n: number): number => Math.min(100, Math.max(0, n));

export function needsOf(session: Session): NeedsDTO {
  const n = session.record.needs;
  const t = tracks.get(session.id);
  return {
    enabled: NEEDS.enabled,
    hunger: Math.round(n.hunger),
    thirst: Math.round(n.thirst),
    energy: Math.round(n.energy),
    exhausted: NEEDS.enabled && n.energy <= NEEDS.noSprintBelow,
    resting: t?.rest ? t.rest.left : null,
    ailments: ailmentsOf(session),
  };
}

export function pushNeeds(session: Session, force = false): void {
  if (!session.characterLoaded) return;
  const dto = needsOf(session);
  const key = JSON.stringify(dto);
  const t = track(session);
  if (!force && key === t.lastSent) return;
  t.lastSent = key;
  send(session.player, "cfrp:needs", dto);
}

/** Changes one or more needs by a delta; warnings clear once a need is back over the line. */
export function adjustNeeds(session: Session, change: Partial<Record<Need, number>>): void {
  const n = session.record.needs;
  const t = track(session);
  for (const need of Object.keys(change) as Need[]) {
    const d = change[need] ?? 0;
    if (!Number.isFinite(d) || d === 0) continue;
    n[need] = clamp(n[need] + d);
    if (n[need] > NEEDS.low + 5) t.warnedLow.delete(need);
    if (n[need] > NEEDS.empty + 3) t.warnedEmpty.delete(need);
  }
  markAccountDirty(session.accountId);
  pushNeeds(session);
}

function setNeed(session: Session, need: Need, value: number): void {
  adjustNeeds(session, { [need]: clamp(value) - session.record.needs[need] });
}

// ---------------------------------------------------------------------------------------------
// The minute tick
// ---------------------------------------------------------------------------------------------

function tick(session: Session): void {
  if (!NEEDS.enabled || !session.characterLoaded || session.downed || session.record.jailSecondsRemaining > 0) return;
  const t = track(session);
  const p = session.player.position;
  const moved = Math.hypot(p.x - t.x, p.y - t.y, p.z - t.z) >= 150;
  t.x = p.x;
  t.y = p.y;
  t.z = p.z;
  const active = moved || Date.now() - session.lastActiveAt < 5 * 60_000;
  const f = active ? 1 : NEEDS.idleFactor;
  const sprinting = t.samples > 0 && t.sprintSamples / t.samples > 0.5;
  t.samples = 0;
  t.sprintSamples = 0;
  const n = session.record.needs;
  n.hunger = clamp(n.hunger - NEEDS.drainPerMinute.hunger * f * drainFactor(session, "hunger"));
  n.thirst = clamp(n.thirst - NEEDS.drainPerMinute.thirst * f * drainFactor(session, "thirst"));
  if (!t.rest) n.energy = clamp(n.energy - (NEEDS.drainPerMinute.energy * f + (sprinting ? NEEDS.sprintEnergyPerMinute : 0)) * drainFactor(session, "energy"));
  markAccountDirty(session.accountId);

  let hurt = 0;
  for (const need of ["thirst", "hunger", "energy"] as Need[]) {
    if (n[need] <= NEEDS.empty) {
      hurt += NEEDS.emptyHealthPercentPerMinute;
      if (!t.warnedEmpty.has(need)) {
        t.warnedEmpty.add(need);
        toast(session.player, "needs", NEED_NAMES[need], EMPTY_TEXT[need], "warning");
      }
    } else if (n[need] <= NEEDS.low && !t.warnedLow.has(need)) {
      t.warnedLow.add(need);
      toast(session.player, "needs", NEED_NAMES[need], LOW_TEXT[need], "warning");
    }
  }
  if (hurt > 0) {
    try {
      const max = session.player.maxHealth;
      const floor = max * NEEDS.healthFloor;
      const now = session.player.health;
      if (now > floor) session.player.health = Math.max(floor, now - (max * hurt) / 100);
    } catch {
      /* not reported yet */
    }
  }
  pushNeeds(session);
}

// ---------------------------------------------------------------------------------------------
// Eating and drinking
// ---------------------------------------------------------------------------------------------

Events.on("itemDrop", (player: Player) => {
  if (player instanceof Player) {
    const s = getSession(player);
    if (s) track(s).lastDrop = Date.now();
  }
  return true;
});

Events.on("playerCraft", (player: Player) => {
  if (player instanceof Player) {
    const s = getSession(player);
    if (s) track(s).lastCraft = Date.now();
  }
});

Events.on("inventoryChange", (player: Player, changes: { form: number; delta: number; from: number | null }[]) => {
  if (!NEEDS.enabled || !(player instanceof Player) || !Array.isArray(changes)) return true;
  const session = getSession(player);
  if (!session?.characterLoaded) return true;
  const t = track(session);
  const now = Date.now();
  if (now - t.lastDrop < 1500 || now - t.lastCraft < 3000) return true;
  // Several items gone at once is a transfer or a script, not a meal: count one bite per report.
  const used = changes.filter((c) => c.delta < 0 && c.from === null && NEED_ITEMS[c.form]);
  if (used.length !== 1) return true;
  const item = NEED_ITEMS[used[0]!.form]!;
  for (const fn of consumeHooks) fn(session, used[0]!.form);
  const times = Math.min(3, Math.abs(used[0]!.delta));
  adjustNeeds(session, {
    hunger: (item.hunger ?? 0) * times,
    thirst: (item.thirst ?? 0) * times,
    energy: (item.energy ?? 0) * times,
  });
  return true;
});

// ---------------------------------------------------------------------------------------------
// Sleep and rest
// ---------------------------------------------------------------------------------------------

Events.on("playerSleepWait", (player: Player, _ref: number, sleep: boolean) => {
  if (!NEEDS.enabled || !(player instanceof Player) || !sleep) return true;
  const session = getSession(player);
  if (!session?.characterLoaded) return true;
  const n = session.record.needs;
  const wait = n.sleptAt + NEEDS.bedCooldownMinutes * 60_000 - Date.now();
  if (wait > 0) {
    notify(player, `You've only just slept. Try again in ${Math.ceil(wait / 60_000)} min.`, "info", "needs");
    return true;
  }
  n.sleptAt = Date.now();
  adjustNeeds(session, { energy: NEEDS.bedEnergy });
  toast(player, "needs", "Rested", "You slept in a bed. Energy restored.", "success");
  return true;
});

function stopRest(session: Session, why: string | null): void {
  const t = tracks.get(session.id);
  if (!t?.rest) return;
  clearInterval(t.rest.timer);
  t.rest = null;
  send(session.player, "cfrp:progress", { id: "rest", label: "", progress: -1 });
  if (why) notify(session.player, why, "info", "needs");
  pushNeeds(session, true);
}

function startRest(session: Session): void {
  const { player } = session;
  const n = session.record.needs;
  const t = track(session);
  if (t.rest) return notify(player, "You're already resting.", "info", "needs");
  const inBed = restSpots.some((ok) => ok(session));
  if (!isInSafeZone(player) && !inBed) {
    return notify(player, "You can only rest somewhere safe: a safe zone or your rented room. Beds work anywhere.", "warning", "needs");
  }
  const gain = inBed ? NEEDS.bedEnergy : NEEDS.restEnergy;
  const wait = n.restedAt + (inBed ? NEEDS.bedCooldownMinutes : NEEDS.restCooldownMinutes) * 60_000 - Date.now();
  if (wait > 0) return notify(player, `You rested recently. Try again in ${Math.ceil(wait / 60_000)} min, or find a bed.`, "info", "needs");
  const p = player.position;
  const id = session.id;
  const total = NEEDS.restSeconds;
  t.rest = {
    left: total,
    x: p.x,
    y: p.y,
    z: p.z,
    timer: setInterval(() => {
      const s = getSessionById(id);
      const tr = s ? tracks.get(s.id) : undefined;
      if (!s || !tr?.rest) return;
      const at = s.player.position;
      if (s.downed || Math.hypot(at.x - tr.rest.x, at.y - tr.rest.y) > 60) return stopRest(s, "You got up. Rest interrupted.");
      tr.rest.left--;
      send(s.player, "cfrp:progress", { id: "rest", label: "Resting", progress: (total - tr.rest.left) / total });
      if (tr.rest.left <= 0) {
        stopRest(s, null);
        s.record.needs.restedAt = Date.now();
        adjustNeeds(s, { energy: gain });
        toast(s.player, "needs", "Rested", inBed ? `You slept in your own bed. +${gain} energy.` : `You feel a little better. +${gain} energy.`, "success");
      }
    }, 1000),
  };
  notify(player, `Resting for ${total} seconds. Don't move.`, "info", "needs");
}

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------

export function init(router: CommandRouter): void {
  addCharacterLoadedHook((session) => {
    tracks.delete(session.id);
    pushNeeds(session, true);
  });
  addDisconnectHook((session) => {
    stopRest(session, null);
    tracks.delete(session.id);
  });

  // Sprint sampling every 5 s, the drain every minute.
  setInterval(() => {
    for (const s of allSessions()) {
      if (!s.characterLoaded) continue;
      const t = track(s);
      t.samples++;
      try {
        if (s.player.isSprinting) t.sprintSamples++;
      } catch {
        /* unknown */
      }
    }
  }, 5000);
  setInterval(() => {
    for (const s of allSessions()) {
      try {
        tick(s);
      } catch (error) {
        console.error(`[cfrp] needs tick for ${s.player.nickname}: ${String(error)}`);
      }
    }
  }, 60_000);

  router.register({
    name: "needs",
    aliases: ["hunger", "thirst"],
    usage: "/needs",
    description: "Your hunger, thirst and energy.",
    category: "General",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session) return;
      const n = needsOf(session);
      toast(player, "needs", "Survival", `Hunger ${n.hunger} · Thirst ${n.thirst} · Energy ${n.energy}. Eat, drink, sleep in a bed, or /rest in a safe zone.`);
      pushNeeds(session, true);
    },
  });

  router.register({
    name: "rest",
    aliases: ["sleep"],
    usage: "/rest",
    description: "Rest a while somewhere safe to get some energy back.",
    category: "General",
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      if (!NEEDS.enabled) return notify(player, "Survival needs are off on this server.", "info", "needs");
      startRest(session);
    },
  });

  router.register({
    name: "setneeds",
    aliases: ["feed"],
    usage: "/setneeds <player> [all|hunger|thirst|energy] [0-100]",
    description: "Admin: set a player's needs (default: fill all).",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0]);
      if ("error" in found) return notify(player, found.error, "warning", "admin");
      const target = getSession(found.player);
      if (!target?.characterLoaded) return notify(player, "They have no character in the world.", "warning", "admin");
      const which = (args[1] ?? "all").toLowerCase();
      const value = args[2] === undefined ? 100 : Math.floor(Number(args[2]));
      if (!Number.isFinite(value) || value < 0 || value > 100) return notify(player, "Value must be 0 to 100.", "warning", "admin");
      const needs: Need[] = which === "all" ? ["hunger", "thirst", "energy"] : (["hunger", "thirst", "energy"] as Need[]).filter((n) => n === which);
      if (needs.length === 0) return notify(player, "Usage: /setneeds <player> [all|hunger|thirst|energy] [0-100]", "warning", "admin");
      for (const need of needs) setNeed(target, need, value);
      audit("admin", `${player.nickname} set ${needs.join("+")} of ${target.accountId} (${target.record.characterName}) to ${value}`);
      notify(player, `${target.record.characterName}: ${needs.join(", ")} set to ${value}.`, "success", "admin");
      if (target.player !== player) notify(target.player, "Staff adjusted your needs.", "info", "admin");
    },
  });

  console.log(`[cfrp] needs: ${NEEDS.enabled ? "hunger, thirst and energy on" : "off (NEEDS.enabled false)"}`);
}
