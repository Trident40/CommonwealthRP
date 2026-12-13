/**
 * One-time import of the JSON saves (accounts/*.json, world.json, optionally audit/*.log) into
 * MySQL. Run it with plain Node from the resource folder, with the server stopped and the same
 * CFRP_DB_* settings the server uses:
 *
 *   node dist/server/server/tools/import-json.js [json data dir] [--overwrite] [--audit] [--dry-run]
 *
 *   json data dir   defaults to CFRP_DATA_DIR or <cwd>/fmp-data/commonwealth-rp
 *   --overwrite     replace accounts that already exist in the database (default: skip them)
 *   --audit         also copy the audit/*.log lines (run once: a second run duplicates them)
 *   --dry-run       read and check everything, write nothing
 *
 * Version 1 files (one character per account) are upgraded on the way in, exactly as the server
 * upgrades them. The JSON files are only read, never changed. Safe to run twice: accounts and world
 * rows are upserts.
 */
import { DATA_DIR, JsonStore, MysqlStore, emptyChanges, mysqlSettings } from "../storage.js";
import { normalizeAccount, normalizeWorld, type AccountRecord } from "../database.js";

interface NodeFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
  readdirSync(path: string): string[];
}
interface NodeRequire {
  (id: "node:fs"): NodeFs;
}
declare const require: NodeRequire;
declare const process: { argv: string[]; exitCode: number | undefined };

const fs = require("node:fs");

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  const dir = args.find((a) => !a.startsWith("--")) ?? DATA_DIR;
  const overwrite = flags.has("--overwrite");
  const dryRun = flags.has("--dry-run");
  const withAudit = flags.has("--audit");

  const settings = mysqlSettings();
  if (!settings) throw new Error("no database configured: set CFRP_DB_HOST (and _USER, _PASSWORD, _NAME) or write mysql.json");
  if (!fs.existsSync(`${dir}/accounts`) && !fs.existsSync(`${dir}/world.json`)) throw new Error(`no JSON saves found in ${dir}`);

  const json = new JsonStore(dir);
  const mysql = new MysqlStore(settings);
  console.log(`importing ${json.describe} -> ${mysql.describe}${dryRun ? " (dry run)" : ""}`);
  await mysql.open();

  try {
    // Names already in the database, to warn about clashes the server would refuse.
    const names = new Map<string, string>();
    for (const { name, key } of await mysql.listCharacterNames()) names.set(name.toLowerCase(), key);
    const usernames = new Map<string, string>();
    for (const { username, accountId } of await mysql.listUsernames()) usernames.set(username.toLowerCase(), accountId);

    let imported = 0;
    let skipped = 0;
    let failed = 0;
    let characters = 0;
    for (const accountId of json.listAccountIds()) {
      let account: AccountRecord;
      try {
        const raw = json.readAccountRaw(accountId);
        const nickname = typeof raw === "object" && raw !== null ? String((raw as Record<string, unknown>)["lastNickname"] ?? "") : "";
        account = normalizeAccount(raw, accountId, nickname);
      } catch (error) {
        console.error(`  ! ${accountId}: unreadable, skipped (${String(error)})`);
        failed += 1;
        continue;
      }
      if (!overwrite && (await mysql.accountExists(accountId))) {
        skipped += 1;
        continue;
      }
      for (const character of account.characters) {
        const key = `${accountId}:${character.id}`;
        const holder = names.get(character.characterName.toLowerCase());
        if (holder && holder !== key) console.warn(`  ! name "${character.characterName}" (${key}) clashes with ${holder}; the older one keeps it`);
        else names.set(character.characterName.toLowerCase(), key);
      }
      if (account.username) {
        const holder = usernames.get(account.username.toLowerCase());
        if (holder && holder !== accountId) console.warn(`  ! username "${account.username}" (${accountId}) clashes with ${holder}`);
        else usernames.set(account.username.toLowerCase(), accountId);
      }
      if (!dryRun) {
        try {
          await mysql.saveAccount(account);
        } catch (error) {
          console.error(`  ! ${accountId}: not written (${String(error)})`);
          failed += 1;
          continue;
        }
      }
      imported += 1;
      characters += account.characters.length;
    }

    const world = normalizeWorld(await json.loadWorld());
    const changes = emptyChanges();
    for (const [key, bounty] of Object.entries(world.bounties)) changes.bounties.set(key, bounty);
    for (const [key, at] of Object.entries(world.heistCooldowns)) changes.heistCooldowns.set(key, at);
    for (const [key, quantity] of Object.entries(world.vendorStock ?? {})) changes.vendorStock.set(key, quantity);
    for (const [key, ids] of Object.entries(world.ownerBindings)) changes.ownerBindings.set(key, ids);
    for (const [key, ban] of Object.entries(world.bans)) changes.bans.set(key, ban);
    for (const [key, location] of Object.entries(world.locations)) changes.locations.set(key, location);
    for (const [key, gang] of Object.entries(world.gangs ?? {})) changes.gangs.set(key, gang);
    for (const [kind, list] of Object.entries(world.docs ?? {})) for (const [id, doc] of Object.entries(list)) changes.docs.set(`${kind}\u0000${id}`, doc);
    if (!dryRun) await mysql.saveWorld(world, changes);

    let auditLines = 0;
    if (withAudit && fs.existsSync(`${dir}/audit`)) {
      const pattern = /^(\S+) \[([^\]]+)\] (.*)$/;
      for (const file of fs.readdirSync(`${dir}/audit`).filter((f) => f.endsWith(".log")).sort()) {
        for (const line of fs.readFileSync(`${dir}/audit/${file}`, "utf8").split("\n")) {
          const match = pattern.exec(line);
          if (!match?.[1] || !match[2] || match[3] === undefined) continue;
          const at = new Date(match[1]);
          if (Number.isNaN(at.getTime())) continue;
          if (!dryRun) mysql.audit(at, match[2], match[3]);
          auditLines += 1;
        }
        if (!dryRun) await mysql.flush();
      }
    }

    console.log(
      `done: ${imported} account(s) with ${characters} character(s) ${dryRun ? "checked" : "imported"}, ${skipped} already in the database` +
        `${overwrite ? "" : " (skipped; --overwrite replaces them)"}, ${failed} failed; ` +
        `${changes.bounties.size} bounties, ${changes.bans.size} bans, ${changes.ownerBindings.size} owner binding(s), ` +
        `${changes.locations.size} calibrated location(s), ${changes.heistCooldowns.size} heist cooldown(s)` +
        `${withAudit ? `, ${auditLines} audit line(s)` : ""}.`,
    );
    if (failed > 0) process.exitCode = 1;
  } finally {
    await mysql.close();
  }
}

main().catch((error: unknown) => {
  console.error(`import failed: ${String(error)}`);
  process.exitCode = 1;
});
