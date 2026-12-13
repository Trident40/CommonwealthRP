/**
 * Client UI: the CEF terminal overlay and the typed bridges around it.
 *
 *   server --(Events.on)--> this script --(Web.emit)--> page
 *   page --(callEvent / Web.on)--> this script --(Events.emitServer)--> server
 *
 * The page never talks to the server directly. One full-screen, transparent view serves two jobs:
 *  - a passive overlay (toasts, progress bars, bleedout timer) shown visible but unfocused, so the
 *    player keeps playing and key binds keep firing;
 *  - the interactive terminal (F2, Y, G, NPC fences) shown focused, which captures mouse and
 *    keyboard. Key.bind does not fire while it is focused, so the page itself offers Escape / Close.
 */
import type {
  ClientToServerEventName,
  ClientToServerEvents,
  PageToClientEventName,
  ServerToClientEventName,
  ServerToClientEvents,
  UiTab,
} from "../shared/types.js";

export const RESOURCE_NAME = "commonwealth-rp";
const UI_URL = `fw://resources/${RESOURCE_NAME}/ui/index.html`;

// ---------------------------------------------------------------------------------------------
// Typed network helpers
// ---------------------------------------------------------------------------------------------

/** Subscribe to a server -> client event. The framework has already parsed the JSON payload. */
export function onServer<K extends ServerToClientEventName>(event: K, handler: (payload: ServerToClientEvents[K]) => void): void {
  Events.on(event, (...args: unknown[]) => {
    try {
      handler(args[0] as ServerToClientEvents[K]);
    } catch (error) {
      console.error(`[cfrp] handler for ${event} failed: ${String(error)}`);
    }
  });
}

