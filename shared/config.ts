/**
 * Commonwealth Frontier RP: all tunables, Fallout 4 form IDs and world data.
 *
 * Server-side runtime module. The client never imports this file at runtime (it only sees
 * shared/types.ts, type-only), so nothing here is ever sent to players.
 *
 * FORM IDS: base-game (Fallout4.esm) records, verified against the item tables of the Fallout wiki.
 *
 * LOCATIONS: only `spawn.sanctuary` is a measured coordinate (it is the spawn the official
 * fallout.mp tutorials use). Every other default is an estimate flagged `estimated: true`.
 * Stand on the spot in game and run `/setloc <key>` (admin) to calibrate it: the override is
 * written to fmp-data/commonwealth-rp/world.json and wins over these defaults from then on.
 * The server logs every location that is still uncalibrated when the resource starts.
 */
import type {
  CaravanRouteDefinition,
  ChemLabDefinition,
  ChemRecipe,
  ClinicDefinition,
  FactionDefinition,
  FactionId,
  FenceDefinition,
  HeistSafeDefinition,
  RadioChannelDefinition,
  SafeZoneDefinition,
  WorldLocation,
} from "./types.js";

// ---------------------------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------------------------

/** Must match the resource folder name and package.json "name". */
export const RESOURCE_NAME = "commonwealth-rp";
export const SERVER_BRAND = "Commonwealth Frontier RP";
export const COMMUNITY_NAME = "Derivative Gaming";

/** The Commonwealth exterior worldspace. */
export const COMMONWEALTH = 0x3c;
/**
 * Diamond City's market is its own exterior worldspace (DiamondCityWorld), not part of the
 * Commonwealth one. 0xF94 as given by the server owner; the server checks it against the game's
 * data files at start and logs if it does not know it.
 */
export const DIAMOND_CITY_WORLD = 0xf94;

/**
 * Staff access is locked to these Discord IDs.
 *
 * Owner accounts are filed under these IDs. Staff access is a bound `accountId` only: the server
 * operator binds it with the one-time claim code (server/owner.ts, /claimowner) or
 * `cfrp-bind-owner <serverId>` in the console. The client-reported `discordId` is unverified and
 * often empty, so it is never required.
 */
export const OWNER_DISCORD_IDS: readonly string[] = ["96915452877348864"];

// ---------------------------------------------------------------------------------------------
// Form IDs (Fallout4.esm)
// ---------------------------------------------------------------------------------------------

export const FORMS = {
  // Currency and tools
  CAPS: 0x0000000f,
  /** The Pip-Boy itself (ARMO "Pipboy"): without it in the inventory, TAB opens a broken Pip-Boy. */
  PIPBOY: 0x00021b3b,
  BOBBY_PIN: 0x0000000a,
  PREWAR_MONEY: 0x00059b02,
  FUSION_CORE: 0x00075fe4,

  // Aid and chems
  STIMPAK: 0x00023736,
  RADAWAY: 0x00023742,
  RAD_X: 0x00024057,
  MED_X: 0x00033779,
  BUFFOUT: 0x00033778,
  PSYCHO: 0x0003377d,
  MENTATS: 0x0003377b,
  JET: 0x000366c5,
  DADDY_O: 0x00156d0b,
  PURIFIED_WATER: 0x000366c0,
  NUKA_COLA_QUANTUM: 0x0004835f,

  // Ingredients and junk components
  ANTISEPTIC: 0x001bf72f,
  ADHESIVE: 0x001bf72e,
  ACID: 0x001bf72d,
  FERTILIZER: 0x001bf730,
  BLOATFLY_GLAND: 0x0002c59e,
  BLOODBUG_PROBOSCIS: 0x00028668,
  GLOWING_FUNGUS: 0x001c0fc3,
  HUBFLOWER: 0x001c3fdc,
  MUTFRUIT: 0x00033102,
  PLASTIC: 0x0006907f,
  CLOTH: 0x000aec5f,
  STEEL: 0x000731a4,
  CIRCUITRY: 0x0006907b,
  GOLD: 0x000aec62,
  SILVER: 0x000aec66,

  // Weapons and ammo
  PISTOL_10MM: 0x00004822,
  PIPE_GUN: 0x00024f55,
  BASEBALL_BAT: 0x0008e736,
  BATON: 0x0008c14d,
  AMMO_10MM: 0x0001f276,
  AMMO_38: 0x0004ce87,

  // Factions
  PLAYER_FACTION: 0x0001c21c,

  // ---- Master Careers -------------------------------------------------------------------
  // Verification key: [2] two sources agree (or matches an ID above), [1] one source (Fallout
  // wiki item tables / gameplay.tips item list), worth a spot check with `player.additem` before launch.

  // Junk components [1, Fallout wiki "Fallout 4 junk items"; steel and cloth match the IDs above]
  WOOD: 0x000731a3,
  LEATHER: 0x000aec64,
  COPPER: 0x0006907c,
  ALUMINUM: 0x0006907a,
  LEAD: 0x000aec63,
  OIL: 0x001bf732,
  SCREW: 0x00069081,
  GEAR: 0x0006907e,
  SPRING: 0x00069082,
  BONE: 0x000aec5d,
  CRYSTAL: 0x0006907d,
  NUCLEAR_MATERIAL: 0x00069086,
  FIBER_OPTICS: 0x00069087,
  GLASS: 0x00069085,
  RUBBER: 0x00106d98,

  // Raw meat [1, Fallout wiki "Fallout 4 consumables"]
  RADROACH_MEAT: 0x00033106,
  BLOATFLY_MEAT: 0x000330f4,
  MOLE_RAT_MEAT: 0x00033101,
  DOG_MEAT: 0x000330fb,
  RADSTAG_MEAT: 0x0004a14f,
  BRAHMIN_MEAT: 0x0004a13f,
  MIRELURK_MEAT: 0x000330ff,
  RADSCORPION_MEAT: 0x00074d10,
  YAO_GUAI_MEAT: 0x00047660,
  DEATHCLAW_MEAT: 0x00074d0e,

  // Cooked food [1]
  MOLE_RAT_CHUNKS: 0x00046943,
  VEGETABLE_SOUP: 0x0004a3b9,
  GRILLED_RADSTAG: 0x00046952,
  RIBEYE_STEAK: 0x0004695a,
  RADSTAG_STEW: 0x0004696a,
  MIRELURK_CAKE: 0x0004a152,
  YAO_GUAI_ROAST: 0x0004696d,
  DEATHCLAW_STEAK: 0x00101293,

  // Produce and drink [1; purified water and mutfruit match the IDs above]
  DIRTY_WATER: 0x000366bf,
  CORN: 0x000330f8,
  TATO: 0x0009dcc4,
  CARROT: 0x000f742e,
  RAZORGRAIN: 0x000e0043,
  TARBERRY: 0x000d981d,
  BLOODLEAF: 0x001c25ee,
  BRAIN_FUNGUS: 0x001c0fc2,
  SILT_BEAN: 0x001be2ab,
  NUKA_COLA: 0x0004835d,
  BEER: 0x0011ea93,
  MOONSHINE: 0x00050c28,
  WHISKEY: 0x000366c1,
  BOURBON: 0x000366c4,
  REFRESHING_BEVERAGE: 0x00058ab8,

  // Chems [1; the base chems above are [2]]
  ADDICTOL: 0x000459c5,
  CALMEX: 0x00058aa7,
  BERRY_MENTATS: 0x000518bb,
  BUFFTATS: 0x00058aa5,

  // Weapons [2 unless marked]
  MACHETE: 0x00033fe0,
  COMBAT_KNIFE: 0x000913ca,
  LEAD_PIPE: 0x000fc9c3,
  PIPE_WRENCH: 0x000d83bf,
  SLEDGEHAMMER: 0x000e7ab9, // [1] a second list gives 0x0005df2e; one of the two is a variant
  BOARD: 0x0005c250, // [1]
  PIPE_BOLT_ACTION: 0x0014831a, // [1]
  HUNTING_RIFLE: 0x0004f46a,
  COMBAT_RIFLE: 0x000df42e, // [1]
  AMMO_308: 0x0001f66b, // [1]
  SHOTGUN_SHELL: 0x0001f673, // [1]

  // Armor and apparel [1, gameplay.tips item list]
  LEATHER_CHEST: 0x0007b9c6,
  LEATHER_ARM_LEFT: 0x0007b9c7,
  LEATHER_LEG_LEFT: 0x0007b9c4,
  METAL_CHEST: 0x000536c4,
  COMBAT_ARMOR_CHEST: 0x0011d3c3,
  BASEBALL_CAP: 0x00144f04,
  NEWSBOY_CAP: 0x000a740e,
  FLANNEL_AND_JEANS: 0x00117eb9,
  DRIFTER_OUTFIT: 0x000b2d8d,
  MILITARY_FATIGUES: 0x0016892c,
  ROAD_LEATHERS: 0x000af0e2,
  LAB_COAT: 0x00178b68,
  GREY_SUIT: 0x001bddfa,
  YELLOW_FEDORA: 0x000df457,
  YELLOW_TRENCH_COAT: 0x000df455,
  VAULT_111_JUMPSUIT: 0x0001eed7,
  ARMY_HELMET: 0x00023432,
  RAIDER_CHEST: 0x0018e415, // [1]
  VAULT_TEC_LAB_COAT: 0x00068cf3, // [1, segmentnext list]
} as const;

