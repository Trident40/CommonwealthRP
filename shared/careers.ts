/**
 * Master Careers: the data.
 *
 * Every character picks ONE career once they are in the world. It is locked in; only staff
 * can change it (/acareer). Each career has 100 quests: quest N is the job that takes you from
 * level N-1 to level N. Quests 10, 20, ... 100 are handcrafted milestones; the other 90 are
 * built from templates (see `questFor`), so they are the same for every player and need no
 * storage beyond "which quest am I on and how far along".
 *
 *   Salvaging     scrap heaps and ore seams (only Salvagers can work them), smelting with charcoal
 *   Woodworking   fell trees, split firewood, burn charcoal (the fuel smelting and forging need)
 *   Gunsmithing   weapons, armor, tools and key blanks at a forge
 *   Chemistry     drinks first, then medical chems as the chemist levels
 *   Cooking       meals, from grilled cuts to stews and roasts
 *   Tailoring     clothes, and reshaping faces for a fee
 *   Hunting       field-dress game for meat, hides and bone; tracker's damage bonus against game
 *   Mercenary     fight hostile NPCs for combat perks, stamina and health
 *
 * Items are either real game items (`form`) or career materials (`material`): goods that have
 * no Fallout 4 record, such as firewood, charcoal and ore. Materials live on the character
 * (`materials`), show in the Careers tab, and change hands with /handover.
 *
 * Server-side runtime module, like config.ts.
 */
import { ECONOMY, FORMS } from "./config.js";
import type { CareerId, SpecialStat } from "./types.js";

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

export type ItemRef = { form: number; name: string } | { material: string; name: string };

export interface ItemStack {
  item: ItemRef;
  count: number;
}

export interface MaterialDefinition {
  id: string;
  name: string;
  description: string;
}

export interface CareerDefinition {
  id: CareerId;
  name: string;
  /** "Salvager", "Gunsmith": used for rank titles ("Journeyman Gunsmith", "Master Gunsmith"). */
  noun: string;
  tagline: string;
  description: string;
  /** What the job feels like, one line per bullet on the pick screen. */
  highlights: string[];
  /** What quests are called in this trade. */
  questWord: string;
  /** Given once per character per career, when it is first chosen. */
  starterKit: ItemStack[];
  /** Perks, described for the UI; the numbers live in `CAREER_PERKS`. */
  perkText: string[];
}

export type StationKind = "smelter" | "sawmill" | "forge" | "chembench" | "kitchen" | "tailor" | "tannery";

export interface StationDefinition {
  id: string;
  kind: StationKind;
  career: CareerId;
  name: string;
  locationKey: string;
  radius: number;
}

export interface NodeYield {
  item: ItemRef;
  min: number;
  max: number;
  /** 0..1, rolled per harvest. */
  chance: number;
}

export interface NodeDefinition {
  id: string;
  career: CareerId;
  name: string;
  verb: string;
  locationKey: string;
  radius: number;
  minLevel: number;
  /** Any one of these in the inventory. */
  tools: ItemRef[];
  seconds: number;
  /** Per player: how long before this player can work this node again. */
  cooldownSeconds: number;
  yields: NodeYield[];
  xp: number;
}

export interface RecipeDefinition {
  id: string;
  career: CareerId;
  station: StationKind;
  name: string;
  minLevel: number;
  seconds: number;
  inputs: ItemStack[];
  outputs: ItemStack[];
  xp: number;
}

export interface QuarryGroup {
  id: string;
  career: "hunting" | "mercenary";
  name: string;
  plural: string;
  /** Case-insensitive substrings of the NPC record's editor ID ("EncRaider01"). Unverified patterns. */
  match: string[];
  exclude?: string[];
  minLevel: number;
  xp: number;
  /** Hunting only: what field dressing gives. */
  dress?: ItemStack[];
}

export type ObjectiveKind = "gather" | "craft" | "kill" | "dress" | "deliver" | "service";

export interface ObjectiveDefinition {
  kind: ObjectiveKind;
  /** Node id, recipe id, quarry group id or item key; absent means "any" of the career's own. */
  target?: string;
  count: number;
  label: string;
}

export interface QuestReward {
  caps: number;
  xp: number;
  items: ItemStack[];
}

export interface QuestDefinition {
  career: CareerId;
  number: number;
  title: string;
  text: string;
  milestone: boolean;
  objectives: ObjectiveDefinition[];
  reward: QuestReward;
}

// ---------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------

const f = (form: number, name: string): ItemRef => ({ form, name });
const m = (material: string): ItemRef => ({ material, name: MATERIALS[material]?.name ?? material });
const stack = (item: ItemRef, count: number): ItemStack => ({ item, count });

export const MATERIALS: Readonly<Record<string, MaterialDefinition>> = {
  iron_ore: { id: "iron_ore", name: "Iron Ore", description: "Rusty ore from scrap heaps and seams. Smelts into steel." },
  copper_ore: { id: "copper_ore", name: "Copper Ore", description: "Green-streaked ore. Smelts into copper." },
  lead_ore: { id: "lead_ore", name: "Lead Ore", description: "Heavy grey ore. Smelts into lead." },
  aluminum_ore: { id: "aluminum_ore", name: "Bauxite", description: "Aluminum ore. Smelts into aluminum." },
  glowing_ore: { id: "glowing_ore", name: "Glowing Ore", description: "Hot rock from the Glowing Sea. Refines into nuclear material." },
  e_waste: { id: "e_waste", name: "E-Waste", description: "Gutted electronics. Salvagers strip it for circuitry." },
  firewood: { id: "firewood", name: "Firewood", description: "Split logs. Feeds cookfires and charcoal kilns." },
  charcoal: { id: "charcoal", name: "Charcoal", description: "Kiln-burnt wood. Smelters, forges and chemists all need it." },
  lumber: { id: "lumber", name: "Seasoned Lumber", description: "Planed, glued wood for stocks and handles." },
  raw_hide: { id: "raw_hide", name: "Raw Hide", description: "An untreated hide. Tan it into leather at a tanning rack." },
  key_blank: {
    id: "key_blank",
    name: "House Key Blank",
    description: "A cut key blank. Reserved for player housing: keys will be bound to doors when housing ships.",
  },
};

export function itemKey(item: ItemRef): string {
  return "form" in item ? `f:${item.form.toString(16)}` : `m:${item.material}`;
}

// ---------------------------------------------------------------------------------------------
// Careers
// ---------------------------------------------------------------------------------------------

export const CAREER_IDS: readonly CareerId[] = ["salvaging", "woodworking", "gunsmithing", "chemistry", "cooking", "tailoring", "hunting", "mercenary"];

export const MAX_CAREER_LEVEL = 100;

export const CAREERS: Readonly<Record<CareerId, CareerDefinition>> = {
  salvaging: {
    id: "salvaging",
    name: "Salvaging",
    noun: "Salvager",
    tagline: "Strip the old world for parts.",
    description: "Work scrap heaps and ore seams that only Salvagers can touch, then smelt ore into steel, copper, lead and aluminum.",
    highlights: ["Only Salvagers can work scrap heaps and ore seams", "Smelt ore with a Woodworker's charcoal", "Every other trade buys what you dig up"],
    questWord: "Scrap Contract",
    starterKit: [stack(f(FORMS.PIPE_WRENCH, "Pipe Wrench"), 1), stack(m("charcoal"), 4)],
    perkText: ["Faster harvesting as you level (up to 30%)", "Bonus yield chance (up to 25%)", "+10 carry weight every 25 levels"],
  },
  woodworking: {
    id: "woodworking",
    name: "Woodworking",
    noun: "Woodworker",
    tagline: "Fell, split, burn.",
    description: "Fell trees, split logs into firewood and burn it into the charcoal that smelting and forging need.",
    highlights: ["Fell trees with a blade (machete)", "Split firewood for every cookfire", "Burn charcoal: the fuel the whole economy runs on"],
    questWord: "Lumber Order",
    starterKit: [stack(f(FORMS.MACHETE, "Machete"), 1)],
    perkText: ["Faster felling as you level (up to 30%)", "Bonus yield chance (up to 25%)", "+10 carry weight every 25 levels"],
  },
  gunsmithing: {
    id: "gunsmithing",
    name: "Gunsmithing & Armor",
    noun: "Gunsmith",
    tagline: "Hammer metal into something that matters.",
    description: "Forge weapons, armor, tools and house key blanks at the forge, hammering steel into shape over charcoal.",
    highlights: ["Forge the tools Salvagers and Woodworkers need", "Weapons, ammunition and armor up to combat armor", "Cut house key blanks"],
    questWord: "Commission",
    starterKit: [stack(f(FORMS.STEEL, "Steel"), 6), stack(m("charcoal"), 4)],
    perkText: ["Faster crafting as you level (up to 40%)", "Chance of an extra piece (up to 20%)"],
  },
  chemistry: {
    id: "chemistry",
    name: "Chemistry",
    noun: "Chemist",
    tagline: "Drinks today, medicine tomorrow.",
    description: "Brew drinks, then medical chems as you level up. Lawful work: no contraband on this bench.",
    highlights: ["Charcoal-filtered water, beer and moonshine from day one", "Stimpaks, RadAway and Med-X as you level", "Addictol and Berry Mentats at the top"],
    questWord: "Prescription",
    starterKit: [stack(f(FORMS.DIRTY_WATER, "Dirty Water"), 4), stack(m("charcoal"), 4)],
    perkText: ["Faster brewing as you level (up to 40%)", "Chance of an extra dose (up to 20%)"],
  },
  cooking: {
    id: "cooking",
    name: "Cooking",
    noun: "Cook",
    tagline: "Nobody holds a rifle on an empty stomach.",
    description: "Cook meals over firewood, from grilled cuts to stews and roasts. Survival players will line up for you.",
    highlights: ["Buy meat from Hunters, firewood from Woodworkers", "Stews and roasts that beat anything in a can", "Deathclaw steak at the top"],
    questWord: "Kitchen Ticket",
    starterKit: [stack(m("firewood"), 6), stack(f(FORMS.MOLE_RAT_MEAT, "Mole Rat Meat"), 2)],
    perkText: ["Faster cooking as you level (up to 40%)", "Chance of an extra portion (up to 20%)"],
  },
  tailoring: {
    id: "tailoring",
    name: "Tailoring",
    noun: "Tailor",
    tagline: "Dress the Commonwealth.",
    description: "Sew clothes and outfits from cloth and leather, and from level 15 reshape faces for a fee (/reshape).",
    highlights: ["Caps, outfits, suits and coats", "Face reshaping for paying customers from level 15", "Buys leather from Hunters"],
    questWord: "Tailor's Order",
    starterKit: [stack(f(FORMS.CLOTH, "Cloth"), 8)],
    perkText: ["Faster sewing as you level (up to 40%)", "Chance of an extra piece (up to 20%)", "Reshape faces from level 15"],
  },
  hunting: {
    id: "hunting",
    name: "Hunting",
    noun: "Hunter",
    tagline: "Track it, drop it, dress it.",
    description: "Kill game animals and field-dress them (G) for meat, raw hides and bone. Tan hides into leather.",
    highlights: ["Only Hunters can field-dress a kill", "Tan hides into leather for Tailors and Gunsmiths", "Tracker's bonus damage against game"],
    questWord: "Hunt Ticket",
    starterKit: [stack(f(FORMS.PIPE_GUN, "Pipe Gun"), 1), stack(f(FORMS.AMMO_38, ".38 Round"), 40), stack(f(FORMS.COMBAT_KNIFE, "Combat Knife"), 1)],
    perkText: ["Up to +30% damage against game animals", "Extra meat chance (up to 30%)", "Faster field dressing"],
  },
  mercenary: {
    id: "mercenary",
    name: "Mercenary",
    noun: "Mercenary",
    tagline: "Get paid to clear the road.",
    description: "Fight hostile NPCs (raiders, gunners, super mutants, ferals, robots, synths) for combat perks and extra stamina.",
    highlights: ["Kill contracts that scale with you", "Up to +25% damage against hostile NPCs", "Extra Action Points and Health as you rank up"],
    questWord: "Contract",
    starterKit: [stack(f(FORMS.STIMPAK, "Stimpak"), 2), stack(f(FORMS.COMBAT_KNIFE, "Combat Knife"), 1)],
    perkText: ["Up to +25% damage against hostile NPCs", "+5 Action Points every 20 levels", "+5 Health every 20 levels"],
  },
};

