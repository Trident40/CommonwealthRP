/**
 * Vendors at the major hubs (see shared/vendors.ts for the traders, stock and economy dials).
 *
 *  - Restrained, unkillable NPCs; Activate one to open the TRADE tab.
 *  - Every shelf is a real quantity kept with the world (MySQL table cfrp_vendor_stock). Buying
 *    takes from it, selling adds to it; prices rise as a shelf empties and ease when it is full.
 *  - A vendor pays for goods out of a purse that refills each restock tick; caps spent at its
 *    shelves leave the game. That keeps vendors a caps sink rather than a faucet.
 *  - supplyVendor() is the single way stock arrives (baseline restock, player sales, staff, and
 *    later player supply jobs). vendorDemand() lists what shelves are short of.
 */

import { CHAT_COLORS, FORMS, HUD_CUSTOM, WORLD_COLORS } from "../shared/config.js";
import type { VendorOfferDTO, VendorStateDTO } from "../shared/types.js";
import {
  VENDORS,
  VENDOR_BY_ID,
  VENDOR_CATEGORY_NAMES,
  VENDOR_ECONOMY,
  VENDOR_ITEM_BY_KEY,
  type VendorDefinition,
  type VendorShelf,
} from "../shared/vendors.js";
import { busyReason, spawnMissingFences } from "./activities.js";
import { audit, resolveLocation, setVendorStock, vendorStockOf } from "./database.js";
import {
  addDisconnectHook,
  asId,
  asInt,
  asObject,
  chatTo,
  getCaps,
  getSession,
  giveCaps,
  handleClient,
  notify,
  pushProfile,
  send,
  spawnNpc,
  tryNpcShapes,
  takeCaps,
  type Session,
  whenWorldReady,
  onFirstPlayer,
  gameDataReadable,
  npcSelfTest,
  markSpawnWorking,
} from "./players.js";
import { VENDOR_ITEM_LEVELS } from "../shared/levels.js";
import { levelBlock } from "./levels.js";
import type { CommandRouter } from "./index.js";

export type VendorSupplySource = "baseline" | "player_sale" | "supply_job" | "admin";

const PURSE = "purse";

interface SpawnedVendor {
  def: VendorDefinition;
  npc: Npc | null;
  label: TextLabel | null;
}

const vendors = new Map<string, SpawnedVendor>();
const vendorByNpc = new Map<number, string>();
/** Which vendor each session is trading with. */
const trading = new Map<number, string>();
let restockTimer: Timeout | null = null;
let nextRestockAt = 0;
const respawns = new Set<Timeout>();
const testNpcs = new Set<Timeout>();

// ---------------------------------------------------------------------------------------------
// Stock, purse and prices
// ---------------------------------------------------------------------------------------------

function shelfOf(def: VendorDefinition, key: string): VendorShelf | undefined {
  return def.shelves.find((s) => s.key === key);
}

/** On the shelf now. A shelf never stocked before starts at its baseline. */
export function stockOf(def: VendorDefinition, shelf: VendorShelf): number {
  return vendorStockOf(def.id, shelf.key) ?? shelf.baseline;
}

export function purseOf(def: VendorDefinition): number {
  return vendorStockOf(def.id, PURSE) ?? def.purse;
}

function setPurse(def: VendorDefinition, caps: number): void {
  setVendorStock(def.id, PURSE, Math.max(0, Math.min(def.purse, Math.floor(caps))));
}

/** Scarcity: 0 at an empty shelf, 1 at baseline, 2 at a full one (piecewise). */
function fill(stock: number, shelf: VendorShelf): number {
  if (stock <= shelf.baseline) return shelf.baseline > 0 ? stock / shelf.baseline : 1;
  return 1 + Math.min(1, (stock - shelf.baseline) / Math.max(1, shelf.max - shelf.baseline));
}

function priceMultiplier(stock: number, shelf: VendorShelf): number {
  const f = fill(stock, shelf);
  if (f <= 1) return 1 + VENDOR_ECONOMY.scarcityPremium * (1 - f);
  return 1 - VENDOR_ECONOMY.surplusDiscount * (f - 1);
}

/** What the vendor charges for one. */
export function sellPrice(def: VendorDefinition, shelf: VendorShelf): number {
  const base = VENDOR_ITEM_BY_KEY.get(shelf.key)!.price;
  return Math.max(1, Math.round(base * def.markup * priceMultiplier(stockOf(def, shelf), shelf)));
}

