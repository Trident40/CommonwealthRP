/**
 * Prop catalogue: every static (STAT) and movable static (MSTT) in Fallout4.esm, by editor ID and
 * model path, read from the game data folder the server already uses (server/navmesh.ts finds it).
 * Staff search it with /propsearch or the admin panel's PLACE card, and the billboard and sign
 * presets come from it, so every form ID offered is one the game really has.
 *
 * Only the top-level STAT and MSTT groups are read (the rest of the file is skipped by group size),
 * in the background, once per start. Fallout4.esm's own records carry load index 00, so their form
 * IDs are used as they are.
 */
import { gameDataDir } from "./navmesh.js";

interface Bytes extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  readUInt32LE(o: number): number;
  readUInt16LE(o: number): number;
  subarray(start?: number, end?: number): Bytes;
}
declare const Buffer: { alloc(n: number): Bytes };
declare const require: (id: string) => any;
declare const setImmediate: ((fn: () => void) => unknown) | undefined;
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

export interface PropEntry {
  form: number;
  edid: string;
  model: string;
  type: "STAT" | "MSTT";
}

/** Preset groups made from the catalogue: label, then patterns tried on the editor ID and model. */
const GROUPS: { id: string; label: string; match: RegExp; skip?: RegExp; max: number }[] = [
  { id: "billboard", label: "Billboard", match: /billboard/i, skip: /(debris|broken|frame|chunk|pile|lod|marker)/i, max: 4 },
  { id: "poster", label: "Poster / wall sign", match: /(poster|wallsign|signwall|sign.*board|signboard)/i, skip: /(debris|torn|lod|marker|chunk)/i, max: 4 },
  { id: "standsign", label: "Standing sign", match: /(sign.*(stand|post|pole|sandwich)|sandwichboard|streetsign)/i, skip: /(debris|broken|lod|marker)/i, max: 3 },
  { id: "chalkboard", label: "Chalkboard", match: /chalk ?board/i, skip: /(debris|lod|marker)/i, max: 2 },
];

let entries: PropEntry[] = [];
/** Every idle animation (IDLE record) by editor ID, for player poses (server/poses.ts). */
let idles: { form: number; edid: string }[] = [];
/** Every armor and clothing record (ARMO) by editor ID, for police uniforms (server/police.ts). */
let armors: { form: number; edid: string }[] = [];
let state: "idle" | "loading" | "ready" | "missing" | "failed" = "idle";
let failure = "";
const readyHooks: (() => void)[] = [];

export function propCatalogStatus(): { state: string; count: number; note: string } {
  return { state, count: entries.length, note: failure };
}

export function onPropCatalogReady(fn: () => void): void {
  readyHooks.push(fn);
}

const yieldNow = (): Promise<void> => new Promise((r) => (typeof setImmediate === "function" ? setImmediate(r) : setTimeout(r, 0)));

function readAt(fd: number, pos: number, len: number): Bytes {
  const b = Buffer.alloc(len);
  fs.readSync(fd, b, 0, len, pos);
  return b;
}

/** The EDID and MODL of one record's data. */
function fields(data: Bytes): { edid: string; model: string } {
  let o = 0;
  let edid = "";
  let model = "";
  while (o + 6 <= data.length) {
    const type = data.toString("latin1", o, o + 4);
    const len = data.readUInt16LE(o + 4);
    const s = o + 6;
    if (type === "EDID") edid = data.toString("latin1", s, s + len).replace(/\0.*$/, "");
    else if (type === "MODL") model = data.toString("latin1", s, s + len).replace(/\0.*$/, "");
    if (edid && model) break;
    o = s + len;
  }
  return { edid, model };
}

