/**
 * Characters: the character screen every player sees on joining.
 *
 *   join            the player waits at `lobby.charselect`: frozen, invisible, unhurtable, muted
 *   login           username + PIN (auth.ts), once per connection
 *   select          pick one of up to CHARACTERS.maxPerAccount characters, or
 *   create          name, age, sex, origin, starting faction, backstory and SPECIAL (Fallout 4's own
 *                   28-point rules), then
 *   appearance      the game's own look editor (openLookEditor); the result is kept with
 *                   getAppearance and put back with setAppearance on every later join
 *   enter           the character document is applied (a fresh one for a new character), the
 *                   player is placed and let go, and every module's "character loaded" hooks run
 *
 * /charselect takes the current character out of the world and back to this screen.
 *
 * Everything from the page is untrusted and validated here again, whatever the page already checked.
 */
import { markNewSettler } from "./feed.js";
import { CHARACTERS, CHAT_COLORS, FACTIONS, GAMEPLAY, SERVER_BRAND, SPECIAL_STATS, FORMS } from "../shared/config.js";
import type {
  CharCreateRequest,
  CharSelectDTO,
  CharStageDTO,
  CharacterSummaryDTO,
  ClientToServerEventName,
  FactionId,
  SpecialSheet,
} from "../shared/types.js";
import {
  addCharacter,
  archiveCharacter,
  audit,
  characterKey,
  defaultSpecial,
  findCharacter,
  getBounty,
  isCharacterNameFree,
  freeNameIfStale,
  forgetName,
  getCachedAccount,
  loadAccount,
  markAccountDirty,
  nameHolder,
  releaseAccount,
  renameCharacter,
  saveAccount,
  sanitizeCharacterName,
  type AccountRecord,
  type CharacterRecord,
} from "./database.js";
import {
  activateCharacter,
  asInt,
  asObject,
  chatTo,
  deactivateCharacter,
  findPlayer,
  everySession,
  getSession,
  groundCheckHere,
  releaseIfStuck,
  ensurePipBoy,
  isAdmin,
  locationOrSpawn,
  notify,
  placeCharacter,
  saveNow,
  send,
  setCharacterFlow,
  snapshot,
  teleportTo,
  type Session,
  setBaseValueSafe,
  protectSpawn,
  SPAWN_PROTECTION_SECONDS,
} from "./players.js";
import { gangDeleteRefusal, removeDeletedCharacter } from "./gangs.js";
import type { CommandRouter } from "./index.js";
import { beginAuth, sendAuth, setAuthenticatedHandler } from "./auth.js";

const CHARACTER_ID = /^c\d{1,4}$/;

// ---------------------------------------------------------------------------------------------
// Screen payloads
// ---------------------------------------------------------------------------------------------

function capsIn(record: CharacterRecord): number {
  const caps = record.character?.inventory.find((item) => parseInt(item.form, 16) === FORMS.CAPS);
  return caps?.count ?? 0;
}

function summary(account: AccountRecord, record: CharacterRecord): CharacterSummaryDTO {
  const faction = FACTIONS[record.faction];
  const rank = faction.ranks[Math.min(record.rank, faction.ranks.length - 1)];
  const special = record.special ?? specialFromDocument(record) ?? defaultSpecial();
  const firstLine = record.backstory.split("\n").find((line) => line.trim().length > 0) ?? "";
  return {
    id: record.id,
    name: record.characterName,
    age: record.age,
    sex: record.sex,
    origin: CHARACTERS.origins.find((o) => o.id === record.origin)?.label ?? "Commonwealth Native",
    factionName: faction.name,
    rankTitle: rank?.title ?? "Member",
    level: record.character?.level ?? 1,
    caps: record.character ? capsIn(record) : GAMEPLAY.startingCaps,
    backstoryPreview: firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine,
    special,
    createdAt: record.createdAt,
    lastPlayedAt: record.lastPlayedAt,
    bounty: getBounty(characterKey(account.accountId, record.id))?.amount ?? 0,
    jailed: record.jailSecondsRemaining > 0,
    spawnPreference: record.spawnPreference,
    hasLastLocation: record.lastPosition !== null,
  };
}

