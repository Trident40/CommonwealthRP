/**
 * Display names for game items by form ID. fallout.mp gives scripts no item names, so the server
 * keeps its own list: every item it sells, crafts or knows by name in shared/config.ts. Anything
 * else shows its custom name if it has one, else its form ID.
 */
import { FORMS } from "../shared/config.js";
import { NODES, QUARRY, RECIPES } from "../shared/careers.js";
import { VENDOR_ITEMS } from "../shared/vendors.js";

const NAMES = new Map<number, string>();

function titleCase(key: string): string {
  return key
    .toLowerCase()
    .split("_")
    .map((w) => (w === "10mm" || /^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

for (const [key, form] of Object.entries(FORMS)) if (typeof form === "number") NAMES.set(form, titleCase(key));
const collect = (stacks: unknown): void => {
  if (!Array.isArray(stacks)) return;
  for (const s of stacks as { item?: { form?: number; name?: string } }[]) if (typeof s?.item?.form === "number" && s.item.name) NAMES.set(s.item.form, s.item.name);
};
for (const r of RECIPES) {
  collect(r.inputs);
  collect(r.outputs);
}
for (const n of NODES as unknown as { finds?: unknown; loot?: unknown }[]) {
  collect(n.finds);
  collect(n.loot);
}
for (const q of QUARRY as unknown as { finds?: unknown; loot?: unknown }[]) {
  collect(q.finds);
  collect(q.loot);
}
for (const it of VENDOR_ITEMS) NAMES.set(it.form, it.name);
NAMES.set(0x0000000f, "Bottle Caps");

export function itemName(form: number, custom?: string | null): string {
  if (custom) return custom;
  return NAMES.get(form) ?? `Item ${form.toString(16).toUpperCase().padStart(6, "0")}`;
}