// ---------------------------------------------------------------------------------------------
// Gameplay tunables
// ---------------------------------------------------------------------------------------------

/**
 * The economy's master dials. Each multiplies one caps faucet (or the vendor prices that drain
 * caps back out), so the whole economy can be loosened or tightened from here without touching
 * individual routes, safes, quests or shelves. 1 is the tuned baseline; see the README's
 * "Economy" table for the earnings per hour each activity is tuned to.
 */
export const ECONOMY = {
  /** Career quest cap rewards (templated and milestones). */
  questCaps: 1,
  /** Caravan contract payouts (deposits are unaffected). */
  caravanPay: 1,
  /** Caps found in heist safes and terminals. */
  heistCaps: 1,
  /** On-duty faction pay every payday. */
  dutyPay: 1,
  /** Every vendor's shelf prices (and so what they pay you, which is a share of it). */
  vendorPrices: 1,
  /** Mercenary Masters: most caps one hostile kill pays. */
  masterContractCap: 12,
  /** Job board pay (shared/jobs.ts): every job's caps. */
  jobPay: 1,
} as const;

/** The custom HUD (client/hud.ts, ui/hud.css). */
export const HUD_CUSTOM = {
  /** Draw our own health, AP and ammo, and hide the game's meters. False: the game's HUD as it is. */
  enabled: true,
  /** Close the game's own barter screen: trade goes through the hub traders (shared/vendors.ts). */
  blockGameBarter: true,
} as const;

export const GAMEPLAY = {
  /**
   * The game difficulty every player is held at (re-applied on spawn and every few minutes). Not
   * "survival": the game's own Survival runs its own hunger, thirst, sleep ("Tired") and illness on
   * top of ours (server/needs.ts, server/disease.ts). Normal: 1x damage both ways.
   */
  difficulty: "normal" as "veryEasy" | "easy" | "normal" | "hard" | "veryHard" | "survival",
  /** Minutes between re-applying the difficulty, so nothing (a console, a mod) leaves Survival on. */
  difficultyRecheckMinutes: 5,
  /** Refuse every fast travel request, Survival or not. */
  blockFastTravel: true,
  startingCaps: 150,
  /** Given once, on a character's first spawn only (never on later logins). */
  starterKit: [
    // A basic sidearm so nobody walks out defenceless: the cheapest gun the traders sell, and two
    // magazines' worth of its .38 rounds (about 135 caps of value at trader prices).
    { form: FORMS.PIPE_GUN, count: 1 },
    { form: FORMS.AMMO_38, count: 40 },
    { form: FORMS.STIMPAK, count: 2 },
    { form: FORMS.PURIFIED_WATER, count: 3 },
    { form: FORMS.MUTFRUIT, count: 2 },
    { form: FORMS.BOBBY_PIN, count: 3 },
  ],
  autosaveMs: 5 * 60 * 1000,
  /** Duty pay tick for on-duty faction members. */
  paydayMinutes: 30,
  /** Seconds between /name changes for non-admins. */
  nameChangeCooldownSeconds: 24 * 60 * 60,
  maxPayPerTransfer: 100000,
} as const;

/** Server login: a username and a 4-digit PIN on top of the verified fallout.mp account. */
export const ACCOUNTS = {
  usernameMin: 3,
  usernameMax: 20,
  pinLength: 4,
  /** Wrong PINs (or usernames) in a row before logins are refused for a while. */
  maxFailures: 5,
  lockoutMinutes: 15,
  /** Names nobody may register (compared case-insensitively). */
  reservedUsernames: ["admin", "administrator", "staff", "owner", "moderator", "mod", "server", "system", "console", "derivative", "derivativegaming"],
} as const;

/** Character creation and select. */
export const CHARACTERS = {
  maxPerAccount: 3,
  nameMin: 3,
  nameMax: 32,
  backstoryMin: 40,
  backstoryMax: 1200,
  ageMin: 16,
  ageMax: 90,
  /** Fallout 4's own creation rules: every stat 1 to 10, 28 points in all (7 base + 21 to spend). */
  specialMin: 1,
  specialMax: 10,
  specialTotal: 28,
  /** Deleted characters kept in the account file for staff to restore by hand. */
  archiveLimit: 10,
  /** Seconds a character must wait after taking damage before /charselect works. */
  switchCombatLockSeconds: 30,
  /** Starting factions a new character may pick; the rest are joined in game. */
  startingFactions: [
    { id: "civilian", blurb: "Honest work: settlements, caravans, trade. Lawmen recruit from here in game." },
    { id: "outlaws", blurb: "Raiders, fences and chem cooks. Heists and robbery pay, until a lawman catches up." },
  ] as const,
  origins: [
    { id: "native", label: "Commonwealth Native", blurb: "Born under the irradiated sky between Concord and the Glowing Sea." },
    { id: "diamond", label: "Diamond City Born", blurb: "Raised behind the Great Green Jewel's walls; knows the market and its rules." },
    { id: "vault", label: "Vault Dweller", blurb: "Recently out of a Vault-Tec shelter, blinking at a world nobody warned them about." },
    { id: "drifter", label: "Capital Drifter", blurb: "Walked up from the Capital Wasteland with a pack and a past." },
    { id: "settler", label: "Farmstead Settler", blurb: "Tilled tatos and mutfruit until the raiders came one time too many." },
    { id: "trader", label: "Caravan Hand", blurb: "Grew up walking brahmin between settlements for whoever paid." },
  ],
  /**
   * Starter outfits, picked in the Background step and equipped on the character's first spawn.
   * `origins` lists who may pick it; `factions`, when set, also limits it by starting allegiance.
   * Apparel form IDs are marked in FORMS ([1] = one source: spot-check with player.additem).
   */
  outfits: [
    { id: "vault_suit", label: "Vault 111 Jumpsuit", blurb: "Blue and gold, still smelling of cryo fluid.", origins: ["vault"], items: [{ form: FORMS.VAULT_111_JUMPSUIT, count: 1, equip: true }] },
    { id: "vault_labcoat", label: "Vault-Tec Lab Coat", blurb: "Overseer's staff issue. Too clean for the wasteland.", origins: ["vault"], items: [{ form: FORMS.VAULT_TEC_LAB_COAT, count: 1, equip: true }] },
    { id: "settler_flannel", label: "Settler Flannel", blurb: "Flannel shirt, patched jeans and a ball cap.", origins: ["settler", "native", "trader"], items: [{ form: FORMS.FLANNEL_AND_JEANS, count: 1, equip: true }, { form: FORMS.BASEBALL_CAP, count: 1, equip: true }] },
    { id: "drifter", label: "Drifter Outfit", blurb: "Layers for a long road and cold nights.", origins: ["drifter", "native", "trader"], items: [{ form: FORMS.DRIFTER_OUTFIT, count: 1, equip: true }] },
    { id: "road_leathers", label: "Road Leathers", blurb: "Caravan wear: cracked leather that has seen every road.", origins: ["trader", "drifter"], items: [{ form: FORMS.ROAD_LEATHERS, count: 1, equip: true }] },
    { id: "city_suit", label: "Diamond City Suit", blurb: "A clean grey suit and a newsboy cap. Upper Stands money.", origins: ["diamond"], items: [{ form: FORMS.GREY_SUIT, count: 1, equip: true }, { form: FORMS.NEWSBOY_CAP, count: 1, equip: true }] },
    { id: "city_worker", label: "Market Worker", blurb: "Work clothes from the Diamond City market.", origins: ["diamond", "settler"], items: [{ form: FORMS.FLANNEL_AND_JEANS, count: 1, equip: true }, { form: FORMS.NEWSBOY_CAP, count: 1, equip: true }] },
    { id: "fatigues", label: "Surplus Fatigues", blurb: "Pre-war army surplus and a dented helmet.", origins: ["native", "drifter", "settler"], items: [{ form: FORMS.MILITARY_FATIGUES, count: 1, equip: true }, { form: FORMS.ARMY_HELMET, count: 1, equip: true }] },
    { id: "raider", label: "Raider Gear", blurb: "Road leathers and a raider chest plate. Outlaws only.", origins: ["native", "drifter", "settler", "trader", "diamond", "vault"], factions: ["outlaws"], items: [{ form: FORMS.ROAD_LEATHERS, count: 1, equip: true }, { form: FORMS.RAIDER_CHEST, count: 1, equip: true }] },
  ] as readonly { id: string; label: string; blurb: string; origins: readonly string[]; factions?: readonly FactionId[]; items: readonly { form: number; count: number; equip: boolean }[] }[],
} as const;

