/**
 * Staff placement preview (/placeghost, /editplace, the admin panel's PREVIEW and EDIT buttons).
 *
 * A ghost follows the crosshair: the prop itself as a local object only you can see (when the game
 * allows it: statics by form ID), always an outline box with an arrow for its facing, and the
 * picture warped in place if it has one. Keys adjust it; Enter confirms (the server places or
 * saves it), Backspace cancels. /ghost does the same from chat if a key doesn't work.
 *
 *   Mouse wheel or Left/Right   turn 5 degrees (hold Shift: 1)
 *   PageUp / PageDown           raise / lower 5 units (Shift: 1)
 *   Up / Down                   push further / pull closer (pinned: nudge 10)
 *   M                           pin it where it is, so you can walk round it / follow the crosshair again
 *   Home / End                  picture bigger / smaller (10%)
 *   Insert / Delete             picture up / down 10 units
 *   Enter                       confirm          Backspace   cancel
 */
import type { PlacerStartDTO } from "../shared/types.js";
import { RESOURCE_NAME, closeTerminal, isTerminalOpen, onCharScreen, onServer, toPage, toServer } from "./ui.js";
import { geometry } from "./billboards.js";

const FRAME_MS = 33;
const DEG = Math.PI / 180;
/** Outline box per kind: width, depth, height (units). */
const BOX: Record<PlacerStartDTO["kind"], [number, number, number]> = { prop: [120, 120, 100], item: [40, 40, 30], npc: [60, 60, 128], sign: [0, 0, 0] };

interface Pose {
  x: number;
  y: number;
  z: number;
}

let spec: PlacerStartDTO | null = null;
let yaw = 0;
let raise = 0;
let reach = 600;
let pinned: Pose | null = null;
let image: { hash: string; w: number; h: number; up: number; fwd: number } | null = null;
let ghostId = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let last: Pose | null = null;
const bound: { key: string; handler: () => void }[] = [];

function shift(): boolean {
  try {
    return Key.isDown("shift") || Key.isDown("lshift");
  } catch {
    return false;
  }
}

function ground(x: number, y: number, z: number): number {
  try {
    const hit = World.raycast(new Vector3(x, y, z + 60), new Vector3(x, y, z - 2000));
    if (hit && hit.hit) return hit.position.z;
  } catch {
    /* no ray */
  }
  return z;
}

/** Where the ghost stands this frame: pinned, or where the crosshair meets the world within reach. */
function pose(): Pose | null {
  if (pinned) return { x: pinned.x, y: pinned.y, z: pinned.z + raise };
  const cam = Camera.getPosition();
  const rot = Camera.getRotation();
  if (!cam || !rot) return null;
  let p: Pose;
  try {
    const hit = Camera.raycast(reach);
    if (hit && hit.hit) p = { x: hit.position.x, y: hit.position.y, z: hit.position.z };
    else {
      const c = Math.cos(rot.pitch);
      const x = cam.x + Math.sin(rot.yaw) * c * reach;
      const y = cam.y + Math.cos(rot.yaw) * c * reach;
      p = { x, y, z: ground(x, y, cam.z - Math.sin(rot.pitch) * reach) };
    }
  } catch {
    return null;
  }
  return { x: p.x, y: p.y, z: p.z + raise };
}

function project(x: number, y: number, z: number): [number, number] | null {
  const s = Camera.worldToScreen(x, y, z);
  return s ? [Math.round(s.x), Math.round(s.y)] : null;
}

function frame(): void {
  if (!spec) return;
  const p = pose();
  const screen = Camera.getScreenSize();
  if (!p || !screen.width) return;
  last = p;
  if (ghostId) {
    try {
      LocalObjects.setPosition(ghostId, p.x, p.y, p.z);
      LocalObjects.setRotation(ghostId, 0, 0, yaw);
    } catch {
      ghostId = 0;
    }
  }
  // Outline: the box's 8 corners, turned to the ghost's heading.
  const [bw, bd, bh] = BOX[spec.kind];
  const fx = Math.sin(yaw);
  const fy = Math.cos(yaw);
  const rx = Math.cos(yaw);
  const ry = -Math.sin(yaw);
  const corners: ([number, number] | null)[] = [];
  if (bw > 0) {
    for (const zz of [0, bh]) {
      for (const [sr, sf] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
        corners.push(project(p.x + rx * (bw / 2) * sr + fx * (bd / 2) * sf, p.y + ry * (bw / 2) * sr + fy * (bd / 2) * sf, p.z + zz));
      }
    }
  }
  const arrow = [project(p.x, p.y, p.z + 2), project(p.x + fx * 90, p.y + fy * 90, p.z + 2)];
  const base = project(p.x, p.y, p.z);
  let picture: { hash: string; pts: number[] } | null = null;
  if (image) {
    const g = geometry({ x: p.x, y: p.y, z: p.z, heading: yaw, w: image.w, h: image.h, up: image.up, fwd: image.fwd });
    const pts: number[] = [];
    for (const k of g.corners) {
      const s = project(k.x, k.y, k.z);
      if (!s) break;
      pts.push(s[0], s[1]);
    }
    if (pts.length === 8) picture = { hash: image.hash, pts };
  }
  // A bare sign with no picture yet: the frame where one will hang (the server's default size).
  let rect: ([number, number] | null)[] | null = null;
  if (!image && spec.kind === "sign") {
    const g = geometry({ x: p.x, y: p.y, z: p.z, heading: yaw, w: 400, h: 225, up: 200, fwd: 0 });
    rect = g.corners.map((k) => project(k.x, k.y, k.z));
  }
  let from: [number, number] | null = null;
  if (spec.from) from = project(spec.from.x, spec.from.y, spec.from.z);
  toPage("cfrp:placer:frame", {
    sw: screen.width,
    sh: screen.height,
    corners,
    arrow,
    base,
    from,
    picture,
    rect,
    info: {
      mode: spec.mode,
      id: spec.id,
      what: `${spec.kind === "sign" ? "Picture sign" : `${spec.kind} ${spec.formText}`}${spec.label ? ` "${spec.label}"` : ""}${spec.role ? ` [${spec.role}]` : ""}`,
      yaw: Math.round((((yaw / DEG) % 360) + 360) % 360),
      raise,
      reach,
      pinned: pinned !== null,
      ghost: ghostId !== 0,
      image: image ? { w: image.w, h: image.h, up: image.up, fwd: image.fwd } : null,
    },
  });
}

