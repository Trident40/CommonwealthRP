/**
 * Vendors: traders at the major hubs, with real stock per item (kept in MySQL), prices that move
 * with how much is on the shelf, a purse that limits what they can pay for your goods, and a
 * small baseline restock.
 *
 * Built for a player-supplied economy later: every unit that reaches a shelf goes through
 * server/vendors.ts supplyVendor(vendor, item, count, source), and vendorDemand() lists what each
 * shelf is short of. A delivery job only has to pay the player and call supplyVendor(...,
 * "supply_job"); setting VENDOR_ECONOMY.baselineRestock lower leaves more of the work to players.
 *
 * Form IDs come from FORMS (shared/config.ts), with its verification notes. NPC bases: see
 * NPC_BASES below. Every vendor location is estimated:
 * calibrate with /setloc vendor.<id> where you want them to stand.
 */

import { ECONOMY, FORMS } from "./config.js";

export type VendorCategory = "weapons" | "ammo" | "meds" | "apparel" | "food" | "general";

export const VENDOR_CATEGORY_NAMES: Readonly<Record<VendorCategory, string>> = {
  weapons: "Weapons",
  ammo: "Ammo",
  meds: "Aid",
  apparel: "Apparel",
  food: "Food & Drink",
  general: "Junk & Parts",
};

export interface VendorItem {
  key: string;
  form: number;
  name: string;
  category: VendorCategory;
  /** What it costs at a shelf at its baseline, before the vendor's markup. */
  price: number;
}

const item = (key: string, form: number, name: string, category: VendorCategory, price: number): VendorItem => ({
  key,
  form,
  name,
  category,
  price: Math.max(1, Math.round(price * ECONOMY.vendorPrices)),
});

