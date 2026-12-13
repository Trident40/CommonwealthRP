/**
 * Billboards: staff hang an Imgur picture on a placement (a billboard prop, a wall, or a bare
 * "/place sign"). The game gives scripts no way to change a model's texture, so the picture is drawn
 * by each player's page over the game, warped in perspective onto the four world corners of the
 * face (client/billboards.ts projects them every frame).
 *
 * Safety: only direct i.imgur.com image links, staff only. The server fetches the picture itself
 * (players' games never contact Imgur), checks it really is a PNG, JPEG, GIF or WebP under
 * BILLBOARDS.maxBytes, and keeps it on the server's disk (billboards/billboards.json plus the image
 * files beside it, under DATA_DIR), so it survives restarts and Imgur outages. Players get it as a data: URL the first time they come near it.
 *
 *   /billboard <id> <i.imgur.com link> [width] [height]   /billboard <id> size <w> <h>
 *   /billboard <id> offset <up> [forward]   /billboard <id> off
 */
import { BILLBOARDS } from "../shared/config.js";
import type { BillboardDTO } from "../shared/types.js";
import { allDocs, audit, deleteDoc, getDoc, putDoc } from "./database.js";
import { DATA_DIR } from "./storage.js";
import { addCharacterLoadedHook, allSessions, getSession, handleClient, isAdmin, notify, send, type Session } from "./players.js";
import { all as allPlacements, onPlacementsChanged, refreshPanels, setPictureHanger, type Placement } from "./placement.js";
import type { CommandRouter } from "./index.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
declare const require: (id: string) => any;
const crypto = require("node:crypto");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");
type Bytes = { length: number; toString(enc: string, start?: number, end?: number): string; [i: number]: number };
declare const Buffer: { concat(list: Bytes[]): Bytes; from(data: string, enc: string): Bytes };

const IMGUR = /^https:\/\/i\.imgur\.com\/([A-Za-z0-9]{5,12})\.(png|jpe?g|gif|webp)$/;

interface ImageDoc {
  url: string;
  mime: string;
  data: string; // base64
  at: number;
}

// ---------------------------------------------------------------------------------------------
// Storage: pictures live on the server's own disk, not in MySQL.
//
//   <DATA_DIR>/billboards/billboards.json     one entry per picture: link, type, size, file, when
//   <DATA_DIR>/billboards/images/<hash>.<ext> the picture itself (the bytes Imgur sent)
//
// DATA_DIR is fmp-data/commonwealth-rp unless CFRP_DATA_DIR says otherwise. Which placement shows
// which picture (and its size and offset) stays on the placement itself. Pictures kept in MySQL by
// older builds (cfrp_documents kinds "billboardimg" / "billboardpart") are moved here at start and
// then removed from the database.
// ---------------------------------------------------------------------------------------------

const BOARD_DIR: string = path.join(DATA_DIR, "billboards");
const INDEX_FILE: string = path.join(BOARD_DIR, "billboards.json");
const IMAGE_DIR: string = path.join(BOARD_DIR, "images");

interface IndexEntry {
  url: string;
  mime: string;
  /** File name inside images/. */
  file: string;
  bytes: number;
  at: number;
}