/** Rank titles by level (the career noun follows: "Journeyman Gunsmith"). */
export const CAREER_RANKS: readonly { level: number; title: string }[] = [
  { level: 0, title: "Novice" },
  { level: 10, title: "Apprentice" },
  { level: 25, title: "Journeyman" },
  { level: 50, title: "Adept" },
  { level: 75, title: "Expert" },
  { level: 90, title: "Artisan" },
  { level: 100, title: "Master" },
];

export function careerTitle(career: CareerId, level: number, master: boolean): string {
  const noun = CAREERS[career].noun;
  if (master) return `Master ${noun}`;
  let title = CAREER_RANKS[0]!.title;
  for (const rank of CAREER_RANKS) if (level >= rank.level && rank.level < 100) title = rank.title;
  return `${title} ${noun}`;
}

/** Perk numbers (see CareerDefinition.perkText). Actor-value perks are applied as deltas on top of the base. */
export const CAREER_PERKS = {
  /** Gathering and crafting time is multiplied by 1 - speed * level / 100. */
  gatherSpeed: 0.3,
  craftSpeed: 0.4,
  /** Chance of one extra of each yield / output: bonus * level / 100. */
  gatherBonus: 0.25,
  craftBonus: 0.2,
  hunterDamage: 0.3,
  hunterExtraMeat: 0.3,
  mercenaryDamage: 0.25,
  /** Actor value bonuses: `amount` per `every` levels. Set `applyActorValues` false to switch them off. */
  applyActorValues: true,
  actorValues: {
    salvaging: [{ av: "CarryWeight", every: 25, amount: 10 }],
    woodworking: [{ av: "CarryWeight", every: 25, amount: 10 }],
    mercenary: [
      { av: "ActionPoints", every: 20, amount: 5 },
      { av: "Health", every: 20, amount: 5 },
    ],
  } as Partial<Record<CareerId, { av: string; every: number; amount: number }[]>>,
  /** Tailoring: lowest level that may reshape faces, and the most a tailor may charge. */
  reshapeMinLevel: 15,
  reshapeMaxFee: 2000,
} as const;

// ---------------------------------------------------------------------------------------------
// Progression rewards: career points, themed Fallout 4 perks, the Master bonus
// ---------------------------------------------------------------------------------------------

/** One career point every this many levels, on every path (20 per mastered path). */
export const CAREER_POINT_EVERY = 5;
/** A career point raises a S.P.E.C.I.A.L. base no higher than this (the game's own cap). */
export const CAREER_SPECIAL_CAP = 10;

export function careerPointsFor(level: number): number {
  return Math.floor(Math.max(0, Math.min(MAX_CAREER_LEVEL, level)) / CAREER_POINT_EVERY);
}

export interface ThemedPerk {
  /** The game's perk, as the perk chart names it. */
  name: string;
  text: string;
  /** Each rank is its own BGSPerk record: granted when the path reaches `level`. */
  ranks: { level: number; form: number }[];
}

/**
 * Fallout 4 perk ranks granted free while the path is active. Form IDs [2]: Fallout Wiki
 * "Fallout 4 perks" and the Gamersky console list agree on every one used here.
 */
export const THEMED_PERKS: Readonly<Record<CareerId, ThemedPerk>> = {
  salvaging: { name: "Scrapper", text: "Uncommon components from scrapping; quality loot highlighted.", ranks: [{ level: 30, form: 0x065e65 }, { level: 70, form: 0x1d2483 }] },
  woodworking: { name: "Strong Back", text: "Carry more; later, run and fast travel while overloaded.", ranks: [{ level: 20, form: 0x04b24e }, { level: 40, form: 0x065e5b }, { level: 60, form: 0x065e5c }, { level: 80, form: 0x1d2489 }] },
  gunsmithing: { name: "Gun Nut", text: "Build higher-rank gun mods at the weapons workbench.", ranks: [{ level: 20, form: 0x04a0da }, { level: 40, form: 0x04a0db }, { level: 60, form: 0x04a0dc }, { level: 80, form: 0x16578e }] },
  chemistry: { name: "Chemist", text: "Chems you take last longer.", ranks: [{ level: 20, form: 0x0e36ff }, { level: 40, form: 0x0e3700 }, { level: 60, form: 0x0e3701 }, { level: 80, form: 0x1d2458 }] },
  cooking: { name: "Lead Belly", text: "Less radiation from food and water; later, none.", ranks: [{ level: 25, form: 0x04a0b9 }, { level: 50, form: 0x024b00 }, { level: 75, form: 0x024b01 }] },
  tailoring: { name: "Armorer", text: "Build higher-rank armor mods at the armor workbench.", ranks: [{ level: 20, form: 0x04b254 }, { level: 40, form: 0x04b255 }, { level: 60, form: 0x04b256 }, { level: 80, form: 0x1797ea }] },
  hunting: { name: "Rifleman", text: "More damage with non-automatic rifles.", ranks: [{ level: 20, form: 0x04a0b6 }, { level: 40, form: 0x04a0b7 }, { level: 60, form: 0x04a0b8 }, { level: 80, form: 0x06fa20 }] },
  mercenary: { name: "Toughness", text: "Extra damage resistance.", ranks: [{ level: 20, form: 0x04a0ab }, { level: 40, form: 0x04a0ae }, { level: 60, form: 0x04a0af }, { level: 80, form: 0x065e5d }] },
};

export type MasterEffect = "gatherer" | "crafter" | "hunter" | "mercenary";

export interface MasterBonus {
  name: string;
  text: string;
  effect: MasterEffect;
  /** +1 to this S.P.E.C.I.A.L. while the path is active and mastered (may pass the cap of 10). */
  special: SpecialStat;
}

export const MASTER_BONUS: Readonly<Record<CareerId, MasterBonus>> = {
  salvaging: { name: "Scrap Baron", effect: "gatherer", special: "Luck", text: "Salvage spots refresh twice as fast and always give one more of each find. +1 Luck." },
  woodworking: { name: "Timberwright", effect: "gatherer", special: "Endurance", text: "Treelines refresh twice as fast and always give one more of each find. +1 Endurance." },
  gunsmithing: { name: "Signature Work", effect: "crafter", special: "Perception", text: "Every bench job makes one extra piece. +1 Perception." },
  chemistry: { name: "Pure Batch", effect: "crafter", special: "Intelligence", text: "Every brew makes one extra dose. +1 Intelligence." },
  cooking: { name: "Wasteland Chef", effect: "crafter", special: "Charisma", text: "Every dish makes one extra portion. +1 Charisma." },
  tailoring: { name: "Master Cutter", effect: "crafter", special: "Agility", text: "Every job at the table makes one extra piece. +1 Agility." },
  hunting: { name: "Apex Hunter", effect: "hunter", special: "Perception", text: "One more of everything from each carcass, and field dressing takes 2 seconds. +1 Perception." },
  mercenary: { name: "Contract Killer", effect: "mercenary", special: "Strength", text: `Hostile kills pay caps (their level, up to ${ECONOMY.masterContractCap}). +1 Strength.` },
};

/** Gatherer Masters: spot cooldowns are multiplied by this. */
export const MASTER_GATHER_COOLDOWN = 0.5;
/** Mercenary Masters: most caps a single kill pays (ECONOMY.masterContractCap). */
export const MASTER_BOUNTY_CAP = ECONOMY.masterContractCap;

// ---------------------------------------------------------------------------------------------
// Stations
// ---------------------------------------------------------------------------------------------

export const STATION_NAMES: Readonly<Record<StationKind, string>> = {
  smelter: "Smelter",
  sawmill: "Chopping Yard",
  forge: "Forge",
  chembench: "Chemistry Bench",
  kitchen: "Cookfire",
  tailor: "Tailor's Table",
  tannery: "Tanning Rack",
};