/** What the vendor pays for one of yours (0 when the shelf is full). */
export function buyPrice(def: VendorDefinition, shelf: VendorShelf): number {
  const stock = stockOf(def, shelf);
  if (stock >= shelf.max) return 0;
  const base = VENDOR_ITEM_BY_KEY.get(shelf.key)!.price;
  const paid = base * VENDOR_ECONOMY.buyRate * priceMultiplier(stock, shelf);
  return base * VENDOR_ECONOMY.buyRate >= 1 ? Math.max(1, Math.floor(paid)) : paid >= 0.5 ? 1 : 0;
}

/**
 * Puts goods on a shelf, up to its max. Returns how many it took. The one entry point for stock:
 * the baseline restock, player sales, staff, and future player supply jobs all come through here.
 */
export function supplyVendor(vendorId: string, itemKey: string, count: number, source: VendorSupplySource): number {
  const def = VENDOR_BY_ID.get(vendorId);
  const shelf = def ? shelfOf(def, itemKey) : undefined;
  if (!def || !shelf || count <= 0) return 0;
  const stock = stockOf(def, shelf);
  const room = source === "admin" ? count : Math.max(0, shelf.max - stock);
  const taken = Math.min(room, Math.floor(count));
  if (taken > 0) setVendorStock(def.id, shelf.key, stock + taken);
  if (taken > 0 && source !== "baseline") void Events.emitLocal("cfrp:vendor:supplied", def.id, shelf.key, taken, source);
  return taken;
}

/** Shelves below their baseline: what a player supply job would ask for. */
export function vendorDemand(vendorId?: string): { vendorId: string; itemKey: string; name: string; short: number }[] {
  const out: { vendorId: string; itemKey: string; name: string; short: number }[] = [];
  for (const def of VENDORS) {
    if (vendorId && def.id !== vendorId) continue;
    for (const shelf of def.shelves) {
      const short = shelf.baseline - stockOf(def, shelf);
      if (short > 0) out.push({ vendorId: def.id, itemKey: shelf.key, name: VENDOR_ITEM_BY_KEY.get(shelf.key)!.name, short });
    }
  }
  return out.sort((a, b) => b.short - a.short);
}

/** One restock tick: shelves creep back to baseline, surplus moves on, purses refill. */
export function restockTick(): void {
  for (const def of VENDORS) {
    for (const shelf of def.shelves) {
      const stock = stockOf(def, shelf);
      if (stock < shelf.baseline && VENDOR_ECONOMY.baselineRestock > 0) {
        supplyVendor(def.id, shelf.key, Math.min(shelf.baseline - stock, Math.max(1, Math.round(shelf.baseline * VENDOR_ECONOMY.baselineRestock))), "baseline");
      } else if (stock > shelf.baseline && VENDOR_ECONOMY.surplusDecay > 0) {
        setVendorStock(def.id, shelf.key, stock - Math.max(1, Math.round((stock - shelf.baseline) * VENDOR_ECONOMY.surplusDecay)));
      }
    }
    setPurse(def, purseOf(def) + def.purse * VENDOR_ECONOMY.purseRefill);
  }
  nextRestockAt = Date.now() + VENDOR_ECONOMY.restockMinutes * 60_000;
  for (const [sessionId, vendorId] of trading) {
    const s = sessionById(sessionId);
    const v = vendors.get(vendorId);
    if (s && v) send(s.player, "cfrp:vendor", vendorState(s, v.def));
  }
}

// ---------------------------------------------------------------------------------------------
// State and trading
// ---------------------------------------------------------------------------------------------

function sessionById(id: number): Session | null {
  const player = Player.getById(id);
  return player ? getSession(player) : null;
}

export function vendorState(session: Session, def: VendorDefinition): VendorStateDTO {
  const offers: VendorOfferDTO[] = def.shelves.map((shelf) => {
    const it = VENDOR_ITEM_BY_KEY.get(shelf.key)!;
    return {
      key: shelf.key,
      name: it.name,
      category: VENDOR_CATEGORY_NAMES[it.category],
      price: sellPrice(def, shelf),
      buyPrice: buyPrice(def, shelf),
      stock: stockOf(def, shelf),
      baseline: shelf.baseline,
      max: shelf.max,
      owned: session.player.getItemCount(it.form),
      minLevel: VENDOR_ITEM_LEVELS[shelf.key] ?? 0,
    };
  });
  return {
    vendorId: def.id,
    name: def.name,
    trade: def.trade,
    hub: def.hub,
    purse: purseOf(def),
    caps: getCaps(session),
    maxPerDeal: VENDOR_ECONOMY.maxPerDeal,
    restockMinutes: Math.max(0, Math.ceil((nextRestockAt - Date.now()) / 60_000)),
    offers,
  };
}

