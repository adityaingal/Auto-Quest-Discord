import { Database } from './index';

export type TokenRow = {
	id: number;
	label: string;
	token: string;
	type: 'bot' | 'user';
	application_id: string | null;
	bot_user_id: string | null;
	bot_username: string | null;
	account_id: string | null;
	account_username: string | null;
	owner_user_id: string | null;
	status: string;
	created_at: string;
	last_checked_at: string | null;
	/** Persistent session auth state (migration 15); absent on old rows. */
	auth_state?: string | null;
	last_auth_at?: string | null;
	last_auth_http_status?: number | null;
	last_auth_error?: string | null;
	last_auth_failure_at?: string | null;
};

export type AccountLink = {
	id: number;
	discord_user_id: string;
	discord_account_id: string;
	discord_username: string | null;
	access_token: string | null;
	refresh_token: string | null;
	expires_at: string | null;
	scopes: string | null;
	status: 'active' | 'expired' | 'revoked';
	linked_at: string;
	revoked_at: string | null;
};

export type QuestProgressRow = {
	discord_user_id: string;
	quest_id: string;
	status: string;
	value: number;
	target: number;
	percent: number;
	enrolled_at: string | null;
	completed_at: string | null;
	claimed_at: string | null;
	updated_at: string;
	task_type?: string | null;
	support_status?: string | null;
	manual_action_required?: string | null;
	last_attempt_at?: string | null;
	last_error?: string | null;
	retry_count?: number;
	last_result?: string | null;
	account_label?: string | null;
};

export type NotificationSettings = {
	discord_user_id: string;
	new_quests: number;
	progress: number;
	completion: number;
	rewards: number;
	expiry: number;
	interval_minutes: number;
	channel_id: string | null;
};

export type HistoryRow = {
	id: number;
	discord_user_id: string;
	quest_id: string | null;
	event_type: string;
	detail: string | null;
	created_at: string;
};

/**
 * One row of the public new-quest announcement dedupe table. The row
 * survives a restart, so a quest is announced exactly once.
 */
export type AnnouncementRow = {
	quest_id: string;
	first_discovered_at: string;
	last_detected_at: string;
	/** 'baseline' (seeded, not announced) | 'pending' | 'announced' */
	announcement_status: string;
	message_id: string | null;
	channel_id: string | null;
	updated_at: string;
	/** Added by migration v10 - nullable on rows created by v9. */
	announced_at: string | null;
	reconcile_nonce: string | null;
	attempts: number;
	last_error: string | null;
	/** Added by migration v11 - hash of the last publicly rendered message. */
	public_fingerprint: string | null;
	last_public_update_at: string | null;
	public_update_error: string | null;
	/** Added by migration v12 - content key for duplicate catalogue ids. */
	content_identity: string | null;
	/** Added by migration v13 - 'video' when a promo was attached on send. */
	media_mode: string | null;
};

export type QuestMetadataRow = {
	quest_id: string;
	name: string | null;
	description: string | null;
	image_url: string | null;
	video_url: string | null;
	thumbnail_url: string | null;
	rewards: string | null;
	official_url: string | null;
	availability: string | null;
	expires_at: string | null;
	first_detected_at: string;
	last_updated_at: string;
};

export type GuildMembershipRow = {
	discord_user_id: string;
	guild_id: string;
	is_member: number;
	joined_at: string | null;
	left_at: string | null;
	last_verified_at: string | null;
	last_error: string | null;
	updated_at: string;
};

/** Singleton row - the singleton id is what makes the state atomic. */
export type WebhookBackupStateRow = {
	id: number;
	hash: string | null;
	content_hash: string | null;
	size: number;
	message_id: string | null;
	attachment_url: string | null;
	generated_at: string | null;
	source_modified_at: string | null;
	last_attempt_at: string | null;
	last_success_at: string | null;
	last_error: string | null;
	updated_at: string;
};

export type RoomRow = {
	id: number;
	owner_user_id: string;
	name: string;
	description: string | null;
	created_at: string;
	updated_at: string;
	expires_at: string;
};

export type RoomAccountRow = {
	id: number;
	room_id: number;
	slot: number;
	token: string;
	account_id: string | null;
	account_username: string | null;
	status: string;
	created_at: string;
	last_checked_at: string | null;
};

/**
 * The temporary offset used while the slots of a room are re-sequenced. It is
 * far above any realistic slot number, so the shifted rows cannot collide
 * with the rows that stayed in place.
 */
const SHIFT_OFFSET = 1_000_000;

export class Repositories {
	constructor(private readonly db: Database) {}

	/** Runs a set of writes in a single transaction. */
	transaction<T>(fn: () => T): T {
		return this.db.transaction(fn);
	}

	// ---------------------------------------------------------------- users

	upsertUser(discordUserId: string, username: string | null): void {
		this.db.run(
			`INSERT INTO users (discord_user_id, username) VALUES (?, ?)
			 ON CONFLICT(discord_user_id) DO UPDATE SET
				username = excluded.username,
				updated_at = datetime('now')`,
			discordUserId,
			username,
		);
	}

	countUsers(): number {
		return (
			this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM users')
				?.count ?? 0
		);
	}

	listUsers(limit = 25): {
		discord_user_id: string;
		username: string | null;
		created_at: string;
	}[] {
		return this.db.all(
			'SELECT discord_user_id, username, created_at FROM users ORDER BY created_at DESC LIMIT ?',
			limit,
		);
	}

	// -------------------------------------------------------- account links

	linkAccount(row: {
		discord_user_id: string;
		discord_account_id: string;
		discord_username: string | null;
		access_token: string;
		refresh_token: string | null;
		expires_at: string | null;
		scopes: string | null;
	}): void {
		this.db.run(
			`INSERT INTO account_links
				(discord_user_id, discord_account_id, discord_username,
				 access_token, refresh_token, expires_at, scopes, status, revoked_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL)
			 ON CONFLICT(discord_user_id, discord_account_id) DO UPDATE SET
				discord_username = excluded.discord_username,
				access_token = excluded.access_token,
				refresh_token = excluded.refresh_token,
				expires_at = excluded.expires_at,
				scopes = excluded.scopes,
				status = 'active',
				revoked_at = NULL`,
			row.discord_user_id,
			row.discord_account_id,
			row.discord_username,
			row.access_token,
			row.refresh_token,
			row.expires_at,
			row.scopes,
		);
	}

