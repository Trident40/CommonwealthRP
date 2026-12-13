/**
 * Police terminal, armoury and uniforms: the dials and catalogues (server/police.ts runs them).
 * Station spots are LOCATIONS keys in shared/config.ts ("police.*"), calibrated with /setloc.
 * Everything here is base-game Fallout 4 (no DLC).
 */
import { FORMS } from "./config.js";
import type { FactionId } from "./types.js";

/** One piece of a uniform: a known form ID, or a search of Fallout4.esm's armor editor IDs. */
export interface UniformPiece {
  label: string;
  /** Fallout4.esm ARMO form ID (from item ID lists; checked against the game data at start). */
  form?: number;
  /** Editor-ID pattern, read from Fallout4.esm at start: the shortest `max` matches are worn. */
  find?: { include: RegExp; exclude?: RegExp; max?: number };
  /** Worn instead when `find` turns up nothing (or the game data can't be read). */
  fallback?: number[];
}

export interface UniformDefinition {
  id: string;
  label: string;
  faction: FactionId;
  /** Lowest rank index (0 = the faction's first rank) that may wear it. */
  minRank: number;
  /** The default for ranks minRank..maxRank (inclusive); omit for uniforms picked at the locker. */
  defaultFor?: { minRank: number; maxRank: number };
  /** Puts the officer into a power armor frame and dresses the frame with the pieces. */
  powerArmor?: boolean;
  pieces: UniformPiece[];
}

export interface ArmouryItem {
  /** Stable id used by the terminal buttons. */
  id: string;
  label: string;
  form: number;
  kind: "weapon" | "ammo" | "aid" | "gear";
  /** Lowest rank index that may draw it. */
  minRank: number;
  /** Most of it one officer may have signed out at once. */
  max: number;
  /** How many one press of DRAW hands out. */
  step: number;
}

export const POLICE = {
  /** Station spots (LOCATIONS keys): any lawman may use any station. */
  stations: [
    { key: "police.diamondcity", name: "Diamond City Security Office" },
    { key: "police.sanctuary", name: "Minutemen Post, Sanctuary" },
    { key: "police.prydwen", name: "Brotherhood Quartermaster, Prydwen" },
  ],
  /** How close (units) to a station spot to use its armoury and uniform locker. */
  stationRadius: 400,
  /** The terminal (records) works anywhere for lawmen on duty; true to need a station. */
  terminalAtStationOnly: false,
  /** Lowest rank index that may remove others' notes and see the armoury log (2 = Sergeant, Knight-Sergeant). */
  supervisorRank: 2,
  /** What one character's file keeps (oldest dropped first). */
  maxArrests: 30,
  maxCharges: 40,
  maxNotes: 40,
  noteLength: 400,
  /** Search results shown at once. */
  searchLimit: 20,
  /** Armoury movements kept in the shared log supervisors see. */
  armouryLogSize: 120,
  /** Off duty (and on the next login after leaving on duty) the server takes back what was drawn. */
  returnOnOffDuty: true,
  /** Uniforms go on with /duty and the officer's own clothes come back off duty. */
  uniformOnDuty: true,
  /** Allow the power armor uniform (Brotherhood); the frame stays where the officer steps out. */
  allowPowerArmor: true,
} as const;

const COMBAT_ARMOR_PIECES: UniformPiece[] = [
  { label: "Combat armor chest piece", form: 0x0011d3c3 },
  { label: "Combat armor left arm", form: 0x0011d3c7 },
  { label: "Combat armor right arm", form: 0x0011d3c6 },
  { label: "Combat armor left leg", form: 0x0011d3c5 },
  { label: "Combat armor right leg", form: 0x0011d3c4 },
];

