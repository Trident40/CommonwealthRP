/**
 * The game's own navmesh, read straight from Fallout4.esm (and the DLC masters) in the folder the
 * server's game data comes from, so the route tracker can lead players along real walkable ground.
 *
 * Fallout 4 keeps its NPC navigation in NAVM records: one per cell, each a triangle mesh (NVNM
 * subrecord) whose triangles name their neighbours, inside the cell or across the cell border
 * ("edge links"). This file reads those records for the worldspaces in NAVMESH.worlds, joins them into
 * one triangle graph per worldspace and caches the result in fmp-data/commonwealth-rp/navmesh.bin, so
 * only the first start after a game data change pays for reading the esm (it runs in the background,
 * yielding to the server between chunks). server/pathing.ts searches it.
 *
 * Layout source: xEdit's wbDefinitionsFO4.pas (NVNM version 15). Each NVNM is checked for that
 * version and its "PathingCell" magic; records that fail are counted and skipped, and the log says so.
 */
import { COMMONWEALTH, DIAMOND_CITY_WORLD } from "../shared/config.js";
import { DATA_DIR } from "./storage.js";

// The server runtime is Node; only the bits used here are declared (the project has no @types/node).
interface Buffer extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  readUInt32LE(o: number): number;
  readInt32LE(o: number): number;
  readUInt16LE(o: number): number;
  readInt16LE(o: number): number;
  readFloatLE(o: number): number;
  writeUInt32LE(v: number, o: number): number;
  write(text: string, o: number, encoding: string): number;
  subarray(start?: number, end?: number): Buffer;
}
declare const Buffer: {
  alloc(n: number): Buffer;
  from(data: ArrayBufferLike | string | Uint8Array, offsetOrEncoding?: number | string, length?: number): Buffer;
  concat(list: Uint8Array[]): Buffer;
};
declare const require: (id: string) => any;
declare const process: { cwd(): string; env: Record<string, string | undefined> };
declare const setImmediate: ((fn: () => void) => unknown) | undefined;
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

export const NAVMESH = {
  /** Off: the tracker keeps its straight-line trail and nothing is read. */
  enabled: true,
  /** Worldspaces to read. Each costs memory roughly in proportion to its navmesh (the log prints it). */
  worlds: [COMMONWEALTH, DIAMOND_CITY_WORLD] as number[],
  /** Masters read in this order after Fallout4.esm, when present. Their navmesh edits replace the base game's. */
  dlcMasters: ["DLCRobot.esm", "DLCworkshop01.esm", "DLCCoast.esm", "DLCworkshop02.esm", "DLCworkshop03.esm", "DLCNukaWorld.esm"],
  /** Bucket size (units) of the lookup grid that finds the triangle under a point. */
  gridCell: 1024,
};

/** Bump when the parsed layout or the cache format changes: old caches are rebuilt. */
const FORMAT = 5;
const NVNM_VERSION = 15;
const PATHING_CELL_MAGIC = 0xa5e9a03c;

export const TRI_DELETED = 1 << 3;
export const TRI_WATER = 1 << 9;
export const TRI_DOOR = 1 << 10;
export const TRI_PREFERRED = 1 << 6;

/** One worldspace's navmesh, flattened into typed arrays. */
export interface WorldMesh {
  world: number;
  /** Vertex positions, 3 floats each. */
  verts: Float32Array;
  /** Triangle vertex indices into verts / 3, 3 each. */
  tris: Int32Array;
  /** Triangle neighbour across edge 0-1, 1-2, 2-0 (-1: none), 3 each. */
  links: Int32Array;
  /** Triangle flags (TRI_*). */
  flags: Uint16Array;
  /** Triangle centres, 3 floats each. */
  centers: Float32Array;
  /** Which cell navmesh (region) each triangle came from. */
  region: Int32Array;
  /** Region graph for long searches: centre per region (3 floats) and neighbours (CSR). */
  regionCenters: Float32Array;
  regionStart: Int32Array;
  regionItems: Int32Array;
  /** First triangle of each region (regions are contiguous runs of triangles), nr + 1 entries. */
  regionFirst: Int32Array;
  /** Lookup grid: triangles overlapping each bucket, CSR style. */
  gridMinX: number;
  gridMinY: number;
  gridW: number;
  gridH: number;
  gridStart: Int32Array;
  gridItems: Int32Array;
}

export interface NavmeshStatus {
  state: "off" | "loading" | "ready" | "failed";
  detail: string;
  files: string[];
  worlds: { world: number; triangles: number; vertices: number; mb: number }[];
  /** NVNM records skipped because they didn't match the expected layout. */
  rejected: number;
  /** Load doors read (teleports between areas), and how many of them lead somewhere known. */
  doors: number;
  doorsLinked: number;
  ms: number;
  fromCache: boolean;
}

const meshes = new Map<number, WorldMesh>();
let loadDoors: LoadDoor[] = [];
/** Load doors by the space they stand in. */
const doorsBySpace = new Map<number, LoadDoor[]>();

