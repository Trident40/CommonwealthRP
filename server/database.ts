/**
 * The game's data model and its persistence.
 *
 * Everything the game reads lives in memory: the accounts of players who are online, and the whole
 * world state (bounties, name registry, bans, owner bindings, heist cooldowns, location
 * calibration). Game code changes those objects directly and marks them dirty; this module writes
 * them to the storage backend (storage.ts: MySQL in production, JSON files in development) in the
 * background, so no gameplay path ever waits on the database:
 *
 *   accounts     saved on disconnect, on character switches and creation, and every
 *                ACCOUNT_FLUSH_MS while dirty; each account's writes run one after another
 *   world        changed rows are collected and written every WORLD_FLUSH_MS, or at once
 *                when a caller asks with saveWorld()
 *   audit        queued and inserted in batches
 *
 * A failed write keeps the data dirty and is retried on the next flush. Only connecting reads from
 * the backend (loadAccount), once per session.
 *
 * Every character is keyed by the verified `player.accountId` (32 hex characters the player's
 * client proves on connect; the nickname is only a label).
 */
import { CHARACTERS, COMMONWEALTH, LOCATIONS, NEEDS, OWNER_DISCORD_IDS, SPECIAL_STATS } from "../shared/config.js";
import { CAREER_IDS, MAX_CAREER_LEVEL, careerPointsFor } from "../shared/careers.js";
import type {
  BountyRecord,
  CareerId,
  CharacterSex,
  CharacterStats,
  FactionId,
  SpaceRef,
  SpecialSheet,
  SpecialStat,
  UiTheme,
  WorldLocation,
} from "../shared/types.js";
import { GANGS, GANG_COLORS, type GangRecord } from "../shared/gangs.js";
import { createStore, emptyChanges, hasChanges, type CareerLeader, type Store, type WorldChanges } from "./storage.js";

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

export const ACCOUNT_VERSION = 2;
export const WORLD_VERSION = 2;

export interface SavedPosition {
  position: { x: number; y: number; z: number };
  heading: number;
  space: { worldSpace: number; interiorCell: number } | null;
}

export interface BanRecord {
  reason: string;
  by: string;
  at: number;
}

/** One character. Everything RP-related lives here; the account only groups them. */
export interface CharacterRecord {
  /** "c1", "c2", ...: unique within the account, never reused. */
  id: string;
  createdAt: number;
  lastPlayedAt: number;
  characterName: string;
  lastNameChangeAt: number;
  age: number;
  sex: CharacterSex;
  /** CHARACTERS.origins id. */
  origin: string;
  backstory: string;
  /** SPECIAL as allocated at creation (the live values travel in `character`). Null for migrated characters. */
  special: SpecialSheet | null;
  /** Opaque look string from player.getAppearance(); tied to the server version. */
  appearance: string | null;
  faction: FactionId;
  rank: number;
  /** The game's own character document (level, perks, SPECIAL, inventory, caps). */
  character: CharacterDocument | null;
  lastPosition: SavedPosition | null;
  /** Where the character enters the world: the Diamond City hub, or where they last logged off. */
  spawnPreference: "hub" | "last";
  theme: UiTheme;
  stats: CharacterStats;
  /** Jail time still to serve; only counts down while the prisoner is online. */
  jailSecondsRemaining: number;
  /** Left the server while bleeding out: wakes at a clinic and pays the penalty. */
  pendingClinic: boolean;
  /** Per-route caravan cooldowns, epoch ms when the route reopens for this courier. */
  caravanCooldowns: Record<string, number>;
  /** Per-job cooldowns from the job boards (server/jobs.ts), epoch ms when the job reopens. */
  jobCooldowns: Record<string, number>;
  /** Epoch ms of recent job completions (last hour or so): the hourly anti-farm cap. */
  jobLog: number[];
  /** Has been shown the first-spawn guide. */
  guideSeen: boolean;
  /** What they wore and held when last seen, put back on when they come back (players.ts). */
  equipment: { outfit: { form: number; mods: number[] }[]; weapon: number | null };
  /** Survival needs, 0 to 100 (server/needs.ts), and when they last rested and slept (epoch ms). */
  needs: { hunger: number; thirst: number; energy: number; restedAt: number; sleptAt: number };
  /** Rad sickness and diseases: id, when caught, active minutes left (0: until cured). */
  ailments: { id: string; at: number; minutesLeft: number }[];
  /** Epoch ms this character last left (or was kicked from) a gang: rejoin cooldown. */
  gangLeftAt: number;
  /** Wasteland level (shared/levels.ts): XP, and active minutes not yet paid out. */
  wasteland: { xp: number; activeMinutes: number };
  /** Master Careers. */
  career: CareerRecord;
  /** Career materials with no game record (firewood, charcoal, ore...): id -> count. */
  materials: Record<string, number>;
  /** CHARACTERS.outfits id picked at creation; handed out and equipped on the first spawn. */
  starterOutfit: string | null;
}

/** Progress in one career path. Kept when staff switch a character's career, so switching back restores it. */
export interface CareerPathProgress {
  /** Quests completed, 0..100. Quest `level + 1` is the current one. */
  level: number;
  /** Lifetime career XP (leaderboards). */
  xp: number;
  /** Progress per objective of the current quest. */
  quest: number[];
  master: boolean;
  masterAt: number;
}

export interface CareerRecord {
  /** The locked-in career; null until the player picks one (or staff reset it). */
  active: CareerId | null;
  chosenAt: number;
  paths: Partial<Record<CareerId, CareerPathProgress>>;
  /** Careers whose starter kit this character already received. */
  kitsGiven: CareerId[];
  /** Actor value bonuses currently added by career perks ("CarryWeight" -> 20), so they can be taken back exactly. */
  perkDeltas: Record<string, number>;
  /** Show the current quest's places on the compass and map. */
  tracking: boolean;
  /** Career points: staff grants, and what was spent (S.P.E.C.I.A.L. raises, game perk points). */
  points: CareerPoints;
  /** Themed perk ranks this gamemode added (form IDs), so only those are ever taken back. */
  grantedPerks: number[];
}

export interface CareerPoints {
  bonus: number;
  /** Points career levels had earned before the Wasteland level took over (kept, never taken). */
  legacy: number;
  special: Partial<Record<SpecialStat, number>>;
  perks: number;
}

export interface ArchivedCharacter extends CharacterRecord {
  deletedAt: number;
}

