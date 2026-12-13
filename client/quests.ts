/**
 * Career quest tracker: compass and map markers for the current quest's places.
 *
 * Fallout 4's own quest log cannot be written to by scripts, so career quests are tracked with:
 *   - the game's quest banner and objective lines on the HUD (server "cfrp:hud", ui.ts),
 *   - quest markers on the compass and the Pip-Boy map (Markers, here),
 *   - the quest log in the terminal's CAREER tab (page).
 * Markers are placed in world units of the Commonwealth worldspace, so they are rebuilt whenever the
 * player changes worldspace or interior, and only shown while they are outdoors in the Commonwealth.
 */
import type { CareerStateDTO } from "../shared/types.js";
import { RESOURCE_NAME, onCharScreen, onServer } from "./ui.js";

const COMMONWEALTH = 0x3c;

let wanted: CareerStateDTO["markers"] = [];
let placed: number[] = [];
let placedKey = "";

function clearPlaced(): void {
  for (const id of placed) Markers.remove(id);
  placed = [];
  placedKey = "";
}

function sync(): void {
  const space = LocalPlayer.getSpace();
  const outdoors = space !== null && space.worldSpace === COMMONWEALTH && !space.interiorCell;
  const key = outdoors ? JSON.stringify(wanted) : "";
  if (key === placedKey) return;
  clearPlaced();
  if (!outdoors) return;
  for (const m of wanted) {
    const id = Markers.create({ x: m.x, y: m.y, z: m.z, label: m.label, kind: "quest" });
    if (id > 0) placed.push(id);
  }
  placedKey = placed.length > 0 ? key : "";
}

onServer("cfrp:career", (state) => {
  wanted = Array.isArray(state?.markers) ? state.markers : [];
  sync();
});

Events.on("spaceChange", () => {
  placedKey = "";
  sync();
});

onCharScreen((active) => {
  if (!active) return;
  wanted = [];
  clearPlaced();
});

Events.on("resourceStop", (resourceName) => {
  if (resourceName === RESOURCE_NAME) clearPlaced();
});
