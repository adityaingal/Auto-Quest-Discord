import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentBuilder } from 'discord.js';

import { Database, MIGRATIONS } from '../bot/database';
import { Repositories } from '../bot/database/repositories';
import { CatalogProvider } from '../bot/integrations/catalogProvider';
import { IntegrationUnavailableError } from '../bot/utils/errors';
import {
	PublicQuestNotifier,
	type AnnouncementPayload,
} from '../bot/services/publicQuestNotifier';
import { QuestService } from '../bot/services/questService';
import { ProgressService } from '../bot/services/progressService';
import { RewardService } from '../bot/services/rewardService';
import {
	resolveEligibility,
	toQuestDetail,
	toQuestViewFromPayload,
} from '../bot/services/questAdapter';
import { publicQuestSource } from '../bot/services/publicQuestSource';
import type { AutoService } from '../bot/services/autoService';
import { Quest } from '../src/quest';
import { QuestEligibility } from '../bot/models/enums';
import type { QuestDetail } from '../bot/models/quest';
import { AccountScope } from '../bot/services/scope';
import {
	buildPublicQuestPanel,
	buildQuestPanel,
	publicQuestPages,
	PUBLIC_PANEL_IDS,
} from '../bot/ui/panel';
import {
	announcementStatus,
	publicQuestIdentity,
	questAnnouncementEmbed,
	verifiedQuestUrl,
	checkProgressEmbed,
} from '../bot/ui/embeds';
import { buildAnnouncementRow } from '../bot/ui/components';
import { InteractionRouter } from '../bot/commands/interactions';
import { COLORS } from '../bot/ui/theme';
import {
	officialQuestUrl,
	REFERENCE_QUEST_URL,
	verifiedOfficialQuestUrl,
} from '../bot/utils/questUrl';

const FUTURE = new Date(Date.now() + 3600_000).toISOString();
const PAST = new Date(Date.now() - 3600_000).toISOString();

/** The scope the tests work in. */
const SCOPE: AccountScope = { userId: 'user-1', isOperator: false };

type StatusOverrides = {
	expiresAt?: string;
	startsAt?: string;
	enrolledAt?: string | null;
	completedAt?: string | null;
	claimedAt?: string | null;
	value?: number;
	target?: number;
};

/**
 * A quest payload in the shape the live API (and the catalogue snapshot)
 * uses. No token, no account data - only public quest facts.
 */
function shape(id: string, options: StatusOverrides = {}) {
	const target = options.target ?? 60;
	const value = options.completedAt ? target : (options.value ?? 0);

	const userStatus =
		options.completedAt || options.enrolledAt || value > 0
			? {
					enrolled_at: options.enrolledAt ?? PAST,
					completed_at: options.completedAt ?? null,
					claimed_at: options.claimedAt ?? null,
					progress: { WATCH_VIDEO: { value } },
				}
			: null;

	return {
		id,
		config: {
			messages: {
				quest_name: `Quest ${id}`,
				game_title: 'Test Game',
				game_publisher: 'Publisher',
			},
			application: {
				id: 'app-1',
				name: 'Game',
				link: 'https://discord.com/games/abc',
			},
			features: 3,
			task_config_v2: { tasks: { WATCH_VIDEO: { target } } },
			rewards_config: {
				rewards: [
					{
						type: 4,
						sku_id: 'sku-1',
						orb_quantity: 700,
						messages: { name: '700 Orbs' },
					},
				],
				platforms: [0],
			},
			starts_at: options.startsAt ?? PAST,
			expires_at: options.expiresAt ?? FUTURE,
			assets: { hero: '/assets/hero.png' },
			cta_config: {
				link: 'https://discord.com/quests/abc',
				button_label: 'View Quest',
			},
		},
		user_status: userStatus,
		targeted_content: [],
		preview: false,
	} as never;
}