/** Every item any vendor trades in. Prices are the economy's anchor: see VENDOR_ECONOMY and the README. */
export const VENDOR_ITEMS: readonly VendorItem[] = [
  // Weapons
  item("pipe_gun", FORMS.PIPE_GUN, "Pipe Gun", "weapons", 95),
  item("pipe_bolt", FORMS.PIPE_BOLT_ACTION, "Pipe Bolt-Action", "weapons", 150),
  item("pistol_10mm", FORMS.PISTOL_10MM, "10mm Pistol", "weapons", 240),
  item("hunting_rifle", FORMS.HUNTING_RIFLE, "Hunting Rifle", "weapons", 420),
  item("combat_rifle", FORMS.COMBAT_RIFLE, "Combat Rifle", "weapons", 780),
  item("baseball_bat", FORMS.BASEBALL_BAT, "Baseball Bat", "weapons", 35),
  item("lead_pipe", FORMS.LEAD_PIPE, "Lead Pipe", "weapons", 25),
  item("pipe_wrench", FORMS.PIPE_WRENCH, "Pipe Wrench", "weapons", 40),
  item("machete", FORMS.MACHETE, "Machete", "weapons", 60),
  item("combat_knife", FORMS.COMBAT_KNIFE, "Combat Knife", "weapons", 55),
  item("sledgehammer", FORMS.SLEDGEHAMMER, "Sledgehammer", "weapons", 120),
  // Ammo (per round)
  item("ammo_38", FORMS.AMMO_38, ".38 Round", "ammo", 1),
  item("ammo_10mm", FORMS.AMMO_10MM, "10mm Round", "ammo", 2),
  item("ammo_308", FORMS.AMMO_308, ".308 Round", "ammo", 5),
  item("shells", FORMS.SHOTGUN_SHELL, "Shotgun Shell", "ammo", 4),
  item("fusion_core", FORMS.FUSION_CORE, "Fusion Core", "ammo", 320),
  // ---- The full base-game arsenal (form IDs: gameplay.tips and segmentnext item lists agree on each,
  // unless marked [1]). Level gates are in VENDOR_ITEM_LEVELS (shared/levels.ts). ----
  // Ballistic guns
  item("pipe_revolver", 0x0014831b, "Pipe Revolver", "weapons", 110),
  item("pistol_44", 0x000ce97d, ".44 Pistol", "weapons", 650), // [1] one list files this ID under Kellogg's Pistol
  item("flare_gun", 0x001025ac, "Flare Gun", "weapons", 60),
  item("smg", 0x0015b043, "Submachine Gun", "weapons", 520),
  item("assault_rifle", 0x0000463f, "Assault Rifle", "weapons", 950),
  item("double_barrel", 0x00092217, "Double-Barrel Shotgun", "weapons", 300),
  item("combat_shotgun", 0x0014831c, "Combat Shotgun", "weapons", 780),
  item("railway_rifle", 0x000fe268, "Railway Rifle", "weapons", 900),
  item("syringer", 0x0014d09e, "Syringer", "weapons", 450),
  item("gauss_rifle", 0x000d1eb0, "Gauss Rifle", "weapons", 2200),
  // Energy guns
  item("laser_musket", 0x0001dacf, "Laser Musket", "weapons", 260),
  item("laser_gun", 0x0009983b, "Laser Gun", "weapons", 700),
  item("institute_laser", 0x001633cc, "Institute Laser", "weapons", 650),
  item("plasma_gun", 0x00100ae9, "Plasma Gun", "weapons", 1500),
  item("gamma_gun", 0x000ddb7c, "Gamma Gun", "weapons", 900),
  item("cryolator", 0x00171b2b, "Cryolator", "weapons", 1600),
  item("alien_blaster", 0x000ff995, "Alien Blaster Pistol", "weapons", 3500),
  // Heavy guns
  item("junk_jet", 0x000e942b, "Junk Jet", "weapons", 900),
  item("broadsider", 0x000fd11b, "Broadsider", "weapons", 1300),
  item("flamer", 0x000e5881, "Flamer", "weapons", 1200),
  item("minigun", 0x0001f669, "Minigun", "weapons", 1800),
  item("gatling_laser", 0x000e27bc, "Gatling Laser", "weapons", 2600),
  item("missile_launcher", 0x0003f6f8, "Missile Launcher", "weapons", 2400),
  item("fat_man", 0x000bd56f, "Fat Man", "weapons", 4000),
  // Melee and unarmed
  item("switchblade", 0x000fdc81, "Switchblade", "weapons", 30),
  item("board", 0x0005c250, "Board", "weapons", 20),
  item("pool_cue", 0x000fa3e8, "Pool Cue", "weapons", 15),
  item("rolling_pin", 0x00142fab, "Rolling Pin", "weapons", 15),
  item("tire_iron", 0x00185d25, "Tire Iron", "weapons", 30),
  item("walking_cane", 0x000fdc7d, "Walking Cane", "weapons", 25),
  item("security_baton", FORMS.BATON, "Security Baton", "weapons", 45),
  item("knuckles", 0x0005524b, "Knuckles", "weapons", 40),
  item("boxing_glove", 0x0016498f, "Boxing Glove", "weapons", 35),
  item("revolutionary_sword", 0x00143ab5, "Revolutionary Sword", "weapons", 220),
  item("officer_sword", 0x00147be4, "Chinese Officer Sword", "weapons", 260),
  item("ripper", 0x000fa2f6, "Ripper", "weapons", 600),
  item("shishkebab", 0x000fa2fb, "Shishkebab", "weapons", 700),
  item("power_fist", 0x0011b336, "Power Fist", "weapons", 650),
  item("deathclaw_gauntlet", 0x000d8576, "Deathclaw Gauntlet", "weapons", 900),
  item("super_sledge", 0x000ff964, "Super Sledge", "weapons", 1300),
  item("grognak_axe", 0x00183fcd, "Grognak's Axe", "weapons", 1500),
  // Grenades and mines
  item("molotov", 0x0010c3c6, "Molotov Cocktail", "weapons", 35),
  item("frag_grenade", 0x000eebed, "Fragmentation Grenade", "weapons", 50),
  item("baseball_grenade", 0x00107bd6, "Baseball Grenade", "weapons", 45),
  item("cryo_grenade", 0x000ff21d, "Cryogenic Grenade", "weapons", 90),
  item("pulse_grenade", 0x000ff21f, "Pulse Grenade", "weapons", 80),
  item("plasma_grenade", 0x0010a33d, "Plasma Grenade", "weapons", 140),
  item("nuka_grenade", 0x000e5750, "Nuka Grenade", "weapons", 250),
  item("em_pulse_grenade", 0x0018325e, "Institute EM Pulse Grenade", "weapons", 110),
  item("hallucigen_grenade", 0x000e98e5, "HalluciGen Gas Grenade", "weapons", 120),
  item("frag_mine", 0x000e56c2, "Fragmentation Mine", "weapons", 60),
  item("bottlecap_mine", 0x0010771f, "Bottlecap Mine", "weapons", 75),
  item("cryo_mine", 0x0010c669, "Cryo Mine", "weapons", 110),
  item("pulse_mine", 0x0010a344, "Pulse Mine", "weapons", 100),
  item("plasma_mine", 0x0010a342, "Plasma Mine", "weapons", 160),
  item("nuke_mine", 0x0010a340, "Nuke Mine", "weapons", 300),
  // Ammo for all of the above (per round)
  item("ammo_44", 0x0009221c, ".44 Round", "ammo", 4),
  item("ammo_45", 0x0001f66a, ".45 Round", "ammo", 2),
  item("ammo_556", 0x0001f278, "5.56mm Round", "ammo", 3),
  item("ammo_5mm", 0x0001f66c, "5mm Round", "ammo", 1),
  item("ammo_50", 0x0001f279, ".50 Caliber Round", "ammo", 6),
  item("railway_spike", 0x000fe269, "Railway Spike", "ammo", 2),
  item("ammo_2mm", 0x0018abdf, "2mm Electromagnetic Cartridge", "ammo", 12),
  item("fusion_cell", 0x000c1897, "Fusion Cell", "ammo", 3),
  item("plasma_cartridge", 0x0001dbb7, "Plasma Cartridge", "ammo", 5),
  item("gamma_round", 0x000df279, "Gamma Round", "ammo", 5),
  item("cryo_cell", 0x0018abe2, "Cryo Cell", "ammo", 6),
  item("alien_round", 0x001025aa, "Alien Blaster Round", "ammo", 15),
  item("flamer_fuel", 0x000cac78, "Flamer Fuel", "ammo", 1),
  item("flare", 0x001025ae, "Flare", "ammo", 8), // [1]
  item("cannonball", 0x000fd11c, "Cannonball", "ammo", 10),
  item("missile", 0x000caba3, "Missile", "ammo", 60),
  item("mini_nuke", 0x000e6b2e, "Mini Nuke", "ammo", 450),
  // Aid
  item("stimpak", FORMS.STIMPAK, "Stimpak", "meds", 80),
  item("radaway", FORMS.RADAWAY, "RadAway", "meds", 65),
  item("rad_x", FORMS.RAD_X, "Rad-X", "meds", 40),
  item("med_x", FORMS.MED_X, "Med-X", "meds", 50),
  item("addictol", FORMS.ADDICTOL, "Addictol", "meds", 140),
  item("antiseptic", FORMS.ANTISEPTIC, "Antiseptic", "meds", 22),
  // Apparel and armor
  item("leather_chest", FORMS.LEATHER_CHEST, "Leather Chest Piece", "apparel", 90),
  item("leather_arm", FORMS.LEATHER_ARM_LEFT, "Leather Left Arm", "apparel", 45),
  item("leather_leg", FORMS.LEATHER_LEG_LEFT, "Leather Left Leg", "apparel", 45),
  item("metal_chest", FORMS.METAL_CHEST, "Metal Chest Piece", "apparel", 230),
  item("combat_chest", FORMS.COMBAT_ARMOR_CHEST, "Combat Armor Chest Piece", "apparel", 480),
  item("army_helmet", FORMS.ARMY_HELMET, "Army Helmet", "apparel", 70),
  item("baseball_cap", FORMS.BASEBALL_CAP, "Baseball Cap", "apparel", 15),
  item("newsboy_cap", FORMS.NEWSBOY_CAP, "Newsboy Cap", "apparel", 18),
  item("flannel", FORMS.FLANNEL_AND_JEANS, "Flannel Shirt and Jeans", "apparel", 30),
  item("drifter", FORMS.DRIFTER_OUTFIT, "Drifter Outfit", "apparel", 35),
  item("fatigues", FORMS.MILITARY_FATIGUES, "Military Fatigues", "apparel", 60),
  item("road_leathers", FORMS.ROAD_LEATHERS, "Road Leathers", "apparel", 75),
  item("lab_coat", FORMS.LAB_COAT, "Lab Coat", "apparel", 55),
  item("grey_suit", FORMS.GREY_SUIT, "Grey Suit", "apparel", 85),
  item("yellow_fedora", FORMS.YELLOW_FEDORA, "Yellow Fedora", "apparel", 25),
  item("trench_coat", FORMS.YELLOW_TRENCH_COAT, "Yellow Trench Coat", "apparel", 90),
  // Food and drink
  item("purified_water", FORMS.PURIFIED_WATER, "Purified Water", "food", 15),
  item("dirty_water", FORMS.DIRTY_WATER, "Dirty Water", "food", 4),
  item("nuka_cola", FORMS.NUKA_COLA, "Nuka-Cola", "food", 20),
  item("beer", FORMS.BEER, "Beer", "food", 12),
  item("whiskey", FORMS.WHISKEY, "Whiskey", "food", 25),
  item("bourbon", FORMS.BOURBON, "Bourbon", "food", 28),
  item("tato", FORMS.TATO, "Tato", "food", 6),
  item("corn", FORMS.CORN, "Corn", "food", 6),
  item("mutfruit", FORMS.MUTFRUIT, "Mutfruit", "food", 8),
  item("carrot", FORMS.CARROT, "Carrot", "food", 6),
  item("mole_rat_chunks", FORMS.MOLE_RAT_CHUNKS, "Mole Rat Chunks", "food", 14),
  item("vegetable_soup", FORMS.VEGETABLE_SOUP, "Vegetable Soup", "food", 24),
  item("grilled_radstag", FORMS.GRILLED_RADSTAG, "Grilled Radstag", "food", 32),
  item("ribeye", FORMS.RIBEYE_STEAK, "Ribeye Steak", "food", 36),
  item("radstag_stew", FORMS.RADSTAG_STEW, "Radstag Stew", "food", 42),
  // Junk and parts
  item("bobby_pin", FORMS.BOBBY_PIN, "Bobby Pin", "general", 10),
  item("adhesive", FORMS.ADHESIVE, "Adhesive", "general", 18),
  item("screw", FORMS.SCREW, "Screws", "general", 14),
  item("gear", FORMS.GEAR, "Gears", "general", 12),
  item("spring", FORMS.SPRING, "Springs", "general", 10),
  item("steel", FORMS.STEEL, "Steel", "general", 4),
  item("wood", FORMS.WOOD, "Wood", "general", 2),
  item("cloth", FORMS.CLOTH, "Cloth", "general", 5),
  item("leather", FORMS.LEATHER, "Leather", "general", 8),
  item("plastic", FORMS.PLASTIC, "Plastic", "general", 5),
  item("oil", FORMS.OIL, "Oil", "general", 12),
  item("copper", FORMS.COPPER, "Copper", "general", 8),
  item("aluminum", FORMS.ALUMINUM, "Aluminum", "general", 9),
  item("circuitry", FORMS.CIRCUITRY, "Circuitry", "general", 30),
  item("glass", FORMS.GLASS, "Glass", "general", 6),
  item("rubber", FORMS.RUBBER, "Rubber", "general", 6),
  item("fertilizer", FORMS.FERTILIZER, "Fertilizer", "general", 14),
];

