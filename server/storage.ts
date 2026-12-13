/**
 * Storage backends. The game never waits on these: database.ts keeps every online account and the
 * whole world state in memory, and hands this layer copies to write in the background.
 *
 *   MySQL / MariaDB (production)   pooled mysql2 connections, settings from CFRP_DB_* environment
 *                                  variables, <data dir>/mysql.json or <resource>/sql/mysql.json; the schema is created and
 *                                  migrated on start (see MIGRATIONS, also shipped as sql/schema.sql)
 *   JSON files (development)       the original one-file-per-account layout; used when no database
 *                                  is configured, and read by the one-time importer
 *
 * This file only needs Node and mysql2, so the importer (tools/import-json.ts) can run it with
 * plain `node`, outside the game server.
 */
import type { AccountRecord, BanRecord, CharacterRecord, WorldData } from "./database.js";
import { AUDIT } from "../shared/config.js";
import type { GangRecord } from "../shared/gangs.js";
import type { BountyRecord, WorldLocation } from "../shared/types.js";

// ---------------------------------------------------------------------------------------------
// Node built-ins and mysql2, declared by hand: the scripting declarations carry no @types/node
// (its globals collide with the runtime's own), and importing mysql2's typings would pull it in.
// ---------------------------------------------------------------------------------------------

interface NodeFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, data: string, encoding: "utf8"): void;
  appendFileSync(path: string, data: string, encoding: "utf8"): void;
  renameSync(from: string, to: string): void;
  mkdirSync(path: string, options: { recursive: boolean }): void;
  readdirSync(path: string): string[];
  unlinkSync(path: string): void;
}

interface NodePath {
  join(...parts: string[]): string;
  dirname(path: string): string;
}

export interface SqlConnection {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}

export interface SqlPool {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>;
  getConnection(): Promise<SqlConnection>;
  end(): Promise<void>;
}

interface Mysql2Promise {
  createPool(config: Record<string, unknown>): SqlPool;
}

interface NodeRequire {
  (id: "node:fs"): NodeFs;
  (id: "node:path"): NodePath;
  (id: "mysql2/promise"): Mysql2Promise;
}

declare const require: NodeRequire;
declare const process: { cwd(): string; env: Record<string, string | undefined> };
declare const __dirname: string;

const fs = require("node:fs");
const path = require("node:path");

// ---------------------------------------------------------------------------------------------
// The interface database.ts talks to
// ---------------------------------------------------------------------------------------------

/** World rows changed since the last flush; null means delete. */
export interface WorldChanges {
  bounties: Map<string, BountyRecord | null>;
  heistCooldowns: Map<string, number | null>;
  ownerBindings: Map<string, string[]>;
  bans: Map<string, BanRecord | null>;
  locations: Map<string, WorldLocation | null>;
  /** Vendor stock, keyed "<vendorId>:<itemKey>" -> quantity on the shelf. */
  vendorStock: Map<string, number | null>;
  /** Player gangs by gang id (shared/gangs.ts GangRecord). */
  gangs: Map<string, GangRecord | null>;
  /** Generic documents (tickets, warnings, stashes, rooms, placements...), keyed "<kind>\u0000<id>". */
  docs: Map<string, unknown>;
  /** JSON only: the name registry lives in world.json there (MySQL derives it from characters). */
  names: boolean;
}

export function emptyChanges(): WorldChanges {
  return { bounties: new Map(), heistCooldowns: new Map(), ownerBindings: new Map(), bans: new Map(), locations: new Map(), vendorStock: new Map(), gangs: new Map(), docs: new Map(), names: false };
}

export function hasChanges(changes: WorldChanges): boolean {
  return (
    changes.names ||
    changes.bounties.size + changes.heistCooldowns.size + changes.ownerBindings.size + changes.bans.size + changes.locations.size + changes.vendorStock.size + changes.gangs.size + changes.docs.size > 0
  );
}

export interface CareerLeader {
  key: string;
  name: string;
  level: number;
  xp: number;
  master: boolean;
}

/** The leaderboard columns of a character (copies of what its JSON holds). */
export function careerColumns(record: CharacterRecord): { career: string | null; level: number; xp: number; master: boolean } {
  const active = record.career?.active ?? null;
  const path = active ? record.career.paths[active] : undefined;
  return { career: active, level: path?.level ?? 0, xp: path?.xp ?? 0, master: path?.master ?? false };
}

export interface Store {
  readonly kind: "mysql" | "json";
  /** Human-readable target for logs (never includes the password). */
  readonly describe: string;
  open(): Promise<void>;
  /** World state in the world.json shape; database.ts normalizes it. */
  loadWorld(): Promise<unknown>;
  /** One account in any stored shape (v1 or v2), or null when there is none. */
  loadAccount(accountId: string): Promise<unknown>;
  /** Writes one account (a detached copy) with all its characters. */
  saveAccount(account: AccountRecord): Promise<void>;
  saveWorld(world: WorldData, changes: WorldChanges): Promise<void>;
  /** Every live character's name, for the server-wide name registry. */
  listCharacterNames(): Promise<{ name: string; key: string }[]>;
  /** Every registered login name. */
  listUsernames(): Promise<{ username: string; accountId: string }[]>;
  accountExists(accountId: string): Promise<boolean>;
  /** A live (not deleted) character with this key is in storage. */
  characterExists(accountId: string, characterId: string): Promise<boolean>;
  countAccounts(): Promise<number>;
  /** Top characters of one career by level then XP, from what is saved (online players may be ahead). */
  careerLeaders(career: string, limit: number): Promise<CareerLeader[]>;
  audit(at: Date, category: string, message: string): void;
  /** Writes anything still queued (audit lines). */
  flush(): Promise<void>;
  /** Deletes audit lines past their retention (AUDIT in shared/config.ts). Returns rows/files removed. */
  pruneAudit(): Promise<number>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

export const DATA_DIR: string = process.env["CFRP_DATA_DIR"] ?? path.join(process.cwd(), "fmp-data", "commonwealth-rp");

export interface MysqlSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  connectionLimit: number;
}