function tempCatalogue(
	t: { after(fn: () => void): void },
	ids: string[],
): { dir: string; file: string; catalog: CatalogProvider } {
	const dir = mkdtempSync(join(tmpdir(), 'quest-public-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const file = join(dir, 'quest.json');
	writeCatalogue(file, ids);

	return { dir, file, catalog: new CatalogProvider(file) };
}

function writeCatalogue(file: string, ids: string[]): void {
	writeFileSync(
		file,
		JSON.stringify({ quests: ids.map((id) => shape(id)) }),
	);
}

/** Different ids carrying the same published quest facts. */
function writeDuplicateCatalogue(file: string, ids: string[]): void {
	const quests = ids.map((id) => {
		const base = shape(id) as unknown as Record<string, unknown>;
		const config = base.config as Record<string, unknown>;
		const messages = config.messages as Record<string, unknown>;
		return {
			...base,
			config: {
				...config,
				messages: {
					...messages,
					quest_name: 'Same Published Quest',
					game_title: 'Same Published Game',
				},
			},
		};
	});
	writeFileSync(file, JSON.stringify({ quests }));
}

/** A quest whose catalogue entry publishes an official promo video. */
function writeVideoCatalogue(file: string, id: string): void {
	const base = shape(id) as unknown as Record<string, unknown>;
	const config = base.config as Record<string, unknown>;

	writeFileSync(
		file,
		JSON.stringify({
			quests: [
				{
					...base,
					config: {
						...config,
						video_metadata: {
							assets: {
								video_player_video: `quests/${id}/promo.mp4`,
							},
						},
					},
				},
			],
		}),
	);
}

function fakeLinked() {
	return {
		listFor: async () => {
			throw new IntegrationUnavailableError('Live quest data', 'test');
		},
		require: async () => {
			throw new IntegrationUnavailableError('Live quest data', 'test');
		},
		claim: async () => ({ claimed: false, message: 'n/a' }),
		rewardCode: async () => ({ code: 'ABC', platform: 0 }),
	};
}

// ------------------------------------------------------------- migrations

test('migrations v1-v9 are unchanged and v10+ are additive', () => {
	assert.deepEqual(
		MIGRATIONS.map((migration) => migration.version),
		[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
	);

	const v9 = MIGRATIONS.find((migration) => migration.version === 9)!;
	assert.equal(v9.name, 'quest_announcements');
	assert.ok(v9.sql.includes('quest_id TEXT PRIMARY KEY'));
	assert.ok(v9.sql.includes('first_discovered_at'));
	assert.ok(v9.sql.includes('last_detected_at'));
	assert.ok(v9.sql.includes('announcement_status'));
	assert.ok(v9.sql.includes('message_id'));
	assert.ok(v9.sql.includes('channel_id'));
	assert.ok(v9.sql.includes('idx_quest_announcements_status'));

	const v10 = MIGRATIONS.find((migration) => migration.version === 10)!;
	assert.equal(v10.name, 'quest_media_membership_and_backup_state');
	assert.ok(v10.sql.includes('ALTER TABLE quest_announcements ADD COLUMN'));
	assert.ok(v10.sql.includes('quest_metadata'));
	assert.ok(v10.sql.includes('guild_membership'));
	assert.ok(v10.sql.includes('webhook_backup_state'));
	assert.ok(!v10.sql.includes('DELETE FROM quest_announcements'));
	assert.ok(!v10.sql.includes('DROP TABLE quest_announcements'));

	const v11 = MIGRATIONS.find((migration) => migration.version === 11)!;
	assert.equal(v11.name, 'quest_announcement_public_update_state');
	assert.ok(v11.sql.includes('ADD COLUMN public_fingerprint'));
	assert.ok(!v11.sql.includes('DELETE'));
	assert.ok(!v11.sql.includes('DROP'));

	const v12 = MIGRATIONS.find((migration) => migration.version === 12)!;
	assert.equal(v12.name, 'quest_announcement_content_identity');
	assert.ok(v12.sql.includes('ADD COLUMN content_identity'));
	assert.ok(!v12.sql.includes('DELETE'));
	assert.ok(!v12.sql.includes('DROP'));

	const v13 = MIGRATIONS.find((migration) => migration.version === 13)!;
	assert.equal(v13.name, 'quest_announcement_media_mode');
	assert.ok(v13.sql.includes('ADD COLUMN media_mode'));
	assert.ok(!v13.sql.includes('DELETE'));
	assert.ok(!v13.sql.includes('DROP'));

	const v14 = MIGRATIONS.find((migration) => migration.version === 14)!;
	assert.equal(v14.name, 'quest_attempt_tracking');
	// Additive columns on quest_progress only: attempt/error/retry tracking.
	assert.ok(v14.sql.includes('ALTER TABLE quest_progress ADD COLUMN task_type'));
	assert.ok(v14.sql.includes('ALTER TABLE quest_progress ADD COLUMN support_status'));
	assert.ok(v14.sql.includes('ALTER TABLE quest_progress ADD COLUMN last_attempt_at'));
	assert.ok(v14.sql.includes('ALTER TABLE quest_progress ADD COLUMN last_error'));
	assert.ok(v14.sql.includes('ALTER TABLE quest_progress ADD COLUMN retry_count'));
	assert.ok(v14.sql.includes('ALTER TABLE quest_progress ADD COLUMN last_result'));
	assert.ok(!v14.sql.includes('DELETE'));
	assert.ok(!v14.sql.includes('DROP'));

	const v15 = MIGRATIONS.find((migration) => migration.version === 15)!;
	assert.equal(v15.name, 'token_auth_state');
	// Additive columns on tokens only: persistent session auth diagnostics.
	assert.ok(v15.sql.includes('ALTER TABLE tokens ADD COLUMN auth_state'));
	assert.ok(v15.sql.includes('ALTER TABLE tokens ADD COLUMN last_auth_at'));
	assert.ok(v15.sql.includes('ALTER TABLE tokens ADD COLUMN last_auth_http_status'));
	assert.ok(v15.sql.includes('ALTER TABLE tokens ADD COLUMN last_auth_error'));
	assert.ok(v15.sql.includes('ALTER TABLE tokens ADD COLUMN last_auth_failure_at'));
	assert.ok(!v15.sql.includes('DELETE'));
	assert.ok(!v15.sql.includes('DROP'));
});

test('published variants with different assets and start times share one identity', () => {
	const original = toQuestDetail(
		Quest.create(shape('variant-a', { startsAt: '2026-11-18T23:50:00Z' })),
		'',
		true,
	);
	const variant: QuestDetail = {
		...original,
		id: 'variant-b',
		startsAt: '2026-11-19T08:00:00Z',
		imageUrl: 'https://cdn.discordapp.com/quests/variant-b/banner.jpg',
		thumbnailUrl: 'https://cdn.discordapp.com/quests/variant-b/banner.jpg',
		videoUrl: 'https://cdn.discordapp.com/quests/variant-b/video.mp4',
	};

	assert.equal(publicQuestIdentity(original), publicQuestIdentity(variant));

	const differentReward: QuestDetail = {
		...variant,
		rewards: variant.rewards.map((reward) => ({
			...reward,
			skuId: 'a-different-sku',
		})),
	};
	assert.notEqual(publicQuestIdentity(original), publicQuestIdentity(differentReward));
});

// ------------------------------------------------- status mapping (part 1)

test('an expired quest is reported as Expired, not folded into Unavailable', () => {
	const expired = Quest.create(shape('e1', { expiresAt: PAST }));
	assert.equal(resolveEligibility(expired), QuestEligibility.EXPIRED);
});

test('a completed quest stays Completed even after its expiry date', () => {
	const completed = Quest.create(
		shape('e2', { expiresAt: PAST, completedAt: PAST }),
	);
	assert.equal(resolveEligibility(completed), QuestEligibility.COMPLETED);
});

test('enrolled, in progress and available states are detected', () => {
	const enrolled = Quest.create(shape('e3', { enrolledAt: PAST }));
	assert.equal(resolveEligibility(enrolled), QuestEligibility.ENROLLED);

	const progressing = Quest.create(shape('e4', { value: 30 }));
	assert.equal(resolveEligibility(progressing), QuestEligibility.IN_PROGRESS);

	const available = Quest.create(shape('e5'));
	assert.equal(resolveEligibility(available), QuestEligibility.AVAILABLE);
});

test('the reward status uses the enum for the completed check', async () => {
	const db = new Database(':memory:');
	db.migrate();
	const repositories = new Repositories(db);
	const rewardService = new RewardService(repositories, fakeLinked() as never);

	const done = toQuestViewFromPayload(
		shape('r1', { completedAt: PAST, claimedAt: null }),
	);
	const open = toQuestViewFromPayload(shape('r2'));

	assert.equal(rewardService.buildStatus(done).eligible, true);
	assert.equal(rewardService.buildStatus(open).eligible, false);

	db.close();
});

// ---------------------------------------------------- announcement embed

test('the redesigned announcement carries the facts and no private data', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'quest-embed-'));
	writeCatalogue(join(dir, 'quest.json'), ['ann-1']);
	const provider = new CatalogProvider(join(dir, 'quest.json'));
	const detail = await provider.require('ann-1');
	rmSync(dir, { recursive: true, force: true });

	const embed = questAnnouncementEmbed(detail, { nonce: 'nonce-1' }).toJSON() as {
		title?: string;
		description?: string;
		image?: { url?: string };
		thumbnail?: { url?: string };
		url?: string;
		color?: number;
		footer?: { text?: string };
	};
	const text = JSON.stringify(embed);

	assert.equal(embed.title, 'New Quest Available!');
	assert.equal(embed.color, COLORS.primary);
	assert.equal(embed.url, 'https://canary.discord.com/quests/ann-1');
	assert.ok(embed.image?.url?.includes('assets/hero.png'));
	assert.equal(
		(embed.description?.match(/🟢 Available|🔵 Upcoming|🔴 Expired|⚫ Unavailable/g) ?? [])
			.length,
		1,
		'the status must appear exactly once',
	);

	for (const marker of [
		'Quest Info',
		'🎮 Game Name: Test Game',
		'🏷️ Quest Name: Quest ann-1',
		'📅 Start At: <t:',
		'🗓️ Expire At: <t:',
		'📱 Application: Game',
		'✨ Features: 2',
		'━━━━━━━━━━━━━━━━━━',
		'Tasks',
		'• Watch video 🎬 for 1 minute',
		'Rewards',
		'🏆 Reward Type: Discord Orbs',
		'🎟️ SKU ID: `sku-1`',
		'🏷️ Name: 700 Orbs',
		'💎 Orbs Amount: 700',
	]) {
		assert.ok(text.includes(marker), `missing marker: ${marker}`);
	}
	assert.equal(
		(embed.description?.match(/━━━━━━━━━━━━━━━━━━/g) ?? []).length,
		3,
		'the status, Quest Info, Tasks and Rewards need consistent separators',
	);
	assert.ok(!embed.description?.includes('\n\n'), 'no empty lines');
	assert.ok(embed.footer?.text?.includes('Quest ID: ann-1'));
	assert.ok(embed.footer?.text?.includes('source: catalogue'));
	assert.ok(embed.footer?.text?.includes('ref nonce-1'));

	// Nothing account or user specific may leak into a public message.
	assert.ok(!text.includes('user_id'));
	assert.ok(!text.includes('user_status'));
	assert.ok(!text.includes('token'));

	const row = buildAnnouncementRow(detail);
	assert.ok(row, 'a catalogue https URL should produce a button row');
	const buttons = row.toJSON() as {
		components: {
			custom_id?: string;
			url?: string;
			label?: string;
		}[];
	};
	const labels = buttons.components.map((component) => component.label);
	assert.deepEqual(labels, ['▶ Start', '🔗 View Quest']);
	assert.equal(
		buttons.components.find((component) => component.label === '🔗 View Quest')?.url,
		'https://canary.discord.com/quests/ann-1',
	);
	assert.ok(
		buttons.components.every((component) => component.url?.startsWith('https:')),
	);
	assert.ok(
		buttons.components.every((component) => !component.custom_id),
		'link buttons must not use interaction callbacks',
	);
	assert.ok(!text.includes('Refresh'));
	assert.ok(!text.includes('Available Quests'));
});