export const VENDOR_ITEM_BY_KEY: ReadonlyMap<string, VendorItem> = new Map(VENDOR_ITEMS.map((i) => [i.key, i]));

/** What a vendor keeps on the shelf: the baseline restock fills to `baseline`; player sales fill to `max`. */
export interface VendorShelf {
  key: string;
  baseline: number;
  max: number;
}

export interface VendorDefinition {
  id: string;
  name: string;
  /** Shown under the name: the shop's trade. */
  trade: string;
  hub: string;
  /** NPC records or leveled lists, tried in order until one spawns (see NPC_BASES). */
  npcBase: readonly (number | string)[];
  /** Key into LOCATIONS (vendor.<id>). */
  locationKey: string;
  /** Multiplies every price (premium hubs charge more). */
  markup: number;
  /** Caps the vendor can pay players for goods, refilled by the baseline restock. */
  purse: number;
  /** The categories this vendor will buy from players (it only buys what it stocks). */
  shelves: VendorShelf[];
}

/**
 * NPC bases by form ID (no editor-ID lookup needed on the server):
 * WorkshopNPC "Settler" 0x020593 [2: Steam discussion and Steam NPC-codes guide agree];
 * male / female settler 0x14CEA8 / 0x14CEA9 [2]; Brotherhood Initiate 0x0769FE [1].
 */
