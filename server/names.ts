/**
 * Name recognition: every character is a "Stranger" to everyone else until they introduce
 * themselves (/introduce, the interaction wheel, or showing their papers). Who knows whom is kept
 * per character in MySQL (cfrp_documents, kind "known": one document per character listing the
 * characters it knows), so it lasts across sessions.
 *
 * How names reach the screen: text meant for other players carries a token for the named player
 * (who(player) -> "⟦n:12⟧") instead of the name. players.ts send() and chatTo() swap every token for
 * what that one recipient knows them as just before it leaves the server. So a line said in local
 * chat reads "Piper Wright says: ..." to her friends and "Stranger says: ..." to everyone else.
 *
 * Exceptions: OOC chat always shows real names; staff see every real name; you always know
 * yourself; members of the same lawman faction, and of the same gang, know each other (NAMES).
 * The game's own nametag is one text for everyone, so it reads "Stranger"; players who know
 * someone get the real name as a line above it (client/names.ts).
 */
import { NAMES } from "../shared/config.js";
import { getDoc, isStaff, putDoc } from "./database.js";
import type { Session } from "./players.js";

/** Hooks players.ts hands in (no import cycle at load). */
let lookup: { byId(id: number): Session | null; all(): Session[]; faction(s: Session): { side: string; id?: string }; gang(s: Session): { id: string } | null } | null = null;

export function setNameLookup(l: NonNullable<typeof lookup>): void {
  lookup = l;
}

const TOKEN = /⟦n:(\d+)⟧/g;
const known = new Map<string, Set<string>>();

function setOf(characterKey: string): Set<string> {
  let s = known.get(characterKey);
  if (!s) {
    const doc = getDoc<{ keys: string[] }>("known", characterKey);
    s = new Set(Array.isArray(doc?.keys) ? doc!.keys.filter((k) => typeof k === "string") : []);
    known.set(characterKey, s);
  }
  return s;
}

function viewerIsStaff(viewer: Session): boolean {
  return isStaff(viewer.accountId, viewer.player.discordId);
}

/** Whether this viewer knows that character's name. */
export function knows(viewer: Session, target: Session): boolean {
  if (!NAMES.enabled) return true;
  if (viewer.id === target.id || viewer.characterKey === target.characterKey) return true;
  if (viewerIsStaff(viewer)) return true;
  if (setOf(viewer.characterKey).has(target.characterKey)) return true;
  if (lookup) {
    if (NAMES.factionMembersKnowEachOther) {
      const a = lookup.faction(viewer);
      const b = lookup.faction(target);
      if (a.side === "lawman" && viewer.record.faction === target.record.faction && b.side === "lawman") return true;
    }
    if (NAMES.gangMembersKnowEachOther) {
      const a = lookup.gang(viewer);
      const b = lookup.gang(target);
      if (a && b && a.id === b.id) return true;
    }
  }
  return false;
}

/** What this viewer calls that character. */
export function nameFor(viewer: Session | null, target: Session): string {
  if (!viewer || knows(viewer, target)) return target.record.characterName;
  return NAMES.strangerLabel;
}

/** A name placeholder for text other players will read; swapped per recipient on the way out. */
export function who(target: Session | null, fallback = "someone"): string {
  if (!target) return fallback;
  if (!NAMES.enabled) return target.record.characterName;
  return `⟦n:${target.id}⟧`;
}

/** Swaps every name token in text (or a JSON string) for what the viewer knows. */
export function resolveNames(text: string, viewer: Session | null): string {
  if (text.indexOf("⟦n:") < 0) return text;
  return text.replace(TOKEN, (_m, id: string) => {
    const target = lookup?.byId(Number(id)) ?? null;
    if (!target) return NAMES.strangerLabel;
    return nameFor(viewer, target);
  });
}

/** Teaches viewer that target's name. Returns false if they already knew it. */
export function learn(viewer: Session, target: Session): boolean {
  if (viewer.characterKey === target.characterKey) return false;
  const s = setOf(viewer.characterKey);
  if (s.has(target.characterKey)) return false;
  s.add(target.characterKey);
  if (s.size > NAMES.maxKnown) {
    const first = s.values().next().value;
    if (first !== undefined) s.delete(first);
  }
  putDoc("known", viewer.characterKey, { keys: [...s] });
  return true;
}

/** For one viewer: the server ids of players present whose names they know (client nametag lines). */
export function knownPresent(viewer: Session): { id: number; name: string }[] {
  if (!lookup || !NAMES.enabled) return [];
  return lookup
    .all()
    .filter((t) => t.id !== viewer.id && t.characterLoaded && knows(viewer, t))
    .map((t) => ({ id: t.id, name: t.record.characterName }));
}

/** Drops the cache for a character that was deleted or renamed by staff. */
export function forgetCharacter(characterKey: string): void {
  known.delete(characterKey);
}