export interface AccountRecord {
  version: number;
  accountId: string;
  createdAt: number;
  lastSeenAt: number;
  lastNickname: string;
  /** Server login name (auth.ts): unique, case-insensitive. Null until registered. */
  username: string | null;
  /** scrypt hash of the 4-digit PIN, `scrypt$<salt hex>$<hash hex>`. Null until set (or after a staff reset). */
  pinHash: string | null;
  /** Wrong PINs in a row; resets on a good login. */
  pinFailures: number;
  /** Epoch ms until which logins are refused after too many wrong PINs. */
  lockedUntil: number;
  lastLoginAt: number;
  /** Next number for a character id; ids are never reused, so bounties cannot jump characters. */
  nextCharacterNumber: number;
  lastCharacterId: string | null;
  /** The character in the world right now (survives a resource reload); null on the character screen or offline. */
  onlineCharacterId: string | null;
  characters: CharacterRecord[];
  /** Deleted characters, newest last, kept for staff to restore by hand. */
  archived: ArchivedCharacter[];
}

export interface WorldData {
  version: number;
  /** Location calibration: overrides for LOCATIONS keys. */
  locations: Record<string, WorldLocation>;
  /** Open bounties keyed by character key (`<accountId>:<characterId>`). */
  bounties: Record<string, BountyRecord>;
  /** Lower-cased character name -> character key. Names are unique across the server. */
  characterNames: Record<string, string>;
  /** Heist cooldowns, epoch ms when each safe may be hit again. */
  heistCooldowns: Record<string, number>;
  /** Vendor stock: "<vendorId>:<itemKey>" -> quantity on the shelf. */
  vendorStock: Record<string, number>;
  /** Verified accounts bound to each owner Discord ID (see OWNER_DISCORD_IDS). */
  ownerBindings: Record<string, string[]>;
  bans: Record<string, BanRecord>;
  /** Player gangs by id (shared/gangs.ts). */
  gangs: Record<string, GangRecord>;
  /** Generic documents by kind, then id (see putDoc). */
  docs: Record<string, Record<string, unknown>>;
}

// ---------------------------------------------------------------------------------------------
// Paths and file helpers
// ---------------------------------------------------------------------------------------------

const ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/i;
const CHARACTER_KEY_PATTERN = /^[0-9a-f]{32}:c\d{1,4}$/i;

export function isValidAccountId(accountId: string): boolean {
  return ACCOUNT_ID_PATTERN.test(accountId);
}

export function characterKey(accountId: string, characterId: string): string {
  return `${accountId.toLowerCase()}:${characterId}`;
}

export function isValidCharacterKey(key: string): boolean {
  return CHARACTER_KEY_PATTERN.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

const FACTION_IDS: readonly FactionId[] = ["civilian", "dcs", "minutemen", "bos", "outlaws"];

function factionId(value: unknown): FactionId {
  return FACTION_IDS.find((id) => id === value) ?? "civilian";
}

// ---------------------------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------------------------

export function audit(category: string, message: string): void {
  store.audit(new Date(), category, message);
}

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

/** Accounts of players online (or on the character screen), by lower-case account id. */
const accounts = new Map<string, AccountRecord>();
/** Accounts whose player left, kept until their last save has landed. */
const releasing = new Map<string, AccountRecord>();
const loading = new Map<string, Promise<AccountRecord>>();
const dirtyAccounts = new Set<string>();
const saveChains = new Map<string, Promise<boolean>>();

function emptyStats(): CharacterStats {
  return { arrests: 0, timesArrested: 0, heists: 0, caravans: 0, jobs: 0, chemsCooked: 0, revives: 0 };
}

function newAccount(accountId: string, nickname: string): AccountRecord {
  const now = Date.now();
  return {
    version: ACCOUNT_VERSION,
    accountId,
    createdAt: now,
    lastSeenAt: now,
    lastNickname: nickname,
    username: null,
    pinHash: null,
    pinFailures: 0,
    lockedUntil: 0,
    lastLoginAt: 0,
    nextCharacterNumber: 1,
    lastCharacterId: null,
    onlineCharacterId: null,
    characters: [],
    archived: [],
  };
}

export interface NewCharacterInput {
  name: string;
  age: number;
  sex: CharacterSex;
  origin: string;
  faction: FactionId;
  backstory: string;
  special: SpecialSheet;
  outfit: string | null;
}

/** A blank character record (the game document is built separately, see players.ts). */
export function newCharacterRecord(id: string, input: NewCharacterInput): CharacterRecord {
  const now = Date.now();
  return {
    id,
    createdAt: now,
    lastPlayedAt: 0,
    characterName: input.name,
    lastNameChangeAt: now,
    age: input.age,
    sex: input.sex,
    origin: input.origin,
    backstory: input.backstory,
    special: { ...input.special },
    appearance: null,
    faction: input.faction,
    rank: 0,
    character: null,
    lastPosition: null,
    spawnPreference: "hub",
    theme: "green",
    stats: emptyStats(),
    jailSecondsRemaining: 0,
    pendingClinic: false,
    caravanCooldowns: {},
    jobCooldowns: {},
    jobLog: [],
    guideSeen: false,
    equipment: { outfit: [], weapon: null },
    needs: { hunger: NEEDS.start, thirst: NEEDS.start, energy: NEEDS.start, restedAt: 0, sleptAt: 0 },
    ailments: [],
    gangLeftAt: 0,
    wasteland: { xp: 0, activeMinutes: 0 },
    career: emptyCareer(),
    materials: {},
    starterOutfit: input.outfit,
  };
}

export function emptyCareer(): CareerRecord {
  return { active: null, chosenAt: 0, paths: {}, kitsGiven: [], perkDeltas: {}, tracking: true, points: { bonus: 0, legacy: 0, special: {}, perks: 0 }, grantedPerks: [] };
}

export function emptyCareerPath(): CareerPathProgress {
  return { level: 0, xp: 0, quest: [], master: false, masterAt: 0 };
}

function careerId(value: unknown): CareerId | null {
  return typeof value === "string" && (CAREER_IDS as readonly string[]).includes(value) ? (value as CareerId) : null;
}

function normalizeCareer(value: unknown): CareerRecord {
  const career = emptyCareer();
  if (!isRecord(value)) return career;
  career.active = careerId(value["active"]);
  career.chosenAt = num(value["chosenAt"], 0);
  if (isRecord(value["paths"])) {
    for (const [key, raw] of Object.entries(value["paths"])) {
      const id = careerId(key);
      if (!id || !isRecord(raw)) continue;
      career.paths[id] = {
        level: Math.min(MAX_CAREER_LEVEL, Math.max(0, Math.floor(num(raw["level"], 0)))),
        xp: Math.max(0, Math.floor(num(raw["xp"], 0))),
        quest: Array.isArray(raw["quest"]) ? raw["quest"].slice(0, 8).map((n) => Math.max(0, Math.floor(num(n, 0)))) : [],
        master: raw["master"] === true,
        masterAt: num(raw["masterAt"], 0),
      };
    }
  }
  if (Array.isArray(value["kitsGiven"])) career.kitsGiven = value["kitsGiven"].map(careerId).filter((id): id is CareerId => id !== null);
  career.perkDeltas = normalizeCooldowns(value["perkDeltas"]);
  career.tracking = value["tracking"] !== false;
  if (isRecord(value["points"])) {
    const pts = value["points"];
    career.points.bonus = Math.floor(num(pts["bonus"], 0));
    career.points.legacy = Math.max(0, Math.floor(num(pts["legacy"], 0)));
    career.points.perks = Math.max(0, Math.floor(num(pts["perks"], 0)));
    if (isRecord(pts["special"])) {
      for (const stat of SPECIAL_STATS) {
        const n = Math.max(0, Math.floor(num(pts["special"][stat], 0)));
        if (n > 0) career.points.special[stat] = n;
      }
    }
  }
  if (Array.isArray(value["grantedPerks"])) {
    career.grantedPerks = value["grantedPerks"].filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0).slice(0, 64);
  }
  if (career.active && !career.paths[career.active]) career.paths[career.active] = emptyCareerPath();
  return career;
}