test('missing banner, rewards and tasks are handled without invented facts', () => {
	const detail = toQuestViewFromPayload(shape('lean')) as QuestDetail;
	const bare: QuestDetail = {
		...detail,
		imageUrl: null,
		thumbnailUrl: null,
		rewards: [],
		tasks: [],
		taskTypes: [],
	};

	const embed = questAnnouncementEmbed(bare, { fallback: 'neutral' }).toJSON() as {
		image?: unknown;
		thumbnail?: unknown;
		description?: string;
	};

	assert.equal(embed.image, undefined);
	assert.ok(embed.description?.includes('No official banner'));
	assert.equal(embed.thumbnail, undefined);
	assert.ok(embed.description?.includes('No tasks were published'));
	assert.ok(embed.description?.includes('No reward was advertised'));
	assert.ok(!embed.description?.includes('unknown reward'));
});

test('a reward without an icon stays in the text section', () => {
	const detail = toQuestViewFromPayload(shape('no-reward-icon')) as QuestDetail;
	const noIcon: QuestDetail = {
		...detail,
		rewards: detail.rewards.map((reward) => ({ ...reward, imageUrl: null })),
	};

	const embed = questAnnouncementEmbed(noIcon).toJSON() as {
		thumbnail?: unknown;
		description?: string;
	};
	assert.equal(embed.thumbnail, undefined);
	assert.ok(embed.description?.includes('🏆 Reward Type: Discord Orbs'));
	assert.ok(embed.description?.includes('🎟️ SKU ID: `sku-1`'));
	assert.ok(!embed.description?.includes('\n\n'));
});

test('multiple published tasks are rendered dynamically', () => {
	const detail = toQuestViewFromPayload(shape('multi')) as QuestDetail;
	const multi: QuestDetail = {
		...detail,
		tasks: [
			{ type: 'PLAY_ON_DESKTOP', target: 900 },
			{ type: 'PLAY_ON_XBOX', target: 900 },
			{ type: 'PLAY_ON_PLAYSTATION', target: 900 },
		],
	};

	const embed = questAnnouncementEmbed(multi).toJSON() as {
		description?: string;
	};
	assert.ok(embed.description?.includes('• Play on Desktop 🖥️ for 15 minutes'));
	assert.ok(embed.description?.includes('• Play on Xbox 🎮 for 15 minutes'));
	assert.ok(embed.description?.includes('• Play on PlayStation 🎮 for 15 minutes'));
});

test('a published feature list is reported as a count', () => {
	const detail = toQuestViewFromPayload(shape('features')) as QuestDetail;
	const listed: QuestDetail = { ...detail, features: [3, 9, 13] };

	const embed = questAnnouncementEmbed(listed).toJSON() as {
		description?: string;
	};
	assert.ok(embed.description?.includes('✨ Features: 3'));
});

test('expired and upcoming quests use the right status and buttons', () => {
	const detail = toQuestViewFromPayload(shape('status')) as QuestDetail;

	const expired: QuestDetail = { ...detail, eligibility: QuestEligibility.EXPIRED };
	const upcoming: QuestDetail = { ...detail, startsAt: FUTURE };
	const unavailable: QuestDetail = {
		...detail,
		eligibility: QuestEligibility.UNAVAILABLE,
	};

	assert.equal(announcementStatus(expired), 'expired');
	assert.equal(announcementStatus(upcoming), 'upcoming');
	assert.equal(announcementStatus(unavailable), 'unavailable');

	const completed = toQuestViewFromPayload(
		shape('completed', { completedAt: PAST }),
	) as QuestDetail;
	assert.equal(announcementStatus(completed), 'available');
	assert.ok(
		!JSON.stringify(questAnnouncementEmbed(completed).toJSON()).includes('Completed'),
		'user_status from the catalogue snapshot must not appear publicly',
	);

	const expiredEmbed = questAnnouncementEmbed(expired).toJSON() as {
		color?: number;
		description?: string;
	};
	const upcomingEmbed = questAnnouncementEmbed(upcoming).toJSON() as {
		color?: number;
		description?: string;
	};
	const unavailableEmbed = questAnnouncementEmbed(unavailable).toJSON() as {
		color?: number;
		description?: string;
	};
	assert.equal(expiredEmbed.color, COLORS.danger);
	assert.ok(expiredEmbed.description?.includes('🔴 Expired'));
	assert.equal(upcomingEmbed.color, COLORS.info);
	assert.ok(upcomingEmbed.description?.includes('🔵 Upcoming'));
	assert.equal(unavailableEmbed.color, COLORS.neutral);
	assert.ok(unavailableEmbed.description?.includes('⚫ Unavailable'));

	const expiredRow = buildAnnouncementRow(expired)?.toJSON() as {
		components: { label?: string }[];
	} | undefined;
	assert.deepEqual(
		expiredRow?.components.map((component) => component.label),
		['🔗 View Quest'],
	);
});

test('oversized catalogue values stay within Discord embed limits', () => {
	const detail = toQuestViewFromPayload(shape('long')) as QuestDetail;
	const huge = 'x'.repeat(6000);
	const long: QuestDetail = {
		...detail,
		name: huge,
		gameTitle: huge,
		applicationName: huge,
		features: 0xffff,
		tasks: [{ type: huge, target: 900 }],
		rewards: [{ ...detail.rewards[0], name: huge, skuId: huge }],
	};

	const embed = questAnnouncementEmbed(long, { nonce: huge }).toJSON() as {
		title?: string;
		description?: string;
		footer?: { text?: string };
	};

	assert.ok((embed.title?.length ?? 0) <= 256);
	assert.ok((embed.description?.length ?? 0) <= 4096);
	assert.ok((embed.footer?.text?.length ?? 0) <= 2048);
});

test('live session account labels never reach the public footer', () => {
	const detail = toQuestDetail(
		Quest.create(shape('live-2')),
		'user-session (private-account)',
		true,
	);
	const embed = questAnnouncementEmbed(detail).toJSON() as {
		footer?: { text?: string };
	};

	assert.ok(embed.footer?.text?.includes('source: live-session'));
	assert.ok(!embed.footer?.text?.includes('private-account'));
});

test('a public catalogue quest is announced with no account details', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const sent: AnnouncementPayload[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		source: publicQuestSource(catalog),
		channelId: 'channel-1',
		sender: async (payload) => {
			sent.push(payload);
			return { id: `msg-${sent.length}`, channelId: 'channel-1' };
		},
	});

	await notifier.scan(); // baseline: only the catalogue quest
	writeCatalogue(file, ['q1', 'public-1']);
	const result = await notifier.scan();

	assert.equal(result.announced, 1);
	assert.equal(sent.length, 1);
	const embed = sent[0].embeds[0].toJSON() as {
		description?: string;
		footer?: { text?: string };
	};
	const text = JSON.stringify(embed);
	assert.ok(embed.description?.includes('🟢 Available'));
	assert.ok(embed.footer?.text?.includes('source: catalogue'));
	assert.ok(!text.includes('private-account'));
	assert.ok(!text.includes('user_id'));
	assert.ok(!text.includes('user_status'));
	assert.equal(repositories.getAnnouncement('public-1')?.message_id, 'msg-1');
});