export const SPECIAL_STATS = ["Strength", "Perception", "Endurance", "Charisma", "Intelligence", "Agility", "Luck"] as const;

/** /me and /do float as text over the speaker's head for players in range (RANGES.me / RANGES.do). */
export const OVERHEAD = {
  /** Seconds a line stays up (it fades over the last second). */
  seconds: 8,
  /** Lines stacked over one head; older ones drop off. */
  maxLines: 3,
  /** Also print /me and /do in local chat, as before. */
  alsoInChat: false,
};

/**
 * Native world text (server/worldtext.ts): things drawn by the game itself with TextLabel and
 * Checkpoint instead of the web overlay, so game capture (Medal, OBS game capture) records them.
 * Heights are game units above the feet (a body is about 128 tall). Colors are 0xRRGGBBAA.
 * The look of label text can't be changed from scripts (fallout.mp 0.5.2), so tune these by eye.
 */
export const NATIVE_TEXT = {
  /** /me and /do: the lowest line sits this high over the speaker (the nametag is just under it). */
  overheadHeight: 168,
  /** How far apart two stacked text lines are, in game units. Raise it if lines overlap. */
  overheadLineUnits: 11,
  /** Characters per line before wrapping, and the most lines over one head at once. */
  overheadWrap: 44,
  overheadMaxRows: 8,
  meColor: 0xc89bffff,
  doColor: 0x9bc4ffff,
  /** Third eye: the label on what you aim at (only you see it). Height over a body, and over a spot. */
  eyeBodyHeight: 92,
  eyeSpotHeight: 110,
  eyeColor: 0xffb000ff,
  /** Waypoint beacon: a column of light at the place, with its name and distance on top. */
  beaconColor: 0xffb00040,
  beaconTextColor: 0xffb000ff,
  beaconRadius: 26,
  beaconHeight: 700,
  /** The distance on the beacon is rewritten when it changes by this much (fewer updates = less traffic). */
  beaconStep: 50,
} as const;

export const RANGES = {
  /** Plain IC speech typed into chat. */
  say: 1500,
  whisper: 250,
  shout: 4000,
  me: 2000,
  do: 2000,
  /** /pay, show ID, frisk, cuff, revive, rob. */
  interact: 350,
  /** Players offered in the interaction wheel. */
  interactionScan: 600,
  /** Proximity voice: game units. */
  voiceDefault: 1500,
  voiceWhisper: 300,
  voiceShout: 3500,
} as const;

export const MEDICAL = {
  bleedoutMs: 120 * 1000,
  giveUpAfterMs: 30 * 1000,
  reviveSeconds: 4,
  reviveItem: FORMS.STIMPAK,
  /** Share of max health a revived patient stands up with. */
  reviveHealthFraction: 0.35,
  /** If a player disconnects while bleeding out, they wake at a clinic and pay this much extra (any level). */
  combatLogPenalty: 100,
  /**
   * Waking at a clinic: free below freeBelowLevel (Wasteland level), then perLevel caps per level above
   * it, never more than the clinic's own fee. Downed by an NPC or creature costs npcShare of that.
   */
  clinicFreeBelowLevel: 10,
  clinicPerLevel: 3,
  clinicNpcShare: 0.5,
  /** Lethal damage threshold: a hit that would leave less than this is treated as fatal. */
  lethalHealthFloor: 1,
  /** A downed player's screen counts players this close who carry a Stimpak. */
  medicHintRange: 3500,
} as const;

export const LAW = {
  /** Seconds of jail per cap of bounty, clamped by min/max. */
  jailSecondsPerCap: 0.6,
  jailMinSeconds: 120,
  jailMaxSeconds: 30 * 60,
  /** Share of a bounty the city pays the arresting officer on top of any escrow. */
  arrestRewardShare: 0.25,
  minPlayerBounty: 50,
  maxPlayerBounty: 50000,
  /** Bounty for robbing a cuffed or downed player. */
  robberyBounty: 250,
  /** Share of the victim's caps a robbery takes. */
  robberyShare: 0.5,
  robberyMaxCaps: 2000,
  /** Cuffing an innocent (no bounty) is allowed but logged; these are the same-faction rules. */
  allowCuffingLawmen: false,
} as const;

/** Voice tiers (0 whisper, 1 normal, 2 shout are the game's own player-selectable tiers). */
export const VOICE = {
  tierRanges: [RANGES.voiceWhisper, RANGES.voiceDefault, RANGES.voiceShout] as const,
  /** Range given to a talker keying a radio channel: effectively the whole map. */
  radioRange: 1000000,
} as const;

// ---------------------------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------------------------

const cw = (x: number, y: number, z: number, heading = 0, estimated = true): WorldLocation => ({
  position: { x, y, z },
  heading,
  space: { worldSpace: COMMONWEALTH },
  estimated,
});

/** A spot inside Diamond City's market worldspace. */
const dc = (x: number, y: number, z: number, heading = 0, estimated = true): WorldLocation => ({
  position: { x, y, z },
  heading,
  space: { worldSpace: DIAMOND_CITY_WORLD },
  estimated,
});

