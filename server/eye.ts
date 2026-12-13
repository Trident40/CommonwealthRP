/**
 * Commonwealth Frontier RP: the third eye.
 *
 * Hold ALT and an eye sits in the middle of the screen. It lights up over anything you can deal
 * with: a player, a trader, a fence (more kinds register through addEyeSpots / addEyeEntities).
 * Click while it is lit and this module answers with a menu of what you can do right now; the
 * pick comes back here and runs through the same code as the old keys and commands, so every
 * check (range, cuffs, staff) still applies.
 *
 *   client -> cfrp:eye:scan            what can light up near me      -> cfrp:eye:points
 *   client -> cfrp:eye:query           what can I do with this one    -> cfrp:eye:menu
 *   client -> cfrp:eye:pick            do it
 *   client -> cfrp:eye:lit             what the eye is on now         -> a game-drawn label on it
 *
 * The label on the target (name, kind, "click") is a TextLabel only that player sees
 * (server/worldtext.ts), so it is part of the game's frame and shows up in recordings.
 */
import { RANGES } from "../shared/config.js";
import type { EyeEntityDTO, EyeMenuDTO, EyeOptionDTO, EyeSpotDTO, InteractionAction } from "../shared/types.js";
import { allowedActions, performInteraction } from "./factions.js";
import { fenceNpcs, openFenceByNpc } from "./activities.js";
import { vendorByNpcId, vendorNpcs } from "./vendors.js";
import { who } from "./names.js";
import { asInt, asObject, asText, getSession, getSessionById, handleClient, isAdmin, notify, send, type Session } from "./players.js";
import { setEyeTarget } from "./worldtext.js";

/** How far the eye reaches for people and things. */
const EYE_RANGE = 1500;
/** Menus older than this are stale: aim again. */
const MENU_TTL_MS = 60_000;

/** One option the server will run when picked. */
interface EyeAction extends EyeOptionDTO {
  run: (session: Session, input: { amount?: number; reason?: string }) => string | null | void;
}

interface OpenMenu {
  token: number;
  at: number;
  actions: EyeAction[];
}

/** A provider of extra spots (job boards, stashes, workstations, placed props...). */
export interface EyeSpotProvider {
  /** Spots near the session to light up on. */
  spots(session: Session): EyeSpotDTO[];
  /** The menu for one of its spots, or null when the key is not one of its own. */
  menu(session: Session, key: string): { title: string; subtitle: string; actions: EyeAction[] } | null;
}

export type { EyeAction };

const spotProviders: EyeSpotProvider[] = [];
const openMenus = new Map<number, OpenMenu>();
/** The points last sent to each player: what their eye can be lit on. */
const lastPoints = new Map<number, { entities: EyeEntityDTO[]; spots: EyeSpotDTO[] }>();
/** When each player's eye last spoke (scan or lit); a label left without word is taken down. */
const lastHeard = new Map<number, number>();
/** The client scans every 2 s while ALT is held; this long without a word means it let go. */
const LABEL_TTL_MS = 6000;
let ttlTimer: ReturnType<typeof setInterval> | null = null;
let nextToken = 1;
let runCommand: ((player: Player, line: string) => unknown) | null = null;

export function addEyeSpots(provider: EyeSpotProvider): void {
  spotProviders.push(provider);
}

/** Runs a chat command as the player would type it, so its own checks apply. */
export function command(line: string): EyeAction["run"] {
  return (session, input) => {
    if (!runCommand) return "That is not available right now.";
    const full = line.replace("{amount}", String(input.amount ?? "")).replace("{reason}", (input.reason ?? "").replace(/[\r\n]/g, " "));
    void runCommand(session.player, full.trim());
    return null;
  };
}

// ---------------------------------------------------------------------------------------------
// Players
// ---------------------------------------------------------------------------------------------

const ACTION_LABELS: Record<InteractionAction, string> = {
  introduce: "Introduce yourself",
  show_id: "Show your papers",
  give_caps: "Give caps",
  frisk: "Frisk",
  cuff: "Cuff",
  uncuff: "Uncuff",
  arrest: "Arrest",
  confiscate: "Seize contraband",
  revive: "Revive (Stimpak)",
  rob: "Rob",
  post_bounty: "Post a bounty",
  gang_invite: "Invite to your gang",
};