export const NPC_BASES = {
  settler: ["WorkshopNPCMale", 0x020593, 0x14cea8, 0x14cea9],
  brotherhood: [0x0769fe, "WorkshopNPCMale", 0x020593],
} as const;

const shelf = (key: string, baseline: number, max = baseline * 3): VendorShelf => ({ key, baseline, max });

export const VENDORS: readonly VendorDefinition[] = [
  {
    id: "dc_arms",
    name: "Hollis Rook",
    trade: "Market Arms",
    hub: "Diamond City",
    npcBase: NPC_BASES.settler,
    locationKey: "vendor.dc_arms",
    markup: 1.0,
    purse: 1800,
    shelves: [
      shelf("pipe_gun", 3), shelf("pipe_bolt", 2), shelf("pistol_10mm", 2), shelf("hunting_rifle", 1, 3), shelf("combat_rifle", 1, 2),
      shelf("baseball_bat", 3), shelf("machete", 2), shelf("combat_knife", 2), shelf("sledgehammer", 1, 3),
      shelf("ammo_38", 200, 600), shelf("ammo_10mm", 150, 450), shelf("ammo_308", 40, 160), shelf("shells", 40, 160),
      shelf("pipe_revolver", 2), shelf("pistol_44", 1, 2), shelf("smg", 1, 3), shelf("assault_rifle", 1, 2), shelf("double_barrel", 2), shelf("combat_shotgun", 1, 2),
      shelf("tire_iron", 2), shelf("security_baton", 2), shelf("knuckles", 2), shelf("molotov", 6, 18), shelf("frag_grenade", 6, 18), shelf("baseball_grenade", 4, 12), shelf("frag_mine", 3, 9),
      shelf("ammo_44", 40, 160), shelf("ammo_45", 150, 450), shelf("ammo_556", 100, 400),
    ],
  },
  {
    id: "dc_clinic",
    name: "Nurse Adair",
    trade: "Market Clinic",
    hub: "Diamond City",
    npcBase: NPC_BASES.settler,
    locationKey: "vendor.dc_clinic",
    markup: 1.0,
    purse: 1200,
    shelves: [shelf("stimpak", 8, 24), shelf("radaway", 6, 18), shelf("rad_x", 6, 18), shelf("med_x", 4, 12), shelf("addictol", 2, 6), shelf("antiseptic", 10, 30), shelf("purified_water", 20, 60)],
  },
  {
    id: "dc_general",
    name: "Percy Vane",
    trade: "General Goods",
    hub: "Diamond City",
    npcBase: NPC_BASES.settler,
    locationKey: "vendor.dc_general",
    markup: 1.0,
    purse: 1500,
    shelves: [
      shelf("bobby_pin", 20), shelf("adhesive", 10), shelf("screw", 10), shelf("gear", 10), shelf("spring", 10), shelf("steel", 40), shelf("wood", 40),
      shelf("cloth", 20), shelf("leather", 15), shelf("plastic", 20), shelf("oil", 8), shelf("copper", 15), shelf("aluminum", 15), shelf("circuitry", 5),
      shelf("glass", 15), shelf("rubber", 15), shelf("fertilizer", 15), shelf("purified_water", 15), shelf("nuka_cola", 12),
    ],
  },
  {
    id: "gn_outfitter",
    name: "Velvet Marsh",
    trade: "Third Rail Outfitters",
    hub: "Goodneighbor",
    npcBase: NPC_BASES.settler,
    locationKey: "vendor.gn_outfitter",
    markup: 1.05,
    purse: 1200,
    shelves: [
      shelf("flannel", 3), shelf("drifter", 3), shelf("road_leathers", 2), shelf("grey_suit", 2), shelf("yellow_fedora", 2), shelf("trench_coat", 2),
      shelf("newsboy_cap", 3), shelf("baseball_cap", 3), shelf("lab_coat", 2), shelf("leather_chest", 2), shelf("leather_arm", 3), shelf("leather_leg", 3),
    ],
  },
  {
    id: "gn_bar",
    name: "Old Dutch",
    trade: "The Rusty Tap",
    hub: "Goodneighbor",
    npcBase: NPC_BASES.settler,
    locationKey: "vendor.gn_bar",
    markup: 1.05,
    purse: 800,
    shelves: [shelf("beer", 20), shelf("whiskey", 10), shelf("bourbon", 8), shelf("nuka_cola", 12), shelf("dirty_water", 20), shelf("mole_rat_chunks", 8), shelf("vegetable_soup", 6), shelf("ribeye", 4),
      // The back room: what the city traders won't touch.
      shelf("switchblade", 3), shelf("ripper", 1), shelf("shishkebab", 1), shelf("deathclaw_gauntlet", 1), shelf("revolutionary_sword", 1), shelf("officer_sword", 1), shelf("grognak_axe", 1),
      shelf("pistol_44", 1), shelf("smg", 1, 2), shelf("institute_laser", 1, 2), shelf("plasma_gun", 1), shelf("gamma_gun", 1), shelf("cryolator", 1), shelf("alien_blaster", 1),
      shelf("cryo_grenade", 2, 6), shelf("nuka_grenade", 1, 3), shelf("em_pulse_grenade", 2, 6), shelf("hallucigen_grenade", 2, 6), shelf("cryo_mine", 2, 6),
      shelf("ammo_44", 30, 120), shelf("ammo_45", 100, 400), shelf("ammo_50", 30, 120), shelf("fusion_cell", 100, 400), shelf("plasma_cartridge", 60, 240),
      shelf("gamma_round", 30, 120), shelf("cryo_cell", 30, 120), shelf("alien_round", 10, 40), shelf("ammo_2mm", 10, 40)],
  },
  {
    id: "bh_trader",
    name: "Gus Kettering",
    trade: "Caravan Trade Post",
    hub: "Bunker Hill",
    npcBase: NPC_BASES.settler,
    locationKey: "vendor.bh_trader",
    markup: 0.95,
    purse: 2000,
    shelves: [
      shelf("ammo_38", 150, 600), shelf("ammo_10mm", 100, 400), shelf("shells", 30, 120), shelf("stimpak", 4, 16), shelf("radaway", 3, 12),
      shelf("purified_water", 20), shelf("tato", 20), shelf("corn", 20), shelf("mutfruit", 15), shelf("carrot", 15), shelf("grilled_radstag", 6), shelf("radstag_stew", 4),
      shelf("leather", 20), shelf("cloth", 20), shelf("steel", 50), shelf("adhesive", 6),
      shelf("railway_rifle", 1, 2), shelf("railway_spike", 60, 240), shelf("junk_jet", 1), shelf("flamer", 1, 2), shelf("flamer_fuel", 200, 800),
      shelf("flare_gun", 2), shelf("flare", 10, 30), shelf("syringer", 1, 2), shelf("broadsider", 1), shelf("cannonball", 10, 40), shelf("double_barrel", 1, 3),
      shelf("board", 2), shelf("pool_cue", 2), shelf("rolling_pin", 2), shelf("walking_cane", 2), shelf("boxing_glove", 2), shelf("bottlecap_mine", 2, 6),
    ],
  },
  {
    id: "sanctuary_supply",
    name: "Mabel Ostrander",
    trade: "Settler Supply",
    hub: "Sanctuary",
    npcBase: NPC_BASES.settler,
    locationKey: "vendor.sanctuary_supply",
    markup: 0.9,
    purse: 900,
    shelves: [
      shelf("purified_water", 15), shelf("dirty_water", 15), shelf("tato", 20), shelf("corn", 20), shelf("mutfruit", 15), shelf("carrot", 15), shelf("vegetable_soup", 6),
      shelf("stimpak", 2, 8), shelf("antiseptic", 6), shelf("wood", 60), shelf("steel", 40), shelf("cloth", 15), shelf("fertilizer", 20),
      shelf("lead_pipe", 2), shelf("pipe_wrench", 2), shelf("baseball_bat", 2), shelf("pipe_gun", 1, 3), shelf("ammo_38", 60, 240),
      shelf("laser_musket", 2, 4), shelf("fusion_cell", 100, 400), shelf("molotov", 4, 12),
      shelf("flannel", 2), shelf("baseball_cap", 2),
    ],
  },
  {
    id: "prydwen_qm",
    name: "Quartermaster Hale",
    trade: "Brotherhood Requisitions",
    hub: "Boston Airport (Prydwen)",
    npcBase: NPC_BASES.brotherhood,
    locationKey: "vendor.prydwen_qm",
    markup: 1.25,
    purse: 2500,
    shelves: [
      shelf("combat_rifle", 2, 4), shelf("hunting_rifle", 2, 4), shelf("pistol_10mm", 2, 6), shelf("ammo_308", 60, 240), shelf("ammo_10mm", 120, 480),
      shelf("shells", 40, 160), shelf("fusion_core", 2, 6), shelf("combat_chest", 1, 3), shelf("metal_chest", 2, 4), shelf("army_helmet", 2, 6),
      shelf("fatigues", 2, 6), shelf("stimpak", 6, 18), shelf("radaway", 6, 18), shelf("circuitry", 6, 18),
      shelf("laser_gun", 2, 4), shelf("gatling_laser", 1), shelf("minigun", 1, 2), shelf("missile_launcher", 1), shelf("fat_man", 1), shelf("gauss_rifle", 1),
      shelf("assault_rifle", 1, 3), shelf("power_fist", 1, 2), shelf("super_sledge", 1), shelf("pulse_grenade", 4, 12), shelf("plasma_grenade", 3, 9),
      shelf("pulse_mine", 2, 6), shelf("plasma_mine", 2, 6), shelf("nuke_mine", 1, 2),
      shelf("fusion_cell", 200, 800), shelf("ammo_556", 120, 480), shelf("ammo_5mm", 400, 1600), shelf("ammo_2mm", 20, 80), shelf("missile", 4, 16), shelf("mini_nuke", 1, 3),
    ],
  },
];