/** Every named place. Calibrate with /setloc <key>; list with /locs. */
export const LOCATIONS: Readonly<Record<string, WorldLocation>> = {
  // Measured: the spawn used by the official fallout.mp tutorials.
  "spawn.sanctuary": cw(-80768, 88174, 8199, 0, false),
  // The main hub and default spawn: just inside Diamond City's main gate, in the market's own
  // worldspace (coordinates from the server owner). /setloc spawn.diamondcity moves it.
  "spawn.diamondcity": dc(-3650, -3150, 210),
  // Where players wait (invisible, frozen) while they pick or create a character. Move it somewhere
  // quiet with /setloc lobby.charselect: they become visible there while in the look editor.
  "lobby.charselect": cw(-80168, 88174, 8199),

  // Estimates (calibrate in game).
  "clinic.sanctuary": cw(-80240, 88620, 8199),
  "clinic.diamondcity": dc(-1700, -650, 165),
  "stash.diamondcity": dc(-1300, -450, 165),
  "room.dugout_1": dc(-1900, 600, 165),
  "room.dugout_2": dc(-1950, 680, 165),
  "room.dugout_3": dc(-2000, 760, 165),
  "room.market_1": dc(-600, 900, 420),
  "room.market_2": dc(-300, 1200, 165),
  "room.highrise": dc(-2400, -1400, 640),
  "stash.sanctuary": cw(-80500, 88400, 8199),
  /** Diamond City's gate, outside (Commonwealth) and inside (Diamond City): where /track leads you between the two. */
  "gate.diamondcity.outside": cw(-5750, -9900, 620),
  "gate.diamondcity.inside": dc(-3900, -3400, 210),
  "jail.diamondcity": dc(-3300, -2700, 210),
  "jail.release": dc(-3500, -3000, 210),
  "safezone.sanctuary": cw(-80768, 88174, 8199),
  "safezone.diamondcity": dc(-1330, -210, 165),

  "heist.concord_speakeasy": cw(-61800, 71900, 5850),
  "heist.lexington_strongbox": cw(-40100, 50600, 3400),
  "heist.bunkerhill_vault": cw(15600, 19800, 1100),
  "heist.redrocket_ledger": cw(-72650, 80500, 7650),

  "lab.concord_basement": cw(-62600, 72800, 5600),
  "lab.corvega_backroom": cw(-44300, 45900, 3100),

  "fence.concord": cw(-62100, 73300, 5700),
  "fence.lexington": cw(-41000, 51200, 3350),

  "caravan.sanctuary": cw(-80000, 87400, 8150),
  "caravan.redrocket": cw(-72300, 80100, 7650),
  "caravan.concord": cw(-62900, 72200, 5800),
  "caravan.bunkerhill": cw(16200, 20600, 1100),
  "caravan.diamondcity": cw(-5900, -10200, 620),

  // Master Careers: gathering nodes (career.node.*) and work stations (career.station.*).
  "career.node.scrap_sanctuary": cw(-79400, 89300, 8150),
  "career.node.scrap_redrocket": cw(-71900, 79800, 7650),
  "career.node.ore_thicket": cw(-49500, 79000, 4900),
  "career.node.scrap_corvega": cw(-43600, 46600, 3100),
  "career.node.ore_quincy": cw(52000, -50000, 1200),
  "career.node.scrap_robotics": cw(31000, 63000, 1800),
  "career.node.ore_glowingsea": cw(-62000, -95000, 900),
  "career.node.tree_sanctuary": cw(-82300, 90400, 8250),
  "career.node.tree_concord": cw(-60200, 70400, 5600),
  "career.node.tree_wildwood": cw(-27000, 64000, 2900),
  "career.node.tree_lexington": cw(-38500, 47200, 3300),
  "career.node.tree_oldgrowth": cw(-15000, -60000, 1500),
  "career.station.smelter_redrocket": cw(-72900, 80900, 7650),
  "career.station.smelter_diamondcity": dc(-900, 250, 165),
  "career.station.sawmill_sanctuary": cw(-81200, 89600, 8200),
  "career.station.sawmill_concord": cw(-61200, 71200, 5700),
  "career.station.forge_sanctuary": cw(-80300, 87200, 8200),
  "career.station.forge_diamondcity": dc(-1000, -500, 165),
  "career.station.chem_sanctuary": cw(-80900, 87900, 8200),
  "career.station.chem_diamondcity": dc(-1800, -300, 165),
  "career.station.kitchen_sanctuary": cw(-80500, 88900, 8200),
  "career.station.kitchen_diamondcity": dc(-1450, -50, 165),
  "career.station.tailor_concord": cw(-62300, 72500, 5800),
  "career.station.tailor_diamondcity": dc(-1200, 150, 165),
  "career.station.tannery_sanctuary": cw(-81600, 88500, 8200),
  "career.station.tannery_lexington": cw(-40400, 50900, 3400),
  // Vendors (estimated: stand where the trader should be and /setloc vendor.<id>)
  "vendor.dc_arms": dc(-1600, 100, 165),
  "vendor.dc_clinic": dc(-1650, -550, 165),
  "vendor.dc_general": dc(-1100, -200, 165),
  "vendor.gn_outfitter": cw(9600, -14200, 600),
  "vendor.gn_bar": cw(9900, -14500, 600),
  "vendor.bh_trader": cw(11000, 14000, 700),
  "vendor.sanctuary_supply": cw(-80000, 88600, 8200),
  "vendor.prydwen_qm": cw(38000, 15000, 1400),
  // Job boards and posts (shared/jobs.ts): estimated, calibrate with /setloc.
  "job.board.diamondcity": dc(-1330, -210, 165),
  "job.patrol.dc_gate": dc(-3500, -3000, 210),
  "job.patrol.dc_noodles": dc(-1250, -150, 165),
  "job.patrol.dc_upper": dc(-600, 700, 420),
  "job.post.dc_radio": dc(-2100, 200, 300),
  // Police stations (server/police.ts): the terminal, armoury and uniform locker, one spot each.
  "police.diamondcity": dc(-3250, -2550, 210),
  "police.sanctuary": cw(-80450, 88700, 8199),
  "police.prydwen": cw(38150, 15150, 1400),
};

// ---------------------------------------------------------------------------------------------
// Factions
// ---------------------------------------------------------------------------------------------

const LAW_LOADOUT = [
  { form: FORMS.BATON, count: 1 },
  { form: FORMS.PISTOL_10MM, count: 1, equip: true },
  { form: FORMS.AMMO_10MM, count: 60 },
  { form: FORMS.STIMPAK, count: 2 },
];

export const FACTIONS: Readonly<Record<FactionId, FactionDefinition>> = {
  civilian: {
    id: "civilian",
    name: "Commonwealth Settler",
    shortTag: "CIV",
    side: "civilian",
    nametagColor: 0xffe6e6e6,
    chatColor: 0xe6e6e6ff,
    ranks: [{ title: "Settler", pay: 0, canManage: false }],
    dutyLoadout: [],
    radioChannels: ["civ"],
    requiresDuty: false,
  },
  dcs: {
    id: "dcs",
    name: "Diamond City Security",
    shortTag: "DCS",
    side: "lawman",
    nametagColor: 0xff5aa9ff,
    chatColor: 0x5aa9ffff,
    ranks: [
      { title: "Recruit", pay: 40, canManage: false },
      { title: "Officer", pay: 60, canManage: false },
      { title: "Sergeant", pay: 80, canManage: false },
      { title: "Lieutenant", pay: 100, canManage: true },
      { title: "Chief of Security", pay: 140, canManage: true },
    ],
    dutyLoadout: LAW_LOADOUT,
    radioChannels: ["law", "dcs", "civ"],
    requiresDuty: true,
  },
  minutemen: {
    id: "minutemen",
    name: "The Minutemen",
    shortTag: "MM",
    side: "lawman",
    nametagColor: 0xff7fc96b,
    chatColor: 0x7fc96bff,
    ranks: [
      { title: "Minuteman", pay: 40, canManage: false },
      { title: "Corporal", pay: 55, canManage: false },
      { title: "Sergeant", pay: 75, canManage: false },
      { title: "Captain", pay: 100, canManage: true },
      { title: "General", pay: 140, canManage: true },
    ],
    dutyLoadout: LAW_LOADOUT,
    radioChannels: ["law", "minutemen", "civ"],
    requiresDuty: true,
  },
  bos: {
    id: "bos",
    name: "Brotherhood of Steel",
    shortTag: "BoS",
    side: "lawman",
    nametagColor: 0xffc0c8d8,
    chatColor: 0xc0c8d8ff,
    ranks: [
      { title: "Initiate", pay: 40, canManage: false },
      { title: "Knight", pay: 65, canManage: false },
      { title: "Knight-Sergeant", pay: 85, canManage: false },
      { title: "Paladin", pay: 110, canManage: true },
      { title: "Elder", pay: 150, canManage: true },
    ],
    dutyLoadout: LAW_LOADOUT,
    radioChannels: ["law", "bos", "civ"],
    requiresDuty: true,
  },
  outlaws: {
    id: "outlaws",
    name: "Outlaws",
    shortTag: "OUT",
    side: "outlaw",
    nametagColor: 0xffff7a45,
    chatColor: 0xff7a45ff,
    ranks: [
      { title: "Drifter", pay: 0, canManage: false },
      { title: "Gunhand", pay: 0, canManage: false },
      { title: "Enforcer", pay: 0, canManage: false },
      { title: "Boss", pay: 0, canManage: true },
    ],
    dutyLoadout: [],
    radioChannels: ["outlaws", "civ"],
    requiresDuty: false,
  },
};

