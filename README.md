# Commonwealth Frontier RP

A roleplay gamemode for Fallout Multiplayer (`fallout.mp`), built for **Derivative Gaming**.
It compiles against `@falloutmp/types` **0.5.2**, so pin your server to that release.

## Install

```sh
cd fmp-resources/commonwealth-rp
npm install          # also installs mysql2, which the server loads at run time
npm run build        # compiles server and client, then bundles the client into dist/client/bundle.js
```

### Game data folder (needed for NPCs)

Traders, fences and pack animals need the server to read Fallout 4's own `Data` folder, which a
release can't ship. Set it in `server.json` next to `FMPServer`, then restart the server:

```json
"mod": {
  "game_data_path": "C:/Program Files (x86)/Steam/steamapps/common/Fallout 4/Data"
}
```

Use the path of your own Fallout 4 `Data` folder (forward slashes work on Windows). That folder
must hold **Fallout4.esm** next to the DLC `.esm` files: the server log's `[GameData]` lines should
list `Fallout4.esm (load index 00, ...)` first. Without it every base-game form ID shifts and
nothing from the base game resolves (NPCs, SPECIAL names, Diamond City); the gamemode logs
`FALLOUT4.ESM IS MISSING` at start when it spots this. On a Linux host,
copy the game's `Data` folder there and point at that copy. Without it the server logs
`[Npcs] No game Data folder: set "game_data_path" in server.json. NPCs are not synced`, and this
gamemode logs the same fix a few seconds after start and spawns no NPCs. Everything else still works.

`CFRP_NPC_SPAWNS` (environment variable) overrides spawning: `auto` (default: spawn only when the
data folder is readable), `on` (always try) or `off` (never). The default lives in `NPC_SPAWNS` in
`shared/config.ts`.

### Troubleshooting a failed join

The server log shows each step of a join: `join: <name> is connecting`, `accepted`, `connected,
loading account`, `account loaded`, `is in the world (playerReady)`, `character loaded in game`, and
`disconnected during join (...)` if they drop before picking a character. Every kick and refusal
logs `join: kicking` or `join: refused` with the reason. If a player is dropped with none of those
lines, the problem is in their game: send the newest file in `logs/` next to `FMPLauncher.exe`.

### Database (MySQL 8 or MariaDB 10.5+)

For a full server (150-200 players), saves go to MySQL. Create a database and a user:

```sql
CREATE DATABASE commonwealth_rp CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'cfrp'@'%' IDENTIFIED BY 'pick-a-long-password';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON commonwealth_rp.* TO 'cfrp'@'%';
```

Then tell the server where it is, with environment variables or a `mysql.json` file (below):

| Variable | Default | |
| --- | --- | --- |
| `CFRP_DB_HOST` | (none) | Setting this turns MySQL on |
| `CFRP_DB_PORT` | `3306` | |
| `CFRP_DB_USER` | `cfrp` | |
| `CFRP_DB_PASSWORD` | (empty) | |
| `CFRP_DB_NAME` | `commonwealth_rp` | |
| `CFRP_DB_POOL` | `10` | Pooled connections (10 is plenty for 200 players) |

If your host can't set environment variables, put the same settings in a `mysql.json` file
instead. The easiest place is inside the resource: copy `sql/mysql.example.json` to
`sql/mysql.json` and fill it in:
`{"host": "127.0.0.1", "port": 3306, "user": "cfrp", "password": "...", "database": "commonwealth_rp", "pool": 10}`.

The server looks in this order, and the first one found wins: the `CFRP_DB_*` environment
variables, `<server cwd>/fmp-data/commonwealth-rp/mysql.json`, then `commonwealth-rp/sql/mysql.json`.
The start-up log names the file it used. `sql/mysql.json` is read only by the server: it is not in
the client file list in `package.json` (`mafiahub.files`, which lists only `ui/` files), so it is
never sent to players. Keep it out of anything you share or commit (`.gitignore` already
excludes it), and keep that `files` list to `ui/` paths when you change it.

The server creates and upgrades its own tables on start (all named `cfrp_*`). `sql/schema.sql`
holds the same schema if you'd rather create them by hand. Until the database answers, the server
keeps retrying and turns joining players away with "still starting up". With no `CFRP_DB_HOST`,
it falls back to JSON files and logs a warning; that's fine for testing on your own.

**Moving existing JSON saves into MySQL.** Do this once, with the game server stopped and the
same `CFRP_DB_*` variables set (or the same `mysql.json` in place):

```sh
npm run import-json -- /path/to/fmp-data/commonwealth-rp --audit
```

It reads the account files and `world.json` and never changes them. Version 1 files are
upgraded on the way in. Accounts already in the database are skipped, unless you add
`--overwrite`. `--audit` also copies the old audit logs (only do that once). `--dry-run` checks
everything without writing anything.

**How saving works.** Nothing in the game waits on the database. Online accounts and the world
state live in memory. Changes are written in the background: dirty accounts every 15 seconds,
plus straight away on disconnect, character switch and creation. Changed world rows (bounties,
bans and so on) are written as they happen, and full character snapshots every 5 minutes. Only
the rows that changed are written. A failed write is kept and retried, and `cfrp-status` shows
the last error. On `resourceStop` everything still pending is written before the pool closes.

**Back up `pin-pepper.key`.** It is in the data folder, or you can set `CFRP_PIN_PEPPER`
instead. It's the secret mixed into every PIN hash. If you lose it, every player has to have
their PIN reset.

Then, in the server console:

```
refresh
ensure commonwealth-rp
cfrp-bind-owner <your server id>   # one time: unlocks staff commands for your account
```

### Login (username and PIN)

Before the character screen, every player logs in. On their first join they pick a username (3-20
letters, numbers or `_`, unique on the server) and a 4-digit PIN. On every later join they type
both again. The login belongs to the player's verified fallout.mp account, so a PIN only works
from the account that set it.

Four digits are weak on their own, so:

- PINs are stored as salted scrypt hashes with the server's secret mixed in.
- 5 wrong tries lock logins for 15 minutes, and reconnecting doesn't reset that.
- PINs like `0000` or `1234` are refused.

Staff can help with `/resetpin <id|username>`, which makes the player pick a new PIN (they keep
their username), and with `/unlocklogin <id|username>`. Both also work from the server console as
`cfrp-reset-pin` and `cfrp-unlock-login`. Tune the rules in `ACCOUNTS` in `shared/config.ts`.

### Who is staff (owner claim code)

Staff are owner accounts, bound by whoever runs the server. Nothing a player's client sends
(Discord ID included, which fallout.mp says is unverified and often empty) can make someone staff.

1. Start the server with no owner yet. The log prints `OWNER CLAIM CODE: XXXXX-XXXXX-XXXXX`, and
   the same code is written to `fmp-data/commonwealth-rp/owner-claim.txt`.
2. Join, log in, and type `/claimowner XXXXX-XXXXX-XXXXX` in chat (it works on the character
   screen too). Your account becomes an owner, the code dies, and the file is deleted.
3. To add another owner later, type `cfrp-owner-code` in the server console for a fresh code.

Wrong codes are logged and rate-limited (5 per account per 10 minutes; 25 in total burns the
code). The binding is saved with the world (MySQL `cfrp_owner_bindings`, or `world.json`).
`cfrp-bind-owner <serverId>` in the console still works too, now without needing a Discord ID,
and `cfrp-unbind-owner <serverId>` removes an owner. Until an owner exists, admin commands say
where to find the code.

### Fixing spots and names from the console

- `cfrp-setloc <key> <x> <y> <z> [dc|cw|0xWORLDSPACE] [heading]`: move any location (e.g.
  `cfrp-setloc spawn.diamondcity -3650 -3150 400 dc`). `cfrp-setloc <key> here <serverId>` uses
  where that player stands. `cfrp-locs [filter]` lists them.
- Every spawn now checks for the floor: the client raycasts under the spot and the server lifts
  the player onto it if they landed below or above it. `/unstuck` in the world does the same.
- `cfrp-char <info|delete|free> <First Last>` and `cfrp-char rename <Old Name> | <New Name>`
  (in game: `/achar ...`, staff only). Delete archives the character and frees the name.
- Don't edit or delete rows in the database while the server runs: a player who is online keeps
  their account in memory and it is written back on the next save. If you deleted a character by
  hand anyway, its name frees itself the next time someone tries to take it, or run
  `cfrp-names-rebuild`.

The resource folder name must stay `commonwealth-rp`. The CEF page is served from
`fw://resources/commonwealth-rp/ui/index.html`, and the name is also checked on `resourceStart`.

## Layout

