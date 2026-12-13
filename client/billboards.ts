/**
 * Billboards (server/billboards.ts): pictures hung on placements. Fallout 4 gives scripts no way to
 * change a model's texture, so the page draws the picture over the game. Every frame the four world
 * corners of the picture are projected with Camera.worldToScreen and sent to the page, which warps
 * the image onto them with a CSS matrix3d, so it sits on the face in perspective. It fades with
 * distance, hides when its back faces you, and hides when a wall stands between you and its centre
 * (checked a few times a second with World.raycast, so a half-hidden board shows whole).
 */
import type { BillboardDTO } from "../shared/types.js";
import { RESOURCE_NAME, onCharScreen, onServer, toPage, toServer } from "./ui.js";
import { hudShowing } from "./hud.js";

/** Samples for the page, which draws in between them itself (ui/app.js predicts the camera). */
const FRAME_MS = 16;
const SIGHT_MS = 300;
/** Fully drawn within NEAR units; faded out by FAR. */
const NEAR = 2500;
const FAR = 4500;

let boards: BillboardDTO[] = [];
/** Picture hash -> when it was last asked for; asked again if it never arrived. */
const requested = new Map<string, number>();
const received = new Set<string>();
const REASK_MS = 15_000;
const hidden = new Set<string>();
let frameTimer: ReturnType<typeof setInterval> | null = null;
let sightTimer: ReturnType<typeof setInterval> | null = null;
let blank = true;
/** Network ids of players and NPCs near us (server/billboards.ts), cut out of pictures they stand in front of. */
let actorIds: number[] = [];
/** A body as a box: half-width and height in world units (a little generous; power armour fits). */
const BODY_HALF = 42;
const BODY_HEIGHT = 140;

onServer("cfrp:billboard:actors", (p) => {
  actorIds = Array.isArray(p?.ids) ? p.ids.filter((n) => typeof n === "number").slice(0, 48) : [];
});

function feetOf(id: number | "me"): { x: number; y: number; z: number } | null {
  try {
    if (id === "me") return LocalPlayer.getPosition();
    const ref = References.getEntityBody(id);
    if (ref === null) return null;
    return References.getInfo(ref)?.position ?? null;
  } catch {
    return null;
  }
}

export interface Geo {
  c: { x: number; y: number; z: number };
  corners: { x: number; y: number; z: number }[];
  fx: number;
  fy: number;
}

/** The picture's centre and corners (top-left, top-right, bottom-right, bottom-left as seen from the front). */
export function geometry(b: Pick<BillboardDTO, "x" | "y" | "z" | "heading" | "w" | "h" | "up" | "fwd">): Geo {
  const fx = Math.sin(b.heading);
  const fy = Math.cos(b.heading);
  // The board's own right; a viewer in front of it sees it on their left.
  const rx = Math.cos(b.heading);
  const ry = -Math.sin(b.heading);
  const c = { x: b.x + fx * b.fwd, y: b.y + fy * b.fwd, z: b.z + b.up };
  const hw = b.w / 2;
  const hh = b.h / 2;
  const at = (side: number, vert: number) => ({ x: c.x + rx * hw * side, y: c.y + ry * hw * side, z: c.z + hh * vert });
  return { c, corners: [at(1, 1), at(-1, 1), at(-1, -1), at(1, -1)], fx, fy };
}

function inSpace(b: BillboardDTO): boolean {
  try {
    const s = LocalPlayer.getSpace();
    if (!s) return false;
    return b.interiorCell ? s.interiorCell === b.interiorCell : !s.interiorCell && s.worldSpace === b.worldSpace;
  } catch {
    return false;
  }
}