test('the public source never changes a published expiry date', async (t) => {
	const { catalog } = tempCatalogue(t, ['same']);
	const source = publicQuestSource(catalog);

	const listed = await source.list();
	const quest = listed.find((entry) => entry.id === 'same');
	assert.ok(quest);
	assert.equal(quest.expiresAt, FUTURE);
	assert.equal(source.live, false);
});

test('official Canary URLs are generated per quest and validated', () => {
	assert.equal(officialQuestUrl('1564712834909077515'), REFERENCE_QUEST_URL);
	assert.equal(
		officialQuestUrl('1439764528715010058'),
		'https://canary.discord.com/quests/1439764528715010058',
	);
	assert.equal(officialQuestUrl(null), null);
	assert.equal(officialQuestUrl('bad id'), null);
	assert.equal(verifiedOfficialQuestUrl('https://evil.example/quests/1'), null);
	assert.equal(verifiedOfficialQuestUrl('http://canary.discord.com/quests/1'), null);
	assert.equal(verifiedOfficialQuestUrl('https://canary.discord.com/other/1'), null);
});

test('the reference URL is used only for its own quest', () => {
	const detail = toQuestViewFromPayload(
		shape('1439764528715010058'),
	) as QuestDetail;
	const embed = questAnnouncementEmbed(detail).toJSON() as {
		url?: string;
	};
	const buttons = buildAnnouncementRow(detail)?.toJSON() as {
		components: { label?: string; url?: string }[];
	};
	const viewUrl = buttons.components.find(
		(component) => component.label === '🔗 View Quest',
	)?.url;

	assert.equal(
		embed.url,
		'https://canary.discord.com/quests/1439764528715010058',
	);
	assert.equal(viewUrl, embed.url);
	assert.notEqual(viewUrl, REFERENCE_QUEST_URL);
});

test('the specific quest opens the supplied Canary URL', () => {
	const detail = toQuestViewFromPayload(
		shape('1564712834909077515'),
	) as QuestDetail;
	const embed = questAnnouncementEmbed(detail).toJSON() as {
		url?: string;
	};
	const buttons = buildAnnouncementRow(detail)?.toJSON() as {
		components: { label?: string; url?: string }[];
	};
	const viewUrl = buttons.components.find(
		(component) => component.label === '🔗 View Quest',
	)?.url;

	assert.equal(embed.url, REFERENCE_QUEST_URL);
	assert.equal(viewUrl, REFERENCE_QUEST_URL);
});

test('an invalid Start destination never renders Start', () => {
	const detail = toQuestViewFromPayload(shape('no-url')) as QuestDetail;
	const row = buildAnnouncementRow({
		...detail,
		ctaLink: 'http://evil.example/claim',
		applicationLink: null,
	});
	const buttons = row?.toJSON() as {
		components: { label?: string; url?: string }[];
	};

	assert.deepEqual(
		buttons.components.map((component) => component.label),
		['🔗 View Quest'],
	);
	assert.ok(!JSON.stringify(buttons).includes('evil.example'));
});

test('only a verified https URL becomes a button', () => {
	assert.equal(verifiedQuestUrl({ ctaLink: null }), null);
	assert.equal(verifiedQuestUrl({ ctaLink: 'javascript:alert(1)' }), null);
	assert.equal(verifiedQuestUrl({ ctaLink: 'http://evil.example' }), null);
	assert.equal(
		verifiedQuestUrl({ ctaLink: 'https://discord.com/quests/x' }),
		'https://discord.com/quests/x',
	);
});

// ----------------------------------------------------- notifier (part 2)

test('the first scan seeds a baseline instead of announcing everything', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['q1', 'q2']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const sent: AnnouncementPayload[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async (payload) => {
			sent.push(payload);
			return { id: `msg-${sent.length}`, channelId: 'channel-1' };
		},
	});

	const first = await notifier.scan();
	assert.equal(first.seeded, true);
	assert.equal(first.announced, 0);
	assert.equal(sent.length, 0, 'the baseline must not be announced');
	assert.equal(repositories.countAnnouncements(), 2);

	const second = await notifier.scan();
	assert.equal(second.seeded, false);
	assert.equal(sent.length, 0, 'a second scan must not repost');
});

test('the first scan announces available quests but still baselines expired ones', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['expired', 'live']);
	writeFileSync(
		file,
		JSON.stringify({
			quests: [shape('expired', { expiresAt: PAST }), shape('live')],
		}),
	);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const sent: AnnouncementPayload[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		baselineConfigKey: 'baseline',
		availableCatchUpConfigKey: 'catchup',
		channelId: 'channel-1',
		sender: async (payload) => {
			sent.push(payload);
			return { id: `msg-${sent.length}`, channelId: 'channel-1' };
		},
	});

	const first = await notifier.scan();
	assert.equal(first.seeded, true);
	assert.equal(first.announced, 1);
	assert.equal(sent.length, 1);
	assert.ok(JSON.stringify(sent[0].embeds[0].toJSON()).includes('Quest live'));
	assert.equal(
		repositories.getAnnouncement('expired')?.announcement_status,
		'baseline',
	);
	assert.equal(
		repositories.getAnnouncement('live')?.announcement_status,
		'announced',
	);
	assert.ok(repositories.getConfig('catchup'));

	const second = await notifier.scan();
	assert.equal(second.announced, 0);
	assert.equal(sent.length, 1, 'a catch-up must never repost');
});

test('already seeded available quests are promoted once', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['live', 'expired']);
	writeFileSync(
		file,
		JSON.stringify({
			quests: [shape('live'), shape('expired', { expiresAt: PAST })],
		}),
	);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	repositories.setConfig('baseline', new Date().toISOString());
	repositories.recordAnnouncementSeen('live', 'baseline');
	repositories.recordAnnouncementSeen('expired', 'baseline');

	const sent: AnnouncementPayload[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		baselineConfigKey: 'baseline',
		availableCatchUpConfigKey: 'catchup',
		channelId: 'channel-1',
		sender: async (payload) => {
			sent.push(payload);
			return { id: `msg-${sent.length}`, channelId: 'channel-1' };
		},
	});

	const first = await notifier.scan();
	assert.equal(first.seeded, false);
	assert.equal(first.announced, 1);
	assert.equal(sent.length, 1);
	assert.equal(
		repositories.getAnnouncement('live')?.announcement_status,
		'announced',
	);
	assert.equal(
		repositories.getAnnouncement('expired')?.announcement_status,
		'baseline',
	);

	const second = await notifier.scan();
	assert.equal(second.announced, 0);
	assert.equal(sent.length, 1, 'a promoted row must not be posted twice');
});