export function doorsIn(space: number): LoadDoor[] {
  return doorsBySpace.get(space) ?? [];
}

export function allDoors(): LoadDoor[] {
  return loadDoors;
}

function setDoors(list: LoadDoor[]): void {
  loadDoors = list;
  doorsBySpace.clear();
  for (const d of list) {
    const l = doorsBySpace.get(d.space) ?? [];
    l.push(d);
    doorsBySpace.set(d.space, l);
  }
}
const status: NavmeshStatus = { state: "off", detail: "not started", files: [], worlds: [], rejected: 0, doors: 0, doorsLinked: 0, ms: 0, fromCache: false };

export function navmeshStatus(): NavmeshStatus {
  return status;
}

export function worldMesh(world: number): WorldMesh | null {
  return status.state === "ready" ? meshes.get(world) ?? null : null;
}

// ---------------------------------------------------------------------------------------------
// Finding the game data folder

function stripJsonComments(text: string): string {
  return text.replace(/^\s*\/\/.*$/gm, "");
}

/** The folder the server reads Fallout4.esm from: server.json's mod.game_data_path, else fmp-data/data. */
export function gameDataDir(): string | null {
  const candidates: string[] = [];
  const env = process.env["CFRP_GAME_DATA"];
  if (env) candidates.push(env);
  for (const dir of [process.cwd(), path.dirname(process.cwd())]) {
    const file = path.join(dir, "server.json");
    try {
      const json = JSON.parse(stripJsonComments(fs.readFileSync(file, "utf8"))) as { mod?: { game_data_path?: unknown } };
      const p = json.mod?.game_data_path;
      if (typeof p === "string" && p) candidates.push(path.isAbsolute(p) ? p : path.join(dir, p));
    } catch {
      /* no server.json here */
    }
  }
  candidates.push(path.join(process.cwd(), "fmp-data", "data"));
  for (const dir of candidates) {
    if (findFile(dir, "Fallout4.esm")) return dir;
  }
  return null;
}