| Path | What it is |
| --- | --- |
| `package.json` | npm project and `mafiahub` manifest (server/client entry points, UI files) |
| `tsconfig.json` | Solution file: `tsc -b` builds both halves |
| `tsconfig.server.json` | Server program, `types: ["@falloutmp/types/server"]`, emits to `dist/server` |
| `tsconfig.client.json` | Client program, `types: ["@falloutmp/types/client"]`, emits to `dist/client`, then bundled into `dist/client/bundle.js` |
| `scripts/bundle-client.cjs` | Bundles the compiled client into the one file players download |
| `shared/types.ts` | Type-only DTOs and the wire contract (every event name and payload) |
| `shared/config.ts` | Form IDs, the `ECONOMY` dials, `HUD_CUSTOM`, factions, ranks, safe zones, heists, chems, fences, caravans, starter outfits, locations |
| `shared/careers.ts` | The 8 Master Career paths: materials, recipes, work sites, stations, quarry, 100 quests each, perks, career points, themed game perks, Master bonuses |
| `shared/vendors.ts` | Hub traders: catalog, shelves, purses and the vendor economy dials |
| `server/` | `index` (router + lifecycle), `database` (data model, background saves), `storage` (MySQL and JSON backends, schema), `auth` (username + PIN), `players`, `characters` (character screen), `factions` (incl. voice talker relay), `activities`, `medical`, `careers`, `vendors` |
| `server/tools/import-json.ts` | One-time JSON to MySQL importer (`npm run import-json`) |
| `sql/schema.sql` | The MySQL schema, for creating the tables by hand |
| `sql/mysql.example.json` | Template for `sql/mysql.json`, the database settings file (server-only) |
| `client/` | `index` (keys, control locks, radio), `medical` (bleedout), `ui` (CEF bridge, terminal and character screen), `voice` (N key, talking indicator), `quests` (compass and map markers), `hud` (custom HUD, closes the game's barter screen) |
| `ui/` | Pip-Boy terminal, Vault-Tec character screen and HUD: `index.html`, `style.css` (base), `fo4.css` (Fallout 4 skin), `hud.css` (HUD and Trade tab), `app.js`, `fonts/` |

With MySQL, everything is in the `cfrp_*` tables. These are the accounts, characters,
bounties, bans, owner bindings, heist cooldowns, calibrated locations, vendor stock
(`cfrp_vendor_stock`, one row per shelf plus each trader's purse) and the audit log. Careers
live in the character's JSON; `career`, `career_level`, `career_xp` and `career_master` are
copied to columns for `/careertop` and staff queries. Each
character is one row, holding its whole record as JSON plus columns (name, faction, rank, level)
for queries. The data folder still holds `mysql.json` and `pin-pepper.key`.

**Audit log size.** Lines are queued and written in batches (up to 200 per insert, every 2
seconds), and the table is indexed by time and by category. A prune job runs 2 minutes after
start and then every hour, deleting old rows 5,000 at a time with a short pause between chunks,
so the table stays a steady size at any player count. Retention per category (`AUDIT` in
`shared/config.ts`, 0 keeps forever): staff and security (`admin`, `owner`, `auth`, `name`,
`character`, `faction`) 365 days; money and crime (`vendor`, `fence`, `pay`, `gang`, `heist`,
`bounty`, `law`, `crime`, `caravan`, `job`, `chems`) 120 days; high-volume lines (`craft`,
`duty`, `level`, `medical`) 14 days; anything else 45 days. If the database stalls, lines past
20,000 queued go to `audit/<date>.log` on disk instead of filling memory. Without a database the
day files are removed after the longest retention. `cfrp-audit-prune` in the console runs it now.

Without a database (testing), data is written to `<server cwd>/fmp-data/commonwealth-rp/`. You
can override that with the `CFRP_DATA_DIR` environment variable. It holds:

- `accounts/<accountId>.json`: one file per player, keyed by the verified `player.accountId`,
  holding up to 3 characters plus the last 10 deleted ones (kept for staff to restore by hand)
- `world.json`: bounties (per character), the character name registry, heist cooldowns, owner
  bindings, bans and location calibration
- `audit/<date>.log`: money movement, arrests, robberies and admin actions

Every write goes to a temporary file first and is then renamed over the real one, so a crash
can't leave a half-written save.

Files from the first version (one character per account) are upgraded the first time each
player joins: the old character becomes their first slot, and the original file is kept next to
it as `<accountId>.json.v1-backup`. Old bounties move to that character.

## Character screen

Every player starts on a full-screen Vault-Tec registry before they enter the world. While it is
up they are frozen, invisible, unhurtable and muted at `lobby.charselect`.

- **Select.** Up to 3 characters per account (`CHARACTERS.maxPerAccount`). Each card shows the
  name, age, origin, faction and rank, level, caps, any bounty or jail time, SPECIAL and the
  start of the backstory. Deleting needs the name typed out, and is refused for a character with
  a bounty or jail time left, so nobody can delete their way out of a warrant.
- **Create.** Six steps: identity (first and last name, age 16-90, body type), background
  (one of six origins, and Commonwealth Settler or Outlaws as the starting allegiance; the law
  factions recruit in game), a starting outfit that fits the origin (Vault 111 suit, settler
  flannel, drifter gear, raider leathers for Outlaws and so on; equipped on first spawn),
  S.P.E.C.I.A.L. (Fallout 4's own rules: 1-10 per stat, 28 points),
  backstory (40-1200 characters) and a review. Names are unique across the whole server. The
  page checks everything and the server checks it all again.
- **Appearance.** After registration the game's own look editor opens (`openLookEditor`). The
  result is kept with `getAppearance` and put back with `setAppearance` every time that
  character is picked.
- **Enter.** A new character starts at level 1 with no perks, the chosen SPECIAL, the starter
  kit and 150 caps, at the Sanctuary spawn. A returning one gets their saved character and
  position back.
- **Switch.** `/charselect` (or `/logout`) takes the current character out of the world and back
  to the screen. It is refused while downed, cuffed or jailed, and for 30 s after taking damage.

## The HUD

Our own HUD replaces the game's health and AP/ammo meters (the game's compass, crosshair and
prompts stay): a compass ribbon at the top with bearing, game clock and safe-zone tag; a vitals
plate bottom left (big HP readout, segmented HP bar with radiation eating in from the right, AP
strip, DR); status chips (caps, sneaking, safe zone, duty, wanted, restrained, jail); and a weapon
card bottom right (magazine pips, reserve, RELOAD / NO AMMO). Hits flash the screen edge and jolt
the plate; low health pulses it. It steps aside in the Pip-Boy, menus, the terminal and the
character screen. Each reading is fetched on its own, so one the game refuses is left out (logged
once as `HUD: ... unavailable`) instead of breaking the rest; the client log says `HUD: custom HUD
on` and whether the game's meters were hidden, and `HUD FALLBACK` if it ever gives up.

## Cheats and the F5 menu

Players who are not owners have the game console closed as soon as it opens, and the fly camera
and no-collision turned back off within a tenth of a second (except on the character screen,
which holds players that way on purpose). Owners keep all three.

The F5 spawn menu is not part of this gamemode or the fallout.mp API. The release's demo resource
`fmp-asset-demo` runs next to it on a fresh server: delete that folder from `fmp-resources/` (or
type `stop fmp-asset-demo` in the server console) on a live server. If F5 still does something
after that, it comes from the fallout.mp client itself.

## Spawning: Diamond City hub

Diamond City is the main hub. New characters appear there, and each character card has a
**SPAWN** choice: **DIAMOND CITY** (default) or **LAST LOCATION** (where that character last logged
off; greyed out until there is one). The choice is remembered per character in the database. Jail
time and a combat-logged bleedout still override it (cell, or the nearest clinic).

The hub spot is `spawn.diamondcity`: just inside the main gate (-3650, -3150, 210) in Diamond
City's own market worldspace, `DiamondCityWorld` `0xF94` (`DIAMOND_CITY_WORLD` in
`shared/config.ts`). The Diamond City traders, clinic, jail, jail release, crafting stations and
safe zone sit around the market plaza (-1330, -210, 165) in the same worldspace. These come from the
server owner and are still estimates per spot; the server logs at start whether its game data knows
that worldspace. `/setloc <key>` where you stand overrides any of them, worldspace included.

Every character gets 30 seconds of spawn protection (unhurtable) on entering the world. Owners have
`/god` to toggle it for themselves while calibrating.

## First-run calibration (important)

Only `spawn.sanctuary` uses measured coordinates, taken from the official fallout.mp tutorials.
Every other location (the character screen's waiting spot, clinics, jail, safe zones, safes,
labs, fences, caravan posts, career work sites `career.node.*` and stations `career.station.*`,
and the hub traders `vendor.*`) is an **estimate**, and the server lists those keys in its log on start. For each one:

1. Walk to the spot in game.
2. Run `/setloc <key>` (admin). `/locs` lists the keys still waiting, `/tploc <key>` takes you
   to one, and `/pos` prints your current coordinates.
3. Run `ensure commonwealth-rp` to rebuild zones, NPCs, labels and markers at the new spots.

## Keys

| Key | Action |
| --- | --- |
| F2 | Terminal: STAT / INTERACT / BOUNTIES / CARAVANS / FENCE / CHEM LAB / CAREER / TRADE / JOBS / GANG / STASH / HOLO / MAP / GUIDE (plus BARTER during a trade, POLICE for lawmen and ADMIN for staff). Esc or F2 closes it, Tab flips pages |
| F1 | The newcomer's guide (opens by itself once, a few seconds after a character's first spawn; the career pick follows when it closes) |
| F10 | Staff: the admin panel |
| T | Open the chat box (replaces the game's old chat and its U key) |
| / | Open the chat with `/` already typed |
| Esc | Close the chat or the terminal |
| TAB | The game's own Pip-Boy (every character keeps the Pip-Boy item; one that lost it gets it back on spawn) |
| ALT (hold) | Third eye: aim at a person, trader or fence (you can still walk and look around); the eye lights up and a game-drawn label names them. Click (or E) for what you can do, and the cursor appears for the menu; 1-9 picks, Esc or letting go of ALT closes. Also job boards, workstations, safes, chem labs, caravan dispatch, stash lockers and room doors. Staff also see every placed prop, sign and billboard (move, turn, picture, debug, delete). |
| Y | Interaction wheel on the player in front of you (or everyone close) |
| G | Use the job here: a job board (opens JOBS, or hands in goods for a supply job), crack a safe, cook at a lab, caravan dispatch, fence, harvest a career work site, field-dress your kill, open your career station; again to stop |
| B (hold) | Transmit on your faction radio channel |
| H (hold 2 s) | While bleeding out, after the 30 s wait: give up and wake at a clinic (same as `/giveup`) |
| N (hold) | Push to talk (fallout.mp proximity voice) |
| ` (backtick, left of 1) | Cycle voice range: whisper, normal, shout (HUD indicator; nearby talkers get a SPEAKING tag). The client tries the game's names for that key and falls back to F7; the console log says which it bound |
| Activate on a trader | Opens the TRADE tab |
| Activate on a player | Opens the interaction wheel; on a downed player, starts a Stimpak revive |
| Activate on a fence | Opens the black market |

## Commands

- **Roleplay:** `/me`, `/do`, `/ooc` (`/o`), `/b`, `/w`, `/s`, `/pay`, `/showid`, `/interact`
- **General:** `/help`, `/id`, `/name`, `/theme`, `/charselect` (`/logout`), `/look` (only when no look is saved)
- **Police station:** `/mdt [name]` (`/pt`, `/records`, `/lookup`), `/armoury` (`/armory`), `/uniform [id|default|none]`; staff `/uniformcheck`, `/armorsearch <words>`
- **Law:** `/duty`, `/cuff`, `/uncuff`, `/frisk`, `/confiscate`, `/arrest`, `/charge`,
  `/bounty`, `/bounties`, `/radio`, `/recruit`, `/promote`, `/demote`, `/dismiss`, `/roster`,
  `/release`
- **Medical:** `/revive`, `/giveup`
- **Activities:** `/crack`, `/cook`, `/caravan`, `/cancel`, `/jobs` (`/board`), `/job [take <id>|quit|turnin|status]`, `/rob`, `/vendors`
- **Gangs:** `/gang`, `/gangs`, `/g <message>`, `/radio gang`; staff `/agang`
- **Guide:** `/guide` (`/tutorial`, `/info`) or F1
- **Everyday:** `/track <name|quest|off>` (MAP tab), `/stash`, `/trade <id>`, `/holo`, `/rooms`, `/rent`, `/room`, `/needs`, `/rest`, `/treat <id>`, `/desc`, `/examine <id>`, `/report [id] <text>`
- **Admin (placing):** `/place`, `/placeghost` (`/pg`), `/editplace` (`/ep`), `/ghost`, `/placements`, `/placepresets`, `/moveplace`, `/rotplace`, `/delplace`, `/billboard` (`/bb`), `/navmesh`
- **Level:** `/level` (`/lvl`, `/xp`)
- **Careers:** `/career` (`/quest`), `/handover <id|name> <material> <count>`,
  `/reshape <id|name> <fee>` and `/reshape accept|decline` (Tailors), `/careertop <career>`
- **Admin:** `/setfaction`, `/setloc`, `/locs`, `/tploc`, `/pos`, `/goto`, `/bring`, `/arevive`,
  `/clearbounty`, `/announce`, `/kick`, `/ban`, `/unban`, `/save`, `/alook`
- **Admin (logins):** `/resetpin`, `/unlocklogin`
- **Admin (careers):** `/acareer <id|name> <op>` with `info`, `set <career>`, `reset [wipe]`,
  `level <0-100>`, `xp set|add <n>`, `quest complete [norewards]`, `quest reset`, `master`,
  `unmaster`, `points [grant|take <n> | reset]`, `perks`, `material <id> <count>`
- **Admin (vendors):** `/avendor <vendor> [info | stock <item> <n> | purse <caps> | reset | respawn]`, `/avendor restock`
- **Anyone:** `/unstuck` closes our screens and hands input back; on the character screen it resends the current step, and during the look step it enters the world with the current look.
- **Admin (god mode):** `/god` toggles being unhurtable.
- **Admin (movement):** `/noclip [speed 1-10]` (`/nc`, `/fly`) flies through walls and floors, unhurtable while on; turning it off checks the floor under you. `/tpm` teleports to your map marker and finds the ground. `/tp <x> <y> <z> [dc|cw|0x<worldspace>]` goes to exact coordinates.
- **Admin (panel):** `/admin` (`/panel`) or F10 opens the ADMIN terminal tab (staff only): every player with health, caps, level and state flags, and buttons for go to, bring, spectate, heal, revive, freeze, clear bounty, give caps, give items, set faction, set level / add XP, kick, ban and PIN reset; your own noclip (with speed), god, TP to marker and heal; time of day, weather and announcements; every location with TP and SET HERE; gangs (info, disband) and traders (info, respawn, restock). Each button runs the matching command through the normal command router, so the server checks staff rights on every click and the audit log records it. Destructive buttons need a second click.
- **Admin (players):** `/heal [id|name]` (full health, rads cleared, limbs mended; yourself without a name), `/freeze <id|name> [on|off]`, `/spectate <id|name>` and `/spectate off` (invisible, flying, back where you were after), `/givecaps <id|name> <amount>` (negative takes), `/giveitem <id|name> <item key or 0xFORM> [count]`, `/players`
- **Admin (world):** `/settime <hour>`, `/setweather <auto|clear|overcast|rain|fog|radstorm|EditorID>`
- **Admin (levels):** `/alevel <id|name> [info | set <1-50> | add <xp>]` (negative add takes XP away)
- **Admin (characters):** `/achar <info|delete|rename|free> <name>` (rename: `/achar rename Old Name | New Name`)
- **Owner:** `/claimowner <code>` (see Who is staff)
- **Admin (NPC test):** `/testnpc [base]` (also says when `game_data_path` is missing) spawns a test NPC beside you with each argument shape in turn, reports OK or FAIL for each in chat, removes the NPCs after 30 seconds, and respawns any missing traders and fences once a shape works. The base defaults to the settler `0x020593` and takes a form ID (`0x...`), a decimal number or an editor ID.
- **Server console:** `cfrp-audit-prune`, `cfrp-owner-code`, `cfrp-setloc`, `cfrp-locs`, `cfrp-char`, `cfrp-names-rebuild`, `cfrp-bind-owner <id>`, `cfrp-unbind-owner <id>`, `cfrp-save`, `cfrp-status`,
  `cfrp-reset-pin <id|username>`, `cfrp-unlock-login <id|username>`,
  `cfrp-career <serverId> <op>` (same ops as `/acareer`), `cfrp-vendor <vendor> <op>` or `cfrp-vendor restock`

Every admin command stays owner-locked (`adminOnly`, accounts bound as owner; see Who is staff).

## How the systems fit together

- **Spawn and save.** Players pick or create a character first (see above). New characters
  spawn at Sanctuary with a starter kit and 150 caps; returning ones get their
  `CharacterDocument`, look and position back once `playerCharacterLoad` has fired.
  Saves happen on disconnect and every 5 minutes. The difficulty (`GAMEPLAY.difficulty`, Normal; not the game's Survival, whose own hunger, thirst and sleep would stack on ours) is applied on every spawn and re-applied every 5 minutes,
  and `playerFastTravel` is always refused.
- **Medical.** A hit that would kill is cut to 0 with `hit.setDamage(0)` (from players and NPCs),
  and the victim goes into the game's own bleedout for 120 s. A Stimpak from someone else gets
  them up. If nobody helps, or if they `/giveup` after 30 s, they wake at the nearest clinic and
  pay: free below Wasteland level 10, then 3 caps per level above it, capped at the clinic's fee
  (Sanctuary 50, Diamond City 80); half that when downed by an NPC or creature (`MEDICAL.clinic*`). Players who disconnect while downed wake at a clinic with a penalty.
- **Law.** Lawmen clock on with `/duty` to get their loadout and police powers. Downing someone
  is assault and adds a bounty automatically (more if the victim is an officer on duty). An
  arrest needs a warrant (a bounty or `/charge`). It jails the suspect for time based on the
  bounty, seizes contraband and pays the officer the escrow plus a share of the bounty.
- **Heists.** Starting a crack trips a silent alarm. Every lawman on duty gets dispatch chat,
  a banner and a private map marker, and the cracker gets a bounty without being told. Each safe
  needs a minimum number of lawmen on duty and has a server-wide cooldown.
- **Police terminal, armoury and uniforms** (`shared/police.ts` dials and catalogues,
  `server/police.ts`, `server/policespots.ts` for the third eye; POLICE tab, shown to lawmen and
  staff). Three stations, `police.diamondcity`, `police.sanctuary` and `police.prydwen` (estimates:
  `/setloc` them), each a terminal, armoury and uniform locker on one spot with a floating label and
  a third-eye menu; any lawman may use any station.
  *Records:* lawmen on duty (anywhere; `POLICE.terminalAtStationOnly` to need a station) and staff
  search any character by name or `#id` and open their file: identity, the live warrant and its
  reasons, past arrests (date, sentence, bounty, charges, officer), every charge (crimes, `/charge`,
  citizen bounties) and notes, incident reports and BOLOs (a BOLO is read out to everyone on duty
  and listed on the front page with the wanted list and who is in jail). Authors remove their own
  notes; `POLICE.supervisorRank` (Sergeant / Knight-Sergeant) and above remove anyone's and see the
  armoury log. Opening a file and filing a note go in the audit log (`law`). Files are documents
  of kind `mdt` (one per character; capped at 30 arrests, 40 charges, 40 notes). History starts
  from this update: older arrests only show in the character's count.
  *Armoury:* on duty at a station, draw by rank from the faction's list in `ARMOURY` (DCS batons,
  10mm, shotguns, combat and hunting rifles; Minutemen laser muskets and rifles; Brotherhood laser
  and plasma guns, a Gatling laser and fusion cores) with a cap per item, and hand back. Off duty
  everything still out is taken back; ammo and Stimpaks used are fine, a weapon or grenade that
  doesn't come back is written in the log as not returned. Leaving the server on duty is put right
  on the next login. The old `/duty` loadout (baton, 10mm, 60 rounds, 2 Stimpaks) still comes too.
  *Uniforms:* `/duty` dresses the officer in their rank's uniform (`UNIFORMS`): DCS the Security
  helmet and DC guard armor (the Chief a military cap instead of the helmet); Minutemen the
  Minuteman outfit and hat (or tricorn), the General the General's uniform and hat; Brotherhood fatigues and
  combat armor, Elder the battlecoat, with the officer uniform (Knight-Sergeant+) and T-60 power
  armor (Knight+) to pick at the locker. Off duty the uniform comes off and the officer's own
  clothes go back on; while it is on, saves keep the civilian outfit as the one to restore. Pieces
  are base-game form IDs checked against Fallout4.esm at start (a warning names any that aren't
  armor); the DC guard and T-60 pieces are found by editor ID in Fallout4.esm, falling back to
  combat armor if the game data can't be read. `/uniformcheck` shows what each uniform resolved to
  and `/armorsearch` finds editor IDs to put in `shared/police.ts`. Power armor puts the officer in
  a new frame where they stand; stepping out (or clocking off) leaves the frame there.
