/**
 * Owner claim: how the server owner gets staff access without touching the database.
 *
 * While no owner account is bound, the server makes a random one-time code at start, writes it to
 * fmp-data/commonwealth-rp/owner-claim.txt and prints it in the server log. Only someone who can
 * read the server's files or console can see it. The owner types `/claimowner <code>` in game and
 * their verified `accountId` becomes an owner account (saved with the other owner bindings, in
 * MySQL or world.json). The code then dies and the file is deleted.
 *
 * `cfrp-owner-code` in the server console makes a fresh code at any time (to add a second owner).
 * Wrong guesses are rate-limited per account and in total, and every attempt is logged.
 */
import { CHAT_COLORS } from "../shared/config.js";
import { audit, bindOwnerAccount, ownerCount } from "./database.js";
import { DATA_DIR } from "./storage.js";
import { chatTo, getSession, notify, pushProfile, send, type Session } from "./players.js";
import { hudConfig } from "./vendors.js";
import type { CommandRouter } from "./index.js";

declare const require: (id: string) => any;
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

export const CLAIM_FILE: string = path.join(DATA_DIR, "owner-claim.txt");

/** Wrong codes one account may try in ACCOUNT_WINDOW_MS. */
const ACCOUNT_TRIES = 5;
const ACCOUNT_WINDOW_MS = 10 * 60 * 1000;
/** Wrong codes in total before the code is burned (a new one needs the console). */
const TOTAL_TRIES = 25;

let code: string | null = null;
let wrongTotal = 0;
const wrongByAccount = new Map<string, number[]>();

function newCode(): string {
  // 15 characters from an alphabet without look-alikes: about 74 bits.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes: Uint8Array = crypto.randomBytes(15);
  let out = "";
  for (let i = 0; i < 15; i++) out += alphabet[bytes[i]! % alphabet.length];
  return `${out.slice(0, 5)}-${out.slice(5, 10)}-${out.slice(10)}`;
}

function normalize(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function removeFile(): void {
  try {
    fs.rmSync(CLAIM_FILE, { force: true });
  } catch {
    /* already gone */
  }
}

/** Makes (and publishes to the console and the claim file) a fresh code. */
export function issueCode(reason: string): string {
  code = newCode();
  wrongTotal = 0;
  wrongByAccount.clear();
  const text = [
    "Commonwealth Frontier RP: owner claim code",
    "",
    `  ${code}`,
    "",
    "Join the server, log in, and type in chat:",
    `  /claimowner ${code}`,
    "",
    "That account becomes an owner (staff) account. The code works once and dies at the next",
    "restart. Keep it secret: anyone who types it first becomes an owner.",
    `Made ${new Date().toISOString()} (${reason}).`,
    "",
  ].join("\n");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CLAIM_FILE, text, { mode: 0o600 });
  } catch (error) {
    console.error(`[cfrp] could not write ${CLAIM_FILE}: ${String(error)}`);
  }
  console.log("[cfrp] ==================================================================");
  console.log(`[cfrp] OWNER CLAIM CODE: ${code}`);
  console.log(`[cfrp] In game, type: /claimowner ${code}   (also saved in ${CLAIM_FILE})`);
  console.log("[cfrp] ==================================================================");
  return code;
}

export function claimPending(): boolean {
  return code !== null;
}

function tooManyTries(accountId: string): boolean {
  const now = Date.now();
  const recent = (wrongByAccount.get(accountId) ?? []).filter((t) => t > now - ACCOUNT_WINDOW_MS);
  wrongByAccount.set(accountId, recent);
  return recent.length >= ACCOUNT_TRIES;
}

function claim(session: Session, attempt: string): void {
  const { player } = session;
  const who = `${player.nickname} (account ${session.accountId}, server id ${session.id})`;
  if (!session.authenticated) return notify(player, "Log in first, then claim.", "warning");
  if (code === null) {
    audit("owner", `claim attempt with no code active by ${who}`);
    return chatTo(player, "There is no owner code to claim. The server console can make one: cfrp-owner-code", CHAT_COLORS.warning);
  }
  if (tooManyTries(session.accountId)) {
    audit("owner", `claim rate-limited for ${who}`);
    return chatTo(player, "Too many wrong codes. Wait 10 minutes.", CHAT_COLORS.danger);
  }
  const given = crypto.createHash("sha256").update(normalize(attempt)).digest();
  const wanted = crypto.createHash("sha256").update(normalize(code)).digest();
  const ok = given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
  if (!ok) {
    wrongTotal += 1;
    wrongByAccount.get(session.accountId)!.push(Date.now());
    audit("owner", `WRONG claim code from ${who} (${wrongTotal} wrong in total)`);
    console.warn(`[cfrp] wrong owner claim code from ${who}`);
    if (wrongTotal >= TOTAL_TRIES) {
      code = null;
      removeFile();
      console.warn("[cfrp] owner claim code burned after too many wrong guesses; make a new one with cfrp-owner-code");
    }
    return chatTo(player, "That code is wrong.", CHAT_COLORS.danger);
  }
  if (!bindOwnerAccount(null, session.accountId)) return chatTo(player, "Couldn't bind this account. Check the server log.", CHAT_COLORS.danger);
  code = null;
  removeFile();
  audit("owner", `owner claimed by ${who}`);
  console.log(`[cfrp] ${who} claimed owner: staff commands unlocked for that account`);
  pushProfile(player);
  send(player, "cfrp:hudconfig", { ...hudConfig(), staff: true });
  chatTo(player, "You are now an owner. Staff commands are unlocked (/help Admin). The claim code is used up.", CHAT_COLORS.success);
}

/** The refusal for an admin command, telling the owner how to get in when nobody owns the server yet. */
export function adminRefusal(): string {
  if (ownerCount() === 0) {
    return `No owner is set up yet. The claim code is in ${path.join("fmp-data", "commonwealth-rp", "owner-claim.txt")} and the server log: type /claimowner <code>.`;
  }
  return "You do not have permission to use that.";
}

export function init(router: CommandRouter): void {
  router.register({
    name: "claimowner",
    usage: "/claimowner <code>",
    description: "Become the server owner with the one-time code from the server's files.",
    category: "General",
    allowInLobby: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (session) claim(session, args.join(""));
    },
  });
}

/** Console: `cfrp-owner-code` makes a fresh code (for a second owner, or after one was burned). */
export function consoleOwnerCode(): void {
  issueCode("asked for in the server console");
}

export function start(): void {
  if (ownerCount() === 0) issueCode("no owner account is bound yet");
  else {
    code = null;
    removeFile();
    console.log(`[cfrp] owner accounts bound: ${ownerCount()} (cfrp-owner-code in the console makes a claim code for another)`);
  }
}

export function stop(): void {
  code = null;
}