export const RADIO_CHANNELS: readonly RadioChannelDefinition[] = [
  { id: "law", label: "Joint Law Net", factions: ["dcs", "minutemen", "bos"] },
  { id: "dcs", label: "DCS Dispatch", factions: ["dcs"] },
  { id: "minutemen", label: "Minutemen Artillery Net", factions: ["minutemen"] },
  { id: "bos", label: "Brotherhood Secure Band", factions: ["bos"] },
  { id: "outlaws", label: "Back Alley Band", factions: ["outlaws"] },
  { id: "civ", label: "Settler Open Band", factions: [] },
];

// ---------------------------------------------------------------------------------------------
// Safe zones and clinics
// ---------------------------------------------------------------------------------------------

export const SAFE_ZONES: readonly SafeZoneDefinition[] = [
  { id: "sanctuary", name: "Sanctuary Hills", locationKey: "safezone.sanctuary", radius: 3000, height: 2000 },
  { id: "diamondcity", name: "Diamond City Market", locationKey: "safezone.diamondcity", radius: 3800, height: 2000 },
];

export const CLINICS: readonly ClinicDefinition[] = [
  { id: "sanctuary", name: "Sanctuary Field Clinic", locationKey: "clinic.sanctuary", fee: 50 },
  { id: "diamondcity", name: "Diamond City Surgery", locationKey: "clinic.diamondcity", fee: 80 },
];

export const JAIL = {
  cellKey: "jail.diamondcity",
  releaseKey: "jail.release",
  /** Prisoners who wander further than this from the cell are put back. */
  leashRadius: 600,
} as const;

// ---------------------------------------------------------------------------------------------
// Heists
// ---------------------------------------------------------------------------------------------

export const HEIST_SAFES: readonly HeistSafeDefinition[] = [
  {
    id: "concord_speakeasy",
    name: "Concord Speakeasy Safe",
    kind: "safe",
    locationKey: "heist.concord_speakeasy",
    radius: 180,
    crackSeconds: 90,
    toolForm: FORMS.BOBBY_PIN,
    toolCount: 2,
    capsMin: 250,
    capsMax: 600,
    loot: [
      { form: FORMS.PREWAR_MONEY, name: "Pre-War Money", min: 2, max: 6, chance: 0.8 },
      { form: FORMS.SILVER, name: "Silver", min: 1, max: 3, chance: 0.5 },
    ],
    cooldownMinutes: 45,
    minLawmenOnDuty: 1,
    bounty: 400,
  },
  {
    id: "lexington_strongbox",
    name: "Lexington Savings Strongbox",
    kind: "safe",
    locationKey: "heist.lexington_strongbox",
    radius: 180,
    crackSeconds: 150,
    toolForm: FORMS.BOBBY_PIN,
    toolCount: 3,
    capsMin: 500,
    capsMax: 1100,
    loot: [
      { form: FORMS.PREWAR_MONEY, name: "Pre-War Money", min: 4, max: 10, chance: 0.9 },
      { form: FORMS.GOLD, name: "Gold", min: 1, max: 2, chance: 0.35 },
    ],
    cooldownMinutes: 75,
    minLawmenOnDuty: 2,
    bounty: 800,
  },
  {
    id: "bunkerhill_vault",
    name: "Bunker Hill Trade Vault",
    kind: "safe",
    locationKey: "heist.bunkerhill_vault",
    radius: 200,
    crackSeconds: 240,
    toolForm: FORMS.BOBBY_PIN,
    toolCount: 5,
    capsMin: 1200,
    capsMax: 2500,
    loot: [
      { form: FORMS.GOLD, name: "Gold", min: 2, max: 4, chance: 0.75 },
      { form: FORMS.FUSION_CORE, name: "Fusion Core", min: 1, max: 1, chance: 0.25 },
    ],
    cooldownMinutes: 120,
    minLawmenOnDuty: 3,
    bounty: 1500,
  },
  {
    id: "redrocket_ledger",
    name: "Red Rocket Dispatch Terminal",
    kind: "terminal",
    locationKey: "heist.redrocket_ledger",
    radius: 150,
    crackSeconds: 60,
    toolForm: null,
    toolCount: 0,
    capsMin: 150,
    capsMax: 350,
    loot: [{ form: FORMS.CIRCUITRY, name: "Circuitry", min: 1, max: 3, chance: 0.6 }],
    cooldownMinutes: 30,
    minLawmenOnDuty: 1,
    bounty: 250,
  },
];

// ---------------------------------------------------------------------------------------------
// Chems
// ---------------------------------------------------------------------------------------------

export const CHEM_LABS: readonly ChemLabDefinition[] = [
  { id: "concord_basement", name: "Concord Basement Lab", locationKey: "lab.concord_basement", radius: 250 },
  { id: "corvega_backroom", name: "Corvega Back Room", locationKey: "lab.corvega_backroom", radius: 250 },
];

export const CHEM_RECIPES: readonly ChemRecipe[] = [
  {
    id: "jet",
    name: "Jet",
    output: FORMS.JET,
    outputCount: 2,
    ingredients: [
      { form: FORMS.FERTILIZER, name: "Fertilizer", count: 2 },
      { form: FORMS.PLASTIC, name: "Plastic", count: 1 },
    ],
    seconds: 45,
    contraband: true,
  },
  {
    id: "psycho",
    name: "Psycho",
    output: FORMS.PSYCHO,
    outputCount: 1,
    ingredients: [
      { form: FORMS.BLOODBUG_PROBOSCIS, name: "Bloodbug Proboscis", count: 1 },
      { form: FORMS.HUBFLOWER, name: "Hubflower", count: 1 },
      { form: FORMS.ANTISEPTIC, name: "Antiseptic", count: 1 },
    ],
    seconds: 60,
    contraband: true,
  },
  {
    id: "buffout",
    name: "Buffout",
    output: FORMS.BUFFOUT,
    outputCount: 1,
    ingredients: [
      { form: FORMS.MUTFRUIT, name: "Mutfruit", count: 2 },
      { form: FORMS.GLOWING_FUNGUS, name: "Glowing Fungus", count: 1 },
      { form: FORMS.PURIFIED_WATER, name: "Purified Water", count: 1 },
    ],
    seconds: 55,
    contraband: true,
  },
  {
    id: "daddy_o",
    name: "Daddy-O",
    output: FORMS.DADDY_O,
    outputCount: 1,
    ingredients: [
      { form: FORMS.GLOWING_FUNGUS, name: "Glowing Fungus", count: 2 },
      { form: FORMS.ACID, name: "Acid", count: 1 },
      { form: FORMS.HUBFLOWER, name: "Hubflower", count: 1 },
    ],
    seconds: 65,
    contraband: true,
  },
  {
    id: "med_x",
    name: "Med-X",
    output: FORMS.MED_X,
    outputCount: 1,
    ingredients: [
      { form: FORMS.ANTISEPTIC, name: "Antiseptic", count: 2 },
      { form: FORMS.BLOATFLY_GLAND, name: "Bloatfly Gland", count: 1 },
      { form: FORMS.PURIFIED_WATER, name: "Purified Water", count: 1 },
    ],
    seconds: 50,
    contraband: false,
  },
  {
    id: "stimpak",
    name: "Stimpak",
    output: FORMS.STIMPAK,
    outputCount: 1,
    ingredients: [
      { form: FORMS.ANTISEPTIC, name: "Antiseptic", count: 1 },
      { form: FORMS.BLOODBUG_PROBOSCIS, name: "Bloodbug Proboscis", count: 1 },
      { form: FORMS.PURIFIED_WATER, name: "Purified Water", count: 1 },
    ],
    seconds: 40,
    contraband: false,
  },
];

/** Forms a lawman confiscates on a frisk. */
export const CONTRABAND_FORMS: readonly number[] = [
  ...CHEM_RECIPES.filter((recipe) => recipe.contraband).map((recipe) => recipe.output),
];

