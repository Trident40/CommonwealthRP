/**
 * Players: sessions, spawn flow, character save/load, survival rules, safe zones, and RP chat.
 *
 * Lifecycle (per the fallout.mp contract):
 *   playerConnecting      verify the account, refuse bans
 *   playerConnect         load the account (keyed by player.accountId); the session starts on the
 *                         character screen with a placeholder record
 *   playerReady           first time only: hand the player to the character screen (characters.ts);
 *                         every time once in the world: difficulty (GAMEPLAY.difficulty), nametag, voice tier
 *   playerCharacterLoad   the game character is established; a pick made on the character screen
 *                         before this is applied now. Caps, inventory, perks and SPECIAL are only
 *                         touched from here on.
 *   playerDisconnect      module disconnect hooks run first, then the character is saved and released
 *
 * `session.characterLoaded` means "a chosen character is in the world": every command, client event
 * and feature module keys off it, so nothing reaches a player still on the character screen.
 */
import { knownPresent, learn, resolveNames, setNameLookup, who } from "./names.js";
import { overheadLine } from "./worldtext.js";
import { careerTitle } from "../shared/careers.js";
import {
  CHAT_COLORS,
  CLINICS,
  FACTIONS,
  GAMEPLAY,
  JAIL,
  LOCATIONS,
  RADIO_CHANNELS,
  NAMES,
  OVERHEAD,
  RANGES,
  SAFE_ZONES,
  SERVER_BRAND,
  COMMUNITY_NAME,
  VOICE,
  MEDICAL,
  COMMONWEALTH,
  DIAMOND_CITY_WORLD,
  NPC_SPAWNS,
  FORMS,
} from "../shared/config.js";
import type {
  ClientToServerEventName,
  NotifyDTO,
  ProfileDTO,
  ToastType,
  WastelandDTO,
  ServerToClientEventName,
  ServerToClientEvents,
  UiTheme,
  WorldLocation,
} from "../shared/types.js";
import {
  audit,
  getBan,
  getBounty,
  isStaff,
  isValidAccountId,
  isStorageReady,
  loadAccount,
  markAccountDirty,
  placeholderAccount,
  characterKey,
  lobbyPlaceholder,
  releaseAccount,
  renameCharacter,
  freeNameIfStale,
  resolveLocation,
  sanitizeCharacterName,
  saveAccount,
  setLocationOverride,
  uncalibratedLocationKeys,
  type AccountRecord,
  type CharacterRecord,
} from "./database.js";
import type { CommandRouter } from "./index.js";
import { levelForXp, levelProgress, levelUnlocks } from "../shared/levels.js";

/** "Journeyman Gunsmith" for the profile (careers.ts imports this module, so not from there). */
function careerTitleFor(record: CharacterRecord): string | null {
  const active = record.career?.active;
  const path = active ? record.career.paths[active] : undefined;
  return active ? careerTitle(active, path?.level ?? 0, path?.master ?? false) : null;
}

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------

export interface Session {
  readonly player: Player;
  readonly id: number;
  readonly accountId: string;
  /** Every character of this player (an empty placeholder until `accountLoaded`). */
  account: AccountRecord;
  /** The saved account has arrived from storage. */
  accountLoaded: boolean;
  /** Logged in with their username and PIN this session (auth.ts). */
  authenticated: boolean;
  /** The character being played (a never-saved placeholder while on the character screen). */
  record: CharacterRecord;
  /** `<accountId>:<characterId>` of `record`: bounties and other per-character world data key on it. */
  characterKey: string;
  /** playerReady has been seen at least once this session. */
  spawned: boolean;
  /** playerCharacterLoad has fired: the game's character methods work. */
  gameLoaded: boolean;
  /** A chosen character is in the world. Everything gameplay-related checks this. */
  characterLoaded: boolean;
  /** Where the player is: logging in, picking a character, building one's look, or playing. */
  stage: "auth" | "select" | "appearance" | "world";
  /** Character picked before the game character was established; applied on playerCharacterLoad. */
  pendingCharacterId: string | null;
  /** Character waiting in the appearance step after creation. */
  creatingId: string | null;
  /** Last time this character took damage (epoch ms); /charselect waits a while after combat. */
  lastHurtAt: number;
  onDuty: boolean;
  /** Server id of the officer holding the cuffs, or null. */
  cuffedBy: number | null;
  downed: boolean;
  safeZone: string | null;
  radioChannel: string | null;
  radioTalking: boolean;
  /** Ids of open UI-driven contexts: which fence they are talking to, etc. */
  activeFenceId: string | null;
  /** Per-event throttle stamps for client events. */
  throttle: Map<string, number>;
  /** The terminal page loaded: notices go to its toasts instead of chat. */
  uiReady: boolean;
  /** Last command, chat line or UI action (epoch ms): counts as activity for playtime XP. */
  lastActiveAt: number;
  /** Until this time the saved clothes are still being put back: don't overwrite them with a half-dressed reading. */
  equipSettleUntil: number;
}

const sessions = new Map<number, Session>();

export function getSession(player: Player): Session | null {
  return sessions.get(player.id) ?? null;
}

export function getSessionById(id: number): Session | null {
  return sessions.get(id) ?? null;
}

/** Sessions whose character is in the world. Players on the character screen are left out. */
export function allSessions(): Session[] {
  return [...sessions.values()].filter((session) => session.characterLoaded);
}

/** Every connected player, including those on the character screen. */
export function everySession(): Session[] {
  return [...sessions.values()];
}

export function onlineLoadedSessions(): Session[] {
  return allSessions().filter((session) => session.characterLoaded);
}