function vendorNear(session: Session): SpawnedVendor | null {
  const id = trading.get(session.id);
  const v = id ? vendors.get(id) : undefined;
  if (!v?.npc) return null;
  return v.npc.position.distance(session.player.position) <= VENDOR_ECONOMY.interactRange ? v : null;
}

function openVendor(session: Session, v: SpawnedVendor): void {
  trading.set(session.id, v.def.id);
  send(session.player, "cfrp:vendor", vendorState(session, v.def));
  send(session.player, "cfrp:ui:open", { tab: "vendor" });
}

export function sendVendor(session: Session): void {
  const v = vendorNear(session);
  if (v) send(session.player, "cfrp:vendor", vendorState(session, v.def));
}

/** The price of `count` bought one at a time (each one taken raises the next). */
function quoteBuy(def: VendorDefinition, shelf: VendorShelf, count: number): number {
  const it = VENDOR_ITEM_BY_KEY.get(shelf.key)!;
  const start = stockOf(def, shelf);
  let total = 0;
  for (let i = 0; i < count; i++) total += Math.max(1, Math.round(it.price * def.markup * priceMultiplier(start - i, shelf)));
  return total;
}

function quoteSell(def: VendorDefinition, shelf: VendorShelf, count: number): number {
  const it = VENDOR_ITEM_BY_KEY.get(shelf.key)!;
  const start = stockOf(def, shelf);
  let total = 0;
  for (let i = 0; i < count; i++) total += it.price * VENDOR_ECONOMY.buyRate * priceMultiplier(start + i, shelf);
  return Math.floor(total);
}

function trade(session: Session, side: "buy" | "sell", key: string, count: number): void {
  const { player } = session;
  const v = vendorNear(session);
  if (!v) return notify(player, "Talk to a trader first.", "warning");
  const busy = busyReason(session);
  if (busy) return notify(player, busy, "warning");
  const def = v.def;
  const shelf = shelfOf(def, key);
  const it = VENDOR_ITEM_BY_KEY.get(key);
  if (!shelf || !it) return;
  if (count < 1 || count > VENDOR_ECONOMY.maxPerDeal) return notify(player, `Deals are 1 to ${VENDOR_ECONOMY.maxPerDeal}.`, "warning");
  const stock = stockOf(def, shelf);

  if (side === "buy") {
    const gate = levelBlock(session, VENDOR_ITEM_LEVELS[key] ?? 0, `Buying ${it.name}`);
    if (gate) return notify(player, gate, "warning");
    if (stock < count) return notify(player, stock > 0 ? `${def.name} only has ${stock}x ${it.name}.` : `${def.name} is out of ${it.name}.`, "warning");
    const price = quoteBuy(def, shelf, count);
    if (!takeCaps(session, price)) return notify(player, `That is ${price} caps. You are short.`, "warning");
    if (!player.giveItem(it.form, count)) {
      giveCaps(session, price);
      return notify(player, "The deal fell through; your caps were returned.", "danger");
    }
    setVendorStock(def.id, key, stock - count);
    notify(player, `Bought ${count}x ${it.name} for ${price} caps.`, "success");
    audit("vendor", `${session.characterKey} bought ${count}x ${key} for ${price} at ${def.id}`);
  } else {
    const room = Math.max(0, shelf.max - stock);
    if (room <= 0) return notify(player, `${def.name} has all the ${it.name} they can use.`, "warning");
    if (count > room) return notify(player, `${def.name} will take ${room} more ${it.name} at most.`, "warning");
    if (player.getItemCount(it.form) < count) return notify(player, `You do not have ${count}x ${it.name}.`, "warning");
    const price = quoteSell(def, shelf, count);
    const purse = purseOf(def);
    if (price > purse) return notify(player, `${def.name} only has ${purse} caps to spend until the next restock.`, "warning");
    if (price <= 0) return notify(player, `${def.name} won't pay anything for that.`, "warning");
    if (!player.removeItem(it.form, count)) return notify(player, "The deal fell through.", "warning");
    if (!giveCaps(session, price)) {
      player.giveItem(it.form, count);
      return notify(player, "The deal fell through; your goods were returned.", "danger");
    }
    setPurse(def, purse - price);
    supplyVendor(def.id, key, count, "player_sale");
    notify(player, `Sold ${count}x ${it.name} for ${price} caps.`, "success");
    audit("vendor", `${session.characterKey} sold ${count}x ${key} for ${price} at ${def.id}`);
  }
  send(player, "cfrp:vendor", vendorState(session, def));
  pushProfile(player);
}