// ---------------------------------------------------------------------------------------------
// Black market fences
// ---------------------------------------------------------------------------------------------

/** Raider 0x020749 [1: Steam NPC-codes guide], the LCharRaider list the API docs name, then a settler 0x020593 [2]. */
// Generic bases only (never unique or quest NPCs, which each client runs on its own); named with setName.
const RAIDER_BASES = [0x020749, "LCharRaider", 0x020593] as const;

const FENCE_BUYS = [
  { key: "jet", form: FORMS.JET, name: "Jet", price: 45, maxPerDeal: 20 },
  { key: "psycho", form: FORMS.PSYCHO, name: "Psycho", price: 70, maxPerDeal: 15 },
  { key: "buffout", form: FORMS.BUFFOUT, name: "Buffout", price: 60, maxPerDeal: 15 },
  { key: "daddy_o", form: FORMS.DADDY_O, name: "Daddy-O", price: 65, maxPerDeal: 15 },
  { key: "prewar_money", form: FORMS.PREWAR_MONEY, name: "Pre-War Money", price: 18, maxPerDeal: 50 },
  { key: "gold", form: FORMS.GOLD, name: "Gold", price: 55, maxPerDeal: 20 },
  { key: "silver", form: FORMS.SILVER, name: "Silver", price: 30, maxPerDeal: 20 },
  { key: "fusion_core", form: FORMS.FUSION_CORE, name: "Fusion Core", price: 180, maxPerDeal: 3 },
];

const FENCE_SELLS = [
  { key: "bobby_pin", form: FORMS.BOBBY_PIN, name: "Bobby Pin", price: 12, maxPerDeal: 20 },
  { key: "fertilizer", form: FORMS.FERTILIZER, name: "Fertilizer", price: 15, maxPerDeal: 20 },
  { key: "antiseptic", form: FORMS.ANTISEPTIC, name: "Antiseptic", price: 20, maxPerDeal: 20 },
  { key: "plastic", form: FORMS.PLASTIC, name: "Plastic", price: 8, maxPerDeal: 30 },
  { key: "hubflower", form: FORMS.HUBFLOWER, name: "Hubflower", price: 14, maxPerDeal: 20 },
  { key: "glowing_fungus", form: FORMS.GLOWING_FUNGUS, name: "Glowing Fungus", price: 16, maxPerDeal: 20 },
  { key: "purified_water", form: FORMS.PURIFIED_WATER, name: "Purified Water", price: 10, maxPerDeal: 20 },
];

export const FENCES: readonly FenceDefinition[] = [
  {
    id: "concord",
    name: "Slick Marlowe",
    npcBase: RAIDER_BASES,
    locationKey: "fence.concord",
    buys: FENCE_BUYS,
    sells: FENCE_SELLS,
  },
  {
    id: "lexington",
    name: "Two-Coat Hettie",
    npcBase: RAIDER_BASES,
    locationKey: "fence.lexington",
    buys: FENCE_BUYS,
    sells: FENCE_SELLS,
  },
];

/** Daily market swing applied to fence prices, +/- this share. */
export const FENCE_PRICE_SWING = 0.2;
export const FENCE_INTERACT_RANGE = 300;

// ---------------------------------------------------------------------------------------------
// Caravans
// ---------------------------------------------------------------------------------------------

export const CARAVAN_ROUTES: readonly CaravanRouteDefinition[] = [
  {
    id: "sanctuary_redrocket",
    name: "Sanctuary Produce Run",
    description: "Haul tato and mutfruit crates from Sanctuary to the Red Rocket truck stop.",
    startKey: "caravan.sanctuary",
    destinationKey: "caravan.redrocket",
    arrivalRadius: 350,
    dispatchRadius: 500,
    payout: Math.round(70 * ECONOMY.caravanPay),
    deposit: 20,
    timeLimitMinutes: 8,
    cooldownMinutes: 10,
    packAnimalBase: null,
  },
  {
    id: "redrocket_concord",
    name: "Red Rocket Fuel Haul",
    description: "Move salvaged fuel canisters from Red Rocket down to the Concord traders.",
    startKey: "caravan.redrocket",
    destinationKey: "caravan.concord",
    arrivalRadius: 350,
    dispatchRadius: 500,
    payout: Math.round(100 * ECONOMY.caravanPay),
    deposit: 30,
    timeLimitMinutes: 10,
    cooldownMinutes: 12,
    packAnimalBase: null,
  },
  {
    id: "concord_bunkerhill",
    name: "Concord to Bunker Hill Supply Line",
    description: "The long road south-east. Raiders watch this one; bring friends.",
    startKey: "caravan.concord",
    destinationKey: "caravan.bunkerhill",
    arrivalRadius: 400,
    dispatchRadius: 500,
    payout: Math.round(360 * ECONOMY.caravanPay),
    deposit: 90,
    timeLimitMinutes: 30,
    cooldownMinutes: 30,
    packAnimalBase: null,
  },
  {
    id: "bunkerhill_diamondcity",
    name: "Bunker Hill Market Delivery",
    description: "Trade goods from Bunker Hill to the Diamond City gate.",
    startKey: "caravan.bunkerhill",
    destinationKey: "caravan.diamondcity",
    arrivalRadius: 400,
    dispatchRadius: 500,
    payout: Math.round(230 * ECONOMY.caravanPay),
    deposit: 60,
    timeLimitMinutes: 20,
    cooldownMinutes: 20,
    packAnimalBase: null,
  },
];

// ---------------------------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------------------------

/** Chat / TextLabel / Checkpoint colours: packed 0xRRGGBBAA. */
export const CHAT_COLORS = {
  amber: 0xffb000ff,
  green: 0x1bff80ff,
  say: 0xf2f2f2ff,
  whisper: 0xbdbdbdff,
  shout: 0xffffffff,
  me: 0xc89bffff,
  do: 0x9bc4ffff,
  ooc: 0x8a8a8aff,
  system: 0xffb000ff,
  success: 0x1bff80ff,
  warning: 0xffd24aff,
  danger: 0xff4a4aff,
  radio: 0x6fe3ffff,
  admin: 0xff5ad2ff,
} as const;

/** The custom chat box (client/ui.ts, ui/app.js): it replaces the game's own chat overlay. */
export const CHAT_UI = {
  /** False brings back fallout.mp's built-in chat. */
  custom: true,
};

/** World-object colours: packed 0xRRGGBBAA. */
export const WORLD_COLORS = {
  heistLabel: 0xffb000ff,
  heistCheckpoint: 0xffb00055,
  caravanCheckpoint: 0x1bff8066,
  downedLabel: 0xff4040ff,
  labLabel: 0x9bff6fff,
  fenceLabel: 0xffd24aff,
  vendorLabel: 0xd8f0b0ff,
  careerLabel: 0xd8f0b0ff,
  jobLabel: 0x6fe3ffff,
  jobCheckpoint: 0x6fe3ff66,
} as const;

/** Nametag colours: packed 0xAARRGGBB (BasePlayer.setNametagColor / Nametags.setLabel). */
export const NAMETAG_COLORS = {
  cuffed: 0xffffd24a,
  downed: 0xffff4040,
  talking: 0xffffb000,
  radio: 0xff6fe3ff,
  idCard: 0xffffb000,
} as const;

/**
 * NPC spawning (traders, fences, pack animals). The server can only spawn NPCs when it can read
 * Fallout 4's Data folder: set "mod": { "game_data_path": "<your Fallout 4>/Data" } in the
 * server's server.json. "auto" spawns when that works and stays quiet when it doesn't; "off" never
 * spawns; "on" always tries. The environment variable CFRP_NPC_SPAWNS (auto, on, off) overrides it.
 * /testnpc works in every mode.
 */
export const NPC_SPAWNS: { mode: "auto" | "on" | "off" } = {
  mode: ((): "auto" | "on" | "off" => {
    const env = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env?.["CFRP_NPC_SPAWNS"]?.toLowerCase();
    if (env === "on" || env === "1") return "on";
    if (env === "off" || env === "0") return "off";
    return "auto";
  })(),
};

