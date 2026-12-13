/**
 * Commonwealth Frontier RP: native world text.
 *
 * Everything here is drawn by the game itself (fallout.mp TextLabel and Checkpoint), not by the web
 * overlay, so it sits in the game's own frame: it shows up in game-capture recordings (Medal.TV,
 * OBS game capture) and never lags behind the camera. Each piece is made for one player only
 * (`player:` on create), so what a player sees can differ per viewer: names they know, their own
 * third-eye target, their own waypoint.
 *
 *   overheadLine   /me and /do over the speaker's head, for each listener
 *   setEyeTarget   the third eye's label on whatever the player is aiming at while holding ALT
 *   setBeacon      the waypoint's column of light and its name and distance (/track, MAP tab)
 *
 * A label holds at most 127 bytes; text that is longer is wrapped onto stacked one-line labels.
 * Nothing native takes clicks, so menus and panels stay in the web UI.
 */
import { NATIVE_TEXT, OVERHEAD } from "../shared/config.js";
import type { GuideDTO } from "../shared/types.js";
import { resolveNames } from "./names.js";
import type { Session } from "./players.js";

const LABEL_BYTES = 127;

function utf8Length(text: string): number {
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

/** Cuts text to fit a label, ending it with "..." when anything was cut. */
function fit(text: string, max = LABEL_BYTES): string {
  if (utf8Length(text) <= max) return text;
  let out = "";
  for (const ch of text) {
    if (utf8Length(out + ch) > max - 3) break;
    out += ch;
  }
  return `${out.trimEnd()}...`;
}

/** Word-wraps to lines of at most `width` characters; overlong words are split. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const raw of text.replace(/\s+/g, " ").trim().split(" ")) {
    let word = raw;
    while (word.length > width) {
      if (line) {
        lines.push(line);
        line = "";
      }
      lines.push(word.slice(0, width));
      word = word.slice(width);
    }
    if (!word) continue;
    if (!line) line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function destroy(thing: TextLabel | Checkpoint | null | undefined): void {
  if (!thing) return;
  try {
    thing.destroy();
  } catch {
    /* already gone */
  }
}

// ---------------------------------------------------------------------------------------------
// /me and /do over heads
// ---------------------------------------------------------------------------------------------

interface OverheadLine {
  kind: "me" | "do";
  /** As sent, with name tokens: each listener sees the names they know. */
  text: string;
  until: number;
}

interface OverheadPair {
  speaker: Player;
  viewer: Session;
  range: number;
  lines: OverheadLine[];
  labels: TextLabel[];
}

/** Keyed "speakerId:viewerId". */
const pairs = new Map<string, OverheadPair>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function rowsFor(pair: OverheadPair): { text: string; color: number }[] {
  // Bottom row first: the newest line sits nearest the head, older ones above it.
  const rows: { text: string; color: number }[] = [];
  const max = NATIVE_TEXT.overheadMaxRows;
  pair.lines.forEach((line, i) => {
    const resolved = resolveNames(line.text, pair.viewer);
    const shown = line.kind === "me" ? `* ${resolved} *` : resolved;
    let wrapped = wrap(shown, NATIVE_TEXT.overheadWrap);
    const color = line.kind === "me" ? NATIVE_TEXT.meColor : NATIVE_TEXT.doColor;
    if (i === 0 && wrapped.length > max) {
      // The newest line alone is too tall: keep its start.
      wrapped = wrapped.slice(0, max);
      wrapped[max - 1] = `${wrapped[max - 1] ?? ""}...`;
    }
    if (rows.length + wrapped.length > max) return; // an older line that no longer fits drops off
    for (let r = wrapped.length - 1; r >= 0; r--) rows.push({ text: wrapped[r] ?? "", color });
  });
  return rows;
}