- **Radio.** Pressing B turns on the mic for the length of the press. Everyone tuned to your
  channel hears you as direct radio voice (`Radio.setVoiceDirect`). Out-of-channel players who
  aren't in earshot are muted for that transmission.

- **Master Careers.** After spawning, a new character picks one of eight paths (Salvaging,
  Woodworking, Gunsmithing & Armor, Chemistry, Cooking, Tailoring, Hunting, Mercenary). The pick
  screen shows what each path does, what it makes, its starter kit, its game perk and its
  Master reward; locking in takes a second, explicit confirm and only staff can change it.
  Level = quests completed (0-100). Every 10th quest is a handcrafted milestone; the rest are
  templated. Ranks: Novice, Apprentice (10), Journeyman (25), Adept (50), Expert (75),
  Artisan (90), Master (100, announced server-wide). Progress is kept per path, so a staff
  switch back restores it.
- **Career rewards.** Level points now come from the Wasteland level (below), one per level;
  they are spent in the Careers tab on +1 S.P.E.C.I.A.L. (up to 10) or turned into a perk point
  that opens the game's own perk chart. Characters from before the change keep every point their
  careers had already earned (`points.legacy`, migrated once on load). Each path grants ranks of a real Fallout 4 perk while active (Scrapper, Strong
  Back, Gun Nut, Chemist, Lead Belly, Armorer, Rifleman, Toughness; IDs verified in two
  sources). Ranks the player bought themselves are never taken. Mastery adds a unique bonus and
  +1 to a themed S.P.E.C.I.A.L.