/** Case-insensitive file lookup (the server may run on Linux). */
function findFile(dir: string, name: string): string | null {
  try {
    const hit = (fs.readdirSync(dir) as string[]).find((f) => f.toLowerCase() === name.toLowerCase());
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Reading the esm

/** Sequential reads through a large file with a sliding window. */
class FileReader {
  private fd: number;
  private buf: Buffer = Buffer.alloc(0);
  private bufStart = 0;
  readonly size: number;
  constructor(file: string) {
    this.fd = fs.openSync(file, "r");
    this.size = fs.fstatSync(this.fd).size;
  }
  /** Returns a buffer holding [pos, pos+len) and the offset of pos inside it. */
  at(pos: number, len: number): { b: Buffer; o: number } {
    if (pos < this.bufStart || pos + len > this.bufStart + this.buf.length) {
      const want = Math.max(len, 16 * 1024 * 1024);
      const n = Math.min(want, this.size - pos);
      if (n < len) throw new Error(`read past end of file at ${pos}`);
      if (this.buf.length < n) this.buf = Buffer.alloc(want);
      fs.readSync(this.fd, this.buf, 0, n, pos);
      this.bufStart = pos;
    }
    return { b: this.buf, o: pos - this.bufStart };
  }
  close(): void {
    fs.closeSync(this.fd);
  }
}

interface RawNav {
  world: number;
  verts: Float32Array;
  /** v0 v1 v2 e0 e1 e2 flags, 7 per triangle. */
  tris: Int32Array;
  /** type, navmesh (global form ID), triangle: 3 per edge link. */
  edgeLinks: number[];
}

const yieldNow = (): Promise<void> => new Promise((r) => (typeof setImmediate === "function" ? setImmediate(r) : setTimeout(r, 0)));

class EsmFile {
  masters: string[] = [];
  constructor(
    readonly name: string,
    readonly loadOrder: string[],
  ) {}
  /** Raw form ID in this file -> load-order form ID (null: from a master that isn't loaded). */
  global(raw: number): number | null {
    if (raw === 0) return 0;
    const idx = raw >>> 24;
    const owner = idx < this.masters.length ? this.masters[idx]! : this.name;
    const li = this.loadOrder.findIndex((f) => f.toLowerCase() === owner.toLowerCase());
    if (li < 0) return null;
    return ((li << 24) | (raw & 0xffffff)) >>> 0;
  }
}

function subrecords(data: Buffer, fn: (type: string, b: Buffer, o: number, len: number) => void): void {
  let o = 0;
  let big = -1;
  while (o + 6 <= data.length) {
    const type = data.toString("latin1", o, o + 4);
    let len = data.readUInt16LE(o + 4);
    o += 6;
    if (type === "XXXX") {
      big = data.readUInt32LE(o);
      o += len;
      continue;
    }
    if (big >= 0) {
      len = big;
      big = -1;
    }
    if (o + len > data.length) return;
    fn(type, data, o, len);
    o += len;
  }
}

/** Parses one NVNM subrecord. Null: not the layout we expect. */
function parseNvnm(file: EsmFile, b: Buffer, o: number, len: number): RawNav | null {
  const end = o + len;
  if (len < 16) return null;
  if (b.readUInt32LE(o) !== NVNM_VERSION) return null;
  if (b.readUInt32LE(o + 4) !== PATHING_CELL_MAGIC) return null;
  const rawWorld = b.readUInt32LE(o + 8);
  if (rawWorld === 0) return null; // an interior cell's navmesh
  const world = file.global(rawWorld);
  if (world === null) return null;
  o += 16; // version, magic, world, grid Y/X
  const nv = b.readUInt32LE(o);
  o += 4;
  if (nv > 65535 || o + nv * 12 > end) return null;
  const verts = new Float32Array(nv * 3);
  for (let i = 0; i < nv * 3; i++) verts[i] = b.readFloatLE(o + i * 4);
  o += nv * 12;
  const nt = b.readUInt32LE(o);
  o += 4;
  if (nt > 65535 || o + nt * 21 > end) return null;
  const tris = new Int32Array(nt * 7);
  for (let i = 0; i < nt; i++) {
    const p = o + i * 21;
    const v0 = b.readUInt16LE(p);
    const v1 = b.readUInt16LE(p + 2);
    const v2 = b.readUInt16LE(p + 4);
    if (v0 >= nv || v1 >= nv || v2 >= nv) return null;
    tris[i * 7] = v0;
    tris[i * 7 + 1] = v1;
    tris[i * 7 + 2] = v2;
    tris[i * 7 + 3] = b.readInt16LE(p + 6);
    tris[i * 7 + 4] = b.readInt16LE(p + 8);
    tris[i * 7 + 5] = b.readInt16LE(p + 10);
    // p+12 height (float), p+16 unknown byte
    tris[i * 7 + 6] = b.readUInt16LE(p + 17);
    // p+19 cover flags
  }
  o += nt * 21;
  const edgeLinks: number[] = [];
  if (o + 4 <= end) {
    const ne = b.readUInt32LE(o);
    o += 4;
    if (o + ne * 11 > end) return null;
    for (let i = 0; i < ne; i++) {
      const p = o + i * 11;
      const nav = file.global(b.readUInt32LE(p + 4));
      edgeLinks.push(b.readUInt32LE(p), nav ?? 0, b.readInt16LE(p + 8));
    }
  }
  return { world, verts, tris, edgeLinks };
}

interface ReadStats {
  records: number;
  rejected: number;
}

/**
 * A load door (one with a teleport, XTEL): where it stands and where it puts you. Read for the
 * worldspaces in NAVMESH.worlds and for every interior cell, so the tracker can lead a player out of
 * a building or Diamond City towards a place in another area.
 */
export interface LoadDoor {
  /** The door's own reference (load-order form ID). */
  ref: number;
  /** Worldspace or interior cell form ID it stands in. */
  space: number;
  interior: boolean;
  x: number;
  y: number;
  z: number;
  /** The door on the other side; its space is looked up once everything is read. */
  destRef: number;
  /** Where the teleport puts you. */
  dx: number;
  dy: number;
  dz: number;
  /** Filled in after reading: the space on the other side (0: unknown, e.g. a world not read). */
  destSpace: number;
  destInterior: boolean;
}

/** REFR subrecords -> a LoadDoor, or null for anything without a teleport. */
function parseDoor(file: EsmFile, rawId: number, data: Buffer, space: number, interior: boolean): LoadDoor | null {
  let pos: [number, number, number] | null = null;
  let tel: { ref: number; x: number; y: number; z: number } | null = null;
  subrecords(data, (type, b, o, len) => {
    if (type === "DATA" && len >= 12) pos = [b.readFloatLE(o), b.readFloatLE(o + 4), b.readFloatLE(o + 8)];
    else if (type === "XTEL" && len >= 16) {
      const ref = file.global(b.readUInt32LE(o));
      if (ref !== null) tel = { ref, x: b.readFloatLE(o + 4), y: b.readFloatLE(o + 8), z: b.readFloatLE(o + 12) };
    }
  });
  const gid = file.global(rawId);
  if (!pos || !tel || gid === null) return null;
  const p = pos as [number, number, number];
  const t = tel as { ref: number; x: number; y: number; z: number };
  if (![...p, t.x, t.y, t.z].every(Number.isFinite)) return null;
  return { ref: gid, space, interior, x: p[0], y: p[1], z: p[2], destRef: t.ref, dx: t.x, dy: t.y, dz: t.z, destSpace: 0, destInterior: false };
}

async function readEsm(file: EsmFile, full: string, worlds: Set<number>, out: Map<number, RawNav>, stats: ReadStats, doors: Map<number, LoadDoor>): Promise<void> {
  const r = new FileReader(full);
  let work = 0;
  const tick = async (): Promise<void> => {
    if (++work % 4000 === 0) await yieldNow();
  };
  try {
    // TES4 header: masters.
    const { b, o } = r.at(0, 24);
    if (b.toString("latin1", o, o + 4) !== "TES4") throw new Error(`${file.name} is not a Bethesda master file`);
    const hsize = b.readUInt32LE(o + 4);
    const h = r.at(24, hsize);
    subrecords(h.b.subarray(h.o, h.o + hsize), (type, bb, oo, len) => {
      if (type === "MAST") file.masters.push(bb.toString("latin1", oo, oo + len).replace(/\0+$/, ""));
    });

    /**
     * Groups entered: WRLD > the worlds we want > blocks > cells > persistent/temporary children, and
     * CELL (interiors) > blocks > cells > children, for doors only. `space` is the world, or the
     * interior cell, the records belong to.
     */
    const walk = async (start: number, end: number, depth: number, top: "WRLD" | "CELL" | "", space: number): Promise<void> => {
      let pos = start;
      while (pos + 24 <= end) {
        const { b, o } = r.at(pos, 24);
        const sig = b.toString("latin1", o, o + 4);
        const size = b.readUInt32LE(o + 4);
        if (sig === "GRUP") {
          if (size < 24) throw new Error(`bad group size at ${pos}`);
          const label = b.readUInt32LE(o + 8);
          const gtype = b.readInt32LE(o + 12);
          if (depth === 0) {
            const name = b.toString("latin1", o + 8, o + 12);
            if (gtype === 0 && (name === "WRLD" || name === "CELL")) await walk(pos + 24, pos + size, 1, name, 0);
          } else if (top === "WRLD") {
            if (gtype === 1) {
              const w = file.global(label);
              if (w !== null && worlds.has(w)) await walk(pos + 24, pos + size, depth + 1, top, w);
            } else if (gtype === 4 || gtype === 5 || gtype === 6 || gtype === 8 || gtype === 9) await walk(pos + 24, pos + size, depth + 1, top, space);
          } else if (top === "CELL") {
            if (gtype === 2 || gtype === 3) await walk(pos + 24, pos + size, depth + 1, top, 0);
            else if (gtype === 6 || gtype === 8) await walk(pos + 24, pos + size, depth + 1, top, file.global(label) ?? 0);
            // Temporary children (9) hold no load doors: they're persistent.
          }
          pos += size;
          continue;
        }
        const flags = b.readUInt32LE(o + 8);
        const rawId = b.readUInt32LE(o + 12);
        if (sig === "NAVM" && top === "WRLD" && !(flags & 0x20)) {
          stats.records++;
          const at = r.at(pos + 24, size);
          let data: Buffer = Buffer.from(at.b.subarray(at.o, at.o + size));
          if (flags & 0x00040000) data = zlib.inflateSync(data.subarray(4));
          let nav: RawNav | null = null;
          let sawNvnm = false;
          subrecords(data, (type, bb, oo, len) => {
            if (type !== "NVNM" || sawNvnm) return;
            sawNvnm = true;
            nav = parseNvnm(file, bb, oo, len);
          });
          const gid = file.global(rawId);
          if (!nav) {
            if (sawNvnm) stats.rejected++;
          } else if (gid !== null && worlds.has((nav as RawNav).world)) out.set(gid, nav);
        } else if (sig === "REFR" && space && !(flags & 0x20)) {
          const at = r.at(pos + 24, size);
          let data: Buffer = at.b.subarray(at.o, at.o + size);
          if (flags & 0x00040000) data = zlib.inflateSync(Buffer.from(data.subarray(4)));
          const door = parseDoor(file, rawId, data, space, top === "CELL");
          if (door) doors.set(door.ref, door);
          else {
            const gid = file.global(rawId);
            if (gid !== null && doors.has(gid)) doors.delete(gid); // a later master took the teleport away
          }
        }
        pos += 24 + size;
        await tick();
      }
    };
    await walk(24 + hsize, r.size, 0, "", 0);
  } finally {
    r.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Joining cells into one graph per worldspace

function buildWorld(world: number, navs: [number, RawNav][]): WorldMesh {
  let nv = 0;
  let nt = 0;
  const vertBase = new Map<number, number>();
  const triBase = new Map<number, number>();
  const triCount = new Map<number, number>();
  for (const [gid, n] of navs) {
    vertBase.set(gid, nv);
    triBase.set(gid, nt);
    triCount.set(gid, n.tris.length / 7);
    nv += n.verts.length / 3;
    nt += n.tris.length / 7;
  }
  const verts = new Float32Array(nv * 3);
  const tris = new Int32Array(nt * 3);
  const links = new Int32Array(nt * 3).fill(-1);
  const flags = new Uint16Array(nt);
  const region = new Int32Array(nt);
  let ri = 0;
  for (const [gid, n] of navs) {
    region.fill(ri++, triBase.get(gid)!, triBase.get(gid)! + n.tris.length / 7);
  }
  for (const [gid, n] of navs) {
    const vb = vertBase.get(gid)!;
    const tb = triBase.get(gid)!;
    verts.set(n.verts, vb * 3);
    const count = n.tris.length / 7;
    for (let i = 0; i < count; i++) {
      const t = tb + i;
      const f = n.tris[i * 7 + 6]!;
      flags[t] = f;
      for (let k = 0; k < 3; k++) {
        tris[t * 3 + k] = vb + n.tris[i * 7 + k]!;
        const e = n.tris[i * 7 + 3 + k]!;
        if (e < 0) continue;
        if (f & (1 << k)) {
          // Across a cell border: e indexes the edge links.
          if (e * 3 + 2 >= n.edgeLinks.length) continue;
          const type = n.edgeLinks[e * 3]!;
          if (type === 1) continue; // ledge up: NPCs climb, players often can't
          const otherId = n.edgeLinks[e * 3 + 1]!;
          const other = triBase.get(otherId);
          const ot = n.edgeLinks[e * 3 + 2]!;
          if (other === undefined || ot < 0 || ot >= triCount.get(otherId)!) continue;
          links[t * 3 + k] = other + ot;
        } else if (e < count) links[t * 3 + k] = tb + e;
      }
    }
  }
  // Drop links that point past their navmesh's triangles or at deleted triangles.
  for (let i = 0; i < links.length; i++) {
    const to = links[i]!;
    if (to >= nt || (to >= 0 && flags[to]! & TRI_DELETED)) links[i] = -1;
  }
  return finishWorld(world, verts, tris, links, flags, region);
}

function finishWorld(world: number, verts: Float32Array, tris: Int32Array, links: Int32Array, flags: Uint16Array, region: Int32Array): WorldMesh {
  const nt = flags.length;
  const centers = new Float32Array(nt * 3);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const v = tris[t * 3 + k]! * 3;
      centers[t * 3] = centers[t * 3]! + verts[v]! / 3;
      centers[t * 3 + 1] = centers[t * 3 + 1]! + verts[v + 1]! / 3;
      centers[t * 3 + 2] = centers[t * 3 + 2]! + verts[v + 2]! / 3;
      minX = Math.min(minX, verts[v]!);
      maxX = Math.max(maxX, verts[v]!);
      minY = Math.min(minY, verts[v + 1]!);
      maxY = Math.max(maxY, verts[v + 1]!);
    }
  }
  if (!nt) minX = minY = maxX = maxY = 0;
  const cell = NAVMESH.gridCell;
  const gridW = Math.max(1, Math.ceil((maxX - minX) / cell) + 1);
  const gridH = Math.max(1, Math.ceil((maxY - minY) / cell) + 1);
  const counts = new Int32Array(gridW * gridH + 1);
  const span = (t: number, fn: (c: number) => void): void => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < 3; k++) {
      const v = tris[t * 3 + k]! * 3;
      x0 = Math.min(x0, verts[v]!);
      x1 = Math.max(x1, verts[v]!);
      y0 = Math.min(y0, verts[v + 1]!);
      y1 = Math.max(y1, verts[v + 1]!);
    }
    const cx0 = Math.floor((x0 - minX) / cell), cx1 = Math.floor((x1 - minX) / cell);
    const cy0 = Math.floor((y0 - minY) / cell), cy1 = Math.floor((y1 - minY) / cell);
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) fn(cy * gridW + cx);
  };
  for (let t = 0; t < nt; t++) if (!(flags[t]! & TRI_DELETED)) span(t, (c) => counts[c + 1]!++);
  for (let i = 1; i < counts.length; i++) counts[i] = counts[i]! + counts[i - 1]!;
  const gridStart = counts;
  const fill = gridStart.slice(0, gridW * gridH);
  const gridItems = new Int32Array(gridStart[gridW * gridH]!);
  for (let t = 0; t < nt; t++) if (!(flags[t]! & TRI_DELETED)) span(t, (c) => (gridItems[fill[c]!++] = t));

  // Region graph: one node per cell navmesh, joined where any triangle links across.
  let nr = 0;
  for (let t = 0; t < nt; t++) nr = Math.max(nr, region[t]! + 1);
  const regionCenters = new Float32Array(nr * 3);
  const regionCount = new Int32Array(nr);
  const pairs = new Set<number>();
  for (let t = 0; t < nt; t++) {
    const r = region[t]!;
    regionCount[r]!++;
    for (let k = 0; k < 3; k++) regionCenters[r * 3 + k] = regionCenters[r * 3 + k]! + centers[t * 3 + k]!;
    for (let k = 0; k < 3; k++) {
      const n = links[t * 3 + k]!;
      if (n < 0) continue;
      const o = region[n]!;
      if (o !== r) pairs.add(r * nr + o);
    }
  }
  for (let r = 0; r < nr; r++) for (let k = 0; k < 3; k++) regionCenters[r * 3 + k] = regionCenters[r * 3 + k]! / Math.max(1, regionCount[r]!);
  const regionFirst = new Int32Array(nr + 1).fill(nt);
  for (let t = nt - 1; t >= 0; t--) regionFirst[region[t]!] = t;
  for (let r = nr - 1; r >= 0; r--) if (regionFirst[r]! > regionFirst[r + 1]!) regionFirst[r] = regionFirst[r + 1]!;
  const regionStart = new Int32Array(nr + 1);
  for (const p of pairs) regionStart[Math.floor(p / nr) + 1]!++;
  for (let r = 1; r <= nr; r++) regionStart[r] = regionStart[r]! + regionStart[r - 1]!;
  const rfill = regionStart.slice(0, nr);
  const regionItems = new Int32Array(pairs.size);
  for (const p of pairs) regionItems[rfill[Math.floor(p / nr)]!++] = p % nr;
  return { world, verts, tris, links, flags, centers, region, regionCenters, regionStart, regionItems, regionFirst, gridMinX: minX, gridMinY: minY, gridW, gridH, gridStart, gridItems };
}

