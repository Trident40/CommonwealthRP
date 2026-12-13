/**
 * Master Careers: picking, progression, gathering, crafting, hunting, contracts and staff tools.
 *
 * Data lives in shared/careers.ts. Per character: `record.career` (locked-in career, progress per
 * path, perk deltas) and `record.materials` (firewood, charcoal, ore...). Both travel inside the
 * character's JSON; MySQL migration 2 copies career/level/XP/master into columns for /careertop.
 *
 *   pick         the first time a character is in the world without a career, the Careers tab
 *                opens on the pick screen. The choice is final; only staff change it (/acareer).
 *   quests       quest N takes a path from level N-1 to N. Objectives count as the player works;
 *                deliver objectives are handed in from the tab. The last objective done completes
 *                the quest, pays out and unlocks the next one. Quest 100 makes a Master.
 *   gathering    G at a node of your own career (Salvaging, Woodworking), tool in the inventory.
 *   crafting     the Careers tab at one of your career's stations. Walking off or cancelling
 *                returns the inputs; going down ruins the batch.
 *   hunting      kill game, then G at the carcass to field-dress it (killer only, 2 minutes).
 *   mercenary    kills of hostile NPCs count; Hunting and Mercenary get damage bonuses (npcHit).
 *   tailoring    /reshape <player> <fee>: the customer accepts, pays, and gets the look editor.
 *
 * Every staff command is owner-locked like the others (adminOnly -> isStaff). The console has
 * the same operations: `cfrp-career <serverId> <op> [args]`.
 */
import { who } from "./names.js";
import {
  CAREER_IDS,
  CAREER_PERKS,
  CAREER_POINT_EVERY,
  CAREER_SPECIAL_CAP,
  CAREERS,
  MASTER_BONUS,
  MASTER_BOUNTY_CAP,
  MASTER_GATHER_COOLDOWN,
  THEMED_PERKS,
  MATERIALS,
  MAX_CAREER_LEVEL,
  NODES,
  QUARRY,
  RECIPES,
  STATIONS,
  STATION_NAMES,
  careerTitle,
  itemForKey,
  itemKey,
  questFor,
  quarryFor,
  type ItemRef,
  type ItemStack,
  type NodeDefinition,
  type ObjectiveKind,
  type RecipeDefinition,
  type StationDefinition,
} from "../shared/careers.js";
import { levelForXp, levelPoints } from "../shared/levels.js";
import { CHAT_COLORS, SPECIAL_STATS, WORLD_COLORS } from "../shared/config.js";
import type { CareerId, CareerPointsDTO, CareerStateDTO, CareerThemedPerkDTO, SpecialStat, WorldLocation } from "../shared/types.js";
import { addContextHandler, busyReason } from "./activities.js";
import { audit, careerLeaders, emptyCareer, emptyCareerPath, markAccountDirty, resolveLocation, type CareerPathProgress } from "./database.js";
import {
  addCharacterLoadedHook,
  addDisconnectHook,
  allSessions,
  asId,
  asObject,
  chatTo,
  findPlayer,
  getSession,
  getSessionById,
  giveCaps,
  handleClient,
  isNear,
  isNearLocation,
  notifier,
  pushProfile,
  saveNow,
  send,
  takeCaps,
  toVector,
  type Session,
  getBaseValueSafe,
  setBaseValueSafe,
} from "./players.js";
import { WASTELAND_XP, addWastelandXp } from "./levels.js";
import type { CommandRouter } from "./index.js";

/** Every notice from this module is a "career" toast (shared look, icon and sound). */
const notify = notifier("career");

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function randomInt(min: number, max: number): number {
  return Math.floor(min + Math.random() * (max - min + 1));
}

function careerOf(value: string): CareerId | null {
  const needle = value.toLowerCase().replace(/[^a-z]/g, "");
  if (!needle) return null;
  for (const id of CAREER_IDS) {
    const def = CAREERS[id];
    if (id === needle || def.noun.toLowerCase() === needle || def.name.toLowerCase().replace(/[^a-z]/g, "") === needle) return id;
  }
  const aliases: Record<string, CareerId> = { mining: "salvaging", miner: "salvaging", smithing: "gunsmithing", smith: "gunsmithing", alchemy: "chemistry", warrior: "mercenary", merc: "mercenary", wood: "woodworking", chef: "cooking" };
  return aliases[needle] ?? null;
}

/** The active career and its progress, or null before one is picked. */
export function activePath(session: Session): { career: CareerId; path: CareerPathProgress } | null {
  const record = session.record.career;
  if (!record?.active) return null;
  let path = record.paths[record.active];
  if (!path) {
    path = emptyCareerPath();
    record.paths[record.active] = path;
  }
  return { career: record.active, path };
}

export function careerTitleOf(session: Session): string | null {
  const active = activePath(session);
  return active ? careerTitle(active.career, active.path.level, active.path.master) : null;
}

function owned(session: Session, item: ItemRef): number {
  if ("material" in item) return session.record.materials[item.material] ?? 0;
  return session.player.getItemCount(item.form);
}

function give(session: Session, s: ItemStack): void {
  if (s.count <= 0) return;
  if ("material" in s.item) {
    session.record.materials[s.item.material] = (session.record.materials[s.item.material] ?? 0) + s.count;
  } else {
    session.player.giveItem(s.item.form, s.count);
  }
}

function take(session: Session, s: ItemStack): boolean {
  if (owned(session, s.item) < s.count) return false;
  if ("material" in s.item) {
    const left = (session.record.materials[s.item.material] ?? 0) - s.count;
    if (left > 0) session.record.materials[s.item.material] = left;
    else delete session.record.materials[s.item.material];
    return true;
  }
  return session.player.removeItem(s.item.form, s.count);
}

function describe(stacks: readonly ItemStack[]): string {
  return stacks.map((s) => `${s.count}x ${s.item.name}`).join(", ");
}

function dirty(session: Session): void {
  markAccountDirty(session.accountId);
}

/** Fallout 4's own quest banner / objective line on the player's HUD. */
function hud(session: Session, kind: "banner" | "objective", text: string, style: "started" | "completed" | "failed" | "added"): void {
  send(session.player, "cfrp:hud", { kind, text, style });
}

function announceQuest(session: Session): void {
  const active = activePath(session);
  if (!active || active.path.level >= MAX_CAREER_LEVEL) return;
  const quest = questFor(active.career, active.path.level + 1);
  hud(session, "banner", quest.title, "started");
  for (const o of quest.objectives) hud(session, "objective", `${o.label} (${o.count})`, "added");
}

// ---------------------------------------------------------------------------------------------
// World: nodes and stations
// ---------------------------------------------------------------------------------------------

const placedLabels: TextLabel[] = [];

function placeLabel(location: WorldLocation, text: string, color: number, range: number): void {
  try {
    const label = TextLabel.create({ text, position: toVector(location), height: 40, color, range, space: location.space });
    if (label) placedLabels.push(label);
  } catch (error) {
    console.error(`[cfrp] career label "${text}" not placed: ${String(error)}`);
  }
}

function nearestNode(player: Player): { node: NodeDefinition; location: WorldLocation } | null {
  for (const node of NODES) {
    const location = resolveLocation(node.locationKey);
    if (location && isNearLocation(player, location, node.radius)) return { node, location };
  }
  return null;
}

