import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoService } from '../bot/services/autoService';
import { AccountScope, OPERATOR_SCOPE } from '../bot/services/scope';
import type { UserSession } from '../bot/integrations/userSession';

/** The scope the tests work in. */
const SCOPE: AccountScope = OPERATOR_SCOPE;

function quest(
	tasks: Record<string, { target: number }>,
	expiresInMs = 3600_000,
	id = 'quest-1',
	name = 'Test Quest',
) {
	return {
		id,
		config: {
			messages: { quest_name: name },
			application: { id: 'app-1', name: 'Game' },
			task_config_v2: { tasks },
			rewards_config: { rewards: [], platforms: [0] },
			expires_at: new Date(Date.now() + expiresInMs).toISOString(),
		},
		user_status: null,
	} as never;
}

/**
 * A user session that only records what it was asked to do - the tests must
 * not talk to Discord.
 */
class FakeSession {
	readonly calls: { at: number; timestamp: number }[] = [];
	readonly enrolled: { at: number; questId: string }[] = [];

	constructor(
		private readonly label: string,
		private readonly quests: unknown[] = [],
	) {}

	async whoami() {
		return {
			ok: true,
			status: 200,
			data: { id: `id-${this.label}`, username: this.label },
			error: null,
		};
	}

	async listQuests() {
		return {
			ok: true,
			status: 200,
			data: { quests: this.quests },
			error: null,
		};
	}

	async enroll(questId: string) {
		this.enrolled.push({ at: Date.now(), questId });
		return { ok: true, status: 200, data: {}, error: null };
	}

	async videoProgress(questId: string, timestamp: number) {
		this.calls.push({ at: Date.now(), timestamp });
		return { ok: true, status: 200, data: {}, error: null };
	}

	async heartbeat() {
		return { ok: true, status: 200, data: {}, error: null };
	}

	asSession(): UserSession {
		return this as unknown as UserSession;
	}
}

test('a playable task is preferred over console only tasks', () => {
	const resolved = AutoService.resolveTask(
		quest({
			PLAY_ON_XBOX: { target: 900 },
			PLAY_ON_PLAYSTATION: { target: 900 },
			PLAY_ON_DESKTOP: { target: 900 },
		}),
	);

	assert.equal(resolved.type, 'PLAY_ON_DESKTOP');
	assert.equal(resolved.target, 900);
});

test('a video task is preferred over console only tasks', () => {
	const resolved = AutoService.resolveTask(
		quest({
			PLAY_ON_XBOX: { target: 900 },
			WATCH_VIDEO: { target: 40 },
		}),
	);

	assert.equal(resolved.type, 'WATCH_VIDEO');
	assert.equal(resolved.target, 40);
});

test('tasks from task_config and task_config_v2 are merged', () => {
	const payload = {
		id: 'quest-1',
		config: {
			messages: { quest_name: 'Test Quest' },
			application: { id: 'app-1', name: 'Game' },
			task_config: { tasks: { WATCH_VIDEO: { target: 29 } } },
			task_config_v2: { tasks: { WATCH_VIDEO_ON_MOBILE: { target: 29 } } },
			rewards_config: { rewards: [], platforms: [0] },
			expires_at: new Date(Date.now() + 3600_000).toISOString(),
		},
		user_status: null,
	} as never;

	const resolved = AutoService.resolveTask(payload);
	assert.equal(resolved.type, 'WATCH_VIDEO');
	assert.equal(resolved.target, 29);
});

test('a console only quest reports the task it cannot automate', () => {
	const resolved = AutoService.resolveTask(
		quest({ PLAY_ON_XBOX: { target: 900 } }),
	);

	assert.equal(resolved.type, 'PLAY_ON_XBOX');
});

test('an expired quest is refused before anything is sent', async () => {
	const service = new AutoService(() => []);
	const result = await service.run(
		SCOPE,
		quest({ WATCH_VIDEO: { target: 40 } }, -1000),
	);

	assert.equal(result.finished, false);
	assert.ok(result.message.includes('expired'));
});

test('without a session the automation explains itself', async () => {
	const service = new AutoService(() => []);
	const result = await service.run(
		SCOPE,
		quest({ WATCH_VIDEO: { target: 40 } }),
	);

	assert.equal(result.finished, false);
	assert.ok(result.message.includes('/token add'));
});