function meshMb(m: WorldMesh): number {
  const bytes = [m.verts, m.tris, m.links, m.flags, m.centers, m.region, m.regionCenters, m.regionStart, m.regionItems, m.regionFirst, m.gridStart, m.gridItems].reduce((n, a) => n + a.byteLength, 0);
  return Math.round((bytes / 1048576) * 10) / 10;
}

// ---------------------------------------------------------------------------------------------
// Cache

const CACHE_FILE = (): string => path.join(DATA_DIR, "navmesh.bin");

function cacheKey(files: string[]): string {
  const parts = files.map((f) => {
    const s = fs.statSync(f);
    return `${path.basename(f)}:${s.size}:${Math.floor(s.mtimeMs)}`;
  });
  return JSON.stringify({ format: FORMAT, worlds: NAVMESH.worlds, files: parts });
}

function writeCache(key: string, worlds: WorldMesh[]): void {
  const keyBuf = Buffer.from(key, "utf8");
  const chunks: Buffer[] = [];
  const head = Buffer.alloc(12);
  head.write("CFNV", 0, "latin1");
  head.writeUInt32LE(keyBuf.length, 4);
  head.writeUInt32LE(worlds.length, 8);
  chunks.push(head, keyBuf);
  for (const m of worlds) {
    const h = Buffer.alloc(12);
    h.writeUInt32LE(m.world, 0);
    h.writeUInt32LE(m.verts.length / 3, 4);
    h.writeUInt32LE(m.flags.length, 8);
    chunks.push(h);
    for (const a of [m.verts, m.tris, m.links, m.flags, m.region]) {
      chunks.push(Buffer.from(a.buffer, a.byteOffset, a.byteLength));
      if (a.byteLength % 4) chunks.push(Buffer.alloc(4 - (a.byteLength % 4)));
    }
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${CACHE_FILE()}.tmp`;
  fs.writeFileSync(tmp, Buffer.concat(chunks));
  fs.renameSync(tmp, CACHE_FILE());
}

function readCache(key: string): WorldMesh[] | null {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(CACHE_FILE());
  } catch {
    return null;
  }
  try {
    if (buf.toString("latin1", 0, 4) !== "CFNV") return null;
    const kl = buf.readUInt32LE(4);
    const count = buf.readUInt32LE(8);
    if (buf.toString("utf8", 12, 12 + kl) !== key) return null;
    let o = 12 + kl;
    const bytes = (n: number, per: number): ArrayBuffer => {
      const len = n * per;
      const ab = buf.buffer.slice(buf.byteOffset + o, buf.byteOffset + o + len) as ArrayBuffer;
      if (ab.byteLength !== len) throw new Error("cache truncated");
      o += len + (len % 4 ? 4 - (len % 4) : 0);
      return ab;
    };
    const out: WorldMesh[] = [];
    for (let i = 0; i < count; i++) {
      const world = buf.readUInt32LE(o);
      const nv = buf.readUInt32LE(o + 4);
      const nt = buf.readUInt32LE(o + 8);
      o += 12;
      const verts = new Float32Array(bytes(nv * 3, 4));
      const tris = new Int32Array(bytes(nt * 3, 4));
      const links = new Int32Array(bytes(nt * 3, 4));
      const flags = new Uint16Array(bytes(nt, 2));
      const region = new Int32Array(bytes(nt, 4));
      out.push(finishWorld(world, verts, tris, links, flags, region));
    }
    return out;
  } catch {
    return null;
  }
}

const DOOR_FILE = (): string => path.join(DATA_DIR, "navdoors.json");

function writeDoorCache(key: string, doors: LoadDoor[]): void {
  const rows = doors.map((d) => [d.ref, d.space, d.interior ? 1 : 0, Math.round(d.x), Math.round(d.y), Math.round(d.z), d.destRef, Math.round(d.dx), Math.round(d.dy), Math.round(d.dz), d.destSpace, d.destInterior ? 1 : 0]);
  fs.writeFileSync(DOOR_FILE(), JSON.stringify({ key, rows }));
}

function readDoorCache(key: string): LoadDoor[] | null {
  try {
    const json = JSON.parse(fs.readFileSync(DOOR_FILE(), "utf8")) as { key: string; rows: number[][] };
    if (json.key !== key) return null;
    return json.rows.map((r) => ({ ref: r[0]!, space: r[1]!, interior: !!r[2], x: r[3]!, y: r[4]!, z: r[5]!, destRef: r[6]!, dx: r[7]!, dy: r[8]!, dz: r[9]!, destSpace: r[10]!, destInterior: !!r[11] }));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Loading

let loading: Promise<void> | null = null;

/** Starts loading in the background (once). Safe to call again. */
export function loadNavmesh(): Promise<void> {
  if (loading) return loading;
  loading = doLoad().catch((error: unknown) => {
    status.state = "failed";
    status.detail = `navmesh read failed: ${String(error instanceof Error ? error.message : error).slice(0, 200)}`;
    console.error(`[cfrp] navmesh: ${status.detail}. The route tracker keeps its straight-line trail.`);
  });
  return loading;
}

/** For /navmesh reload: forget everything and read again (from the cache when it still matches). */
export function reloadNavmesh(): Promise<void> {
  if (status.state === "loading") return loading ?? Promise.resolve();
  loading = null;
  meshes.clear();
  return loadNavmesh();
}

async function doLoad(): Promise<void> {
  if (!NAVMESH.enabled) {
    status.state = "off";
    status.detail = "switched off in NAVMESH.enabled";
    return;
  }
  const started = Date.now();
  status.state = "loading";
  status.detail = "reading";
  const dir = gameDataDir();
  if (!dir) throw new Error("Fallout4.esm not found (looked at server.json's mod.game_data_path and fmp-data/data)");
  const names = ["Fallout4.esm", ...NAVMESH.dlcMasters];
  const files = names.map((n) => findFile(dir, n)).filter((f): f is string => !!f);
  status.files = files.map((f) => path.basename(f));
  const key = cacheKey(files);

  let built = readCache(key);
  let doors = built ? readDoorCache(key) : null;
  if (!doors) built = null;
  status.fromCache = !!built;
  if (!built || !doors) {
    console.log(`[cfrp] navmesh: reading ${status.files.join(", ")} from ${dir} (first start after a game data change; runs in the background)`);
    const loadOrder = files.map((f) => path.basename(f));
    const worlds = new Set(NAVMESH.worlds);
    const raw = new Map<number, RawNav>();
    const stats: ReadStats = { records: 0, rejected: 0 };
    const doorMap = new Map<number, LoadDoor>();
    for (const f of files) await readEsm(new EsmFile(path.basename(f), loadOrder), f, worlds, raw, stats, doorMap);
    doors = [...doorMap.values()];
    for (const d of doors) {
      const other = doorMap.get(d.destRef);
      if (other) {
        d.destSpace = other.space;
        d.destInterior = other.interior;
      }
    }
    status.rejected = stats.rejected;
    if (stats.records > 0 && stats.rejected > stats.records / 2) {
      throw new Error(`${stats.rejected} of ${stats.records} navmeshes didn't match the Fallout 4 layout (version ${NVNM_VERSION}); not using them`);
    }
    built = [];
    for (const w of NAVMESH.worlds) {
      const navs = [...raw].filter(([, n]) => n.world === w).sort((a, b) => a[0] - b[0]);
      if (navs.length) built.push(buildWorld(w, navs));
      await yieldNow();
    }
    raw.clear();
    try {
      writeCache(key, built);
      writeDoorCache(key, doors);
    } catch (error) {
      console.warn(`[cfrp] navmesh: couldn't write the cache (${String(error)}); it will be read from the esm again next start`);
    }
  }
  meshes.clear();
  for (const m of built) meshes.set(m.world, m);
  setDoors(doors);
  status.doors = doors.length;
  status.doorsLinked = doors.filter((d) => d.destSpace).length;
  status.worlds = built.map((m) => ({ world: m.world, triangles: m.flags.length, vertices: m.verts.length / 3, mb: meshMb(m) }));
  status.ms = Date.now() - started;
  if (!built.length || built.every((m) => m.flags.length === 0)) {
    throw new Error(`no navmesh found for worldspaces ${NAVMESH.worlds.map((w) => "0x" + w.toString(16)).join(", ")}`);
  }
  status.state = "ready";
  status.detail = "ready";
  for (const w of NAVMESH.worlds) {
    if (!meshes.get(w)?.flags.length) {
      console.warn(`[cfrp] navmesh: WARNING no navmesh read for worldspace 0x${w.toString(16)}: routes there use the straight line. Check the form ID in NAVMESH.worlds.`);
    }
  }
  const between = (a: number, b: number): number => doors.filter((d) => d.space === a && d.destSpace === b).length;
  if (NAVMESH.worlds.length >= 2) {
    const [a, b] = NAVMESH.worlds as [number, number];
    console.log(`[cfrp] navmesh: ${status.doors} load doors (${status.doorsLinked} lead somewhere known); 0x${a.toString(16)} -> 0x${b.toString(16)}: ${between(a, b)}, back: ${between(b, a)}`);
  }
  const summary = status.worlds.map((w) => `0x${w.world.toString(16)}: ${w.triangles} triangles, ${w.mb} MB`).join("; ");
  console.log(
    `[cfrp] navmesh: OK ${summary} (${status.fromCache ? "from cache" : "read from the esm"} in ${(status.ms / 1000).toFixed(1)}s` +
      `${status.rejected ? `, ${status.rejected} records skipped` : ""}). The route tracker now follows real paths.`,
  );
}

