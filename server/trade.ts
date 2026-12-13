/**
 * Player-to-player trade window. Nothing changes hands until both sides have pressed READY and
 * then CONFIRM on the same offer; any change to either offer un-readies both. At the swap the
 * server checks both players still carry everything offered, takes it all, and gives it across;
 * if any step fails, everything already taken goes back. Both stay within TRADE.range the whole
 * time; walking off, going down, being cuffed or leaving cancels it. Every swap is audited.
 */
import { who } from "./names.js";
import { CHAT_COLORS, TRADE } from "../shared/config.js";
import type { TradeDTO, TradeSideDTO } from "../shared/types.js";
import { audit, markAccountDirty } from "./database.js";
import { itemName } from "./itemnames.js";
import {
  addDisconnectHook,
  asObject,
  chatTo,
  findPlayer,
  getSession,
  getSessionById,
  handleClient,
  isNear,
  notify,
  send,
  type Session,
} from "./players.js";
import { carried, dto, keyOf, type StashEntry } from "./stash.js";
import type { CommandRouter } from "./index.js";

interface Side {
  id: number;
  items: StashEntry[];
  caps: number;
  ready: boolean;
  confirmed: boolean;
}

interface Trade {
  a: Side;
  b: Side;
  open: boolean;
  startedAt: number;
}

const trades = new Map<number, Trade>();
const requests = new Map<number, { from: number; at: number }>(); // target id -> request

function mine(trade: Trade, id: number): Side {
  return trade.a.id === id ? trade.a : trade.b;
}
function theirs(trade: Trade, id: number): Side {
  return trade.a.id === id ? trade.b : trade.a;
}

function sideDto(side: Side): TradeSideDTO {
  return { items: side.items.map((e) => dto(e)), caps: side.caps, ready: side.ready, confirmed: side.confirmed };
}

/** For the other side: a name token (Stranger unless they know them). Logs use realName. */
function nameOf(s: Session): string {
  return s.characterLoaded ? who(s) : s.player.nickname;
}

function realName(s: Session): string {
  return s.characterLoaded ? s.record.characterName : s.player.nickname;
}

function stateFor(session: Session): TradeDTO | null {
  const trade = trades.get(session.id);
  if (trade) {
    const other = getSessionById(theirs(trade, session.id).id);
    return {
      state: "open",
      other: other ? { name: nameOf(other), serverId: other.id } : { name: "?", serverId: 0 },
      mine: sideDto(mine(trade, session.id)),
      theirs: sideDto(theirs(trade, session.id)),
      carried: carried(session)
        .filter((e) => !e.equipped)
        .map((e) => dto(e))
        .sort((x, y) => x.name.localeCompare(y.name)),
      myCaps: session.player.getCaps(),
    };
  }
  const incoming = requests.get(session.id);
  if (incoming && Date.now() - incoming.at < TRADE.requestSeconds * 1000) {
    const from = getSessionById(incoming.from);
    if (from) return { state: "request-in", other: { name: nameOf(from), serverId: from.id }, mine: null, theirs: null, carried: [], myCaps: 0 };
  }
  for (const [target, req] of requests) {
    if (req.from === session.id && Date.now() - req.at < TRADE.requestSeconds * 1000) {
      const to = getSessionById(target);
      if (to) return { state: "request-out", other: { name: nameOf(to), serverId: to.id }, mine: null, theirs: null, carried: [], myCaps: 0 };
    }
  }
  return null;
}

function push(session: Session | null): void {
  if (session) send(session.player, "cfrp:trade", stateFor(session));
}

function pushBoth(trade: Trade): void {
  push(getSessionById(trade.a.id));
  push(getSessionById(trade.b.id));
}

function unready(trade: Trade): void {
  for (const s of [trade.a, trade.b]) {
    s.ready = false;
    s.confirmed = false;
  }
}

