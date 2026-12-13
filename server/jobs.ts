/**
 * Job boards: odd jobs for anyone, taken at a board (G) or from the JOBS tab of the terminal.
 *
 * The jobs themselves are data in shared/jobs.ts. This module runs them:
 *   delivery / route  a marker on the map for the next stop; reach it (with any goods) in time
 *   hunt              kills of the right kind (QUARRY groups) count, in the job's area if it has one
 *   collect           hand the goods in at a board; they go onto a hub trader's shelf (supplyVendor)
 *   hold              stay at the post; leaving it pauses the clock, the time limit does not pause
 *
 * Anti-farm: one job at a time, a cooldown per job per character (also after a fail or quit, so a
 * bad roll can't be re-rolled), at most JOB_ECONOMY.maxPerHour completions in any rolling hour,
 * and collect jobs always pay less than the goods would cost at a trader (checked on start).
 */
import { CHAT_COLORS, WORLD_COLORS } from "../shared/config.js";
import { QUARRY } from "../shared/careers.js";
import { BOARD_BY_ID, JOBS, JOB_BOARDS, JOB_BY_ID, JOB_ECONOMY, type JobBoardDefinition, type JobDefinition } from "../shared/jobs.js";
import type { ActiveJobDTO, JobOfferDTO, JobsStateDTO, WorldLocation } from "../shared/types.js";
import { VENDOR_ITEMS } from "../shared/vendors.js";
import { busyReason, addContextHandler, hasCaravanRun } from "./activities.js";
import { addCareerXp } from "./careers.js";
import { audit, markAccountDirty, resolveLocation } from "./database.js";
import {
  addDisconnectHook,
  asId,
  asObject,
  chatTo,
  factionOf,
  getSession,
  getSessionById,
  giveCaps,
  handleClient,
  isNearLocation,
  notifier,
  onlineLoadedSessions,
  pushProfile,
  send,
  toVector,
  type Session,
} from "./players.js";
import { supplyVendor } from "./vendors.js";
import { WASTELAND_XP, addWastelandXp } from "./levels.js";
import type { CommandRouter } from "./index.js";

/** Every notice from this module is a "job" toast (shared look, icon and sound). */
const notify = notifier("job");

const HOUR_MS = 60 * 60 * 1000;
const TICK_MS = JOB_ECONOMY.tickSeconds * 1000;

interface ActiveJob {
  def: JobDefinition;
  startedAt: number;
  /** Epoch ms; 0 = no time limit (collect). */
  deadline: number;
  /** delivery / route: index of the next stop. */
  stop: number;
  kills: number;
  heldMs: number;
  awayWarned: boolean;
  goodsWarned: boolean;
  blip: Blip | null;
  checkpoint: Checkpoint | null;
}

const active = new Map<number, ActiveJob>();
const boardLabels: TextLabel[] = [];
const boardBlips: Blip[] = [];
let ticker: Timeout | null = null;

// ---------------------------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------------------------

function boardLocation(board: JobBoardDefinition): WorldLocation | null {
  return resolveLocation(board.locationKey);
}

/** The board the player is standing at, if any. */
function boardAt(session: Session): JobBoardDefinition | null {
  for (const board of JOB_BOARDS) {
    const location = boardLocation(board);
    if (location && isNearLocation(session.player, location, board.radius)) return board;
  }
  return null;
}

function placeName(key: string): string {
  const tail = key.split(".").pop() ?? key;
  const known: Record<string, string> = {
    diamondcity: "Diamond City",
    redrocket: "Red Rocket",
    bunkerhill: "Bunker Hill",
    gn_bar: "Goodneighbor",
    bh_trader: "Bunker Hill",
    sanctuary_supply: "Sanctuary",
    dc_gate: "Market gate",
    dc_noodles: "Noodle stand",
    dc_upper: "Upper stands",
    dc_radio: "Radio booth",
    scrap_sanctuary: "Sanctuary scrap heaps",
    tree_sanctuary: "Sanctuary tree line",
    concord_speakeasy: "Concord speakeasy",
    tree_lexington: "Lexington",
    ore_quincy: "Quincy quarry",
  };
  if (known[tail]) return known[tail]!;
  if (key.startsWith("fence.")) return `${tail.charAt(0).toUpperCase()}${tail.slice(1)} fence`;
  return tail.replace(/(^|_)(\w)/g, (_m, sep: string, c: string) => `${sep ? " " : ""}${c.toUpperCase()}`);
}

