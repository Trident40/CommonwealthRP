/**
 * Personal stash: a locker per character at the hubs (STASH.locations). Open the STASH tab of the
 * terminal (or /stash) while standing at one, and move items between what you carry and the
 * locker. The server takes the exact stack out of your game (condition, mods and custom name
 * included) before it goes in the locker, and gives it back the same way. Stored in MySQL
 * (cfrp_documents, kind "stash", one document per character).
 */
import { FORMS, STASH, WORLD_COLORS } from "../shared/config.js";
import type { StashDTO, StashItemDTO } from "../shared/types.js";
import { audit, getDoc, putDoc, resolveLocation } from "./database.js";
import { itemName } from "./itemnames.js";
import { asObject, getSession, handleClient, isNearLocation, notify, send, type Session } from "./players.js";
import type { CommandRouter } from "./index.js";

export interface StashEntry {
  form: number;
  count: number;
  condition: number;
  mods: number[];
  name: string | null;
}

interface StashDoc {
  owner: string;
  items: StashEntry[];
}

const CAPS = 0x0000000f;
const NEVER = new Set<number>([CAPS, FORMS.PIPBOY]);

export function keyOf(e: { form: number; condition: number; mods: number[]; name: string | null }): string {
  return `${e.form}:${Math.round(e.condition)}:${e.mods.join("-")}:${e.name ?? ""}`;
}

function stashOf(session: Session): StashDoc {
  const doc = getDoc<StashDoc>("stash", session.characterKey);
  if (doc && Array.isArray(doc.items)) return doc;
  return { owner: session.characterKey, items: [] };
}

/** Other places that open the stash (a rented room), each returning a label or null. */
const extraSpots: ((session: Session) => string | null)[] = [];
export function addStashSpot(check: (session: Session) => string | null): void {
  extraSpots.push(check);
}

/** Which locker the player stands at, if any. */
export function stashHere(session: Session): string | null {
  for (const check of extraSpots) {
    const at = check(session);
    if (at) return at;
  }
  for (const key of STASH.locations) {
    const loc = resolveLocation(key);
    if (loc && isNearLocation(session.player, loc, STASH.radius)) return key;
  }
  return null;
}

function worn(session: Session): Set<number> {
  const set = new Set<number>();
  try {
    for (const p of session.player.getOutfit() ?? []) set.add(p.form);
    const w = session.player.getWeapon();
    if (w?.form) set.add(w.form);
  } catch {
    /* not reported */
  }
  return set;
}

export function carried(session: Session): (StashEntry & { equipped: boolean })[] {
  const on = worn(session);
  let inv: { form: number; count: number; condition?: number; mods?: number[]; name?: string | null }[] = [];
  try {
    inv = session.player.getInventory() ?? [];
  } catch {
    inv = [];
  }
  return inv
    .filter((i) => i && i.count > 0 && !NEVER.has(i.form))
    .map((i) => ({ form: i.form, count: i.count, condition: i.condition ?? 100, mods: [...(i.mods ?? [])], name: i.name ?? null, equipped: on.has(i.form) }));
}

export function dto(e: StashEntry, equipped = false): StashItemDTO {
  return { key: keyOf(e), form: e.form, name: itemName(e.form, e.name), count: e.count, modded: e.mods.length > 0, equipped };
}

export function stashState(session: Session): StashDTO {
  const at = stashHere(session);
  const doc = stashOf(session);
  const total = doc.items.reduce((n, e) => n + e.count, 0);
  return {
    at: at ? at.replace(/^stash\./, "").replace(/(^|_)(\w)/g, (_, s: string, c: string) => (s ? " " : "") + c.toUpperCase()) : null,
    stash: doc.items.map((e) => dto(e)).sort((a, b) => a.name.localeCompare(b.name)),
    carried: at ? carried(session).map((e) => dto(e, e.equipped)).sort((a, b) => a.name.localeCompare(b.name)) : [],
    stacks: doc.items.length,
    items: total,
    maxStacks: STASH.maxStacks,
    maxItems: STASH.maxItems,
  };
}

export function sendStash(session: Session): void {
  send(session.player, "cfrp:stash", stashState(session));
}

