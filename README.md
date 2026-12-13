# Commonwealth Frontier RP

![FalloutMP](https://img.shields.io/badge/FalloutMP-@falloutmp%2Ftypes%200.5.2-green?style=flat-square)
![Database](https://img.shields.io/badge/Database-MySQL%208%20%7C%20MariaDB%2010.5%2B-blue?style=flat-square)
![Built For](https://img.shields.io/badge/Built%20For-Derivative%20Gaming-orange?style=flat-square)

A full-featured roleplay gamemode framework for **Fallout Multiplayer (`fallout.mp`)**, built for **Derivative Gaming** and designed for 150–200 player servers.

> **Version Pin:** This release compiles against `@falloutmp/types` **0.5.2**. Pin your FalloutMP server to that release. The resource folder name **must** remain `commonwealth-rp`.

---

## ✨ Feature Highlights

* **Vault-Tec Character Registry & Auth:** Account-bound username + 4-digit PIN login (salted scrypt + pepper), up to 3 characters per account, 6-step character creation with S.P.E.C.I.A.L. allocation, look editor persistence, and Diamond City / Last Location spawn selection.
* **Custom HUD, Terminal & Chat:** Custom vitals HUD (HP/Rads/AP/DR, weapon clip/reserve, survival needs, status chips), Pip-Boy CEF terminal (`F2`), tabbed draggable chat (`T`), and queued toast notifications.
* **8 Master Careers & Wasteland Levels:** 100 quests per career (including handcrafted milestones every 10 levels), Fallout 4 perk integration, and a separate 1–50 Wasteland Level system that unlocks gear, heists, and gangs.
* **Law Enforcement & MDT:** On-duty loadouts, rank-based uniforms & power armor, faction armouries, full MDT records (warrants, arrests, charges, BOLOs, incident reports), silent heist alarms, and bound-hands cuff poses.
* **Dynamic Economy & Activities:** 8 stock-driven hub traders with dynamic pricing, 27 job board contracts across 4 hubs, caravan routes, chem labs, safe cracking, player gangs with shared banks/radio, personal stashes, secure player-to-player bartering, and rentable Diamond City rooms.
* **Immersion & Survival:** Hunger, thirst, energy, rad sickness, and diseases; server-authoritative bleedout & clinics; Stranger/Introduction name system; holotape messaging; navmesh waypoint trail; and native game-drawn `/me`, `/do`, third-eye labels, and beacons (visible in Medal/OBS Game Capture).
* **Staff Suite & World Building:** Full `F10` Admin Panel, ticket/report system with mandatory-accept warning lock screens, persistent prop/NPC placement with live ghost previews, Fallout4.esm static prop search, and server-cached Imgur billboards.

---

## 🚀 Quick Start & Installation

### 1. Install & Build
Clone or place the resource in `fmp-resources/commonwealth-rp` (the folder name is verified on `resourceStart` and used for CEF paths):

```sh
cd fmp-resources/commonwealth-rp
npm install          # installs dependencies including mysql2 (loaded at runtime)
npm run build        # compiles server & client, then bundles dist/client/bundle.js
```

> **Important:** Always build with `npm run build` rather than plain `tsc -b`. Players only download the bundled `dist/client/bundle.js`.

### 2. Configure Fallout 4 Game Data (Required for NPCs & Prop Search)
Traders, fences, navmesh routing, uniform lookups, and the prop catalogue read directly from Fallout 4's `Data` folder. Add your path to `server.json` next to `FMPServer` and restart:

```json
"mod": {
  "game_data_path": "C:/Program Files (x86)/Steam/steamapps/common/Fallout 4/Data"
}
```

* The folder **must** contain `Fallout4.esm` (listed as load index `00` in `[GameData]` logs) alongside DLC `.esm` files. On Linux hosts, copy the game's `Data` folder over and point to that copy.
* Without it, the server spawns no NPCs and disables the `.esm` prop catalogue (everything else still runs).
* Override NPC spawning with the `CFRP_NPC_SPAWNS` env var (`auto`, `on`, or `off`; defaults to `NPC_SPAWNS` in `shared/config.ts`).

### 3. Database Setup (MySQL 8 / MariaDB 10.5+)
For production servers, create a database and user:

```sql
CREATE DATABASE commonwealth_rp CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'cfrp'@'%' IDENTIFIED BY 'pick-a-long-password';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON commonwealth_rp.* TO 'cfrp'@'%';
```

Configure the connection using **environment variables** or a **`mysql.json`** file:

| Variable | Default | Notes |
| --- | --- | --- |
| `CFRP_DB_HOST` | *(none)* | Setting this enables MySQL |
| `CFRP_DB_PORT` | `3306` | |
| `CFRP_DB_USER` | `cfrp` | |
| `CFRP_DB_PASSWORD` | *(empty)* | |
| `CFRP_DB_NAME` | `commonwealth_rp` | |
| `CFRP_DB_POOL` | `10` | 10 pooled connections comfortably handles 200 players |

**Using `mysql.json` instead:** Copy `sql/mysql.example.json` to `sql/mysql.json` and fill in your credentials. The server checks in this order (first match wins):
1. `CFRP_DB_*` environment variables
2. `<server cwd>/fmp-data/commonwealth-rp/mysql.json`
3. `commonwealth-rp/sql/mysql.json` *(server-only; excluded from client manifest & `.gitignore`)*

* **Auto-migrations:** All `cfrp_*` tables are created and upgraded automatically on start (`sql/schema.sql` is included for manual setup).
* **JSON Fallback:** If `CFRP_DB_HOST` is unset, saves fall back to `<server cwd>/fmp-data/commonwealth-rp/` (override with `CFRP_DATA_DIR`).
* **Migrating JSON to MySQL:** Stop the server, set your DB config, and run:
  ```sh
  npm run import-json -- /path/to/fmp-data/commonwealth-rp --audit
  ```
  *(Supports `--dry-run` and `--overwrite`.)*
* **Back up `pin-pepper.key`:** Located in your data folder (or set via `CFRP_PIN_PEPPER`). Losing it invalidates all existing player PINs.

### 4. Start & Claim Owner
In your server console:

```text
refresh
ensure commonwealth-rp
```

Staff permissions are strictly server-bound (client-sent Discord IDs are never trusted):
1. On first start with no owner, the server logs `OWNER CLAIM CODE: XXXXX-XXXXX-XXXXX` and writes it to `fmp-data/commonwealth-rp/owner-claim.txt`.
2. Join the server, log in, and run `/claimowner XXXXX-XXXXX-XXXXX` in chat. The code and file are destroyed upon use.
3. Generate additional codes later with `cfrp-owner-code` in the server console, or bind directly via `cfrp-bind-owner <serverId>`.

### 5. First-Run Calibration & Demo Cleanup
* **Remove F5 Menu:** Delete `fmp-asset-demo` from `fmp-resources/` (or run `stop fmp-asset-demo`) on live servers.
* **Calibrate Locations:** Only `spawn.sanctuary` uses measured coordinates. All other spots (Diamond City hub `0xF94`, clinics, police stations, safes, labs, fences, job boards, stash lockers, rooms, and career nodes) are estimates logged on startup.
  1. Walk to each spot in-game (use `/locs` to list uncalibrated keys, `/tploc <key>` to jump to one, `/god` for invulnerability).
  2. Run `/setloc <key>` (or `cfrp-setloc <key> here <serverId>` in console).
  3. Run `ensure commonwealth-rp` to rebuild zones, NPCs, labels, and markers.

---

## ⌨️ Controls & Keybinds

| Key | Action |
| --- | --- |
| **F1** | Open the Newcomer's Guide (auto-opens once on a character's first spawn) |
| **F2** | Open Pip-Boy Terminal (`STAT`, `INTERACT`, `BOUNTIES`, `CARAVANS`, `FENCE`, `CHEM LAB`, `CAREER`, `TRADE`, `JOBS`, `GANG`, `STASH`, `HOLO`, `MAP`, `GUIDE`, plus `BARTER`, `POLICE`, `ADMIN`) |
| **F10** | Open Staff Admin Panel *(Owners only)* |
| **T** / **/** | Open custom chat (or open with `/` pre-typed). `Tab` autocompletes, `Esc` closes |
| **TAB** | Native Fallout 4 Pip-Boy |
| **ALT** *(hold)* | **Third Eye:** Aim at players, traders, fences, stations, boards, safes, lockers, doors, or staff placements. Click or press `E` for actions (`1–9` selects) |
| **Y** | Player interaction wheel |
| **G** | Contextual interact (job boards, safe cracking, chem cooking, caravans, fences, career harvesting/stations, field-dressing) |
| **N** *(hold)* | Proximity voice Push-to-Talk |
| **`** *(or F7)* | Cycle voice range (Whisper / Normal / Shout) |
| **B** *(hold)* | Transmit on active faction/gang radio channel |
| **H** *(hold 2s)* | Give up while bleeding out (available after 30s) and wake at nearest clinic |

---

## 🧩 Core Systems Overview

### Characters, Login & Spawning
* **Account Auth:** Players register a unique username (3–20 chars) and 4-digit PIN on first join. Weak PINs (`0000`, `1234`) are blocked, and 5 failed attempts trigger a 15-minute lockout across reconnects.
* **Character Screen:** Up to 3 slots per account. Deleting requires typing the full name and is blocked if the character has an active bounty or jail time.
* **Diamond City Hub:** Players choose between **Diamond City** (default) or **Last Location** on the character card. New spawns receive 30s spawn protection, 150 caps, and a starter kit (Pipe Gun, 40 `.38`, 2 Stimpaks, 3 Purified Water, 2 Mutfruit, 3 Bobby Pins).
* **Zero-Blocking Saves:** Online accounts and world state run in memory. Dirty accounts flush every 15s (and immediately on disconnect/switch), with full snapshots every 5 minutes and graceful flushing on `resourceStop`.

### Law, MDT, Armoury & Uniforms
* **Three Stations:** Diamond City (`police.diamondcity`), Sanctuary (`police.sanctuary`), and Prydwen (`police.prydwen`) each host a terminal, armoury, and uniform locker.
* **MDT (`POLICE` tab):** Search any character by name or `#id` for live warrants, arrest history, charges, incident reports, and server-wide duty BOLOs. Supervisors (Sergeant / Knight-Sergeant+) manage notes and view armoury logs.
* **Armoury & Uniforms:** Rank-gated faction gear (DCS, Minutemen, Brotherhood — including T-60 Power Armor for Knights+) and automatic civilian-outfit restoration when clocking off duty. Unreturned weapons/grenades are logged.
* **Heists & Vanilla Guards:** Safe cracking triggers silent alarms with dispatch markers for on-duty lawmen (requires minimum officers on duty + server-wide cooldown). Vanilla Diamond City guard aggro/crime gold is automatically cleared on revive, clinic wake, or rejoin.

### Master Careers & Wasteland Levels
* **8 Master Paths:** Salvaging, Woodworking, Gunsmithing & Armor, Chemistry, Cooking, Tailoring, Hunting, and Mercenary. Level 0–100 via quests (milestones every 10 levels), granting active Fallout 4 perks (Scrapper, Strong Back, Gun Nut, Chemist, Lead Belly, Armorer, Rifleman, Toughness) and Master bonuses.
* **Wasteland Level (1–50):** Earned from active non-AFK playtime, jobs, caravans, heists, arrests, revives, career quests, and founding gangs. Grants 1 point per level for S.P.E.C.I.A.L. or Fallout 4 Perk Chart points, and unlocks heists (Lv 5), gangs (Lv 10), and higher-tier vendor weaponry.

### Economy, Vendors, Job Boards & Gangs
* **Stock-Driven Vendors:** 8 traders across Diamond City, Goodneighbor, Bunker Hill, Sanctuary, and the Prydwen. Shelves deplete and dynamically adjust prices (up to +50% when low). Traders buy at 30% out of a refilling purse, and player supply jobs feed directly into trader shelves via `supplyVendor()`.
* **Full Base-Game Arsenal:** All standard base-game weapons and ammo are distributed across hub vendors and gated by Wasteland Level (excluding unique/legendary quest rewards, faction call-in grenades, and DLC items).
* **Player Gangs:** Found a gang for 1,500 caps with a unique 2–4 letter tag, custom color, 4 customizable ranks, 20-member cap, shared bank with daily withdrawal limits, `/g` chat, and private `/radio gang` channel.

### Survival, Medical & Immersion
* **Bleedout & Clinics:** Lethal hits drop players into a server-authoritative 120s bleedout (invulnerable, Pip-Boy locked, 2s watchdog sync). Revive with a Stimpak or wake at the nearest clinic (free under Lv 10; capped at 50 caps in Sanctuary / 80 in Diamond City; half price for PvE downs).
* **Needs & Diseases:** Hunger, thirst, and energy drain during active play (restored via `NEED_ITEMS`, beds, or `/rest`). Includes Rad Sickness (250+ Rads), Parasites, Dysentery, and Infected Wounds (treated with Antiseptic `/treat` or clinic `/cure`).
* **Strangers & Social:** Everyone appears as **Stranger** until introduced (`/introduce` or Show ID), with automatic recognition for same-faction lawmen and gang members. Includes 5-digit **Holotape messaging**, **Personal Stash** lockers (60 stacks / 3,000 items), dual-confirm **Barter** trading, **Character Descriptions** (`/desc`, `/examine`), and **Rentable Diamond City Rooms** (with stash access & bed rest).
* **Native World Text & Navmesh Waypoints:** `/me`, `/do`, third-eye target labels, and waypoint beacons are drawn natively via `TextLabel`/`Checkpoint` so they appear in Medal.TV and OBS Game Capture. The `MAP` tab and `/track` route along the Fallout4.esm navmesh (`navmesh.bin`).

### Staff Tools: World Building, Billboards & Moderation
* **Admin Panel (`F10`):** Live player roster with actions (goto, bring, spectate, heal, revive, freeze, clear bounty, give caps/items, faction, level/XP, kick, ban, PIN reset), noclip, god mode, time/weather, announcements, location calibration, gang/vendor controls, and ticket queue.
* **Prop & NPC Placement + Ghost Preview:** Search every `STAT`/`MSTT` in `Fallout4.esm` (`/propsearch`), preview with a live translucent ghost (`/placeghost` or `PREVIEW` — adjust rotation, height, distance, and pin with keyboard/scroll wheel), and save persistently to MySQL.
* **Server-Cached Billboards:** Hang any direct Imgur image (`PNG`, `JPEG`, `GIF`, `WebP`, up to 1.5 MB) on props or standalone `/place sign` markers. Images are fetched once by the server and stored locally in `fmp-data/commonwealth-rp/billboards/` so they survive restarts and external takedowns.
* **Reports & Warning Lock Screen:** Players file `/report` tickets; staff issue persistent account `/warn` records that lock the player's screen until explicitly accepted after a 5-second read timer (re-shown on reconnect if bypassed).

---

## 💰 Economy & Job Boards

Tuned for a 150–200 player server (all multipliers centralized in `ECONOMY`, `VENDOR_ECONOMY`, and `JOB_ECONOMY`):

| Activity | Target Caps / Hr | Notes |
| --- | --- | --- |
| Career Quests (Lv 1–20) | ~150–300 | Plus materials & crafted goods |
| Career Quests (Lv 50–100) | ~500–900 | Milestones pay 600–1,100 each |
| Law Duty Pay | 80–280 | Plus arrest & bounty payouts |
| Job Boards | ~515–570 *(Outlaws 560–660)* | 45–240/job; max 6/hr + per-job cooldowns |
| Caravans (full chain) | ~700 | 70 / 100 / 230 / 360 per route; deposit at risk |
| Chems | ~500–900 | Stock-gated inputs; contraband risk |
| Heists | 150–2,500 / job | Global cooldowns & lawman minimums |
| Mercenary Master | Up to ~700 | Capped at 12 caps/kill |
| Vendor Selling | ~60 avg / player | Capped by server-wide trader purses |

<details>
<summary><strong>📋 View All 27 Job Board Contracts</strong> (DC = Diamond City, GN = Goodneighbor, BH = Bunker Hill, SH = Sanctuary)</summary>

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

</details>

---

## 💻 Commands Reference

<details>
<summary><strong>Player Commands</strong></summary>

* **Roleplay & Social:** `/me`, `/do`, `/ooc` (`/o`), `/b`, `/w`, `/s`, `/pay`, `/showid`, `/interact`, `/introduce [id]`, `/desc <text|clear>`, `/examine <id>`
* **General:** `/help`, `/id`, `/name`, `/theme`, `/charselect` (`/logout`), `/look`, `/unstuck`, `/guide` (`/tutorial`, `/info`), `/level` (`/lvl`, `/xp`), `/report [id] <text>`
* **Everyday & Economy:** `/track <name|quest|off>`, `/stash`, `/trade <id|name|accept|decline|cancel>`, `/holo [code|contact <text>|add|del]`, `/rooms`, `/rent <n> [days]`, `/room [extend <days>]`, `/unrent`, `/vendors`
* **Survival & Medical:** `/needs`, `/rest`, `/revive`, `/giveup`, `/treat <id>`, `/cure`
* **Activities & Careers:** `/crack`, `/cook`, `/caravan`, `/cancel`, `/jobs` (`/board`), `/job [take <id>|quit|turnin|status]`, `/rob`, `/career` (`/quest`), `/handover <id|name> <material> <count>`, `/reshape <id|name> <fee>` (Tailors), `/careertop <career>`
* **Gangs:** `/gang [create|invite|accept|decline|leave|kick|promote|demote|transfer|deposit|withdraw|motto|info|disband]`, `/gangs`, `/g <msg>`, `/radio gang`
* **Law & Police:** `/duty`, `/mdt [name]` (`/pt`, `/records`, `/lookup`), `/armoury` (`/armory`), `/uniform [id|default|none]`, `/cuff`, `/uncuff`, `/frisk`, `/confiscate`, `/arrest`, `/charge`, `/bounty`, `/bounties`, `/radio`, `/recruit`, `/promote`, `/demote`, `/dismiss`, `/roster`, `/release`

</details>

<details>
<summary><strong>Staff & Owner Commands (Owner-Locked)</strong></summary>

* **Admin Panel & Moderation:** `/admin` (`/panel`), `/players`, `/kick`, `/ban`, `/unban`, `/warn <player> <reason>`, `/warns <player>`, `/delwarn <player> <n>`, `/tickets`, `/claim <n>`, `/treply <n> <msg>`, `/closeticket <n> [note]`, `/announce`, `/save`, `/claimowner <code>`
* **Player Management:** `/goto`, `/bring`, `/spectate <id|name|off>`, `/freeze <id|name> [on|off]`, `/heal [id|name]`, `/arevive`, `/setneeds <player> [all|hunger|thirst|energy] [0-100]`, `/ailment <player> <give|clear>`, `/clearbounty`, `/givecaps <id|name> <amount>`, `/giveitem <id|name> <key|0xFORM> [count]`, `/setfaction`, `/alook`, `/resetpin`, `/unlocklogin`, `/achar <info|delete|rename|free> <name>`
* **Movement & World:** `/god`, `/noclip [1-10]` (`/nc`, `/fly`), `/tpm`, `/tp <x> <y> <z> [dc|cw|0xWORLD]`, `/setloc`, `/locs`, `/tploc`, `/pos`, `/settime <hour>`, `/setweather <auto|clear|overcast|rain|fog|radstorm|EditorID>`, `/questsweep`, `/navmesh`
* **World Building & Billboards:** `/place`, `/placeghost` (`/pg`), `/editplace` (`/ep`), `/ghost <rot|up|dist|size|picup|ok|cancel>`, `/placements`, `/placepresets`, `/propsearch` (`/ps`), `/moveplace`, `/rotplace`, `/delplace`, `/billboard` (`/bb`) [including `/billboard debug`]
* **Systems & Debugging:** `/alevel`, `/acareer`, `/avendor`, `/agang`, `/aroom`, `/uniformcheck`, `/armorsearch <words>`, `/idle <search|name|stop>`, `/cuffpose <list|name|default>`, `/testnpc [base]`
* **Server Console:** `cfrp-status`, `cfrp-save`, `cfrp-owner-code`, `cfrp-bind-owner <id>`, `cfrp-unbind-owner <id>`, `cfrp-setloc`, `cfrp-locs`, `cfrp-char`, `cfrp-names-rebuild`, `cfrp-reset-pin`, `cfrp-unlock-login`, `cfrp-career`, `cfrp-vendor`, `cfrp-audit-prune`

</details>

---

## 📁 Project Layout

<details>
<summary><strong>View Repository Structure</strong></summary>

| Path | Description |
| --- | --- |
| `package.json` | npm project and `mafiahub` manifest (entry points & `ui/` client files) |
| `tsconfig*.json` | TypeScript solution (`server` -> `dist/server`, `client` -> `dist/client`) |
| `scripts/bundle-client.cjs` | Bundles compiled client into `dist/client/bundle.js` |
| `shared/` | Wire types (`types.ts`), economy/world dials (`config.ts`), `careers.ts`, `vendors.ts`, `jobs.ts`, `gangs.ts`, `levels.ts`, `police.ts` |
| `server/` | Core modules: `index`, `database`, `storage`, `auth`, `players`, `characters`, `factions`, `police`, `policespots`, `activities`, `medical`, `careers`, `vendors`, `jobs`, `gangs`, `levels`, `worldtext` |
| `server/tools/import-json.ts` | One-time JSON-to-MySQL migration tool (`npm run import-json`) |
| `sql/` | `schema.sql` (manual schema) and `mysql.example.json` (credentials template) |
| `client/` | `index`, `medical`, `ui`, `voice`, `quests`, `hud`, `guide` |
| `ui/` | CEF Pip-Boy terminal, Vault-Tec character screen, custom HUD & chat (`index.html`, `app.js`, `style.css`, `fo4.css`, `hud.css`, SIL OFL `fonts/`) |

</details>

---

## 🛠️ Operations, Troubleshooting & Live-Server Notes

<details>
<summary><strong>Troubleshooting, Audit Pruning & Live-Server Verification Checklist</strong></summary>

* **Failed Joins:** Check server logs for the join pipeline (`connecting` -> `accepted` -> `loading account` -> `account loaded` -> `playerReady` -> `character loaded`). If a player drops with no `join: kicking` or `join: refused` line, check the newest file in `logs/` next to `FMPLauncher.exe`.
* **Never Edit Live DB Rows:** Online accounts live in memory and overwrite manual DB edits on the next save. Use `cfrp-char` / `/achar` instead (or `cfrp-names-rebuild` if a row was deleted manually).
* **Audit Log Pruning:** Batched inserts (200/batch every 2s) with automatic hourly pruning in 5,000-row chunks. Default retention (`AUDIT` in `shared/config.ts`): Staff/Security **365d**, Economy/Crime **120d**, High-volume (`craft`, `duty`, `level`, `medical`) **14d**, Other **45d**. Run immediately with `cfrp-audit-prune`.
* **Billboard Storage:** Saved on disk under `fmp-data/commonwealth-rp/billboards/` (`billboards.json` + `images/<hash>.*`). Back this folder up alongside your data directory. Requires outbound HTTPS to `i.imgur.com`.
* **NPC Spawning & Diagnostics:** Startup runs an automatic `npc self-test` and adapts `Npc.spawn` argument shapes if needed. Use `/testnpc [base]` in-game or set `CFRP_SPAWN_DEBUG=1` to diagnose spawn refusals.
* **Items to Verify on Your Live Build:**
  * Form IDs in `shared/config.ts` carry verification tags (`[2]` two sources, `[1]` one source); verify the sledgehammer ID, workshop prop preset editor IDs, and hunting/mercenary editor-ID patterns.
  * Confirm `setBaseValue` deltas for career Health perks on a live character.
  * Caravan pack animals are disabled by default (`packAnimalBase: null`).
  * Edit the default server rules inside `ui/index.html` (the `GUIDE` page) before launch.

</details>

---

## 📜 Credits & Licensing

* **Fonts:** Roboto Condensed & Share Tech Mono bundled under the **SIL Open Font License** (see `ui/fonts/`).
* **Audio:** All UI sounds are synthesized; no copyrighted game assets are shipped.