interface IndexFile {
  version: 1;
  note: string;
  images: Record<string, IndexEntry>;
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

let index: Record<string, IndexEntry> = {};
const imageCache = new Map<string, ImageDoc>();

function readIndex(): void {
  try {
    if (!fs.existsSync(INDEX_FILE)) {
      index = {};
      return;
    }
    const parsed = JSON.parse(fs.readFileSync(INDEX_FILE, "utf8")) as Partial<IndexFile>;
    index = parsed && typeof parsed.images === "object" && parsed.images ? parsed.images : {};
    console.log(`[cfrp] billboard: ${Object.keys(index).length} picture(s) listed in ${INDEX_FILE}`);
  } catch (error) {
    console.error(`[cfrp] billboard: couldn't read ${INDEX_FILE} (${String(error)}); pictures won't show until it is fixed`);
    index = {};
  }
}

/** Written to a temp file first and renamed, so a crash mid-write never leaves half a file. */
function writeIndex(): void {
  const out: IndexFile = { version: 1, note: "Commonwealth Frontier RP billboard pictures; the files are in images/. Edit only while the server is stopped.", images: index };
  fs.mkdirSync(BOARD_DIR, { recursive: true });
  const tmp = `${INDEX_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, INDEX_FILE);
}

function loadImage(hash: string): ImageDoc | null {
  const cached = imageCache.get(hash);
  if (cached) return cached;
  const entry = index[hash];
  if (!entry || typeof entry.file !== "string" || !/^[0-9a-f]{16}\.(png|jpg|gif|webp)$/.test(entry.file)) return null;
  try {
    const body: Bytes = fs.readFileSync(path.join(IMAGE_DIR, entry.file));
    const mime = sniff(body);
    if (!mime) {
      console.warn(`[cfrp] billboard: images/${entry.file} is not a picture any more; hang it again`);
      return null;
    }
    const doc: ImageDoc = { url: entry.url, mime, data: body.toString("base64"), at: entry.at };
    imageCache.set(hash, doc);
    return doc;
  } catch (error) {
    console.warn(`[cfrp] billboard: couldn't read images/${entry.file} (${String(error)}); hang it again`);
    return null;
  }
}

function storeImage(hash: string, doc: ImageDoc): void {
  const file = `${hash}.${EXT[doc.mime] ?? "bin"}`;
  const body: Bytes = Buffer.from(doc.data, "base64");
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  const target = path.join(IMAGE_DIR, file);
  fs.writeFileSync(`${target}.tmp`, body);
  fs.renameSync(`${target}.tmp`, target);
  index[hash] = { url: doc.url, mime: doc.mime, file, bytes: body.length, at: doc.at };
  writeIndex();
  imageCache.set(hash, doc);
}

function dropImage(hash: string): void {
  const entry = index[hash];
  imageCache.delete(hash);
  if (!entry) return;
  delete index[hash];
  try {
    writeIndex();
    if (/^[0-9a-f]{16}\.(png|jpg|gif|webp|bin)$/.test(entry.file)) fs.rmSync(path.join(IMAGE_DIR, entry.file), { force: true });
  } catch (error) {
    console.error(`[cfrp] billboard: removing picture ${hash} failed: ${String(error)}`);
  }
}

interface OldMeta {
  url: string;
  mime: string;
  at: number;
  parts?: number;
  data?: string;
}

/** Moves pictures older builds kept in MySQL onto the disk, then deletes them from the database. */
function migrateFromDatabase(): void {
  const old = allDocs<OldMeta>("billboardimg");
  let moved = 0;
  for (const [hash, meta] of Object.entries(old)) {
    try {
      if (!index[hash] || !loadImage(hash)) {
        let data = typeof meta?.data === "string" ? meta.data : "";
        if (!data) {
          const pieces: string[] = [];
          for (let i = 0; i < (meta?.parts ?? 0); i++) {
            const part = getDoc<{ d: string }>("billboardpart", `${hash}.${i}`);
            if (!part || typeof part.d !== "string") {
              pieces.length = 0;
              break;
            }
            pieces.push(part.d);
          }
          data = pieces.join("");
        }
        if (!data) {
          console.warn(`[cfrp] billboard: picture ${hash} in the database is incomplete; left there (hang it again)`);
          continue;
        }
        storeImage(hash, { url: meta.url, mime: meta.mime, data, at: meta.at ?? Date.now() });
        imageCache.delete(hash);
        if (!loadImage(hash)) {
          console.error(`[cfrp] billboard: picture ${hash} didn't read back from disk; left in the database`);
          continue;
        }
      }
      for (let i = 0; i < (meta?.parts ?? 0); i++) deleteDoc("billboardpart", `${hash}.${i}`);
      deleteDoc("billboardimg", hash);
      moved++;
    } catch (error) {
      console.error(`[cfrp] billboard: moving picture ${hash} out of the database failed: ${String(error)}`);
    }
  }
  if (moved > 0) console.log(`[cfrp] billboard: moved ${moved} picture(s) from MySQL to ${BOARD_DIR}`);
}

