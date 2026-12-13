/**
 * Client medical: the visible half of the bleedout rule. The server decides; this script puts the
 * local player into the game's own bleedout (LocalPlayer.setBleedingOut), layers the screen effects
 * on top and keeps a countdown on screen until the server says they are up again.
 */
import type { BleedoutDTO } from "../shared/types.js";
import { RESOURCE_NAME, onServer, setOverlayReason, toPage, toServer } from "./ui.js";

/** Hold this key while bleeding out (after the wait) to give up and be carried to a clinic. */
const KEY_GIVEUP = "h";
const GIVEUP_HOLD_MS = 2000;

/**
 * Image space modifiers tried in order (editor IDs). applyImageSpace returns false for a record the
 * game does not have, so the first that exists is used; the page's red vignette covers the rest.
 */
const BLEEDOUT_IMAGE_SPACES: readonly string[] = ["LowHealthImod", "PlayerLowHealthImod", "ImodLowHealth"];

let active = false;
let endsAt = 0;
let giveUpAt = 0;
let appliedImageSpace: string | null = null;
let countdownTimer: number | null = null;
let retryTimer: number | null = null;
let heartbeatTimer: number | null = null;
let phase: "down" | "clinic" = "down";
let holdStart = 0;
let holdTimer: number | null = null;

function applyScreenEffects(): void {
  if (appliedImageSpace === null) {
    for (const modifier of BLEEDOUT_IMAGE_SPACES) {
      if (Effects.applyImageSpace(modifier, 0.85)) {
        appliedImageSpace = modifier;
        break;
      }
    }
  }
  Effects.shakeCamera(0.25, 0.6);
  Effects.shakeController(0.3, 0.1, 0.4);
}

function removeScreenEffects(): void {
  if (appliedImageSpace !== null) Effects.removeImageSpace(appliedImageSpace);
  appliedImageSpace = null;
}

function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** setBleedingOut refuses while the player is not standing in the world yet (just respawned). Retry. */
function enterBleedout(attempt = 0): void {
  if (!active) return;
  // Let go of any held weapon state first (a safe zone holds it away): the hold and the game's
  // bleedout fight over the body, and the hold wins by standing the player up.
  try {
    LocalPlayer.setWeaponDrawn(null);
  } catch {
    /* not in the world yet */
  }
  if (attempt === 0 && retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (LocalPlayer.isBleedingOut()) return;
  if (LocalPlayer.setBleedingOut(true)) return;
  if (attempt >= 20) {
    console.warn("[cfrp] could not enter bleedout after 20 attempts");
    return;
  }
  retryTimer = setTimeout(() => enterBleedout(attempt + 1), 500);
}

function tick(): void {
  if (!active) return;
  const now = Date.now();
  const left = endsAt - now;
  const giveUpIn = giveUpAt - now;
  const hint = phase === "clinic" ? "being carried to the clinic" : giveUpIn > 0 ? `give up in ${Math.ceil(giveUpIn / 1000)}s` : "hold H to give up";
  Hud.showSubtitle(phase === "clinic" ? `CARRIED TO THE CLINIC` : `BLEEDING OUT ${formatClock(left)}  |  ${hint}`, 1.5);
  // Keep the game's state honest in case something stood the player up.
  if (!LocalPlayer.isBleedingOut() && !LocalPlayer.isDead()) enterBleedout();
}

function onGiveUpKey(_key: string, state: "down" | "up"): void {
  if (!active || phase !== "down" || Date.now() < giveUpAt) return;
  if (state === "down") {
    if (holdTimer !== null) return;
    holdStart = Date.now();
    holdTimer = setInterval(() => {
      const p = Math.min(1, (Date.now() - holdStart) / GIVEUP_HOLD_MS);
      toPage("bleedout:hold", { progress: p });
      if (p >= 1) {
        stopHold();
        toServer("cfrp:bleedout:giveup", null);
      }
    }, 100);
  } else stopHold();
}

function stopHold(): void {
  if (holdTimer !== null) clearInterval(holdTimer);
  holdTimer = null;
  toPage("bleedout:hold", { progress: 0 });
}

function startBleedout(state: BleedoutDTO): void {
  const now = Date.now();
  endsAt = now + state.remainingMs;
  giveUpAt = now + state.giveUpAfterMs;
  phase = state.phase ?? "down";
  if (phase === "clinic") stopHold();
  if (active) {
    // A resend refreshes the clock, and puts the body back down if something stood it up.
    if (!LocalPlayer.isBleedingOut() && !LocalPlayer.isDead()) enterBleedout();
    return;
  }
  active = true;
  enterBleedout();
  applyScreenEffects();
  Hud.setMeterShown("health", false);
  setOverlayReason("bleedout", true);
  countdownTimer = setInterval(tick, 1000);
  try {
    Key.bind(KEY_GIVEUP, "both", onGiveUpKey);
  } catch (error) {
    console.error(`[cfrp] could not bind ${KEY_GIVEUP}: ${String(error)}`);
  }
  heartbeatTimer = setInterval(() => Effects.shakeController(0.25, 0.05, 0.25), 2200);
  tick();
  if (state.attackerName) Hud.notify(`${state.attackerName} put you down.`);
}

function stopBleedout(): void {
  if (!active) return;
  active = false;
  stopHold();
  try {
    Key.unbind(KEY_GIVEUP, "both", onGiveUpKey);
  } catch {
    /* not bound */
  }
  if (countdownTimer !== null) clearInterval(countdownTimer);
  if (heartbeatTimer !== null) clearInterval(heartbeatTimer);
  if (retryTimer !== null) clearTimeout(retryTimer);
  countdownTimer = null;
  heartbeatTimer = null;
  retryTimer = null;
  if (LocalPlayer.isBleedingOut()) LocalPlayer.setBleedingOut(false);
  removeScreenEffects();
  Hud.setMeterShown("health", true);
  Hud.hideSubtitle();
  setOverlayReason("bleedout", false);
}

export function isBleedingOut(): boolean {
  return active;
}

onServer("cfrp:bleedout", (state) => {
  if (typeof state?.active !== "boolean") return;
  if (state.active) startBleedout(state);
  else stopBleedout();
});

// A respawn resets the body: put the player back down if the server still has them bleeding.
Events.on("localPlayerRespawn", () => {
  if (active) enterBleedout();
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName === RESOURCE_NAME) stopBleedout();
});
