# Discord Quest Completer — Full Program Information

> **Status**: version 2.1, public at https://github.com/adityaingal/Auto-Quest-Discord
> **Audience**: another AI or engineer asked to modify, extend or integrate this bot.
> Read this file first. It tells you exactly what exists, how it works and
> what is intentionally NOT implemented.

---

## 1. What this is

A Discord bot that shows Discord Quests (sponsored missions in the Quest
Home), their requirements, progress and rewards — driven entirely through
slash commands. It does **not** bypass authentication, solve CAPTCHAs or
cheat the quest system. It only reports what Discord returns and routes the
user to the official enrolment route.

It has three cooperating layers:

1. **A public-facing bot** — every Discord user can run the slash commands.
2. **Per-user "rooms"** — private account storage. Each user owns their own
   rooms containing the Discord user tokens they want to manage. Nobody else
   can see or use those accounts.
3. **Quest intelligence** — a documented public HTTPS catalogue for public
   views and announcements. Private views may additionally refresh from a
   linked account; that live state is never merged into public announcements.
   The bundled `quest.json` snapshot is an offline fallback for private views.

### Absolute requirements

* Node.js >= 22.5 (uses the built-in `node:sqlite` module)
* A Discord application with a bot user
* npm dependencies (`discord.js` v14, `discord-api-types`, `chalk`,
  `cli-table3`, `figlet`, `tsx`, `typescript`)
* A licence-compatible environment (GPL-3.0)

---

## 2. High-level architecture

```
Discord slash command
        |
        v
Command handler  (bot/commands/*)
        |
        v
Scope  (bot/services/scope.ts)   <-- what this user may reach
        |
        v
Quest / Room / Reward / Account / Progress service  (bot/services/*)
         +-- PublicQuestNotifier  (catalogue scan -> verified announcements)
         +-- MembershipService    (authoritative DM gate)
         +-- WebhookBackupService (verified SQLite snapshots)
        |
        v
Legacy quest engine  (src/quest.ts + src/interface.ts)  <-- unchanged parsing
        |
        v
Quest provider  (bot/integrations/*)   OAuth2, webhooks, Discord REST
        |
        v
SQLite (bot/database/*)
        |
        v
Embed response (bot/ui/*)
```

### Folder layout

| Folder | Content |
| --- | --- |
| `bot/commands/` | Slash command definitions and the component router |
| `bot/services/` | Business logic: quests, rooms, accounts, progress, rewards, notifications, admin |
| `bot/integrations/` | OAuth2, webhooks, Discord REST (quest endpoints, `/users/@me`, `/quests/@me`) |
| `bot/database/` | Connection, versioned migrations, repositories |
| `bot/ui/` | Embeds, buttons, dropdowns, theme |
| `bot/utils/` | Config, logger, errors, crypto (AES-256-GCM vault, HMAC state) |
| `src/` | The original selfbot quest engine, preserved as-is for parsing |
| `data/` | SQLite file (gitignored) |

---

## 3. Security model (the single most important section)

**Every command, autocomplete and component interaction runs inside a scope.**
The scope is built from the Discord user id in `bot/services/scope.ts`:

```ts
export type AccountScope = {
  userId: string;          // the Discord user id
  isOperator: boolean;     // true only for OWNER_ID / whitelisted admins
};
```

### Rules

1. **A user can only reach their own data.** Rooms store tokens encrypted
   with `ENCRYPTION_KEY`. The scope filters every query.
2. **The operator's accounts are visible to the operator only.** The
   optional operator-level user token (`USER_TOKEN` / `!token add ... user`)
   is used exclusively when `scope.isOperator` is true.
3. **The encryption key has NO default.** The bot refuses to start without
   `ENCRYPTION_KEY`. Never reintroduce a fallback key — a published default
   would let anyone decrypt the database.
4. **The whitelist is enforced on every interaction type** — slash commands,
   buttons and the autocomplete.
