/**
 * Server login: a username and a 4-digit PIN, asked before the character screen.
 *
 * It sits on top of the verified fallout.mp account, never instead of it: the username and PIN
 * belong to `player.accountId`, so a PIN only works from the account that set it. Four digits are
 * weak on their own, so:
 *   - PINs are stored as scrypt hashes with a per-account salt and a server-wide secret ("pepper")
 *     that is not in the database (CFRP_PIN_PEPPER, or <data dir>/pin-pepper.key, created on first
 *     start). A copied database alone does not give the PINs away.
 *   - ACCOUNTS.maxFailures wrong tries lock logins for ACCOUNTS.lockoutMinutes. The count is saved
 *     with the account, so reconnecting does not reset it.
 *   - PINs like 0000, 1234 or 9876 are refused at registration.
 * Staff can clear a forgotten PIN with /resetpin or the cfrp-reset-pin console command; the player
 * then picks a new one and keeps their username.
 */
import { ACCOUNTS, CHAT_COLORS } from "../shared/config.js";
import type { AuthDTO, ClientToServerEventName } from "../shared/types.js";
import {
  accountIdForUsername,
  audit,
  claimUsername,
  getCachedAccount,
  isUsernameFree,
  isValidAccountId,
  loadAccount,
  markAccountDirty,
  releaseAccount,
  saveAccount,
  type AccountRecord,
} from "./database.js";
import { DATA_DIR } from "./storage.js";
import { asObject, chatTo, everySession, findPlayer, getSession, notify, send, type Session } from "./players.js";
import type { CommandRouter } from "./index.js";

// ---------------------------------------------------------------------------------------------
// node:crypto, declared by hand (no @types/node in this project)
// ---------------------------------------------------------------------------------------------

interface Bytes {
  readonly length: number;
  toString(encoding: "hex"): string;
}

interface NodeCrypto {
  randomBytes(size: number): Bytes;
  scrypt(
    password: string,
    salt: Bytes,
    keylen: number,
    options: { N: number; r: number; p: number; maxmem: number },
    callback: (error: Error | null, derived: Bytes) => void,
  ): void;
  timingSafeEqual(a: Bytes, b: Bytes): boolean;
}

interface NodeFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, data: string, options: { encoding: "utf8"; mode: number }): void;
  mkdirSync(path: string, options: { recursive: boolean }): void;
}

interface NodeRequire {
  (id: "node:crypto"): NodeCrypto;
  (id: "node:fs"): NodeFs;
}

declare const require: NodeRequire;
declare const Buffer: { from(text: string, encoding: "hex"): Bytes };
declare const process: { env: Record<string, string | undefined> };

const crypto = require("node:crypto");
const fs = require("node:fs");

// ---------------------------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------------------------

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 32;

let pepper: string | null = null;

/** The server-wide secret mixed into every PIN hash. Keep a backup: losing it voids every PIN. */
function getPepper(): string {
  if (pepper !== null) return pepper;
  const fromEnv = process.env["CFRP_PIN_PEPPER"];
  if (fromEnv && fromEnv.length >= 16) return (pepper = fromEnv);
  const file = `${DATA_DIR}/pin-pepper.key`;
  if (fs.existsSync(file)) {
    const stored = fs.readFileSync(file, "utf8").trim();
    if (stored.length >= 16) return (pepper = stored);
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const fresh = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, `${fresh}\n`, { encoding: "utf8", mode: 0o600 });
  console.warn(`[cfrp] created ${file}: back it up with your database, every PIN depends on it`);
  return (pepper = fresh);
}

function derive(pin: string, salt: Bytes): Promise<Bytes> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(`${pin}:${getPepper()}`, salt, KEY_LENGTH, SCRYPT, (error, derived) => (error ? reject(error) : resolve(derived)));
  });
}