export const STATIONS: readonly StationDefinition[] = [
  { id: "smelter_redrocket", kind: "smelter", career: "salvaging", name: "Red Rocket Smelter", locationKey: "career.station.smelter_redrocket", radius: 250 },
  { id: "smelter_diamondcity", kind: "smelter", career: "salvaging", name: "Diamond City Foundry", locationKey: "career.station.smelter_diamondcity", radius: 250 },
  { id: "sawmill_sanctuary", kind: "sawmill", career: "woodworking", name: "Sanctuary Chopping Yard", locationKey: "career.station.sawmill_sanctuary", radius: 300 },
  { id: "sawmill_concord", kind: "sawmill", career: "woodworking", name: "Concord Sawhorse", locationKey: "career.station.sawmill_concord", radius: 300 },
  { id: "forge_sanctuary", kind: "forge", career: "gunsmithing", name: "Sanctuary Forge", locationKey: "career.station.forge_sanctuary", radius: 250 },
  { id: "forge_diamondcity", kind: "forge", career: "gunsmithing", name: "Diamond City Gunsmith", locationKey: "career.station.forge_diamondcity", radius: 250 },
  { id: "chem_sanctuary", kind: "chembench", career: "chemistry", name: "Sanctuary Chemistry Bench", locationKey: "career.station.chem_sanctuary", radius: 250 },
  { id: "chem_diamondcity", kind: "chembench", career: "chemistry", name: "Diamond City Apothecary", locationKey: "career.station.chem_diamondcity", radius: 250 },
  { id: "kitchen_sanctuary", kind: "kitchen", career: "cooking", name: "Sanctuary Cookfire", locationKey: "career.station.kitchen_sanctuary", radius: 250 },
  { id: "kitchen_diamondcity", kind: "kitchen", career: "cooking", name: "Diamond City Kitchen", locationKey: "career.station.kitchen_diamondcity", radius: 250 },
  { id: "tailor_concord", kind: "tailor", career: "tailoring", name: "Concord Tailor's Table", locationKey: "career.station.tailor_concord", radius: 250 },
  { id: "tailor_diamondcity", kind: "tailor", career: "tailoring", name: "Diamond City Tailor", locationKey: "career.station.tailor_diamondcity", radius: 250 },
  { id: "tannery_sanctuary", kind: "tannery", career: "hunting", name: "Sanctuary Tanning Rack", locationKey: "career.station.tannery_sanctuary", radius: 250 },
  { id: "tannery_lexington", kind: "tannery", career: "hunting", name: "Lexington Hunter's Camp", locationKey: "career.station.tannery_lexington", radius: 250 },
];

// ---------------------------------------------------------------------------------------------
// Gathering nodes
// ---------------------------------------------------------------------------------------------

const WRENCH = f(FORMS.PIPE_WRENCH, "Pipe Wrench");
const SLEDGE = f(FORMS.SLEDGEHAMMER, "Sledgehammer");
const BLADES = [f(FORMS.MACHETE, "Machete"), f(FORMS.COMBAT_KNIFE, "Combat Knife")];
const y = (item: ItemRef, min: number, max: number, chance = 1): NodeYield => ({ item, min, max, chance });

export const NODES: readonly NodeDefinition[] = [
  {
    id: "scrap_sanctuary", career: "salvaging", name: "Sanctuary Scrap Heap", verb: "Salvage", locationKey: "career.node.scrap_sanctuary", radius: 250,
    minLevel: 0, tools: [WRENCH], seconds: 8, cooldownSeconds: 90, xp: 12,
    yields: [y(m("iron_ore"), 1, 2), y(f(FORMS.STEEL, "Steel"), 1, 2, 0.6), y(f(FORMS.SCREW, "Screw"), 1, 1, 0.25), y(f(FORMS.SPRING, "Spring"), 1, 1, 0.2)],
  },
  {
    id: "scrap_redrocket", career: "salvaging", name: "Red Rocket Junk Pile", verb: "Salvage", locationKey: "career.node.scrap_redrocket", radius: 250,
    minLevel: 0, tools: [WRENCH], seconds: 8, cooldownSeconds: 90, xp: 12,
    yields: [y(m("iron_ore"), 1, 2), y(m("copper_ore"), 1, 1, 0.4), y(f(FORMS.GEAR, "Gear"), 1, 1, 0.25), y(f(FORMS.RUBBER, "Rubber"), 1, 1, 0.2)],
  },
  {
    id: "ore_thicket", career: "salvaging", name: "Thicket Excavations Ore Seam", verb: "Mine", locationKey: "career.node.ore_thicket", radius: 300,
    minLevel: 10, tools: [SLEDGE], seconds: 10, cooldownSeconds: 120, xp: 20,
    yields: [y(m("iron_ore"), 2, 3), y(m("copper_ore"), 1, 2, 0.7), y(m("lead_ore"), 1, 2, 0.5)],
  },
  {
    id: "scrap_corvega", career: "salvaging", name: "Corvega Slag Heap", verb: "Salvage", locationKey: "career.node.scrap_corvega", radius: 300,
    minLevel: 25, tools: [WRENCH], seconds: 10, cooldownSeconds: 120, xp: 28,
    yields: [y(f(FORMS.STEEL, "Steel"), 2, 4), y(m("aluminum_ore"), 1, 2, 0.6), y(m("e_waste"), 1, 1, 0.4), y(f(FORMS.GEAR, "Gear"), 1, 2, 0.3), y(f(FORMS.SPRING, "Spring"), 1, 2, 0.3)],
  },
  {
    id: "ore_quincy", career: "salvaging", name: "Quincy Quarry Seam", verb: "Mine", locationKey: "career.node.ore_quincy", radius: 350,
    minLevel: 45, tools: [SLEDGE], seconds: 12, cooldownSeconds: 150, xp: 40,
    yields: [y(m("lead_ore"), 2, 3), y(m("aluminum_ore"), 1, 3), y(f(FORMS.CRYSTAL, "Crystal"), 1, 1, 0.3)],
  },
  {
    id: "scrap_robotics", career: "salvaging", name: "Robotics Disposal Ground", verb: "Strip", locationKey: "career.node.scrap_robotics", radius: 350,
    minLevel: 60, tools: [WRENCH], seconds: 12, cooldownSeconds: 150, xp: 50,
    yields: [y(m("e_waste"), 2, 3), y(f(FORMS.CIRCUITRY, "Circuitry"), 1, 1, 0.35), y(f(FORMS.ALUMINUM, "Aluminum"), 1, 2, 0.5), y(f(FORMS.FIBER_OPTICS, "Fiber Optics"), 1, 1, 0.2)],
  },
  {
    id: "ore_glowingsea", career: "salvaging", name: "Glowing Sea Crater Seam", verb: "Mine", locationKey: "career.node.ore_glowingsea", radius: 350,
    minLevel: 80, tools: [SLEDGE], seconds: 14, cooldownSeconds: 180, xp: 70,
    yields: [y(m("glowing_ore"), 1, 2), y(f(FORMS.CRYSTAL, "Crystal"), 1, 1, 0.4), y(m("lead_ore"), 1, 2, 0.5)],
  },
  {
    id: "tree_sanctuary", career: "woodworking", name: "Sanctuary Treeline", verb: "Fell", locationKey: "career.node.tree_sanctuary", radius: 350,
    minLevel: 0, tools: BLADES, seconds: 8, cooldownSeconds: 90, xp: 12,
    yields: [y(f(FORMS.WOOD, "Wood"), 2, 4)],
  },
  {
    id: "tree_concord", career: "woodworking", name: "Concord Woods", verb: "Fell", locationKey: "career.node.tree_concord", radius: 350,
    minLevel: 0, tools: BLADES, seconds: 8, cooldownSeconds: 90, xp: 12,
    yields: [y(f(FORMS.WOOD, "Wood"), 2, 4)],
  },
  {
    id: "tree_wildwood", career: "woodworking", name: "Wildwood Grove", verb: "Fell", locationKey: "career.node.tree_wildwood", radius: 400,
    minLevel: 20, tools: BLADES, seconds: 10, cooldownSeconds: 120, xp: 24,
    yields: [y(f(FORMS.WOOD, "Wood"), 3, 5), y(f(FORMS.ADHESIVE, "Adhesive"), 1, 1, 0.25)],
  },
  {
    id: "tree_lexington", career: "woodworking", name: "Lexington Deadwood", verb: "Fell", locationKey: "career.node.tree_lexington", radius: 400,
    minLevel: 40, tools: BLADES, seconds: 11, cooldownSeconds: 140, xp: 36,
    yields: [y(f(FORMS.WOOD, "Wood"), 4, 6), y(m("firewood"), 1, 2, 0.5)],
  },
  {
    id: "tree_oldgrowth", career: "woodworking", name: "Old-Growth Stand", verb: "Fell", locationKey: "career.node.tree_oldgrowth", radius: 400,
    minLevel: 70, tools: BLADES, seconds: 13, cooldownSeconds: 170, xp: 60,
    yields: [y(f(FORMS.WOOD, "Wood"), 5, 8), y(f(FORMS.ADHESIVE, "Adhesive"), 1, 2, 0.4)],
  },
];

// ---------------------------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------------------------

const R = {
  steel: f(FORMS.STEEL, "Steel"),
  wood: f(FORMS.WOOD, "Wood"),
  leather: f(FORMS.LEATHER, "Leather"),
  cloth: f(FORMS.CLOTH, "Cloth"),
  copper: f(FORMS.COPPER, "Copper"),
  aluminum: f(FORMS.ALUMINUM, "Aluminum"),
  lead: f(FORMS.LEAD, "Lead"),
  screw: f(FORMS.SCREW, "Screw"),
  spring: f(FORMS.SPRING, "Spring"),
  gear: f(FORMS.GEAR, "Gear"),
  adhesive: f(FORMS.ADHESIVE, "Adhesive"),
  plastic: f(FORMS.PLASTIC, "Plastic"),
  acid: f(FORMS.ACID, "Acid"),
  antiseptic: f(FORMS.ANTISEPTIC, "Antiseptic"),
  circuitry: f(FORMS.CIRCUITRY, "Circuitry"),
  water: f(FORMS.PURIFIED_WATER, "Purified Water"),
  dirtyWater: f(FORMS.DIRTY_WATER, "Dirty Water"),
};

function recipe(
  career: CareerId,
  station: StationKind,
  id: string,
  name: string,
  minLevel: number,
  seconds: number,
  inputs: ItemStack[],
  outputs: ItemStack[],
  xp: number,
): RecipeDefinition {
  return { id, career, station, name, minLevel, seconds, inputs, outputs, xp };
}