function sideAllowed(session: Session, def: JobDefinition): boolean {
  if (def.factions && !def.factions.includes(session.record.faction)) return false;
  return !def.sides || def.sides.includes(factionOf(session).side);
}

/** Outlaw-only work is never advertised to anyone else. */
function visibleTo(session: Session, def: JobDefinition): boolean {
  if (def.sides && def.sides.length === 1 && def.sides[0] === "outlaw") return sideAllowed(session, def);
  return true;
}

function recentCompletions(session: Session, now = Date.now()): number[] {
  const log = session.record.jobLog.filter((t) => t > now - HOUR_MS);
  if (log.length !== session.record.jobLog.length) session.record.jobLog = log;
  return log;
}

function capResetSeconds(session: Session, now = Date.now()): number {
  const log = recentCompletions(session, now);
  if (log.length < JOB_ECONOMY.maxPerHour) return 0;
  return Math.max(1, Math.ceil((Math.min(...log) + HOUR_MS - now) / 1000));
}

function haveGoods(session: Session, def: JobDefinition): boolean {
  return (def.goods ?? []).every((g) => session.player.getItemCount(g.form) >= g.count);
}

function sideLabel(def: JobDefinition): string {
  if (!def.sides) return "";
  if (def.sides.length === 1 && def.sides[0] === "lawman") return "LAWMEN ONLY";
  if (def.sides.length === 1 && def.sides[0] === "outlaw") return "OUTLAWS ONLY";
  return "NOT FOR YOUR FACTION";
}

/** Why this character can't take the job right now, ignoring where they stand ("" = they can). */
function blockedReason(session: Session, def: JobDefinition, now = Date.now()): string {
  if (!sideAllowed(session, def)) return sideLabel(def);
  if (active.has(session.id)) return "JOB IN PROGRESS";
  const cooldown = (session.record.jobCooldowns[def.id] ?? 0) - now;
  if (cooldown > 0) return `COOLDOWN ${Math.ceil(cooldown / 60000)} MIN`;
  if (recentCompletions(session, now).length >= JOB_ECONOMY.maxPerHour) return "HOURLY LIMIT";
  return "";
}

// ---------------------------------------------------------------------------------------------
// State for the terminal
// ---------------------------------------------------------------------------------------------

