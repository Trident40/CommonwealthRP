/**
 * Medical: nobody dies outright in the Commonwealth Frontier.
 *
 *  1. A hit that would kill (playerHit / npcAttack) is intercepted: `hit.setDamage(0)` and the
 *     victim goes into the game's own bleedout state instead.
 *  2. Anything that still kills (a fall, radiation, a blast the server never saw as a hit) is
 *     caught on playerDeath: the player is respawned where they fell and put into bleedout.
 *  3. Bleedout lasts 120 s. A Stimpak applied by someone else (Activate on the body, /revive, or the
 *     interaction wheel) gets them up. Otherwise they wake at the nearest clinic and pay the fee.
 *     /giveup does the same once 30 s have passed.
 *
 * Other modules learn about it through the resource-private local events
 *   "cfrp:downed"  (victimId: number, attackerId: number | null)
 *   "cfrp:up"      (playerId: number)
 */
import { who } from "./names.js";
import { CHAT_COLORS, CLINICS, FORMS, MEDICAL, RANGES, VANILLA_CRIME, WORLD_COLORS } from "../shared/config.js";
import type { WorldLocation } from "../shared/types.js";
import { audit, markAccountDirty, resolveLocation } from "./database.js";
import {
  addDisconnectHook,
  clinicFeeFor,
  chatTo,
  characterName,
  findPlayer,
  getSession,
  getSessionById,
  addCharacterLoadedHook,
  handleClient,
  isInSafeZone,
  isNear,
  locationOrSpawn,
  HUB_SPAWN_KEY,
  notifier,
  pushProfile,
  refreshNametag,
  setMedicalShield,
  send,
  takeCaps,
  teleportTo,
  type Session,
} from "./players.js";
import { WASTELAND_XP, addWastelandXp } from "./levels.js";
import type { CommandRouter } from "./index.js";

/** Every notice from this module is a "medical" toast (shared look, icon and sound). */
const notify = notifier("medical");

interface DownedState {
  /** Set once the clinic move has started: the player stays down (and unhurtable) until they land. */
  leaving: boolean;
  /** Watchdog: consecutive checks that found the body standing while the server has them down. */
  standing: number;
  since: number;
  endsAt: number;
  attackerName: string | null;
  expiry: Timeout;
  blip: Blip | null;
  label: TextLabel | null;
}

interface ReviveState {
  targetId: number;
  ticker: Timeout;
  startedAt: number;
}

/** Players currently in bleedout, by server id. */
const downed = new Map<number, DownedState>();
/** Players who died outright and are being brought back into bleedout. */
const recovering = new Map<number, Timeout>();
/** Revives in progress, by rescuer id. */
const revives = new Map<number, ReviveState>();
/** Short-lived timers for players being moved to a clinic, so they can be cleared on disconnect. */
const clinicTimers = new Map<number, Timeout>();

const DEATH_TO_BLEEDOUT_MS = 2500;
const CLINIC_TELEPORT_DELAY_MS = 1200;
/** After the clinic teleport, how long the body stays down while the clinic area loads in. */
const CLINIC_LAND_MS = 2500;
/** Unhurtable this long after a clinic wake or a revive, so whoever downed them can't do it again at once. */
const WAKE_SHIELD_SECONDS = 12;
const REVIVE_SHIELD_SECONDS = 5;
const WATCHDOG_MS = 2000;

export function isDowned(player: Player): boolean {
  return downed.has(player.id) || recovering.has(player.id);
}

// ---------------------------------------------------------------------------------------------
// Going down
// ---------------------------------------------------------------------------------------------