function specialFromDocument(record: CharacterRecord): SpecialSheet | null {
  const values = record.character?.values;
  if (!values) return null;
  const sheet = defaultSpecial();
  for (const stat of SPECIAL_STATS) {
    const n = values[stat];
    if (typeof n !== "number") return null;
    sheet[stat] = n;
  }
  return sheet;
}

function buildCharSelect(session: Session, error: string | null): CharSelectDTO {
  const account = session.account;
  const byRecent = [...account.characters].sort((a, b) => b.lastPlayedAt - a.lastPlayedAt || a.createdAt - b.createdAt);
  return {
    accountTag: session.accountId.slice(-6).toUpperCase(),
    characters: byRecent.map((record) => summary(account, record)),
    maxCharacters: CHARACTERS.maxPerAccount,
    rules: {
      nameMin: CHARACTERS.nameMin,
      nameMax: CHARACTERS.nameMax,
      backstoryMin: CHARACTERS.backstoryMin,
      backstoryMax: CHARACTERS.backstoryMax,
      ageMin: CHARACTERS.ageMin,
      ageMax: CHARACTERS.ageMax,
      specialMin: CHARACTERS.specialMin,
      specialMax: CHARACTERS.specialMax,
      specialTotal: CHARACTERS.specialTotal,
      origins: CHARACTERS.origins.map((o) => ({ id: o.id, label: o.label, blurb: o.blurb })),
      factions: CHARACTERS.startingFactions.map((f) => ({ id: f.id, label: FACTIONS[f.id].name, blurb: f.blurb })),
      outfits: CHARACTERS.outfits.map((o) => ({ id: o.id, label: o.label, blurb: o.blurb, origins: [...o.origins], factions: o.factions ? [...o.factions] : null })),
    },
    error,
    appearanceFor: session.stage === "appearance" ? session.creatingId : null,
  };
}

function sendScreen(session: Session, error: string | null = null): void {
  send(session.player, "cfrp:charselect", buildCharSelect(session, error));
}

function sendStage(session: Session, stage: CharStageDTO["stage"], message: string | null = null): void {
  send(session.player, "cfrp:charstage", { stage, message });
}

// ---------------------------------------------------------------------------------------------
// Lobby
// ---------------------------------------------------------------------------------------------

/** Holds the player out of the world: frozen, invisible, unhurtable, silent. */
function holdInLobby(player: Player): void {
  teleportTo(player, locationOrSpawn("lobby.charselect"));
  player.setRestrained(true);
  player.setInvulnerable(true);
  player.setAlpha(0);
  player.setCollision(false);
  player.setNametagVisible(false);
  Voice.setPlayerMuted(player, true);
}

function releaseFromLobby(player: Player): void {
  player.setRestrained(false);
  player.setInvulnerable(false);
  player.setAlpha(1);
  player.setCollision(true);
  // Nametag and voice come back with applyPerSpawnRules when the character is activated.
}

function enterLobby(session: Session, error: string | null = null): void {
  session.stage = "select";
  session.creatingId = null;
  session.pendingCharacterId = null;
  holdInLobby(session.player);
  continueScreen(session, error);
}

/** Shows whatever the player needs next: a loading line, the login, or their characters. */
function continueScreen(session: Session, error: string | null = null): void {
  if (!session.accountLoaded) {
    sendStage(session, "entering", "Opening your Vault-Tec file...");
  } else if (!session.authenticated) {
    beginAuth(session);
  } else {
    session.stage = "select";
    sendScreen(session, error);
    sendStage(session, "select");
  }
}

setAuthenticatedHandler((session) => {
  if (session.characterLoaded) return;
  session.stage = "select";
  sendScreen(session);
  sendStage(session, "select");
});

// ---------------------------------------------------------------------------------------------
// Entering the world
// ---------------------------------------------------------------------------------------------

/** A brand-new game character: level 1, no perks, empty pockets, the chosen SPECIAL. */
/** Fallout 4's SPECIAL actor values by form ID, for a server that does not resolve their names. */
const SPECIAL_FORMS: Record<(typeof SPECIAL_STATS)[number], number> = {
  Strength: 0x2c2,
  Perception: 0x2c3,
  Endurance: 0x2c4,
  Charisma: 0x2c5,
  Intelligence: 0x2c6,
  Agility: 0x2c7,
  Luck: 0x2c8,
};

