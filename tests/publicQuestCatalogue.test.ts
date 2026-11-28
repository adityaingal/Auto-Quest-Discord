import test from 'node:test';
import assert from 'node:assert/strict';

import { Database } from '../bot/database';
import { Repositories } from '../bot/database/repositories';
import {
	PublicQuestCatalogueProvider,
	PUBLIC_CATALOGUE_SOURCE,
} from '../bot/integrations/publicQuestCatalogue';
import { PublicQuestNotifier } from '../bot/services/publicQuestNotifier';
import { publicQuestSource } from '../bot/services/publicQuestSource';
import { QuestEligibility } from '../bot/models/enums';
import { IntegrationUnavailableError } from '../bot/utils/errors';
import { announcementStatus, questAnnouncementEmbed } from '../bot/ui/embeds';

const PAST = new Date(Date.now() - 3600_000).toISOString();
const FUTURE = new Date(Date.now() + 3600_000).toISOString();

type QuestOverrides = {
	name?: string;
	startsAt?: string;
	expiresAt?: string;
	preview?: boolean;
	link?: string | null;
	banner?: string | null;
	tasks?: Record<string, unknown>;
	rewards?: unknown[];
	userStatus?: unknown;
};

/**
 * The documented public API shape, including the account fields that must
 * never reach a public announcement.
 */
function apiQuest(
	id: string,
	overrides: QuestOverrides = {},
): Record<string, unknown> {
	const cta =
		overrides.link === null
			? {}
			: {
					cta_config: {
						link: overrides.link ?? 'https://discord.com/quests/app',
						button_label: 'View Quest',
					},
			  };

	return {
		id,
		config: {
			id,
			messages: {
				quest_name: overrides.name ?? `Quest ${id}`,
				game_title: 'Test Game',
				game_publisher: 'Publisher',
			},
			application: {
				id: 'app-1',
				name: 'Game',
				link: 'https://discord.com/games/app',
			},
			features: 3,
			task_config_v2: {
				tasks: overrides.tasks ?? { WATCH_VIDEO: { target: 60 } },
			},
			rewards_config: {
				rewards: overrides.rewards ?? [
					{
						type: 4,
						sku_id: 'sku-1',
						orb_quantity: 700,
						messages: { name: '700 Orbs' },
					},
				],
				platforms: [0],
			},
			starts_at: overrides.startsAt ?? PAST,
			expires_at: overrides.expiresAt ?? FUTURE,
			assets:
				overrides.banner === null
					? {}
					: { hero: overrides.banner ?? '/assets/hero.png' },
			...cta,
		},
		user_status:
			overrides.userStatus === undefined
				? {
						enrolled_at: PAST,
						completed_at: PAST,
						claimed_at: null,
						progress: { WATCH_VIDEO: { value: 60 } },
						user_id: 'private-user',
						account: 'private-account',
						access_token: 'private-token',
				  }
				: overrides.userStatus,
		targeted_content: [0],
		preview: overrides.preview ?? false,
		private_note: 'do-not-publish',
	};
}

function response(
	body: unknown,
	options: { status?: number; headers?: Record<string, string> } = {},
): Response {
	return new Response(body === null ? null : JSON.stringify(body), {
		status: options.status ?? 200,
		headers: {
			'content-type': 'application/json',
			...options.headers,
		},
	});
}

// ------------------------------------------------------------ configuration

test('the public catalogue only accepts the documented HTTPS host', () => {
	const bad = [
		'http://api.discordquest.com/api/quests',
		'https://discordquest.com.evil.example/api/quests',
		'https://user:pass@api.discordquest.com/api/quests',
	];

	for (const url of bad) {
		assert.throws(
			() => new PublicQuestCatalogueProvider({ url }),
			IntegrationUnavailableError,
			`${url} must be refused`,
		);
	}

	const provider = new PublicQuestCatalogueProvider();
	assert.equal(provider.live, false);
	assert.equal(provider.name, PUBLIC_CATALOGUE_SOURCE);
});

// -------------------------------------------------------- public payload map