function sendBleedout(session: Session): void {
  const state = downed.get(session.id);
  if (!state) {
    send(session.player, "cfrp:bleedout", {
      active: false,
      remainingMs: 0,
      totalMs: MEDICAL.bleedoutMs,
      giveUpAfterMs: MEDICAL.giveUpAfterMs,
      attackerName: null,
    });
    return;
  }
  const now = Date.now();
  const clinic = nearestClinicTo(session.player);
  const byPlayer = state.attackerName !== null;
  send(session.player, "cfrp:bleedout", {
    active: true,
    remainingMs: Math.max(0, state.endsAt - now),
    totalMs: MEDICAL.bleedoutMs,
    giveUpAfterMs: Math.max(0, state.since + MEDICAL.giveUpAfterMs - now),
    attackerName: state.attackerName,
    phase: state.leaving ? "clinic" : "down",
    clinicName: clinic.name,
    clinicFee: clinicFeeFor(session.record, clinic.fee, byPlayer),
    medicsNearby: medicsNear(session),
  });
}

/** Players near a downed one who carry a Stimpak and could get them up. */
function medicsNear(session: Session): number {
  let n = 0;
  try {
    for (const other of Player.getInRange(session.player, MEDICAL.medicHintRange, { limit: 64 })) {
      if (other.id === session.id) continue;
      const o = getSession(other);
      if (!o || !o.characterLoaded || o.downed) continue;
      if (other.getItemCount(MEDICAL.reviveItem) > 0) n++;
    }
  } catch {
    /* nobody around */
  }
  return n;
}

function goDown(session: Session, attacker: Player | null, cause: string): void {
  if (downed.has(session.id)) return;
  const { player } = session;
  const now = Date.now();
  const id = session.id;

  const expiry = setTimeout(() => {
    const again = getSessionById(id);
    if (again) sendToClinic(again, "You bled out before help arrived.");
  }, MEDICAL.bleedoutMs);

  let blip: Blip | null = null;
  let label: TextLabel | null = null;
  try {
    blip = Blip.create({ entity: player, label: "Someone is down", kind: "quest" });
    label = TextLabel.create({
      text: "CRITICALLY WOUNDED\n[Activate] apply a Stimpak",
      entity: player,
      height: 60,
      color: WORLD_COLORS.downedLabel,
      range: 1500,
    });
  } catch (error) {
    console.error(`[cfrp] downed markers for ${player.nickname}: ${String(error)}`);
  }

  const attackerName = attacker ? who(getSession(attacker)) : null;
  downed.set(id, { leaving: false, standing: 0, since: now, endsAt: now + MEDICAL.bleedoutMs, attackerName, expiry, blip, label });
  session.downed = true;
  cancelRevivesBy(id);
  // Nothing more can hurt a body on the ground; the shield also keeps a mob from "killing" it.
  setMedicalShield(player, true);

  // No setWeaponDrawn here: a held weapon state fights the game's bleedout (it stood players up again
  // inside safe zones, which hold the weapon away). The bleedout puts the weapon away itself.
  try {
    player.setWeaponDrawn(null);
  } catch {
    /* gone */
  }
  refreshNametag(session);
  sendBleedout(session);
  pushProfile(player);
  notify(player, "You are bleeding out. Someone with a Stimpak can revive you. After 30 s, hold H (or /giveup) to wake at a clinic.", "danger");
  for (const nearby of Player.getInRange(player, 3000, { limit: 64 })) {
    if (nearby.id === attacker?.id || nearby.id === id) continue;
    chatTo(nearby, `You hear someone cry out in pain nearby.`, CHAT_COLORS.danger);
    try {
      if (nearby.getItemCount(MEDICAL.reviveItem) > 0) {
        notify(nearby, `${who(session)} is down ${Math.round(nearby.position.distance(player.position) / 70)} m away. Walk up and Activate them to use a Stimpak.`, "info");
      }
    } catch {
      /* gone */
    }
  }
  audit("medical", `${session.accountId} (${session.record.characterName}) downed by ${attackerName ?? cause}`);
  void Events.emitLocal("cfrp:downed", id, attacker ? attacker.id : null);
}

function clearDowned(session: Session): void {
  const state = downed.get(session.id);
  if (state) {
    clearTimeout(state.expiry);
    state.blip?.destroy();
    state.label?.destroy();
    downed.delete(session.id);
  }
  const pending = recovering.get(session.id);
  if (pending) {
    clearTimeout(pending);
    recovering.delete(session.id);
  }
  session.downed = false;
  cancelRevivesOn(session.id);
}

