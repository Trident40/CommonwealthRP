/**
 * Commonwealth Frontier RP: the Wasteland level, a character's overall standing.
 *
 * Separate from career levels (which measure one trade). Earned from active playtime, board jobs,
 * caravans, gang life, law work, revives and career milestones. It hands out the points spent on
 * S.P.E.C.I.A.L. or perk points (careers used to), and it unlocks things: founding a gang, heavier
 * vendor stock, heists.
 *
 * Runtime: server/levels.ts. Every number here is a dial.
 */

import { VENDOR_ITEM_BY_KEY } from "./vendors.js";

export const WASTELAND = {
  maxLevel: 50,
  /** XP from level L to L+1: base + perLevel * L. Level 10 is about 6,300 XP (roughly 9 active hours). */
  xpBase: 200,
  xpPerLevel: 100,
  /** One point (S.P.E.C.I.A.L. or perk point) per level gained above 1. */
  pointsPerLevel: 1,
  /** S.P.E.C.I.A.L. can't be raised past this with points. */
  specialCap: 10,
} as const;

/** Where XP comes from. Playtime only counts minutes the player was actually doing something. */
export const WASTELAND_XP = {
  /** Every PLAYTIME_MINUTES active minutes. */
  playtimeMinutes: 5,
  playtime: 30,
  /** Extra per playtime award while a lawman is on duty. */
  onDutyBonus: 10,
  /** Extra per playtime award with another gang member nearby. */
  gangBonus: 5,
  gangBonusRange: 3000,
  /** A minute counts as active if they moved this far, or did anything (command, chat, UI). */
  activeMoveUnits: 150,
  /** Board job: base + pay / payDivisor. */
  jobBase: 40,
  jobPayDivisor: 4,
  caravan: 60,
  arrest: 80,
  revive: 30,
  careerQuest: 25,
  careerMilestone: 150,
  heist: 80,
  gangFounded: 100,
} as const;

/** What a Wasteland level unlocks (shown in the terminal and on level-up). */
export const LEVEL_GATES = {
  gangCreate: 10,
  heist: 5,
} as const;

/** Vendor items held back until a level (shared/vendors.ts keys). Not listed: from level 1. */
export const VENDOR_ITEM_LEVELS: Readonly<Record<string, number>> = {
  // Sidearms and scavenger guns
  pistol_10mm: 3, flare_gun: 2, laser_musket: 3, double_barrel: 4, syringer: 6,
  hunting_rifle: 5, smg: 7, pistol_44: 9, railway_rifle: 12, junk_jet: 14,
  // Rifles and shotguns
  combat_rifle: 10, assault_rifle: 11, combat_shotgun: 12, laser_gun: 8, institute_laser: 10,
  gauss_rifle: 24, plasma_gun: 18, gamma_gun: 20, cryolator: 22, alien_blaster: 35,
  // Heavy weapons
  flamer: 16, broadsider: 18, minigun: 20, gatling_laser: 26, missile_launcher: 25, fat_man: 32,
  // Melee
  ripper: 12, shishkebab: 14, power_fist: 10, deathclaw_gauntlet: 16, super_sledge: 18,
  revolutionary_sword: 6, officer_sword: 8, grognak_axe: 20,
  // Explosives
  frag_grenade: 4, baseball_grenade: 4, frag_mine: 5, bottlecap_mine: 8, pulse_grenade: 10, cryo_grenade: 12,
  em_pulse_grenade: 12, hallucigen_grenade: 14, plasma_grenade: 16, pulse_mine: 12, cryo_mine: 14,
  plasma_mine: 18, nuka_grenade: 22, nuke_mine: 28,
  // Heavy ammo and armor
  combat_chest: 8, fusion_core: 12, missile: 25, mini_nuke: 32, ammo_2mm: 24, alien_round: 35,
};

export interface LevelUnlock {
  level: number;
  text: string;
}

export function levelUnlocks(): LevelUnlock[] {
  const out: LevelUnlock[] = [
    { level: LEVEL_GATES.heist, text: "Heists (safes and terminals)" },
    { level: LEVEL_GATES.gangCreate, text: "Found a gang" },
  ];
  // One line per level: "At traders: Combat Rifle, Power Fist".
  const byLevel = new Map<number, string[]>();
  for (const [key, level] of Object.entries(VENDOR_ITEM_LEVELS)) {
    const name = VENDOR_ITEM_BY_KEY.get(key)?.name ?? key;
    byLevel.set(level, [...(byLevel.get(level) ?? []), name]);
  }
  for (const [level, names] of byLevel) out.push({ level, text: `At traders: ${names.join(", ")}` });
  return out.sort((a, b) => a.level - b.level);
}

/** XP needed to go from `level` to `level + 1`. */
export function xpToNext(level: number): number {
  return WASTELAND.xpBase + WASTELAND.xpPerLevel * level;
}

/** Total XP to reach `level` from level 1. */
export function xpForLevel(level: number): number {
  let total = 0;
  for (let l = 1; l < Math.min(level, WASTELAND.maxLevel); l++) total += xpToNext(l);
  return total;
}

export function levelForXp(xp: number): number {
  let level = 1;
  let left = Math.max(0, xp);
  while (level < WASTELAND.maxLevel && left >= xpToNext(level)) {
    left -= xpToNext(level);
    level += 1;
  }
  return level;
}

export function levelProgress(xp: number): { level: number; into: number; needed: number; max: boolean } {
  const level = levelForXp(xp);
  const max = level >= WASTELAND.maxLevel;
  return { level, into: max ? 0 : Math.max(0, xp - xpForLevel(level)), needed: max ? 0 : xpToNext(level), max };
}

export function levelPoints(level: number): number {
  return Math.max(0, Math.min(level, WASTELAND.maxLevel) - 1) * WASTELAND.pointsPerLevel;
}