test('a new id with identical published content is not announced again', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['first']);
	writeDuplicateCatalogue(file, ['first']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const sent: AnnouncementPayload[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		baselineConfigKey: 'baseline',
		availableCatchUpConfigKey: 'catchup',
		channelId: 'channel-1',
		sender: async (payload) => {
			sent.push(payload);
			return { id: `msg-${sent.length}`, channelId: 'channel-1' };
		},
	});

	const first = await notifier.scan();
	assert.equal(first.announced, 1);
	assert.equal(sent.length, 1);

	writeDuplicateCatalogue(file, ['first', 'duplicate-id']);
	const second = await notifier.scan();
	assert.equal(second.announced, 0);
	assert.equal(sent.length, 1, 'same content under a new id must stay silent');

	const owner = repositories.getAnnouncement('first')!;
	const duplicate = repositories.getAnnouncement('duplicate-id')!;
	assert.equal(duplicate.announcement_status, 'baseline');
	assert.equal(duplicate.content_identity, owner.content_identity);
	assert.ok(owner.content_identity);

	// And it stays silent on every later scan.
	await notifier.scan();
	assert.equal(sent.length, 1);
});

test('an official promo replaces the banner when video sending is enabled', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['promo-quest']);
	writeVideoCatalogue(file, 'promo-quest');
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	let downloads = 0;
	const sent: AnnouncementPayload[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		baselineConfigKey: 'baseline',
		availableCatchUpConfigKey: 'catchup',
		channelId: 'channel-1',
		downloadVideo: async (url) => {
			downloads++;
			assert.ok(url?.includes('promo.mp4'));
			return {
				builder: new AttachmentBuilder(Buffer.from('video'), {
					name: 'quest-promo.mp4',
				}),
				filename: 'quest-promo.mp4',
				bytes: 5,
			};
		},
		sender: async (payload) => {
			sent.push(payload);
			return { id: 'msg-1', channelId: 'channel-1' };
		},
	});

	const result = await notifier.scan();

	assert.equal(result.announced, 1);
	assert.equal(downloads, 1);
	assert.equal(sent[0].files?.length, 1);
	const embed = sent[0].embeds[0].toJSON() as { image?: unknown };
	assert.equal(embed.image, undefined, 'no banner beside the playable promo');
	assert.equal(repositories.getAnnouncement('promo-quest')?.media_mode, 'video');
});

test('the banner is kept when video sending is disabled', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['promo-quest']);
	writeVideoCatalogue(file, 'promo-quest');
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	let downloads = 0;
	const sent: AnnouncementPayload[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		baselineConfigKey: 'baseline',
		availableCatchUpConfigKey: 'catchup',
		channelId: 'channel-1',
		getSettings: () => ({
			questMonitoringEnabled: true,
			questMonitorIntervalMinutes: 10,
			publicQuestChannelId: 'channel-1',
			questImagesEnabled: true,
			questVideosEnabled: false,
			questMediaFallback: 'omit',
		}),
		downloadVideo: async () => {
			downloads++;
			return null;
		},
		sender: async (payload) => {
			sent.push(payload);
			return { id: 'msg-1', channelId: 'channel-1' };
		},
	});

	const result = await notifier.scan();

	assert.equal(result.announced, 1);
	assert.equal(downloads, 0, 'no download when videos are disabled');
	assert.equal(sent[0].files, undefined);
	const embed = sent[0].embeds[0].toJSON() as { image?: unknown };
	assert.ok(embed.image, 'the official banner stays when no video is attached');
	assert.equal(repositories.getAnnouncement('promo-quest')?.media_mode, 'image');
});

test('a legacy pending twin is silenced by its announced owner', async (t) => {
	// The duplicate id appears first in the catalogue, while the already
	// posted owner would otherwise be visited later. The startup backfill
	// must still give both rows the same identity before the decision.
	const { file, catalog } = tempCatalogue(t, ['duplicate-id', 'owner']);
	writeDuplicateCatalogue(file, ['duplicate-id', 'owner']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	repositories.recordAnnouncementSeen('owner', 'baseline');
	repositories.markAnnouncementAnnounced('owner', 'msg-1', 'channel-1');
	repositories.recordAnnouncementSeen('duplicate-id', 'pending');
	assert.equal(repositories.getAnnouncement('owner')?.content_identity, null);

	let sent = 0;
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async () => {
			sent++;
			throw new Error('a pending legacy twin must not be posted');
		},
	});

	const result = await notifier.scan();

	assert.equal(sent, 0);
	assert.equal(result.announced, 0);
	assert.equal(
		repositories.getAnnouncement('duplicate-id')?.announcement_status,
		'baseline',
	);
	assert.equal(
		repositories.getAnnouncement('duplicate-id')?.content_identity,
		repositories.getAnnouncement('owner')?.content_identity,
	);
});

test('a newly discovered quest is announced exactly once', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const sent: AnnouncementPayload[] = [];
	const makeNotifier = () =>
		new PublicQuestNotifier({
			repositories,
			catalog,
			channelId: 'channel-1',
			sender: async (payload) => {
				sent.push(payload);
				return { id: `msg-${sent.length}`, channelId: 'channel-1' };
			},
		});

	const notifier = makeNotifier();
	await notifier.scan(); // baseline

	writeCatalogue(file, ['q1', 'brand-new']);

	const discovered = await notifier.scan();
	assert.equal(discovered.discovered, 1);
	assert.equal(discovered.announced, 1);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].embeds.length, 1, 'one announcement must be one embed');
	assert.equal(
		sent[0].embeds[0].toJSON().title,
		'New Quest Available!',
	);

	const row = repositories.getAnnouncement('brand-new');
	assert.equal(row?.announcement_status, 'announced');
	assert.equal(row?.message_id, 'msg-1');
	assert.equal(row?.channel_id, 'channel-1');

	// Scanning again (and even restarting the notifier) never reposts.
	await notifier.scan();
	const restarted = makeNotifier();
	await restarted.scan();
	assert.equal(sent.length, 1, 'a restart must not repost');
});

test('a discovery is reported to the listener, the baseline is not', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const seen: string[][] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async (payload) => ({
			id: `msg-${payload.embeds.length}`,
			channelId: 'channel-1',
		}),
		onDiscovered: (ids) => seen.push(ids),
	});

	await notifier.scan(); // baseline - must not trigger the listener
	assert.deepEqual(seen, []);

	writeCatalogue(file, ['q1', 'brand-new']);
	await notifier.scan();
	assert.deepEqual(seen, [['brand-new']]);

	// No new quest, no call.
	await notifier.scan();
	assert.equal(seen.length, 1);
});

test('a rate limited announcement stays pending and is retried later', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	let failing = true;
	const sent: AnnouncementPayload[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async (payload) => {
			if (failing) {
				const error = new Error('rate limited') as Error & {
					status: number;
				};
				error.status = 429;
				throw error;
			}
			sent.push(payload);
			return { id: `msg-${sent.length}`, channelId: 'channel-1' };
		},
	});

	await notifier.scan(); // baseline
	writeCatalogue(file, ['q1', 'q2']);

	const limited = await notifier.scan();
	assert.equal(limited.discovered, 1);
	assert.equal(limited.announced, 0);
	assert.equal(limited.failed, 1);
	assert.equal(
		repositories.getAnnouncement('q2')?.announcement_status,
		'pending',
		'a failed announcement must stay pending',
	);

	failing = false;
	// Simulate the lease expiring before the next 10-minute scan.
	db.run(
		`UPDATE quest_announcements
			SET updated_at = '2020-01-01 00:00:00'
		  WHERE quest_id = 'q2'`,
	);
	const retried = await notifier.scan();
	assert.equal(retried.announced, 1);
	assert.equal(sent.length, 1);
	assert.equal(
		repositories.getAnnouncement('q2')?.announcement_status,
		'announced',
	);
});

test('without a channel the notifier tracks quests but never posts', async (t) => {
	const { catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: null,
		sender: async () => {
			throw new Error('must not be called');
		},
	});

	assert.equal(notifier.enabled, false);
	const result = await notifier.scan();
	assert.equal(result.seeded, true);
	assert.equal(repositories.countAnnouncements(), 1);
});