/** Back on their feet where they lie. The game's bleedout exit restores full health; trim it after. */
function getUp(session: Session, healthFraction: number): void {
  clearDowned(session);
  setMedicalShield(session.player, REVIVE_SHIELD_SECONDS);
  sendBleedout(session);
  refreshNametag(session);
  pushProfile(session.player);
  const id = session.id;
  const timer = setTimeout(() => {
    clinicTimers.delete(id);
    const again = getSessionById(id);
    if (!again || again.player.isDead) return;
    again.player.health = Math.max(1, Math.round(again.player.maxHealth * healthFraction));
  }, CLINIC_TELEPORT_DELAY_MS);
  clinicTimers.set(id, timer);
  void Events.emitLocal("cfrp:up", id);
}

function nearestClinicTo(player: Player): { name: string; fee: number; location: WorldLocation } {
  let best: { name: string; fee: number; location: WorldLocation; d: number } | null = null;
  for (const clinic of CLINICS) {
    const location = resolveLocation(clinic.locationKey);
    if (!location) continue;
    const p = location.position;
    // Diamond City's worldspace shares the Commonwealth's coordinates, so outdoor distances compare;
    // an interior's coordinates don't, so from inside one only a clinic in that same cell counts as near.
    const here = player.getSpace();
    const same = !here || (here.interiorCell === 0 ? "worldSpace" in location.space : "interiorCell" in location.space && here.interiorCell === location.space.interiorCell);
    const d = player.position.distance(new Vector3(p.x, p.y, p.z)) + (same ? 0 : 1e7);
    if (!best || d < best.d) best = { name: clinic.name, fee: clinic.fee, location, d };
  }
  return best ?? { name: "the field clinic", fee: 0, location: locationOrSpawn(HUB_SPAWN_KEY) };
}

/**
 * Bleedout over (expired, gave up, or a second death): wake at the nearest clinic for a fee.
 *
 * Order matters. The player stays down and unhurtable while they are moved, and only gets up once
 * they stand at the clinic: getting up first (the old order) stood them up where they fell, at full
 * health, in front of whoever downed them, and a failed or slow teleport left them there.
 */
function sendToClinic(session: Session, why: string): void {
  const { player } = session;
  let state = downed.get(session.id);
  if (state?.leaving) return;
  const clinic = nearestClinicTo(player);
  // Downed by another player costs the full scaled fee; by an NPC, creature or fall, a share of it.
  const byPlayer = (state?.attackerName ?? null) !== null;
  const owed = clinicFeeFor(session.record, clinic.fee, byPlayer);
  const id = session.id;
  setMedicalShield(player, true);
  // Died while being laid down (the respawn-into-bleedout step): that step must not fire mid-move.
  const pending = recovering.get(id);
  if (pending) {
    clearTimeout(pending);
    recovering.delete(id);
  }
  const wasDead = player.isDead;
  if (wasDead) player.respawn(player.position, player.heading);
  // Not down yet (died again before the bleedout step): lay them down now, so the move looks and
  // behaves the same as any other: down, unhurtable, carried, up at the clinic.
  if (!state) {
    goDown(session, null, why);
    state = downed.get(id);
  }
  if (state) {
    state.leaving = true;
    clearTimeout(state.expiry);
    cancelRevivesOn(id);
    sendBleedout(session);
  }

  const moveOld = clinicTimers.get(id);
  if (moveOld) clearTimeout(moveOld);
  const move = setTimeout(() => {
    const again = getSessionById(id);
    if (!again) return;
    const sent = teleportTo(again.player, clinic.location);
    console.log(`[cfrp] ${again.player.nickname}: clinic move to ${clinic.name} ${sent ? "sent" : "REFUSED"} (${why})`);
    const land = setTimeout(() => {
      clinicTimers.delete(id);
      const back = getSessionById(id);
      if (!back) return;
      // Still somewhere else (the teleport was dropped while they were down): once more, now.
      if (!atLocation(back.player, clinic.location)) {
        console.warn(`[cfrp] ${back.player.nickname}: not at ${clinic.name} after the move; teleporting again`);
        teleportTo(back.player, clinic.location);
      }
      clearDowned(back);
      sendBleedout(back);
      setMedicalShield(back.player, WAKE_SHIELD_SECONDS);
      // The game's bleedout exit restores full health; set it again once that has played out.
      setTimeout(() => {
        const s2 = getSessionById(id);
        if (!s2 || s2.downed) return;
        if (s2.player.isDead) s2.player.respawn(s2.player.position, s2.player.heading);
        s2.player.health = s2.player.maxHealth;
        if (!atLocation(s2.player, clinic.location)) teleportTo(s2.player, clinic.location);
      }, 800);
      const fee = Math.min(back.player.getCaps(), owed);
      if (fee > 0) takeCaps(back, fee);
      refreshNametag(back);
      pushProfile(back.player);
      notify(back.player, `${why} You woke up at ${clinic.name}.${fee > 0 ? ` Treatment cost ${fee} caps.` : owed === 0 ? " Treatment was free (new to the wasteland)." : ""} You're shielded for ${WAKE_SHIELD_SECONDS} s.`, "warning");
      void Events.emitLocal("cfrp:up", id);
    }, CLINIC_LAND_MS);
    clinicTimers.set(id, land);
  }, wasDead ? CLINIC_TELEPORT_DELAY_MS * 2 : CLINIC_TELEPORT_DELAY_MS);
  clinicTimers.set(id, move);
  audit("medical", `${session.accountId} (${session.record.characterName}) to ${clinic.name}: ${why}`);
}