function endTrade(trade: Trade, why: string | null): void {
  trades.delete(trade.a.id);
  trades.delete(trade.b.id);
  for (const id of [trade.a.id, trade.b.id]) {
    const s = getSessionById(id);
    if (!s) continue;
    if (why) notify(s.player, why, "info");
    send(s.player, "cfrp:trade", null);
  }
}

function canTrade(s: Session | null): string | null {
  if (!s?.characterLoaded) return "They aren't in the world.";
  if (s.downed) return "Not while down.";
  if (s.cuffedBy !== null) return "Not while cuffed.";
  if (s.record.jailSecondsRemaining > 0) return "Not from a cell.";
  if (trades.has(s.id)) return "Already in a trade.";
  return null;
}

// ---------------------------------------------------------------------------------------------
// The swap
// ---------------------------------------------------------------------------------------------

function holds(session: Session, items: StashEntry[]): boolean {
  const have = new Map<string, number>();
  for (const e of carried(session)) if (!e.equipped) have.set(keyOf(e), (have.get(keyOf(e)) ?? 0) + e.count);
  const need = new Map<string, number>();
  for (const e of items) need.set(keyOf(e), (need.get(keyOf(e)) ?? 0) + e.count);
  for (const [k, n] of need) if ((have.get(k) ?? 0) < n) return false;
  return true;
}

function execute(trade: Trade): void {
  const sa = getSessionById(trade.a.id);
  const sb = getSessionById(trade.b.id);
  if (!sa || !sb) return endTrade(trade, "Trade cancelled.");
  if (!isNear(sa.player, sb.player, TRADE.range)) return endTrade(trade, "Trade cancelled: you're too far apart.");
  for (const [s, side] of [[sa, trade.a], [sb, trade.b]] as const) {
    if (!holds(s, side.items) || s.player.getCaps() < side.caps) {
      unready(trade);
      pushBoth(trade);
      for (const x of [sa, sb]) notify(x.player, `${nameOf(s)} no longer has everything they offered. Check the offer again.`, "warning");
      return;
    }
  }
  // Take from both, remembering what was taken so it can go back.
  const taken: { s: Session; e: StashEntry }[] = [];
  const rollback = (why: string): void => {
    for (const t of taken) {
      try {
        t.s.player.giveItem(t.e.form, t.e.count, t.e.condition, t.e.mods, t.e.name);
      } catch {
        /* logged below */
      }
    }
    console.error(`[cfrp] trade between ${sa.player.nickname} and ${sb.player.nickname} rolled back: ${why}`);
    endTrade(trade, "The trade failed and was undone. Nothing changed hands.");
  };
  for (const [s, side] of [[sa, trade.a], [sb, trade.b]] as const) {
    for (const e of side.items) {
      let ok = false;
      try {
        ok = s.player.removeItem(e.form, e.count, e.condition, e.mods, e.name);
      } catch {
        ok = false;
      }
      if (!ok) return rollback(`could not take ${e.count}x ${e.form.toString(16)} from ${s.player.nickname}`);
      taken.push({ s, e });
    }
  }
  // Caps last: setCaps is exact.
  const capsA = sa.player.getCaps();
  const capsB = sb.player.getCaps();
  if (capsA < trade.a.caps || capsB < trade.b.caps) return rollback("caps changed");
  sa.player.setCaps(capsA - trade.a.caps + trade.b.caps);
  sb.player.setCaps(capsB - trade.b.caps + trade.a.caps);
  for (const [to, side] of [[sb, trade.a], [sa, trade.b]] as const) {
    for (const e of side.items) {
      try {
        to.player.giveItem(e.form, e.count, e.condition, e.mods, e.name);
      } catch (error) {
        console.error(`[cfrp] trade give to ${to.player.nickname} failed: ${String(error)}`);
      }
    }
  }
  const list = (side: Side): string => [...side.items.map((e) => `${e.count}x ${itemName(e.form, e.name)}`), side.caps ? `${side.caps} caps` : ""].filter(Boolean).join(", ") || "nothing";
  audit("trade", `${sa.characterKey} (${realName(sa)}) gave ${list(trade.a)} <-> ${sb.characterKey} (${realName(sb)}) gave ${list(trade.b)}`);
  markAccountDirty(sa.accountId);
  markAccountDirty(sb.accountId);
  endTrade(trade, null);
  notify(sa.player, `Trade done with ${nameOf(sb)}. You got ${list(trade.b)}.`, "success");
  notify(sb.player, `Trade done with ${nameOf(sa)}. You got ${list(trade.a)}.`, "success");
}

