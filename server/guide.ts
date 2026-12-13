/**
 * The newcomer's guide: a GUIDE page in the terminal (ui/index.html) covering keys, commands,
 * careers, jobs, the economy, factions and the law, bleeding out, voice and radio, safe zones and
 * the rules. It opens by itself a few seconds after a character's first spawn (once per
 * character, `record.guideSeen`), and F1 or /guide brings it back at any time.
 */
import { addCharacterLoadedHook, getSession, getSessionById, handleClient, notify, send, type Session } from "./players.js";
import { markAccountDirty } from "./database.js";
import type { CommandRouter } from "./index.js";

/** Long enough for the spawn fade and the character screen to have closed. */
const FIRST_SPAWN_DELAY_MS = 6000;

function markSeen(session: Session): void {
  if (session.record.guideSeen) return;
  session.record.guideSeen = true;
  markAccountDirty(session.accountId);
}

export function openGuide(session: Session): void {
  send(session.player, "cfrp:ui:open", { tab: "guide" });
}

addCharacterLoadedHook((session) => {
  if (session.record.guideSeen) return;
  const id = session.id;
  const key = session.characterKey;
  setTimeout(() => {
    const again = getSessionById(id);
    if (!again || !again.characterLoaded || again.characterKey !== key || again.record.guideSeen) return;
    markSeen(again);
    openGuide(again);
    notify(again.player, "This is your field guide. Press F1 or type /guide to open it again.", "info");
  }, FIRST_SPAWN_DELAY_MS);
});

handleClient("cfrp:guide:seen", 1000, (session) => markSeen(session));

export function init(router: CommandRouter): void {
  router.register({
    name: "guide",
    aliases: ["newbie", "tutorial", "info"],
    usage: "/guide",
    description: "Open the newcomer's field guide (or press F1).",
    category: "General",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (session) openGuide(session);
    },
  });
}