	getLink(discordUserId: string): AccountLink | undefined {
		return this.db.get<AccountLink>(
			'SELECT * FROM account_links WHERE discord_user_id = ? AND status = \'active\' ORDER BY id DESC LIMIT 1',
			discordUserId,
		);
	}

	listLinks(discordUserId: string): AccountLink[] {
		return this.db.all<AccountLink>(
			'SELECT * FROM account_links WHERE discord_user_id = ? ORDER BY id DESC',
			discordUserId,
		);
	}

	markLinkStatus(id: number, status: 'active' | 'expired' | 'revoked'): void {
		this.db.run(
			`UPDATE account_links SET status = ?, revoked_at = CASE WHEN ? = 'revoked' THEN datetime('now') ELSE revoked_at END WHERE id = ?`,
			status,
			status,
			id,
		);
	}

	unlinkAll(discordUserId: string): number {
		const result = this.db.run(
			'DELETE FROM account_links WHERE discord_user_id = ?',
			discordUserId,
		);
		return Number(result.changes ?? 0);
	}

	/**
	 * Deletes everything that belongs to a user: the link, the rooms with
	 * their accounts, the progress, the history, the rewards and the
	 * notification settings. This is what the privacy notice promises.
	 */
	purgeUser(discordUserId: string): void {
		this.db.transaction(() => {
			this.db.run(
				'DELETE FROM room_accounts WHERE room_id IN (SELECT id FROM rooms WHERE owner_user_id = ?)',
				discordUserId,
			);
			this.db.run('DELETE FROM rooms WHERE owner_user_id = ?', discordUserId);
			this.db.run(
				'DELETE FROM account_links WHERE discord_user_id = ?',
				discordUserId,
			);
			this.db.run(
				'DELETE FROM quest_progress WHERE discord_user_id = ?',
				discordUserId,
			);
			this.db.run(
				'DELETE FROM quest_history WHERE discord_user_id = ?',
				discordUserId,
			);
			this.db.run(
				'DELETE FROM reward_records WHERE discord_user_id = ?',
				discordUserId,
			);
			this.db.run(
				'DELETE FROM notification_settings WHERE discord_user_id = ?',
				discordUserId,
			);
			this.db.run(
				'DELETE FROM oauth_states WHERE discord_user_id = ?',
				discordUserId,
			);
			this.db.run(
				'DELETE FROM tokens WHERE owner_user_id = ?',
				discordUserId,
			);
		});
	}

	// ------------------------------------------------------- oauth states

	storeOauthState(state: string, discordUserId: string): void {
		this.db.run(
			'INSERT OR REPLACE INTO oauth_states (state, discord_user_id) VALUES (?, ?)',
			state,
			discordUserId,
		);
		this.db.run(
			"DELETE FROM oauth_states WHERE created_at < datetime('now', '-15 minutes')",
		);
	}

	/** Looks the state up without invalidating it. */
	peekOauthState(state: string): string | undefined {
		return this.db.get<{ discord_user_id: string }>(
			'SELECT discord_user_id FROM oauth_states WHERE state = ?',
			state,
		)?.discord_user_id;
	}

	consumeOauthState(state: string): string | undefined {
		const row = this.db.get<{ discord_user_id: string }>(
			'SELECT discord_user_id FROM oauth_states WHERE state = ?',
			state,
		);
		if (!row) return undefined;

		this.db.run('DELETE FROM oauth_states WHERE state = ?', state);
		return row.discord_user_id;
	}

	// ------------------------------------------------------------- quests

	saveQuest(quest: {
		quest_id: string;
		name: string | null;
		application_id: string | null;
		application_name: string | null;
		content_type: number | null;
		platforms: string | null;
		tasks: string | null;
		rewards: string | null;
		expires_at: string | null;
		source: string;
		config: string;
	}): void {
		this.db.run(
			`INSERT INTO quest_records
				(quest_id, name, application_id, application_name, content_type,
				 platforms, tasks, rewards, expires_at, source, config, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
			 ON CONFLICT(quest_id) DO UPDATE SET
				name = excluded.name,
				application_id = excluded.application_id,
				application_name = excluded.application_name,
				content_type = excluded.content_type,
				platforms = excluded.platforms,
				tasks = excluded.tasks,
				rewards = excluded.rewards,
				expires_at = excluded.expires_at,
				source = excluded.source,
				config = excluded.config,
				updated_at = datetime('now')`,
			quest.quest_id,
			quest.name,
			quest.application_id,
			quest.application_name,
			quest.content_type,
			quest.platforms,
			quest.tasks,
			quest.rewards,
			quest.expires_at,
			quest.source,
			quest.config,
		);
	}

	listQuestRecords(limit = 100): {
		quest_id: string;
		name: string | null;
		application_id: string | null;
		application_name: string | null;
		platforms: string | null;
		tasks: string | null;
		rewards: string | null;
		expires_at: string | null;
		source: string | null;
		updated_at: string;
	}[] {
		return this.db.all(
			'SELECT quest_id, name, application_id, application_name, platforms, tasks, rewards, expires_at, source, updated_at FROM quest_records ORDER BY updated_at DESC LIMIT ?',
			limit,
		);
	}

	// ----------------------------------------------------------- progress