/** Close enough to a saved spot, in the same space, to count as there. */
function atLocation(player: Player, location: WorldLocation): boolean {
  try {
    const space = player.getSpace();
    if (space) {
      if ("interiorCell" in location.space && space.interiorCell !== location.space.interiorCell) return false;
      if ("worldSpace" in location.space && space.interiorCell === 0 && space.worldSpace !== location.space.worldSpace) return false;
    }
    const p = location.position;
    return player.position.distance(new Vector3(p.x, p.y, p.z)) < 1500;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------------------------
// Watchdog: the server is the only judge of who is down. Every couple of seconds, make the game
// agree: a downed body standing up is put back down (and held if that keeps failing); a body still
// down in the game whom the server let up is stood up.
// ---------------------------------------------------------------------------------------------

let watchdog: Timeout | null = null;

function checkBodies(): void {
  const now = Date.now();
  for (const [id, state] of downed) {
    const session = getSessionById(id);
    if (!session) continue;
    const p = session.player;
    if (p.isDead) {
      if (!state.leaving && !recovering.has(id)) p.respawn(p.position, p.heading);
      continue;
    }
    if (now - state.since < 3000) continue;
    if (!p.isBleedingOut) {
      state.standing++;
      sendBleedout(session); // the client re-enters the game's bleedout on every send
      if (state.standing === 3) console.warn(`[cfrp] ${p.nickname}: down on the server but standing in the game; re-applying`);
    } else {
      state.standing = 0;
      if (now % 10000 < WATCHDOG_MS) sendBleedout(session); // refresh the clock and the medic count
    }
  }
  for (const session of allDownedMismatches()) {
    console.warn(`[cfrp] ${session.player.nickname}: still down in the game but not on the server; standing them up`);
    sendBleedout(session);
  }
}

function allDownedMismatches(): Session[] {
  const out: Session[] = [];
  for (const p of Player.all()) {
    if (downed.has(p.id) || recovering.has(p.id) || clinicTimers.has(p.id)) continue;
    try {
      if (!p.isBleedingOut) continue;
    } catch {
      continue;
    }
    const s = getSession(p);
    if (s?.characterLoaded) out.push(s);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Hit interception
// ---------------------------------------------------------------------------------------------

function wouldKill(victim: Player, damage: number): boolean {
  return damage > 0 && victim.health - damage < MEDICAL.lethalHealthFloor;
}

Events.on("playerHit", (attacker, victim, damage, kind, _vatsChance, _limb, _weapon, hit) => {
  const victimSession = getSession(victim);
  if (!victimSession) return true;
  // Nobody on the character screen hurts or is hurt.
  if (!victimSession.characterLoaded || getSession(attacker)?.characterLoaded === false) return false;
  if (damage > 0) victimSession.lastHurtAt = Date.now();

  // Nobody is hurt while down, and nobody inside a safe zone is hurt at all.
  if (isDowned(victim)) return false;
  if (isInSafeZone(victim) || isInSafeZone(attacker)) return false;

  const attackerSession = getSession(attacker);
  if (attackerSession && (attackerSession.downed || attackerSession.cuffedBy !== null)) return false;

  // A hazard carries no damage figure; its spell runs in the victim's game and playerDeath catches it.
  if (kind === "hazard") return true;

  if (wouldKill(victim, damage)) {
    hit.setDamage(0);
    goDown(victimSession, attacker, kind);
  }
  return true;
});

Events.on("npcAttack", (npc, victim, damage, _kind, _limb, _weapon, hit) => {
  const victimSession = getSession(victim);
  if (!victimSession) return true;
  if (!victimSession.characterLoaded) return false;
  if (damage > 0) victimSession.lastHurtAt = Date.now();
  if (isDowned(victim)) return false;
  if (wouldKill(victim, damage)) {
    hit.setDamage(0);
    goDown(victimSession, null, npc.name || "a creature");
  }
  return true;
});

// Safety net: deaths the hit hooks could not see.
Events.on("playerDeath", (player, killer) => {
  const session = getSession(player);
  if (!session) {
    setTimeout(() => {
      if (player.isDead) player.respawn();
    }, 5000);
    return;
  }
  if (!session.characterLoaded) {
    // Should not happen (unhurtable on the character screen); stand them back up there.
    setTimeout(() => {
      if (player.isDead) player.respawn(player.position, player.heading);
    }, 2000);
    return;
  }

  if (downed.get(player.id)?.leaving || clinicTimers.has(player.id)) {
    // Already on the way to a clinic: just stand the body back up, the move carries on.
    setTimeout(() => {
      if (player.isDead) player.respawn(player.position, player.heading);
    }, 1000);
    return;
  }
  if (downed.has(player.id) || recovering.has(player.id)) {
    // Died again while already down or coming back: that one is final.
    sendToClinic(session, "Your wounds were too severe.");
    return;
  }

  // Bring them back where they fell, then lay them down once the respawn has played out.
  player.respawn(player.position, player.heading);
  const id = player.id;
  const killerId = killer?.id ?? null;
  const timer = setTimeout(() => {
    recovering.delete(id);
    const again = getSessionById(id);
    if (!again || again.player.isDead) return;
    const killerAgain = killerId !== null ? Player.getById(killerId) : null;
    goDown(again, killerAgain, "a fatal accident");
  }, DEATH_TO_BLEEDOUT_MS);
  recovering.set(id, timer);
});

// ---------------------------------------------------------------------------------------------
// Revives
// ---------------------------------------------------------------------------------------------

function cancelRevivesBy(rescuerId: number): void {
  const state = revives.get(rescuerId);
  if (!state) return;
  clearInterval(state.ticker);
  revives.delete(rescuerId);
  const rescuer = getSessionById(rescuerId);
  if (rescuer) send(rescuer.player, "cfrp:progress", { id: "revive", label: "", progress: -1 });
}

function cancelRevivesOn(targetId: number): void {
  for (const [rescuerId, state] of revives) if (state.targetId === targetId) cancelRevivesBy(rescuerId);
}

/** Starts applying a Stimpak to a downed player. Returns a refusal reason, or null on success. */
export function startRevive(rescuer: Session, target: Player): string | null {
  const targetSession = getSession(target);
  if (!targetSession || !downed.has(target.id)) return `${characterName(target)} is not down.`;
  if (rescuer.id === target.id) return "You cannot treat yourself.";
  if (rescuer.downed) return "You are down yourself.";
  if (rescuer.cuffedBy !== null) return "Your hands are cuffed.";
  if (revives.has(rescuer.id)) return "You are already treating someone.";
  for (const state of revives.values()) if (state.targetId === target.id) return "Someone is already treating them.";
  if (!isNear(rescuer.player, target, RANGES.interact)) return `${characterName(target)} is too far away.`;
  if (rescuer.player.getItemCount(MEDICAL.reviveItem) < 1) return "You need a Stimpak.";

  const startedAt = Date.now();
  const totalMs = MEDICAL.reviveSeconds * 1000;
  const rescuerId = rescuer.id;
  const targetId = target.id;
  const ticker = setInterval(() => {
    const r = getSessionById(rescuerId);
    const t = getSessionById(targetId);
    if (!r || !t || !downed.has(targetId) || r.downed || !isNear(r.player, t.player, RANGES.interact)) {
      if (r) notify(r.player, "Treatment interrupted.", "warning");
      cancelRevivesBy(rescuerId);
      return;
    }
    const progress = Math.min(1, (Date.now() - startedAt) / totalMs);
    send(r.player, "cfrp:progress", { id: "revive", label: `Treating ${who(t)}`, progress });
    if (progress < 1) return;

    cancelRevivesBy(rescuerId);
    if (!r.player.removeItem(FORMS.STIMPAK, 1)) {
      notify(r.player, "You fumble for a Stimpak and come up empty.", "warning");
      return;
    }
    getUp(t, MEDICAL.reviveHealthFraction);
    r.record.stats.revives += 1;
    markAccountDirty(r.accountId);
    notify(r.player, `You stabilised ${who(t)}.`, "success");
    notify(t.player, `${who(r)} jabbed a Stimpak into you. You are back on your feet.`, "success");
    audit("medical", `${r.accountId} (${r.record.characterName}) revived ${t.accountId} (${t.record.characterName})`);
    addWastelandXp(r, WASTELAND_XP.revive, `Revived ${t.record.characterName}.`, { onceKey: `revive:${t.characterKey}`, onceMinutes: 20 });
  }, 250);

  revives.set(rescuerId, { targetId, ticker, startedAt });
  notify(rescuer.player, `Applying a Stimpak to ${who(targetSession)}. Stay close.`, "info");
  return null;
}

Events.on("playerActivatePlayer", (player, target) => {
  if (!downed.has(target.id)) return;
  const session = getSession(player);
  if (!session) return;
  const refused = startRevive(session, target);
  if (refused) notify(player, refused, "warning");
});

function giveUp(session: Session): void {
  const state = downed.get(session.id);
  if (!state) return notify(session.player, "You are not bleeding out.", "warning");
  if (state.leaving) return notify(session.player, "You're already on your way to the clinic.", "info");
  const wait = state.since + MEDICAL.giveUpAfterMs - Date.now();
  if (wait > 0) return notify(session.player, `Hold on. You can give up in ${Math.ceil(wait / 1000)} s.`, "warning");
  sendToClinic(session, "You stopped fighting it.");
}

handleClient("cfrp:bleedout:giveup", 1000, (session) => giveUp(session));

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export function init(router: CommandRouter): void {
  router.register({
    name: "revive",
    usage: "/revive <id|name>",
    description: "Apply a Stimpak to a downed player next to you.",
    category: "Medical",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const found = findPlayer(args[0]);
      if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      const refused = startRevive(session, found.player);
      if (refused) notify(player, refused, "warning");
    },
  });

  router.register({
    name: "giveup",
    usage: "/giveup",
    description: "Stop waiting for help and wake at the nearest clinic.",
    category: "Medical",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (session) giveUp(session);
    },
  });

  router.register({
    name: "arevive",
    usage: "/arevive <id|name>",
    description: "Admin: get a downed player up at full health.",
    category: "Admin",
    adminOnly: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0] ?? String(player.id));
      if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      const target = getSession(found.player);
      if (!target || !downed.has(target.id)) return chatTo(player, "They are not down.", CHAT_COLORS.warning);
      getUp(target, 1);
      audit("admin", `${player.nickname} admin-revived ${target.accountId}`);
      notify(found.player, "An admin got you back on your feet.", "success");
    },
  });
}

