/**
 * Commonwealth Frontier RP: odd jobs from the hub job boards.
 *
 * Server-side runtime module (the client only sees the DTOs in shared/types.ts).
 *
 * Five kinds of job, all driven by server/jobs.ts:
 *   delivery  walk (or carry required goods) from the board to a drop point before the clock runs out
 *   route     visit several points in order: mail circuits, patrols
 *   hunt      kill a number of hostiles of a kind, near an area or anywhere
 *   collect   hand goods in at the board; the goods go onto a hub trader's shelf (vendor supply)
 *   hold      stay at a post for a while: radio shifts, clinic shifts, gate watch, settlement defence
 *
 * Balance: pay is set so steady job work lands at about 300-600 caps an hour, under the skilled
 * careers and caravans (see the README's economy table). Anti-farm: a per-job cooldown per
 * character, at most JOB_ECONOMY.maxPerHour completions in any rolling hour, and collect jobs
 * always pay less than buying the goods from a trader would cost (checked at start).
 */
import type { CareerId, FactionId } from "./types.js";
import { ECONOMY, FORMS } from "./config.js";

export type JobKind = "delivery" | "route" | "hunt" | "collect" | "hold";
export type JobCategory = "Courier" | "Security" | "Bounty" | "Scavenging" | "Supply" | "Shift" | "Underworld";

export interface JobBoardDefinition {
  id: string;
  name: string;
  /** A location key (shared/config.ts LOCATIONS): the board stands there. */
  locationKey: string;
  /** How close to the board a player must be to take a job or hand goods in. */
  radius: number;
}

export interface JobGoods {
  form: number;
  count: number;
  name: string;
  /** Hub trader whose shelf the goods go onto when handed in, and their item key. */
  supplies?: { vendorId: string; itemKey: string };
}

export interface JobDefinition {
  id: string;
  name: string;
  category: JobCategory;
  /** Boards that offer it. */
  boards: string[];
  kind: JobKind;
  description: string;
  /** Caps on completion, before ECONOMY.jobPay. */
  pay: number;
  /** Rough minutes a job takes, for the README and the board ("about 8 min"). */
  minutes: number;
  /** Minutes before this character may take this job again. */
  cooldownMinutes: number;
  /** Fails when the clock runs out (all kinds but collect). */
  timeLimitMinutes: number;
  /** Faction sides allowed; absent = everyone. */
  sides?: ("civilian" | "lawman" | "outlaw")[];
  factions?: FactionId[];
  /** Career that earns XP from it (when it is the character's active path), and how much. */
  career?: CareerId;
  careerXp?: number;
  // ---- kind-specific ----
  /** delivery: where to; route: the stops in order; hold: the post. Location keys. */
  destinations?: string[];
  arrivalRadius?: number;
  /** delivery / collect: goods taken from the player (at the drop, or at the board). */
  goods?: JobGoods[];
  /** hunt: QUARRY group ids (shared/careers.ts) that count. */
  quarry?: string[];
  count?: number;
  /** hunt: only kills within this many units of this location key count. */
  areaKey?: string;
  areaRadius?: number;
  /** hold: seconds at the post. */
  holdSeconds?: number;
}

export const JOB_ECONOMY = {
  /** Completions per character in any rolling hour. */
  maxPerHour: 6,
  /** How often arrival, posts and time limits are checked. Leaving a post pauses its clock. */
  tickSeconds: 2,
  /** Collect pay must stay under this share of what buying the goods would cost. */
  collectCeiling: 0.9,
} as const;

export const JOB_BOARDS: readonly JobBoardDefinition[] = [
  { id: "diamondcity", name: "Diamond City Job Board", locationKey: "job.board.diamondcity", radius: 600 },
  { id: "goodneighbor", name: "Goodneighbor Notice Board", locationKey: "vendor.gn_bar", radius: 700 },
  { id: "bunkerhill", name: "Bunker Hill Contracts", locationKey: "vendor.bh_trader", radius: 800 },
  { id: "sanctuary", name: "Sanctuary Work Roster", locationKey: "vendor.sanctuary_supply", radius: 800 },
];

const pay = (caps: number): number => Math.max(1, Math.round(caps * ECONOMY.jobPay));

const goods = (form: number, count: number, name: string, supplies?: { vendorId: string; itemKey: string }): JobGoods =>
  supplies ? { form, count, name, supplies } : { form, count, name };

