import test from 'node:test';
import assert from 'node:assert/strict';
import { EmbedBuilder, type User } from 'discord.js';
import {
	COLORS,
	formatDuration,
	renderProgressBar,
	relativeTime,
} from '../bot/ui/theme';
import {
	errorEmbed,
	questDetailEmbed,
	questListEmbed,
	questPanelEmbed,
	questQueueEmbed,
	queueEntriesFromResults,
	questResultsEmbed,
	type QueueEntry,
} from '../bot/ui/embeds';
import {
	buildOwnerPanel,
	buildOwnerProfilePanel,
	buildQuestPanel,
	filterQuests,
	OWNER_COMMANDS,
	OWNER_COMMAND_IDS,
	OWNER_PANEL_IDS,
	ownerCommandModal,
	ownerProfileModal,
} from '../bot/ui/panel';
import {
	AppError,
	ConfigError,
	IntegrationUnavailableError,
	PermissionError,
	toUserMessage,
} from '../bot/utils/errors';
import { loadConfig } from '../bot/config';
import { QuestEligibility } from '../bot/models/enums';
import { buildQuestSelect } from '../bot/ui/components';
import { InteractionRouter } from '../bot/commands/interactions';
import { handlePrefixCommand } from '../bot/commands/prefix';

function questStub() {
	return {
		id: 'quest-1',
		name: 'Test Quest',
		applicationId: 'app-1',
		applicationName: 'Game',
		applicationLink: null,
		features: 3,
		gameTitle: 'Game',
		publisher: 'Publisher',
		contentType: 11,
		platforms: [0],
		tasks: [{ type: 'PLAY_ON_DESKTOP', target: 900 }],
		taskTypes: ['PLAY_ON_DESKTOP'],
		eligibility: QuestEligibility.IN_PROGRESS,
		progress: {
			value: 450,
			target: 900,
			percent: 50,
			enrolledAt: null,
			completedAt: null,
			claimedAt: null,
		},
		rewards: [
			{
				name: '700 Orbs',
				type: 4,
				orbQuantity: 700,
				redemptionLink: null,
				instructions: null,
			},
		],
		expiresAt: new Date(Date.now() + 3600_000).toISOString(),
		startsAt: new Date(Date.now() - 3600_000).toISOString(),
		source: 'catalogue',
		live: false,
		imageUrl: null,
	};
}

test('the progress bar renders the percentage', () => {
	const bar = renderProgressBar(50, 10);

	assert.equal(bar.length, 14);
	assert.ok(bar.startsWith('█████░░░░░'));
	assert.ok(bar.endsWith('50%'));
});

test('the progress bar clamps out of range values', () => {
	assert.ok(renderProgressBar(-10).endsWith('0%'));
	assert.ok(renderProgressBar(180).endsWith('100%'));
});

test('durations are formatted', () => {
	assert.equal(formatDuration(0), '0s');
	assert.equal(formatDuration(45), '45s');
	assert.equal(formatDuration(90), '1m 30s');
	assert.equal(formatDuration(3700), '1h 1m');
});

test('relative time handles missing timestamps', () => {
	assert.equal(relativeTime(null), 'never');
	assert.equal(relativeTime(new Date().toISOString()), 'just now');
});

test('the quest list embed contains the quest names', () => {
	const embed = questListEmbed([questStub()], 'catalogue', false);
	const json = embed.toJSON();

	assert.equal(json.title, 'QUEST COMPLETER');
	assert.ok(
		JSON.stringify(json.fields).includes('Test Quest'),
		'quest name missing',
	);
});

test('the quest detail embed contains status, tasks and rewards', () => {
	const embed = questDetailEmbed({
		...questStub(),
		description: null,
		sharePolicy: null,
		ctaLabel: null,
		ctaLink: null,
		videoUrl: null,
		thumbnailUrl: null,
	});
	const json = embed.toJSON();
	const text = JSON.stringify(json);

	assert.ok(text.includes('In progress'));
	assert.ok(text.includes('PLAY_ON_DESKTOP'));
	assert.ok(text.includes('700 Orbs'));
	assert.ok(text.includes('50%'));
});