	saveProgress(row: {
		discord_user_id: string;
		quest_id: string;
		status: string;
		value: number;
		target: number;
		percent: number;
		enrolled_at: string | null;
		completed_at: string | null;
		claimed_at: string | null;
		task_type?: string | null;
		support_status?: string | null;
		manual_action_required?: string | null;
		last_attempt_at?: string | null;
		last_error?: string | null;
		retry_count?: number;
		last_result?: string | null;
		account_label?: string | null;
	}): void {
		const existing = this.getProgress(row.discord_user_id, row.quest_id);
		this.db.run(
			`INSERT INTO quest_progress
				(discord_user_id, quest_id, status, value, target, percent,
				 enrolled_at, completed_at, claimed_at, updated_at,
				 task_type, support_status, manual_action_required,
				 last_attempt_at, last_error, retry_count, last_result, account_label)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(discord_user_id, quest_id) DO UPDATE SET
				status = excluded.status,
				value = excluded.value,
				target = excluded.target,
				percent = excluded.percent,
				enrolled_at = COALESCE(excluded.enrolled_at, quest_progress.enrolled_at),
				completed_at = COALESCE(excluded.completed_at, quest_progress.completed_at),
				claimed_at = COALESCE(excluded.claimed_at, quest_progress.claimed_at),
				updated_at = datetime('now'),
				task_type = COALESCE(excluded.task_type, quest_progress.task_type),
				support_status = COALESCE(excluded.support_status, quest_progress.support_status),
				manual_action_required = COALESCE(excluded.manual_action_required, quest_progress.manual_action_required),
				last_attempt_at = COALESCE(excluded.last_attempt_at, quest_progress.last_attempt_at),
				last_error = excluded.last_error,
				retry_count = COALESCE(excluded.retry_count, quest_progress.retry_count),
				last_result = COALESCE(excluded.last_result, quest_progress.last_result),
				account_label = COALESCE(excluded.account_label, quest_progress.account_label)`,
			row.discord_user_id,
			row.quest_id,
			row.status,
			row.value,
			row.target,
			row.percent,
			row.enrolled_at ?? existing?.enrolled_at ?? null,
			row.completed_at ?? existing?.completed_at ?? null,
			row.claimed_at ?? existing?.claimed_at ?? null,
			row.task_type ?? existing?.task_type ?? null,
			row.support_status ?? existing?.support_status ?? null,
			row.manual_action_required ?? existing?.manual_action_required ?? null,
			row.last_attempt_at ?? existing?.last_attempt_at ?? null,
			row.last_error ?? null,
			row.retry_count ?? existing?.retry_count ?? 0,
			row.last_result ?? existing?.last_result ?? null,
			row.account_label ?? existing?.account_label ?? null,
		);
	}

	listProgress(discordUserId: string): QuestProgressRow[] {
		return this.db.all<QuestProgressRow>(
			'SELECT * FROM quest_progress WHERE discord_user_id = ? ORDER BY updated_at DESC',
			discordUserId,
		);
	}

	getProgress(
		discordUserId: string,
		questId: string,
	): QuestProgressRow | undefined {
		return this.db.get<QuestProgressRow>(
			'SELECT * FROM quest_progress WHERE discord_user_id = ? AND quest_id = ?',
			discordUserId,
			questId,
		);
	}

	saveQuestAttempt(row: {
		discord_user_id: string;
		quest_id: string;
		status: string;
		value: number;
		target: number;
		percent: number;
		enrolled_at?: string | null;
		completed_at?: string | null;
		claimed_at?: string | null;
		task_type?: string | null;
		support_status?: string | null;
		manual_action_required?: string | null;
		last_attempt_at: string;
		last_error: string | null;
		last_result: string;
		account_label?: string | null;
		increment_retry?: boolean;
	}): void {
		const existing = this.getProgress(row.discord_user_id, row.quest_id);
		const retryCount = (existing?.retry_count ?? 0) + (row.increment_retry ? 1 : 0);
		this.saveProgress({
			discord_user_id: row.discord_user_id,
			quest_id: row.quest_id,
			status: row.status,
			value: row.value,
			target: row.target,
			percent: row.percent,
			enrolled_at: row.enrolled_at ?? existing?.enrolled_at ?? null,
			completed_at: row.completed_at ?? existing?.completed_at ?? null,
			claimed_at: row.claimed_at ?? existing?.claimed_at ?? null,
			task_type: row.task_type ?? existing?.task_type ?? null,
			support_status: row.support_status ?? existing?.support_status ?? null,
			manual_action_required: row.manual_action_required ?? null,
			last_attempt_at: row.last_attempt_at,
			last_error: row.last_error,
			retry_count: retryCount,
			last_result: row.last_result,
			account_label: row.account_label ?? existing?.account_label ?? null,
		});
	}

	listFailedQuestAttempts(discordUserId: string): QuestProgressRow[] {
		return this.db.all<QuestProgressRow>(
			`SELECT * FROM quest_progress
			 WHERE discord_user_id = ?
			   AND (support_status = 'supported' OR support_status IS NULL)
			   AND completed_at IS NULL
			   AND (
					last_result = 'failed'
					OR (last_error IS NOT NULL AND TRIM(last_error) != '')
			   )
			 ORDER BY updated_at DESC`,
			discordUserId,
		);
	}

	// ------------------------------------------------------------ history

	addHistory(
		discordUserId: string,
		questId: string | null,
		eventType: string,
		detail: string | null,
	): void {
		this.db.run(
			'INSERT INTO quest_history (discord_user_id, quest_id, event_type, detail) VALUES (?, ?, ?, ?)',
			discordUserId,
			questId,
			eventType,
			detail,
		);
	}

	listHistory(discordUserId: string, limit = 25): HistoryRow[] {
		return this.db.all<HistoryRow>(
			'SELECT * FROM quest_history WHERE discord_user_id = ? ORDER BY created_at DESC LIMIT ?',
			discordUserId,
			limit,
		);
	}

	countHistory(): number {
		return (
			this.db.get<{ count: number }>(
				'SELECT COUNT(*) AS count FROM quest_history',
			)?.count ?? 0
		);
	}

	// ------------------------------------------------------------ rewards

	saveReward(row: {
		discord_user_id: string;
		quest_id: string;
		reward_name: string | null;
		reward_type: number | null;
		orb_quantity: number | null;
		status: string;
		claimed_at: string | null;
	}): void {
		this.db.run(
			`INSERT INTO reward_records
				(discord_user_id, quest_id, reward_name, reward_type, orb_quantity,
				 status, claimed_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
			 ON CONFLICT(discord_user_id, quest_id) DO UPDATE SET
				reward_name = excluded.reward_name,
				reward_type = excluded.reward_type,
				orb_quantity = excluded.orb_quantity,
				status = excluded.status,
				claimed_at = excluded.claimed_at,
				updated_at = datetime('now')`,
			row.discord_user_id,
			row.quest_id,
			row.reward_name,
			row.reward_type,
			row.orb_quantity,
			row.status,
			row.claimed_at,
		);
	}

