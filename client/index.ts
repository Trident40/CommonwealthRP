/**
 * Commonwealth Frontier RP: client entry point.
 *
 * Key binds, the control locks the server's rules imply (safe zones, cuffs, bleedout, no fast
 * travel), and the receiving end of faction radio: talkers on our channel are heard as direct
 * radio voice (Radio.setVoiceDirect) from anywhere on the map.
 *
 *   F2  terminal (character, interaction wheel, bounty board, caravans, fence, chems)
 *   Y   interaction wheel on whoever is in front of you (or everyone close)
 *   ALT hold for the third eye: aim at someone or something, click for what you can do (eye.ts)
 *   G   use the job here: crack a safe, cook at a lab, caravan dispatch, talk to a fence
 *   B   hold to transmit on your faction radio channel
 *   N   cycle voice range: whisper, normal, shout (voice.ts)
 */
import { restoreLine, showLine } from "./names.js";
import type { ProfileDTO } from "../shared/types.js";
import { RESOURCE_NAME, isCharScreenActive, isChatOpen, isTerminalOpen, refocusChat, onCharScreen, onServer, onUnstick, openChat, openTerminal, setCustomChat, toServer, toggleTerminal } from "./ui.js";
import { isBleedingOut } from "./medical.js";
import "./voice.js";
import "./quests.js";
import "./hud.js";
import "./guide.js";
import "./billboards.js";
import "./placer.js";
import { isEyeHeld, onEyeChange } from "./eye.js";

const KEY_TERMINAL = "f2";
const KEY_INTERACT = "y";
const KEY_CONTEXT = "g";
const KEY_RADIO = "b";
const KEY_GUIDE = "f1";
const KEY_ADMIN = "f10";
/** Opens the custom chat box (the game's own chat key stops working once its overlay is hidden). */
const KEY_CHAT = "t";

/** Nametag line colours: packed 0xAARRGGBB. */
const LABEL_RADIO = 0xff6fe3ff;

let profile: ProfileDTO | null = null;
let inSafeZone = false;
/** Survival: too tired to sprint (server/needs.ts). */
let exhausted = false;
let cuffed = false;
let radioKeyHeld = false;
let savedTransmitMode: "pushToTalk" | "voiceActivity" | null = null;
const directVoices = new Set<number>();

// ---------------------------------------------------------------------------------------------
// Control locks: one place decides every control from the current flags.
// ---------------------------------------------------------------------------------------------

function applyControlLocks(): void {
  const bleeding = isBleedingOut();
  const restrained = cuffed || bleeding;
  // Third eye (ALT): the click picks from the menu, so it must not swing, shoot or activate.
  const eye = isEyeHeld();
  Controls.setEnabled("fastTravel", false);
  Controls.setEnabled("fighting", !(inSafeZone || restrained || eye));
  Controls.setEnabled("vats", !(inSafeZone || restrained || eye));
  Controls.setEnabled("activate", !(restrained || eye));
  Controls.setEnabled("sprinting", !(restrained || exhausted));
  Controls.setEnabled("jumping", !restrained);
  Controls.setEnabled("favorites", !restrained);
  // No Pip-Boy while down either: a Stimpak from your own Pip-Boy would stand you up on the spot.
  Controls.setEnabled("menu", !(cuffed || bleeding));
  // We never hold walking or looking; make sure nothing of ours left them off.
  if (!restrained) {
    Controls.setEnabled("movement", true);
    Controls.setEnabled("looking", true);
    Controls.setEnabled("running", true);
    Controls.setEnabled("sneaking", true);
  }
  // The game's bleedout owns the body while down: a held holster (a safe zone's) fights it and keeps
  // standing the player back up, so let go of it then. Bleedout puts the weapon away by itself.
  if (bleeding) LocalPlayer.setWeaponDrawn(null);
  else if (inSafeZone || restrained) LocalPlayer.setWeaponDrawn(false);
}

onEyeChange(() => applyControlLocks());

