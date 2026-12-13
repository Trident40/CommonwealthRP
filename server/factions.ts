/**
 * Factions and the law.
 *
 * Lawmen (Diamond City Security, the Minutemen, the Brotherhood of Steel) clock on with /duty to
 * draw their loadout and police powers: cuffing, frisking, confiscating contraband, pressing
 * charges, arresting and jailing. Outlaws rob, crack safes and run chems; bounties follow them.
 * Every faction gets its own encrypted radio channels: keyed transmissions are heard as direct radio
 * voice by everyone tuned in, anywhere on the map.
 *
 * Player-to-player actions all go through `performInteraction`, shared by the chat commands, the
 * Activate button (playerActivatePlayer) and the terminal's interaction wheel.
 */
import { refreshPose } from "./poses.js";
import { learn, who } from "./names.js";
import {
  CHAT_COLORS,
  CONTRABAND_FORMS,
  CHEM_RECIPES,
  FACTIONS,
  FORMS,
  GAMEPLAY,
  JAIL,
  LAW,
  NAMETAG_COLORS,
  RADIO_CHANNELS,
  RANGES,
  VOICE,
  ECONOMY,
} from "../shared/config.js";
import type { BountyEntryDTO, FactionId, FriskResultDTO, InteractionAction, InteractionTargetDTO } from "../shared/types.js";
import {
  addBounty,
  allBounties,
  audit,
  clearBounty,
  getBounty,
  isStaff,
  markAccountDirty,
  markWorldDirty,
  saveWorld,
} from "./database.js";
import { isDowned, startRevive } from "./medical.js";
import {
  addCharacterLoadedHook,
  addDisconnectHook,
  addPositionSnapshotGuard,
  allSessions,
  asId,
  asInt,
  asObject,
  asText,
  broadcast,
  chatTo,
  distanceBetween,
  factionOf,
  findPlayer,
  gangCanInvite,
  gangInfo,
  gangInvite,
  getCaps,
  getSession,
  getSessionById,
  giveCaps,
  handleClient,
  hasPolicePowers,
  isLawman,
  isNear,
  isNearLocation,
  locationOrSpawn,
  notifier,
  onlineLoadedSessions,
  pushProfile,
  pushNames,
  introduceTo,
  rankTitle,
  refreshNametag,
  send,
  takeCaps,
  teleportTo,
  transferCaps,
  type Session,
} from "./players.js";
import { WASTELAND_XP, addWastelandXp } from "./levels.js";
import { dutyChanged, recordArrest, recordCharge } from "./police.js";
import type { CommandRouter } from "./index.js";

/** Every notice from this module is a "police" toast (shared look, icon and sound). */
const notify = notifier("police");

// ---------------------------------------------------------------------------------------------
// Item names for frisk results
// ---------------------------------------------------------------------------------------------

const ITEM_NAMES = new Map<number, string>();
for (const [key, form] of Object.entries(FORMS)) {
  ITEM_NAMES.set(
    form,
    key
      .toLowerCase()
      .split("_")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" "),
  );
}
for (const recipe of CHEM_RECIPES) ITEM_NAMES.set(recipe.output, recipe.name);