test('the manual filter keeps only manual/unsupported quests', () => {
	const quests: Array<{
		id: string;
		taskTypes: string[];
		supportStatus?: string;
	}> = [
		{ id: 'a', taskTypes: ['WATCH_VIDEO'], supportStatus: 'supported' },
		{
			id: 'b',
			taskTypes: ['PLAY_ON_XBOX'],
			supportStatus: 'manual_action_required',
		},
		{ id: 'c', taskTypes: ['SOMETHING_NEW'], supportStatus: 'unsupported' },
		{ id: 'd', taskTypes: ['PLAY_ON_DESKTOP'] },
	];

	assert.deepEqual(
		filterQuests(quests, 'manual').map((quest) => quest.id),
		['b', 'c'],
	);
	assert.equal(filterQuests(quests, 'all').length, 4);
});

test('the quest panel never sends a select menu with zero options', () => {
	// Regression: an empty filter (e.g. Manual with no manual quests) used
	// to build a 0-option dropdown -> Discord BASE_TYPE_BAD_LENGTH.
	const detail = {
		...questStub(),
		description: null,
		sharePolicy: null,
		ctaLabel: null,
		ctaLink: null,
		videoUrl: null,
		thumbnailUrl: null,
	};
	const panel = buildQuestPanel(detail as never, [questStub()], 0, null, 'manual');

	assert.ok(panel.components.length <= 5);
	for (const row of panel.components) {
		for (const component of row.toJSON().components as Array<{
			type?: number;
			options?: unknown[];
		}>) {
			if (component.type === 3) {
				assert.ok((component.options?.length ?? 0) >= 1);
			}
		}
	}
});

test('the legacy quest dropdown falls back to a disabled placeholder', () => {
	const row = buildQuestSelect([], 0).toJSON();
	const menu = row.components[0] as {
		disabled?: boolean;
		options: { value: string }[];
	};

	assert.equal(menu.disabled, true);
	assert.equal(menu.options.length, 1);
	assert.equal(menu.options[0].value, '__none__');
});

function queueEntry(overrides: Partial<QueueEntry>): QueueEntry {
	return {
		name: 'Quest',
		account: 'main',
		taskType: 'WATCH_VIDEO',
		value: 0,
		target: 100,
		state: 'queued',
		questId: 'q1',
		supportStatus: 'supported',
		startedAt: null,
		completedAt: null,
		attempts: 1,
		errorMessage: null,
		...overrides,
	};
}

function fieldValue(json: {
	fields?: { name: string; value: string }[];
}, name: string): string {
	return (
		json.fields?.find((field) => field.name.startsWith(name))?.value ?? ''
	);
}

