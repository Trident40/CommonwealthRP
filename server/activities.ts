/**
 * Activities: the Frontier economy.
 *
 *  - Heists: safes and terminals that take minutes of uninterrupted work. Starting one trips a
 *    silent alarm: every lawman on duty gets a dispatch call and a private map marker, the cracker
 *    gets a bounty, and nobody tells the cracker.
 *  - Chems: cook at a chem lab from real ingredients in your inventory. Cancel to get them back;
 *    get shot or walk off and they are ruined.
 *  - Black market fences: restrained, unkillable NPCs who buy contraband and valuables and sell
 *    cooking supplies at prices that drift every day.
 *  - Caravans: take a supply contract at a dispatch post, put down a deposit, and deliver before
 *    the clock runs out. Going down on the road loses the cargo.
 *
 * Press G (client "cfrp:context") to use whatever is nearby.
 */
import {
  CARAVAN_ROUTES,
  CHAT_COLORS,
  CHEM_LABS,
  CHEM_RECIPES,
  FENCES,
  FENCE_INTERACT_RANGE,
  FENCE_PRICE_SWING,
  FORMS,
  HEIST_SAFES,
  WORLD_COLORS,
  ECONOMY,
} from "../shared/config.js";
import type {
  CaravanRouteDTO,
  CaravanRouteDefinition,
  CaravanStatusDTO,
  ChemStateDTO,
  FenceDefinition,
  FenceGood,
  FenceStateDTO,
  HeistSafeDefinition,
  WorldLocation,
} from "../shared/types.js";
import { audit, heistReadyAt, markAccountDirty, resolveLocation, saveWorld, setHeistCooldown } from "./database.js";
import { addCrimeBounty, onDutyLawmen } from "./factions.js";
import {
  addDisconnectHook,
  asId,
  asInt,
  asObject,
  chatTo,
  getCaps,
  getSession,
  getSessionById,
  giveCaps,
  handleClient,
  hasPolicePowers,
  isNearLocation,
  notify,
  pushProfile,
  send,
  takeCaps,
  spawnNpc,
  toVector,
  type Session,
  whenWorldReady,
  onFirstPlayer,
} from "./players.js";
import { LEVEL_GATES, WASTELAND_XP, addWastelandXp, levelBlock } from "./levels.js";
import type { CommandRouter } from "./index.js";

// ---------------------------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------------------------

/** World objects this module placed; all destroyed on resourceStop. */
const placedLabels: TextLabel[] = [];
const placedCheckpoints: Checkpoint[] = [];

function randomInt(min: number, max: number): number {
  return Math.floor(min + Math.random() * (max - min + 1));
}

export function busyReason(session: Session): string | null {
  if (session.downed) return "You are bleeding out.";
  if (session.cuffedBy !== null) return "Your hands are cuffed.";
  if (session.record.jailSecondsRemaining > 0) return "You are in jail.";
  return null;
}

function clearProgress(player: Player, id: string): void {
  send(player, "cfrp:progress", { id, label: "", progress: -1 });
}