function deposit(session: Session, key: string, want: number): void {
  const { player } = session;
  const stack = carried(session).find((e) => keyOf(e) === key);
  if (!stack) return notify(player, "You don't carry that any more.", "warning");
  if (stack.equipped) return notify(player, "Take it off (or holster it) first.", "warning");
  const count = Math.min(stack.count, Math.max(1, Math.floor(want)));
  const doc = stashOf(session);
  const total = doc.items.reduce((n, e) => n + e.count, 0);
  const existing = doc.items.find((e) => keyOf(e) === key);
  if (!existing && doc.items.length >= STASH.maxStacks) return notify(player, `Your stash is full (${STASH.maxStacks} different items).`, "warning");
  if (total + count > STASH.maxItems) return notify(player, `That would go over ${STASH.maxItems} items in your stash.`, "warning");
  let ok = false;
  try {
    ok = player.removeItem(stack.form, count, stack.condition, stack.mods, stack.name);
  } catch {
    ok = false;
  }
  if (!ok) return notify(player, "The game wouldn't let go of that item.", "warning");
  if (existing) existing.count += count;
  else doc.items.push({ form: stack.form, count, condition: stack.condition, mods: stack.mods, name: stack.name });
  putDoc("stash", session.characterKey, doc);
  audit("stash", `${session.characterKey} stored ${count}x ${itemName(stack.form, stack.name)} (${stack.form.toString(16)})`);
}

function withdraw(session: Session, key: string, want: number): void {
  const { player } = session;
  const doc = stashOf(session);
  const entry = doc.items.find((e) => keyOf(e) === key);
  if (!entry) return notify(player, "That isn't in your stash.", "warning");
  const count = Math.min(entry.count, Math.max(1, Math.floor(want)));
  // Take it out of the locker first: a stash is never paid out twice, even if the give fails.
  entry.count -= count;
  if (entry.count <= 0) doc.items.splice(doc.items.indexOf(entry), 1);
  putDoc("stash", session.characterKey, doc);
  let ok = false;
  try {
    ok = player.giveItem(entry.form, count, entry.condition, entry.mods, entry.name);
  } catch {
    ok = false;
  }
  if (!ok) {
    // Put it back.
    const back = doc.items.find((e) => keyOf(e) === key);
    if (back) back.count += count;
    else doc.items.push({ ...entry, count });
    putDoc("stash", session.characterKey, doc);
    return notify(player, "The game refused the item. It stays in your stash.", "warning");
  }
  audit("stash", `${session.characterKey} took ${count}x ${itemName(entry.form, entry.name)} (${entry.form.toString(16)})`);
}

/** Floating "STASH LOCKER" labels over each locker spot (moved by /setloc after a restart). */
export function start(): void {
  for (const key of STASH.locations) {
    const loc = resolveLocation(key);
    if (!loc) continue;
    try {
      TextLabel.create({ text: "Stash Locker\n/stash", position: new Vector3(loc.position.x, loc.position.y, loc.position.z), height: 40, color: WORLD_COLORS.careerLabel, range: 700, space: loc.space });
    } catch (error) {
      console.error(`[cfrp] stash label at ${key} not placed: ${String(error)}`);
    }
  }
}

export function init(router: CommandRouter): void {
  handleClient("cfrp:stash:move", 200, (session, payload) => {
    const data = asObject(payload);
    const key = typeof data?.["key"] === "string" ? data["key"].slice(0, 200) : "";
    const dir = data?.["dir"];
    const count = Number(data?.["count"]);
    if (!key || (dir !== "in" && dir !== "out") || !Number.isFinite(count) || count < 1) return;
    if (!stashHere(session)) {
      notify(session.player, "You're not at a stash locker.", "warning");
      return sendStash(session);
    }
    if (session.downed || session.cuffedBy !== null) return;
    if (dir === "in") deposit(session, key, count);
    else withdraw(session, key, count);
    sendStash(session);
  });

  router.register({
    name: "stash",
    aliases: ["locker"],
    usage: "/stash",
    description: "Open your stash locker (at a hub locker).",
    category: "General",
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      if (!stashHere(session)) {
        return notify(player, "Stash lockers are in Diamond City and Sanctuary. Stand next to one.", "info");
      }
      sendStash(session);
      send(player, "cfrp:ui:open", { tab: "stash" });
    },
  });
}