function activeDTO(session: Session, job: ActiveJob): ActiveJobDTO {
  const { def } = job;
  const now = Date.now();
  let progressText = "";
  let progress = 0;
  let canTurnIn = false;
  switch (def.kind) {
    case "delivery": {
      const to = def.destinations?.[0] ?? "";
      const goods = (def.goods ?? []).map((g) => `${g.count} ${g.name}`).join(", ");
      progressText = `Deliver${goods ? ` ${goods}` : ""} to ${placeName(to)}`;
      break;
    }
    case "route": {
      const stops = def.destinations ?? [];
      progressText = `Stop ${Math.min(job.stop + 1, stops.length)} of ${stops.length}: ${placeName(stops[job.stop] ?? "")}`;
      progress = stops.length ? job.stop / stops.length : 0;
      break;
    }
    case "hunt": {
      const names = (def.quarry ?? []).map((id) => QUARRY.find((q) => q.id === id)?.plural ?? id).join(" / ");
      progressText = `${job.kills} / ${def.count ?? 1} ${names}${def.areaKey ? ` near ${placeName(def.areaKey)}` : ""}`;
      progress = job.kills / (def.count ?? 1);
      break;
    }
    case "collect": {
      canTurnIn = haveGoods(session, def);
      progressText = (def.goods ?? []).map((g) => `${Math.min(session.player.getItemCount(g.form), g.count)} / ${g.count} ${g.name}`).join(", ");
      progressText += canTurnIn ? ". Hand them in at a job board." : "";
      const need = (def.goods ?? []).reduce((n, g) => n + g.count, 0);
      const have = (def.goods ?? []).reduce((n, g) => n + Math.min(session.player.getItemCount(g.form), g.count), 0);
      progress = need ? have / need : 0;
      break;
    }
    case "hold": {
      const total = (def.holdSeconds ?? 60) * 1000;
      progressText = `${clock(job.heldMs)} of ${clock(total)} at ${placeName(def.destinations?.[0] ?? "")}`;
      progress = job.heldMs / total;
      break;
    }
  }
  return {
    id: def.id,
    name: def.name,
    kind: def.kind,
    progressText,
    progress: Math.max(0, Math.min(1, progress)),
    remainingSeconds: job.deadline ? Math.max(0, Math.ceil((job.deadline - now) / 1000)) : 0,
    canTurnIn,
  };
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function jobsState(session: Session): JobsStateDTO {
  const now = Date.now();
  const here = boardAt(session);
  const offers: JobOfferDTO[] = [];
  for (const def of JOBS) {
    if (!visibleTo(session, def)) continue;
    offers.push({
      id: def.id,
      name: def.name,
      category: def.category,
      kind: def.kind,
      description: def.description,
      pay: def.pay,
      minutes: def.minutes,
      timeLimitMinutes: def.timeLimitMinutes,
      boards: def.boards.map((b) => BOARD_BY_ID.get(b)?.name ?? b),
      goods: (def.goods ?? []).map((g) => ({ name: g.name, count: g.count, have: session.player.getItemCount(g.form) })),
      career: def.career ?? null,
      careerXp: def.careerXp ?? 0,
      cooldownSeconds: Math.max(0, Math.ceil(((session.record.jobCooldowns[def.id] ?? 0) - now) / 1000)),
      blocked: blockedReason(session, def, now),
      here: here !== null && def.boards.includes(here.id),
    });
  }
  const job = active.get(session.id);
  return {
    board: here?.name ?? null,
    boards: JOB_BOARDS.map((b) => ({ id: b.id, name: b.name, place: placeName(b.locationKey) })),
    offers,
    active: job ? activeDTO(session, job) : null,
    doneThisHour: recentCompletions(session, now).length,
    maxPerHour: JOB_ECONOMY.maxPerHour,
    capResetSeconds: capResetSeconds(session, now),
    totalJobs: session.record.stats.jobs,
  };
}

export function sendJobs(session: Session): void {
  send(session.player, "cfrp:jobs", jobsState(session));
}

function openJobs(session: Session): void {
  sendJobs(session);
  send(session.player, "cfrp:ui:open", { tab: "jobs" });
}

// ---------------------------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------------------------

function clearMarker(session: Session, job: ActiveJob): void {
  job.blip?.destroy();
  job.checkpoint?.destroy();
  job.blip = null;
  job.checkpoint = null;
  try {
    session.player.setMapWaypoint(null);
  } catch {
    /* gone */
  }
}

/** Points the player at the job's current target: the next stop, the post, or the hunting ground. */
function markTarget(session: Session, job: ActiveJob): void {
  clearMarker(session, job);
  const { def } = job;
  let key: string | null = null;
  let label = def.name;
  if (def.kind === "delivery" || def.kind === "route") {
    key = def.destinations?.[job.stop] ?? null;
    label = `${def.name}: ${placeName(key ?? "")}`;
  } else if (def.kind === "hold") key = def.destinations?.[0] ?? null;
  else if (def.kind === "hunt") key = def.areaKey ?? null;
  if (!key) return;
  const location = resolveLocation(key);
  if (!location) return;
  const at = toVector(location);
  const { player } = session;
  try {
    job.blip = Blip.create({ position: at, label: label.slice(0, 60), kind: "quest", space: location.space, player });
    if (def.kind !== "hunt") {
      job.checkpoint = Checkpoint.create({ position: at, radius: Math.min(def.arrivalRadius ?? 300, 400), color: WORLD_COLORS.jobCheckpoint, space: location.space, player });
    }
    player.setMapWaypoint(at);
  } catch (error) {
    console.error(`[cfrp] job ${def.id} marker: ${String(error)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Take, finish, fail
// ---------------------------------------------------------------------------------------------

function hudLine(session: Session, kind: "banner" | "objective", text: string, style: "started" | "completed" | "failed" | "added"): void {
  send(session.player, "cfrp:hud", { kind, text, style });
}

function takeJob(session: Session, jobId: string): void {
  const { player } = session;
  if (!session.characterLoaded) return;
  const def = JOB_BY_ID.get(jobId);
  if (!def || !visibleTo(session, def)) return notify(player, "There is no such job.", "warning");
  const busy = busyReason(session);
  if (busy) return notify(player, busy, "warning");
  if (hasCaravanRun(session.id)) return notify(player, "Finish your caravan contract first.", "warning");
  const blocked = blockedReason(session, def);
  if (blocked === "JOB IN PROGRESS") return notify(player, "Finish or quit your current job first (/job quit).", "warning");
  if (blocked === "HOURLY LIMIT") return notify(player, `You've done ${JOB_ECONOMY.maxPerHour} jobs this hour. The boards will have more in ${Math.ceil(capResetSeconds(session) / 60)} min.`, "warning");
  if (blocked) return notify(player, `${def.name}: ${blocked.toLowerCase()}.`, "warning");
  const board = boardAt(session);
  if (!board || !def.boards.includes(board.id)) {
    const where = def.boards.map((b) => BOARD_BY_ID.get(b)?.name ?? b).join(" or ");
    return notify(player, `Take this one at the ${where}.`, "warning");
  }
  if (def.kind === "delivery" && def.goods && !haveGoods(session, def)) {
    return notify(player, `Bring the goods with you: ${def.goods.map((g) => `${g.count} ${g.name}`).join(", ")}.`, "warning");
  }

  const now = Date.now();
  const job: ActiveJob = {
    def,
    startedAt: now,
    deadline: def.timeLimitMinutes > 0 ? now + def.timeLimitMinutes * 60 * 1000 : 0,
    stop: 0,
    kills: 0,
    heldMs: 0,
    awayWarned: false,
    goodsWarned: false,
    blip: null,
    checkpoint: null,
  };
  active.set(session.id, job);
  markTarget(session, job);
  audit("job", `${session.characterKey} took ${def.id} at ${board.id}`);
  hudLine(session, "objective", def.name, "added");
  const limit = def.timeLimitMinutes > 0 ? ` You have ${def.timeLimitMinutes} min.` : "";
  notify(player, `Job taken: ${def.name} (${def.pay} caps).${limit}${job.blip ? " Marker set on your map." : ""}`, "success");
  if (def.kind === "collect" && haveGoods(session, def)) notify(player, "You already have the goods: hand them in here (G or TURN IN).", "info");
  sendJobs(session);
}

function cleanup(session: Session): ActiveJob | null {
  const job = active.get(session.id);
  if (!job) return null;
  active.delete(session.id);
  clearMarker(session, job);
  return job;
}

function completeJob(session: Session): void {
  const job = active.get(session.id);
  if (!job) return;
  const { def } = job;
  const { player } = session;
  // Goods change hands first: if the game won't take them, the job isn't done.
  for (const g of def.goods ?? []) {
    if (player.getItemCount(g.form) < g.count) {
      if (!job.goodsWarned) notify(player, `You need ${g.count} ${g.name} to finish ${def.name}.`, "warning");
      job.goodsWarned = true;
      return;
    }
  }
  for (const g of def.goods ?? []) {
    if (!player.removeItem(g.form, g.count)) {
      notify(player, `Couldn't hand over the ${g.name}. Try again.`, "warning");
      return;
    }
  }
  cleanup(session);
  const now = Date.now();
  for (const g of def.goods ?? []) if (g.supplies) supplyVendor(g.supplies.vendorId, g.supplies.itemKey, g.count, "supply_job");
  giveCaps(session, def.pay);
  session.record.stats.jobs += 1;
  session.record.jobLog.push(now);
  session.record.jobCooldowns[def.id] = now + def.cooldownMinutes * 60 * 1000;
  let xp = "";
  if (def.career && def.careerXp && addCareerXp(session, def.career, def.careerXp)) xp = ` +${def.careerXp} career XP.`;
  markAccountDirty(session.accountId);
  audit("job", `${session.characterKey} completed ${def.id} for ${def.pay}`);
  hudLine(session, "objective", def.name, "completed");
  addWastelandXp(session, WASTELAND_XP.jobBase + Math.floor(def.pay / WASTELAND_XP.jobPayDivisor), `Job done: ${def.name}.`);
  notify(player, `Job done: ${def.name}. +${def.pay} caps.${xp}`, "success");
  const left = JOB_ECONOMY.maxPerHour - recentCompletions(session, now).length;
  if (left <= 1) notify(player, left === 1 ? "One more job this hour, then the boards dry up for a while." : "That's your lot for this hour. The boards will have more later.", "info");
  pushProfile(player);
  sendJobs(session);
}

/** Fail or quit: the job's cooldown still applies (half of it), so a bad roll can't be re-rolled. */
function failJob(session: Session, reason: string, quiet = false): void {
  const job = cleanup(session);
  if (!job) return;
  const { def } = job;
  session.record.jobCooldowns[def.id] = Date.now() + Math.ceil((def.cooldownMinutes * 60 * 1000) / 2);
  markAccountDirty(session.accountId);
  audit("job", `${session.characterKey} failed ${def.id}: ${reason}`);
  if (quiet) return;
  hudLine(session, "objective", def.name, "failed");
  notify(session.player, `Job failed: ${def.name}. ${reason}`, "danger");
  sendJobs(session);
}

function turnIn(session: Session): void {
  const job = active.get(session.id);
  if (!job) return notify(session.player, "You have no job to hand in.", "info");
  if (job.def.kind !== "collect") return notify(session.player, "This job finishes out in the world, not at the board.", "info");
  const board = boardAt(session);
  if (!board || !job.def.boards.includes(board.id)) {
    return notify(session.player, `Hand it in at the ${job.def.boards.map((b) => BOARD_BY_ID.get(b)?.name ?? b).join(" or ")}.`, "warning");
  }
  job.goodsWarned = false;
  completeJob(session);
}

// ---------------------------------------------------------------------------------------------
// The world: arrival, posts, kills
// ---------------------------------------------------------------------------------------------

function tick(): void {
  const now = Date.now();
  for (const [id, job] of active) {
    const session = getSessionById(id);
    if (!session || !session.characterLoaded) {
      active.delete(id);
      continue;
    }
    try {
      tickJob(session, job, now);
    } catch (error) {
      console.error(`[cfrp] job tick ${job.def.id}: ${String(error)}`);
    }
  }
}

function tickJob(session: Session, job: ActiveJob, now: number): void {
  const { def } = job;
  if (session.record.jailSecondsRemaining > 0) return failJob(session, "You were locked up.");
  if (job.deadline && now > job.deadline) return failJob(session, "You ran out of time.");
  if (session.downed) return;

  if (def.kind === "delivery" || def.kind === "route") {
    const key = def.destinations?.[job.stop];
    const location = key ? resolveLocation(key) : null;
    if (!location) return failJob(session, "That place isn't on the map yet. Tell staff.");
    if (!isNearLocation(session.player, location, def.arrivalRadius ?? 300)) return;
    const last = job.stop >= (def.destinations?.length ?? 1) - 1;
    if (last) return completeJob(session);
    job.stop += 1;
    notify(session.player, `${placeName(key ?? "")} checked. Next: ${placeName(def.destinations?.[job.stop] ?? "")}.`, "info");
    markTarget(session, job);
    sendJobs(session);
  } else if (def.kind === "hold") {
    const key = def.destinations?.[0];
    const location = key ? resolveLocation(key) : null;
    if (!location) return failJob(session, "That post isn't on the map yet. Tell staff.");
    if (isNearLocation(session.player, location, def.arrivalRadius ?? 300)) {
      if (job.heldMs === 0) notify(session.player, `On post. Stay here for ${clock((def.holdSeconds ?? 60) * 1000)}.`, "info");
      job.heldMs += TICK_MS;
      job.awayWarned = false;
      const total = (def.holdSeconds ?? 60) * 1000;
      send(session.player, "cfrp:progress", { id: "job", label: def.name, progress: Math.min(1, job.heldMs / total) });
      if (job.heldMs >= total) {
        send(session.player, "cfrp:progress", { id: "job", label: "", progress: -1 });
        return completeJob(session);
      }
    } else if (job.heldMs > 0 && !job.awayWarned) {
      job.awayWarned = true;
      send(session.player, "cfrp:progress", { id: "job", label: "", progress: -1 });
      notify(session.player, "You left your post: the shift clock is paused. Get back before time runs out.", "warning");
    }
  }
}

Events.on("npcDeath", (npc: Npc, killer: Player | null) => {
  if (!killer) return;
  const session = getSession(killer);
  const job = session ? active.get(session.id) : undefined;
  if (!session || !job || job.def.kind !== "hunt") return;
  const { def } = job;
  const id = (npc.editorId ?? "").toLowerCase();
  if (!id) return;
  const counts = (def.quarry ?? []).some((groupId) => {
    const group = QUARRY.find((q) => q.id === groupId);
    if (!group || group.exclude?.some((x) => id.includes(x))) return false;
    return group.match.some((x) => id.includes(x));
  });
  if (!counts) return;
  if (def.areaKey) {
    const area = resolveLocation(def.areaKey);
    if (area && !isNearLocation(killer, area, def.areaRadius ?? 5000)) {
      return notify(killer, `That one doesn't count: the bounty is for ${placeName(def.areaKey)}.`, "info");
    }
  }
  job.kills += 1;
  const need = def.count ?? 1;
  if (job.kills >= need) return completeJob(session);
  notify(killer, `${def.name}: ${job.kills} / ${need}.`, "info");
  sendJobs(session);
});

Events.onLocal("cfrp:downed", (...args: unknown[]) => {
  const session = typeof args[0] === "number" ? getSessionById(args[0]) : null;
  if (!session || !active.has(session.id)) return;
  const job = active.get(session.id)!;
  // Collect jobs aren't out in the field; everything else is lost when you go down.
  if (job.def.kind !== "collect") failJob(session, "You went down on the job.");
});

addDisconnectHook((session) => {
  if (active.has(session.id)) failJob(session, "You left.", true);
});

// ---------------------------------------------------------------------------------------------
// Client events, G key, commands
// ---------------------------------------------------------------------------------------------

handleClient("cfrp:job:take", 1000, (session, payload) => {
  const jobId = asId(asObject(payload)?.["jobId"]);
  if (jobId) takeJob(session, jobId);
});
handleClient("cfrp:job:quit", 1000, (session) => {
  if (active.has(session.id)) failJob(session, "You quit.");
});
handleClient("cfrp:job:turnin", 1000, (session) => turnIn(session));

export function resendState(session: Session): void {
  if (active.has(session.id)) sendJobs(session);
}

export function hasJob(sessionId: number): boolean {
  return active.has(sessionId);
}

export function init(router: CommandRouter): void {
  addContextHandler((session) => {
    const job = active.get(session.id);
    const board = boardAt(session);
    if (!board) return false;
    if (job && job.def.kind === "collect" && job.def.boards.includes(board.id) && haveGoods(session, job.def)) {
      turnIn(session);
      return true;
    }
    openJobs(session);
    return true;
  });

  router.register({
    name: "jobs",
    aliases: ["board"],
    usage: "/jobs",
    description: "Open the job board in your terminal (take jobs at a board: Diamond City, Goodneighbor, Bunker Hill, Sanctuary).",
    category: "Activities",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (session) openJobs(session);
    },
  });

  router.register({
    name: "job",
    usage: "/job [take <id>|quit|turnin|status]",
    description: "Take, quit or hand in a board job.",
    category: "Activities",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      const verb = (args[0] ?? "status").toLowerCase();
      if (verb === "take") {
        const id = asId((args[1] ?? "").toLowerCase());
        return id ? takeJob(session, id) : notify(player, "Usage: /job take <id>. /jobs lists them.", "info");
      }
      if (verb === "quit" || verb === "abandon") {
        if (!active.has(session.id)) return notify(player, "You have no job.", "info");
        return failJob(session, "You quit.");
      }
      if (verb === "turnin" || verb === "handin") return turnIn(session);
      const job = active.get(session.id);
      if (!job) {
        const state = jobsState(session);
        return chatTo(player, `No job. ${state.doneThisHour}/${state.maxPerHour} done this hour. ${state.board ? `You're at the ${state.board}: G to see its jobs.` : "Find a job board, or /jobs."}`, CHAT_COLORS.amber);
      }
      const dto = activeDTO(session, job);
      chatTo(player, `${job.def.name}: ${dto.progressText}${dto.remainingSeconds ? ` (${clock(dto.remainingSeconds * 1000)} left)` : ""}`, CHAT_COLORS.amber);
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

/** Collect jobs must pay less than the goods cost at a trader, or the boards become a money pump. */
function checkCollectBalance(): void {
  for (const def of JOBS) {
    if (def.kind !== "collect" && !(def.kind === "delivery" && def.goods)) continue;
    let cost = 0;
    let priced = true;
    for (const g of def.goods ?? []) {
      const item = VENDOR_ITEMS.find((i) => i.form === g.form);
      if (!item) {
        priced = false;
        continue;
      }
      cost += item.price * g.count;
    }
    if (!priced || cost === 0) continue;
    // Deliveries also pay for the walk, so only collect jobs are held under the ceiling.
    if (def.kind === "collect" && def.pay > cost * JOB_ECONOMY.collectCeiling) {
      console.warn(`[cfrp] JOB BALANCE: ${def.id} pays ${def.pay} caps for goods a trader sells for ${cost}. Lower its pay in shared/jobs.ts.`);
    }
  }
}

export function start(): void {
  checkCollectBalance();
  for (const board of JOB_BOARDS) {
    const location = boardLocation(board);
    if (!location) continue;
    try {
      const at = toVector(location);
      const label = TextLabel.create({ text: `${board.name}\n[G] Find work`, position: at, height: 60, color: WORLD_COLORS.jobLabel, range: 900, space: location.space });
      if (label) boardLabels.push(label);
      const blip = Blip.create({ position: at, label: board.name, kind: "custom", compass: false, map: true, space: location.space });
      if (blip) boardBlips.push(blip);
    } catch (error) {
      console.error(`[cfrp] job board ${board.id}: ${String(error)}`);
    }
  }
  ticker = setInterval(tick, TICK_MS);
  console.log(`[cfrp] job boards: ${JOB_BOARDS.length} boards, ${JOBS.length} jobs`);
}

export function stop(): void {
  if (ticker) clearInterval(ticker);
  ticker = null;
  for (const session of onlineLoadedSessions()) if (active.has(session.id)) failJob(session, "The server is restarting.", true);
  active.clear();
  for (const label of boardLabels.splice(0)) label.destroy();
  for (const blip of boardBlips.splice(0)) blip.destroy();
}