function nearestStation(player: Player, career?: CareerId): { station: StationDefinition; location: WorldLocation } | null {
  for (const station of STATIONS) {
    if (career && station.career !== career) continue;
    const location = resolveLocation(station.locationKey);
    if (location && isNearLocation(player, location, station.radius)) return { station, location };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// State for the Careers tab
// ---------------------------------------------------------------------------------------------

interface Job {
  kind: "gather" | "craft" | "dress";
  label: string;
  startedAt: number;
  totalMs: number;
  ticker: Timeout;
  /** Inputs to hand back on cancel (crafting). */
  refund: ItemStack[];
}

const jobs = new Map<number, Job>();

function themedPerkDTO(career: CareerId, level: number): CareerThemedPerkDTO {
  const perk = THEMED_PERKS[career];
  return { name: perk.name, text: perk.text, ranks: perk.ranks.map((r, i) => ({ rank: i + 1, level: r.level, unlocked: level >= r.level })) };
}

/** Points from the Wasteland level, what career levels earned before it existed, and staff grants. */
function pointsEarned(session: Session): number {
  const record = session.record.career;
  return Math.max(0, record.points.bonus + record.points.legacy + levelPoints(levelForXp(session.record.wasteland.xp)));
}

function pointsSpent(session: Session): number {
  const pts = session.record.career.points;
  return pts.perks + Object.values(pts.special).reduce((a, b) => a + (b ?? 0), 0);
}

function pointsAvailable(session: Session): number {
  return Math.max(0, pointsEarned(session) - pointsSpent(session));
}

function pointsDTO(session: Session): CareerPointsDTO {
  const pts = session.record.career.points;
  return {
    earned: pointsEarned(session),
    available: pointsAvailable(session),
    every: CAREER_POINT_EVERY,
    specialCap: CAREER_SPECIAL_CAP,
    special: SPECIAL_STATS.map((stat) => ({ stat, value: specialBase(session, stat) ?? 0, fromPoints: pts.special[stat] ?? 0 })),
    perkPoints: pts.perks,
  };
}

/** The S.P.E.C.I.A.L. base without the Master bonus, or null before the character is established. */
function specialBase(session: Session, stat: SpecialStat): number | null {
  const base = getBaseValueSafe(session.player, stat);
  if (base === null) return null;
  return base - (session.record.career.perkDeltas[stat] ?? 0);
}

function spendPoint(session: Session, choice: { kind: "special"; stat: SpecialStat } | { kind: "perk" }): void {
  const { player } = session;
  if (!session.characterLoaded) return;
  if (pointsAvailable(session) < 1) return notify(player, "No level points to spend. You earn one with every Wasteland level.", "warning");
  const pts = session.record.career.points;
  if (choice.kind === "special") {
    const base = specialBase(session, choice.stat);
    if (base === null) return notify(player, "Your character is still loading. Try again in a moment.", "warning");
    if (base >= CAREER_SPECIAL_CAP) return notify(player, `${choice.stat} is already ${CAREER_SPECIAL_CAP}.`, "warning");
    if (!setBaseValueSafe(player, choice.stat, getBaseValueSafe(player, choice.stat)! + 1)) return notify(player, "The game refused that. Nothing was spent.", "warning");
    pts.special[choice.stat] = (pts.special[choice.stat] ?? 0) + 1;
    send(player, "cfrp:hud", { kind: "banner", text: `${choice.stat.toUpperCase()} INCREASED TO ${base + 1}`, style: "completed" });
    audit("career", `${session.characterKey} spent a career point on ${choice.stat} -> ${base + 1}`);
  } else {
    if (!player.setPerkPoints(player.getPerkPoints() + 1)) return notify(player, "The game refused that. Nothing was spent.", "warning");
    pts.perks += 1;
    audit("career", `${session.characterKey} turned a level point into a perk point`);
    notify(player, "Level point turned into a perk point. Pick your perk on the chart.", "success");
    player.openPerkChart();
  }
  dirty(session);
  pushProfile(player);
  sendCareer(session);
}

/** Staff: take back every S.P.E.C.I.A.L. raise bought with points, and unspent game perk points they gave. */
function refundPoints(session: Session): string {
  const { player } = session;
  const pts = session.record.career.points;
  const back: string[] = [];
  for (const stat of SPECIAL_STATS) {
    const n = pts.special[stat] ?? 0;
    if (n <= 0) continue;
    const base = getBaseValueSafe(player, stat);
    if (base === null) continue;
    if (setBaseValueSafe(player, stat, Math.max(1, base - n))) {
      delete pts.special[stat];
      back.push(`${stat} -${n}`);
    }
  }
  if (pts.perks > 0) {
    const unspent = player.getPerkPoints();
    const take = Math.min(unspent, pts.perks);
    if (take > 0) player.setPerkPoints(unspent - take);
    back.push(`perk points ${take}/${pts.perks} taken back${take < pts.perks ? " (the rest were already spent on perks, which stay)" : ""}`);
    pts.perks = 0;
  }
  return back.length ? back.join(", ") : "nothing to refund";
}

function masterOf(session: Session): CareerId | null {
  const active = activePath(session);
  return active && active.path.master ? active.career : null;
}

export function careerState(session: Session): CareerStateDTO {
  const active = activePath(session);
  const choices = CAREER_IDS.map((id) => {
    const def = CAREERS[id];
    return {
      id,
      name: def.name,
      tagline: def.tagline,
      description: def.description,
      highlights: [...def.highlights],
      perks: [...def.perkText],
      crafts: RECIPES.filter((r) => r.career === id).map((r) => ({ name: r.name, minLevel: r.minLevel })),
      starterKit: def.starterKit.map((st) => `${st.count}x ${st.item.name}`),
      themedPerk: themedPerkDTO(id, 0),
      master: { name: MASTER_BONUS[id].name, text: MASTER_BONUS[id].text },
    };
  });
  const points = pointsDTO(session);
  const job = jobs.get(session.id);
  const working = job
    ? { label: job.label, remainingSeconds: Math.max(0, Math.ceil((job.totalMs - (Date.now() - job.startedAt)) / 1000)), totalSeconds: Math.ceil(job.totalMs / 1000) }
    : null;
  const materialIds = new Set(Object.keys(session.record.materials));
  const tracking = session.record.career.tracking !== false;
  if (!active) {
    return {
      career: null,
      choices,
      points,
      quest: null,
      station: null,
      recipes: [],
      nodes: [],
      materials: [...materialIds].map((id) => ({ id, name: MATERIALS[id]?.name ?? id, description: MATERIALS[id]?.description ?? "", count: session.record.materials[id] ?? 0 })),
      working,
      questLog: [],
      tracking,
      markers: [],
    };
  }
  const { career, path } = active;
  const def = CAREERS[career];
  const here = nearestStation(session.player, career);

  let quest: CareerStateDTO["quest"] = null;
  if (path.level < MAX_CAREER_LEVEL) {
    const q = questFor(career, path.level + 1);
    quest = {
      number: q.number,
      title: q.title,
      text: q.text,
      milestone: q.milestone,
      objectives: q.objectives.map((o, i) => {
        const item = o.kind === "deliver" && o.target ? itemForKey(o.target) : null;
        return {
          kind: o.kind,
          label: o.label,
          count: o.count,
          progress: Math.min(o.count, path.quest[i] ?? 0),
          deliverKey: item ? itemKey(item) : null,
          owned: item ? owned(session, item) : 0,
        };
      }),
      rewardCaps: q.reward.caps,
      rewardXp: q.reward.xp,
      rewardItems: q.reward.items.map((s) => `${s.count}x ${s.item.name}`),
    };
  }

  const recipes = RECIPES.filter((r) => r.career === career).map((r) => {
    const inputs = r.inputs.map((s) => ({ name: s.item.name, count: s.count, owned: owned(session, s.item), material: "material" in s.item }));
    const locked = path.level < r.minLevel;
    return {
      id: r.id,
      name: r.name,
      station: STATION_NAMES[r.station],
      minLevel: r.minLevel,
      seconds: Math.max(1, Math.round(craftSeconds(r, path.level))),
      locked,
      inputs,
      outputs: r.outputs.map((s) => ({ name: s.item.name, count: s.count })),
      craftable: !locked && here !== null && here.station.kind === r.station && inputs.every((i) => i.owned >= i.count),
    };
  });

  const nodes = NODES.filter((n) => n.career === career).map((n) => ({
    id: n.id,
    name: n.name,
    verb: n.verb,
    minLevel: n.minLevel,
    locked: path.level < n.minLevel,
    tools: n.tools.map((t) => t.name),
    cooldownSeconds: Math.max(0, Math.ceil(((nodeCooldowns.get(`${session.characterKey}:${n.id}`) ?? 0) - Date.now()) / 1000)),
  }));

  for (const r of RECIPES) if (r.career === career) for (const s of [...r.inputs, ...r.outputs]) if ("material" in s.item) materialIds.add(s.item.material);
  for (const n of NODES) if (n.career === career) for (const yy of n.yields) if ("material" in yy.item) materialIds.add(yy.item.material);

  return {
    career: {
      id: career,
      name: def.name,
      title: careerTitle(career, path.level, path.master),
      level: path.level,
      maxLevel: MAX_CAREER_LEVEL,
      xp: path.xp,
      master: path.master,
      perks: [...def.perkText],
      themedPerk: themedPerkDTO(career, path.level),
      masterBonus: { name: MASTER_BONUS[career].name, text: MASTER_BONUS[career].text, active: path.master },
    },
    choices,
    points,
    quest,
    station: here ? here.station.name : null,
    recipes,
    nodes,
    materials: [...materialIds]
      .filter((id) => MATERIALS[id])
      .map((id) => ({ id, name: MATERIALS[id]!.name, description: MATERIALS[id]!.description, count: session.record.materials[id] ?? 0 })),
    working,
    questLog: questLog(career, path.level),
    tracking,
    markers: tracking ? questMarkers(career, path) : [],
  };
}

/** Every milestone, and the last ten quests completed, newest first. */
function questLog(career: CareerId, level: number): CareerStateDTO["questLog"] {
  const out: CareerStateDTO["questLog"] = [];
  for (let n = level; n >= 1 && out.length < 10; n--) {
    if (n % 10 === 0) continue;
    const q = questFor(career, n);
    out.push({ number: n, title: q.title, milestone: false, done: true });
  }
  for (let n = 10; n <= MAX_CAREER_LEVEL; n += 10) out.push({ number: n, title: questFor(career, n).title, milestone: true, done: n <= level });
  return out.sort((a, b) => b.number - a.number);
}

/** The current career quest's unfinished places (location key and label), for /track. */
export function questPlaces(session: Session): { key: string; label: string }[] {
  const active = activePath(session);
  if (!active || active.path.level >= MAX_CAREER_LEVEL) return [];
  const quest = questFor(active.career, active.path.level + 1);
  return [...questPlaceMap(active.career, active.path)].map(([key, name]) => ({ key, label: `${quest.title}: ${name}` }));
}

function questPlaceMap(career: CareerId, path: CareerPathProgress): Map<string, string> {
  const quest = questFor(career, path.level + 1);
  const places = new Map<string, string>();
  quest.objectives.forEach((o, i) => {
    if ((path.quest[i] ?? 0) >= o.count) return;
    if (o.kind === "gather") {
      for (const n of NODES) if (n.career === career && n.minLevel <= path.level && (!o.target || o.target === n.id)) places.set(n.locationKey, n.name);
    } else if (o.kind === "craft") {
      const kinds = new Set(RECIPES.filter((r) => r.career === career && (!o.target || r.id === o.target)).map((r) => r.station));
      for (const s of STATIONS) if (s.career === career && kinds.has(s.kind)) places.set(s.locationKey, s.name);
    } else if (o.kind === "service") {
      for (const s of STATIONS) if (s.career === career) places.set(s.locationKey, s.name);
    }
  });
  return places;
}

/** Where the current quest's unfinished work happens: its nodes and stations. */
function questMarkers(career: CareerId, path: CareerPathProgress): CareerStateDTO["markers"] {
  if (path.level >= MAX_CAREER_LEVEL) return [];
  const quest = questFor(career, path.level + 1);
  const places = questPlaceMap(career, path);
  const out: CareerStateDTO["markers"] = [];
  for (const [key, name] of places) {
    const location = resolveLocation(key);
    if (location && "worldSpace" in location.space) out.push({ label: `${quest.title}: ${name}`, x: location.position.x, y: location.position.y, z: location.position.z });
  }
  return out.slice(0, 8);
}

export function sendCareer(session: Session): void {
  if (session.characterLoaded) send(session.player, "cfrp:career", careerState(session));
}

function openCareerTab(session: Session): void {
  sendCareer(session);
  send(session.player, "cfrp:ui:open", { tab: "career" });
}

// ---------------------------------------------------------------------------------------------
// Picking a career
// ---------------------------------------------------------------------------------------------

function giveKitOnce(session: Session, career: CareerId): void {
  const record = session.record.career;
  if (record.kitsGiven.includes(career)) return;
  record.kitsGiven.push(career);
  for (const s of CAREERS[career].starterKit) give(session, s);
  notify(session.player, `Starter kit: ${describe(CAREERS[career].starterKit)}.`, "info");
}

function choose(session: Session, value: string): void {
  if (!session.characterLoaded) return;
  if (session.record.career.active) {
    return notify(session.player, "Your career is locked in. Staff can change it if something went wrong.", "warning");
  }
  const career = careerOf(value);
  if (!career) return notify(session.player, "Pick one of the eight careers.", "warning");
  const record = session.record.career;
  record.active = career;
  record.chosenAt = Date.now();
  if (!record.paths[career]) record.paths[career] = emptyCareerPath();
  giveKitOnce(session, career);
  applyPerks(session);
  dirty(session);
  saveNow(session);
  audit("career", `${session.characterKey} (${session.record.characterName}) chose ${career}`);
  clearPickPrompts(session.id);
  notify(session.player, `You are now a ${careerTitle(career, 0, false)}. Your first ${CAREERS[career].questWord.toLowerCase()} is waiting in the Careers tab.`, "success");
  pushProfile(session.player);
  openCareerTab(session);
  announceQuest(session);
}

// ---------------------------------------------------------------------------------------------
// XP, quests and levels
// ---------------------------------------------------------------------------------------------

function addXp(session: Session, amount: number): void {
  const active = activePath(session);
  if (!active || amount <= 0) return;
  active.path.xp += Math.round(amount);
  dirty(session);
}

/** Career XP from outside this module (job board jobs): only when `career` is the character's active path. */
export function addCareerXp(session: Session, career: CareerId, amount: number): boolean {
  const active = activePath(session);
  if (!active || active.career !== career || amount <= 0) return false;
  addXp(session, amount);
  return true;
}

/** Counts work toward the current quest. `target` is what was done (node, recipe, quarry group). */
export function progress(session: Session, kind: ObjectiveKind, target: string | null, amount = 1): void {
  const active = activePath(session);
  if (!active || active.path.level >= MAX_CAREER_LEVEL || amount <= 0) return;
  const quest = questFor(active.career, active.path.level + 1);
  let changed = false;
  quest.objectives.forEach((o, i) => {
    if (o.kind !== kind || o.kind === "deliver") return;
    if (o.target && o.target !== target) return;
    const before = active.path.quest[i] ?? 0;
    if (before >= o.count) return;
    active.path.quest[i] = Math.min(o.count, before + amount);
    if (active.path.quest[i]! >= o.count) hud(session, "objective", `${o.label} (${o.count})`, "completed");
    changed = true;
  });
  if (!changed) return;
  dirty(session);
  checkQuest(session);
}

function questDone(session: Session): boolean {
  const active = activePath(session);
  if (!active || active.path.level >= MAX_CAREER_LEVEL) return false;
  const quest = questFor(active.career, active.path.level + 1);
  return quest.objectives.every((o, i) => (active.path.quest[i] ?? 0) >= o.count);
}

function checkQuest(session: Session): void {
  if (questDone(session)) completeQuest(session, true);
  else sendCareer(session);
}

/** Pays out the current quest and moves to the next. Staff can force it (`rewards` false skips the payout). */
function completeQuest(session: Session, rewards: boolean): void {
  const active = activePath(session);
  if (!active || active.path.level >= MAX_CAREER_LEVEL) return;
  const { career, path } = active;
  const quest = questFor(career, path.level + 1);
  const titleBefore = careerTitle(career, path.level, path.master);
  if (rewards) {
    giveCaps(session, quest.reward.caps);
    for (const s of quest.reward.items) give(session, s);
    path.xp += quest.reward.xp;
  }
  path.level = Math.min(MAX_CAREER_LEVEL, path.level + 1);
  path.quest = [];
  const reward = rewards ? ` +${quest.reward.caps} caps${quest.reward.items.length ? `, ${describe(quest.reward.items)}` : ""}` : "";
  hud(session, "banner", quest.title, "completed");
  if (reward) notify(session.player, `Reward:${reward}.`, "success");
  if (rewards) addWastelandXp(session, quest.milestone ? WASTELAND_XP.careerMilestone : WASTELAND_XP.careerQuest, `${quest.milestone ? "Career milestone" : "Career quest"}: ${quest.title}.`);
  if (path.level >= MAX_CAREER_LEVEL && !path.master) grantMaster(session, "the trade");
  const titleAfter = careerTitle(career, path.level, path.master);
  if (titleAfter !== titleBefore && !path.master) notify(session.player, `Promoted: ${titleAfter}.`, "success");
  applyPerks(session);
  dirty(session);
  audit("career", `${session.characterKey} completed ${career} #${quest.number}${rewards ? "" : " (staff, no rewards)"} -> level ${path.level}`);
  pushProfile(session.player);
  sendCareer(session);
  announceQuest(session);
}

function grantMaster(session: Session, by: string): void {
  const active = activePath(session);
  if (!active || active.path.master) return;
  active.path.master = true;
  active.path.masterAt = Date.now();
  const title = careerTitle(active.career, active.path.level, true);
  Chat.sendToAll(`${session.record.characterName} is now a ${title}.`, { author: "COMMONWEALTH", color: CHAT_COLORS.amber });
  notify(session.player, `You are a ${title}.`, "success");
  audit("career", `${session.characterKey} became ${title} (by ${by})`);
  dirty(session);
}

function deliver(session: Session, key: string): void {
  const active = activePath(session);
  if (!active || active.path.level >= MAX_CAREER_LEVEL) return;
  const quest = questFor(active.career, active.path.level + 1);
  const index = quest.objectives.findIndex((o) => o.kind === "deliver" && o.target === key);
  const objective = quest.objectives[index];
  const item = itemForKey(key);
  if (!objective || !item) return;
  const busy = busyReason(session);
  if (busy) return notify(session.player, busy, "warning");
  const done = active.path.quest[index] ?? 0;
  const amount = Math.min(objective.count - done, owned(session, item));
  if (amount <= 0) return notify(session.player, `You have no ${item.name} to hand in.`, "warning");
  if (!take(session, { item, count: amount })) return notify(session.player, "The hand-in failed. Try again.", "warning");
  active.path.quest[index] = done + amount;
  notify(session.player, `Handed in ${amount}x ${item.name} (${done + amount}/${objective.count}).`, "info");
  if (done + amount >= objective.count) hud(session, "objective", `${objective.label} (${objective.count})`, "completed");
  dirty(session);
  checkQuest(session);
}

// ---------------------------------------------------------------------------------------------
// Perks
// ---------------------------------------------------------------------------------------------

/** Brings the actor-value perks in line with the active career and level (exact deltas, no stacking). */
export function applyPerks(session: Session): void {
  if (!session.characterLoaded) return;
  const record = session.record.career;
  const active = activePath(session);
  const wanted: Record<string, number> = {};
  if (CAREER_PERKS.applyActorValues && active) {
    for (const perk of CAREER_PERKS.actorValues[active.career] ?? []) {
      wanted[perk.av] = (wanted[perk.av] ?? 0) + Math.floor(active.path.level / perk.every) * perk.amount;
    }
  }
  if (active && active.path.master) {
    const stat = MASTER_BONUS[active.career].special;
    wanted[stat] = (wanted[stat] ?? 0) + 1;
  }
  syncThemedPerks(session);
  for (const av of new Set([...Object.keys(wanted), ...Object.keys(record.perkDeltas)])) {
    const delta = (wanted[av] ?? 0) - (record.perkDeltas[av] ?? 0);
    if (delta === 0) continue;
    const base = getBaseValueSafe(session.player, av);
    if (base === null) continue; // not established yet: tried again on the next load or level
    if (!setBaseValueSafe(session.player, av, base + delta)) continue;
    if (wanted[av]) record.perkDeltas[av] = wanted[av]!;
    else delete record.perkDeltas[av];
    dirty(session);
  }
}

/** Grants the active path's unlocked perk ranks, and takes back ranks this gamemode gave that no longer apply. */
function syncThemedPerks(session: Session): void {
  const { player } = session;
  const record = session.record.career;
  const active = activePath(session);
  const wanted = new Set<number>();
  if (active) for (const r of THEMED_PERKS[active.career].ranks) if (active.path.level >= r.level) wanted.add(r.form);
  const has = (form: number): boolean | null => {
    try {
      return player.hasPerk(form);
    } catch {
      return null;
    }
  };
  // Take back from the highest rank down: removePerk also removes every rank above.
  const ours = new Set(record.grantedPerks);
  for (const perk of Object.values(THEMED_PERKS)) {
    const ranks = perk.ranks.map((r) => r.form);
    for (let i = ranks.length - 1; i >= 0; i--) {
      const form = ranks[i]!;
      if (!ours.has(form) || wanted.has(form)) continue;
      // A higher rank the player bought themselves would go too: leave ours in place then.
      if (ranks.slice(i + 1).some((higher) => !ours.has(higher) && has(higher) === true)) continue;
      try {
        if (has(form) === true) player.removePerk(form);
      } catch {
        continue;
      }
      ours.delete(form);
      dirty(session);
    }
  }
  for (const form of wanted) {
    const held = has(form);
    if (held === null || held) continue; // not established yet, or the player already owns it
    try {
      if (player.addPerk(form)) {
        ours.add(form);
        dirty(session);
      }
    } catch {
      /* not a perk in this game: skipped */
    }
  }
  record.grantedPerks = [...ours];
}

function craftSeconds(recipe: RecipeDefinition, level: number): number {
  return recipe.seconds * (1 - (CAREER_PERKS.craftSpeed * level) / 100);
}

// ---------------------------------------------------------------------------------------------
// Jobs: gathering, crafting, field dressing (one at a time, progress bar, stay put)
// ---------------------------------------------------------------------------------------------

function clearBar(player: Player): void {
  send(player, "cfrp:progress", { id: "career", label: "", progress: -1 });
}

function startJob(
  session: Session,
  kind: Job["kind"],
  label: string,
  seconds: number,
  place: { location: WorldLocation; radius: number } | { npc: Npc; radius: number },
  refund: ItemStack[],
  onDone: (session: Session) => void,
): void {
  const startedAt = Date.now();
  const totalMs = Math.max(1000, seconds * 1000);
  const id = session.id;
  const ticker = setInterval(() => {
    const s = getSessionById(id);
    if (!s) return;
    const busy = busyReason(s);
    if (busy) return endJob(s, "ruined", busy);
    const here = "npc" in place ? place.npc.position.distance(s.player.position) <= place.radius : isNearLocation(s.player, place.location, place.radius);
    if (!here) return endJob(s, "cancel", "You walked away.");
    const p = Math.min(1, (Date.now() - startedAt) / totalMs);
    send(s.player, "cfrp:progress", { id: "career", label, progress: p });
    if (p >= 1) {
      endJob(s, "done");
      onDone(s);
      sendCareer(s);
    }
  }, 500);
  jobs.set(session.id, { kind, label, startedAt, totalMs, ticker, refund });
  send(session.player, "cfrp:progress", { id: "career", label, progress: 0 });
  sendCareer(session);
}

function endJob(session: Session, outcome: "done" | "cancel" | "ruined", reason = ""): void {
  const job = jobs.get(session.id);
  if (!job) return;
  clearInterval(job.ticker);
  jobs.delete(session.id);
  clearBar(session.player);
  if (outcome === "cancel") {
    for (const s of job.refund) give(session, s);
    if (job.refund.length > 0) dirty(session);
    notify(session.player, `${job.label}: stopped.${reason ? ` ${reason}` : ""}${job.refund.length ? " Materials returned." : ""}`, "info");
  } else if (outcome === "ruined") {
    notify(session.player, `${job.label}: ruined. ${reason}`, "danger");
  }
  if (outcome !== "done") sendCareer(session);
}

const nodeCooldowns = new Map<string, number>();

function harvest(session: Session, node: NodeDefinition, location: WorldLocation): void {
  const { player } = session;
  const active = activePath(session);
  const noun = CAREERS[node.career].noun;
  if (!active || active.career !== node.career) return notify(player, `Only ${noun}s can work the ${node.name}.`, "warning");
  if (active.path.level < node.minLevel) return notify(player, `The ${node.name} needs a level ${node.minLevel} ${noun}.`, "warning");
  if (!node.tools.some((t) => owned(session, t) > 0)) return notify(player, `You need a ${node.tools.map((t) => t.name).join(" or ")} for this.`, "warning");
  const cooldownKey = `${session.characterKey}:${node.id}`;
  const readyAt = nodeCooldowns.get(cooldownKey) ?? 0;
  if (readyAt > Date.now()) return notify(player, `This spot is worked out for now. Back in ${Math.ceil((readyAt - Date.now()) / 1000)} s.`, "info");
  const level = active.path.level;
  const seconds = node.seconds * (1 - (CAREER_PERKS.gatherSpeed * level) / 100);
  startJob(session, "gather", `${node.verb}: ${node.name}`, seconds, { location, radius: node.radius }, [], (s) => {
    const baron = masterOf(s) !== null && MASTER_BONUS[node.career].effect === "gatherer";
    nodeCooldowns.set(cooldownKey, Date.now() + node.cooldownSeconds * 1000 * (baron ? MASTER_GATHER_COOLDOWN : 1));
    const got: ItemStack[] = [];
    for (const yy of node.yields) {
      if (Math.random() > yy.chance) continue;
      let count = randomInt(yy.min, yy.max);
      if (Math.random() < (CAREER_PERKS.gatherBonus * level) / 100) count += 1;
      if (baron) count += 1;
      if (count > 0) got.push({ item: yy.item, count });
    }
    for (const g of got) give(s, g);
    addXp(s, node.xp);
    dirty(s);
    notify(s.player, got.length ? `${node.verb}: ${describe(got)}.` : "Nothing worth keeping this time.", got.length ? "success" : "info");
    progress(s, "gather", node.id);
  });
}

function startCraft(session: Session, recipeId: string): void {
  const { player } = session;
  const recipe = RECIPES.find((r) => r.id === recipeId);
  const active = activePath(session);
  if (!recipe || !active) return;
  if (recipe.career !== active.career) return notify(player, `Only ${CAREERS[recipe.career].noun}s know how to make that.`, "warning");
  if (active.path.level < recipe.minLevel) return notify(player, `${recipe.name} unlocks at level ${recipe.minLevel}.`, "warning");
  const busy = busyReason(session);
  if (busy) return notify(player, busy, "warning");
  if (jobs.has(session.id)) return notify(player, "You are already working on something.", "warning");
  const here = nearestStation(player, active.career);
  if (!here || here.station.kind !== recipe.station) return notify(player, `You need a ${STATION_NAMES[recipe.station]}. Stations are marked in the world.`, "warning");
  const missing = recipe.inputs.filter((s) => owned(session, s.item) < s.count);
  if (missing.length > 0) return notify(player, `Missing: ${describe(missing)}.`, "warning");
  const taken: ItemStack[] = [];
  for (const s of recipe.inputs) {
    if (!take(session, s)) {
      for (const t of taken) give(session, t);
      return notify(player, "Something went missing from your pack. Nothing was used.", "warning");
    }
    taken.push(s);
  }
  dirty(session);
  const level = active.path.level;
  startJob(session, "craft", recipe.name, craftSeconds(recipe, level), { location: here.location, radius: here.station.radius }, taken, (s) => {
    const signature = masterOf(s) === recipe.career && MASTER_BONUS[recipe.career].effect === "crafter" ? 1 : 0;
    const out = recipe.outputs.map((o) => ({ item: o.item, count: o.count + signature + (Math.random() < (CAREER_PERKS.craftBonus * level) / 100 ? 1 : 0) }));
    for (const o of out) give(s, o);
    addXp(s, recipe.xp);
    dirty(s);
    notify(s.player, `${recipe.name}: ${describe(out)}.`, "success");
    audit("craft", `${s.characterKey} crafted ${recipe.id} -> ${describe(out)}`);
    progress(s, "craft", recipe.id);
  });
}

// ---------------------------------------------------------------------------------------------
// Hunting and Mercenary
// ---------------------------------------------------------------------------------------------

interface Carcass {
  npc: Npc;
  groupId: string;
  hunterKey: string;
  expiresAt: number;
}

const carcasses = new Map<number, Carcass>();
const CARCASS_MS = 2 * 60 * 1000;
const DRESS_RANGE = 220;

function carcassNear(session: Session): Carcass | null {
  const now = Date.now();
  for (const [id, carcass] of carcasses) {
    if (carcass.expiresAt < now) {
      carcasses.delete(id);
      continue;
    }
    if (carcass.hunterKey === session.characterKey && carcass.npc.position.distance(session.player.position) <= DRESS_RANGE) return carcass;
  }
  return null;
}

function fieldDress(session: Session, carcass: Carcass): void {
  const group = QUARRY.find((q) => q.id === carcass.groupId);
  const active = activePath(session);
  if (!group || !active || active.career !== "hunting") return;
  if (active.path.level < group.minLevel) return notify(session.player, `You don't know how to dress a ${group.name} yet (level ${group.minLevel}).`, "warning");
  const level = active.path.level;
  const apex = active.path.master;
  const seconds = apex ? 2 : 6 * (1 - (CAREER_PERKS.gatherSpeed * level) / 100);
  startJob(session, "dress", `Field dressing: ${group.name}`, seconds, { npc: carcass.npc, radius: DRESS_RANGE }, [], (s) => {
    carcasses.delete(carcass.npc.id);
    const got = (group.dress ?? []).map((st) => ({
      item: st.item,
      count: st.count + (apex ? 1 : 0) + ("form" in st.item && Math.random() < (CAREER_PERKS.hunterExtraMeat * level) / 100 ? 1 : 0),
    }));
    for (const g of got) give(s, g);
    addXp(s, Math.round(group.xp / 2));
    dirty(s);
    notify(s.player, `Field dressed the ${group.name}: ${describe(got)}.`, "success");
    progress(s, "dress", group.id);
  });
}

Events.on("npcDeath", (npc: Npc, killer: Player | null) => {
  if (!killer) return;
  const session = getSession(killer);
  const active = session ? activePath(session) : null;
  if (!session || !active || !session.characterLoaded) return;
  if (active.career === "hunting") {
    const group = quarryFor(npc.editorId, "hunting");
    if (!group) return;
    addXp(session, group.xp);
    carcasses.set(npc.id, { npc, groupId: group.id, hunterKey: session.characterKey, expiresAt: Date.now() + CARCASS_MS });
    progress(session, "kill", group.id);
    if (active.path.level >= group.minLevel) notify(session.player, `${group.name} down. [G] at the carcass to field-dress it.`, "info");
  } else if (active.career === "mercenary") {
    const group = quarryFor(npc.editorId, "mercenary");
    if (!group) return;
    addXp(session, group.xp + Math.max(0, npc.level));
    progress(session, "kill", group.id);
    if (active.path.master) {
      const pay = Math.min(MASTER_BOUNTY_CAP, Math.max(1, Math.floor(npc.level)));
      giveCaps(session, pay);
      dirty(session);
      pushProfile(session.player);
      notify(session.player, `Contract pay: +${pay} caps.`, "success");
    }
  }
});

Events.on("npcHit", (attacker: Player, npc: Npc, damage: number, _kind, _vats, _limb, _weapon, hit: HitInfo) => {
  const session = getSession(attacker);
  const active = session ? activePath(session) : null;
  if (!active || damage <= 0) return undefined;
  let bonus = 0;
  if (active.career === "hunting" && quarryFor(npc.editorId, "hunting")) bonus = (CAREER_PERKS.hunterDamage * active.path.level) / 100;
  else if (active.career === "mercenary" && quarryFor(npc.editorId, "mercenary")) bonus = (CAREER_PERKS.mercenaryDamage * active.path.level) / 100;
  if (bonus > 0) {
    try {
      hit.setDamage(Math.min(1000000, damage * (1 + bonus)));
    } catch {
      /* the attacker's own game already dealt this one */
    }
  }
  return undefined;
});

/** Crafting at the game's own workbenches: a little XP when it is something your trade makes. */
const lastBenchXp = new Map<number, number>();
Events.on("playerCraft", (player: Player, _bench: number | null, _recipe: number | null, item: number | null) => {
  const session = getSession(player);
  const active = session ? activePath(session) : null;
  if (!session || !active || item === null) return;
  const now = Date.now();
  if (now - (lastBenchXp.get(session.id) ?? 0) < 5000) return;
  const ours = RECIPES.some((r) => r.career === active.career && r.outputs.some((o) => "form" in o.item && o.item.form === item));
  if (!ours) return;
  lastBenchXp.set(session.id, now);
  addXp(session, 5);
});

// ---------------------------------------------------------------------------------------------
// The G key
// ---------------------------------------------------------------------------------------------

addContextHandler((session) => {
  if (jobs.has(session.id)) {
    endJob(session, "cancel");
    return true;
  }
  const carcass = carcassNear(session);
  if (carcass) {
    fieldDress(session, carcass);
    return true;
  }
  const node = nearestNode(session.player);
  if (node) {
    const busy = busyReason(session);
    if (busy) notify(session.player, busy, "warning");
    else harvest(session, node.node, node.location);
    return true;
  }
  const station = nearestStation(session.player);
  if (station) {
    const active = activePath(session);
    if (!active || active.career !== station.station.career) {
      notify(session.player, `The ${station.station.name} is for ${CAREERS[station.station.career].noun}s.`, "info");
    } else {
      openCareerTab(session);
    }
    return true;
  }
  return false;
});

// ---------------------------------------------------------------------------------------------
// Tailoring: face reshaping for a fee
// ---------------------------------------------------------------------------------------------

interface ReshapeOffer {
  tailorKey: string;
  tailorId: number;
  fee: number;
  expiresAt: number;
}

const offers = new Map<number, ReshapeOffer>();

function offerReshape(tailor: Session, target: Player, fee: number): void {
  const active = activePath(tailor);
  if (!active || active.career !== "tailoring") return notify(tailor.player, "Only Tailors reshape faces.", "warning");
  if (active.path.level < CAREER_PERKS.reshapeMinLevel) return notify(tailor.player, `You can reshape faces from level ${CAREER_PERKS.reshapeMinLevel}.`, "warning");
  const customer = getSession(target);
  if (!customer || customer.id === tailor.id) return notify(tailor.player, "Pick a customer other than yourself.", "warning");
  if (!isNear(tailor.player, target, 300)) return notify(tailor.player, "Your customer needs to be in your chair (stand close).", "warning");
  if (!nearestStation(tailor.player, "tailoring")) return notify(tailor.player, "Work from a Tailor's Table.", "warning");
  offers.set(customer.id, { tailorKey: tailor.characterKey, tailorId: tailor.id, fee, expiresAt: Date.now() + 60_000 });
  notify(target, `${who(tailor)} offers to reshape your face for ${fee} caps. /reshape accept or /reshape decline (60 s).`, "info");
  notify(tailor.player, `Offer sent to ${who(customer)}.`, "info");
}

function answerReshape(customer: Session, accept: boolean): void {
  const offer = offers.get(customer.id);
  offers.delete(customer.id);
  if (!offer || offer.expiresAt < Date.now()) return notify(customer.player, "You have no reshape offer.", "info");
  const tailor = getSessionById(offer.tailorId);
  if (!tailor || tailor.characterKey !== offer.tailorKey) return notify(customer.player, "The tailor left.", "info");
  if (!accept) {
    notify(tailor.player, `${who(customer)} declined.`, "info");
    return notify(customer.player, "Declined.", "info");
  }
  if (!isNear(tailor.player, customer.player, 300)) return notify(customer.player, "Stand with the tailor first.", "warning");
  if (offer.fee > 0 && !takeCaps(customer, offer.fee)) return notify(customer.player, `That costs ${offer.fee} caps. You are short.`, "warning");
  if (offer.fee > 0) giveCaps(tailor, offer.fee);
  customer.player.openLookEditor();
  addXp(tailor, 30);
  progress(tailor, "service", null);
  pushProfile(customer.player);
  pushProfile(tailor.player);
  notify(tailor.player, `${who(customer)} is in the chair. +${offer.fee} caps.`, "success");
  audit("career", `${tailor.characterKey} reshaped ${customer.characterKey} for ${offer.fee} caps`);
}

// ---------------------------------------------------------------------------------------------
// Staff operations (chat and console share them)
// ---------------------------------------------------------------------------------------------

const ADMIN_USAGE =
  "info | set <career> | reset [wipe] | level <0-100> | xp <set|add> <n> | quest complete [norewards] | quest reset | master | unmaster | points [grant|take <n>|reset] | perks | material <id> <count>";

function statusLines(session: Session): string[] {
  const record = session.record.career;
  const active = activePath(session);
  const lines = [`${session.record.characterName} (${session.characterKey}): ${active ? `${careerTitle(active.career, active.path.level, active.path.master)}, level ${active.path.level}/${MAX_CAREER_LEVEL}, ${active.path.xp} XP` : "no career chosen"}`];
  if (active && active.path.level < MAX_CAREER_LEVEL) {
    const q = questFor(active.career, active.path.level + 1);
    lines.push(`Quest ${q.title}: ${q.objectives.map((o, i) => `${o.label} ${active.path.quest[i] ?? 0}/${o.count}`).join("; ")}`);
  }
  const others = CAREER_IDS.filter((id) => id !== record.active && record.paths[id]).map((id) => `${id} ${record.paths[id]!.level}`);
  if (others.length) lines.push(`Other paths kept: ${others.join(", ")}`);
  const mats = Object.entries(session.record.materials).map(([id, n]) => `${MATERIALS[id]?.name ?? id} ${n}`);
  if (mats.length) lines.push(`Materials: ${mats.join(", ")}`);
  if (Object.keys(record.perkDeltas).length) lines.push(`Perk deltas: ${JSON.stringify(record.perkDeltas)}`);
  lines.push(`Level points: ${pointsAvailable(session)} free of ${pointsEarned(session)}; themed perk ranks held: ${record.grantedPerks.length}`);
  return lines;
}

/** Runs one staff operation on an online character. Returns lines to show the caller. */
export function adminCareer(actor: string, target: Session, args: string[]): string[] {
  const op = (args[0] ?? "info").toLowerCase();
  const name = target.record.characterName;
  const done = (text: string, tell?: string): string[] => {
    audit("admin", `${actor} career ${op} on ${target.characterKey} (${name}): ${text}`);
    if (tell) notify(target.player, tell, "info");
    dirty(target);
    applyPerks(target);
    pushProfile(target.player);
    sendCareer(target);
    return [text];
  };
  switch (op) {
    case "info":
      return statusLines(target);
    case "set": {
      const career = careerOf(args[1] ?? "");
      if (!career) return [`Unknown career. One of: ${CAREER_IDS.join(", ")}`];
      const record = target.record.career;
      if (record.active === career) return [`${name} is already ${career}.`];
      endJob(target, "cancel", "Staff changed your career.");
      record.active = career;
      record.chosenAt = Date.now();
      if (!record.paths[career]) record.paths[career] = emptyCareerPath();
      giveKitOnce(target, career);
      return done(`${name} is now ${career} (level ${record.paths[career]!.level}).`, `Staff changed your career to ${CAREERS[career].name}.`);
    }
    case "reset": {
      const wipe = (args[1] ?? "").toLowerCase() === "wipe";
      endJob(target, "cancel", "Staff reset your career.");
      const kits = target.record.career.kitsGiven;
      const deltas = target.record.career.perkDeltas;
      if (wipe) {
        target.record.career = emptyCareer();
        target.record.career.kitsGiven = kits; // no second starter kit
        target.record.career.perkDeltas = deltas; // so applyPerks can take them back
      } else {
        target.record.career.active = null;
      }
      const lines = done(`${name}'s career was reset${wipe ? " and every path wiped" : " (paths kept)"}; they can pick again.`, "Staff reset your career. Pick a new one in the Careers tab.");
      send(target.player, "cfrp:ui:open", { tab: "career" });
      return lines;
    }
    case "level": {
      const active = activePath(target);
      const level = Number(args[1]);
      if (!active) return [`${name} has no career.`];
      if (!Number.isInteger(level) || level < 0 || level > MAX_CAREER_LEVEL) return ["Level must be 0 to 100."];
      active.path.level = level;
      active.path.quest = [];
      if (level >= MAX_CAREER_LEVEL && !active.path.master) grantMaster(target, actor);
      return done(`${name}: ${active.career} level ${level}.`, `Staff set your ${CAREERS[active.career].name} level to ${level}.`);
    }
    case "xp": {
      const active = activePath(target);
      const mode = (args[1] ?? "").toLowerCase();
      const amount = Number(args[2]);
      if (!active) return [`${name} has no career.`];
      if ((mode !== "set" && mode !== "add") || !Number.isInteger(amount)) return ["Usage: xp <set|add> <n>"];
      active.path.xp = Math.max(0, mode === "set" ? amount : active.path.xp + amount);
      return done(`${name}: ${active.path.xp} XP.`);
    }
    case "quest": {
      const active = activePath(target);
      const sub = (args[1] ?? "").toLowerCase();
      if (!active) return [`${name} has no career.`];
      if (sub === "complete") {
        if (active.path.level >= MAX_CAREER_LEVEL) return [`${name} has finished every quest.`];
        const number = active.path.level + 1;
        completeQuest(target, (args[2] ?? "").toLowerCase() !== "norewards");
        return done(`${name}: quest ${number} completed.`);
      }
      if (sub === "reset") {
        active.path.quest = [];
        return done(`${name}: current quest progress reset.`, "Staff reset your current quest.");
      }
      return ["Usage: quest complete [norewards] | quest reset"];
    }
    case "master": {
      const active = activePath(target);
      if (!active) return [`${name} has no career.`];
      if (active.path.master) return [`${name} is already a Master.`];
      grantMaster(target, actor);
      return done(`${name} is now a ${careerTitle(active.career, active.path.level, true)}.`);
    }
    case "unmaster": {
      const active = activePath(target);
      if (!active || !active.path.master) return [`${name} is not a Master.`];
      active.path.master = false;
      active.path.masterAt = 0;
      if (active.path.level >= MAX_CAREER_LEVEL) active.path.level = MAX_CAREER_LEVEL - 1;
      return done(`${name}'s Master title was removed (level ${active.path.level}).`, "Staff removed your Master title.");
    }
    case "points": {
      const sub = (args[1] ?? "info").toLowerCase();
      const pts = target.record.career.points;
      if (sub === "info") {
        return [`${name}: ${pointsAvailable(target)} career points free of ${pointsEarned(target)} (staff grants ${pts.bonus}); spent on SPECIAL ${JSON.stringify(pts.special)}, on perk points ${pts.perks}.`];
      }
      if (sub === "grant" || sub === "take") {
        const n = Number(args[2]);
        if (!Number.isInteger(n) || n < 1 || n > 100) return [`Usage: points ${sub} <1-100>`];
        pts.bonus += sub === "grant" ? n : -n;
        return done(`${name}: ${sub === "grant" ? "granted" : "took"} ${n} career point(s); ${pointsAvailable(target)} free.`, sub === "grant" ? `Staff granted you ${n} career point(s).` : undefined);
      }
      if (sub === "reset") {
        const what = refundPoints(target);
        return done(`${name}: career points refunded (${what}); ${pointsAvailable(target)} free.`, "Staff refunded your career points. Spend them again in the Careers tab.");
      }
      return ["Usage: points [info] | points grant <n> | points take <n> | points reset"];
    }
    case "perks": {
      applyPerks(target);
      return [`${name}: themed perks synced; this gamemode holds ${target.record.career.grantedPerks.map((f) => f.toString(16).toUpperCase().padStart(8, "0")).join(", ") || "none"}.`];
    }
    case "material": {
      const id = (args[1] ?? "").toLowerCase();
      const count = Number(args[2]);
      if (!MATERIALS[id]) return [`Unknown material. One of: ${Object.keys(MATERIALS).join(", ")}`];
      if (!Number.isInteger(count) || count === 0 || Math.abs(count) > 10000) return ["Count: a whole number, negative to take away."];
      if (count > 0) give(target, { item: { material: id, name: MATERIALS[id]!.name }, count });
      else {
        const left = Math.max(0, (target.record.materials[id] ?? 0) + count);
        if (left > 0) target.record.materials[id] = left;
        else delete target.record.materials[id];
      }
      return done(`${name}: ${MATERIALS[id]!.name} now ${target.record.materials[id] ?? 0}.`);
    }
    default:
      return [`Operations: ${ADMIN_USAGE}`];
  }
}

// ---------------------------------------------------------------------------------------------
// Client events and commands
// ---------------------------------------------------------------------------------------------

handleClient("cfrp:career:choose", 1000, (session, payload) => {
  const value = asObject(payload)?.["career"];
  if (typeof value === "string") choose(session, value.slice(0, 32));
});

handleClient("cfrp:career:craft", 500, (session, payload) => {
  const id = asId(asObject(payload)?.["recipeId"]);
  if (id) startCraft(session, id);
});

handleClient("cfrp:career:cancel", 500, (session) => endJob(session, "cancel"));

handleClient("cfrp:career:point", 600, (session, payload) => {
  const obj = asObject(payload);
  if (obj?.["kind"] === "perk") return spendPoint(session, { kind: "perk" });
  const stat = obj?.["stat"];
  if (obj?.["kind"] === "special" && typeof stat === "string" && (SPECIAL_STATS as readonly string[]).includes(stat)) spendPoint(session, { kind: "special", stat: stat as SpecialStat });
});

handleClient("cfrp:career:track", 500, (session, payload) => {
  const on = asObject(payload)?.["on"];
  if (typeof on !== "boolean") return;
  session.record.career.tracking = on;
  dirty(session);
  sendCareer(session);
});

handleClient("cfrp:career:deliver", 750, (session, payload) => {
  const key = asObject(payload)?.["key"];
  if (typeof key === "string" && /^(f:[0-9a-f]{1,8}|m:[a-z0-9_]{1,32})$/.test(key)) deliver(session, key);
});

// A new Wasteland level means new points to spend: refresh the CAREER tab.
Events.onLocal("cfrp:level:changed", (...args: unknown[]) => {
  const session = typeof args[0] === "number" ? getSessionById(args[0]) : null;
  if (session?.characterLoaded) sendCareer(session);
});

Events.onLocal("cfrp:downed", (...args: unknown[]) => {
  const session = typeof args[0] === "number" ? getSessionById(args[0]) : null;
  if (session) endJob(session, "ruined", "You went down.");
});

export function init(router: CommandRouter): void {
  router.register({
    name: "career",
    aliases: ["careers", "quest"],
    usage: "/career",
    description: "Open the Careers tab: your trade, current quest, recipes and materials.",
    category: "Activities",
    allowWhileCuffed: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (session) openCareerTab(session);
    },
  });

  router.register({
    name: "handover",
    usage: "/handover <id|name> <material> <count>",
    description: "Hand career materials (firewood, charcoal, ore...) to someone next to you.",
    category: "Activities",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const found = findPlayer(args[0]);
      if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      const other = getSession(found.player);
      const wanted = (args[1] ?? "").toLowerCase();
      const id = Object.keys(MATERIALS).find((m) => m === wanted || MATERIALS[m]!.name.toLowerCase().replace(/[^a-z]/g, "") === wanted.replace(/[^a-z]/g, ""));
      const count = Number(args[2]);
      if (!other || other.id === session.id) return chatTo(player, "Hand it to someone else.", CHAT_COLORS.warning);
      if (!id) return chatTo(player, `Materials: ${Object.keys(MATERIALS).join(", ")}`, CHAT_COLORS.warning);
      if (!Number.isInteger(count) || count < 1) return chatTo(player, "Usage: /handover <id|name> <material> <count>", CHAT_COLORS.warning);
      if (!isNear(player, found.player, 300)) return notify(player, "Stand next to them.", "warning");
      const busy = busyReason(session);
      if (busy) return notify(player, busy, "warning");
      const item = { material: id, name: MATERIALS[id]!.name };
      if (!take(session, { item, count })) return notify(player, `You don't have ${count}x ${item.name}.`, "warning");
      give(other, { item, count });
      dirty(session);
      dirty(other);
      notify(player, `Handed ${count}x ${item.name} to ${who(other)}.`, "success");
      notify(found.player, `${who(session)} handed you ${count}x ${item.name}.`, "success");
      audit("career", `${session.characterKey} handed ${count}x ${id} to ${other.characterKey}`);
      sendCareer(session);
      sendCareer(other);
    },
  });

  router.register({
    name: "reshape",
    usage: "/reshape <id|name> <fee> | /reshape accept | /reshape decline",
    description: "Tailors: offer a face reshape for a fee. Customers: accept or decline.",
    category: "Activities",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const first = (args[0] ?? "").toLowerCase();
      if (first === "accept" || first === "decline") return answerReshape(session, first === "accept");
      const found = findPlayer(args[0]);
      if ("error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      const fee = Number(args[1] ?? 0);
      if (!Number.isInteger(fee) || fee < 0 || fee > CAREER_PERKS.reshapeMaxFee) return chatTo(player, `Fee: 0 to ${CAREER_PERKS.reshapeMaxFee} caps.`, CHAT_COLORS.warning);
      offerReshape(session, found.player, fee);
    },
  });

  router.register({
    name: "careertop",
    usage: "/careertop <career>",
    description: "The top ten of a career.",
    category: "Activities",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: async ({ player, args }) => {
      const career = careerOf(args[0] ?? "");
      if (!career) return chatTo(player, `Usage: /careertop <${CAREER_IDS.join("|")}>`, CHAT_COLORS.warning);
      const saved = await careerLeaders(career, 20).catch(() => []);
      const merged = new Map(saved.map((l) => [l.key, l]));
      for (const s of allSessions()) {
        const active = activePath(s);
        if (active?.career === career) merged.set(s.characterKey, { key: s.characterKey, name: s.record.characterName, level: active.path.level, xp: active.path.xp, master: active.path.master });
      }
      const top = [...merged.values()].sort((a, b) => b.level - a.level || b.xp - a.xp).slice(0, 10);
      chatTo(player, `${CAREERS[career].name}: top ${top.length}`, CHAT_COLORS.amber);
      top.forEach((l, i) => chatTo(player, `${i + 1}. ${l.name}  ${careerTitle(career, l.level, l.master)}  L${l.level}  ${l.xp} XP`, CHAT_COLORS.amber));
    },
  });

  router.register({
    name: "acareer",
    usage: `/acareer <id|name> <${ADMIN_USAGE}>`,
    description: "Admin: view or change a player's career, level, XP, quest, Master title or materials.",
    category: "Admin",
    adminOnly: true,
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0]);
      if ("error" in found) return chatTo(player, `${found.error} Usage: /acareer <id|name> <${ADMIN_USAGE}>`, CHAT_COLORS.warning);
      const target = getSession(found.player);
      if (!target) return;
      for (const line of adminCareer(player.nickname, target, args.slice(1))) chatTo(player, line, CHAT_COLORS.admin, "Admin");
    },
  });
}