function placeLabel(location: WorldLocation, text: string, color: number, range: number): void {
  try {
    const label = TextLabel.create({ text, position: toVector(location), height: 40, color, range, space: location.space });
    if (label) placedLabels.push(label);
  } catch (error) {
    console.error(`[cfrp] label "${text}" not placed: ${String(error)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Heists
// ---------------------------------------------------------------------------------------------

interface ActiveHeist {
  safe: HeistSafeDefinition;
  crackerId: number;
  startedAt: number;
  ticker: Timeout;
  alarmBlips: Blip[];
  alarmCleanup: Timeout;
}

const activeHeists = new Map<string, ActiveHeist>();
const ALARM_MARKER_MS = 5 * 60 * 1000;

function heistByCracker(id: number): ActiveHeist | null {
  for (const heist of activeHeists.values()) if (heist.crackerId === id) return heist;
  return null;
}

function nearestSafe(player: Player): { safe: HeistSafeDefinition; location: WorldLocation } | null {
  for (const safe of HEIST_SAFES) {
    const location = resolveLocation(safe.locationKey);
    if (location && isNearLocation(player, location, safe.radius)) return { safe, location };
  }
  return null;
}

function tripSilentAlarm(session: Session, safe: HeistSafeDefinition, location: WorldLocation): Blip[] {
  const blips: Blip[] = [];
  const kindLabel = safe.kind === "terminal" ? "Terminal intrusion" : "Silent alarm";
  for (const officer of onDutyLawmen()) {
    chatTo(officer.player, `${kindLabel} at ${safe.name}. Respond code 3.`, CHAT_COLORS.danger, "Dispatch");
    send(officer.player, "cfrp:heist:alert", { safeName: safe.name, position: location.position, kind: safe.kind });
    try {
      const blip = Blip.create({
        position: toVector(location),
        label: `${kindLabel}: ${safe.name}`.slice(0, 60),
        kind: "quest",
        space: location.space,
        player: officer.player,
      });
      if (blip) blips.push(blip);
    } catch (error) {
      console.error(`[cfrp] alarm blip failed: ${String(error)}`);
    }
  }
  addCrimeBounty(session, safe.bounty, `${safe.kind === "terminal" ? "Breaking into" : "Cracking"} the ${safe.name}`);
  return blips;
}

function endHeist(heist: ActiveHeist, outcome: "success" | "abort", reason = ""): void {
  clearInterval(heist.ticker);
  activeHeists.delete(heist.safe.id);
  const session = getSessionById(heist.crackerId);
  if (!session) return;
  clearProgress(session.player, "heist");
  if (outcome === "abort") {
    notify(session.player, `${heist.safe.name}: ${reason}`, "warning");
    return;
  }
  const { safe } = heist;
  const caps = Math.round(randomInt(safe.capsMin, safe.capsMax) * ECONOMY.heistCaps);
  giveCaps(session, caps);
  const loot: string[] = [`${caps} caps`];
  for (const item of safe.loot) {
    if (Math.random() > item.chance) continue;
    const count = randomInt(item.min, item.max);
    if (count > 0 && session.player.giveItem(item.form, count)) loot.push(`${count}x ${item.name}`);
  }
  session.record.stats.heists += 1;
  markAccountDirty(session.accountId);
  notify(session.player, `${safe.name} is open. You grab ${loot.join(", ")}.`, "success");
  audit("heist", `${session.accountId} (${session.record.characterName}) opened ${safe.id}: ${loot.join(", ")}`);
  addWastelandXp(session, WASTELAND_XP.heist, `Heist: ${safe.name}.`);
  pushProfile(session.player);
}

function startHeist(session: Session, safe: HeistSafeDefinition, location: WorldLocation): void {
  const { player } = session;
  const busy = busyReason(session);
  if (busy) return notify(player, busy, "warning");
  if (hasPolicePowers(session)) return notify(player, "You are on duty. Lawmen guard safes, they do not crack them.", "warning");
  const gate = levelBlock(session, LEVEL_GATES.heist, "Cracking a safe");
  if (gate) return notify(player, gate, "warning");
  if (heistByCracker(session.id)) return notify(player, "You are already working on something.", "warning");
  if (activeHeists.has(safe.id)) return notify(player, "Someone is already working on this one.", "warning");
  const wait = heistReadyAt(safe.id) - Date.now();
  if (wait > 0) return notify(player, `It was cleaned out recently. Try again in ${Math.ceil(wait / 60000)} min.`, "warning");
  const lawmen = onDutyLawmen().length;
  if (lawmen < safe.minLawmenOnDuty) {
    return notify(player, `Too quiet out there: this job needs at least ${safe.minLawmenOnDuty} lawman(men) on duty (${lawmen} now).`, "warning");
  }
  if (safe.toolForm !== null && safe.toolCount > 0) {
    if (player.getItemCount(safe.toolForm) < safe.toolCount) {
      return notify(player, `You need ${safe.toolCount} bobby pins for this.`, "warning");
    }
    player.removeItem(safe.toolForm, safe.toolCount);
  }

  setHeistCooldown(safe.id, Date.now() + safe.cooldownMinutes * 60 * 1000);
  saveWorld();
  const alarmBlips = tripSilentAlarm(session, safe, location);
  const startedAt = Date.now();
  const totalMs = safe.crackSeconds * 1000;
  const crackerId = session.id;
  const ticker = setInterval(() => {
    const heist = activeHeists.get(safe.id);
    const cracker = getSessionById(crackerId);
    if (!heist) return;
    if (!cracker) return endHeist(heist, "abort");
    const busyNow = busyReason(cracker);
    if (busyNow) return endHeist(heist, "abort", busyNow);
    if (!isNearLocation(cracker.player, location, safe.radius)) return endHeist(heist, "abort", "You walked away from the job.");
    const progress = Math.min(1, (Date.now() - startedAt) / totalMs);
    send(cracker.player, "cfrp:progress", {
      id: "heist",
      label: safe.kind === "terminal" ? `Hacking ${safe.name}` : `Cracking ${safe.name}`,
      progress,
    });
    if (progress >= 1) endHeist(heist, "success");
  }, 1000);
  const alarmCleanup = setTimeout(() => {
    for (const blip of alarmBlips) blip.destroy();
  }, ALARM_MARKER_MS);
  activeHeists.set(safe.id, { safe, crackerId, startedAt, ticker, alarmBlips, alarmCleanup });
  notify(player, `${safe.kind === "terminal" ? "Hacking" : "Cracking"} ${safe.name}. Stay within reach for ${safe.crackSeconds} s. (G again or /cancel to stop)`, "info");
  audit("heist", `${session.accountId} (${session.record.characterName}) started ${safe.id}; ${lawmen} lawmen on duty`);
}

// ---------------------------------------------------------------------------------------------
// Chems
// ---------------------------------------------------------------------------------------------

interface ActiveCook {
  recipeId: string;
  labId: string;
  startedAt: number;
  ticker: Timeout;
}

const cooks = new Map<number, ActiveCook>();

function nearestLab(player: Player): { id: string; name: string; location: WorldLocation; radius: number } | null {
  for (const lab of CHEM_LABS) {
    const location = resolveLocation(lab.locationKey);
    if (location && isNearLocation(player, location, lab.radius)) return { id: lab.id, name: lab.name, location, radius: lab.radius };
  }
  return null;
}

export function chemState(session: Session): ChemStateDTO {
  const lab = nearestLab(session.player);
  const cooking = cooks.get(session.id);
  const recipes = CHEM_RECIPES.map((recipe) => {
    const ingredients = recipe.ingredients.map((i) => ({ name: i.name, count: i.count, owned: session.player.getItemCount(i.form) }));
    return {
      id: recipe.id,
      name: recipe.name,
      seconds: recipe.seconds,
      ingredients,
      craftable: lab !== null && ingredients.every((i) => i.owned >= i.count),
    };
  });
  const recipe = cooking ? CHEM_RECIPES.find((r) => r.id === cooking.recipeId) : undefined;
  return {
    labName: lab?.name ?? null,
    recipes,
    cooking:
      cooking && recipe
        ? { recipeId: cooking.recipeId, remainingSeconds: Math.max(0, Math.ceil(recipe.seconds - (Date.now() - cooking.startedAt) / 1000)) }
        : null,
  };
}

function endCook(session: Session, outcome: "done" | "cancel" | "ruined", reason = ""): void {
  const cook = cooks.get(session.id);
  if (!cook) return;
  clearInterval(cook.ticker);
  cooks.delete(session.id);
  clearProgress(session.player, "chem");
  const recipe = CHEM_RECIPES.find((r) => r.id === cook.recipeId);
  if (!recipe) return;
  if (outcome === "done") {
    session.player.giveItem(recipe.output, recipe.outputCount);
    session.record.stats.chemsCooked += recipe.outputCount;
    markAccountDirty(session.accountId);
    notify(session.player, `Your batch of ${recipe.name} is ready (${recipe.outputCount}).`, "success");
    audit("chems", `${session.accountId} cooked ${recipe.outputCount}x ${recipe.id}`);
  } else if (outcome === "cancel") {
    for (const ingredient of recipe.ingredients) session.player.giveItem(ingredient.form, ingredient.count);
    notify(session.player, `You packed up the ${recipe.name} ingredients.`, "info");
  } else {
    notify(session.player, `The ${recipe.name} batch is ruined. ${reason}`, "danger");
  }
  send(session.player, "cfrp:chems", chemState(session));
}

function startCook(session: Session, recipeId: string): void {
  const { player } = session;
  const busy = busyReason(session);
  if (busy) return notify(player, busy, "warning");
  if (cooks.has(session.id)) return notify(player, "You already have a batch going.", "warning");
  const recipe = CHEM_RECIPES.find((r) => r.id === recipeId);
  if (!recipe) return;
  const lab = nearestLab(player);
  if (!lab) return notify(player, "You need a chem lab for that. Labs are marked in the world.", "warning");
  if (recipe.contraband && hasPolicePowers(session)) return notify(player, "Not while you are wearing the badge.", "warning");
  const missing = recipe.ingredients.filter((i) => player.getItemCount(i.form) < i.count);
  if (missing.length > 0) return notify(player, `Missing: ${missing.map((m) => `${m.count}x ${m.name}`).join(", ")}.`, "warning");
  for (const ingredient of recipe.ingredients) player.removeItem(ingredient.form, ingredient.count);

  const startedAt = Date.now();
  const totalMs = recipe.seconds * 1000;
  const id = session.id;
  const ticker = setInterval(() => {
    const cook = getSessionById(id);
    if (!cook) return;
    const busyNow = busyReason(cook);
    if (busyNow) return endCook(cook, "ruined", busyNow);
    if (!isNearLocation(cook.player, lab.location, lab.radius)) return endCook(cook, "ruined", "You left it unattended.");
    const progress = Math.min(1, (Date.now() - startedAt) / totalMs);
    send(cook.player, "cfrp:progress", { id: "chem", label: `Cooking ${recipe.name}`, progress });
    if (progress >= 1) endCook(cook, "done");
  }, 1000);
  cooks.set(session.id, { recipeId, labId: lab.id, startedAt, ticker });
  notify(player, `Cooking ${recipe.name} at ${lab.name}: ${recipe.seconds} s. Stay at the lab.`, "info");
  send(player, "cfrp:chems", chemState(session));
}

// ---------------------------------------------------------------------------------------------
// Fences
// ---------------------------------------------------------------------------------------------

interface SpawnedFence {
  def: FenceDefinition;
  npc: Npc | null;
  label: TextLabel | null;
}

const fences = new Map<string, SpawnedFence>();
const fenceByNpc = new Map<number, string>();
const fenceRespawns = new Set<Timeout>();

/** Deterministic daily swing per good: every player sees the same price on a given day. */
function priceFor(good: FenceGood): number {
  const day = Math.floor(Date.now() / 86_400_000);
  let hash = 2166136261;
  for (const ch of `${day}:${good.key}`) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const swing = ((hash % 10_000) / 10_000) * 2 - 1; // -1 .. 1
  return Math.max(1, Math.round(good.price * (1 + swing * FENCE_PRICE_SWING)));
}

function fenceNear(session: Session): SpawnedFence | null {
  const id = session.activeFenceId;
  const fence = id ? fences.get(id) : undefined;
  if (!fence?.npc) return null;
  return fence.npc.position.distance(session.player.position) <= FENCE_INTERACT_RANGE ? fence : null;
}

export function fenceState(session: Session, fence: SpawnedFence): FenceStateDTO {
  const offer = (good: FenceGood) => ({
    key: good.key,
    name: good.name,
    price: priceFor(good),
    owned: session.player.getItemCount(good.form),
    maxPerDeal: good.maxPerDeal,
  });
  return {
    fenceId: fence.def.id,
    fenceName: fence.def.name,
    buys: fence.def.buys.map(offer),
    sells: fence.def.sells.map(offer),
    caps: getCaps(session),
  };
}

function openFence(session: Session, fence: SpawnedFence): void {
  if (hasPolicePowers(session)) {
    notify(session.player, `${fence.def.name} looks at your badge and suddenly has nothing to sell.`, "warning");
    return;
  }
  session.activeFenceId = fence.def.id;
  send(session.player, "cfrp:fence", fenceState(session, fence));
  send(session.player, "cfrp:ui:open", { tab: "fence" });
}

function spawnFence(def: FenceDefinition): void {
  const location = resolveLocation(def.locationKey);
  if (!location) {
    console.warn(`[cfrp] fence ${def.id}: unknown location ${def.locationKey}`);
    return;
  }
  const npc = spawnNpc(def.npcBase, location.position, location.heading, location.space, `fence ${def.id}`);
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
    fenceByNpc.set(npc.id, def.id);
    try {
      label = TextLabel.create({ text: `${def.name}\nBlack Market [Activate]`, entity: npc, color: WORLD_COLORS.fenceLabel, range: 900 });
    } catch (error) {
      console.error(`[cfrp] fence label failed: ${String(error)}`);
    }
  }
  fences.set(def.id, { def, npc, label });
}

function despawnFence(fence: SpawnedFence): void {
  fence.label?.destroy();
  if (fence.npc) {
    fenceByNpc.delete(fence.npc.id);
    fence.npc.remove();
  }
}

/** Third eye: fences by their NPC. */
export function fenceNpcs(): { id: number; name: string; npc: Npc }[] {
  const out: { id: number; name: string; npc: Npc }[] = [];
  for (const f of fences.values()) if (f.npc) out.push({ id: f.npc.id, name: f.def.name, npc: f.npc });
  return out;
}

export function openFenceByNpc(session: Session, npcId: number): string | null {
  const fenceId = fenceByNpc.get(npcId);
  const fence = fenceId ? fences.get(fenceId) : undefined;
  if (!fence?.npc) return "Nobody to deal with.";
  if (fence.npc.position.distance(session.player.position) > FENCE_INTERACT_RANGE) return `Get closer to ${fence.def.name}.`;
  const busy = busyReason(session);
  if (busy) return busy;
  openFence(session, fence);
  return null;
}

Events.on("npcActivate", (player, npc) => {
  const fenceId = fenceByNpc.get(npc.id);
  const fence = fenceId ? fences.get(fenceId) : undefined;
  const session = getSession(player);
  if (!fence || !session || !session.characterLoaded) return;
  const busy = busyReason(session);
  if (busy) return notify(player, busy, "warning");
  openFence(session, fence);
});

Events.on("npcDeath", (npc) => {
  const fenceId = fenceByNpc.get(npc.id);
  const fence = fenceId ? fences.get(fenceId) : undefined;
  if (!fence) return;
  const timer = setTimeout(() => {
    fenceRespawns.delete(timer);
    npc.respawn();
  }, 60_000);
  fenceRespawns.add(timer);
});

function trade(session: Session, side: "sell" | "buy", key: string, count: number): void {
  const fence = fenceNear(session);
  if (!fence) return notify(session.player, "Find a fence and talk to them first.", "warning");
  const busy = busyReason(session);
  if (busy) return notify(session.player, busy, "warning");
  const goods = side === "sell" ? fence.def.buys : fence.def.sells;
  const good = goods.find((g) => g.key === key);
  if (!good) return;
  if (count < 1 || count > good.maxPerDeal) return notify(session.player, `${fence.def.name} deals in 1 to ${good.maxPerDeal}.`, "warning");
  const price = priceFor(good) * count;
  const { player } = session;

  if (side === "sell") {
    if (player.getItemCount(good.form) < count) return notify(player, `You do not have ${count}x ${good.name}.`, "warning");
    if (!player.removeItem(good.form, count)) return notify(player, "The deal fell through.", "warning");
    if (!giveCaps(session, price)) {
      player.giveItem(good.form, count);
      return notify(player, "The deal fell through; your goods were returned.", "danger");
    }
    notify(player, `Sold ${count}x ${good.name} to ${fence.def.name} for ${price} caps.`, "success");
  } else {
    if (!takeCaps(session, price)) return notify(player, `That is ${price} caps. You are short.`, "warning");
    if (!player.giveItem(good.form, count)) {
      giveCaps(session, price);
      return notify(player, "The deal fell through; your caps were returned.", "danger");
    }
    notify(player, `Bought ${count}x ${good.name} from ${fence.def.name} for ${price} caps.`, "success");
  }
  audit("fence", `${session.accountId} ${side} ${count}x ${good.key} for ${price} at ${fence.def.id}`);
  send(player, "cfrp:fence", fenceState(session, fence));
  pushProfile(player);
}

handleClient("cfrp:fence:sell", 300, (session, payload) => {
  const data = asObject(payload);
  const key = asId(data?.["key"]);
  const count = asInt(data?.["count"], 1, 1000);
  if (key && count !== null) trade(session, "sell", key, count);
});

handleClient("cfrp:fence:buy", 300, (session, payload) => {
  const data = asObject(payload);
  const key = asId(data?.["key"]);
  const count = asInt(data?.["count"], 1, 1000);
  if (key && count !== null) trade(session, "buy", key, count);
});

// ---------------------------------------------------------------------------------------------
// Caravans
// ---------------------------------------------------------------------------------------------

interface ActiveRun {
  route: CaravanRouteDefinition;
  destination: WorldLocation;
  startedAt: number;
  deadline: number;
  zone: number | null;
  blip: Blip | null;
  checkpoint: Checkpoint | null;
  packAnimal: Npc | null;
  expiry: Timeout;
}

const runs = new Map<number, ActiveRun>();
const runByZone = new Map<number, number>();

function routeLocations(route: CaravanRouteDefinition): { start: WorldLocation; destination: WorldLocation } | null {
  const start = resolveLocation(route.startKey);
  const destination = resolveLocation(route.destinationKey);
  return start && destination ? { start, destination } : null;
}

function destinationName(route: CaravanRouteDefinition): string {
  return route.destinationKey.replace(/^caravan\./, "").replace(/(^|_)(\w)/g, (_m, sep: string, c: string) => `${sep ? " " : ""}${c.toUpperCase()}`);
}

export function caravanRoutes(session: Session): CaravanRouteDTO[] {
  const now = Date.now();
  return CARAVAN_ROUTES.map((route) => {
    const places = routeLocations(route);
    return {
      id: route.id,
      name: route.name,
      description: route.description,
      payout: route.payout,
      deposit: route.deposit,
      timeLimitMinutes: route.timeLimitMinutes,
      cooldownSeconds: Math.max(0, Math.ceil(((session.record.caravanCooldowns[route.id] ?? 0) - now) / 1000)),
      inRange: places !== null && isNearLocation(session.player, places.start, route.dispatchRadius),
    };
  });
}

/** A caravan contract is running for this player (jobs.ts won't stack a board job on top). */
export function hasCaravanRun(sessionId: number): boolean {
  return runs.has(sessionId);
}

export function caravanStatus(session: Session): CaravanStatusDTO {
  const run = runs.get(session.id);
  if (!run) return { active: false, routeId: null, routeName: null, remainingSeconds: 0, destinationName: null };
  return {
    active: true,
    routeId: run.route.id,
    routeName: run.route.name,
    remainingSeconds: Math.max(0, Math.ceil((run.deadline - Date.now()) / 1000)),
    destinationName: destinationName(run.route),
  };
}

function cleanupRun(session: Session): ActiveRun | null {
  const run = runs.get(session.id);
  if (!run) return null;
  clearTimeout(run.expiry);
  run.blip?.destroy();
  run.checkpoint?.destroy();
  if (run.zone !== null) {
    Zone.remove(run.zone);
    runByZone.delete(run.zone);
  }
  if (run.packAnimal) run.packAnimal.remove();
  runs.delete(session.id);
  session.player.setMapWaypoint(null);
  return run;
}

function endRun(session: Session, outcome: "delivered" | "failed", reason = ""): void {
  const run = cleanupRun(session);
  if (!run) return;
  const { route } = run;
  session.record.caravanCooldowns[route.id] = Date.now() + route.cooldownMinutes * 60 * 1000;
  if (outcome === "delivered") {
    giveCaps(session, route.payout + route.deposit);
    session.record.stats.caravans += 1;
    notify(session.player, `Delivered! ${route.name} paid ${route.payout} caps and your ${route.deposit} cap deposit is back.`, "success");
    audit("caravan", `${session.accountId} delivered ${route.id} for ${route.payout}`);
    addWastelandXp(session, WASTELAND_XP.caravan, `Caravan delivered: ${route.name}.`);
  } else {
    notify(session.player, `${route.name} failed: ${reason} Your ${route.deposit} cap deposit is forfeit.`, "danger");
    audit("caravan", `${session.accountId} failed ${route.id}: ${reason}`);
  }
  markAccountDirty(session.accountId);
  send(session.player, "cfrp:caravan:status", caravanStatus(session));
  pushProfile(session.player);
}

function startRun(session: Session, routeId: string): void {
  const { player } = session;
  const busy = busyReason(session);
  if (busy) return notify(player, busy, "warning");
  if (runs.has(session.id)) return notify(player, "Finish your current contract first.", "warning");
  const route = CARAVAN_ROUTES.find((r) => r.id === routeId);
  if (!route) return;
  const places = routeLocations(route);
  if (!places) return notify(player, "That route is not mapped yet.", "warning");
  if (!isNearLocation(player, places.start, route.dispatchRadius)) return notify(player, "Take the contract at its dispatch post.", "warning");
  const cooldown = (session.record.caravanCooldowns[route.id] ?? 0) - Date.now();
  if (cooldown > 0) return notify(player, `The dispatcher has nothing for you on this route for ${Math.ceil(cooldown / 60000)} min.`, "warning");
  if (!takeCaps(session, route.deposit)) return notify(player, `The deposit is ${route.deposit} caps.`, "warning");

  const { destination } = places;
  const destinationVector = toVector(destination);
  let zone: number | null = null;
  let blip: Blip | null = null;
  let checkpoint: Checkpoint | null = null;
  let packAnimal: Npc | null = null;
  try {
    zone = Zone.create({ center: destinationVector, radius: route.arrivalRadius, height: 2000, name: `cfrp:caravan:${session.id}`, space: destination.space });
    blip = Blip.create({ position: destinationVector, label: `Deliver: ${route.name}`.slice(0, 60), kind: "quest", space: destination.space, player });
    checkpoint = Checkpoint.create({ position: destinationVector, radius: Math.min(route.arrivalRadius, 400), color: WORLD_COLORS.caravanCheckpoint, space: destination.space, player });
    if (route.packAnimalBase !== null) {
      const at = player.position;
      packAnimal = spawnNpc([route.packAnimalBase], { x: at.x + 120, y: at.y, z: at.z }, player.heading, places.start.space, `caravan ${route.id} pack animal`);
      if (packAnimal) {
        packAnimal.setLeader(player);
        packAnimal.setName("Pack Brahmin");
      }
    }
  } catch (error) {
    console.error(`[cfrp] caravan ${route.id} setup: ${String(error)}`);
  }
  player.setMapWaypoint(destinationVector);

  const id = session.id;
  const deadline = Date.now() + route.timeLimitMinutes * 60 * 1000;
  const expiry = setTimeout(() => {
    const again = getSessionById(id);
    if (again) endRun(again, "failed", "You ran out of time.");
  }, route.timeLimitMinutes * 60 * 1000);
  runs.set(session.id, { route, destination, startedAt: Date.now(), deadline, zone, blip, checkpoint, packAnimal, expiry });
  if (zone !== null) runByZone.set(zone, session.id);
  notify(player, `Contract accepted: ${route.name}. Deliver within ${route.timeLimitMinutes} min. Marker set on your map.`, "success");
  audit("caravan", `${session.accountId} started ${route.id}`);
  send(player, "cfrp:caravan:status", caravanStatus(session));
  pushProfile(player);
}

Events.on("zoneEnter", (player, zone) => {
  const ownerId = runByZone.get(zone);
  if (ownerId === undefined || ownerId !== player.id) return;
  const session = getSession(player);
  if (session && !session.downed) endRun(session, "delivered");
});

// ---------------------------------------------------------------------------------------------
// Cross-module reactions
// ---------------------------------------------------------------------------------------------

Events.onLocal("cfrp:downed", (...args: unknown[]) => {
  const session = typeof args[0] === "number" ? getSessionById(args[0]) : null;
  if (!session) return;
  if (runs.has(session.id)) endRun(session, "failed", "You went down on the road and the cargo was taken.");
  if (cooks.has(session.id)) endCook(session, "ruined", "You went down mid-cook.");
  const heist = heistByCracker(session.id);
  if (heist) endHeist(heist, "abort", "You went down mid-job.");
});

// ---------------------------------------------------------------------------------------------
// Context key (G) and client events
// ---------------------------------------------------------------------------------------------

/** Other modules (careers.ts) claim the G key here: a handler returns true when it used the press. */
const contextHandlers: ((session: Session) => boolean)[] = [];

export function addContextHandler(handler: (session: Session) => boolean): void {
  contextHandlers.push(handler);
}

/** What G does where the player stands (third eye: "use" on a board, station, safe, lab...). */
export function useContext(session: Session): void {
  const { player } = session;
  const heist = heistByCracker(session.id);
  if (heist) return endHeist(heist, "abort", "You stopped working.");
  const cook = cooks.get(session.id);
  if (cook) return endCook(session, "cancel");
  for (const handler of contextHandlers) if (handler(session)) return;

  const safe = nearestSafe(player);
  if (safe) return startHeist(session, safe.safe, safe.location);

  if (nearestLab(player)) {
    send(player, "cfrp:chems", chemState(session));
    send(player, "cfrp:ui:open", { tab: "chems" });
    return;
  }

  const atDispatch = CARAVAN_ROUTES.some((route) => {
    const places = routeLocations(route);
    return places !== null && isNearLocation(player, places.start, route.dispatchRadius);
  });
  if (atDispatch || runs.has(session.id)) {
    send(player, "cfrp:caravan:routes", caravanRoutes(session));
    send(player, "cfrp:caravan:status", caravanStatus(session));
    send(player, "cfrp:ui:open", { tab: "caravans" });
    return;
  }

  for (const fence of fences.values()) {
    if (fence.npc && fence.npc.position.distance(player.position) <= FENCE_INTERACT_RANGE) return openFence(session, fence);
  }
  notify(player, "Nothing to work on here.", "info");
}

handleClient("cfrp:context", 750, (session) => useContext(session));

handleClient("cfrp:heist:cancel", 500, (session) => {
  const heist = heistByCracker(session.id);
  if (heist) endHeist(heist, "abort", "You stopped working.");
});

handleClient("cfrp:chem:cook", 500, (session, payload) => {
  const recipeId = asId(asObject(payload)?.["recipeId"]);
  if (recipeId) startCook(session, recipeId);
});

handleClient("cfrp:chem:cancel", 500, (session) => endCook(session, "cancel"));

handleClient("cfrp:caravan:start", 1000, (session, payload) => {
  const routeId = asId(asObject(payload)?.["routeId"]);
  if (routeId) startRun(session, routeId);
});

handleClient("cfrp:caravan:abandon", 1000, (session) => endRun(session, "failed", "You abandoned the contract."));

/** Current state for one terminal tab, used by index.ts on refresh. */
export function sendFence(session: Session): void {
  const fence = fenceNear(session);
  if (fence) send(session.player, "cfrp:fence", fenceState(session, fence));
}

export function sendChems(session: Session): void {
  send(session.player, "cfrp:chems", chemState(session));
}

export function sendCaravans(session: Session): void {
  send(session.player, "cfrp:caravan:routes", caravanRoutes(session));
  send(session.player, "cfrp:caravan:status", caravanStatus(session));
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export function init(router: CommandRouter): void {
  router.register({
    name: "crack",
    aliases: ["hack"],
    usage: "/crack",
    description: "Start cracking the safe or terminal you are standing at.",
    category: "Activities",
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session) return;
      const safe = nearestSafe(player);
      if (!safe) return notify(player, "There is no safe or terminal here.", "warning");
      startHeist(session, safe.safe, safe.location);
    },
  });

  router.register({
    name: "cook",
    usage: "/cook <recipe>",
    description: "Cook chems at a lab: jet, psycho, buffout, daddy_o, med_x, stimpak.",
    category: "Activities",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const recipeId = asId((args[0] ?? "").toLowerCase().replace(/-/g, "_"));
      if (!recipeId) return sendChems(session);
      startCook(session, recipeId);
    },
  });

  router.register({
    name: "caravan",
    usage: "/caravan [route id|abandon]",
    description: "Take or abandon a caravan supply contract at a dispatch post.",
    category: "Activities",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const arg = (args[0] ?? "").toLowerCase();
      if (arg === "abandon") return endRun(session, "failed", "You abandoned the contract.");
      if (arg) return startRun(session, arg);
      for (const route of caravanRoutes(session)) {
        chatTo(player, `${route.id}: ${route.name}, ${route.payout} caps (deposit ${route.deposit})${route.inRange ? " [here]" : ""}${route.cooldownSeconds > 0 ? ` cooldown ${Math.ceil(route.cooldownSeconds / 60)} min` : ""}`, CHAT_COLORS.amber);
      }
    },
  });

  router.register({
    name: "cancel",
    usage: "/cancel",
    description: "Stop your current heist or chem batch.",
    category: "Activities",
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session) return;
      const heist = heistByCracker(session.id);
      if (heist) return endHeist(heist, "abort", "You stopped working.");
      if (cooks.has(session.id)) return endCook(session, "cancel");
      notify(player, "Nothing to cancel.", "info");
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

addDisconnectHook((session) => {
  if (runs.has(session.id)) endRun(session, "failed", "You left the Commonwealth.");
  if (cooks.has(session.id)) endCook(session, "cancel");
  const heist = heistByCracker(session.id);
  if (heist) endHeist(heist, "abort", "You left.");
  if (session.activeFenceId) session.activeFenceId = null;
});

export function resendState(session: Session): void {
  if (runs.has(session.id)) send(session.player, "cfrp:caravan:status", caravanStatus(session));
}

export function start(): void {
  for (const safe of HEIST_SAFES) {
    const location = resolveLocation(safe.locationKey);
    if (!location) continue;
    placeLabel(location, `${safe.name}\n[G] ${safe.kind === "terminal" ? "Hack" : "Crack"}`, WORLD_COLORS.heistLabel, 700);
    try {
      const ring = Checkpoint.create({ position: toVector(location), radius: 60, height: 0, color: WORLD_COLORS.heistCheckpoint, range: 1500, space: location.space });
      if (ring) placedCheckpoints.push(ring);
    } catch (error) {
      console.error(`[cfrp] heist ring ${safe.id}: ${String(error)}`);
    }
  }
  for (const lab of CHEM_LABS) {
    const location = resolveLocation(lab.locationKey);
    if (location) placeLabel(location, `${lab.name}\n[G] Cook`, WORLD_COLORS.labLabel, 600);
  }
  const posts = new Set(CARAVAN_ROUTES.map((r) => r.startKey));
  for (const key of posts) {
    const location = resolveLocation(key);
    if (location) placeLabel(location, "Caravan Dispatch\n[G] Contracts", WORLD_COLORS.fenceLabel, 1200);
  }
  whenWorldReady(() => {
    for (const def of FENCES) if (!fences.get(def.id)?.npc) spawnFence(def);
    onFirstPlayer(() => spawnMissingFences());
    let tries = 0;
    if (fenceRetry) clearInterval(fenceRetry);
    fenceRetry = setInterval(() => {
      if (spawnMissingFences() === 0 || ++tries >= 10) {
        if (fenceRetry) clearInterval(fenceRetry);
        fenceRetry = null;
      }
    }, 60_000);
  });
}

let fenceRetry: Timeout | null = null;

/** Tries again for every fence that failed to spawn. Returns how many are still missing. */
export function spawnMissingFences(): number {
  let missing = 0;
  for (const def of FENCES) {
    const f = fences.get(def.id);
    if (f?.npc) continue;
    f?.label?.destroy();
    spawnFence(def);
    if (!fences.get(def.id)?.npc) missing++;
  }
  return missing;
}

export function stop(): void {
  for (const heist of [...activeHeists.values()]) {
    clearTimeout(heist.alarmCleanup);
    for (const blip of heist.alarmBlips) blip.destroy();
    endHeist(heist, "abort", "The job was interrupted (server restart).");
  }
  for (const id of [...cooks.keys()]) {
    const session = getSessionById(id);
    if (session) endCook(session, "cancel");
  }
  for (const id of [...runs.keys()]) {
    const session = getSessionById(id);
    if (!session) continue;
    const run = cleanupRun(session);
    if (run) giveCaps(session, run.route.deposit); // a restart is not the courier's fault
  }
  if (fenceRetry) clearInterval(fenceRetry);
  fenceRetry = null;
  for (const timer of fenceRespawns) clearTimeout(timer);
  fenceRespawns.clear();
  for (const fence of fences.values()) despawnFence(fence);
  fences.clear();
  for (const label of placedLabels.splice(0)) label.destroy();
  for (const ring of placedCheckpoints.splice(0)) ring.destroy();
}