5. **Component interactions carry the scope** encoded in the custom id
   (e.g. `quest:panel_refresh:<questId>:<base64url(account)>`), so a button
   can never reach another user's panel or account.
6. **Tokens are never shown.** `TokenService.mask` / `fingerprint` are the
   only ways a token may be displayed.

### The token vault

`TokenVault` (bot/utils/crypto.ts) uses **AES-256-GCM** with a random 12-byte
IV per record and a SHA-256-derived 32-byte key from `ENCRYPTION_KEY` (or,
as a fallback if unset, `DISCORD_CLIENT_SECRET`). The vault class also signs
OAuth2 state values (HMAC-SHA256), all bound to the user that started the
flow.

---

## 4. Data model (SQLite, versioned migrations)

Migrations live in `bot/database/index.ts`; they run at startup.

| Version | Name | What |
| --- | --- | --- |
| v1 | `initial_schema` | Tables: `users`, `account_links`, `quest_records`, `quest_progress`, `quest_history`, `reward_records`, `notification_settings`, `guild_settings`, `admin_logs`, `bot_config`, `oauth_states` |
| v2 | `bot_tokens` | `bot_tokens` table — additional bot tokens |
| v3 | `token_types` | Renames `bot_tokens` → `tokens`; adds `type`, `account_id`, `account_username` |
| v4 | `whitelist` | Whitelisted guilds/users |
| v5 | `whitelist_roles` | Whitelist entries get a role: `member` or `admin` |
| v6 | `rooms` | **Rooms and room_accounts** — every user owns private rooms for their accounts |
| v7 | `drop_per_room_webhooks` | Drops the per-room webhook columns (replaced by the single developer webhook from env) |
| v8 | `token_owners` | Rebuilds `tokens` with `owner_user_id` (per-user token ownership) and an index on it |
| v9 | `quest_announcements` | Public new-quest announcement dedupe: `quest_id` (PK), `first_discovered_at`, `last_detected_at`, `announcement_status`, `message_id`, `channel_id`, `updated_at` + indexes |
| v10 | `quest_media_membership_and_backup_state` | **Additive only**: extra announcement columns (`announced_at`, `reconcile_nonce`, `attempts`, `last_error`), `quest_metadata`, `guild_membership`, `webhook_backup_state`. No v1–v9 migration was edited and no history row is deleted. |
| v11 | `quest_announcement_public_update_state` | **Additive only**: `public_fingerprint`, `last_public_update_at`, `public_update_error`. Existing announcement rows keep their status and message ids. |
| v12 | `quest_announcement_content_identity` | **Additive only**: `content_identity` + index. Several catalogue ids can describe the same published quest; the first one is announced once and later ids are tracked silently. |
| v13 | `quest_announcement_media_mode` | **Additive only**: `media_mode`. Records whether the posted message carries a playable promo or the banner, so later metadata edits preserve the original presentation. |

### Tables

- **`users`** — discord_user_id (PK), username, created/updated timestamps.
- **`account_links`** — discord_user_id, discord_account_id, username,
  access_token, refresh_token (both encrypted), expires_at, scopes.
  UNIQUE(discord_user_id, discord_account_id).
- **`quest_records`** — quest catalogue snapshot, reused for the cmdlet.
- **`quest_progress`** — one row per (user, quest): status, value, target,
  percent, enrolled/completed/claimed.
- **`quest_history`** — user-visible event log.
- **`reward_records`** — reward eligibility/claim state per (user, quest).
- **`notification_settings`** — per-user notification toggles.
- **`bot_config`** — maintenance mode, whitelist state, per-user default
  account key (`account.<discordUserId>`), etc.
- **`oauth_states`** — single-use signed OAuth2 state, bound to the user.
- **`rooms`** (v6) — owner_user_id, name, description, expires_at. Rooms are
  **reset after 30 days**.
- **`room_accounts`** (v6) — room_id, slot (1, 2, 3, ... continuous), token
  (encrypted), account_id, account_username, status. UNIQUE(room_id, slot).
  Removing an account closes the gap in the sequence.
