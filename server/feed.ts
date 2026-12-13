/**
 * Arrivals feed: a few small lines in the far top-right corner when a new settler is made, someone
 * comes into the Commonwealth, or someone leaves. Players see a last name only; staff see the full
 * character name and the server id. Events are gathered for a moment and sent as one batch, so a
 * busy server (a restart, 200 people) sends one message per player, not hundreds.
 */
import { FEED } from "../shared/config.js";
import type { FeedLineDTO } from "../shared/types.js";
import { isStaff } from "./database.js";
import { knows } from "./names.js";
import { addCharacterLoadedHook, addDisconnectHook, onlineLoadedSessions, send, type Session } from "./players.js";

interface Pending {
  kind: FeedLineDTO["kind"];
  full: string;
  last: string;
  serverId: number;
  /** Who knows this character by name, decided while they're still here (a leaver is gone by the flush). */
  knownBy: Set<number>;
}

const queue: Pending[] = [];
/** Characters entering the world for the first time: their arrival reads "new settler". */
const fresh = new Set<number>();
let flushTimer: Timeout | null = null;

function lastName(full: string): string {
  const parts = full.trim().split(/\s+/);
  return parts[parts.length - 1] || full;
}

function push(kind: Pending["kind"], session: Session): void {
  if (!FEED.enabled || !session.characterLoaded) return;
  const full = session.record.characterName;
  const knownBy = new Set<number>();
  for (const v of onlineLoadedSessions()) if (v.id !== session.id && knows(v, session)) knownBy.add(v.id);
  queue.push({ kind, full, last: lastName(full), serverId: session.id, knownBy });
  if (queue.length > 200) queue.splice(0, queue.length - 200);
  if (flushTimer === null) flushTimer = setTimeout(flush, FEED.batchMs);
}

function flush(): void {
  flushTimer = null;
  if (queue.length === 0) return;
  const batch = queue.splice(0, queue.length);
  const shown = batch.slice(-FEED.maxPerBatch);
  const more = batch.length - shown.length;
  for (const viewer of onlineLoadedSessions()) {
    const staff = isStaff(viewer.accountId, viewer.player.discordId);
    const lines: FeedLineDTO[] = shown
      .filter((p) => p.serverId !== viewer.id || p.kind === "leave")
      // Staff: full name and id. Players: the name only if they know the person, else "a settler".
      .map((p) => ({ kind: p.kind, name: staff || p.knownBy.has(viewer.id) ? p.full : "", serverId: staff ? p.serverId : null }));
    if (more > 0) lines.unshift({ kind: "more", name: String(more), serverId: null });
    if (lines.length > 0) send(viewer.player, "cfrp:feed", { lines });
  }
}

/** characters.ts: this character is entering the world for the very first time. */
export function markNewSettler(session: Session): void {
  fresh.add(session.id);
}

addCharacterLoadedHook((session) => {
  const isNew = fresh.delete(session.id);
  push(isNew ? "new" : "join", session);
});

addDisconnectHook((session) => {
  fresh.delete(session.id);
  push("leave", session);
});