function playerMenu(actor: Session, target: Session): { title: string; subtitle: string; actions: EyeAction[] } {
  const actions: EyeAction[] = [];
  for (const action of allowedActions(actor, target)) {
    actions.push({
      id: action,
      label: ACTION_LABELS[action],
      ...(action === "give_caps" ? { input: "amount" as const } : {}),
      ...(action === "post_bounty" ? { input: "amount_reason" as const } : {}),
      ...(action === "cuff" || action === "rob" || action === "arrest" || action === "confiscate" ? { tone: "danger" as const } : {}),
      run: (session, input) => performInteraction(session, target.player, action, input),
    });
  }
  // Introduce and papers first, then trade and a look, then the rest of the wheel.
  const at = Math.min(2, actions.length);
  actions.splice(
    at,
    0,
    { id: "trade", label: "Offer a trade", run: command(`/trade ${target.id}`) },
    { id: "examine", label: "Take a look at them", run: command(`/examine ${target.id}`) },
  );
  if (isAdmin(actor.player)) {
    const staff: [string, string, EyeOptionDTO["input"]?][] = [
      ["s_heal", `/heal ${target.id}`],
      ["s_arevive", `/arevive ${target.id}`],
      ["s_freeze", `/freeze ${target.id}`],
      ["s_bring", `/bring ${target.id}`],
      ["s_spectate", `/spectate ${target.id}`],
      ["s_warn", `/warn ${target.id} {reason}`, "reason"],
    ];
    const names: Record<string, string> = {
      s_heal: "STAFF: Heal",
      s_arevive: "STAFF: Revive",
      s_freeze: "STAFF: Freeze / unfreeze",
      s_bring: "STAFF: Bring to me",
      s_spectate: "STAFF: Spectate",
      s_warn: "STAFF: Warn",
    };
    for (const [id, line, input] of staff) {
      actions.push({ id, label: names[id] ?? id, tone: "staff", ...(input ? { input } : {}), run: command(line) });
    }
  }
  const state = [target.downed ? "DOWN" : "", target.cuffedBy !== null ? "CUFFED" : ""].filter(Boolean).join(" · ");
  return {
    title: who(target),
    subtitle: isAdmin(actor.player) ? `#${target.id}${state ? ` · ${state}` : ""}` : state || "Settler",
    actions,
  };
}

// ---------------------------------------------------------------------------------------------
// NPCs
// ---------------------------------------------------------------------------------------------

