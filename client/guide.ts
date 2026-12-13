/**
 * The waypoint guide (server/tracking.ts picks the place): a quest marker on the compass and map, and
 * a trail drawn over the game by the page.
 *
 * The trail: when the server sends a route from the game's navmesh (GuideDTO.path, server/pathing.ts)
 * the chevrons follow it; otherwise they run straight at the target. Each one is dropped onto the ground with World.raycast and checked for line of sight from the camera (hidden
 * ones fade). Every frame they are projected with Camera.worldToScreen and sent to the page
 * ("cfrp:guide:frame"), which draws them and an arrow at the screen edge when the place is behind
 * or beside you. The beacon over the place (a column of light with its name and distance) is drawn
 * by the game itself, from the server (server/worldtext.ts).
 */
import type { GuideDTO } from "../shared/types.js";
import { RESOURCE_NAME, onCharScreen, onServer, toPage } from "./ui.js";
import { hudShowing } from "./hud.js";

// Mirrors TRACKING in shared/config.ts (the client bundle does not carry the config).
const CRUMB_START = 160;
const CRUMB_SPACING = 200;
const CRUMB_COUNT = 14;
const REFRESH_MS = 300;
const FRAME_MS = 33;
/** A beacon this tall (units) stands over the place. */
const BEACON_HEIGHT = 700;

interface Crumb {
  x: number;
  y: number;
  z: number;
  /** A point a little further on, for the chevron's direction on screen. */
  ax: number;
  ay: number;
  az: number;
  seen: boolean;
}

let target: GuideDTO | null = null;
let markerId = 0;
let crumbs: Crumb[] = [];
let frameTimer: ReturnType<typeof setInterval> | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let blank = true;

function here(): { worldSpace: number; interiorCell: number } | null {
  try {
    return LocalPlayer.getSpace();
  } catch {
    return null;
  }
}

function inTargetSpace(): boolean {
  const s = here();
  if (!s || !target) return false;
  return target.interiorCell ? s.interiorCell === target.interiorCell : !s.interiorCell && s.worldSpace === target.worldSpace;
}

function syncMarker(): void {
  if (markerId) {
    try {
      Markers.remove(markerId);
    } catch {
      /* gone with the cell */
    }
    markerId = 0;
  }
  if (!target || !inTargetSpace()) return;
  try {
    markerId = Markers.create({ x: target.x, y: target.y, z: target.z, label: target.label, kind: "quest" });
  } catch {
    markerId = 0;
  }
}

function ground(x: number, y: number, zGuess: number): number {
  try {
    const hit = World.raycast(new Vector3(x, y, zGuess + 450), new Vector3(x, y, zGuess - 1500));
    if (hit && hit.hit) return hit.position.z + 6;
  } catch {
    /* no ray before the cell is up */
  }
  return zGuess;
}

/**
 * Ground under a point on a navmesh route, whose height is already about right: the ray starts just
 * above it, so in Diamond City it finds the street rather than the roof of a stall or a walkway.
 */
function groundNear(x: number, y: number, z: number): number {
  try {
    const hit = World.raycast(new Vector3(x, y, z + 90), new Vector3(x, y, z - 250));
    if (hit && hit.hit) return hit.position.z + 6;
  } catch {
    /* no ray before the cell is up */
  }
  return z + 6;
}

function visible(cam: { x: number; y: number; z: number }, x: number, y: number, z: number): boolean {
  try {
    const hit = World.raycast(new Vector3(cam.x, cam.y, cam.z), new Vector3(x, y, z + 25));
    return !hit || !hit.hit || hit.fraction > 0.96;
  } catch {
    return true;
  }
}

/** Nearest segment of the route to the player, searched from the last one (routes only move forward). */
let routeSeg = 0;
let routeOf: number[] | null = null;

/** Lays the trail along the navmesh route the server sent. False: no usable route. */
function refreshAlongPath(p: { x: number; y: number; z: number }, cam: { x: number; y: number; z: number }): boolean {
  const path = target?.path;
  if (!path || path.length < 6) return false;
  const n = path.length / 3;
  if (routeOf !== path) {
    routeOf = path;
    routeSeg = 0;
  }
  // Nearest point on the route, looking a little back and ahead of last time.
  let best = Infinity;
  let seg = routeSeg;
  let along = 0;
  for (let i = Math.max(0, routeSeg - 2); i < Math.min(n - 1, routeSeg + 40); i++) {
    const ax = path[i * 3]!, ay = path[i * 3 + 1]!;
    const dx = path[i * 3 + 3]! - ax, dy = path[i * 3 + 4]! - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / l2)) : 0;
    const d = Math.hypot(ax + dx * t - p.x, ay + dy * t - p.y);
    if (d < best) {
      best = d;
      seg = i;
      along = t * Math.sqrt(l2);
    }
  }
  routeSeg = seg;
  // Walk the route from there, dropping a chevron every CRUMB_SPACING units.
  let i = seg;
  let offset = along;
  let walked = 0;
  let next = CRUMB_START;
  while (crumbs.length < CRUMB_COUNT && i < n - 1) {
    const ax = path[i * 3]!, ay = path[i * 3 + 1]!, az = path[i * 3 + 2]!;
    const dx = path[i * 3 + 3]! - ax, dy = path[i * 3 + 4]! - ay, dz = path[i * 3 + 5]! - az;
    const len = Math.hypot(dx, dy);
    if (len < 1 || walked + (len - offset) < next) {
      walked += Math.max(0, len - offset);
      offset = 0;
      i++;
      continue;
    }
    const s = offset + (next - walked);
    const f = s / len;
    const ux = dx / len, uy = dy / len;
    const x = ax + dx * f, y = ay + dy * f;
    const z = groundNear(x, y, az + dz * f);
    crumbs.push({ x, y, z, ax: x + ux * 50, ay: y + uy * 50, az: z, seen: visible(cam, x, y, z) });
    next += CRUMB_SPACING;
  }
  return true;
}