test('the public catalogue publishes facts without account state', async () => {
	const calls: { url: string; init?: RequestInit }[] = [];
	const provider = new PublicQuestCatalogueProvider({
		fetch: async (url, init) => {
			calls.push({ url: String(url), init });
			return response([apiQuest('public-1')]);
		},
		sleep: async () => {},
	});

	const views = await provider.list();
	const detail = await provider.require('public-1');
	const published = JSON.stringify({
		views,
		detail,
		embed: questAnnouncementEmbed(detail).toJSON(),
	});

	assert.equal(calls[0].url, 'https://api.discordquest.com/api/quests');
	assert.equal(calls[0].init?.redirect, 'error');
	const headers = calls[0].init?.headers as Record<string, string>;
	assert.equal(headers.accept, 'application/json');
	assert.ok(headers['user-agent']);
	assert.ok(!JSON.stringify(headers).toLowerCase().includes('authorization'));
	assert.ok(!JSON.stringify(headers).toLowerCase().includes('cookie'));

	assert.equal(views.length, 1);
	assert.equal(views[0].source, PUBLIC_CATALOGUE_SOURCE);
	assert.equal(views[0].live, false);
	assert.equal(detail.name, 'Quest public-1');
	assert.equal(detail.eligibility, QuestEligibility.AVAILABLE);
	assert.equal(announcementStatus(detail), 'available');
	assert.equal(detail.rewards[0]?.orbQuantity, 700);
	assert.equal(detail.imageUrl, 'https://cdn.discordapp.com/assets/hero.png');
	assert.equal(
		detail.ctaLink,
		'https://discord.com/quests/app',
	);

	for (const marker of [
		'private-user',
		'private-account',
		'private-token',
		'do-not-publish',
		'user_status',
		'completed_at',
	]) {
		assert.ok(!published.includes(marker), `${marker} reached a public surface`);
	}
	assert.equal(provider.stats().pages, 1);
	assert.equal(provider.stats().total, 1);
});

test('expired and incomplete catalogue entries use published facts only', async () => {
	const provider = new PublicQuestCatalogueProvider({
		fetch: async () =>
			response([
				apiQuest('old', { expiresAt: PAST }),
				apiQuest('lean', {
					banner: null,
					link: null,
					tasks: {},
					rewards: [],
					userStatus: null,
				}),
			]),
		sleep: async () => {},
	});

	const old = await provider.require('old');
	const lean = await provider.require('lean');

	assert.equal(old.eligibility, QuestEligibility.EXPIRED);
	assert.equal(announcementStatus(old), 'expired');
	assert.equal(lean.eligibility, QuestEligibility.AVAILABLE);
	assert.equal(lean.imageUrl, null);
	assert.equal(lean.ctaLink, null);
	assert.deepEqual(lean.tasks, []);
	assert.deepEqual(lean.rewards, []);
});

test('invalid, preview and duplicate catalogue entries are excluded', async () => {
	const provider = new PublicQuestCatalogueProvider({
		fetch: async () =>
			response([
				apiQuest('ok'),
				apiQuest('preview', { preview: true }),
				apiQuest('bad id'),
				{ config: {} },
				null,
				apiQuest('ok', { name: 'Duplicate' }),
			]),
		sleep: async () => {},
	});

	const quests = await provider.list();
	const stats = provider.stats();

	assert.deepEqual(
		quests.map((quest) => quest.id),
		['ok'],
	);
	assert.equal(quests[0].name, 'Quest ok');
	assert.equal(stats.invalid, 4);
	assert.equal(stats.duplicates, 1);
	assert.equal(stats.total, 1);
});

test('a catalogue with no valid quests is reported as unavailable', async () => {
	const provider = new PublicQuestCatalogueProvider({
		fetch: async () => response([null, { config: {} }]),
		sleep: async () => {},
	});

	await assert.rejects(() => provider.list(), IntegrationUnavailableError);
});

// ---------------------------------------------------------------- pagination

test('all numeric pages are accumulated', async () => {
	const urls: string[] = [];
	const provider = new PublicQuestCatalogueProvider({
		fetch: async (url) => {
			urls.push(String(url));
			const page = String(url).includes('page=2') ? 2 : 1;
			return response({
				quests: [apiQuest(`p${page}`)],
				page,
				total_pages: 2,
			});
		},
		sleep: async () => {},
	});

	const quests = await provider.list();

	assert.deepEqual(
		quests.map((quest) => quest.id),
		['p1', 'p2'],
	);
	assert.equal(urls.length, 2);
	assert.equal(provider.stats().pages, 2);
});

test('all cursor pages are accumulated', async () => {
	const urls: string[] = [];
	const provider = new PublicQuestCatalogueProvider({
		fetch: async (url) => {
			urls.push(String(url));
			return String(url).includes('cursor=next-cursor')
				? response({ quests: [apiQuest('c2')], has_more: false })
				: response({
						quests: [apiQuest('c1')],
						cursor: 'next-cursor',
						has_more: true,
				  });
		},
		sleep: async () => {},
	});

	const quests = await provider.list();

	assert.deepEqual(
		quests.map((quest) => quest.id),
		['c1', 'c2'],
	);
	assert.ok(urls[1].includes('cursor=next-cursor'));
});

test('a broken next-page chain cannot fetch forever', async () => {
	let calls = 0;
	const provider = new PublicQuestCatalogueProvider({
		fetch: async (url) => {
			calls++;
			const page = Number(new URL(String(url)).searchParams.get('page') ?? 1);
			return response({
				quests: [apiQuest(`page-${page}`)],
				next_page: page + 1,
			});
		},
		maxPages: 2,
		sleep: async () => {},
	});

	const quests = await provider.list();

	assert.equal(calls, 2);
	assert.equal(quests.length, 2);
	assert.equal(provider.stats().pages, 2);
});