// ---------------------------------------------------------------------------------------------
// Requests and actions
// ---------------------------------------------------------------------------------------------

function request(from: Session, to: Session): void {
  const why = canTrade(from) ?? canTrade(to);
  if (why) return notify(from.player, why, "warning");
  if (from.id === to.id) return notify(from.player, "You can't trade with yourself.", "warning");
  if (!isNear(from.player, to.player, TRADE.range)) return notify(from.player, "Get closer to trade.", "warning");
  // They asked us first: that's a yes.
  const back = requests.get(from.id);
  if (back?.from === to.id && Date.now() - back.at < TRADE.requestSeconds * 1000) return accept(from);
  requests.set(to.id, { from: from.id, at: Date.now() });
  notify(from.player, `Trade offer sent to ${nameOf(to)}.`, "info");
  notify(to.player, `${nameOf(from)} wants to trade. /trade accept or open the BARTER tab.`, "info");
  chatTo(to.player, `${nameOf(from)} wants to trade with you: /trade accept or /trade decline`, CHAT_COLORS.amber);
  push(from);
  push(to);
}

function accept(session: Session): void {
  const req = requests.get(session.id);
  requests.delete(session.id);
  const from = req ? getSessionById(req.from) : null;
  if (!req || !from || Date.now() - req.at > TRADE.requestSeconds * 1000) return notify(session.player, "No trade offer to accept.", "info");
  const why = canTrade(session) ?? canTrade(from);
  if (why) return notify(session.player, why, "warning");
  if (!isNear(session.player, from.player, TRADE.range)) return notify(session.player, "Get closer to trade.", "warning");
  const side = (id: number): Side => ({ id, items: [], caps: 0, ready: false, confirmed: false });
  const trade: Trade = { a: side(from.id), b: side(session.id), open: true, startedAt: Date.now() };
  trades.set(from.id, trade);
  trades.set(session.id, trade);
  for (const s of [from, session]) send(s.player, "cfrp:ui:open", { tab: "barter" });
  pushBoth(trade);
}

function decline(session: Session): void {
  const req = requests.get(session.id);
  requests.delete(session.id);
  const from = req ? getSessionById(req.from) : null;
  if (from) {
    notify(from.player, `${nameOf(session)} declined your trade.`, "info");
    push(from);
  }
  push(session);
}