test('the live queue panel shows current, completed, pending and failed quests', () => {
	const entries = [
		queueEntry({
			name: 'Running Quest',
			questId: 'run-1',
			state: 'running',
			value: 45,
			startedAt: '2026-12-12T14:32:10.000Z',
		}),
		queueEntry({
			name: 'Done Quest',
			questId: 'done-1',
			state: 'done',
			value: 100,
			completedAt: '2026-12-12T14:35:20.000Z',
		}),
		queueEntry({ name: 'Waiting Quest', questId: 'wait-1' }),
		queueEntry({
			name: 'Broken Quest',
			questId: 'fail-1',
			state: 'failed',
			errorMessage: '401: Unauthorized',
			attempts: 3,
		}),
	];

	const json = questQueueEmbed(entries, ['main'], 1, 4).toJSON();
	const description = json.description ?? '';

	assert.equal(json.title, 'QUEST COMPLETION CENTER');
	assert.ok(description.includes('CURRENT QUEST'));
	assert.ok(description.includes('Queue Position: 1/4'));
	assert.ok(description.includes('Running Quest'));
	assert.ok(description.includes('run-1'));
	assert.ok(description.includes('PROCESSING'));
	assert.ok(description.includes('45%'));
	assert.ok(description.includes('14:32:10'));
	assert.ok(description.includes('Supported'));

	const overview = fieldValue(json, 'Queue Overview');
	assert.ok(overview.includes('Total: 4'));
	assert.ok(overview.includes('Completed: 1'));
	assert.ok(overview.includes('Pending: 1'));
	assert.ok(overview.includes('Failed: 1'));

	const completed = fieldValue(json, 'Completed Quests');
	assert.ok(completed.includes('QUEST COMPLETED'));
	assert.ok(completed.includes('Done Quest'));
	assert.ok(completed.includes('done-1'));
	assert.ok(completed.includes('Account: main'));
	assert.ok(completed.includes('VERIFIED'));
	assert.ok(completed.includes('14:35:20'));

	const pending = fieldValue(json, 'Pending Quests');
	assert.ok(pending.includes('WAITING #1'));
	assert.ok(pending.includes('Waiting Quest'));
	assert.ok(pending.includes('wait-1'));

	const failed = fieldValue(json, 'Failed Quests');
	assert.ok(failed.includes('Broken Quest'));
	assert.ok(failed.includes('fail-1'));
	assert.ok(failed.includes('AUTH_REJECTED'));
	assert.ok(failed.includes('attempts: 3'));
	assert.ok(failed.includes('Retry: no'));
});

test('completed quests are newest first and paginated three per page', () => {
	const entries = [1, 2, 3, 4].map((index) =>
		queueEntry({
			name: `Done ${index}`,
			questId: `done-${index}`,
			state: 'done',
			value: 100,
			completedAt: `2026-12-12T1${index}:00:00.000Z`,
		}),
	);

	const page0 = fieldValue(
		questQueueEmbed(entries, ['main'], 4, 4, 0).toJSON(),
		'Completed Quests',
	);
	assert.ok(page0.includes('Done 4'));
	assert.ok(page0.includes('Done 3'));
	assert.ok(!page0.includes('Done 1'));
	assert.ok(page0.indexOf('Done 4') < page0.indexOf('Done 3'));

	const page1 = fieldValue(
		questQueueEmbed(entries, ['main'], 4, 4, 1).toJSON(),
		'Completed Quests',
	);
	assert.ok(page1.includes('Done 1'));
	assert.ok(!page1.includes('Done 4'));
});

test('a running quest at 100% is never shown as completed', () => {
	const entries = [
		queueEntry({
			name: 'Almost Quest',
			questId: 'almost-1',
			state: 'running',
			value: 100,
			target: 100,
		}),
	];

	const json = questQueueEmbed(entries, ['main'], 0, 1).toJSON();
	assert.ok((json.description ?? '').includes('PROCESSING'));
	assert.ok(
		fieldValue(json, 'Completed Quests').includes(
			'No quests completed yet',
		),
	);
	assert.ok(
		!fieldValue(json, 'Completed Quests').includes('Almost Quest'),
	);
});

test('the live queue panel respects Discord embed limits with many quests', () => {
	const entries = Array.from({ length: 40 }, (_, index) =>
		queueEntry({
			name: `Quest ${index} ${'x'.repeat(80)}`,
			questId: `q-${index}`,
			state: index % 3 === 0 ? 'failed' : index % 3 === 1 ? 'done' : 'queued',
			value: 100,
			completedAt:
				index % 3 === 1 ? '2026-12-12T12:00:00.000Z' : null,
			errorMessage:
				index % 3 === 0 ? '401: Unauthorized' : null,
		}),
	);

	const json = questQueueEmbed(entries, ['main'], 13, 40, 0).toJSON();
	assert.ok((json.fields?.length ?? 0) <= 25);
	assert.ok((json.description?.length ?? 0) <= 4096);
	for (const field of json.fields ?? []) {
		assert.ok(field.value.length <= 1024, field.name);
		assert.ok(field.name.length <= 256, field.name);
	}
});