export const RECIPES: readonly RecipeDefinition[] = [
  // Salvaging: the smelter
  recipe("salvaging", "smelter", "smelt_steel", "Smelt Steel", 0, 10, [stack(m("iron_ore"), 3), stack(m("charcoal"), 1)], [stack(R.steel, 4)], 15),
  recipe("salvaging", "smelter", "smelt_copper", "Smelt Copper", 8, 10, [stack(m("copper_ore"), 3), stack(m("charcoal"), 1)], [stack(R.copper, 3)], 18),
  recipe("salvaging", "smelter", "smelt_lead", "Smelt Lead", 15, 12, [stack(m("lead_ore"), 3), stack(m("charcoal"), 1)], [stack(R.lead, 3)], 22),
  recipe("salvaging", "smelter", "smelt_aluminum", "Smelt Aluminum", 30, 14, [stack(m("aluminum_ore"), 3), stack(m("charcoal"), 2)], [stack(R.aluminum, 3)], 30),
  recipe("salvaging", "smelter", "turn_screws", "Turn Screws", 40, 12, [stack(R.steel, 2), stack(m("charcoal"), 1)], [stack(R.screw, 3)], 32),
  recipe("salvaging", "smelter", "strip_circuitry", "Strip Circuitry", 60, 15, [stack(m("e_waste"), 3), stack(R.acid, 1)], [stack(R.circuitry, 1)], 45),
  recipe("salvaging", "smelter", "refine_nuclear", "Refine Nuclear Material", 85, 20, [stack(m("glowing_ore"), 2), stack(m("charcoal"), 2), stack(R.lead, 2)], [stack(f(FORMS.NUCLEAR_MATERIAL, "Nuclear Material"), 1)], 70),

  // Woodworking: the chopping yard
  recipe("woodworking", "sawmill", "split_firewood", "Split Firewood", 0, 6, [stack(R.wood, 2)], [stack(m("firewood"), 3)], 8),
  recipe("woodworking", "sawmill", "burn_charcoal", "Burn Charcoal", 5, 12, [stack(m("firewood"), 3)], [stack(m("charcoal"), 2)], 14),
  recipe("woodworking", "sawmill", "carve_board", "Carve a Board", 12, 10, [stack(R.wood, 4)], [stack(f(FORMS.BOARD, "Board"), 1)], 16),
  recipe("woodworking", "sawmill", "season_lumber", "Season Lumber", 20, 14, [stack(R.wood, 4), stack(R.adhesive, 1)], [stack(m("lumber"), 2)], 24),
  recipe("woodworking", "sawmill", "turn_bat", "Turn a Baseball Bat", 35, 16, [stack(m("lumber"), 2)], [stack(f(FORMS.BASEBALL_BAT, "Baseball Bat"), 1)], 32),
  recipe("woodworking", "sawmill", "bulk_charcoal", "Fire the Big Kiln", 50, 25, [stack(m("firewood"), 8)], [stack(m("charcoal"), 6)], 40),
  recipe("woodworking", "sawmill", "master_kiln", "Master's Clean Burn", 80, 30, [stack(m("firewood"), 10)], [stack(m("charcoal"), 10)], 60),

  // Gunsmithing: the forge
  recipe("gunsmithing", "forge", "forge_lead_pipe", "Forge a Lead Pipe", 0, 10, [stack(R.steel, 3), stack(m("charcoal"), 1)], [stack(f(FORMS.LEAD_PIPE, "Lead Pipe"), 1)], 12),
  recipe("gunsmithing", "forge", "forge_knife", "Forge a Combat Knife", 4, 12, [stack(R.steel, 3), stack(R.leather, 1), stack(m("charcoal"), 1)], [stack(f(FORMS.COMBAT_KNIFE, "Combat Knife"), 1)], 15),
  recipe("gunsmithing", "forge", "forge_machete", "Forge a Machete", 8, 12, [stack(R.steel, 4), stack(m("charcoal"), 1)], [stack(f(FORMS.MACHETE, "Machete"), 1)], 18),
  recipe("gunsmithing", "forge", "forge_wrench", "Forge a Pipe Wrench", 12, 12, [stack(R.steel, 4), stack(m("charcoal"), 1)], [stack(WRENCH, 1)], 20),
  recipe("gunsmithing", "forge", "forge_sledge", "Forge a Sledgehammer", 18, 16, [stack(R.steel, 6), stack(m("lumber"), 1), stack(m("charcoal"), 2)], [stack(SLEDGE, 1)], 26),
  recipe("gunsmithing", "forge", "cut_key", "Cut a House Key Blank", 22, 8, [stack(R.steel, 1), stack(m("charcoal"), 1)], [stack(m("key_blank"), 1)], 14),
  recipe("gunsmithing", "forge", "load_38", "Load .38 Rounds", 25, 12, [stack(R.steel, 1), stack(R.lead, 2), stack(R.acid, 1)], [stack(f(FORMS.AMMO_38, ".38 Round"), 20)], 24),
  recipe("gunsmithing", "forge", "build_pipe_gun", "Build a Pipe Gun", 30, 20, [stack(R.steel, 6), stack(R.screw, 2), stack(R.spring, 1), stack(m("lumber"), 1), stack(m("charcoal"), 2)], [stack(f(FORMS.PIPE_GUN, "Pipe Gun"), 1)], 36),
  recipe("gunsmithing", "forge", "stitch_leather_chest", "Leather Chest Piece", 35, 18, [stack(R.leather, 6), stack(R.steel, 2)], [stack(f(FORMS.LEATHER_CHEST, "Leather Chest Piece"), 1)], 38),
  recipe("gunsmithing", "forge", "load_10mm", "Load 10mm Rounds", 40, 12, [stack(R.steel, 2), stack(R.lead, 2), stack(R.acid, 1)], [stack(f(FORMS.AMMO_10MM, "10mm Round"), 20)], 32),
  recipe("gunsmithing", "forge", "build_bolt_action", "Build a Pipe Bolt-Action", 45, 24, [stack(R.steel, 8), stack(R.screw, 3), stack(R.spring, 2), stack(m("lumber"), 2), stack(m("charcoal"), 2)], [stack(f(FORMS.PIPE_BOLT_ACTION, "Pipe Bolt-Action"), 1)], 48),
  recipe("gunsmithing", "forge", "forge_metal_chest", "Metal Chest Piece", 50, 26, [stack(R.steel, 10), stack(R.leather, 2), stack(m("charcoal"), 3)], [stack(f(FORMS.METAL_CHEST, "Metal Chest Piece"), 1)], 52),
  recipe("gunsmithing", "forge", "build_10mm", "Build a 10mm Pistol", 60, 28, [stack(R.steel, 8), stack(R.screw, 3), stack(R.spring, 2), stack(R.aluminum, 2), stack(m("charcoal"), 2)], [stack(f(FORMS.PISTOL_10MM, "10mm Pistol"), 1)], 60),
  recipe("gunsmithing", "forge", "load_308", "Load .308 Rounds", 65, 14, [stack(R.steel, 2), stack(R.lead, 3), stack(R.acid, 2)], [stack(f(FORMS.AMMO_308, ".308 Round"), 15)], 48),
  recipe("gunsmithing", "forge", "build_hunting_rifle", "Build a Hunting Rifle", 70, 32, [stack(R.steel, 10), stack(R.screw, 4), stack(R.spring, 2), stack(m("lumber"), 2), stack(m("charcoal"), 3)], [stack(f(FORMS.HUNTING_RIFLE, "Hunting Rifle"), 1)], 75),
  recipe("gunsmithing", "forge", "forge_combat_chest", "Combat Armor Chest Piece", 80, 34, [stack(R.steel, 8), stack(R.aluminum, 4), stack(R.cloth, 4), stack(R.plastic, 4), stack(m("charcoal"), 3)], [stack(f(FORMS.COMBAT_ARMOR_CHEST, "Combat Armor Chest Piece"), 1)], 85),
  recipe("gunsmithing", "forge", "build_combat_rifle", "Build a Combat Rifle", 90, 40, [stack(R.steel, 12), stack(R.screw, 5), stack(R.spring, 3), stack(R.gear, 2), stack(R.aluminum, 3), stack(m("charcoal"), 4)], [stack(f(FORMS.COMBAT_RIFLE, "Combat Rifle"), 1)], 100),

  // Chemistry: drinks, then medicine
  recipe("chemistry", "chembench", "filter_water", "Charcoal-Filter Water", 0, 8, [stack(R.dirtyWater, 2), stack(m("charcoal"), 1)], [stack(R.water, 2)], 10),
  recipe("chemistry", "chembench", "brew_beer", "Brew Beer", 5, 14, [stack(f(FORMS.RAZORGRAIN, "Razorgrain"), 2), stack(R.water, 1)], [stack(f(FORMS.BEER, "Beer"), 2)], 14),
  recipe("chemistry", "chembench", "still_moonshine", "Still Moonshine", 10, 16, [stack(f(FORMS.CORN, "Corn"), 2), stack(R.water, 1), stack(m("firewood"), 1)], [stack(f(FORMS.MOONSHINE, "Moonshine"), 1)], 18),
  recipe("chemistry", "chembench", "distill_whiskey", "Distill Whiskey", 16, 18, [stack(f(FORMS.RAZORGRAIN, "Razorgrain"), 3), stack(R.water, 1), stack(m("firewood"), 1)], [stack(f(FORMS.WHISKEY, "Whiskey"), 1)], 22),
  recipe("chemistry", "chembench", "age_bourbon", "Age Bourbon", 20, 22, [stack(f(FORMS.CORN, "Corn"), 3), stack(R.water, 1), stack(m("lumber"), 1)], [stack(f(FORMS.BOURBON, "Bourbon"), 1)], 26),
  recipe("chemistry", "chembench", "mix_radx", "Mix Rad-X", 25, 16, [stack(R.antiseptic, 1), stack(f(FORMS.SILT_BEAN, "Silt Bean"), 1), stack(m("charcoal"), 1)], [stack(f(FORMS.RAD_X, "Rad-X"), 1)], 28),
  recipe("chemistry", "chembench", "mix_stimpak", "Mix a Stimpak", 32, 20, [stack(R.antiseptic, 2), stack(f(FORMS.BLOODBUG_PROBOSCIS, "Bloodbug Proboscis"), 1), stack(R.water, 1)], [stack(f(FORMS.STIMPAK, "Stimpak"), 1)], 34),
  recipe("chemistry", "chembench", "mix_radaway", "Mix RadAway", 38, 20, [stack(R.antiseptic, 1), stack(f(FORMS.GLOWING_FUNGUS, "Glowing Fungus"), 1), stack(R.water, 1)], [stack(f(FORMS.RADAWAY, "RadAway"), 1)], 36),
  recipe("chemistry", "chembench", "mix_mentats", "Mix Mentats", 44, 22, [stack(f(FORMS.BRAIN_FUNGUS, "Brain Fungus"), 2), stack(R.antiseptic, 1)], [stack(f(FORMS.MENTATS, "Mentats"), 1)], 40),
  recipe("chemistry", "chembench", "mix_medx", "Mix Med-X", 50, 22, [stack(R.antiseptic, 1), stack(f(FORMS.BLOODLEAF, "Bloodleaf"), 2), stack(f(FORMS.HUBFLOWER, "Hubflower"), 1)], [stack(f(FORMS.MED_X, "Med-X"), 1)], 46),
  recipe("chemistry", "chembench", "mix_calmex", "Mix Calmex", 60, 26, [stack(f(FORMS.MED_X, "Med-X"), 1), stack(f(FORMS.BRAIN_FUNGUS, "Brain Fungus"), 1), stack(R.antiseptic, 1)], [stack(f(FORMS.CALMEX, "Calmex"), 1)], 55),
  recipe("chemistry", "chembench", "brew_refresher", "Brew Refreshing Beverage", 68, 26, [stack(f(FORMS.MUTFRUIT, "Mutfruit"), 2), stack(f(FORMS.TARBERRY, "Tarberry"), 2), stack(f(FORMS.NUKA_COLA, "Nuka-Cola"), 1), stack(m("charcoal"), 1)], [stack(f(FORMS.REFRESHING_BEVERAGE, "Refreshing Beverage"), 1)], 62),
  recipe("chemistry", "chembench", "mix_addictol", "Mix Addictol", 76, 30, [stack(R.antiseptic, 2), stack(f(FORMS.BLOODLEAF, "Bloodleaf"), 2), stack(f(FORMS.GLOWING_FUNGUS, "Glowing Fungus"), 2), stack(m("charcoal"), 2)], [stack(f(FORMS.ADDICTOL, "Addictol"), 1)], 72),
  recipe("chemistry", "chembench", "mix_berry_mentats", "Mix Berry Mentats", 88, 30, [stack(f(FORMS.MENTATS, "Mentats"), 1), stack(f(FORMS.TARBERRY, "Tarberry"), 2)], [stack(f(FORMS.BERRY_MENTATS, "Berry Mentats"), 1)], 82),

  // Cooking: the cookfire
  recipe("cooking", "kitchen", "cook_mole_rat", "Mole Rat Chunks", 0, 8, [stack(f(FORMS.MOLE_RAT_MEAT, "Mole Rat Meat"), 1), stack(m("firewood"), 1)], [stack(f(FORMS.MOLE_RAT_CHUNKS, "Mole Rat Chunks"), 1)], 10),
  recipe("cooking", "kitchen", "cook_veg_soup", "Vegetable Soup", 6, 14, [stack(f(FORMS.TATO, "Tato"), 1), stack(f(FORMS.CARROT, "Carrot"), 1), stack(f(FORMS.CORN, "Corn"), 1), stack(R.water, 1), stack(m("firewood"), 1)], [stack(f(FORMS.VEGETABLE_SOUP, "Vegetable Soup"), 2)], 16),
  recipe("cooking", "kitchen", "cook_grilled_radstag", "Grilled Radstag", 14, 12, [stack(f(FORMS.RADSTAG_MEAT, "Radstag Meat"), 1), stack(m("firewood"), 1)], [stack(f(FORMS.GRILLED_RADSTAG, "Grilled Radstag"), 1)], 20),
  recipe("cooking", "kitchen", "cook_ribeye", "Ribeye Steak", 24, 14, [stack(f(FORMS.BRAHMIN_MEAT, "Brahmin Meat"), 1), stack(m("firewood"), 1)], [stack(f(FORMS.RIBEYE_STEAK, "Ribeye Steak"), 1)], 26),
  recipe("cooking", "kitchen", "cook_radstag_stew", "Radstag Stew", 34, 20, [stack(f(FORMS.RADSTAG_MEAT, "Radstag Meat"), 1), stack(f(FORMS.TATO, "Tato"), 1), stack(f(FORMS.CARROT, "Carrot"), 1), stack(R.water, 1), stack(m("firewood"), 2)], [stack(f(FORMS.RADSTAG_STEW, "Radstag Stew"), 2)], 34),
  recipe("cooking", "kitchen", "cook_mirelurk_cake", "Mirelurk Cake", 46, 18, [stack(f(FORMS.MIRELURK_MEAT, "Mirelurk Meat"), 1), stack(f(FORMS.CORN, "Corn"), 1), stack(m("firewood"), 1)], [stack(f(FORMS.MIRELURK_CAKE, "Mirelurk Cake"), 2)], 42),
  recipe("cooking", "kitchen", "cook_yao_guai_roast", "Yao Guai Roast", 60, 24, [stack(f(FORMS.YAO_GUAI_MEAT, "Yao Guai Meat"), 1), stack(f(FORMS.MUTFRUIT, "Mutfruit"), 1), stack(m("firewood"), 2)], [stack(f(FORMS.YAO_GUAI_ROAST, "Yao Guai Roast"), 1)], 55),
  recipe("cooking", "kitchen", "cook_deathclaw_steak", "Deathclaw Steak", 80, 28, [stack(f(FORMS.DEATHCLAW_MEAT, "Deathclaw Meat"), 1), stack(f(FORMS.MUTFRUIT, "Mutfruit"), 1), stack(m("firewood"), 2)], [stack(f(FORMS.DEATHCLAW_STEAK, "Deathclaw Steak"), 1)], 75),

  // Tailoring: the tailor's table
  recipe("tailoring", "tailor", "sew_baseball_cap", "Baseball Cap", 0, 8, [stack(R.cloth, 2)], [stack(f(FORMS.BASEBALL_CAP, "Baseball Cap"), 1)], 10),
  recipe("tailoring", "tailor", "sew_newsboy_cap", "Newsboy Cap", 5, 10, [stack(R.cloth, 3)], [stack(f(FORMS.NEWSBOY_CAP, "Newsboy Cap"), 1)], 13),
  recipe("tailoring", "tailor", "sew_flannel", "Flannel Shirt and Jeans", 10, 14, [stack(R.cloth, 6)], [stack(f(FORMS.FLANNEL_AND_JEANS, "Flannel Shirt and Jeans"), 1)], 18),
  recipe("tailoring", "tailor", "sew_drifter", "Drifter Outfit", 20, 16, [stack(R.cloth, 4), stack(R.leather, 2)], [stack(f(FORMS.DRIFTER_OUTFIT, "Drifter Outfit"), 1)], 24),
  recipe("tailoring", "tailor", "sew_fatigues", "Military Fatigues", 30, 18, [stack(R.cloth, 7), stack(R.adhesive, 1)], [stack(f(FORMS.MILITARY_FATIGUES, "Military Fatigues"), 1)], 30),
  recipe("tailoring", "tailor", "sew_road_leathers", "Road Leathers", 40, 20, [stack(R.leather, 6), stack(R.cloth, 2)], [stack(f(FORMS.ROAD_LEATHERS, "Road Leathers"), 1)], 38),
  recipe("tailoring", "tailor", "sew_lab_coat", "Lab Coat", 50, 20, [stack(R.cloth, 8), stack(R.antiseptic, 1)], [stack(f(FORMS.LAB_COAT, "Lab Coat"), 1)], 44),
  recipe("tailoring", "tailor", "sew_grey_suit", "Clean Grey Suit", 60, 24, [stack(R.cloth, 10), stack(R.adhesive, 1)], [stack(f(FORMS.GREY_SUIT, "Clean Grey Suit"), 1)], 52),
  recipe("tailoring", "tailor", "sew_fedora", "Yellow Fedora", 70, 18, [stack(R.cloth, 4), stack(R.leather, 1)], [stack(f(FORMS.YELLOW_FEDORA, "Yellow Fedora"), 1)], 56),
  recipe("tailoring", "tailor", "sew_trench_coat", "Yellow Trench Coat", 78, 28, [stack(R.cloth, 10), stack(R.leather, 4), stack(R.adhesive, 1)], [stack(f(FORMS.YELLOW_TRENCH_COAT, "Yellow Trench Coat"), 1)], 66),
  recipe("tailoring", "tailor", "sew_vault_suit", "Vault 111 Jumpsuit", 88, 32, [stack(R.cloth, 10), stack(R.plastic, 3), stack(R.adhesive, 2)], [stack(f(FORMS.VAULT_111_JUMPSUIT, "Vault 111 Jumpsuit"), 1)], 80),

  // Hunting: the tanning rack
  recipe("hunting", "tannery", "tan_hide", "Tan Hides", 0, 10, [stack(m("raw_hide"), 2), stack(m("firewood"), 1)], [stack(R.leather, 2)], 10),
  recipe("hunting", "tannery", "smoke_meat", "Smoke Brahmin Meat", 15, 14, [stack(f(FORMS.BRAHMIN_MEAT, "Brahmin Meat"), 2), stack(m("charcoal"), 1)], [stack(f(FORMS.RIBEYE_STEAK, "Ribeye Steak"), 1)], 18),
  recipe("hunting", "tannery", "tan_bulk", "Tan a Full Rack", 40, 24, [stack(m("raw_hide"), 6), stack(m("firewood"), 2), stack(R.acid, 1)], [stack(R.leather, 8)], 34),
];