handleClient("cfrp:vendor:buy", 250, (session, payload) => {
  const data = asObject(payload);
  const key = asId(data?.["key"]);
  const count = asInt(data?.["count"], 1, 1000);
  if (key && count !== null) trade(session, "buy", key, count);
});

handleClient("cfrp:vendor:sell", 250, (session, payload) => {
  const data = asObject(payload);
  const key = asId(data?.["key"]);
  const count = asInt(data?.["count"], 1, 1000);
  if (key && count !== null) trade(session, "sell", key, count);
});

/** Third eye: the vendor standing behind an NPC, if any. */
export function vendorByNpcId(npcId: number): { name: string; trade: string; npc: Npc; open: (session: Session) => string | null } | null {
  const id = vendorByNpc.get(npcId);
  const v = id ? vendors.get(id) : undefined;
  if (!v?.npc) return null;
  const npc = v.npc;
  return {
    name: v.def.name,
    trade: v.def.trade,
    npc,
    open: (session) => {
      if (npc.position.distance(session.player.position) > VENDOR_ECONOMY.interactRange) return `Get closer to ${v.def.name}.`;
      const busy = busyReason(session);
      if (busy) return busy;
      try {
        npc.lookAt(session.player);
      } catch {
        /* only a nicety */
      }
      openVendor(session, v);
      return null;
    },
  };
}

export function vendorNpcs(): { id: number; name: string; npc: Npc }[] {
  const out: { id: number; name: string; npc: Npc }[] = [];
  for (const v of vendors.values()) if (v.npc) out.push({ id: v.npc.id, name: v.def.name, npc: v.npc });
  return out;
}

Events.on("npcActivate", (player, npc) => {
  const id = vendorByNpc.get(npc.id);
  const v = id ? vendors.get(id) : undefined;
  const session = getSession(player);
  if (!v || !session || !session.characterLoaded) return;
  const busy = busyReason(session);
  if (busy) return notify(player, busy, "warning");
  try {
    v.npc?.lookAt(player);
  } catch {
    /* only a nicety */
  }
  openVendor(session, v);
});

Events.on("npcDeath", (npc) => {
  if (!vendorByNpc.has(npc.id)) return;
  const timer = setTimeout(() => {
    respawns.delete(timer);
    npc.respawn();
  }, 60_000);
  respawns.add(timer);
});

addDisconnectHook((session) => {
  trading.delete(session.id);
});

/** For the client HUD: its switches, and names for the weapons and ammo it may show. */
export function hudConfig(): { enabled: boolean; blockGameBarter: boolean; names: Record<string, string> } {
  const names: Record<string, string> = {};
  for (const it of VENDOR_ITEM_BY_KEY.values()) if (it.category === "weapons" || it.category === "ammo") names[String(it.form)] = it.name;
  return { enabled: HUD_CUSTOM.enabled, blockGameBarter: HUD_CUSTOM.blockGameBarter, names };
}

// ---------------------------------------------------------------------------------------------
// Spawning
// ---------------------------------------------------------------------------------------------

function spawnVendor(def: VendorDefinition): void {
  const location = resolveLocation(def.locationKey);
  if (!location) return console.warn(`[cfrp] vendor ${def.id}: unknown location ${def.locationKey}`);
  const npc = spawnNpc(def.npcBase, location.position, location.heading, location.space, `vendor ${def.id}`);
  let label: TextLabel | null = null;
  if (npc) {
    npc.setName(def.name);
    npc.setRestrained(true);
    npc.setActivationBlocked(true);
    npc.setInvulnerable(true);
    npc.setWeaponDrawn(false);
    npc.setRespawnDelay(null);
    for (const membership of npc.getFactions()) npc.removeFromFaction(membership.faction);
    npc.setFactionRank(FORMS.PLAYER_FACTION, 0);
    vendorByNpc.set(npc.id, def.id);
    try {
      label = TextLabel.create({ text: `${def.name}\n${def.trade} [Activate]`, entity: npc, color: WORLD_COLORS.vendorLabel, range: 900 });
    } catch (error) {
      console.error(`[cfrp] vendor label failed: ${String(error)}`);
    }
  }
  vendors.set(def.id, { def, npc, label });
}