function sight(): void {
  const cam = Camera.getPosition();
  if (!cam) return;
  for (const b of boards) {
    if (!inSpace(b)) continue;
    const g = geometry(b);
    const d = Math.hypot(g.c.x - cam.x, g.c.y - cam.y, g.c.z - cam.z);
    if (d > FAR) continue;
    const asked = requested.get(b.hash);
    if (!received.has(b.hash) && (asked === undefined || Date.now() - asked > REASK_MS)) {
      requested.set(b.hash, Date.now());
      toServer("cfrp:billboard:need", { hash: b.hash });
    }
    try {
      // Only something well short of the picture hides it: the board's own prop (the picture sits
      // on or just in front of it) must never count as the wall.
      const side = (cam.x - g.c.x) * g.fx + (cam.y - g.c.y) * g.fy < 0 ? -12 : 12;
      const hit = World.raycast(new Vector3(cam.x, cam.y, cam.z), new Vector3(g.c.x + g.fx * side, g.c.y + g.fy * side, g.c.z));
      const slack = Math.min(0.5, 250 / Math.max(1, d));
      if (hit && hit.hit && hit.fraction < 1 - slack) hidden.add(b.id);
      else hidden.delete(b.id);
    } catch {
      hidden.delete(b.id);
    }
  }
}

function frame(): void {
  if (boards.length === 0 || !hudShowing()) {
    if (!blank) toPage("cfrp:billboard:frame", null);
    blank = true;
    return;
  }
  const cam = Camera.getPosition();
  const screen = Camera.getScreenSize();
  if (!cam || !screen.width) return;
  const out: { id: string; hash: string; pts: number[]; w: number[]; c: number[]; n: number[]; a: number }[] = [];
  for (const b of boards) {
    if (hidden.has(b.id) || !inSpace(b)) continue;
    const g = geometry(b);
    // Two-sided, like a real sign: from behind, left and right swap so the picture still reads the
    // right way round (it used to show from the front only, which hid it from whoever placed it).
    const behind = (cam.x - g.c.x) * g.fx + (cam.y - g.c.y) * g.fy < 0;
    const corners = behind ? [g.corners[1]!, g.corners[0]!, g.corners[3]!, g.corners[2]!] : g.corners;
    const d = Math.hypot(g.c.x - cam.x, g.c.y - cam.y, g.c.z - cam.z);
    if (d > FAR) continue;
    const pts: number[] = [];
    let any = false;
    let ok = true;
    for (const k of corners) {
      const p = Camera.worldToScreen(k.x, k.y, k.z);
      if (!p) {
        ok = false; // a corner behind the camera: the warp would flip
        break;
      }
      if (p.onScreen) any = true;
      pts.push(p.x, p.y);
    }
    if (!ok || !any) continue;
    let a = d <= NEAR ? 1 : Math.max(0, 1 - (d - NEAR) / (FAR - NEAR));
    // Fade when the camera is nearly in the picture or looks along it edge-on: the flat overlay
    // reads worst there.
    const along = Math.abs((cam.x - g.c.x) * g.fx + (cam.y - g.c.y) * g.fy) / Math.max(1, d);
    a *= Math.min(1, Math.max(0, (along - 0.12) / 0.18));
    a *= Math.min(1, Math.max(0, (d - 60) / 140));
    if (a <= 0.01) continue;
    const world: number[] = [];
    for (const k of corners) world.push(k.x, k.y, k.z);
    out.push({ id: b.id, hash: b.hash, pts, w: world, c: [g.c.x, g.c.y, g.c.z], n: [g.fx, g.fy], a: Math.round(a * 100) / 100 });
  }
  // Bodies between the camera and a picture: the page cuts them out of it.
  const bodies: number[][] = [];
  if (out.length > 0) {
    let first = false;
    try {
      first = Camera.isFirstPerson();
    } catch {
      first = false;
    }
    const who: (number | "me")[] = first ? [...actorIds] : ["me", ...actorIds];
    for (const id of who) {
      const f = feetOf(id);
      if (!f) continue;
      const front = out.some((b) => {
        const camSide = (cam.x - b.c[0]!) * b.n[0]! + (cam.y - b.c[1]!) * b.n[1]!;
        const bodySide = (f.x - b.c[0]!) * b.n[0]! + (f.y - b.c[1]!) * b.n[1]!;
        return camSide * bodySide > 0 && Math.abs(bodySide) < Math.abs(camSide) + BODY_HALF;
      });
      if (front) bodies.push([f.x - BODY_HALF, f.y - BODY_HALF, f.z, f.x + BODY_HALF, f.y + BODY_HALF, f.z + BODY_HEIGHT].map((v) => Math.round(v)));
    }
  }
  let rot: { pitch: number; yaw: number } | null = null;
  let fov: { horizontal: number; vertical: number } | null = null;
  try {
    rot = Camera.getRotation();
    fov = Camera.getFov();
  } catch {
    rot = null;
  }
  toPage("cfrp:billboard:frame", {
    sw: screen.width,
    sh: screen.height,
    cam: rot && fov ? [cam.x, cam.y, cam.z, rot.pitch, rot.yaw, fov.horizontal, fov.vertical] : null,
    boards: out,
    bodies,
  });
  blank = false;
}

