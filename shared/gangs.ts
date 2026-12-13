/**
 * Commonwealth Frontier RP: player gangs (crews).
 *
 * Gangs are player-made groups that sit beside the official factions: a settler, an outlaw or
 * (if allowed) a lawman can belong to one. Every gang has a name, a short tag shown on nametags,
 * a colour, four ranks, a shared bank, a private chat (/g) and its own radio band.
 *
 * Runtime: server/gangs.ts. Saved in world data (MySQL table cfrp_gangs, or world.json).
 */

export interface GangColor {
  id: string;
  label: string;
  /** CSS colour for the terminal. */
  css: string;
  /** Packed 0xRRGGBBAA for chat colours. */
  chat: number;
}

export const GANG_COLORS: readonly GangColor[] = [
  { id: "rust", label: "Rust", css: "#d0643a", chat: 0xd0643aff },
  { id: "blood", label: "Blood", css: "#d23a3a", chat: 0xd23a3aff },
  { id: "nuka", label: "Nuka", css: "#ff5f8f", chat: 0xff5f8fff },
  { id: "amber", label: "Amber", css: "#ffb000", chat: 0xffb000ff },
  { id: "rad", label: "Rad", css: "#b6ff3a", chat: 0xb6ff3aff },
  { id: "vault", label: "Vault", css: "#3aa0ff", chat: 0x3aa0ffff },
  { id: "glow", label: "Glow", css: "#3affd2", chat: 0x3affd2ff },
  { id: "violet", label: "Violet", css: "#b07aff", chat: 0xb07affff },
  { id: "bone", label: "Bone", css: "#e8e0c8", chat: 0xe8e0c8ff },
];

export const GANGS = {
  /** Caps to found a gang. They leave the economy (a sink). */
  createCost: 1500,
  maxMembers: 20,
  /** Lawmen (DCS, Minutemen, Brotherhood) may not join gangs. */
  allowLawmen: false,
  nameMin: 3,
  nameMax: 24,
  tagMin: 2,
  tagMax: 4,
  mottoMax: 80,
  /** An invite stands this long. */
  inviteSeconds: 120,
  /** After leaving or being kicked, a character waits this long before joining another gang. */
  rejoinCooldownMinutes: 60,
  /** Ranks 0..3: new members start at 0; 3 is the boss (only one). */
  defaultRankNames: ["Prospect", "Member", "Lieutenant", "Boss"] as readonly string[],
  /** Lowest rank that may invite, kick lower ranks, and promote up to one below their own. */
  officerRank: 2,
  /** Lieutenants may take at most this much from the bank per day; the boss has no limit. */
  officerDailyWithdraw: 500,
  bankMax: 1_000_000,
  /** Bank and roster log entries kept. */
  logSize: 30,
  /** Rank title length when the boss renames one. */
  rankNameMax: 16,
} as const;

/** A gang's saved record. Members are keyed by character key (`<accountId>:<characterId>`). */
export interface GangMemberRecord {
  name: string;
  rank: number;
  joinedAt: number;
}

export interface GangRecord {
  id: string;
  name: string;
  tag: string;
  color: string;
  motto: string;
  createdAt: number;
  founder: string;
  bank: number;
  rankNames: string[];
  members: Record<string, GangMemberRecord>;
  log: { at: number; text: string }[];
  /** Officer withdrawals today: key -> { day (UTC yyyy-mm-dd), amount }. */
  withdrawals: Record<string, { day: string; amount: number }>;
}
