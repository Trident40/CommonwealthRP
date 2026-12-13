/**
 * Commonwealth Frontier RP: shared data shapes.
 *
 * This file is TYPE-ONLY. Both halves compile it, and the client imports it with `import type`
 * exclusively, so nothing here may produce runtime code (no enums, no consts, no functions).
 * Every name the network carries is spelled out in the two payload maps at the bottom: a typo in
 * an event name on either side is a compiler error, not a silently dropped event.
 */

// ---------------------------------------------------------------------------------------------
// Core vocabulary
// ---------------------------------------------------------------------------------------------

/** Factions a character can belong to. "civilian" is the default for every new character. */
export type FactionId = "civilian" | "dcs" | "minutemen" | "bos" | "outlaws";

/** Which side of the law a faction sits on. */
export type FactionSide = "civilian" | "lawman" | "outlaw";

/** UI colour schemes the terminal overlay supports. */
export type UiTheme = "amber" | "green";

/** Tabs of the terminal overlay. */
export type UiTab = "character" | "interact" | "bounties" | "caravans" | "fence" | "chems" | "career" | "vendor" | "jobs" | "gang" | "stash" | "barter" | "holo" | "map" | "guide" | "admin" | "police";

/** Master Careers (shared/careers.ts). */
export type CareerId = "salvaging" | "woodworking" | "gunsmithing" | "chemistry" | "cooking" | "tailoring" | "hunting" | "mercenary";

/** Plain, JSON-safe position (Vector3 is a class and must not travel as one). */
export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

/** Where something stands: exactly one of the two, as the scripting API expects. */
export type SpaceRef = { worldSpace: number } | { interiorCell: number };