// ---------------------------------------------------------------------------------------------
// Point lookup

/** Height of triangle t's plane at (x, y), or the centre's height for a degenerate one. */
export function heightOn(m: WorldMesh, t: number, x: number, y: number): number {
  const a = m.tris[t * 3]! * 3, b = m.tris[t * 3 + 1]! * 3, c = m.tris[t * 3 + 2]! * 3;
  const ax = m.verts[a]!, ay = m.verts[a + 1]!, az = m.verts[a + 2]!;
  const bx = m.verts[b]! - ax, by = m.verts[b + 1]! - ay, bz = m.verts[b + 2]! - az;
  const cx = m.verts[c]! - ax, cy = m.verts[c + 1]! - ay, cz = m.verts[c + 2]! - az;
  const nx = by * cz - bz * cy, ny = bz * cx - bx * cz, nz = bx * cy - by * cx;
  if (Math.abs(nz) < 1e-6) return m.centers[t * 3 + 2]!;
  return az - (nx * (x - ax) + ny * (y - ay)) / nz;
}

function inside(m: WorldMesh, t: number, x: number, y: number): boolean {
  let pos = false, neg = false;
  for (let k = 0; k < 3; k++) {
    const p = m.tris[t * 3 + k]! * 3, q = m.tris[t * 3 + ((k + 1) % 3)]! * 3;
    const d = (m.verts[q]! - m.verts[p]!) * (y - m.verts[p + 1]!) - (m.verts[q + 1]! - m.verts[p + 1]!) * (x - m.verts[p]!);
    if (d > 0) pos = true;
    else if (d < 0) neg = true;
    if (pos && neg) return false;
  }
  return true;
}