// ---------------------------------------------------------------------------------------------
// Quarry: game animals (Hunting) and hostiles (Mercenary)
// ---------------------------------------------------------------------------------------------

const meat = (form: number, name: string, count: number): ItemStack => stack(f(form, name), count);
const hide = (count: number): ItemStack => stack(m("raw_hide"), count);
const bone = (count: number): ItemStack => stack(f(FORMS.BONE, "Bone"), count);

export const QUARRY: readonly QuarryGroup[] = [
  { id: "radroach", career: "hunting", name: "Radroach", plural: "radroaches", match: ["radroach"], minLevel: 0, xp: 8, dress: [meat(FORMS.RADROACH_MEAT, "Radroach Meat", 1)] },
  { id: "bloatfly", career: "hunting", name: "Bloatfly", plural: "bloatflies", match: ["bloatfly"], minLevel: 0, xp: 8, dress: [meat(FORMS.BLOATFLY_MEAT, "Bloatfly Meat", 1)] },
  { id: "molerat", career: "hunting", name: "Mole Rat", plural: "mole rats", match: ["molerat"], minLevel: 0, xp: 12, dress: [meat(FORMS.MOLE_RAT_MEAT, "Mole Rat Meat", 1), hide(1)] },
  { id: "dog", career: "hunting", name: "Wild Dog", plural: "wild dogs", match: ["mongrel", "encdog", "feraldog"], exclude: ["dogmeat"], minLevel: 5, xp: 16, dress: [meat(FORMS.DOG_MEAT, "Mongrel Dog Meat", 1), hide(1), bone(1)] },
  { id: "radstag", career: "hunting", name: "Radstag", plural: "radstags", match: ["radstag"], minLevel: 10, xp: 24, dress: [meat(FORMS.RADSTAG_MEAT, "Radstag Meat", 2), hide(2), bone(1)] },
  { id: "brahmin", career: "hunting", name: "Brahmin", plural: "brahmin", match: ["brahmin"], minLevel: 15, xp: 26, dress: [meat(FORMS.BRAHMIN_MEAT, "Brahmin Meat", 2), hide(2), bone(1)] },
  { id: "mirelurk", career: "hunting", name: "Mirelurk", plural: "mirelurks", match: ["mirelurk"], minLevel: 30, xp: 36, dress: [meat(FORMS.MIRELURK_MEAT, "Mirelurk Meat", 2)] },
  { id: "radscorpion", career: "hunting", name: "Radscorpion", plural: "radscorpions", match: ["radscorpion"], minLevel: 45, xp: 48, dress: [meat(FORMS.RADSCORPION_MEAT, "Radscorpion Meat", 1), bone(1)] },
  { id: "yaoguai", career: "hunting", name: "Yao Guai", plural: "yao guai", match: ["yaoguai"], minLevel: 60, xp: 64, dress: [meat(FORMS.YAO_GUAI_MEAT, "Yao Guai Meat", 2), hide(3), bone(2)] },
  { id: "deathclaw", career: "hunting", name: "Deathclaw", plural: "deathclaws", match: ["deathclaw"], minLevel: 80, xp: 110, dress: [meat(FORMS.DEATHCLAW_MEAT, "Deathclaw Meat", 2), hide(4), bone(3)] },

  { id: "raider", career: "mercenary", name: "Raider", plural: "raiders", match: ["raider"], minLevel: 0, xp: 18 },
  { id: "feral", career: "mercenary", name: "Feral Ghoul", plural: "feral ghouls", match: ["feralghoul", "ghoulferal"], minLevel: 0, xp: 14 },
  { id: "gunner", career: "mercenary", name: "Gunner", plural: "gunners", match: ["gunner"], minLevel: 20, xp: 30 },
  { id: "supermutant", career: "mercenary", name: "Super Mutant", plural: "super mutants", match: ["supermutant"], minLevel: 30, xp: 38 },
  { id: "robot", career: "mercenary", name: "Hostile Robot", plural: "hostile robots", match: ["protectron", "assaultron", "mrgutsy", "sentrybot"], minLevel: 40, xp: 44 },
  { id: "synth", career: "mercenary", name: "Synth", plural: "synths", match: ["synth"], exclude: ["synthgen"], minLevel: 60, xp: 58 },
];

