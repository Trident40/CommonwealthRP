/**
 * Player gangs: crews players found, run and grow themselves (data and dials: shared/gangs.ts).
 *
 *  - Founding costs GANGS.createCost caps (a sink). The founder is the Boss.
 *  - Four ranks: Prospect (0), Member (1), Lieutenant (2), Boss (3). Lieutenants and the Boss
 *    invite, kick lower ranks and promote up to one below their own. Only the Boss renames ranks,
 *    sets the colour and motto, hands over the gang and disbands it.
 *  - A shared bank: anyone deposits; Lieutenants withdraw up to a daily limit, the Boss freely.
 *    Every movement is in the gang log.
 *  - The tag shows on members' nametags, /g is gang chat, and each gang has its own radio band.
 *  - One gang per character. Lawmen can't join (GANGS.allowLawmen). Leaving or being kicked
 *    starts a rejoin cooldown so crews can't be hopped for perks.
 *
 * Gangs live in world data (cfrp_gangs / world.json); membership is the gang's roster, so kicking
 * someone who is offline needs no write to their account.
 */
import { who } from "./names.js";
import { CHAT_COLORS, FACTIONS, RANGES } from "../shared/config.js";
import { GANGS, GANG_COLORS, type GangRecord } from "../shared/gangs.js";
import type { GangActionRequest, GangStateDTO } from "../shared/types.js";
import { allGangs, audit, deleteGang, getGang, markAccountDirty, putGang, saveWorld } from "./database.js";
import { recheckRadio } from "./factions.js";
import {
  addCharacterLoadedHook,
  asObject,
  chatTo,
  factionOf,
  findPlayer,
  getCaps,
  getSession,
  getSessionById,
  giveCaps,
  handleClient,
  notifier,
  onlineLoadedSessions,
  pushProfile,
  refreshNametag,
  send,
  sessionByCharacterKey,
  setGangHooks,
  takeCaps,
  type Session,
} from "./players.js";
import { LEVEL_GATES, WASTELAND_XP, addWastelandXp, levelBlock } from "./levels.js";
import type { CommandRouter } from "./index.js";

/** Every notice from this module is a "gang" toast (shared look, icon and sound). */
const notify = notifier("gang");

const BOSS = 3;
const memberOf = new Map<string, string>(); // character key -> gang id
let indexed = false;

interface Invite {
  gangId: string;
  from: string;
  expiresAt: number;
}
const invites = new Map<string, Invite[]>(); // character key -> invites

// ---------------------------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------------------------

function ensureIndex(): void {
  if (indexed) return;
  indexed = true;
  memberOf.clear();
  for (const gang of allGangs()) for (const key of Object.keys(gang.members)) memberOf.set(key, gang.id);
}

function gangOfKey(key: string): GangRecord | null {
  ensureIndex();
  const id = memberOf.get(key);
  return id ? getGang(id) : null;
}

function gangOf(session: Session): GangRecord | null {
  return session.characterLoaded ? gangOfKey(session.characterKey) : null;
}

function rankOf(gang: GangRecord, key: string): number {
  return gang.members[key]?.rank ?? -1;
}

function colorOf(gang: GangRecord) {
  return GANG_COLORS.find((c) => c.id === gang.color) ?? GANG_COLORS[0]!;
}

function findGang(query: string): GangRecord | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  return allGangs().find((g) => g.tag.toLowerCase() === q || g.name.toLowerCase() === q || g.id === q) ?? null;
}

function onlineMembers(gang: GangRecord): Session[] {
  return onlineLoadedSessions().filter((s) => gang.members[s.characterKey] !== undefined);
}

function memberByName(gang: GangRecord, query: string): string | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const online = findPlayer(q);
  if ("player" in online) {
    const s = getSession(online.player);
    if (s && gang.members[s.characterKey]) return s.characterKey;
  }
  const exact = Object.entries(gang.members).find(([, m]) => m.name.toLowerCase() === q);
  if (exact) return exact[0];
  const partial = Object.entries(gang.members).filter(([, m]) => m.name.toLowerCase().includes(q));
  return partial.length === 1 ? partial[0]![0] : null;
}