function npcMenu(actor: Session, npcId: number): { title: string; subtitle: string; actions: EyeAction[] } | null {
  const vendor = vendorByNpcId(npcId);
  if (vendor) {
    return {
      title: vendor.name,
      subtitle: `Trader · ${vendor.trade}`,
      actions: [{ id: "vendor", label: "Trade", run: (s) => vendor.open(s) }],
    };
  }
  const fence = fenceNpcs().find((f) => f.id === npcId);
  if (fence) {
    return {
      title: fence.name,
      subtitle: "Fence",
      actions: [{ id: "fence", label: "Talk business", run: (s) => openFenceByNpc(s, npcId) }],
    };
  }
  void actor;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------------------------

function points(session: Session): { entities: EyeEntityDTO[]; spots: EyeSpotDTO[] } {
  const me = session.player;
  const entities: EyeEntityDTO[] = [];
  for (const other of Player.getInRange(me, EYE_RANGE, { limit: 32 })) {
    const target = getSession(other);
    if (!target || !target.characterLoaded || target.id === session.id) continue;
    entities.push({ id: target.id, label: who(target), kind: "player" });
  }
  const here = me.position;
  for (const n of [...vendorNpcs(), ...fenceNpcs()]) {
    try {
      if (n.npc.position.distance(here) <= EYE_RANGE) entities.push({ id: n.id, label: n.name, kind: "npc" });
    } catch {
      /* despawned */
    }
  }
  const spots: EyeSpotDTO[] = [];
  for (const provider of spotProviders) {
    try {
      spots.push(...provider.spots(session).slice(0, 48));
    } catch (error) {
      console.error(`[cfrp] eye spots failed: ${String(error)}`);
    }
  }
  return { entities, spots: spots.slice(0, 96) };
}

function openMenu(session: Session, menu: { title: string; subtitle: string; actions: EyeAction[] }): void {
  if (menu.actions.length === 0) return notify(session.player, "Nothing you can do there right now.", "info");
  const token = nextToken++;
  openMenus.set(session.id, { token, at: Date.now(), actions: menu.actions });
  const dto: EyeMenuDTO = {
    token,
    title: menu.title,
    subtitle: menu.subtitle,
    options: menu.actions.map((a) => ({ id: a.id, label: a.label, ...(a.input ? { input: a.input } : {}), ...(a.tone ? { tone: a.tone } : {}), ...(a.placeholder ? { placeholder: a.placeholder } : {}) })),
  };
  send(session.player, "cfrp:eye:menu", dto);
}

function query(session: Session, payload: unknown): void {
  const data = asObject(payload);
  if (!data) return;
  if (data["kind"] === "entity") {
    const id = asInt(data["id"], 0, 1_000_000_000);
    if (id === null) return;
    const other = Player.getById(id);
    const target = other ? getSession(other) : null;
    if (target && target.characterLoaded && target.id !== session.id) {
      if (other!.position.distance(session.player.position) > RANGES.interactionScan) {
        return notify(session.player, "Get closer.", "info");
      }
      return openMenu(session, playerMenu(session, target));
    }
    const menu = npcMenu(session, id);
    if (menu) return openMenu(session, menu);
    return notify(session.player, "Nothing you can do there.", "info");
  }
  if (data["kind"] === "spot") {
    const key = asText(data["key"], 120);
    if (!key) return;
    for (const provider of spotProviders) {
      const menu = provider.menu(session, key);
      if (menu) return openMenu(session, menu);
    }
    notify(session.player, "Nothing you can do there.", "info");
  }
}

function pick(session: Session, payload: unknown): void {
  const data = asObject(payload);
  const open = openMenus.get(session.id);
  if (!data || !open) return;
  if (asInt(data["token"], 0, Number.MAX_SAFE_INTEGER) !== open.token || Date.now() - open.at > MENU_TTL_MS) {
    return notify(session.player, "That menu went stale. Look again.", "info");
  }
  const action = open.actions.find((a) => a.id === data["option"]);
  if (!action) return;
  openMenus.delete(session.id);
  const input: { amount?: number; reason?: string } = {};
  if (typeof data["amount"] === "number" && Number.isFinite(data["amount"])) input.amount = Math.floor(data["amount"]);
  const reason = asText(data["reason"], 200);
  if (reason) input.reason = reason;
  if (action.input === "reason" && !input.reason) return notify(session.player, "Give a reason.", "warning");
  try {
    const refused = action.run(session, input);
    if (typeof refused === "string" && refused) notify(session.player, refused, "warning");
  } catch (error) {
    console.error(`[cfrp] eye action ${action.id} failed: ${String(error)}`);
  }
}

const KIND_TEXT: Record<string, string> = { player: "PERSON", npc: "NPC" };

/** The eye landed on something (or nothing): put the game-drawn label on it for this player. */
function lit(session: Session, payload: unknown): void {
  lastHeard.set(session.id, Date.now());
  const data = asObject(payload);
  const pts = lastPoints.get(session.id);
  if (!data || !pts) return setEyeTarget(session, null);
  if (data["kind"] === "entity") {
    const id = asInt(data["id"], 0, 1_000_000_000);
    const e = id === null ? undefined : pts.entities.find((p) => p.id === id);
    if (!e) return setEyeTarget(session, null);
    let entity: Player | Npc | null = null;
    if (e.kind === "player") entity = Player.getById(e.id);
    else entity = [...vendorNpcs(), ...fenceNpcs()].find((n) => n.id === e.id)?.npc ?? null;
    if (!entity) return setEyeTarget(session, null);
    return setEyeTarget(session, { key: `e:${e.id}`, text: `( o )  ${e.label.slice(0, 60)}\n${KIND_TEXT[e.kind] ?? "?"}  -  CLICK OR E`, entity });
  }
  if (data["kind"] === "spot") {
    const key = asText(data["key"], 120);
    const spot = key ? pts.spots.find((s) => s.key === key) : undefined;
    if (!spot) return setEyeTarget(session, null);
    const here = session.player.getSpace();
    const space = here ? (here.interiorCell ? { interiorCell: here.interiorCell } : { worldSpace: here.worldSpace }) : undefined;
    return setEyeTarget(session, {
      key: `s:${spot.key}`,
      text: `( o )  ${spot.label.slice(0, 60)}\n${spot.kind.toUpperCase().slice(0, 24)}  -  CLICK OR E`,
      position: new Vector3(spot.x, spot.y, spot.z),
      ...(space ? { space } : {}),
    });
  }
  setEyeTarget(session, null);
}

function sweepLabels(): void {
  const now = Date.now();
  for (const [id, at] of lastHeard) {
    if (now - at < LABEL_TTL_MS) continue;
    lastHeard.delete(id);
    const session = getSessionById(id);
    if (session) setEyeTarget(session, null);
  }
}

export function init(run: (player: Player, line: string) => unknown): void {
  runCommand = run;
  handleClient("cfrp:eye:scan", 400, (session) => {
    const pts = points(session);
    lastPoints.set(session.id, pts);
    lastHeard.set(session.id, Date.now());
    send(session.player, "cfrp:eye:points", pts);
  });
  handleClient("cfrp:eye:lit", 60, lit);
  if (ttlTimer === null) ttlTimer = setInterval(sweepLabels, 2000);
  handleClient("cfrp:eye:query", 250, query);
  handleClient("cfrp:eye:pick", 250, pick);
}

export function forget(sessionId: number): void {
  openMenus.delete(sessionId);
  lastPoints.delete(sessionId);
  lastHeard.delete(sessionId);
}

export function stop(): void {
  if (ttlTimer !== null) clearInterval(ttlTimer);
  ttlTimer = null;
}
