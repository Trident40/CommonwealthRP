/**
 * Commonwealth Frontier RP: the third eye (hold ALT).
 *
 * While ALT is held an eye sits in the middle of the screen and you can still walk and look around.
 * Every tenth of a second we cast a ray from the camera through the middle; when it lands on someone or something the server
 * listed as reachable (cfrp:eye:points), the eye lights up and names it. Click (or press E) while
 * it is lit and the server answers with what you can do right now; the page shows that as a menu
 * with the mouse cursor until you pick, press Esc, click away, or let go of ALT.
 *
 * Fighting and the game's own activate are off while ALT is down, so the click never swings a
 * weapon or opens a door behind the menu.
 *
 * What the eye is lit on is told to the server (cfrp:eye:lit), which hangs a game-drawn label on it
 * (server/worldtext.ts): the name and "CLICK OR E" are part of the game's frame, so they show in
 * recordings. The page only draws the eye itself in the middle of the screen, and the menu.
 */
import type { EyeMenuDTO, EyePointsDTO } from "../shared/types.js";
import { closeEyeMenu, isChatOpen, isCharScreenActive, isEyeMenuOpen, isTerminalOpen, isWarnLocked, onCharScreen, onEyeAbort, onEyeInput, onEyeMenu, onServer, openEyeMenu, setEyeCursor, setOverlayReason, toPage, toServer } from "./ui.js";
import { isBleedingOut } from "./medical.js";

/** The first name Key.bind accepts wins (key names differ between builds). */
const ALT_CANDIDATES = ["alt", "lalt", "leftalt", "lmenu", "altleft", "left alt"] as const;
const SELECT_CANDIDATES = ["mouse1", "lbutton", "leftmouse", "mouseleft", "lmb", "mouse_left"] as const;
const SELECT_FALLBACK = "e";
/** How far the eye reaches from the camera (third person adds a few hundred units). */
const REACH = 900;
const TICK_MS = 100;
const RESCAN_MS = 2000;

type Lit = { kind: "entity"; id: number; label: string; what: string } | { kind: "spot"; key: string; label: string; what: string } | null;

let altKey: string | null = null;
let selectKey: string | null = null;
let held = false;
let lit: Lit = null;
let lastSentKey = "";
let points: EyePointsDTO = { entities: [], spots: [] };
let loop: number | null = null;
let lastScan = 0;
/** A query is out: open its answer only while the eye is still up. */
let awaitingMenu = 0;
const listeners: ((held: boolean) => void)[] = [];

export function isEyeHeld(): boolean {
  return held || isEyeMenuOpen();
}

/** index.ts: re-applies its control locks when the eye opens or closes. */
export function onEyeChange(listener: (held: boolean) => void): void {
  listeners.push(listener);
}

function changed(): void {
  for (const l of listeners) {
    try {
      l(isEyeHeld());
    } catch (error) {
      console.error(`[cfrp] eye listener failed: ${String(error)}`);
    }
  }
}

function blocked(): boolean {
  return isCharScreenActive() || isTerminalOpen() || isChatOpen() || isWarnLocked() || isBleedingOut();
}

/** At most this often to the server; the last change always goes, a moment later at worst. */
const LIT_MS = 150;
let litSentKey = "";
let litSentAt = 0;
let litTimer: number | null = null;

function sendLit(): void {
  const key = lit ? `${lit.kind}:${lit.kind === "entity" ? lit.id : lit.key}` : "";
  if (key === litSentKey) return;
  const wait = LIT_MS - (Date.now() - litSentAt);
  if (wait > 0) {
    if (litTimer === null)
      litTimer = setTimeout(() => {
        litTimer = null;
        sendLit();
      }, wait);
    return;
  }
  litSentKey = key;
  litSentAt = Date.now();
  if (!lit) toServer("cfrp:eye:lit", null);
  else if (lit.kind === "entity") toServer("cfrp:eye:lit", { kind: "entity", id: lit.id });
  else toServer("cfrp:eye:lit", { kind: "spot", key: lit.key });
}

function sendState(): void {
  sendLit();
  const key = lit ? `${lit.kind}:${lit.kind === "entity" ? lit.id : lit.key}:${lit.label}` : "";
  if (key === lastSentKey) return;
  lastSentKey = key;
  // The name and the hint are drawn by the game over the target now; the page shows only the eye.
  toPage("eye:state", { visible: true, lit: lit !== null, label: "", what: "" });
}

let selectWasDown = false;
/** Backup for the click: if the key binding is quiet, catch the press from the key's live state. */
function pollSelect(): void {
  if (!selectKey) return;
  let down = false;
  try {
    down = Key.isDown(selectKey);
  } catch {
    down = false;
  }
  if (down && !selectWasDown && Date.now() - lastSelectAt > 250) onSelect();
  selectWasDown = down;
}
let lastSelectAt = 0;