/** `scrypt$<N>$<salt hex>$<hash hex>`. Runs on Node's thread pool, not the game thread. */
export async function hashPin(pin: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await derive(pin, salt);
  return `scrypt$${SCRYPT.N}$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  const [scheme, n, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || Number(n) !== SCRYPT.N || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await derive(pin, Buffer.from(saltHex, "hex"));
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

const USERNAME = new RegExp(`^[A-Za-z][A-Za-z0-9_]{${ACCOUNTS.usernameMin - 1},${ACCOUNTS.usernameMax - 1}}$`);
const PIN = new RegExp(`^\\d{${ACCOUNTS.pinLength}}$`);

export function usernameProblem(name: string, accountId: string | null): string | null {
  if (!USERNAME.test(name)) {
    return `Usernames are ${ACCOUNTS.usernameMin}-${ACCOUNTS.usernameMax} letters, numbers or _, starting with a letter.`;
  }
  if ((ACCOUNTS.reservedUsernames as readonly string[]).includes(name.toLowerCase())) return "That username is reserved.";
  if (!isUsernameFree(name, accountId)) return "That username is taken.";
  return null;
}

/** Refuses PINs anyone would try first: one digit repeated, or a straight run up or down. */
export function pinProblem(pin: string): string | null {
  if (!PIN.test(pin)) return `Your PIN is exactly ${ACCOUNTS.pinLength} digits.`;
  const digits = pin.split("").map(Number);
  const steps = digits.slice(1).map((d, i) => d - (digits[i] ?? 0));
  if (steps.every((s) => s === 0)) return "Pick a PIN that is not one digit repeated.";
  if (steps.every((s) => s === 1) || steps.every((s) => s === -1)) return "Pick a PIN that is not a straight run like 1234.";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------------------------

function modeOf(account: AccountRecord): AuthDTO["mode"] {
  if (account.pinHash) return "login";
  return account.username ? "setpin" : "register";
}

function lockedFor(account: AccountRecord): number {
  return Math.max(0, Math.ceil((account.lockedUntil - Date.now()) / 1000));
}

export function sendAuth(session: Session, error: string | null = null, attemptsLeft: number | null = null): void {
  const account = session.account;
  const mode = modeOf(account);
  send(session.player, "cfrp:auth", {
    mode,
    username: mode === "setpin" ? account.username : null,
    accountTag: session.accountId.slice(-6).toUpperCase(),
    error,
    attemptsLeft,
    lockedForSeconds: lockedFor(account),
    rules: { usernameMin: ACCOUNTS.usernameMin, usernameMax: ACCOUNTS.usernameMax, pinLength: ACCOUNTS.pinLength },
  });
}

/** Called by the character screen once the account is loaded and the player is not logged in. */
export function beginAuth(session: Session): void {
  session.stage = "auth";
  sendAuth(session);
}

let onAuthenticated: ((session: Session) => void) | null = null;

/** The character screen registers what happens after a good login. */
export function setAuthenticatedHandler(handler: (session: Session) => void): void {
  onAuthenticated = handler;
}

function succeed(session: Session, how: string): void {
  const account = session.account;
  account.pinFailures = 0;
  account.lockedUntil = 0;
  account.lastLoginAt = Date.now();
  markAccountDirty(session.accountId);
  void saveAccount(session.accountId);
  session.authenticated = true;
  audit("auth", `${session.accountId} (${session.player.nickname}) ${how} as "${account.username ?? ""}"`);
  onAuthenticated?.(session);
}

// ---------------------------------------------------------------------------------------------
// Client events
// ---------------------------------------------------------------------------------------------

/** Sessions with a hash running: one attempt at a time per player. */
const busy = new Set<number>();
const lastAttempt = new Map<number, number>();
const ATTEMPT_INTERVAL_MS = 1000;

function handleAuth(event: ClientToServerEventName, handler: (session: Session, data: Record<string, unknown>) => Promise<void>): void {
  Events.onClient(event, (player: Player, payload?: unknown) => {
    if (!(player instanceof Player)) return;
    const session = getSession(player);
    if (!session || !session.accountLoaded || session.authenticated || session.stage !== "auth" || busy.has(player.id)) return;
    const now = Date.now();
    if (now - (lastAttempt.get(player.id) ?? 0) < ATTEMPT_INTERVAL_MS) return;
    lastAttempt.set(player.id, now);
    const data = asObject(payload);
    if (!data) return sendAuth(session, "Fill in the form.");
    busy.add(player.id);
    handler(session, data)
      .catch((error: unknown) => {
        console.error(`[cfrp] ${event} from ${player.nickname} failed: ${String(error)}`);
        if (getSession(player) === session) sendAuth(session, "Something went wrong. Try again.");
      })
      .finally(() => busy.delete(player.id));
  });
}

handleAuth("cfrp:auth:register", async (session, data) => {
  const account = session.account;
  if (account.pinHash) return sendAuth(session); // already registered: log in instead
  const pin = typeof data["pin"] === "string" ? data["pin"] : "";
  const confirm = typeof data["pinConfirm"] === "string" ? data["pinConfirm"] : "";

  let username = account.username;
  if (!username) {
    const wanted = typeof data["username"] === "string" ? data["username"].trim() : "";
    const problem = usernameProblem(wanted, session.accountId);
    if (problem) return sendAuth(session, problem);
    username = wanted;
  }
  const pinError = pinProblem(pin);
  if (pinError) return sendAuth(session, pinError);
  if (pin !== confirm) return sendAuth(session, "The two PINs do not match.");

  const how = account.username ? "set a new PIN" : "registered";
  const hash = await hashPin(pin);
  if (getSession(session.player) !== session) return; // left while hashing
  if (!account.username && !claimUsername(account, username)) return sendAuth(session, "That username was just taken.");
  account.pinHash = hash;
  succeed(session, how);
});

handleAuth("cfrp:auth:login", async (session, data) => {
  const account = session.account;
  if (!account.pinHash) return sendAuth(session);
  if (lockedFor(account) > 0) return sendAuth(session, "Too many wrong tries. Wait for the lock to lift.");
  const username = typeof data["username"] === "string" ? data["username"].trim() : "";
  const pin = typeof data["pin"] === "string" ? data["pin"] : "";

  // The username must be this account's own; a wrong one counts as a failed try, like a wrong PIN.
  const nameMatches = account.username !== null && username.toLowerCase() === account.username.toLowerCase();
  const pinMatches = PIN.test(pin) && (await verifyPin(pin, account.pinHash));
  if (getSession(session.player) !== session) return;
  if (nameMatches && pinMatches) return succeed(session, "logged in");

  account.pinFailures += 1;
  const left = ACCOUNTS.maxFailures - account.pinFailures;
  if (left <= 0) {
    account.pinFailures = 0;
    account.lockedUntil = Date.now() + ACCOUNTS.lockoutMinutes * 60 * 1000;
    audit("auth", `${session.accountId} (${session.player.nickname}) locked out for ${ACCOUNTS.lockoutMinutes} min after ${ACCOUNTS.maxFailures} wrong tries`);
  }
  markAccountDirty(session.accountId);
  void saveAccount(session.accountId);
  sendAuth(session, left <= 0 ? `Too many wrong tries. Logins are locked for ${ACCOUNTS.lockoutMinutes} minutes.` : "Wrong username or PIN.", left > 0 ? left : null);
});

Events.on("playerDisconnect", (player: Player) => {
  busy.delete(player.id);
  lastAttempt.delete(player.id);
});

// ---------------------------------------------------------------------------------------------
// Staff: reset a forgotten PIN, lift a lockout
// ---------------------------------------------------------------------------------------------

function clearPin(account: AccountRecord): void {
  account.pinHash = null;
  account.pinFailures = 0;
  account.lockedUntil = 0;
  markAccountDirty(account.accountId);
}

/** Applies a change to an account by server id (online) or username (online or not). */
async function withAccount(target: string, change: (account: AccountRecord) => void): Promise<string> {
  const online = /^\d+$/.test(target)
    ? everySession().find((s) => s.id === Number(target))
    : everySession().find((s) => s.account.username?.toLowerCase() === target.toLowerCase());
  if (online) {
    if (!online.accountLoaded) return "Their account is still loading; try again in a moment.";
    change(online.account);
    void saveAccount(online.accountId);
    if (!online.authenticated && online.stage === "auth") sendAuth(online);
    return `Done for ${online.account.username ?? online.player.nickname} (#${online.id}).`;
  }
  const accountId = /^[0-9a-f]{32}$/i.test(target) ? target.toLowerCase() : accountIdForUsername(target);
  if (!accountId || !isValidAccountId(accountId)) return `No account named "${target}".`;
  const cached = getCachedAccount(accountId);
  const account = cached ?? (await loadAccount(accountId, ""));
  change(account);
  if (cached) void saveAccount(accountId);
  else await releaseAccount(accountId); // saves, then forgets it again
  return `Done for ${account.username ?? accountId} (offline).`;
}