/**
 * The audit log (MySQL cfrp_audit_log, or data/audit/*.log without a database). Lines are queued
 * and written in batches; a prune job deletes old rows in small chunks so the table stays a
 * steady size however many players there are. Days per category; anything not listed uses
 * `defaultDays`. 0 keeps that category forever.
 */
/**
 * The base game's own quests (the main story, side quests, misc. "Talk to..." entries). They belong
 * to a single-player game: on this server they are taken off every player as soon as they show.
 */
/**
 * The base game's own crime system (vanilla guards). Shooting a Diamond City guard gives the player
 * crime gold with the city's crime faction, and the guards hunt them for it. On this server that
 * slate is wiped when the player is revived, wakes at a clinic or rejoins: the RP law (/bounty,
 * arrests) is the server's own, not the game's.
 */
export const VANILLA_CRIME = {
  clearOnRecover: true,
  /** Crime factions always cleared, by editor ID; any other faction that raises a bounty is cleared too. */
  factions: ["CrimeDiamondCity", "CrimeGoodneighbor", "CrimeBunkerHill", "CrimeCovenant", "CrimeVault81"],
};

/**
 * Survival needs: hunger, thirst and energy, 0 to 100. They drain with active play (much slower
 * while idle, not at all while down, jailed or offline), come back with food, drink and sleep, and
 * only ever cost health slowly when they run out: nobody dies of an empty stomach here.
 */
export const NEEDS = {
  enabled: true,
  /** Where a brand new character starts. */
  start: 85,
  /** Points lost per minute of active play. 0.5 = about 3 hours 20 minutes from full to empty. */
  drainPerMinute: { hunger: 0.42, thirst: 0.6, energy: 0.33 },
  /** Fraction of the drain while idle (AFK) in the world. */
  idleFactor: 0.2,
  /** Extra drain per minute while sprinting most of that minute. */
  sprintEnergyPerMinute: 0.4,
  /** "Low": a warning and mild effects. "Empty": slow health loss. */
  low: 25,
  empty: 5,
  /** Health lost per minute (percent of max) for each need at "empty"; never below healthFloor of max. */
  emptyHealthPercentPerMinute: 3,
  healthFloor: 0.3,
  /** Energy at "low" or below: no sprinting. */
  noSprintBelow: 15,
  /** /rest: stand still this long in a safe zone, a rented room or at a campfire for energy. */
  restSeconds: 20,
  restEnergy: 40,
  restCooldownMinutes: 10,
  /** Sleeping in a bed (the game's sleep menu). */
  bedEnergy: 70,
  bedCooldownMinutes: 5,
};

/** What each food and drink restores (hunger, thirst, energy). Items not listed do nothing to needs. */
export const NEED_ITEMS: Record<number, { hunger?: number; thirst?: number; energy?: number }> = {
  [FORMS.PURIFIED_WATER]: { thirst: 35 },
  [FORMS.DIRTY_WATER]: { thirst: 20 },
  [FORMS.NUKA_COLA]: { thirst: 20, energy: 10 },
  [FORMS.NUKA_COLA_QUANTUM]: { thirst: 25, energy: 30 },
  [FORMS.REFRESHING_BEVERAGE]: { thirst: 40, energy: 15 },
  [FORMS.BEER]: { thirst: 15, energy: -5 },
  [FORMS.MOONSHINE]: { thirst: 10, energy: -8 },
  [FORMS.WHISKEY]: { thirst: 8, energy: -8 },
  [FORMS.BOURBON]: { thirst: 8, energy: -8 },
  [FORMS.MUTFRUIT]: { hunger: 10, thirst: 5 },
  [FORMS.TATO]: { hunger: 10 },
  [FORMS.CORN]: { hunger: 10 },
  [FORMS.CARROT]: { hunger: 8 },
  [FORMS.RAZORGRAIN]: { hunger: 6 },
  [FORMS.TARBERRY]: { hunger: 6, thirst: 4 },
  [FORMS.SILT_BEAN]: { hunger: 6 },
  [FORMS.RADROACH_MEAT]: { hunger: 8 },
  [FORMS.BLOATFLY_MEAT]: { hunger: 10 },
  [FORMS.MOLE_RAT_MEAT]: { hunger: 12 },
  [FORMS.DOG_MEAT]: { hunger: 14 },
  [FORMS.RADSTAG_MEAT]: { hunger: 16 },
  [FORMS.BRAHMIN_MEAT]: { hunger: 16 },
  [FORMS.MIRELURK_MEAT]: { hunger: 14 },
  [FORMS.RADSCORPION_MEAT]: { hunger: 16 },
  [FORMS.YAO_GUAI_MEAT]: { hunger: 18 },
  [FORMS.DEATHCLAW_MEAT]: { hunger: 20 },
  [FORMS.MOLE_RAT_CHUNKS]: { hunger: 25 },
  [FORMS.VEGETABLE_SOUP]: { hunger: 30, thirst: 15 },
  [FORMS.GRILLED_RADSTAG]: { hunger: 35 },
  [FORMS.RIBEYE_STEAK]: { hunger: 40 },
  [FORMS.RADSTAG_STEW]: { hunger: 45, thirst: 10 },
  [FORMS.MIRELURK_CAKE]: { hunger: 35 },
  [FORMS.YAO_GUAI_ROAST]: { hunger: 45 },
  [FORMS.DEATHCLAW_STEAK]: { hunger: 50 },
};

/** /report tickets and staff warnings (server/reports.ts). */
export const REPORTS = {
  /** Seconds between two reports from the same player. */
  cooldownSeconds: 60,
  /** Open tickets one player may have at once. */
  maxOpenPerPlayer: 3,
  /** Closed tickets are deleted after this many days. */
  keepClosedDays: 30,
  maxLength: 300,
  /** Warnings shown in the panel per player (all are kept). */
  warnHistoryShown: 10,
  /** A warning locks the player's screen until they press ACCEPT, which unlocks after this many seconds. */
  warnLockScreen: true,
  warnAcceptAfterSeconds: 5,
  /** Shown again this often while unaccepted (a reload, a lost page). */
  warnResendSeconds: 30,
};

/** Name recognition (server/names.ts): everyone is a stranger until they introduce themselves. */
export const NAMES = {
  enabled: true,
  /** What a character you don't know is called in chat, /me, nametags, trade and so on. */
  strangerLabel: "Stranger",
  /** /introduce with no target reaches everyone this close. */
  introduceRange: 400,
  /** Officers of the same lawman faction know each other's names. */
  factionMembersKnowEachOther: true,
  /** Members of the same gang know each other's names. */
  gangMembersKnowEachOther: true,
  /** Names one character can remember (oldest forgotten first). */
  maxKnown: 2000,
};

/** Top-right arrivals feed (server/feed.ts): new settlers, arrivals and departures. */
export const FEED = {
  enabled: true,
  /** Events are gathered this long and sent as one batch. */
  batchMs: 1500,
  /** At most this many lines per batch; the rest show as "+N more". */
  maxPerBatch: 4,
  /** Lines on screen at once (page), and how long each stays. */
  maxLines: 4,
  seconds: 9,
};

/** Personal stash: a locker per character at the hubs (server/stash.ts). */
export const STASH = {
  /** Where lockers stand (LOCATIONS keys; calibrate with /setloc) and how close (units) to use one. */
  locations: ["stash.diamondcity", "stash.sanctuary"],
  radius: 350,
  /** Different stacks a stash holds, and items in all. */
  maxStacks: 60,
  maxItems: 3000,
};

/** Player-to-player trade window (server/trade.ts). */
export const TRADE = {
  /** Both must stand this close (units) to start and to finish. */
  range: 400,
  requestSeconds: 45,
  maxStacks: 20,
};

/** Holotape messaging (server/holotape.ts). */
export const HOLO = {
  maxLength: 300,
  /** Messages kept per character (oldest dropped). */
  keepMessages: 200,
  maxContacts: 60,
  minIntervalMs: 1500,
};

/**
 * Rentable rooms (server/rooms.ts). Rent with /rent standing at the room; pay by the real day, up
 * to maxDays ahead. A rented room opens your stash and is a bed: /rest there gives bed energy.
 */