/** Runs one step of world entry; a failure is logged with its arguments and never stops the rest. */
function step(what: string, fn: () => void): boolean {
  try {
    fn();
    return true;
  } catch (error) {
    console.error(`[cfrp] world entry: ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

let docShapeLogged = false;

function applyFreshCharacter(player: Player, record: CharacterRecord): void {
  const special = record.special ?? defaultSpecial();
  // Start from the document the player's own game reported, so every field the runtime expects
  // (version, nickname, current, its own key format for values) is there, then reset it.
  step("fresh character document", () => {
    const template = player.getCharacter();
    if (!docShapeLogged) {
      docShapeLogged = true;
      console.log(`[cfrp] character document shape: ${template ? `version ${String(template.version)}, value keys ${Object.keys(template.values ?? {}).slice(0, 10).join(", ")}; inventory forms like ${template.inventory?.[0]?.form ?? "(none)"}` : "null (character not established yet)"}`);
    }
    if (!template) return;
    const values: Record<string, number> = { ...(template.values ?? {}) };
    const keys = Object.keys(values);
    for (const stat of SPECIAL_STATS) {
      const hexKey = keys.find((k) => /^(0x)?[0-9a-f]+$/i.test(k) && parseInt(k.replace(/^0x/i, ""), 16) === SPECIAL_FORMS[stat]);
      values[hexKey ?? stat] = Math.min(11, Math.max(1, Math.round(Number(special[stat]) || 1)));
    }
    // Clear the inventory, but never the Pip-Boy: TAB breaks without it.
    const keep = (template.inventory ?? []).filter((item) => parseInt(String(item.form).replace(/^0x/i, ""), 16) === FORMS.PIPBOY);
    const doc = { ...template, experience: 0, level: 1, perkPoints: 0, perks: [], values, inventory: keep };
    if (!player.setCharacter(doc)) console.warn(`[cfrp] fresh character document not taken for ${player.nickname}; setting stats one by one`);
  });
  // Belt and braces: set every stat directly too (no-op if the document already did).
  for (const stat of SPECIAL_STATS) setBaseValueSafe(player, stat, Math.min(11, Math.max(1, Math.round(Number(special[stat]) || 1))));
  for (const item of GAMEPLAY.starterKit) step(`starter item 0x${item.form.toString(16)}`, () => void player.giveItem(item.form, item.count));
  const outfit = CHARACTERS.outfits.find((o) => o.id === record.starterOutfit);
  for (const item of outfit?.items ?? []) {
    step(`outfit item 0x${item.form.toString(16)}`, () => {
      player.giveItem(item.form, item.count);
      if (item.equip && !player.equipItem(item.form)) console.warn(`[cfrp] could not equip ${item.form.toString(16)} (${outfit?.id}) on ${player.nickname}`);
    });
  }
  step("starting caps", () => void player.setCaps(GAMEPLAY.startingCaps));
  step("pip-boy", () => ensurePipBoy(player));
  step("full health", () => {
    player.health = player.maxHealth;
  });
}

function enterWorld(session: Session, characterId: string): void {
  const record = findCharacter(session.account, characterId);
  if (!record) return enterLobby(session, "That character no longer exists.");
  if (!session.gameLoaded) {
    session.pendingCharacterId = characterId;
    sendStage(session, "entering", "Waiting for your game to finish loading...");
    return;
  }
  sendStage(session, "entering", `Entering the Commonwealth as ${record.characterName}...`);
  const { player } = session;
  const fresh = record.character === null;

  if (fresh) {
    markNewSettler(session);
    applyFreshCharacter(player, record);
    audit("character", `"${record.characterName}" (${characterKey(session.accountId, record.id)}) enters the world for the first time`);
  } else {
    try {
      if (!player.setCharacter(record.character as CharacterDocument)) {
        console.warn(`[cfrp] setCharacter refused for ${player.nickname}; keeping their game's character`);
      }
    } catch (error) {
      console.error(`[cfrp] saved character of ${record.id} is malformed: ${String(error)}`);
    }
  }
  step("game name", () => void player.setGameName(record.characterName));

  let lookLost = false;
  if (record.appearance) {
    try {
      player.setAppearance(record.appearance);
    } catch (error) {
      // A look saved on an older server version: let them rebuild it rather than refuse entry.
      console.warn(`[cfrp] appearance of ${record.id} rejected (${String(error)}); cleared`);
      record.appearance = null;
      lookLost = true;
    }
  }

  step("leave the lobby", () => releaseFromLobby(player));
  session.record = record;
  step("spawn point", () => placeCharacter(session));
  step("spawn protection", () => protectSpawn(player));
  // Activation flips the session into the world; if a module hook throws, they are still in.
  if (!step("activate", () => activateCharacter(session, record)) && !session.characterLoaded) {
    session.characterLoaded = true;
    session.stage = "world";
    session.creatingId = null;
    session.pendingCharacterId = null;
  }
  step("first snapshot", () => snapshot(session)); // keep the fresh document straight away
  step("save", () => saveNow(session));
  sendStage(session, "closed");
  console.log(`[cfrp] ${player.nickname} entered the world as "${record.characterName}"`);

  chatTo(player, "Press F2 for your Pip-Boy terminal, Y to interact, G for nearby jobs. /help lists commands.", CHAT_COLORS.amber, SERVER_BRAND);
  if (fresh) notify(player, `Welcome to the Commonwealth, ${record.characterName}. Your story starts here.`, "success");
  notify(player, `Spawn protection: nothing can hurt you for ${SPAWN_PROTECTION_SECONDS} seconds.`, "info");
  if (lookLost) notify(player, "Your saved look was made on an older server version. Type /look to rebuild it.", "warning");
}