onServer("cfrp:safezone", (state) => {
  if (typeof state?.inside !== "boolean") return;
  const changed = inSafeZone !== state.inside;
  inSafeZone = state.inside;
  if (!inSafeZone && !isBleedingOut()) LocalPlayer.setWeaponDrawn(null);
  applyControlLocks();
  if (changed) {
    if (inSafeZone) {
      Hud.showLocation(state.name ?? "Safe Zone");
      Hud.notify(`Entering ${state.name ?? "a safe zone"}: weapons holstered.`);
    } else {
      Hud.notify("Leaving the safe zone. Watch yourself out there.");
    }
  }
});

onServer("cfrp:cuffed", (state) => {
  if (typeof state?.cuffed !== "boolean") return;
  cuffed = state.cuffed;
  if (cuffed && radioKeyHeld) stopTransmitting();
  applyControlLocks();
  Hud.notify(cuffed ? `You are in cuffs${state.officerName ? ` (${state.officerName})` : ""}.` : "Your cuffs are off.");
});

onServer("cfrp:bleedout", () => {
  // medical.ts has already flipped its state by the time this (later-registered) handler runs.
  if (isBleedingOut() && radioKeyHeld) stopTransmitting();
  applyControlLocks();
});

onServer("cfrp:profile", (next) => {
  if (typeof next?.serverId !== "number") return;
  profile = next;
  if (cuffed !== next.cuffed) {
    cuffed = next.cuffed;
    applyControlLocks();
  }
});

onServer("cfrp:fasttravel:blocked", () => {
  Hud.notify("Fast travel is disabled on this server.");
});

onServer("cfrp:heist:alert", (alert) => {
  if (typeof alert?.safeName !== "string") return;
  Hud.showBanner(`${alert.kind === "terminal" ? "TERMINAL INTRUSION" : "SILENT ALARM"}: ${alert.safeName}`, "started");
  Effects.shakeController(0.4, 0.4, 0.3);
});

onServer("cfrp:label", (label) => {
  if (typeof label?.serverId !== "number" || typeof label.text !== "string") return;
  showLine(label.serverId, label.text, label.durationMs ?? 6000, label.color ?? 0);
});

// ---------------------------------------------------------------------------------------------
// Faction radio
// ---------------------------------------------------------------------------------------------

function startTransmitting(): void {
  if (radioKeyHeld) return;
  if (!profile?.radioChannel) {
    Hud.notify("Your radio is off. Tune it with /radio or in the terminal.");
    return;
  }
  if (cuffed || isBleedingOut()) return;
  radioKeyHeld = true;
  // The radio key opens the mic itself: switch to voice activity for the length of the key press.
  savedTransmitMode = Voice.getTransmitMode();
  if (savedTransmitMode !== "voiceActivity") Voice.setTransmitMode("voiceActivity");
  toServer("cfrp:radio:ptt", { talking: true });
  const label = profile.radioChannels.find((c) => c.id === profile?.radioChannel)?.label ?? profile.radioChannel;
  Hud.showSubtitle(`[RADIO] Transmitting on ${label}`, 0);
}

function stopTransmitting(): void {
  if (!radioKeyHeld) return;
  radioKeyHeld = false;
  if (savedTransmitMode !== null && Voice.getTransmitMode() !== savedTransmitMode) Voice.setTransmitMode(savedTransmitMode);
  savedTransmitMode = null;
  toServer("cfrp:radio:ptt", { talking: false });
  Hud.hideSubtitle();
}

function clearDirectVoices(): void {
  for (const id of directVoices) {
    Radio.setVoiceDirect(id, false);
    restoreLine(id);
  }
  directVoices.clear();
}

