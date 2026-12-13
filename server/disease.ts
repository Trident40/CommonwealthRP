/**
 * Rad sickness and diseases (DISEASE in shared/config.ts).
 *
 *  - Rad sickness: Rads at or over DISEASE.radSicknessAt. Lifts once they drop below half of it
 *    (RadAway, a doctor's /heal).
 *  - Parasites (raw meat), dysentery (dirty water), infected wound (going down): caught by chance,
 *    wear off after their minutes of active play.
 *  - Each one speeds up hunger, thirst or tiredness (server/needs.ts), and shows on the HUD.
 *  - Cures: /treat <player> uses one Antiseptic from the medic's pack (anyone can, Chemists make
 *    it); /cure at a clinic for DISEASE.clinicFee caps. Neither touches rad sickness: that's RadAway.
 */
import { who } from "./names.js";
import { CLINICS, DISEASE, FORMS } from "../shared/config.js";
import type { NeedsDTO } from "../shared/types.js";
import { audit, markAccountDirty, resolveLocation } from "./database.js";
import { addDrainModifier, onConsume, pushNeeds, setAilmentSource, type Need } from "./needs.js";
import { allSessions, findPlayer, getCaps, getSession, getSessionById, isNear, isNearLocation, notify, takeCaps, toast, type Session } from "./players.js";
import type { CommandRouter } from "./index.js";

const RAW = new Set<number>([
  FORMS.RADROACH_MEAT, FORMS.BLOATFLY_MEAT, FORMS.MOLE_RAT_MEAT, FORMS.DOG_MEAT, FORMS.RADSTAG_MEAT, FORMS.BRAHMIN_MEAT,
  FORMS.MIRELURK_MEAT, FORMS.RADSCORPION_MEAT, FORMS.YAO_GUAI_MEAT, FORMS.DEATHCLAW_MEAT,
]);

function has(session: Session, id: string): boolean {
  return session.record.ailments.some((a) => a.id === id);
}

export function catchAilment(session: Session, id: string, why: string): void {
  const def = DISEASE.list[id];
  if (!DISEASE.enabled || !def || has(session, id)) return;
  session.record.ailments.push({ id, at: Date.now(), minutesLeft: def.minutes });
  markAccountDirty(session.accountId);
  toast(session.player, "medical", def.name, `${def.text}${why ? ` (${why})` : ""}`, "warning");
  audit("medical", `${session.characterKey} caught ${id}: ${why}`);
  pushNeeds(session, true);
}

function clear(session: Session, which: (id: string) => boolean, quiet = false): string[] {
  const gone = session.record.ailments.filter((a) => which(a.id)).map((a) => a.id);
  if (gone.length === 0) return [];
  session.record.ailments = session.record.ailments.filter((a) => !which(a.id));
  markAccountDirty(session.accountId);
  if (!quiet) for (const id of gone) toast(session.player, "medical", "Recovered", `${DISEASE.list[id]?.name ?? id} is gone.`, "success");
  pushNeeds(session, true);
  return gone;
}

function ailmentsOf(session: Session): NeedsDTO["ailments"] {
  return session.record.ailments.map((a) => ({ id: a.id, name: DISEASE.list[a.id]?.name ?? a.id, text: DISEASE.list[a.id]?.text ?? "" }));
}

function tick(session: Session): void {
  if (!DISEASE.enabled || !session.characterLoaded || session.downed) return;
  // Rad sickness follows the Rads the game holds.
  let rads: number | null = null;
  try {
    rads = session.player.getValue("Rads");
  } catch {
    rads = null;
  }
  if (rads !== null && Number.isFinite(rads)) {
    if (rads >= DISEASE.radSicknessAt) catchAilment(session, "rad_sickness", `${Math.round(rads)} rads`);
    else if (rads < DISEASE.radSicknessAt / 2) clear(session, (id) => id === "rad_sickness");
  }
  // The rest wear off with play.
  let changed = false;
  for (const a of session.record.ailments) {
    if (a.minutesLeft > 0) {
      a.minutesLeft--;
      changed = true;
    }
  }
  if (changed) {
    markAccountDirty(session.accountId);
    clear(session, (id) => {
      const a = session.record.ailments.find((x) => x.id === id);
      return !!a && (DISEASE.list[id]?.minutes ?? 0) > 0 && a.minutesLeft <= 0;
    });
  }
}

function nearClinic(session: Session): string | null {
  for (const c of CLINICS) {
    const loc = resolveLocation(c.locationKey);
    if (loc && isNearLocation(session.player, loc, DISEASE.clinicRadius)) return c.name;
  }
  return null;
}