// ---------------------------------------------------------------------------------------------
// State resend and lifecycle
// ---------------------------------------------------------------------------------------------

/** Re-sends bleedout state after a client (re)loads its scripts. */
export function resendState(session: Session): void {
  if (downed.has(session.id)) sendBleedout(session);
}

addDisconnectHook((session) => {
  if (downed.has(session.id) || recovering.has(session.id)) {
    session.record.pendingClinic = true;
    audit("medical", `${session.accountId} (${session.record.characterName}) left while bleeding out`);
  }
  clearDowned(session);
  cancelRevivesBy(session.id);
  setMedicalShield(session.player, false);
  const timer = clinicTimers.get(session.id);
  if (timer) clearTimeout(timer);
  clinicTimers.delete(session.id);
});

export function start(): void {
  if (watchdog === null) watchdog = setInterval(checkBodies, WATCHDOG_MS);
}

export function stop(): void {
  if (watchdog !== null) clearInterval(watchdog);
  watchdog = null;
  for (const [id] of downed) {
    const session = getSessionById(id);
    if (session) {
      clearDowned(session);
      sendBleedout(session);
      setMedicalShield(session.player, false);
      refreshNametag(session);
    }
  }
  for (const [id, timer] of recovering) {
    clearTimeout(timer);
    recovering.delete(id);
  }
  for (const rescuerId of [...revives.keys()]) cancelRevivesBy(rescuerId);
  for (const timer of clinicTimers.values()) clearTimeout(timer);
  clinicTimers.clear();
}