export function quarryFor(editorId: string, career: "hunting" | "mercenary"): QuarryGroup | null {
  const id = editorId.toLowerCase();
  if (!id) return null;
  for (const group of QUARRY) {
    if (group.career !== career) continue;
    if (group.exclude?.some((x) => id.includes(x))) continue;
    if (group.match.some((x) => id.includes(x))) return group;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Milestone quests (handcrafted): quests 10, 20, ... 100 of each career
// ---------------------------------------------------------------------------------------------

type MilestoneSeed = { title: string; text: string; objectives: ObjectiveDefinition[]; items?: ItemStack[] };

const g = (count: number, target?: string, label = ""): ObjectiveDefinition => ({ kind: "gather", target, count, label });
const c = (count: number, target?: string, label = ""): ObjectiveDefinition => ({ kind: "craft", target, count, label });
const k = (count: number, target?: string, label = ""): ObjectiveDefinition => ({ kind: "kill", target, count, label });
const d = (count: number, target?: string, label = ""): ObjectiveDefinition => ({ kind: "dress", target, count, label });
const dl = (count: number, item: ItemRef, label = ""): ObjectiveDefinition => ({ kind: "deliver", target: itemKey(item), count, label });
const sv = (count: number, label = ""): ObjectiveDefinition => ({ kind: "service", count, label });

const MILESTONES: Readonly<Record<CareerId, readonly MilestoneSeed[]>> = {
  salvaging: [
    { title: "Rust in the Blood", text: "Old Man Hargrove at Red Rocket wants to see if you can find steel without cutting yourself open.", objectives: [g(6, undefined, "Work any scrap heap"), c(3, "smelt_steel")] },
    { title: "Down the Seam", text: "Thicket Excavations still has ore in its walls. Raiders left it. You won't.", objectives: [g(8, "ore_thicket"), c(4, "smelt_copper")] },
    { title: "The Copper Wire Run", text: "Settlers want their generators wired. Copper first, questions later.", objectives: [c(6, "smelt_copper"), dl(12, R.copper)] },
    { title: "Slag and Bone", text: "Corvega's slag heap is deadly and rich. Work it and come back with proof.", objectives: [g(10, "scrap_corvega"), c(4, "smelt_aluminum")] },
    { title: "Half a Ton of Lead", text: "Every gunsmith in Diamond City is out of lead. Fix that.", objectives: [c(10, "smelt_lead"), dl(25, R.lead)] },
    { title: "Quarry Rights", text: "The Quincy quarry is contested ground. Mine it anyway.", objectives: [g(12, "ore_quincy"), c(8, "turn_screws")] },
    { title: "Machine Graveyard", text: "The Robotics Disposal Ground hums with dead machines. Strip them.", objectives: [g(12, "scrap_robotics"), c(6, "strip_circuitry")] },
    { title: "Foundry Master", text: "Run the smelter like a factory line.", objectives: [c(25, undefined, "Smelt anything"), dl(40, R.steel)] },
    { title: "Into the Glow", text: "The crater seams in the Glowing Sea pay in nuclear material and rads.", objectives: [g(10, "ore_glowingsea"), c(4, "refine_nuclear")] },
    { title: "Master of Scrap", text: "Prove you can feed every trade in the Commonwealth. Then the title is yours.", objectives: [g(25, undefined, "Work any node"), c(10, "refine_nuclear"), dl(30, R.aluminum)], items: [stack(f(FORMS.FUSION_CORE, "Fusion Core"), 1)] },
  ],
  woodworking: [
    { title: "First Cut", text: "Sanctuary needs firewood before the cold sets in.", objectives: [g(6, undefined, "Fell trees"), c(4, "split_firewood")] },
    { title: "Black Gold", text: "Smelters and forges run on charcoal. Show them you can supply it.", objectives: [c(8, "burn_charcoal"), dl(10, m("charcoal"))] },
    { title: "Into the Grove", text: "Wildwood's trees are thick and old. Bring some back.", objectives: [g(8, "tree_wildwood"), c(4, "carve_board")] },
    { title: "Seasoned Stock", text: "A gunsmith asked for stocks that won't crack. Season the lumber right.", objectives: [c(8, "season_lumber"), dl(8, m("lumber"))] },
    { title: "Deadwood Run", text: "Lexington's dead trees burn hot. Fell them before the ghouls notice.", objectives: [g(10, "tree_lexington"), c(4, "turn_bat")] },
    { title: "The Big Kiln", text: "Fire the big kiln and keep it lit all day.", objectives: [c(6, "bulk_charcoal"), dl(30, m("charcoal"))] },
    { title: "Winter Stock", text: "Every cookfire in the Commonwealth wants firewood at once.", objectives: [c(20, "split_firewood"), dl(60, m("firewood"))] },
    { title: "Old Growth", text: "Somewhere south stands timber older than the bombs.", objectives: [g(10, "tree_oldgrowth"), c(8, "season_lumber")] },
    { title: "Clean Burn", text: "Learn the master's burn: more charcoal, less smoke.", objectives: [c(6, "master_kiln"), dl(50, m("charcoal"))] },
    { title: "Master of the Grain", text: "Fell, split, burn, season. Every step perfect.", objectives: [g(25, undefined, "Fell trees"), c(10, "master_kiln"), dl(20, m("lumber"))], items: [stack(f(FORMS.MACHETE, "Machete"), 1)] },
  ],
  gunsmithing: [
    { title: "Hammer and Tongs", text: "Every smith starts with a lead pipe and a burned thumb.", objectives: [c(4, "forge_lead_pipe"), c(2, "forge_knife")] },
    { title: "Tools of the Trade", text: "Salvagers and woodworkers need tools. Make them.", objectives: [c(3, "forge_wrench"), c(3, "forge_machete")] },
    { title: "Keys to the Kingdom", text: "Folks want locks they can trust. Cut the blanks.", objectives: [c(5, "cut_key"), c(3, "forge_sledge")] },
    { title: "Pipe Dreams", text: "Your first firearm. Make it shoot straight.", objectives: [c(3, "build_pipe_gun"), c(4, "load_38")] },
    { title: "Leather and Steel", text: "Caravan guards want armor that breathes.", objectives: [c(4, "stitch_leather_chest"), c(4, "load_10mm")] },
    { title: "Plate Work", text: "Hammer a chest piece that can take a raider's shot.", objectives: [c(4, "forge_metal_chest"), c(3, "build_bolt_action")] },
    { title: "Service Pistol", text: "The Diamond City Security armory is short on sidearms.", objectives: [c(5, "build_10mm"), dl(3, f(FORMS.PISTOL_10MM, "10mm Pistol"))] },
    { title: "Long Gun", text: "Hunters want rifles that reach.", objectives: [c(4, "build_hunting_rifle"), c(6, "load_308")] },
    { title: "Combat Grade", text: "Build armor the old army would have issued.", objectives: [c(4, "forge_combat_chest"), c(10, undefined, "Forge anything")] },
    { title: "Master of the Forge", text: "One last commission: the finest rifle in the Commonwealth.", objectives: [c(5, "build_combat_rifle"), c(3, "forge_combat_chest"), c(20, undefined, "Forge anything")], items: [stack(f(FORMS.AMMO_308, ".308 Round"), 30)] },
  ],
  chemistry: [
    { title: "Clean Water", text: "Dirty water kills more settlers than raiders do.", objectives: [c(6, "filter_water"), dl(6, R.water)] },
    { title: "Something to Drink", text: "The Dugout Inn wants a local supplier.", objectives: [c(4, "brew_beer"), c(3, "still_moonshine")] },
    { title: "Top Shelf", text: "Whiskey and bourbon, aged right.", objectives: [c(4, "distill_whiskey"), c(3, "age_bourbon")] },
    { title: "Rad Season", text: "A rad storm is coming. Get Rad-X onto shelves.", objectives: [c(6, "mix_radx"), dl(4, f(FORMS.RAD_X, "Rad-X"))] },
    { title: "Field Medic", text: "The clinics need stimpaks and RadAway, fast.", objectives: [c(5, "mix_stimpak"), c(5, "mix_radaway")] },
    { title: "Sharper Minds", text: "Mentats and Med-X: legal, careful, measured.", objectives: [c(5, "mix_mentats"), c(5, "mix_medx")] },
    { title: "Steady Hands", text: "Calmex for the snipers on the wall.", objectives: [c(6, "mix_calmex"), dl(5, f(FORMS.STIMPAK, "Stimpak"))] },
    { title: "Refreshment", text: "Brew the Refreshing Beverage that cures what ails you.", objectives: [c(5, "brew_refresher"), c(10, undefined, "Brew anything")] },
    { title: "The Cure", text: "Addictol: the chem that undoes other chems.", objectives: [c(6, "mix_addictol"), dl(4, f(FORMS.ADDICTOL, "Addictol"))] },
    { title: "Master Chemist", text: "Berry Mentats and a full pharmacy. Prove it.", objectives: [c(6, "mix_berry_mentats"), c(25, undefined, "Brew anything")], items: [stack(f(FORMS.STIMPAK, "Stimpak"), 5)] },
  ],
  cooking: [
    { title: "Something Hot", text: "Feed Sanctuary's work crew.", objectives: [c(6, "cook_mole_rat"), dl(4, f(FORMS.MOLE_RAT_CHUNKS, "Mole Rat Chunks"))] },
    { title: "Soup Kitchen", text: "Nothing stretches like a good soup.", objectives: [c(5, "cook_veg_soup"), dl(6, f(FORMS.VEGETABLE_SOUP, "Vegetable Soup"))] },
    { title: "Off the Grill", text: "Radstag on the grill: the smell travels for miles.", objectives: [c(6, "cook_grilled_radstag"), c(4, "cook_veg_soup")] },
    { title: "Cut of Brahmin", text: "Ribeye for the caravan masters.", objectives: [c(6, "cook_ribeye"), dl(4, f(FORMS.RIBEYE_STEAK, "Ribeye Steak"))] },
    { title: "Stew Pot", text: "A stew pot that never empties.", objectives: [c(6, "cook_radstag_stew"), dl(6, f(FORMS.RADSTAG_STEW, "Radstag Stew"))] },
    { title: "From the Shore", text: "Mirelurk cakes for the Diamond City market.", objectives: [c(6, "cook_mirelurk_cake"), c(10, undefined, "Cook anything")] },
    { title: "Feeding the Army", text: "The Minutemen are marching on empty stomachs.", objectives: [c(20, undefined, "Cook anything"), dl(10, f(FORMS.RADSTAG_STEW, "Radstag Stew"))] },
    { title: "Bear Roast", text: "Yao guai roast: a hunter's trophy and a cook's test.", objectives: [c(5, "cook_yao_guai_roast"), dl(3, f(FORMS.YAO_GUAI_ROAST, "Yao Guai Roast"))] },
    { title: "The Big Feast", text: "A feast for the whole settlement.", objectives: [c(30, undefined, "Cook anything"), dl(10, f(FORMS.MIRELURK_CAKE, "Mirelurk Cake"))] },
    { title: "Master Chef", text: "Deathclaw steak, cooked to perfection.", objectives: [c(6, "cook_deathclaw_steak"), c(20, undefined, "Cook anything")], items: [stack(f(FORMS.NUKA_COLA_QUANTUM, "Nuka-Cola Quantum"), 2)] },
  ],
  tailoring: [
    { title: "Needle and Thread", text: "Patch up the settlers' heads first.", objectives: [c(5, "sew_baseball_cap"), c(3, "sew_newsboy_cap")] },
    { title: "Work Clothes", text: "Flannel and denim for the farmhands.", objectives: [c(5, "sew_flannel"), dl(3, f(FORMS.FLANNEL_AND_JEANS, "Flannel Shirt and Jeans"))] },
    { title: "A New Face", text: "Someone wants to start over. Help them look the part.", objectives: [sv(1, "Reshape a customer's face"), c(4, "sew_drifter")] },
    { title: "Uniform Order", text: "The Minutemen need fatigues.", objectives: [c(6, "sew_fatigues"), dl(4, f(FORMS.MILITARY_FATIGUES, "Military Fatigues"))] },
    { title: "Road Wear", text: "Caravan drivers want road leathers that last.", objectives: [c(5, "sew_road_leathers"), sv(2, "Reshape customers' faces")] },
    { title: "White Coats", text: "The clinics need lab coats.", objectives: [c(6, "sew_lab_coat"), dl(4, f(FORMS.LAB_COAT, "Lab Coat"))] },
    { title: "Dressed to Kill", text: "Diamond City's upper stands want suits.", objectives: [c(5, "sew_grey_suit"), c(10, undefined, "Sew anything")] },
    { title: "Detective's Hat", text: "A private eye wants a whole look.", objectives: [c(4, "sew_fedora"), c(4, "sew_trench_coat")] },
    { title: "Faces of the Commonwealth", text: "Your chair is the most popular in town.", objectives: [sv(5, "Reshape customers' faces"), c(15, undefined, "Sew anything")] },
    { title: "Master Tailor", text: "Sew the suit that started it all: a Vault 111 jumpsuit.", objectives: [c(5, "sew_vault_suit"), c(20, undefined, "Sew anything"), sv(3, "Reshape customers' faces")], items: [stack(f(FORMS.YELLOW_FEDORA, "Yellow Fedora"), 1)] },
  ],
  hunting: [
    { title: "Pest Control", text: "Clear the roaches and flies from Sanctuary's crops.", objectives: [k(8, undefined, "Kill game animals"), d(6, undefined, "Field-dress your kills")] },
    { title: "Tanner's Start", text: "A hide is worth nothing until it's tanned.", objectives: [d(6, "molerat"), c(4, "tan_hide")] },
    { title: "Stag Season", text: "The radstag herds are moving.", objectives: [k(6, "radstag"), d(6, "radstag")] },
    { title: "Herd Thinning", text: "Feral brahmin are trampling a farm.", objectives: [d(6, "brahmin"), c(3, "smoke_meat")] },
    { title: "Leather for the Smiths", text: "The forges want leather. Lots of it.", objectives: [c(10, "tan_hide"), dl(15, R.leather)] },
    { title: "Shell Game", text: "Mirelurks on the river. Bring back the meat.", objectives: [k(6, "mirelurk"), d(6, "mirelurk")] },
    { title: "Stingers", text: "Radscorpions in the hills. Watch the tail.", objectives: [k(5, "radscorpion"), d(5, "radscorpion")] },
    { title: "Full Rack", text: "Run the tanning racks hard.", objectives: [c(6, "tan_bulk"), dl(30, R.leather)] },
    { title: "Bear Country", text: "A yao guai has been taking settlers. End it.", objectives: [k(4, "yaoguai"), d(4, "yaoguai")] },
    { title: "Master Hunter", text: "The apex predator of the Commonwealth. Bring back its claws.", objectives: [k(3, "deathclaw"), d(3, "deathclaw"), d(20, undefined, "Field-dress anything")], items: [stack(f(FORMS.HUNTING_RIFLE, "Hunting Rifle"), 1)] },
  ],
  mercenary: [
    { title: "Blooded", text: "Every merc starts somewhere. Start with raiders.", objectives: [k(8, "raider")] },
    { title: "Dead Again", text: "Ferals in the subway. Clear them out.", objectives: [k(10, "feral"), k(5, "raider")] },
    { title: "Road Warden", text: "Keep the caravan roads clear for a week.", objectives: [k(20, undefined, "Kill hostiles")] },
    { title: "Gunner Problem", text: "Gunners have set up a toll. Close it.", objectives: [k(10, "gunner")] },
    { title: "Big Green", text: "Super mutants on the overpass.", objectives: [k(10, "supermutant"), k(10, "raider")] },
    { title: "Scrap Metal", text: "Rogue robots are hitting farms.", objectives: [k(10, "robot")] },
    { title: "War Party", text: "A gunner war party is on the move.", objectives: [k(15, "gunner"), k(15, "supermutant")] },
    { title: "Machines That Think", text: "Synths in the ruins. Watch your back.", objectives: [k(12, "synth")] },
    { title: "The Long War", text: "Prove you can outlast anything.", objectives: [k(60, undefined, "Kill hostiles")] },
    { title: "Master Mercenary", text: "One contract left: break the biggest threat in the Commonwealth.", objectives: [k(20, "synth"), k(20, "supermutant"), k(20, "gunner")], items: [stack(f(FORMS.COMBAT_RIFLE, "Combat Rifle"), 1)] },
  ],
};

// ---------------------------------------------------------------------------------------------
// Templated quests
// ---------------------------------------------------------------------------------------------

/** Small deterministic hash: the same career and quest number always build the same quest. */
function hash(text: string): number {
  let h = 2166136261;
  for (const ch of text) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function pick<T>(list: readonly T[], seed: number): T {
  return list[seed % list.length]!;
}

const OPENERS: Readonly<Record<CareerId, readonly string[]>> = {
  salvaging: ["A settlement needs metal for walls.", "A caravan boss is paying for raw stock.", "The foundry is running low.", "A trader in Bunker Hill wants parts."],
  woodworking: ["The cookfires are running cold.", "A smith needs fuel for the week.", "A settlement is rebuilding its fences.", "The smelters are begging for charcoal."],
  gunsmithing: ["A caravan guard put in an order.", "Diamond City Security sent a requisition.", "A settler wants something to defend the farm.", "A trader wants stock for the counter."],
  chemistry: ["The clinic sent a list.", "The Dugout Inn is running dry.", "A doctor in Diamond City needs supplies.", "A caravan wants medicine for the road."],
  cooking: ["A work crew is hungry.", "The market stall wants fresh food.", "A caravan is leaving at dawn and needs rations.", "A settlement is holding a supper."],
  tailoring: ["A settler wants something new to wear.", "A trader wants clothes for the counter.", "A caravan crew needs outfits.", "Someone in Goodneighbor wants to look sharp."],
  hunting: ["Animals are raiding a farm.", "The cooks want fresh meat.", "The tanners want hides.", "A trapper is paying for kills."],
  mercenary: ["A settlement posted a bounty.", "A caravan is paying for an escort sweep.", "The Minutemen want a road cleared.", "A trader lost a shipment to hostiles."],
};

function scale(base: number, n: number): number {
  return Math.max(1, Math.round(base * (1 + n / 35)));
}

function templatedQuest(career: CareerId, n: number): QuestDefinition {
  const level = n - 1;
  const seed = hash(`${career}:${n}`);
  const def = CAREERS[career];
  const opener = pick(OPENERS[career], seed >>> 3);
  const objectives: ObjectiveDefinition[] = [];
  let title = "";

  if (career === "salvaging" || career === "woodworking") {
    const nodes = NODES.filter((x) => x.career === career && x.minLevel <= level);
    const node = pick(nodes, seed);
    const unlocked = RECIPES.filter((r) => r.career === career && r.minLevel <= level);
    const r = pick(unlocked, seed >>> 5);
    if (seed % 3 === 0) {
      objectives.push(g(scale(3, n), node.id, `${node.verb} at ${node.name}`));
      title = `${node.name}`;
    } else if (seed % 3 === 1) {
      objectives.push(g(scale(2, n), undefined, `${career === "salvaging" ? "Work any scrap heap or seam" : "Fell trees anywhere"}`));
      objectives.push(c(scale(2, n), r.id, r.name));
      title = r.name;
    } else {
      const out = r.outputs[0]!;
      objectives.push(c(scale(2, n), r.id, r.name));
      objectives.push(dl(scale(Math.max(2, out.count), n), out.item, `Deliver ${out.item.name}`));
      title = `${out.item.name} Delivery`;
    }
  } else if (career === "hunting") {
    const groups = QUARRY.filter((x) => x.career === "hunting" && x.minLevel <= level);
    const group = pick(groups, seed);
    if (seed % 3 === 0) {
      objectives.push(k(scale(3, n), group.id, `Kill ${group.plural}`));
      objectives.push(d(scale(2, n), group.id, `Field-dress ${group.plural}`));
      title = `${group.name} Hunt`;
    } else if (seed % 3 === 1) {
      objectives.push(d(scale(3, n), undefined, "Field-dress any game"));
      objectives.push(c(scale(1, n), "tan_hide", "Tan hides"));
      title = "Hides for the Rack";
    } else {
      const item = group.dress![0]!.item;
      objectives.push(d(scale(2, n), group.id, `Field-dress ${group.plural}`));
      objectives.push(dl(scale(2, n), item, `Deliver ${item.name}`));
      title = `${item.name} Order`;
    }
  } else if (career === "mercenary") {
    const groups = QUARRY.filter((x) => x.career === "mercenary" && x.minLevel <= level);
    const group = pick(groups, seed);
    if (seed % 2 === 0) {
      objectives.push(k(scale(4, n), group.id, `Kill ${group.plural}`));
      title = `${group.name} Sweep`;
    } else {
      const other = pick(groups, seed >>> 7);
      objectives.push(k(scale(3, n), group.id, `Kill ${group.plural}`));
      if (other.id !== group.id) objectives.push(k(scale(2, n), other.id, `Kill ${other.plural}`));
      else objectives.push(k(scale(3, n), undefined, "Kill any hostiles"));
      title = "Road Clearing";
    }
  } else {
    const unlocked = RECIPES.filter((r) => r.career === career && r.minLevel <= level);
    const newest = unlocked.filter((r) => r.minLevel >= level - 15);
    const r = pick(newest.length > 0 && seed % 2 === 0 ? newest : unlocked, seed);
    if (seed % 10 === 1 && n > 2) {
      objectives.push(c(scale(3, n), undefined, `Craft anything at a ${STATION_NAMES[r.station]}`));
      title = "Steady Work";
    } else if (seed % 3 === 2 && n > 3) {
      const out = r.outputs[0]!;
      objectives.push(c(scale(2, n), r.id, r.name));
      objectives.push(dl(scale(Math.min(out.count, 5), n), out.item, `Deliver ${out.item.name}`));
      title = `${out.item.name} Order`;
    } else {
      objectives.push(c(scale(2, n), r.id, r.name));
      title = r.name;
    }
    if (career === "tailoring" && level >= CAREER_PERKS.reshapeMinLevel && seed % 5 === 0) {
      objectives.push(sv(1, "Reshape a customer's face"));
    }
  }

  return {
    career,
    number: n,
    title: `${def.questWord} #${n}: ${title}`,
    text: `${opener} ${objectives.map((o) => `${o.label} (${o.count})`).join(", ")}.`,
    milestone: false,
    objectives,
    reward: { caps: Math.round((15 + n * 2.5) * ECONOMY.questCaps), xp: 40 + n * 8, items: [] },
  };
}

/** Quest `n` (1..100) of a career. */
export function questFor(career: CareerId, n: number): QuestDefinition {
  const number = Math.min(MAX_CAREER_LEVEL, Math.max(1, Math.floor(n)));
  if (number % 10 === 0) {
    const seed = MILESTONES[career][number / 10 - 1]!;
    const objectives = seed.objectives.map((o) => ({ ...o, label: o.label || defaultLabel(o) }));
    return {
      career,
      number,
      title: `Milestone ${number}: ${seed.title}`,
      text: seed.text,
      milestone: true,
      objectives,
      reward: { caps: Math.round((100 + number * 10) * ECONOMY.questCaps), xp: 400 + number * 30, items: seed.items ?? [] },
    };
  }
  return templatedQuest(career, number);
}

function defaultLabel(o: ObjectiveDefinition): string {
  switch (o.kind) {
    case "gather": {
      const node = NODES.find((x) => x.id === o.target);
      return node ? `${node.verb} at ${node.name}` : "Gather";
    }
    case "craft": {
      const r = RECIPES.find((x) => x.id === o.target);
      return r ? r.name : "Craft";
    }
    case "kill": {
      const q = QUARRY.find((x) => x.id === o.target);
      return q ? `Kill ${q.plural}` : "Kill";
    }
    case "dress": {
      const q = QUARRY.find((x) => x.id === o.target);
      return q ? `Field-dress ${q.plural}` : "Field-dress game";
    }
    case "deliver":
      return `Deliver ${itemNameForKey(o.target ?? "")}`;
    case "service":
      return "Reshape a customer's face";
  }
}

/** Display name for an item key ("f:731a4" / "m:charcoal"), searched across every definition. */
export function itemNameForKey(key: string): string {
  if (key.startsWith("m:")) return MATERIALS[key.slice(2)]?.name ?? key.slice(2);
  const all: ItemStack[] = [
    ...RECIPES.flatMap((r) => [...r.inputs, ...r.outputs]),
    ...NODES.flatMap((x) => x.yields.map((yy) => ({ item: yy.item, count: 1 }))),
    ...QUARRY.flatMap((q) => q.dress ?? []),
  ];
  return all.find((s) => itemKey(s.item) === key)?.item.name ?? key;
}

/** Item ref for a deliver key. */
export function itemForKey(key: string): ItemRef | null {
  if (key.startsWith("m:")) return MATERIALS[key.slice(2)] ? m(key.slice(2)) : null;
  if (!key.startsWith("f:")) return null;
  const form = parseInt(key.slice(2), 16);
  return Number.isFinite(form) ? f(form, itemNameForKey(key)) : null;
}

/** Self-check used by the test harness: every milestone target exists and every quest builds. */
export function validateCareerData(): string[] {
  const problems: string[] = [];
  for (const career of CAREER_IDS) {
    if (MILESTONES[career].length !== 10) problems.push(`${career}: ${MILESTONES[career].length} milestones`);
    for (let n = 1; n <= MAX_CAREER_LEVEL; n++) {
      const q = questFor(career, n);
      if (q.objectives.length === 0) problems.push(`${career} #${n}: no objectives`);
      for (const o of q.objectives) {
        if (o.count < 1) problems.push(`${career} #${n}: count ${o.count}`);
        if (!o.target) continue;
        const ok =
          (o.kind === "gather" && NODES.some((x) => x.id === o.target && x.career === career && x.minLevel < n)) ||
          (o.kind === "craft" && RECIPES.some((x) => x.id === o.target && x.career === career && x.minLevel < n)) ||
          ((o.kind === "kill" || o.kind === "dress") && QUARRY.some((x) => x.id === o.target && x.career === career && x.minLevel < n)) ||
          (o.kind === "deliver" && itemForKey(o.target) !== null);
        if (!ok) problems.push(`${career} #${n}: ${o.kind} target ${o.target} missing or not unlocked yet`);
      }
    }
  }
  const ids = new Set<string>();
  for (const r of RECIPES) {
    if (ids.has(r.id)) problems.push(`duplicate recipe ${r.id}`);
    ids.add(r.id);
    for (const s of [...r.inputs, ...r.outputs]) if ("material" in s.item && !MATERIALS[s.item.material]) problems.push(`${r.id}: unknown material ${s.item.material}`);
    if (!STATIONS.some((st) => st.kind === r.station)) problems.push(`${r.id}: no ${r.station} station`);
  }
  return problems;
}