- **`quest_announcements`** (v9, extended in v10) — public new-quest dedupe: quest_id (PK),
  first_discovered_at, last_detected_at, announcement_status
  (`baseline`/`pending`/`announced`), message_id, channel_id, updated_at,
  plus announced_at, reconcile_nonce, attempts and last_error. The row —
  not memory — is the dedupe, so a restart never reposts. Rows are never
  deleted by a migration or a restore; a restore re-inserts any missing ones.
- **`quest_metadata`** (v10) — official facts of every detected quest
  (name, verified media urls, rewards, availability, expiry). Private data
  is never stored here. `first_detected_at` is never overwritten.
- **`guild_membership`** (v10) — authoritative DM gate state per
  (user, guild): is_member, joined/left, last_verified_at, last_error.
  A failed/unavailable API never turns into `is_member = 1`.
- **`webhook_backup_state`** (v10) — singleton row with the SHA-256, size,
  message id and CDN attachment of the last *verified* snapshot. A failed
  upload never overwrites the last good hash. Webhook URLs and tokens are
  never stored.

### Deleting data

`/account unlink` (`accountService.unlink`) and the owner-only prefix command `!admin purge <user>` both call `repositories.purgeUser()`, which deletes
the user's: rooms, room_accounts, account_links, quest_progress,
quest_history, reward_records, notification_settings and oauth_states.

---

## 5. Environment variables

Required: `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `ENCRYPTION_KEY`.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DISCORD_BOT_TOKEN` | yes | — | Bot token from the Developer Portal |
| `DISCORD_CLIENT_ID` | yes | — | Application id |
| `ENCRYPTION_KEY` | **yes** | — | Key for the token vault. **The bot refuses to start without it.** |
| `DISCORD_CLIENT_SECRET` | no | — | Needed for `/account link` |
| `DISCORD_REDIRECT_URI` | no | — | OAuth2 redirect target |
| `OWNER_ID` | no | — | Comma separated ids — full admin access |
| `ADMIN_ROLE_ID` | no | — | Role that may use the owner commands |
| `GUILD_ID` | no | — | Guild-scoped registration (comma separated) |
| `DATABASE_PATH` | no | `data/quest-bot.sqlite` | SQLite file |
| `QUEST_CATALOG_PATH` | no | `quest.json` | Bundled snapshot, offline fallback for private views |
| `QUEST_CATALOG_API_URL` | no | `https://api.discordquest.com/api/quests` | Documented public HTTPS catalogue for public views and announcements; only the allowed host is accepted |
| `QUEST_CATALOG_CACHE_MINUTES` | no | `5` | Cache duration for validated catalogue pages (`0` disables it) |
| `QUEST_CATALOG_TIMEOUT_MS` | no | `15000` | Per-request catalogue timeout |
| `QUEST_CATALOG_RETRIES` | no | `3` | Retries for temporary catalogue failures |
| `LOG_LEVEL` | no | `INFO` | `DEBUG`/`INFO`/`WARN`/`ERROR` |
| `NOTIFICATION_INTERVAL_MINUTES` | no | `15` | Notification polling interval |
| `PORT` | no | `3000` | HTTP port for `/health` and OAuth2 callback |
| `WEBHOOK_URL` | no | — | Discord webhook in the developer guild; receives room events |
| `USER_TOKEN` | no | — | Discord user token for the operator — Questor style live data and automation. ToS violation; optional |
| `NOTIFY_CHANNEL_ID` | no | — | Channel for the notifier service |
| `PUBLIC_QUEST_CHANNEL_ID` | no | — | Public channel for the "new quest discovered" announcement embeds. Unset = quests are tracked but never posted. Independent of `NOTIFY_CHANNEL_ID` |
| `AUTO_PILOT` | no | `true` | Auto-pilot: runs the runnable quests of the owner's accounts automatically (a sweep every `AUTO_PILOT_INTERVAL_SECONDS`, plus an immediate run when a new quest is discovered). `false`/`0`/`off` switches it off. Results with a reason per failed quest go to `NOTIFY_CHANNEL_ID` |
| `AUTO_PILOT_INTERVAL_SECONDS` | no | `10` | Seconds between two auto-pilot sweeps. Minimum 10 (every sweep talks to Discord) |
| `QUEST_MONITORING_ENABLED` | no | `true` | Automatic new-quest detection. `false`/`0`/`off` stops posting; tracking still continues |
| `QUEST_MONITOR_INTERVAL_MINUTES` | no | `NOTIFICATION_INTERVAL_MINUTES` (`10` here) | Minutes between public-catalogue scans |
| `QUEST_IMAGES_ENABLED` | no | `true` | Show the official Discord banner/thumbnail in announcements |
| `QUEST_VIDEOS_ENABLED` | no | `true` | Attach the verified official promo as a playable video instead of the banner when Discord published one |
| `QUEST_MEDIA_FALLBACK` | no | `neutral` (`omit` here) | `neutral` adds a factual "no media published" field; `omit` adds nothing |
| `REQUIRED_GUILD_ID` | no | — | Presence implicitly enables mandatory membership for every command (`1506257042774556703` here) |
| `REQUIRED_GUILD_INVITE` | no | — | https Discord invite shown when access is denied (`https://discord.gg/kQP9YKqg37` here) |
| `MEMBERSHIP_VERIFICATION_ENABLED` | no | follows `REQUIRED_GUILD_ID` | Explicit on/off. On without a guild is a startup error |
| `MEMBERSHIP_VERIFY_INTERVAL_MINUTES` | no | `60` | Periodic membership reconciliation |
| `MEMBERSHIP_MEMBER_EVENTS` | no | `false` | Opt in to gateway join/leave events (needs Server Members intent in the Developer Portal) |
| `WEBHOOK_BACKUP_ENABLED` | no | `false` | Upload SQLite snapshots to the existing `WEBHOOK_URL` |
| `WEBHOOK_BACKUP_INTERVAL_MINUTES` | no | `360` | Minutes between snapshots. Identical content is not uploaded twice |
| `WEBHOOK_BACKUP_MAX_MB` | no | `8` | Refuse snapshots larger than this |