/** Lays the trail from where the player stands now. */
function refresh(): void {
  crumbs = [];
  if (!target || !inTargetSpace()) return;
  const p = LocalPlayer.getPosition();
  const cam = Camera.getPosition();
  if (!p || !cam) return;
  if (refreshAlongPath(p, cam)) return;
  const dx = target.x - p.x;
  const dy = target.y - p.y;
  const flat = Math.hypot(dx, dy);
  if (flat < 1) return;
  const ux = dx / flat;
  const uy = dy / flat;
  let lastZ = p.z;
  for (let i = 0; i < CRUMB_COUNT; i++) {
    const s = CRUMB_START + i * CRUMB_SPACING;
    if (s > flat - 60) break;
    const x = p.x + ux * s;
    const y = p.y + uy * s;
    const z = ground(x, y, lastZ);
    lastZ = z;
    crumbs.push({ x, y, z, ax: x + ux * 50, ay: y + uy * 50, az: z, seen: visible(cam, x, y, z) });
  }
}

function frame(): void {
  if (!target || !hudShowing()) {
    if (!blank) toPage("cfrp:guide:frame", null);
    blank = true;
    return;
  }
  const screen = Camera.getScreenSize();
  const cam = Camera.getPosition();
  const p = LocalPlayer.getPosition();
  if (!cam || !p || !screen.width) return;
  const same = inTargetSpace();
  const out: number[][] = [];
  for (const c of crumbs) {
    const a = Camera.worldToScreen(c.x, c.y, c.z);
    const b = Camera.worldToScreen(c.ax, c.ay, c.az);
    if (!a || !b || !a.onScreen) continue;
    const d = Math.hypot(c.x - cam.x, c.y - cam.y, c.z - cam.z);
    const scale = Math.max(0.2, Math.min(1.8, 700 / Math.max(1, d)));
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    out.push([Math.round(a.x), Math.round(a.y), Math.round(angle * 100) / 100, Math.round(scale * 100) / 100, c.seen ? 1 : 0.35]);
  }
  let beacon: { x: number; y: number; top: number } | null = null;
  let edge: number | null = null;
  if (same) {
    const base = Camera.worldToScreen(target.x, target.y, target.z);
    const top = Camera.worldToScreen(target.x, target.y, target.z + BEACON_HEIGHT);
    if (base && top && (base.onScreen || top.onScreen)) beacon = { x: Math.round(base.x), y: Math.round(base.y), top: Math.round(top.y) };
    if (!beacon) {
      const rot = Camera.getRotation();
      if (rot) {
        const bearing = Math.atan2(target.x - p.x, target.y - p.y);
        edge = Math.round((bearing - rot.yaw) * 100) / 100;
      }
    }
  }
  const dist = same ? Math.round(Math.hypot(target.x - p.x, target.y - p.y, target.z - p.z)) : null;
  toPage("cfrp:guide:frame", { sw: screen.width, sh: screen.height, crumbs: out, beacon, edge, dist, label: target.label, final: target.final });
  blank = false;
}

function startLoops(): void {
  if (frameTimer === null) frameTimer = setInterval(frame, FRAME_MS);
  if (refreshTimer === null) refreshTimer = setInterval(refresh, REFRESH_MS);
}

function stopLoops(): void {
  if (frameTimer !== null) clearInterval(frameTimer);
  if (refreshTimer !== null) clearInterval(refreshTimer);
  frameTimer = null;
  refreshTimer = null;
  crumbs = [];
  toPage("cfrp:guide:frame", null);
  blank = true;
}

function setTarget(next: GuideDTO | null): void {
  target = next;
  syncMarker();
  if (target) {
    refresh();
    startLoops();
  } else stopLoops();
}

onServer("cfrp:guide", (payload) => setTarget(payload && typeof payload.x === "number" ? payload : null));

Events.on("spaceChange", () => {
  syncMarker();
  crumbs = [];
});

onCharScreen((active) => {
  if (active) setTarget(null);
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName !== RESOURCE_NAME) return;
  if (markerId) {
    try {
      Markers.remove(markerId);
    } catch {
      /* gone */
    }
  }
  markerId = 0;
  stopLoops();
});