test('a live monitoring override stops posting without losing tracking', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	let posted = 0;
	let enabled = false;
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async () => {
			posted++;
			return { id: `msg-${posted}`, channelId: 'channel-1' };
		},
		getSettings: () => ({
			questMonitoringEnabled: enabled,
			questMonitorIntervalMinutes: 15,
			publicQuestChannelId: 'channel-1',
			questImagesEnabled: true,
			questVideosEnabled: true,
			questMediaFallback: 'neutral',
		}),
	});

	assert.equal(notifier.enabled, false);
	await notifier.scan(); // baseline while off
	writeCatalogue(file, ['q1', 'q2']);
	await notifier.scan();
	assert.equal(posted, 0);

	enabled = true;
	assert.equal(notifier.enabled, true);
	const after = await notifier.scan();
	assert.equal(after.discovered, 0, 'the old quest must not become new again');
	assert.equal(posted, 0);
	assert.equal(repositories.countAnnouncements(), 2);
});

test('a sent message with a failed DB write is reconciled, not reposted', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	let sent = 0;
	let seenNonce = '';
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async () => {
			sent++;
			return { id: 'msg-lost', channelId: 'channel-1' };
		},
		reconciler: async (wanted, questId) => {
			seenNonce = wanted;
			assert.equal(questId, 'q2');
			return { messageId: 'msg-lost', channelId: 'channel-1' };
		},
	});

	await notifier.scan(); // baseline
	writeCatalogue(file, ['q1', 'q2']);

	const result = await notifier.scan();
	assert.equal(result.announced, 1);
	assert.equal(sent, 0, 'the reconciler must prevent a second post');
	assert.equal(seenNonce.length, 36, 'a random nonce must be stored first');
	assert.equal(repositories.getAnnouncement('q2')?.message_id, 'msg-lost');
	assert.equal(repositories.getAnnouncement('q2')?.reconcile_nonce, seenNonce);
});

test('two overlapping scans post a pending quest only once', async (t) => {
	const { catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	repositories.recordAnnouncementSeen('q1', 'pending');

	let sent = 0;
	const sender = async () => {
		sent++;
		return { id: `msg-${sent}`, channelId: 'channel-1' };
	};
	const makeNotifier = () =>
		new PublicQuestNotifier({
			repositories,
			catalog,
			channelId: 'channel-1',
			sender,
		});

	const [first, second] = await Promise.all([
		makeNotifier().scan(),
		makeNotifier().scan(),
	]);

	assert.equal(sent, 1, 'only the process that claimed the row may send');
	assert.equal(first.announced + second.announced, 1);
	assert.equal(
		repositories.getAnnouncement('q1')?.announcement_status,
		'announced',
	);
});

test('a retry finds a posted message beyond the first history page', async (t) => {
	const { catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	repositories.recordAnnouncementSeen('q1', 'pending');
	repositories.beginAnnouncementAttempt('q1', 'old-nonce');
	// A prior attempt is only reclaimable after its lease expires.
	db.run(
		`UPDATE quest_announcements
			SET updated_at = '2020-01-01 00:00:00'
		  WHERE quest_id = 'q1'`,
	);

	const page = (entries: Array<{ id: string; footer: string }>) => {
		const items = entries.map(({ id, footer }) => ({
			id,
			embeds: [{ footer: { text: footer } }],
		}));
		return {
			size: items.length,
			values: () => items[Symbol.iterator](),
			last: () => items[items.length - 1],
		};
	};

	const newest = page([{ id: 'm-2', footer: 'unrelated message' }]);
	const older = page([
		{
			id: 'old-msg',
			footer: 'Quest Completer | Quest ID: q1 | ref old-nonce',
		},
	]);
	const client = {
		channels: {
			fetch: async () => ({
				messages: {
					fetch: async ({ before }: { before?: string }) =>
						before ? older : newest,
				},
			}),
		},
	} as never;

	let sent = 0;
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		client,
		sender: async () => {
			sent++;
			throw new Error('must not be called');
		},
	});

	const result = await notifier.scan();

	assert.equal(result.announced, 1);
	assert.equal(sent, 0, 'an older matching message must stop the repost');
	assert.equal(repositories.getAnnouncement('q1')?.message_id, 'old-msg');
});

test('a scan persists verified metadata without adding video buttons', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['q1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	// Every catalogue entry gets an official promo video.
	const writeWithVideo = (ids: string[]) => {
		const quests = ids.map((id) => {
			const base = shape(id) as unknown as {
				id: string;
				config: Record<string, unknown>;
			};

			return {
				...base,
				config: {
					...base.config,
					video_metadata: {
						assets: {
							video_player_video:
								'https://cdn.discordapp.com/promo.webm',
						},
					},
				},
			};
		});

		writeFileSync(file, JSON.stringify({ quests }));
	};
	writeWithVideo(['q1']);

	const sent: AnnouncementPayload[] = [];
	let videos = false;
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async (payload) => {
			sent.push(payload);
			return { id: `msg-${sent.length}`, channelId: 'channel-1' };
		},
		getSettings: () => ({
			questMonitoringEnabled: true,
			questMonitorIntervalMinutes: 15,
			publicQuestChannelId: 'channel-1',
			questImagesEnabled: true,
			questVideosEnabled: videos,
			questMediaFallback: 'omit',
		}),
	});

	await notifier.scan(); // baseline still persists metadata
	assert.equal(repositories.countQuestMetadata(), 1);
	const metadata = repositories.getQuestMetadata('q1')!;
	assert.equal(metadata.video_url, 'https://cdn.discordapp.com/promo.webm');
	assert.equal(metadata.first_detected_at.length > 0, true);

	writeWithVideo(['q1', 'q2']);
	videos = false;
	await notifier.scan();

	writeWithVideo(['q1', 'q2', 'q3']);
	videos = true;
	await notifier.scan();

	assert.equal(sent.length, 2);
	for (const payload of sent) {
		const buttons = JSON.stringify(payload.components);
		assert.ok(buttons.includes('▶ Start'));
		assert.ok(buttons.includes('🔗 View Quest'));
		assert.ok(!buttons.includes('Watch Promo'));
	}
});

test('published metadata changes edit the message instead of reposting', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['seed']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const sent: AnnouncementPayload[] = [];
	const edited: { messageId: string; payload: AnnouncementPayload }[] = [];
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async (payload) => {
			sent.push(payload);
			return { id: `msg-${sent.length}`, channelId: 'channel-1' };
		},
		editor: async (messageId, channelId, payload) => {
			edited.push({ messageId, payload });
			return { id: messageId, channelId };
		},
	});

	await notifier.scan(); // baseline
	writeCatalogue(file, ['seed', 'q1']);
	const announced = await notifier.scan();
	assert.equal(announced.announced, 1);
	assert.equal(edited.length, 0, 'a new announcement does not edit old messages');

	const firstFingerprint = repositories.getAnnouncement('q1')?.public_fingerprint;
	assert.ok(firstFingerprint, 'a published message must record its fingerprint');

	const renamed = shape('q1') as unknown as {
		config: { messages: Record<string, unknown> };
	};
	renamed.config.messages.quest_name = 'Renamed Quest';
	writeFileSync(file, JSON.stringify({ quests: [shape('seed'), renamed] }));

	const updated = await notifier.scan();
	assert.equal(updated.updated, 1);
	assert.equal(updated.announced, 0);
	assert.equal(sent.length, 1, 'a metadata change must not create a new post');
	assert.equal(edited.length, 1);
	assert.equal(edited[0].messageId, 'msg-1');
	assert.ok(
		JSON.stringify(edited[0].payload.embeds[0].toJSON()).includes('Renamed Quest'),
	);
	assert.notEqual(
		repositories.getAnnouncement('q1')?.public_fingerprint,
		firstFingerprint,
	);

	const repeat = await notifier.scan();
	assert.equal(repeat.updated, 0);
	assert.equal(edited.length, 1, 'an unchanged message must not be edited again');
});