- **Wasteland level** (`shared/levels.ts`, `server/levels.ts`). One overall level per character,
  1-50, separate from careers. XP from active playtime (30 XP per 5 active minutes, +10 on duty,
  +5 with a gang mate within range; a minute only counts if they moved or did something, so AFK
  earns nothing, and jail or bleeding out never counts), board jobs (40 + pay/4), caravans (60),
  heists (80), arrests (80, once per target per hour), revives (30, once per patient per 20 min),
  career quests (25, milestones 150) and founding a gang (100). Level 10 is about 6,300 XP,
  roughly 9 active hours with some jobs mixed in. Unlocks: heists at 5, founding a gang at 10,
  trader stock (10mm pistols 3, hunting rifles 5, combat armor 8, combat rifles 10, fusion cores
  12; selling is never gated). Shown as a strip with an XP bar on the HUD and a card on the STAT
  page; a new level plays a centre-screen banner. `/level` shows it, staff use `/alevel`.
- **Notifications** (`ui/app.js` toasts, `toast()`/`notify()` in `server/players.ts`). Every
  system notice is our own toast: stacked top right, newest first, at most four on screen and the
  rest queued, typed (info, success, warning, danger, money, XP, level, job, gang, law, medical,
  career, staff) with its own icon, accent colour and sound, a drain bar, and repeats counted up
  (×3) instead of stacked. Warnings and failures always take the alert colour. Until the page has
  loaded they fall back to chat and the game's corner messages, so nothing is lost.
- **Quest tracker.** The game's quest log can't be written, so the current quest shows as HUD
  banners and objectives, compass and map markers for its work sites (toggle in the tab), and a
  quest log in the Careers tab.
- **Vendors.** Eight traders in Diamond City, Goodneighbor, Bunker Hill, Sanctuary and the
  Prydwen (Boston Airport), each with real stock per item. Prices rise as a shelf empties (up to
  +50%) and ease when it is full. Traders pay 30% of the price, out of a purse that refills each
  20-minute restock, while caps spent at shelves leave the game. Shelves creep back to a small
  baseline each restock. For the player-supplied economy later: every unit reaches a shelf
  through `supplyVendor(vendor, item, count, source)` in `server/vendors.ts` (which also emits
  the local event `cfrp:vendor:supplied`), and `vendorDemand()` lists what each shelf is short
  of; lower `VENDOR_ECONOMY.baselineRestock` as player supply jobs take over. The game's own
  barter screen is closed when it opens (`HUD_CUSTOM.blockGameBarter`), so prices and stock stay
  the server's.