// ---------------------------------------------------------------------------------------------
// Creation
// ---------------------------------------------------------------------------------------------

/** Keeps line breaks, drops every other control character, caps blank lines at one. */
function cleanBackstory(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function validateCreate(payload: unknown): CharCreateRequest | string {
  const data = asObject(payload);
  if (!data) return "The form was empty.";

  const name = typeof data["name"] === "string" ? sanitizeCharacterName(data["name"]) : null;
  if (!name || !name.includes(" ")) {
    return `Give a first and last name, ${CHARACTERS.nameMin}-${CHARACTERS.nameMax} letters (spaces, ' - . allowed).`;
  }
  if (!isCharacterNameFree(name)) return `Someone in the Commonwealth already goes by ${name}.`;

  const age = asInt(data["age"], CHARACTERS.ageMin, CHARACTERS.ageMax);
  if (age === null) return `Age must be ${CHARACTERS.ageMin}-${CHARACTERS.ageMax}.`;

  const sex = data["sex"] === "female" ? "female" : data["sex"] === "male" ? "male" : null;
  if (!sex) return "Pick a body type.";

  const origin = CHARACTERS.origins.find((o) => o.id === data["origin"]);
  if (!origin) return "Pick an origin.";

  const faction = CHARACTERS.startingFactions.find((f) => f.id === data["faction"]);
  if (!faction) return "Pick a starting faction.";

  const outfit = CHARACTERS.outfits.find((o) => o.id === data["outfit"]);
  if (!outfit || !outfit.origins.includes(origin.id) || (outfit.factions && !outfit.factions.includes(faction.id as FactionId))) {
    return "Pick a starting outfit that fits your origin.";
  }

  const backstory = cleanBackstory(data["backstory"]);
  if (backstory === null || backstory.length < CHARACTERS.backstoryMin || backstory.length > CHARACTERS.backstoryMax) {
    return `The backstory must be ${CHARACTERS.backstoryMin}-${CHARACTERS.backstoryMax} characters.`;
  }

  const rawSpecial = asObject(data["special"]);
  if (!rawSpecial) return "Allocate your S.P.E.C.I.A.L.";
  const special = defaultSpecial();
  let total = 0;
  for (const stat of SPECIAL_STATS) {
    const value = asInt(rawSpecial[stat], CHARACTERS.specialMin, CHARACTERS.specialMax);
    if (value === null) return `${stat} must be ${CHARACTERS.specialMin}-${CHARACTERS.specialMax}.`;
    special[stat] = value;
    total += value;
  }
  if (total !== CHARACTERS.specialTotal) return `Spend exactly ${CHARACTERS.specialTotal} S.P.E.C.I.A.L. points (you have ${total}).`;

  return { name, age, sex, origin: origin.id, faction: faction.id as FactionId, backstory, special, outfit: outfit.id };
}

function createCharacter(session: Session, payload: unknown): void {
  const raw = asObject(payload)?.["name"];
  const wanted = typeof raw === "string" ? sanitizeCharacterName(raw) : null;
  if (wanted && !isCharacterNameFree(wanted)) {
    // The registry says taken: make sure the holder still exists before refusing.
    void freeNameIfStale(wanted).then(() => createCharacterNow(session, payload));
    return;
  }
  createCharacterNow(session, payload);
}

function createCharacterNow(session: Session, payload: unknown): void {
  if (session.stage !== "select") {
    console.log(`[cfrp] creation: ${session.player.nickname} sent a character while at stage ${session.stage}; resending the screen`);
    sendScreen(session);
    return sendStage(session, session.stage === "appearance" ? "appearance" : "select");
  }
  if (session.account.characters.length >= CHARACTERS.maxPerAccount) {
    return sendScreen(session, `You already have ${CHARACTERS.maxPerAccount} characters. Delete one to make room.`);
  }
  const request = validateCreate(payload);
  if (typeof request === "string") {
    console.log(`[cfrp] creation: ${session.player.nickname}'s character was refused: ${request}`);
    return sendScreen(session, request);
  }

  const record = addCharacter(session.account, request);
  if (!record) return sendScreen(session, `Someone in the Commonwealth already goes by ${request.name}.`);
  audit("character", `${session.accountId} created "${record.characterName}" (${record.id}), ${request.origin}, ${request.faction}, SPECIAL ${SPECIAL_STATS.map((s) => request.special[s]).join("/")}`);

  // Appearance step: they are shown to themselves (and anyone at the lobby spot) while editing.
  console.log(`[cfrp] creation: ${session.player.nickname} created "${record.characterName}"; appearance step`);
  session.stage = "appearance";
  session.creatingId = record.id;
  session.player.setAlpha(1);
  if (session.gameLoaded) session.player.setLook({ female: request.sex === "female" });
  sendScreen(session);
  sendStage(session, "appearance", "Shape your face in the look editor, then enter the Commonwealth.");
}

function openEditorForCreation(session: Session): void {
  if (session.stage !== "appearance" || !session.creatingId) return;
  if (!session.gameLoaded) return sendStage(session, "appearance", "Your game is still loading. Try again in a moment.");
  const opened = session.player.openLookEditor();
  console.log(`[cfrp] creation: look editor for ${session.player.nickname} ${opened ? "opened" : "REFUSED"}`);
  if (!opened) return sendStage(session, "appearance", "The look editor would not open. Try again, or enter the Commonwealth and use /look later.");
  sendStage(session, "editing", "Close the look editor when you are done.");
}

function finishCreation(session: Session): void {
  if (session.stage !== "appearance" || !session.creatingId) return;
  const record = findCharacter(session.account, session.creatingId);
  if (!record) return enterLobby(session, "That character no longer exists.");
  if (!record.appearance) record.appearance = session.player.getAppearance();
  markAccountDirty(session.accountId);
  console.log(`[cfrp] creation: ${session.player.nickname} finished "${record.characterName}"; entering the world (game loaded: ${session.gameLoaded})`);
  enterWorld(session, record.id);
}

// ---------------------------------------------------------------------------------------------
// Select and delete
// ---------------------------------------------------------------------------------------------

function selectCharacter(session: Session, payload: unknown): void {
  if (session.stage !== "select" || session.pendingCharacterId) return;
  const data = asObject(payload);
  const id = data?.["id"];
  const record = typeof id === "string" && CHARACTER_ID.test(id) ? findCharacter(session.account, id) : null;
  if (!record) return sendScreen(session, "Pick one of your characters.");
  const spawn = data?.["spawn"];
  if (spawn === "hub" || spawn === "last") {
    if (record.spawnPreference !== spawn) markAccountDirty(session.accountId);
    record.spawnPreference = spawn;
  }
  enterWorld(session, record.id);
}

function deleteCharacter(session: Session, payload: unknown): void {
  if (session.stage !== "select") return;
  const data = asObject(payload);
  const id = data?.["id"];
  const record = typeof id === "string" && CHARACTER_ID.test(id) ? findCharacter(session.account, id) : null;
  if (!record) return sendScreen(session, "Pick one of your characters.");
  const confirm = typeof data?.["confirmName"] === "string" ? data["confirmName"].trim().toLowerCase() : "";
  if (confirm !== record.characterName.toLowerCase()) return sendScreen(session, `Type "${record.characterName}" exactly to delete them.`);
  if ((getBounty(characterKey(session.accountId, record.id))?.amount ?? 0) > 0) {
    return sendScreen(session, `${record.characterName} has a bounty on their head. Wanted characters cannot be retired.`);
  }
  if (record.jailSecondsRemaining > 0) return sendScreen(session, `${record.characterName} still has jail time to serve.`);
  const gangRefusal = gangDeleteRefusal(characterKey(session.accountId, record.id));
  if (gangRefusal) return sendScreen(session, gangRefusal);
  archiveCharacter(session.account, record.id);
  removeDeletedCharacter(characterKey(session.accountId, record.id));
  audit("character", `${session.accountId} deleted "${record.characterName}" (${record.id}); archived in the account file`);
  sendScreen(session);
}

// ---------------------------------------------------------------------------------------------
// Client events (only while on the character screen)
// ---------------------------------------------------------------------------------------------

const lobbyThrottle = new Map<string, number>();

function handleLobby(event: ClientToServerEventName, minIntervalMs: number, handler: (session: Session, payload: unknown) => void): void {
  Events.onClient(event, (player: Player, payload?: unknown) => {
    if (!(player instanceof Player)) return;
    const session = getSession(player);
    if (!session || session.characterLoaded || !session.accountLoaded || !session.authenticated) {
      console.log(`[cfrp] lobby: ${event} from ${player.nickname} ignored (${!session ? "no session" : session.characterLoaded ? "already in the world" : !session.accountLoaded ? "account not loaded" : "not logged in"})`);
      return;
    }
    const key = `${player.id}:${event}`;
    const now = Date.now();
    console.log(`[cfrp] lobby: ${event} from ${player.nickname} (stage ${session.stage})`);
    if (now - (lobbyThrottle.get(key) ?? 0) < minIntervalMs) {
      console.log(`[cfrp] lobby: ${event} from ${player.nickname} ignored (sent again too soon)`);
      return;
    }
    lobbyThrottle.set(key, now);
    try {
      handler(session, payload);
    } catch (error) {
      console.error(`[cfrp] ${event} from ${player.nickname} failed: ${String(error)}`);
      sendScreen(session, "Something went wrong. Try again.");
    }
  });
}

handleLobby("cfrp:char:list", 1000, (session) => {
  if (!session.spawned) return; // the first playerReady sends the screen
  sendScreen(session);
  sendStage(session, session.stage === "appearance" ? "appearance" : session.pendingCharacterId ? "entering" : "select");
});

// The page reloaded before login: show the login again (handleLobby only serves logged-in players).
Events.onClient("cfrp:char:list", (player: Player) => {
  if (!(player instanceof Player)) return;
  const session = getSession(player);
  if (session && session.spawned && session.accountLoaded && !session.authenticated) sendAuth(session);
});
handleLobby("cfrp:char:select", 1000, selectCharacter);
handleLobby("cfrp:char:create", 2000, createCharacter);
handleLobby("cfrp:char:delete", 2000, deleteCharacter);
handleLobby("cfrp:char:look", 1500, openEditorForCreation);
handleLobby("cfrp:char:lookdone", 1500, finishCreation);

Events.on("playerAppearanceChange", (player: Player) => {
  const session = getSession(player);
  if (!session) return;
  const look = player.getAppearance();
  if (!look) return;
  if (session.stage === "appearance" && session.creatingId) {
    const record = findCharacter(session.account, session.creatingId);
    if (!record) return;
    record.appearance = look;
    markAccountDirty(session.accountId);
    sendStage(session, "appearance", "Look saved. Open the editor again, or enter the Commonwealth.");
  } else if (session.characterLoaded) {
    session.record.appearance = look;
    markAccountDirty(session.accountId);
  }
});

Events.on("playerDisconnect", (player: Player) => {
  for (const key of [...lobbyThrottle.keys()]) if (key.startsWith(`${player.id}:`)) lobbyThrottle.delete(key);
});

setCharacterFlow({
  onLobby: (session) => enterLobby(session),
  onAccountLoaded: (session) => {
    if (session.spawned && !session.characterLoaded) continueScreen(session);
  },
  onLobbyRespawn: (session) => {
    holdInLobby(session.player);
    if (session.stage === "appearance") session.player.setAlpha(1);
  },
  onGameLoaded: (session) => {
    if (session.pendingCharacterId) enterWorld(session, session.pendingCharacterId);
    else if (session.stage === "appearance" && session.creatingId) {
      const record = findCharacter(session.account, session.creatingId);
      if (record) session.player.setLook({ female: record.sex === "female" });
    }
  },
  onAdopt: (session, record) => {
    // A resource reload: the character is live in their game; keep it exactly as it is.
    session.record = record;
    activateCharacter(session, record);
    sendStage(session, "closed");
  },
});

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// Staff character tools: delete, rename, free a name (in game /achar, console cfrp-char)
// ---------------------------------------------------------------------------------------------

/**
 * Works on any character by name, online or not. Offline accounts are loaded, changed, saved and
 * released again, so nothing writes an old copy back over the change.
 */
export async function characterAdmin(op: string, name: string, newName: string, by: string): Promise<string[]> {
  const clean = sanitizeCharacterName(name);
  if (!clean) return ["Name a character (First Last)."];
  if (op === "free") {
    const holder = nameHolder(clean);
    if (!holder) return [`"${clean}" is not taken.`];
    if (await freeNameIfStale(clean)) return [`Freed "${clean}": its character was gone from the database.`];
    const [accountId] = holder.split(":") as [string];
    const live = getCachedAccount(accountId);
    if (live) return [`"${clean}" belongs to a character that still exists (${holder}). Use delete or rename instead.`];
    forgetName(clean);
    audit("admin", `${by} forced the name "${clean}" free (holder ${holder})`);
    return [`Removed "${clean}" from the name list (holder ${holder} was still in the database; delete that row or the character).`];
  }
  const holder = nameHolder(clean);
  if (!holder) return [`No character is called "${clean}".`];
  const [accountId, characterId] = holder.split(":") as [string, string];
  const online = everySession().find((s) => s.accountId.toLowerCase() === accountId);
  if (online && online.characterLoaded && online.record.id === characterId) {
    return [`${clean} is being played right now. /kick them (or wait until they switch) first.`];
  }
  const wasCached = getCachedAccount(accountId) !== null;
  const account = await loadAccount(accountId, online?.player.nickname ?? "offline");
  const record = findCharacter(account, characterId);
  if (!record) {
    if (await freeNameIfStale(clean)) return [`"${clean}" had no character behind it any more; the name is free.`];
    return [`Couldn't find ${clean} in account ${accountId}.`];
  }
  const out: string[] = [];
  if (op === "info") {
    out.push(`${record.characterName}: ${holder}, created ${new Date(record.createdAt).toISOString().slice(0, 10)}, last played ${record.lastPlayedAt ? new Date(record.lastPlayedAt).toISOString().slice(0, 10) : "never"}, faction ${record.faction}`);
  } else if (op === "delete") {
    const gang = gangDeleteRefusal(holder);
    if (gang) out.push(gang);
    else {
      archiveCharacter(account, characterId);
      removeDeletedCharacter(holder);
      audit("admin", `${by} deleted "${record.characterName}" (${holder}); archived in the account`);
      out.push(`Deleted ${clean} (kept in the account's archive). The name is free.`);
    }
  } else if (op === "rename") {
    const next = sanitizeCharacterName(newName);
    if (!next || !next.includes(" ")) out.push("Give the new name as First Last.");
    else {
      await freeNameIfStale(next);
      if (!renameCharacter(accountId, record, next)) out.push(`"${next}" is taken.`);
      else {
        audit("admin", `${by} renamed "${clean}" to "${next}" (${holder})`);
        out.push(`Renamed ${clean} to ${next}.`);
      }
    }
  } else {
    out.push("Use info, delete, rename or free.");
  }
  await saveAccount(accountId);
  if (online && !online.characterLoaded) sendScreen(online);
  if (!wasCached && !online) await releaseAccount(accountId);
  return out;
}

export function init(router: CommandRouter): void {
  router.register({
    name: "achar",
    usage: "/achar <info|delete|rename|free> <First Last> [| New Name]",
    description: "Admin: look up, delete, rename a character, or free a stuck name. Rename: /achar rename Old Name | New Name",
    category: "Admin",
    adminOnly: true,
    allowInLobby: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: async ({ player, args }) => {
      const op = (args[0] ?? "").toLowerCase();
      const [oldName, newName] = args.slice(1).join(" ").split("|").map((x) => x.trim()) as [string, string | undefined];
      for (const line of await characterAdmin(op, oldName ?? "", newName ?? "", `staff ${player.nickname}`)) chatTo(player, line, CHAT_COLORS.admin);
    },
  });

  router.register({
    name: "unstuck",
    usage: "/unstuck",
    description: "Stuck on a blank screen or with the cursor showing? Closes our screens and puts you back on track.",
    category: "General",
    allowInLobby: true,
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session) return;
      console.log(`[cfrp] /unstuck from ${player.nickname}: stage ${session.stage}, in world ${session.characterLoaded}`);
      if (session.characterLoaded) {
        send(player, "cfrp:unstuck", null);
        releaseIfStuck(session, "/unstuck");
        groundCheckHere(session);
        chatTo(player, "Screens closed and controls handed back. Under the floor? You'll be lifted onto it in a moment.", CHAT_COLORS.amber, SERVER_BRAND);
        return;
      }
      if (!session.authenticated) return sendAuth(session);
      if (session.stage === "appearance" && session.creatingId) {
        // Finish creation with whatever look they have now, rather than leave them on a blank screen.
        chatTo(player, "Entering the Commonwealth with your current look. /look rebuilds it later.", CHAT_COLORS.amber, SERVER_BRAND);
        return finishCreation(session);
      }
      sendScreen(session);
      sendStage(session, session.pendingCharacterId ? "entering" : "select");
    },
  });

  router.register({
    name: "charselect",
    aliases: ["logout", "switch"],
    usage: "/charselect",
    description: "Leave the world and return to the character screen.",
    category: "General",
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session) return;
      if (session.record.jailSecondsRemaining > 0) return chatTo(player, "Serve your sentence first.", CHAT_COLORS.warning);
      const wait = session.lastHurtAt + CHARACTERS.switchCombatLockSeconds * 1000 - Date.now();
      if (wait > 0) return chatTo(player, `You were hurt recently. Wait ${Math.ceil(wait / 1000)} s.`, CHAT_COLORS.warning);
      const name = session.record.characterName;
      deactivateCharacter(session);
      enterLobby(session);
      chatTo(player, `${name} has left the Commonwealth for now.`, CHAT_COLORS.amber, SERVER_BRAND);
    },
  });

  router.register({
    name: "look",
    usage: "/look",
    description: "Rebuild your character's look (only when none is saved).",
    category: "General",
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session) return;
      if (session.record.appearance && !isAdmin(player)) {
        return chatTo(player, "Your look is already set. Ask staff if it needs changing (/alook).", CHAT_COLORS.warning);
      }
      player.openLookEditor();
    },
  });

  router.register({
    name: "alook",
    usage: "/alook <id|name>",
    description: "Admin: open the look editor for a player.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0]);
      if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      found.player.openLookEditor();
      audit("admin", `${player.nickname} opened the look editor for ${found.player.nickname}`);
      notify(player, `Look editor opened for ${found.player.nickname}.`, "success");
    },
  });
}

export function start(): void {
  /* the screen is driven by player events */
}

export function stop(): void {
  lobbyThrottle.clear();
}