test('the enabled flag follows the session list', () => {
	assert.equal(new AutoService(() => []).enabled(SCOPE), false);
	assert.equal(
		new AutoService(() => [
			{ label: 'main', session: null as never },
		]).enabled(SCOPE),
		true,
	);
});

test('the automation kill-switch blocks runAll without touching sessions', async () => {
	const fake = new FakeSession('main', [
		quest({ WATCH_VIDEO: { target: 40 } }),
	]);
	const settings = {
		readDefaultAccount: () => null,
		writeDefaultAccount: () => {},
		automationEnabled: false,
	};
	const service = new AutoService(
		() => [{ label: 'main', session: fake.asSession() }],
		settings,
	);

	assert.equal(service.isAutomationEnabled(), false);
	// Default (no settings) keeps automation enabled.
	assert.equal(new AutoService(() => []).isAutomationEnabled(), true);

	const summary = await service.runAll(SCOPE);
	assert.equal(summary.completed, 0);
	assert.equal(summary.failed, 0);
	assert.equal(summary.skipped, 0);
	assert.equal(summary.results.length, 0);
	// Nothing was sent to Discord.
	assert.equal(fake.enrolled.length, 0);
	assert.equal(fake.calls.length, 0);
});

/** A session whose token Discord rejects (401/403) on every read. */
class DeadSession extends FakeSession {
	listCalls = 0;

	constructor(
		label: string,
		private readonly statusCode = 401,
	) {
		super(label);
	}

	async listQuests() {
		this.listCalls++;
		return {
			ok: false,
			status: this.statusCode,
			data: null,
			error:
				this.statusCode === 403
					? '403: Forbidden'
					: '401: Unauthorized',
		} as never;
	}
}

/** Enroll answers 429 once (with a tiny Retry-After), then succeeds. */
class RateLimitedOnceSession extends FakeSession {
	enrollCalls = 0;

	async enroll(questId: string) {
		this.enrollCalls++;
		if (this.enrollCalls === 1) {
			return {
				ok: false,
				status: 429,
				data: null,
				error: 'You are being rate limited. Retry after 1s.',
				retryAfterMs: 10,
			} as never;
		}
		return super.enroll(questId);
	}
}

/** Enroll throws a network timeout once, then succeeds. */
class ThrowOnceEnrollSession extends FakeSession {
	enrollCalls = 0;

	async enroll(questId: string) {
		this.enrollCalls++;
		if (this.enrollCalls === 1) {
			throw new Error('request timeout');
		}
		return super.enroll(questId);
	}
}

/** Enroll always throws a network error for quest-1, works for quest-2. */
class SelectiveThrowSession extends FakeSession {
	readonly attemptsByQuest = new Map<string, number>();

	async enroll(questId: string) {
		this.attemptsByQuest.set(
			questId,
			(this.attemptsByQuest.get(questId) ?? 0) + 1,
		);
		if (questId === 'quest-1') {
			throw new Error('socket network error');
		}
		return super.enroll(questId);
	}
}

/** A session that reads fine but dies (401) on the first enroll. */
class DyingSession extends FakeSession {
	enrollCalls = 0;

	async enroll() {
		this.enrollCalls++;
		return {
			ok: false,
			status: 401,
			data: null,
			error: '401: Unauthorized',
		} as never;
	}
}

test('a session rejected with 401 is not retried by later plans', async () => {
	const dead = new DeadSession('main');
	const service = new AutoService(() => [
		{ label: 'main', session: dead.asSession() },
	]);

	const first = await service.planQueueDetailed(SCOPE);
	assert.equal(first.jobs.length, 0);
	assert.equal(dead.listCalls, 1);

	// The dead session is out of rotation: no second read is attempted.
	const second = await service.planQueueDetailed(SCOPE);
	assert.equal(second.jobs.length, 0);
	assert.equal(dead.listCalls, 1);

	const health = service.getSessionHealthByLabel('main');
	assert.equal(health?.disabled, true);
	assert.equal(health?.state, 'rejected');
	assert.equal(health?.httpStatus, 401);
	assert.equal(health?.category, 'unauthorized');
	assert.equal(health?.failures, 1);
	assert.ok(health?.lastFailureAt);
});

test('a session rejected with 403 is disabled and not retried', async () => {
	const dead = new DeadSession('main', 403);
	const service = new AutoService(() => [
		{ label: 'main', session: dead.asSession() },
	]);

	await service.planQueueDetailed(SCOPE);
	await service.planQueueDetailed(SCOPE);
	assert.equal(dead.listCalls, 1);

	const health = service.getSessionHealthByLabel('main');
	assert.equal(health?.disabled, true);
	assert.equal(health?.state, 'rejected');
	assert.equal(health?.httpStatus, 403);
	assert.equal(health?.category, 'forbidden');
});