function normalizeMaterials(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(value)) return out;
  for (const [key, count] of Object.entries(value)) {
    if (/^[a-z0-9_]{1,32}$/.test(key) && typeof count === "number" && Number.isFinite(count) && count > 0) out[key] = Math.floor(count);
  }
  return out;
}

/** Placeholder a session holds while its player is still on the character screen. Never saved. */
export function lobbyPlaceholder(nickname: string): CharacterRecord {
  const record = newCharacterRecord("c0", {
    name: sanitizeCharacterName(nickname) ?? "Wastelander",
    age: 30,
    sex: "male",
    origin: "native",
    faction: "civilian",
    backstory: "",
    special: defaultSpecial(),
    outfit: null,
  });
  record.special = null;
  return record;
}

export function defaultSpecial(): SpecialSheet {
  return { Strength: 4, Perception: 4, Endurance: 4, Charisma: 4, Intelligence: 4, Agility: 4, Luck: 4 };
}

function normalizeStats(value: unknown): CharacterStats {
  const stats = emptyStats();
  if (!isRecord(value)) return stats;
  return {
    arrests: num(value["arrests"], stats.arrests),
    timesArrested: num(value["timesArrested"], stats.timesArrested),
    heists: num(value["heists"], stats.heists),
    caravans: num(value["caravans"], stats.caravans),
    jobs: num(value["jobs"], stats.jobs),
    chemsCooked: num(value["chemsCooked"], stats.chemsCooked),
    revives: num(value["revives"], stats.revives),
  };
}

function normalizePosition(value: unknown): SavedPosition | null {
  if (!isRecord(value) || !isRecord(value["position"])) return null;
  const p = value["position"];
  const x = num(p["x"], Number.NaN);
  const y = num(p["y"], Number.NaN);
  const z = num(p["z"], Number.NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  let space: SavedPosition["space"] = null;
  const s = value["space"];
  if (isRecord(s)) space = { worldSpace: num(s["worldSpace"], 0), interiorCell: num(s["interiorCell"], 0) };
  return { position: { x, y, z }, heading: num(value["heading"], 0), space };
}

function normalizeCooldowns(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(value)) return out;
  for (const [key, at] of Object.entries(value)) if (typeof at === "number" && Number.isFinite(at)) out[key] = at;
  return out;
}

function normalizeSpecial(value: unknown): SpecialSheet | null {
  if (!isRecord(value)) return null;
  const sheet = defaultSpecial();
  for (const stat of SPECIAL_STATS) {
    const n = value[stat];
    if (typeof n !== "number" || !Number.isFinite(n)) return null;
    sheet[stat] = Math.min(11, Math.max(1, Math.round(n)));
  }
  return sheet;
}

const ORIGIN_IDS: readonly string[] = CHARACTERS.origins.map((o) => o.id);

/** One character of any stored shape (v2 character, or the whole v1 single-character account). */
function normalizeEquipment(raw: unknown): CharacterRecord["equipment"] {
  const r = isRecord(raw) ? raw : {};
  const formOf = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
  const outfit = Array.isArray(r["outfit"])
    ? r["outfit"]
        .filter(isRecord)
        .map((p) => ({ form: formOf(p["form"]), mods: Array.isArray(p["mods"]) ? p["mods"].map(formOf).filter((m): m is number => m !== null).slice(0, 8) : [] }))
        .filter((p): p is { form: number; mods: number[] } => p.form !== null)
        .slice(0, 32)
    : [];
  return { outfit, weapon: formOf(r["weapon"]) };
}

function normalizeNeeds(raw: unknown): CharacterRecord["needs"] {
  const r = isRecord(raw) ? raw : {};
  const v = (k: string): number => Math.min(100, Math.max(0, num(r[k], NEEDS.start)));
  return { hunger: v("hunger"), thirst: v("thirst"), energy: v("energy"), restedAt: num(r["restedAt"], 0), sleptAt: num(r["sleptAt"], 0) };
}

function normalizeCharacter(raw: Record<string, unknown>, id: string, fallbackName: string): CharacterRecord {
  const character = isRecord(raw["character"]) ? (raw["character"] as unknown as CharacterDocument) : null;
  const origin = str(raw["origin"], "native");
  const record: CharacterRecord = {
    id,
    createdAt: num(raw["createdAt"], Date.now()),
    lastPlayedAt: num(raw["lastPlayedAt"], num(raw["lastSeenAt"], 0)),
    characterName: sanitizeCharacterName(str(raw["characterName"], "")) ?? sanitizeCharacterName(fallbackName) ?? "Wastelander",
    lastNameChangeAt: num(raw["lastNameChangeAt"], 0),
    age: Math.min(CHARACTERS.ageMax, Math.max(CHARACTERS.ageMin, Math.floor(num(raw["age"], 30)))),
    sex: raw["sex"] === "female" ? "female" : "male",
    origin: ORIGIN_IDS.includes(origin) ? origin : "native",
    backstory: str(raw["backstory"], "").slice(0, CHARACTERS.backstoryMax),
    special: normalizeSpecial(raw["special"]),
    appearance: typeof raw["appearance"] === "string" && raw["appearance"].length > 0 ? raw["appearance"] : null,
    faction: factionId(raw["faction"]),
    rank: Math.max(0, Math.floor(num(raw["rank"], 0))),
    character,
    lastPosition: normalizePosition(raw["lastPosition"]),
    spawnPreference: raw["spawnPreference"] === "last" ? "last" : "hub",
    theme: raw["theme"] === "green" ? "green" : "amber",
    stats: normalizeStats(raw["stats"]),
    jailSecondsRemaining: Math.max(0, num(raw["jailSecondsRemaining"], 0)),
    pendingClinic: raw["pendingClinic"] === true,
    caravanCooldowns: normalizeCooldowns(raw["caravanCooldowns"]),
    jobCooldowns: normalizeCooldowns(raw["jobCooldowns"]),
    jobLog: Array.isArray(raw["jobLog"]) ? (raw["jobLog"] as unknown[]).filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > Date.now() - 2 * 3600 * 1000).slice(-50) : [],
    guideSeen: raw["guideSeen"] === true,
    equipment: normalizeEquipment(raw["equipment"]),
    needs: normalizeNeeds(raw["needs"]),
    ailments: Array.isArray(raw["ailments"])
      ? (raw["ailments"] as unknown[])
          .filter(isRecord)
          .map((a) => ({ id: str(a["id"], ""), at: num(a["at"], 0), minutesLeft: Math.max(0, num(a["minutesLeft"], 0)) }))
          .filter((a) => a.id.length > 0)
          .slice(0, 8)
      : [],
    gangLeftAt: num(raw["gangLeftAt"], 0),
    wasteland: isRecord(raw["wasteland"])
      ? { xp: Math.max(0, Math.floor(num(raw["wasteland"]["xp"], 0))), activeMinutes: Math.max(0, Math.floor(num(raw["wasteland"]["activeMinutes"], 0))) }
      : { xp: 0, activeMinutes: 0 },
    career: normalizeCareer(raw["career"]),
    materials: normalizeMaterials(raw["materials"]),
    starterOutfit: typeof raw["starterOutfit"] === "string" ? raw["starterOutfit"] : null,
  };
  if (!isRecord(raw["wasteland"])) {
    // Before the Wasteland level, career levels earned the S.P.E.C.I.A.L./perk points: keep them.
    record.career.points.legacy = CAREER_IDS.reduce((n, id) => n + careerPointsFor(record.career.paths[id]?.level ?? 0), 0);
  }
  return record;
}

