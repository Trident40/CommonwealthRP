/**
 * Reports and warnings.
 *
 *  - /report <what happened>: opens a ticket that every online staff member sees at once (a toast
 *    and a chat line) and in the TICKETS list of the admin panel. Staff /claim it, /treply to the
 *    player, and /closeticket it. Tickets are kept in MySQL (cfrp_documents, kind "ticket").
 *  - /warn <player> <reason>: a formal warning on the player's account, shown to them in a toast
 *    and kept for good (kind "warns", one document per account). /warns lists them; /delwarn
 *    removes one given in error. Every step goes to the audit log.
 */
import { CHAT_COLORS, REPORTS } from "../shared/config.js";
import type { TicketDTO, WarningDTO } from "../shared/types.js";
import { allDocs, audit, deleteDoc, getDoc, putDoc } from "./database.js";
import {
  addCharacterLoadedHook,
  addDisconnectHook,
  allSessions,
  chatTo,
  everySession,
  findPlayer,
  getSession,
  getSessionById,
  handleClient,
  isAdmin,
  notify,
  send,
  setWarnHold,
  toast,
  type Session,
} from "./players.js";
import type { CommandRouter } from "./index.js";

interface Ticket {
  id: number;
  fromAccount: string;
  fromName: string;
  aboutAccount: string | null;
  aboutName: string | null;
  text: string;
  at: number;
  status: "open" | "claimed" | "closed";
  claimedBy: string | null;
  closedBy: string | null;
  closedAt: number;
  note: string;
  where: string;
}

interface WarnDoc {
  account: string;
  list: { at: number; by: string; reason: string; character: string; ackAt?: number }[];
}

const lastReport = new Map<string, number>();
let refreshPanels: () => void = () => undefined;

/** admin.ts hands in how to refresh every open panel. */
export function setPanelRefresher(fn: () => void): void {
  refreshPanels = fn;
}

function tickets(): Ticket[] {
  return Object.values(allDocs<Ticket>("ticket")).filter((t) => t && typeof t.id === "number");
}

function nextTicketId(): number {
  return tickets().reduce((max, t) => Math.max(max, t.id), 0) + 1;
}

function sessionOfAccount(account: string): Session | null {
  return allSessions().find((s) => s.accountId === account) ?? null;
}

function staffOnline(): Session[] {
  return everySession().filter((s) => isAdmin(s.player));
}

function staffName(player: Player): string {
  const s = getSession(player);
  return s?.characterLoaded ? `${s.record.characterName} (${player.nickname})` : player.nickname;
}

function clean(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, REPORTS.maxLength);
}

export function ticketsForPanel(): TicketDTO[] {
  return tickets()
    .filter((t) => t.status !== "closed")
    .sort((a, b) => a.id - b.id)
    .slice(0, 40)
    .map((t) => ({
      id: t.id,
      fromName: t.fromName,
      fromServerId: sessionOfAccount(t.fromAccount)?.id ?? null,
      aboutName: t.aboutName,
      text: t.text,
      at: t.at,
      status: t.status,
      claimedBy: t.claimedBy,
    }));
}

export function warningsOf(account: string): { count: number; latest: WarningDTO[] } {
  const doc = getDoc<WarnDoc>("warns", account);
  const list = Array.isArray(doc?.list) ? doc!.list : [];
  return { count: list.length, latest: list.slice(-REPORTS.warnHistoryShown).reverse().map((w) => ({ at: w.at, by: w.by, reason: w.reason, ackAt: w.ackAt ?? 0 })) };
}

// ---------------------------------------------------------------------------------------------
// Warning lock screen: a warning takes over the player's screen until they accept it. They are
// frozen and unhurtable meanwhile; ACCEPT unlocks after a few seconds. Unread warnings (given while
// offline, or left by disconnecting) come up again on their next spawn. The acceptance time is kept.
// ---------------------------------------------------------------------------------------------

/** Player id -> the warning (its timestamp) on their screen, and the resend timer. */
const lockShown = new Map<number, { id: number; timer: Timeout }>();

function firstUnread(account: string): { w: WarnDoc["list"][number]; n: number } | null {
  const doc = getDoc<WarnDoc>("warns", account);
  if (!doc || !Array.isArray(doc.list)) return null;
  const i = doc.list.findIndex((w) => !w.ackAt);
  return i < 0 ? null : { w: doc.list[i]!, n: i + 1 };
}

