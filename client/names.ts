/**
 * Name recognition, client side (server/names.ts decides). The game's nametag shows one text for
 * everyone ("Stranger"), so for the players this player knows, their real name is drawn as a line
 * above the nametag. Other modules that put a line there (SPEAKING, RADIO, ID shown) go through
 * showLine/restoreLine so the name comes back afterwards and is kept beside theirs.
 */
import { onCharScreen, onServer } from "./ui.js";

const NAME_COLOR = 0xffd8ffe2;
const known = new Map<number, string>();
const busy = new Map<number, number>(); // id -> timer that hands the line back to the name

function draw(id: number): void {
  try {
    const name = known.get(id);
    if (name) Nametags.setLabel(id, name, 0, NAME_COLOR);
    else Nametags.clearLabel(id);
  } catch {
    /* not in the world */
  }
}

/** The name this player knows that player by, or null. */
export function knownName(id: number): string | null {
  return known.get(id) ?? null;
}

/** Puts a line over someone's nametag (with their name in front when known); durationMs 0 holds it. */
export function showLine(id: number, text: string, durationMs: number, color: number): void {
  const old = busy.get(id);
  if (old !== undefined) clearTimeout(old);
  busy.delete(id);
  const name = known.get(id);
  const full = name && !text.includes(name) ? `${name} · ${text}` : text;
  try {
    Nametags.setLabel(id, full, durationMs, color);
  } catch {
    return;
  }
  if (durationMs > 0) {
    busy.set(
      id,
      setTimeout(() => {
        busy.delete(id);
        draw(id);
      }, durationMs + 50),
    );
  }
}

/** Takes another module's line off and puts the name back. */
export function restoreLine(id: number): void {
  const old = busy.get(id);
  if (old !== undefined) clearTimeout(old);
  busy.delete(id);
  draw(id);
}

/** After a clearLabels: every known name again. */
export function redrawNames(): void {
  for (const id of known.keys()) draw(id);
}

onServer("cfrp:names", (payload) => {
  if (!Array.isArray(payload?.known)) return;
  const next = new Map<number, string>();
  for (const k of payload.known) if (k && typeof k.id === "number" && typeof k.name === "string") next.set(k.id, k.name.slice(0, 60));
  for (const id of known.keys()) if (!next.has(id)) {
    known.delete(id);
    if (!busy.has(id)) draw(id);
  }
  for (const [id, name] of next) {
    const changed = known.get(id) !== name;
    known.set(id, name);
    if (changed && !busy.has(id)) draw(id);
  }
});

onCharScreen((active) => {
  if (!active) return;
  for (const t of busy.values()) clearTimeout(t);
  busy.clear();
  known.clear();
});