// ------------------------------------------------------- retries and outages

test('temporary HTTP failures are retried with Retry-After', async () => {
	let calls = 0;
	const slept: number[] = [];
	const provider = new PublicQuestCatalogueProvider({
		fetch: async () => {
			calls++;
			return calls === 1
				? response({}, { status: 503, headers: { 'retry-after': '1' } })
				: response([apiQuest('retried')]);
		},
		sleep: async (ms) => {
			slept.push(ms);
		},
	});

	const quests = await provider.list();

	assert.equal(calls, 2);
	assert.deepEqual(slept, [1000]);
	assert.equal(quests[0].id, 'retried');
});

test('network failures are retried with exponential backoff', async () => {
	let calls = 0;
	const slept: number[] = [];
	const provider = new PublicQuestCatalogueProvider({
		fetch: async () => {
			calls++;
			if (calls === 1) throw new Error('socket reset');
			return response([apiQuest('online')]);
		},
		sleep: async (ms) => {
			slept.push(ms);
		},
	});

	const quests = await provider.list();

	assert.equal(calls, 2);
	assert.deepEqual(slept, [500]);
	assert.equal(quests[0].id, 'online');
});

test('an ETag revalidation keeps the cached snapshot on 304', async () => {
	const conditions: (string | undefined)[] = [];
	let calls = 0;
	const provider = new PublicQuestCatalogueProvider({
		cacheMinutes: 0,
		fetch: async (_url, init) => {
			calls++;
			const headers = init?.headers as Record<string, string>;
			conditions.push(headers['if-none-match']);
			return calls === 1
				? response([apiQuest('cached')], {
						headers: { etag: 'W/"catalogue-v1"' },
				  })
				: response(null, { status: 304 });
		},
		sleep: async () => {},
	});

	await provider.reload();
	await provider.reload();

	const quests = await provider.list();
	assert.deepEqual(conditions, [undefined, 'W/"catalogue-v1"']);
	assert.equal(calls, 2);
	assert.deepEqual(
		quests.map((quest) => quest.id),
		['cached'],
	);
	assert.equal(provider.stats().pages, 1);
});

test('a permanent HTTP failure is not retried', async () => {
	let calls = 0;
	const provider = new PublicQuestCatalogueProvider({
		fetch: async () => {
			calls++;
			return response({}, { status: 403 });
		},
		sleep: async () => {
			throw new Error('must not sleep');
		},
	});

	await assert.rejects(() => provider.list(), IntegrationUnavailableError);
	assert.equal(calls, 1);
});

test('an unavailable source changes no announcement state', async () => {
	const db = new Database(':memory:');
	const repositories = new Repositories(db);
	db.migrate();

	const provider = new PublicQuestCatalogueProvider({
		fetch: async () => response({}, { status: 503 }),
		retries: 2,
		sleep: async () => {},
	});
	let posted = 0;
	const notifier = new PublicQuestNotifier({
		repositories,
		catalog: provider,
		source: publicQuestSource(provider),
		channelId: null,
		sender: async () => {
			posted++;
			throw new Error('must not be called');
		},
	});

	const result = await notifier.scan();

	assert.equal(result.skipped, true);
	assert.equal(result.discovered, 0);
	assert.equal(repositories.countAnnouncements(), 0);
	assert.equal(repositories.countQuestMetadata(), 0);
	assert.equal(posted, 0);
	db.close();
});

// ------------------------------------------------ dedupe and restart recovery

test('a new public quest is announced once, even after a restart', async () => {
	const db = new Database(':memory:');
	const repositories = new Repositories(db);
	db.migrate();

	let published = [apiQuest('baseline')];
	const makeProvider = () =>
		new PublicQuestCatalogueProvider({
			fetch: async () => response(published),
			sleep: async () => {},
		});
	const sent: string[] = [];
	const makeNotifier = (provider: PublicQuestCatalogueProvider) =>
		new PublicQuestNotifier({
			repositories,
			catalog: provider,
			source: publicQuestSource(provider),
			channelId: 'public-channel',
			sender: async () => {
				sent.push(`msg-${sent.length + 1}`);
				return { id: `msg-${sent.length}`, channelId: 'public-channel' };
			},
		});

	await makeNotifier(makeProvider()).scan();
	published = [...published, apiQuest('fresh')];

	const discovered = await makeNotifier(makeProvider()).scan();
	assert.equal(discovered.announced, 1);
	assert.deepEqual(sent, ['msg-1']);

	const restarted = await makeNotifier(makeProvider()).scan();
	assert.equal(restarted.announced, 0);
	assert.equal(restarted.discovered, 0);
	assert.equal(sent.length, 1, 'a restart must never repost an old quest');
	assert.equal(
		repositories.getAnnouncement('fresh')?.announcement_status,
		'announced',
	);
	db.close();
});
