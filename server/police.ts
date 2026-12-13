/**
 * Police terminal, armoury and uniform locker.
 *
 *   terminal   Lawmen on duty (and staff) look up anyone's file from the POLICE tab or /mdt:
 *              identity, the live warrant, past arrests, every charge, and officers' notes,
 *              incident reports and BOLOs. Arrests and charges are written by server/factions.ts.
 *   armoury    At a police station, lawmen on duty sign weapons, ammo and gear out by rank and hand
 *              them back. Every movement is logged; anything still out comes back off duty (or on
 *              the next login after a crash or a disconnect).
 *   uniforms   Going on duty puts on the faction's base-game uniform for the officer's rank (or the
 *              one they picked at the locker) and going off duty gives their own clothes back.
 *
 * Stored as generic documents (MySQL cfrp_documents): "mdt" and "police_gear" per character key,
 * "police_log" for the shared armoury log. Nothing here imports factions.ts or eye.ts (they import
 * us, or eyes us through server/policespots.ts), so there is no import cycle.
 */
import { FACTIONS, FORMS, WORLD_COLORS } from "../shared/config.js";
import { ARMOURY, POLICE, UNIFORMS, type ArmouryItem, type UniformDefinition, type UniformPiece } from "../shared/police.js";
import type {
  FactionId,
  PoliceActionRequest,
  PoliceNoteKind,
  PoliceRecordDTO,
  PoliceSearchHitDTO,
  PoliceStateDTO,
} from "../shared/types.js";
import { allBounties, allDocs, audit, getBounty, getDoc, getWorld, isStaff, putDoc, resolveLocation } from "./database.js";
import { armorByForm, armorCount, onPropCatalogReady, searchArmors } from "./esmprops.js";
import {
  addCharacterLoadedHook,
  addDisconnectHook,
  addEquipmentCaptureGuard,
  allSessions,
  asObject,
  captureEquipment,
  chatTo,
  getSession,
  getSessionById,
  handleClient,
  hasPolicePowers,
  isLawman,
  isNearLocation,
  notifier,
  onlineLoadedSessions,
  rankTitle,
  send,
  sessionByCharacterKey,
  type Session,
} from "./players.js";
import type { CommandRouter } from "./index.js";

const notify = notifier("police");

// ---------------------------------------------------------------------------------------------
// Stored shapes
// ---------------------------------------------------------------------------------------------

interface MdtNote {
  id: string;
  at: number;
  author: string;
  authorKey: string;
  kind: PoliceNoteKind;
  text: string;
}

interface MdtDoc {
  key: string;
  name: string;
  faction: FactionId;
  rank: string;
  sex: string;
  age: number;
  origin: string;
  lastSeen: number;
  arrests: { at: number; officer: string; bounty: number; minutes: number; charges: string[] }[];
  charges: { at: number; by: string; amount: number; reason: string }[];
  notes: MdtNote[];
}

interface WornUniform {
  id: string;
  /** Pieces put on (taken off again off duty). */
  forms: number[];
  /** Pieces the server created for it (taken back off duty). */
  given: number[];
  /** What they wore before, put back on off duty. */
  civvies: { form: number; mods: number[] }[];
  powerArmor: boolean;
}

interface GearDoc {
  /** Armoury items signed out: item id -> form and count. */
  out: Record<string, { form: number; count: number }>;
  uniform: WornUniform | null;
  /** Uniform picked at the locker, "none" for plain clothes, null for the rank default. */
  choice: string | null;
}

function mdtOf(key: string): MdtDoc | null {
  const doc = getDoc<MdtDoc>("mdt", key);
  if (!doc || typeof doc !== "object") return null;
  doc.arrests = Array.isArray(doc.arrests) ? doc.arrests : [];
  doc.charges = Array.isArray(doc.charges) ? doc.charges : [];
  doc.notes = Array.isArray(doc.notes) ? doc.notes : [];
  return doc;
}

function blankMdt(key: string, name: string): MdtDoc {
  return { key, name, faction: "civilian", rank: "", sex: "", age: 0, origin: "", lastSeen: 0, arrests: [], charges: [], notes: [] };
}

function gearOf(session: Session): GearDoc {
  const doc = getDoc<GearDoc>("police_gear", session.characterKey);
  if (doc && typeof doc === "object") {
    doc.out ??= {};
    doc.uniform ??= null;
    doc.choice ??= null;
    return doc;
  }
  return { out: {}, uniform: null, choice: null };
}

function saveGear(session: Session, gear: GearDoc): void {
  putDoc("police_gear", session.characterKey, gear);
}

