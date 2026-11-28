import { randomUUID } from 'node:crypto';
import {
	Client,
	type ActionRowBuilder,
	type AttachmentBuilder,
	type ButtonBuilder,
	type EmbedBuilder,
} from 'discord.js';
import { Repositories, AnnouncementRow } from '../database/repositories';
import { QuestCatalog } from '../integrations/questProvider';
import {
	catalogueQuestSource,
	type PublicQuestSource,
} from './publicQuestSource';
import { QuestDetail } from '../models/quest';
import {
	announcementFingerprint,
	announcementStatus,
	publicQuestIdentity,
	questAnnouncementEmbed,
	type AnnouncementMediaOptions,
} from '../ui/embeds';
import { buildAnnouncementRow } from '../ui/components';
import { Logger } from '../utils/logger';
import {
	downloadQuestVideo,
	type QuestVideoDownloader,
} from '../utils/videoAttachment';
import type { RuntimeSettings } from './runtimeSettings';

/**
 * What the notifier sends to the public channel. Extracted as a function so
 * the tests can drive the whole detection/dedupe flow without Discord.
 */
export type AnnouncementPayload = {
	embeds: EmbedBuilder[];
	components: ActionRowBuilder<ButtonBuilder>[];
	/** Optional playable promo attached to the same message. */
	files?: AttachmentBuilder[];
};

export type AnnouncementSender = (
	payload: AnnouncementPayload,
) => Promise<{ id: string; channelId: string }>;

export type AnnouncementReconciler = (
	nonce: string,
	questId: string,
) => Promise<{ messageId: string; channelId: string } | null>;

export type AnnouncementEditor = (
	messageId: string,
	channelId: string,
	payload: AnnouncementPayload,
) => Promise<{ id: string; channelId: string }>;

export type ScanResult = {
	/** Quests that were seen for the very first time (after the baseline). */
	discovered: number;
	/** New announcements that were posted in this scan. */
	announced: number;
	/** Existing announcements whose message was meaningfully updated. */
	updated: number;
	/** Announcements or edits that failed and will be retried later. */
	failed: number;
	/** True when this scan seeded the baseline (first run ever). */
	seeded: boolean;
	/** Source entries that failed validation and were not published. */
	invalid: number;
	/** True when the source was unavailable and no state was changed. */
	skipped: boolean;
};

type LiveSettings = Pick<
	RuntimeSettings,
	| 'questMonitoringEnabled'
	| 'questMonitorIntervalMinutes'
	| 'publicQuestChannelId'
	| 'questImagesEnabled'
	| 'questVideosEnabled'
	| 'questMediaFallback'
>;

export type PublicQuestNotifierOptions = {
	repositories: Repositories;
	catalog: QuestCatalog;
	/** Public catalogue source. Defaults to the injected non-live catalogue. */
	source?: PublicQuestSource;
	/**
	 * bot_config key that records when the public catalogue baseline was
	 * seeded. Set by the production wiring so an existing database with old
	 * announcements is not flooded when the public source is first enabled.
	 */
	baselineConfigKey?: string | null;
	/**
	 * One-time key that promotes quests already seeded as baseline but still
	 * publicly available to pending. Existing catalogues would otherwise look
	 * like "no new quests" on the first scan after enabling the monitor.
	 */
	availableCatchUpConfigKey?: string | null;
	/** PUBLIC_QUEST_CHANNEL_ID - null disables posting, not tracking. */
	channelId: string | null;
	client?: Client;
	/** Test seam - when set, used instead of the Discord client. */
	sender?: AnnouncementSender;
	/** Test seam - finds a message that was sent but not recorded. */
	reconciler?: AnnouncementReconciler;
	/** Test seam - edits an existing public message. */
	editor?: AnnouncementEditor;
	/** Test seam - resolves live owner overrides from bot_config. */
	getSettings?: () => LiveSettings;
	/** Test seam - downloads the official promo for an attachment. */
	downloadVideo?: QuestVideoDownloader;
	/**
	 * Called with the ids of the quests that were discovered *after* the
	 * baseline (never on the seeding scan). Must not throw - errors are logged.
	 */
	onDiscovered?: (questIds: string[]) => void;
};