function showLock(session: Session): void {
  if (!REPORTS.warnLockScreen || !session.characterLoaded) return;
  const next = firstUnread(session.accountId);
  const old = lockShown.get(session.id);
  if (old) clearInterval(old.timer);
  if (!next) {
    lockShown.delete(session.id);
    setWarnHold(session, false);
    return;
  }
  const payload = {
    active: true,
    id: next.w.at,
    reason: next.w.reason,
    by: next.w.by,
    count: next.n,
    at: next.w.at,
    acceptAfterMs: REPORTS.warnAcceptAfterSeconds * 1000,
  };
  setWarnHold(session, true);
  send(session.player, "cfrp:warnlock", payload);
  const id = session.id;
  // Again now and then while unread: a reload or a page that came up late still gets it.
  const timer = setInterval(() => {
    const again = getSessionById(id);
    if (!again?.characterLoaded || lockShown.get(id)?.id !== payload.id) return;
    send(again.player, "cfrp:warnlock", { ...payload, acceptAfterMs: 0 });
  }, REPORTS.warnResendSeconds * 1000);
  lockShown.set(id, { id: payload.id, timer });
}

function acceptWarning(session: Session, id: number): void {
  const shown = lockShown.get(session.id);
  if (!shown || shown.id !== id) return;
  const doc = getDoc<WarnDoc>("warns", session.accountId);
  const w = doc?.list?.find((x) => x.at === id);
  if (!doc || !w) return;
  if (Date.now() - shownAt(session.id) < REPORTS.warnAcceptAfterSeconds * 1000 - 500) return; // too quick
  w.ackAt = Date.now();
  putDoc("warns", session.accountId, doc);
  audit("admin", `${session.accountId} (${session.record.characterName}) accepted warning from ${w.by}: ${w.reason}`);
  clearInterval(shown.timer);
  lockShown.delete(session.id);
  send(session.player, "cfrp:warnlock", { active: false, id, reason: "", by: "", count: 0, at: 0, acceptAfterMs: 0 });
  // Another unread one waiting? Show it; otherwise let go.
  if (firstUnread(session.accountId)) setTimeout(() => {
    const again = getSessionById(session.id);
    if (again) { lockShownAt.set(again.id, Date.now()); showLock(again); }
  }, 600);
  else setWarnHold(session, false);
  refreshPanels();
}

const lockShownAt = new Map<number, number>();
function shownAt(id: number): number {
  return lockShownAt.get(id) ?? 0;
}

handleClient("cfrp:warnlock:ack", 500, (session, payload) => {
  const id = (payload as { id?: unknown } | null)?.id;
  if (typeof id === "number") acceptWarning(session, id);
});

addCharacterLoadedHook((session) => {
  const id = session.id;
  setTimeout(() => {
    const again = getSessionById(id);
    if (again?.characterLoaded && firstUnread(again.accountId)) {
      lockShownAt.set(id, Date.now());
      showLock(again);
    }
  }, 4000);
});

addDisconnectHook((session) => {
  const shown = lockShown.get(session.id);
  if (shown) clearInterval(shown.timer);
  lockShown.delete(session.id);
  lockShownAt.delete(session.id);
});