function logArmoury(line: string): void {
  const doc = getDoc<{ lines: string[] }>("police_log", "armoury") ?? { lines: [] };
  const stamp = new Date().toISOString().slice(5, 16).replace("T", " ");
  doc.lines = [`${stamp} ${line}`, ...(Array.isArray(doc.lines) ? doc.lines : [])].slice(0, POLICE.armouryLogSize);
  putDoc("police_log", "armoury", doc);
  audit("law", `armoury: ${line}`);
}

// ---------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------

function staff(session: Session): boolean {
  return isStaff(session.accountId, session.player.discordId);
}

function supervisor(session: Session): boolean {
  return staff(session) || (isLawman(session) && session.record.rank >= POLICE.supervisorRank);
}

/** The station spot the player stands at, or null. */
export function stationHere(session: Session): { key: string; name: string } | null {
  for (const station of POLICE.stations) {
    const loc = resolveLocation(station.key);
    if (loc && isNearLocation(session.player, loc, POLICE.stationRadius)) return station;
  }
  return null;
}

function terminalAccess(session: Session): boolean {
  if (staff(session)) return true;
  if (!hasPolicePowers(session)) return false;
  return !POLICE.terminalAtStationOnly || stationHere(session) !== null;
}

function catalogFor(session: Session): readonly ArmouryItem[] {
  const f = session.record.faction;
  return f === "dcs" || f === "minutemen" || f === "bos" ? ARMOURY[f] : [];
}

function rankName(faction: FactionId, rank: number): string {
  const ranks = FACTIONS[faction].ranks;
  return ranks[Math.min(rank, ranks.length - 1)]?.title ?? `Rank ${rank + 1}`;
}

// ---------------------------------------------------------------------------------------------
// Records (MDT)
// ---------------------------------------------------------------------------------------------

/** Keeps the identity part of a character's file current (only written when it changed). */
function refreshIdentity(session: Session): void {
  const r = session.record;
  const doc = mdtOf(session.characterKey) ?? blankMdt(session.characterKey, r.characterName);
  const next = { name: r.characterName, faction: r.faction, rank: rankTitle(session), sex: String(r.sex ?? ""), age: Number(r.age) || 0, origin: String(r.origin ?? "") };
  const changed = (Object.keys(next) as (keyof typeof next)[]).some((k) => doc[k] !== next[k]) || Date.now() - doc.lastSeen > 6 * 3600 * 1000;
  if (!changed) return;
  Object.assign(doc, next);
  doc.lastSeen = Date.now();
  putDoc("mdt", session.characterKey, doc);
  boloCache = null;
}

function docFor(key: string, name: string): MdtDoc {
  return mdtOf(key) ?? blankMdt(key, name);
}

/** factions.ts: a charge or crime added to someone's bounty. */
export function recordCharge(key: string, name: string, by: string, amount: number, reason: string): void {
  const doc = docFor(key, name);
  doc.charges = [{ at: Date.now(), by, amount: Math.floor(amount), reason: reason.slice(0, 160) }, ...doc.charges].slice(0, POLICE.maxCharges);
  putDoc("mdt", key, doc);
}

/** factions.ts: someone was booked. */
export function recordArrest(key: string, name: string, officer: string, bounty: number, seconds: number, charges: string[]): void {
  const doc = docFor(key, name);
  doc.arrests = [{ at: Date.now(), officer, bounty: Math.floor(bounty), minutes: Math.ceil(seconds / 60), charges: charges.slice(-6).map((c) => c.slice(0, 160)) }, ...doc.arrests].slice(0, POLICE.maxArrests);
  putDoc("mdt", key, doc);
}