export function sessionByCharacterKey(key: string): Session | null {
  for (const session of sessions.values()) if (session.characterLoaded && session.characterKey === key) return session;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Hooks other modules register (keeps the dependency graph one-directional)
// ---------------------------------------------------------------------------------------------

type SessionHook = (session: Session) => void;

const disconnectHooks: SessionHook[] = [];
const characterLoadedHooks: SessionHook[] = [];
const snapshotGuards: ((session: Session) => boolean)[] = [];

/** Runs before the account is saved and released. Clean up every player-keyed thing here. */
export function addDisconnectHook(hook: SessionHook): void {
  disconnectHooks.push(hook);
}

/** Runs after the character was restored (or created) and the player placed. */
export function addCharacterLoadedHook(hook: SessionHook): void {
  characterLoadedHooks.push(hook);
}

const equipmentGuards: ((session: Session) => boolean)[] = [];

/** A guard returning false keeps the saved clothes as they were (e.g. while a duty uniform is on). */
export function addEquipmentCaptureGuard(guard: (session: Session) => boolean): void {
  equipmentGuards.push(guard);
}

/** A guard returning false keeps the saved position as it was (e.g. while jailed or downed). */
export function addPositionSnapshotGuard(guard: (session: Session) => boolean): void {
  snapshotGuards.push(guard);
}

export function runCharacterLoadedHooks(session: Session): void {
  runHooks(characterLoadedHooks, session, "characterLoaded");
}

export function runDisconnectHooks(session: Session): void {
  runHooks(disconnectHooks, session, "disconnect");
}

/**
 * The character screen (characters.ts) registers itself here, so this module never imports it and
 * the load order stays one-directional.
 */
export interface CharacterFlow {
  /** First playerReady, or a session adopted after a reload without a character in the world. */
  onLobby(session: Session): void;
  /** playerCharacterLoad fired. */
  onGameLoaded(session: Session): void;
  /** The saved account arrived (the screen can show login / characters now). */
  onAccountLoaded(session: Session): void;
  /** playerReady again while still on the character screen (a respawn): hold them again. */
  onLobbyRespawn(session: Session): void;
  /** Adopt after a resource reload: put this already-live character back in the world as it is. */
  onAdopt(session: Session, record: CharacterRecord): void;
}

let characterFlow: CharacterFlow | null = null;

export function setCharacterFlow(flow: CharacterFlow): void {
  characterFlow = flow;
}

function runHooks(hooks: SessionHook[], session: Session, label: string): void {
  for (const hook of hooks) {
    try {
      hook(session);
    } catch (error) {
      console.error(`[cfrp] ${label} hook failed for ${session.player.nickname}: ${String(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Network helpers
// ---------------------------------------------------------------------------------------------

/** Server -> one client. The payload is JSON text, as BasePlayer.emit expects. */
export function send<K extends ServerToClientEventName>(player: Player, event: K, payload: ServerToClientEvents[K]): void {
  try {
    let json = JSON.stringify(payload);
    // Names of other characters travel as tokens; this recipient gets what they know them as.
    if (json.indexOf("⟦n:") >= 0) json = resolveNames(json, sessions.get(player.id) ?? null);
    player.emit(event, json);
  } catch (error) {
    console.error(`[cfrp] emit ${event} to ${player.nickname} failed: ${String(error)}`);
  }
}

/** Server -> every client. */
export function broadcast<K extends ServerToClientEventName>(event: K, payload: ServerToClientEvents[K]): void {
  try {
    if (JSON.stringify(payload).indexOf("⟦n:") >= 0) {
      for (const s of sessions.values()) send(s.player, event, payload);
      return;
    }
    Events.emitAllClients(event, payload);
  } catch (error) {
    console.error(`[cfrp] broadcast ${event} failed: ${String(error)}`);
  }
}

/**
 * Registers a client -> server handler with the checks every one of them needs: the sender has a
 * loaded session, and is not flooding the event. The payload stays `unknown` for the handler to
 * validate.
 */
export function handleClient(
  event: ClientToServerEventName,
  minIntervalMs: number,
  handler: (session: Session, payload: unknown) => void,
): void {
  Events.onClient(event, (player: Player, payload?: unknown) => {
    if (!(player instanceof Player)) return;
    const session = sessions.get(player.id);
    if (!session || !session.characterLoaded) return;
    const now = Date.now();
    const last = session.throttle.get(event) ?? 0;
    if (now - last < minIntervalMs) return;
    session.throttle.set(event, now);
    session.lastActiveAt = now;
    try {
      handler(session, payload);
    } catch (error) {
      console.error(`[cfrp] client event ${event} from ${player.nickname} failed: ${String(error)}`);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Untrusted payload validation
// ---------------------------------------------------------------------------------------------

export function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function asInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return null;
  return value >= min && value <= max ? value : null;
}

export function asText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return clean.length > 0 && clean.length <= maxLength ? clean : null;
}

export function asId(value: unknown, pattern = /^[a-z0-9_]{1,48}$/): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

// ---------------------------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------------------------

export function chatTo(player: Player, text: string, color: number = CHAT_COLORS.system, author?: string): void {
  const viewer = sessions.get(player.id) ?? null;
  const t = resolveNames(text, viewer);
  const a = author === undefined ? undefined : resolveNames(author, viewer);
  Chat.sendToPlayer(player, t, a === undefined ? { color } : { author: a, color });
}

const NOTIFY_COLORS: Record<NotifyDTO["kind"], number> = {
  info: CHAT_COLORS.system,
  success: CHAT_COLORS.success,
  warning: CHAT_COLORS.warning,
  danger: CHAT_COLORS.danger,
};

/** "+250 caps", "paid 140 caps", "1,500 caps": a message about money. */
const MONEY_TEXT = /\b\d[\d,]*\s*caps\b/i;

/**
 * The notification system. Every notice is a toast on the player's HUD (ui/app.js draws them:
 * stacked, animated, typed, deduped). Until their terminal page has loaded it falls back to a chat
 * line, so nothing is lost on a slow or broken page.
 */
export function toast(player: Player, type: ToastType, title: string, body: string, kind: NotifyDTO["kind"] = "info"): void {
  const session = sessions.get(player.id);
  if (!session?.uiReady) chatTo(player, title ? `${title}: ${body}` : body, NOTIFY_COLORS[kind], SERVER_BRAND);
  send(player, "cfrp:notify", { text: body, kind, type, title });
}

/** A system message. `type` picks the toast's look; money messages are spotted by their text. */
export function notify(player: Player, text: string, kind: NotifyDTO["kind"] = "info", type?: ToastType): void {
  let t: ToastType = type ?? kind;
  if ((kind === "success" || kind === "info") && (t === "info" || t === "success" || t === "job" || t === "gang") && MONEY_TEXT.test(text) && !/\bcosts?\b|\bneed/i.test(text)) {
    // Keep the module's own look for its money (a job paying out is still a job), plain notices become money.
    if (t === "info" || t === "success") t = "money";
  }
  const session = sessions.get(player.id);
  if (!session?.uiReady) chatTo(player, text, NOTIFY_COLORS[kind], SERVER_BRAND);
  send(player, "cfrp:notify", { text, kind, type: t });
}

/** `const notify = notifier("job")` gives a module its own toast look with the same signature. */
export function notifier(type: ToastType): (player: Player, text: string, kind?: NotifyDTO["kind"]) => void {
  return (player, text, kind = "info") => notify(player, text, kind, type);
}

export function characterName(player: Player): string {
  return sessions.get(player.id)?.record.characterName ?? player.nickname;
}

export function isAdmin(player: Player): boolean {
  const session = sessions.get(player.id);
  return session !== null && session !== undefined && isStaff(session.accountId, player.discordId);
}

export function sendToAdmins(text: string): void {
  for (const session of sessions.values()) {
    if (isStaff(session.accountId, session.player.discordId)) chatTo(session.player, text, CHAT_COLORS.admin, "Admin");
  }
}

// ---------------------------------------------------------------------------------------------
// World helpers
// ---------------------------------------------------------------------------------------------

function sameSpace(a: Player, b: Player): boolean {
  const sa = a.getSpace();
  const sb = b.getSpace();
  if (!sa || !sb) return true; // not reported yet: fall back to distance alone
  return sa.worldSpace === sb.worldSpace && sa.interiorCell === sb.interiorCell;
}

export function distanceBetween(a: Player, b: Player): number {
  return a.position.distance(b.position);
}

/** Both in the same space and within range. */
export function isNear(a: Player, b: Player, range: number): boolean {
  return a.id !== b.id && sameSpace(a, b) && distanceBetween(a, b) <= range;
}

export function isNearLocation(player: Player, location: WorldLocation, range: number): boolean {
  const space = player.getSpace();
  if (space) {
    if ("interiorCell" in location.space) {
      if (space.interiorCell !== location.space.interiorCell) return false;
    } else if (space.interiorCell !== 0 || space.worldSpace !== location.space.worldSpace) {
      return false;
    }
  }
  const p = location.position;
  return player.position.distance(new Vector3(p.x, p.y, p.z)) <= range;
}

export function toVector(location: WorldLocation): Vector3 {
  return new Vector3(location.position.x, location.position.y, location.position.z);
}

/** The space argument exactly as the runtime takes it: one key, a plain number. */
export function cleanSpace(space: WorldLocation["space"]): { worldSpace: number } | { interiorCell: number } {
  if ("interiorCell" in space && Number.isFinite(Number(space.interiorCell)) && Number(space.interiorCell) > 0) return { interiorCell: Number(space.interiorCell) };
  const ws = "worldSpace" in space ? Number(space.worldSpace) : NaN;
  return { worldSpace: Number.isFinite(ws) && ws > 0 ? ws : COMMONWEALTH };
}

type SpawnArgs = [base: number | string, position: Vector3, options?: { heading?: number; space?: { worldSpace: number } | { interiorCell: number } }];

/** Argument shapes tried in order. The first that the runtime takes is remembered and used first afterwards. */
const SPAWN_SHAPES: { name: string; build: (base: number | string, x: number, y: number, z: number, heading: number, space: { worldSpace: number } | { interiorCell: number }) => SpawnArgs }[] = [
  { name: "base, Vector3, {heading, space}", build: (b, x, y, z, h, sp) => [b, new Vector3(x, y, z), { heading: h, space: sp }] },
  { name: "base, Vector3", build: (b, x, y, z) => [b, new Vector3(x, y, z)] },
  { name: "base, Vector3, {heading}", build: (b, x, y, z, h) => [b, new Vector3(x, y, z), { heading: h }] },
  { name: "base, Vector3, {space}", build: (b, x, y, z, _h, sp) => [b, new Vector3(x, y, z), { space: sp }] },
  { name: "hex-string base, Vector3", build: (b, x, y, z) => [typeof b === "number" ? `0x${b.toString(16).toUpperCase().padStart(8, "0")}` : b, new Vector3(x, y, z)] },
  { name: "base, plain {x,y,z}", build: (b, x, y, z) => [b, { x, y, z } as unknown as Vector3] },
];
let preferredShape = 0;
/** CFRP_SPAWN_DEBUG=1 logs every refused base and argument shape; otherwise only total failures. */
const SPAWN_DEBUG = ((globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env?.["CFRP_SPAWN_DEBUG"] ?? "") === "1";

/* ---------- world-ready gate for NPC spawns ---------- */

let worldReady = false;
const worldReadyHooks: (() => void)[] = [];
let worldReadyTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Runs `fn` once the world is ready for spawns: when the first player stands in the world
 * (playerReady), or 20 seconds after the resource started, whichever comes first. A spawn at
 * resourceStart can find the runtime's forms not loaded yet, so nothing spawns before then.
 */
export function whenWorldReady(fn: () => void): void {
  if (NPC_SPAWNS.mode === "off") return;
  if (worldReady) {
    fn();
    return;
  }
  worldReadyHooks.push(fn);
  if (!worldReadyTimer) worldReadyTimer = setTimeout(() => markWorldReady("20 s after start"), 20_000);
}

function markWorldReady(why: string): void {
  if (worldReadyTimer) clearTimeout(worldReadyTimer);
  worldReadyTimer = null;
  if (worldReady) return;
  worldReady = true;
  console.log(`[cfrp] world ready (${why}): spawning NPCs`);
  logSpawnEnvironment();
  try {
    npcSelfTest();
  } catch (error) {
    console.error(`[cfrp] npc self-test failed: ${String(error)}`);
  }
  for (const fn of worldReadyHooks.splice(0)) {
    try {
      fn();
    } catch (error) {
      console.error(`[cfrp] world-ready hook: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    }
  }
}

/** Hooks run again on the first player after a timed start, so a spawn that needed a player gets one. */
const firstPlayerHooks: (() => void)[] = [];
let sawPlayer = false;
export function onFirstPlayer(fn: () => void): void {
  if (sawPlayer) return;
  firstPlayerHooks.push(fn);
}

export function stopWorldReady(): void {
  if (worldReadyTimer) clearTimeout(worldReadyTimer);
  worldReadyTimer = null;
  worldReadyHooks.length = 0;
  firstPlayerHooks.length = 0;
}

export const DATA_FILES_HINT =
  "the server cannot read Fallout 4's data files, so Npc.spawn refuses every NPC. In server.json (next to FMPServer) set " +
  '"mod": { "game_data_path": "C:/Program Files (x86)/Steam/steamapps/common/Fallout 4/Data" } (your own Fallout 4 Data folder), then restart the server.';

let dataFilesOk = false;
/** True once the server shows it read the game's data files (placed NPCs or weathers). */
export function gameDataReadable(): boolean {
  if (dataFilesOk) return true;
  try {
    if (Npc.all().length > 0) dataFilesOk = true;
  } catch {
    /* older runtime */
  }
  try {
    if (!dataFilesOk && World.getWeathers().length > 0) dataFilesOk = true;
  } catch {
    /* older runtime */
  }
  return dataFilesOk;
}

export function npcSpawnsAllowed(): boolean {
  if (NPC_SPAWNS.mode === "off") return false;
  if (NPC_SPAWNS.mode === "on") return true;
  return gameDataReadable();
}

let environmentLogged = false;
/** Once per run: can the server read the game's data files, and what do the spawn arguments look like? */
/**
 * Once per run, at world ready: spawns a few known-good probes and logs which work, then removes
 * them. Tells apart "our bases are wrong" from "Npc.spawn fails for everything on this server".
 */
let selfTestDone = false;
/** Set when the self-test shows Npc.spawn refuses everything: spawning is skipped quietly. */
let spawnBroken = false;
/** /testnpc found a working spawn: allow spawning again. */
export function markSpawnWorking(): void {
  spawnBroken = false;
}
const spawnFailLogged = new Set<string>();
export function npcSelfTest(): string[] {
  const lines: string[] = [];
  const probes: { label: string; base: number | string; pos: Vector3; space?: { worldSpace: number } | { interiorCell: number } }[] = [];
  try {
    const placed = Npc.all();
    const sample = placed.find((n) => {
      const sp = n.getSpace();
      return sp && "worldSpace" in sp && Number(sp.worldSpace) === COMMONWEALTH;
    }) ?? placed[0];
    if (sample) {
      const sp = sample.getSpace();
      const space = sp && "interiorCell" in sp && sp.interiorCell ? { interiorCell: Number(sp.interiorCell) } : sp && "worldSpace" in sp ? { worldSpace: Number(sp.worldSpace) } : undefined;
      const p = sample.position;
      probes.push({ label: `placed NPC's own form 0x${sample.form.toString(16)} (${sample.editorId || "no editor ID"}) at its spot ${JSON.stringify(space ?? {})}`, base: sample.form, pos: new Vector3(p.x + 60, p.y, p.z), space });
      if (sample.editorId) probes.push({ label: `placed NPC's editor ID "${sample.editorId}"`, base: sample.editorId, pos: new Vector3(p.x + 60, p.y, p.z), space });
    } else lines.push("Npc.all() is empty: no placed NPC to copy");
  } catch (error) {
    lines.push(`Npc.all() threw: ${String(error)}`);
  }
  const sanctuary = new Vector3(-80468, 88474, 7730); // the docs' shopkeeper spot
  for (const base of ["WorkshopNPCMale", 0x20749, 0x20593]) probes.push({ label: `${typeof base === "number" ? `0x${base.toString(16)}` : `"${base}"`} at Sanctuary`, base, pos: sanctuary });
  for (const probe of probes) {
    try {
      const npc = probe.space ? Npc.spawn(probe.base, probe.pos, { space: probe.space }) : Npc.spawn(probe.base, probe.pos);
      lines.push(`${npc ? "OK  " : "NULL"} ${probe.label}`);
      npc?.remove();
    } catch (error) {
      lines.push(`FAIL ${probe.label}: ${String(error).slice(0, 80)}`);
    }
  }
  if (!selfTestDone) {
    selfTestDone = true;
    for (const line of lines) console.log(`[cfrp] npc self-test: ${line}`);
    if (lines.every((l) => !l.startsWith("OK"))) {
      spawnBroken = true;
      console.error("[cfrp] npc self-test: Npc.spawn refused even the docs' own examples and a placed NPC's own form. This looks like a fallout.mp server problem, not this gamemode's bases. " +
        "Traders, fences and pack animals are skipped for this run (no retries); /testnpc tries again on demand.");
    }
  }
  return lines;
}

/**
 * Once at start: Fallout4.esm must be the first master the server reads (load index 00). Without it
 * the DLC masters slide down to 00, so no base-game form ID or editor ID resolves: every spawn,
 * SPECIAL name and the Diamond City worldspace fail. Placed NPCs tell: base-game ones carry 00.
 */
export let baseGameMissing = false;
function checkBaseGameMaster(): void {
  let placed: Npc[] = [];
  try {
    placed = Npc.all();
  } catch {
    return;
  }
  if (placed.length === 0) return;
  const fromIndex0 = placed.filter((n) => (n.form >>> 24) === 0).length;
  let settlerKnown = true;
  try {
    const probe = Npc.spawn("WorkshopNPCMale", new Vector3(-80468, 88474, 7730));
    probe?.remove();
  } catch {
    settlerKnown = false;
  }
  if (fromIndex0 === 0 || !settlerKnown) {
    baseGameMissing = true;
    console.error(
      "[cfrp] FALLOUT4.ESM IS MISSING from the server's game data: the server read only DLC masters, so no base-game NPC, actor value or worldspace resolves " +
        "(traders, fences, SPECIAL, Diamond City). Copy Fallout4.esm into the folder game_data_path in server.json points at, next to the DLC .esm files, then restart the server. " +
        "The server log's [GameData] lines should then list Fallout4.esm at load index 00.",
    );
  } else {
    console.log(`[cfrp] base game data present (${fromIndex0} placed base-game NPCs)`);
  }
}

/** Once at start: does the server's game data know the Diamond City worldspace we put the hub in? */
function checkDiamondCityWorld(): void {
  let known = false;
  let how = "";
  try {
    if (World.getClimate(DIAMOND_CITY_WORLD)) {
      known = true;
      how = "has a climate";
    }
  } catch {
    /* older runtime */
  }
  if (!known) {
    try {
      const n = Npc.all().filter((npc) => {
        const sp = npc.getSpace();
        return !!sp && "worldSpace" in sp && Number(sp.worldSpace) === DIAMOND_CITY_WORLD;
      }).length;
      if (n > 0) {
        known = true;
        how = `${n} placed NPCs there`;
      }
    } catch {
      /* older runtime */
    }
  }
  const id = `0x${DIAMOND_CITY_WORLD.toString(16)}`;
  if (known) console.log(`[cfrp] Diamond City worldspace ${id} found in the game data (${how})`);
  else console.warn(`[cfrp] could not confirm Diamond City worldspace ${id} in the game data. If players land somewhere odd, stand in the market and run /setloc spawn.diamondcity (it saves the real worldspace).`);
}

export function logSpawnEnvironment(): void {
  if (environmentLogged) return;
  environmentLogged = true;
  let npcCount = -1;
  let weatherCount = -1;
  try {
    npcCount = Npc.all().length;
  } catch {
    /* older runtime */
  }
  try {
    weatherCount = World.getWeathers().length;
  } catch {
    /* older runtime */
  }
  checkBaseGameMaster();
  checkDiamondCityWorld();
  if (gameDataReadable()) console.log(`[cfrp] game data files readable on the server (${npcCount} placed NPCs, ${weatherCount} weathers)`);
  else console.error(`[cfrp] ${npcCount} placed NPCs and ${weatherCount} weathers: ${DATA_FILES_HINT}`);
  try {
    const v = new Vector3(1, 2, 3);
    console.log(`[cfrp] spawn args check: typeof Npc.spawn=${typeof Npc?.spawn}, Vector3 ok=${v instanceof Vector3} (x=${v.x}, typeof x=${typeof v.x})`);
  } catch (error) {
    console.error(`[cfrp] Vector3 check threw: ${String(error)}`);
  }
}

let fullErrorLogged = !SPAWN_DEBUG;
function describeArgs(args: SpawnArgs): string {
  const [b, p, o] = args;
  const pos = p as unknown as { x?: unknown; y?: unknown; z?: unknown };
  return `base=${typeof b}:${typeof b === "number" ? `0x${b.toString(16)}` : String(b)}` +
    `, position=${p instanceof Vector3 ? "Vector3" : typeof p}(${String(pos?.x)}, ${String(pos?.y)}, ${String(pos?.z)}; ${typeof pos?.x})` +
    `, options=${o === undefined ? "none" : JSON.stringify(o)}`;
}

function baseName(b: number | string): string {
  return typeof b === "number" ? `0x${b.toString(16)}` : b;
}

/** One attempt per shape for one base: what /testnpc reports. */
export function tryNpcShapes(base: number | string, position: { x: number; y: number; z: number }, heading: number, space: WorldLocation["space"]): { shape: string; npc: Npc | null; error: string | null }[] {
  const sp = cleanSpace(space);
  const h = Number.isFinite(Number(heading)) ? Number(heading) : 0;
  return SPAWN_SHAPES.map((shape) => {
    try {
      const npc = Npc.spawn(...shape.build(base, Number(position.x), Number(position.y), Number(position.z), h, sp));
      return { shape: shape.name, npc, error: npc ? null : "returned null" };
    } catch (error) {
      return { shape: shape.name, npc: null, error: String(error) };
    }
  });
}

/**
 * Npc.spawn with arguments rebuilt from plain numbers, trying each base in turn (form IDs first)
 * and, for each base, each argument shape in SPAWN_SHAPES. The first shape that works is kept for
 * every later spawn. Logs each refusal once per shape and which base and shape worked.
 */
let spawnsOffLogged = false;
export function spawnNpc(bases: readonly (number | string)[], position: { x: number; y: number; z: number }, heading: number, space: WorldLocation["space"], what: string): Npc | null {
  if (spawnBroken) return null;
  if (!npcSpawnsAllowed()) {
    if (!spawnsOffLogged) {
      spawnsOffLogged = true;
      console.warn(NPC_SPAWNS.mode === "off"
        ? "[cfrp] NPC spawning is off (CFRP_NPC_SPAWNS / NPC_SPAWNS in shared/config.ts): no traders, fences or pack animals."
        : `[cfrp] NPC spawning skipped: ${DATA_FILES_HINT}`);
    }
    return null;
  }
  const x = Number(position.x);
  const y = Number(position.y);
  const z = Number(position.z);
  if (![x, y, z].every(Number.isFinite)) {
    console.error(`[cfrp] ${what}: position is not finite (${x}, ${y}, ${z})`);
    return null;
  }
  const h = Number.isFinite(Number(heading)) ? Number(heading) : 0;
  const sp = cleanSpace(space);
  const order = [preferredShape, ...SPAWN_SHAPES.map((_s, i) => i).filter((i) => i !== preferredShape)];
  const failures: string[] = [];
  for (const base of bases) {
    for (const i of order) {
      const shape = SPAWN_SHAPES[i]!;
      try {
        const npc = Npc.spawn(...shape.build(base, x, y, z, h, sp));
        if (npc) {
          if (i !== preferredShape) console.log(`[cfrp] Npc.spawn works with (${shape.name}); using that from now on`);
          preferredShape = i;
          if (failures.length && SPAWN_DEBUG) console.log(`[cfrp] ${what}: spawned from ${baseName(base)} with (${shape.name}) after: ${failures.join("; ")}`);
          return npc;
        }
        failures.push(`${baseName(base)} (${shape.name}) returned null`);
        break; // the call was taken: a leveled list rolled empty, so try the next base
      } catch (error) {
        if (!fullErrorLogged) {
          fullErrorLogged = true;
          const args = shape.build(base, x, y, z, h, sp);
          console.error(`[cfrp] Npc.spawn full error (logged once): ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
          console.error(`[cfrp] Npc.spawn arguments were: ${describeArgs(args)}`);
        }
        failures.push(`${baseName(base)} (${shape.name}): ${String(error).replace(/^TypeError: /, "").slice(0, 60)}`);
      }
    }
  }
  if (!spawnFailLogged.has(what)) {
    spawnFailLogged.add(what);
    console.error(`[cfrp] ${what}: nothing would spawn. Tried: ${failures.join(" | ")}`);
  }
  return null;
}

export function teleportTo(player: Player, location: WorldLocation): boolean {
  if ("interiorCell" in location.space) {
    return player.teleport(toVector(location), location.heading, { interiorCell: location.space.interiorCell });
  }
  return player.teleport(toVector(location), location.heading, { worldSpace: location.space.worldSpace });
}

// ---------------------------------------------------------------------------------------------
// Ground check: after a spawn teleport the client raycasts for the floor under the spot and the
// server lifts the player onto it, so a spot a little off in height never drops anyone under the
// world. Each check is used once and may only move the player vertically, at the spot it named.
// ---------------------------------------------------------------------------------------------

const GROUND_SEARCH_UP = 600;
const GROUND_MAX_LIFT = 4000;
/** Staff flying with /noclip (kept unhurtable while they fly). */
const noclipOn = new Set<number>();
let equipTimer: ReturnType<typeof setInterval> | null = null;
/** Staff spectating: where they were before, to go back to. */
const spectating = new Map<number, WorldLocation>();

export function staffToggles(id: number): { noclip: boolean; god: boolean; spectating: boolean } {
  return { noclip: noclipOn.has(id), god: godMode.has(id), spectating: spectating.has(id) };
}
const pendingGround = new Map<number, { token: number; x: number; y: number; z: number; space: WorldLocation["space"]; at: number; quiet: boolean }>();
let groundToken = 1;

export function groundCheck(session: Session, location: WorldLocation, quiet = true): void {
  const { x, y, z } = location.position;
  const token = groundToken++;
  pendingGround.set(session.id, { token, x, y, z, space: location.space, at: Date.now(), quiet });
  // Give the game a moment to load the cell before the client starts looking.
  setTimeout(() => {
    const again = getSessionById(session.id);
    if (again && pendingGround.get(session.id)?.token === token) send(again.player, "cfrp:groundcheck", { token, x, y, z: z + GROUND_SEARCH_UP });
  }, 1500);
}

/** /unstuck in the world: look for the floor above and below where they stand. */
export function groundCheckHere(session: Session): void {
  const at = session.player.position;
  const raw = session.player.getSpace();
  const space = cleanSpace((raw ?? { worldSpace: COMMONWEALTH }) as WorldLocation["space"]);
  groundCheck(session, { position: { x: at.x, y: at.y, z: at.z }, heading: session.player.heading, space, estimated: false }, false);
}

/** Players an admin froze (/freeze). Lives here so the spawn and /unstuck code can respect it. */
export const adminFrozen = new Set<number>();
/** Players held by a staff warning lock screen until they accept it (server/reports.ts). */
export const warnLocked = new Set<number>();

/** True when nothing we know of should be holding this player in place. */
function shouldBeFree(session: Session): boolean {
  return session.characterLoaded && session.cuffedBy === null && !session.downed && !adminFrozen.has(session.id) && !warnLocked.has(session.id);
}

/** Holds a player for a warning lock (frozen and unhurtable), or lets go, respecting cuffs and /freeze. */
export function setWarnHold(session: Session, on: boolean): void {
  if (on) warnLocked.add(session.id);
  else warnLocked.delete(session.id);
  try {
    if (!session.downed) session.player.setRestrained(on || session.cuffedBy !== null || adminFrozen.has(session.id));
  } catch {
    /* gone */
  }
  applyInvulnerable(session.player);
}

/** Lets go of a player who is held in place for no reason (lobby hold that never cleared, a stale freeze). */
export function releaseIfStuck(session: Session, why: string): boolean {
  if (!shouldBeFree(session)) return false;
  try {
    const held = (session.player as unknown as { isRestrained?: boolean }).isRestrained;
    session.player.setRestrained(false);
    session.player.setCollision(true);
    if (held) console.log(`[cfrp] ${session.player.nickname}: was held in place with no reason (${why}); let go`);
    return held === true;
  } catch (error) {
    console.error(`[cfrp] releasing ${session.player.nickname} failed: ${String(error)}`);
    return false;
  }
}

handleClient("cfrp:held", 3000, (session) => {
  if (releaseIfStuck(session, "client report")) return;
  if (shouldBeFree(session)) {
    session.player.setRestrained(false);
    console.log(`[cfrp] ${session.player.nickname}: client reported being held; sent a release`);
  }
});

handleClient("cfrp:ground", 300, (session, payload) => {
  const data = asObject(payload);
  const check = pendingGround.get(session.id);
  if (!data || !check || data["token"] !== check.token) return;
  pendingGround.delete(session.id);
  const z = data["z"];
  if (typeof z !== "number" || !Number.isFinite(z)) {
    if (!check.quiet) notify(session.player, "Couldn't find solid ground here. Staff can move you, or try /charselect.", "warning");
    return;
  }
  const ground = z + 25;
  if (Math.abs(ground - check.z) > GROUND_MAX_LIFT) return;
  const here = session.player.position;
  const offSpot = Math.hypot(here.x - check.x, here.y - check.y) > 600;
  if (offSpot && check.quiet) return; // they already walked away
  // Only lift when they are below the floor or well off it.
  if (here.z > ground - 40 && here.z < ground + 120) return;
  const space = check.space;
  const target = new Vector3(check.x, check.y, ground);
  const ok = "interiorCell" in space
    ? session.player.teleport(target, session.player.heading, { interiorCell: space.interiorCell }, { loadScreen: false })
    : session.player.teleport(target, session.player.heading, { worldSpace: space.worldSpace }, { loadScreen: false });
  console.log(`[cfrp] ground check: ${session.player.nickname} at z ${Math.round(here.z)}, floor ${Math.round(z)} -> moved ${ok ? "ok" : "FAILED"}`);
  if (!check.quiet) notify(session.player, "Put you back on solid ground.", "info");
});

/** The main hub: where new characters and "Diamond City" choices appear. */
export const HUB_SPAWN_KEY = "spawn.diamondcity";

export function locationOrSpawn(key: string): WorldLocation {
  return resolveLocation(key) ?? resolveLocation(HUB_SPAWN_KEY) ?? resolveLocation("spawn.sanctuary") ?? (LOCATIONS["spawn.sanctuary"] as WorldLocation);
}

/** Finds a player by server id, or by unique (partial) character name / nickname. */
export function findPlayer(query: string | undefined, includeLobby = false): { player: Player } | { error: string } {
  if (!query) return { error: "Name a player by id or name." };
  const pool = includeLobby ? everySession() : allSessions();
  if (/^\d+$/.test(query)) {
    const byId = Player.getById(Number(query));
    return byId && pool.some((s) => s.id === byId.id) ? { player: byId } : { error: `No player with id ${query}.` };
  }
  const needle = query.toLowerCase();
  const matches = pool.filter(
    (s) => s.record.characterName.toLowerCase().includes(needle) || s.player.nickname.toLowerCase().includes(needle),
  );
  if (matches.length === 1 && matches[0]) return { player: matches[0].player };
  if (matches.length === 0) return { error: `Nobody matches "${query}".` };
  return { error: `"${query}" matches ${matches.length} players; use their id (/id ${query}).` };
}

// ---------------------------------------------------------------------------------------------
// Caps (only after playerCharacterLoad)
// ---------------------------------------------------------------------------------------------

export function getCaps(session: Session): number {
  return session.characterLoaded ? session.player.getCaps() : 0;
}

export function giveCaps(session: Session, amount: number): boolean {
  if (!session.characterLoaded || amount <= 0) return false;
  const next = Math.min(1000000, session.player.getCaps() + Math.floor(amount));
  const ok = session.player.setCaps(next);
  if (ok) markAccountDirty(session.accountId);
  return ok;
}

export function takeCaps(session: Session, amount: number): boolean {
  if (!session.characterLoaded || amount <= 0) return amount === 0;
  const current = session.player.getCaps();
  if (current < amount) return false;
  const ok = session.player.setCaps(current - Math.floor(amount));
  if (ok) markAccountDirty(session.accountId);
  return ok;
}

// ---------------------------------------------------------------------------------------------
// Profile and nametag
// ---------------------------------------------------------------------------------------------

export function factionOf(session: Session) {
  return FACTIONS[session.record.faction];
}

export function isLawman(session: Session): boolean {
  return factionOf(session).side === "lawman";
}

/** Lawman who may use police powers right now (on duty, or a faction that needs no duty). */
export function hasPolicePowers(session: Session): boolean {
  const faction = factionOf(session);
  return faction.side === "lawman" && (!faction.requiresDuty || session.onDuty);
}

export function rankTitle(session: Session): string {
  const faction = factionOf(session);
  const rank = faction.ranks[Math.min(session.record.rank, faction.ranks.length - 1)];
  return rank?.title ?? "Member";
}

// ---------------------------------------------------------------------------------------------
// Gangs: server/gangs.ts registers itself here (it imports this module, never the other way)
// ---------------------------------------------------------------------------------------------

export interface GangHooks {
  /** The character's gang as the profile and nametag show it. */
  info(characterKey: string): { id: string; name: string; tag: string; color: string; rankTitle: string } | null;
  /** The interaction wheel offers "Invite to gang" from actor to target. */
  canInvite(actor: Session, target: Session): boolean;
  /** Sends the invite; returns a refusal or null. */
  invite(actor: Session, target: Session): string | null;
}

let gangHooks: GangHooks | null = null;

export function setGangHooks(hooks: GangHooks): void {
  gangHooks = hooks;
}

export function gangInfo(session: Session): ReturnType<GangHooks["info"]> {
  if (!gangHooks || !session.characterLoaded) return null;
  try {
    return gangHooks.info(session.characterKey);
  } catch {
    return null;
  }
}

export function gangCanInvite(actor: Session, target: Session): boolean {
  return gangHooks?.canInvite(actor, target) ?? false;
}

export function gangInvite(actor: Session, target: Session): string | null {
  return gangHooks ? gangHooks.invite(actor, target) : "Gangs are not running.";
}

export function buildProfile(session: Session): ProfileDTO {
  const faction = factionOf(session);
  const bounty = getBounty(session.characterKey);
  return {
    serverId: session.id,
    characterName: session.record.characterName,
    accountTag: session.accountId.slice(-6).toUpperCase(),
    faction: faction.id,
    factionName: faction.name,
    factionTag: faction.shortTag,
    side: faction.side,
    rank: session.record.rank,
    rankTitle: rankTitle(session),
    onDuty: session.onDuty,
    caps: getCaps(session),
    bounty: bounty?.amount ?? 0,
    cuffed: session.cuffedBy !== null,
    jailedForSeconds: Math.ceil(session.record.jailSecondsRemaining),
    radioChannel: session.radioChannel,
    radioChannels: [
      ...RADIO_CHANNELS.filter((c) => faction.radioChannels.includes(c.id)).map((c) => ({ id: c.id, label: c.label })),
      ...(() => {
        const gang = gangInfo(session);
        return gang ? [{ id: `gang_${gang.id}`, label: `${gang.name} Band` }] : [];
      })(),
    ],
    theme: session.record.theme,
    isAdmin: isStaff(session.accountId, session.player.discordId),
    stats: { ...session.record.stats },
    careerTitle: careerTitleFor(session.record),
    gang: gangInfo(session),
    wasteland: wastelandOf(session),
  };
}

/** The Wasteland level for the profile (server/levels.ts awards the XP). */
export function wastelandOf(session: Session): WastelandDTO {
  const xp = session.record.wasteland?.xp ?? 0;
  const p = levelProgress(xp);
  const next = levelUnlocks().find((u) => u.level > p.level) ?? null;
  return { level: p.level, xp, into: p.into, needed: p.needed, max: p.max, next };
}

export function pushProfile(player: Player): void {
  const session = sessions.get(player.id);
  if (session) send(player, "cfrp:profile", buildProfile(session));
}

export function refreshNametag(session: Session): void {
  const faction = factionOf(session);
  const status = session.downed ? " [DOWN]" : session.cuffedBy !== null ? " [CUFFED]" : "";
  const duty = faction.side === "lawman" && session.onDuty ? ` [${faction.shortTag}]` : "";
  const gang = gangInfo(session);
  const crew = gang && !duty ? ` [${gang.tag}]` : "";
  // One nametag text for everyone (the game has no per-viewer one): strangers by default; the client
  // adds the real name above it for players who know them (client/names.ts).
  const shown = NAMES.enabled ? NAMES.strangerLabel : session.record.characterName;
  session.player.setNametagText(`${shown}${duty}${crew}${status}`.slice(0, 60));
  const civilian = FACTIONS.civilian.nametagColor;
  const color = faction.side === "lawman" && !session.onDuty ? civilian : faction.nametagColor;
  session.player.setNametagColor(color);
}

// ---------------------------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------------------------

/** Copies the live character and position into the account record. */
/**
 * Remembers what the character wears and holds. The game's character document keeps the items but
 * not which are worn, so without this everyone came back in their underwear with their clothes
 * in the bag. An empty reading (a player who already left) never overwrites a good one.
 */
export function captureEquipment(session: Session): void {
  if (!session.characterLoaded) return;
  if (!equipmentGuards.every((guard) => guard(session))) return;
  try {
    const outfit = session.player.getOutfit();
    const weapon = session.player.getWeapon();
    const eq = session.record.equipment;
    if (Date.now() < session.equipSettleUntil) return;
    // A reading with nothing but the Pip-Boy is what a player looks like mid-load: keep the last real one.
    const real = Array.isArray(outfit) ? outfit.filter((p) => p.form !== FORMS.PIPBOY) : [];
    if (real.length > 0) eq.outfit = outfit.slice(0, 32).map((p) => ({ form: p.form, mods: [...(p.mods ?? [])].slice(0, 8) }));
    if (weapon && weapon.form > 0) eq.weapon = weapon.form;
  } catch {
    /* not reported yet, or gone */
  }
}

// Going down is when people rage-quit: take a fresh reading of their gear right then.
Events.onLocal("cfrp:downed", (...args: unknown[]) => {
  const s = typeof args[0] === "number" ? sessions.get(args[0]) : undefined;
  if (s) captureEquipment(s);
});

/** How many saved clothing pieces they carry but are not wearing. */
function missingEquipment(session: Session): number {
  try {
    const on = new Set((session.player.getOutfit() ?? []).map((p) => p.form));
    return session.record.equipment.outfit.filter((p) => !on.has(p.form) && session.player.getItemCount(p.form) > 0).length;
  } catch {
    return 1;
  }
}

/** Puts saved clothes and weapon back on: only items they actually carry, so nothing is created. */
export function restoreEquipment(session: Session): number {
  const { player } = session;
  const eq = session.record.equipment;
  let worn = 0;
  for (const piece of eq.outfit) {
    try {
      if (player.getItemCount(piece.form) > 0 && player.equipItem(piece.form)) worn++;
    } catch {
      /* the game refused this one */
    }
  }
  try {
    if (eq.weapon && player.getItemCount(eq.weapon) > 0) player.equipItem(eq.weapon);
  } catch {
    /* fine */
  }
  return worn;
}

export function snapshot(session: Session): void {
  if (!session.characterLoaded) return;
  captureEquipment(session);
  const character = session.player.getCharacter();
  if (character) session.record.character = character;
  if (snapshotGuards.every((guard) => guard(session))) {
    const { x, y, z } = session.player.position;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      const space = session.player.getSpace();
      session.record.lastPosition = {
        position: { x, y, z },
        heading: session.player.heading,
        space: space ? { worldSpace: space.worldSpace, interiorCell: space.interiorCell } : null,
      };
    }
  }
  markAccountDirty(session.accountId);
}

export function snapshotAll(): void {
  for (const session of sessions.values()) snapshot(session);
}

/** Saves the account file right away (character switches, creation). */
export function saveNow(session: Session): void {
  void saveAccount(session.accountId);
}

// ---------------------------------------------------------------------------------------------
// Connection flow
// ---------------------------------------------------------------------------------------------

/** Every kick goes through here, so the server log always says who and why. */
export function kickPlayer(player: Player, reason: string): void {
  console.warn(`[cfrp] join: kicking ${player.nickname} (id ${player.id}): ${reason}`);
  player.kick(reason);
}

function refuse(connection: PendingConnection, reason: string): void {
  console.warn(`[cfrp] join: refused ${connection.nickname}: ${reason}`);
  connection.reject(reason);
}

Events.on("playerConnecting", (connection: PendingConnection) => {
  console.log(`[cfrp] join: ${connection.nickname} is connecting`);
  if (!isStorageReady()) {
    refuse(connection, `${SERVER_BRAND} is still starting up. Try again in a minute.`);
    return;
  }
  if (!isValidAccountId(connection.accountId)) {
    refuse(connection, "Your account could not be verified. Restart the game and try again.");
    return;
  }
  const ban = getBan(connection.accountId);
  if (ban) {
    refuse(connection, `You are banned from ${SERVER_BRAND}: ${ban.reason || "no reason given"}`);
    return;
  }
  console.log(`[cfrp] join: ${connection.nickname} accepted`);
});

function newSession(player: Player, account: AccountRecord): Session {
  return {
    player,
    id: player.id,
    accountId: player.accountId,
    account,
    accountLoaded: false,
    authenticated: false,
    record: lobbyPlaceholder(player.nickname),
    characterKey: characterKey(player.accountId, "c0"),
    spawned: false,
    gameLoaded: false,
    characterLoaded: false,
    stage: "select",
    pendingCharacterId: null,
    creatingId: null,
    lastHurtAt: 0,
    onDuty: false,
    cuffedBy: null,
    downed: false,
    safeZone: null,
    radioChannel: null,
    radioTalking: false,
    activeFenceId: null,
    throttle: new Map(),
    uiReady: false,
    lastActiveAt: 0,
    equipSettleUntil: 0,
  };
}

Events.on("playerConnect", (player: Player) => {
  console.log(`[cfrp] join: ${player.nickname} (id ${player.id}) connected, loading account`);
  if (!isValidAccountId(player.accountId)) {
    kickPlayer(player, "Account verification failed.");
    return;
  }
  // The session starts at once with an empty account; the saved one follows from storage.
  const session = newSession(player, placeholderAccount(player.accountId, player.nickname));
  sessions.set(player.id, session);
  void fetchAccount(session, false);
});

/** Loads the saved account in the background and hands the session on when it arrives. */
async function fetchAccount(session: Session, adopting: boolean): Promise<void> {
  const { player } = session;
  let account: AccountRecord;
  try {
    account = await loadAccount(player.accountId, player.nickname);
  } catch (error) {
    console.error(`[cfrp] could not load ${player.nickname}: ${String(error)}`);
    if (sessions.get(player.id) === session) kickPlayer(player, "Your characters could not be loaded. Please reconnect in a minute.");
    return;
  }
  if (sessions.get(player.id) !== session) {
    void releaseAccount(player.accountId); // they left while it loaded
    return;
  }
  session.account = account;
  session.accountLoaded = true;
  console.log(`[cfrp] join: ${player.nickname} account loaded (${account.characters.length} character(s))`);
  if (adopting) {
    const live = account.onlineCharacterId ? account.characters.find((c) => c.id === account.onlineCharacterId) ?? null : null;
    if (live && session.gameLoaded) {
      session.authenticated = true; // they logged in before the reload
      characterFlow?.onAdopt(session, live);
    } else {
      characterFlow?.onLobby(session);
    }
    console.log(`[cfrp] adopted ${player.nickname} after a resource reload (${live ? live.characterName : "character screen"})`);
    return;
  }
  account.onlineCharacterId = null; // a fresh connection always starts on the character screen
  console.log(`[cfrp] ${player.nickname} connected as #${player.id} (${account.characters.length} character(s))`);
  characterFlow?.onAccountLoaded(session);
}

/**
 * Every character needs the Pip-Boy item on their wrist: the game's Pip-Boy menu (TAB) is built
 * around it and breaks without it. Characters made before this fix had their inventory cleared,
 * Pip-Boy included, so it is put back (and worn) on every spawn.
 */
export function ensurePipBoy(player: Player): void {
  try {
    if (player.getItemCount(FORMS.PIPBOY) < 1) {
      player.giveItem(FORMS.PIPBOY, 1);
      console.log(`[cfrp] gave ${player.nickname} their Pip-Boy back`);
    }
    player.equipItem(FORMS.PIPBOY);
  } catch (error) {
    console.warn(`[cfrp] Pip-Boy check for ${player.nickname} failed: ${String(error)}`);
  }
}

/**
 * Holds the player at GAMEPLAY.difficulty. Leaving Survival stops the game's own Survival quest in
 * their game, which ends its hunger, thirst, sleep and illness effects: only ours remain.
 */
function applyDifficulty(player: Player): void {
  try {
    player.setDifficulty(GAMEPLAY.difficulty);
  } catch (error) {
    console.warn(`[cfrp] setDifficulty(${GAMEPLAY.difficulty}) for ${player.nickname} failed: ${String(error)}`);
  }
}

setInterval(() => {
  for (const session of sessions.values()) if (session.characterLoaded) applyDifficulty(session.player);
}, Math.max(1, GAMEPLAY.difficultyRecheckMinutes) * 60_000);

export function applyPerSpawnRules(session: Session): void {
  const { player } = session;
  ensurePipBoy(player);
  applyDifficulty(player);
  Voice.setPlayerMuted(player, false);
  Voice.setPlayerTier(player, 1);
  player.setNametagVisible(true);
  refreshNametag(session);
}

Events.on("playerReady", (player: Player) => {
  const session = sessions.get(player.id);
  {
    const s0 = sessions.get(player.id);
    if (s0 && !s0.spawned) console.log(`[cfrp] join: ${player.nickname} is in the world (playerReady), opening the character screen`);
    else if (!s0) console.warn(`[cfrp] join: playerReady for ${player.nickname} (id ${player.id}) with no session`);
  }
  if (!sawPlayer) {
    sawPlayer = true;
    if (!worldReady) markWorldReady(`first player in the world, id ${player.id}`);
    else for (const fn of firstPlayerHooks.splice(0)) {
      try {
        fn();
      } catch (error) {
        console.error(`[cfrp] first-player hook: ${String(error)}`);
      }
    }
    firstPlayerHooks.length = 0;
  }
  if (!session) return;
  if (session.characterLoaded) applyPerSpawnRules(session);
  if (session.spawned) {
    // playerReady also fires on every respawn
    if (!session.characterLoaded) characterFlow?.onLobbyRespawn(session);
    return;
  }
  session.spawned = true;
  chatTo(player, `Welcome to ${SERVER_BRAND}, a ${COMMUNITY_NAME} community.`, CHAT_COLORS.amber, SERVER_BRAND);
  characterFlow?.onLobby(session);
});

function savedPlacement(record: CharacterRecord): WorldLocation | null {
  const saved = record.lastPosition;
  if (!saved) return null;
  const space =
    saved.space && saved.space.interiorCell !== 0
      ? { interiorCell: saved.space.interiorCell }
      : { worldSpace: saved.space?.worldSpace || 0x3c };
  return { position: saved.position, heading: saved.heading, space };
}

function nearestClinic(record: CharacterRecord): { name: string; fee: number; location: WorldLocation } {
  const from = record.lastPosition?.position;
  let best: { name: string; fee: number; location: WorldLocation; d: number } | null = null;
  for (const clinic of CLINICS) {
    const location = resolveLocation(clinic.locationKey);
    if (!location) continue;
    const d = from
      ? Math.hypot(location.position.x - from.x, location.position.y - from.y, location.position.z - from.z)
      : 0;
    if (!best || d < best.d) best = { name: clinic.name, fee: clinic.fee, location, d };
  }
  return best ?? { name: "the clinic", fee: 0, location: locationOrSpawn(HUB_SPAWN_KEY) };
}

/** What waking at a clinic costs this character (before any combat-log penalty). */
export function clinicFeeFor(record: CharacterRecord, clinicFee: number, byPlayer: boolean): number {
  const level = levelForXp(record.wasteland?.xp ?? 0);
  if (level < MEDICAL.clinicFreeBelowLevel) return 0;
  const scaled = Math.min(clinicFee, (level - MEDICAL.clinicFreeBelowLevel + 1) * MEDICAL.clinicPerLevel);
  return Math.round(byPlayer ? scaled : scaled * MEDICAL.clinicNpcShare);
}

/** Puts a character that just entered the world where it belongs: jail, then clinic, then where it left, then the spawn. */
export function placeCharacter(session: Session): void {
  const { player, record } = session;
  if (record.jailSecondsRemaining > 0) {
    teleportTo(player, locationOrSpawn(JAIL.cellKey));
  } else if (record.pendingClinic) {
    const clinic = nearestClinic(record);
    record.pendingClinic = false;
    teleportTo(player, clinic.location);
    const fee = Math.min(player.getCaps(), clinicFeeFor(record, clinic.fee, true) + MEDICAL.combatLogPenalty);
    if (fee > 0) player.setCaps(player.getCaps() - fee);
    notify(player, `You left while bleeding out and woke up at ${clinic.name}. Treatment cost ${fee} caps.`, "warning");
  } else {
    const last = record.spawnPreference === "last" ? savedPlacement(record) : null;
    const spot = last ?? locationOrSpawn(HUB_SPAWN_KEY);
    teleportTo(player, spot);
    groundCheck(session, spot);
  }
}

/**
 * Makes `record` the session's live character. The caller has already applied the game document;
 * this flips the session into the world and runs every module's hooks.
 */
export function activateCharacter(session: Session, record: CharacterRecord): void {
  session.record = record;
  session.characterKey = characterKey(session.accountId, record.id);
  session.stage = "world";
  session.creatingId = null;
  session.pendingCharacterId = null;
  session.account.lastCharacterId = record.id;
  session.account.onlineCharacterId = record.id;
  record.lastPlayedAt = Date.now();
  session.characterLoaded = true;
  markAccountDirty(session.accountId);
  applyPerSpawnRules(session);
  if (record.equipment.outfit.length > 0 || record.equipment.weapon) {
    // Their game loads the inventory a little after they appear, and sometimes takes clothes off
    // while it does: keep putting the saved pieces back until all of them are on.
    session.equipSettleUntil = Date.now() + 35000;
    restoreEquipment(session);
    const id = session.id;
    const key = session.characterKey;
    let reported = false;
    for (const delay of [1500, 4000, 8000, 14000, 22000, 32000]) {
      setTimeout(() => {
        const again = sessions.get(id);
        if (!again?.characterLoaded || again.characterKey !== key) return;
        const missing = missingEquipment(again);
        if (missing === 0) {
          again.equipSettleUntil = 0;
          return;
        }
        const worn = restoreEquipment(again);
        if (worn > 0 && !reported) {
          reported = true;
          console.log(`[cfrp] ${again.player.nickname}: put ${worn} worn piece(s) back on (+${delay}ms)`);
        }
        if (delay === 32000) {
          again.equipSettleUntil = 0;
          const still = missingEquipment(again);
          if (still > 0) console.warn(`[cfrp] ${again.player.nickname}: ${still} saved piece(s) could not be put back on (not in their inventory?)`);
        }
      }, delay);
    }
  }
  runHooks(characterLoadedHooks, session, "characterLoaded");
  refreshNametag(session);
  pushProfile(session.player);
  // The lobby hold is let go before the teleport; make sure it is still off once they are in.
  const heldId = session.id;
  const heldKey = session.characterKey;
  for (const delay of [1500, 5000]) {
    setTimeout(() => {
      const again = sessions.get(heldId);
      if (again?.characterLoaded && again.characterKey === heldKey) releaseIfStuck(again, `spawn +${delay}ms`);
    }, delay);
  }
}

/** Takes the current character out of the world (character switch). The player stays connected. */
export function deactivateCharacter(session: Session): void {
  if (!session.characterLoaded) return;
  runHooks(disconnectHooks, session, "disconnect");
  snapshot(session);
  session.characterLoaded = false;
  session.onDuty = false;
  session.cuffedBy = null;
  session.downed = false;
  session.radioChannel = null;
  session.radioTalking = false;
  session.activeFenceId = null;
  session.account.onlineCharacterId = null;
  audit("character", `${session.accountId} left the world as "${session.record.characterName}" (${session.record.id})`);
  session.record = lobbyPlaceholder(session.player.nickname);
  session.characterKey = characterKey(session.accountId, "c0");
  void saveAccount(session.accountId);
}

Events.on("playerCharacterLoad", (player: Player) => {
  const session = sessions.get(player.id);
  console.log(`[cfrp] join: ${player.nickname} character loaded in game${session ? "" : " (no session!)"}`);
  if (!session) return;
  session.gameLoaded = true;
  characterFlow?.onGameLoaded(session);
});

Events.on("playerDisconnect", (player: Player) => {
  const session = sessions.get(player.id);
  if (!session) {
    console.log(`[cfrp] ${player.nickname} (id ${player.id}) disconnected before their session started`);
    return;
  }
  if (!session.characterLoaded) console.log(`[cfrp] ${player.nickname} disconnected during join (account ${session.accountLoaded ? "loaded" : "not loaded yet"}, in world: ${session.spawned})`);
  if (session.characterLoaded) {
    runHooks(disconnectHooks, session, "disconnect");
    snapshot(session);
  }
  sessions.delete(player.id);
  if (session.accountLoaded) {
    session.account.onlineCharacterId = null;
    void releaseAccount(session.accountId);
  }
  console.log(`[cfrp] ${player.nickname} (${session.characterLoaded ? session.record.characterName : "character screen"}) disconnected; saved`);
});

// ---------------------------------------------------------------------------------------------
// No fast travel
// ---------------------------------------------------------------------------------------------

Events.on("playerFastTravel", (player: Player) => {
  if (!GAMEPLAY.blockFastTravel) return true;
  send(player, "cfrp:fasttravel:blocked", null);
  chatTo(player, "Fast travel is disabled in the Commonwealth Frontier. Walk, ride a caravan, or hitch a vertibird.", CHAT_COLORS.warning, SERVER_BRAND);
  return false;
});

// ---------------------------------------------------------------------------------------------
// Safe zones
// ---------------------------------------------------------------------------------------------

const safeZoneIds = new Map<number, string>();

export function isInSafeZone(player: Player): boolean {
  return (sessions.get(player.id)?.safeZone ?? null) !== null;
}

function createSafeZones(): void {
  for (const zone of SAFE_ZONES) {
    const location = resolveLocation(zone.locationKey);
    if (!location) {
      console.warn(`[cfrp] safe zone ${zone.id}: unknown location ${zone.locationKey}`);
      continue;
    }
    try {
      const id = Zone.create({
        center: toVector(location),
        radius: zone.radius,
        ...(zone.height !== undefined ? { height: zone.height } : {}),
        name: `cfrp:safe:${zone.id}`,
        space: location.space,
      });
      safeZoneIds.set(id, zone.name);
    } catch (error) {
      console.error(`[cfrp] safe zone ${zone.id} not created: ${String(error)}`);
    }
  }
}

function removeSafeZones(): void {
  for (const id of safeZoneIds.keys()) Zone.remove(id);
  safeZoneIds.clear();
}

Events.on("zoneEnter", (player: Player, zone: number) => {
  const name = safeZoneIds.get(zone);
  const session = sessions.get(player.id);
  if (name === undefined || !session) return;
  session.safeZone = name;
  if (!session.downed) player.setWeaponDrawn(false);
  send(player, "cfrp:safezone", { inside: true, name });
});

Events.on("zoneLeave", (player: Player, zone: number) => {
  const name = safeZoneIds.get(zone);
  const session = sessions.get(player.id);
  if (name === undefined || !session || session.safeZone !== name) return;
  session.safeZone = null;
  if (!session.downed) player.setWeaponDrawn(null);
  send(player, "cfrp:safezone", { inside: false, name: null });
});

// ---------------------------------------------------------------------------------------------
// RP chat
// ---------------------------------------------------------------------------------------------

export function sendLocal(origin: Player, range: number, text: string, color: number, author?: string): void {
  chatTo(origin, text, color, author);
  for (const listener of Player.getInRange(origin, range, { limit: 128 })) {
    if (sessions.get(listener.id)?.characterLoaded === true) chatTo(listener, text, color, author);
  }
}

/**
 * Floats a /me or /do line over the speaker's head, for them and players in range. Drawn by the
 * game itself (server/worldtext.ts), one label set per listener so each sees the names they know.
 */
function overhead(origin: Player, range: number, kind: "me" | "do", text: string): void {
  const viewers: Session[] = [];
  const self = sessions.get(origin.id);
  if (self?.characterLoaded) viewers.push(self);
  for (const listener of Player.getInRange(origin, range, { limit: 128 })) {
    const s = sessions.get(listener.id);
    if (s?.characterLoaded === true && s.id !== origin.id) viewers.push(s);
  }
  overheadLine(origin, viewers, range, kind, text);
}

// The page announces itself once loaded (often on the character screen, before handleClient would
// accept events): from then on notices are toasts only, not chat lines.
Events.onClient("cfrp:ui:ready", (player: Player) => {
  if (!(player instanceof Player)) return;
  const session = sessions.get(player.id);
  if (session) session.uiReady = true;
});

Events.on("playerChat", (player: Player, text: string) => {
  const chatter = sessions.get(player.id);
  if (chatter) chatter.lastActiveAt = Date.now();
  const session = sessions.get(player.id);
  if (!session || !session.characterLoaded || text.startsWith("/")) return false;
  const clean = asText(text, 256);
  if (!clean) return false;
  sendLocal(player, RANGES.say, `${who(session)} says: ${clean}`, CHAT_COLORS.say);
  return false; // never broadcast server-wide: in-character speech is proximity only
});

function joinArgs(args: string[], from = 0): string | null {
  return asText(args.slice(from).join(" "), 256);
}

// ---------------------------------------------------------------------------------------------
// Name recognition (server/names.ts): introductions, and the names each client draws over nametags.
// ---------------------------------------------------------------------------------------------

setNameLookup({
  byId: (id) => sessions.get(id) ?? null,
  all: () => [...sessions.values()],
  faction: (s) => factionOf(s),
  gang: (s) => gangInfo(s),
});

/** Tells one client which of the players around know-by-name (drawn above their nametags). */
export function pushNames(viewer: Session): void {
  if (!viewer.characterLoaded || !NAMES.enabled) return;
  send(viewer.player, "cfrp:names", { known: knownPresent(viewer) });
}

let namesTimer: ReturnType<typeof setTimeout> | null = null;
/** Everyone, soon (batched: arrivals at a restart send once). */
export function pushNamesAll(): void {
  if (namesTimer !== null) return;
  namesTimer = setTimeout(() => {
    namesTimer = null;
    for (const s of sessions.values()) pushNames(s);
  }, 1500);
}

/** actor tells target their name. */
export function introduceTo(actor: Session, target: Session): boolean {
  if (actor.id === target.id) return false;
  const fresh = learn(target, actor);
  if (fresh) {
    chatTo(target.player, `The stranger introduces themselves: "${actor.record.characterName}."`, CHAT_COLORS.me);
    send(target.player, "cfrp:label", { serverId: actor.id, text: actor.record.characterName, durationMs: 6000, color: 0xffb0ffb0 });
    pushNames(target);
  }
  return fresh;
}

addCharacterLoadedHook(() => pushNamesAll());
addDisconnectHook(() => pushNamesAll());

export function init(router: CommandRouter): void {
  router.register({
    name: "introduce",
    aliases: ["intro"],
    usage: "/introduce [id]",
    description: "Tell people your name: everyone close by, or one person. Until then you're a Stranger to them.",
    category: "Roleplay",
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const me = sessions.get(player.id);
      if (!me?.characterLoaded) return;
      if (!NAMES.enabled) return notify(player, "Everyone already sees your name on this server.", "info");
      let targets: Session[] = [];
      if (args[0]) {
        const found = findPlayer(args[0], true);
        if ("error" in found) return notify(player, found.error, "warning");
        const t = sessions.get(found.player.id);
        if (!t?.characterLoaded || t.id === me.id) return notify(player, "Pick someone else.", "warning");
        if (!isNear(player, found.player, NAMES.introduceRange)) return notify(player, "Get closer to introduce yourself.", "warning");
        targets = [t];
      } else {
        targets = Player.getInRange(player, NAMES.introduceRange, { limit: 32 })
          .map((p) => sessions.get(p.id))
          .filter((t): t is Session => !!t && t.characterLoaded && t.id !== me.id);
      }
      if (targets.length === 0) return notify(player, "Nobody close enough to hear you.", "info");
      const told = targets.filter((t) => introduceTo(me, t));
      overhead(player, NAMES.introduceRange, "me", `${who(me)} introduces themselves.`);
      notify(player, told.length ? `You told ${told.length === 1 ? who(told[0]!) : `${told.length} people`} your name.` : "They already know your name.", "info");
    },
  });

  router.register({
    name: "me",
    usage: "/me <action>",
    description: "Describe what your character does.",
    category: "Roleplay",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const text = joinArgs(args);
      if (!text) return chatTo(player, "Usage: /me <action>", CHAT_COLORS.warning);
      overhead(player, RANGES.me, "me", `${who(getSession(player))} ${text}`);
      if (OVERHEAD.alsoInChat) sendLocal(player, RANGES.me, `* ${who(getSession(player))} ${text}`, CHAT_COLORS.me);
    },
  });

  router.register({
    name: "do",
    usage: "/do <description>",
    description: "Describe the scene or an outcome.",
    category: "Roleplay",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const text = joinArgs(args);
      if (!text) return chatTo(player, "Usage: /do <description>", CHAT_COLORS.warning);
      overhead(player, RANGES.do, "do", text);
      if (OVERHEAD.alsoInChat) sendLocal(player, RANGES.do, `* ${text} (( ${who(getSession(player))} ))`, CHAT_COLORS.do);
    },
  });

  router.register({
    name: "ooc",
    aliases: ["o"],
    usage: "/ooc <message>",
    description: "Global out-of-character chat.",
    category: "Roleplay",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const text = joinArgs(args);
      if (!text) return chatTo(player, "Usage: /ooc <message>", CHAT_COLORS.warning);
      Chat.sendToAll(`(( ${player.nickname} [#${player.id}]: ${text} ))`, { color: CHAT_COLORS.ooc, author: "OOC" });
    },
  });

  router.register({
    name: "b",
    aliases: ["looc"],
    usage: "/b <message>",
    description: "Local out-of-character chat.",
    category: "Roleplay",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const text = joinArgs(args);
      if (!text) return chatTo(player, "Usage: /b <message>", CHAT_COLORS.warning);
      sendLocal(player, RANGES.say, `(( ${player.nickname} [#${player.id}]: ${text} ))`, CHAT_COLORS.ooc, "LOOC");
    },
  });

  router.register({
    name: "whisper",
    aliases: ["w"],
    usage: "/w <message>",
    description: "Speak quietly to those right next to you.",
    category: "Roleplay",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const text = joinArgs(args);
      if (!text) return chatTo(player, "Usage: /w <message>", CHAT_COLORS.warning);
      sendLocal(player, RANGES.whisper, `${who(getSession(player))} whispers: ${text}`, CHAT_COLORS.whisper);
    },
  });

  router.register({
    name: "shout",
    aliases: ["s"],
    usage: "/s <message>",
    description: "Shout so the whole street hears.",
    category: "Roleplay",
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const text = joinArgs(args);
      if (!text) return chatTo(player, "Usage: /s <message>", CHAT_COLORS.warning);
      sendLocal(player, RANGES.shout, `${who(getSession(player))} shouts: ${text.toUpperCase()}!`, CHAT_COLORS.shout);
    },
  });

  router.register({
    name: "pay",
    usage: "/pay <id|name> <amount>",
    description: "Hand caps to someone standing next to you.",
    category: "Roleplay",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const found = findPlayer(args[0]);
      if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      const amount = asInt(Number(args[1]), 1, GAMEPLAY.maxPayPerTransfer);
      if (amount === null) return chatTo(player, `Usage: /pay <id|name> <1-${GAMEPLAY.maxPayPerTransfer}>`, CHAT_COLORS.warning);
      transferCaps(session, found.player, amount);
    },
  });

  router.register({
    name: "id",
    usage: "/id [name]",
    description: "Your server id, or look up the ids of players matching a name.",
    category: "General",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const query = args.join(" ").trim().toLowerCase();
      if (!query) {
        chatTo(player, `You are #${player.id}, ${session.record.characterName} (account ...${buildProfile(session).accountTag}).`, CHAT_COLORS.amber);
        return;
      }
      const matches = allSessions().filter(
        (s) => s.record.characterName.toLowerCase().includes(query) || s.player.nickname.toLowerCase().includes(query),
      );
      if (matches.length === 0) return chatTo(player, `Nobody matches "${query}".`, CHAT_COLORS.warning);
      for (const match of matches.slice(0, 8)) {
        chatTo(player, `#${match.id}  ${match.record.characterName}  ((${match.player.nickname}))`, CHAT_COLORS.amber);
      }
      if (matches.length > 8) chatTo(player, `...and ${matches.length - 8} more.`, CHAT_COLORS.amber);
    },
  });

  router.register({
    name: "name",
    usage: "/name <First Last>",
    description: "Set your character's name.",
    category: "General",
    handler: async ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const name = sanitizeCharacterName(args.join(" "));
      if (name) await freeNameIfStale(name);
      if (!name || !name.includes(" ")) return chatTo(player, "Use a first and last name, 3-32 letters (spaces, ' - . allowed), e.g. /name Nora Callahan", CHAT_COLORS.warning);
      const wait = session.record.lastNameChangeAt + GAMEPLAY.nameChangeCooldownSeconds * 1000 - Date.now();
      if (wait > 0 && !isStaff(session.accountId, player.discordId)) {
        return chatTo(player, `You can change your name again in ${Math.ceil(wait / 3600000)} hour(s).`, CHAT_COLORS.warning);
      }
      const previous = session.record.characterName;
      if (!renameCharacter(session.accountId, session.record, name)) return chatTo(player, "Another character already goes by that name.", CHAT_COLORS.warning);
      audit("name", `${session.characterKey} "${previous}" -> "${name}"`);
      session.record.lastNameChangeAt = Date.now();
      player.setGameName(name);
      markAccountDirty(session.accountId);
      refreshNametag(session);
      pushProfile(player);
      notify(player, `You are now known as ${name}.`, "success");
    },
  });

  router.register({
    name: "theme",
    usage: "/theme <amber|green>",
    description: "Switch the terminal colour scheme.",
    category: "General",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const theme = args[0] === "green" ? "green" : args[0] === "amber" ? "amber" : null;
      if (!theme) return chatTo(player, "Usage: /theme <amber|green>", CHAT_COLORS.warning);
      setTheme(session, theme);
    },
  });

  // ----- Admin: god mode -----

  router.register({
    name: "god",
    usage: "/god [on|off]",
    description: "Admin: toggle being unhurtable (for calibrating locations safely).",
    category: "Admin",
    adminOnly: true,
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const want = (args[0] ?? "").toLowerCase();
      const on = want === "on" ? true : want === "off" ? false : !godMode.has(player.id);
      if (on) godMode.add(player.id);
      else godMode.delete(player.id);
      player.setInvulnerable(on || spawnProtected.has(player.id) || shielded.has(player.id));
      audit("admin", `${player.nickname} turned god mode ${on ? "on" : "off"}`);
      notify(player, on ? "God mode ON: nothing can hurt you. /god again to turn it off." : "God mode OFF.", on ? "success" : "info");
    },
  });

  // ----- Admin: getting out of bad spots -----

  router.register({
    name: "noclip",
    aliases: ["nc", "fly"],
    usage: "/noclip [on|off|speed <1-10>]",
    description: "Admin: fly through walls (toggle). When you turn it off you land where the camera is. /noclip speed 5 flies faster.",
    category: "Admin",
    adminOnly: true,
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const session = sessions.get(player.id);
      if (!session) return;
      if ((args[0] ?? "").toLowerCase() === "speed") {
        const speed = Math.max(1, Math.min(10, Number(args[1]) || 1));
        send(player, "cfrp:noclip", { on: true, speed });
        return notify(player, `Noclip speed ${speed}.`, "info");
      }
      const want = (args[0] ?? "").toLowerCase();
      const on = want === "on" ? true : want === "off" ? false : !noclipOn.has(player.id);
      if (on === noclipOn.has(player.id) && (want === "on" || want === "off")) return notify(player, `Noclip is already ${on ? "on" : "off"}.`, "info");
      if (on) noclipOn.add(player.id);
      else noclipOn.delete(player.id);
      player.setInvulnerable(on || godMode.has(player.id) || spawnProtected.has(player.id) || shielded.has(player.id));
      send(player, "cfrp:noclip", { on });
      audit("admin", `${player.nickname} turned noclip ${on ? "on" : "off"}`);
      notify(player, on ? "Noclip ON: fly with WASD and the mouse (hold Shift to go faster). /noclip again to land there." : "Noclip OFF.", "info");
      if (!on) setTimeout(() => {
        const again = sessions.get(player.id);
        if (again?.characterLoaded) groundCheckHere(again);
      }, 800);
    },
  });

  router.register({
    name: "tpm",
    usage: "/tpm",
    description: "Admin: teleport to the marker you placed on your Pip-Boy map.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    handler: ({ player }) => {
      const session = sessions.get(player.id);
      if (!session) return;
      const marker = player.getMapWaypoint();
      if (!marker) return notify(player, "Drop a marker on your Pip-Boy map first.", "warning");
      const raw = player.getSpace();
      const space = cleanSpace((raw ?? { worldSpace: COMMONWEALTH }) as WorldLocation["space"]);
      // Map markers carry little height: arrive high, safe from the fall, and drop onto the floor.
      const z = Number.isFinite(marker.z) && marker.z !== 0 ? marker.z + 300 : 3000;
      const location: WorldLocation = { position: { x: marker.x, y: marker.y, z }, heading: player.heading, space, estimated: false };
      protectSpawn(player);
      teleportTo(player, location);
      groundCheck(session, { ...location, position: { x: marker.x, y: marker.y, z: z + 3000 } }, false);
      audit("admin", `${player.nickname} /tpm to ${Math.round(marker.x)}, ${Math.round(marker.y)}`);
    },
  });

  router.register({
    name: "tp",
    usage: "/tp <x> <y> <z> [dc|cw|0xWORLDSPACE]",
    description: "Admin: teleport to coordinates (the worldspace you are in, unless you name one).",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const session = sessions.get(player.id);
      if (!session) return;
      const [x, y, z] = [Number(args[0]), Number(args[1]), Number(args[2])];
      if (![x, y, z].every(Number.isFinite)) return notify(player, "Usage: /tp <x> <y> <z> [dc|cw|0xWORLDSPACE]", "warning");
      const ws = (args[3] ?? "").toLowerCase();
      const raw = player.getSpace();
      const space = ws === "dc" ? { worldSpace: DIAMOND_CITY_WORLD } : ws === "cw" ? { worldSpace: COMMONWEALTH } : ws ? { worldSpace: Number(ws) } : cleanSpace((raw ?? { worldSpace: COMMONWEALTH }) as WorldLocation["space"]);
      if ("worldSpace" in space && !(space.worldSpace > 0)) return notify(player, "Worldspace: dc, cw, or a form ID like 0xF94.", "warning");
      const location: WorldLocation = { position: { x, y, z }, heading: player.heading, space, estimated: false };
      protectSpawn(player);
      teleportTo(player, location);
      groundCheck(session, location);
      audit("admin", `${player.nickname} /tp ${x} ${y} ${z} ${ws}`);
    },
  });

  // ----- Admin: spectate -----

  router.register({
    name: "spectate",
    aliases: ["spec"],
    usage: "/spectate <id|name> | /spectate off",
    description: "Admin: go invisible and fly to a player to watch them; /spectate off puts you back where you were.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const session = sessions.get(player.id);
      if (!session) return;
      const stop = (args[0] ?? "off").toLowerCase() === "off";
      const was = spectating.get(player.id);
      if (stop) {
        if (!was) return notify(player, "You are not spectating anyone.", "info");
        spectating.delete(player.id);
        noclipOn.delete(player.id);
  spectating.delete(player.id);
        send(player, "cfrp:noclip", { on: false });
        player.setAlpha(1, true);
        player.setInvulnerable(godMode.has(player.id) || spawnProtected.has(player.id) || shielded.has(player.id));
        teleportTo(player, was);
        groundCheck(session, was);
        audit("admin", `${player.nickname} stopped spectating`);
        return notify(player, "Spectate off: back where you were.", "info");
      }
      const found = findPlayer(args[0]);
      if ("error" in found) return notify(player, found.error, "warning");
      if (found.player.id === player.id) return notify(player, "Pick someone else.", "warning");
      if (!was) {
        const { x, y, z } = player.position;
        spectating.set(player.id, { position: { x, y, z }, heading: player.heading, space: cleanSpace((player.getSpace() ?? { worldSpace: COMMONWEALTH }) as WorldLocation["space"]), estimated: false });
      }
      const space = found.player.getSpace();
      const target = found.player.position.clone().add(new Vector3(0, -250, 220));
      if (space && space.interiorCell !== 0) player.teleport(target, found.player.heading, { interiorCell: space.interiorCell });
      else player.teleport(target, found.player.heading, { worldSpace: space?.worldSpace || COMMONWEALTH });
      player.setAlpha(0, true);
      player.setInvulnerable(true);
      noclipOn.add(player.id);
      send(player, "cfrp:noclip", { on: true });
      audit("admin", `${player.nickname} spectating ${found.player.accountId} (${found.player.nickname})`);
      notify(player, `Spectating ${characterName(found.player)}: you are invisible and flying. /spectate off to come back.`, "info");
    },
  });

  // ----- Admin: locations -----

  router.register({
    name: "setloc",
    usage: "/setloc <key>",
    description: "Calibrate a named location to where you stand (see /locs).",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const key = args[0];
      if (!key || !(key in LOCATIONS)) return chatTo(player, "Unknown key. /locs lists them.", CHAT_COLORS.warning);
      const space = player.getSpace();
      const { x, y, z } = player.position;
      const location: WorldLocation = {
        position: { x: Math.round(x), y: Math.round(y), z: Math.round(z) },
        heading: player.heading,
        space: space && space.interiorCell !== 0 ? { interiorCell: space.interiorCell } : { worldSpace: space?.worldSpace || 0x3c },
      };
      setLocationOverride(key, location);
      audit("admin", `${player.nickname} calibrated ${key} to ${JSON.stringify(location)}`);
      notify(player, `${key} saved at ${location.position.x}, ${location.position.y}, ${location.position.z}. Restart the resource to move zones, NPCs and markers.`, "success");
    },
  });

  router.register({
    name: "locs",
    usage: "/locs",
    description: "List location keys still using estimated coordinates.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player }) => {
      const pending = uncalibratedLocationKeys();
      chatTo(player, pending.length === 0 ? "Every location is calibrated." : `Uncalibrated (${pending.length}): ${pending.join(", ")}`, CHAT_COLORS.admin, "Admin");
    },
  });

  router.register({
    name: "tploc",
    usage: "/tploc <key>",
    description: "Teleport to a named location.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const location = args[0] ? resolveLocation(args[0]) : null;
      if (!location) return chatTo(player, "Unknown key. /locs lists uncalibrated ones; keys are in shared/config.ts.", CHAT_COLORS.warning);
      teleportTo(player, location);
    },
  });

  router.register({
    name: "pos",
    usage: "/pos",
    description: "Print your coordinates and space.",
    category: "Admin",
    adminOnly: true,
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player }) => {
      const { x, y, z } = player.position;
      const space = player.getSpace();
      chatTo(player, `x=${Math.round(x)} y=${Math.round(y)} z=${Math.round(z)} heading=${player.heading.toFixed(2)} worldSpace=0x${(space?.worldSpace ?? 0).toString(16)} interior=0x${(space?.interiorCell ?? 0).toString(16)}`, CHAT_COLORS.admin, "Admin");
    },
  });

  router.register({
    name: "goto",
    usage: "/goto <id|name>",
    description: "Teleport to a player.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0]);
      if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      const space = found.player.getSpace();
      const target = found.player.position.clone().add(new Vector3(80, 0, 0));
      if (space && space.interiorCell !== 0) player.teleport(target, found.player.heading, { interiorCell: space.interiorCell });
      else player.teleport(target, found.player.heading, { worldSpace: space?.worldSpace || 0x3c });
    },
  });

  router.register({
    name: "bring",
    usage: "/bring <id|name>",
    description: "Teleport a player to you.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0]);
      if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      const space = player.getSpace();
      const target = player.position.clone().add(new Vector3(80, 0, 0));
      if (space && space.interiorCell !== 0) found.player.teleport(target, player.heading, { interiorCell: space.interiorCell });
      else found.player.teleport(target, player.heading, { worldSpace: space?.worldSpace || 0x3c });
      audit("admin", `${player.nickname} brought ${found.player.nickname}`);
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Shared actions (used by commands and the UI)
// ---------------------------------------------------------------------------------------------

export function transferCaps(from: Session, to: Player, amount: number): boolean {
  const target = sessions.get(to.id);
  if (!target || !target.characterLoaded) {
    chatTo(from.player, "They are not ready to receive caps yet.", CHAT_COLORS.warning);
    return false;
  }
  if (target.id === from.id) {
    chatTo(from.player, "You count your caps. Still yours.", CHAT_COLORS.warning);
    return false;
  }
  if (!isNear(from.player, to, RANGES.interact)) {
    chatTo(from.player, "You need to be standing next to them.", CHAT_COLORS.warning);
    return false;
  }
  if (!takeCaps(from, amount)) {
    chatTo(from.player, `You do not have ${amount} caps.`, CHAT_COLORS.warning);
    return false;
  }
  if (!giveCaps(target, amount)) {
    giveCaps(from, amount); // refund: never lose money in transit
    chatTo(from.player, "The handover failed; your caps were returned.", CHAT_COLORS.danger);
    return false;
  }
  audit("pay", `${from.accountId} (${from.record.characterName}) -> ${target.accountId} (${target.record.characterName}): ${amount}`);
  notify(from.player, `You handed ${amount} caps to ${who(target)}.`, "success");
  notify(to, `${who(from)} handed you ${amount} caps.`, "success");
  sendLocal(from.player, RANGES.me, `* ${who(from)} hands some caps to ${who(target)}.`, CHAT_COLORS.me);
  pushProfile(from.player);
  pushProfile(to);
  return true;
}

export function setTheme(session: Session, theme: UiTheme): void {
  session.record.theme = theme;
  markAccountDirty(session.accountId);
  pushProfile(session.player);
}

handleClient("cfrp:theme", 500, (session, payload) => {
  const theme = asObject(payload)?.["theme"];
  if (theme === "amber" || theme === "green") setTheme(session, theme);
});

// ---------------------------------------------------------------------------------------------
// Start / stop
// ---------------------------------------------------------------------------------------------

/**
 * After `ensure commonwealth-rp` reloads the resource, players who were already connected never
 * raise playerConnect again: adopt them with their live character (never overwrite it).
 */
function adoptOnlinePlayers(): void {
  for (const player of Player.all()) {
    if (sessions.has(player.id) || !isValidAccountId(player.accountId)) continue;
    const session = newSession(player, placeholderAccount(player.accountId, player.nickname));
    session.spawned = true;
    session.gameLoaded = player.getCharacter() !== null;
    sessions.set(player.id, session);
    void fetchAccount(session, true);
  }
}

export function start(): void {
  // The data-files check runs a few seconds in, whatever the spawn mode, so the admin always sees it.
  setTimeout(() => logSpawnEnvironment(), 3_000);
  adoptOnlinePlayers();
  Voice.setRange(RANGES.voiceDefault);
  VOICE.tierRanges.forEach((range, tier) => Voice.setTierRange(tier, range));
  createSafeZones();
  // Worn gear is sampled every 15 seconds, so a crash or a sudden disconnect keeps it.
  if (equipTimer === null) equipTimer = setInterval(() => {
    for (const s of sessions.values()) captureEquipment(s);
  }, 15_000);
  const pending = uncalibratedLocationKeys();
  if (pending.length > 0) {
    console.warn(`[cfrp] ${pending.length} location(s) still use estimated coordinates; calibrate with /setloc: ${pending.join(", ")}`);
  }
}

export function stop(): void {
  if (equipTimer !== null) clearInterval(equipTimer);
  equipTimer = null;
  stopWorldReady();
  removeSafeZones();
  snapshotAll();
}

/* ---------- actor values that survive a server that will not resolve names ---------- */

/** Fallout 4's SPECIAL actor values by form ID. */
export const AV_FORMS: Readonly<Record<string, number>> = {
  Strength: 0x2c2,
  Perception: 0x2c3,
  Endurance: 0x2c4,
  Charisma: 0x2c5,
  Intelligence: 0x2c6,
  Agility: 0x2c7,
  Luck: 0x2c8,
};
const avFailLogged = new Set<string>();

function avCall<T>(what: string, av: string, call: (key: string | number) => T, fallback: T): T {
  try {
    return call(av);
  } catch (error) {
    const form = AV_FORMS[av];
    if (form !== undefined) {
      try {
        return call(form);
      } catch {
        /* fall through to the log */
      }
    }
    if (!avFailLogged.has(`${what}:${av}`)) {
      avFailLogged.add(`${what}:${av}`);
      console.error(`[cfrp] ${what}("${av}") refused by the server: ${String(error)}`);
    }
    return fallback;
  }
}

/** player.getBaseValue that tries the form ID when the name is refused, and never throws. */
export function getBaseValueSafe(player: Player, av: string): number | null {
  return avCall("getBaseValue", av, (key) => player.getBaseValue(key), null);
}

/** player.setBaseValue with a plain finite number, the form ID fallback, and never throws. */
export function setBaseValueSafe(player: Player, av: string, value: number): boolean {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    console.error(`[cfrp] setBaseValue("${av}") skipped: ${String(value)} is not a number`);
    return false;
  }
  return avCall("setBaseValue", av, (key) => player.setBaseValue(key, n), false);
}

/* ---------- spawn protection and god mode ---------- */

/** Players an admin made unhurtable with /god. */
const godMode = new Set<number>();
/** Players inside their spawn protection window, and its timer. */
const spawnProtected = new Map<number, ReturnType<typeof setTimeout>>();
export const SPAWN_PROTECTION_SECONDS = 30;

/** Players held unhurtable by the medical code: while bleeding out and the few seconds after getting up. */
const shielded = new Map<number, ReturnType<typeof setTimeout> | null>();

function applyInvulnerable(player: Player): void {
  const id = player.id;
  try {
    player.setInvulnerable(godMode.has(id) || noclipOn.has(id) || spawnProtected.has(id) || shielded.has(id) || warnLocked.has(id));
  } catch {
    /* they left */
  }
}

/**
 * Downed shield: on keeps the player unhurtable until turned off; a number of seconds keeps it that
 * long and then lets go (the grace after a revive or a clinic wake, so a mob still around can't put
 * them straight back down). God mode, noclip and spawn protection still count on their own.
 */
export function setMedicalShield(player: Player, on: boolean | number): void {
  const id = player.id;
  const old = shielded.get(id);
  if (old) clearTimeout(old);
  if (on === false || on === 0) shielded.delete(id);
  else if (on === true) shielded.set(id, null);
  else
    shielded.set(
      id,
      setTimeout(() => {
        shielded.delete(id);
        applyInvulnerable(player);
      }, on * 1000),
    );
  applyInvulnerable(player);
}

/** Makes a player unhurtable for a short while after entering the world. */
export function protectSpawn(player: Player): void {
  const id = player.id;
  const old = spawnProtected.get(id);
  if (old) clearTimeout(old);
  try {
    player.setInvulnerable(true);
  } catch (error) {
    console.error(`[cfrp] spawn protection failed: ${String(error)}`);
    return;
  }
  spawnProtected.set(
    id,
    setTimeout(() => {
      spawnProtected.delete(id);
      if (godMode.has(id) || noclipOn.has(id) || shielded.has(id) || warnLocked.has(id)) return;
      try {
        player.setInvulnerable(false);
        notify(player, "Spawn protection has worn off.", "info");
      } catch {
        /* they left */
      }
    }, SPAWN_PROTECTION_SECONDS * 1000),
  );
}

Events.on("playerDisconnect", (player: Player) => {
  godMode.delete(player.id);
  warnLocked.delete(player.id);
  noclipOn.delete(player.id);
  const t = spawnProtected.get(player.id);
  if (t) clearTimeout(t);
  spawnProtected.delete(player.id);
  const sh = shielded.get(player.id);
  if (sh) clearTimeout(sh);
  shielded.delete(player.id);
});
