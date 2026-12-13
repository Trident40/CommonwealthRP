/**
 * Rentable rooms in Diamond City (ROOMS.list). /rooms lists them, /rent <room> [days] standing at
 * one rents it by the real day (paid up front, up to ROOMS.maxDays), /room shows yours and extends
 * it. A room is yours alone: inside it your stash opens and /rest counts as a bed. When the rent
 * runs out the room goes back on the market; your stash is untouched. Stored in MySQL
 * (cfrp_documents, kind "room", one per room); every payment is in the audit log.
 */
import { CHAT_COLORS, ROOMS } from "../shared/config.js";
import { audit, getDoc, putDoc, deleteDoc, resolveLocation } from "./database.js";
import { addRestSpot } from "./needs.js";
import { addCharacterLoadedHook, chatTo, findPlayer, getCaps, getSession, isNearLocation, notify, takeCaps, type Session } from "./players.js";
import { addStashSpot } from "./stash.js";
import type { CommandRouter } from "./index.js";

interface RoomDoc {
  room: string;
  owner: string;
  ownerName: string;
  paidUntil: number;
}

const DAY = 86_400_000;
type RoomDef = (typeof ROOMS.list)[number];

function lease(room: RoomDef): RoomDoc | null {
  const doc = getDoc<RoomDoc>("room", room.id);
  if (!doc || typeof doc.owner !== "string") return null;
  if (doc.paidUntil <= Date.now()) {
    deleteDoc("room", room.id);
    audit("rent", `${room.name} lease of ${doc.owner} (${doc.ownerName}) ran out`);
    return null;
  }
  return doc;
}

function roomOf(session: Session): { room: RoomDef; doc: RoomDoc } | null {
  for (const room of ROOMS.list) {
    const doc = lease(room);
    if (doc && doc.owner === session.characterKey) return { room, doc };
  }
  return null;
}

function roomHere(session: Session): RoomDef | null {
  for (const room of ROOMS.list) {
    const loc = resolveLocation(room.locationKey);
    if (loc && isNearLocation(session.player, loc, ROOMS.radius)) return room;
  }
  return null;
}

/** The player's rented room (any distance), for /track. */
export function myRoom(session: Session): { name: string; locationKey: string } | null {
  const mine = roomOf(session);
  return mine ? { name: mine.room.name, locationKey: mine.room.locationKey } : null;
}

/** The player's own rented room, if they stand in it. */
export function inOwnRoom(session: Session): RoomDef | null {
  const mine = roomOf(session);
  if (!mine) return null;
  const loc = resolveLocation(mine.room.locationKey);
  return loc && isNearLocation(session.player, loc, ROOMS.radius) ? mine.room : null;
}

function left(until: number): string {
  const ms = until - Date.now();
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / 3_600_000);
  return d > 0 ? `${d} d ${h} h` : `${h} h ${Math.floor((ms % 3_600_000) / 60_000)} min`;
}

function findRoom(raw: string | undefined): RoomDef | null {
  if (!raw) return null;
  const q = raw.toLowerCase();
  return ROOMS.list.find((r) => r.id === q) ?? ROOMS.list.find((_r, i) => String(i + 1) === q) ?? null;
}

function pay(session: Session, room: RoomDef, days: number, doc: RoomDoc | null): void {
  const { player } = session;
  const already = doc ? Math.max(0, doc.paidUntil - Date.now()) : 0;
  const maxMore = Math.floor((ROOMS.maxDays * DAY - already) / DAY);
  if (maxMore < 1) return notify(player, `You've paid the most ahead you can (${ROOMS.maxDays} days).`, "info");
  const n = Math.min(maxMore, days);
  const cost = n * room.pricePerDay;
  if (getCaps(session) < cost) return notify(player, `${n} day(s) cost ${cost} caps. You have ${getCaps(session)}.`, "warning", "money");
  if (!takeCaps(session, cost)) return notify(player, "Payment failed.", "warning");
  const until = (doc ? doc.paidUntil : Date.now()) + n * DAY;
  putDoc("room", room.id, { room: room.id, owner: session.characterKey, ownerName: session.record.characterName, paidUntil: until });
  audit("rent", `${session.characterKey} (${session.record.characterName}) paid ${cost} caps for ${n} day(s) of ${room.name}`);
  notify(player, `${room.name} is yours for ${left(until)}. Paid ${cost} caps. Your stash opens here and /rest counts as a bed.`, "success", "money");
}