function despawn(v: SpawnedVendor): void {
  v.label?.destroy();
  if (v.npc) {
    vendorByNpc.delete(v.npc.id);
    v.npc.remove();
  }
}

/** Staff: move a vendor to its (re)calibrated location. */
export function respawnVendor(id: string): boolean {
  const v = vendors.get(id);
  if (!v) return false;
  despawn(v);
  vendors.delete(id);
  spawnVendor(v.def);
  return true;
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

function adminVendor(args: string[]): string[] {
  const def = VENDOR_BY_ID.get((args[0] ?? "").toLowerCase());
  const op = (args[1] ?? "info").toLowerCase();
  if (!def) return [`Vendors: ${VENDORS.map((v) => v.id).join(", ")}`];
  switch (op) {
    case "info": {
      const short = vendorDemand(def.id);
      return [
        `${def.name} (${def.trade}, ${def.hub}): purse ${purseOf(def)}/${def.purse} caps, markup ${def.markup}`,
        def.shelves.map((s) => `${s.key} ${stockOf(def, s)}/${s.baseline}`).join(", "),
        short.length ? `Short: ${short.map((d) => `${d.itemKey} -${d.short}`).join(", ")}` : "Every shelf at or above baseline.",
      ];
    }
    case "stock": {
      const shelf = shelfOf(def, (args[2] ?? "").toLowerCase());
      const n = Number(args[3]);
      if (!shelf || !Number.isInteger(n) || n < 0 || n > 100000) return [`Usage: <vendor> stock <item> <count>. Items: ${def.shelves.map((s) => s.key).join(", ")}`];
      setVendorStock(def.id, shelf.key, n);
      audit("admin", `vendor ${def.id} ${shelf.key} set to ${n}`);
      return [`${def.name}: ${shelf.key} now ${n}.`];
    }
    case "purse": {
      const n = Number(args[2]);
      if (!Number.isInteger(n) || n < 0) return ["Usage: <vendor> purse <caps>"];
      setPurse(def, n);
      audit("admin", `vendor ${def.id} purse set to ${purseOf(def)}`);
      return [`${def.name}: purse ${purseOf(def)} caps.`];
    }
    case "reset": {
      for (const s of def.shelves) setVendorStock(def.id, s.key, s.baseline);
      setPurse(def, def.purse);
      audit("admin", `vendor ${def.id} reset to baseline`);
      return [`${def.name}: every shelf at baseline, purse full.`];
    }
    case "respawn":
      return [respawnVendor(def.id) ? `${def.name} respawned at ${def.locationKey}.` : "Not spawned."];
    default:
      return ["Usage: /avendor <vendor> [info | stock <item> <n> | purse <caps> | reset | respawn] | /avendor restock"];
  }
}

export function consoleVendor(args: string[]): void {
  if ((args[0] ?? "").toLowerCase() === "restock") {
    restockTick();
    return console.log("[cfrp] vendors restocked");
  }
  for (const line of adminVendor(args)) console.log(`[cfrp] ${line}`);
}

export function init(router: CommandRouter): void {
  router.register({
    name: "vendors",
    aliases: ["traders", "shops"],
    usage: "/vendors",
    description: "Where the traders are and what they sell.",
    category: "Activities",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      for (const def of VENDORS) {
        const cats = [...new Set(def.shelves.map((s) => VENDOR_CATEGORY_NAMES[VENDOR_ITEM_BY_KEY.get(s.key)!.category]))].join(", ");
        chatTo(player, `${def.hub}: ${def.name}, ${def.trade} (${cats})`, CHAT_COLORS.amber);
      }
    },
  });

  router.register({
    name: "testnpc",
    usage: "/testnpc [base: form ID like 0x20593, or editor ID]",
    description: "Admin: try every Npc.spawn argument shape at your feet and report which work; then respawns missing traders and fences.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const raw = (args[0] ?? "0x20593").trim();
      // 0x20593 or 00020593: hex form ID; 132499: decimal; anything else: an editor ID.
      const base: number | string = /^0x[0-9a-f]{1,8}$/i.test(raw) || /^[0-9a-f]{8}$/i.test(raw) ? parseInt(raw.replace(/^0x/i, ""), 16) : /^\d+$/.test(raw) ? Number(raw) : raw;
      const p = player.position;
      const space = player.getSpace();
      const here = { x: p.x + 80, y: p.y, z: p.z };
      const results = tryNpcShapes(base, here, player.heading, space && "interiorCell" in space && space.interiorCell ? { interiorCell: Number(space.interiorCell) } : { worldSpace: Number(space && "worldSpace" in space ? space.worldSpace : 0x3c) });
      chatTo(player, `Npc.spawn(${typeof base === "number" ? `0x${base.toString(16)}` : base}) at your position:`, CHAT_COLORS.admin, "Admin");
      for (const r of results) {
        chatTo(player, `${r.npc ? "OK  " : "FAIL"} (${r.shape})${r.error ? `: ${r.error.slice(0, 120)}` : ""}`, r.npc ? CHAT_COLORS.amber : CHAT_COLORS.warning, "Admin");
        console.log(`[cfrp] /testnpc ${String(base)} (${r.shape}): ${r.npc ? "ok" : r.error}`);
        if (r.npc) {
          const npc = r.npc;
          const t = setTimeout(() => {
            testNpcs.delete(t);
            npc.remove();
          }, 30_000);
          testNpcs.add(t);
        }
      }
      for (const line of npcSelfTest()) chatTo(player, `self-test: ${line}`, line.startsWith("OK") ? CHAT_COLORS.amber : CHAT_COLORS.warning, "Admin");
      if (!gameDataReadable()) chatTo(player, "The server can't read Fallout 4's data files: set mod.game_data_path in server.json to your Fallout 4 Data folder and restart. The server log has the exact line.", CHAT_COLORS.warning, "Admin");
      if (results.some((r) => r.npc)) {
        markSpawnWorking();
        const v = spawnMissingVendors();
        const f = spawnMissingFences();
        chatTo(player, `Test NPCs vanish in 30 s. Retried missing spawns: ${v} trader(s) and ${f} fence(s) still missing.`, CHAT_COLORS.admin, "Admin");
      }
      audit("admin", `${player.nickname} ran /testnpc ${raw}`);
    },
  });

  router.register({
    name: "avendor",
    usage: "/avendor <vendor> [info | stock <item> <n> | purse <caps> | reset | respawn] | /avendor restock",
    description: "Admin: inspect or change a vendor's stock and purse, force a restock.",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      if ((args[0] ?? "").toLowerCase() === "restock") {
        restockTick();
        audit("admin", `${player.nickname} forced a vendor restock`);
        return chatTo(player, "Every vendor restocked one tick.", CHAT_COLORS.admin, "Admin");
      }
      for (const line of adminVendor(args)) chatTo(player, line, CHAT_COLORS.admin, "Admin");
    },
  });
}