test('the quest panel shows READ-ONLY MODE when automation is disabled', () => {
	const quest = {
		...questStub(),
		supportStatus: 'supported' as const,
	};
	const json = questPanelEmbed(quest, 'main', 'all', false).toJSON();
	const text = JSON.stringify(json);

	assert.ok(text.includes('READ-ONLY MODE'));
	assert.ok(text.includes('QUEST_AUTOMATION=false'));
});

test('dashboard entries rebuild from stored rows without false completion', () => {
	const names = new Map([
		['done-1', 'Done Quest'],
		['fail-1', 'Broken Quest'],
		['manual-1', 'Console Quest'],
	]);
	const entries = queueEntriesFromResults(
		[
			{
				quest_id: 'done-1',
				status: 'completed',
				value: 100,
				target: 100,
				support_status: 'supported',
				last_result: 'completed_verified',
				last_error: null,
				retry_count: 0,
				account_label: 'main',
				enrolled_at: '2026-12-12T10:00:00.000Z',
				completed_at: '2026-12-12T10:05:00.000Z',
				last_attempt_at: '2026-12-12T10:05:00.000Z',
				updated_at: '2026-12-12T10:05:00.000Z',
			},
			{
				quest_id: 'fail-1',
				status: 'failed',
				value: 10,
				target: 100,
				support_status: 'supported',
				last_result: 'failed',
				last_error: '401: Unauthorized',
				retry_count: 2,
				account_label: 'main',
				enrolled_at: null,
				completed_at: null,
				last_attempt_at: '2026-12-12T11:00:00.000Z',
				updated_at: '2026-12-12T11:00:00.000Z',
			},
			{
				quest_id: 'manual-1',
				status: 'manual_action_required',
				value: 0,
				target: 900,
				support_status: 'manual_action_required',
				last_result: 'manual_action_required',
				last_error: null,
				retry_count: 0,
				account_label: null,
				enrolled_at: null,
				completed_at: null,
				last_attempt_at: null,
				updated_at: '2026-12-12T11:30:00.000Z',
			},
			{
				quest_id: 'tracked-1',
				status: 'in-progress',
				value: 50,
				target: 100,
				support_status: 'supported',
				last_result: null,
				last_error: null,
				retry_count: 0,
				account_label: 'main',
				enrolled_at: null,
				completed_at: null,
				last_attempt_at: null,
				updated_at: '2026-12-12T11:45:00.000Z',
			},
		],
		names,
	);

	assert.equal(entries[0]?.state, 'done');
	assert.equal(entries[0]?.name, 'Done Quest');
	assert.equal(entries[0]?.completedAt, '2026-12-12T10:05:00.000Z');
	assert.equal(entries[1]?.state, 'failed');
	assert.equal(entries[1]?.attempts, 3);
	assert.equal(entries[2]?.state, 'skipped');
	assert.equal(entries[2]?.supportStatus, 'manual_action_required');
	// Tracked but unverified progress is queued, never completed.
	assert.equal(entries[3]?.state, 'queued');

	const json = questQueueEmbed(entries, ['main'], 1, 4).toJSON();
	assert.ok(fieldValue(json, 'Completed Quests').includes('Done Quest'));
	assert.ok(
		!fieldValue(json, 'Completed Quests').includes('tracked-1'),
	);
});

test('the results embed summarises stored attempts without claiming rewards', () => {
	const embed = questResultsEmbed([
		{
			questId: '1',
			questName: 'Done Quest',
			supportStatus: 'supported',
			lastResult: 'completed_verified',
			lastError: null,
			retryCount: 0,
			lastAttemptAt: '2026-12-12T10:00:00.000Z',
		},
		{
			questId: '2',
			questName: 'Broken Quest',
			supportStatus: 'supported',
			lastResult: 'failed',
			lastError: '401: Unauthorized',
			retryCount: 2,
			lastAttemptAt: '2026-12-12T11:00:00.000Z',
		},
		{
			questId: '3',
			questName: 'Console Quest',
			supportStatus: 'manual_action_required',
			lastResult: 'manual_action_required',
			lastError: null,
			retryCount: 0,
			lastAttemptAt: null,
		},
	]);
	const text = JSON.stringify(embed.toJSON());

	assert.ok(text.includes('Completed: 1'));
	assert.ok(text.includes('Failed: 1'));
	assert.ok(text.includes('Manual required: 1'));
	assert.ok(text.includes('Done Quest'));
	assert.ok(text.includes('claiming rewards remains manual'));
});