/**
 * The triangle a point stands on: one under it at about its height, else the nearest triangle centre
 * within `snap` units (a player standing on a rock or a crate). -1: off the navmesh.
 */
export function locate(m: WorldMesh, x: number, y: number, z: number, snap = 700): number {
  const cell = NAVMESH.gridCell;
  const cx = Math.floor((x - m.gridMinX) / cell);
  const cy = Math.floor((y - m.gridMinY) / cell);
  let best = -1;
  let bestScore = Infinity;
  if (cx >= 0 && cy >= 0 && cx < m.gridW && cy < m.gridH) {
    const c = cy * m.gridW + cx;
    for (let i = m.gridStart[c]!; i < m.gridStart[c + 1]!; i++) {
      const t = m.gridItems[i]!;
      if (!inside(m, t, x, y)) continue;
      const dz = z - heightOn(m, t, x, y);
      // Prefer the floor just below the feet over a roof above or a cellar far below.
      const score = dz >= -60 ? dz : 200 - dz * 4;
      if (score < bestScore) {
        bestScore = score;
        best = t;
      }
    }
  }
  if (best >= 0 && bestScore < 400) return best;
  // Nearest centre in the 3x3 buckets around.
  best = -1;
  bestScore = snap * snap;
  for (let gy = cy - 1; gy <= cy + 1; gy++) {
    for (let gx = cx - 1; gx <= cx + 1; gx++) {
      if (gx < 0 || gy < 0 || gx >= m.gridW || gy >= m.gridH) continue;
      const c = gy * m.gridW + gx;
      for (let i = m.gridStart[c]!; i < m.gridStart[c + 1]!; i++) {
        const t = m.gridItems[i]!;
        const dx = m.centers[t * 3]! - x, dy = m.centers[t * 3 + 1]! - y, dz = (m.centers[t * 3 + 2]! - z) * 2;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bestScore) {
          bestScore = d;
          best = t;
        }
      }
    }
  }
  return best;
}

// Exposed for the offline test tool.
export const __test = { buildWorld, finishWorld, parseNvnm, EsmFile, readEsm, writeCache, readCache };