// ---------------------------------------------------------------------------------------------
// Vanilla guards: wipe the game's crime gold once a player is back up (revive, clinic, rejoin).
// ---------------------------------------------------------------------------------------------

/** Crime factions (form IDs) that raised a bounty on each player this session. */
const crimeFactions = new Map<number, Set<number>>();

Events.on("playerBountyChange", (player: Player, faction: number, bounty: number) => {
  if (!(player instanceof Player) || bounty <= 0) return;
  let set = crimeFactions.get(player.id);
  if (!set) crimeFactions.set(player.id, (set = new Set()));
  set.add(faction);
});

Events.on("playerDisconnect", (player: Player) => {
  if (player instanceof Player) crimeFactions.delete(player.id);
});

export function clearVanillaCrime(session: Session, why: string): void {
  if (!VANILLA_CRIME.clearOnRecover) return;
  const targets: (number | string)[] = [...VANILLA_CRIME.factions, ...(crimeFactions.get(session.id) ?? [])];
  let cleared = 0;
  for (const faction of targets) {
    try {
      if (session.player.getBounty(faction) > 0 && session.player.setBounty(faction, 0)) cleared++;
    } catch {
      /* no such faction in this game's data */
    }
  }
  crimeFactions.delete(session.id);
  if (cleared > 0) {
    console.log(`[cfrp] ${session.player.nickname}: cleared the game's crime gold with ${cleared} faction(s) (${why})`);
    audit("crime", `${session.accountId} (${session.record.characterName}) vanilla crime gold cleared: ${why}`);
  }
}

Events.onLocal("cfrp:up", (...args: unknown[]) => {
  const session = typeof args[0] === "number" ? getSessionById(args[0]) : null;
  if (!session) return;
  clearVanillaCrime(session, "back up");
  // Once more after the guards had a moment to notice: their game reports the bounty late.
  const id = session.id;
  setTimeout(() => {
    const again = getSessionById(id);
    if (again?.characterLoaded && !again.downed) clearVanillaCrime(again, "back up +5s");
  }, 5000);
});

addCharacterLoadedHook((session) => {
  const id = session.id;
  setTimeout(() => {
    const again = getSessionById(id);
    if (again?.characterLoaded) clearVanillaCrime(again, "joined");
  }, 4000);
});