function act(session: Session, payload: unknown): void {
  const data = asObject(payload);
  const action = data?.["action"];
  if (action === "accept") return accept(session);
  if (action === "decline") return decline(session);
  const trade = trades.get(session.id);
  if (!trade) return push(session);
  const me = mine(trade, session.id);
  const other = theirs(trade, session.id);
  if (action === "cancel") return endTrade(trade, `${nameOf(session)} cancelled the trade.`);
  if (action === "offer" || action === "unoffer") {
    const key = typeof data?.["key"] === "string" ? data["key"].slice(0, 200) : "";
    const count = Math.floor(Number(data?.["count"]));
    if (!key || !(count >= 1)) return;
    if (action === "offer") {
      const stack = carried(session).find((e) => keyOf(e) === key && !e.equipped);
      if (!stack) return notify(session.player, "You don't carry that.", "warning");
      const already = me.items.find((e) => keyOf(e) === key);
      const room = stack.count - (already?.count ?? 0);
      if (room <= 0) return;
      if (!already && me.items.length >= TRADE.maxStacks) return notify(session.player, `At most ${TRADE.maxStacks} different items per trade.`, "warning");
      const n = Math.min(room, count);
      if (already) already.count += n;
      else me.items.push({ form: stack.form, count: n, condition: stack.condition, mods: stack.mods, name: stack.name });
    } else {
      const entry = me.items.find((e) => keyOf(e) === key);
      if (!entry) return;
      entry.count -= Math.min(entry.count, count);
      if (entry.count <= 0) me.items.splice(me.items.indexOf(entry), 1);
    }
    unready(trade);
    return pushBoth(trade);
  }
  if (action === "caps") {
    const caps = Math.floor(Number(data?.["caps"]));
    if (!(caps >= 0) || caps > session.player.getCaps()) return notify(session.player, "You don't have that many caps.", "warning");
    me.caps = caps;
    unready(trade);
    return pushBoth(trade);
  }
  if (action === "ready") {
    me.ready = !me.ready;
    if (!me.ready) {
      me.confirmed = false;
      other.confirmed = false;
    }
    return pushBoth(trade);
  }
  if (action === "confirm") {
    if (!me.ready || !other.ready) return notify(session.player, "Both sides have to be READY first.", "info");
    me.confirmed = true;
    if (other.confirmed) return execute(trade);
    return pushBoth(trade);
  }
}

export function init(router: CommandRouter): void {
  handleClient("cfrp:trade:action", 150, (session, payload) => act(session, payload));

  addDisconnectHook((session) => {
    const trade = trades.get(session.id);
    if (trade) endTrade(trade, `${nameOf(session)} left. Trade cancelled.`);
    requests.delete(session.id);
    for (const [target, req] of requests) if (req.from === session.id) requests.delete(target);
  });

  // Walk off, go down or get cuffed: the trade ends. Old requests expire.
  setInterval(() => {
    const seen = new Set<Trade>();
    for (const trade of trades.values()) {
      if (seen.has(trade)) continue;
      seen.add(trade);
      const sa = getSessionById(trade.a.id);
      const sb = getSessionById(trade.b.id);
      if (!sa || !sb) endTrade(trade, "Trade cancelled.");
      else if (!isNear(sa.player, sb.player, TRADE.range + 100)) endTrade(trade, "Trade cancelled: you walked away.");
      else if (sa.downed || sb.downed || sa.cuffedBy !== null || sb.cuffedBy !== null) endTrade(trade, "Trade cancelled.");
    }
    for (const [target, req] of requests) {
      if (Date.now() - req.at > TRADE.requestSeconds * 1000) {
        requests.delete(target);
        push(getSessionById(target));
        push(getSessionById(req.from));
      }
    }
  }, 1000);

  router.register({
    name: "trade",
    aliases: ["barter"],
    usage: "/trade <id|name> | accept | decline | cancel",
    description: "Offer a trade to someone near you: items and caps, both sides confirm.",
    category: "General",
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      const sub = (args[0] ?? "").toLowerCase();
      if (sub === "accept" || sub === "yes") return accept(session);
      if (sub === "decline" || sub === "no") return decline(session);
      if (sub === "cancel") {
        const t = trades.get(session.id);
        return t ? endTrade(t, `${nameOf(session)} cancelled the trade.`) : notify(player, "You're not trading.", "info");
      }
      if (!sub) {
        if (trades.has(session.id)) return send(player, "cfrp:ui:open", { tab: "barter" });
        return notify(player, "Usage: /trade <id|name> to offer a trade to someone near you.", "info");
      }
      const found = findPlayer(args[0]);
      if ("error" in found) return notify(player, found.error, "warning");
      const target = getSession(found.player);
      if (!target) return;
      request(session, target);
    },
  });
}

/** For the interaction wheel and the BARTER tab's refresh. */
export function sendTrade(session: Session): void {
  push(session);
}