	listRewards(discordUserId: string): {
		quest_id: string;
		reward_name: string | null;
		reward_type: number | null;
		orb_quantity: number | null;
		status: string;
		claimed_at: string | null;
		updated_at: string;
	}[] {
		return this.db.all(
			'SELECT quest_id, reward_name, reward_type, orb_quantity, status, claimed_at, updated_at FROM reward_records WHERE discord_user_id = ? ORDER BY updated_at DESC',
			discordUserId,
		);
	}

	// ------------------------------------------------- quest announcements

	/**
	 * Records that a quest was seen in the catalogue. A quest that is
	 * already tracked only gets its `last_detected_at` bumped - the row is
	 * never duplicated, which is what prevents a second announcement.
	 */
	recordAnnouncementSeen(
		questId: string,
		status: 'baseline' | 'pending',
	): AnnouncementRow {
		this.db.run(
			`INSERT INTO quest_announcements
				(quest_id, announcement_status, updated_at)
			 VALUES (?, ?, datetime('now'))
			 ON CONFLICT(quest_id) DO UPDATE SET
				last_detected_at = datetime('now')`,
			questId,
			status,
		);

		return this.getAnnouncement(questId) as AnnouncementRow;
	}

	getAnnouncement(questId: string): AnnouncementRow | undefined {
		return this.db.get<AnnouncementRow>(
			'SELECT * FROM quest_announcements WHERE quest_id = ?',
			questId,
		);
	}

	listAnnouncements(status?: string): AnnouncementRow[] {
		return status
			? this.db.all<AnnouncementRow>(
					'SELECT * FROM quest_announcements WHERE announcement_status = ? ORDER BY first_discovered_at ASC',
					status,
				)
			: this.db.all<AnnouncementRow>(
					'SELECT * FROM quest_announcements ORDER BY first_discovered_at ASC',
				);
	}

	countAnnouncements(): number {
		return (
			this.db.get<{ count: number }>(
				'SELECT COUNT(*) AS count FROM quest_announcements',
			)?.count ?? 0
		);
	}

	/**
	 * Promotes a baseline row that was never posted to pending. Used only by
	 * the one-time available-quest catch-up, so an old baseline never turns
	 * into a duplicate post.
	 */
	promoteBaselineAnnouncement(questId: string): boolean {
		const result = this.db.run(
			`UPDATE quest_announcements
				SET announcement_status = 'pending', updated_at = datetime('now')
			 WHERE quest_id = ?
			   AND announcement_status = 'baseline'
			   AND message_id IS NULL`,
			questId,
		);

		return Number(result.changes ?? 0) > 0;
	}

	/** Stores the stable public-content key used to suppress duplicate ids. */
	setAnnouncementIdentity(questId: string, identity: string): void {
		this.db.run(
			`UPDATE quest_announcements
				SET content_identity = ?
			 WHERE quest_id = ?`,
			identity,
			questId,
		);
	}

	/** Records whether the posted message carries a playable promo or a banner. */
	setAnnouncementMediaMode(
		questId: string,
		mode: 'video' | 'image',
	): void {
		this.db.run(
			`UPDATE quest_announcements
				SET media_mode = ?
			 WHERE quest_id = ?`,
			mode,
			questId,
		);
	}

	/**
	 * Suppresses a duplicate id that was tracked as pending but never posted.
	 * An announced row is never demoted - its message stays in the channel.
	 */
	demoteAnnouncementToBaseline(questId: string): boolean {
		const result = this.db.run(
			`UPDATE quest_announcements
				SET announcement_status = 'baseline', updated_at = datetime('now')
			 WHERE quest_id = ?
			   AND announcement_status = 'pending'
			   AND message_id IS NULL`,
			questId,
		);

		return Number(result.changes ?? 0) > 0;
	}

	/**
	 * Finds the first quest that already owns this published content. Only
	 * announced/pending rows count: baseline rows were never shown publicly.
	 */
	findAnnouncementByIdentity(
		identity: string,
		excludeQuestId?: string,
	): AnnouncementRow | undefined {
		return this.db.get<AnnouncementRow>(
			`SELECT * FROM quest_announcements
			  WHERE content_identity = ?
			    AND announcement_status IN ('pending', 'announced')
			    AND quest_id != ?
			  ORDER BY first_discovered_at ASC LIMIT 1`,
			identity,
			excludeQuestId ?? '',
		);
	}

	/** Marks a pending announcement as posted, with the message it created. */
	markAnnouncementAnnounced(
		questId: string,
		messageId: string,
		channelId: string,
	): void {
		this.db.run(
			`UPDATE quest_announcements SET
				announcement_status = 'announced',
				message_id = ?,
				channel_id = ?,
				announced_at = datetime('now'),
				last_error = NULL,
				updated_at = datetime('now')
			 WHERE quest_id = ?`,
			messageId,
			channelId,
			questId,
		);
	}

	/**
	 * Stores the random nonce that is written into the announcement footer.
	 * It lets a later scan find a message that was sent successfully but
	 * whose database write failed, without posting a duplicate.
	 */
	beginAnnouncementAttempt(questId: string, nonce: string): void {
		this.db.run(
			`UPDATE quest_announcements SET
				reconcile_nonce = ?,
				attempts = attempts + 1,
				last_error = NULL,
				updated_at = datetime('now')
			 WHERE quest_id = ?`,
			nonce,
			questId,
		);
	}

	/**
	 * Atomically claims a pending announcement for this scan/process. A second
	 * bot instance (or an overlapping deploy) sees the fresh nonce and skips
	 * the row instead of posting the same quest again. A claim older than the
	 * lease is reclaimable, so a process that died after claiming cannot leave
	 * the quest pending forever.
	 */
	claimAnnouncement(
		questId: string,
		nonce: string,
		staleMinutes = 5,
	): boolean {
		const result = this.db.run(
			`UPDATE quest_announcements SET
				reconcile_nonce = ?,
				attempts = attempts + 1,
				last_error = NULL,
				updated_at = datetime('now')
			 WHERE quest_id = ?
			   AND announcement_status = 'pending'
			   AND (
				reconcile_nonce IS NULL
				OR updated_at < datetime('now', ?)
			   )`,
			nonce,
			questId,
			`-${Math.max(0, staleMinutes)} minutes`,
		);

		return Number(result.changes ?? 0) > 0;
	}