onServer("cfrp:radio:talker", (talker) => {
  if (typeof talker?.serverId !== "number") return;
  if (talker.active) {
    if (Radio.setVoiceDirect(talker.serverId, true)) directVoices.add(talker.serverId);
    showLine(talker.serverId, `[RADIO ${talker.channel.toUpperCase()}]`, 0, LABEL_RADIO);
    Hud.showSubtitle(`[RADIO] ${talker.name}`, 2);
  } else {
    Radio.setVoiceDirect(talker.serverId, false);
    restoreLine(talker.serverId);
    directVoices.delete(talker.serverId);
  }
});

onServer("cfrp:radio:reset", () => clearDirectVoices());

// ---------------------------------------------------------------------------------------------
// Spawn safety: find the floor under a spawn spot and tell the server (it lifts us onto it).
// The cell may still be loading, so keep looking for a few seconds and want two matching hits.
// ---------------------------------------------------------------------------------------------

let groundTimer: ReturnType<typeof setInterval> | null = null;

onServer("cfrp:groundcheck", (payload) => {
  if (!payload || typeof payload.token !== "number") return;
  if (groundTimer) clearInterval(groundTimer);
  const { token, x, y, z } = payload;
  let tries = 0;
  let previous: number | null = null;
  groundTimer = setInterval(() => {
    tries += 1;
    let found: number | null = null;
    try {
      const hit = World.raycast(new Vector3(x, y, z), new Vector3(x, y, z - 6000));
      if (hit && hit.hit && hit.entity === null) found = hit.position.z;
    } catch {
      found = null;
    }
    const settled = found !== null && previous !== null && Math.abs(found - previous) < 5;
    previous = found;
    if (settled || tries >= 20) {
      if (groundTimer) clearInterval(groundTimer);
      groundTimer = null;
      toServer("cfrp:ground", { token, z: settled ? found : null });
    }
  }, 500);
});

// ---------------------------------------------------------------------------------------------
// Character screen: leaving the world drops every bit of local world state.
// ---------------------------------------------------------------------------------------------

onCharScreen((active) => {
  if (!active) return applyControlLocks();
  stopTransmitting();
  clearDirectVoices();
  Nametags.clearLabels();
  profile = null;
  inSafeZone = false;
  cuffed = false;
  applyControlLocks();
  Hud.hideSubtitle();
});

// ---------------------------------------------------------------------------------------------
// Key binds
// ---------------------------------------------------------------------------------------------

function onTerminalKey(): void {
  toggleTerminal();
}

function onGuideKey(): void {
  if (isCharScreenActive() || isBleedingOut()) return;
  openTerminal("guide");
}

/** Staff: the admin panel. The server ignores everyone else. */
function onAdminKey(): void {
  if (isCharScreenActive()) return;
  toServer("cfrp:admin:open", null);
}

function onInteractKey(): void {
  if (isCharScreenActive() || isTerminalOpen() || isBleedingOut()) return;
  // Another player's body is never the activation pick, so aim a ray instead.
  const hit = Camera.raycast(450);
  const targetId = hit && hit.hit && hit.entity !== null ? hit.entity : null;
  toServer("cfrp:interaction:query", { targetId });
}

function onContextKey(): void {
  if (isCharScreenActive() || isTerminalOpen() || isBleedingOut() || cuffed) return;
  toServer("cfrp:context", null);
}

function onRadioKey(_key: string, state: "down" | "up"): void {
  if (state === "down" && !isCharScreenActive()) startTransmitting();
  else stopTransmitting();
}

function onChatKey(): void {
  if (isChatOpen()) return refocusChat();
  if (isCharScreenActive() || isTerminalOpen()) return;
  openChat("");
}

function onSlashKey(): void {
  if (isCharScreenActive() || isTerminalOpen() || isChatOpen()) return;
  openChat("/");
}

onServer("cfrp:hudconfig", (payload) => {
  if (typeof payload?.customChat === "boolean") setCustomChat(payload.customChat);
});