test('an empty quest list renders a hint instead of crashing', () => {
	const embed = questListEmbed([], 'catalogue', false);
	assert.ok(embed.toJSON().description);
});

test('errors produce a user facing message', () => {
	assert.equal(
		toUserMessage(new PermissionError()),
		'You are not allowed to use this command.',
	);
	assert.ok(
		toUserMessage(
			new IntegrationUnavailableError('Live quest data', 'because'),
		).includes('not available'),
	);
	assert.ok(toUserMessage(new Error('internal detail')).length > 0);
	assert.ok(
		!toUserMessage(new Error('internal detail')).includes('internal detail'),
		'internal details must not leak to the user',
	);
	assert.ok(toUserMessage('weird').length > 0);
});

test('the error embed is a discord embed', () => {
	const embed = errorEmbed('nope');
	assert.ok(embed instanceof EmbedBuilder);
	assert.equal(embed.toJSON().color, COLORS.danger);
});

test('the owner profile panel shows the avatar and username', () => {
	const avatar = 'https://cdn.discordapp.com/avatars/123/abc.png';
	const user = {
		id: '123456789012345678',
		username: 'tester',
		displayAvatarURL: () => avatar,
	} as unknown as User;

	const payload = buildOwnerProfilePanel(user);
	const json = payload.embeds[0].toJSON();
	const components = JSON.stringify(
		payload.components.map((row) => row.toJSON()),
	);

	assert.ok(json.description?.includes('tester'));
	assert.equal(json.image?.url, avatar);
	assert.equal(json.thumbnail?.url, avatar);
	assert.ok(components.includes(OWNER_PANEL_IDS.input));
	assert.ok(components.includes(OWNER_PANEL_IDS.refresh));
});

test('the owner profile modal asks for a discord user id', () => {
	const json = ownerProfileModal().toJSON();

	assert.equal(json.custom_id, OWNER_PANEL_IDS.submit);
	assert.ok(JSON.stringify(json.components).includes(OWNER_PANEL_IDS.userId));
});

test('the owner panel lists every owner command across pages', () => {
	const menuOf = (page: number) => {
		const row = buildOwnerPanel(page).components[0].toJSON() as {
			components: {
				custom_id: string;
				options: { value: string }[];
			}[];
		};
		return row.components[0];
	};

	const first = menuOf(0);
	assert.ok(first.custom_id.startsWith(OWNER_COMMAND_IDS.select));
	assert.equal(first.options.length, 15);
	assert.ok(buildOwnerPanel(0).embeds[0].toJSON().title?.includes('OWNER'));

	const last = menuOf(999);
	assert.ok(last.options.length > 0);
	assert.ok(
		last.options.some(
			(option) => option.value === OWNER_COMMANDS[OWNER_COMMANDS.length - 1].id,
		),
	);
});

test('the owner panel exposes no room commands', () => {
	assert.equal(
		OWNER_COMMANDS.some((entry) => entry.id.startsWith('room.')),
		false,
	);
	const json = JSON.stringify(buildOwnerPanel(0).components[0].toJSON());
	assert.equal(json.includes('room.'), false);
});

test('the owner panel builds a modal only for commands with inputs', () => {
	assert.equal(ownerCommandModal('admin.stats'), null);

	const modal = ownerCommandModal('token.add');
	assert.ok(modal);
	const json = modal.toJSON();
	assert.ok(json.custom_id.startsWith(OWNER_COMMAND_IDS.modal));
	assert.ok(JSON.stringify(json.components).includes('field_0'));
	assert.ok(JSON.stringify(json.components).includes('field_1'));
});