export function init(router: CommandRouter): void {
  addStashSpot((session) => (inOwnRoom(session) ? "Your Room" : null));
  addRestSpot((session) => inOwnRoom(session) !== null);

  addCharacterLoadedHook((session) => {
    const mine = roomOf(session);
    if (mine && mine.doc.paidUntil - Date.now() < ROOMS.remindDays * DAY) {
      setTimeout(() => notify(session.player, `Your rent on ${mine.room.name} runs out in ${left(mine.doc.paidUntil)}. /room extend <days> at the room.`, "warning", "money"), 8000);
    }
  });

  router.register({
    name: "rooms",
    usage: "/rooms",
    description: "Rooms for rent in Diamond City.",
    category: "General",
    handler: ({ player }) => {
      ROOMS.list.forEach((room, i) => {
        const doc = lease(room);
        chatTo(player, `${i + 1}. ${room.name}: ${room.pricePerDay} caps/day · ${doc ? `taken (${left(doc.paidUntil)} left)` : "FREE"}`, doc ? CHAT_COLORS.system : CHAT_COLORS.amber);
      });
      chatTo(player, "Stand at a free room and /rent <number> [days].", CHAT_COLORS.system);
    },
  });

  router.register({
    name: "rent",
    usage: "/rent <room number> [days]",
    description: "Rent the room you stand at (paid by the day, up front).",
    category: "General",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      const room = findRoom(args[0]) ?? roomHere(session);
      if (!room) return notify(player, "Which room? /rooms lists them.", "info");
      const loc = resolveLocation(room.locationKey);
      if (!loc || !isNearLocation(player, loc, ROOMS.radius)) return notify(player, `Go to ${room.name} to rent it.`, "info");
      const days = Math.max(1, Math.min(ROOMS.maxDays, Math.floor(Number(args[1] ?? 1)) || 1));
      const doc = lease(room);
      if (doc && doc.owner !== session.characterKey) return notify(player, `${room.name} is taken for another ${left(doc.paidUntil)}.`, "warning");
      const mine = roomOf(session);
      if (mine && mine.room.id !== room.id) return notify(player, `You already rent ${mine.room.name}. /unrent it first.`, "warning");
      pay(session, room, days, doc);
    },
  });

  router.register({
    name: "room",
    usage: "/room [extend <days>]",
    description: "Your rented room: where, how long, extend it.",
    category: "General",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      const mine = roomOf(session);
      if (!mine) return notify(player, "You don't rent a room. /rooms lists them.", "info");
      if ((args[0] ?? "").toLowerCase() === "extend") {
        const loc = resolveLocation(mine.room.locationKey);
        if (!loc || !isNearLocation(player, loc, ROOMS.radius)) return notify(player, "Pay the landlord at the room.", "info");
        return pay(session, mine.room, Math.max(1, Math.floor(Number(args[1] ?? 1)) || 1), mine.doc);
      }
      notify(player, `${mine.room.name}: ${left(mine.doc.paidUntil)} left. ${mine.room.pricePerDay} caps/day; /room extend <days>.`, "info", "money");
    },
  });

  router.register({
    name: "unrent",
    usage: "/unrent",
    description: "Give up your room (no refund).",
    category: "General",
    handler: ({ player }) => {
      const session = getSession(player);
      const mine = session ? roomOf(session) : null;
      if (!session || !mine) return notify(player, "You don't rent a room.", "info");
      deleteDoc("room", mine.room.id);
      audit("rent", `${session.characterKey} gave up ${mine.room.name}`);
      notify(player, `You moved out of ${mine.room.name}.`, "info");
    },
  });

  router.register({
    name: "aroom",
    usage: "/aroom <room number> free | give <player> <days>",
    description: "Admin: free a room or hand one to a player.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const room = findRoom(args[0]);
      if (!room) return notify(player, "Room number from /rooms.", "warning", "admin");
      const op = (args[1] ?? "").toLowerCase();
      if (op === "free") {
        deleteDoc("room", room.id);
        audit("admin", `${player.nickname} freed ${room.name}`);
        return notify(player, `${room.name} is free.`, "success", "admin");
      }
      if (op === "give") {
        const found = findPlayer(args[2]);
        if ("error" in found) return notify(player, found.error, "warning", "admin");
        const target = getSession(found.player);
        if (!target?.characterLoaded) return notify(player, "They aren't in the world.", "warning", "admin");
        const days = Math.max(1, Math.min(ROOMS.maxDays, Math.floor(Number(args[3] ?? 7)) || 7));
        putDoc("room", room.id, { room: room.id, owner: target.characterKey, ownerName: target.record.characterName, paidUntil: Date.now() + days * DAY });
        audit("admin", `${player.nickname} gave ${room.name} to ${target.characterKey} for ${days} day(s)`);
        notify(target.player, `Staff gave you ${room.name} for ${days} day(s).`, "success", "admin");
        return notify(player, "Done.", "success", "admin");
      }
      notify(player, "Usage: /aroom <room number> free | give <player> <days>", "warning", "admin");
    },
  });
}