test('a 429 enroll is retried after Retry-After and then succeeds', async () => {
	const session = new RateLimitedOnceSession('main', [
		quest({ WATCH_VIDEO: { target: 1 } }),
	]);
	const service = new AutoService(() => [
		{ label: 'main', session: session.asSession() },
	]);

	const result = await service.run(
		SCOPE,
		quest({ WATCH_VIDEO: { target: 1 } }),
	);
	assert.equal(result.finished, true);
	assert.equal(session.enrollCalls, 2);
});

test('a thrown network timeout on enroll is retried and then succeeds', async () => {
	const session = new ThrowOnceEnrollSession('main');
	const service = new AutoService(() => [
		{ label: 'main', session: session.asSession() },
	]);

	const result = await service.run(
		SCOPE,
		quest({ WATCH_VIDEO: { target: 1 } }),
	);
	assert.equal(result.finished, true);
	assert.equal(session.enrollCalls, 2);
});

test('one quest failing with network errors does not block the queue', async () => {
	const session = new SelectiveThrowSession('main', [
		quest({ WATCH_VIDEO: { target: 1 } }, 3600_000, 'quest-1', 'Broken'),
		quest({ WATCH_VIDEO: { target: 1 } }, 3600_000, 'quest-2', 'Works'),
	]);
	const service = new AutoService(() => [
		{ label: 'main', session: session.asSession() },
	]);

	const summary = await service.runAll(SCOPE);
	assert.equal(summary.completed, 1);
	assert.equal(summary.failed, 1);
	// Bounded retries for the broken quest, success for the independent one.
	assert.equal(session.attemptsByQuest.get('quest-1'), 3);
	assert.equal(session.attemptsByQuest.get('quest-2'), 1);
});

test('a 401 mid-run skips the remaining quests of that session', async () => {
	const dying = new DyingSession('main', [
		quest({ WATCH_VIDEO: { target: 40 } }, 3600_000, 'quest-1', 'One'),
		quest({ WATCH_VIDEO: { target: 40 } }, 3600_000, 'quest-2', 'Two'),
	]);
	const service = new AutoService(() => [
		{ label: 'main', session: dying.asSession() },
	]);

	const summary = await service.runAll(SCOPE);
	assert.equal(summary.completed, 0);
	// One real 401 failure; the rotation-skip is counted as skipped.
	assert.equal(summary.failed, 1);
	assert.equal(summary.skipped, 1);
	// Only the first quest was sent to Discord; the second was skipped
	// locally after the session was marked unauthorized.
	assert.equal(dying.enrollCalls, 1);
	assert.ok(
		summary.results[1]?.message.includes('removed from rotation'),
		`expected rotation-skip message, got: ${summary.results[1]?.message}`,
	);
});

/** Counts listQuests calls so duplicate-session tests can observe use. */
class CountingSession extends FakeSession {
	listCalls = 0;

	async listQuests() {
		this.listCalls++;
		return super.listQuests();
	}
}

test('duplicate session labels in one scope are used only once', async () => {
	const first = new CountingSession('main');
	const second = new CountingSession('main');
	const service = new AutoService(() => [
		{ label: 'main', session: first.asSession() },
		{ label: 'main', session: second.asSession() },
	]);

	assert.deepEqual(service.accounts(SCOPE), ['main']);

	await service.listAllLiveQuests(SCOPE);
	assert.equal(first.listCalls, 1);
	assert.equal(second.listCalls, 0);
});

test('the plan holds the quests of every account', async () => {
	const first = new FakeSession('first', [quest({ WATCH_VIDEO: { target: 40 } })]);
	const second = new FakeSession('second', [
		quest({ WATCH_VIDEO: { target: 40 } }, 3600_000, 'quest-2', 'Second'),
	]);

	const service = new AutoService(() => [
		{ label: 'first', session: first.asSession() },
		{ label: 'second', session: second.asSession() },
	]);

	const plan = await service.planQueue(SCOPE);

	assert.equal(plan.length, 2);
	assert.deepEqual(
		plan.map((job) => job.account).sort(),
		['first', 'second'],
	);
});