function turn(deg: number): void {
  yaw += deg * DEG;
}

function adjust(op: string, a: number, b: number): void {
  switch (op) {
    case "rot":
      return turn(a);
    case "up":
      raise += a;
      return;
    case "dist":
      reach = Math.max(100, Math.min(2500, reach + a));
      return;
    case "pin":
      return togglePin();
    case "size":
      if (image && a > 0 && b > 0) {
        image.w = Math.max(10, Math.min(3000, Math.round(a)));
        image.h = Math.max(10, Math.min(3000, Math.round(b)));
      }
      return;
    case "scale":
      if (image) {
        image.w = Math.max(10, Math.min(3000, Math.round(image.w * a)));
        image.h = Math.max(10, Math.min(3000, Math.round(image.h * a)));
      }
      return;
    case "picup":
      if (image) image.up = Math.max(-2000, Math.min(4000, image.up + a));
      return;
    case "picfwd":
      if (image) image.fwd = Math.max(-500, Math.min(500, image.fwd + a));
      return;
    case "ok":
      return confirm();
    case "cancel":
      return cancel();
  }
}

function togglePin(): void {
  if (pinned) {
    pinned = null;
    raise = 0;
  } else if (last) {
    pinned = { x: last.x, y: last.y, z: last.z - raise };
  }
}

function nudge(dir: number): void {
  if (!pinned) {
    reach = Math.max(100, Math.min(2500, reach + dir * 50));
    return;
  }
  const rot = Camera.getRotation();
  if (!rot) return;
  pinned.x += Math.sin(rot.yaw) * 10 * dir;
  pinned.y += Math.cos(rot.yaw) * 10 * dir;
}

function confirm(): void {
  if (!spec || !last) return;
  toServer("cfrp:placer:commit", { x: last.x, y: last.y, z: last.z, yaw, image: image ? { w: image.w, h: image.h, up: image.up, fwd: image.fwd } : null });
  end();
}

function cancel(): void {
  if (!spec) return;
  toServer("cfrp:placer:cancel", null);
  end();
}

function bindKeys(): void {
  const keys: [string, () => void][] = [
    ["wheelup", () => turn(shift() ? 1 : 5)],
    ["wheeldown", () => turn(shift() ? -1 : -5)],
    ["right", () => turn(shift() ? 1 : 5)],
    ["left", () => turn(shift() ? -1 : -5)],
    ["pageup", () => (raise += shift() ? 1 : 5)],
    ["pagedown", () => (raise -= shift() ? 1 : 5)],
    ["up", () => nudge(1)],
    ["down", () => nudge(-1)],
    ["m", togglePin],
    ["home", () => adjust("scale", 1.1, 0)],
    ["end", () => adjust("scale", 1 / 1.1, 0)],
    ["insert", () => adjust("picup", 10, 0)],
    ["delete", () => adjust("picup", -10, 0)],
    ["enter", confirm],
    ["backspace", cancel],
  ];
  const failed: string[] = [];
  for (const [key, handler] of keys) {
    try {
      Key.bind(key, "down", handler);
      bound.push({ key, handler });
    } catch {
      failed.push(key);
    }
  }
  if (failed.length) console.warn(`[cfrp] placer: could not bind ${failed.join(", ")} (use /ghost instead)`);
}

function unbindKeys(): void {
  for (const { key, handler } of bound.splice(0)) {
    try {
      Key.unbind(key, "down", handler);
    } catch {
      /* already gone */
    }
  }
}

function end(): void {
  spec = null;
  if (timer !== null) clearInterval(timer);
  timer = null;
  if (ghostId) {
    try {
      LocalObjects.remove(ghostId);
    } catch {
      /* gone */
    }
  }
  ghostId = 0;
  unbindKeys();
  toPage("cfrp:placer:frame", null);
}

onServer("cfrp:placer:start", (s) => {
  if (!s || typeof s.kind !== "string") return;
  if (spec) end();
  if (isTerminalOpen()) closeTerminal();
  spec = s;
  yaw = typeof s.yaw === "number" ? s.yaw : 0;
  raise = 0;
  reach = 600;
  image = s.image ? { ...s.image } : null;
  // Editing starts pinned where it stands now; a new one follows the crosshair.
  pinned = s.from ? { ...s.from } : null;
  if (image) toServer("cfrp:billboard:need", { hash: image.hash });
  ghostId = 0;
  if (s.kind === "prop" && typeof s.form === "number") {
    try {
      const at = pinned ?? pose() ?? { x: 0, y: 0, z: 0 };
      ghostId = LocalObjects.create(s.form, { x: at.x, y: at.y, z: at.z, yaw });
    } catch {
      ghostId = 0;
    }
  }
  bindKeys();
  if (timer === null) timer = setInterval(frame, FRAME_MS);
  frame();
});

onServer("cfrp:placer:adjust", (a) => {
  if (spec && a && typeof a.op === "string") adjust(a.op, Number(a.a) || 0, Number(a.b) || 0);
});

onCharScreen((active) => {
  if (active && spec) cancel();
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName === RESOURCE_NAME) end();
});