export const ROOMS = {
  maxDays: 14,
  radius: 300,
  /** Days before the end that the tenant is reminded at login. */
  remindDays: 1,
  list: [
    { id: "dugout_1", name: "Dugout Inn, Room 1", locationKey: "room.dugout_1", pricePerDay: 40 },
    { id: "dugout_2", name: "Dugout Inn, Room 2", locationKey: "room.dugout_2", pricePerDay: 40 },
    { id: "dugout_3", name: "Dugout Inn, Room 3", locationKey: "room.dugout_3", pricePerDay: 40 },
    { id: "market_1", name: "Market Shack, Upper Stands", locationKey: "room.market_1", pricePerDay: 60 },
    { id: "market_2", name: "Market Shack, by the Wall", locationKey: "room.market_2", pricePerDay: 60 },
    { id: "highrise", name: "Upper Stands Suite", locationKey: "room.highrise", pricePerDay: 120 },
  ],
};

/**
 * Rad sickness and diseases (server/disease.ts). Each one slows you down through the survival
 * needs (faster hunger, thirst or tiredness) and wears off on its own after `minutes` of play, or
 * sooner with treatment: RadAway for rad sickness; Antiseptic from any player (/treat), or the
 * clinic (/cure, for a fee) for the rest. Chemists make both.
 */
export const DISEASE = {
  enabled: true,
  /** Rads at or above this give rad sickness; it lifts when they fall below half of it. */
  radSicknessAt: 250,
  /** Chance of catching something from each raw meat or dirty water. */
  rawFoodChance: 0.08,
  dirtyWaterChance: 0.12,
  /** Chance a revived or clinic-woken player's wound goes bad. */
  woundChance: 0.15,
  clinicRadius: 400,
  clinicFee: 60,
  /** Antiseptic used per /treat. */
  treatCost: 1,
  list: {
    rad_sickness: { name: "Rad Sickness", text: "Nausea and fatigue. RadAway clears it.", minutes: 0, drain: { hunger: 1.3, thirst: 1.3, energy: 1.6 } },
    parasites: { name: "Parasites", text: "Something is eating your food before you do.", minutes: 90, drain: { hunger: 2 } },
    dysentery: { name: "Dysentery", text: "You can't keep water in.", minutes: 60, drain: { thirst: 2 } },
    infection: { name: "Infected Wound", text: "Fever and aches from a dirty wound.", minutes: 90, drain: { energy: 1.8 } },
  } as Record<string, { name: string; text: string; minutes: number; drain: { hunger?: number; thirst?: number; energy?: number } }>,
};

/**
 * Staff placement of props and NPCs (server/placement.ts). Everything placed is saved and put back
 * on every start. A placement can carry a role, a LOCATIONS key such as vendor.dc_arms or
 * career.station.forge_diamondcity: placing it also calibrates that location to the spot.
 *
 * Props are built as workshop objects linked to `workbench`, a settlement workbench the game's data
 * files place (Sanctuary's by default); fallout.mp checks nothing about where they stand. "item"
 * placements are loose items nobody can pick up: good for small set dressing.
 *
 * The editor IDs below are the base game's as best known; anything can be placed by form ID or
 * editor ID with /place, and a form the game doesn't know just fails with a message.
 */
export const PLACEMENT = {
  workbench: 0x000250fe as number | string,
  /** The preview (/placeghost, /editplace) can't confirm a spot further than this from the staff member. */
  ghostMaxDistance: 3000,
  /** /placements lists what's within this range (units). */
  listRange: 3000,
  presets: [
    { id: "workbench_cooking", label: "Cooking station", kind: "prop", form: "WorkshopCookingStation", roles: ["career.station.kitchen_"] },
    { id: "workbench_chem", label: "Chemistry station", kind: "prop", form: "WorkbenchChemistryA", roles: ["career.station.chem_", "lab."] },
    { id: "workbench_weapons", label: "Weapons workbench", kind: "prop", form: "WorkbenchWeaponsA", roles: ["career.station.forge_"] },
    { id: "workbench_armor", label: "Armor workbench", kind: "prop", form: "WorkbenchArmorA", roles: ["career.station.tailor_", "career.station.tannery_"] },
    { id: "footlocker", label: "Footlocker", kind: "prop", form: "WorkshopFootlocker01", roles: ["stash."] },
    { id: "safe", label: "Wall safe", kind: "prop", form: "WorkshopSafe01", roles: ["heist."] },
    { id: "bed", label: "Bed", kind: "prop", form: "WorkshopBed01", roles: ["room."] },
    { id: "terminal", label: "Terminal", kind: "prop", form: "WorkshopTerminal01", roles: ["job.board.", "job.post."] },
    { id: "crate", label: "Supply crate (loose item)", kind: "item", form: 0x0006907f, roles: ["caravan."] },
    { id: "npc_settler", label: "Settler NPC", kind: "npc", form: 0x00020593, roles: ["vendor.", "fence."] },
    { id: "npc_guard", label: "Guard NPC", kind: "npc", form: "LCharDiamondCityGuard", roles: ["safezone.", "jail."] },
  ] as { id: string; label: string; kind: "prop" | "item" | "npc"; form: number | string; roles: string[] }[],
};

/** /track and the MAP tab: a quest marker, a HUD distance readout and a trail of chevrons on the ground. */
export const TRACKING = {
  /** Within this many units of the place (same area) counts as arrived; the guide then switches off. */
  arriveRadius: 300,
  /** The ground trail: first chevron this far ahead, then one every crumbSpacing units, crumbCount at most. */
  crumbStart: 160,
  crumbSpacing: 200,
  crumbCount: 14,
  /** How often the client re-lays the trail (ms) and redraws it (ms). Lower is smoother and costs more. */
  refreshMs: 300,
  frameMs: 33,
  /**
   * The game can't path-find for scripts, so the trail runs straight at the target, hugging the ground.
   * When the target is in another area, it leads to the doorway first. Calibrate these keys with /setloc.
   */
  gateways: [
    { from: COMMONWEALTH, to: DIAMOND_CITY_WORLD, key: "gate.diamondcity.outside", label: "Diamond City gate" },
    { from: DIAMOND_CITY_WORLD, to: COMMONWEALTH, key: "gate.diamondcity.inside", label: "Diamond City exit" },
  ] as { from: number; to: number; key: string; label: string }[],
};

/** Pictures on placements (server/billboards.ts, client/billboards.ts). */
export const BILLBOARDS = {
  /** Largest picture file the server will fetch from Imgur. */
  maxBytes: 1_500_000,
  /** A new picture's size in game units (a person is ~128 tall), and how far above the placement its centre sits. */
  defaultWidth: 400,
  defaultHeight: 225,
  defaultUp: 200,
  maxSize: 3000,
};

export const QUESTS = {
  /** True: remove every game quest from every player's Pip-Boy and HUD. */
  suppressVanilla: true,
  /** Game quest form IDs this server uses on purpose (never removed). Empty: none. */
  allowed: [] as number[],
  /** How often (seconds) the server sweeps every player's quest list. */
  sweepSeconds: 20,
};

export const AUDIT = {
  /** Security and staff: who did what with power. */
  longDays: 365,
  long: ["admin", "owner", "auth", "name", "character", "faction"],
  /** Money and crime: needed to chase dupes, scams and griefing. */
  economyDays: 120,
  economy: ["vendor", "fence", "pay", "gang", "heist", "bounty", "law", "crime", "caravan", "job", "chems", "stash", "trade", "rent"],
  /** High-volume, low-value: crafting, duty toggles, levels, revives. */
  shortDays: 14,
  short: ["craft", "duty", "level", "medical", "holo"],
  /** Everything else (career, ...). */
  defaultDays: 45,
  /** How often the prune runs, and how many rows one DELETE removes before it yields. */
  pruneEveryMinutes: 60,
  pruneChunk: 5000,
  /** At most this many chunks per run, so a first prune of a huge table spreads over hours. */
  pruneMaxChunks: 40,
  /** Longest message kept (characters). */
  maxMessage: 1000,
  /** If the database stalls, queued lines past this go to the disk log instead of memory. */
  maxQueue: 20000,
} as const;
