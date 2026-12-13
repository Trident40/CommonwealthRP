/**
 * Staff placement: put props, loose items and NPCs where you stand, permanently. Each placement is
 * saved (MySQL cfrp_documents, kind "placement") and rebuilt on every start. Give it a role (a
 * LOCATIONS key) and that location is calibrated to the spot too, which is how the estimated
 * vendor, station, stash, room and job spots get their real positions. Vendor roles move the
 * existing vendor NPC rather than spawning a second one.
 *
 *   /place <preset|prop|item|npc> [form] [role]   /placements   /moveplace <id>
 *   /rotplace <id> <degrees>   /delplace <id>   /placepresets
 */
import { loadPropCatalog, onPropCatalogReady, propCatalogStatus, searchProps, signPresets } from "./esmprops.js";
import { CHAT_COLORS, LOCATIONS, PLACEMENT, WORLD_COLORS } from "../shared/config.js";
import { VENDORS } from "../shared/vendors.js";
import type { PlacementDTO, WorldLocation } from "../shared/types.js";
import { allDocs, audit, deleteDoc, getDoc, isStaff, putDoc, setLocationOverride } from "./database.js";
import { chatTo, getSession, handleClient, notify, send, type Session } from "./players.js";
import { respawnVendor } from "./vendors.js";
import type { CommandRouter } from "./index.js";

export interface BillboardImage {
  /** The i.imgur.com link staff gave. */
  url: string;
  /** Key of the fetched picture (billboards/billboards.json under DATA_DIR). */
  hash: string;
  /** Size of the picture in game units, and its centre's offset from the placement: up, and forward along its heading. */
  w: number;
  h: number;
  up: number;
  fwd: number;
}

export interface Placement {
  id: string;
  kind: "prop" | "item" | "npc" | "sign";
  form: number | string;
  label: string;
  role: string;
  position: { x: number; y: number; z: number };
  heading: number;
  space: { worldSpace: number } | { interiorCell: number };
  by: string;
  at: number;
  image?: BillboardImage;
}

interface Live {
  prop?: WorkshopItem | null;
  item?: Item | null;
  npc?: Npc | null;
  label?: TextLabel | null;
  error?: string;
}

const live = new Map<string, Live>();
const lockedItems = new Set<number>();

export function all(): Placement[] {
  return Object.values(allDocs<Placement>("placement")).filter((p) => p && typeof p.id === "string");
}

function parseForm(raw: string): number | string {
  const t = raw.trim();
  if (/^0x[0-9a-f]+$/i.test(t)) return parseInt(t, 16);
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return t.slice(0, 64);
}

function formText(form: number | string): string {
  return typeof form === "number" ? `0x${form.toString(16).toUpperCase().padStart(6, "0")}` : form;
}

function despawn(id: string): void {
  const l = live.get(id);
  if (!l) return;
  try {
    l.label?.destroy();
    l.prop?.destroy();
    if (l.item) {
      lockedItems.delete(l.item.id);
      l.item.destroy();
    }
    l.npc?.remove();
  } catch {
    /* already gone */
  }
  live.delete(id);
}

function spawn(p: Placement): Live {
  despawn(p.id);
  const pos = new Vector3(p.position.x, p.position.y, p.position.z);
  const angle = new Vector3(0, 0, p.heading);
  const l: Live = {};
  try {
    if (p.kind === "sign") {
      // Nothing in the world: the picture alone (server/billboards.ts).
    } else if (p.kind === "prop") {
      l.prop = WorkshopItem.place(p.form, PLACEMENT.workbench, pos, p.space, angle);
      if (!l.prop) l.error = "the game would not build it (unknown form, or not a workshop object)";
    } else if (p.kind === "item") {
      l.item = Item.spawn(p.form, 1, pos, p.space, angle);
      if (l.item) lockedItems.add(l.item.id);
      else l.error = "the game would not spawn it";
    } else {
      l.npc = Npc.spawn(p.form, pos, { heading: p.heading, space: p.space });
      if (l.npc) {
        l.npc.setRestrained(true);
        l.npc.setInvulnerable(true);
        l.npc.setActivationBlocked(true);
        l.npc.setRespawnDelay(null);
        if (p.label) l.npc.setName(p.label);
      } else l.error = "no such NPC record";
    }
  } catch (error) {
    l.error = String(error);
  }
  if (p.label && !l.error && p.kind !== "npc") {
    try {
      l.label = TextLabel.create({ text: p.label, position: new Vector3(pos.x, pos.y, pos.z + 60), height: 0, color: WORLD_COLORS.careerLabel, range: 600, space: p.space });
    } catch {
      /* label is optional */
    }
  }
  live.set(p.id, l);
  return l;
}