async function scan(file: string): Promise<PropEntry[]> {
  idles = [];
  armors = [];
  const fd = fs.openSync(file, "r");
  const out: PropEntry[] = [];
  try {
    const size = fs.fstatSync(fd).size as number;
    // The TES4 header record comes first; groups follow it.
    const head = readAt(fd, 0, 24);
    let pos = 24 + head.readUInt32LE(4);
    while (pos + 24 <= size) {
      const g = readAt(fd, pos, 24);
      if (g.toString("latin1", 0, 4) !== "GRUP") throw new Error(`expected a group at ${pos}`);
      const gsize = g.readUInt32LE(4);
      const label = g.toString("latin1", 8, 12);
      if (label === "STAT" || label === "MSTT" || label === "IDLE" || label === "ARMO") {
        const body = readAt(fd, pos + 24, gsize - 24);
        let o = 0;
        let n = 0;
        while (o + 24 <= body.length) {
          const type = body.toString("latin1", o, o + 4);
          const dsize = body.readUInt32LE(o + 4);
          if (type === "GRUP") {
            o += dsize; // a sub-group would hold the whole header in its size
            continue;
          }
          const flags = body.readUInt32LE(o + 8);
          const form = body.readUInt32LE(o + 12);
          let data = body.subarray(o + 24, o + 24 + dsize);
          if (flags & 0x40000) {
            try {
              data = zlib.inflateSync(data.subarray(4)) as Bytes;
            } catch {
              data = Buffer.alloc(0);
            }
          }
          const deleted = (flags & 0x20) !== 0;
          if (!deleted && form >>> 24 === 0) {
            const f = fields(data);
            if (label === "IDLE") {
              if (f.edid) idles.push({ form, edid: f.edid });
            } else if (label === "ARMO") {
              if (f.edid) armors.push({ form, edid: f.edid });
            } else if (f.edid) out.push({ form, edid: f.edid, model: f.model, type: label as "STAT" | "MSTT" });
          }
          o += 24 + dsize;
          if (++n % 4000 === 0) await yieldNow();
        }
      }
      pos += gsize;
      await yieldNow();
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

export function loadPropCatalog(): void {
  if (state === "loading" || state === "ready") return;
  const dir = gameDataDir();
  if (!dir) {
    state = "missing";
    failure = "Fallout4.esm not found (server.json mod.game_data_path)";
    console.warn(`[cfrp] prop catalogue: ${failure}; /propsearch and the billboard presets are off.`);
    return;
  }
  const name = (fs.readdirSync(dir) as string[]).find((f) => f.toLowerCase() === "fallout4.esm");
  state = "loading";
  const started = Date.now();
  scan(path.join(dir, name))
    .then((list) => {
      entries = list.sort((a, b) => a.edid.localeCompare(b.edid));
      state = "ready";
      console.log(`[cfrp] prop catalogue: ${entries.length} statics, ${idles.length} idle animations and ${armors.length} armor records read from Fallout4.esm in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      for (const fn of readyHooks) {
        try {
          fn();
        } catch (error) {
          console.error(`[cfrp] prop catalogue hook failed: ${String(error)}`);
        }
      }
    })
    .catch((error: unknown) => {
      state = "failed";
      failure = String(error);
      console.error(`[cfrp] prop catalogue: reading Fallout4.esm failed: ${failure}`);
    });
}

/** Every word must appear in the editor ID or the model path; shorter editor IDs first. */
export function searchProps(query: string, limit = 25): PropEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const hex = /^(0x)?[0-9a-f]{5,8}$/i.test(query.trim()) ? parseInt(query.trim().replace(/^0x/i, ""), 16) : null;
  const hits = entries.filter((e) => (hex !== null && e.form === hex) || words.every((w) => e.edid.toLowerCase().includes(w) || e.model.toLowerCase().includes(w)));
  return hits.sort((a, b) => a.edid.length - b.edid.length || a.edid.localeCompare(b.edid)).slice(0, limit);
}

/** Idle animations whose editor ID holds every word. */
export function searchIdles(query: string, limit = 25): { form: number; edid: string }[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return idles
    .filter((e) => words.every((w) => e.edid.toLowerCase().includes(w)))
    .sort((a, b) => a.edid.length - b.edid.length || a.edid.localeCompare(b.edid))
    .slice(0, limit);
}

/** Armor and clothing (ARMO) whose editor ID holds every word; a regex is tried as it is. */
export function searchArmors(query: string | RegExp, limit = 25): { form: number; edid: string }[] {
  const test =
    query instanceof RegExp
      ? (e: { edid: string }) => query.test(e.edid)
      : (e: { edid: string }) => query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => e.edid.toLowerCase().includes(w));
  return armors
    .filter(test)
    .sort((a, b) => a.edid.length - b.edid.length || a.edid.localeCompare(b.edid))
    .slice(0, limit);
}

/** The ARMO record with this form ID, or null (also null while the catalogue is not read). */
export function armorByForm(form: number): { form: number; edid: string } | null {
  return armors.find((a) => a.form === form) ?? null;
}

export function armorCount(): number {
  return armors.length;
}

export function idleCount(): number {
  return idles.length;
}

export function propByForm(form: number): PropEntry | null {
  return entries.find((e) => e.form === form) ?? null;
}

/** Billboard, poster, standing sign and chalkboard presets found in this game's data. */
export function signPresets(): { id: string; label: string; form: number; edid: string }[] {
  const out: { id: string; label: string; form: number; edid: string }[] = [];
  for (const g of GROUPS) {
    const hits = entries
      .filter((e) => (g.match.test(e.edid) || g.match.test(path.basename(e.model))) && !(g.skip && (g.skip.test(e.edid) || g.skip.test(e.model))))
      .sort((a, b) => a.edid.length - b.edid.length || a.edid.localeCompare(b.edid))
      .slice(0, g.max);
    hits.forEach((e, i) => out.push({ id: `${g.id}${i + 1}`, label: `${g.label} ${i + 1} (${e.edid})`, form: e.form, edid: e.edid }));
  }
  return out;
}