- **Job boards.** Four boards (Diamond City market, Goodneighbor, Bunker Hill, Sanctuary) offer
  27 jobs in `shared/jobs.ts`, run by `server/jobs.ts`: courier runs and escorts (reach the marker
  in time), patrols and settlement defence, bounties on raiders, ferals, Gunners, super mutants,
  dogs and pests (kills are matched with the career `QUARRY` groups, some only in an area),
  scavenging and supply orders (goods handed in at a board go onto a hub trader's shelf through
  `supplyVendor(..., "supply_job")`), and shifts at a post (gate watch, the radio booth, the
  clinic). Patrols are for lawmen; smuggling and debt collection are shown to outlaws only. One
  job at a time; going down, jail or the clock fails it. Anti-farm: a per-job cooldown per
  character (half of it after a fail or quit, so a bad roll can't be re-rolled), at most 6
  completions in any rolling hour (`JOB_ECONOMY.maxPerHour`), and collect jobs always pay under
  90% of what the goods cost at a trader (checked on start: watch for `JOB BALANCE` in the log).
  Jobs that fit a career give it XP when it is the character's active career. Board and post
  positions are estimates: calibrate `job.board.diamondcity`, `job.patrol.dc_gate`,
  `job.patrol.dc_noodles`, `job.patrol.dc_upper` and `job.post.dc_radio` with `/setloc`.
- **Player gangs.** `shared/gangs.ts` (dials) and `server/gangs.ts`. Players found a gang for
  `GANGS.createCost` (1,500 caps, a sink) with a unique name, 2-4 letter tag and colour. Four
  ranks (Prospect, Member, Lieutenant, Boss; the Boss renames them), up to 20 members, a shared
  bank (Lieutenants withdraw up to 500 a day, the Boss freely; every movement logged), `/g` gang
  chat, a private radio band (`/radio gang`), the tag on nametags and the STAT page, and GANG
  INVITE on the interaction wheel. One gang per character, an hour's wait after leaving, and
  lawmen can't join (`GANGS.allowLawmen`); joining a law faction drops the gang (the Boss's role
  passes to the highest rank). Disbanding returns the bank to the Boss. Saved in the world data
  (MySQL `cfrp_gangs`, migration 4). Commands: `/gang` (opens the GANG tab), `/gang create <TAG>
  <name>`, `invite`, `accept`, `decline`, `leave`, `kick`, `promote`, `demote`, `transfer`,
  `deposit`, `withdraw`, `motto`, `info`, `disband <name>`; `/gangs`; `/g`; staff `/agang <tag>
  [info | disband | bank <caps> | boss <member> | kick <member>]`. Next steps could be turf,
  gang wars and gang jobs.
- **Newcomer's guide.** A GUIDE page in the terminal (`ui/index.html`, plain HTML you can edit):
  welcome, controls, commands, careers, jobs, caps and trade, factions and the law, bleeding out,
  voice and radio, safe zones and the server rules. It opens once per character six seconds
  after their first spawn (`guideSeen` on the character), and F1 or `/guide` reopens it. The
  rules page is a sensible default: change it to your server's own rules.
- **HUD.** `client/hud.ts` hides the game's health and AP/ammo meters and draws its own:
  HP with a radiation segment and damage drain, AP, the weapon in hand with clip and reserve,
  and chips for caps, duty, wanted, restrained, jail and safe zone. The compass, crosshair,
  prompts and enemy health stay native. Set `HUD_CUSTOM.enabled` false for the game's HUD.

## Cuffed pose