function renderPair(pair: OverheadPair): void {
  for (const label of pair.labels) destroy(label);
  pair.labels = [];
  // One label per line: the height of each is then exact, whatever the game's line spacing is.
  rowsFor(pair).forEach((row, i) => {
    try {
      const label = TextLabel.create({
        text: fit(row.text),
        entity: pair.speaker,
        height: NATIVE_TEXT.overheadHeight + i * NATIVE_TEXT.overheadLineUnits,
        color: row.color,
        range: pair.range,
        player: pair.viewer.player,
      });
      if (label) pair.labels.push(label);
    } catch (error) {
      console.error(`[cfrp] overhead label failed: ${String(error)}`);
    }
  });
}

function sweep(): void {
  const now = Date.now();
  for (const [key, pair] of pairs) {
    const before = pair.lines.length;
    pair.lines = pair.lines.filter((l) => l.until > now);
    if (pair.lines.length === 0) {
      for (const label of pair.labels) destroy(label);
      pairs.delete(key);
    } else if (pair.lines.length !== before) {
      renderPair(pair);
    }
  }
  if (pairs.size === 0 && sweepTimer !== null) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

/** Floats a /me or /do line over the speaker for each listener (the speaker included). */
export function overheadLine(speaker: Player, viewers: Session[], range: number, kind: "me" | "do", text: string): void {
  const until = Date.now() + Math.max(2, OVERHEAD.seconds) * 1000;
  for (const viewer of viewers) {
    const key = `${speaker.id}:${viewer.id}`;
    let pair = pairs.get(key);
    if (!pair) {
      pair = { speaker, viewer, range: Math.max(300, Math.min(20000, range + 400)), lines: [], labels: [] };
      pairs.set(key, pair);
    }
    pair.lines.unshift({ kind, text, until });
    pair.lines = pair.lines.slice(0, Math.max(1, OVERHEAD.maxLines));
    renderPair(pair);
  }
  if (sweepTimer === null && pairs.size > 0) sweepTimer = setInterval(sweep, 500);
}

function forgetOverhead(playerId: number): void {
  for (const [key, pair] of pairs) {
    if (pair.speaker.id !== playerId && pair.viewer.id !== playerId) continue;
    for (const label of pair.labels) destroy(label);
    pairs.delete(key);
  }
}

// ---------------------------------------------------------------------------------------------
// Third eye target
// ---------------------------------------------------------------------------------------------

export interface EyeTarget {
  /** Same key and text: nothing is redrawn. */
  key: string;
  /** Up to two lines: what it is and what to do. Name tokens are resolved for this player. */
  text: string;
  entity?: Player | Npc;
  position?: Vector3;
  space?: { worldSpace: number } | { interiorCell: number };
}

const eyeLabels = new Map<number, { key: string; text: string; label: TextLabel | null }>();

/** Shows (or moves, or with null removes) the eye's label for one player. */
export function setEyeTarget(session: Session, target: EyeTarget | null): void {
  const old = eyeLabels.get(session.id);
  if (!target) {
    if (old) destroy(old.label);
    eyeLabels.delete(session.id);
    return;
  }
  const text = fit(resolveNames(target.text, session));
  if (old && old.key === target.key && old.text === text && old.label) return;
  if (old) destroy(old.label);
  let label: TextLabel | null = null;
  try {
    label = target.entity
      ? TextLabel.create({ text, entity: target.entity, height: NATIVE_TEXT.eyeBodyHeight, color: NATIVE_TEXT.eyeColor, range: 4000, player: session.player })
      : target.position
        ? TextLabel.create({ text, position: target.position, height: NATIVE_TEXT.eyeSpotHeight, color: NATIVE_TEXT.eyeColor, range: 4000, player: session.player, ...(target.space ? { space: target.space } : {}) })
        : null;
  } catch (error) {
    console.error(`[cfrp] eye label failed: ${String(error)}`);
  }
  eyeLabels.set(session.id, { key: target.key, text, label });
}

// ---------------------------------------------------------------------------------------------
// Waypoint beacon
// ---------------------------------------------------------------------------------------------

interface Beacon {
  key: string;
  at: Vector3;
  space: { worldSpace: number; interiorCell: number };
  head: string;
  step: number | null;
  ring: Checkpoint | null;
  label: TextLabel | null;
}

const beacons = new Map<number, Beacon>();

function distanceText(units: number | null): string {
  if (units === null) return "";
  return units >= 1000 ? `${(units / 1000).toFixed(1)}K` : String(units);
}

/** Puts the waypoint's beacon at this leg of the route (null clears it). */
export function setBeacon(session: Session, guide: GuideDTO | null): void {
  const old = beacons.get(session.id);
  if (!guide) {
    if (old) {
      destroy(old.ring);
      destroy(old.label);
    }
    beacons.delete(session.id);
    return;
  }
  const key = `${Math.round(guide.x)},${Math.round(guide.y)},${Math.round(guide.z)},${guide.worldSpace},${guide.interiorCell}`;
  const head = `${guide.final ? "" : "> "}${guide.label.toUpperCase()}`;
  if (old && old.key === key && old.head === head) return;
  if (old) {
    destroy(old.ring);
    destroy(old.label);
  }
  const space = guide.interiorCell ? { interiorCell: guide.interiorCell } : { worldSpace: guide.worldSpace };
  const at = new Vector3(guide.x, guide.y, guide.z);
  let ring: Checkpoint | null = null;
  let label: TextLabel | null = null;
  try {
    ring = Checkpoint.create({ position: at, radius: NATIVE_TEXT.beaconRadius, height: NATIVE_TEXT.beaconHeight, color: NATIVE_TEXT.beaconColor, range: 20000, space, player: session.player });
  } catch (error) {
    console.error(`[cfrp] beacon ring failed: ${String(error)}`);
  }
  try {
    label = TextLabel.create({ text: fit(head), position: at, height: NATIVE_TEXT.beaconHeight + 40, color: NATIVE_TEXT.beaconTextColor, range: 20000, space, player: session.player });
  } catch (error) {
    console.error(`[cfrp] beacon label failed: ${String(error)}`);
  }
  beacons.set(session.id, { key, at, space: { worldSpace: guide.worldSpace, interiorCell: guide.interiorCell }, head, step: null, ring, label });
}

/** Rewrites the distance under the beacon's name (tracking's 1 s tick), only when it moved by a step. */
export function refreshBeacon(session: Session): void {
  const b = beacons.get(session.id);
  if (!b || !b.label) return;
  let units: number | null = null;
  try {
    const here = session.player.getSpace();
    const same = here && (b.space.interiorCell ? here.interiorCell === b.space.interiorCell : !here.interiorCell && here.worldSpace === b.space.worldSpace);
    if (same) units = Math.round(session.player.position.distance(b.at));
  } catch {
    units = null;
  }
  const step = units === null ? null : Math.round(units / NATIVE_TEXT.beaconStep) * NATIVE_TEXT.beaconStep;
  if (step === b.step) return;
  b.step = step;
  try {
    b.label.setText(fit(step === null ? b.head : `${b.head}\n${distanceText(step)}u`));
  } catch {
    /* gone */
  }
}

// ---------------------------------------------------------------------------------------------

/** A player left (or went back to the character screen): everything of theirs goes. */
export function forgetPlayer(playerId: number): void {
  forgetOverhead(playerId);
  const eye = eyeLabels.get(playerId);
  if (eye) destroy(eye.label);
  eyeLabels.delete(playerId);
  const b = beacons.get(playerId);
  if (b) {
    destroy(b.ring);
    destroy(b.label);
  }
  beacons.delete(playerId);
}

/** Resource stop: labels outlive the resource that made them, so take every one down. */
export function stopAll(): void {
  for (const pair of pairs.values()) for (const label of pair.labels) destroy(label);
  pairs.clear();
  for (const e of eyeLabels.values()) destroy(e.label);
  eyeLabels.clear();
  for (const b of beacons.values()) {
    destroy(b.ring);
    destroy(b.label);
  }
  beacons.clear();
  if (sweepTimer !== null) clearInterval(sweepTimer);
  sweepTimer = null;
}