function hereOf(player: Player): { position: { x: number; y: number; z: number }; heading: number; space: Placement["space"] } {
  const s = player.getSpace();
  const { x, y, z } = player.position;
  return {
    position: { x: Math.round(x), y: Math.round(y), z: Math.round(z) },
    heading: player.heading,
    space: s && s.interiorCell !== 0 ? { interiorCell: s.interiorCell } : { worldSpace: s?.worldSpace || 0x3c },
  };
}

function applyRole(p: Placement, player: Player): string {
  if (!p.role) return "";
  const location: WorldLocation = { position: p.position, heading: p.heading, space: p.space };
  setLocationOverride(p.role, location);
  const vendor = VENDORS.find((v) => v.locationKey === p.role);
  if (vendor) respawnVendor(vendor.id);
  audit("admin", `${player.nickname} calibrated ${p.role} by placement ${p.id}`);
  return vendor ? ` ${p.role} calibrated; the vendor moved here.` : ` ${p.role} calibrated to this spot (labels and zones there update on the next restart).`;
}

function nextId(): string {
  let n = all().reduce((m, p) => Math.max(m, Number(p.id.replace(/\D/g, "")) || 0), 0) + 1;
  while (getDoc("placement", `p${n}`)) n++;
  return `p${n}`;
}

function dtoOf(p: Placement, from: Player | null): PlacementDTO {
  const l = live.get(p.id);
  let distance: number | null = null;
  if (from) {
    const fs = from.getSpace();
    const same = fs && ("interiorCell" in p.space ? fs.interiorCell === p.space.interiorCell : fs.interiorCell === 0 && fs.worldSpace === p.space.worldSpace);
    if (same) distance = Math.round(Math.hypot(from.position.x - p.position.x, from.position.y - p.position.y, from.position.z - p.position.z));
  }
  return { id: p.id, kind: p.kind, form: p.kind === "sign" ? "picture" : formText(p.form), label: p.label, role: p.role, distance, ok: !!l && !l.error, error: l?.error ?? null, image: p.image?.url ?? null };
}

type Preset = (typeof PLACEMENT.presets)[number];

/** The configured presets plus the billboards and signs found in this server's Fallout4.esm. */
function allPresets(): Preset[] {
  const found = signPresets().map((p) => ({ id: p.id, label: p.label, kind: "prop" as const, form: p.form, roles: [] as string[] }));
  return [...PLACEMENT.presets, ...found];
}

/** For the admin panel: placements nearest the staff member first, then presets and role keys. */
export function placementsFor(session: Session): { placements: PlacementDTO[]; presets: { id: string; label: string; kind: string; roles: string[] }[] } {
  const list = all()
    .map((p) => dtoOf(p, session.player))
    .sort((a, b) => (a.distance ?? 1e12) - (b.distance ?? 1e12))
    .slice(0, 40);
  return { placements: list, presets: allPresets().map((p) => ({ id: p.id, label: p.label, kind: p.kind, roles: p.roles })) };
}

let refreshAdmin: () => void = () => undefined;
export function setPlacementRefresher(fn: () => void): void {
  refreshAdmin = fn;
}
const changeHooks: (() => void)[] = [];
/** Runs after any placement is added, moved, turned or removed (billboards resend). */
export function onPlacementsChanged(fn: () => void): void {
  changeHooks.push(fn);
}
export function refreshPanels(): void {
  refreshAdmin();
  for (const fn of changeHooks) fn();
}

export function start(): void {
  onPropCatalogReady(() => refreshPanels());
  loadPropCatalog();
  let ok = 0;
  let bad = 0;
  for (const p of all()) {
    const l = spawn(p);
    if (l.error) {
      bad++;
      console.warn(`[cfrp] placement ${p.id} (${p.kind} ${formText(p.form)}): ${l.error}`);
    } else ok++;
  }
  if (ok + bad > 0) console.log(`[cfrp] placements: ${ok} placed${bad ? `, ${bad} failed (see above)` : ""}`);
}

export function stop(): void {
  for (const id of [...live.keys()]) despawn(id);
}


interface Spec {
  kind: Placement["kind"];
  form: number | string;
  role: string;
  label: string;
  /** A picture link given with the placement (/place sign <link> [w] [h]): hung right after placing. */
  picture?: { url: string; w: number | null; h: number | null };
}