function isLawman(session: Session): boolean {
  return factionOf(session).side === "lawman";
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function rejoinWaitMinutes(session: Session): number {
  const left = session.record.gangLeftAt + GANGS.rejoinCooldownMinutes * 60 * 1000 - Date.now();
  return left > 0 ? Math.ceil(left / 60000) : 0;
}

// ---------------------------------------------------------------------------------------------
// Saving, logging, telling people
// ---------------------------------------------------------------------------------------------

function save(gang: GangRecord): void {
  putGang(gang);
  void saveWorld();
}

function log(gang: GangRecord, text: string): void {
  gang.log.push({ at: Date.now(), text: text.slice(0, 160) });
  if (gang.log.length > GANGS.logSize) gang.log.splice(0, gang.log.length - GANGS.logSize);
}

function tellGang(gang: GangRecord, text: string, exceptKey: string | null = null): void {
  const color = colorOf(gang).chat;
  for (const s of onlineMembers(gang)) if (s.characterKey !== exceptKey) chatTo(s.player, text, color, `[${gang.tag}]`);
}

/** Nametag, profile, radio and terminal for someone whose gang just changed. */
function refresh(session: Session | null): void {
  if (!session || !session.characterLoaded) return;
  refreshNametag(session);
  recheckRadio(session);
  pushProfile(session.player);
  sendGang(session);
}

function refreshGang(gang: GangRecord): void {
  for (const s of onlineMembers(gang)) sendGang(s);
}

// ---------------------------------------------------------------------------------------------
// State for the terminal
// ---------------------------------------------------------------------------------------------

function pruneInvites(key: string): Invite[] {
  const now = Date.now();
  const list = (invites.get(key) ?? []).filter((i) => i.expiresAt > now && getGang(i.gangId) !== null);
  if (list.length) invites.set(key, list);
  else invites.delete(key);
  return list;
}

function createBlocked(session: Session): string {
  if (gangOf(session)) return "You are already in a gang.";
  if (isLawman(session) && !GANGS.allowLawmen) return "Lawmen can't run with a gang.";
  const gate = levelBlock(session, LEVEL_GATES.gangCreate, "Founding a gang");
  if (gate) return gate;
  const wait = rejoinWaitMinutes(session);
  if (wait > 0) return `You left a gang recently. Wait ${wait} min.`;
  if (getCaps(session) < GANGS.createCost) return `Founding a gang costs ${GANGS.createCost} caps.`;
  return "";
}

export function gangState(session: Session): GangStateDTO {
  const gang = gangOf(session);
  const key = session.characterKey;
  const myRank = gang ? rankOf(gang, key) : -1;
  const online = new Map(onlineLoadedSessions().map((s) => [s.characterKey, s] as const));
  const nearby: GangStateDTO["nearby"] = [];
  if (gang && myRank >= GANGS.officerRank) {
    for (const other of Player.getInRange(session.player, RANGES.interactionScan, { limit: 16 })) {
      const s = getSession(other);
      if (s && s.characterLoaded && !gangOfKey(s.characterKey)) nearby.push({ serverId: s.id, name: s.record.characterName });
    }
  }
  const withdrawal = gang?.withdrawals[key];
  return {
    gang: gang
      ? {
          id: gang.id,
          name: gang.name,
          tag: gang.tag,
          color: gang.color,
          colorCss: colorOf(gang).css,
          motto: gang.motto,
          bank: gang.bank,
          createdAt: gang.createdAt,
          rankNames: [...gang.rankNames],
          maxMembers: GANGS.maxMembers,
          log: gang.log.slice(-GANGS.logSize).reverse(),
        }
      : null,
    myRank,
    members: gang
      ? Object.entries(gang.members)
          .map(([k, m]) => {
            const s = online.get(k);
            return { key: k, name: s?.record.characterName ?? m.name, rank: m.rank, rankTitle: gang.rankNames[m.rank] ?? "", online: s !== undefined, serverId: s?.id ?? null, joinedAt: m.joinedAt };
          })
          .sort((a, b) => b.rank - a.rank || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
      : [],
    invites: pruneInvites(key).map((i) => {
      const g = getGang(i.gangId)!;
      return { gangId: g.id, name: g.name, tag: g.tag, colorCss: colorOf(g).css, from: i.from, expiresInSeconds: Math.ceil((i.expiresAt - Date.now()) / 1000) };
    }),
    directory: allGangs()
      .map((g) => ({ name: g.name, tag: g.tag, colorCss: colorOf(g).css, members: Object.keys(g.members).length, online: onlineMembers(g).length }))
      .sort((a, b) => b.members - a.members || b.online - a.online),
    nearby,
    createCost: GANGS.createCost,
    createBlocked: createBlocked(session),
    colors: GANG_COLORS.map((c) => ({ id: c.id, label: c.label, css: c.css })),
    officerRank: GANGS.officerRank,
    officerDailyWithdraw: GANGS.officerDailyWithdraw,
    withdrawnToday: withdrawal && withdrawal.day === today() ? withdrawal.amount : 0,
    caps: getCaps(session),
  };
}

export function sendGang(session: Session): void {
  if (session.characterLoaded) send(session.player, "cfrp:gang", gangState(session));
}

function openGang(session: Session): void {
  sendGang(session);
  send(session.player, "cfrp:ui:open", { tab: "gang" });
}

// ---------------------------------------------------------------------------------------------
// Actions (each returns a refusal, or null when done)
// ---------------------------------------------------------------------------------------------

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 '&.-]*[A-Za-z0-9.]$/;

function cleanName(raw: string): string | null {
  const name = raw.replace(/\s+/g, " ").trim();
  if (name.length < GANGS.nameMin || name.length > GANGS.nameMax || !NAME_PATTERN.test(name)) return null;
  return name;
}

function cleanTag(raw: string): string | null {
  const tag = raw.trim().toUpperCase();
  return new RegExp(`^[A-Z0-9]{${GANGS.tagMin},${GANGS.tagMax}}$`).test(tag) ? tag : null;
}

function create(session: Session, rawName: string, rawTag: string, rawColor: string): string | null {
  const blocked = createBlocked(session);
  if (blocked) return blocked;
  const name = cleanName(rawName);
  if (!name) return `Gang names are ${GANGS.nameMin}-${GANGS.nameMax} letters, numbers, spaces and ' & . -`;
  const tag = cleanTag(rawTag);
  if (!tag) return `Tags are ${GANGS.tagMin}-${GANGS.tagMax} letters or numbers.`;
  if (allGangs().some((g) => g.name.toLowerCase() === name.toLowerCase())) return "A gang with that name already exists.";
  if (allGangs().some((g) => g.tag === tag)) return "That tag is taken.";
  const color = GANG_COLORS.some((c) => c.id === rawColor) ? rawColor : GANG_COLORS[0]!.id;
  if (!takeCaps(session, GANGS.createCost)) return `Founding a gang costs ${GANGS.createCost} caps.`;
  const id = `g${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
  const now = Date.now();
  const gang: GangRecord = {
    id,
    name,
    tag,
    color,
    motto: "",
    createdAt: now,
    founder: session.characterKey,
    bank: 0,
    rankNames: [...GANGS.defaultRankNames],
    members: { [session.characterKey]: { name: session.record.characterName, rank: BOSS, joinedAt: now } },
    log: [],
    withdrawals: {},
  };
  log(gang, `${session.record.characterName} founded ${name} [${tag}].`);
  ensureIndex();
  memberOf.set(session.characterKey, id);
  invites.delete(session.characterKey);
  save(gang);
  markAccountDirty(session.accountId);
  audit("gang", `${session.characterKey} (${session.record.characterName}) founded ${id} "${name}" [${tag}] for ${GANGS.createCost}`);
  addWastelandXp(session, WASTELAND_XP.gangFounded, `Founded ${name}.`, { onceKey: "gang:found", onceMinutes: 24 * 60 });
  notify(session.player, `You founded ${name} [${tag}]. Invite people with Y (interaction wheel) or /gang invite.`, "success");
  refresh(session);
  return null;
}

function invite(actor: Session, target: Session): string | null {
  const gang = gangOf(actor);
  if (!gang) return "You are not in a gang.";
  if (rankOf(gang, actor.characterKey) < GANGS.officerRank) return `Only a ${gang.rankNames[GANGS.officerRank]} or the ${gang.rankNames[BOSS]} can invite.`;
  if (target.id === actor.id) return "Pick someone else.";
  if (!target.characterLoaded) return "They are not available.";
  if (gangOfKey(target.characterKey)) return `${target.record.characterName} already runs with a gang.`;
  if (isLawman(target) && !GANGS.allowLawmen) return "Lawmen can't join gangs.";
  if (Object.keys(gang.members).length >= GANGS.maxMembers) return `${gang.name} is full (${GANGS.maxMembers}).`;
  const list = pruneInvites(target.characterKey).filter((i) => i.gangId !== gang.id);
  list.push({ gangId: gang.id, from: actor.record.characterName, expiresAt: Date.now() + GANGS.inviteSeconds * 1000 });
  invites.set(target.characterKey, list);
  notify(target.player, `${who(actor)} invites you to ${gang.name} [${gang.tag}]. /gang accept ${gang.tag} or open the GANG tab.`, "info");
  chatTo(target.player, `Gang invite: ${gang.name} [${gang.tag}] from ${who(actor)}. Type /gang accept ${gang.tag} within ${Math.round(GANGS.inviteSeconds / 60)} min.`, colorOf(gang).chat);
  notify(actor.player, `Invite sent to ${who(target)}.`, "success");
  sendGang(target);
  return null;
}

function accept(session: Session, gangQuery: string | undefined): string | null {
  const list = pruneInvites(session.characterKey);
  if (!list.length) return "You have no gang invites.";
  const wanted = gangQuery ? findGang(gangQuery) : null;
  const inv = wanted ? list.find((i) => i.gangId === wanted.id) : list[list.length - 1];
  if (!inv) return "You have no invite from that gang.";
  const gang = getGang(inv.gangId);
  if (!gang) return "That gang is gone.";
  if (gangOf(session)) return "Leave your current gang first.";
  if (isLawman(session) && !GANGS.allowLawmen) return "Lawmen can't join gangs.";
  const wait = rejoinWaitMinutes(session);
  if (wait > 0) return `You left a gang recently. Wait ${wait} min.`;
  if (Object.keys(gang.members).length >= GANGS.maxMembers) return `${gang.name} is full.`;
  gang.members[session.characterKey] = { name: session.record.characterName, rank: 0, joinedAt: Date.now() };
  memberOf.set(session.characterKey, gang.id);
  invites.delete(session.characterKey);
  log(gang, `${session.record.characterName} joined (invited by ${inv.from}).`);
  save(gang);
  audit("gang", `${session.characterKey} joined ${gang.id}`);
  tellGang(gang, `${session.record.characterName} has joined the crew.`, session.characterKey);
  notify(session.player, `Welcome to ${gang.name} [${gang.tag}]. /g talks to the crew; /radio gang tunes your gang band.`, "success");
  refresh(session);
  refreshGang(gang);
  return null;
}

function decline(session: Session): string | null {
  if (!pruneInvites(session.characterKey).length) return "You have no gang invites.";
  invites.delete(session.characterKey);
  notify(session.player, "Invites declined.", "info");
  sendGang(session);
  return null;
}

/** Takes someone off the roster (leave or kick), with the rejoin cooldown when they are online. */
function removeMember(gang: GangRecord, key: string, why: string): void {
  const name = gang.members[key]?.name ?? "Someone";
  delete gang.members[key];
  delete gang.withdrawals[key];
  memberOf.delete(key);
  log(gang, why);
  save(gang);
  const session = sessionByCharacterKey(key);
  if (session) {
    session.record.gangLeftAt = Date.now();
    markAccountDirty(session.accountId);
    refresh(session);
  }
  audit("gang", `${key} (${name}) left ${gang.id}: ${why}`);
  refreshGang(gang);
}

function leave(session: Session): string | null {
  const gang = gangOf(session);
  if (!gang) return "You are not in a gang.";
  const others = Object.keys(gang.members).filter((k) => k !== session.characterKey);
  if (rankOf(gang, session.characterKey) === BOSS) {
    if (others.length > 0) return "Hand the gang over first (/gang transfer <name>), or disband it.";
    return disband(session, gang.name);
  }
  removeMember(gang, session.characterKey, `${session.record.characterName} left.`);
  tellGang(gang, `${session.record.characterName} has left the crew.`);
  notify(session.player, `You left ${gang.name}.`, "info");
  return null;
}

function kick(actor: Session, key: string | null): string | null {
  const gang = gangOf(actor);
  if (!gang) return "You are not in a gang.";
  if (!key || !gang.members[key]) return "No member by that name.";
  if (key === actor.characterKey) return "Use /gang leave.";
  const mine = rankOf(gang, actor.characterKey);
  if (mine < GANGS.officerRank || rankOf(gang, key) >= mine) return "You can only kick lower ranks.";
  const name = gang.members[key]!.name;
  const target = sessionByCharacterKey(key);
  removeMember(gang, key, `${actor.record.characterName} kicked ${name}.`);
  tellGang(gang, `${actor.record.characterName} kicked ${name} out of the crew.`);
  if (target) notify(target.player, `You were kicked out of ${gang.name}.`, "warning");
  return null;
}

function setRank(actor: Session, key: string | null, delta: 1 | -1): string | null {
  const gang = gangOf(actor);
  if (!gang) return "You are not in a gang.";
  if (!key || !gang.members[key]) return "No member by that name.";
  if (key === actor.characterKey) return "Pick someone else.";
  const mine = rankOf(gang, actor.characterKey);
  const theirs = rankOf(gang, key);
  if (mine < GANGS.officerRank || theirs >= mine) return "You can only change the rank of lower ranks.";
  const next = theirs + delta;
  if (next < 0) return "They are already the lowest rank.";
  if (next >= mine || next >= BOSS) return delta > 0 ? "They can't go higher than one rank below yours. The Boss hands over with /gang transfer." : "Pick someone else.";
  const member = gang.members[key]!;
  member.rank = next;
  log(gang, `${actor.record.characterName} ${delta > 0 ? "promoted" : "demoted"} ${member.name} to ${gang.rankNames[next]}.`);
  save(gang);
  tellGang(gang, `${member.name} is now ${gang.rankNames[next]}.`);
  refresh(sessionByCharacterKey(key));
  refreshGang(gang);
  return null;
}

function transfer(actor: Session, key: string | null): string | null {
  const gang = gangOf(actor);
  if (!gang) return "You are not in a gang.";
  if (rankOf(gang, actor.characterKey) !== BOSS) return "Only the Boss can hand the gang over.";
  if (!key || !gang.members[key] || key === actor.characterKey) return "Name another member.";
  gang.members[key]!.rank = BOSS;
  gang.members[actor.characterKey]!.rank = GANGS.officerRank;
  const name = gang.members[key]!.name;
  log(gang, `${actor.record.characterName} handed the gang to ${name}.`);
  save(gang);
  audit("gang", `${gang.id} boss ${actor.characterKey} -> ${key}`);
  tellGang(gang, `${name} now leads ${gang.name}.`);
  refresh(actor);
  refresh(sessionByCharacterKey(key));
  refreshGang(gang);
  return null;
}

function bank(session: Session, action: "deposit" | "withdraw", raw: unknown): string | null {
  const gang = gangOf(session);
  if (!gang) return "You are not in a gang.";
  const amount = Math.floor(Number(raw));
  if (!Number.isFinite(amount) || amount <= 0 || amount > GANGS.bankMax) return "Name an amount of caps.";
  const name = session.record.characterName;
  if (action === "deposit") {
    if (gang.bank + amount > GANGS.bankMax) return "The gang bank is full.";
    if (!takeCaps(session, amount)) return "You don't have that many caps.";
    gang.bank += amount;
    log(gang, `${name} deposited ${amount} caps.`);
  } else {
    const rank = rankOf(gang, session.characterKey);
    if (rank < GANGS.officerRank) return `Only a ${gang.rankNames[GANGS.officerRank]} or the ${gang.rankNames[BOSS]} can take from the bank.`;
    if (amount > gang.bank) return `The bank holds ${gang.bank} caps.`;
    if (rank < BOSS) {
      const w = gang.withdrawals[session.characterKey];
      const used = w && w.day === today() ? w.amount : 0;
      if (used + amount > GANGS.officerDailyWithdraw) return `You can take ${Math.max(0, GANGS.officerDailyWithdraw - used)} more caps today.`;
      gang.withdrawals[session.characterKey] = { day: today(), amount: used + amount };
    }
    if (!giveCaps(session, amount)) return "Couldn't hand you the caps. Try again.";
    gang.bank -= amount;
    log(gang, `${name} withdrew ${amount} caps.`);
  }
  save(gang);
  audit("gang", `${session.characterKey} ${action} ${amount} ${gang.id} (bank ${gang.bank})`);
  notify(session.player, `${action === "deposit" ? "Deposited" : "Withdrew"} ${amount} caps. The bank holds ${gang.bank}.`, "success");
  pushProfile(session.player);
  refreshGang(gang);
  return null;
}

function bossEdit(session: Session, what: "motto" | "color" | "rankname", text: string, rank?: number): string | null {
  const gang = gangOf(session);
  if (!gang) return "You are not in a gang.";
  if (rankOf(gang, session.characterKey) !== BOSS) return "Only the Boss can change that.";
  const clean = text.replace(/[\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim();
  if (what === "motto") {
    gang.motto = clean.slice(0, GANGS.mottoMax);
    log(gang, `${session.record.characterName} set the motto.`);
  } else if (what === "color") {
    if (!GANG_COLORS.some((c) => c.id === clean)) return "Pick one of the gang colours.";
    gang.color = clean;
    log(gang, `${session.record.characterName} changed the colours.`);
  } else {
    const r = Math.floor(Number(rank));
    if (!(r >= 0 && r <= BOSS)) return "Pick a rank.";
    if (!/^[A-Za-z0-9 '.-]{2,}$/.test(clean) || clean.length > GANGS.rankNameMax) return `Rank names are 2-${GANGS.rankNameMax} letters.`;
    gang.rankNames[r] = clean;
    log(gang, `${session.record.characterName} renamed a rank to ${clean}.`);
  }
  save(gang);
  for (const s of onlineMembers(gang)) refresh(s);
  return null;
}

function disband(session: Session, confirmName: string): string | null {
  const gang = gangOf(session);
  if (!gang) return "You are not in a gang.";
  if (rankOf(gang, session.characterKey) !== BOSS) return "Only the Boss can disband the gang.";
  if (confirmName.trim().toLowerCase() !== gang.name.toLowerCase()) return `Type the gang's name exactly to disband it: /gang disband ${gang.name}`;
  const refund = gang.bank;
  if (refund > 0) giveCaps(session, refund);
  dissolve(gang, `${session.record.characterName} disbanded ${gang.name}.`);
  audit("gang", `${session.characterKey} disbanded ${gang.id}; bank ${refund} returned to the boss`);
  notify(session.player, `${gang.name} is no more.${refund > 0 ? ` The bank's ${refund} caps are yours.` : ""}`, "info");
  return null;
}

/** Deletes a gang and frees everyone on it (no cooldown: nobody chose to leave). */
function dissolve(gang: GangRecord, why: string): void {
  const online = onlineMembers(gang);
  for (const s of online) chatTo(s.player, why, colorOf(gang).chat, `[${gang.tag}]`);
  for (const key of Object.keys(gang.members)) memberOf.delete(key);
  for (const [key, list] of invites) invites.set(key, list.filter((i) => i.gangId !== gang.id));
  deleteGang(gang.id);
  void saveWorld();
  for (const s of online) refresh(s);
}

// ---------------------------------------------------------------------------------------------
// For other modules
// ---------------------------------------------------------------------------------------------

/** characters.ts: a character about to be deleted. Refuses for a Boss with a crew. */
export function gangDeleteRefusal(key: string): string | null {
  const gang = gangOfKey(key);
  if (gang && rankOf(gang, key) === BOSS && Object.keys(gang.members).length > 1) {
    return `They lead ${gang.name}. Hand the gang over or disband it first.`;
  }
  return null;
}

export function removeDeletedCharacter(key: string): void {
  const gang = gangOfKey(key);
  if (!gang) return;
  if (Object.keys(gang.members).length <= 1) return dissolve(gang, `${gang.name} was disbanded.`);
  removeMember(gang, key, `${gang.members[key]?.name ?? "A member"} retired.`);
}

setGangHooks({
  info(key) {
    const gang = gangOfKey(key);
    if (!gang) return null;
    return { id: gang.id, name: gang.name, tag: gang.tag, color: colorOf(gang).css, rankTitle: gang.rankNames[rankOf(gang, key)] ?? "" };
  },
  canInvite(actor, target) {
    const gang = gangOf(actor);
    return (
      gang !== null &&
      rankOf(gang, actor.characterKey) >= GANGS.officerRank &&
      target.characterLoaded &&
      !gangOfKey(target.characterKey) &&
      (GANGS.allowLawmen || !isLawman(target))
    );
  },
  invite,
});

/** A lawman can't stay in a gang: when someone joins a law faction, they leave their crew. */
function enforceLawRule(session: Session): void {
  if (GANGS.allowLawmen || !isLawman(session)) return;
  const gang = gangOf(session);
  if (!gang) return;
  if (rankOf(gang, session.characterKey) === BOSS && Object.keys(gang.members).length > 1) {
    // Hand the gang to the highest-ranked other member rather than leave it leaderless.
    const heir = Object.entries(gang.members)
      .filter(([k]) => k !== session.characterKey)
      .sort((a, b) => b[1].rank - a[1].rank || a[1].joinedAt - b[1].joinedAt)[0]!;
    heir[1].rank = BOSS;
    log(gang, `${heir[1].name} took over the gang.`);
    tellGang(gang, `${heir[1].name} now leads ${gang.name}.`);
  } else if (Object.keys(gang.members).length <= 1) {
    dissolve(gang, `${gang.name} was disbanded.`);
    notify(session.player, `${FACTIONS[session.record.faction].name} doesn't allow gang ties: ${gang.name} is disbanded.`, "warning");
    return;
  }
  removeMember(gang, session.characterKey, `${session.record.characterName} joined the law and left.`);
  tellGang(gang, `${session.record.characterName} joined the law and left the crew.`);
  notify(session.player, `${FACTIONS[session.record.faction].name} doesn't allow gang ties: you left ${gang.name}.`, "warning");
}

Events.onLocal("cfrp:faction:changed", (...args: unknown[]) => {
  const session = typeof args[0] === "number" ? getSessionById(args[0]) : null;
  if (session) enforceLawRule(session);
});

addCharacterLoadedHook((session) => {
  const gang = gangOf(session);
  if (gang) {
    const member = gang.members[session.characterKey];
    if (member && member.name !== session.record.characterName) {
      member.name = session.record.characterName;
      save(gang);
    }
    const online = onlineMembers(gang).length;
    chatTo(session.player, `${gang.name} [${gang.tag}]: ${online} of ${Object.keys(gang.members).length} online. ${gang.motto}`, colorOf(gang).chat);
  }
  enforceLawRule(session);
});

// ---------------------------------------------------------------------------------------------
// Client events
// ---------------------------------------------------------------------------------------------

function runAction(session: Session, req: Record<string, unknown>): void {
  if (!session.characterLoaded) return;
  const str = (k: string): string => (typeof req[k] === "string" ? (req[k] as string).slice(0, 120) : "");
  const action = str("action") as GangActionRequest["action"];
  let refusal: string | null = null;
  switch (action) {
    case "create":
      refusal = create(session, str("name"), str("tag"), str("color"));
      break;
    case "invite": {
      const target = typeof req["targetId"] === "number" ? getSessionById(req["targetId"]) : null;
      if (!target) refusal = "They are not available.";
      else if (target.player.position.distance(session.player.position) > RANGES.interactionScan) refusal = `${target.record.characterName} is too far away.`;
      else refusal = invite(session, target);
      break;
    }
    case "accept":
      refusal = accept(session, str("gangId") || undefined);
      break;
    case "decline":
      refusal = decline(session);
      break;
    case "leave":
      refusal = leave(session);
      break;
    case "kick":
      refusal = kick(session, str("key") || null);
      break;
    case "promote":
    case "demote":
      refusal = setRank(session, str("key") || null, action === "promote" ? 1 : -1);
      break;
    case "transfer":
      refusal = transfer(session, str("key") || null);
      break;
    case "deposit":
    case "withdraw":
      refusal = bank(session, action, req["amount"]);
      break;
    case "motto":
    case "color":
    case "rankname":
      refusal = bossEdit(session, action, action === "color" ? str("color") : str("text"), typeof req["rank"] === "number" ? req["rank"] : undefined);
      break;
    case "disband":
      refusal = disband(session, str("name"));
      break;
    default:
      return;
  }
  if (refusal) notify(session.player, refusal, "warning");
  sendGang(session);
}

handleClient("cfrp:gang:action", 400, (session, payload) => {
  const req = asObject(payload);
  if (req) runAction(session, req);
});

export function resendState(session: Session): void {
  if (gangOf(session) || pruneInvites(session.characterKey).length) sendGang(session);
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

const GANG_HELP = "/gang [create <TAG> <name> | invite <id|name> | accept [tag] | decline | leave | kick | promote | demote | transfer <member> | deposit | withdraw <caps> | motto <text> | info [tag] | disband <name>]";

export function init(router: CommandRouter): void {
  router.register({
    name: "gang",
    aliases: ["crew"],
    usage: GANG_HELP,
    description: "Your player gang. With no arguments, opens the GANG tab.",
    category: "Gangs",
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const verb = (args[0] ?? "").toLowerCase();
      const rest = args.slice(1).join(" ");
      const gang = gangOf(session);
      const member = (q: string) => (gang ? memberByName(gang, q) : null);
      let refusal: string | null = null;
      switch (verb) {
        case "":
          return openGang(session);
        case "create":
        case "found":
          refusal = create(session, args.slice(2).join(" "), args[1] ?? "", GANG_COLORS[0]!.id);
          break;
        case "invite": {
          const found = findPlayer(rest);
          if ("error" in found) refusal = found.error;
          else {
            const target = getSession(found.player);
            refusal = !target ? "They are not available." : target.player.position.distance(player.position) > RANGES.interactionScan ? `${target.record.characterName} is too far away.` : invite(session, target);
          }
          break;
        }
        case "accept":
        case "join":
          refusal = accept(session, args[1]);
          break;
        case "decline":
          refusal = decline(session);
          break;
        case "leave":
        case "quit":
          refusal = leave(session);
          break;
        case "kick":
          refusal = kick(session, member(rest));
          break;
        case "promote":
        case "demote":
          refusal = setRank(session, member(rest), verb === "promote" ? 1 : -1);
          break;
        case "transfer":
        case "leader":
          refusal = transfer(session, member(rest));
          break;
        case "deposit":
        case "withdraw":
          refusal = bank(session, verb, args[1]);
          break;
        case "motto":
          refusal = bossEdit(session, "motto", rest);
          break;
        case "disband":
          refusal = disband(session, rest);
          break;
        case "info": {
          const g = rest ? findGang(rest) : gang;
          if (!g) return notify(player, rest ? "No gang by that name or tag." : "You are not in a gang. /gangs lists them.", "info");
          const boss = Object.values(g.members).find((m) => m.rank === BOSS)?.name ?? "?";
          chatTo(player, `${g.name} [${g.tag}]: led by ${boss}, ${Object.keys(g.members).length} members, ${onlineMembers(g).length} online.${g.motto ? ` "${g.motto}"` : ""}`, colorOf(g).chat);
          return;
        }
        default:
          return chatTo(player, GANG_HELP, CHAT_COLORS.system);
      }
      if (refusal) notify(player, refusal, "warning");
    },
  });

  router.register({
    name: "gangs",
    usage: "/gangs",
    description: "Every gang on the server.",
    category: "Gangs",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      const list = allGangs();
      if (!list.length) return chatTo(player, `No gangs yet. Found one with /gang create <TAG> <name> (${GANGS.createCost} caps).`, CHAT_COLORS.system);
      for (const g of list.sort((a, b) => Object.keys(b.members).length - Object.keys(a.members).length).slice(0, 15)) {
        chatTo(player, `[${g.tag}] ${g.name}: ${Object.keys(g.members).length} members, ${onlineMembers(g).length} online`, colorOf(g).chat);
      }
    },
  });

  router.register({
    name: "g",
    aliases: ["gc"],
    usage: "/g <message>",
    description: "Talk to your gang (anywhere).",
    category: "Gangs",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      const gang = session ? gangOf(session) : null;
      if (!session || !gang) return notify(player, "You are not in a gang.", "warning");
      const text = args.join(" ").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 200);
      if (!text) return;
      const color = colorOf(gang).chat;
      const title = gang.rankNames[rankOf(gang, session.characterKey)] ?? "";
      for (const s of onlineMembers(gang)) chatTo(s.player, `${title} ${who(session)}: ${text}`, color, `[${gang.tag}]`);
    },
  });

  router.register({
    name: "agang",
    usage: "/agang <tag> [info | disband | bank <caps> | boss <member> | kick <member>]",
    description: "Admin: inspect or manage a player gang.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const gang = findGang(args[0] ?? "");
      if (!gang) return notify(player, "No gang by that tag or name. /gangs lists them.", "warning");
      const op = (args[1] ?? "info").toLowerCase();
      const rest = args.slice(2).join(" ");
      const who = getSession(player)?.characterKey ?? player.nickname;
      if (op === "info") {
        chatTo(player, `${gang.name} [${gang.tag}] id ${gang.id}, bank ${gang.bank}, founded ${new Date(gang.createdAt).toISOString().slice(0, 10)}`, CHAT_COLORS.admin);
        for (const [key, m] of Object.entries(gang.members)) chatTo(player, `  ${gang.rankNames[m.rank]} ${m.name} (${key.slice(-8)})`, CHAT_COLORS.admin);
        return;
      }
      if (op === "disband") {
        dissolve(gang, `${gang.name} was disbanded by staff.`);
        audit("gang", `staff ${who} disbanded ${gang.id} (bank ${gang.bank} removed)`);
        return notify(player, `${gang.name} disbanded.`, "success");
      }
      if (op === "bank") {
        const amount = Math.floor(Number(args[2]));
        if (!Number.isFinite(amount) || amount < 0 || amount > GANGS.bankMax) return notify(player, "Usage: /agang <tag> bank <caps>", "warning");
        gang.bank = amount;
        log(gang, `Staff set the bank to ${amount}.`);
        save(gang);
        audit("gang", `staff ${who} set ${gang.id} bank to ${amount}`);
        refreshGang(gang);
        return notify(player, `Bank set to ${amount}.`, "success");
      }
      if (op === "boss" || op === "kick") {
        const key = memberByName(gang, rest);
        if (!key) return notify(player, "No member by that name.", "warning");
        if (op === "kick") {
          if (gang.members[key]!.rank === BOSS && Object.keys(gang.members).length > 1) return notify(player, "Make someone else boss first.", "warning");
          if (Object.keys(gang.members).length <= 1) dissolve(gang, `${gang.name} was disbanded by staff.`);
          else removeMember(gang, key, `Staff removed ${gang.members[key]!.name}.`);
        } else {
          for (const m of Object.values(gang.members)) if (m.rank === BOSS) m.rank = GANGS.officerRank;
          gang.members[key]!.rank = BOSS;
          log(gang, `Staff made ${gang.members[key]!.name} the boss.`);
          save(gang);
          for (const s of onlineMembers(gang)) refresh(s);
        }
        audit("gang", `staff ${who} ${op} ${key} in ${gang.id}`);
        return notify(player, "Done.", "success");
      }
      notify(player, "Usage: /agang <tag> [info | disband | bank <caps> | boss <member> | kick <member>]", "info");
    },
  });
}

export function start(): void {
  indexed = false;
  ensureIndex();
  console.log(`[cfrp] gangs: ${allGangs().length} loaded`);
}

export function stop(): void {
  invites.clear();
}