/** The resource folder (where package.json is), found from this compiled file's location. */
function resourceDir(): string | null {
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    const manifest = path.join(dir, "package.json");
    try {
      if (fs.existsSync(manifest) && (JSON.parse(fs.readFileSync(manifest, "utf8")) as { name?: string }).name === "commonwealth-rp") return dir;
    } catch {
      /* not ours */
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/**
 * Where mysql.json is read from, first found wins: <data dir>/mysql.json, then the resource's own
 * sql/mysql.json. The resource copy is server-only: package.json's client "files" never list it.
 */
export function mysqlConfigPaths(): string[] {
  const paths = [path.join(DATA_DIR, "mysql.json")];
  const res = resourceDir();
  if (res) paths.push(path.join(res, "sql", "mysql.json"));
  return paths;
}

function readConfigFile(): Record<string, unknown> | null {
  const file = mysqlConfigPaths().find((p) => fs.existsSync(p));
  if (!file) return null;
  console.log(`[cfrp] database settings from ${file}`);
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
}

/**
 * MySQL settings from the environment (CFRP_DB_HOST, _PORT, _USER, _PASSWORD, _NAME, _POOL) or,
 * failing that, mysql.json (see mysqlConfigPaths) with the same fields in lower case. Null: no
 * database set up.
 */
export function mysqlSettings(): MysqlSettings | null {
  const env = process.env;
  let file: Record<string, unknown> | null = null;
  try {
    file = readConfigFile();
  } catch (error) {
    throw new Error(`mysql.json is not valid JSON: ${String(error)}`);
  }
  const pick = (envKey: string, fileKey: string): string | undefined => {
    const fromEnv = env[envKey];
    if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
    const fromFile = file?.[fileKey];
    return typeof fromFile === "string" || typeof fromFile === "number" ? String(fromFile) : undefined;
  };
  const host = pick("CFRP_DB_HOST", "host");
  if (!host) return null;
  return {
    host,
    port: Number(pick("CFRP_DB_PORT", "port") ?? 3306),
    user: pick("CFRP_DB_USER", "user") ?? "cfrp",
    password: pick("CFRP_DB_PASSWORD", "password") ?? "",
    database: pick("CFRP_DB_NAME", "database") ?? "commonwealth_rp",
    connectionLimit: Math.max(2, Math.min(50, Number(pick("CFRP_DB_POOL", "pool") ?? 10))),
  };
}

/** The backend this server should use. CFRP_STORAGE=json forces files even if a database is set. */
export function createStore(): Store {
  if (process.env["CFRP_STORAGE"] === "json") return new JsonStore(DATA_DIR);
  const settings = mysqlSettings();
  return settings ? new MysqlStore(settings) : new JsonStore(DATA_DIR);
}

// ---------------------------------------------------------------------------------------------
// MySQL / MariaDB
// ---------------------------------------------------------------------------------------------

/**
 * Schema migrations, applied in order and recorded in cfrp_schema_migrations. Never edit one that
 * has shipped: add a new entry. Works on MySQL 8 and MariaDB 10.5+.
 */
export const MIGRATIONS: { version: number; name: string; statements: string[] }[] = [
  {
    version: 1,
    name: "initial schema",
    statements: [
      `CREATE TABLE IF NOT EXISTS cfrp_accounts (
        account_id CHAR(32) NOT NULL,
        created_at BIGINT NOT NULL,
        last_seen_at BIGINT NOT NULL,
        last_nickname VARCHAR(64) NOT NULL DEFAULT '',
        username VARCHAR(20) NULL,
        username_lower VARCHAR(20) NULL,
        pin_hash VARCHAR(160) NULL,
        pin_failures INT NOT NULL DEFAULT 0,
        locked_until BIGINT NOT NULL DEFAULT 0,
        last_login_at BIGINT NOT NULL DEFAULT 0,
        next_character_number INT NOT NULL DEFAULT 1,
        last_character_id VARCHAR(8) NULL,
        online_character_id VARCHAR(8) NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (account_id),
        KEY idx_accounts_username (username_lower)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      // One row per character. `data` is the whole CharacterRecord (including the game's
      // CharacterDocument) as JSON text; the other columns are copies for queries and staff tools.
      // Deleted characters keep their row with deleted_at set and name_lower NULL.
      `CREATE TABLE IF NOT EXISTS cfrp_characters (
        account_id CHAR(32) NOT NULL,
        character_id VARCHAR(8) NOT NULL,
        name VARCHAR(32) NOT NULL,
        name_lower VARCHAR(32) NULL,
        faction VARCHAR(16) NOT NULL,
        faction_rank INT NOT NULL DEFAULT 0,
        level INT NOT NULL DEFAULT 1,
        created_at BIGINT NOT NULL,
        last_played_at BIGINT NOT NULL DEFAULT 0,
        deleted_at BIGINT NULL,
        data LONGTEXT NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (account_id, character_id),
        KEY idx_characters_name (name_lower),
        KEY idx_characters_faction (faction, faction_rank),
        CONSTRAINT fk_characters_account FOREIGN KEY (account_id) REFERENCES cfrp_accounts (account_id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS cfrp_bounties (
        character_key VARCHAR(40) NOT NULL,
        target_name VARCHAR(64) NOT NULL,
        amount INT NOT NULL,
        escrow INT NOT NULL DEFAULT 0,
        reasons TEXT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (character_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS cfrp_heist_cooldowns (
        safe_id VARCHAR(64) NOT NULL,
        ready_at BIGINT NOT NULL,
        PRIMARY KEY (safe_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS cfrp_owner_bindings (
        discord_id VARCHAR(32) NOT NULL,
        account_id CHAR(32) NOT NULL,
        bound_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (discord_id, account_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS cfrp_bans (
        account_id CHAR(32) NOT NULL,
        reason VARCHAR(255) NOT NULL DEFAULT '',
        banned_by VARCHAR(64) NOT NULL DEFAULT '',
        banned_at BIGINT NOT NULL,
        PRIMARY KEY (account_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS cfrp_locations (
        location_key VARCHAR(64) NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (location_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS cfrp_audit_log (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        logged_at DATETIME(3) NOT NULL,
        category VARCHAR(32) NOT NULL,
        message TEXT NOT NULL,
        PRIMARY KEY (id),
        KEY idx_audit_time (logged_at),
        KEY idx_audit_category (category, logged_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
  {
    version: 2,
    name: "master careers",
    statements: [
      // The career itself lives in the character's JSON (`data`); these columns are copies for
      // leaderboards (/careertop) and staff queries, written with every character save.
      `ALTER TABLE cfrp_characters
        ADD COLUMN career VARCHAR(16) NULL AFTER level,
        ADD COLUMN career_level INT NOT NULL DEFAULT 0 AFTER career,
        ADD COLUMN career_xp BIGINT NOT NULL DEFAULT 0 AFTER career_level,
        ADD COLUMN career_master TINYINT(1) NOT NULL DEFAULT 0 AFTER career_xp,
        ADD KEY idx_characters_career (career, career_level, career_xp)`,
    ],
  },
  {
    version: 3,
    name: "vendor stock",
    statements: [
      // One row per item a vendor stocks. Quantities move with every purchase and sale, the
      // baseline restock, and (later) player supply jobs; see server/vendors.ts supplyVendor().
      `CREATE TABLE IF NOT EXISTS cfrp_vendor_stock (
        vendor_id VARCHAR(32) NOT NULL,
        item_key VARCHAR(32) NOT NULL,
        quantity INT NOT NULL DEFAULT 0,
        updated_at BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (vendor_id, item_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
  {
    version: 4,
    name: "player gangs",
    statements: [
      // One row per gang; the whole gang (roster, ranks, bank log) is its JSON. See server/gangs.ts.
      `CREATE TABLE IF NOT EXISTS cfrp_gangs (
        gang_id VARCHAR(32) NOT NULL,
        name VARCHAR(32) NOT NULL,
        tag VARCHAR(8) NOT NULL,
        bank BIGINT NOT NULL DEFAULT 0,
        data MEDIUMTEXT NOT NULL,
        updated_at BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (gang_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
  {
    version: 5,
    name: "generic documents (tickets, warnings, stashes, rooms, placements, messages)",
    statements: [
      `CREATE TABLE IF NOT EXISTS cfrp_documents (
        kind VARCHAR(32) NOT NULL,
        doc_id VARCHAR(96) NOT NULL,
        data MEDIUMTEXT NOT NULL,
        updated_at BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, doc_id),
        KEY idx_documents_updated (kind, updated_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    ],
  },
];

function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? (i++, 4) : 3;
  }
  return n;
}

function rowsOf(result: [unknown, unknown]): Record<string, unknown>[] {
  return Array.isArray(result[0]) ? (result[0] as Record<string, unknown>[]) : [];
}

function numberOf(value: unknown, fallback = 0): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

function jsonOf(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

const AUDIT_BATCH = 200;
const AUDIT_FLUSH_MS = 2000;

export class MysqlStore implements Store {
  readonly kind = "mysql" as const;
  readonly describe: string;
  private pool: SqlPool | null = null;
  /** The server's max_allowed_packet (read at start); no single statement may come near it. */
  private maxPacket = 1_048_576;
  /** Last JSON written per character (`account:char`): unchanged characters are not rewritten. */
  private readonly written = new Map<string, string>();
  private auditQueue: [Date, string, string][] = [];
  private auditTimer: ReturnType<typeof setTimeout> | null = null;
  private auditWriting: Promise<void> = Promise.resolve();

  constructor(private readonly settings: MysqlSettings) {
    this.describe = `MySQL ${settings.user}@${settings.host}:${settings.port}/${settings.database}`;
  }

  private db(): SqlPool {
    if (!this.pool) throw new Error("database pool is not open");
    return this.pool;
  }

  async open(): Promise<void> {
    let mysql: Mysql2Promise;
    try {
      mysql = require("mysql2/promise");
    } catch (error) {
      throw new Error(`the mysql2 package could not be loaded (run "npm install" in the resource folder): ${String(error)}`);
    }
    this.pool = mysql.createPool({
      host: this.settings.host,
      port: this.settings.port,
      user: this.settings.user,
      password: this.settings.password,
      database: this.settings.database,
      connectionLimit: this.settings.connectionLimit,
      waitForConnections: true,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      connectTimeout: 10000,
      charset: "utf8mb4",
      supportBigNumbers: true,
      bigNumberStrings: false,
    });
    try {
      await this.migrate();
    } catch (error) {
      await this.pool.end().catch(() => undefined);
      this.pool = null;
      throw error;
    }
    try {
      const rows = rowsOf(await this.db().query("SELECT @@max_allowed_packet AS m"));
      const m = Number(rows[0]?.["m"]);
      if (Number.isFinite(m) && m > 0) this.maxPacket = m;
      const mb = (this.maxPacket / 1_048_576).toFixed(1);
      if (this.maxPacket < 4 * 1_048_576) {
        console.warn(`[cfrp] MySQL max_allowed_packet is only ${mb} MB. The gamemode keeps every write under it, but 16 MB or more is recommended: set max_allowed_packet=16M in the MySQL/MariaDB config.`);
      } else console.log(`[cfrp] MySQL max_allowed_packet: ${mb} MB`);
    } catch (error) {
      console.warn(`[cfrp] could not read max_allowed_packet (assuming 1 MB): ${String(error)}`);
    }
  }

  /** The biggest document that can be written safely in one statement. */
  maxDocBytes(): number {
    return Math.max(64_000, Math.floor(this.maxPacket * 0.8) - 4096);
  }

  private async migrate(): Promise<void> {
    const db = this.db();
    await db.query(
      `CREATE TABLE IF NOT EXISTS cfrp_schema_migrations (
        version INT NOT NULL,
        name VARCHAR(128) NOT NULL,
        applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (version)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    );
    const applied = new Set(rowsOf(await db.query("SELECT version FROM cfrp_schema_migrations")).map((r) => numberOf(r["version"])));
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      for (const statement of migration.statements) await db.query(statement);
      await db.query("INSERT INTO cfrp_schema_migrations (version, name) VALUES (?, ?)", [migration.version, migration.name]);
      console.log(`[cfrp] database migration ${migration.version} applied: ${migration.name}`);
    }
  }

  async loadWorld(): Promise<unknown> {
    const db = this.db();
    const [bounties, cooldowns, bindings, bans, locations, stock, gangs] = await Promise.all([
      db.query("SELECT character_key, target_name, amount, escrow, reasons, updated_at FROM cfrp_bounties"),
      db.query("SELECT safe_id, ready_at FROM cfrp_heist_cooldowns"),
      db.query("SELECT discord_id, account_id FROM cfrp_owner_bindings"),
      db.query("SELECT account_id, reason, banned_by, banned_at FROM cfrp_bans"),
      db.query("SELECT location_key, data FROM cfrp_locations"),
      db.query("SELECT vendor_id, item_key, quantity FROM cfrp_vendor_stock"),
      db.query("SELECT gang_id, data FROM cfrp_gangs"),
    ]);
    const docs = await db.query("SELECT kind, doc_id, data FROM cfrp_documents");
    const world: Record<string, Record<string, unknown>> = {
      bounties: {},
      heistCooldowns: {},
      ownerBindings: {},
      bans: {},
      locations: {},
      vendorStock: {},
      gangs: {},
    };
    for (const r of rowsOf(gangs)) world["gangs"]![String(r["gang_id"])] = jsonOf(r["data"]);
    const docMap: Record<string, Record<string, unknown>> = {};
    for (const r of rowsOf(docs)) (docMap[String(r["kind"])] ??= {})[String(r["doc_id"])] = jsonOf(r["data"]);
    for (const r of rowsOf(stock)) world["vendorStock"]![`${String(r["vendor_id"])}:${String(r["item_key"])}`] = numberOf(r["quantity"]);
    for (const r of rowsOf(bounties)) {
      world["bounties"]![String(r["character_key"])] = {
        targetName: r["target_name"],
        amount: numberOf(r["amount"]),
        escrow: numberOf(r["escrow"]),
        reasons: jsonOf(r["reasons"]),
        updatedAt: numberOf(r["updated_at"]),
      };
    }
    for (const r of rowsOf(cooldowns)) world["heistCooldowns"]![String(r["safe_id"])] = numberOf(r["ready_at"]);
    for (const r of rowsOf(bindings)) {
      const discordId = String(r["discord_id"]);
      const list = (world["ownerBindings"]![discordId] as string[] | undefined) ?? [];
      list.push(String(r["account_id"]));
      world["ownerBindings"]![discordId] = list;
    }
    for (const r of rowsOf(bans)) {
      world["bans"]![String(r["account_id"])] = { reason: r["reason"], by: r["banned_by"], at: numberOf(r["banned_at"]) };
    }
    for (const r of rowsOf(locations)) world["locations"]![String(r["location_key"])] = jsonOf(r["data"]);
    return { version: 2, ...world, docs: docMap, characterNames: {} };
  }

  async loadAccount(accountId: string): Promise<unknown> {
    const db = this.db();
    const id = accountId.toLowerCase();
    const accountRows = rowsOf(await db.query("SELECT * FROM cfrp_accounts WHERE account_id = ?", [id]));
    const row = accountRows[0];
    if (!row) return null;
    const characterRows = rowsOf(
      await db.query("SELECT character_id, deleted_at, data FROM cfrp_characters WHERE account_id = ? ORDER BY created_at", [id]),
    );
    const characters: unknown[] = [];
    const archived: unknown[] = [];
    for (const c of characterRows) {
      const text = typeof c["data"] === "string" ? c["data"] : JSON.stringify(c["data"]);
      const data = jsonOf(text);
      if (typeof data !== "object" || data === null) {
        console.error(`[cfrp] character ${id}:${String(c["character_id"])} has unreadable data; skipped`);
        continue;
      }
      const key = `${id}:${String(c["character_id"])}`;
      if (c["deleted_at"] === null || c["deleted_at"] === undefined) {
        characters.push(data);
        this.written.set(key, text);
      } else {
        archived.push({ ...(data as Record<string, unknown>), deletedAt: numberOf(c["deleted_at"]) });
      }
    }
    return {
      version: 2,
      accountId: id,
      createdAt: numberOf(row["created_at"]),
      lastSeenAt: numberOf(row["last_seen_at"]),
      lastNickname: row["last_nickname"] ?? "",
      username: row["username"] ?? null,
      pinHash: row["pin_hash"] ?? null,
      pinFailures: numberOf(row["pin_failures"]),
      lockedUntil: numberOf(row["locked_until"]),
      lastLoginAt: numberOf(row["last_login_at"]),
      nextCharacterNumber: numberOf(row["next_character_number"], 1),
      lastCharacterId: row["last_character_id"] ?? null,
      onlineCharacterId: row["online_character_id"] ?? null,
      characters,
      archived,
    };
  }

  async saveAccount(account: AccountRecord): Promise<void> {
    const id = account.accountId.toLowerCase();
    const rows: { record: CharacterRecord; deletedAt: number | null; text: string }[] = [];
    for (const record of account.characters) rows.push({ record, deletedAt: null, text: JSON.stringify(record) });
    for (const archivedRecord of account.archived) {
      const { deletedAt, ...record } = archivedRecord;
      rows.push({ record, deletedAt, text: JSON.stringify(record) });
    }
    // Live characters whose JSON did not change since the last write are left alone.
    const changed = rows.filter((r) => r.deletedAt !== null || this.written.get(`${id}:${r.record.id}`) !== r.text);
    const keepIds = rows.map((r) => r.record.id);

    const connection = await this.db().getConnection();
    try {
      await connection.beginTransaction();
      await connection.query(
        `INSERT INTO cfrp_accounts (account_id, created_at, last_seen_at, last_nickname, username, username_lower, pin_hash,
           pin_failures, locked_until, last_login_at, next_character_number, last_character_id, online_character_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE last_seen_at = VALUES(last_seen_at), last_nickname = VALUES(last_nickname),
           username = VALUES(username), username_lower = VALUES(username_lower), pin_hash = VALUES(pin_hash),
           pin_failures = VALUES(pin_failures), locked_until = VALUES(locked_until), last_login_at = VALUES(last_login_at),
           next_character_number = VALUES(next_character_number), last_character_id = VALUES(last_character_id),
           online_character_id = VALUES(online_character_id)`,
        [
          id,
          account.createdAt,
          account.lastSeenAt,
          account.lastNickname.slice(0, 64),
          account.username,
          account.username?.toLowerCase() ?? null,
          account.pinHash,
          account.pinFailures,
          account.lockedUntil,
          account.lastLoginAt,
          account.nextCharacterNumber,
          account.lastCharacterId,
          account.onlineCharacterId,
        ],
      );
      if (changed.length > 0) {
        const values: unknown[] = [];
        const tuples: string[] = [];
        for (const { record, deletedAt, text } of changed) {
          tuples.push("(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
          const career = careerColumns(record);
          values.push(
            id,
            record.id,
            record.characterName,
            deletedAt === null ? record.characterName.toLowerCase() : null,
            record.faction,
            record.rank,
            record.character?.level ?? 1,
            career.career,
            career.level,
            career.xp,
            career.master ? 1 : 0,
            record.createdAt,
            record.lastPlayedAt,
            deletedAt,
            text,
          );
        }
        await connection.query(
          `INSERT INTO cfrp_characters (account_id, character_id, name, name_lower, faction, faction_rank, level, career, career_level, career_xp, career_master, created_at, last_played_at, deleted_at, data)
           VALUES ${tuples.join(", ")}
           ON DUPLICATE KEY UPDATE name = VALUES(name), name_lower = VALUES(name_lower), faction = VALUES(faction),
             faction_rank = VALUES(faction_rank), level = VALUES(level), career = VALUES(career), career_level = VALUES(career_level),
             career_xp = VALUES(career_xp), career_master = VALUES(career_master), last_played_at = VALUES(last_played_at),
             deleted_at = VALUES(deleted_at), data = VALUES(data)`,
          values,
        );
      }
      // Characters pushed out of the archive (more than archiveLimit deletions) go for good.
      await connection.query(
        `DELETE FROM cfrp_characters WHERE account_id = ? ${keepIds.length > 0 ? "AND character_id NOT IN (?)" : ""}`,
        keepIds.length > 0 ? [id, keepIds] : [id],
      );
      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
    for (const { record, deletedAt, text } of changed) {
      if (deletedAt === null) this.written.set(`${id}:${record.id}`, text);
      else this.written.delete(`${id}:${record.id}`);
    }
  }

  async saveWorld(_world: WorldData, changes: WorldChanges): Promise<void> {
    const connection = await this.db().getConnection();
    try {
      await connection.beginTransaction();
      for (const [key, bounty] of changes.bounties) {
        if (bounty === null) {
          await connection.query("DELETE FROM cfrp_bounties WHERE character_key = ?", [key]);
        } else {
          await connection.query(
            `INSERT INTO cfrp_bounties (character_key, target_name, amount, escrow, reasons, updated_at) VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE target_name = VALUES(target_name), amount = VALUES(amount), escrow = VALUES(escrow),
               reasons = VALUES(reasons), updated_at = VALUES(updated_at)`,
            [key, bounty.targetName.slice(0, 64), bounty.amount, bounty.escrow, JSON.stringify(bounty.reasons), bounty.updatedAt],
          );
        }
      }
      for (const [key, quantity] of changes.vendorStock) {
        const [vendorId, itemKey] = key.split(":") as [string, string];
        if (quantity === null) await connection.query("DELETE FROM cfrp_vendor_stock WHERE vendor_id = ? AND item_key = ?", [vendorId, itemKey]);
        else {
          await connection.query(
            `INSERT INTO cfrp_vendor_stock (vendor_id, item_key, quantity, updated_at) VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE quantity = VALUES(quantity), updated_at = VALUES(updated_at)`,
            [vendorId, itemKey, quantity, Date.now()],
          );
        }
      }
      for (const [key, doc] of changes.docs) {
        const [kind, docId] = key.split("\u0000") as [string, string];
        if (doc === null) await connection.query("DELETE FROM cfrp_documents WHERE kind = ? AND doc_id = ?", [kind, docId]);
        else {
          const json = JSON.stringify(doc);
          // One oversized document must never block the whole world save (it used to retry forever).
          if (utf8Length(json) > this.maxDocBytes()) {
            console.error(`[cfrp] document ${kind}/${docId} is ${Math.round(json.length / 1024)} KB, over the safe write size (${Math.round(this.maxDocBytes() / 1024)} KB); NOT saved, everything else is.`);
            continue;
          }
          await connection.query(
            `INSERT INTO cfrp_documents (kind, doc_id, data, updated_at) VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)`,
            [kind, docId, json, Date.now()],
          );
        }
      }
      for (const [gangId, gang] of changes.gangs) {
        if (gang === null) await connection.query("DELETE FROM cfrp_gangs WHERE gang_id = ?", [gangId]);
        else {
          await connection.query(
            `INSERT INTO cfrp_gangs (gang_id, name, tag, bank, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE name = VALUES(name), tag = VALUES(tag), bank = VALUES(bank), data = VALUES(data), updated_at = VALUES(updated_at)`,
            [gangId, gang.name.slice(0, 32), gang.tag.slice(0, 8), gang.bank, JSON.stringify(gang), Date.now()],
          );
        }
      }
      for (const [safeId, readyAt] of changes.heistCooldowns) {
        if (readyAt === null) await connection.query("DELETE FROM cfrp_heist_cooldowns WHERE safe_id = ?", [safeId]);
        else {
          await connection.query(
            "INSERT INTO cfrp_heist_cooldowns (safe_id, ready_at) VALUES (?, ?) ON DUPLICATE KEY UPDATE ready_at = VALUES(ready_at)",
            [safeId, readyAt],
          );
        }
      }
      for (const [discordId, accountIds] of changes.ownerBindings) {
        await connection.query("DELETE FROM cfrp_owner_bindings WHERE discord_id = ?", [discordId]);
        for (const accountId of accountIds) {
          await connection.query("INSERT INTO cfrp_owner_bindings (discord_id, account_id) VALUES (?, ?)", [discordId, accountId]);
        }
      }
      for (const [accountId, ban] of changes.bans) {
        if (ban === null) await connection.query("DELETE FROM cfrp_bans WHERE account_id = ?", [accountId]);
        else {
          await connection.query(
            `INSERT INTO cfrp_bans (account_id, reason, banned_by, banned_at) VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE reason = VALUES(reason), banned_by = VALUES(banned_by), banned_at = VALUES(banned_at)`,
            [accountId, ban.reason.slice(0, 255), ban.by.slice(0, 64), ban.at],
          );
        }
      }
      for (const [key, location] of changes.locations) {
        if (location === null) await connection.query("DELETE FROM cfrp_locations WHERE location_key = ?", [key]);
        else {
          await connection.query(
            "INSERT INTO cfrp_locations (location_key, data) VALUES (?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data)",
            [key, JSON.stringify(location)],
          );
        }
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }

  async listCharacterNames(): Promise<{ name: string; key: string }[]> {
    const rows = rowsOf(await this.db().query("SELECT account_id, character_id, name FROM cfrp_characters WHERE deleted_at IS NULL ORDER BY created_at"));
    return rows.map((r) => ({ name: String(r["name"]), key: `${String(r["account_id"])}:${String(r["character_id"])}` }));
  }

  async listUsernames(): Promise<{ username: string; accountId: string }[]> {
    const rows = rowsOf(await this.db().query("SELECT account_id, username FROM cfrp_accounts WHERE username IS NOT NULL ORDER BY created_at"));
    return rows.map((r) => ({ username: String(r["username"]), accountId: String(r["account_id"]) }));
  }

  async accountExists(accountId: string): Promise<boolean> {
    return rowsOf(await this.db().query("SELECT 1 FROM cfrp_accounts WHERE account_id = ?", [accountId.toLowerCase()])).length > 0;
  }

  async characterExists(accountId: string, characterId: string): Promise<boolean> {
    const rows = await this.db().query("SELECT 1 FROM cfrp_characters WHERE account_id = ? AND character_id = ? AND deleted_at IS NULL", [accountId.toLowerCase(), characterId]);
    return rowsOf(rows).length > 0;
  }

  async countAccounts(): Promise<number> {
    return numberOf(rowsOf(await this.db().query("SELECT COUNT(*) AS n FROM cfrp_accounts"))[0]?.["n"]);
  }

  async careerLeaders(career: string, limit: number): Promise<CareerLeader[]> {
    const rows = rowsOf(
      await this.db().query(
        `SELECT account_id, character_id, name, career_level, career_xp, career_master FROM cfrp_characters
         WHERE deleted_at IS NULL AND career = ? ORDER BY career_level DESC, career_xp DESC LIMIT ?`,
        [career, Math.max(1, Math.min(100, Math.floor(limit)))],
      ),
    );
    return rows.map((r) => ({
      key: `${String(r["account_id"])}:${String(r["character_id"])}`,
      name: String(r["name"]),
      level: numberOf(r["career_level"]),
      xp: numberOf(r["career_xp"]),
      master: numberOf(r["career_master"]) === 1,
    }));
  }

  audit(at: Date, category: string, message: string): void {
    if (this.auditQueue.length >= AUDIT.maxQueue) {
      // The database is not keeping up: keep the line on disk rather than growing memory.
      appendAuditFile(at, category, message);
      return;
    }
    this.auditQueue.push([at, category.slice(0, 32), message.slice(0, AUDIT.maxMessage)]);
    if (this.auditQueue.length >= AUDIT_BATCH) void this.flushAudit();
    else if (!this.auditTimer) this.auditTimer = setTimeout(() => void this.flushAudit(), AUDIT_FLUSH_MS);
  }

  private flushAudit(): Promise<void> {
    if (this.auditTimer) clearTimeout(this.auditTimer);
    this.auditTimer = null;
    const batch = this.auditQueue.splice(0, this.auditQueue.length);
    if (batch.length === 0 || !this.pool) return this.auditWriting;
    const pool = this.pool;
    this.auditWriting = this.auditWriting.then(async () => {
      try {
        await pool.query(
          `INSERT INTO cfrp_audit_log (logged_at, category, message) VALUES ${batch.map(() => "(?, ?, ?)").join(", ")}`,
          batch.flat(),
        );
      } catch (error) {
        // Never lose an audit line: fall back to the file log.
        console.error(`[cfrp] audit insert failed, writing ${batch.length} line(s) to disk: ${String(error)}`);
        for (const [at, category, message] of batch) appendAuditFile(at, category, message);
      }
    });
    return this.auditWriting;
  }

  async flush(): Promise<void> {
    await this.flushAudit();
  }

  /** Old rows go in chunks of AUDIT.pruneChunk, oldest first, so the table never locks for long. */
  async pruneAudit(): Promise<number> {
    const pool = this.pool;
    if (!pool) return 0;
    const tiers: { where: string; params: unknown[]; days: number }[] = [];
    const listed = [...AUDIT.long, ...AUDIT.economy, ...AUDIT.short];
    const inList = (cats: readonly string[]) => `category IN (${cats.map(() => "?").join(", ")})`;
    if (AUDIT.longDays > 0) tiers.push({ where: inList(AUDIT.long), params: [...AUDIT.long], days: AUDIT.longDays });
    if (AUDIT.economyDays > 0) tiers.push({ where: inList(AUDIT.economy), params: [...AUDIT.economy], days: AUDIT.economyDays });
    if (AUDIT.shortDays > 0) tiers.push({ where: inList(AUDIT.short), params: [...AUDIT.short], days: AUDIT.shortDays });
    if (AUDIT.defaultDays > 0) tiers.push({ where: `NOT ${inList(listed)}`, params: [...listed], days: AUDIT.defaultDays });
    let removed = 0;
    let chunks = 0;
    for (const tier of tiers) {
      const cutoff = new Date(Date.now() - tier.days * 86_400_000);
      while (chunks < AUDIT.pruneMaxChunks) {
        chunks++;
        const result = (await pool.query(
          `DELETE FROM cfrp_audit_log WHERE logged_at < ? AND ${tier.where} ORDER BY logged_at LIMIT ${Math.max(1, Math.floor(AUDIT.pruneChunk))}`,
          [cutoff, ...tier.params],
        )) as unknown as [{ affectedRows?: number }];
        const n = Number(result?.[0]?.affectedRows ?? 0);
        removed += n;
        if (n < AUDIT.pruneChunk) break;
        await new Promise((r) => setTimeout(r, 250)); // let game writes through between chunks
      }
    }
    return removed;
  }

  async close(): Promise<void> {
    await this.flush();
    const pool = this.pool;
    this.pool = null;
    if (pool) await pool.end();
  }
}

// ---------------------------------------------------------------------------------------------
// JSON files
// ---------------------------------------------------------------------------------------------

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(temp, file);
}

function readJson(file: string): unknown {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
}

function appendAuditFile(at: Date, category: string, message: string): void {
  try {
    const dir = path.join(DATA_DIR, "audit");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${at.toISOString().slice(0, 10)}.log`), `${at.toISOString()} [${category}] ${message}\n`, "utf8");
  } catch (error) {
    console.error(`[cfrp] audit write failed: ${String(error)} | [${category}] ${message}`);
  }
}

const ACCOUNT_FILE = /^[0-9a-f]{32}\.json$/i;

export class JsonStore implements Store {
  readonly kind = "json" as const;
  readonly describe: string;
  private readonly accountsDir: string;
  private readonly worldFile: string;

  constructor(dir: string) {
    this.describe = `JSON files in ${dir}`;
    this.accountsDir = path.join(dir, "accounts");
    this.worldFile = path.join(dir, "world.json");
  }

  async open(): Promise<void> {
    fs.mkdirSync(this.accountsDir, { recursive: true });
  }

  private accountFile(accountId: string): string {
    return path.join(this.accountsDir, `${accountId.toLowerCase()}.json`);
  }

  async loadWorld(): Promise<unknown> {
    try {
      return readJson(this.worldFile);
    } catch (error) {
      console.error(`[cfrp] world.json unreadable, keeping it aside: ${String(error)}`);
      try {
        fs.renameSync(this.worldFile, `${this.worldFile}.corrupt-${Date.now()}`);
      } catch {
        /* nothing to move */
      }
      return null;
    }
  }

  async loadAccount(accountId: string): Promise<unknown> {
    const file = this.accountFile(accountId);
    let raw: unknown;
    try {
      raw = readJson(file);
    } catch (error) {
      // An unreadable file is kept aside, never overwritten blindly.
      console.error(`[cfrp] account ${accountId} unreadable, keeping it aside: ${String(error)}`);
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* nothing to move */
      }
      return null;
    }
    // Keep the pre-upgrade file next to the new one the first time a v1 account is converted.
    if (typeof raw === "object" && raw !== null && !Array.isArray((raw as Record<string, unknown>)["characters"])) {
      if (!fs.existsSync(`${file}.v1-backup`)) fs.writeFileSync(`${file}.v1-backup`, JSON.stringify(raw, null, 2), "utf8");
    }
    return raw;
  }

  /** Every account id with a file here (the importer walks these). */
  listAccountIds(): string[] {
    try {
      return fs.readdirSync(this.accountsDir).filter((name) => ACCOUNT_FILE.test(name)).map((name) => name.slice(0, 32).toLowerCase());
    } catch {
      return [];
    }
  }

  /** Reads an account without side effects (no v1 backup written). */
  readAccountRaw(accountId: string): unknown {
    return readJson(this.accountFile(accountId));
  }

  async saveAccount(account: AccountRecord): Promise<void> {
    writeJsonAtomic(this.accountFile(account.accountId), account);
  }

  async saveWorld(world: WorldData): Promise<void> {
    writeJsonAtomic(this.worldFile, world);
  }

  async listCharacterNames(): Promise<{ name: string; key: string }[]> {
    const out: { name: string; key: string }[] = [];
    for (const accountId of this.listAccountIds()) {
      let raw: unknown;
      try {
        raw = this.readAccountRaw(accountId);
      } catch {
        continue;
      }
      if (typeof raw !== "object" || raw === null) continue;
      const record = raw as Record<string, unknown>;
      if (Array.isArray(record["characters"])) {
        for (const c of record["characters"]) {
          if (typeof c === "object" && c !== null && typeof (c as Record<string, unknown>)["characterName"] === "string") {
            out.push({ name: String((c as Record<string, unknown>)["characterName"]), key: `${accountId}:${String((c as Record<string, unknown>)["id"])}` });
          }
        }
      } else if (typeof record["characterName"] === "string") {
        out.push({ name: record["characterName"], key: `${accountId}:c1` }); // v1: becomes c1
      }
    }
    return out;
  }

  async listUsernames(): Promise<{ username: string; accountId: string }[]> {
    const out: { username: string; accountId: string }[] = [];
    for (const accountId of this.listAccountIds()) {
      try {
        const raw = this.readAccountRaw(accountId);
        const username = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["username"] : null;
        if (typeof username === "string" && username.length > 0) out.push({ username, accountId });
      } catch {
        /* unreadable: skipped */
      }
    }
    return out;
  }

  async accountExists(accountId: string): Promise<boolean> {
    return fs.existsSync(this.accountFile(accountId));
  }

  async characterExists(accountId: string, characterId: string): Promise<boolean> {
    try {
      const raw = this.readAccountRaw(accountId) as { characters?: { id?: unknown }[] } | null;
      if (!raw) return false;
      if (!Array.isArray(raw.characters)) return characterId === "c1"; // a v1 file holds one character
      return raw.characters.some((c) => c && c.id === characterId);
    } catch {
      return false;
    }
  }

  async careerLeaders(career: string, limit: number): Promise<CareerLeader[]> {
    const out: CareerLeader[] = [];
    for (const accountId of this.listAccountIds()) {
      try {
        const raw = this.readAccountRaw(accountId) as { characters?: unknown };
        if (!Array.isArray(raw?.characters)) continue;
        for (const c of raw.characters as Record<string, unknown>[]) {
          const careerRaw = c?.["career"] as { active?: unknown; paths?: Record<string, { level?: unknown; xp?: unknown; master?: unknown }> } | undefined;
          if (!careerRaw || careerRaw.active !== career) continue;
          const path = careerRaw.paths?.[career];
          out.push({
            key: `${accountId}:${String(c["id"])}`,
            name: String(c["characterName"] ?? "?"),
            level: numberOf(path?.level),
            xp: numberOf(path?.xp),
            master: path?.master === true,
          });
        }
      } catch {
        /* unreadable: skipped */
      }
    }
    out.sort((a, b) => b.level - a.level || b.xp - a.xp);
    return out.slice(0, limit);
  }

  async countAccounts(): Promise<number> {
    return this.listAccountIds().length;
  }

  audit(at: Date, category: string, message: string): void {
    appendAuditFile(at, category, message.slice(0, AUDIT.maxMessage));
  }

  /** Day files mix categories, so they go once past the longest retention. */
  async pruneAudit(): Promise<number> {
    const days = Math.max(AUDIT.longDays, AUDIT.economyDays, AUDIT.shortDays, AUDIT.defaultDays);
    if (days <= 0 || ([AUDIT.longDays, AUDIT.economyDays, AUDIT.shortDays, AUDIT.defaultDays] as number[]).includes(0)) return 0;
    const dir = path.join(DATA_DIR, "audit");
    if (!fs.existsSync(dir)) return 0;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    let removed = 0;
    for (const file of fs.readdirSync(dir)) {
      const m = /^(\d{4}-\d{2}-\d{2})\.log$/.exec(file);
      if (m && m[1]! < cutoff) {
        fs.unlinkSync(path.join(dir, file));
        removed++;
      }
    }
    return removed;
  }

  async flush(): Promise<void> {
    /* every write is synchronous */
  }

  async close(): Promise<void> {
    /* nothing to close */
  }
}