Cuffed players are held in a base-game idle animation (replayed every 6 s, stopped when the cuffs come off). The default is the bound-hands captive pose (hands tied behind the back, like raider camps' prisoners), base game only: the best bound/tied-hands or captive idle in Fallout4.esm's idle list (standing loops preferred), else the first of a few known names. The server log says which one with `[cfrp] cuff pose: using ...`. Staff: `/idle search <word>` lists idles, `/idle <name>` tries one on yourself, `/idle stop` ends it, `/cuffpose list` shows the bound-hands / captive idles the game has, `/cuffpose <name>` sets the cuffed pose for everyone (`/cuffpose default` goes back to the automatic bound-hands choice). The Handcuffs junk item can't be attached to a player's hands through the server API, so there's no cuffs prop.

## Billboard storage

Billboard pictures are kept on the server's own disk, not in MySQL:

- `fmp-data/commonwealth-rp/billboards/billboards.json` lists every picture (Imgur link, type, size, file name, when it was fetched).
- `fmp-data/commonwealth-rp/billboards/images/<hash>.png|jpg|gif|webp` holds the pictures themselves.

(`fmp-data/commonwealth-rp` is the data folder; `CFRP_DATA_DIR` moves it.) Which placement shows which picture, and its size and offset, stays with the placement. Back the `billboards` folder up with the rest of the data folder. Pictures stored in MySQL by older builds (document kinds `billboardimg` and `billboardpart`) are moved to the folder at the first start and then deleted from the database; the log says `[cfrp] billboard: moved N picture(s) from MySQL`. Edit `billboards.json` only while the server is stopped.

## Economy

Every new character starts with a Pipe Gun, 40 .38 rounds, 2 stimpaks, 3 purified water, 2 mutfruit and 3 bobby pins, once, on their first spawn.

All dials are in one place: `ECONOMY` in `shared/config.ts` (one multiplier per caps faucet, `jobPay` for the job boards,
plus vendor prices), `VENDOR_ECONOMY` in `shared/vendors.ts`, `JOB_ECONOMY` in `shared/jobs.ts`, and the per-activity numbers
next to each route, safe, recipe and job. Targets, for a server of 150-200 players:

| Activity | Caps per hour (tuned) | Notes |
| --- | --- | --- |
| Career quests, levels 1-20 | about 150-300 | plus materials and crafted goods to sell or trade |
| Career quests, levels 50-100 | about 500-900 | milestones pay 600-1,100 each |
| Duty pay (law factions) | 80-280 | on top of arrest payouts |
| Job boards | about 515-570 (outlaws 560-660) | 45-240 caps per job; 6 an hour at most, per-job cooldowns, simulated per board |
| Caravans, whole chain | about 700 | 70 / 100 / 230 / 360 per route, deposits lost on failure |
| Chems | about 500-900 | inputs are capped by vendor stock; 45-65 s cooks; contraband risk |
| Heists | 150-2,500 per job | server-wide cooldowns and lawmen-on-duty minimums cap the total |
| Mercenary Master | up to about 700 | contract pay capped at 12 caps per kill |
| Selling to vendors | about 60 per player per hour on average | limited by trader purses server-wide |

Price anchors: Stimpak 80, RadAway 65, 10mm pistol 240, hunting rifle 420, combat rifle 780,
combat armor chest 480, Fusion Core 320 (Prydwen markup +25%; Sanctuary and Bunker Hill are a
little cheaper). New characters start with 150 caps. Sinks: vendor purchases, clinic fees, lost
caravan deposits, posted bounties and Tailor reshape fees. There is no buy-low/sell-high loop
between vendors (they pay 30% at most 1.5x, and charge at least about 77%).

### Jobs

Boards: DC = Diamond City market, GN = Goodneighbor, BH = Bunker Hill, SH = Sanctuary.

| Job | Kind | Boards | Pay | ~Min | Cooldown | Who | Career XP |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Mail Run: Sanctuary Hills | delivery | DC | 120 | 14 | 40 min | anyone | - |
| Mail Run: Bunker Hill | delivery | DC, GN | 75 | 8 | 25 min | anyone | - |
| Parcel to Goodneighbor | delivery | DC | 55 | 6 | 20 min | anyone | - |
| Spare Parts to Red Rocket | delivery | BH | 130 | 15 | 40 min | anyone | - |
| Northern Mail Circuit | route | SH | 95 | 11 | 30 min | anyone | - |
| Escort Duty: Trader to Diamond City | delivery | BH | 110 | 10 | 35 min | anyone | - |
| Water for Concord | delivery | SH | 95 | 6 | 30 min | anyone | cooking +20 |
| Diamond City Market Patrol | route | DC | 55 | 5 | 20 min | lawman | - |
| Sanctuary Perimeter Walk | route | SH | 45 | 5 | 20 min | anyone | - |
| Diamond City Gate Watch | hold | DC | 45 | 4 | 20 min | lawman, civilian | - |
| Defend Red Rocket | hold | SH, BH | 80 | 8 | 30 min | anyone | mercenary +30 |
| Bounty: Concord Raiders | hunt | SH, DC | 140 | 12 | 35 min | anyone | mercenary +60 |
| Bounty: Lexington Ferals | hunt | DC, BH | 135 | 12 | 35 min | anyone | mercenary +60 |
| Bounty: Quincy Gunners | hunt | BH | 200 | 18 | 50 min | anyone | mercenary +90 |
| Bounty: Super Mutant Patrol | hunt | DC, GN | 240 | 18 | 50 min | anyone | mercenary +90 |
| Pest Control | hunt | SH, DC, BH | 70 | 8 | 25 min | anyone | hunting +40 |
| Wild Dog Pack | hunt | SH, BH | 90 | 9 | 30 min | anyone | hunting +45 |
| Scrap Drive: Steel | collect | DC, SH | 65 | 6 | 30 min | anyone | salvaging +30 |
| Salvage: Circuitry | collect | BH, DC | 110 | 10 | 40 min | anyone | salvaging +40 |
| Salvage Haul: Fasteners | collect | BH, SH | 85 | 8 | 35 min | anyone | salvaging +35 |
| Clean Water for the Market | collect | DC | 70 | 5 | 30 min | anyone | cooking +20 |
| Clinic Restock | collect | DC, GN | 55 | 5 | 30 min | anyone | chemistry +20 |
| Butcher's Order | collect | SH, GN | 90 | 10 | 35 min | anyone | hunting +35 |
| Diamond City Radio: Night Shift | hold | DC | 55 | 5 | 25 min | anyone | - |
| Medic on Call | hold | DC, SH | 50 | 5 | 25 min | anyone | chemistry +15 |
| Smuggling Run: Jet to Goodneighbor | delivery | GN, BH | 140 | 8 | 45 min | outlaw | - |
| Collect a Debt in Concord | route | GN | 120 | 12 | 40 min | outlaw | - |

## Assumptions to check on a live server

- Career, vendor and outfit form IDs carry a verification note in `shared/config.ts` (`[2]` two
  sources, `[1]` one). Unverified: the sledgehammer ID (a variant exists) and the editor-ID patterns
  used to recognise hunting quarry and mercenary targets.
- Career perks use `setBaseValue` deltas (Carry Weight, Health, Action Points, Master
  S.P.E.C.I.A.L.); check Health behaves on a live character. The Hunter and Mercenary damage
  bonus uses `hit.setDamage`, which can't change a hit the attacker's own game already dealt.
- Fonts (Roboto Condensed, Share Tech Mono) are bundled under the SIL Open Font License; the
  licences are in `ui/fonts/`. Interface sounds are synthesized; no game assets are shipped.

- The server loads `mysql2` with `require` from the resource's own `node_modules`. The
  fallout.mp server is Node.js, and the scripts already use `require("node:fs")`. But I couldn't
  reach the docs to confirm that npm packages load too. If `mysql2` can't load, the log says so
  plainly on start. Tested against MariaDB 10.11 here, and the SQL avoids anything MySQL 8 lacks.

- A player's game only loads the files the manifest lists, so the client is bundled into one
  file: `npm run build` compiles it, then `scripts/bundle-client.cjs` writes `dist/client/bundle.js`,
  the only entry in `clientScripts`. Always build with `npm run build` (plain `tsc -b` skips the
  bundle). Before this, players were refused with "Cannot find module './ui.js'".
- The bleedout image-space editor IDs in `client/medical.ts` are best guesses. The first one
  that exists is used. If none exist, the overlay's red vignette and the camera shake still
  play.
- NPCs spawn through one helper (`spawnNpc` in `server/players.ts`). It rebuilds the arguments
  as `Npc.spawn(base, new Vector3(x, y, z), { heading, space: { worldSpace } | { interiorCell } })`
  and tries each base in a list in turn, logging any refusal and which fallback worked. Bases are
  form IDs, so the server needs no editor-ID lookup. Fences use Raider `0x020749` (one source),
  then `LCharRaider`, then a settler. Only generic bases are used, never unique or quest NPCs. Traders use `WorkshopNPCMale` (confirmed on a live server), then the WorkshopNPC settler `0x020593` (two sources
  agree), then the male and female settlers. The Prydwen quartermaster uses Brotherhood Initiate
  `0x0769FE` (one source), then a settler. All of them are taken out of their own factions and put
  into `PlayerFaction` so they don't attack anyone. To change one, edit `RAIDER_BASES` in
  `shared/config.ts` or `NPC_BASES` in `shared/vendors.ts`.
- Refused fallbacks are quiet unless `CFRP_SPAWN_DEBUG=1`; a spawn that fails on every base is always logged.
- At world ready the server runs an NPC self-test (a placed NPC's own form, `WorkshopNPCMale`,
  `0x20749`, `0x20593`) and logs `npc self-test: OK/FAIL` for each. If all fail,
  Npc.spawn itself is refusing everything on that server build. `/testnpc` shows the same lines.
- NPC spawns wait until the first player is in the world (or 20 seconds after start), then
  missing ones are retried every minute, 10 times. The first refusal logs the full error and the
  argument types once.
- If `Npc.spawn` refuses a call, `spawnNpc` retries the same base with other argument shapes:
  `(base, pos)` with no options, then only `heading`, then only `space`, then a hex-string base,
  then a plain `{x, y, z}` position. The first shape that works is logged
  ("Npc.spawn works with (...)") and used first from then on. Traders and fences that still failed
  are retried every minute, up to 10 times.
- `lobby.charselect` defaults to a spot just east of the Sanctuary spawn. Players there are
  invisible except while they are in the look editor, so move it somewhere quiet with
  `/setloc lobby.charselect`.
- A saved look only fits the server version it was made on (`setAppearance` throws otherwise).
  When that happens the look is cleared, the player still gets in, and `/look` lets them rebuild
  it.
- A brand-new character is reset with `setCharacter` (level 1, no perks, empty inventory) and
  their SPECIAL is also set with `setBaseValue`, in case the document's `values` are ignored.
- Caravan pack animals are off (`packAnimalBase: null`). To turn them on, set an NPC base you
  have checked.

### Base-game quests and guards

- **Story quests are off.** The game's own quests (main story, side quests, "Talk to..." entries) are taken off every player's Pip-Boy and HUD within seconds of appearing. `QUESTS` in `shared/config.ts` turns this off or allows specific quest form IDs. `/questsweep` (admin) runs a sweep right away. fallout.mp can remove quests from a player but cannot stop a quest's own scripts, so a vanilla NPC may still try to hand one out; it is removed again.
- **Guards forgive after you're back up.** Shooting a Diamond City guard gives you crime gold with the city, and the guards hunt you. When you are revived, wake at a clinic, or rejoin, that crime gold is wiped (`VANILLA_CRIME` in `shared/config.ts`). RP law (bounties, arrests) stays the server's own.

### Survival needs (hunger, thirst, energy)

- Three bars on the HUD (FOOD, H2O, NRG), 0 to 100, saved with each character.
- They drain with active play (about 4 h hunger, 2 h 45 m thirst, 5 h energy from full), a fifth as fast while idle, not at all while down, jailed or offline. Sprinting tires faster.
- Food and drink restore them: the table is `NEED_ITEMS` in `shared/config.ts` (form ID to hunger/thirst/energy). Items not in the table don't count.
- Sleep: any bed (+70 energy, 5 min cooldown), or `/rest` standing still for 20 s in a safe zone (+40, 10 min cooldown).
- Under 25: a warning toast. At 5 or below: 3% of max health per minute per empty need, never below 30% of max. Energy at 15 or below: no sprinting.
- Commands: `/needs`, `/rest`. Staff: `/setneeds <player> [all|hunger|thirst|energy] [0-100]`, and the NEEDS row in the admin panel.
- Every rate and threshold is in `NEEDS` in `shared/config.ts`; `enabled: false` turns the whole system off.

### Reports and warnings

- Players: `/report <what happened>`, or `/report <player id> <what happened>` to report someone. 60 s cooldown, at most 3 open per player.
- Every staff member online gets a toast and a chat line at once; staff who join later get a "reports waiting" toast. Open tickets are in the REPORTS card of the admin panel (CLAIM, GO TO, SELECT, CLOSE).
- Staff commands: `/tickets`, `/claim <n>`, `/treply <n> <message>`, `/closeticket <n> [note]`.
- Warnings: `/warn <player> <reason>` (or the WARN row on a selected player in the panel). The player gets a red toast; the warning stays on their account for good. `/warns <player>` lists them, `/delwarn <player> <n>` removes one given in error. The panel shows the latest 10.
- **Warning lock screen:** a warning takes over the player's whole screen (reason, who gave it, which warning it is on the account). They are frozen and unhurtable, and Esc, F2, T and the other keys do nothing until they press ACCEPT, which unlocks after 5 seconds. The time they accepted is saved with the warning and shown in `/warns` and the panel (NOT YET ACCEPTED until then). Warned while offline, or left without accepting: it comes up on their next spawn. It is shown again every 30 s while unaccepted, so a page reload can't lose it; `/delwarn` on the shown one takes it down. `REPORTS.warnLockScreen: false` goes back to the toast.
- Stored in MySQL table `cfrp_documents` (kinds `ticket` and `warns`). Closed tickets are deleted after 30 days. Settings: `REPORTS` in `shared/config.ts`.

### Strangers and introductions

Every character is a **Stranger** to everyone else until they introduce themselves: `/introduce` (everyone within `NAMES.introduceRange`), `/introduce <id>` (one person), INTRODUCE on the interaction wheel, or showing papers (SHOW ID). Who knows whom is kept per character in MySQL (`cfrp_documents`, kind `known`).

- Local chat, whisper, shout, /me and /do over heads, the interaction wheel, trade, examine, radio talker names, revives, robbery and arrest messages, gang invites and the arrivals feed all show "Stranger" to people who don't know the name. Server code puts a name token (`who(session)`) in such text, and `send()` / `chatTo()` swap it per recipient, so each player reads what they know.
- The game's nametag is one text for everyone, so it reads "Stranger" (plus duty, gang and status tags); for players who know someone, their game draws the real name as a line above it.
- Always real: OOC and LOOC (account names), your own name, everything staff see, papers. Members of the same lawman faction, and of the same gang, know each other (`NAMES.factionMembersKnowEachOther`, `NAMES.gangMembersKnowEachOther`). `NAMES.enabled: false` turns it all off. Logs and the audit trail always keep real names.

### Arrivals feed

Small lines in the far top-right corner, above the notice toasts: **NEW SETTLER** (a character entering the world for the first time), **ARRIVED** and **LEFT**. Players see the last name only; staff see the full character name and the server id. Events are batched (1.5 s, at most 4 lines, then "+N more") so a busy server doesn't flood anyone. Lines fade after 9 s. Settings: `FEED` in `shared/config.ts` (`enabled: false` turns it off).

### Personal stash

- One locker per character, shared between every hub locker (`STASH.locations`: `stash.diamondcity`, `stash.sanctuary`). Both spots are estimated until calibrated with `/setloc`; a floating "Stash Locker" label marks each one.
- `/stash` or the STASH tab while standing within 350 units. Store or take 1 or ALL of any stack. Condition, mods and custom names are kept exactly. Worn clothes, the weapon in hand, caps and the Pip-Boy can't be stored.
- Limits: 60 different stacks, 3000 items (`STASH` in `shared/config.ts`). Stored in MySQL (`cfrp_documents`, kind `stash`), and every move goes to the audit log (category `stash`, kept 120 days).

### Player trade (BARTER)

- `/trade <id|name>` next to someone (400 units). They `/trade accept` (or ACCEPT in the BARTER tab, which appears only while a trade is on). `/trade decline`, `/trade cancel`.
- Each side adds items (1 or ALL of a stack, worn gear excluded) and caps. Any change un-readies both. Both press READY, then CONFIRM.
- At the swap the server re-checks that both still carry everything offered, takes it all, then hands it across; if anything fails, all of it goes back. Mods, condition and custom names travel with the item.
- Walking apart, going down, being cuffed or leaving cancels it. Every completed trade is in the audit log (category `trade`). Settings: `TRADE` in `shared/config.ts`.

### Holotape messages

- Every character gets a five-digit holo code the first time they use it (`/holo code`). Anyone with your code can text you, online or offline; unread messages are announced at login.
- The HOLO tab: conversations, an address book (name + code), and a composer. Commands: `/holo` (open), `/holo <code|contact> <text>`, `/holo add <name> <code>`, `/holo del <name>`.
- No signal while down, cuffed or jailed. 300 characters a message, the newest 200 messages kept per character, 60 contacts (`HOLO` in `shared/config.ts`). Stored in MySQL (`cfrp_documents`, kinds `holo` and `holocode`); audit category `holo` (kept 14 days).

### Descriptions

- `/desc <text>` sets what others see (400 characters; `/desc clear` removes it). `/examine <id>` shows a stranger's sex, rough age and description, never their name, and nearby players see you look them over. `/me` and `/do` were already in.

### Rentable rooms

- Six rooms in Diamond City (`ROOMS.list` in `shared/config.ts`: three at the Dugout Inn at 40 caps/day, two market shacks at 60, an Upper Stands suite at 120). Their spots (`room.*`) are estimated: set each with `/setloc room.dugout_1` and so on.
- `/rooms` lists them and who's in. Standing at a free one: `/rent <number> [days]`, paid up front by the real day, at most 14 days ahead. `/room` shows yours, `/room extend <days>` (at the room) adds time, `/unrent` gives it up (no refund). One room per character. A reminder comes at login on the last day.
- Inside your room your stash opens (STASH tab / `/stash`) and `/rest` counts as a bed: +70 energy, 5 min cooldown.
- Staff: `/aroom <n> free`, `/aroom <n> give <player> <days>`. Leases are in MySQL (`cfrp_documents`, kind `room`); payments are audited (category `rent`).

### Rad sickness and diseases

- **Rad Sickness** at 250+ Rads (lifts below 125: RadAway). **Parasites** (8% per raw meat eaten), **Dysentery** (12% per dirty water), **Infected Wound** (15% after being revived or waking at a clinic).
- Effects go through the needs: faster hunger, thirst or tiredness (Rad Sickness: all three). They show as red tags under the needs bars. Diseases wear off after 60-90 minutes of active play.
- Treatment: `/treat <player>` uses one Antiseptic from the medic's pack (anyone can treat; Chemists make Antiseptic-based meds and the clinic trader sells it). `/cure` at a clinic costs 60 caps. Neither touches Rad Sickness: that's RadAway.
- Staff: `/ailment <player> give <id> | clear`, and a CURE button in the panel's NEEDS row. All in `DISEASE` in `shared/config.ts`.

### Placing props and NPCs (staff)

Staff can put props, loose items and NPCs down where they stand. Placements are saved in MySQL (`cfrp_documents`, kind `placement`) and rebuilt on every start, so they survive restarts.

- Admin panel, **PLACE PROPS & NPCS** card: pick a preset and (optionally) a role, add a label, press PLACE HERE. Or type a kind and a form ID / editor ID and press PLACE CUSTOM. The list shows placements nearest you with MOVE HERE, rotate ±45° and DELETE (press twice).
- Commands: `/place <preset> [role] [label]`, `/place <prop|item|npc> <form> [role] [label]`, `/placepresets`, `/placements`, `/moveplace <id>`, `/rotplace <id> <degrees>`, `/delplace <id>`.
- **Roles** are the location keys from `/setloc` (`career.station.*`, `vendor.*`, `stash.*`, `room.*`, ...). Placing with a role also calibrates that location to the spot, like `/setloc`. A `vendor.*` role moves that vendor's NPC there right away; other roles take effect on the next restart. Deleting a placement keeps the calibrated spot.
- **Props** go through the game's workshop system, tied to a workbench reference (`PLACEMENT.workbench`, Sanctuary's by default). The preset editor IDs (`WorkshopCookingStation`, `WorkbenchChemistryA`, ...) are best guesses and not yet checked on a live server: if the game refuses one, you get a message and nothing is saved. Swap in a working form ID in `PLACEMENT.presets`.
- **Loose items** (kind `item`) are a fallback for anything the workshop won't build. Players can't pick them up.
- **NPCs** stand still, can't be hurt or talked to, and show the label as their name. Use form IDs: the Settler preset (`0x20593`) is known to work; the Guard preset uses an editor ID that may not resolve.
- **Every prop in the game:** the server reads every static and movable static (STAT, MSTT) from Fallout4.esm at start (a few seconds, in the background; `[cfrp] prop catalogue: N statics read`). Search it with `/propsearch <words>` (`/ps`, e.g. `/propsearch billboard`, or a form ID) or the SEARCH box on the PLACE card, then PREVIEW or PLACE a result. The preset list also gains Billboard, Poster / wall sign, Standing sign and Chalkboard entries picked from the esm, so their form IDs are always real ones. Without Fallout4.esm (server.json `mod.game_data_path`) these are off.
- Every place, move and delete is audited (category `admin`). Settings live in `PLACEMENT` in `shared/config.ts`.