export const VENDOR_BY_ID: ReadonlyMap<string, VendorDefinition> = new Map(VENDORS.map((v) => [v.id, v]));

/**
 * The economy's vendor dials. Tuned so caps flow out of the world faster than vendors pay them
 * in: a vendor pays a fraction of the price (`buyRate`) and only out of its purse, while caps
 * spent at a shelf leave the game. See the README's economy table for target earnings.
 */
export const VENDOR_ECONOMY = {
  /** Minutes between restock ticks. */
  restockMinutes: 20,
  /** Each tick a shelf below its baseline gains this share of its baseline (at least 1). 0 turns the baseline restock off. */
  baselineRestock: 0.25,
  /** Each tick a shelf above its baseline sheds this share of the surplus (goods move on to other towns). */
  surplusDecay: 0.1,
  /** Each tick a purse refills this share of its size. Caps spent at shelves never go into the purse. */
  purseRefill: 0.25,
  /** Share of the price a vendor pays for your goods. */
  buyRate: 0.3,
  /** A shelf at 0 charges this much more; at baseline, list price; full (max) shelves this much less. */
  scarcityPremium: 0.5,
  surplusDiscount: 0.15,
  /** Most of one item a single deal moves. */
  maxPerDeal: 50,
  interactRange: 300,
} as const;
