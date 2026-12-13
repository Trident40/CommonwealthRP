/**
 * The custom HUD: health, action points, radiation, the weapon in hand with its ammo, and status
 * chips, drawn by the page (ui/hud.css) in place of the game's own meters.
 *
 *  - The game's health meter (LeftMeters_mc) and action point / ammo meter (RightMeters_mc) are
 *    hidden with Hud.setElementVisible; the compass, crosshair, enemy health and notifications stay
 *    native, so quest markers and prompts keep working. HUD_CUSTOM.enabled false brings the game's
 *    meters back.
 *  - Values are polled ten times a second and sent to the page only when something changed.
 *  - The HUD hides with the Pip-Boy, the terminal, the character screen, and in menus.
 *  - The game's own barter screen is closed when it opens (VENDOR rules: trade goes through the
 *    hub traders, so stock and prices stay the server's).
 */
import { RESOURCE_NAME, isCharScreenActive, isTerminalOpen, onCharScreen, onServer, setOverlayReason, toPage } from "./ui.js";

const POLL_MS = 100;
const NATIVE_METERS = ["LeftMeters_mc", "RightMeters_mc"] as const;
/** Set by the server (cfrp:hudconfig, from HUD_CUSTOM in shared/config.ts). */
const HUD_CUSTOM = { enabled: true, blockGameBarter: true };
/** Owner accounts keep the game console; everyone else has it closed the moment it opens. */
let staff = false;
const BLOCKED_MENUS = ["Console", "ConsoleNativeUIMenu"];
const NAMES = new Map<number, string>();

let timer: number | null = null;
let last = "";
let nativeHidden = false;
let menus = new Set<string>();

function hideNative(hide: boolean): void {
  if (nativeHidden === hide) return;
  for (const path of NATIVE_METERS) {
    try {
      const ok = Hud.setElementVisible(path, !hide);
      if (hide) console.log(`[cfrp] HUD: game ${path} ${ok ? "hidden" : "not up yet (held hidden for when it is)"}`);
    } catch (error) {
      console.warn(`[cfrp] HUD: could not hide the game's ${path}: ${String(error)}`);
    }
  }
  nativeHidden = hide;
}