export function init(router: CommandRouter): void {
  setAilmentSource(ailmentsOf);
  addDrainModifier((session: Session, need: Need) => {
    let f = 1;
    for (const a of session.record.ailments) f *= DISEASE.list[a.id]?.drain[need] ?? 1;
    return f;
  });
  onConsume((session, form) => {
    if (!DISEASE.enabled) return;
    if (RAW.has(form) && Math.random() < DISEASE.rawFoodChance) catchAilment(session, "parasites", "raw meat");
    if (form === FORMS.DIRTY_WATER && Math.random() < DISEASE.dirtyWaterChance) catchAilment(session, "dysentery", "dirty water");
  });
  Events.onLocal("cfrp:up", (...args: unknown[]) => {
    const s = typeof args[0] === "number" ? getSessionById(args[0]) : null;
    if (s && Math.random() < DISEASE.woundChance) setTimeout(() => catchAilment(s, "infection", "your wound went bad"), 20_000);
  });
  setInterval(() => {
    for (const s of allSessions()) {
      try {
        tick(s);
      } catch (error) {
        console.error(`[cfrp] disease tick for ${s.player.nickname}: ${String(error)}`);
      }
    }
  }, 60_000);

  router.register({
    name: "treat",
    usage: "/treat <player>",
    description: "Treat someone's disease with one Antiseptic from your pack.",
    category: "General",
    handler: ({ player, args }) => {
      const medic = getSession(player);
      if (!medic?.characterLoaded) return;
      const found = findPlayer(args[0] ?? String(player.id));
      if ("error" in found) return notify(player, found.error, "warning", "medical");
      const patient = getSession(found.player);
      if (!patient?.characterLoaded) return;
      if (found.player !== player && !isNear(player, found.player, 250)) return notify(player, "Get closer to treat them.", "warning", "medical");
      if (!patient.record.ailments.some((a) => a.id !== "rad_sickness")) return notify(player, patient === medic ? "You have nothing Antiseptic can treat." : "They have nothing Antiseptic can treat.", "info", "medical");
      if (player.getItemCount(FORMS.ANTISEPTIC) < DISEASE.treatCost) return notify(player, "You need Antiseptic. Chemists make it; the clinic trader sells it.", "warning", "medical");
      if (!player.removeItem(FORMS.ANTISEPTIC, DISEASE.treatCost)) return notify(player, "The game wouldn't take the Antiseptic.", "warning");
      const gone = clear(patient, (id) => id !== "rad_sickness");
      audit("medical", `${medic.characterKey} treated ${patient.characterKey}: ${gone.join(", ")}`);
      if (patient !== medic) notify(player, `You treated ${who(patient)}.`, "success", "medical");
    },
  });

  router.register({
    name: "cure",
    usage: "/cure",
    description: "Get treated at a clinic for a fee (diseases, not rads).",
    category: "General",
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session?.characterLoaded) return;
      const clinic = nearClinic(session);
      if (!clinic) return notify(player, "Go to a clinic (Diamond City Surgery or the Sanctuary field clinic).", "info", "medical");
      if (!session.record.ailments.some((a) => a.id !== "rad_sickness")) {
        return notify(player, has(session, "rad_sickness") ? "The doctor says: RadAway for that. Buy some at the clinic trader." : "The doctor says you're fine.", "info", "medical");
      }
      if (getCaps(session) < DISEASE.clinicFee || !takeCaps(session, DISEASE.clinicFee)) return notify(player, `Treatment costs ${DISEASE.clinicFee} caps.`, "warning", "money");
      clear(session, (id) => id !== "rad_sickness");
      audit("medical", `${session.characterKey} cured at ${clinic} for ${DISEASE.clinicFee}`);
      notify(player, `Treated at ${clinic} for ${DISEASE.clinicFee} caps.`, "success", "medical");
    },
  });

  router.register({
    name: "ailment",
    usage: "/ailment <player> give <id> | clear",
    description: "Admin: give or clear diseases (rad_sickness, parasites, dysentery, infection).",
    category: "Admin",
    adminOnly: true,
    allowWhileDowned: true,
    allowWhileCuffed: true,
    handler: ({ player, args }) => {
      const found = findPlayer(args[0]);
      if ("error" in found) return notify(player, found.error, "warning", "admin");
      const target = getSession(found.player);
      if (!target?.characterLoaded) return notify(player, "They aren't in the world.", "warning", "admin");
      const op = (args[1] ?? "").toLowerCase();
      if (op === "clear") {
        clear(target, () => true);
        return notify(player, "Cleared.", "success", "admin");
      }
      if (op === "give" && args[2] && DISEASE.list[args[2]]) {
        catchAilment(target, args[2], "staff");
        return notify(player, "Given.", "success", "admin");
      }
      notify(player, `Usage: /ailment <player> give <${Object.keys(DISEASE.list).join("|")}> | clear`, "warning", "admin");
    },
  });
}
