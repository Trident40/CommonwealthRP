/**
 * Character descriptions: /desc sets what others see when they look at you (build, scars, clothes,
 * smell), /examine <player> reads someone's. Names are not revealed: you see a stranger unless you
 * already know them. Stored in MySQL (cfrp_documents, kind "desc", one per character).
 */
import { who } from "./names.js";
import { CHAT_COLORS } from "../shared/config.js";
import { getDoc, putDoc, deleteDoc } from "./database.js";
import { chatTo, findPlayer, getSession, isNear, notify, sendLocal, toast } from "./players.js";
import type { CommandRouter } from "./index.js";

const MAX = 400;
const RANGE = 700;

function ageBand(age: number): string {
  if (age < 20) return "in their late teens";
  if (age < 30) return "in their twenties";
  if (age < 40) return "in their thirties";
  if (age < 50) return "in their forties";
  if (age < 60) return "in their fifties";
  return "getting on in years";
}

export function init(router: CommandRouter): void {
  router.register({
    name: "desc",
    aliases: ["describe"],
    usage: "/desc <what people see> | clear",
    description: "Set what others see when they /examine you.",
    category: "Roleplay",
    allowWhileCuffed: true,
    allowWhileDowned: true,
    handler: ({ player, args }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      const text = args.join(" ").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
      if (!text) {
        const cur = getDoc<{ text: string }>("desc", session.characterKey)?.text;
        return notify(player, cur ? `Your description: ${cur}` : "Usage: /desc <what people see when they look at you>", "info");
      }
      if (text.toLowerCase() === "clear") {
        deleteDoc("desc", session.characterKey);
        return notify(player, "Description cleared.", "success");
      }
      putDoc("desc", session.characterKey, { text: text.slice(0, MAX), at: Date.now() });
      notify(player, "Description saved. Others see it with /examine.", "success");
    },
  });

  router.register({
    name: "examine",
    aliases: ["ex", "look"],
    usage: "/examine <id|name>",
    description: "Take a good look at someone near you.",
    category: "Roleplay",
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0]);
      if ("error" in found) return notify(player, found.error, "warning");
      const target = getSession(found.player);
      if (!target?.characterLoaded) return notify(player, "There's nobody there to look at.", "warning");
      if (found.player !== player && !isNear(player, found.player, RANGE)) return notify(player, "Get closer to get a good look.", "warning");
      const r = target.record;
      const looks = `${r.sex === "female" ? "A woman" : "A man"} ${ageBand(r.age)}`;
      const desc = getDoc<{ text: string }>("desc", target.characterKey)?.text;
      const body = `${who(target)}: ` + (desc ? `${looks}. ${desc}` : `${looks}. Nothing else stands out.`);
      toast(player, "info", `#${found.player.id}`, body);
      chatTo(player, `[EXAMINE #${found.player.id}] ${body}`, CHAT_COLORS.me);
      if (found.player !== player) sendLocal(player, 250, `* ${who(getSession(player))} looks ${target.record.sex === "female" ? "her" : "him"} over.`, CHAT_COLORS.me);
    },
  });
}
