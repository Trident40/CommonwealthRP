/**
 * Holotape messaging: a Pip-Boy text inbox. Every character gets a five-digit holo code the first
 * time they open it; anyone who knows the code can message them, online or not. Messages wait in
 * the inbox (both sides keep a copy, newest HOLO.keepMessages each). Contacts are a personal
 * address book. No signal while cuffed, down or in a cell. Stored in MySQL (cfrp_documents:
 * kind "holo" per character, kind "holocode" code -> character).
 */
import { CHAT_COLORS, HOLO } from "../shared/config.js";
import type { HoloDTO } from "../shared/types.js";
import { audit, getDoc, putDoc } from "./database.js";
import { addCharacterLoadedHook, allSessions, asObject, chatTo, getSession, handleClient, notify, send, toast, type Session } from "./players.js";
import type { CommandRouter } from "./index.js";

interface HoloMessage {
  id: number;
  /** The other side's code. */
  with: string;
  withName: string;
  out: boolean;
  text: string;
  at: number;
  read: boolean;
}

interface HoloDoc {
  owner: string;
  code: string;
  name: string;
  contacts: { name: string; code: string }[];
  messages: HoloMessage[];
  nextId: number;
}

interface CodeDoc {
  key: string;
  name: string;
}

function clean(text: string, max: number): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function docOf(session: Session): HoloDoc {
  const key = session.characterKey;
  let doc = getDoc<HoloDoc>("holo", key);
  if (!doc || typeof doc.code !== "string") {
    let code = "";
    for (let i = 0; i < 50 && !code; i++) {
      const c = String(10000 + Math.floor(Math.random() * 90000));
      if (!getDoc<CodeDoc>("holocode", c)) code = c;
    }
    doc = { owner: key, code, name: session.record.characterName, contacts: [], messages: [], nextId: 1 };
    putDoc("holocode", code, { key, name: session.record.characterName });
    putDoc("holo", key, doc);
  }
  if (!Array.isArray(doc.contacts)) doc.contacts = [];
  if (!Array.isArray(doc.messages)) doc.messages = [];
  if (doc.name !== session.record.characterName) {
    doc.name = session.record.characterName;
    putDoc("holo", key, doc);
    putDoc("holocode", doc.code, { key, name: doc.name });
  }
  return doc;
}

function contactName(doc: HoloDoc, code: string, fallback: string): string {
  return doc.contacts.find((c) => c.code === code)?.name ?? fallback;
}

export function holoState(session: Session): HoloDTO {
  const doc = docOf(session);
  const threads = new Map<string, { code: string; name: string; last: number; unread: number; messages: { out: boolean; text: string; at: number }[] }>();
  for (const m of doc.messages) {
    let t = threads.get(m.with);
    if (!t) threads.set(m.with, (t = { code: m.with, name: contactName(doc, m.with, `#${m.with}`), last: 0, unread: 0, messages: [] }));
    t.last = Math.max(t.last, m.at);
    if (!m.out && !m.read) t.unread++;
    t.messages.push({ out: m.out, text: m.text, at: m.at });
  }
  return {
    code: doc.code,
    signal: signal(session),
    contacts: [...doc.contacts].sort((a, b) => a.name.localeCompare(b.name)),
    threads: [...threads.values()].sort((a, b) => b.last - a.last),
  };
}

function signal(session: Session): boolean {
  return !(session.downed || session.cuffedBy !== null || session.record.jailSecondsRemaining > 0);
}

export function sendHolo(session: Session): void {
  send(session.player, "cfrp:holo", holoState(session));
}

function trim(doc: HoloDoc): void {
  if (doc.messages.length > HOLO.keepMessages) doc.messages.splice(0, doc.messages.length - HOLO.keepMessages);
}

function sessionByKey(key: string): Session | null {
  return allSessions().find((s) => s.characterLoaded && s.characterKey === key) ?? null;
}