	markAnnouncementFailure(questId: string, error: string): void {
		this.db.run(
			`UPDATE quest_announcements SET
				attempts = attempts + 1,
				last_error = ?,
				updated_at = datetime('now')
			 WHERE quest_id = ?`,
			error.slice(0, 500),
			questId,
		);
	}

	/**
	 * Records the hash of the message that is currently in the public channel.
	 * A later scan only edits the message when this value changes.
	 */
	saveAnnouncementFingerprint(questId: string, fingerprint: string): void {
		this.db.run(
			`UPDATE quest_announcements SET
				public_fingerprint = ?,
				last_public_update_at = datetime('now'),
				public_update_error = NULL,
				updated_at = datetime('now')
			 WHERE quest_id = ?`,
			fingerprint,
			questId,
		);
	}

	/** A failed message edit is kept for diagnostics, never reposted. */
	markAnnouncementUpdateFailure(questId: string, error: string): void {
		this.db.run(
			`UPDATE quest_announcements SET
				public_update_error = ?,
				updated_at = datetime('now')
			 WHERE quest_id = ?`,
			error.slice(0, 500),
			questId,
		);
	}

	findAnnouncementByNonce(nonce: string): AnnouncementRow | undefined {
		return this.db.get<AnnouncementRow>(
			'SELECT * FROM quest_announcements WHERE reconcile_nonce = ? LIMIT 1',
			nonce,
		);
	}