test('the owner panel select menu opens a modal', async () => {
	const router = new InteractionRouter({
		config: { ownerIds: ['1'] },
	} as never);
	let shown: { toJSON(): { custom_id: string } } | null = null;
	const interaction = {
		type: 3,
		customId: 'owner:panel_select:0',
		user: { id: '1' },
		values: ['token.add'],
		isStringSelectMenu: () => true,
		isRepliable: () => true,
		showModal: async (modal: { toJSON(): { custom_id: string } }) => {
			shown = modal;
		},
		reply: async () => undefined,
	} as never;

	await router.handle(interaction);

	assert.ok(shown, 'the modal was not shown');
	assert.equal(
		(shown as { toJSON(): { custom_id: string } }).toJSON().custom_id,
		'owner:panel_modal:token.add',
	);
});

test('the owner panel can be filtered to one command group', () => {
	const payload = buildOwnerPanel(0, 'whitelist');
	const row = payload.components[0].toJSON() as {
		components: {
			custom_id: string;
			options: { value: string }[];
		}[];
	};
	const menu = row.components[0];

	assert.ok(menu.custom_id.includes(':whitelist:'));
	assert.ok(menu.options.length > 0);
	assert.ok(menu.options.every((option) => option.value.startsWith('whitelist.')));
	assert.ok(String(payload.embeds[0].toJSON().title).includes('WHITELIST'));
});

test('an admin can use a filtered panel', async () => {
	const router = new InteractionRouter({
		config: { ownerIds: [] },
		adminService: { isWhitelistedAdmin: () => true },
	} as never);
	let shown: { toJSON(): { custom_id: string } } | null = null;
	const interaction = {
		type: 3,
		customId: 'owner:panel_select:whitelist:0',
		user: { id: 'admin' },
		values: ['whitelist.add'],
		isStringSelectMenu: () => true,
		isRepliable: () => true,
		showModal: async (modal: { toJSON(): { custom_id: string } }) => {
			shown = modal;
		},
		reply: async () => undefined,
	} as never;

	await router.handle(interaction);

	assert.ok(shown, 'the modal was not shown');
	assert.equal(
		(shown as { toJSON(): { custom_id: string } }).toJSON().custom_id,
		'owner:panel_modal:whitelist:whitelist.add',
	);
});

test('!whitelist open opens the whitelist panel for admins', async () => {
	let replied: { embeds?: unknown[] } | null = null;
	const services = {
		config: { prefix: '!', ownerIds: [] },
		adminService: { isWhitelistedAdmin: () => true },
		scopeFor: () => ({ userId: 'admin', isOperator: true }),
	} as never;
	const message = {
		author: { id: 'admin', bot: false },
		content: '!whitelist open',
		reply: async (payload: { embeds?: unknown[] }) => {
			replied = payload;
		},
	} as never;

	await handlePrefixCommand(message, services);

	assert.ok(replied, 'the panel was not sent');
	assert.ok(JSON.stringify((replied as { embeds?: unknown[] }).embeds).includes('WHITELIST'));
});

test('the config refuses to start without a bot token', () => {
	assert.throws(
		() =>
			loadConfig({
				DISCORD_CLIENT_ID: '1',
				ENCRYPTION_KEY: 'key',
				// do not read the local .env file
				DOTENV_PATH: '.env.does-not-exist',
			} as NodeJS.ProcessEnv),
		ConfigError,
	);
});

test('the config refuses to start without an encryption key', () => {
	// Without a key every stored token would be encrypted with a published
	// default, so the bot must not start at all.
	assert.throws(
		() =>
			loadConfig({
				DISCORD_BOT_TOKEN: 'token',
				DISCORD_CLIENT_ID: '1',
				DOTENV_PATH: '.env.does-not-exist',
			} as NodeJS.ProcessEnv),
		ConfigError,
	);
});