function itemName(form: number, name: string | null): string {
  return name ?? ITEM_NAMES.get(form) ?? `Item 0x${form.toString(16).toUpperCase().padStart(8, "0")}`;
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

export function onDutyLawmen(): Session[] {
  return onlineLoadedSessions().filter((session) => hasPolicePowers(session));
}

function sendToLaw(text: string): void {
  for (const officer of onDutyLawmen()) chatTo(officer.player, text, CHAT_COLORS.radio, "Dispatch");
}

function bountyOf(session: Session): number {
  return getBounty(session.characterKey)?.amount ?? 0;
}

function isJailed(session: Session): boolean {
  return session.record.jailSecondsRemaining > 0;
}

// ---------------------------------------------------------------------------------------------
// Duty
// ---------------------------------------------------------------------------------------------

function issueLoadout(session: Session): void {
  for (const item of factionOf(session).dutyLoadout) {
    session.player.giveItem(item.form, item.count);
    if (item.equip) session.player.equipItem(item.form);
  }
}

function recallLoadout(session: Session): void {
  for (const item of factionOf(session).dutyLoadout) {
    const held = session.player.getItemCount(item.form);
    if (held > 0) session.player.removeItem(item.form, Math.min(held, item.count));
  }
}

function setDuty(session: Session, onDuty: boolean, quiet = false): void {
  if (session.onDuty === onDuty) return;
  if (session.characterLoaded) {
    if (onDuty) issueLoadout(session);
    else recallLoadout(session);
  }
  session.onDuty = onDuty;
  // Uniform on or off, armoury gear back (server/police.ts).
  dutyChanged(session, onDuty);
  const faction = factionOf(session);
  if (onDuty) {
    const first = RADIO_CHANNELS.find((c) => faction.radioChannels.includes(c.id) && c.factions.length > 0);
    if (first && session.radioChannel === null) tuneRadio(session, first.id, true);
  } else if (session.radioChannel !== null && !mayTune(session, session.radioChannel)) {
    tuneRadio(session, null, true);
  }
  refreshNametag(session);
  pushProfile(session.player);
  markAccountDirty(session.accountId);
  audit("duty", `${session.accountId} (${session.record.characterName}) ${onDuty ? "on" : "off"} duty, ${faction.id}`);
  if (!quiet) {
    notify(session.player, onDuty ? `${rankTitle(session)} ${session.record.characterName}, you are on duty. Loadout issued.` : "You are off duty. Loadout returned.", "success");
    sendToLaw(`${faction.shortTag} ${rankTitle(session)} ${session.record.characterName} is ${onDuty ? "on" : "off"} duty.`);
  }
}

function toggleDuty(session: Session): void {
  const faction = factionOf(session);
  if (faction.side !== "lawman") return notify(session.player, "Only lawmen go on duty.", "warning");
  if (session.downed || session.cuffedBy !== null || isJailed(session)) return notify(session.player, "Not right now.", "warning");
  setDuty(session, !session.onDuty);
}

// Payday for on-duty members.
let paydayTimer: Timeout | null = null;

function payday(): void {
  for (const session of onlineLoadedSessions()) {
    if (!session.onDuty) continue;
    const faction = factionOf(session);
    const pay = Math.round((faction.ranks[Math.min(session.record.rank, faction.ranks.length - 1)]?.pay ?? 0) * ECONOMY.dutyPay);
    if (pay > 0 && giveCaps(session, pay)) {
      notify(session.player, `Payday: ${faction.name} paid you ${pay} caps.`, "success");
      pushProfile(session.player);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------------------------

function factionFromArg(arg: string | undefined): FactionId | null {
  const value = (arg ?? "").toLowerCase();
  return (Object.keys(FACTIONS) as FactionId[]).find((id) => id === value) ?? null;
}

function setMembership(target: Session, faction: FactionId, rank: number, by: string): void {
  if (target.onDuty) setDuty(target, false, true);
  const ranks = FACTIONS[faction].ranks.length;
  target.record.faction = faction;
  target.record.rank = Math.max(0, Math.min(rank, ranks - 1));
  if (target.radioChannel !== null && !mayTune(target, target.radioChannel)) tuneRadio(target, null, true);
  markAccountDirty(target.accountId);
  refreshNametag(target);
  pushProfile(target.player);
  audit("faction", `${by} set ${target.accountId} (${target.record.characterName}) to ${faction} rank ${target.record.rank}`);
  void Events.emitLocal("cfrp:faction:changed", target.id);
  notify(target.player, `You are now ${rankTitle(target)} of ${FACTIONS[faction].name}.`, "success");
}

function canManage(manager: Session, target: Session): boolean {
  if (isStaff(manager.accountId, manager.player.discordId)) return true;
  const faction = factionOf(manager);
  const rank = faction.ranks[Math.min(manager.record.rank, faction.ranks.length - 1)];
  return rank?.canManage === true && target.record.faction === manager.record.faction && target.record.rank < manager.record.rank;
}

// ---------------------------------------------------------------------------------------------
// Cuffs, frisk, arrest, jail, robbery
// ---------------------------------------------------------------------------------------------

const robberyCooldowns = new Map<string, number>();
const ROBBERY_COOLDOWN_MS = 10 * 60 * 1000;

function applyCuffs(target: Session, officer: Session | null): void {
  target.cuffedBy = officer?.id ?? -1;
  target.player.setWeaponDrawn(false);
  target.player.setRestrained(true);
  send(target.player, "cfrp:cuffed", { cuffed: true, officerName: (officer ? who(officer) : null) });
  refreshNametag(target);
  pushProfile(target.player);
  refreshPose();
}

function releaseCuffs(target: Session): void {
  if (target.cuffedBy === null) return;
  target.cuffedBy = null;
  target.player.setRestrained(false);
  target.player.setWeaponDrawn(null);
  send(target.player, "cfrp:cuffed", { cuffed: false, officerName: null });
  refreshNametag(target);
  pushProfile(target.player);
  refreshPose();
}

function friskResult(target: Session): FriskResultDTO {
  const items = target.player
    .getInventory()
    .filter((item) => item.form !== FORMS.CAPS && item.form !== FORMS.PIPBOY && item.count > 0)
    .map((item) => ({ name: itemName(item.form, item.name), count: item.count, contraband: CONTRABAND_FORMS.includes(item.form) }))
    .sort((a, b) => Number(b.contraband) - Number(a.contraband) || a.name.localeCompare(b.name));
  return { targetName: target.record.characterName, caps: getCaps(target), items };
}

function confiscate(officer: Session, target: Session): number {
  let taken = 0;
  for (const form of CONTRABAND_FORMS) {
    const count = target.player.getItemCount(form);
    if (count > 0 && target.player.removeItem(form, count)) taken += count;
  }
  audit("law", `${officer.accountId} (${officer.record.characterName}) confiscated ${taken} contraband from ${target.accountId}`);
  return taken;
}

function jailSecondsFor(bounty: number): number {
  return Math.round(Math.min(LAW.jailMaxSeconds, Math.max(LAW.jailMinSeconds, bounty * LAW.jailSecondsPerCap)));
}

function arrest(officer: Session, target: Session): string | null {
  const bounty = getBounty(target.characterKey);
  if (!bounty || bounty.amount <= 0) return `${target.record.characterName} has no warrant. Press charges with /charge first.`;
  const seconds = jailSecondsFor(bounty.amount);
  const reward = bounty.escrow + Math.round(bounty.amount * LAW.arrestRewardShare);
  recordArrest(target.characterKey, target.record.characterName, `${rankTitle(officer)} ${officer.record.characterName}`, bounty.amount, seconds, bounty.reasons);

  confiscate(officer, target);
  clearBounty(target.characterKey);
  saveWorld();
  releaseCuffs(target);
  if (target.onDuty) setDuty(target, false, true);

  target.record.jailSecondsRemaining = seconds;
  target.record.stats.timesArrested += 1;
  officer.record.stats.arrests += 1;
  markAccountDirty(target.accountId);
  markAccountDirty(officer.accountId);
  teleportTo(target.player, locationOrSpawn(JAIL.cellKey));

  if (reward > 0) giveCaps(officer, reward);
  notify(officer.player, `${who(target)} booked for ${Math.ceil(seconds / 60)} min. Bounty paid: ${reward} caps.`, "success");
  notify(target.player, `You were arrested by ${who(officer)}. Sentence: ${Math.ceil(seconds / 60)} minute(s).`, "danger");
  sendToLaw(`${officer.record.characterName} booked ${target.record.characterName} (${bounty.amount} caps bounty).`);
  audit("law", `${officer.accountId} arrested ${target.accountId} bounty=${bounty.amount} reward=${reward} jail=${seconds}s`);
  addWastelandXp(officer, WASTELAND_XP.arrest, `Arrest: ${target.record.characterName}.`, { onceKey: `arrest:${target.characterKey}`, onceMinutes: 60 });
  pushProfile(officer.player);
  pushProfile(target.player);
  broadcastBounties();
  return null;
}

function releaseFromJail(session: Session): void {
  session.record.jailSecondsRemaining = 0;
  markAccountDirty(session.accountId);
  teleportTo(session.player, locationOrSpawn(JAIL.releaseKey));
  notify(session.player, "You served your sentence. Stay out of trouble.", "success");
  pushProfile(session.player);
}

const JAIL_TICK_SECONDS = 5;
let jailTimer: Timeout | null = null;

function jailTick(): void {
  const cell = locationOrSpawn(JAIL.cellKey);
  for (const session of onlineLoadedSessions()) {
    if (!isJailed(session) || session.downed) continue;
    session.record.jailSecondsRemaining = Math.max(0, session.record.jailSecondsRemaining - JAIL_TICK_SECONDS);
    markAccountDirty(session.accountId);
    if (session.record.jailSecondsRemaining <= 0) {
      releaseFromJail(session);
      continue;
    }
    if (!isNearLocation(session.player, cell, JAIL.leashRadius)) {
      teleportTo(session.player, cell);
      notify(session.player, "Back to your cell.", "warning");
    }
    if (Math.round(session.record.jailSecondsRemaining) % 60 < JAIL_TICK_SECONDS) pushProfile(session.player);
  }
}

function rob(robber: Session, target: Session): string | null {
  const key = `${robber.accountId}:${target.accountId}`;
  const readyAt = robberyCooldowns.get(key) ?? 0;
  if (Date.now() < readyAt) return "You already cleaned them out recently.";
  const caps = getCaps(target);
  const amount = Math.min(LAW.robberyMaxCaps, Math.floor(caps * LAW.robberyShare));
  if (amount <= 0) return `${target.record.characterName} has nothing worth taking.`;
  if (!takeCaps(target, amount)) return "They clutch their caps tight. Try again.";
  if (!giveCaps(robber, amount)) {
    giveCaps(target, amount);
    return "You fumble the caps.";
  }
  robberyCooldowns.set(key, Date.now() + ROBBERY_COOLDOWN_MS);
  addBounty(robber.characterKey, robber.record.characterName, LAW.robberyBounty, `Armed robbery of ${target.record.characterName}`);
  notify(robber.player, `You took ${amount} caps from ${who(target)}.`, "success");
  notify(target.player, `${who(robber)} robbed you of ${amount} caps.`, "danger");
  audit("crime", `${robber.accountId} robbed ${target.accountId} of ${amount}`);
  pushProfile(robber.player);
  pushProfile(target.player);
  broadcastBounties();
  return null;
}

// ---------------------------------------------------------------------------------------------
// Bounties
// ---------------------------------------------------------------------------------------------

export function bountyBoard(): BountyEntryDTO[] {
  const online = new Map(allSessions().map((s) => [s.characterKey, s.id]));
  return allBounties()
    .slice(0, 50)
    .map((b) => ({
      targetName: b.targetName,
      serverId: online.get(b.targetKey) ?? null,
      amount: b.amount,
      reasons: b.reasons.slice(-3),
      online: online.has(b.targetKey),
    }));
}

export function broadcastBounties(): void {
  broadcast("cfrp:bounties", bountyBoard());
}

export function addCrimeBounty(session: Session, amount: number, reason: string): void {
  addBounty(session.characterKey, session.record.characterName, amount, reason);
  recordCharge(session.characterKey, session.record.characterName, "Commonwealth law", amount, reason);
  markWorldDirty();
  pushProfile(session.player);
  broadcastBounties();
}

function postBounty(poster: Session, target: Session, amount: number, reason: string): string | null {
  if (poster.id === target.id) return "You cannot post a bounty on yourself.";
  if (amount < LAW.minPlayerBounty || amount > LAW.maxPlayerBounty) return `Bounties run from ${LAW.minPlayerBounty} to ${LAW.maxPlayerBounty} caps.`;
  if (!takeCaps(poster, amount)) return `You do not have ${amount} caps to put up.`;
  addBounty(target.characterKey, target.record.characterName, amount, `${reason} (posted by ${poster.record.characterName})`, amount);
  recordCharge(target.characterKey, target.record.characterName, `Bounty posted by ${poster.record.characterName}`, amount, reason);
  saveWorld();
  audit("bounty", `${poster.accountId} posted ${amount} on ${target.accountId}: ${reason}`);
  notify(poster.player, `Bounty of ${amount} caps posted on ${who(target)}.`, "success");
  sendToLaw(`New bounty: ${amount} caps on ${target.record.characterName} for "${reason}".`);
  pushProfile(poster.player);
  pushProfile(target.player);
  broadcastBounties();
  return null;
}

// Assault bounties: downing someone is a crime unless a lawman on duty did it.
Events.onLocal("cfrp:downed", (...args: unknown[]) => {
  const victim = typeof args[0] === "number" ? getSessionById(args[0]) : null;
  const attacker = typeof args[1] === "number" ? getSessionById(args[1]) : null;
  if (!victim || !attacker || attacker.id === victim.id) return;
  if (hasPolicePowers(attacker)) return;
  const amount = hasPolicePowers(victim) ? 400 : 150;
  addCrimeBounty(attacker, amount, hasPolicePowers(victim) ? `Assault on an officer (${victim.record.characterName})` : `Assault on ${victim.record.characterName}`);
  if (hasPolicePowers(victim)) sendToLaw(`OFFICER DOWN: ${victim.record.characterName}. Suspect: ${attacker.record.characterName}.`);
});

// Re-apply cuffs once a downed prisoner is back up (setRestrained ignores players who are down).
Events.onLocal("cfrp:up", (...args: unknown[]) => {
  const session = typeof args[0] === "number" ? getSessionById(args[0]) : null;
  if (session && session.cuffedBy !== null) session.player.setRestrained(true);
});

// ---------------------------------------------------------------------------------------------
// Interactions
// ---------------------------------------------------------------------------------------------

export function allowedActions(actor: Session, target: Session): InteractionAction[] {
  const actions: InteractionAction[] = ["introduce", "show_id", "give_caps", "post_bounty"];
  const police = hasPolicePowers(actor);
  const helpless = target.cuffedBy !== null || target.downed;
  if (target.downed && actor.player.getItemCount(FORMS.STIMPAK) > 0) actions.push("revive");
  if (police) {
    const targetIsLaw = hasPolicePowers(target);
    if (target.cuffedBy === null && (!targetIsLaw || LAW.allowCuffingLawmen)) actions.push("cuff");
    if (target.cuffedBy !== null) actions.push("uncuff", "arrest");
    if (helpless) actions.push("frisk", "confiscate");
  } else if (target.cuffedBy !== null && target.cuffedBy === actor.id) {
    actions.push("uncuff");
  }
  if (factionOf(actor).side === "outlaw" && helpless) actions.push("rob");
  if (gangCanInvite(actor, target)) actions.push("gang_invite");
  return actions;
}

export function interactionTargets(actor: Session, preferredId: number | null): InteractionTargetDTO[] {
  const nearby = Player.getInRange(actor.player, RANGES.interactionScan, { limit: 16 });
  const list: InteractionTargetDTO[] = [];
  for (const other of nearby) {
    const target = getSession(other);
    if (!target || !target.characterLoaded) continue;
    list.push({
      serverId: target.id,
      characterName: who(target),
      distance: Math.round(distanceBetween(actor.player, other)),
      cuffed: target.cuffedBy !== null,
      downed: target.downed,
      bounty: bountyOf(target),
      actions: allowedActions(actor, target),
    });
  }
  list.sort((a, b) => (a.serverId === preferredId ? -1 : b.serverId === preferredId ? 1 : a.distance - b.distance));
  return list;
}

export function openInteraction(actor: Session, preferredId: number | null): void {
  send(actor.player, "cfrp:interaction:targets", interactionTargets(actor, preferredId));
  send(actor.player, "cfrp:ui:open", { tab: "interact" });
}

/** The one entry point for every player-to-player action. Returns a refusal or null. */
export function performInteraction(
  actor: Session,
  targetPlayer: Player,
  action: InteractionAction,
  options: { amount?: number; reason?: string } = {},
): string | null {
  const target = getSession(targetPlayer);
  if (!target || !target.characterLoaded) return "They are not available.";
  if (target.id === actor.id) return "Pick someone else.";
  if (actor.downed) return "You are bleeding out.";
  if (actor.cuffedBy !== null && action !== "show_id") return "Your hands are cuffed.";
  if (action !== "post_bounty" && !isNear(actor.player, targetPlayer, RANGES.interact)) return `${target.record.characterName} is too far away.`;
  if (!allowedActions(actor, target).includes(action)) return "You cannot do that to them right now.";

  // Names in messages travel as tokens: each side reads what they know the other as.
  const me = who(actor);
  const them = who(target);
  switch (action) {
    case "introduce": {
      introduceTo(actor, target);
      return null;
    }
    case "show_id": {
      const faction = factionOf(actor);
      // Papers carry the real name: showing them is an introduction.
      learn(target, actor);
      pushNames(target);
      send(targetPlayer, "cfrp:idcard", {
        characterName: actor.record.characterName,
        factionName: faction.side === "outlaw" ? "Commonwealth Settler" : faction.name,
        rankTitle: faction.side === "outlaw" ? "Settler" : rankTitle(actor),
        accountTag: actor.accountId.slice(-6).toUpperCase(),
        serverId: actor.id,
      });
      send(targetPlayer, "cfrp:label", { serverId: actor.id, text: `ID: ${actor.record.characterName}`, durationMs: 8000, color: NAMETAG_COLORS.idCard });
      chatTo(targetPlayer, `${me} shows you their papers.`, CHAT_COLORS.me);
      notify(actor.player, `You showed your papers to ${them}.`, "info");
      return null;
    }
    case "give_caps": {
      const amount = asInt(options.amount, 1, GAMEPLAY.maxPayPerTransfer);
      if (amount === null) return "Enter an amount of caps.";
      return transferCaps(actor, targetPlayer, amount) ? null : "The handover did not go through.";
    }
    case "cuff": {
      if (target.cuffedBy !== null) return "Already cuffed.";
      if (!target.downed && targetPlayer.isWeaponDrawn && bountyOf(target) === 0) {
        return `${them} is armed and not wanted. Order them to holster first.`;
      }
      applyCuffs(target, actor);
      chatTo(targetPlayer, `${me} snaps cuffs on your wrists.`, CHAT_COLORS.me);
      notify(actor.player, `You cuffed ${them}.`, "success");
      audit("law", `${actor.accountId} cuffed ${target.accountId}`);
      return null;
    }
    case "uncuff": {
      releaseCuffs(target);
      notify(actor.player, `You removed ${them}'s cuffs.`, "success");
      notify(targetPlayer, `${me} took your cuffs off.`, "info");
      return null;
    }
    case "frisk": {
      const result = friskResult(target);
      send(actor.player, "cfrp:frisk", result);
      const contraband = result.items.filter((i) => i.contraband).reduce((n, i) => n + i.count, 0);
      chatTo(actor.player, `Frisk of ${them}: ${result.caps} caps, ${result.items.length} item stacks, ${contraband} contraband.`, CHAT_COLORS.radio);
      chatTo(targetPlayer, `${me} pats you down.`, CHAT_COLORS.me);
      return null;
    }
    case "confiscate": {
      const taken = confiscate(actor, target);
      notify(actor.player, taken > 0 ? `Seized ${taken} contraband item(s) from ${them}.` : `${them} carries no contraband.`, taken > 0 ? "success" : "info");
      if (taken > 0) notify(targetPlayer, `${me} seized your contraband.`, "danger");
      return null;
    }
    case "arrest":
      return arrest(actor, target);
    case "revive":
      return startRevive(actor, targetPlayer);
    case "rob":
      return rob(actor, target);
    case "post_bounty": {
      const amount = asInt(options.amount, LAW.minPlayerBounty, LAW.maxPlayerBounty);
      const reason = asText(options.reason, 80) ?? "Wanted";
      if (amount === null) return `Bounties run from ${LAW.minPlayerBounty} to ${LAW.maxPlayerBounty} caps.`;
      return postBounty(actor, target, amount, reason);
    }
    case "gang_invite":
      return gangInvite(actor, target);
  }
}

const ACTIONS: readonly InteractionAction[] = [
  "introduce",
  "show_id",
  "give_caps",
  "frisk",
  "cuff",
  "uncuff",
  "arrest",
  "confiscate",
  "revive",
  "rob",
  "post_bounty",
  "gang_invite",
];

handleClient("cfrp:interaction:query", 400, (session, payload) => {
  const targetId = asInt(asObject(payload)?.["targetId"], 0, 1_000_000);
  openInteraction(session, targetId);
});

handleClient("cfrp:interact", 400, (session, payload) => {
  const data = asObject(payload);
  if (!data) return;
  const targetId = asInt(data["targetId"], 0, 1_000_000);
  const action = ACTIONS.find((a) => a === data["action"]);
  if (targetId === null || !action) return;
  const target = Player.getById(targetId);
  if (!target) return notify(session.player, "They are gone.", "warning");
  const options: { amount?: number; reason?: string } = {};
  if (typeof data["amount"] === "number") options.amount = data["amount"];
  if (typeof data["reason"] === "string") options.reason = data["reason"];
  const refused = performInteraction(session, target, action, options);
  if (refused) notify(session.player, refused, "warning");
  openInteraction(session, targetId); // refresh the wheel with the new state
});

handleClient("cfrp:duty:toggle", 2000, (session) => toggleDuty(session));

handleClient("cfrp:bounty:post", 2000, (session, payload) => {
  const data = asObject(payload);
  const targetId = asInt(data?.["targetId"], 0, 1_000_000);
  const amount = asInt(data?.["amount"], LAW.minPlayerBounty, LAW.maxPlayerBounty);
  const reason = asText(data?.["reason"], 80);
  if (targetId === null || amount === null || reason === null) {
    return notify(session.player, `A bounty needs a target, ${LAW.minPlayerBounty}-${LAW.maxPlayerBounty} caps and a reason.`, "warning");
  }
  const target = getSessionById(targetId);
  if (!target) return notify(session.player, "That person is not in the Commonwealth right now.", "warning");
  const refused = postBounty(session, target, amount, reason);
  if (refused) notify(session.player, refused, "warning");
});

// Activate on a standing player opens the interaction wheel on them (medical handles downed bodies).
Events.on("playerActivatePlayer", (player, target) => {
  if (isDowned(target)) return;
  const session = getSession(player);
  if (session && session.characterLoaded) openInteraction(session, target.id);
});

// ---------------------------------------------------------------------------------------------
// Radio channels (direct voice)
// ---------------------------------------------------------------------------------------------

/** For each talker: listeners muted for the duration of a transmission (not in channel, out of earshot). */
const radioMutes = new Map<number, Set<number>>();

function mayTune(session: Session, channelId: string): boolean {
  if (channelId.startsWith("gang_")) return gangInfo(session)?.id === channelId.slice(5);
  const channel = RADIO_CHANNELS.find((c) => c.id === channelId);
  if (!channel) return false;
  const faction = factionOf(session);
  if (!faction.radioChannels.includes(channel.id)) return false;
  if (channel.factions.length === 0) return true;
  if (!channel.factions.includes(faction.id)) return false;
  return !faction.requiresDuty || session.onDuty;
}

/** After a gang or faction change: drops a channel they no longer hold the codes for. */
export function recheckRadio(session: Session): void {
  if (session.radioChannel !== null && !mayTune(session, session.radioChannel)) tuneRadio(session, null);
}

function tuneRadio(session: Session, channelId: string | null, quiet = false): void {
  if (session.radioTalking) stopTransmitting(session);
  session.radioChannel = channelId;
  send(session.player, "cfrp:radio:reset", null);
  pushProfile(session.player);
  if (!quiet) {
    const label = channelId?.startsWith("gang_") ? `${gangInfo(session)?.name ?? "Gang"} Band` : RADIO_CHANNELS.find((c) => c.id === channelId)?.label;
    notify(session.player, label ? `Radio tuned to ${label}.` : "Radio off.", "info");
  }
}

function startTransmitting(session: Session): void {
  if (session.radioTalking || session.radioChannel === null) return;
  if (session.downed || session.cuffedBy !== null || isJailed(session)) return;
  const channel = session.radioChannel;
  const { player } = session;
  session.radioTalking = true;
  Voice.setPlayerRange(player, VOICE.radioRange);
  const muted = new Set<number>();
  const earshot = Voice.getTierRange(Voice.getPlayerTier(player));
  for (const listener of onlineLoadedSessions()) {
    if (listener.id === session.id) continue;
    if (listener.radioChannel === channel) {
      send(listener.player, "cfrp:radio:talker", { serverId: session.id, name: who(session), channel, active: true });
    } else if (!isNear(listener.player, player, earshot)) {
      Voice.setLocalMute(listener.player, player, true);
      muted.add(listener.id);
    }
  }
  radioMutes.set(session.id, muted);
}

function stopTransmitting(session: Session): void {
  if (!session.radioTalking) return;
  session.radioTalking = false;
  const { player } = session;
  Voice.setPlayerRange(player, 0); // back to the range of their voice tier
  for (const listenerId of radioMutes.get(session.id) ?? []) {
    const listener = getSessionById(listenerId);
    if (listener) Voice.setLocalMute(listener.player, player, false);
  }
  radioMutes.delete(session.id);
  const channel = session.radioChannel ?? "";
  for (const listener of onlineLoadedSessions()) {
    if (listener.id !== session.id && listener.radioChannel === channel) {
      send(listener.player, "cfrp:radio:talker", { serverId: session.id, name: who(session), channel, active: false });
    }
  }
}

handleClient("cfrp:radio:tune", 500, (session, payload) => {
  const raw = asObject(payload)?.["channel"];
  if (raw === null) return tuneRadio(session, null);
  const channel = asId(raw);
  if (!channel || !mayTune(session, channel)) return notify(session.player, "You do not have the codes for that channel.", "warning");
  tuneRadio(session, channel);
});

handleClient("cfrp:radio:ptt", 100, (session, payload) => {
  const talking = asObject(payload)?.["talking"];
  if (talking === true) startTransmitting(session);
  else if (talking === false) stopTransmitting(session);
});

/** Who was told that a talker is speaking (talker id -> listener ids), so the same people hear it stop. */
const voiceListeners = new Map<number, Set<number>>();

function endVoiceTalker(talkerId: number, name: string): void {
  const told = voiceListeners.get(talkerId);
  voiceListeners.delete(talkerId);
  for (const id of told ?? []) {
    const listener = getSessionById(id);
    if (listener) send(listener.player, "cfrp:voice:talker", { serverId: talkerId, name, active: false });
  }
}

Events.on("playerVoiceStart", (player) => {
  const session = getSession(player);
  if (!session || !session.characterLoaded) return;
  player.setNametagColor(session.radioTalking ? NAMETAG_COLORS.radio : NAMETAG_COLORS.talking);
  // Everyone in earshot of the talker's tier sees them speaking (radio listeners have their own label).
  const range = Voice.getTierRange(Voice.getPlayerTier(player));
  const told = new Set<number>();
  for (const listener of onlineLoadedSessions()) {
    if (listener.id === session.id || !isNear(listener.player, player, range)) continue;
    send(listener.player, "cfrp:voice:talker", { serverId: session.id, name: who(session), active: true });
    told.add(listener.id);
  }
  voiceListeners.set(session.id, told);
});

Events.on("playerVoiceStop", (player) => {
  const session = getSession(player);
  if (!session) return;
  refreshNametag(session);
  endVoiceTalker(session.id, session.record.characterName);
});

Events.on("playerVoiceTierChange", (player, tier) => {
  const session = getSession(player);
  if (session) send(player, "cfrp:voice:tier", { tier, range: Math.round(Voice.getTierRange(tier)) });
});

addDisconnectHook((session) => {
  endVoiceTalker(session.id, session.record.characterName);
  for (const told of voiceListeners.values()) told.delete(session.id);
});

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

function withTarget(player: Player, query: string | undefined, run: (actor: Session, target: Player) => string | null): void {
  const actor = getSession(player);
  if (!actor) return;
  const found = findPlayer(query);
  if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
  const refused = run(actor, found.player);
  if (refused) notify(player, refused, "warning");
}

export function init(router: CommandRouter): void {
  router.register({
    name: "duty",
    usage: "/duty",
    description: "Lawmen: clock on or off.",
    category: "Law",
    handler: ({ player }) => {
      const session = getSession(player);
      if (session) toggleDuty(session);
    },
  });

  for (const action of ["cuff", "uncuff", "frisk", "confiscate", "arrest", "rob"] as const) {
    router.register({
      name: action,
      usage: `/${action} <id|name>`,
      description:
        action === "rob" ? "Outlaws: take caps from a cuffed or downed victim." : `Lawmen on duty: ${action} a suspect next to you.`,
      category: action === "rob" ? "Activities" : "Law",
      handler: ({ player, args }) => withTarget(player, args[0], (actor, target) => performInteraction(actor, target, action)),
    });
  }

  router.register({
    name: "showid",
    aliases: ["papers"],
    usage: "/showid <id|name>",
    description: "Show your papers to someone next to you.",
    category: "Roleplay",
    allowWhileCuffed: true,
    handler: ({ player, args }) => withTarget(player, args[0], (actor, target) => performInteraction(actor, target, "show_id")),
  });

  router.register({
    name: "interact",
    usage: "/interact",
    description: "Open the interaction wheel for people around you.",
    category: "Roleplay",
    handler: ({ player }) => {
      const session = getSession(player);
      if (session) openInteraction(session, null);
    },
  });

  router.register({
    name: "charge",
    usage: "/charge <id|name> <caps> <reason>",
    description: "Lawmen on duty: press charges (adds to the suspect's bounty).",
    category: "Law",
    handler: ({ player, args }) =>
      withTarget(player, args[0], (actor, target) => {
        if (!hasPolicePowers(actor)) return "Only lawmen on duty press charges.";
        const amount = asInt(Number(args[1]), 10, 5000);
        const reason = asText(args.slice(2).join(" "), 80);
        if (amount === null || !reason) return "Usage: /charge <id|name> <10-5000> <reason>";
        const suspect = getSession(target);
        if (!suspect) return "They are not available.";
        addCrimeBounty(suspect, amount, `${reason} (charged by ${actor.record.characterName})`);
        audit("law", `${actor.accountId} charged ${suspect.accountId} ${amount}: ${reason}`);
        notify(player, `Charged ${suspect.record.characterName}: ${reason} (+${amount}).`, "success");
        notify(target, `You are wanted: ${reason}.`, "danger");
        return null;
      }),
  });

  router.register({
    name: "bounty",
    usage: "/bounty <id|name> <caps> <reason>",
    description: "Put up your own caps as a bounty on someone.",
    category: "Law",
    handler: ({ player, args }) =>
      withTarget(player, args[0], (actor, target) => {
        const amount = asInt(Number(args[1]), LAW.minPlayerBounty, LAW.maxPlayerBounty);
        const reason = asText(args.slice(2).join(" "), 80);
        if (amount === null || !reason) return `Usage: /bounty <id|name> <${LAW.minPlayerBounty}-${LAW.maxPlayerBounty}> <reason>`;
        const suspect = getSession(target);
        return suspect ? postBounty(actor, suspect, amount, reason) : "They are not available.";
      }),
  });

  router.register({
    name: "bounties",
    aliases: ["wanted"],
    usage: "/bounties",
    description: "List the most wanted.",
    category: "Law",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player }) => {
      const board = bountyBoard();
      if (board.length === 0) return chatTo(player, "The bounty board is empty.", CHAT_COLORS.amber);
      for (const entry of board.slice(0, 8)) {
        chatTo(player, `${entry.amount} caps: ${entry.targetName}${entry.online ? ` (#${entry.serverId})` : ""} for ${entry.reasons.join("; ")}`, CHAT_COLORS.amber);
      }
      send(player, "cfrp:bounties", board);
    },
  });

  router.register({
    name: "radio",
    aliases: ["r"],
    usage: "/radio <channel|off>",
    description: "Tune your faction radio (hold B to transmit).",
    category: "Law",
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const wanted = (args[0] ?? "").toLowerCase();
      if (!wanted) {
        const gang = gangInfo(session);
        const options = [...RADIO_CHANNELS.filter((c) => mayTune(session, c.id)).map((c) => c.id), ...(gang ? ["gang"] : [])];
        return chatTo(player, `Channels you may tune: ${options.join(", ") || "none"}. Current: ${session.radioChannel ?? "off"}.`, CHAT_COLORS.radio);
      }
      if (wanted === "off") return tuneRadio(session, null);
      if (wanted === "gang") {
        const gang = gangInfo(session);
        if (!gang) return notify(player, "You are not in a gang.", "warning");
        return tuneRadio(session, `gang_${gang.id}`);
      }
      if (!mayTune(session, wanted)) return notify(player, "You do not have the codes for that channel.", "warning");
      tuneRadio(session, wanted);
    },
  });

  router.register({
    name: "setfaction",
    usage: "/setfaction <id|name> <civilian|dcs|minutemen|bos|outlaws> [rank]",
    description: "Admin: set someone's faction and rank.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) =>
      withTarget(player, args[0], (_actor, target) => {
        const faction = factionFromArg(args[1]);
        if (!faction) return "Factions: civilian, dcs, minutemen, bos, outlaws.";
        const session = getSession(target);
        if (!session) return "They are not available.";
        setMembership(session, faction, Math.max(0, Number(args[2] ?? 0) || 0), player.nickname);
        notify(player, `${session.record.characterName} is now ${rankTitle(session)} of ${FACTIONS[faction].name}.`, "success");
        return null;
      }),
  });

  router.register({
    name: "recruit",
    usage: "/recruit <id|name>",
    description: "Faction leaders: recruit a civilian into your faction.",
    category: "Law",
    handler: ({ player, args }) =>
      withTarget(player, args[0], (actor, target) => {
        const session = getSession(target);
        if (!session) return "They are not available.";
        const faction = factionOf(actor);
        const rank = faction.ranks[Math.min(actor.record.rank, faction.ranks.length - 1)];
        if (faction.id === "civilian" || !rank?.canManage) return "Only faction leaders recruit.";
        if (session.record.faction !== "civilian") return `${session.record.characterName} already belongs to ${factionOf(session).name}.`;
        if (!isNear(player, target, RANGES.interact)) return "Recruit them face to face.";
        setMembership(session, faction.id, 0, actor.record.characterName);
        notify(player, `${session.record.characterName} joined ${faction.name}.`, "success");
        return null;
      }),
  });

  for (const change of ["promote", "demote", "dismiss"] as const) {
    router.register({
      name: change,
      usage: `/${change} <id|name>`,
      description: `Faction leaders: ${change} a lower-ranked member.`,
      category: "Law",
      handler: ({ player, args }) =>
        withTarget(player, args[0], (actor, target) => {
          const session = getSession(target);
          if (!session) return "They are not available.";
          if (!canManage(actor, session)) return "You cannot manage them.";
          const faction = factionOf(session);
          if (change === "dismiss") {
            setMembership(session, "civilian", 0, actor.record.characterName);
            return null;
          }
          const next = session.record.rank + (change === "promote" ? 1 : -1);
          if (next < 0 || next >= faction.ranks.length) return "No rank that way.";
          if (change === "promote" && next >= actor.record.rank && !isStaff(actor.accountId, actor.player.discordId)) return "You cannot promote someone to your own rank.";
          setMembership(session, faction.id, next, actor.record.characterName);
          notify(player, `${session.record.characterName} is now ${rankTitle(session)}.`, "success");
          return null;
        }),
    });
  }

  router.register({
    name: "roster",
    usage: "/roster",
    description: "List online members of your faction.",
    category: "Law",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      const me = getSession(player);
      if (!me) return;
      const members = allSessions().filter((s) => s.record.faction === me.record.faction);
      chatTo(player, `${factionOf(me).name}: ${members.map((s) => `${rankTitle(s)} ${s.record.characterName}${s.onDuty ? " (on duty)" : ""}`).join(", ")}`, CHAT_COLORS.radio);
    },
  });

  router.register({
    name: "clearbounty",
    usage: "/clearbounty <id|name>",
    description: "Admin: wipe someone's bounty (escrow is refunded to nobody).",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) =>
      withTarget(player, args[0], (_actor, target) => {
        const session = getSession(target);
        if (!session) return "They are not available.";
        clearBounty(session.characterKey);
        saveWorld();
        audit("admin", `${player.nickname} cleared bounty of ${session.accountId}`);
        pushProfile(target);
        broadcastBounties();
        notify(player, "Bounty cleared.", "success");
        return null;
      }),
  });

  router.register({
    name: "release",
    usage: "/release <id|name>",
    description: "Admin or lawman on duty: release a prisoner early.",
    category: "Law",
    handler: ({ player, args }) =>
      withTarget(player, args[0], (actor, target) => {
        const session = getSession(target);
        if (!session || !isJailed(session)) return "They are not in jail.";
        if (!hasPolicePowers(actor) && !isStaff(actor.accountId, actor.player.discordId)) return "Only lawmen on duty release prisoners.";
        releaseFromJail(session);
        audit("law", `${actor.accountId} released ${session.accountId}`);
        return null;
      }),
  });
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

addPositionSnapshotGuard((session) => !isJailed(session));

addCharacterLoadedHook((session) => {
  if (isJailed(session)) notify(session.player, `You still have ${Math.ceil(session.record.jailSecondsRemaining / 60)} minute(s) to serve.`, "warning");
  if (isLawman(session)) notify(session.player, "Type /duty (or use the terminal) to clock on.", "info");
  send(session.player, "cfrp:bounties", bountyBoard());
});

addDisconnectHook((session) => {
  stopTransmitting(session);
  for (const [talkerId, muted] of radioMutes) {
    if (muted.delete(session.id)) {
      const talker = getSessionById(talkerId);
      if (talker) Voice.setLocalMute(session.player, talker.player, false);
    }
  }
  if (session.onDuty) setDuty(session, false, true);
  // Cuffed players who log out are released from the cuffs (not the bounty); log it for staff.
  if (session.cuffedBy !== null) {
    audit("law", `${session.accountId} (${session.record.characterName}) disconnected while cuffed, bounty ${bountyOf(session)}`);
    sendToLaw(`${session.record.characterName} slipped away while in cuffs (disconnected).`);
  }
  // Anyone they had cuffed stays cuffed; another officer can uncuff.
  for (const other of allSessions()) if (other.cuffedBy === session.id) other.cuffedBy = -1;
});

export function resendState(session: Session): void {
  if (session.cuffedBy !== null) send(session.player, "cfrp:cuffed", { cuffed: true, officerName: null });
  send(session.player, "cfrp:bounties", bountyBoard());
}

export function start(): void {
  paydayTimer = setInterval(payday, GAMEPLAY.paydayMinutes * 60 * 1000);
  jailTimer = setInterval(jailTick, JAIL_TICK_SECONDS * 1000);
}

export function stop(): void {
  if (paydayTimer) clearInterval(paydayTimer);
  if (jailTimer) clearInterval(jailTimer);
  paydayTimer = null;
  jailTimer = null;
  for (const session of allSessions()) {
    stopTransmitting(session);
    if (session.cuffedBy !== null) releaseCuffs(session);
    if (session.onDuty) setDuty(session, false, true);
  }
}