	/**
	 * Re-inserts announcement rows that a restored snapshot does not have.
	 * This is what makes the announcement history monotonic across restores.
	 */
	restoreAnnouncementHistory(rows: AnnouncementRow[]): number {
		let restored = 0;

		this.db.transaction(() => {
			for (const row of rows) {
				const result = this.db.run(
					`INSERT OR IGNORE INTO quest_announcements
						(quest_id, first_discovered_at, last_detected_at,
						 announcement_status, message_id, channel_id, updated_at,
						 announced_at, reconcile_nonce, attempts, last_error,
						 public_fingerprint, last_public_update_at, public_update_error)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					row.quest_id,
					row.first_discovered_at,
					row.last_detected_at,
					row.announcement_status,
					row.message_id,
					row.channel_id,
					row.updated_at,
					row.announced_at,
					row.reconcile_nonce,
					row.attempts ?? 0,
					row.last_error,
					row.public_fingerprint ?? null,
					row.last_public_update_at ?? null,
					row.public_update_error ?? null,
				);
				restored += Number(result.changes ?? 0);
			}
		});

		return restored;
	}

	// ------------------------------------------------------- quest metadata

	/**
	 * Stores the public facts of a quest seen by the monitor. The first
	 * detection time is never overwritten, so the record works as history
	 * even when a catalogue entry is edited later.
	 */
	saveQuestMetadata(row: {
		quest_id: string;
		name: string | null;
		description: string | null;
		image_url: string | null;
		video_url: string | null;
		thumbnail_url: string | null;
		rewards: string | null;
		official_url: string | null;
		availability: string | null;
		expires_at: string | null;
	}): void {
		this.db.run(
			`INSERT INTO quest_metadata
				(quest_id, name, description, image_url, video_url, thumbnail_url,
				 rewards, official_url, availability, expires_at,
				 first_detected_at, last_updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
			 ON CONFLICT(quest_id) DO UPDATE SET
				name = excluded.name,
				description = excluded.description,
				image_url = excluded.image_url,
				video_url = excluded.video_url,
				thumbnail_url = excluded.thumbnail_url,
				rewards = excluded.rewards,
				official_url = excluded.official_url,
				availability = excluded.availability,
				expires_at = excluded.expires_at,
				last_updated_at = datetime('now')`,
			row.quest_id,
			row.name,
			row.description,
			row.image_url,
			row.video_url,
			row.thumbnail_url,
			row.rewards,
			row.official_url,
			row.availability,
			row.expires_at,
		);
	}

	getQuestMetadata(questId: string): QuestMetadataRow | undefined {
		return this.db.get<QuestMetadataRow>(
			'SELECT * FROM quest_metadata WHERE quest_id = ?',
			questId,
		);
	}

	countQuestMetadata(): number {
		return (
			this.db.get<{ count: number }>(
				'SELECT COUNT(*) AS count FROM quest_metadata',
			)?.count ?? 0
		);
	}

	listQuestMetadata(): QuestMetadataRow[] {
		return this.db.all<QuestMetadataRow>(
			'SELECT * FROM quest_metadata ORDER BY first_detected_at ASC',
		);
	}

	restoreQuestMetadata(rows: QuestMetadataRow[]): number {
		let restored = 0;

		this.db.transaction(() => {
			for (const row of rows) {
				const result = this.db.run(
					`INSERT OR IGNORE INTO quest_metadata
						(quest_id, name, description, image_url, video_url,
						 thumbnail_url, rewards, official_url, availability,
						 expires_at, first_detected_at, last_updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					row.quest_id,
					row.name,
					row.description,
					row.image_url,
					row.video_url,
					row.thumbnail_url,
					row.rewards,
					row.official_url,
					row.availability,
					row.expires_at,
					row.first_detected_at,
					row.last_updated_at,
				);
				restored += Number(result.changes ?? 0);
			}
		});

		return restored;
	}

	// ------------------------------------------------------ guild membership

	/**
	 * Records an authoritative membership result. `is_member` is written
	 * only by a real answer from Discord (or an explicit gateway event) -
	 * an API failure never silently marks somebody as a member.
	 */
	recordMembership(row: {
		discord_user_id: string;
		guild_id: string;
		is_member: boolean;
		joined_at?: string | null;
		last_error?: string | null;
	}): void {
		this.db.run(
			`INSERT INTO guild_membership
				(discord_user_id, guild_id, is_member, joined_at, left_at,
				 last_verified_at, last_error, updated_at)
			 VALUES (?, ?, ?, ?, CASE WHEN ? = 0 THEN datetime('now') ELSE NULL END,
				 CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END, ?, datetime('now'))
			 ON CONFLICT(discord_user_id, guild_id) DO UPDATE SET
				is_member = excluded.is_member,
				joined_at = CASE WHEN excluded.is_member = 1
					THEN COALESCE(excluded.joined_at, guild_membership.joined_at)
					ELSE guild_membership.joined_at END,
				left_at = CASE WHEN excluded.is_member = 0
					THEN datetime('now') ELSE NULL END,
				last_verified_at = CASE WHEN excluded.is_member = 1
					THEN datetime('now') ELSE guild_membership.last_verified_at END,
				last_error = excluded.last_error,
				updated_at = datetime('now')`,
			row.discord_user_id,
			row.guild_id,
			row.is_member ? 1 : 0,
			row.joined_at ?? null,
			row.is_member ? 1 : 0,
			row.is_member ? 1 : 0,
			row.last_error ?? null,
		);
	}

	/**
	 * Records an uncertain check without changing membership. A 403, 429,
	 * timeout or unavailable guild must never be interpreted as a leave.
	 */
	recordMembershipError(
		discordUserId: string,
		guildId: string,
		error: string,
	): void {
		this.db.run(
			`INSERT INTO guild_membership
				(discord_user_id, guild_id, is_member, last_error, updated_at)
			 VALUES (?, ?, 0, ?, datetime('now'))
			 ON CONFLICT(discord_user_id, guild_id) DO UPDATE SET
				last_error = excluded.last_error,
				updated_at = datetime('now')`,
			discordUserId,
			guildId,
			error.slice(0, 500),
		);
	}

	getMembership(
		discordUserId: string,
		guildId: string,
	): GuildMembershipRow | undefined {
		return this.db.get<GuildMembershipRow>(
			'SELECT * FROM guild_membership WHERE discord_user_id = ? AND guild_id = ?',
			discordUserId,
			guildId,
		);
	}

	listMembers(guildId: string): GuildMembershipRow[] {
		return this.db.all<GuildMembershipRow>(
			'SELECT * FROM guild_membership WHERE guild_id = ? AND is_member = 1 ORDER BY updated_at ASC',
			guildId,
		);
	}

	// ------------------------------------------------------- webhook backup

	getWebhookBackupState(): WebhookBackupStateRow {
		this.db.run(
			`INSERT OR IGNORE INTO webhook_backup_state (id, size) VALUES (1, 0)`,
		);

		return this.db.get<WebhookBackupStateRow>(
			'SELECT * FROM webhook_backup_state WHERE id = 1',
		) as WebhookBackupStateRow;
	}

	/**
	 * Writes one atomic state row. Only the supplied fields change, so a
	 * failed upload never overwrites the hash of the last successful one.
	 */
	saveWebhookBackupState(fields: {
		hash?: string | null;
		content_hash?: string | null;
		size?: number;
		message_id?: string | null;
		attachment_url?: string | null;
		generated_at?: string | null;
		source_modified_at?: string | null;
		last_attempt_at?: string;
		last_success_at?: string;
		last_error?: string | null;
	}): WebhookBackupStateRow {
		this.getWebhookBackupState();

		const sets: string[] = [];
		const params: unknown[] = [];

		for (const [key, value] of Object.entries(fields)) {
			if (value === undefined) continue;
			sets.push(`${key} = ?`);
			params.push(value);
		}

		if (sets.length > 0) {
			sets.push("updated_at = datetime('now')");
			this.db.run(
				`UPDATE webhook_backup_state SET ${sets.join(', ')} WHERE id = 1`,
				...params,
			);
		}

		return this.getWebhookBackupState();
	}

	// --------------------------------------------------- notification cfg

	getNotificationSettings(
		discordUserId: string,
	): NotificationSettings | undefined {
		return this.db.get<NotificationSettings>(
			'SELECT * FROM notification_settings WHERE discord_user_id = ?',
			discordUserId,
		);
	}

	upsertNotificationSettings(settings: {
		discord_user_id: string;
		new_quests?: number;
		progress?: number;
		completion?: number;
		rewards?: number;
		expiry?: number;
		interval_minutes?: number;
		channel_id?: string | null;
	}): void {
		this.db.run(
			`INSERT INTO notification_settings
				(discord_user_id, new_quests, progress, completion, rewards, expiry,
				 interval_minutes, channel_id)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(discord_user_id) DO UPDATE SET
				new_quests = COALESCE(excluded.new_quests, notification_settings.new_quests),
				progress = COALESCE(excluded.progress, notification_settings.progress),
				completion = COALESCE(excluded.completion, notification_settings.completion),
				rewards = COALESCE(excluded.rewards, notification_settings.rewards),
				expiry = COALESCE(excluded.expiry, notification_settings.expiry),
				interval_minutes = COALESCE(excluded.interval_minutes, notification_settings.interval_minutes),
				channel_id = COALESCE(excluded.channel_id, notification_settings.channel_id),
				updated_at = datetime('now')`,
			settings.discord_user_id,
			settings.new_quests ?? 1,
			settings.progress ?? 1,
			settings.completion ?? 1,
			settings.rewards ?? 1,
			settings.expiry ?? 1,
			settings.interval_minutes ?? 15,
			settings.channel_id ?? null,
		);
	}

	listNotificationUsers(): NotificationSettings[] {
		return this.db.all<NotificationSettings>(
			'SELECT * FROM notification_settings',
		);
	}

	// -------------------------------------------------------------- guild

	setGuildChannel(guildId: string, channelId: string | null): void {
		this.db.run(
			`INSERT INTO guild_settings (guild_id, notify_channel_id) VALUES (?, ?)
			 ON CONFLICT(guild_id) DO UPDATE SET notify_channel_id = excluded.notify_channel_id`,
			guildId,
			channelId,
		);
	}

	getGuildChannel(guildId: string): string | null {
		return (
			this.db.get<{ notify_channel_id: string | null }>(
				'SELECT notify_channel_id FROM guild_settings WHERE guild_id = ?',
				guildId,
			)?.notify_channel_id ?? null
		);
	}

	// -------------------------------------------------------------- admin

	addAdminLog(actorId: string | null, action: string, detail: string | null): void {
		this.db.run(
			'INSERT INTO admin_logs (actor_id, action, detail) VALUES (?, ?, ?)',
			actorId,
			action,
			detail,
		);
	}

	listAdminLogs(limit = 25): {
		id: number;
		actor_id: string | null;
		action: string;
		detail: string | null;
		created_at: string;
	}[] {
		return this.db.all(
			'SELECT id, actor_id, action, detail, created_at FROM admin_logs ORDER BY created_at DESC LIMIT ?',
			limit,
		);
	}

	// ------------------------------------------------------------ bot tokens

	addBotToken(row: {
		label: string;
		token: string;
		type: 'bot' | 'user';
		application_id: string | null;
		bot_user_id: string | null;
		bot_username: string | null;
		account_id?: string | null;
		account_username?: string | null;
		owner_user_id?: string | null;
	}): void {
		this.db.run(
			`INSERT INTO tokens
				(label, token, type, application_id, bot_user_id, bot_username,
				 account_id, account_username, owner_user_id, status)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
			 ON CONFLICT(owner_user_id, label) DO UPDATE SET
				token = excluded.token,
				type = excluded.type,
				application_id = excluded.application_id,
				bot_user_id = excluded.bot_user_id,
				bot_username = excluded.bot_username,
				account_id = excluded.account_id,
				account_username = excluded.account_username,
				status = 'active',
				auth_state = 'unknown',
				last_auth_http_status = NULL,
				last_auth_error = NULL,
				last_auth_failure_at = NULL`,
			row.label,
			row.token,
			row.type,
			row.application_id,
			row.bot_user_id,
			row.bot_username,
			row.account_id ?? null,
			row.account_username ?? null,
			row.owner_user_id ?? null,
		);
	}

	listBotTokens(): TokenRow[] {
		return this.db.all('SELECT * FROM tokens ORDER BY id ASC');
	}

	listBotTokensByOwner(ownerUserId: string | null): TokenRow[] {
		return this.db.all(
			'SELECT * FROM tokens WHERE owner_user_id IS ? ORDER BY id ASC',
			ownerUserId,
		);
	}

	getBotToken(id: number): TokenRow | undefined {
		return this.db.get('SELECT * FROM tokens WHERE id = ?', id);
	}

	getBotTokenByOwner(
		id: number,
		ownerUserId: string | null,
	): TokenRow | undefined {
		return this.db.get(
			'SELECT * FROM tokens WHERE id = ? AND owner_user_id IS ?',
			id,
			ownerUserId,
		);
	}

	deleteBotToken(id: number): number {
		const result = this.db.run('DELETE FROM tokens WHERE id = ?', id);
		return result.changes;
	}

	deleteBotTokenByOwner(id: number, ownerUserId: string | null): number {
		const result = this.db.run(
			'DELETE FROM tokens WHERE id = ? AND owner_user_id IS ?',
			id,
			ownerUserId,
		);
		return result.changes;
	}

	touchBotToken(id: number, status: string): void {
		this.db.run(
			`UPDATE tokens SET status = ?, last_checked_at = datetime('now') WHERE id = ?`,
			status,
			id,
		);
	}

	/**
	 * Persists the result of the last authentication interaction for a token
	 * (valid after a success, rejected after 401/403, failed after transient
	 * errors). Never stores credentials - only status, timestamps and the
	 * already-redacted error text.
	 */
	updateTokenAuthState(
		id: number,
		state: string,
		patch: {
			httpStatus?: number | null;
			error?: string | null;
			success?: boolean;
			failure?: boolean;
		} = {},
	): void {
		this.db.run(
			`UPDATE tokens SET
				auth_state = ?,
				last_auth_http_status = ?,
				last_auth_error = ?,
				last_auth_at = CASE WHEN ? = 1 THEN datetime('now') ELSE last_auth_at END,
				last_auth_failure_at = CASE WHEN ? = 1 THEN datetime('now') ELSE last_auth_failure_at END
			 WHERE id = ?`,
			state,
			patch.httpStatus ?? null,
			patch.error ?? null,
			patch.success ? 1 : 0,
			patch.failure ? 1 : 0,
			id,
		);
	}

	// ----------------------------------------------------------- whitelist

	addWhitelist(entry: {
		kind: 'guild' | 'user';
		entry_id: string;
		label: string | null;
		added_by: string | null;
		role?: 'member' | 'admin';
	}): void {
		this.db.run(
			`INSERT INTO whitelist (kind, entry_id, label, added_by, role)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(kind, entry_id) DO UPDATE SET
				label = excluded.label,
				added_by = excluded.added_by,
				role = excluded.role`,
			entry.kind,
			entry.entry_id,
			entry.label,
			entry.added_by,
			entry.role ?? 'member',
		);
	}

	setWhitelistRole(
		kind: 'guild' | 'user',
		entryId: string,
		role: 'member' | 'admin',
	): void {
		this.db.run(
			'UPDATE whitelist SET role = ? WHERE kind = ? AND entry_id = ?',
			role,
			kind,
			entryId,
		);
	}

	listWhitelist(kind?: 'guild' | 'user'): {
		id: number;
		kind: string;
		entry_id: string;
		label: string | null;
		added_by: string | null;
		role: string;
		created_at: string;
	}[] {
		return kind
			? this.db.all(
					'SELECT * FROM whitelist WHERE kind = ? ORDER BY id ASC',
					kind,
				)
			: this.db.all('SELECT * FROM whitelist ORDER BY kind, id ASC');
	}

	removeWhitelist(kind: 'guild' | 'user', entryId: string): number {
		const result = this.db.run(
			'DELETE FROM whitelist WHERE kind = ? AND entry_id = ?',
			kind,
			entryId,
		);
		return result.changes;
	}

	isWhitelisted(kind: 'guild' | 'user', entryId: string): boolean {
		return (
			this.db.get<{ id: number }>(
				'SELECT id FROM whitelist WHERE kind = ? AND entry_id = ?',
				kind,
				entryId,
			) !== undefined
		);
	}

	// ------------------------------------------------------------- config

	setConfig(key: string, value: string): void {		this.db.run(
		`INSERT INTO bot_config (key, value) VALUES (?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
		key,
		value,
	);
	}

	getConfig(key: string): string | undefined {
		return this.db.get<{ value: string }>(
			'SELECT value FROM bot_config WHERE key = ?',
			key,
		)?.value;
	}

	allConfig(): Record<string, string> {
		const rows = this.db.all<{ key: string; value: string }>(
			'SELECT key, value FROM bot_config',
		);
		return Object.fromEntries(rows.map((row) => [row.key, row.value]));
	}

	// -------------------------------------------------------------- rooms

	/**
	 * Creates a room. The name is unique per owner - two users may use the
	 * same name, but one user may not have it twice.
	 */
	createRoom(row: {
		owner_user_id: string;
		name: string;
		description?: string | null;
		expires_at: string;
	}): number {
		return this.db.insert(
			`INSERT INTO rooms (owner_user_id, name, description, expires_at)
			 VALUES (?, ?, ?, ?)`,
			row.owner_user_id,
			row.name,
			row.description ?? null,
			row.expires_at,
		);
	}


	/** The room of one owner - the owner scope is what makes it private. */
	getRoom(ownerUserId: string, name: string): RoomRow | undefined {
		return this.db.get<RoomRow>(
			'SELECT * FROM rooms WHERE owner_user_id = ? AND name = ?',
			ownerUserId,
			name,
		);
	}

	getRoomById(id: number): RoomRow | undefined {
		return this.db.get<RoomRow>('SELECT * FROM rooms WHERE id = ?', id);
	}

	listRooms(ownerUserId: string): RoomRow[] {
		return this.db.all<RoomRow>(
			'SELECT * FROM rooms WHERE owner_user_id = ? ORDER BY created_at DESC',
			ownerUserId,
		);
	}

	/** Every room of every owner - used by the expiry sweep only. */
	listAllRooms(): RoomRow[] {
		return this.db.all<RoomRow>('SELECT * FROM rooms ORDER BY id ASC');
	}

	/** Rooms whose 30 day lifetime is over. */
	listExpiredRooms(now: string): RoomRow[] {
		return this.db.all<RoomRow>(
			'SELECT * FROM rooms WHERE expires_at <= ? ORDER BY id ASC',
			now,
		);
	}

	/** Rooms that expire within the given window (for the warning). */
	listExpiringRooms(now: string, until: string): RoomRow[] {
		return this.db.all<RoomRow>(
			'SELECT * FROM rooms WHERE expires_at > ? AND expires_at <= ? ORDER BY id ASC',
			now,
			until,
		);
	}

	updateRoom(
		id: number,
		fields: {
			name?: string;
			description?: string | null;
			expires_at?: string;
		},
	): void {
		const sets: string[] = [];
		const params: unknown[] = [];

		if (fields.name !== undefined) {
			sets.push('name = ?');
			params.push(fields.name);
		}

		if (fields.description !== undefined) {
			sets.push('description = ?');
			params.push(fields.description);
		}

		if (fields.expires_at !== undefined) {
			sets.push('expires_at = ?');
			params.push(fields.expires_at);
		}

		if (sets.length === 0) return;

		sets.push("updated_at = datetime('now')");
		params.push(id);

		this.db.run(
			`UPDATE rooms SET ${sets.join(', ')} WHERE id = ?`,
			...params,
		);
	}

	deleteRoom(id: number): number {
		const result = this.db.run('DELETE FROM rooms WHERE id = ?', id);
		return result.changes;
	}

	// ------------------------------------------------------- room accounts

	/** The next free slot of a room - the slots are 1, 2, 3, ... without gaps. */
	nextRoomSlot(roomId: number): number {
		const row = this.db.get<{ slot: number | null }>(
			'SELECT MAX(slot) AS slot FROM room_accounts WHERE room_id = ?',
			roomId,
		);

		return (row?.slot ?? 0) + 1;
	}

	addRoomAccount(row: {
		room_id: number;
		slot: number;
		token: string;
		account_id?: string | null;
		account_username?: string | null;
	}): void {
		this.db.run(
			`INSERT INTO room_accounts
				(room_id, slot, token, account_id, account_username, status)
			 VALUES (?, ?, ?, ?, ?, 'active')`,
			row.room_id,
			row.slot,
			row.token,
			row.account_id ?? null,
			row.account_username ?? null,
		);
	}

	listRoomAccounts(roomId: number): RoomAccountRow[] {
		return this.db.all<RoomAccountRow>(
			'SELECT * FROM room_accounts WHERE room_id = ? ORDER BY slot ASC',
			roomId,
		);
	}

	getRoomAccount(roomId: number, slot: number): RoomAccountRow | undefined {
		return this.db.get<RoomAccountRow>(
			'SELECT * FROM room_accounts WHERE room_id = ? AND slot = ?',
			roomId,
			slot,
		);
	}

	touchRoomAccount(id: number, status: string): void {
		this.db.run(
			`UPDATE room_accounts SET status = ?, last_checked_at = datetime('now') WHERE id = ?`,
			status,
			id,
		);
	}

	/**
	 * Removes an account and closes the gap: the slots after the removed one
	 * move up by one, so the room always has the sequence 1, 2, 3, ... and the
	 * next account continues where the queue ended.
	 *
	 * The shift runs in two phases. A single "slot = slot - 1" would break the
	 * UNIQUE(room_id, slot) constraint, because the row that moves into an
	 * occupied slot is checked before the row that vacates it. The rows are
	 * therefore pushed out of the way first and moved back afterwards.
	 */
	deleteRoomAccount(roomId: number, slot: number): number {
		return this.db.transaction(() => {
			const removed = this.db.run(
				'DELETE FROM room_accounts WHERE room_id = ? AND slot = ?',
				roomId,
				slot,
			).changes;

			if (removed > 0) {
				this.db.run(
					'UPDATE room_accounts SET slot = slot + ? WHERE room_id = ? AND slot > ?',
					SHIFT_OFFSET,
					roomId,
					slot,
				);

				this.db.run(
					'UPDATE room_accounts SET slot = slot - ? WHERE room_id = ? AND slot >= ?',
					SHIFT_OFFSET + 1,
					roomId,
					SHIFT_OFFSET + slot + 1,
				);
			}

			return removed;
		});
	}
}