const CHARACTER_ID_PATTERN = /^c\d{1,4}$/;

/**
 * Brings an account file of any earlier shape up to the current one. A v1 file (one character
 * spread over the account itself) becomes an account holding that character as "c1", so nobody
 * loses a character to the upgrade. Never invents a character.
 */
export function normalizeAccount(raw: unknown, accountId: string, nickname: string): AccountRecord {
  const base = newAccount(accountId, nickname);
  if (!isRecord(raw)) return base;
  const account: AccountRecord = {
    ...base,
    createdAt: num(raw["createdAt"], base.createdAt),
    lastSeenAt: num(raw["lastSeenAt"], base.lastSeenAt),
    lastNickname: str(raw["lastNickname"], nickname),
    username: typeof raw["username"] === "string" && raw["username"].length > 0 ? raw["username"] : null,
    pinHash: typeof raw["pinHash"] === "string" && raw["pinHash"].startsWith("scrypt$") ? raw["pinHash"] : null,
    pinFailures: Math.max(0, Math.floor(num(raw["pinFailures"], 0))),
    lockedUntil: num(raw["lockedUntil"], 0),
    lastLoginAt: num(raw["lastLoginAt"], 0),
  };

  if (!Array.isArray(raw["characters"])) {
    // v1: the account *was* the character. Only migrate one that actually played.
    if (typeof raw["characterName"] === "string") {
      account.characters = [normalizeCharacter(raw, "c1", nickname)];
      account.nextCharacterNumber = 2;
      account.lastCharacterId = "c1";
      account.onlineCharacterId = "c1";
    }
    return account;
  }

  const seen = new Set<string>();
  for (const entry of raw["characters"]) {
    if (!isRecord(entry)) continue;
    const id = str(entry["id"], "");
    if (!CHARACTER_ID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    account.characters.push(normalizeCharacter(entry, id, nickname));
  }
  if (Array.isArray(raw["archived"])) {
    for (const entry of raw["archived"]) {
      if (!isRecord(entry)) continue;
      const id = str(entry["id"], "");
      if (!CHARACTER_ID_PATTERN.test(id)) continue;
      account.archived.push({ ...normalizeCharacter(entry, id, nickname), deletedAt: num(entry["deletedAt"], 0) });
    }
  }
  const highest = [...account.characters, ...account.archived].reduce((max, c) => Math.max(max, Number(c.id.slice(1))), 0);
  account.nextCharacterNumber = Math.max(highest + 1, Math.floor(num(raw["nextCharacterNumber"], 1)));
  const last = str(raw["lastCharacterId"], "");
  account.lastCharacterId = account.characters.some((c) => c.id === last) ? last : null;
  const online = str(raw["onlineCharacterId"], "");
  account.onlineCharacterId = account.characters.some((c) => c.id === online) ? online : null;
  return account;
}

export function findCharacter(account: AccountRecord, characterId: string): CharacterRecord | null {
  return account.characters.find((c) => c.id === characterId) ?? null;
}

/** Adds a character to a loaded account and claims its name. Returns null if the name is taken. */
export function addCharacter(account: AccountRecord, input: NewCharacterInput): CharacterRecord | null {
  const id = `c${account.nextCharacterNumber}`;
  if (!claimCharacterName(input.name, characterKey(account.accountId, id))) return null;
  account.nextCharacterNumber += 1;
  const record = newCharacterRecord(id, input);
  account.characters.push(record);
  markAccountDirty(account.accountId);
  void saveAccount(account.accountId);
  return record;
}

/** Moves a character to the archive, frees its name and drops its bounty. */
export function archiveCharacter(account: AccountRecord, characterId: string): CharacterRecord | null {
  const index = account.characters.findIndex((c) => c.id === characterId);
  if (index < 0) return null;
  const [record] = account.characters.splice(index, 1);
  if (!record) return null;
  account.archived = [...account.archived, { ...record, deletedAt: Date.now() }].slice(-CHARACTERS.archiveLimit);
  if (account.lastCharacterId === characterId) account.lastCharacterId = null;
  const key = characterKey(account.accountId, characterId);
  releaseCharacterName(record.characterName, key);
  clearBounty(key);
  markAccountDirty(account.accountId);
  void saveAccount(account.accountId);
  void saveWorld();
  return record;
}

/** An account with no characters, for a session whose saved account is still loading. Never saved. */
export function placeholderAccount(accountId: string, nickname: string): AccountRecord {
  return newAccount(accountId.toLowerCase(), nickname);
}

/**
 * Loads (or creates) a verified account. Cached until `releaseAccount`; a player who reconnects
 * while their last save is still being written gets that same record back, never a stale read.
 */
export async function loadAccount(accountId: string, nickname: string): Promise<AccountRecord> {
  if (!isValidAccountId(accountId)) throw new Error(`refusing to load malformed account id "${accountId}"`);
  const id = accountId.toLowerCase();
  const cached = accounts.get(id) ?? takeBackReleasing(id);
  if (cached) {
    cached.lastNickname = nickname;
    return cached;
  }
  const pending = loading.get(id);
  if (pending) return pending;

  const promise = (async () => {
    const raw = await store.loadAccount(id);
    // A concurrent load or a reconnect may have filled the cache meanwhile: that copy wins.
    const already = accounts.get(id) ?? takeBackReleasing(id);
    if (already) return already;
    const record = normalizeAccount(raw, id, nickname);
    if (isRecord(raw) && !Array.isArray(raw["characters"])) {
      // A v1 file was upgraded: make sure its character holds its name.
      for (const character of record.characters) claimCharacterName(character.characterName, characterKey(id, character.id));
    }
    record.lastNickname = nickname;
    record.lastSeenAt = Date.now();
    accounts.set(id, record);
    dirtyAccounts.add(id);
    return record;
  })();
  loading.set(id, promise);
  try {
    return await promise;
  } finally {
    loading.delete(id);
  }
}

function takeBackReleasing(id: string): AccountRecord | null {
  const record = releasing.get(id);
  if (!record) return null;
  releasing.delete(id);
  accounts.set(id, record);
  return record;
}

export function getCachedAccount(accountId: string): AccountRecord | null {
  return accounts.get(accountId.toLowerCase()) ?? null;
}

export function markAccountDirty(accountId: string): void {
  const id = accountId.toLowerCase();
  if (accounts.has(id) || releasing.has(id)) dirtyAccounts.add(id);
}

/**
 * Writes one account now (in the background). Writes of the same account never overlap: each waits
 * for the one before. Resolves true once this state is stored; false if the write failed (the
 * account stays dirty and the next flush retries).
 */
export function saveAccount(accountId: string): Promise<boolean> {
  const id = accountId.toLowerCase();
  const previous = saveChains.get(id) ?? Promise.resolve(true);
  const next = previous.then(async () => {
    const record = accounts.get(id) ?? releasing.get(id);
    if (!record) return true;
    dirtyAccounts.delete(id);
    record.lastSeenAt = Date.now();
    // A detached copy: the game keeps changing the live record while this one is written.
    const copy = JSON.parse(JSON.stringify(record)) as AccountRecord;
    try {
      await store.saveAccount(copy);
      noteWrite(null);
      return true;
    } catch (error) {
      dirtyAccounts.add(id);
      noteWrite(error);
      console.error(`[cfrp] account ${id} not saved (will retry): ${String(error)}`);
      return false;
    }
  });
  saveChains.set(id, next);
  void next.then(() => {
    if (saveChains.get(id) === next) saveChains.delete(id);
  });
  return next;
}

/** Saves and forgets an account (on disconnect). It stays readable until the save lands. */
export async function releaseAccount(accountId: string): Promise<void> {
  const id = accountId.toLowerCase();
  const record = accounts.get(id);
  if (!record) return;
  accounts.delete(id);
  releasing.set(id, record);
  dirtyAccounts.add(id);
  const ok = await saveAccount(id);
  // Still ours (nobody reconnected meanwhile) and safely stored: forget it.
  if (ok && releasing.get(id) === record && !dirtyAccounts.has(id)) releasing.delete(id);
}

export async function flushDirtyAccounts(): Promise<number> {
  const ids = [...dirtyAccounts];
  const results = await Promise.all(ids.map((id) => saveAccount(id)));
  for (const id of ids) {
    const record = releasing.get(id);
    if (record && !dirtyAccounts.has(id)) releasing.delete(id);
  }
  return results.filter(Boolean).length;
}

// ---------------------------------------------------------------------------------------------
// Character names
// ---------------------------------------------------------------------------------------------

/** "First Last" style: letters, spaces, apostrophes, hyphens and dots; 3 to 32 characters. */
export function sanitizeCharacterName(input: string): string | null {
  const collapsed = input.replace(/\s+/g, " ").trim();
  if (collapsed.length < CHARACTERS.nameMin || collapsed.length > CHARACTERS.nameMax) return null;
  if (!/^[A-Za-z][A-Za-z .'-]*[A-Za-z.]$/.test(collapsed)) return null;
  return collapsed;
}

/** Lower-case username -> account id. Loaded from storage on start; this process is the only writer. */
const usernames = new Map<string, string>();

export function isUsernameFree(name: string, accountId: string | null = null): boolean {
  const holder = usernames.get(name.toLowerCase());
  return holder === undefined || holder === accountId?.toLowerCase();
}

/** Gives an account its username. False if another account holds it. */
export function claimUsername(account: AccountRecord, name: string): boolean {
  if (!isUsernameFree(name, account.accountId)) return false;
  if (account.username && account.username.toLowerCase() !== name.toLowerCase()) usernames.delete(account.username.toLowerCase());
  usernames.set(name.toLowerCase(), account.accountId.toLowerCase());
  account.username = name;
  markAccountDirty(account.accountId);
  return true;
}

export function accountIdForUsername(name: string): string | null {
  return usernames.get(name.toLowerCase()) ?? null;
}

/** True when nobody else holds the name (the holder itself may keep it). */
export function isCharacterNameFree(name: string, key: string | null = null): boolean {
  const holder = world.characterNames[name.toLowerCase()];
  return holder === undefined || holder === key;
}

export function claimCharacterName(name: string, key: string): boolean {
  if (!isCharacterNameFree(name, key)) return false;
  world.characterNames[name.toLowerCase()] = key;
  if (store.kind === "json") pendingWorld.names = true;
  return true;
}

export function releaseCharacterName(name: string, key: string): void {
  if (world.characterNames[name.toLowerCase()] === key) {
    delete world.characterNames[name.toLowerCase()];
    if (store.kind === "json") pendingWorld.names = true;
  }
}

/** Renames a character, moving its registry entry. False if the new name is taken. */
export function renameCharacter(accountId: string, record: CharacterRecord, name: string): boolean {
  const key = characterKey(accountId, record.id);
  if (!claimCharacterName(name, key)) return false;
  if (record.characterName.toLowerCase() !== name.toLowerCase()) releaseCharacterName(record.characterName, key);
  record.characterName = name;
  markAccountDirty(accountId);
  return true;
}

/** The character key holding a name, or null. */
export function nameHolder(name: string): string | null {
  return world.characterNames[name.toLowerCase()] ?? null;
}

/**
 * Before refusing a name as taken: checks that its holder still exists. A character deleted by
 * hand in the database (or a file removed) leaves its name in the registry until the next start;
 * this frees it. A character held in memory (online or saving) always counts as real.
 */
export async function freeNameIfStale(name: string): Promise<boolean> {
  const lower = name.toLowerCase();
  const holder = world.characterNames[lower];
  if (!holder) return false;
  const [accountId, characterId] = holder.split(":") as [string, string];
  const cached = accounts.get(accountId) ?? releasing.get(accountId);
  if (cached) {
    if (cached.characters.some((c) => c.id === characterId && c.characterName.toLowerCase() === lower)) return false;
  } else {
    try {
      if (await store.characterExists(accountId, characterId)) return false;
    } catch (error) {
      console.warn(`[cfrp] could not check name holder ${holder}: ${String(error)}`);
      return false;
    }
  }
  if (world.characterNames[lower] !== holder) return false;
  delete world.characterNames[lower];
  if (store.kind === "json") pendingWorld.names = true;
  console.log(`[cfrp] freed the name "${name}": its character ${holder} is no longer in storage`);
  audit("character", `freed stale name "${name}" (holder ${holder} not found in storage)`);
  return true;
}

/** Console/staff: drop a name from the registry outright (its character must already be gone). */
export function forgetName(name: string): string | null {
  const lower = name.toLowerCase();
  const holder = world.characterNames[lower] ?? null;
  if (holder) {
    delete world.characterNames[lower];
    if (store.kind === "json") pendingWorld.names = true;
  }
  return holder;
}

/** Console: throw the registry away and rebuild it from storage plus every account in memory. */
export async function rebuildNames(): Promise<number> {
  world.characterNames = {};
  const n = await rebuildNameRegistry();
  for (const account of [...accounts.values(), ...releasing.values()]) {
    for (const c of account.characters) claimCharacterName(c.characterName, characterKey(account.accountId, c.id));
  }
  if (store.kind === "json") pendingWorld.names = true;
  return n;
}

/** Rebuilds the name registry from the stored characters (MySQL always; JSON when world.json has none). */
async function rebuildNameRegistry(): Promise<number> {
  let claimed = 0;
  for (const { name, key } of await store.listCharacterNames()) {
    if (!isValidCharacterKey(key)) continue;
    if (claimCharacterName(name, key.toLowerCase())) claimed += 1;
    else console.warn(`[cfrp] duplicate character name "${name}" on ${key}; the first holder keeps it`);
  }
  pendingWorld.names = false; // derived from the store, nothing new to write
  usernames.clear();
  for (const { username, accountId } of await store.listUsernames()) {
    if (usernames.has(username.toLowerCase())) console.warn(`[cfrp] duplicate username "${username}" on ${accountId}; the first holder keeps it`);
    else usernames.set(username.toLowerCase(), accountId.toLowerCase());
  }
  return claimed;
}

// ---------------------------------------------------------------------------------------------
// World data
// ---------------------------------------------------------------------------------------------

let world: WorldData = emptyWorld();
/** World rows changed since the last write. */
let pendingWorld: WorldChanges = emptyChanges();

function emptyWorld(): WorldData {
  return { version: WORLD_VERSION, locations: {}, bounties: {}, characterNames: {}, heistCooldowns: {}, vendorStock: {}, ownerBindings: {}, bans: {}, gangs: {}, docs: {} };
}

function normalizeSpace(value: unknown): SpaceRef {
  if (isRecord(value)) {
    if (typeof value["interiorCell"] === "number" && value["interiorCell"] !== 0) {
      return { interiorCell: value["interiorCell"] };
    }
    if (typeof value["worldSpace"] === "number" && value["worldSpace"] !== 0) {
      return { worldSpace: value["worldSpace"] };
    }
  }
  return { worldSpace: COMMONWEALTH };
}

function normalizeLocation(value: unknown): WorldLocation | null {
  if (!isRecord(value)) return null;
  const position = normalizePosition({ position: value["position"], heading: value["heading"] });
  if (!position) return null;
  return {
    position: position.position,
    heading: position.heading,
    space: normalizeSpace(value["space"]),
    estimated: false,
  };
}

function normalizeBounty(key: string, value: unknown): BountyRecord | null {
  if (!isRecord(value)) return null;
  const amount = Math.max(0, Math.floor(num(value["amount"], 0)));
  if (amount <= 0) return null;
  const reasons = Array.isArray(value["reasons"])
    ? value["reasons"].filter((r): r is string => typeof r === "string").slice(-10)
    : [];
  return {
    targetKey: key,
    targetName: str(value["targetName"], "Unknown"),
    amount,
    reasons,
    escrow: Math.max(0, Math.floor(num(value["escrow"], 0))),
    updatedAt: num(value["updatedAt"], Date.now()),
  };
}

/** Brings stored world data of any earlier shape up to the current one. */
export function normalizeWorld(raw: unknown): WorldData {
  const next = emptyWorld();
  if (!isRecord(raw)) return next;
  if (isRecord(raw["locations"])) {
    for (const [key, value] of Object.entries(raw["locations"])) {
      const location = normalizeLocation(value);
      if (location) next.locations[key] = location;
    }
  }
  if (isRecord(raw["bounties"])) {
    for (const [storedKey, value] of Object.entries(raw["bounties"])) {
      // v1 keyed bounties by account; those accounts' only character became "c1".
      const key = isValidAccountId(storedKey) ? characterKey(storedKey, "c1") : storedKey.toLowerCase();
      const bounty = normalizeBounty(key, value);
      if (bounty && isValidCharacterKey(key)) next.bounties[key] = bounty;
    }
  }
  if (isRecord(raw["characterNames"])) {
    for (const [name, key] of Object.entries(raw["characterNames"])) {
      if (typeof key === "string" && isValidCharacterKey(key)) next.characterNames[name.toLowerCase()] = key.toLowerCase();
    }
  }
  next.heistCooldowns = normalizeCooldowns(raw["heistCooldowns"]);
  for (const [key, quantity] of Object.entries(normalizeCooldowns(raw["vendorStock"]))) {
    if (/^[a-z0-9_]{1,32}:[a-z0-9_]{1,32}$/.test(key)) next.vendorStock[key] = Math.max(0, Math.floor(quantity));
  }
  if (isRecord(raw["ownerBindings"])) {
    for (const [discordId, ids] of Object.entries(raw["ownerBindings"])) {
      if (!OWNER_DISCORD_IDS.includes(discordId) || !Array.isArray(ids)) continue;
      next.ownerBindings[discordId] = ids.filter((id): id is string => typeof id === "string" && isValidAccountId(id)).map((id) => id.toLowerCase());
    }
  }
  if (isRecord(raw["bans"])) {
    for (const [accountId, value] of Object.entries(raw["bans"])) {
      if (!isRecord(value) || !isValidAccountId(accountId)) continue;
      next.bans[accountId.toLowerCase()] = { reason: str(value["reason"], ""), by: str(value["by"], ""), at: num(value["at"], 0) };
    }
  }
  if (isRecord(raw["gangs"])) {
    for (const [id, value] of Object.entries(raw["gangs"])) {
      const gang = normalizeGang(id, value);
      if (gang) next.gangs[gang.id] = gang;
    }
  }
  if (isRecord(raw["docs"])) {
    for (const [kind, list] of Object.entries(raw["docs"])) {
      if (!isRecord(list)) continue;
      const bucket: Record<string, unknown> = {};
      for (const [id, value] of Object.entries(list)) if (isRecord(value)) bucket[id] = value;
      next.docs[kind] = bucket;
    }
  }
  return next;
}

function normalizeGang(id: string, value: unknown): GangRecord | null {
  if (!isRecord(value) || !/^[a-z0-9_]{1,32}$/.test(id)) return null;
  const members: GangRecord["members"] = {};
  if (isRecord(value["members"])) {
    for (const [key, m] of Object.entries(value["members"])) {
      if (!isRecord(m) || !isValidCharacterKey(key)) continue;
      members[key.toLowerCase()] = { name: str(m["name"], "Unknown").slice(0, 40), rank: Math.max(0, Math.min(3, Math.floor(num(m["rank"], 0)))), joinedAt: num(m["joinedAt"], 0) };
    }
  }
  if (Object.keys(members).length === 0) return null;
  const rankNames = Array.isArray(value["rankNames"]) ? value["rankNames"].filter((r): r is string => typeof r === "string").slice(0, 4) : [];
  const withdrawals: GangRecord["withdrawals"] = {};
  if (isRecord(value["withdrawals"])) {
    for (const [key, w] of Object.entries(value["withdrawals"])) {
      if (isRecord(w)) withdrawals[key] = { day: str(w["day"], ""), amount: Math.max(0, num(w["amount"], 0)) };
    }
  }
  const color = str(value["color"], "rust");
  return {
    id,
    name: str(value["name"], id).slice(0, GANGS.nameMax),
    tag: str(value["tag"], "GANG").slice(0, GANGS.tagMax),
    color: GANG_COLORS.some((c) => c.id === color) ? color : "rust",
    motto: str(value["motto"], "").slice(0, GANGS.mottoMax),
    createdAt: num(value["createdAt"], Date.now()),
    founder: str(value["founder"], ""),
    bank: Math.max(0, Math.min(GANGS.bankMax, Math.floor(num(value["bank"], 0)))),
    rankNames: GANGS.defaultRankNames.map((d, i) => (rankNames[i] ?? d).slice(0, GANGS.rankNameMax) || d),
    members,
    log: Array.isArray(value["log"])
      ? value["log"].filter(isRecord).map((e) => ({ at: num(e["at"], 0), text: str(e["text"], "").slice(0, 160) })).slice(-GANGS.logSize)
      : [],
    withdrawals,
  };
}

export async function loadWorld(): Promise<WorldData> {
  const raw = await store.loadWorld();
  world = normalizeWorld(raw);
  pendingWorld = emptyChanges();
  const hasRegistry = store.kind === "json" && isRecord(raw) && isRecord(raw["characterNames"]);
  const claimed = await rebuildNameRegistry();
  if (claimed > 0) console.log(`[cfrp] character name registry: ${claimed} name(s), ${usernames.size} username(s)`);
  if (store.kind === "json" && !hasRegistry) pendingWorld.names = true;
  return world;
}

export function getWorld(): WorldData {
  return world;
}

/** Kept for callers that changed world state by hand; the mutation helpers below already record it. */
export function markWorldDirty(): void {
  pendingWorld.names = pendingWorld.names || store.kind === "json";
}

let worldWrite: Promise<boolean> = Promise.resolve(true);

/** Writes the world rows changed so far (in the background; writes never overlap). */
export function saveWorld(): Promise<boolean> {
  worldWrite = worldWrite.then(async () => {
    if (!hasChanges(pendingWorld)) return true;
    const changes = pendingWorld;
    pendingWorld = emptyChanges();
    try {
      await store.saveWorld(JSON.parse(JSON.stringify(world)) as WorldData, changes);
      noteWrite(null);
      return true;
    } catch (error) {
      // Put the changes back under anything newer, then retry on the next flush.
      for (const key of ["bounties", "heistCooldowns", "ownerBindings", "bans", "locations", "vendorStock", "gangs", "docs"] as const) {
        const merged = new Map<string, unknown>(changes[key] as Map<string, unknown>);
        for (const [k, v] of pendingWorld[key] as Map<string, unknown>) merged.set(k, v);
        (pendingWorld as unknown as Record<string, Map<string, unknown>>)[key] = merged;
      }
      pendingWorld.names = pendingWorld.names || changes.names;
      noteWrite(error);
      console.error(`[cfrp] world not saved (will retry): ${String(error)}`);
      return false;
    }
  });
  return worldWrite;
}

// ---------------------------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------------------------

/** Calibrated override if one was saved, otherwise the config default. */
export function resolveLocation(key: string): WorldLocation | null {
  return world.locations[key] ?? LOCATIONS[key] ?? null;
}

export function setLocationOverride(key: string, location: WorldLocation): void {
  world.locations[key] = { ...location, estimated: false };
  pendingWorld.locations.set(key, world.locations[key] ?? null);
  void saveWorld();
}

export function uncalibratedLocationKeys(): string[] {
  return Object.keys(LOCATIONS).filter((key) => !world.locations[key] && LOCATIONS[key]?.estimated === true);
}

// ---------------------------------------------------------------------------------------------
// Admins and bans
// ---------------------------------------------------------------------------------------------

/** Staff = an owner Discord ID AND a verified account bound to it. Neither alone is enough. */
/**
 * Staff = an owner-bound account. Accounts are bound only by the server operator: the one-time
 * claim code (server/owner.ts) or `cfrp-bind-owner` in the console. The client-reported Discord ID
 * is not needed (it is often empty, and the API says never to key permissions on it).
 */
export function isStaff(accountId: string, _discordId?: string): boolean {
  const id = accountId.toLowerCase();
  return Object.values(world.ownerBindings).some((list) => list.some((bound) => bound.toLowerCase() === id));
}

export function ownerCount(): number {
  return new Set(Object.values(world.ownerBindings).flat()).size;
}

/** Binds an owner account; stored under the owner's Discord ID when it is a configured one, else the first. */
export function bindOwnerAccount(discordId: string | null, accountId: string): boolean {
  if (!isValidAccountId(accountId)) return false;
  const key = discordId && OWNER_DISCORD_IDS.includes(discordId) ? discordId : OWNER_DISCORD_IDS[0];
  if (!key) return false;
  discordId = key;
  const bound = world.ownerBindings[discordId] ?? [];
  if (!bound.includes(accountId)) bound.push(accountId);
  world.ownerBindings[discordId] = bound;
  pendingWorld.ownerBindings.set(discordId, [...bound]);
  void saveWorld();
  return true;
}

export function unbindOwnerAccount(accountId: string): void {
  const id = accountId.toLowerCase();
  for (const discordId of Object.keys(world.ownerBindings)) {
    const bound = (world.ownerBindings[discordId] ?? []).filter((boundId) => boundId.toLowerCase() !== id);
    world.ownerBindings[discordId] = bound;
    pendingWorld.ownerBindings.set(discordId, [...bound]);
  }
  void saveWorld();
}

export function getBan(accountId: string): BanRecord | null {
  return world.bans[accountId.toLowerCase()] ?? null;
}

export function setBan(accountId: string, ban: BanRecord | null): void {
  const id = accountId.toLowerCase();
  if (ban) world.bans[id] = ban;
  else delete world.bans[id];
  pendingWorld.bans.set(id, ban);
  void saveWorld();
}

// ---------------------------------------------------------------------------------------------
// Bounties
// ---------------------------------------------------------------------------------------------

export function getBounty(key: string): BountyRecord | null {
  return world.bounties[key] ?? null;
}

export function addBounty(key: string, targetName: string, amount: number, reason: string, escrow = 0): BountyRecord {
  const existing = world.bounties[key];
  const bounty: BountyRecord = existing ?? {
    targetKey: key,
    targetName,
    amount: 0,
    reasons: [],
    escrow: 0,
    updatedAt: Date.now(),
  };
  bounty.targetName = targetName;
  bounty.amount += Math.max(0, Math.floor(amount));
  bounty.escrow += Math.max(0, Math.floor(escrow));
  bounty.reasons = [...bounty.reasons, reason].slice(-10);
  bounty.updatedAt = Date.now();
  world.bounties[key] = bounty;
  pendingWorld.bounties.set(key, bounty);
  return bounty;
}

export function clearBounty(key: string): BountyRecord | null {
  const bounty = world.bounties[key] ?? null;
  if (bounty) {
    delete world.bounties[key];
    pendingWorld.bounties.set(key, null);
  }
  return bounty;
}

export function allBounties(): BountyRecord[] {
  return Object.values(world.bounties).sort((a, b) => b.amount - a.amount);
}

// ---------------------------------------------------------------------------------------------
// Heist cooldowns
// ---------------------------------------------------------------------------------------------

export function heistReadyAt(safeId: string): number {
  return world.heistCooldowns[safeId] ?? 0;
}

export function setHeistCooldown(safeId: string, readyAt: number): void {
  world.heistCooldowns[safeId] = readyAt;
  pendingWorld.heistCooldowns.set(safeId, readyAt);
}

// ---------------------------------------------------------------------------------------------
// Vendor stock
// ---------------------------------------------------------------------------------------------

/** Quantity on the shelf, or null when this vendor and item have never been stocked. */
export function vendorStockOf(vendorId: string, itemKey: string): number | null {
  return world.vendorStock[`${vendorId}:${itemKey}`] ?? null;
}

export function setVendorStock(vendorId: string, itemKey: string, quantity: number): void {
  const key = `${vendorId}:${itemKey}`;
  const q = Math.max(0, Math.floor(quantity));
  if (world.vendorStock[key] === q) return;
  world.vendorStock[key] = q;
  pendingWorld.vendorStock.set(key, q);
}

// ---------------------------------------------------------------------------------------------
// Generic documents: tickets, warnings, stashes, rooms, placements, messages. Each module owns its
// own shape and validates what it reads back; this only stores them (MySQL cfrp_documents).
// ---------------------------------------------------------------------------------------------

export function allDocs<T>(kind: string): Record<string, T> {
  return (world.docs[kind] ?? {}) as Record<string, T>;
}

export function getDoc<T>(kind: string, id: string): T | null {
  return ((world.docs[kind] ?? {})[id] as T | undefined) ?? null;
}

export function putDoc(kind: string, id: string, doc: object): void {
  (world.docs[kind] ??= {})[id] = doc;
  pendingWorld.docs.set(`${kind}\u0000${id}`, doc);
}

export function deleteDoc(kind: string, id: string): void {
  if (world.docs[kind]) delete world.docs[kind]![id];
  pendingWorld.docs.set(`${kind}\u0000${id}`, null);
}

// ---------------------------------------------------------------------------------------------
// Gangs (server/gangs.ts owns the rules; this only stores them)
// ---------------------------------------------------------------------------------------------

export function allGangs(): GangRecord[] {
  return Object.values(world.gangs);
}

export function getGang(id: string): GangRecord | null {
  return world.gangs[id] ?? null;
}

/** Records a changed (or new) gang for the next world write. */
export function putGang(gang: GangRecord): void {
  world.gangs[gang.id] = gang;
  pendingWorld.gangs.set(gang.id, gang);
}

export function deleteGang(id: string): void {
  delete world.gangs[id];
  pendingWorld.gangs.set(id, null);
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

export async function flushAll(): Promise<void> {
  await Promise.all([flushDirtyAccounts(), saveWorld()]);
  // Saves already under way (a disconnect a moment ago) must land before anyone closes the pool.
  while (saveChains.size > 0) await Promise.all([...saveChains.values()]);
  await worldWrite;
  await store.flush();
}

export function countStoredAccounts(): Promise<number> {
  return store.countAccounts();
}

export function careerLeaders(career: string, limit: number): Promise<CareerLeader[]> {
  return store.careerLeaders(career, limit);
}

// ---------------------------------------------------------------------------------------------
// Storage lifecycle and health
// ---------------------------------------------------------------------------------------------

let store: Store = createStore();
let ready = false;
let lastWriteError: string | null = null;
let lastWriteErrorAt = 0;

function noteWrite(error: unknown): void {
  if (error === null) {
    lastWriteError = null;
    return;
  }
  lastWriteError = String(error);
  lastWriteErrorAt = Date.now();
}

/** True once the backend is open and the world is loaded: players may join. */
export function isStorageReady(): boolean {
  return ready;
}

export function storageKind(): "mysql" | "json" {
  return store.kind;
}

/** Removes audit lines past their retention; logs what it did. Never throws. */
export async function pruneAudit(): Promise<number> {
  try {
    const removed = await store.pruneAudit();
    if (removed > 0) console.log(`[cfrp] audit log: pruned ${removed} old ${store.kind === "mysql" ? "row(s)" : "day file(s)"}`);
    return removed;
  } catch (error) {
    console.error(`[cfrp] audit prune failed: ${String(error)}`);
    return 0;
  }
}

export function storageStatus(): string {
  const base = `${store.describe}${ready ? "" : " (not ready)"}`;
  const queued = `${dirtyAccounts.size} account(s) waiting to save, ${releasing.size} leaving`;
  if (!lastWriteError) return `${base}; ${queued}`;
  return `${base}; ${queued}; last write FAILED ${Math.round((Date.now() - lastWriteErrorAt) / 1000)} s ago: ${lastWriteError}`;
}

/** Opens the backend (migrating the MySQL schema) and loads the world. Retries until it works. */
export async function openStorage(): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await store.open();
      await loadWorld();
      ready = true;
      console.log(`[cfrp] storage: ${store.describe}`);
      if (store.kind === "json") {
        console.warn("[cfrp] storage is JSON files: fine for testing, not for a full server. Set CFRP_DB_HOST (see README) to use MySQL.");
      }
      return;
    } catch (error) {
      const wait = Math.min(30, attempt * 5);
      console.error(`[cfrp] storage (${store.describe}) unavailable, retrying in ${wait} s: ${String(error)}`);
      await new Promise<void>((resolve) => setTimeout(resolve, wait * 1000));
      store = createStore();
    }
  }
}

/** Writes everything still dirty and closes the backend. */
export async function closeStorage(): Promise<void> {
  ready = false;
  try {
    await flushAll();
  } finally {
    await store.close().catch((error: unknown) => console.error(`[cfrp] closing storage: ${String(error)}`));
  }
}