test('the config loads and defaults every optional value', () => {
	const config = loadConfig({
		DISCORD_BOT_TOKEN: 'token',
		DISCORD_CLIENT_ID: '123',
		ENCRYPTION_KEY: 'a-secret-that-is-long-enough',
		DOTENV_PATH: '.env.does-not-exist',
	} as NodeJS.ProcessEnv);

	assert.equal(config.botToken, 'token');
	assert.equal(config.clientId, '123');
	assert.equal(config.logLevel, 'INFO');
	assert.equal(config.notificationIntervalMinutes, 15);
	assert.equal(config.databasePath, 'data/quest-bot.sqlite');
	assert.equal(config.encryptionKey.length, 32);
	// Auto-pilot: on by default, one sweep every 10 seconds.
	assert.equal(config.autoPilotEnabled, true);
	assert.equal(config.autoPilotIntervalSeconds, 10);
	// Automation kill-switch: on by default.
	assert.equal(config.questAutomationEnabled, true);
});

test('the auto-pilot can be switched off and its interval changed', () => {
	const base = {
		DISCORD_BOT_TOKEN: 'token',
		DISCORD_CLIENT_ID: '123',
		ENCRYPTION_KEY: 'a-secret-that-is-long-enough',
		DOTENV_PATH: '.env.does-not-exist',
	} as NodeJS.ProcessEnv;

	const off = loadConfig({ ...base, AUTO_PILOT: 'false' });
	assert.equal(off.autoPilotEnabled, false);

	const offZero = loadConfig({ ...base, AUTO_PILOT: '0' });
	assert.equal(offZero.autoPilotEnabled, false);

	const on = loadConfig({ ...base, AUTO_PILOT: 'true' });
	assert.equal(on.autoPilotEnabled, true);

	// Automation kill-switch: false/0/off disable every automation entry
	// point, unset/true keep the previous behaviour.
	assert.equal(
		loadConfig({ ...base, QUEST_AUTOMATION: 'false' })
			.questAutomationEnabled,
		false,
	);
	assert.equal(
		loadConfig({ ...base, QUEST_AUTOMATION: '0' }).questAutomationEnabled,
		false,
	);
	assert.equal(
		loadConfig({ ...base, QUEST_AUTOMATION: 'off' })
			.questAutomationEnabled,
		false,
	);
	assert.equal(
		loadConfig({ ...base, QUEST_AUTOMATION: 'true' })
			.questAutomationEnabled,
		true,
	);

	const slower = loadConfig({
		...base,
		AUTO_PILOT_INTERVAL_SECONDS: '30',
	});
	assert.equal(slower.autoPilotIntervalSeconds, 30);

	// The floor is 10 seconds - every sweep talks to Discord.
	const tooFast = loadConfig({
		...base,
		AUTO_PILOT_INTERVAL_SECONDS: '3',
	});
	assert.equal(tooFast.autoPilotIntervalSeconds, 10);

	const garbage = loadConfig({
		...base,
		AUTO_PILOT_INTERVAL_SECONDS: 'soon',
	});
	assert.equal(garbage.autoPilotIntervalSeconds, 10);
});

test('the config parses several owners, comma separated', () => {
	const config = loadConfig({
		DISCORD_BOT_TOKEN: 'token',
		DISCORD_CLIENT_ID: '1',
		ENCRYPTION_KEY: 'a-secret-that-is-long-enough',
		OWNER_ID: '111, 222, 333',
		DOTENV_PATH: '.env.does-not-exist',
	} as NodeJS.ProcessEnv);

	assert.deepEqual(config.ownerIds, ['111', '222', '333']);
});

test('the encryption key differs between two secrets', () => {
	const first = loadConfig({
		DISCORD_BOT_TOKEN: 'token',
		DISCORD_CLIENT_ID: '1',
		ENCRYPTION_KEY: 'first-secret',
		DOTENV_PATH: '.env.does-not-exist',
	} as NodeJS.ProcessEnv);

	const second = loadConfig({
		DISCORD_BOT_TOKEN: 'token',
		DISCORD_CLIENT_ID: '1',
		ENCRYPTION_KEY: 'second-secret',
		DOTENV_PATH: '.env.does-not-exist',
	} as NodeJS.ProcessEnv);

	assert.notDeepEqual(first.encryptionKey, second.encryptionKey);
});