/**
 * Fetches a picture. One redirect is followed when it stays on i.imgur.com (a .png link that Imgur
 * serves as .jpeg); a redirect to removed.png, or anywhere else, means the image is gone.
 */
function fetchImage(url: string, hops = 0): Promise<{ mime: string; body: Bytes }> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 10_000, headers: { "User-Agent": "Mozilla/5.0 (commonwealth-rp billboards)", Accept: "image/*" } }, (res: any) => {
      if (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) {
        res.resume();
        const to = String(res.headers?.location ?? "");
        if (hops === 0 && /^https:\/\/i\.imgur\.com\/[A-Za-z0-9]{5,12}\.(png|jpe?g|gif|webp)$/.test(to) && !/removed\.png$/.test(to)) {
          return fetchImage(to, 1).then(resolve, reject);
        }
        return reject(new Error("Imgur says that image is gone (it redirected to " + (to || "nowhere") + ")"));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Imgur answered HTTP ${res.statusCode}${res.statusCode === 429 ? " (too many requests from this server; try again in a minute)" : res.statusCode === 403 ? " (Imgur refused this server's connection)" : ""}`));
      }
      const chunks: Bytes[] = [];
      let size = 0;
      res.on("data", (c: Bytes) => {
        size += c.length;
        if (size > BILLBOARDS.maxBytes) {
          req.destroy(new Error(`bigger than ${Math.round(BILLBOARDS.maxBytes / 1024)} KB`));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        const mime = sniff(body);
        if (!mime) return reject(new Error("that file is not a PNG, JPEG, GIF or WebP picture"));
        resolve({ mime, body });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("Imgur took too long")));
    req.on("error", reject);
  });
}

/** The real file type from its first bytes, never from the link or the server's say-so. */
function sniff(b: Bytes): string | null {
  if (b.length > 8 && b[0] === 0x89 && b.toString("ascii", 1, 4) === "PNG") return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 6 && b.toString("ascii", 0, 3) === "GIF") return "image/gif";
  if (b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function hashOf(url: string): string {
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 16);
}

function spaceOf(p: Placement): { worldSpace: number; interiorCell: number } {
  return "interiorCell" in p.space ? { worldSpace: 0, interiorCell: p.space.interiorCell } : { worldSpace: p.space.worldSpace, interiorCell: 0 };
}

export function billboardList(): BillboardDTO[] {
  return allPlacements()
    .filter((p) => p.image && loadImage(p.image.hash))
    .map((p) => ({ id: p.id, hash: p.image!.hash, x: p.position.x, y: p.position.y, z: p.position.z, heading: p.heading, ...spaceOf(p), w: p.image!.w, h: p.image!.h, up: p.image!.up, fwd: p.image!.fwd }));
}

function sendList(session: Session): void {
  if (!session.characterLoaded) return;
  const list = billboardList();
  send(session.player, "cfrp:billboards", list);
  if (list.length > 0 && isAdmin(session.player)) console.log(`[cfrp] billboard: ${list.length} picture(s) sent to ${session.player.nickname}`);
}

// ---------------------------------------------------------------------------------------------
// Who stands near a picture: the client cuts their bodies out of it, so a sign never draws over a
// person between you and it (your own character in third person included, which needs no help).
// ---------------------------------------------------------------------------------------------

const ACTOR_SCAN_MS = 1000;
const ACTOR_RANGE = 3000;
const BOARD_RANGE = 5000;
let actorTimer: Timeout | null = null;

function pushActors(): void {
  const boards = billboardList();
  if (boards.length === 0) return;
  for (const s of allSessions()) {
    if (!s.characterLoaded) continue;
    try {
      const space = s.player.getSpace();
      if (!space) continue;
      const pos = s.player.position;
      const near = boards.some(
        (b) =>
          (b.interiorCell ? space.interiorCell === b.interiorCell : !space.interiorCell && space.worldSpace === b.worldSpace) &&
          Math.hypot(b.x - pos.x, b.y - pos.y, b.z - pos.z) <= BOARD_RANGE,
      );
      if (!near) continue;
      const ids: number[] = [];
      for (const p of Player.getInRange(s.player, ACTOR_RANGE, { limit: 24 })) if (p.id !== s.player.id) ids.push(p.id);
      for (const n of Npc.getInRange(s.player, ACTOR_RANGE, { limit: 24 })) ids.push(n.id);
      send(s.player, "cfrp:billboard:actors", { ids });
    } catch {
      /* not in the world yet */
    }
  }
}

export function start(): void {
  readIndex();
  try {
    migrateFromDatabase();
  } catch (error) {
    console.error(`[cfrp] billboard: moving pictures out of MySQL failed: ${String(error)}`);
  }
  if (actorTimer === null) actorTimer = setInterval(pushActors, ACTOR_SCAN_MS);
}

export function stop(): void {
  if (actorTimer !== null) clearInterval(actorTimer);
  actorTimer = null;
}

function broadcast(): void {
  for (const s of allSessions()) sendList(s);
}

function placementOf(id: string): Placement | null {
  return getDoc<Placement>("placement", id.toLowerCase());
}

function save(p: Placement): void {
  putDoc("placement", p.id, p);
  refreshPanels();
}

/**
 * Accepts the forms people paste: the direct link (with or without ?query), or the Imgur page link
 * imgur.com/<id>, which serves the same picture at i.imgur.com/<id>.png. Albums and galleries
 * (imgur.com/a/..., /gallery/...) hold several pictures and can't be used.
 */
function normaliseLink(raw: string): string {
  const m = /^https?:\/\/(?:i\.|m\.|www\.)?imgur\.com\/([A-Za-z0-9]{5,12})(?:\.(png|jpe?g|gif|webp))?(?:[?#].*)?$/i.exec(raw.trim());
  if (!m) return raw.trim();
  return `https://i.imgur.com/${m[1]}.${(m[2] ?? "png").toLowerCase()}`;
}

async function setImage(session: Session, p: Placement, rawUrl: string, w: number | null, h: number | null): Promise<void> {
  const { player } = session;
  const url = normaliseLink(rawUrl);
  if (!IMGUR.test(url)) {
    console.warn(`[cfrp] billboard: ${player.nickname} gave a link that isn't a single Imgur picture: ${rawUrl.slice(0, 120)}`);
    notify(player, "Only direct Imgur picture links work: https://i.imgur.com/AbCd123.png (open the image, right-click, Copy image address).", "warning", "admin");
    return;
  }
  const hash = hashOf(url);
  if (!loadImage(hash)) {
    notify(player, "Fetching the picture...", "info", "admin");
    try {
      const { mime, body } = await fetchImage(url);
      storeImage(hash, { url, mime, data: body.toString("base64"), at: Date.now() });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      console.error(`[cfrp] billboard: fetching ${url} failed: ${why}`);
      notify(player, `Couldn't use that picture: ${why}. (Server log: "[cfrp] billboard".)`, "warning", "admin");
      return;
    }
  }
  const fresh = placementOf(p.id);
  if (!fresh) return;
  const old = fresh.image?.hash;
  fresh.image = {
    url,
    hash,
    w: clamp(w ?? fresh.image?.w ?? BILLBOARDS.defaultWidth, 10, BILLBOARDS.maxSize),
    h: clamp(h ?? fresh.image?.h ?? BILLBOARDS.defaultHeight, 10, BILLBOARDS.maxSize),
    up: fresh.image?.up ?? BILLBOARDS.defaultUp,
    fwd: fresh.image?.fwd ?? 0,
  };
  save(fresh);
  if (old && old !== hash && !allPlacements().some((q) => q.image?.hash === old)) dropImage(old);
  audit("admin", `${player.nickname} hung ${url} on ${fresh.id}`);
  const stored = loadImage(hash);
  console.log(`[cfrp] billboard: ${url} hung on ${fresh.id}, ${stored ? Math.round((stored.data.length * 3) / 4 / 1024) : "?"} KB ${stored?.mime ?? ""}`);
  notify(player, `Picture hung on ${fresh.id} (${fresh.image.w} x ${fresh.image.h} units). Tune it with /billboard ${fresh.id} size <w> <h> and offset <up> [forward].`, "success", "admin");
}

/** One event may carry at most 1 MiB, so a picture goes in pieces the page joins back up. */
const CHUNK = 600_000;
function sendImage(session: Session, hash: string, doc: ImageDoc): void {
  const n = Math.max(1, Math.ceil(doc.data.length / CHUNK));
  for (let i = 0; i < n; i++) {
    send(session.player, "cfrp:billboard:image", { hash, mime: doc.mime, i, n, part: doc.data.slice(i * CHUNK, (i + 1) * CHUNK) });
  }
}

/** /billboard debug: what the server knows, then what the staff member's game sees. */
function debug(session: Session, onlyId: string | null): void {
  const { player } = session;
  const here = player.getSpace();
  const list = allPlacements().filter((p) => (onlyId ? p.id === onlyId : !!p.image || p.kind === "sign"));
  const say = (t: string) => {
    console.log(`[cfrp] billboard debug (${player.nickname}): ${t}`);
    notify(player, t, "info", "admin");
  };
  if (list.length === 0) say(onlyId ? `No placement ${onlyId}.` : "No placement has a picture yet. /billboard <id> <i.imgur.com link>.");
  for (const p of list.slice(0, 6)) {
    const doc = p.image ? loadImage(p.image.hash) : null;
    const s = spaceOf(p);
    const same = here ? (s.interiorCell ? here.interiorCell === s.interiorCell : here.interiorCell === 0 && here.worldSpace === s.worldSpace) : false;
    const dx = p.position.x - player.position.x, dy = p.position.y - player.position.y;
    const dist = Math.round(Math.hypot(dx, dy, p.position.z - player.position.z));
    const front = dx * Math.sin(p.heading) + dy * Math.cos(p.heading) < 0;
    say(
      `${p.id}: ${!p.image ? "no picture" : !doc ? "picture NOT stored (hang it again)" : `${doc.mime}, ${Math.round((doc.data.length * 3) / 4 / 1024)} KB in ${Math.ceil(doc.data.length / CHUNK)} piece(s)`}` +
        `${p.image ? `, ${p.image.w}x${p.image.h}, up ${p.image.up}` : ""}; ${same ? "same area as you" : `OTHER area (it: ${s.interiorCell ? `cell ${s.interiorCell}` : `world ${s.worldSpace}`}; you: ${here ? (here.interiorCell ? `cell ${here.interiorCell}` : `world ${here.worldSpace}`) : "?"})`}, ${dist} units away, you're ${front ? "in front" : "behind it (it shows from both sides)"}.`,
    );
  }
  send(player, "cfrp:billboard:debug", null);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

export function init(router: CommandRouter): void {
  onPlacementsChanged(broadcast);
  // /place ... <link>, PLACE SIGN with a link in the PLACE card, and the preview's confirm.
  setPictureHanger((player, id, url, w, h) => {
    const session = getSession(player);
    const p = placementOf(id);
    if (!session || !p) return;
    console.log(`[cfrp] billboard: ${player.nickname} placed ${id} with picture ${url}`);
    void setImage(session, p, url, w, h).catch((error: unknown) => {
      console.error(`[cfrp] billboard: hanging ${url} on ${id} failed: ${String(error)}`);
      notify(player, `Couldn't hang the picture on ${id}: ${String(error)}`, "warning", "admin");
    });
  });
  addCharacterLoadedHook((session) => sendList(session));

  // A player's page asks for a picture the first time one is near.
  handleClient("cfrp:billboard:need", 200, (session, payload) => {
    const hash = (payload as { hash?: unknown } | null)?.hash;
    if (typeof hash !== "string" || !/^[0-9a-f]{16}$/.test(hash)) return;
    if (!allPlacements().some((p) => p.image?.hash === hash)) return;
    const doc = loadImage(hash);
    if (!doc) return console.warn(`[cfrp] billboard: ${session.player.nickname} asked for picture ${hash}, which isn't stored`);
    sendImage(session, hash, doc);
    console.log(`[cfrp] billboard: sent picture ${hash} (${Math.round((doc.data.length * 3) / 4 / 1024)} KB, ${Math.ceil(doc.data.length / CHUNK)} piece(s)) to ${session.player.nickname}`);
  });

  // What a staff member's game says about the pictures around them (/billboard debug).
  handleClient("cfrp:billboard:report", 500, (session, payload) => {
    const lines = (payload as { lines?: unknown } | null)?.lines;
    if (!Array.isArray(lines) || !isAdmin(session.player)) return;
    for (const line of lines.slice(0, 12)) {
      const text = String(line).slice(0, 200);
      console.log(`[cfrp] billboard debug (${session.player.nickname}, client): ${text}`);
      notify(session.player, `Client: ${text}`, "info", "admin");
    }
  });

  router.register({
    name: "billboard",
    aliases: ["bb"],
    usage: "/billboard <id> <i.imgur.com link> [w] [h] | <id> size <w> <h> | <id> offset <up> [fwd] | <id> off | debug [id]",
    description: "Admin: hang an Imgur picture on a placement (/place sign for a bare one).",
    category: "Admin",
    adminOnly: true,
    handler: async ({ player, args }) => {
      const session = getSession(player);
      if (!session) return;
      if ((args[0] ?? "").toLowerCase() === "debug") return debug(session, args[1] ? args[1].toLowerCase() : null);
      const p = placementOf(args[0] ?? "");
      if (!p) return notify(player, "Usage: /billboard <placement id> <https://i.imgur.com/....png> [width] [height]. /placements lists ids.", "warning", "admin");
      const sub = (args[1] ?? "").toLowerCase();
      const n = (i: number): number | null => (args[i] !== undefined && Number.isFinite(Number(args[i])) ? Number(args[i]) : null);
      if (sub === "off") {
        const old = p.image?.hash;
        delete p.image;
        save(p);
        if (old && !allPlacements().some((q) => q.image?.hash === old)) dropImage(old);
        return notify(player, `Took the picture off ${p.id}.`, "success", "admin");
      }
      if (sub === "size" || sub === "offset") {
        if (!p.image) return notify(player, `${p.id} has no picture yet.`, "warning", "admin");
        if (sub === "size") {
          const w = n(2);
          const h = n(3);
          if (w === null || h === null) return notify(player, `Usage: /billboard ${p.id} size <width> <height> (game units; a person is about 128 tall).`, "warning", "admin");
          p.image.w = clamp(w, 10, BILLBOARDS.maxSize);
          p.image.h = clamp(h, 10, BILLBOARDS.maxSize);
        } else {
          const up = n(2);
          if (up === null) return notify(player, `Usage: /billboard ${p.id} offset <up> [forward]`, "warning", "admin");
          p.image.up = clamp(up, -2000, 4000);
          p.image.fwd = clamp(n(3) ?? p.image.fwd, -500, 500);
        }
        save(p);
        return notify(player, `${p.id}: ${p.image.w} x ${p.image.h}, ${p.image.up} up, ${p.image.fwd} forward.`, "success", "admin");
      }
      await setImage(session, p, args[1] ?? "", n(2), n(3));
    },
  });
}
