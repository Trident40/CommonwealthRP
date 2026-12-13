/**
 * Base-game quests off. Fallout 4's own quests (the main story, side quests, "Talk to..." misc.
 * entries) belong to a single-player game: here they are taken off every player as soon as their
 * game shows one. Two sources: the server's own quest list for the player (Quests.getShown) and
 * what the client reports its quest log holds (Quests.getObjectives on the client).
 *
 * What fallout.mp allows: removing a quest and its objectives from the player (Quests.hide). It
 * does not let a script stop a quest's own scripts or block the triggers that start one, so a
 * vanilla NPC can still try to hand one out; it is removed again within seconds.
 */
import { QUESTS } from "../shared/config.js";
import { addCharacterLoadedHook, allSessions, handleClient, notify, type Session } from "./players.js";
import type { CommandRouter } from "./index.js";

const removedCount = new Map<number, number>();

function allowed(quest: number): boolean {
  return QUESTS.allowed.includes(quest);
}

function removeQuest(session: Session, quest: number): void {
  try {
    if (Quests.hide(session.player, quest)) removedCount.set(session.id, (removedCount.get(session.id) ?? 0) + 1);
  } catch {
    /* gone already */
  }
}

function sweep(session: Session): void {
  if (!QUESTS.suppressVanilla || !session.characterLoaded) return;
  try {
    for (const quest of Quests.getShown(session.player)) if (!allowed(quest)) removeQuest(session, quest);
  } catch {
    /* not in the world yet */
  }
}

export function init(router: CommandRouter): void {
  if (!QUESTS.suppressVanilla) {
    console.log("[cfrp] quests: base-game quests are left on (QUESTS.suppressVanilla false)");
    return;
  }
  addCharacterLoadedHook((session) => {
    for (const delay of [2000, 8000]) setTimeout(() => sweep(session), delay);
  });
  setInterval(() => {
    for (const session of allSessions()) sweep(session);
  }, Math.max(5, QUESTS.sweepSeconds) * 1000);

  handleClient("cfrp:quests:seen", 2000, (session, payload) => {
    const list = (payload as { quests?: unknown } | null)?.quests;
    if (!Array.isArray(list)) return;
    for (const raw of list.slice(0, 64)) {
      const quest = Number(raw);
      if (!Number.isInteger(quest) || quest <= 0 || quest > 0xffffffff || allowed(quest)) continue;
      removeQuest(session, quest);
    }
  });

  router.register({
    name: "questsweep",
    usage: "/questsweep",
    description: "Admin: take every base-game quest off every player now.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player }) => {
      for (const session of allSessions()) sweep(session);
      const total = [...removedCount.values()].reduce((a, b) => a + b, 0);
      notify(player, `Quest sweep done. ${total} quest(s) removed since start.`, "success", "admin");
    },
  });
  console.log("[cfrp] quests: base-game quests are taken off players");
}