/** Diamond City Security's padded sports-gear armor: found by editor ID, combat armor if the game data can't be read. */
const DC_GUARD_BODY: UniformPiece[] = [
  { label: "DC guard chest piece", find: { include: /dc_?guard.*(torso|chest|body)/i, exclude: /(helmet|hat|lining)/i, max: 1 }, fallback: [0x0011d3c3] },
  { label: "DC guard arms", find: { include: /dc_?guard.*arm/i, exclude: /(helmet|hat)/i, max: 2 }, fallback: [0x0011d3c7, 0x0011d3c6] },
  { label: "DC guard legs", find: { include: /dc_?guard.*leg/i, exclude: /(helmet|hat)/i, max: 2 } },
];

const T60 = (label: string, part: string, max: number): UniformPiece => ({
  label,
  find: { include: new RegExp(`^armor_power_?t60_?${part}`, "i"), exclude: /(mod|paint|lining|_rusty)/i, max },
});

export const UNIFORMS: readonly UniformDefinition[] = [
  // Diamond City Security
  {
    id: "dcs_officer",
    label: "Security helmet and DC guard armor",
    faction: "dcs",
    minRank: 0,
    defaultFor: { minRank: 0, maxRank: 3 },
    pieces: [{ label: "Security helmet", form: 0x00156c0b }, ...DC_GUARD_BODY],
  },
  {
    id: "dcs_chief",
    label: "Chief: DC guard armor and peaked cap",
    faction: "dcs",
    minRank: 4,
    defaultFor: { minRank: 4, maxRank: 4 },
    pieces: [{ label: "Military cap", form: 0x0016892e }, ...DC_GUARD_BODY],
  },
  // The Minutemen
  {
    id: "mm_minuteman",
    label: "Minuteman outfit and hat",
    faction: "minutemen",
    minRank: 0,
    defaultFor: { minRank: 0, maxRank: 3 },
    pieces: [
      { label: "Minuteman outfit", form: 0x000e517b },
      { label: "Minuteman hat", form: 0x000316d4 },
    ],
  },
  {
    id: "mm_tricorn",
    label: "Minuteman outfit and tricorn",
    faction: "minutemen",
    minRank: 0,
    pieces: [
      { label: "Minuteman outfit", form: 0x000e517b },
      { label: "Tricorn hat", form: 0x00116808 },
    ],
  },
  {
    id: "mm_general",
    label: "General's uniform and hat",
    faction: "minutemen",
    minRank: 4,
    defaultFor: { minRank: 4, maxRank: 4 },
    pieces: [
      { label: "Minutemen General's uniform", form: 0x001c2214 },
      { label: "Minutemen General's hat", form: 0x001c2216 },
    ],
  },
  // Brotherhood of Steel
  {
    id: "bos_field",
    label: "Brotherhood fatigues and combat armor",
    faction: "bos",
    minRank: 0,
    defaultFor: { minRank: 0, maxRank: 3 },
    pieces: [{ label: "Brotherhood fatigues", form: 0x00169523 }, ...COMBAT_ARMOR_PIECES],
  },
  {
    id: "bos_t60",
    label: "T-60 power armor",
    faction: "bos",
    minRank: 1,
    powerArmor: true,
    pieces: [T60("T-60 helmet", "helm", 1), T60("T-60 torso", "torso", 1), T60("T-60 arms", "arm", 2), T60("T-60 legs", "leg", 2)],
  },
  {
    id: "bos_officer",
    label: "Brotherhood officer uniform",
    faction: "bos",
    minRank: 2,
    pieces: [{ label: "BoS officer uniform", form: 0x00134294 }],
  },
  {
    id: "bos_elder",
    label: "Elder's battlecoat",
    faction: "bos",
    minRank: 4,
    defaultFor: { minRank: 4, maxRank: 4 },
    pieces: [{ label: "Battlecoat", form: 0x001fe1a6 }],
  },
];

const A = (id: string, label: string, form: number, kind: ArmouryItem["kind"], minRank: number, max: number, step = 1): ArmouryItem => ({ id, label, form, kind, minRank, max, step });