function findTicket(player: Player, raw: string | undefined): Ticket | null {
  const id = Number(String(raw ?? "").replace(/^#/, ""));
  const t = Number.isInteger(id) ? getDoc<Ticket>("ticket", String(id)) : null;
  if (!t) notify(player, `No ticket #${raw ?? "?"}.`, "warning", "admin");
  return t;
}

function prune(): void {
  const cutoff = Date.now() - REPORTS.keepClosedDays * 86_400_000;
  for (const t of tickets()) if (t.status === "closed" && t.closedAt < cutoff) deleteDoc("ticket", String(t.id));
}

export function init(router: CommandRouter): void {
  setInterval(prune, 3_600_000);
  setTimeout(prune, 60_000);

  router.register({
    name: "report",
    aliases: ["ticket", "helpme"],
    usage: "/report [player] <what happened>",
    description: "Tell the staff about a problem or a player. Name a player by id first to report them.",
    category: "General",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    allowInLobby: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session?.authenticated) return notify(player, "Log in first.", "warning");
      const now = Date.now();
      const wait = (lastReport.get(session.accountId) ?? 0) + REPORTS.cooldownSeconds * 1000 - now;
      if (wait > 0) return notify(player, `You just sent a report. Try again in ${Math.ceil(wait / 1000)} s.`, "info");
      const open = tickets().filter((t) => t.fromAccount === session.accountId && t.status !== "closed").length;
      if (open >= REPORTS.maxOpenPerPlayer) return notify(player, `You have ${open} open reports. Wait for staff to answer them.`, "warning");
      let about: Session | null = null;
      let words = args;
      if (args.length > 1 && /^#?\d+$/.test(args[0]!)) {
        const found = findPlayer(args[0]!.replace(/^#/, ""), true);
        if (!("error" in found)) {
          about = getSession(found.player);
          words = args.slice(1);
        }
      }
      const text = clean(words.join(" "));
      if (text.length < 5) return notify(player, "Usage: /report [player id] <what happened> (a few words at least).", "warning");
      lastReport.set(session.accountId, now);
      const p = player.position;
      const ticket: Ticket = {
        id: nextTicketId(),
        fromAccount: session.accountId,
        fromName: session.characterLoaded ? session.record.characterName : player.nickname,
        aboutAccount: about?.accountId ?? null,
        aboutName: about ? (about.characterLoaded ? about.record.characterName : about.player.nickname) : null,
        text,
        at: now,
        status: "open",
        claimedBy: null,
        closedBy: null,
        closedAt: 0,
        note: "",
        where: `${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}`,
      };
      putDoc("ticket", String(ticket.id), ticket);
      audit("admin", `ticket #${ticket.id} from ${session.accountId} (${ticket.fromName})${ticket.aboutAccount ? ` about ${ticket.aboutAccount}` : ""}: ${text}`);
      const staff = staffOnline();
      for (const s of staff) {
        toast(s.player, "admin", `Report #${ticket.id}`, `${ticket.fromName}${ticket.aboutName ? ` about ${ticket.aboutName}` : ""}: ${text}`, "warning");
        chatTo(s.player, `[REPORT #${ticket.id}] ${ticket.fromName} (#${player.id})${ticket.aboutName ? ` about ${ticket.aboutName}` : ""}: ${text}  ·  /claim ${ticket.id}`, CHAT_COLORS.admin);
      }
      notify(player, staff.length > 0 ? `Report #${ticket.id} sent to ${staff.length} staff member(s) online.` : `Report #${ticket.id} saved. No staff are online; they'll see it when they join.`, "success");
      refreshPanels();
    },
  });

  router.register({
    name: "tickets",
    usage: "/tickets",
    description: "Admin: list open reports.",
    category: "Admin",
    adminOnly: true,
    allowInLobby: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      const list = ticketsForPanel();
      if (list.length === 0) return notify(player, "No open reports.", "info", "admin");
      for (const t of list) chatTo(player, `#${t.id} [${t.status.toUpperCase()}${t.claimedBy ? ` by ${t.claimedBy}` : ""}] ${t.fromName}${t.aboutName ? ` about ${t.aboutName}` : ""}: ${t.text}`, CHAT_COLORS.admin);
    },
  });

  router.register({
    name: "claim",
    usage: "/claim <ticket>",
    description: "Admin: take a report on.",
    category: "Admin",
    adminOnly: true,
    allowInLobby: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const t = findTicket(player, args[0]);
      if (!t) return;
      if (t.status === "closed") return notify(player, `Ticket #${t.id} is closed.`, "info", "admin");
      t.status = "claimed";
      t.claimedBy = staffName(player);
      putDoc("ticket", String(t.id), t);
      audit("admin", `${player.nickname} claimed ticket #${t.id}`);
      for (const s of staffOnline()) if (s.player !== player) chatTo(s.player, `[REPORT #${t.id}] claimed by ${t.claimedBy}`, CHAT_COLORS.admin);
      notify(player, `You have ticket #${t.id}. /treply ${t.id} <text> answers the player, /closeticket ${t.id} closes it.`, "success", "admin");
      const from = sessionOfAccount(t.fromAccount);
      if (from) notify(from.player, `Staff picked up your report #${t.id}.`, "info", "admin");
      refreshPanels();
    },
  });

  router.register({
    name: "treply",
    usage: "/treply <ticket> <message>",
    description: "Admin: message the player who sent a report.",
    category: "Admin",
    adminOnly: true,
    allowInLobby: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const t = findTicket(player, args[0]);
      if (!t) return;
      const text = clean(args.slice(1).join(" "));
      if (!text) return notify(player, "Usage: /treply <ticket> <message>", "warning", "admin");
      const from = sessionOfAccount(t.fromAccount) ?? everySession().find((s) => s.accountId === t.fromAccount) ?? null;
      if (!from) return notify(player, "They're offline. Close the ticket with a note instead.", "warning", "admin");
      toast(from.player, "admin", `Staff · report #${t.id}`, text, "info");
      chatTo(from.player, `[STAFF re #${t.id}] ${text}`, CHAT_COLORS.admin);
      audit("admin", `${player.nickname} replied to ticket #${t.id}: ${text}`);
      notify(player, "Sent.", "success", "admin");
    },
  });

  router.register({
    name: "closeticket",
    aliases: ["ctick"],
    usage: "/closeticket <ticket> [note]",
    description: "Admin: close a report.",
    category: "Admin",
    adminOnly: true,
    allowInLobby: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const t = findTicket(player, args[0]);
      if (!t) return;
      t.status = "closed";
      t.closedBy = staffName(player);
      t.closedAt = Date.now();
      t.note = clean(args.slice(1).join(" "));
      putDoc("ticket", String(t.id), t);
      audit("admin", `${player.nickname} closed ticket #${t.id}${t.note ? `: ${t.note}` : ""}`);
      const from = sessionOfAccount(t.fromAccount);
      if (from) notify(from.player, `Your report #${t.id} was closed${t.note ? `: ${t.note}` : "."}`, "info", "admin");
      notify(player, `Ticket #${t.id} closed.`, "success", "admin");
      refreshPanels();
    },
  });

  router.register({
    name: "warn",
    usage: "/warn <player> <reason>",
    description: "Admin: give a player a formal warning (kept on their account).",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0], true);
      if ("error" in found) return notify(player, found.error, "warning", "admin");
      const target = getSession(found.player);
      if (!target?.authenticated) return notify(player, "They haven't logged in.", "warning", "admin");
      const reason = clean(args.slice(1).join(" "));
      if (reason.length < 3) return notify(player, "Usage: /warn <player> <reason>", "warning", "admin");
      const doc = getDoc<WarnDoc>("warns", target.accountId) ?? { account: target.accountId, list: [] };
      if (!Array.isArray(doc.list)) doc.list = [];
      doc.list.push({ at: Date.now(), by: staffName(player), reason, character: target.characterLoaded ? target.record.characterName : "" });
      putDoc("warns", target.accountId, doc);
      audit("admin", `${player.nickname} warned ${target.accountId} (${target.characterLoaded ? target.record.characterName : target.player.nickname}): ${reason}`);
      chatTo(target.player, `[STAFF WARNING] ${reason}`, CHAT_COLORS.admin);
      if (REPORTS.warnLockScreen && target.characterLoaded) {
        if (!lockShown.has(target.id)) {
          lockShownAt.set(target.id, Date.now());
          showLock(target);
        }
      } else if (!REPORTS.warnLockScreen) toast(target.player, "danger", "Staff warning", `${reason} (warning ${doc.list.length} on your account)`, "danger");
      notify(player, `Warned. They now have ${doc.list.length} warning(s).${REPORTS.warnLockScreen ? target.characterLoaded ? " Their screen is locked until they accept it." : " They'll see it full-screen when they spawn." : ""}`, "success", "admin");
      refreshPanels();
    },
  });

  router.register({
    name: "warns",
    aliases: ["warnings"],
    usage: "/warns <player>",
    description: "Admin: a player's warning history.",
    category: "Admin",
    adminOnly: true,
    allowInLobby: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0], true);
      if ("error" in found) return notify(player, found.error, "warning", "admin");
      const target = getSession(found.player);
      if (!target?.authenticated) return notify(player, "They haven't logged in.", "warning", "admin");
      const doc = getDoc<WarnDoc>("warns", target.accountId);
      const list = Array.isArray(doc?.list) ? doc!.list : [];
      if (list.length === 0) return notify(player, "No warnings on that account.", "info", "admin");
      list.forEach((w, i) => chatTo(player, `${i + 1}. ${new Date(w.at).toISOString().slice(0, 16).replace("T", " ")} by ${w.by}: ${w.reason}${w.ackAt ? ` (accepted ${new Date(w.ackAt).toISOString().slice(0, 16).replace("T", " ")})` : " (not yet accepted)"}`, CHAT_COLORS.admin));
    },
  });

  router.register({
    name: "delwarn",
    usage: "/delwarn <player> <number>",
    description: "Admin: remove a warning given in error (number from /warns).",
    category: "Admin",
    adminOnly: true,
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0], true);
      if ("error" in found) return notify(player, found.error, "warning", "admin");
      const target = getSession(found.player);
      const doc = target ? getDoc<WarnDoc>("warns", target.accountId) : null;
      const n = Math.floor(Number(args[1]));
      if (!target || !doc || !Array.isArray(doc.list) || !(n >= 1 && n <= doc.list.length)) return notify(player, "Usage: /delwarn <player> <number from /warns>", "warning", "admin");
      const [removed] = doc.list.splice(n - 1, 1);
      putDoc("warns", target.accountId, doc);
      audit("admin", `${player.nickname} removed warning ${n} from ${target.accountId}: ${removed?.reason ?? ""}`);
      notify(player, `Warning ${n} removed.`, "success", "admin");
      // The one on their screen? Take it down (or show the next unread one).
      if (removed && lockShown.get(target.id)?.id === removed.at) {
        send(target.player, "cfrp:warnlock", { active: false, id: removed.at, reason: "", by: "", count: 0, at: 0, acceptAfterMs: 0 });
        lockShownAt.set(target.id, Date.now());
        showLock(target);
      }
      refreshPanels();
    },
  });
}

/** Called when a staff member's character loads: tell them about open reports. */
export function greetStaff(session: Session): void {
  if (!isAdmin(session.player)) return;
  const open = ticketsForPanel().filter((t) => t.status === "open").length;
  if (open > 0) toast(session.player, "admin", "Reports waiting", `${open} open report(s). /tickets or F10.`, "warning");
}