const binds: { key: string; state: "down" | "up" | "both"; handler: (key: string, state: "down" | "up") => void }[] = [
  { key: KEY_TERMINAL, state: "down", handler: onTerminalKey },
  { key: KEY_INTERACT, state: "down", handler: onInteractKey },
  { key: KEY_CONTEXT, state: "down", handler: onContextKey },
  { key: KEY_RADIO, state: "both", handler: onRadioKey },
  { key: KEY_GUIDE, state: "down", handler: onGuideKey },
  { key: KEY_ADMIN, state: "down", handler: onAdminKey },
  { key: KEY_CHAT, state: "down", handler: onChatKey },
  { key: "slash", state: "down", handler: onSlashKey },
];

for (const bind of binds) {
  try {
    Key.bind(bind.key, bind.state, bind.handler);
  } catch (error) {
    console.error(`[cfrp] could not bind ${bind.key}: ${String(error)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

Events.on("localPlayerRespawn", () => applyControlLocks());

Events.on("menuOpen", (name) => {
  // Opening the Pip-Boy or any game menu while transmitting would leave the mic open.
  if (radioKeyHeld && name.length > 0) stopTransmitting();
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName !== RESOURCE_NAME) return;
  stopTransmitting();
  clearDirectVoices();
  for (const bind of binds) Key.unbind(bind.key, bind.state, bind.handler);
  Nametags.clearLabels();
  Controls.reset();
});

try {
  applyControlLocks();
  console.log("[cfrp] client script loaded");
} catch (error) {
  console.error(`[cfrp] control locks at load failed: ${String(error)}`);
}

// ---------------------------------------------------------------------------------------------
// Held-in-place watchdog: in the world, free of cuffs and bleedout, but the game holds us still.
// ---------------------------------------------------------------------------------------------

let heldSince = 0;
let heldReported = 0;

function freeIfHeld(force: boolean): void {
  try {
    if (isCharScreenActive() || cuffed || isBleedingOut()) {
      heldSince = 0;
      return;
    }
    const held = LocalPlayer.isRestrained();
    const scriptLocked = Controls.isDisabledByScripts("movement") || Controls.isDisabledByScripts("looking");
    if (!held && !scriptLocked) {
      heldSince = 0;
      return;
    }
    const now = Date.now();
    if (heldSince === 0) heldSince = now;
    // A short hold can be the server's own (an admin freeze); give it a few seconds unless asked.
    if (!force && now - heldSince < 6000) return;
    if (scriptLocked) {
      Controls.setEnabled("movement", true);
      Controls.setEnabled("looking", true);
      console.warn("[cfrp] movement/looking were switched off by a script; switched back on");
    }
    if (held && (force || now - heldReported > 10000)) {
      heldReported = now;
      console.warn("[cfrp] held in place with no cuffs or bleedout; asking the server to let go");
      toServer("cfrp:held", { restrained: true });
    }
  } catch (error) {
    console.error(`[cfrp] held check failed: ${String(error)}`);
  }
}

setInterval(() => freeIfHeld(false), 2000);
onUnstick(() => {
  applyControlLocks();
  freeIfHeld(true);
});

// ---------------------------------------------------------------------------------------------
// Base-game quests: report what the quest log holds; the server takes them off (server/quests.ts).
// ---------------------------------------------------------------------------------------------

let lastQuestReport = "";
let questTicks = 0;
setInterval(() => {
  try {
    if (++questTicks % 6 === 0) lastQuestReport = ""; // resend every 30 s if any are still there
    if (isCharScreenActive()) return;
    const quests = [...new Set(Quests.getObjectives().map((o) => o.quest))].slice(0, 64);
    const key = quests.join(",");
    if (quests.length === 0 || key === lastQuestReport) {
      if (quests.length === 0) lastQuestReport = "";
      return;
    }
    lastQuestReport = key;
    toServer("cfrp:quests:seen", { quests });
  } catch {
    /* not in the world yet */
  }
}, 5000);

onServer("cfrp:needs", (needs) => {
  if (typeof needs?.exhausted !== "boolean") return;
  if (exhausted === needs.exhausted) return;
  exhausted = needs.exhausted;
  applyControlLocks();
});