Render: see `render.yaml`. `NODE_ENV` must NOT be set (npm would skip the
dev dependencies and the TypeScript build would fail).

---

## 6. Command reference

Public slash commands follow Discord scopes for every Discord user. The
administrative commands are owner-only prefix commands (default prefix `!`).

### `/quest`

| Subcommand | Purpose |
| --- | --- |
| `list [account]` | All available quests (dropdown + pagination) |
| `info <quest> [account]` | Full details: tasks, requirements, rewards |
| `start` | Eligibility check and the official enrolment route |
| `sessions` | Show the accounts your rooms hold |
| `switch <account>` | Choose the account the bot works with (`all` = every account) |
| `progress` | Your recorded progress per quest |
| `status <quest> [account]` | Status of one quest for your account |
| `refresh` | Refresh the quest catalogue from the source |
| `history` | Your recent quest activity |
| `panel [account]` | **Main interactive interface** - banner image, reward, progress bar, full Quest dropdown with pagination, action buttons |
| `available` | Public "Available Quests" browser - catalogue data only, paginated (25 per page), detail view + official link |
| `check` | **Check All Quest Progress** - refreshes your own accounts from Discord, recalculates %, reports Total/Available/In Progress/Completed/Expired. Never claims |
| `access` | Connect/manage your own account via OAuth2; disconnect button |
| `select <quest>` | Open the panel for a specific quest |
| `search <name>` | Search the quests by name |
| `categories` | Platforms/games present in the catalogue |

### `/account`