/**
 * Announces newly published quests from the public catalogue.
 *
 * Rules this implementation follows:
 * - Every quest fact comes from a non-live public catalogue. No user token,
 *   account label, progress or other private state is read or published.
 * - Every quest is tracked in `quest_announcements` (migration v9). The row,
 *   not memory, is the dedupe, so a restart never reposts an announcement.
 * - The first successful scan baselines expired/unavailable entries. Publicly
 *   available quests are announced once, and a one-time catch-up promotes any
 *   available row that an older build had already seeded as baseline.
 * - A random nonce is stored before posting. If the send succeeds but the
 *   database write fails, the next scan reconciles by channel history.
 * - Published metadata changes edit the existing message. A null fingerprint
 *   is filled silently, so old installations never rewrite history in bulk.
 * - Discord errors (429 rate limits, missing access, unknown channel) never
 *   crash the bot: the row stays pending and the next scan retries.
 */
export class PublicQuestNotifier {
	private timer: NodeJS.Timeout | null = null;
	private scanning = false;
	private active = false;

	constructor(private readonly options: PublicQuestNotifierOptions) {}

	private settings(): LiveSettings {
		const staticSettings: LiveSettings = {
			questMonitoringEnabled: true,
			questMonitorIntervalMinutes: 15,
			publicQuestChannelId: this.options.channelId,
			questImagesEnabled: true,
			questVideosEnabled: true,
			questMediaFallback: 'neutral',
		};

		return this.options.getSettings
			? { ...staticSettings, ...this.options.getSettings() }
			: staticSettings;
	}

	private source(): PublicQuestSource {
		return this.options.source ?? catalogueQuestSource(this.options.catalog);
	}

	private log(message: string): void {
		Logger.info(`[QUEST MONITOR] ${message}`);
	}

	/** True when monitoring is on and a public channel is configured. */
	get enabled(): boolean {
		const settings = this.settings();
		return Boolean(
			settings.questMonitoringEnabled && settings.publicQuestChannelId,
		);
	}

	/** Runs a scan immediately and then reschedules from live settings. */
	start(intervalMinutes: number): void {
		if (this.active) return;
		this.active = true;

		this.log(
			`started (interval=${
				this.settings().questMonitorIntervalMinutes || intervalMinutes
			}m, channel=${
				this.enabled ? 'configured' : 'not configured'
			}, source=${this.source().name})`,
		);

		void this.scan().catch((error: unknown) => {
			Logger.error(`[QUEST MONITOR] scan failed: ${(error as Error).message}`);
		});

		this.schedule(intervalMinutes);
	}

	private schedule(fallbackMinutes: number): void {
		if (!this.active) return;

		const minutes =
			this.settings().questMonitorIntervalMinutes || fallbackMinutes;
		this.timer = setTimeout(() => {
			void this.scan().catch((error: unknown) => {
				Logger.error(
					`[QUEST MONITOR] scan failed: ${(error as Error).message}`,
				);
			});
			this.schedule(fallbackMinutes);
		}, Math.max(1, minutes) * 60_000);

		this.log(`next scan in ${Math.max(1, minutes)}m`);
	}