### Ghost preview for placing (staff)

`/placeghost <preset | sign | prop|item|npc <form>> [role] [label]` (`/pg`), or **PREVIEW** on the admin PLACE card, shows what you're about to place in front of you before anything is saved: a see-through copy of the prop (props with a numeric form ID), an outline box for items and NPCs, an arrow for the facing, and the picture itself for signs. `/editplace <id>` (`/ep`), or **EDIT** on a placement row, does the same for one that's already down, starting where it stands.

| Key | While previewing |
| --- | --- |
| Mouse wheel / Left / Right | Turn 5° (hold Shift for 1°) |
| PageUp / PageDown | Raise / lower 5 (Shift: 1) |
| Up / Down | Push it further away / pull it closer; when pinned, nudge it 10 |
| M | Pin it in place (stop following your aim) / unpin |
| Home / End | Picture bigger / smaller (10%) |
| Insert / Delete | Picture up / down 10 |
| Enter | Place it (or save the edit) |
| Backspace | Cancel |

`/ghost <rot|up|dist|size|picup> <value>`, `/ghost ok` and `/ghost cancel` do the same from chat. The server checks you're staff and that the spot is within `PLACEMENT.ghostMaxDistance` (3,000) of you.

### Bleeding out (how the server keeps it straight)

- The server alone decides who is down. While down you are unhurtable (`setInvulnerable`), so a mob can't finish you off, and your Pip-Boy is closed so a Stimpak of your own can't stand you up on the spot.
- Waking at a clinic (time ran out, `/giveup`, hold H, or dying again while down): you are moved **while still down**, and only get up once you're there. Then you're shielded for 12 s (5 s after a revive). The move is checked and retried if the game dropped it.
- A watchdog checks every 2 s: a body the server has down but which is standing is put back down, and one still down in the game whom the server let up is stood up.
- The bleedout screen shows the countdown, players nearby carrying a Stimpak, the nearest clinic and what it will cost, and the give-up timer. Players nearby with a Stimpak get a message with the distance.