export function resetPin(target: string, by: string): Promise<string> {
  return withAccount(target, (account) => {
    clearPin(account);
    audit("admin", `${by} reset the PIN of ${account.accountId} ("${account.username ?? ""}")`);
  });
}

export function unlockLogin(target: string, by: string): Promise<string> {
  return withAccount(target, (account) => {
    account.pinFailures = 0;
    account.lockedUntil = 0;
    markAccountDirty(account.accountId);
    audit("admin", `${by} lifted the login lock of ${account.accountId} ("${account.username ?? ""}")`);
  });
}

export function init(router: CommandRouter): void {
  router.register({
    name: "resetpin",
    usage: "/resetpin <id|username>",
    description: "Admin: clear a forgotten PIN; they pick a new one on their next login.",
    category: "Admin",
    adminOnly: true,
    handler: async ({ player, args }) => {
      const target = args[0];
      if (!target) return chatTo(player, "Usage: /resetpin <id|username>", CHAT_COLORS.warning);
      const found = /^\d+$/.test(target) ? findPlayer(target, true) : null;
      if (found && "error" in found) return chatTo(player, found.error, CHAT_COLORS.warning);
      notify(player, await resetPin(target, player.nickname), "success");
    },
  });

  router.register({
    name: "unlocklogin",
    usage: "/unlocklogin <id|username>",
    description: "Admin: lift a login lockout after too many wrong PINs.",
    category: "Admin",
    adminOnly: true,
    handler: async ({ player, args }) => {
      const target = args[0];
      if (!target) return chatTo(player, "Usage: /unlocklogin <id|username>", CHAT_COLORS.warning);
      notify(player, await unlockLogin(target, player.nickname), "success");
    },
  });
}