export const JOBS: readonly JobDefinition[] = [
  // ---------------- Courier ----------------
  {
    id: "mail_sanctuary", name: "Mail Run: Sanctuary Hills", category: "Courier", boards: ["diamondcity"], kind: "delivery",
    description: "A satchel of letters for the Minutemen at Sanctuary. Long road, no fast travel. Don't open them.",
    pay: pay(120), minutes: 14, cooldownMinutes: 40, timeLimitMinutes: 30, destinations: ["caravan.sanctuary"], arrivalRadius: 600,
  },
  {
    id: "mail_bunkerhill", name: "Mail Run: Bunker Hill", category: "Courier", boards: ["diamondcity", "goodneighbor"], kind: "delivery",
    description: "Trade letters for the Bunker Hill brokers. Mind the Charlestown road.",
    pay: pay(75), minutes: 8, cooldownMinutes: 25, timeLimitMinutes: 18, destinations: ["caravan.bunkerhill"], arrivalRadius: 600,
  },
  {
    id: "parcel_goodneighbor", name: "Parcel to Goodneighbor", category: "Courier", boards: ["diamondcity"], kind: "delivery",
    description: "Nobody says what's in the box. Nobody pays you to ask.",
    pay: pay(55), minutes: 6, cooldownMinutes: 20, timeLimitMinutes: 14, destinations: ["vendor.gn_bar"], arrivalRadius: 500,
  },
  {
    id: "parts_redrocket", name: "Spare Parts to Red Rocket", category: "Courier", boards: ["bunkerhill"], kind: "delivery",
    description: "A crate of gaskets and fan belts for the Red Rocket mechanics.",
    pay: pay(130), minutes: 15, cooldownMinutes: 40, timeLimitMinutes: 32, destinations: ["caravan.redrocket"], arrivalRadius: 600,
  },
  {
    id: "courier_circuit", name: "Northern Mail Circuit", category: "Courier", boards: ["sanctuary"], kind: "route",
    description: "Drop the post at Red Rocket, then Concord, then come back to Sanctuary.",
    pay: pay(95), minutes: 11, cooldownMinutes: 30, timeLimitMinutes: 22,
    destinations: ["caravan.redrocket", "caravan.concord", "caravan.sanctuary"], arrivalRadius: 500,
  },
  {
    id: "escort_trader", name: "Escort Duty: Trader to Diamond City", category: "Courier", boards: ["bunkerhill"], kind: "delivery",
    description: "Walk a nervous scrap trader down to the Diamond City gate. The pay is for the walk; the danger is free.",
    pay: pay(110), minutes: 10, cooldownMinutes: 35, timeLimitMinutes: 22, destinations: ["caravan.diamondcity"], arrivalRadius: 600,
  },
  {
    id: "water_concord", name: "Water for Concord", category: "Supply", boards: ["sanctuary"], kind: "delivery",
    description: "Carry six bottles of purified water to the Concord dispatch post. Bring your own; they pay for the haul and the water.",
    pay: pay(95), minutes: 6, cooldownMinutes: 30, timeLimitMinutes: 15, destinations: ["caravan.concord"], arrivalRadius: 500,
    goods: [goods(FORMS.PURIFIED_WATER, 6, "Purified Water")], career: "cooking", careerXp: 20,
  },

  // ---------------- Security ----------------
  {
    id: "dc_patrol", name: "Diamond City Market Patrol", category: "Security", boards: ["diamondcity"], kind: "route",
    description: "Walk the market beat: the gate, the noodle stand, the upper stands, back to the gate.",
    pay: pay(55), minutes: 5, cooldownMinutes: 20, timeLimitMinutes: 10, sides: ["lawman"],
    destinations: ["job.patrol.dc_gate", "job.patrol.dc_noodles", "job.patrol.dc_upper", "job.patrol.dc_gate"], arrivalRadius: 250,
  },
  {
    id: "sanctuary_perimeter", name: "Sanctuary Perimeter Walk", category: "Security", boards: ["sanctuary"], kind: "route",
    description: "Check the scrap heaps, the tree line and the bridge for anything with teeth.",
    pay: pay(45), minutes: 5, cooldownMinutes: 20, timeLimitMinutes: 10,
    destinations: ["career.node.scrap_sanctuary", "career.node.tree_sanctuary", "caravan.sanctuary"], arrivalRadius: 400,
  },
  {
    id: "gate_watch", name: "Diamond City Gate Watch", category: "Shift", boards: ["diamondcity"], kind: "hold",
    description: "Four minutes at the main gate. Look stern.",
    pay: pay(45), minutes: 4, cooldownMinutes: 20, timeLimitMinutes: 10, sides: ["lawman", "civilian"],
    destinations: ["spawn.diamondcity"], arrivalRadius: 500, holdSeconds: 240,
  },
  {
    id: "defend_redrocket", name: "Defend Red Rocket", category: "Security", boards: ["sanctuary", "bunkerhill"], kind: "hold",
    description: "Raiders have been probing the Red Rocket station. Hold it for five minutes.",
    pay: pay(80), minutes: 8, cooldownMinutes: 30, timeLimitMinutes: 20,
    destinations: ["caravan.redrocket"], arrivalRadius: 900, holdSeconds: 300, career: "mercenary", careerXp: 30,
  },

  // ---------------- Bounty ----------------
  {
    id: "bounty_raiders_concord", name: "Bounty: Concord Raiders", category: "Bounty", boards: ["sanctuary", "diamondcity"], kind: "hunt",
    description: "Five raiders around Concord. Proof is the bodies.",
    pay: pay(140), minutes: 12, cooldownMinutes: 35, timeLimitMinutes: 30, quarry: ["raider"], count: 5,
    areaKey: "caravan.concord", areaRadius: 7000, career: "mercenary", careerXp: 60,
  },
  {
    id: "bounty_ferals_lexington", name: "Bounty: Lexington Ferals", category: "Bounty", boards: ["diamondcity", "bunkerhill"], kind: "hunt",
    description: "Clear six feral ghouls out of Lexington. Aim for the head; they don't mind the rest.",
    pay: pay(135), minutes: 12, cooldownMinutes: 35, timeLimitMinutes: 30, quarry: ["feral"], count: 6,
    areaKey: "career.node.tree_lexington", areaRadius: 8000, career: "mercenary", careerXp: 60,
  },
  {
    id: "bounty_gunners_quincy", name: "Bounty: Quincy Gunners", category: "Bounty", boards: ["bunkerhill"], kind: "hunt",
    description: "Four Gunners at the Quincy quarry. They shoot back, and well.",
    pay: pay(200), minutes: 18, cooldownMinutes: 50, timeLimitMinutes: 40, quarry: ["gunner"], count: 4,
    areaKey: "career.node.ore_quincy", areaRadius: 9000, career: "mercenary", careerXp: 90,
  },
  {
    id: "bounty_mutants", name: "Bounty: Super Mutant Patrol", category: "Bounty", boards: ["diamondcity", "goodneighbor"], kind: "hunt",
    description: "Three super mutants, anywhere in the Commonwealth. Bring a bigger gun.",
    pay: pay(240), minutes: 18, cooldownMinutes: 50, timeLimitMinutes: 45, quarry: ["supermutant"], count: 3, career: "mercenary", careerXp: 90,
  },
  {
    id: "pest_control", name: "Pest Control", category: "Bounty", boards: ["sanctuary", "diamondcity", "bunkerhill"], kind: "hunt",
    description: "Eight radroaches, bloatflies or mole rats. Settlers will thank you; the pay is modest.",
    pay: pay(70), minutes: 8, cooldownMinutes: 25, timeLimitMinutes: 25, quarry: ["radroach", "bloatfly", "molerat"], count: 8,
    career: "hunting", careerXp: 40,
  },
  {
    id: "dog_pack", name: "Wild Dog Pack", category: "Bounty", boards: ["sanctuary", "bunkerhill"], kind: "hunt",
    description: "A pack of wild dogs is worrying the brahmin. Put down four.",
    pay: pay(90), minutes: 9, cooldownMinutes: 30, timeLimitMinutes: 25, quarry: ["dog"], count: 4, career: "hunting", careerXp: 45,
  },

  // ---------------- Scavenging and supply (goods go onto a trader's shelf) ----------------
  {
    id: "scavenge_steel", name: "Scrap Drive: Steel", category: "Scavenging", boards: ["diamondcity", "sanctuary"], kind: "collect",
    description: "Twenty steel for the market's builders. Scrap it from anything that isn't nailed down.",
    pay: pay(65), minutes: 6, cooldownMinutes: 30, timeLimitMinutes: 0,
    goods: [goods(FORMS.STEEL, 20, "Steel", { vendorId: "dc_general", itemKey: "steel" })], career: "salvaging", careerXp: 30,
  },
  {
    id: "scavenge_circuitry", name: "Salvage: Circuitry", category: "Scavenging", boards: ["bunkerhill", "diamondcity"], kind: "collect",
    description: "Five circuit boards for the market's repair benches. Robots and terminals are full of them.",
    pay: pay(110), minutes: 10, cooldownMinutes: 40, timeLimitMinutes: 0,
    goods: [goods(FORMS.CIRCUITRY, 5, "Circuitry", { vendorId: "dc_general", itemKey: "circuitry" })], career: "salvaging", careerXp: 40,
  },
  {
    id: "salvage_haul", name: "Salvage Haul: Fasteners", category: "Scavenging", boards: ["bunkerhill", "sanctuary"], kind: "collect",
    description: "Ten steel and five screws for the traders' stalls.",
    pay: pay(85), minutes: 8, cooldownMinutes: 35, timeLimitMinutes: 0,
    goods: [
      goods(FORMS.STEEL, 10, "Steel", { vendorId: "bh_trader", itemKey: "steel" }),
      goods(FORMS.SCREW, 5, "Screws", { vendorId: "dc_general", itemKey: "screw" }),
    ],
    career: "salvaging", careerXp: 35,
  },
  {
    id: "water_dc", name: "Clean Water for the Market", category: "Supply", boards: ["diamondcity"], kind: "collect",
    description: "Six bottles of purified water for the general store.",
    pay: pay(70), minutes: 5, cooldownMinutes: 30, timeLimitMinutes: 0,
    goods: [goods(FORMS.PURIFIED_WATER, 6, "Purified Water", { vendorId: "dc_general", itemKey: "purified_water" })], career: "cooking", careerXp: 20,
  },
  {
    id: "clinic_restock", name: "Clinic Restock", category: "Supply", boards: ["diamondcity", "goodneighbor"], kind: "collect",
    description: "Three bottles of antiseptic for the surgery.",
    pay: pay(55), minutes: 5, cooldownMinutes: 30, timeLimitMinutes: 0,
    goods: [goods(FORMS.ANTISEPTIC, 3, "Antiseptic", { vendorId: "dc_clinic", itemKey: "antiseptic" })], career: "chemistry", careerXp: 20,
  },
  {
    id: "meat_order", name: "Butcher's Order", category: "Supply", boards: ["sanctuary", "goodneighbor"], kind: "collect",
    description: "Four cuts of radstag meat for the cookfires.",
    pay: pay(90), minutes: 10, cooldownMinutes: 35, timeLimitMinutes: 0,
    goods: [goods(FORMS.RADSTAG_MEAT, 4, "Radstag Meat")], career: "hunting", careerXp: 35,
  },

  // ---------------- Shifts ----------------
  {
    id: "radio_shift", name: "Diamond City Radio: Night Shift", category: "Shift", boards: ["diamondcity"], kind: "hold",
    description: "Five minutes in the booth keeping the music going. Talk to your listeners on voice if you like.",
    pay: pay(55), minutes: 5, cooldownMinutes: 25, timeLimitMinutes: 12, destinations: ["job.post.dc_radio"], arrivalRadius: 300, holdSeconds: 300,
  },
  {
    id: "clinic_shift", name: "Medic on Call", category: "Shift", boards: ["diamondcity", "sanctuary"], kind: "hold",
    description: "Five minutes on call at the clinic. Revive anyone they carry in; the shift pays either way.",
    pay: pay(50), minutes: 5, cooldownMinutes: 25, timeLimitMinutes: 12, destinations: ["clinic.diamondcity"], arrivalRadius: 500, holdSeconds: 300,
    career: "chemistry", careerXp: 15,
  },

  // ---------------- Underworld (outlaws only) ----------------
  {
    id: "smuggle_jet", name: "Smuggling Run: Jet to Goodneighbor", category: "Underworld", boards: ["goodneighbor", "bunkerhill"], kind: "delivery",
    description: "Three inhalers of Jet to the Third Rail, no questions. Lawmen will want a word if they catch you.",
    pay: pay(140), minutes: 8, cooldownMinutes: 45, timeLimitMinutes: 15, sides: ["outlaw"],
    destinations: ["vendor.gn_bar"], arrivalRadius: 400, goods: [goods(FORMS.JET, 3, "Jet")],
  },
  {
    id: "collect_debt", name: "Collect a Debt in Concord", category: "Underworld", boards: ["goodneighbor"], kind: "route",
    description: "Visit the Concord fence, then the speakeasy, then report back. Look like you mean it.",
    pay: pay(120), minutes: 12, cooldownMinutes: 40, timeLimitMinutes: 25, sides: ["outlaw"],
    destinations: ["fence.concord", "heist.concord_speakeasy", "vendor.gn_bar"], arrivalRadius: 400,
  },
];

export const JOB_BY_ID: ReadonlyMap<string, JobDefinition> = new Map(JOBS.map((j) => [j.id, j]));
export const BOARD_BY_ID: ReadonlyMap<string, JobBoardDefinition> = new Map(JOB_BOARDS.map((b) => [b.id, b]));