test('an old announcement with no fingerprint is not back-edited', async (t) => {
	const { catalog } = tempCatalogue(t, ['legacy']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	repositories.recordAnnouncementSeen('legacy', 'pending');
	repositories.markAnnouncementAnnounced('legacy', 'msg-old', 'channel-1');
	assert.equal(
		repositories.getAnnouncement('legacy')?.public_fingerprint,
		null,
	);

	let edits = 0;
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog,
		channelId: 'channel-1',
		sender: async () => {
			throw new Error('must not post');
		},
		editor: async () => {
			edits++;
			throw new Error('must not edit');
		},
	});

	const result = await notifier.scan();

	assert.equal(result.updated, 0);
	assert.equal(result.failed, 0);
	assert.equal(edits, 0);
	assert.ok(repositories.getAnnouncement('legacy')?.public_fingerprint);
});

// --------------------------------------------------- public panel (part 4)

test('the public browser paginates beyond 25 quests', () => {
	const quests = Array.from({ length: 60 }, (_, index) =>
		toQuestViewFromPayload(shape(`p${index}`)),
	);

	const pages = publicQuestPages(quests);
	assert.equal(pages.length, 3);
	assert.equal(pages[0].length, 25);
	assert.equal(pages[2].length, 10);

	const panel = buildPublicQuestPanel(quests, 999); // clamped to the last page
	const menu = panel.components[0].toJSON() as {
		components: { options: unknown[] }[];
	};
	assert.equal(menu.components[0].options.length, 10);

	const embed = panel.embeds[0].toJSON();
	assert.equal(embed.footer?.text?.includes('Page 3/3'), true);

	// Every page lists at most 25 entries (Discord's dropdown limit).
	for (const page of [0, 1, 2]) {
		const slice = publicQuestPages(quests)[page];
		assert.ok(slice.length <= 25);
	}
});

test('no panel ever exceeds the five component rows Discord allows', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'quest-rows-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, 'quest.json');
	// 30 quests -> two pages -> the pagination row is present (worst case
	// for the panel: six rows before the fix that merged the run buttons).
	writeFileSync(
		file,
		JSON.stringify({
			quests: Array.from({ length: 30 }, (_, index) =>
				shape(`row-${index}`),
			),
		}),
	);
	const catalog = new CatalogProvider(file);
	const detail = await catalog.require('row-0');
	const quests = await catalog.list();

	const rowIds = (payload: {
		components: { toJSON(): { components: unknown[] } }[];
	}) =>
		payload.components.flatMap((row) =>
			(row.toJSON().components as { custom_id?: string }[]).map(
				(component) => component.custom_id ?? '',
			),
		);

	const panel = buildQuestPanel(detail, quests, 0, null, 'all');
	assert.ok(
		panel.components.length <= 5,
		`the quest panel must not send more than 5 rows (sent ${panel.components.length})`,
	);

	const ids = rowIds(panel);
	assert.ok(
		ids.includes('quest:check_all'),
		'the check-all button stays on the panel',
	);
	assert.ok(
		ids.some((id) => id.startsWith('quest:panel_complete_all:')),
		'the complete-all button stays on the panel',
	);

	// The public browser and the announcement must respect the limit too.
	const publicPanel = buildPublicQuestPanel(quests, 0);
	assert.ok(publicPanel.components.length <= 5);
});

test('the public panel shows availability and expired states', () => {
	const quests = [
		toQuestViewFromPayload(shape('open')),
		toQuestViewFromPayload(shape('old', { expiresAt: PAST })),
	];

	const panel = buildPublicQuestPanel(quests, 0);
	const description = panel.embeds[0].toJSON().description ?? '';

	assert.ok(description.includes('Available'));
	assert.ok(description.includes('Expired'));
	assert.ok(description.includes('Quest open'));
	assert.ok(description.includes('Quest old'));
});

test('the public browser routes without ever building a scope', async (t) => {
	const { catalog } = tempCatalogue(t, ['q1', 'q2', 'q3']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();

	let scopeCalls = 0;
	const services = {
		catalog,
		scopeFor: () => {
			scopeCalls++;
			return { userId: 'someone', isOperator: false };
		},
	} as never;

	const router = new InteractionRouter(services);

	const capture: {
		updated: { embeds?: { toJSON(): { title?: string } }[] } | null;
		replied: { embeds?: { toJSON(): { title?: string } }[] } | null;
	} = { updated: null, replied: null };

	type UpdatePayload = { embeds?: { toJSON(): { title?: string } }[] };
	type ReplyPayload = { embeds?: { toJSON(): { title?: string } }[] };

	const base = {
		type: 3,
		user: { id: 'user-9' },
		isMessageComponent: () => true,
		isStringSelectMenu: () => false,
		isButton: () => true,
		isRepliable: () => true,
		reply: async (payload: ReplyPayload) => {
			capture.replied = payload;
		},
		update: async (payload: UpdatePayload) => {
			capture.updated = payload;
		},
	};

	// Next page.
	await router.handle({
		...base,
		customId: 'quest:pub_next:0',
	} as never);
	assert.equal(capture.updated?.embeds?.[0].toJSON().title, 'AVAILABLE QUESTS');

	// Refresh.
	await router.handle({
		...base,
		customId: 'quest:pub_refresh:0',
	} as never);
	assert.equal(capture.updated?.embeds?.[0].toJSON().title, 'AVAILABLE QUESTS');

	// Quest Details (first quest of the page).
	await router.handle({
		...base,
		customId: 'quest:pub_details:0',
	} as never);
	assert.equal(capture.updated?.embeds?.[0].toJSON().title, 'QUEST: Quest q1');

	// Select menu opens the detail view.
	await router.handle({
		...base,
		customId: 'quest:pub_select:0',
		isStringSelectMenu: () => true,
		values: ['q3'],
	} as never);
	assert.equal(capture.updated?.embeds?.[0].toJSON().title, 'QUEST: Quest q3');

	// The "Available Quests" button of an announcement.
	await router.handle({
		...base,
		customId: 'quest:ann_quests',
	} as never);
	assert.equal(capture.replied?.embeds?.[0].toJSON().title, 'AVAILABLE QUESTS');

	assert.equal(
		scopeCalls,
		0,
		'public handlers must never resolve an account scope',
	);
});

test('an unauthorized user cannot operate the owner panel', async () => {
	const services = {
		config: { ownerIds: ['owner-1'] },
		adminService: { isWhitelistedAdmin: () => false },
	} as never;

	const router = new InteractionRouter(services);

	const capture: { replied: { content?: string } | null } = { replied: null };
	const interaction = {
		type: 3,
		customId: 'owner:panel_select:0',
		user: { id: 'stranger' },
		member: null,
		values: ['admin.stats'],
		isStringSelectMenu: () => true,
		isRepliable: () => true,
		showModal: async () => {
			throw new Error('a modal must not be shown to a stranger');
		},
		reply: async (payload: { content?: string }) => {
			capture.replied = payload;
		},
	} as never;

	await router.handle(interaction);

	assert.ok(capture.replied, 'the interaction must be answered');
	assert.match(
		String(capture.replied?.content),
		/owner and admins only/,
		'the denial must be shown',
	);
});

// ----------------------------------------------- check all progress (p5)

test('check all progress summarises only the caller and syncs status', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'quest-check-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, 'quest.json');
	writeFileSync(
		file,
		JSON.stringify({
			quests: [
				shape('ok'),
				shape('old', { expiresAt: PAST }),
				shape('done', { completedAt: PAST, claimedAt: null }),
			],
		}),
	);
	const catalog = new CatalogProvider(file);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	const progressService = new ProgressService(repositories);
	const questService = new QuestService(
		repositories,
		catalog,
		fakeLinked() as never,
		undefined,
		progressService,
	);

	// Another user's data must stay untouched.
	repositories.saveProgress({
		discord_user_id: 'user-2',
		quest_id: 'ok',
		status: 'in-progress',
		value: 1,
		target: 60,
		percent: 2,
		enrolled_at: null,
		completed_at: null,
		claimed_at: null,
	});

	const summary = await questService.checkAll(SCOPE);

	assert.equal(summary.total, 3);
	assert.equal(summary.available, 1);
	assert.equal(summary.expired, 1);
	assert.equal(summary.completed, 1);
	assert.equal(summary.claimable, 1, 'completed but unclaimed');
	assert.equal(summary.live, false, 'no authenticated account answered');

	// Progress was recorded for the caller only - the values come from the
	// quest data (target from the task config, value from the snapshot).
	const mine = repositories.listProgress('user-1');
	assert.deepEqual(
		mine.map((row) => row.quest_id).sort(),
		['done', 'ok', 'old'],
	);
	assert.equal(repositories.getProgress('user-2', 'ok')?.value, 1);

	// Percentages come from the verified values.
	const done = mine.find((row) => row.quest_id === 'done');
	assert.equal(done?.status, QuestEligibility.COMPLETED);
	assert.equal(done?.percent, 100);

	const embed = checkProgressEmbed(summary).toJSON();
	const text = JSON.stringify(embed);
	assert.ok(text.includes('Total quests'));
	assert.ok(text.includes('Completed'));
	assert.ok(text.includes('Expired'));
	assert.ok(text.includes('Claimable rewards'));
	assert.ok(text.includes('Nothing was claimed automatically'));
	// Support counts cover active quests only: 1 available (supported task),
	// the expired and completed quests are excluded from the actionable total.
	assert.ok(text.includes('Automation support (active quests)'));
	assert.ok(text.includes('Supported: 1'));
	assert.ok(text.includes('(2) are excluded'));
});