| Subcommand | Purpose |
| --- | --- |
| `link` | Link your Discord account via the official OAuth2 flow |
| `status` | Show whether an account is linked and still valid |
| `unlink` | Delete the linked account, its tokens, your rooms, progress and history |
| `privacy` | Show the privacy notice |

### `/task`

| Subcommand | Purpose |
| --- | --- |
| `list` | Every task type Discord uses |
| `info <task>` | What one task type requires |
| `progress` | Recorded progress grouped by task type |
| `verify <quest>` | Validate the recorded progress against Discord's response |

### `/reward`

| Subcommand | Purpose |
| --- | --- |
| `list` | Rewards recorded for your account |
| `info <quest>` | Reward name, type, requirements |
| `status <quest>` | Eligibility and claim status |
| `claim <quest>` | Start the official claim flow (human captcha when Discord asks) |
| `code <quest>` | Fetch a claimed reward code |

### Rooms (removed)

Room commands are no longer registered. Existing rows are kept as legacy
data, their accounts still appear in `/quest sessions`, and their automatic
30-day reset is unchanged. New accounts are registered with `/token add`.

### `/token` (administrators only)

| Slash command | Purpose |
| --- | --- |
| `/token add <label> <token> <type>` | Register a bot or user token - hidden from regular members by `setDefaultMemberPermissions(Administrator)` |

### Token prefix commands (owner only)

| Prefix command | Purpose |
| --- | --- |
| `!token list [type]` | Every stored token, masked (bot or user) |
| `!token add <label> <token> <type>` | Register a bot or user token |
| `!token import [label]` | Register USER_TOKEN as an account |
| `!token remove <id>` | Delete a stored token |
| `!token check <id>` | Validate a token against Discord |

### Admin prefix commands (owner only)

| Prefix command | Purpose |
| --- | --- |
| `!admin setup` | Setup status + re-register slash commands |
| `!admin stats` | Usage statistics |
| `!admin users` | Known users |
| `!admin logs` | Admin audit log |
| `!admin reload` | Reload catalogue/config |
| `!admin backup` | Create a database backup |
| `!admin restore <file>` | Restore a backup (announcement history is merged, never lost) |
| `!admin webhook-backup [run\|restore]` | Upload a verified snapshot now / restore the last verified one (admins only, safety copy first) |
| `!admin settings` | Effective environment defaults plus `!admin config` overrides |
| `!admin maintenance` | Toggle maintenance mode |
| `!admin config <key> <value>` | Read/write configuration values (new keys are listed in `docs/UPGRADE-PLAN.md`) |
| `!admin purge <user>` | Delete every piece of data of a user |
| `!whitelist list` | The whitelisted servers and users |
| `!whitelist add <guild|user> <id> [member|admin]` | Allow a server or a user |
| `!whitelist remove <guild|user> <id>` | Remove it |
| `!whitelist enable` / `!whitelist disable` | Turn the restriction on or off |
| `!whitelist sync` | Add every server the bot is in to the whitelist |
| `!quest auto <quest>` | Complete one quest with the operator accounts |
| `!quest all [stop]` | Complete every quest with the operator accounts |

## 7. The quest panel UI

`/quest panel` produces the main interface:

1. **Embed** — title `QUEST COMPLETER`, quest banner image (from the
   catalogue's CDN path — verified `HTTP 200`), reward, task types, your
   account, the required task, progress bar, eligible/enrolled status.
2. **Quest Selection dropdown** below the embed — lists every quest the
   scope can see (catalogue snapshot by default), shows reward + the number
   of Orbs, and switches the embed on selection. The selected quest is
   carried in the component custom id for the page navigation.
3. **Action buttons** — View Quest (official game URL from the catalogue),
   Details, Progress, Refresh, Help.
4. **Show more than 25 quests** — the menu lists only the first 25 and page
   buttons (`Previous`/`Next`) appear when more quests exist.

Selection is scoped per user, and it is ephemeral — nobody else can see it.

---

## 8. Quest engine (preserved from the original)

`src/quest.ts` and `src/interface.ts` are kept byte-identical to the
original selfbot to preserve the parsing pipeline:

- `task_config` and `task_config_v2` are merged
- task types are resolved through `QuestTaskType` (`WATCH_VIDEO`,
  `PLAY_ON_DESKTOP`, ...)
- `isRunnable` filters expired/completed/incompatible quests
- `applyConfig` / `mergeTasks` produce the normalized quest shape

Adapter `bot/services/questAdapter.ts` maps the engine's Quest to the bot's
`QuestView`/`QuestDetail`. Live responses (from a user token) are handled
the same way.

---

## 9. Where quest data comes from

For public surfaces (the available-quests browser and announcements):

1. **Documented public catalogue** — `https://api.discordquest.com/api/quests`,
   fetched over HTTPS with no token, cookie or account data. Pages are
   validated, deduplicated and sanitized before anything reaches a message.

For private, account-scoped surfaces only:

2. **Live response** from the linked user account (`/quests/@me`) — if the
   account is linked and the token is valid.
3. **Catalogue snapshot** — bundled `quest.json` (41 quests as of Nov 2026),
   used when neither the public catalogue nor a linked account answers. OAuth2
   uses `identify` only; quest endpoints are user-session-only and Discord
   returns `401` for bot tokens on them.

Live account state is never merged into public announcements.

---

## 10. Notification service

`bot/services/notificationService.ts` runs on an interval
(`NOTIFICATION_INTERVAL_MINUTES`, default 15). It pushes Discord DMs to the
user when:

- a new quest appears (if they opted in),
- a quest's progress changes,
- a quest completes,
- a reward becomes claimable.

It also runs the legacy room-expiry sweep hourly: rooms older than 30 days are
deleted and their owners get a DM before the deletion. Room commands,
including `/room renew`, were removed.

### Public quest monitor

`bot/services/publicQuestNotifier.ts` re-reads the documented public HTTPS
catalogue on a timer (`QUEST_MONITOR_INTERVAL_MINUTES`, 10 minutes in this
deployment). It accumulates every page, honours ETag/304 and retries temporary
failures with backoff or `Retry-After`. The first successful scan baselines
expired/unavailable entries so a fresh install does not flood the channel. A
one-time catch-up promotes baseline rows that are still publicly available,
so an existing catalogue does not look like "no new quests". Later new quest
ids are announced once, using `quest_announcements` as the authoritative
dedupe.
Before each send a random nonce is atomically claimed on the row and written
into the embed footer. A second bot instance or an overlapping deploy cannot
claim the same pending row while that lease is fresh, so it skips the send
instead of duplicating it. If the send succeeds but the database write fails,
the next scan searches the recent channel history (up to 20 pages) and
reconciles instead of posting a duplicate. Rate limits (HTTP 429) leave the
row `pending` for a later retry once the lease expires.
The catalogue sometimes publishes several quest ids with identical public
content (same name, game, tasks, reward and expiry, but different per-id banner
assets and start times). A stable `content_identity` groups those variants:
the first id is announced once, and later ids are tracked permanently but stay
silent. Existing announced/pending rows are backfilled on the first scan after
upgrade, and a pending twin of an already announced quest is demoted to
`baseline` instead of being posted.
When `QUEST_VIDEOS_ENABLED=true` and Discord published an official mp4/webm
promo, the video is downloaded from the verified CDN (20 MB cap, 20s timeout)
and attached to the same message as a playable player; the embed banner is
omitted. A missing, invalid, oversized or failed download falls back to the
banner. The message still has exactly one embed, and `media_mode` keeps later
metadata edits from restoring the banner on a video post.
Changing the public channel cannot resurrect old announcements because the
database row is the dedupe, not channel memory. Published metadata changes
edit the same message only when its public fingerprint changes; a legacy
`NULL` fingerprint is filled silently. Announcements contain only public
catalogue facts — never accounts, tokens, `user_status`, progress or user ids.
Scans log the exact `[QUEST MONITOR]` start, scanning, pages processed, total
discovered, new detected, already announced, invalid, published and next-scan
lines.

### Promotional media

`bot/utils/media.ts` accepts only https URLs on Discord's own hosts with
supported image/video extensions. Relative catalogue asset paths are
expanded with the official CDN base. `bot/services/questAdapter.ts` exposes
verified `imageUrl`, `videoUrl` and `thumbnailUrl`; embeds and buttons fall
back cleanly when Discord published no usable media. Nothing is guessed and
a third-party URL is dropped.

### Mandatory membership for DMs

`bot/services/membershipService.ts` verifies `Routes.guildMember` via the
bot REST client before any DM slash command, component, modal, autocomplete
or owner prefix command runs. Only a real 2xx grants access; 404 is a real
leave, while 403/429/5xx/timeouts/unavailable guild deny and are logged,
never treated as membership. Join/leave gateway events are opt-in because
they require the privileged Server Members intent. A periodic reconciliation
catches missed events; a closed DM is logged and ignored.

### Automatic webhook backups

`bot/services/webhookBackupService.ts` reuses `AdminService.createSnapshot()`
(`Database.backup()` / `VACUUM INTO`) and the existing `WEBHOOK_URL`. A
multipart upload carries the SQLite file plus an embed with its SHA-256,
size and schema version. The singleton `webhook_backup_state` row stores
only the hash/message metadata; identical snapshots are never uploaded
twice and failed uploads never overwrite the last good state. Restore is
admin-only, checks the embed hash, CDN host, file signature, SHA-256 and
SQLite `integrity_check`, refuses to roll back a newer local database,
makes a safety snapshot, and re-inserts any missing announcement/metadata
history. The webhook URL and token are never logged.

---

## 11. Deeper details for integrators

### Command registration

`bot/commands/registry.ts` registers the command groups with
`Routes.applicationGuildCommands` (when `GUILD_ID` is set) or
`Routes.applicationCommands` (global). Registration happens on startup;
`!admin setup` re-registers.

### Component interactions

`bot/commands/interactions.ts` routes `MessageComponent` interactions. The
main paths used by the panel:

- `quest:panel_select:<page>:<account>` — switch the quest
- `quest:panel_prev:<page>:<account>:<questId>` / `quest:panel_next:...` — page through the dropdown
- `quest:panel_refresh:<questId>:<account>` — refresh embed
- `quest:panel_details:<questId>:<account>` — quest detail embed
- `quest:panel_progress:<questId>:<account>` — progress embed
- `quest:panel_help:<questId>:<account>` — why a quest may be unavailable
- `quest:access:disconnect` / `quest:access:confirm` / `quest:access:cancel`

Every one of them resolves the scope from `interaction.user.id` — never
from the interaction payload.

### The webhook

`WEBHOOK_URL` is for the developer's own guild. When set, the bot uploads
verified database backup snapshots. Older builds also posted legacy room
events (room created / account added / account removed — room name, account
name and event type). The token is never sent. Only `discord.com` hosts are
accepted. The webhook is not configurable by end users. Both paths log only
the webhook id, never the URL or token.

### Tests

```bash
npm run test       # node:test suite (171 tests)
npm run typecheck  # tsc --noEmit
npm run build      # compile to dist/
```

Advice: the test suite is designed to catch regressions in the scope, the
token vault, the migrations and the UI. Do not remove it.

---

## 12. What the bot intentionally does NOT do

- No CAPTCHA solving or bypass.
- No enrolment in a quest on behalf of a user; the user enrols in the
  Discord client themselves.
- No extraction of a user's password or anything beyond the `identify` OAuth2 scope.
- No brute force, no rate-limit bypass, no token cracking.
- No access to messages of users other than the one who ran the command.
- No access to data in another user's room or account.
- No warranty or liability for misuse. See `docs/PROTOCOL.md` and the
  terms of service of Discord.