/** A named place in the world. */
export interface WorldLocation {
  position: Vec3Like;
  /** Facing in radians. */
  heading: number;
  space: SpaceRef;
  /**
   * True for a default whose coordinates are an estimate rather than measured in game.
   * Stand on the spot and run /setloc <key> to calibrate it; the override is saved to disk.
   */
  estimated?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Configuration shapes (instances live in shared/config.ts, server side only)
// ---------------------------------------------------------------------------------------------

export interface FactionRank {
  title: string;
  /** Monthly-style duty pay in caps, paid every payday tick while on duty. */
  pay: number;
  /** May promote / demote / recruit members of their own faction. */
  canManage: boolean;
}

export interface FactionLoadoutItem {
  form: number;
  count: number;
  /** Equip after giving (weapons, outfits). */
  equip?: boolean;
}

export interface FactionDefinition {
  id: FactionId;
  name: string;
  shortTag: string;
  side: FactionSide;
  /** Nametag tint, packed 0xAARRGGBB (BasePlayer.setNametagColor). */
  nametagColor: number;
  /** Chat accent, packed 0xRRGGBBAA (Chat / TextLabel / Checkpoint). */
  chatColor: number;
  ranks: FactionRank[];
  /** Equipment issued when a lawman clocks on, taken back when they clock off. */
  dutyLoadout: FactionLoadoutItem[];
  /** Radio channels this faction may tune. */
  radioChannels: string[];
  /** Whether members must be on duty to use police powers (lawmen only). */
  requiresDuty: boolean;
}

export interface RadioChannelDefinition {
  id: string;
  label: string;
  /** Factions allowed on it; an empty list means anyone may tune in. */
  factions: FactionId[];
}

export interface SafeZoneDefinition {
  id: string;
  name: string;
  /** Key into LOCATIONS (calibratable in game with /setloc). */
  locationKey: string;
  radius: number;
  height?: number;
}

export interface ClinicDefinition {
  id: string;
  name: string;
  /** Key into LOCATIONS. */
  locationKey: string;
  /** Caps charged for treatment after a bleedout expires (capped at what the patient carries). */
  fee: number;
}

export interface HeistLootItem {
  form: number;
  name: string;
  min: number;
  max: number;
  /** 0..1 chance the item is in the safe at all. */
  chance: number;
}

export type HeistKind = "safe" | "terminal";

export interface HeistSafeDefinition {
  id: string;
  name: string;
  kind: HeistKind;
  /** Key into LOCATIONS. */
  locationKey: string;
  /** How close the cracker must stay, game units. */
  radius: number;
  /** Seconds of uninterrupted work to open it. */
  crackSeconds: number;
  /** Item consumed to attempt it (bobby pins for safes, nothing for terminals). */
  toolForm: number | null;
  toolCount: number;
  capsMin: number;
  capsMax: number;
  loot: HeistLootItem[];
  /** Minutes before this safe can be hit again, server-wide. */
  cooldownMinutes: number;
  /** On-duty lawmen required online before anyone may start it. */
  minLawmenOnDuty: number;
  /** Bounty added to the cracker when the silent alarm trips. */
  bounty: number;
}

export interface ChemIngredient {
  form: number;
  name: string;
  count: number;
}

export interface ChemRecipe {
  id: string;
  name: string;
  output: number;
  outputCount: number;
  ingredients: ChemIngredient[];
  seconds: number;
  /** Illegal to carry: lawmen confiscate it on a frisk, and the fence pays for it. */
  contraband: boolean;
}

export interface ChemLabDefinition {
  id: string;
  name: string;
  /** Key into LOCATIONS. */
  locationKey: string;
  radius: number;
}

export interface FenceGood {
  key: string;
  form: number;
  name: string;
  /** Base caps paid to the player per unit (sell) or charged per unit (buy). */
  price: number;
  /** Max units per single transaction. */
  maxPerDeal: number;
}

export interface FenceDefinition {
  id: string;
  name: string;
  /** NPC records or leveled lists (form ID or editor ID), tried in order until one spawns. */
  npcBase: readonly (number | string)[];
  /** Key into LOCATIONS. */
  locationKey: string;
  /** What the fence pays for. */
  buys: FenceGood[];
  /** What the fence sells. */
  sells: FenceGood[];
}

export interface CaravanRouteDefinition {
  id: string;
  name: string;
  description: string;
  /** Keys into LOCATIONS. */
  startKey: string;
  destinationKey: string;
  /** Radius around the destination that completes the run. */
  arrivalRadius: number;
  /** Radius around the start the courier must stand in to take the contract. */
  dispatchRadius: number;
  payout: number;
  /** Caps the courier puts down as a deposit, refunded on delivery, forfeited on failure. */
  deposit: number;
  timeLimitMinutes: number;
  /** Minutes before the same courier can take this route again. */
  cooldownMinutes: number;
  /** Optional pack brahmin (NPC base); null for a run on foot. */
  packAnimalBase: number | string | null;
}

// ---------------------------------------------------------------------------------------------
// Persistence (server only, but the shapes are useful for admin tooling)
// ---------------------------------------------------------------------------------------------

export interface BountyRecord {
  /** Character key, `<accountId>:<characterId>`: a warrant follows the character, not the player. */
  targetKey: string;
  targetName: string;
  amount: number;
  reasons: string[];
  /** Caps held in escrow from player-posted bounties; paid out on arrest. */
  escrow: number;
  updatedAt: number;
}

export interface CharacterStats {
  arrests: number;
  timesArrested: number;
  heists: number;
  caravans: number;
  /** Job board jobs completed. */
  jobs: number;
  chemsCooked: number;
  revives: number;
}

// ---------------------------------------------------------------------------------------------
// Network DTOs
// ---------------------------------------------------------------------------------------------

export interface ProfileDTO {
  serverId: number;
  characterName: string;
  /** Last 6 hex digits of the account, safe to show (never the whole account id). */
  accountTag: string;
  faction: FactionId;
  factionName: string;
  factionTag: string;
  side: FactionSide;
  rank: number;
  rankTitle: string;
  onDuty: boolean;
  caps: number;
  bounty: number;
  cuffed: boolean;
  jailedForSeconds: number;
  radioChannel: string | null;
  radioChannels: { id: string; label: string }[];
  theme: UiTheme;
  isAdmin: boolean;
  stats: CharacterStats;
  /** "Journeyman Gunsmith", "Master Hunter"; null before a career is chosen. */
  careerTitle: string | null;
  /** Their player gang, or null. */
  gang: { id: string; name: string; tag: string; color: string; rankTitle: string } | null;
  /** The character's overall Wasteland level. */
  wasteland: WastelandDTO;
}

export interface IdCardDTO {
  characterName: string;
  factionName: string;
  rankTitle: string;
  accountTag: string;
  serverId: number;
}

export type InteractionAction =
  | "show_id"
  | "introduce"
  | "give_caps"
  | "frisk"
  | "cuff"
  | "uncuff"
  | "arrest"
  | "confiscate"
  | "revive"
  | "rob"
  | "post_bounty"
  | "gang_invite";

export interface InteractionTargetDTO {
  serverId: number;
  characterName: string;
  distance: number;
  cuffed: boolean;
  downed: boolean;
  bounty: number;
  /** Actions the server will accept from this player on this target right now. */
  actions: InteractionAction[];
}

export interface FriskResultDTO {
  targetName: string;
  caps: number;
  items: { name: string; count: number; contraband: boolean }[];
}

export interface BountyEntryDTO {
  targetName: string;
  serverId: number | null;
  amount: number;
  reasons: string[];
  online: boolean;
}

export interface CaravanRouteDTO {
  id: string;
  name: string;
  description: string;
  payout: number;
  deposit: number;
  timeLimitMinutes: number;
  /** Seconds until this courier may take the route again; 0 when available. */
  cooldownSeconds: number;
  inRange: boolean;
}

export interface CaravanStatusDTO {
  active: boolean;
  routeId: string | null;
  routeName: string | null;
  remainingSeconds: number;
  destinationName: string | null;
}

export interface FenceOfferDTO {
  key: string;
  name: string;
  price: number;
  owned: number;
  maxPerDeal: number;
}

export interface VendorOfferDTO {
  key: string;
  name: string;
  category: string;
  /** What the vendor charges for one, right now. */
  price: number;
  /** What the vendor pays for one of yours, right now (0: not buying). */
  buyPrice: number;
  stock: number;
  baseline: number;
  max: number;
  owned: number;
  /** Wasteland level needed to buy it (0: none). Selling is never gated. */
  minLevel: number;
}

export interface VendorStateDTO {
  vendorId: string;
  name: string;
  trade: string;
  hub: string;
  /** Caps the vendor has left to pay for goods. */
  purse: number;
  caps: number;
  maxPerDeal: number;
  /** Minutes until the next restock. */
  restockMinutes: number;
  offers: VendorOfferDTO[];
}

export interface FenceStateDTO {
  fenceId: string;
  fenceName: string;
  buys: FenceOfferDTO[];
  sells: FenceOfferDTO[];
  caps: number;
}

export interface ChemRecipeDTO {
  id: string;
  name: string;
  seconds: number;
  ingredients: { name: string; count: number; owned: number }[];
  craftable: boolean;
}

export interface ChemStateDTO {
  labName: string | null;
  recipes: ChemRecipeDTO[];
  cooking: { recipeId: string; remainingSeconds: number } | null;
}

export interface CareerChoiceDTO {
  id: CareerId;
  name: string;
  tagline: string;
  description: string;
  highlights: string[];
  perks: string[];
  /** What the trade makes, with the level each unlocks. */
  crafts: { name: string; minLevel: number }[];
  starterKit: string[];
  themedPerk: CareerThemedPerkDTO;
  master: { name: string; text: string };
}

export interface CareerThemedPerkDTO {
  name: string;
  text: string;
  ranks: { rank: number; level: number; unlocked: boolean }[];
}

export interface CareerPointsDTO {
  /** Points earned on every path so far, plus staff grants. */
  earned: number;
  available: number;
  every: number;
  specialCap: number;
  /** Current S.P.E.C.I.A.L. bases, and how many of each came from career points. */
  special: { stat: SpecialStat; value: number; fromPoints: number }[];
  /** Points turned into the game's own perk points. */
  perkPoints: number;
}

export interface CareerItemDTO {
  name: string;
  count: number;
  owned: number;
  material: boolean;
}

export interface CareerObjectiveDTO {
  kind: "gather" | "craft" | "kill" | "dress" | "deliver" | "service";
  label: string;
  count: number;
  progress: number;
  /** Deliver objectives: the item key to hand in, and how many the player holds. */
  deliverKey: string | null;
  owned: number;
}

export interface CareerQuestDTO {
  number: number;
  title: string;
  text: string;
  milestone: boolean;
  objectives: CareerObjectiveDTO[];
  rewardCaps: number;
  rewardXp: number;
  rewardItems: string[];
}

export interface CareerRecipeDTO {
  id: string;
  name: string;
  station: string;
  minLevel: number;
  seconds: number;
  locked: boolean;
  inputs: CareerItemDTO[];
  outputs: { name: string; count: number }[];
  craftable: boolean;
}

export interface CareerNodeDTO {
  id: string;
  name: string;
  verb: string;
  minLevel: number;
  locked: boolean;
  tools: string[];
  cooldownSeconds: number;
}

export interface CareerStateDTO {
  /** Null: the pick screen is shown. */
  career: {
    id: CareerId;
    name: string;
    title: string;
    level: number;
    maxLevel: number;
    xp: number;
    master: boolean;
    perks: string[];
    themedPerk: CareerThemedPerkDTO;
    masterBonus: { name: string; text: string; active: boolean };
  } | null;
  choices: CareerChoiceDTO[];
  points: CareerPointsDTO;
  quest: CareerQuestDTO | null;
  /** The player's own career station they are standing at, if any. */
  station: string | null;
  recipes: CareerRecipeDTO[];
  nodes: CareerNodeDTO[];
  materials: { id: string; name: string; description: string; count: number }[];
  working: { label: string; remainingSeconds: number; totalSeconds: number } | null;
  /** Quest log: every milestone (done or not) and the most recent completed quests. */
  questLog: { number: number; title: string; milestone: boolean; done: boolean }[];
  /** Compass and map markers for the current quest (empty when tracking is off). */
  tracking: boolean;
  markers: { label: string; x: number; y: number; z: number }[];
}

export interface BleedoutDTO {
  active: boolean;
  /** Milliseconds left before the clinic respawn, when active. */
  remainingMs: number;
  totalMs: number;
  /** Milliseconds before /giveup is accepted. */
  giveUpAfterMs: number;
  attackerName: string | null;
  /** down: waiting for help; clinic: being carried to the clinic (still down, still safe). */
  phase?: "down" | "clinic";
  clinicName?: string;
  /** What waking at that clinic would cost now. */
  clinicFee?: number;
  /** Players nearby carrying a Stimpak. */
  medicsNearby?: number;
}

export interface SafeZoneDTO {
  inside: boolean;
  name: string | null;
}

export interface CuffDTO {
  cuffed: boolean;
  officerName: string | null;
}

export interface ProgressDTO {
  /** Stable id of the job so the client can replace an earlier bar. */
  id: string;
  label: string;
  /** 0..1, or -1 to clear the bar. */
  progress: number;
}

export interface HeistAlertDTO {
  safeName: string;
  position: Vec3Like;
  kind: HeistKind;
}

/** What a toast is about: sets its icon, accent and sound. */
export type ToastType =
  | "info"
  | "success"
  | "warning"
  | "danger"
  | "money"
  | "xp"
  | "level"
  | "job"
  | "gang"
  | "police"
  | "medical"
  | "career"
  | "needs"
  | "admin";

export interface NotifyDTO {
  /** The message (the toast body). */
  text: string;
  /** Severity: the accent for warnings and failures, whatever the type. */
  kind: "info" | "success" | "warning" | "danger";
  type?: ToastType;
  /** Short heading; the page picks one from the type when absent. */
  title?: string;
}

/** The big centre-screen banner for a new Wasteland level. */
export interface LevelUpDTO {
  level: number;
  /** Points gained for S.P.E.C.I.A.L. or perk points. */
  points: number;
  /** What just unlocked. */
  unlocks: string[];
}

export interface WastelandDTO {
  level: number;
  xp: number;
  /** XP into this level, and XP this level needs (0 at the cap). */
  into: number;
  needed: number;
  max: boolean;
  /** The next thing that unlocks, if any. */
  next: { level: number; text: string } | null;
}

export interface RadioTalkerDTO {
  serverId: number;
  name: string;
  channel: string;
  active: boolean;
}

export interface UiOpenDTO {
  tab: UiTab;
}

export interface LabelDTO {
  serverId: number;
  text: string;
  durationMs: number;
  /** Packed 0xAARRGGBB for Nametags.setLabel. */
  color: number;
}

// ---------------------------------------------------------------------------------------------
// Character creation and select
// ---------------------------------------------------------------------------------------------

/** The seven SPECIAL stats, by the game's actor value editor IDs. */
export type SpecialStat = "Strength" | "Perception" | "Endurance" | "Charisma" | "Intelligence" | "Agility" | "Luck";

export type SpecialSheet = Record<SpecialStat, number>;

export type CharacterSex = "male" | "female";

/** One card on the character select screen. */
export interface CharacterSummaryDTO {
  id: string;
  name: string;
  age: number;
  sex: CharacterSex;
  origin: string;
  factionName: string;
  rankTitle: string;
  level: number;
  caps: number;
  /** First line or so of the backstory. */
  backstoryPreview: string;
  special: SpecialSheet;
  createdAt: number;
  lastPlayedAt: number;
  bounty: number;
  jailed: boolean;
  /** The spawn choice remembered for this character, and whether a last location exists. */
  spawnPreference: "hub" | "last";
  hasLastLocation: boolean;
}

export interface CharSelectDTO {
  accountTag: string;
  characters: CharacterSummaryDTO[];
  maxCharacters: number;
  /** The rules the creation form enforces (the server enforces them again). */
  rules: {
    nameMin: number;
    nameMax: number;
    backstoryMin: number;
    backstoryMax: number;
    ageMin: number;
    ageMax: number;
    specialMin: number;
    specialMax: number;
    specialTotal: number;
    origins: { id: string; label: string; blurb: string }[];
    factions: { id: FactionId; label: string; blurb: string }[];
    outfits: { id: string; label: string; blurb: string; origins: string[]; factions: FactionId[] | null }[];
  };
  /** Shown after a refused request (name taken, etc.). */
  error: string | null;
  /** Set when the server holds a just-created character in the appearance step. */
  appearanceFor: string | null;
}

export interface CharCreateRequest {
  name: string;
  age: number;
  sex: CharacterSex;
  origin: string;
  faction: FactionId;
  backstory: string;
  special: SpecialSheet;
  /** CHARACTERS.outfits id. */
  outfit: string;
}

/** The login step before the character screen. */
export interface AuthDTO {
  /** register: first time (username + PIN). setpin: staff reset the PIN (username kept). login: every later join. */
  mode: "register" | "setpin" | "login";
  /** The kept username, shown in setpin mode only. */
  username: string | null;
  accountTag: string;
  error: string | null;
  /** Tries left before the lockout, when a login failed. */
  attemptsLeft: number | null;
  /** Seconds until logins open again; 0 when not locked. */
  lockedForSeconds: number;
  rules: { usernameMin: number; usernameMax: number; pinLength: number };
}

/** Where the character screen stands. */
export interface CharStageDTO {
  stage: "auth" | "select" | "appearance" | "editing" | "entering" | "closed";
  message: string | null;
}

// ---------------------------------------------------------------------------------------------
// The wire contract
// ---------------------------------------------------------------------------------------------

/** Server -> client (player.emit / Events.emitAllClients). */
/** Survival needs, 0 to 100 each (server/needs.ts). */
export interface NeedsDTO {
  enabled: boolean;
  hunger: number;
  thirst: number;
  energy: number;
  /** Energy too low to sprint. */
  exhausted: boolean;
  /** Mid /rest: the seconds left; null when not resting. */
  resting: number | null;
  /** Rad sickness and diseases they have now (server/disease.ts). */
  ailments: { id: string; name: string; text: string }[];
}

export interface StashItemDTO {
  key: string;
  form: number;
  name: string;
  count: number;
  modded: boolean;
  equipped: boolean;
}

/** The stash locker (server/stash.ts). */
export interface StashDTO {
  /** The locker they stand at, null when at none (then `carried` is empty). */
  at: string | null;
  stash: StashItemDTO[];
  carried: StashItemDTO[];
  stacks: number;
  items: number;
  maxStacks: number;
  maxItems: number;
}

export interface TradeSideDTO {
  items: StashItemDTO[];
  caps: number;
  ready: boolean;
  confirmed: boolean;
}

/** The player-to-player trade window (server/trade.ts); null when there's none. */
export interface TradeDTO {
  state: "request-in" | "request-out" | "open";
  other: { name: string; serverId: number };
  mine: TradeSideDTO | null;
  theirs: TradeSideDTO | null;
  /** What they could still offer (only while open). */
  carried: StashItemDTO[];
  myCaps: number;
}

/** Holotape inbox (server/holotape.ts). */
export interface HoloDTO {
  code: string;
  signal: boolean;
  contacts: { name: string; code: string }[];
  threads: { code: string; name: string; last: number; unread: number; messages: { out: boolean; text: string; at: number }[] }[];
}

/** Third eye (hold ALT): something the eye can light up on. */
export interface EyeEntityDTO {
  /** Network id of the player or NPC. */
  id: number;
  label: string;
  kind: "player" | "npc";
}

/** A place the eye lights up on when the aim lands within r units of it. */
export interface EyeSpotDTO {
  key: string;
  label: string;
  kind: string;
  x: number;
  y: number;
  z: number;
  r: number;
}

export interface EyePointsDTO {
  entities: EyeEntityDTO[];
  spots: EyeSpotDTO[];
}

export interface EyeOptionDTO {
  id: string;
  label: string;
  /** Ask for an amount (and a reason) inline before sending. */
  input?: "amount" | "amount_reason" | "reason";
  /** Hint in the input box ("Imgur link", "Days"...). */
  placeholder?: string;
  /** Drawn in the warning colour (cuffs, robbery, staff tools). */
  tone?: "normal" | "danger" | "staff";
}

export interface EyeMenuDTO {
  token: number;
  title: string;
  subtitle: string;
  options: EyeOptionDTO[];
}

export interface ServerToClientEvents {
  "cfrp:eye:points": EyePointsDTO;
  "cfrp:eye:menu": EyeMenuDTO;
  "cfrp:profile": ProfileDTO;
  "cfrp:holo": HoloDTO;
  "cfrp:trade": TradeDTO | null;
  "cfrp:stash": StashDTO;
  "cfrp:track": TrackStateDTO;
  "cfrp:billboards": BillboardDTO[];
  /** Players and NPCs near you while a picture is near: cut out of the picture when in front of it. */
  "cfrp:billboard:actors": { ids: number[] };
  "cfrp:placer:start": PlacerStartDTO;
  "cfrp:placer:adjust": { op: string; a: number; b: number };
  "cfrp:warnlock": WarnLockDTO;
  "cfrp:feed": { lines: FeedLineDTO[] };
  /** Players around whose names this player knows (client/names.ts draws them over nametags). */
  "cfrp:names": { known: { id: number; name: string }[] };
  "cfrp:admin:propsearch": { query: string; results: { form: string; edid: string; model: string }[] };
  /** A picture in pieces (one event may carry at most 1 MiB): the page joins parts 0..n-1. */
  "cfrp:billboard:image": { hash: string; mime: string; i: number; n: number; part: string };
  /** Staff /billboard debug: asks this client what it sees. */
  "cfrp:billboard:debug": null;
  "cfrp:guide": GuideDTO | null;
  "cfrp:needs": NeedsDTO;
  "cfrp:notify": NotifyDTO;
  "cfrp:levelup": LevelUpDTO;
  "cfrp:ui:open": UiOpenDTO;
  "cfrp:ui:close": null;
  "cfrp:idcard": IdCardDTO;
  "cfrp:interaction:targets": InteractionTargetDTO[];
  "cfrp:frisk": FriskResultDTO;
  "cfrp:bounties": BountyEntryDTO[];
  "cfrp:caravan:routes": CaravanRouteDTO[];
  "cfrp:caravan:status": CaravanStatusDTO;
  "cfrp:fence": FenceStateDTO;
  "cfrp:vendor": VendorStateDTO;
  "cfrp:hudconfig": { enabled: boolean; blockGameBarter: boolean; names: Record<string, string>; staff?: boolean; customChat?: boolean };
  /** Commands this player may use, for the chat box's autocomplete. */
  "cfrp:commands": { name: string; aliases: string[]; usage: string; description: string }[];
  "cfrp:chems": ChemStateDTO;
  "cfrp:bleedout": BleedoutDTO;
  "cfrp:safezone": SafeZoneDTO;
  "cfrp:cuffed": CuffDTO;
  "cfrp:progress": ProgressDTO;
  "cfrp:heist:alert": HeistAlertDTO;
  "cfrp:radio:talker": RadioTalkerDTO;
  "cfrp:radio:reset": null;
  "cfrp:label": LabelDTO;
  "cfrp:fasttravel:blocked": null;
  "cfrp:charselect": CharSelectDTO;
  "cfrp:charstage": CharStageDTO;
  "cfrp:unstuck": null;
  "cfrp:auth": AuthDTO;
  "cfrp:career": CareerStateDTO;
  "cfrp:voice:talker": { serverId: number; name: string; active: boolean };
  "cfrp:voice:tier": { tier: number; range: number };
  "cfrp:hud": HudDTO;
  "cfrp:jobs": JobsStateDTO;
  "cfrp:gang": GangStateDTO;
  "cfrp:police": PoliceStateDTO;
  "cfrp:admin": AdminStateDTO;
  /** Find the floor under (x, y) near z with a raycast and report it (spawn safety). */
  "cfrp:groundcheck": { token: number; x: number; y: number; z: number };
  /** Staff fly camera: on/off, and a speed 1-10. */
  "cfrp:noclip": { on: boolean; speed?: number };
}

/** One job on the boards, as this character sees it. */
export interface JobOfferDTO {
  id: string;
  name: string;
  category: string;
  kind: "delivery" | "route" | "hunt" | "collect" | "hold";
  description: string;
  pay: number;
  minutes: number;
  timeLimitMinutes: number;
  /** Boards that offer it (names). */
  boards: string[];
  /** What to bring (collect, and deliveries that need goods), with how many they carry now. */
  goods: { name: string; count: number; have: number }[];
  career: string | null;
  careerXp: number;
  cooldownSeconds: number;
  /** Why they can't take it right now ("" when they can). */
  blocked: string;
  /** The board they are standing at offers it. */
  here: boolean;
}

export interface ActiveJobDTO {
  id: string;
  name: string;
  kind: JobOfferDTO["kind"];
  /** Human progress line: "Stop 2 of 4: Concord", "3 / 5 raiders", "2:10 of 5:00 at the post". */
  progressText: string;
  /** 0..1 */
  progress: number;
  remainingSeconds: number;
  /** Collect jobs: ready to hand in at a board. */
  canTurnIn: boolean;
}

export interface JobsStateDTO {
  /** The board they are standing at, or null. */
  board: string | null;
  boards: { id: string; name: string; place: string }[];
  offers: JobOfferDTO[];
  active: ActiveJobDTO | null;
  doneThisHour: number;
  maxPerHour: number;
  /** Seconds until the hourly cap frees a slot (0 if not capped). */
  capResetSeconds: number;
  totalJobs: number;
}

export interface GangMemberDTO {
  key: string;
  name: string;
  rank: number;
  rankTitle: string;
  online: boolean;
  serverId: number | null;
  joinedAt: number;
}

export interface GangInfoDTO {
  id: string;
  name: string;
  tag: string;
  color: string;
  colorCss: string;
  motto: string;
  bank: number;
  createdAt: number;
  rankNames: string[];
  maxMembers: number;
  log: { at: number; text: string }[];
}

export interface GangStateDTO {
  gang: GangInfoDTO | null;
  /** Their rank in it (0..3), -1 when not in a gang. */
  myRank: number;
  members: GangMemberDTO[];
  /** Invites waiting for them. */
  invites: { gangId: string; name: string; tag: string; colorCss: string; from: string; expiresInSeconds: number }[];
  /** Every gang on the server, biggest first. */
  directory: { name: string; tag: string; colorCss: string; members: number; online: number }[];
  /** Players near them they could invite (officers only). */
  nearby: { serverId: number; name: string }[];
  createCost: number;
  /** Why they can't found a gang right now ("" when they can). */
  createBlocked: string;
  colors: { id: string; label: string; css: string }[];
  officerRank: number;
  officerDailyWithdraw: number;
  withdrawnToday: number;
  caps: number;
}

/** Native Fallout 4 HUD messages (client calls Hud.showBanner / Hud.showObjective). */
export interface HudDTO {
  kind: "banner" | "objective";
  text: string;
  style: "started" | "completed" | "failed" | "added";
}

/** Client -> server (Events.emitServer). Every one of these is validated as untrusted. */
export interface ClientToServerEvents {
  "cfrp:ui:ready": null;
  "cfrp:ui:refresh": { tab: UiTab };
  /** The player closed the terminal (Esc, F2, the close button). */
  "cfrp:ui:closed": null;
  /** The client found itself held in place with nothing that should hold it. */
  "cfrp:held": { restrained: boolean };
  "cfrp:stash:move": { key: string; dir: "in" | "out"; count: number };
  "cfrp:track:set": { id: string | null };
  "cfrp:billboard:need": { hash: string };
  "cfrp:placer:commit": { x: number; y: number; z: number; yaw: number; image: { w: number; h: number; up: number; fwd: number } | null };
  "cfrp:placer:cancel": null;
  "cfrp:warnlock:ack": { id: number };
  "cfrp:billboard:report": { lines: string[] };
  "cfrp:trade:action": { action: string; key?: string; count?: number; caps?: number };
  "cfrp:holo:action": { action: string; to?: string; text?: string; code?: string; name?: string };
  /** Game quests the client's quest log holds (form IDs), for the server to take off. */
  "cfrp:quests:seen": { quests: number[] };
  "cfrp:theme": { theme: UiTheme };
  "cfrp:context": null;
  "cfrp:eye:scan": null;
  "cfrp:eye:query": { kind: "entity" | "spot"; id?: number; key?: string };
  /** What the eye is lit on now (null: nothing, or ALT let go): the server draws its native label. */
  "cfrp:eye:lit": { kind: "entity" | "spot"; id?: number; key?: string } | null;
  "cfrp:eye:pick": { token: number; option: string; amount?: number; reason?: string };
  "cfrp:interaction:query": { targetId: number | null };
  "cfrp:interact": { targetId: number; action: InteractionAction; amount?: number; reason?: string };
  "cfrp:duty:toggle": null;
  "cfrp:bounty:post": { targetId: number; amount: number; reason: string };
  "cfrp:caravan:start": { routeId: string };
  "cfrp:caravan:abandon": null;
  "cfrp:fence:sell": { key: string; count: number };
  "cfrp:vendor:buy": { key: string; count: number };
  "cfrp:vendor:sell": { key: string; count: number };
  "cfrp:fence:buy": { key: string; count: number };
  "cfrp:chem:cook": { recipeId: string };
  "cfrp:chem:cancel": null;
  "cfrp:radio:tune": { channel: string | null };
  "cfrp:radio:ptt": { talking: boolean };
  "cfrp:bleedout:giveup": null;
  "cfrp:heist:cancel": null;
  "cfrp:char:list": null;
  "cfrp:char:select": { id: string; spawn?: "hub" | "last" };
  "cfrp:char:create": CharCreateRequest;
  "cfrp:char:delete": { id: string; confirmName: string };
  "cfrp:char:look": null;
  "cfrp:char:lookdone": null;
  "cfrp:auth:register": { username: string; pin: string; pinConfirm: string };
  "cfrp:auth:login": { username: string; pin: string };
  "cfrp:career:choose": { career: string };
  "cfrp:career:craft": { recipeId: string };
  "cfrp:career:cancel": null;
  "cfrp:career:deliver": { key: string };
  "cfrp:career:track": { on: boolean };
  "cfrp:career:point": { kind: "special"; stat: SpecialStat } | { kind: "perk" };
  "cfrp:job:take": { jobId: string };
  "cfrp:job:quit": null;
  "cfrp:job:turnin": null;
  "cfrp:guide:seen": null;
  "cfrp:gang:action": GangActionRequest;
  "cfrp:police:action": PoliceActionRequest;
  /** Staff: open the admin panel (F10). */
  "cfrp:admin:open": null;
  /** Staff: run one allowed admin command from the panel (checked on the server). */
  "cfrp:admin:run": { command: string; args: (string | number)[] };
  "cfrp:ground": { token: number; z: number | null };
}

/** Every gang action from the terminal, validated server-side as untrusted. */
export interface GangActionRequest {
  action: "create" | "invite" | "accept" | "decline" | "leave" | "kick" | "promote" | "demote" | "transfer" | "deposit" | "withdraw" | "motto" | "color" | "rankname" | "disband";
  name?: string;
  tag?: string;
  color?: string;
  key?: string;
  targetId?: number;
  gangId?: string;
  amount?: number;
  text?: string;
  rank?: number;
}

export type ServerToClientEventName = keyof ServerToClientEvents;
export type ClientToServerEventName = keyof ClientToServerEvents;

/** Page (CEF) -> client script events, raised with callEvent(name, json). */
export interface PageToClientEvents {
  "ui:ready": null;
  "ui:close": null;
  "ui:theme": { theme: UiTheme };
  "ui:tab": { tab: UiTab };
  "ui:interact": { targetId: number; action: InteractionAction; amount?: number; reason?: string };
  "ui:eye:pick": { token: number; option: string; amount?: number; reason?: string };
  "ui:eye:close": null;
  "ui:eye:aim": { x: number; y: number };
  "ui:eye:click": null;
  "ui:eye:release": null;
  "ui:duty": null;
  "ui:radio": { channel: string | null };
  "ui:bounty:post": { targetId: number; amount: number; reason: string };
  "ui:caravan:start": { routeId: string };
  "ui:caravan:abandon": null;
  "ui:fence:sell": { key: string; count: number };
  "ui:vendor:buy": { key: string; count: number };
  "ui:vendor:sell": { key: string; count: number };
  "ui:fence:buy": { key: string; count: number };
  "ui:chem:cook": { recipeId: string };
  "ui:chem:cancel": null;
  "ui:giveup": null;
  "ui:char:select": { id: string; spawn?: "hub" | "last" };
  "ui:char:create": CharCreateRequest;
  "ui:char:delete": { id: string; confirmName: string };
  "ui:char:look": null;
  "ui:char:lookdone": null;
  "ui:auth:register": { username: string; pin: string; pinConfirm: string };
  "ui:auth:login": { username: string; pin: string };
  "ui:career:choose": { career: string };
  "ui:career:craft": { recipeId: string };
  "ui:career:cancel": null;
  "ui:career:deliver": { key: string };
  "ui:career:track": { on: boolean };
  "ui:career:point": { kind: "special"; stat: SpecialStat } | { kind: "perk" };
  "ui:job:take": { jobId: string };
  "ui:job:quit": null;
  "ui:job:turnin": null;
  "ui:guide:seen": null;
  "ui:gang:action": GangActionRequest;
  "ui:police:action": PoliceActionRequest;
  "ui:admin:run": { command: string; args: (string | number)[] };
  "ui:stash:move": { key: string; dir: "in" | "out"; count: number };
  "ui:track:set": { id: string | null };
  "ui:chat:send": { text: string };
  "ui:chat:close": null;
  "ui:warnlock:ack": { id: number };
  "ui:trade:action": { action: string; key?: string; count?: number; caps?: number };
  "ui:holo:action": { action: string; to?: string; text?: string; code?: string; name?: string };
}

export type PageToClientEventName = keyof PageToClientEvents;

/** One player in the admin panel's list. */
export interface AdminPlayerDTO {
  serverId: number;
  name: string;
  nickname: string;
  accountTag: string;
  inWorld: boolean;
  faction: string;
  level: number;
  caps: number;
  health: number;
  maxHealth: number;
  bounty: number;
  downed: boolean;
  cuffed: boolean;
  jailed: boolean;
  frozen: boolean;
  /** Survival needs, null off the world. */
  needs: { hunger: number; thirst: number; energy: number } | null;
  /** Disease names they have now. */
  ailments: string[];
  /** Staff warnings on the account: the total and the latest few. */
  warnCount: number;
  warnings: WarningDTO[];
  onDuty: boolean;
  staff: boolean;
}

/** The admin panel (staff only; every action goes back through the server's command checks). */
export interface TicketDTO {
  id: number;
  fromName: string;
  fromServerId: number | null;
  aboutName: string | null;
  text: string;
  at: number;
  status: "open" | "claimed" | "closed";
  claimedBy: string | null;
}

export interface WarningDTO {
  at: number;
  by: string;
  reason: string;
  /** When the player pressed ACCEPT on the lock screen; 0 while still unread. */
  ackAt?: number;
}

/** One line of the top-right arrivals feed (server/feed.ts). */
export interface FeedLineDTO {
  /** new: a settler made today; join / leave; more: name holds how many were left out. */
  kind: "new" | "join" | "leave" | "more";
  /** Last name for players, full character name for staff. */
  name: string;
  /** Staff only. */
  serverId: number | null;
}

/** Full-screen staff warning the player must accept (server/reports.ts). */
export interface WarnLockDTO {
  active: boolean;
  /** The warning's timestamp, which identifies it on accept. */
  id: number;
  reason: string;
  by: string;
  /** Which warning on the account this is. */
  count: number;
  at: number;
  /** ACCEPT unlocks after this long. */
  acceptAfterMs: number;
}

export interface PlacementDTO {
  id: string;
  kind: "prop" | "item" | "npc" | "sign";
  form: string;
  /** Billboard picture (i.imgur.com link), if any. */
  image: string | null;
  label: string;
  role: string;
  /** Units from the staff member, null in another space. */
  distance: number | null;
  ok: boolean;
  error: string | null;
}

/** One place /track can lead to (MAP tab). */
export interface TrackDestDTO {
  id: string;
  label: string;
  /** Units away, null when in another area. */
  distance: number | null;
  /** Area name when not where the player is. */
  area: string | null;
}

export interface TrackStateDTO {
  tracking: { id: string; label: string } | null;
  groups: { name: string; items: TrackDestDTO[] }[];
}

/** The current leg the client draws: the place itself, or the doorway to its area first. */
export interface GuideDTO {
  id: string;
  label: string;
  x: number;
  y: number;
  z: number;
  worldSpace: number;
  interiorCell: number;
  /** False while this leg is a doorway on the way. */
  final: boolean;
  /**
   * The walkable route there from the game's navmesh (server/pathing.ts): x, y, z per point, from
   * about where the player stood to the target. Absent: draw the straight trail.
   */
  path?: number[];
}

/** Opens the placement preview (client/placer.ts) for staff. */
export interface PlacerStartDTO {
  mode: "new" | "edit";
  id: string | null;
  kind: "prop" | "item" | "npc" | "sign";
  /** A numeric form the client may show as a local ghost object (statics only); null: outline only. */
  form: number | null;
  formText: string;
  role: string;
  label: string;
  yaw: number;
  /** Where an edited placement stands now. */
  from: { x: number; y: number; z: number } | null;
  image: { hash: string; w: number; h: number; up: number; fwd: number } | null;
}

/** A picture hung on a placement: drawn by the page over the game, in perspective. */
export interface BillboardDTO {
  id: string;
  hash: string;
  x: number;
  y: number;
  z: number;
  heading: number;
  worldSpace: number;
  interiorCell: number;
  w: number;
  h: number;
  up: number;
  fwd: number;
}

export interface AdminStateDTO {
  placements: PlacementDTO[];
  presets: { id: string; label: string; kind: string; roles: string[] }[];
  you: { noclip: boolean; god: boolean; spectating: boolean };
  tickets: TicketDTO[];
  players: AdminPlayerDTO[];
  items: { key: string; name: string }[];
  factions: { id: string; name: string }[];
  locations: { key: string; calibrated: boolean }[];
  vendors: { id: string; name: string }[];
  gangs: { tag: string; name: string; members: number; bank: number }[];
  weathers: { id: string; label: string }[];
  hour: number | null;
}

// ---------------------------------------------------------------------------------------------
// Police terminal, armoury and uniform locker (server/police.ts)
// ---------------------------------------------------------------------------------------------

export type PoliceNoteKind = "note" | "report" | "bolo";

export interface PoliceSearchHitDTO {
  key: string;
  name: string;
  faction: string;
  online: boolean;
  serverId: number | null;
  bounty: number;
  bolo: boolean;
}

export interface PoliceRecordDTO {
  key: string;
  name: string;
  online: boolean;
  serverId: number | null;
  faction: string;
  rank: string;
  sex: string;
  age: number;
  origin: string;
  lastSeen: number;
  jailedForSeconds: number;
  warrant: { amount: number; reasons: string[]; escrow: number } | null;
  arrests: { at: number; officer: string; bounty: number; minutes: number; charges: string[] }[];
  charges: { at: number; by: string; amount: number; reason: string }[];
  notes: { id: string; at: number; author: string; kind: PoliceNoteKind; text: string; mine: boolean }[];
  stats: { arrests: number; timesArrested: number };
}

export interface PoliceArmouryItemDTO {
  id: string;
  label: string;
  kind: string;
  minRankTitle: string;
  allowed: boolean;
  out: number;
  max: number;
  step: number;
}

export interface PoliceUniformDTO {
  id: string;
  label: string;
  allowed: boolean;
  minRankTitle: string;
  powerArmor: boolean;
}

export interface PoliceStateDTO {
  /** The section to show when the tab opens from a command or the third eye; null keeps the current one. */
  focus: "records" | "armoury" | "uniform" | null;
  /** May use the police terminal right now (lawman on duty, or staff). */
  terminal: boolean;
  isLawman: boolean;
  onDuty: boolean;
  supervisor: boolean;
  /** The station they stand at, or null. */
  station: string | null;
  factionName: string;
  rankTitle: string;
  armoury: PoliceArmouryItemDTO[];
  uniforms: PoliceUniformDTO[];
  /** Picked uniform id, "none" for plain clothes, or null for the rank default. */
  uniformChoice: string | null;
  uniformDefault: string | null;
  uniformOn: string | null;
  wanted: PoliceSearchHitDTO[];
  custody: { name: string; serverId: number; secondsLeft: number }[];
  bolos: { key: string; name: string; text: string; at: number; author: string }[];
  armouryLog: string[];
  search: { query: string; hits: PoliceSearchHitDTO[] } | null;
  record: PoliceRecordDTO | null;
}

export interface PoliceActionRequest {
  action: string;
  query?: string;
  key?: string;
  kind?: string;
  text?: string;
  id?: string;
  item?: string;
  count?: number;
}
