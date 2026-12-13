/**
 * Proximity voice HUD.
 *
 *   N   cycle your voice range: whisper, normal, shout (Voice.setTier; the server decides the radius)
 *
 * A small HUD block (drawn by the page, bottom left) shows the current range, lights up while your
 * own microphone is open, and lists who is speaking near you. Nearby talkers also get a SPEAKING
 * line on their nametag. The block only shows while something is happening: you are talking,
 * someone near you is, or you just changed range.
 */
import { restoreLine, showLine } from "./names.js";
import { RESOURCE_NAME, isCharScreenActive, onCharScreen, onServer, setOverlayReason, toPage } from "./ui.js";

/**
 * Voice range key: the backtick / tilde key left of 1 (N is push-to-talk). The game names it
 * differently between versions, so the first name Key.bind accepts wins; F7 if none does.
 */
const VOICE_KEY_CANDIDATES = ["grave", "backtick", "tilde", "`", "oem_3", "f7"] as const;
let KEY_VOICE_TIER: string = VOICE_KEY_CANDIDATES[0];
const TIER_NAMES = ["WHISPER", "NORMAL", "SHOUT"] as const;
/** Nametag line colour for someone speaking near you: packed 0xAARRGGBB. */
const LABEL_SPEAKING = 0xffffb000;
const FLASH_MS = 3000;

const talkers = new Map<number, string>();
let flashUntil = 0;
let flashTimer: number | null = null;

function tier(): number {
  try {
    const t = Voice.getTier();
    return t >= 0 && t <= 2 ? t : 1;
  } catch {
    return 1;
  }
}

function push(): void {
  const talking = Voice.isEnabled() && Voice.isTalking();
  const flashing = Date.now() < flashUntil;
  const visible = !isCharScreenActive() && (talking || talkers.size > 0 || flashing);
  toPage("cfrp:voicehud", {
    visible,
    tier: tier(),
    tierName: TIER_NAMES[tier()] ?? "NORMAL",
    talking,
    hasMic: Voice.hasMicrophone(),
    enabled: Voice.isEnabled(),
    talkers: [...talkers.values()].slice(0, 5),
    key: Key.getLabel(KEY_VOICE_TIER),
  });
  setOverlayReason("voice", visible);
}

function flash(): void {
  flashUntil = Date.now() + FLASH_MS;
  if (flashTimer !== null) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flashTimer = null;
    push();
  }, FLASH_MS + 50);
  push();
}

function onTierKey(): void {
  if (isCharScreenActive()) return;
  if (!Voice.isEnabled()) {
    Hud.notify("Voice chat is off in your settings.");
    return;
  }
  Voice.setTier((tier() + 1) % 3);
  // The server confirms with cfrp:voice:tier; show the request at once and correct it then.
  setTimeout(flash, 150);
  flash();
}

onServer("cfrp:voice:tier", () => flash());

onServer("cfrp:voice:talker", (payload) => {
  if (typeof payload?.serverId !== "number") return;
  if (payload.active) {
    talkers.set(payload.serverId, payload.name);
    showLine(payload.serverId, "SPEAKING", 0, LABEL_SPEAKING);
  } else {
    if (talkers.delete(payload.serverId)) restoreLine(payload.serverId);
  }
  push();
});

Events.on("voiceStart", () => push());
Events.on("voiceStop", () => push());

onCharScreen((active) => {
  if (!active) return;
  for (const id of talkers.keys()) restoreLine(id);
  talkers.clear();
  push();
});

try {
  let bound = false;
  for (const key of VOICE_KEY_CANDIDATES) {
    try {
      if (Key.bind(key, "down", onTierKey)) {
        KEY_VOICE_TIER = key;
        bound = true;
        console.log(`[cfrp] voice range key: ${key}`);
        break;
      }
    } catch {
      /* not a key name this game knows; try the next */
    }
  }
  if (!bound) console.error("[cfrp] could not bind a voice range key");
} catch (error) {
  console.error(`[cfrp] could not bind the voice range key: ${String(error)}`);
}

Events.on("resourceStop", (resourceName) => {
  if (resourceName !== RESOURCE_NAME) return;
  Key.unbind(KEY_VOICE_TIER, "down", onTierKey);
  for (const id of talkers.keys()) Nametags.clearLabel(id);
  talkers.clear();
});