/** Client -> server. The server validates everything; this only keeps the shapes honest. */
export function toServer<K extends ClientToServerEventName>(event: K, payload: ClientToServerEvents[K]): void {
  try {
    Events.emitServer(event, payload);
  } catch (error) {
    console.error(`[cfrp] emitServer ${event} failed: ${String(error)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// View lifecycle
// ---------------------------------------------------------------------------------------------

let viewId: number | null = null;
let pageReady = false;
let terminalOpen = false;
/** The character screen: "open" owns the screen and input; "editing" steps aside for the look editor. */
let charScreen: "off" | "open" | "editing" = "off";
let viewFocused = false;
/** A form control in the page holds keyboard input. */
let pageTyping = false;
/** The custom chat box's input is open and holds the keyboard. */
let chatOpen = false;
/** A staff warning holds the whole screen until it is accepted (its id), or null. */
let warnLock: number | null = null;
/** Third eye: its action menu is up and holds the mouse (client/eye.ts). */
let eyeMenuOpen = false;
/** Third eye: ALT is held and the page shows the mouse so the player can point and click. */
let eyeCursor = false;
const eyeMenuListeners: ((open: boolean) => void)[] = [];
const pendingToPage: { event: string; payload: unknown }[] = [];
/** Reasons the passive overlay must stay visible (bleedout, progress bars, toasts). */
const overlayReasons = new Set<string>();
const toastTimers = new Map<string, number>();

function createView(): void {
  if (viewId !== null) return;
  const screen = Web.getScreenSize();
  viewId = Web.createView(UI_URL, {
    width: screen.width,
    height: screen.height,
    x: 0,
    y: 0,
    zIndex: 20,
    visible: false,
    focus: false,
  });
  bindPageEvents(viewId);
}

function destroyView(): void {
  if (viewId === null) return;
  if (viewFocused) Web.focusView(viewId, false);
  Web.destroyView(viewId);
  viewId = null;
  pageReady = false;
  terminalOpen = false;
  eyeMenuOpen = false;
  eyeCursor = false;
  charScreen = "off";
  viewFocused = false;
  warnLock = null;
  pendingToPage.length = 0;
  overlayReasons.clear();
  for (const timer of toastTimers.values()) clearTimeout(timer);
  toastTimers.clear();
}

function syncVisibility(): void {
  if (viewId === null) return;
  const shouldShow = charScreen === "open" || terminalOpen || chatOpen || eyeMenuOpen || eyeCursor || warnLock !== null || overlayReasons.size > 0;
  const visible = Web.isViewVisible(viewId);
  if (shouldShow && !visible) Web.showView(viewId);
  else if (!shouldShow && visible) Web.hideView(viewId);
  // The passive overlay (HUD, toasts) must never hold the keyboard or mouse.
  if (shouldShow && charScreen !== "open" && !terminalOpen && !chatOpen && !eyeMenuOpen && !eyeCursor && warnLock === null && (!visible || viewFocused)) {
    try {
      Web.focusView(viewId, false);
    } catch {
      /* nothing to release */
    }
    viewFocused = false;
  }
}

/** Sends to the page, queueing until the page announced itself. */
export function toPage(event: string, payload: unknown): void {
  if (viewId === null || !pageReady) {
    pendingToPage.push({ event, payload });
    if (pendingToPage.length > 200) pendingToPage.shift();
    return;
  }
  Web.emit(viewId, event, payload);
}

function flushToPage(): void {
  if (viewId === null) return;
  for (const { event, payload } of pendingToPage.splice(0)) Web.emit(viewId, event, payload);
}

/** Keeps the passive overlay up for a reason (e.g. "bleedout"); drop it when done. */
export function setOverlayReason(reason: string, needed: boolean): void {
  if (needed) overlayReasons.add(reason);
  else overlayReasons.delete(reason);
  syncVisibility();
}

/** Flashes the overlay up long enough for a toast to show, without taking input. */
function holdOverlayFor(reason: string, ms: number): void {
  const existing = toastTimers.get(reason);
  if (existing !== undefined) clearTimeout(existing);
  setOverlayReason(reason, true);
  toastTimers.set(
    reason,
    setTimeout(() => {
      toastTimers.delete(reason);
      setOverlayReason(reason, false);
    }, ms),
  );
}

export function isTerminalOpen(): boolean {
  return terminalOpen;
}

/**
 * @param refresh Ask the server for fresh tab data. False when the server itself opened the tab:
 * it already sent the data (e.g. the interaction wheel with the requested target first), and a
 * second, generic refresh would reorder it.
 */
export function openTerminal(tab: UiTab, refresh = true): void {
  if (warnLock !== null) return;
  abortEye();
  if (chatOpen) closeChat();
  if (charScreen !== "off") return;
  createView();
  if (viewId === null) return;
  terminalOpen = true;
  syncVisibility();
  Web.focusView(viewId, true);
  viewFocused = true;
  toPage("ui:open", { tab });
  if (refresh) toServer("cfrp:ui:refresh", { tab });
}

export function closeTerminal(): void {
  if (viewId === null || !terminalOpen) return;
  if (chatOpen) closeChat();
  terminalOpen = false;
  Web.focusView(viewId, false);
  viewFocused = false;
  pageTyping = false;
  toPage("ui:closed", null);
  // Hide and show again so the game takes input back even while the HUD overlay stays up.
  if (Web.isViewVisible(viewId)) Web.hideView(viewId);
  syncVisibility();
  toServer("cfrp:ui:closed", null);
}

// ---------------------------------------------------------------------------------------------
// Custom chat box: the game's own chat overlay is hidden (Chat.setUIVisible) and every line it would
// show is drawn by the page instead; typing happens in the page and goes out through Chat.send, so
// commands and speech reach the server exactly as before.
// ---------------------------------------------------------------------------------------------

let customChat = false;

/** Turns the custom chat on or off (server: CHAT_UI.custom). Off gives the game's chat back. */
export function setCustomChat(on: boolean): void {
  customChat = on;
  try {
    Chat.setUIVisible(!on);
  } catch (error) {
    console.error(`[cfrp] could not ${on ? "hide" : "show"} the built-in chat: ${String(error)}`);
    customChat = false;
  }
  toPage("chat:enabled", { on: customChat });
}

export function isChatOpen(): boolean {
  return chatOpen;
}

/** The chat is open but lost the keyboard somehow: give it back (and the page refocuses its box). */
export function refocusChat(): void {
  if (!chatOpen || viewId === null) return;
  if (!viewFocused) {
    Web.focusView(viewId, true);
    viewFocused = true;
  }
  toPage("chat:refocus", null);
}

export function openChat(prefix = ""): void {
  abortEye();
  if (!customChat || terminalOpen || charScreen === "open" || chatOpen || warnLock !== null) return;
  createView();
  if (viewId === null) return;
  chatOpen = true;
  syncVisibility();
  Web.focusView(viewId, true);
  viewFocused = true;
  toPage("chat:open", { prefix });
}

export function closeChat(): void {
  if (!chatOpen) return;
  chatOpen = false;
  pageTyping = false;
  toPage("chat:closed", null);
  if (viewId !== null && !terminalOpen && charScreen !== "open" && warnLock === null) {
    Web.focusView(viewId, false);
    viewFocused = false;
    if (Web.isViewVisible(viewId)) Web.hideView(viewId);
  }
  syncVisibility();
}

// ---------------------------------------------------------------------------------------------
// Third eye menu: the page draws it; while it is up the page holds the mouse so options can be
// clicked. Releasing ALT, Esc, a click outside or a pick closes it.
// ---------------------------------------------------------------------------------------------

export function isEyeMenuOpen(): boolean {
  return eyeMenuOpen;
}

export function onEyeMenu(listener: (open: boolean) => void): void {
  eyeMenuListeners.push(listener);
}

export function openEyeMenu(menu: unknown): boolean {
  if (terminalOpen || chatOpen || charScreen !== "off" || warnLock !== null) return false;
  createView();
  if (viewId === null) return false;
  eyeMenuOpen = true;
  syncVisibility();
  Web.focusView(viewId, true);
  viewFocused = true;
  toPage("eye:menu", menu);
  for (const l of eyeMenuListeners) l(true);
  return true;
}

export function closeEyeMenu(): void {
  if (!eyeMenuOpen) return;
  eyeMenuOpen = false;
  toPage("eye:menuclose", null);
  if (!eyeCursor && !terminalOpen && !chatOpen && charScreen !== "open" && warnLock === null) releaseInput();
  syncVisibility();
  for (const l of eyeMenuListeners) l(false);
}

/**
 * While ALT is held the page takes the mouse so the cursor shows: the player points at someone or
 * something and clicks. Key.bind does not fire while the page holds input, so the page reports the
 * pointer, the click and ALT's release itself (ui:eye:aim / ui:eye:click / ui:eye:release).
 */
export function setEyeCursor(on: boolean): boolean {
  if (on) {
    if (terminalOpen || chatOpen || charScreen !== "off" || warnLock !== null) return false;
    createView();
    if (viewId === null) return false;
    eyeCursor = true;
    syncVisibility();
    Web.focusView(viewId, true);
    viewFocused = true;
    toPage("eye:cursor", { on: true });
    return true;
  }
  if (!eyeCursor) return true;
  eyeCursor = false;
  toPage("eye:cursor", { on: false });
  if (!eyeMenuOpen && !terminalOpen && !chatOpen && charScreen !== "open" && warnLock === null) releaseInput();
  syncVisibility();
  return true;
}

type EyePageInput = { kind: "aim"; x: number; y: number } | { kind: "click" } | { kind: "release" };
const eyeInputListeners: ((input: EyePageInput) => void)[] = [];
const eyeAbortListeners: (() => void)[] = [];

/** client/eye.ts: the pointer, clicks and ALT's release, as the page saw them. */
export function onEyeInput(listener: (input: EyePageInput) => void): void {
  eyeInputListeners.push(listener);
}

/** client/eye.ts: another screen took over, so the eye must close. */
export function onEyeAbort(listener: () => void): void {
  eyeAbortListeners.push(listener);
}

function emitEyeInput(input: EyePageInput): void {
  for (const l of eyeInputListeners) {
    try {
      l(input);
    } catch (error) {
      console.error(`[cfrp] eye input failed: ${String(error)}`);
    }
  }
}

/** Closes the eye's menu and cursor when a terminal, chat, warning or /unstuck takes the screen. */
function abortEye(): void {
  closeEyeMenu();
  if (!eyeCursor) return;
  eyeCursor = false;
  toPage("eye:cursor", { on: false });
  for (const l of eyeAbortListeners) {
    try {
      l();
    } catch (error) {
      console.error(`[cfrp] eye abort failed: ${String(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Staff warning lock: the page shows the warning over everything and holds mouse and keyboard
// (Esc, F2, T do nothing) until the player presses ACCEPT; the server then sends active: false.
// ---------------------------------------------------------------------------------------------

function showWarnLock(): void {
  createView();
  if (viewId === null) return;
  syncVisibility();
  Web.focusView(viewId, true);
  viewFocused = true;
}

onServer("cfrp:warnlock", (lock) => {
  if (typeof lock?.active !== "boolean") return;
  if (lock.active) {
    abortEye();
    if (terminalOpen) closeTerminal();
    if (chatOpen) closeChat();
    warnLock = lock.id;
    showWarnLock();
    toPage("cfrp:warnlock", lock);
    return;
  }
  if (warnLock === null || (lock.id !== warnLock && lock.id !== 0)) return;
  warnLock = null;
  toPage("cfrp:warnlock", lock);
  if (!terminalOpen && !chatOpen && charScreen !== "open") releaseInput();
  syncVisibility();
});

export function isWarnLocked(): boolean {
  return warnLock !== null;
}

Events.on("chatMessage", (message) => {
  toPage("chat:line", { author: message?.author ?? "", text: message?.text ?? "", color: message?.color ?? 0xffffffff, at: Date.now() });
});

export function toggleTerminal(): void {
  if (charScreen === "editing") return backFromEditor(); // fallback if the editor closed unnoticed
  if (charScreen === "open") return;
  if (terminalOpen) closeTerminal();
  else openTerminal("character");
}

// ---------------------------------------------------------------------------------------------
// Character screen
// ---------------------------------------------------------------------------------------------

/** True while the player is on the character screen (no character in the world yet). */
export function isCharScreenActive(): boolean {
  return charScreen !== "off";
}

function focusView(focused: boolean): void {
  if (viewId === null || viewFocused === focused) return;
  Web.focusView(viewId, focused);
  viewFocused = focused;
}

function showCharScreen(): void {
  createView();
  if (viewId === null) return;
  if (terminalOpen) {
    terminalOpen = false;
    toPage("ui:closed", null);
  }
  charScreen = "open";
  syncVisibility();
  focusView(true);
}

let editorSeen = false;
let editorWatchdog: number | null = null;

/** Look editor up: hide the page and hand input back to the game until the editor closes. */
function stepAsideForEditor(): void {
  charScreen = "editing";
  editorSeen = false;
  focusView(false);
  pageTyping = false;
  syncVisibility();
  // If the game never shows the editor, don't leave the player on an empty screen.
  if (editorWatchdog !== null) clearTimeout(editorWatchdog);
  editorWatchdog = setTimeout(() => {
    editorWatchdog = null;
    if (charScreen === "editing" && !editorSeen) {
      console.warn("[cfrp] the look editor did not open; back to the character screen");
      backFromEditor();
    }
  }, 6000);
}

/** The editor closed (or never opened): show the character screen again and ask for the current step. */
function backFromEditor(): void {
  if (charScreen !== "editing") return;
  if (editorWatchdog !== null) clearTimeout(editorWatchdog);
  editorWatchdog = null;
  showCharScreen();
  toServer("cfrp:char:list", null);
}

Events.on("menuOpen", (name) => {
  if (charScreen === "editing" && /looks/i.test(name)) editorSeen = true;
});

Events.on("menuClose", (name) => {
  if (charScreen === "editing" && /looks/i.test(name)) {
    try {
      backFromEditor();
    } catch (error) {
      console.error(`[cfrp] returning from the look editor failed: ${String(error)}`);
    }
  }
});

function hideCharScreen(): void {
  if (charScreen === "off") return;
  charScreen = "off";
  if (editorWatchdog !== null) clearTimeout(editorWatchdog);
  editorWatchdog = null;
  pageTyping = false;
  releaseInput();
  syncVisibility();
}

/** Hands the keyboard and mouse back to the game, whatever this script thinks the state is. */
function releaseInput(): void {
  if (viewId === null) return;
  try {
    Web.focusView(viewId, false);
  } catch (error) {
    console.error(`[cfrp] releasing input failed: ${String(error)}`);
  }
  viewFocused = false;
}

/** /unstuck: in the world, close every screen of ours and hand input back to the game. */
function unstick(): void {
  if (warnLock !== null) {
    // The warning stays until accepted; just make sure it holds the screen and the mouse.
    showWarnLock();
    return;
  }
  abortEye();
  if (terminalOpen) closeTerminal();
  if (charScreen !== "off") {
    hideCharScreen();
    notifyCharScreen(false);
  }
  pageTyping = false;
  releaseInput();
  if (viewId !== null && Web.isViewVisible(viewId)) Web.hideView(viewId);
  syncVisibility();
  toPage("cfrp:charstage", { stage: "closed", message: null });
  for (const listener of unstickListeners) listener();
}

const unstickListeners: (() => void)[] = [];

/** index.ts: re-applies its control locks when the player types /unstuck. */
export function onUnstick(listener: () => void): void {
  unstickListeners.push(listener);
}

/** Listeners elsewhere (index.ts) that reset local state when the player leaves the world. */
const charScreenListeners: ((active: boolean) => void)[] = [];

export function onCharScreen(listener: (active: boolean) => void): void {
  charScreenListeners.push(listener);
}

function notifyCharScreen(active: boolean): void {
  for (const listener of charScreenListeners) {
    try {
      listener(active);
    } catch (error) {
      console.error(`[cfrp] character screen listener failed: ${String(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Page -> client -> server
// ---------------------------------------------------------------------------------------------

function asRecord(payload: unknown): Record<string, unknown> | null {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
}

function bindPageEvents(id: number): void {
  const on = (event: PageToClientEventName, handler: (payload: Record<string, unknown> | null) => void): void => {
    Web.on(id, event, (payload?: unknown) => {
      try {
        handler(asRecord(payload));
      } catch (error) {
        console.error(`[cfrp] page event ${event} failed: ${String(error)}`);
      }
    });
  };

  on("ui:ready", () => {
    pageReady = true;
    flushToPage();
    toServer("cfrp:ui:ready", null);
    toServer("cfrp:char:list", null); // the server only answers while we are on the character screen
  });
  on("ui:close", () => closeTerminal());
  on("ui:char:select", (p) => {
    if (typeof p?.["id"] === "string") toServer("cfrp:char:select", { id: p["id"], spawn: p["spawn"] === "last" ? "last" : "hub" });
  });
  on("ui:char:create", (p) => {
    // Relayed as it arrived; the server validates every field.
    if (p) Events.emitServer("cfrp:char:create", p);
  });
  on("ui:char:delete", (p) => {
    if (typeof p?.["id"] === "string" && typeof p["confirmName"] === "string") {
      toServer("cfrp:char:delete", { id: p["id"], confirmName: p["confirmName"] });
    }
  });
  on("ui:char:look", () => toServer("cfrp:char:look", null));
  on("ui:auth:register", (p) => {
    if (typeof p?.["pin"] === "string" && typeof p["pinConfirm"] === "string") {
      toServer("cfrp:auth:register", { username: typeof p["username"] === "string" ? p["username"] : "", pin: p["pin"], pinConfirm: p["pinConfirm"] });
    }
  });
  on("ui:auth:login", (p) => {
    if (typeof p?.["username"] === "string" && typeof p["pin"] === "string") toServer("cfrp:auth:login", { username: p["username"], pin: p["pin"] });
  });
  on("ui:char:lookdone", () => toServer("cfrp:char:lookdone", null));
  on("ui:theme", (p) => {
    const theme = p?.["theme"];
    if (theme === "amber" || theme === "green") toServer("cfrp:theme", { theme });
  });
  on("ui:tab", (p) => {
    const tab = p?.["tab"];
    if (tab === "character" || tab === "interact" || tab === "bounties" || tab === "caravans" || tab === "fence" || tab === "chems" || tab === "career" || tab === "vendor" || tab === "jobs" || tab === "gang" || tab === "stash" || tab === "barter" || tab === "holo" || tab === "map" || tab === "guide" || tab === "admin" || tab === "police") {
      toServer("cfrp:ui:refresh", { tab });
    }
  });
  on("ui:interact", (p) => {
    if (!p || typeof p["targetId"] !== "number" || typeof p["action"] !== "string") return;
    // Relayed as it arrived; the server validates the action and every field.
    Events.emitServer("cfrp:interact", p);
  });
  on("ui:eye:pick", (p) => {
    if (!p || typeof p["token"] !== "number" || typeof p["option"] !== "string") return;
    const pick: { token: number; option: string; amount?: number; reason?: string } = { token: p["token"], option: p["option"] };
    if (typeof p["amount"] === "number") pick.amount = p["amount"];
    if (typeof p["reason"] === "string") pick.reason = p["reason"];
    closeEyeMenu();
    toServer("cfrp:eye:pick", pick);
  });
  on("ui:eye:close", () => closeEyeMenu());
  on("ui:eye:aim", (p) => {
    const x = p?.["x"];
    const y = p?.["y"];
    if (typeof x !== "number" || typeof y !== "number" || !(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return;
    emitEyeInput({ kind: "aim", x, y });
  });
  on("ui:eye:click", () => emitEyeInput({ kind: "click" }));
  on("ui:eye:release", () => emitEyeInput({ kind: "release" }));
  on("ui:duty", () => toServer("cfrp:duty:toggle", null));
  on("ui:radio", (p) => {
    const channel = p?.["channel"];
    toServer("cfrp:radio:tune", { channel: typeof channel === "string" ? channel : null });
  });
  on("ui:bounty:post", (p) => {
    if (!p) return;
    const targetId = p["targetId"];
    const amount = p["amount"];
    const reason = p["reason"];
    if (typeof targetId === "number" && typeof amount === "number" && typeof reason === "string") {
      toServer("cfrp:bounty:post", { targetId, amount, reason });
    }
  });
  on("ui:caravan:start", (p) => {
    if (typeof p?.["routeId"] === "string") toServer("cfrp:caravan:start", { routeId: p["routeId"] });
  });
  on("ui:caravan:abandon", () => toServer("cfrp:caravan:abandon", null));
  on("ui:vendor:buy", (p) => {
    if (typeof p?.["key"] === "string" && typeof p["count"] === "number") toServer("cfrp:vendor:buy", { key: p["key"], count: p["count"] });
  });
  on("ui:vendor:sell", (p) => {
    if (typeof p?.["key"] === "string" && typeof p["count"] === "number") toServer("cfrp:vendor:sell", { key: p["key"], count: p["count"] });
  });
  on("ui:fence:sell", (p) => {
    if (typeof p?.["key"] === "string" && typeof p["count"] === "number") toServer("cfrp:fence:sell", { key: p["key"], count: p["count"] });
  });
  on("ui:fence:buy", (p) => {
    if (typeof p?.["key"] === "string" && typeof p["count"] === "number") toServer("cfrp:fence:buy", { key: p["key"], count: p["count"] });
  });
  on("ui:chem:cook", (p) => {
    if (typeof p?.["recipeId"] === "string") toServer("cfrp:chem:cook", { recipeId: p["recipeId"] });
  });
  on("ui:chem:cancel", () => toServer("cfrp:chem:cancel", null));
  on("ui:giveup", () => toServer("cfrp:bleedout:giveup", null));
  on("ui:career:choose", (p) => {
    if (typeof p?.["career"] === "string") toServer("cfrp:career:choose", { career: p["career"] });
  });
  on("ui:career:craft", (p) => {
    if (typeof p?.["recipeId"] === "string") toServer("cfrp:career:craft", { recipeId: p["recipeId"] });
  });
  on("ui:career:cancel", () => toServer("cfrp:career:cancel", null));
  on("ui:career:point", (p) => {
    const kind = p?.["kind"];
    if (kind === "perk") toServer("cfrp:career:point", { kind: "perk" });
    else if (kind === "special" && typeof p?.["stat"] === "string") toServer("cfrp:career:point", { kind: "special", stat: p["stat"] as never });
  });
  on("ui:career:track", (p) => {
    if (typeof p?.["on"] === "boolean") toServer("cfrp:career:track", { on: p["on"] });
  });
  on("ui:job:take", (p) => {
    if (typeof p?.["jobId"] === "string") toServer("cfrp:job:take", { jobId: p["jobId"] });
  });
  on("ui:job:quit", () => toServer("cfrp:job:quit", null));
  on("ui:job:turnin", () => toServer("cfrp:job:turnin", null));
  on("ui:guide:seen", () => toServer("cfrp:guide:seen", null));
  on("ui:holo:action", (p) => {
    if (!p || typeof p["action"] !== "string") return;
    const str = (k: string): string | undefined => (typeof p[k] === "string" ? (p[k] as string) : undefined);
    toServer("cfrp:holo:action", { action: p["action"], to: str("to"), text: str("text"), code: str("code"), name: str("name") });
  });
  on("ui:trade:action", (p) => {
    // Relayed as it arrived; the server validates every field.
    if (p && typeof p["action"] === "string") Events.emitServer("cfrp:trade:action", { action: p["action"], key: p["key"], count: p["count"], caps: p["caps"] });
  });
  on("ui:chat:send", (p) => {
    const text = typeof p?.["text"] === "string" ? p["text"].replace(/[\u0000-\u001f]/g, "").slice(0, 256).trim() : "";
    if (text) {
      try {
        Chat.send(text);
      } catch (error) {
        console.error(`[cfrp] chat send failed: ${String(error)}`);
      }
    }
  });
  on("ui:chat:close", () => closeChat());
  on("ui:warnlock:ack", (p) => {
    if (warnLock !== null && typeof p?.id === "number") toServer("cfrp:warnlock:ack", { id: p.id });
  });
  on("ui:track:set", (p) => {
    const id = p?.["id"];
    if (id === null || typeof id === "string") toServer("cfrp:track:set", { id: id as string | null });
  });
  on("ui:stash:move", (p) => {
    const dir = p?.["dir"];
    if (typeof p?.["key"] === "string" && (dir === "in" || dir === "out") && typeof p["count"] === "number") toServer("cfrp:stash:move", { key: p["key"], dir, count: p["count"] });
  });
  on("ui:admin:run", (p) => {
    // Staff panel: relayed as it arrived; the server checks staff rights and every argument.
    if (p && typeof p["command"] === "string" && Array.isArray(p["args"])) Events.emitServer("cfrp:admin:run", { command: p["command"], args: p["args"] });
  });
  on("ui:gang:action", (p) => {
    // Relayed as it arrived; the server validates every field.
    if (p && typeof p["action"] === "string") Events.emitServer("cfrp:gang:action", p);
  });
  on("ui:police:action", (p) => {
    // Relayed as it arrived; the server validates every field.
    if (p && typeof p["action"] === "string") Events.emitServer("cfrp:police:action", p);
  });
  on("ui:career:deliver", (p) => {
    if (typeof p?.["key"] === "string") toServer("cfrp:career:deliver", { key: p["key"] });
  });
}

// ---------------------------------------------------------------------------------------------
// Server -> client -> page
// ---------------------------------------------------------------------------------------------

const FORWARDED: readonly ServerToClientEventName[] = [
  "cfrp:billboard:image",
  "cfrp:commands",
  "cfrp:track",
  "cfrp:profile",
  "cfrp:interaction:targets",
  "cfrp:frisk",
  "cfrp:bounties",
  "cfrp:caravan:routes",
  "cfrp:caravan:status",
  "cfrp:fence",
  "cfrp:vendor",
  "cfrp:chems",
  "cfrp:career",
  "cfrp:needs",
  "cfrp:stash",
  "cfrp:trade",
  "cfrp:holo",
  "cfrp:jobs",
  "cfrp:gang",
  "cfrp:police",
  "cfrp:admin",
  "cfrp:bleedout",
  "cfrp:feed",
  "cfrp:admin:propsearch",
  "cfrp:safezone",
  "cfrp:cuffed",
  "cfrp:heist:alert",
  "cfrp:radio:talker",
];

for (const event of FORWARDED) {
  Events.on(event, (...args: unknown[]) => toPage(event, args[0] ?? null));
}

onServer("cfrp:feed", (payload) => {
  if (!Array.isArray(payload?.lines) || !pageReady || viewId === null) return;
  if (!terminalOpen && charScreen === "off") holdOverlayFor("feed", 9500);
});

onServer("cfrp:notify", (payload) => {
  if (typeof payload?.text !== "string") return;
  // Our own toasts (ui/app.js) once the page is up; the game's corner messages until then.
  if (pageReady && viewId !== null) {
    toPage("cfrp:notify", payload);
    if (!terminalOpen && charScreen === "off") holdOverlayFor("toasts", 7000);
  } else Hud.notify(payload.title ? `${payload.title}: ${payload.text}` : payload.text);
});

onServer("cfrp:levelup", (payload) => {
  if (typeof payload?.level !== "number") return;
  if (pageReady && viewId !== null) {
    toPage("cfrp:levelup", payload);
    if (!terminalOpen && charScreen === "off") holdOverlayFor("levelup", 7500);
    return;
  }
  let shown = false;
  try {
    shown = Hud.showBanner(`Wasteland level ${payload.level}`, "completed");
  } catch {
    shown = false;
  }
  if (!shown) Hud.notify(`Wasteland level ${payload.level}! +${payload.points} level point(s).`);
});

onServer("cfrp:hud", (payload) => {
  if (typeof payload?.text !== "string") return;
  let shown = false;
  try {
    if (payload.kind === "banner") shown = Hud.showBanner(payload.text, payload.style === "added" ? "started" : payload.style);
    else shown = Hud.showObjective(payload.text, payload.style === "started" ? "added" : payload.style);
  } catch {
    shown = false;
  }
  // The quest widgets need a quest of the game's to lend them; fall back to a corner message.
  if (!shown) Hud.notify(payload.kind === "banner" ? `${payload.style === "completed" ? "Completed" : "Started"}: ${payload.text}` : payload.text);
});

onServer("cfrp:idcard", (payload) => {
  toPage("cfrp:idcard", payload);
  if (pageReady && !terminalOpen) holdOverlayFor("idcard", 8000);
  else if (!pageReady) Hud.notify(`${payload.characterName}: ${payload.rankTitle}, ${payload.factionName}`);
});

onServer("cfrp:progress", (payload) => {
  toPage("cfrp:progress", payload);
  setOverlayReason(`progress:${payload.id}`, payload.progress >= 0);
  if (!pageReady && payload.progress >= 0) Hud.showSubtitle(`${payload.label} ${Math.round(payload.progress * 100)}%`, 1.2);
});

onServer("cfrp:ui:open", (payload) => {
  const tab = payload?.tab;
  if (tab) openTerminal(tab, false);
});

onServer("cfrp:ui:close", () => closeTerminal());

onServer("cfrp:charselect", (payload) => {
  if (!payload || !Array.isArray(payload.characters)) return;
  const wasActive = charScreen !== "off";
  if (charScreen !== "editing") showCharScreen();
  toPage("cfrp:charselect", payload);
  if (!wasActive) notifyCharScreen(true);
});

onServer("cfrp:auth", (payload) => {
  if (!payload || typeof payload.mode !== "string") return;
  const wasActive = charScreen !== "off";
  showCharScreen();
  toPage("cfrp:auth", payload);
  if (!wasActive) notifyCharScreen(true);
});

onServer("cfrp:unstuck", () => unstick());

onServer("cfrp:charstage", (payload) => {
  if (!payload || typeof payload.stage !== "string") return;
  toPage("cfrp:charstage", payload);
  switch (payload.stage) {
    case "editing":
      stepAsideForEditor();
      break;
    case "closed":
      if (charScreen !== "off") {
        hideCharScreen();
        notifyCharScreen(false);
      }
      releaseInput();
      break;
    default:
      if (charScreen !== "open") {
        const wasActive = charScreen !== "off";
        showCharScreen();
        if (!wasActive) notifyCharScreen(true);
      }
  }
});

// ---------------------------------------------------------------------------------------------
// Focus management
// ---------------------------------------------------------------------------------------------

/**
 * A form control in the page (bounty reason, caps amount) gained or lost keyboard focus. While one
 * holds it, keystrokes must reach the page, not the game: make sure the view owns input, even if it
 * was only showing as a passive overlay. When it lets go and no terminal is open, hand input back.
 */
Events.on("browserInputFocusChange", (event) => {
  if (viewId === null || event.viewId !== viewId) return;
  pageTyping = event.focused;
  if (pageTyping && !viewFocused) {
    Web.focusView(viewId, true);
    viewFocused = true;
  } else if (!pageTyping && !terminalOpen && !chatOpen && warnLock === null && charScreen !== "open" && viewFocused) {
    Web.focusView(viewId, false);
    viewFocused = false;
  }
});

Events.on("browserDocumentReady", (event) => {
  if (viewId !== null && event.viewId === viewId) console.log("[cfrp] terminal document ready");
});

Events.on("browserLoadingFailed", (event) => {
  if (viewId === null || event.viewId !== viewId || !event.isMainFrame) return;
  // No page, no custom chat: give the game's own back so nobody is left without one.
  if (customChat) setCustomChat(false);
  console.error(`[cfrp] terminal failed to load (${event.errorCode}): ${event.description}`);
  Hud.notify("Terminal UI failed to load; chat commands still work (/help).");
});

Events.on("browserConsoleMessage", (event) => {
  if (viewId !== null && event.viewId === viewId && (event.severity === "error" || event.severity === "fatal")) {
    console.error(`[cfrp:ui] ${event.message} (${event.source}:${event.line})`);
  }
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName === RESOURCE_NAME && customChat) {
    try {
      Chat.setUIVisible(true);
    } catch {
      /* game already gone */
    }
  }
  if (resourceName === RESOURCE_NAME) destroyView();
});

// Created hidden at load so the first F2 is instant.
try {
  createView();
} catch (error) {
  console.error(`[cfrp] could not create the UI view: ${String(error)}`);
}