/** What each faction's armoury signs out, by rank (base game only; form IDs as the traders use). */
export const ARMOURY: Readonly<Record<"dcs" | "minutemen" | "bos", readonly ArmouryItem[]>> = {
  dcs: [
    A("baton", "Security Baton", FORMS.BATON, "weapon", 0, 1),
    A("pistol_10mm", "10mm Pistol", FORMS.PISTOL_10MM, "weapon", 0, 1),
    A("ammo_10mm", "10mm Rounds", FORMS.AMMO_10MM, "ammo", 0, 180, 30),
    A("double_barrel", "Double-Barrel Shotgun", 0x00092217, "weapon", 1, 1),
    A("combat_shotgun", "Combat Shotgun", 0x0014831c, "weapon", 2, 1),
    A("shells", "Shotgun Shells", FORMS.SHOTGUN_SHELL, "ammo", 1, 60, 12),
    A("combat_rifle", "Combat Rifle", FORMS.COMBAT_RIFLE, "weapon", 2, 1),
    A("ammo_45", ".45 Rounds", 0x0001f66a, "ammo", 2, 150, 30),
    A("hunting_rifle", "Hunting Rifle", FORMS.HUNTING_RIFLE, "weapon", 3, 1),
    A("ammo_308", ".308 Rounds", FORMS.AMMO_308, "ammo", 3, 40, 10),
    A("stimpak", "Stimpak", FORMS.STIMPAK, "aid", 0, 4),
    A("pulse_grenade", "Pulse Grenade", 0x000ff21f, "gear", 3, 2),
  ],
  minutemen: [
    A("laser_musket", "Laser Musket", 0x0001dacf, "weapon", 0, 1),
    A("fusion_cell", "Fusion Cells", 0x000c1897, "ammo", 0, 150, 30),
    A("pistol_10mm", "10mm Pistol", FORMS.PISTOL_10MM, "weapon", 0, 1),
    A("ammo_10mm", "10mm Rounds", FORMS.AMMO_10MM, "ammo", 0, 120, 30),
    A("hunting_rifle", "Hunting Rifle", FORMS.HUNTING_RIFLE, "weapon", 1, 1),
    A("ammo_308", ".308 Rounds", FORMS.AMMO_308, "ammo", 1, 40, 10),
    A("combat_shotgun", "Combat Shotgun", 0x0014831c, "weapon", 2, 1),
    A("shells", "Shotgun Shells", FORMS.SHOTGUN_SHELL, "ammo", 2, 60, 12),
    A("combat_rifle", "Combat Rifle", FORMS.COMBAT_RIFLE, "weapon", 2, 1),
    A("ammo_45", ".45 Rounds", 0x0001f66a, "ammo", 2, 150, 30),
    A("stimpak", "Stimpak", FORMS.STIMPAK, "aid", 0, 4),
    A("frag_grenade", "Fragmentation Grenade", 0x000eebed, "gear", 3, 2),
  ],
  bos: [
    A("combat_knife", "Combat Knife", FORMS.COMBAT_KNIFE, "weapon", 0, 1),
    A("laser_gun", "Laser Gun", 0x0009983b, "weapon", 0, 1),
    A("fusion_cell", "Fusion Cells", 0x000c1897, "ammo", 0, 180, 30),
    A("combat_rifle", "Combat Rifle", FORMS.COMBAT_RIFLE, "weapon", 1, 1),
    A("ammo_45", ".45 Rounds", 0x0001f66a, "ammo", 1, 150, 30),
    A("fusion_core", "Fusion Core", FORMS.FUSION_CORE, "gear", 1, 2),
    A("plasma_gun", "Plasma Gun", 0x00100ae9, "weapon", 3, 1),
    A("plasma_cartridge", "Plasma Cartridges", 0x0001dbb7, "ammo", 3, 120, 30),
    A("gatling_laser", "Gatling Laser", 0x000e27bc, "weapon", 3, 1),
    A("stimpak", "Stimpak", FORMS.STIMPAK, "aid", 0, 4),
    A("frag_grenade", "Fragmentation Grenade", 0x000eebed, "gear", 2, 2),
  ],
};