	stop(): void {
		this.active = false;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/**
	 * Detects newly published public quests and announces every pending row.
	 * Safe to call concurrently - overlapping scans are dropped.
	 */
	async scan(): Promise<ScanResult> {
		if (this.scanning) {
			return this.emptyResult();
		}

		this.scanning = true;
		try {
			return await this.scanOnce();
		} finally {
			this.scanning = false;
		}
	}

	private emptyResult(seeded = false, skipped = false): ScanResult {
		return {
			discovered: 0,
			announced: 0,
			updated: 0,
			failed: 0,
			seeded,
			invalid: 0,
			skipped,
		};
	}

	private async scanOnce(): Promise<ScanResult> {
		const { repositories } = this.options;
		const source = this.source();
		const settings = this.settings();
		const canPost = Boolean(
			settings.questMonitoringEnabled && settings.publicQuestChannelId,
		);

		this.log(`scanning ${source.name}`);

		// A temporary source failure must not wipe cached state or turn the
		// next successful scan into a mass announcement.
		try {
			await source.reload();
		} catch (error) {
			Logger.warn(
				`[QUEST MONITOR] reload failed: ${(error as Error).message}`,
			);
		}

		let quests;
		try {
			quests = await source.list();
		} catch (error) {
			Logger.warn(
				`[QUEST MONITOR] source unavailable: ${(error as Error).message}`,
			);
			return this.emptyResult(false, true);
		}

		const stats = source.stats();
		this.log(`pages processed: ${stats.pages}`);
		this.log(`total discovered: ${quests.length}`);
		this.log(`invalid: ${stats.invalid}`);

		if (quests.length === 0) {
			Logger.warn(
				'[QUEST MONITOR] source returned no published quests - no state was changed.',
			);
			return this.emptyResult(false, true);
		}

		// Existing announced/pending rows predate the content-identity column.
		// Backfill them before any duplicate check so a stuck pending twin
		// cannot post before its already-announced owner is visited in the
		// catalogue order.
		let backfilledIdentities = 0;
		for (const row of repositories.listAnnouncements()) {
			if (
				row.content_identity ||
				row.announcement_status === 'baseline'
			) {
				continue;
			}
			try {
				const detail = await source.require(row.quest_id);
				repositories.setAnnouncementIdentity(
					row.quest_id,
					publicQuestIdentity(detail),
				);
				backfilledIdentities++;
			} catch {
				// A quest can disappear from the catalogue; leave its key
				// unknown rather than guessing from private state.
			}
		}
		if (backfilledIdentities > 0) {
			this.log(`backfilled ${backfilledIdentities} content identities`);
		}

		const baselineKey = this.options.baselineConfigKey ?? null;
		const needsBaseline = baselineKey
			? !repositories.getConfig(baselineKey)
			: repositories.countAnnouncements() === 0;
		const seeding = needsBaseline;

		const catchUpKey = this.options.availableCatchUpConfigKey ?? null;
		const catchUpDue = catchUpKey
			? !repositories.getConfig(catchUpKey)
			: false;

		let discovered = 0;
		let alreadyAnnounced = 0;
		let updated = 0;
		let failed = 0;
		let invalid = stats.invalid;
		let rateLimited = false;
		const discoveredIds: string[] = [];

		for (const quest of quests) {
			const existing = repositories.getAnnouncement(quest.id);
			let detail: QuestDetail;

			try {
				detail = await source.require(quest.id);
			} catch (error) {
				invalid++;
				Logger.warn(
					`[QUEST MONITOR] invalid quest ${quest.id}: ${
						(error as Error).message
					}`,
				);
				continue;
			}

			// Published status only - never another account's user_status.
			const publiclyAvailable =
				announcementStatus(detail) === 'available';
			const wouldAnnounce =
				canPost && publiclyAvailable && (!seeding || catchUpDue);

			// Several catalogue ids can describe the same published quest.
			// Track them permanently, but show only the first one publicly.
			const identity = publicQuestIdentity(detail);
			const duplicateOwner = repositories.findAnnouncementByIdentity(
				identity,
				quest.id,
			);
			const isDuplicate =
				Boolean(duplicateOwner) &&
				existing?.announcement_status !== 'announced';
			const shouldAnnounce = wouldAnnounce && !isDuplicate;
			let createdPending = false;
			let promoted = false;
			let demoted = false;

			repositories.transaction(() => {
				// Verified public facts are persisted even for baseline quests.
				this.persistMetadata(detail);

				if (isDuplicate) {
					if (!existing) {
						repositories.recordAnnouncementSeen(
							quest.id,
							'baseline',
						);
					} else {
						repositories.recordAnnouncementSeen(
							quest.id,
							'pending',
						);
						demoted =
							repositories.demoteAnnouncementToBaseline(
								quest.id,
							);
					}
				} else if (!existing) {
					repositories.recordAnnouncementSeen(
						quest.id,
						shouldAnnounce ? 'pending' : 'baseline',
					);
					createdPending = shouldAnnounce;
				} else {
					// Only last_detected_at is bumped; status and message ids
					// are preserved unless the one-time catch-up promotes it.
					repositories.recordAnnouncementSeen(quest.id, 'pending');
					if (
						catchUpDue &&
						publiclyAvailable &&
						existing.announcement_status === 'baseline' &&
						!existing.message_id
					) {
						promoted = repositories.promoteBaselineAnnouncement(
							quest.id,
						);
					}
				}

				// The row exists now (new duplicates are inserted above).
				repositories.setAnnouncementIdentity(quest.id, identity);
			});

			if (isDuplicate && wouldAnnounce && (!existing || demoted)) {
				this.log(
					`duplicate content ${quest.id} of ${
						duplicateOwner?.quest_id ?? 'another id'
					} - tracked without posting`,
				);
			}

			if (createdPending || promoted) {
				discovered++;
				// Baseline and catch-up rows are old quests, not new arrivals:
				// they must never trigger the auto-pilot.
				if (!seeding && !promoted) discoveredIds.push(quest.id);
			}

			if (existing?.announcement_status === 'announced') {
				alreadyAnnounced++;
				const result = await this.updateIfChanged(existing, detail);
				if (result.changed) updated++;
				if (!result.ok) {
					failed++;
					if (result.rateLimited) rateLimited = true;
				}
			}
		}

		if (seeding && baselineKey) {
			repositories.setConfig(
				baselineKey,
				new Date().toISOString(),
			);
		}

		if (catchUpDue && catchUpKey) {
			repositories.setConfig(catchUpKey, new Date().toISOString());
		}

		let announced = 0;

		if (canPost && !rateLimited) {
			for (const row of repositories.listAnnouncements('pending')) {
				const result = await this.announce(row);

				if (result.skipped) {
					// Another instance owns this row right now.
					continue;
				}

				if (result.ok) {
					announced++;
					continue;
				}

				failed++;
				if (result.rateLimited) {
					// Discord asked us to slow down - the remaining rows stay
					// pending and are retried on the next scan.
					Logger.warn(
						'[QUEST MONITOR] rate limited - the remaining announcements are deferred.',
					);
					break;
				}
			}
		}

		this.log(`new detected: ${discovered}`);
		this.log(`already announced: ${alreadyAnnounced}`);
		this.log(`invalid: ${invalid}`);
		this.log(
			`published: ${announced + updated} (${announced} new, ${updated} edits)`,
		);
		if (failed > 0 || discovered > 0 || announced > 0 || updated > 0) {
			Logger.info(
				`Public quest scan: ${discovered} new, ${announced} announced, ${updated} updated, ${failed} deferred${
					seeding ? ' (baseline seeded)' : ''
				}`,
			);
		}

		// Hand the new ids to the listener (the auto-pilot runs them right
		// away). A listener that throws must not break the scan.
		if (discoveredIds.length > 0) {
			try {
				this.options.onDiscovered?.(discoveredIds);
			} catch (error) {
				Logger.warn(
					`[QUEST MONITOR] new-quest listener failed: ${
						(error as Error).message
					}`,
				);
			}
		}

		return {
			discovered,
			announced,
			updated,
			failed,
			seeded: seeding,
			invalid,
			skipped: false,
		};
	}

	/** Stores verified public quest facts - never user or account data. */
	private persistMetadata(detail: QuestDetail): void {
		this.options.repositories.saveQuestMetadata({
			quest_id: detail.id,
			name: detail.name,
			description: detail.description,
			image_url: detail.imageUrl,
			video_url: detail.videoUrl,
			thumbnail_url: detail.thumbnailUrl,
			rewards: JSON.stringify(detail.rewards),
			official_url: detail.ctaLink ?? null,
			availability: detail.eligibility,
			expires_at: detail.expiresAt,
		});
	}

	private async prepareMedia(
		detail: QuestDetail,
		nonce: string | null | undefined,
		withVideo: boolean,
		existingMode: string | null,
	): Promise<{
		options: AnnouncementMediaOptions;
		files: AttachmentBuilder[];
		mode: 'video' | 'image';
	}> {
		const settings = this.settings();
		const base: AnnouncementMediaOptions = {
			imagesEnabled: settings.questImagesEnabled,
			videosEnabled: settings.questVideosEnabled,
			fallback: settings.questMediaFallback,
			...(nonce ? { nonce } : {}),
		};

		let file: AttachmentBuilder | null = null;
		if (withVideo && base.videosEnabled !== false) {
			const download = this.options.downloadVideo ?? downloadQuestVideo;
			const attachment = await download(detail.videoUrl);
			if (attachment) file = attachment.builder;
		}

		const videoAttached = Boolean(file) || existingMode === 'video';
		return {
			options: { ...base, videoAttached },
			files: file ? [file] : [],
			mode: videoAttached ? 'video' : 'image',
		};
	}

	private payload(
		detail: QuestDetail,
		media: Awaited<ReturnType<PublicQuestNotifier['prepareMedia']>>,
	): AnnouncementPayload {
		const row = buildAnnouncementRow(detail, media.options);
		return {
			embeds: [questAnnouncementEmbed(detail, media.options)],
			components: row ? [row] : [],
			...(media.files.length > 0 ? { files: media.files } : {}),
		};
	}

	/**
	 * Edits an existing message only when the publicly visible facts changed.
	 * A NULL fingerprint is filled without an edit, so enabling this feature
	 * on an old database never rewrites its history.
	 */
	private async updateIfChanged(
		row: AnnouncementRow,
		detail: QuestDetail,
	): Promise<{ changed: boolean; ok: boolean; rateLimited: boolean }> {
		const fingerprint = announcementFingerprint(detail);
		const { repositories } = this.options;

		if (row.public_fingerprint === fingerprint) {
			return { changed: false, ok: true, rateLimited: false };
		}
		if (row.public_fingerprint === null) {
			repositories.saveAnnouncementFingerprint(row.quest_id, fingerprint);
			return { changed: false, ok: true, rateLimited: false };
		}
		if (!row.message_id) {
			repositories.saveAnnouncementFingerprint(row.quest_id, fingerprint);
			return { changed: false, ok: true, rateLimited: false };
		}

		// Keep the original nonce and the original media mode. An existing
		// video attachment is never re-uploaded on an edit, and a legacy
		// banner message does not silently turn into a video message.
		const media = await this.prepareMedia(
			detail,
			row.reconcile_nonce,
			false,
			row.media_mode,
		);
		const payload = this.payload(detail, media);

		try {
			await this.applyEdit(
				row.message_id,
				row.channel_id ?? this.settings().publicQuestChannelId ?? '',
				payload,
			);
			repositories.saveAnnouncementFingerprint(row.quest_id, fingerprint);
			this.log(`published update for ${row.quest_id} (message edited)`);
			return { changed: true, ok: true, rateLimited: false };
		} catch (error) {
			const status = (error as { status?: number })?.status;
			repositories.markAnnouncementUpdateFailure(
				row.quest_id,
				(error as Error).message,
			);
			Logger.warn(
				`[QUEST MONITOR] update failed for ${row.quest_id}${
					status ? ` (HTTP ${status})` : ''
				}: ${(error as Error).message}`,
			);
			return {
				changed: false,
				ok: false,
				rateLimited: status === 429,
			};
		}
	}

	private async applyEdit(
		messageId: string,
		channelId: string,
		payload: AnnouncementPayload,
	): Promise<void> {
		if (this.options.editor) {
			await this.options.editor(messageId, channelId, payload);
			return;
		}

		const { client } = this.options;
		if (!client || !channelId) {
			throw new Error('no public quest channel is configured');
		}

		const channel = await client.channels.fetch(channelId);
		if (!channel || !('messages' in channel)) {
			throw new Error(`channel ${channelId} has no message history`);
		}

		const message = await channel.messages.fetch(messageId);
		await message.edit({
			embeds: payload.embeds,
			components: payload.components,
		});
	}

	/** Posts one pending announcement. Never throws. */
	private async announce(
		row: AnnouncementRow,
	): Promise<{
		ok: boolean;
		rateLimited: boolean;
		skipped?: boolean;
	}> {
		const nonce = randomUUID();
		const { repositories } = this.options;
		const retry = row.attempts > 0 || Boolean(row.reconcile_nonce);

		// Claim first. A second instance scanning the same database cannot
		// claim the same pending row while this nonce is fresh, so even a
		// deploy overlap cannot post the quest twice.
		try {
			if (!repositories.claimAnnouncement(row.quest_id, nonce)) {
				Logger.info(
					`[QUEST MONITOR] announcement for ${row.quest_id} is already claimed - skipping a duplicate send.`,
				);
				return { ok: false, rateLimited: false, skipped: true };
			}
		} catch (error) {
			Logger.warn(
				`[QUEST MONITOR] could not claim the announcement for ${
					row.quest_id
				}: ${(error as Error).message}`,
			);
			try {
				repositories.markAnnouncementFailure(
					row.quest_id,
					(error as Error).message,
				);
			} catch {
				// The row may have been removed by a restore.
			}
			return { ok: false, rateLimited: false };
		}

		try {
			const detail = await this.source().require(row.quest_id);

			// If the message went out but the DB write failed, the nonce (or
			// the legacy quest id) is found in channel history. Retries search
			// the whole recent burst, not just the last 50 messages.
			const existing = await this.findExistingMessage(
				nonce,
				row.quest_id,
				retry,
			);
			if (existing) {
				repositories.markAnnouncementAnnounced(
					row.quest_id,
					existing.messageId,
					existing.channelId,
				);
				repositories.saveAnnouncementFingerprint(
					row.quest_id,
					announcementFingerprint(detail),
				);
				this.log(
					`reconciled an already posted announcement for ${row.quest_id}`,
				);
				return { ok: true, rateLimited: false };
			}

			const media = await this.prepareMedia(detail, nonce, true, null);
			const sent = await this.send(this.payload(detail, media));

			repositories.setAnnouncementMediaMode(row.quest_id, media.mode);
			repositories.markAnnouncementAnnounced(
				row.quest_id,
				sent.id,
				sent.channelId,
			);
			repositories.saveAnnouncementFingerprint(
				row.quest_id,
				announcementFingerprint(detail),
			);

			this.log(
				`published ${row.quest_id} (message ${sent.id}${
					media.mode === 'video' ? ', promo video attached' : ''
				})`,
			);
			return { ok: true, rateLimited: false };
		} catch (error) {
			const status = (error as { status?: number })?.status;
			const rateLimited = status === 429;

			try {
				repositories.markAnnouncementFailure(
					row.quest_id,
					(error as Error).message,
				);
			} catch {
				// The row may have been removed by a restore - the next scan
				// recreates it from the catalogue.
			}

			Logger.warn(
				`[QUEST MONITOR] announcement failed for ${row.quest_id}${
					status ? ` (HTTP ${status})` : ''
				}: ${(error as Error).message} - it stays pending and retries later.`,
			);

			return { ok: false, rateLimited };
		}
	}

	private async findExistingMessage(
		nonce: string,
		questId: string,
		deep = false,
	): Promise<{ messageId: string; channelId: string } | null> {
		if (this.options.reconciler) {
			return this.options.reconciler(nonce, questId);
		}

		const { client } = this.options;
		const channelId = this.settings().publicQuestChannelId;
		if (!client || !channelId) return null;

		const channel = await client.channels.fetch(channelId);
		if (!channel || !('messages' in channel)) return null;

		// A fresh attempt only needs the newest page. A retry must also see
		// messages from an earlier batch, otherwise a failed DB write would be
		// followed by a second post of the same quest.
		const maxPages = deep ? 20 : 1;
		let before: string | undefined;

		for (let page = 0; page < maxPages; page++) {
			const messages = await channel.messages.fetch({
				limit: 100,
				...(before ? { before } : {}),
			});
			if (messages.size === 0) break;

			for (const message of messages.values()) {
				const footers = message.embeds
					.map((embed) => embed.footer?.text ?? '')
					.join(' ');

				if (
					footers.includes(nonce) ||
					footers.includes(`Quest ID ${questId}`) ||
					footers.includes(`Quest ID: ${questId}`)
				) {
					return { messageId: message.id, channelId };
				}
			}

			before = messages.last()?.id;
		}

		return null;
	}

	private async send(
		payload: AnnouncementPayload,
	): Promise<{ id: string; channelId: string }> {
		const { sender, client } = this.options;
		const channelId = this.settings().publicQuestChannelId;

		if (sender) {
			return sender(payload);
		}

		if (!client || !channelId) {
			throw new Error('no public quest channel is configured');
		}

		const channel = await client.channels.fetch(channelId);

		if (!channel || !channel.isTextBased() || !('send' in channel)) {
			throw new Error(
				`channel ${channelId} is not a text channel the bot can post to`,
			);
		}

		const message = await channel.send({
			embeds: payload.embeds,
			components: payload.components,
			files: payload.files,
		});

		return { id: message.id, channelId };
	}
}