function num(v: number | null | undefined, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** Game menus that cover the screen: our HUD steps aside while one is open. */
const COVERING_MENUS = [
  "PipboyMenu", "ContainerMenu", "BarterMenu", "LooksMenu", "DialogueMenu", "LoadingMenu", "PauseMenu",
  "MainMenu", "Console", "ExamineMenu", "WorkshopMenu", "TerminalMenu", "CookingMenu", "LevelUpMenu",
  "BookMenu", "SPECIALMenu", "MessageBoxMenu", "PowerArmorModMenu", "FavoritesMenu",
];
/** Actor value form IDs, for a game that refuses the names. */
const AP_FORM = 0x2d5;

/** One HUD reading: a failure is logged once per reading and the HUD carries on without it. */
const readFailures = new Set<string>();
function read<T>(what: string, fn: () => T, fallback: T): T {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch (error) {
    if (!readFailures.has(what)) {
      readFailures.add(what);
      console.warn(`[cfrp] HUD: ${what} unavailable (${String(error)}); showing it without`);
    }
    return fallback;
  }
}

function actorValue(getter: "getValue" | "getBaseValue"): number | null {
  const byName = read(`${getter}(ActionPoints)`, () => LocalPlayer[getter]("ActionPoints"), null);
  if (byName !== null) return byName;
  return read(`${getter}(0x2d5)`, () => LocalPlayer[getter](AP_FORM), null);
}

function coveredByMenu(): boolean {
  for (const name of COVERING_MENUS) if (read(`isMenuOpen(${name})`, () => Ui.isMenuOpen(name), false)) return true;
  return false;
}

function sample(): Record<string, unknown> {
  const vitals = read("vitals", () => LocalPlayer.getVitals(), null);
  const move = read("movement", () => LocalPlayer.getMovement(), null);
  const weapon = read("weapon", () => LocalPlayer.getWeapon(), null);
  const ammo = read("ammo", () => Hud.getAmmo(), null);
  const rads = num(read("radiation", () => Hud.getRadiation()?.lethalShare ?? 0, 0));
  const ap = num(actorValue("getValue"));
  const apMax = Math.max(1, num(actorValue("getBaseValue"), 100));
  const headingRad = read("heading", () => LocalPlayer.getHeading(), null);
  const hour = read("hour", () => World.getHour(), null);
  const dead = read("isDead", () => LocalPlayer.isDead(), false);
  const hidden = isCharScreenActive() || isTerminalOpen() || move?.pipBoyOpen === true || dead || coveredByMenu();
  return {
    visible: !hidden,
    health: Math.max(0, Math.round(num(vitals?.health))),
    maxHealth: Math.max(1, Math.round(num(vitals?.maxHealth, 100))),
    armor: Math.round(num(vitals?.armor)),
    ap: Math.max(0, Math.round(ap)),
    apMax: Math.round(apMax),
    rads: Math.min(1, Math.max(0, rads)),
    sprinting: move?.sprinting === true,
    sneaking: move?.sneaking === true,
    aiming: move?.aiming === true,
    // Degrees clockwise from north (+Y), whole degrees so the page only redraws on a real turn.
    heading: headingRad === null ? null : Math.round((((headingRad * 180) / Math.PI) % 360 + 360) % 360),
    hour: hour === null ? null : Math.floor(num(hour) * 4) / 4,
    weapon: weapon
      ? {
          drawn: move?.weaponDrawn === true,
          name: NAMES.get(weapon.form) ?? "",
          ammoName: weapon.ammo ? (NAMES.get(weapon.ammo) ?? "") : "",
          clip: ammo ? ammo.clip : null,
          reserve: ammo ? ammo.reserve : null,
          melee: !weapon.ammo,
        }
      : null,
  };
}

let failures = 0;
let failureLogged = false;

/** Never lets an error out of the timer: a throwing interval can take the whole resource down. */
function tick(): void {
  try {
    tickInner();
    failures = 0;
  } catch (error) {
    failures++;
    if (!failureLogged) {
      failureLogged = true;
      console.error(`[cfrp] HUD update failed (logged once): ${String(error)}`);
    }
    if (failures >= 50) {
      // Fifty in a row (five seconds): give the game its own meters back and stop polling.
      console.error(`[cfrp] HUD FALLBACK: 50 updates in a row failed (last: ${String(error)}); switching back to the game's own meters`);
      stopPolling();
      try {
        hideNative(false);
        setOverlayReason("hud", false);
      } catch {
        /* nothing more to undo */
      }
    }
  }
}

function startPolling(): void {
  if (timer === null) timer = setInterval(tick, POLL_MS);
}

function stopPolling(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
}

/** Non-owners: no fly camera and no walking through walls, whatever turned them on. */
// Staff /noclip: the game's fly camera. Turning it off lands the player where the camera is.
onServer("cfrp:noclip", (payload) => {
  if (!staff) return;
  try {
    if (typeof payload?.speed === "number") {
      const s = Math.max(1, Math.min(10, payload.speed));
      NoClip.setSpeed({ move: 1 * s, run: 4 * s });
      if (NoClip.isEnabled()) return;
    }
    if (payload?.on) {
      if (!NoClip.enable({ freezeWorld: false })) Hud.notify("Couldn't start noclip here.");
    } else if (NoClip.isEnabled()) {
      NoClip.disable({ movePlayer: true });
    }
  } catch (error) {
    console.error(`[cfrp] noclip: ${String(error)}`);
  }
});

function enforceNoCheats(): void {
  if (staff) return;
  try {
    if (NoClip.isEnabled()) {
      NoClip.disable({ movePlayer: false });
      Hud.notify("Fly camera is disabled on this server.");
    }
  } catch {
    /* not available */
  }
  try {
    // The character screen holds players without collision on purpose.
    if (!isCharScreenActive() && !LocalPlayer.isCollisionEnabled()) LocalPlayer.setCollision(true);
  } catch {
    /* not available */
  }
}

let shownNow = false;
/** Whether the HUD is up (not covered by the Pip-Boy, a menu, the terminal or death). */
export function hudShowing(): boolean {
  return shownNow;
}

function tickInner(): void {
  enforceNoCheats();
  if (!HUD_CUSTOM.enabled) return;
  const state = sample();
  hideNative(!isCharScreenActive());
  shownNow = state["visible"] === true;
  setOverlayReason("hud", shownNow);
  const json = JSON.stringify(state);
  if (json === last) return;
  last = json;
  toPage("cfrp:hudvitals", state);
}

Events.on("menuOpen", (name) => {
  menus.add(name);
  if (!staff && BLOCKED_MENUS.includes(name)) {
    try {
      Ui.hideMenu(name);
      Hud.notify("The console is disabled on this server.");
    } catch {
      /* already gone */
    }
    return;
  }
  if (name === "BarterMenu" && HUD_CUSTOM.blockGameBarter) {
    try {
      Ui.hideMenu("BarterMenu");
      Hud.notify("Trade with the hub traders: /vendors lists them.");
    } catch {
      /* nothing to close */
    }
  }
});

Events.on("menuClose", (name) => {
  menus.delete(name);
});

onServer("cfrp:hudconfig", (payload) => {
  HUD_CUSTOM.enabled = payload.enabled;
  HUD_CUSTOM.blockGameBarter = payload.blockGameBarter;
  staff = payload.staff === true;
  for (const [form, name] of Object.entries(payload.names ?? {})) NAMES.set(Number(form), name);
  if (!HUD_CUSTOM.enabled) {
    stopPolling();
    hideNative(false);
    setOverlayReason("hud", false);
    toPage("cfrp:hudvitals", { visible: false });
  } else {
    // Polling starts only once the server says the player is in, never during loading.
    failures = 0;
    startPolling();
    console.log("[cfrp] HUD: custom HUD on");
  }
  last = "";
});

onCharScreen(() => {
  last = "";
  if (timer !== null) tick();
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName !== RESOURCE_NAME) return;
  stopPolling();
  try {
    hideNative(false);
  } catch {
    /* game already gone */
  }
  menus = new Set();
});