/** server/billboards.ts: hangs a picture on a placement (it fetches, checks and reports to staff). */
let hangPicture: ((player: Player, placementId: string, url: string, w: number | null, h: number | null) => void) | null = null;
export function setPictureHanger(fn: typeof hangPicture): void {
  hangPicture = fn;
}

/** /place and /placeghost arguments: a preset, "sign", or a kind and form; then a role key and a label. */
function parseSpec(player: Player, args: string[]): Spec | null {
  const first = (args[0] ?? "").toLowerCase();
  const preset = allPresets().find((p) => p.id === first);
  let kind: Placement["kind"];
  let form: number | string;
  let rest: string[];
  if (preset) {
    kind = preset.kind;
    form = preset.form;
    rest = args.slice(1);
  } else if (first === "sign") {
    kind = "sign";
    form = 0;
    rest = args.slice(1);
  } else if ((first === "prop" || first === "item" || first === "npc") && args[1]) {
    kind = first;
    form = parseForm(args[1]);
    rest = args.slice(2);
  } else {
    notify(player, "Usage: /place <preset> [role] or /place <prop|item|npc> <form> [role] [label] or /place sign. /placepresets lists presets.", "warning", "admin");
    return null;
  }
  // A link anywhere in the arguments is the picture, with an optional width and height right after it.
  let picture: Spec["picture"];
  const at = rest.findIndex((a) => /^https?:\/\//i.test(a));
  if (at >= 0) {
    const num = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);
    const w = num(rest[at + 1]);
    const h = w !== null ? num(rest[at + 2]) : null;
    picture = { url: rest[at]!, w, h };
    rest = [...rest.slice(0, at), ...rest.slice(at + 1 + (w !== null ? 1 : 0) + (h !== null ? 1 : 0))];
  }
  let role = "";
  if (rest[0] && rest[0] in LOCATIONS) {
    role = rest[0];
    rest = rest.slice(1);
  } else if (rest[0] && /\./.test(rest[0])) {
    notify(player, `Unknown role ${rest[0]}. Roles are location keys (/locs).`, "warning", "admin");
    return null;
  }
  return { kind, form, role, label: rest.join(" ").slice(0, 60), ...(picture ? { picture } : {}) };
}

/** Creates and saves a placement at a pose; null (and a message) when the game refuses it. */
function create(player: Player, spec: Spec, pose: { position: Placement["position"]; heading: number; space: Placement["space"] }): Placement | null {
  const { kind, form, role, label } = spec;
  const p: Placement = { id: nextId(), kind, form, label, role, ...pose, by: player.nickname, at: Date.now() };
  const l = spawn(p);
  if (l.error) {
    despawn(p.id);
    notify(player, `Couldn't place ${kind} ${formText(form)}: ${l.error}. Nothing was saved.`, "warning", "admin");
    return null;
  }
  putDoc("placement", p.id, p);
  audit("admin", `${player.nickname} placed ${p.id}: ${kind} ${formText(form)}${role ? ` as ${role}` : ""} at ${JSON.stringify(pose)}`);
  notify(player, `Placed ${p.id} (${kind === "sign" ? (spec.picture ? "picture sign" : "picture sign: hang one with /billboard " + p.id + " <imgur link>") : `${kind} ${formText(form)}`}).${applyRole(p, player)}`, "success", "admin");
  if (spec.picture) {
    if (hangPicture) hangPicture(player, p.id, spec.picture.url, spec.picture.w, spec.picture.h);
    else notify(player, `The picture couldn't be hung (billboards are off). Use /billboard ${p.id} <link>.`, "warning", "admin");
  }
  refreshPanels();
  return p;
}

/** What the ghost preview (client/placer.ts) needs: the form it may show locally, and the picture. */
function placerStart(player: Player, mode: "new" | "edit", spec: Spec, existing: Placement | null): void {
  const img = existing?.image;
  send(player, "cfrp:placer:start", {
    mode,
    id: existing?.id ?? null,
    kind: spec.kind,
    form: typeof spec.form === "number" ? spec.form : null,
    formText: spec.kind === "sign" ? "picture" : formText(spec.form),
    role: spec.role,
    label: spec.label,
    yaw: existing?.heading ?? player.heading,
    from: existing ? { x: existing.position.x, y: existing.position.y, z: existing.position.z } : null,
    image: img ? { hash: img.hash, w: img.w, h: img.h, up: img.up, fwd: img.fwd } : null,
  });
}

/** Ghost sessions open per staff member: what they're placing, so the commit can't be forged. */
const ghosts = new Map<number, { mode: "new" | "edit"; spec: Spec; id: string | null; at: number }>();