### Waypoints and the guide trail

- **MAP** tab (or `/track` with no name) lists traders, job boards, clinics, stash lockers, workstations, your rented room and your career quest, nearest first. TRACK starts the guide; `/track <name>`, `/track quest` and `/track off` work from chat. The CAREER tab has a TRACK NEAREST STEP button.
- While tracking you get a quest marker on the compass and Pip-Boy map, a readout under the compass with the distance, a line of glowing chevrons on the ground leading the way, and a beacon over the place (a column of light with the name and distance on top, drawn by the game itself so it shows in clips). When it's behind you, an arrow at the edge of your view shows which way to turn. The guide switches off when you arrive (`TRACKING.arriveRadius`).
- The trail follows the game's navmesh and goes through doors and gates (see the navmesh note below). Each chevron is dropped onto the ground and fades when a wall is in the way.
- Targets in Diamond City lead you to the gate first (`gate.diamondcity.outside` / `.inside`, estimated: calibrate with `/setloc`). Targets indoors in another cell can't be led to; you get a message saying where it is.
- Settings: `TRACKING` in `shared/config.ts` (the client mirrors the trail spacing at the top of `client/guide.ts`).

### /me and /do over heads

- `/me` and `/do` float as text above the speaker's head for everyone in range (`RANGES.me` / `RANGES.do`): /me in purple between asterisks, /do in blue. Lines stay up 8 seconds and stack three high, newest nearest the head. Long lines wrap.
- They are drawn by the game itself (see Native world text), so they show in Medal and OBS game-capture clips. Each listener gets their own copy, so names still show as "Stranger" to people who don't know them. In first person your own lines are over your own head, so you don't see them.
- `OVERHEAD.alsoInChat: true` in `shared/config.ts` also prints them in local chat, as before.

### Native world text (shows in Medal / OBS game capture)

Game-capture recorders (Medal.TV, OBS "Game Capture") record the game's own frame. fallout.mp draws the web page (our HUD, menus, chat) outside that frame, so anything on the page is missing from clips. World-anchored things are therefore drawn by the game itself with fallout.mp's `TextLabel` and `Checkpoint` (`server/worldtext.ts`), one copy per player who should see it:

- **Third eye:** while ALT is held, the thing you aim at gets a label on it: `( o )  name`, and what it is with `CLICK OR E`. The eye in the middle of the screen and the pop-up menu stay on the page (nothing the game draws can take clicks), so they still won't be in clips. The client tells the server what the eye is on at most about 6 times a second, and only when it changes.
- **/me and /do** over heads (above).
- **Waypoint beacon:** the column of light and the place name and distance (the chevrons and the edge arrow are still the page's).
- Already game-drawn before this: trader, fence, job board, workstation, safe and lab labels, the rings for jobs, caravans and safes, the bleeding-out label, nametags and the known-name line over them.
- Stays on the page: HUD v2, menus, chat, the eye's centre mark, the ground chevrons, and billboards (pictures can't be game-drawn).
- Tuning: `NATIVE_TEXT` in `shared/config.ts` (heights, colours, line spacing, wrap width). A label holds 127 bytes, so long text is split into one label per line. fallout.mp 0.5.2 can't pick a label's font or size, and labels may show through walls.

### The full arsenal (base game)

Every base-game weapon type and ammo type can be bought somewhere, unlocked by Wasteland level (`VENDOR_ITEM_LEVELS` in `shared/levels.ts`; the level-up screen lists what each level opens):

- **Market Arms (Diamond City):** pistols, SMG, assault rifle, shotguns, basic melee, molotovs, frag grenades and mines, and common ammo.
- **Caravan Trade Post (Bunker Hill):** scavenger guns (railway rifle, Junk Jet, flamer, flare gun, syringer, Broadsider) and their ammo, and improvised melee.
- **Brotherhood Requisitions (Prydwen):** laser guns, heavy weapons (minigun, Gatling laser, missile launcher, Fat Man), Gauss rifle, power fist, super sledge, pulse, plasma and nuke explosives, and fusion cells, 5mm, 2mm EC, missiles and mini nukes.
- **The Rusty Tap back room (Goodneighbor):** exotic weapons: Ripper, Shishkebab, Deathclaw Gauntlet, swords, Grognak's Axe, .44, plasma gun, Gamma gun, Cryolator, Institute laser, Alien Blaster, special grenades, and their ammo.
- **Settler Supply (Sanctuary):** the laser musket and fusion cells.

Not sold: named unique and legendary weapons (quest rewards; staff can still `/give`), faction call-in grenades (artillery smoke, vertibird and synth relay signals, beacons: they only work inside their faction quests), syringer darts (a dozen kinds), and **DLC weapons** (Far Harbor, Nuka-World, Automatron). DLC form IDs depend on the server's plugin load order, so they need a `/give` check on your server first.
- The route tracker follows the game's navmesh, read from Fallout4.esm and cached in `fmp-data/commonwealth-rp/navmesh.bin`. Staff `/navmesh` shows its status. Without the file it falls back to the straight-line trail.

### Chat box

The game's own chat overlay is switched off (`Chat.setUIVisible(false)`) and replaced by the terminal-styled chat in the page (`CHAT_UI.custom` in `shared/config.ts`; false brings the old one back, and it also comes back by itself if the page fails to load or the resource stops).

- **T** opens it, **/** opens it with a slash typed. **Enter** sends, **Esc** closes, **Up/Down** steps through what you typed (or the suggestions), **Tab** completes a command, and **PageUp/PageDown** scrolls.
- It sits centre-left, above the HUD, clear of the game's top-left notifications. Drag the **⠿ MOVE** grip to put it anywhere; the spot is kept per player (as a share of the screen, so it survives a resolution change). Double-click the grip to reset.
- While it's open it keeps the keyboard: clicking inside it returns focus to the input, clicking outside it closes it, and Esc always closes it. Pressing T while it's open gives the keyboard back to it if something took it.
- Tabs: ALL, LOCAL (say, whisper, shout, /me, /do), OOC (/ooc, /b), RADIO, GANG, STAFF (staff only) and SYSTEM, with unread counts. Typing in the OOC or GANG tab sends to that channel without the command.
- Timestamps on every line, colour by channel, 250 lines of scrollback. It fades back after 12 seconds without new lines.
- Typing `/` lists the commands you're allowed to use, with usage and description (sent by the server per player: staff commands only to staff).
- Everything still goes through the server exactly as before (`Chat.send`), so every command and message works unchanged.

### Billboards and picture signs (staff)

Hang any Imgur picture on a placement (a billboard prop, a job board, a wall), or on a bare `/place sign` with no prop: posters, shop signs, job adverts.

- Admin panel PLACE card: paste an Imgur link (optionally W and H). **PLACE SIGN** puts a picture sign where you stand with that picture on it; PLACE HERE, PREVIEW and the search results' PLACE take the picture too. **PIC** on a placement row hangs it on one that's already down. From chat: `/place sign <link> [w h] [label]`. Both `https://i.imgur.com/<id>.png` and the page link `https://imgur.com/<id>` work; albums (`/a/`) and galleries don't. Or: `/billboard <id> <link> [w] [h]`, `/billboard <id> size <w> <h>`, `/billboard <id> offset <up> [forward]`, `/billboard <id> off`. Sizes are game units (a person is about 128 tall). The picture faces the way you were facing when you placed it; `/rotplace` and `/moveplace` take it along.
- How it works: the game can't change a model's texture from a script, so each player's game projects the picture's four corners every frame and the page warps the image onto them in perspective. It fades past about 2,500 units, shows only from the front, and hides when a wall is between you and its centre (checked a few times a second, so a half-hidden sign shows whole or not at all). It sits on top of the game, so a person walking in front of it doesn't cover it.
- Pictures show from both sides (from behind, left and right swap so it still reads the right way round). Big pictures go to players in pieces (one game event carries at most 1 MiB).
- **Not showing?** Stand near it and type `/billboard debug` (or `/billboard debug <id>`). You get toasts from the server (picture stored, size, same area as you, distance) and from your own game (pictures known, HUD showing, image received, blocked by a wall, on screen). The same lines go to the server console as `[cfrp] billboard debug ...`, along with `[cfrp] billboard: ...` lines for every fetch, hang and send.
- Safety: staff only, and only direct `i.imgur.com` links (PNG, JPEG, GIF, WebP, up to 1.5 MB). The **server** downloads the picture once, checks the file really is an image, and keeps it on disk (`billboards/billboards.json` plus the image files, see Billboard storage), so it survives restarts and Imgur takedowns. Players never contact Imgur: they get it from the server the first time they come near. The server needs outbound HTTPS to i.imgur.com. Settings: `BILLBOARDS` in `shared/config.ts`.