function displayName(key: string, lowerName: string): string {
  const online = sessionByCharacterKey(key);
  if (online) return online.record.characterName;
  const doc = mdtOf(key);
  if (doc?.name) return doc.name;
  const bounty = getBounty(key);
  if (bounty) return bounty.targetName;
  return lowerName.replace(/(^|[\s'-])(\w)/g, (_, s: string, c: string) => s + c.toUpperCase());
}

let boloCache: PoliceStateDTO["bolos"] | null = null;

function bolos(): PoliceStateDTO["bolos"] {
  if (boloCache) return boloCache;
  const out: PoliceStateDTO["bolos"] = [];
  for (const [key, raw] of Object.entries(allDocs<MdtDoc>("mdt"))) {
    if (!raw || !Array.isArray(raw.notes)) continue;
    for (const n of raw.notes) if (n.kind === "bolo") out.push({ key, name: raw.name, text: n.text, at: n.at, author: n.author });
  }
  boloCache = out.sort((a, b) => b.at - a.at).slice(0, 30);
  return boloCache;
}

function hasBolo(key: string): boolean {
  return mdtOf(key)?.notes.some((n) => n.kind === "bolo") ?? false;
}

function hit(key: string, lowerName: string): PoliceSearchHitDTO {
  const online = sessionByCharacterKey(key);
  const doc = mdtOf(key);
  return {
    key,
    name: displayName(key, lowerName),
    faction: online ? FACTIONS[online.record.faction].shortTag : doc ? FACTIONS[doc.faction]?.shortTag ?? "?" : "?",
    online: online !== null,
    serverId: online?.id ?? null,
    bounty: getBounty(key)?.amount ?? 0,
    bolo: hasBolo(key),
  };
}

function search(query: string): PoliceSearchHitDTO[] {
  const q = query.trim().toLowerCase().replace(/^#/, "");
  if (!q) return [];
  const hits = new Map<string, PoliceSearchHitDTO>();
  if (/^\d{1,4}$/.test(q)) {
    const s = getSessionById(Number(q));
    if (s?.characterLoaded) hits.set(s.characterKey, hit(s.characterKey, s.record.characterName.toLowerCase()));
  }
  // Online first, then every registered character name.
  for (const s of allSessions()) {
    if (hits.size >= POLICE.searchLimit) break;
    if (s.record.characterName.toLowerCase().includes(q)) hits.set(s.characterKey, hit(s.characterKey, s.record.characterName.toLowerCase()));
  }
  for (const [lower, key] of Object.entries(getWorld().characterNames)) {
    if (hits.size >= POLICE.searchLimit) break;
    if (!hits.has(key) && lower.includes(q)) hits.set(key, hit(key, lower));
  }
  return [...hits.values()];
}

function isKnownKey(key: string): boolean {
  if (sessionByCharacterKey(key) || mdtOf(key) || getBounty(key)) return true;
  return Object.values(getWorld().characterNames).includes(key);
}

function recordDto(viewer: Session, key: string): PoliceRecordDTO | null {
  if (!isKnownKey(key)) return null;
  const online = sessionByCharacterKey(key);
  if (online) refreshIdentity(online);
  const lower = Object.entries(getWorld().characterNames).find(([, k]) => k === key)?.[0] ?? "";
  const doc = docFor(key, displayName(key, lower));
  const bounty = getBounty(key);
  return {
    key,
    name: online?.record.characterName ?? doc.name,
    online: online !== null,
    serverId: online?.id ?? null,
    faction: FACTIONS[online?.record.faction ?? doc.faction]?.name ?? "Unknown",
    rank: online ? rankTitle(online) : doc.rank,
    sex: doc.sex,
    age: doc.age,
    origin: doc.origin,
    lastSeen: online ? Date.now() : doc.lastSeen,
    jailedForSeconds: online?.record.jailSecondsRemaining ?? 0,
    warrant: bounty && bounty.amount > 0 ? { amount: bounty.amount, reasons: bounty.reasons.slice(-10), escrow: bounty.escrow } : null,
    arrests: doc.arrests,
    charges: doc.charges,
    notes: doc.notes.map((n) => ({ id: n.id, at: n.at, author: n.author, kind: n.kind, text: n.text, mine: n.authorKey === viewer.characterKey })),
    stats: online ? { arrests: online.record.stats.arrests, timesArrested: online.record.stats.timesArrested } : { arrests: 0, timesArrested: doc.arrests.length },
  };
}

function addNote(officer: Session, key: string, kind: PoliceNoteKind, text: string): string | null {
  if (!isKnownKey(key)) return "No such file.";
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, POLICE.noteLength);
  if (clean.length < 3) return "Write something first.";
  const lower = Object.entries(getWorld().characterNames).find(([, k]) => k === key)?.[0] ?? "";
  const doc = docFor(key, displayName(key, lower));
  const note: MdtNote = {
    id: `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
    at: Date.now(),
    author: isLawman(officer) ? `${rankTitle(officer)} ${officer.record.characterName}` : `${officer.record.characterName} (staff)`,
    authorKey: officer.characterKey,
    kind,
    text: clean,
  };
  doc.notes = [note, ...doc.notes].slice(0, POLICE.maxNotes);
  putDoc("mdt", key, doc);
  boloCache = null;
  audit("law", `${officer.accountId} (${officer.record.characterName}) filed a ${kind} on ${key}: ${clean.slice(0, 120)}`);
  if (kind === "bolo") {
    for (const s of onlineLoadedSessions()) {
      if (hasPolicePowers(s)) chatTo(s.player, `BOLO: ${doc.name}: ${clean}`, 0x6fe3ffff, "Dispatch");
    }
  }
  return null;
}

function deleteNote(officer: Session, key: string, id: string): string | null {
  const doc = mdtOf(key);
  const note = doc?.notes.find((n) => n.id === id);
  if (!doc || !note) return "That note is gone.";
  if (note.authorKey !== officer.characterKey && !supervisor(officer)) return `Only the author or a ${rankName(officer.record.faction, POLICE.supervisorRank)} or above removes notes.`;
  doc.notes = doc.notes.filter((n) => n.id !== id);
  putDoc("mdt", key, doc);
  boloCache = null;
  audit("law", `${officer.accountId} (${officer.record.characterName}) removed a ${note.kind} from ${key}: ${note.text.slice(0, 120)}`);
  return null;
}

// ---------------------------------------------------------------------------------------------
// Armoury
// ---------------------------------------------------------------------------------------------

function draw(session: Session, itemId: string): string | null {
  if (!hasPolicePowers(session)) return "Clock on first (/duty).";
  const station = stationHere(session);
  if (!station) return "The armoury is at a police station.";
  const item = catalogFor(session).find((i) => i.id === itemId);
  if (!item) return "That isn't in your armoury.";
  if (session.record.rank < item.minRank) return `${item.label} is for ${rankName(session.record.faction, item.minRank)} and above.`;
  const gear = gearOf(session);
  const out = gear.out[item.id]?.count ?? 0;
  const n = Math.min(item.step, item.max - out);
  if (n <= 0) return `You already have ${item.max} ${item.label} signed out.`;
  let ok = false;
  try {
    ok = session.player.giveItem(item.form, n);
  } catch {
    ok = false;
  }
  if (!ok) return "The armoury couldn't hand that over.";
  gear.out[item.id] = { form: item.form, count: out + n };
  saveGear(session, gear);
  logArmoury(`${rankTitle(session)} ${session.record.characterName} drew ${n}x ${item.label} (${station.name})`);
  notify(session.player, `Signed out ${n}x ${item.label}.`, "success");
  return null;
}

/** Takes back what is signed out (up to `want` of one item, or everything). Returns a short summary. */
function takeBack(session: Session, gear: GearDoc, itemId: string | null, want: number | null, why: string): string {
  const parts: string[] = [];
  const missing: string[] = [];
  for (const [id, entry] of Object.entries(gear.out)) {
    if (itemId !== null && id !== itemId) continue;
    const def = catalogFor(session).find((i) => i.id === id) ?? Object.values(ARMOURY).flat().find((i) => i.id === id);
    const label = def?.label ?? `0x${entry.form.toString(16)}`;
    let held = 0;
    try {
      held = session.player.getItemCount(entry.form);
    } catch {
      held = 0;
    }
    const take = Math.min(held, entry.count, want ?? entry.count);
    let removed = 0;
    if (take > 0) {
      try {
        if (session.player.removeItem(entry.form, take)) removed = take;
      } catch {
        removed = 0;
      }
    }
    if (removed > 0) parts.push(`${removed}x ${label}`);
    if (itemId !== null && want !== null) {
      // A single return: what wasn't handed back stays signed out.
      entry.count -= removed;
      if (entry.count <= 0) delete gear.out[id];
    } else {
      // Everything: ammo and aid get used, weapons and gear going missing is logged.
      if (removed < entry.count && def && (def.kind === "weapon" || def.kind === "gear")) missing.push(`${entry.count - removed}x ${label}`);
      delete gear.out[id];
    }
  }
  saveGear(session, gear);
  const who = `${rankTitle(session)} ${session.record.characterName}`;
  if (parts.length) logArmoury(`${who} returned ${parts.join(", ")} (${why})`);
  if (missing.length) logArmoury(`${who} did not return ${missing.join(", ")} (${why})`);
  return [parts.length ? `Returned ${parts.join(", ")}.` : "", missing.length ? `Not returned: ${missing.join(", ")}.` : ""].filter(Boolean).join(" ");
}

function returnItem(session: Session, itemId: string, all: boolean): string | null {
  const gear = gearOf(session);
  const entry = gear.out[itemId];
  if (!entry) return "You don't have that signed out.";
  if (!stationHere(session)) return "Hand it back at a police station.";
  const def = catalogFor(session).find((i) => i.id === itemId);
  const summary = takeBack(session, gear, itemId, all ? entry.count : def?.step ?? 1, "handed in");
  notify(session.player, summary || "You aren't carrying it.", summary ? "success" : "warning");
  return null;
}

// ---------------------------------------------------------------------------------------------
// Uniforms
// ---------------------------------------------------------------------------------------------

const resolvedForms = new Map<string, number[]>();

function resolvePiece(piece: UniformPiece, uniformId: string): number[] {
  const haveCatalog = armorCount() > 0;
  if (piece.form !== undefined) {
    if (haveCatalog && !armorByForm(piece.form)) console.warn(`[cfrp] uniform ${uniformId}: ${piece.label} 0x${piece.form.toString(16)} is not an armor in Fallout4.esm`);
    return [piece.form];
  }
  if (piece.find && haveCatalog) {
    const { include, exclude, max } = piece.find;
    const hits = searchArmors(include, 60)
      .filter((h) => !(exclude && exclude.test(h.edid)))
      .slice(0, max ?? 1);
    if (hits.length) return hits.map((h) => h.form);
  }
  return [...(piece.fallback ?? [])];
}

function resolveUniforms(): void {
  for (const u of UNIFORMS) {
    const forms = [...new Set(u.pieces.flatMap((p) => resolvePiece(p, u.id)))];
    resolvedForms.set(u.id, forms);
  }
  if (armorCount() > 0) {
    console.log(`[cfrp] police uniforms: ${UNIFORMS.map((u) => `${u.id} ${resolvedForms.get(u.id)?.length ?? 0} pieces`).join(", ")}`);
  }
}

function uniformsFor(session: Session): readonly UniformDefinition[] {
  return UNIFORMS.filter((u) => u.faction === session.record.faction && (!u.powerArmor || POLICE.allowPowerArmor));
}

function defaultUniform(session: Session): UniformDefinition | null {
  const rank = session.record.rank;
  return uniformsFor(session).find((u) => u.defaultFor && rank >= u.defaultFor.minRank && rank <= u.defaultFor.maxRank) ?? null;
}

function chosenUniform(session: Session, gear: GearDoc): UniformDefinition | null {
  if (gear.choice === "none") return null;
  const picked = gear.choice ? uniformsFor(session).find((u) => u.id === gear.choice && session.record.rank >= u.minRank) : undefined;
  return picked ?? defaultUniform(session);
}

function wearUniform(session: Session): void {
  if (!POLICE.uniformOnDuty) return;
  const gear = gearOf(session);
  if (gear.uniform) return;
  const u = chosenUniform(session, gear);
  if (!u) return;
  const forms = resolvedForms.get(u.id) ?? [];
  const { player } = session;
  if (u.powerArmor) {
    let ok = false;
    try {
      ok = !player.isInPowerArmor && player.enterPowerArmor();
    } catch {
      ok = false;
    }
    if (!ok) {
      notify(player, "Couldn't get you into power armor here. Try the uniform locker somewhere with room.", "warning");
      return;
    }
    gear.uniform = { id: u.id, forms, given: [], civvies: [], powerArmor: true };
    saveGear(session, gear);
    // The frame needs a moment to exist before its pieces go on.
    const id = session.id;
    setTimeout(() => {
      const again = getSessionById(id);
      if (!again?.characterLoaded) return;
      try {
        if (forms.length) again.player.setOutfit(forms.map((f) => ({ form: f })), "add");
        again.player.setPowerArmorBattery(100);
      } catch (error) {
        console.error(`[cfrp] power armor dress failed: ${String(error)}`);
      }
    }, 1500);
    return;
  }
  if (!forms.length) return;
  // Save their own clothes first: while the uniform is on, saves keep this reading.
  captureEquipment(session);
  let civvies: { form: number; mods: number[] }[] = [];
  try {
    civvies = player
      .getOutfit()
      .filter((p) => p.form !== FORMS.PIPBOY)
      .map((p) => ({ form: p.form, mods: [...(p.mods ?? [])].slice(0, 8) }));
  } catch {
    civvies = [];
  }
  const given: number[] = [];
  for (const form of forms) {
    try {
      if (player.getItemCount(form) === 0 && player.giveItem(form, 1)) given.push(form);
    } catch {
      /* the game refused this piece */
    }
  }
  try {
    player.setOutfit(forms.map((f) => ({ form: f })), "add");
  } catch (error) {
    console.error(`[cfrp] uniform dress failed: ${String(error)}`);
  }
  gear.uniform = { id: u.id, forms, given, civvies, powerArmor: false };
  saveGear(session, gear);
}

/** Takes the uniform off and gives their clothes back. `reclaim`: after a login, nothing is worn yet. */
function removeUniform(session: Session, reclaim = false): void {
  const gear = gearOf(session);
  const worn = gear.uniform;
  if (!worn) return;
  const { player } = session;
  if (worn.powerArmor) {
    try {
      if (!reclaim && player.isInPowerArmor) player.exitPowerArmor();
    } catch {
      /* gone */
    }
  } else {
    if (!reclaim) {
      try {
        player.setOutfit(worn.forms.map((f) => ({ form: f })), "remove");
      } catch {
        /* fine */
      }
    }
    for (const form of worn.given) {
      try {
        if (player.getItemCount(form) > 0) player.removeItem(form, 1);
      } catch {
        /* fine */
      }
    }
    if (!reclaim) {
      const back = worn.civvies.filter((p) => {
        try {
          return player.getItemCount(p.form) > 0;
        } catch {
          return false;
        }
      });
      try {
        if (back.length) player.setOutfit(back.map((p) => ({ form: p.form, mods: p.mods })), "add");
      } catch {
        /* fine */
      }
    }
  }
  gear.uniform = null;
  saveGear(session, gear);
}

/** Uniform locker: pick a uniform (or plain clothes, or the rank default) and re-dress if on duty. */
function pickUniform(session: Session, choice: string): string | null {
  if (!isLawman(session)) return "The uniform locker is for lawmen.";
  const gear = gearOf(session);
  if (choice === "default") gear.choice = null;
  else if (choice === "none") gear.choice = "none";
  else {
    const u = uniformsFor(session).find((x) => x.id === choice);
    if (!u) return "That isn't one of your faction's uniforms.";
    if (session.record.rank < u.minRank) return `${u.label} is for ${rankName(session.record.faction, u.minRank)} and above.`;
    if (u.powerArmor && session.onDuty && !stationHere(session)) return "Suit up at a station's uniform locker.";
    gear.choice = u.id;
  }
  saveGear(session, gear);
  if (session.onDuty) {
    removeUniform(session);
    wearUniform(session);
  }
  const now = chosenUniform(session, gear);
  notify(session.player, now ? `Uniform: ${now.label}.` : "Plain clothes on duty.", "success");
  return null;
}

// ---------------------------------------------------------------------------------------------
// Duty hook (called by factions.ts setDuty)
// ---------------------------------------------------------------------------------------------

const leaving = new Set<number>();

// Registered when this module loads, which is before factions.ts registers its own disconnect hook
// (it imports us), so `leaving` is set by the time its setDuty(false) reaches dutyChanged.
addDisconnectHook((session) => {
  leaving.add(session.id);
  views.delete(session.id);
  setTimeout(() => leaving.delete(session.id), 10000);
});

export function dutyChanged(session: Session, onDuty: boolean): void {
  if (!session.characterLoaded) return;
  // A player leaving can't be undressed reliably: the next login puts it right (reclaim()).
  if (leaving.has(session.id)) return;
  try {
    if (onDuty) wearUniform(session);
    else {
      removeUniform(session);
      if (POLICE.returnOnOffDuty) {
        const gear = gearOf(session);
        if (Object.keys(gear.out).length) {
          const summary = takeBack(session, gear, null, null, "off duty");
          if (summary) notify(session.player, `Armoury: ${summary}`, "info");
        }
      }
    }
  } catch (error) {
    console.error(`[cfrp] police duty hook failed: ${String(error)}`);
  }
  pushPolice(session);
}

/** After a login: anything still signed out, or a uniform still on the books, comes back. */
function reclaim(session: Session): void {
  const gear = gearOf(session);
  if (gear.uniform) removeUniform(session, true);
  if (POLICE.returnOnOffDuty && Object.keys(gear.out).length) {
    const summary = takeBack(session, gearOf(session), null, null, "after logging off on duty");
    if (summary) notify(session.player, `Armoury: ${summary}`, "info");
  }
}

// ---------------------------------------------------------------------------------------------
// State for the POLICE tab
// ---------------------------------------------------------------------------------------------

interface View {
  search: { query: string; hits: PoliceSearchHitDTO[] } | null;
  recordKey: string | null;
}

const views = new Map<number, View>();

function viewOf(session: Session): View {
  let v = views.get(session.id);
  if (!v) views.set(session.id, (v = { search: null, recordKey: null }));
  return v;
}

function state(session: Session, focus: PoliceStateDTO["focus"]): PoliceStateDTO {
  const gear = gearOf(session);
  const terminal = terminalAccess(session);
  const view = viewOf(session);
  const station = stationHere(session);
  const faction = session.record.faction;
  const online = new Map(allSessions().map((s) => [s.characterKey, s]));
  return {
    focus,
    terminal,
    isLawman: isLawman(session),
    onDuty: session.onDuty,
    supervisor: supervisor(session),
    station: station?.name ?? null,
    factionName: FACTIONS[faction].name,
    rankTitle: rankTitle(session),
    armoury: catalogFor(session).map((i) => ({
      id: i.id,
      label: i.label,
      kind: i.kind,
      minRankTitle: rankName(faction, i.minRank),
      allowed: session.record.rank >= i.minRank,
      out: gear.out[i.id]?.count ?? 0,
      max: i.max,
      step: i.step,
    })),
    uniforms: uniformsFor(session).map((u) => ({ id: u.id, label: u.label, allowed: session.record.rank >= u.minRank, minRankTitle: rankName(faction, u.minRank), powerArmor: u.powerArmor === true })),
    uniformChoice: gear.choice,
    uniformDefault: defaultUniform(session)?.id ?? null,
    uniformOn: gear.uniform?.id ?? null,
    wanted: terminal
      ? allBounties()
          .slice(0, 15)
          .map((b) => ({ key: b.targetKey, name: b.targetName, faction: online.get(b.targetKey) ? FACTIONS[online.get(b.targetKey)!.record.faction].shortTag : "", online: online.has(b.targetKey), serverId: online.get(b.targetKey)?.id ?? null, bounty: b.amount, bolo: hasBolo(b.targetKey) }))
      : [],
    custody: terminal
      ? allSessions()
          .filter((s) => s.record.jailSecondsRemaining > 0)
          .map((s) => ({ name: s.record.characterName, serverId: s.id, secondsLeft: s.record.jailSecondsRemaining }))
      : [],
    bolos: terminal ? bolos() : [],
    armouryLog: terminal && supervisor(session) ? (getDoc<{ lines: string[] }>("police_log", "armoury")?.lines ?? []).slice(0, 40) : [],
    search: terminal ? view.search : null,
    record: terminal && view.recordKey ? recordDto(session, view.recordKey) : null,
  };
}

export function sendPolice(session: Session, focus: PoliceStateDTO["focus"] = null): void {
  send(session.player, "cfrp:police", state(session, focus));
}

function pushPolice(session: Session): void {
  if (session.uiReady) sendPolice(session);
}

function openTab(session: Session, focus: PoliceStateDTO["focus"]): void {
  sendPolice(session, focus);
  send(session.player, "cfrp:ui:open", { tab: "police" });
}

// ---------------------------------------------------------------------------------------------
// Client actions and commands
// ---------------------------------------------------------------------------------------------

function act(session: Session, req: PoliceActionRequest): string | null {
  const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
  switch (req.action) {
    case "search": {
      if (!terminalAccess(session)) return "The terminal is for lawmen on duty.";
      const query = str(req.query, 40).trim();
      viewOf(session).search = { query, hits: search(query) };
      return null;
    }
    case "open": {
      if (!terminalAccess(session)) return "The terminal is for lawmen on duty.";
      const key = str(req.key, 120);
      if (!isKnownKey(key)) return "No such file.";
      viewOf(session).recordKey = key;
      audit("law", `${session.accountId} (${session.record.characterName}) opened the file of ${key}`);
      return null;
    }
    case "close":
      viewOf(session).recordKey = null;
      return null;
    case "note": {
      if (!terminalAccess(session)) return "The terminal is for lawmen on duty.";
      const kind = req.kind === "report" || req.kind === "bolo" ? req.kind : "note";
      return addNote(session, str(req.key, 120), kind, str(req.text, POLICE.noteLength + 50));
    }
    case "delnote":
      if (!terminalAccess(session)) return "The terminal is for lawmen on duty.";
      return deleteNote(session, str(req.key, 120), str(req.id, 40));
    case "draw":
      return draw(session, str(req.item, 40));
    case "return":
      return returnItem(session, str(req.item, 40), req.count === -1);
    case "returnall": {
      if (!stationHere(session)) return "Hand it back at a police station.";
      const summary = takeBack(session, gearOf(session), null, null, "handed in");
      notify(session.player, summary || "Nothing signed out.", "info");
      return null;
    }
    case "uniform":
      return pickUniform(session, str(req.id, 40));
    default:
      return null;
  }
}

export function init(router: CommandRouter): void {
  resolveUniforms();
  onPropCatalogReady(resolveUniforms);

  // While a (non power armor) uniform is on, saves keep the civilian clothes as the outfit to restore.
  addEquipmentCaptureGuard((session) => {
    const worn = getDoc<GearDoc>("police_gear", session.characterKey)?.uniform;
    return !worn || worn.powerArmor;
  });

  addCharacterLoadedHook((session) => {
    refreshIdentity(session);
    const gear = gearOf(session);
    if (gear.uniform || Object.keys(gear.out).length) {
      // Their inventory arrives a little after they appear.
      const id = session.id;
      const key = session.characterKey;
      setTimeout(() => {
        const again = getSessionById(id);
        if (again?.characterLoaded && again.characterKey === key && !again.onDuty) reclaim(again);
      }, 6000);
    }
  });

  // An officer who climbs out of the suit themselves is out of that uniform.
  Events.on("playerPowerArmor", (player: Player, entered: boolean) => {
    if (entered) return;
    const session = getSession(player);
    if (!session?.characterLoaded) return;
    const gear = gearOf(session);
    if (gear.uniform?.powerArmor) {
      gear.uniform = null;
      saveGear(session, gear);
    }
  });

  handleClient("cfrp:police:action", 250, (session, payload) => {
    const data = asObject(payload);
    if (!data || typeof data["action"] !== "string") return;
    if (session.downed || session.cuffedBy !== null || session.record.jailSecondsRemaining > 0) {
      notify(session.player, "Not right now.", "warning");
      return;
    }
    const error = act(session, data as unknown as PoliceActionRequest);
    if (error) notify(session.player, error, "warning");
    sendPolice(session);
  });

  router.register({
    name: "mdt",
    aliases: ["pt", "records", "lookup"],
    usage: "/mdt [name]",
    description: "Lawmen on duty: the police terminal (look up a record).",
    category: "Law",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      if (!terminalAccess(session)) return notify(player, POLICE.terminalAtStationOnly ? "The terminal is at a police station, for lawmen on duty." : "The terminal is for lawmen on duty.", "warning");
      const query = args.join(" ").trim();
      if (query) viewOf(session).search = { query, hits: search(query) };
      openTab(session, "records");
    },
  });

  router.register({
    name: "armoury",
    aliases: ["armory"],
    usage: "/armoury",
    description: "Lawmen: sign weapons and gear out at a police station.",
    category: "Law",
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      if (!isLawman(session)) return notify(player, "The armoury is for lawmen.", "warning");
      if (!stationHere(session)) notify(player, "Stand at a police station to draw or hand in gear.", "info");
      openTab(session, "armoury");
    },
  });

  router.register({
    name: "uniform",
    aliases: ["uniforms"],
    usage: "/uniform [id|default|none]",
    description: "Lawmen: the uniform locker (what you wear on duty).",
    category: "Law",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      if (!isLawman(session)) return notify(player, "The uniform locker is for lawmen.", "warning");
      const pick = (args[0] ?? "").toLowerCase();
      if (pick) {
        const error = pickUniform(session, pick);
        if (error) notify(player, error, "warning");
      }
      openTab(session, "uniform");
    },
  });

  router.register({
    name: "uniformcheck",
    usage: "/uniformcheck",
    description: "Admin: which armor pieces each police uniform uses in this game's data.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player }) => {
      resolveUniforms();
      chatTo(player, armorCount() > 0 ? `Armor catalogue: ${armorCount()} records.` : "Armor catalogue not read (game_data_path?): known IDs and fallbacks are used.");
      for (const u of UNIFORMS) {
        const forms = resolvedForms.get(u.id) ?? [];
        const names = forms.map((f) => armorByForm(f)?.edid ?? `0x${f.toString(16)}`);
        chatTo(player, `${u.id}: ${names.join(", ") || "(none)"}`);
      }
    },
  });

  router.register({
    name: "armorsearch",
    usage: "/armorsearch <words>",
    description: "Admin: find armor and clothing editor IDs in Fallout4.esm.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const q = args.join(" ").trim();
      if (!q) return chatTo(player, "Usage: /armorsearch <words>");
      if (armorCount() === 0) return chatTo(player, "The armor catalogue isn't read (check game_data_path).");
      const hits = searchArmors(q, 15);
      if (!hits.length) return chatTo(player, "No armor matches.");
      for (const h of hits) chatTo(player, `0x${h.form.toString(16).padStart(8, "0")} ${h.edid}`);
    },
  });
}

/** Floating labels over each station spot (moved by /setloc after a restart). */
export function start(): void {
  for (const station of POLICE.stations) {
    const loc = resolveLocation(station.key);
    if (!loc) continue;
    try {
      TextLabel.create({ text: `${station.name}\n/mdt  /armoury  /uniform`, position: new Vector3(loc.position.x, loc.position.y, loc.position.z), height: 40, color: WORLD_COLORS.careerLabel, range: 700, space: loc.space });
    } catch (error) {
      console.error(`[cfrp] police label at ${station.key} not placed: ${String(error)}`);
    }
  }
}

/** For the third eye. */
export function lawmanOrStaff(session: Session): boolean {
  return isLawman(session) || staff(session);
}