function aim(): void {
  if (!held) return;
  // ALT's release can be missed (Alt-Tab while loading, the game losing focus): if it isn't down
  // any more, close the eye so it never keeps fighting and activate switched off.
  if (!isEyeMenuOpen() && altKey !== null) {
    let down = true;
    try {
      down = Key.isDown(altKey);
    } catch {
      down = true;
    }
    if (!down) {
      stopEye();
      return;
    }
  }
  if (Date.now() - lastScan > RESCAN_MS) {
    lastScan = Date.now();
    toServer("cfrp:eye:scan", null);
  }
  let next: Lit = null;
  try {
    const hit = Camera.raycast(REACH);
    if (hit && hit.hit) {
      if (hit.entity !== null) {
        const e = points.entities.find((p) => p.id === hit.entity);
        if (e) next = { kind: "entity", id: e.id, label: e.label, what: e.kind === "player" ? "PERSON" : "NPC" };
      }
      if (!next) {
        let best = Infinity;
        for (const s of points.spots) {
          const dx = s.x - hit.position.x;
          const dy = s.y - hit.position.y;
          const dz = s.z - hit.position.z;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d <= s.r && d < best) {
            best = d;
            next = { kind: "spot", key: s.key, label: s.label, what: s.kind.toUpperCase() };
          }
        }
      }
    }
  } catch {
    next = null;
  }
  lit = next;
  sendState();
  pollSelect();
}

function startEye(): void {
  if (held || blocked()) return;
  held = true;
  lit = null;
  lastSentKey = "-";
  lastScan = Date.now();
  toServer("cfrp:eye:scan", null);
  setOverlayReason("eye", true);
  // The eye stays in the middle and the game keeps the mouse (so you can still walk and look).
  // The cursor shows only once a click opens the menu.
  setEyeCursor(false);
  sendState();
  if (loop === null) loop = setInterval(aim, TICK_MS);
  changed();
}

function stopEye(): void {
  if (!held && !isEyeMenuOpen()) return;
  held = false;
  lit = null;
  awaitingMenu = 0;
  if (loop !== null) clearInterval(loop);
  loop = null;
  lastSentKey = "";
  sendLit(); // takes the game-drawn label off (throttled, so it is never dropped)
  closeEyeMenu();
  setEyeCursor(false);
  toPage("eye:state", { visible: false, lit: false, label: "", what: "" });
  setOverlayReason("eye", false);
  changed();
}

function onAlt(_key: string, state: "down" | "up"): void {
  if (state === "down") startEye();
  else stopEye();
}

function onSelect(): void {
  if (!held || isEyeMenuOpen()) return;
  lastSelectAt = Date.now();
  if (!lit) return;
  awaitingMenu = Date.now();
  if (lit.kind === "entity") toServer("cfrp:eye:query", { kind: "entity", id: lit.id });
  else toServer("cfrp:eye:query", { kind: "spot", key: lit.key });
}

onServer("cfrp:eye:points", (p) => {
  if (!Array.isArray(p?.entities) || !Array.isArray(p.spots)) return;
  points = p;
});

onServer("cfrp:eye:menu", (menu: EyeMenuDTO) => {
  if (typeof menu?.token !== "number" || !Array.isArray(menu.options)) return;
  if (!held || awaitingMenu === 0 || Date.now() - awaitingMenu > 3000) return;
  awaitingMenu = 0;
  if (openEyeMenu(menu)) changed();
});

// The page holds the keyboard while the eye is up, so ALT's release reaches the page, which reports
// it (ui:eye:release). A closed menu (pick, Esc, click away) leaves the eye up while ALT is down.
onEyeMenu((open) => {
  if (open) return;
  setTimeout(() => {
    // The game has the keyboard back now: carry on only if ALT is still down.
    let down = false;
    try {
      down = held && altKey !== null && Key.isDown(altKey);
    } catch {
      down = false;
    }
    if (!down) {
      stopEye();
      return;
    }
    lastSentKey = "-";
    sendState();
    changed();
  }, 80);
});

onEyeInput((input) => {
  if (input.kind === "release") {
    stopEye();
    return;
  }
  if (!held) return;
  if (input.kind === "aim") return;
  aim();
  onSelect();
});

onEyeAbort(() => stopEye());

onCharScreen((active) => {
  if (active) stopEye();
});

function bindFirst(candidates: readonly string[], state: "down" | "both", handler: (key: string, state: "down" | "up") => void): string | null {
  for (const name of candidates) {
    try {
      if (Key.bind(name, state, handler)) return name;
    } catch {
      /* not a key name in this build */
    }
  }
  return null;
}

altKey = bindFirst(ALT_CANDIDATES, "both", onAlt);
selectKey = bindFirst(SELECT_CANDIDATES, "down", onSelect);
let fallbackBound = false;
try {
  fallbackBound = Key.bind(SELECT_FALLBACK, "down", onSelect);
} catch {
  fallbackBound = false;
}
console.log(`[cfrp] third eye: hold ${altKey ?? "(no ALT key found)"}, select with ${selectKey ?? "(no mouse key)"}${fallbackBound ? " or E" : ""}`);

Events.on("resourceStop", () => {
  if (altKey) Key.unbind(altKey, "both", onAlt);
  if (selectKey) Key.unbind(selectKey, "down", onSelect);
  if (fallbackBound) Key.unbind(SELECT_FALLBACK, "down", onSelect);
});