function startLoops(): void {
  if (frameTimer === null) frameTimer = setInterval(frame, FRAME_MS);
  if (sightTimer === null) sightTimer = setInterval(sight, SIGHT_MS);
}

function stopLoops(): void {
  if (frameTimer !== null) clearInterval(frameTimer);
  if (sightTimer !== null) clearInterval(sightTimer);
  frameTimer = null;
  sightTimer = null;
  toPage("cfrp:billboard:frame", null);
  blank = true;
}

onServer("cfrp:billboard:image", (m) => {
  if (m && typeof m.hash === "string" && m.i === m.n - 1) received.add(m.hash);
});

/** Staff /billboard debug: what this game sees, sent back to the server's log and the staff toast. */
onServer("cfrp:billboard:debug", () => {
  const lines: string[] = [];
  const cam = Camera.getPosition();
  let space = "?";
  try {
    const s = LocalPlayer.getSpace();
    space = s ? (s.interiorCell ? `cell ${s.interiorCell}` : `world ${s.worldSpace}`) : "none";
  } catch (error) {
    space = `error ${String(error)}`;
  }
  lines.push(`${boards.length} picture(s) known, loops ${frameTimer !== null ? "on" : "OFF"}, HUD ${hudShowing() ? "showing" : "HIDDEN (pictures draw with the HUD)"}, you are in ${space}.`);
  for (const b of boards.slice(0, 6)) {
    const g = geometry(b);
    const d = cam ? Math.round(Math.hypot(g.c.x - cam.x, g.c.y - cam.y, g.c.z - cam.z)) : -1;
    const front = cam ? (cam.x - g.c.x) * g.fx + (cam.y - g.c.y) * g.fy > 0 : false;
    const p = Camera.worldToScreen(g.c.x, g.c.y, g.c.z);
    lines.push(
      `${b.id}: ${inSpace(b) ? "same area" : "OTHER area"}, ${d} away${d > FAR ? " (too far)" : ""}, ${front ? "front" : "back side"}, ${hidden.has(b.id) ? "BLOCKED by a wall" : "clear"}, image ${received.has(b.hash) ? "received" : requested.has(b.hash) ? "asked, NOT received" : "not asked yet"}, centre ${p ? `${Math.round(p.x)},${Math.round(p.y)}${p.onScreen ? "" : " off screen"}` : "behind camera"}.`,
    );
  }
  toServer("cfrp:billboard:report", { lines });
});

onServer("cfrp:billboards", (list) => {
  boards = Array.isArray(list) ? list.filter((b) => b && typeof b.x === "number" && typeof b.hash === "string") : [];
  hidden.clear();
  if (boards.length) {
    sight();
    startLoops();
  } else stopLoops();
});

onCharScreen((active) => {
  if (active) {
    boards = [];
    stopLoops();
  }
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName === RESOURCE_NAME) stopLoops();
});