export function init(router: CommandRouter): void {
  Events.on("itemPickUp", (_player: Player, item: Item | null) => {
    if (item && lockedItems.has(item.id)) return false;
    return true;
  });

  router.register({
    name: "place",
    usage: "/place <preset> [role] | /place <prop|item|npc> <form> [role] [label...] | /place sign",
    description: "Admin: place a prop, loose item or NPC where you stand, for good.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const spec = parseSpec(player, args);
      if (!spec) return;
      create(player, spec, hereOf(player));
    },
  });

  router.register({
    name: "placeghost",
    aliases: ["pg"],
    usage: "/placeghost <preset|sign|prop|item|npc> [form] [role] [label]",
    description: "Admin: place with a preview you can turn, raise and push out before you confirm.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const spec = parseSpec(player, args);
      if (!spec) return;
      ghosts.set(player.id, { mode: "new", spec, id: null, at: Date.now() });
      placerStart(player, "new", spec, null);
    },
  });

  router.register({
    name: "editplace",
    aliases: ["ep"],
    usage: "/editplace <id>",
    description: "Admin: move, turn or resize a placement and its picture with the preview.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const p = getDoc<Placement>("placement", (args[0] ?? "").toLowerCase());
      if (!p) return notify(player, "Usage: /editplace <id>. /placements lists them.", "warning", "admin");
      const spec: Spec = { kind: p.kind, form: p.form, role: p.role, label: p.label };
      ghosts.set(player.id, { mode: "edit", spec, id: p.id, at: Date.now() });
      placerStart(player, "edit", spec, p);
    },
  });

  // Fine-tuning from chat while the preview is up (the keys do the same).
  router.register({
    name: "ghost",
    usage: "/ghost <rot deg | up units | dist units | size w h | picup units | ok | cancel>",
    description: "Admin: adjust the placement preview from chat.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      if (!ghosts.has(player.id)) return notify(player, "No preview open. /placeghost or /editplace first.", "warning", "admin");
      const op = (args[0] ?? "").toLowerCase();
      const a = Number(args[1]);
      const b = Number(args[2]);
      send(player, "cfrp:placer:adjust", { op, a: Number.isFinite(a) ? a : 0, b: Number.isFinite(b) ? b : 0 });
    },
  });

  handleClient("cfrp:placer:cancel", 200, (session) => {
    ghosts.delete(session.player.id);
  });

  handleClient("cfrp:placer:commit", 500, (session, payload) => {
    const { player } = session;
    const g = ghosts.get(player.id);
    if (!g || !isStaff(session.accountId, player.discordId)) return;
    const o = (payload ?? {}) as Record<string, unknown>;
    const num = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null);
    const x = num(o["x"], -1e7, 1e7);
    const y = num(o["y"], -1e7, 1e7);
    const z = num(o["z"], -1e6, 1e6);
    const yaw = num(o["yaw"], -100, 100);
    if (x === null || y === null || z === null || yaw === null) return;
    // The preview stays within reach of the staff member, in their own space.
    const me = player.position;
    if (Math.hypot(me.x - x, me.y - y, me.z - z) > PLACEMENT.ghostMaxDistance) return notify(player, "That spot is too far from you. Walk closer and confirm again.", "warning", "admin");
    ghosts.delete(player.id);
    const here = hereOf(player);
    const pose = { position: { x: Math.round(x), y: Math.round(y), z: Math.round(z) }, heading: ((yaw % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2), space: here.space };
    const img = o["image"] as Record<string, unknown> | null | undefined;
    if (g.mode === "new") {
      create(player, g.spec, pose);
      return;
    }
    const p = g.id ? getDoc<Placement>("placement", g.id) : null;
    if (!p) return notify(player, "That placement is gone.", "warning", "admin");
    Object.assign(p, pose);
    if (p.image && img) {
      p.image.w = Math.round(num(img["w"], 10, 3000) ?? p.image.w);
      p.image.h = Math.round(num(img["h"], 10, 3000) ?? p.image.h);
      p.image.up = Math.round(num(img["up"], -2000, 4000) ?? p.image.up);
      p.image.fwd = Math.round(num(img["fwd"], -500, 500) ?? p.image.fwd);
    }
    putDoc("placement", p.id, p);
    const l = spawn(p);
    audit("admin", `${player.nickname} edited ${p.id} with the preview`);
    notify(player, l.error ? `Saved ${p.id}, but it failed to rebuild: ${l.error}` : `Saved ${p.id}.${applyRole(p, player)}`, "success", "admin");
    refreshPanels();
  });

  router.register({
    name: "placements",
    usage: "/placements",
    description: "Admin: placements near you.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player }) => {
      const session = getSession(player);
      if (!session) return;
      const list = placementsFor(session).placements.filter((p) => p.distance !== null && p.distance <= PLACEMENT.listRange);
      if (list.length === 0) return notify(player, "No placements near you.", "info", "admin");
      for (const p of list) chatTo(player, `${p.id} ${p.kind} ${p.form}${p.role ? ` [${p.role}]` : ""}${p.label ? ` "${p.label}"` : ""} · ${p.distance}u${p.ok ? "" : ` · FAILED: ${p.error}`}`, CHAT_COLORS.admin);
    },
  });

  router.register({
    name: "placepresets",
    usage: "/placepresets",
    description: "Admin: what /place can put down by name.",
    category: "Admin",
    adminOnly: true,
    handler: ({ player }) => {
      for (const p of allPresets()) chatTo(player, `${p.id}: ${p.label} (${p.kind} ${formText(p.form)}) · roles ${p.roles.join(" ")}`, CHAT_COLORS.admin);
    },
  });

  router.register({
    name: "propsearch",
    aliases: ["ps"],
    usage: "/propsearch <words | form id>",
    description: "Admin: search every static in Fallout4.esm by editor ID or model (billboard, sign, poster...).",
    category: "Admin",
    adminOnly: true,
    handler: ({ player, args }) => {
      const st = propCatalogStatus();
      if (st.state !== "ready") return notify(player, st.state === "loading" ? "Still reading Fallout4.esm, try again in a few seconds." : `The prop list isn't available: ${st.note || st.state}.`, "warning", "admin");
      const q = args.join(" ").trim();
      if (!q) return notify(player, "Usage: /propsearch <words>, e.g. /propsearch billboard", "warning", "admin");
      const hits = searchProps(q, 25);
      send(player, "cfrp:admin:propsearch", { query: q, results: hits.map((h) => ({ form: `0x${h.form.toString(16).padStart(8, "0")}`, edid: h.edid, model: h.model })) });
      if (hits.length === 0) return notify(player, `No static matches "${q}" (${st.count} searched).`, "info", "admin");
      for (const h of hits.slice(0, 10)) chatTo(player, `0x${h.form.toString(16).padStart(8, "0")}  ${h.edid}  ${h.model}`, CHAT_COLORS.admin);
      notify(player, `${hits.length} match(es) for "${q}". Place one with /placeghost prop <form> (preview) or /place prop <form>. The admin PLACE card lists them too.`, "success", "admin");
    },
  });

  const edit = (name: string, usage: string, description: string, fn: (p: Placement, player: Player, args: string[]) => string | null): void => {
    router.register({
      name,
      usage,
      description,
      category: "Admin",
      adminOnly: true,
      handler: ({ player, args }) => {
        const p = getDoc<Placement>("placement", (args[0] ?? "").toLowerCase());
        if (!p) return notify(player, `No placement ${args[0] ?? ""}. /placements lists them.`, "warning", "admin");
        const msg = fn(p, player, args.slice(1));
        if (msg) notify(player, msg, "success", "admin");
        refreshPanels();
      },
    });
  };

  edit("moveplace", "/moveplace <id>", "Admin: move a placement to where you stand.", (p, player) => {
    Object.assign(p, hereOf(player));
    putDoc("placement", p.id, p);
    const l = spawn(p);
    audit("admin", `${player.nickname} moved ${p.id}`);
    return l.error ? `Moved ${p.id}, but it failed to rebuild: ${l.error}` : `Moved ${p.id}.${applyRole(p, player)}`;
  });

  edit("rotplace", "/rotplace <id> <degrees>", "Admin: turn a placement (degrees, added to its heading).", (p, player, args) => {
    const deg = Number(args[0]);
    if (!Number.isFinite(deg)) {
      notify(player, "Usage: /rotplace <id> <degrees>", "warning", "admin");
      return null;
    }
    p.heading = (p.heading + (deg * Math.PI) / 180) % (Math.PI * 2);
    putDoc("placement", p.id, p);
    spawn(p);
    return `Turned ${p.id} by ${deg}°.`;
  });

  edit("delplace", "/delplace <id>", "Admin: remove a placement for good.", (p, player) => {
    despawn(p.id);
    deleteDoc("placement", p.id);
    audit("admin", `${player.nickname} removed placement ${p.id} (${p.kind} ${formText(p.form)})`);
    return `Removed ${p.id}.${p.role ? ` ${p.role} keeps its calibrated spot.` : ""}`;
  });
}