test('a live account refresh updates the stored progress', async (t) => {
	const { catalog } = tempCatalogue(t, ['live-quest']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	const progressService = new ProgressService(repositories);

	// One account of the caller answers with a live quest.
	const autoService = {
		listAllLiveQuests: async () => [
			{
				account: 'acc-1',
				quests: [
					shape('live-quest', {
						enrolledAt: PAST,
						value: 30,
						target: 60,
					}),
				],
				error: null,
			},
		],
	} as never;

	const questService = new QuestService(
		repositories,
		catalog,
		fakeLinked() as never,
		autoService,
		progressService,
	);

	const summary = await questService.checkAll(SCOPE);

	assert.equal(summary.live, true);
	assert.deepEqual(summary.accounts, ['acc-1']);

	const stored = repositories.getProgress('user-1', 'live-quest');
	assert.ok(stored, 'the refreshed progress must be stored');
	assert.equal(stored.value, 30);
	assert.equal(stored.target, 60);
	assert.equal(stored.percent, 50);
	assert.equal(stored.status, QuestEligibility.IN_PROGRESS);
});

test('a stored completion is restored when the live source loses it', async (t) => {
	const { catalog } = tempCatalogue(t, ['fading']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	const progressService = new ProgressService(repositories);
	const questService = new QuestService(
		repositories,
		catalog,
		fakeLinked() as never,
		undefined,
		progressService,
	);

	// Discord reported the completion earlier and it was recorded.
	repositories.saveProgress({
		discord_user_id: 'user-1',
		quest_id: 'fading',
		status: QuestEligibility.COMPLETED,
		value: 60,
		target: 60,
		percent: 100,
		enrolled_at: PAST,
		completed_at: PAST,
		claimed_at: null,
	});

	// The catalogue snapshot has no user status (the live source lost it).
	const detail = await questService.status('fading', SCOPE);

	assert.equal(detail.eligibility, QuestEligibility.COMPLETED);
	assert.equal(detail.progress?.completedAt, PAST);
	assert.equal(detail.progress?.percent, 100);
});

test('the progress transition is written to the history', async (t) => {
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	const progressService = new ProgressService(repositories);

	const started = toQuestViewFromPayload(
		shape('h1', { enrolledAt: PAST, value: 30, target: 60 }),
	);
	progressService.record('user-1', started);

	const finished = toQuestViewFromPayload(
		shape('h1', { completedAt: PAST }),
	);
	progressService.record('user-1', finished);

	const stored = repositories.getProgress('user-1', 'h1');
	assert.equal(stored?.status, QuestEligibility.COMPLETED);
	assert.equal(stored?.percent, 100);

	const history = repositories.listHistory('user-1');
	assert.ok(history.some((entry) => entry.event_type === 'tracked'));
	assert.ok(history.some((entry) => entry.event_type === 'progress'));
});

// -------------------------------------------- refresh & stale catalogue

test('refresh reloads the catalogue file and triggers the hook', async (t) => {
	const { file, catalog } = tempCatalogue(t, ['r1']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	const progressService = new ProgressService(repositories);
	const questService = new QuestService(
		repositories,
		catalog,
		fakeLinked() as never,
		undefined,
		progressService,
	);

	let hookCalls = 0;
	questService.onRefresh = () => {
		hookCalls++;
	};

	const first = await questService.refresh(SCOPE);
	assert.equal(first.quests.length, 1);

	// The file changes on disk - the old cache must not hide the new quest.
	writeCatalogue(file, ['r1', 'r2']);

	const second = await questService.refresh(SCOPE);
	assert.equal(second.quests.length, 2, 'the reloaded file is picked up');
	assert.equal(hookCalls, 2, 'the notifier hook runs after every refresh');
	assert.ok(
		repositories
			.listQuestRecords()
			.some((record) => record.quest_id === 'r2'),
	);
});

test('refresh aggregates the quests of every account', async (t) => {
	const { catalog } = tempCatalogue(t, []);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);
	const progressService = new ProgressService(repositories);

	const autoService = {
		listAllLiveQuests: async () => [
			{ account: 'acc-1', quests: [shape('only-a')], error: null },
			{ account: 'acc-2', quests: [shape('only-b')], error: null },
		],
	} as never;

	const questService = new QuestService(
		repositories,
		catalog,
		fakeLinked() as never,
		autoService,
		progressService,
	);

	const result = await questService.refresh(SCOPE);
	const ids = result.quests.map((quest) => quest.id).sort();

	assert.deepEqual(ids, ['only-a', 'only-b'], 'both accounts are kept');
	assert.equal(result.live, true);
	assert.ok(result.source.includes('acc-1'));
	assert.ok(result.source.includes('acc-2'));
});

test('a throwing live source falls back to the catalogue', async (t) => {
	const { catalog } = tempCatalogue(t, ['safe-fallback']);
	const db = new Database(':memory:');
	t.after(() => db.close());
	db.migrate();
	const repositories = new Repositories(db);

	const throwing = {
		listLiveQuests: async () => {
			throw new Error('network is down');
		},
	} as never;

	const questService = new QuestService(
		repositories,
		catalog,
		fakeLinked() as never,
		throwing,
	);

	const result = await questService.list(SCOPE);

	assert.equal(result.source, 'catalogue');
	assert.equal(result.quests.length, 1);
});