let spawnRetry: Timeout | null = null;

/** Tries again for every trader that failed to spawn. Returns how many are still missing. */
export function spawnMissingVendors(): number {
  let missing = 0;
  for (const def of VENDORS) {
    const v = vendors.get(def.id);
    if (v?.npc) continue;
    v?.label?.destroy();
    spawnVendor(def);
    if (!vendors.get(def.id)?.npc) missing++;
  }
  return missing;
}

export function start(): void {
  // Nothing spawns until the world is ready (first player in, or 20 s after start); then any trader
  // still missing is tried again every minute, 10 times, and once more when the first player arrives.
  whenWorldReady(() => {
    for (const def of VENDORS) if (!vendors.get(def.id)?.npc) spawnVendor(def);
    onFirstPlayer(() => spawnMissingVendors());
    let tries = 0;
    if (spawnRetry) clearInterval(spawnRetry);
    spawnRetry = setInterval(() => {
      if (spawnMissingVendors() === 0 || ++tries >= 10) {
        if (spawnRetry) clearInterval(spawnRetry);
        spawnRetry = null;
      }
    }, 60_000);
  });
  nextRestockAt = Date.now() + VENDOR_ECONOMY.restockMinutes * 60_000;
  restockTimer = setInterval(restockTick, VENDOR_ECONOMY.restockMinutes * 60_000);
}

export function stop(): void {
  if (restockTimer) clearInterval(restockTimer);
  restockTimer = null;
  if (spawnRetry) clearInterval(spawnRetry);
  spawnRetry = null;
  for (const t of testNpcs) clearTimeout(t);
  testNpcs.clear();
  for (const timer of respawns) clearTimeout(timer);
  respawns.clear();
  for (const v of vendors.values()) despawn(v);
  vendors.clear();
  vendorByNpc.clear();
  trading.clear();
}