/** Console: `cfrp-career <serverId> <op> [args]`. */
export function consoleCareer(args: string[]): void {
  const id = Number(args[0]);
  const player = Number.isInteger(id) ? Player.getById(id) : null;
  const session = player ? getSession(player) : null;
  if (!session || !session.characterLoaded) return console.log(`usage: cfrp-career <serverId> <${ADMIN_USAGE}> (player must be in the world)`);
  for (const line of adminCareer("console", session, args.slice(1))) console.log(`[cfrp] ${line}`);
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

// ---- The career pick prompt ----
// A character without a career is shown the pick screen once they are in the world. On a first
// spawn the field guide opens first (server/guide.ts), so the pick waits until they close the
// terminal (or 45 s, whichever is first). Until a career is chosen a reminder toast and HUD
// objective come back every few minutes.
const PICK_DELAY_MS = 4000;
const PICK_AFTER_GUIDE_FALLBACK_MS = 45_000;
const PICK_REMINDER_MS = 3 * 60_000;
/** Session id -> waiting for the guide to close before showing the pick. */
const pickAfterGuide = new Map<number, ReturnType<typeof setTimeout>>();
const pickReminders = new Map<number, ReturnType<typeof setInterval>>();

function promptPick(id: number, key: string): void {
  const s = getSessionById(id);
  if (!s || !s.characterLoaded || s.characterKey !== key || s.record.career.active) return;
  notify(s.player, "Choose your career. It is yours for good, so choose well.", "warning");
  openCareerTab(s);
}

function clearPickPrompts(id: number): void {
  const t = pickAfterGuide.get(id);
  if (t !== undefined) clearTimeout(t);
  pickAfterGuide.delete(id);
  const r = pickReminders.get(id);
  if (r !== undefined) clearInterval(r);
  pickReminders.delete(id);
}

handleClient("cfrp:ui:closed", 300, (session) => {
  const waiting = pickAfterGuide.get(session.id);
  if (waiting === undefined) return;
  clearTimeout(waiting);
  pickAfterGuide.delete(session.id);
  const id = session.id;
  const key = session.characterKey;
  setTimeout(() => promptPick(id, key), 800);
});

addCharacterLoadedHook((session) => {
  if (!session.record.career) session.record.career = emptyCareer();
  applyPerks(session);
  const id = session.id;
  const key = session.characterKey;
  clearPickPrompts(id);
  if (session.record.career.active) return;
  if (!session.record.guideSeen) {
    // The guide opens on a first spawn; the pick follows when they close it.
    pickAfterGuide.set(id, setTimeout(() => {
      pickAfterGuide.delete(id);
      promptPick(id, key);
    }, PICK_AFTER_GUIDE_FALLBACK_MS));
  } else {
    setTimeout(() => promptPick(id, key), PICK_DELAY_MS);
  }
  pickReminders.set(id, setInterval(() => {
    const s = getSessionById(id);
    if (!s || !s.characterLoaded || s.characterKey !== key || s.record.career.active) {
      clearPickPrompts(id);
      return;
    }
    notify(s.player, "You haven't picked a career yet. Press F2 and open CAREER, or type /career.", "warning");
    hud(s, "objective", "Choose your career (F2, CAREER)", "added");
  }, PICK_REMINDER_MS));
});

addDisconnectHook((session) => {
  clearPickPrompts(session.id);
  endJob(session, "cancel");
  offers.delete(session.id);
  lastBenchXp.delete(session.id);
});

export function resendState(session: Session): void {
  if (session.characterLoaded) sendCareer(session);
}

export function start(): void {
  for (const node of NODES) {
    const location = resolveLocation(node.locationKey);
    if (location) placeLabel(location, `${node.name}\n[G] ${node.verb} (${CAREERS[node.career].noun}s)`, WORLD_COLORS.careerLabel, 900);
  }
  for (const station of STATIONS) {
    const location = resolveLocation(station.locationKey);
    if (location) placeLabel(location, `${station.name}\n[G] ${CAREERS[station.career].noun}s`, WORLD_COLORS.careerLabel, 700);
  }
}

export function stop(): void {
  for (const session of allSessions()) endJob(session, "cancel", "Server restart.");
  carcasses.clear();
  offers.clear();
  for (const label of placedLabels.splice(0)) label.destroy();
}