test('the quests of all accounts are processed without one blocking the other', async () => {
	const first = new FakeSession('first', [quest({ WATCH_VIDEO: { target: 6 } })]);
	const second = new FakeSession('second', [
		quest({ WATCH_VIDEO: { target: 6 } }, 3600_000, 'quest-2', 'Second'),
	]);

	const service = new AutoService(() => [
		{ label: 'first', session: first.asSession() },
		{ label: 'second', session: second.asSession() },
	]);

	const summary = await service.runAll(SCOPE);

	assert.equal(summary.completed, 2);
	assert.equal(summary.failed, 0);
	assert.deepEqual(summary.accounts.sort(), ['first', 'second']);

	// Both accounts were actually worked on.
	assert.equal(first.enrolled.length, 1);
	assert.equal(second.enrolled.length, 1);
	assert.ok(first.calls.length > 0);
	assert.ok(second.calls.length > 0);

	// They run with limited concurrency/stagger to avoid rate limits, so
	// they may start slightly apart, but should still overlap in time.
	assert.ok(
		first.calls[0].at <= second.calls[second.calls.length - 1].at,
		'the quests did not overlap',
	);
	assert.ok(
		second.calls[0].at <= first.calls[first.calls.length - 1].at,
		'the quests did not overlap',
	);
});

test('the queue only works on the selected account', async () => {
	const first = new FakeSession('first', [quest({ WATCH_VIDEO: { target: 6 } })]);
	const second = new FakeSession('second', [
		quest({ WATCH_VIDEO: { target: 6 } }, 3600_000, 'quest-2', 'Second'),
	]);

	const service = new AutoService(() => [
		{ label: 'first', session: first.asSession() },
		{ label: 'second', session: second.asSession() },
	]);

	const summary = await service.runAll(SCOPE, undefined, {
		account: 'second',
	});

	assert.equal(summary.completed, 1);
	assert.deepEqual(summary.accounts, ['second']);
	assert.equal(first.calls.length, 0);
	assert.ok(second.calls.length > 0);
});

test('an unknown account is never silently replaced by another one', async () => {
	const first = new FakeSession('first', [quest({ WATCH_VIDEO: { target: 40 } })]);

	const service = new AutoService(() => [
		{ label: 'first', session: first.asSession() },
	]);

	const result = await service.run(
		SCOPE,
		quest({ WATCH_VIDEO: { target: 40 } }),
		'nope',
	);

	assert.equal(result.finished, false);
	assert.ok(result.message.includes('nope'));
	assert.equal(first.calls.length, 0);
	assert.throws(() => service.resolveAccount(SCOPE, 'nope'));
});

test('the selected account can be switched and is remembered', () => {
	let stored: string | null = null;

	const first = new FakeSession('first');
	const second = new FakeSession('second');

	const service = new AutoService(
		() => [
			{ label: 'first', session: first.asSession() },
			{ label: 'second', session: second.asSession() },
		],
		{
			readDefaultAccount: () => stored,
			writeDefaultAccount: (_scope, label) => {
				stored = label;
			},
		},
	);

	assert.equal(service.defaultAccount(SCOPE), null);

	service.setDefaultAccount(SCOPE, 'second');

	assert.equal(stored, 'second');
	assert.equal(service.defaultAccount(SCOPE), 'second');
	assert.equal(service.resolveAccount(SCOPE), 'second');
	assert.equal(service.resolveAccount(SCOPE, 'first'), 'first');

	// "all" clears the selection - every account is used again.
	service.setDefaultAccount(SCOPE, null);
	assert.equal(service.defaultAccount(SCOPE), null);
	assert.equal(service.resolveAccount(SCOPE), null);
});

test('the accounts of one scope never reach another one', () => {
	const service = new AutoService((scope) =>
		scope.userId === 'user-a'
			? [{ label: 'a:1', session: new FakeSession('a').asSession() }]
			: [{ label: 'b:1', session: new FakeSession('b').asSession() }],
	);

	assert.deepEqual(service.accounts({ userId: 'user-a', isOperator: false }), [
		'a:1',
	]);
	assert.deepEqual(service.accounts({ userId: 'user-b', isOperator: false }), [
		'b:1',
	]);
});

test('one user cannot stop the queue of another one', () => {
	const service = new AutoService(() => []);

	service.requestStop({ userId: 'user-a', isOperator: false });

	assert.equal(service.isStopping({ userId: 'user-a', isOperator: false }), true);
	assert.equal(service.isStopping({ userId: 'user-b', isOperator: false }), false);
});