function resolveTarget(doc: HoloDoc, raw: string): string | null {
  const r = raw.replace(/^#/, "").trim();
  if (/^\d{5}$/.test(r)) return r;
  const c = doc.contacts.find((x) => x.name.toLowerCase() === r.toLowerCase()) ?? doc.contacts.find((x) => x.name.toLowerCase().startsWith(r.toLowerCase()));
  return c?.code ?? null;
}

const lastSent = new Map<number, number>();

function sendMessage(session: Session, toRaw: string, textRaw: string): void {
  const { player } = session;
  if (!signal(session)) return notify(player, "No signal. Your Pip-Boy can't reach anyone right now.", "warning");
  const now = Date.now();
  if (now - (lastSent.get(session.id) ?? 0) < HOLO.minIntervalMs) return notify(player, "Slow down: the holotape is still writing.", "info");
  const doc = docOf(session);
  const code = resolveTarget(doc, toRaw);
  if (!code) return notify(player, "Unknown code or contact. Codes are five digits.", "warning");
  if (code === doc.code) return notify(player, "That's your own code.", "info");
  const target = getDoc<CodeDoc>("holocode", code);
  if (!target) return notify(player, `No Pip-Boy answers on #${code}.`, "warning");
  const text = clean(textRaw, HOLO.maxLength);
  if (!text) return notify(player, "Write something first.", "info");
  lastSent.set(session.id, now);
  const theirDoc = getDoc<HoloDoc>("holo", target.key);
  if (!theirDoc) return notify(player, `No Pip-Boy answers on #${code}.`, "warning");
  doc.messages.push({ id: doc.nextId++, with: code, withName: target.name, out: true, text, at: now, read: true });
  theirDoc.messages.push({ id: theirDoc.nextId++, with: doc.code, withName: doc.name, out: false, text, at: now, read: false });
  trim(doc);
  trim(theirDoc);
  putDoc("holo", doc.owner, doc);
  putDoc("holo", theirDoc.owner, theirDoc);
  audit("holo", `${session.characterKey} #${doc.code} -> #${code}: ${text}`);
  sendHolo(session);
  const to = sessionByKey(target.key);
  if (to) {
    const shown = contactName(theirDoc, doc.code, `#${doc.code}`);
    toast(to.player, "info", `Holotape · ${shown}`, text.length > 120 ? `${text.slice(0, 117)}...` : text);
    if (!to.uiReady) chatTo(to.player, `[HOLO ${shown}] ${text}`, CHAT_COLORS.amber);
    sendHolo(to);
  }
}

function markRead(session: Session, code: string): void {
  const doc = docOf(session);
  let changed = false;
  for (const m of doc.messages) if (m.with === code && !m.out && !m.read) changed = m.read = true;
  if (changed) putDoc("holo", doc.owner, doc);
  sendHolo(session);
}

function setContact(session: Session, nameRaw: string, codeRaw: string, remove = false): void {
  const doc = docOf(session);
  const code = codeRaw.replace(/^#/, "");
  if (remove) {
    doc.contacts = doc.contacts.filter((c) => c.code !== code && c.name.toLowerCase() !== nameRaw.toLowerCase());
  } else {
    const name = clean(nameRaw, 24);
    if (!name || !/^\d{5}$/.test(code)) return notify(session.player, "A contact needs a name and a five-digit code.", "warning");
    if (doc.contacts.length >= HOLO.maxContacts && !doc.contacts.some((c) => c.code === code)) return notify(session.player, `Your address book is full (${HOLO.maxContacts}).`, "warning");
    doc.contacts = doc.contacts.filter((c) => c.code !== code);
    doc.contacts.push({ name, code });
  }
  putDoc("holo", doc.owner, doc);
  sendHolo(session);
}

export function init(router: CommandRouter): void {
  addCharacterLoadedHook((session) => {
    const doc = docOf(session);
    const unread = doc.messages.filter((m) => !m.out && !m.read).length;
    if (unread > 0) setTimeout(() => notify(session.player, `${unread} unread holotape message(s). /holo or the HOLO tab.`, "info"), 7000);
  });

  handleClient("cfrp:holo:action", 200, (session, payload) => {
    const d = asObject(payload);
    const action = d?.["action"];
    const str = (k: string): string => (typeof d?.[k] === "string" ? (d[k] as string).slice(0, 400) : "");
    if (action === "send") return sendMessage(session, str("to"), str("text"));
    if (action === "read") return markRead(session, str("code"));
    if (action === "contact") return setContact(session, str("name"), str("code"));
    if (action === "uncontact") return setContact(session, str("name"), str("code"), true);
  });

  router.register({
    name: "holo",
    aliases: ["text", "sms"],
    usage: "/holo [<code|contact> <message> | code | add <name> <code> | del <name>]",
    description: "Holotape messages: text anyone whose five-digit code you know.",
    category: "General",
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      const sub = (args[0] ?? "").toLowerCase();
      if (!sub) {
        sendHolo(session);
        return send(player, "cfrp:ui:open", { tab: "holo" });
      }
      if (sub === "code" || sub === "number") return notify(player, `Your holo code is #${docOf(session).code}. Give it to people you want to hear from.`, "info");
      if (sub === "add") return setContact(session, args.slice(1, -1).join(" "), args[args.length - 1] ?? "");
      if (sub === "del" || sub === "remove") return setContact(session, args.slice(1).join(" "), "", true);
      sendMessage(session, args[0]!, args.slice(1).join(" "));
    },
  });
}
