import {
	QuestPayload,
	UserSession,
	classifyHttpError,
	type HttpErrorCategory,
} from '../integrations/userSession';
import { QuestTaskType } from '../models/enums';
import { Logger } from '../utils/logger';
import { ValidationError } from '../utils/errors';
import { AccountScope, OPERATOR_SCOPE } from './scope';

export type AutoTaskType =
	| 'WATCH_VIDEO'
	| 'WATCH_VIDEO_ON_MOBILE'
	| 'PLAY_ON_DESKTOP'
	| 'STREAM_ON_DESKTOP'
	| 'PLAY_ACTIVITY'
	| 'PLAY_ON_XBOX'
	| 'PLAY_ON_PLAYSTATION'
	| 'ACHIEVEMENT_IN_GAME'
	| 'ACHIEVEMENT_IN_ACTIVITY';

export type SupportStatus = 'supported' | 'manual_action_required' | 'unsupported';

export type QuestSupport = {
	taskType: string | null;
	status: SupportStatus;
	reason: string;
	manualAction?: string | null;
};

export type AutoProgress = {
	value: number;
	target: number;
	taskType: string | null;
	state: 'queued' | 'running' | 'done' | 'failed' | 'skipped';
	message?: string;
};

export type ProgressCallback = (progress: AutoProgress) => void;

const VIDEO_TASKS: AutoTaskType[] = [
	'WATCH_VIDEO',
	'WATCH_VIDEO_ON_MOBILE',
];

/** The task types the automation can actually complete. */
const AUTOMATABLE: AutoTaskType[] = [
	QuestTaskType.WATCH_VIDEO,
	QuestTaskType.WATCH_VIDEO_ON_MOBILE,
	QuestTaskType.PLAY_ON_DESKTOP,
	QuestTaskType.STREAM_ON_DESKTOP,
	QuestTaskType.PLAY_ACTIVITY,
];

const HEARTBEAT_TASKS: AutoTaskType[] = [
	QuestTaskType.PLAY_ON_DESKTOP,
	QuestTaskType.STREAM_ON_DESKTOP,
	QuestTaskType.PLAY_ACTIVITY,
];

/** How many seconds of video progress are sent per request. */
const VIDEO_STEP_SECONDS = 5;

/**
 * Discord never accepts a video progress that runs more than this many
 * seconds ahead of the time that passed since the enrolment.
 */
const VIDEO_MAX_AHEAD_SECONDS = 10;

/** How often the video progress is checked. */
const VIDEO_TICK_MS = 1000;

const MAX_ATTEMPTS = 3;

/** Extracts a plausible HTTP status from a free-form error message. */
function statusFromMessage(message: string | null | undefined): number | null {
	if (!message) return null;
	const match = /\b(401|403|429|5\d\d)\b/.exec(message);
	return match ? Number(match[1]) : null;
}

/** Classifies a UserSession-style result value ({status, error, retryAfterMs}). */
function classifyResultValue(value: unknown) {
	const v = value as {
		status?: unknown;
		error?: unknown;
		retryAfterMs?: unknown;
	} | null;
	return classifyHttpError(
		typeof v?.status === 'number' ? v.status : 0,
		typeof v?.error === 'string' ? v.error : null,
		typeof v?.retryAfterMs === 'number' ? v.retryAfterMs : null,
	);
}

/**
 * Bounded retry loop for one Discord call: retries transient failures
 * (429 with Discord's Retry-After, 5xx, network/timeout - including thrown
 * errors) with exponential backoff, never retries auth rejections.
 */
async function withRetries<T>(fn: (attempt: number) => Promise<T>, opts?: { attempts?: number; baseMs?: number; shouldRetry?: (value: T) => boolean; }): Promise<{ value: T; attempts: number }>{
	const attempts = opts?.attempts ?? MAX_ATTEMPTS;
	const backoff = (attempt: number) =>
		Math.min(15_000, (opts?.baseMs ?? 1500) * Math.pow(2, attempt - 1));
	let last!: T;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			last = await fn(attempt);
		} catch (error) {
			const message =
				error instanceof Error ? error.message : String(error);
			const classified = classifyHttpError(
				statusFromMessage(message) ?? 0,
				message,
			);
			if (!classified.retryable || attempt === attempts) throw error;
			await sleep(classified.retryAfterMs ?? backoff(attempt));
			continue;
		}
		if (!opts?.shouldRetry?.(last) || attempt === attempts) {
			return { value: last, attempts: attempt };
		}
		const classified = classifyResultValue(last);
		await sleep(classified.retryAfterMs ?? backoff(attempt));
	}
	return { value: last, attempts };
}

export type AutoRunResult = {
	finished: boolean;
	progress: number;
	target: number;
	taskType: string | null;
	message: string;
	verified?: boolean;
	attempts?: number;
	error?: string | null;
};

export type SessionEntry = {
	label: string;
	session: UserSession;
};

/** One quest of one account - the unit the queue works on. */
export type QueueJob = {
	account: string;
	quest: QuestPayload;
};

/**
 * The account the commands work with when nothing else is selected. The
 * implementation is optional - without it the bot simply uses every account.
 *
 * The selection belongs to a scope, so every user picks their own account.
 */
export type AutoSettings = {
	readDefaultAccount(scope: AccountScope): string | null;
	writeDefaultAccount(scope: AccountScope, label: string | null): void;
	/**
	 * Kill-switch from the operator config (QUEST_AUTOMATION=false). When
	 * false, runAll() refuses to touch any session and the UI hides the
	 * automation buttons. Unset means enabled (previous behaviour).
	 */
	automationEnabled?: boolean;
	/**
	 * Called once when a session is rejected by Discord (401/403) and
	 * disabled in-memory. The wiring uses it to persist the token's stored
	 * status as invalid so restarts do not resurrect the dead session.
	 */
	onSessionRejected?(label: string, status: number): void;
	/**
	 * Called when a session transitions into a validated-working state
	 * (first success after unknown/failed). The wiring persists auth_state
	 * 'valid' so diagnostics survive restarts.
	 */
	onSessionSuccess?(label: string): void;
};

export type RunAllOptions = {
	/** Only this account - every configured account when it is missing. */
	account?: string | null;
	/** Only the quest with this id (or name) - every quest when it is missing. */
	quest?: string;
	/** A queue that was fetched before, so the indexes stay stable. */
	plan?: QueueJob[];
	/** Only retry quests whose ids are in this set. */
	onlyQuestIds?: Set<string> | null;
};

export type AccountSummary = {
	label: string;
	username: string | null;
	accountId: string | null;
	ok: boolean;
	error: string | null;
	quests: number;
};

export type SessionHealth = {
	label: string;
	state: 'active' | 'failed' | 'rejected' | 'unknown';
	httpStatus: number | null;
	category: HttpErrorCategory | null;
	lastError: string | null;
	lastFailureAt: string | null;
	lastSuccessAt: string | null;
	disabled: boolean;
	failures: number;
	successes: number;
};

export type AutoRunSummary = {
	completed: number;
	failed: number;
	skipped: number;
	/** Quests never started because the queue was stopped first. */
	pending?: number;
	results: {
		questId: string;
		quest: string;
		account: string;
		message: string;
		finished: boolean;
		taskType: string | null;
		progress: number;
		target: number;
		error?: string | null;
		attempts?: number;
	}[];
	accounts: string[];
};

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Quest automation against one or more user sessions (optional).
 *
 * The sessions are resolved on every call and belong to a scope, so a token
 * that was just added to a room is usable right away - no restart needed -
 * and one user never reaches the accounts of another one.
 *
 * Every account can be worked on at the same time: the quests of all accounts
 * are started together, so a video quest that needs five minutes is finished
 * after five minutes and not after five minutes per account.
 */
export class AutoService {
	private readonly stopRequested = new Set<string>();
	private readonly running = new Set<string>();
	/**
	 * Per-session health (last HTTP status/category, success/failure times,
	 * disabled flag), by label -> session object. A dead token (reset,
	 * revoked, copied incompletely) would otherwise be retried by every
	 * auto-pilot sweep forever. Keyed by the session object so a genuinely
	 * replaced token (new session) is not blocked, while re-adding the
	 * same dead token stays blocked. In-memory only - the stored token
	 * status in the database is updated separately via onSessionRejected.
	 */
	private readonly sessionHealth = new Map<
		string,
		SessionHealth & { session: UserSession }
	>();

	constructor(
		private readonly sessionsProvider: (
			scope: AccountScope,
		) => SessionEntry[],
		private readonly settings?: AutoSettings,
	) {}

	/** The key the running state of a scope is stored under. */
	private static key(scope: AccountScope): string {
		return scope.userId;
	}

	/** Asks a running queue to stop after the current quest. */
	requestStop(scope: AccountScope = OPERATOR_SCOPE): void {
		this.stopRequested.add(AutoService.key(scope));
	}

	isStopping(scope: AccountScope = OPERATOR_SCOPE): boolean {
		return this.stopRequested.has(AutoService.key(scope));
	}

	/** True while a queue is running. */
	isRunning(scope: AccountScope = OPERATOR_SCOPE): boolean {
		return this.running.has(AutoService.key(scope));
	}

	private readonly warnedDuplicateLabels = new Set<string>();

	private resolveSessions(scope: AccountScope): SessionEntry[] {
		let entries: SessionEntry[];
		try {
			entries = this.sessionsProvider(scope) ?? [];
		} catch {
			return [];
		}

		// Duplicate-session prevention: two entries with the same label in
		// one scope (e.g. a room account and a user token registered under
		// the same name) must not both be used - keep the first, warn once.
		const byLabel = new Map<string, SessionEntry>();
		for (const entry of entries) {
			if (byLabel.has(entry.label)) {
				if (!this.warnedDuplicateLabels.has(entry.label)) {
					this.warnedDuplicateLabels.add(entry.label);
					Logger.warn(
						`Duplicate session label "${entry.label}" in one scope - ignoring all but the first entry. Rename/remove the duplicate token.`,
					);
				}
				continue;
			}
			byLabel.set(entry.label, entry);
		}
		return [...byLabel.values()];
	}

	private sessionsOf(scope: AccountScope): SessionEntry[] {
		return this.resolveSessions(scope).filter(
			(entry) => !this.isUnauthorizedSession(entry.label, entry.session),
		);
	}

	/**
	 * Records one session call outcome for diagnostics and applies the
	 * auth-rejection rule: 401/403 disables the session (logged once,
	 * persisted via onSessionRejected) so it is never retried; successes
	 * only update the health snapshot. Returns the classification.
	 */
	private recordSessionResult(
		label: string,
		session: UserSession,
		status: number,
		errorText?: string | null,
		retryAfterMs?: number | null,
	) {
		const classified = classifyHttpError(status, errorText, retryAfterMs);
		const now = new Date().toISOString();

		let health = this.sessionHealth.get(label);
		if (!health || health.session !== session) {
			health = {
				label,
				session,
				state: 'unknown',
				httpStatus: null,
				category: null,
				lastError: null,
				lastFailureAt: null,
				lastSuccessAt: null,
				disabled: false,
				failures: 0,
				successes: 0,
			};
			this.sessionHealth.set(label, health);
		}

		if (status >= 200 && status < 300) {
			const wasActive = health.state === 'active';
			health.httpStatus = status;
			health.category = null;
			health.lastError = null;
			health.lastSuccessAt = now;
			health.successes++;
			if (!health.disabled) {
				health.state = 'active';
				if (!wasActive) {
					try {
						this.settings?.onSessionSuccess?.(label);
					} catch {
						// Persistence is best-effort.
					}
				}
			}
			return classified;
		}

		health.failures++;
		health.httpStatus = status;
		health.category = classified.category;
		health.lastError = (errorText ?? `HTTP ${status}`).slice(0, 300);
		health.lastFailureAt = now;

		if (classified.authRejected) {
			if (!health.disabled) {
				health.disabled = true;
				health.state = 'rejected';
				Logger.error(
					`User session "${label}" was rejected by Discord (${status} ${classified.category === 'forbidden' ? 'Forbidden' : 'Unauthorized'}) - marking it unusable so it is not retried again. Remove it with !token list / !token remove <id>.`,
				);
				try {
					this.settings?.onSessionRejected?.(label, status);
				} catch {
					// Persistence is best-effort; the in-memory block stands.
				}
			}
		} else if (!health.disabled) {
			health.state = 'failed';
		}

		return classified;
	}

	private isUnauthorizedSession(
		label: string,
		session: UserSession | null | undefined,
	): boolean {
		if (session == null) return false;
		const health = this.sessionHealth.get(label);
		return health?.disabled === true && health.session === session;
	}

	private looksUnauthorized(result: AutoRunResult): boolean {
		return (
			/\b401\b/.test(result.error ?? '') ||
			/\b403\b/.test(result.error ?? '') ||
			/401: Unauthorized/.test(result.message) ||
			/403: Forbidden/.test(result.message)
		);
	}

	/** Health snapshot of every session seen this run (never credentials). */
	getSessionHealth(): SessionHealth[] {
		return [...this.sessionHealth.values()].map((health) => ({
			label: health.label,
			state: health.state,
			httpStatus: health.httpStatus,
			category: health.category,
			lastError: health.lastError,
			lastFailureAt: health.lastFailureAt,
			lastSuccessAt: health.lastSuccessAt,
			disabled: health.disabled,
			failures: health.failures,
			successes: health.successes,
		}));
	}

	getSessionHealthByLabel(label: string): SessionHealth | undefined {
		return this.getSessionHealth().find((health) => health.label === label);
	}

	enabled(scope: AccountScope = OPERATOR_SCOPE): boolean {
		return this.resolveSessions(scope).length > 0;
	}

	/**
	 * Whether quest automation is switched on at all (operator kill-switch,
	 * QUEST_AUTOMATION=false). Distinct from enabled() above, which only
	 * says whether a usable session exists for a scope.
	 */
	isAutomationEnabled(): boolean {
		return this.settings?.automationEnabled !== false;
	}

	accounts(scope: AccountScope = OPERATOR_SCOPE): string[] {
		return this.resolveSessions(scope).map((entry) => entry.label);
	}

	/**
	 * The account the commands use when no account is named. Null means "every
	 * account" - they then all run at the same time.
	 */
	defaultAccount(scope: AccountScope = OPERATOR_SCOPE): string | null {
		const stored = this.settings?.readDefaultAccount(scope) ?? null;
		if (!stored) return null;

		// A removed token must not stay selected.
		return this.accounts(scope).includes(stored) ? stored : null;
	}

	/**
	 * Selects the account the commands work with. `null` clears the
	 * selection, then every account is used at the same time.
	 */
	setDefaultAccount(
		scope: AccountScope,
		label: string | null,
	): void {
		if (label === null) {
			this.settings?.writeDefaultAccount(scope, null);
			return;
		}

		const clean = label.trim();
		if (!clean) {
			this.settings?.writeDefaultAccount(scope, null);
			return;
		}

		if (!this.accounts(scope).includes(clean)) {
			throw new ValidationError(
				`There is no account called "${clean}". Use "/quest sessions" to see the available accounts.`,
			);
		}

		this.settings?.writeDefaultAccount(scope, clean);
	}

	/**
	 * The account a command should work with: the named one, otherwise the
	 * default account, otherwise null (every account). "all" is accepted and
	 * means every configured account.
	 */
	resolveAccount(
		scope: AccountScope,
		explicit?: string | null,
	): string | null {
		const wanted = explicit?.trim();
		if (!wanted) return this.defaultAccount(scope);

		if (wanted.toLowerCase() === 'all') return null;

		if (!this.accounts(scope).includes(wanted)) {
			throw new ValidationError(
				`There is no account called "${wanted}". Use "/quest sessions" to see the available accounts.`,
			);
		}

		return wanted;
	}

	/**
	 * Describes the configured user sessions without revealing a token: the
	 * account name, whether the token still works and how many quests the
	 * account has.
	 */
	async describeSessions(
		scope: AccountScope = OPERATOR_SCOPE,
	): Promise<AccountSummary[]> {
		return Promise.all(
			this.sessionsOf(scope).map(async (entry) => {
				const [identity, quests] = await Promise.all([
					entry.session.whoami(),
					entry.session.listQuests(),
				]);

				this.recordSessionResult(
					entry.label,
					entry.session,
					identity.status,
					identity.error,
					identity.retryAfterMs,
				);
				if (!quests.ok) {
					this.recordSessionResult(
						entry.label,
						entry.session,
						quests.status,
						quests.error,
						quests.retryAfterMs,
					);
				}

				return {
					label: entry.label,
					username: identity.data?.username ?? null,
					accountId: identity.data?.id ?? null,
					ok: identity.ok && quests.ok,
					error:
						identity.error ??
						quests.error ??
						(identity.ok ? null : `HTTP ${identity.status}`),
					quests: quests.data?.quests?.length ?? 0,
				};
			}),
		);
	}

	static mergedTasks(quest: QuestPayload): Record<string, { target: number }> {
		const v2 = quest.config.task_config_v2?.tasks;
		const v1 = quest.config.task_config?.tasks;
		// Prefer task_config_v2 when it has tasks (matches Discord client behavior).
		if (v2 && Object.keys(v2).length > 0) {
			return { ...(v1 ?? {}), ...v2 };
		}
		if (v1 && Object.keys(v1).length > 0) {
			return { ...v1, ...(v2 ?? {}) };
		}
		return {};
	}

	/**
	 * Picks the task the automation should work on: a video or play task is
	 * preferred over console only tasks, no matter in which order Discord
	 * lists them.
	 */
	static resolveTask(quest: QuestPayload): {
		type: AutoTaskType | null;
		target: number;
	} {
		const tasks = AutoService.mergedTasks(quest);
		const keys = Object.keys(tasks);

		// Exact automatable keys first (preferred order).
		for (const type of AUTOMATABLE) {
			if (tasks[type]) {
				return { type, target: tasks[type].target ?? 0 };
			}
		}

		// Fallback for variant key names (e.g. VIDEO_* / PLAY_ON_DESKTOP_*).
		const byPrefix = (
			predicate: (key: string) => boolean,
			mapTo: AutoTaskType,
		): { type: AutoTaskType; target: number } | null => {
			const key = keys.find(predicate);
			if (!key) return null;
			return { type: mapTo, target: tasks[key]?.target ?? 0 };
		};

		const video = byPrefix(
			(key) => key.includes('VIDEO') && !key.includes('MOBILE'),
			QuestTaskType.WATCH_VIDEO as AutoTaskType,
		);
		if (video) return video;

		const mobileVideo = byPrefix(
			(key) => key.includes('VIDEO') && key.includes('MOBILE'),
			QuestTaskType.WATCH_VIDEO_ON_MOBILE as AutoTaskType,
		);
		if (mobileVideo) return mobileVideo;

		const playDesktop = byPrefix(
			(key) => key.startsWith('PLAY') && key.includes('DESKTOP'),
			QuestTaskType.PLAY_ON_DESKTOP as AutoTaskType,
		);
		if (playDesktop) return playDesktop;

		const streamDesktop = byPrefix(
			(key) => key.startsWith('STREAM') && key.includes('DESKTOP'),
			QuestTaskType.STREAM_ON_DESKTOP as AutoTaskType,
		);
		if (streamDesktop) return streamDesktop;

		const activity = byPrefix(
			(key) => key.includes('ACTIVITY'),
			QuestTaskType.PLAY_ACTIVITY as AutoTaskType,
		);
		if (activity) return activity;

		const first = keys[0];
		return {
			type: (first as AutoTaskType) ?? null,
			target: first ? (tasks[first].target ?? 0) : 0,
		};
	}

	static taskTypeOf(quest: QuestPayload): AutoTaskType | null {
		return AutoService.resolveTask(quest).type;
	}

	static targetOf(quest: QuestPayload): number {
		return AutoService.resolveTask(quest).target;
	}

	static classifySupport(taskType: string | null): QuestSupport {
		if (!taskType) {
			return {
				taskType,
				status: 'unsupported',
				reason: 'This quest has no detectable task type.',
				manualAction: 'Open the quest in Discord and check its requirements manually.',
			};
		}
		if ((AUTOMATABLE as string[]).includes(taskType)) {
			return {
				taskType,
				status: 'supported',
				reason: 'This quest type can be automated by this bot.',
				manualAction: null,
			};
		}
		if (taskType === 'PLAY_ON_XBOX' || taskType === 'PLAY_ON_PLAYSTATION') {
			return {
				taskType,
				status: 'manual_action_required',
				reason: 'Console quests require playing on the console/platform; this bot cannot complete them.',
				manualAction: 'Complete the quest on the required console/platform, then claim manually in Discord.',
			};
		}
		if (taskType === 'ACHIEVEMENT_IN_GAME') {
			return {
				taskType,
				status: 'manual_action_required',
				reason: 'This quest requires a real in-game achievement.',
				manualAction: 'Earn the required in-game achievement, then claim manually in Discord.',
			};
		}
		if (taskType === 'ACHIEVEMENT_IN_ACTIVITY') {
			return {
				taskType,
				status: 'manual_action_required',
				reason: 'This activity achievement quest requires Discord/client-side activity completion.',
				manualAction: 'Complete the activity in Discord as required, then claim manually in Discord.',
			};
		}
		return {
			taskType,
			status: 'unsupported',
			reason: `The task type ${taskType} is not supported by this bot.`,
			manualAction: 'Complete it manually in Discord if possible.',
		};
	}

	/**
	 * Whether the automation can work on this quest at all.
	 */
	static isRunnable(quest: QuestPayload): boolean {
		const expiresAt = quest.config.expires_at
			? new Date(quest.config.expires_at).getTime()
			: null;

		if (expiresAt && expiresAt <= Date.now()) return false;
		if (quest.user_status?.completed_at) return false;

		const task = AutoService.resolveTask(quest);
		return AutoService.classifySupport(task.type).status === 'supported';
	}

	/**
	 * Whether a quest matches the id or the name a user typed.
	 */
	static matchesQuest(quest: QuestPayload, wanted: string): boolean {
		const needle = wanted.trim().toLowerCase();
		if (!needle) return true;

		return (
			quest.id.toLowerCase() === needle ||
			quest.config.messages.quest_name.toLowerCase().includes(needle)
		);
	}

	/**
	 * The live quests of one account. Without a named account the first
	 * working session of the scope is used.
	 */
	async listLiveQuests(
		scope: AccountScope,
		account?: string | null,
	): Promise<{
		quests: QuestPayload[];
		account: string;
	} | null> {
		const wanted = account?.trim();
		const entries = this.sessionsOf(scope);

		if (wanted) {
			const entry = entries.find(
				(candidate) => candidate.label === wanted,
			);
			if (!entry) return null;

			const response = await entry.session.listQuests();
			this.recordSessionResult(entry.label, entry.session, response.status, response.error, response.retryAfterMs);
			if (!response.ok || !response.data) {
				Logger.warn(
					`User session "${entry.label}" could not read the quests: ${
						response.error ?? response.status
					}`,
				);
				return null;
			}

			return {
				quests: response.data.quests ?? [],
				account: entry.label,
			};
		}

		for (const entry of entries) {
			const response = await entry.session.listQuests();
			this.recordSessionResult(entry.label, entry.session, response.status, response.error, response.retryAfterMs);

			if (!response.ok || !response.data) {
				Logger.warn(
					`User session "${entry.label}" could not read the quests: ${
						response.error ?? response.status
					}`,
				);
				continue;
			}

			return {
				quests: response.data.quests ?? [],
				account: entry.label,
			};
		}

		return null;
	}

	/**
	 * The live quests of every account - read in parallel so all accounts
	 * answer at the same time.
	 */
	async listAllLiveQuests(
		scope: AccountScope = OPERATOR_SCOPE,
	): Promise<
		{ account: string; quests: QuestPayload[]; error: string | null }[]
	> {
		return Promise.all(
			this.sessionsOf(scope).map(async (entry) => {
				const response = await entry.session.listQuests();
				this.recordSessionResult(entry.label, entry.session, response.status, response.error, response.retryAfterMs);

				if (!response.ok || !response.data) {
					Logger.warn(
						`User session "${entry.label}" could not read the quests: ${
							response.error ?? response.status
						}`,
					);

					return {
						account: entry.label,
						quests: [] as QuestPayload[],
						error: response.error ?? `HTTP ${response.status}`,
					};
				}

				return {
					account: entry.label,
					quests: response.data.quests ?? [],
					error: null,
				};
			}),
		);
	}

	/**
	 * The queue the automation is going to run: every runnable quest of every
	 * selected account.
	 */
	async planQueue(
		scope: AccountScope,
		options: RunAllOptions = {},
	): Promise<QueueJob[]> {
		const plan = await this.planQueueDetailed(scope, options);
		return plan.jobs;
	}

	async planQueueDetailed(
		scope: AccountScope,
		options: RunAllOptions = {},
	): Promise<{
		jobs: QueueJob[];
		accounts: string[];
		errors: string[];
		available: number;
		runnable: number;
		unsupported: { account: string; quest: string; taskType: string | null }[];
	}> {
		const entries = this.targetSessions(scope, options.account);
		if (entries.length === 0) {
			return { jobs: [], accounts: [], errors: ['No user sessions are configured for this scope.'], available: 0, runnable: 0, unsupported: [] };
		}

		const lists = await Promise.all(
			entries.map(async (entry) => {
				const response = await entry.session.listQuests();
				this.recordSessionResult(entry.label, entry.session, response.status, response.error, response.retryAfterMs);

				if (!response.ok || !response.data) {
					const message = `User session "${entry.label}" could not read the quests: ${response.error ?? response.status}`;
					Logger.warn(message);
					return {
						account: entry.label,
						quests: [] as QuestPayload[],
						error: message,
					};
				}

				return {
					account: entry.label,
					quests: response.data.quests ?? [],
					error: null as string | null,
				};
			}),
		);

		const jobs: QueueJob[] = [];
		const unsupported: { account: string; quest: string; taskType: string | null }[] = [];
		let available = 0;
		let runnable = 0;
		const errors = lists
			.map((list) => list.error)
			.filter((value): value is string => Boolean(value));

		for (const list of lists) {
			for (const quest of list.quests) {
				available++;
				if (!AutoService.isRunnable(quest)) {
					const task = AutoService.resolveTask(quest);
					// Only report quests that are not completed/expired but still unsupported.
					const expired = quest.config.expires_at
						? new Date(quest.config.expires_at).getTime() <= Date.now()
						: false;
					const completed = Boolean(quest.user_status?.completed_at);
					if (!expired && !completed) {
						unsupported.push({
							account: list.account,
							quest: quest.config.messages.quest_name,
							taskType: task.type,
						});
					}
					continue;
				}
				if (options.quest && !AutoService.matchesQuest(quest, options.quest)) {
					continue;
				}
				if (options.onlyQuestIds && !options.onlyQuestIds.has(quest.id)) {
					continue;
				}
				const task = AutoService.resolveTask(quest);
				const support = AutoService.classifySupport(task.type);
				if (support.status !== 'supported') continue;
				runnable++;
				jobs.push({ account: list.account, quest });
			}
		}

		return {
			jobs,
			accounts: entries.map((entry) => entry.label),
			errors,
			available,
			runnable,
			unsupported,
		};
	}

	/**
	 * Completes one quest. Video quests follow the pacing rule of the server
	 * (the progress may never run more than 10 seconds ahead of the elapsed
	 * time), play quests are advanced with a heartbeat every minute.
	 */
	async run(
		scope: AccountScope,
		quest: QuestPayload,
		account?: string | null,
		onProgress?: ProgressCallback,
	): Promise<AutoRunResult> {
		const session = this.sessionFor(scope, account);

		return this.runWithSession(
			scope,
			quest,
			session,
			account ?? null,
			onProgress,
		);
	}

	private sessionFor(
		scope: AccountScope,
		account?: string | null,
	): UserSession | null {
		const sessions = this.sessionsOf(scope);
		if (sessions.length === 0) return null;

		if (account) {
			const entry = sessions.find(
				(candidate) => candidate.label === account,
			);
			return entry?.session ?? null;
		}

		return sessions[0].session;
	}

	/**
	 * The accounts the queue works on: the named one, otherwise every
	 * configured account.
	 */
	private targetSessions(
		scope: AccountScope,
		account?: string | null,
	): SessionEntry[] {
		const sessions = this.sessionsOf(scope);
		if (!account) return sessions;

		const entry = sessions.find((candidate) => candidate.label === account);
		return entry ? [entry] : [];
	}

	private async runWithSession(
		scope: AccountScope,
		quest: QuestPayload,
		session: UserSession | null,
		account: string | null,
		onProgress?: ProgressCallback,
	): Promise<AutoRunResult> {
		const taskType = AutoService.taskTypeOf(quest);
		const target = AutoService.targetOf(quest);

		const report = (value: number, state: AutoProgress['state'], message?: string) =>
			onProgress?.({
				value,
				target,
				taskType,
				state,
				message,
			});

		report(quest.user_status?.progress?.[taskType ?? '']?.value ?? 0, 'running');

		if (!taskType) {
			return {
				finished: false,
				progress: 0,
				target: 0,
				taskType: null,
				message: 'This quest has no task configuration.',
				error: 'No task configuration',
			};
		}

		// Expired quests still show up in the live list - do not try them.
		const expiresAt = quest.config.expires_at
			? new Date(quest.config.expires_at).getTime()
			: null;

		if (expiresAt && expiresAt <= Date.now()) {
			return {
				finished: false,
				progress: 0,
				target,
				taskType,
				message: `This quest expired on ${new Date(
					expiresAt,
				).toUTCString()}.`,
				error: 'Quest expired',
			};
		}

		if (!session) {
			return {
				finished: false,
				progress: 0,
				target,
				taskType,
				message: account
					? `There is no usable session for the account "${account}".`
					: 'No user session is configured. Add your own token with `/token add` (type **user**).',
				error: 'No user session',
			};
		}

		const support = AutoService.classifySupport(taskType);
		if (support.status !== 'supported') {
			return {
				finished: false,
				progress: 0,
				target,
				taskType,
				message: `${support.reason}${support.manualAction ? ` ${support.manualAction}` : ''}`,
				error: support.reason,
			};
		}

		// The enrolment decides when the pacing of a video quest starts, so it
		// is done before the first progress request.
		let enrolledAt = quest.user_status?.enrolled_at
			? new Date(quest.user_status.enrolled_at).getTime()
			: null;

		if (!enrolledAt) {
			const enrollResult = await withRetries(
				() => session.enroll(quest.id),
				{
					attempts: MAX_ATTEMPTS,
					shouldRetry: (res) =>
						!res.ok &&
						classifyHttpError(res.status, res.error, res.retryAfterMs).retryable,
				},
			);
			const enroll = enrollResult.value;
			if (!enroll.ok) {
				return {
					finished: false,
					progress: 0,
					target,
					taskType,
					message: `Enrolling failed: ${enroll.error ?? enroll.status}`,
					error: enroll.error ?? String(enroll.status),
					attempts: enrollResult.attempts,
				};
			}

			enrolledAt = Date.now();
		}

		if (VIDEO_TASKS.includes(taskType) || taskType.includes('VIDEO')) {
			return this.runVideoQuest(
				scope,
				quest,
				taskType,
				target,
				enrolledAt,
				session,
				report,
			);
		}

		if (HEARTBEAT_TASKS.includes(taskType) || taskType.startsWith('PLAY') || taskType.startsWith('STREAM') || taskType.includes('ACTIVITY')) {
			return this.runHeartbeatQuest(
				scope,
				quest,
				taskType,
				target,
				session,
				report,
			);
		}

		return {
			finished: false,
			progress: 0,
			target,
			taskType,
			message: `The task type ${taskType} cannot be automated. Complete it in the Discord client.`,
			error: 'Unsupported task type',
		};
	}

	private async runVideoQuest(
		scope: AccountScope,
		quest: QuestPayload,
		taskType: AutoTaskType,
		target: number,
		enrolledAt: number,
		session: UserSession,
		report: (value: number, state: AutoProgress['state']) => void,
	): Promise<AutoRunResult> {
		let secondsDone = quest.user_status?.progress?.[taskType]?.value ?? 0;
		let completed = Boolean(quest.user_status?.completed_at);

		while (secondsDone < target) {
			if (this.isStopping(scope)) {
				return {
					finished: false,
					progress: secondsDone,
					target,
					taskType,
					message: 'The queue was stopped.',
				};
			}

			// The server only accepts a progress that is at most
			// VIDEO_MAX_AHEAD_SECONDS ahead of the elapsed time.
			const elapsed = Math.floor((Date.now() - enrolledAt) / 1000);
			const allowed = Math.min(
				target,
				elapsed + VIDEO_MAX_AHEAD_SECONDS,
			);
			const remaining = allowed - secondsDone;

			if (remaining >= VIDEO_STEP_SECONDS || allowed === target) {
				const next =
					allowed === target && remaining < VIDEO_STEP_SECONDS
						? target
						: Math.min(allowed, secondsDone + VIDEO_STEP_SECONDS);

				const responseResult = await withRetries(
				() => session.videoProgress(quest.id, next),
				{
					attempts: MAX_ATTEMPTS,
					shouldRetry: (res) =>
						!res.ok &&
						classifyHttpError(res.status, res.error, res.retryAfterMs).retryable,
				},
			);
			const response = responseResult.value;

				if (!response.ok) {
					return {
						finished: false,
						progress: secondsDone,
						target,
						taskType,
						message: `The video progress was rejected: ${
							response.error ?? response.status
						}`,
						error: response.error ?? String(response.status),
						attempts: responseResult.attempts,
					};
				}

				const status = response.data as {
					completed_at?: string | null;
					progress?: Record<string, { value?: number }>;
				} | null;

				completed = Boolean(status?.completed_at);

				const serverValue = status?.progress?.[taskType]?.value;
				secondsDone =
					typeof serverValue === 'number' && serverValue > secondsDone
						? serverValue
						: next;

				report(secondsDone, 'running');

				if (completed) break;
			}

			await sleep(VIDEO_TICK_MS);
		}

		if (!completed) {
			const responseResult = await withRetries(
				() => session.videoProgress(quest.id, target),
				{
					attempts: MAX_ATTEMPTS,
					shouldRetry: (res) =>
						!res.ok &&
						classifyHttpError(res.status, res.error, res.retryAfterMs).retryable,
				},
			);
			const response = responseResult.value;

			if (!response.ok) {
				return {
					finished: false,
					progress: secondsDone,
					target,
					taskType,
					message: `The video progress was rejected: ${
						response.error ?? response.status
					}`,
					error: response.error ?? String(response.status),
					attempts: responseResult.attempts,
				};
			}

			const status = response.data as {
				completed_at?: string | null;
				progress?: Record<string, { value?: number }>;
			} | null;
			completed = Boolean(status?.completed_at);
			const serverValue = status?.progress?.[taskType]?.value;
			if (typeof serverValue === 'number' && serverValue > secondsDone) {
				secondsDone = serverValue;
			}
		}

		if (!completed) {
			// Verify from live quest state before claiming completion.
			const verify = await session.listQuests();
			const live = verify.data?.quests?.find((q) => q.id === quest.id);
			const liveTask = live?.user_status?.progress?.[taskType]?.value;
			const liveCompleted = Boolean(live?.user_status?.completed_at);
			if (typeof liveTask === 'number') secondsDone = Math.max(secondsDone, liveTask);
			completed = liveCompleted || secondsDone >= target;
		}

		if (!completed) {
			return {
				finished: false,
				progress: secondsDone,
				target,
				taskType,
				message: 'Quest progress was sent, but Discord has not marked the quest as completed yet.',
				error: 'Completion not verified',
				verified: false,
			};
		}

		report(target, 'done');

		return {
			finished: true,
			progress: target,
			target,
			taskType,
			message: `The quest "${quest.config.messages.quest_name}" is completed (verified). Claim the reward manually in the Discord client.`,
			verified: true,
		};
	}

	private async runHeartbeatQuest(
		scope: AccountScope,
		quest: QuestPayload,
		taskType: AutoTaskType,
		target: number,
		session: UserSession,
		report: (value: number, state: AutoProgress['state']) => void,
	): Promise<AutoRunResult> {
		const applicationId = quest.config.application?.id;
		if (!applicationId) {
			return {
				finished: false,
				progress: 0,
				target,
				taskType,
				message: 'This quest has no application id, so it cannot be automated.',
			};
		}

		const readProgress = (status: unknown): number => {
			const progress = (status as {
				progress?: Record<string, { value?: number }>;
			} | null)?.progress?.[taskType]?.value;
			return typeof progress === 'number' ? progress : 0;
		};

		let lastProgress = quest.user_status?.progress?.[taskType]?.value ?? 0;
		for (;;) {
			if (this.isStopping(scope)) {
				return {
					finished: false,
					progress: lastProgress,
					target,
					taskType,
					message: 'The queue was stopped.',
					error: 'Stopped by user',
				};
			}

			const responseResult = await withRetries(
				() => session.heartbeat(quest.id, applicationId, false),
				{
					attempts: MAX_ATTEMPTS,
					shouldRetry: (res) =>
						!res.ok &&
						classifyHttpError(res.status, res.error, res.retryAfterMs).retryable,
				},
			);
			const response = responseResult.value;

			if (!response.ok) {
				return {
					finished: false,
					progress: lastProgress,
					target,
					taskType,
					message: `The heartbeat was rejected: ${
						response.error ?? response.status
					}`,
					error: response.error ?? String(response.status),
					attempts: responseResult.attempts,
				};
			}

			const status = response.data as {
				completed_at?: string | null;
				progress?: Record<string, { value: number }>;
			} | null;

			const progress = readProgress(status);
			if (progress > lastProgress) lastProgress = progress;
			report(lastProgress, 'running');

			if (status?.completed_at) {
				// Best-effort terminal heartbeat; ignore failure.
				try { await session.heartbeat(quest.id, applicationId, true); } catch {}
				// Verify completion from live quest state before marking finished.
				const verify = await session.listQuests();
				const live = verify.data?.quests?.find((q) => q.id === quest.id);
				const liveValue = live?.user_status?.progress?.[taskType]?.value;
				const liveCompleted = Boolean(live?.user_status?.completed_at);
				if (typeof liveValue === 'number' && liveValue > lastProgress) lastProgress = liveValue;
				const verified = liveCompleted || lastProgress >= target;
				if (!verified) {
					return {
						finished: false,
						progress: lastProgress,
						target,
						taskType,
						message: 'Heartbeat sent, but Discord has not marked the quest as completed yet.',
						error: 'Completion not verified',
						verified: false,
					};
				}
				report(target, 'done');
				return {
					finished: true,
					progress: target,
					target,
					taskType,
					message: `The quest "${quest.config.messages.quest_name}" is completed (verified). Claim the reward manually in the Discord client.`,
					verified: true,
				};
			}

			Logger.info(`Heartbeat ${quest.id} (${taskType}): ${lastProgress}/${target}s`);

			await sleep(60_000);
		}
	}

	/**
	 * Runs every quest that can be automated. The quests of all accounts start
	 * at the same time, so the whole queue takes as long as its slowest quest
	 * and not as long as the sum of all of them.
	 */
	async runAll(
		scope: AccountScope,
		onProgress?: (
			quest: QuestPayload,
			progress: AutoProgress,
			index: number,
			total: number,
			account: string,
		) => void,
		options: RunAllOptions = {},
	): Promise<AutoRunSummary> {
		// Kill-switch (QUEST_AUTOMATION=false): never touch a session. The
		// UI and prefix commands refuse earlier with an explanation; this
		// guard is the safety net for every other caller (e.g. auto-pilot).
		if (!this.isAutomationEnabled()) {
			return {
				completed: 0,
				failed: 0,
				skipped: 0,
				pending: 0,
				results: [],
				accounts: [],
			};
		}

		const key = AutoService.key(scope);

		if (this.running.has(key)) {
			throw new ValidationError(
				'A quest queue is already running - stop it first.',
			);
		}

		this.running.add(key);
		this.stopRequested.delete(key);

		try {
			const jobs = options.plan ?? (await this.planQueue(scope, options));

			const summary: AutoRunSummary = {
				completed: 0,
				failed: 0,
				skipped: 0,
				pending: 0,
				results: [],
				accounts: jobs.length
					? [...new Set(jobs.map((job) => job.account))]
					: this.targetSessions(scope, options.account).map(
							(entry) => entry.label,
						),
			};

			if (jobs.length === 0) return summary;

			const sessions = new Map(
				this.sessionsOf(scope).map((entry) => [
					entry.label,
					entry.session,
				]),
			);

			// Run quests with limited concurrency to avoid Discord rate limits.
			// Video/play quests are long-running, so a small pool keeps
			// throughput reasonable without hammering the API.
			const concurrency = Math.max(1, Math.min(2, jobs.length));
			const results: AutoRunSummary['results'] = new Array(jobs.length);
			// Indexes skipped locally because their session was removed from
			// rotation (401/403) - counted as skipped, not failed, in the
			// summary. Indexes never started because the queue was stopped
			// are counted separately as pending.
			const rotationSkipped = new Set<number>();
			const pendingIndexes = new Set<number>();
			let nextIndex = 0;

			const worker = async (): Promise<void> => {
				for (;;) {
					const index = nextIndex++;
					if (index >= jobs.length) return;

					const job = jobs[index];

					// Stagger starts slightly so parallel workers don't fire
					// their first requests in the same instant.
					if (index > 0) {
						await sleep(1500);
					}

					const sessionUsed = sessions.get(job.account) ?? null;

					// A session rejected with 401/403 earlier in this run is
					// out of rotation - skip its remaining quests synthetically
					// instead of sending a doomed request per quest.
					if (this.isUnauthorizedSession(job.account, sessionUsed)) {
						rotationSkipped.add(index);
						const rejectedStatus =
							this.getSessionHealthByLabel(job.account)
								?.httpStatus ?? 401;
						const rejectedWord =
							rejectedStatus === 403 ? 'Forbidden' : 'Unauthorized';
						results[index] = {
							questId: job.quest.id,
							quest: job.quest.config.messages.quest_name,
							account: job.account,
							message: `Skipped: this session was rejected by Discord (${rejectedStatus} ${rejectedWord}) and has been removed from rotation. Remove it with !token remove <id>.`,
							finished: false,
							taskType: AutoService.taskTypeOf(job.quest),
							progress: 0,
							target: AutoService.targetOf(job.quest),
							error: `${rejectedStatus}: ${rejectedWord}`,
						};
						continue;
					}

					// Stopped before this quest ever started: pending, not
					// failed and not completed.
					if (this.isStopping(scope)) {
						pendingIndexes.add(index);
						const pendingTask = AutoService.taskTypeOf(job.quest);
						results[index] = {
							questId: job.quest.id,
							quest: job.quest.config.messages.quest_name,
							account: job.account,
							message:
								'Pending: the queue was stopped before this quest started.',
							finished: false,
							taskType: pendingTask,
							progress: pendingTask
								? (job.quest.user_status?.progress?.[pendingTask]
										?.value ?? 0)
								: 0,
							target: AutoService.targetOf(job.quest),
							error: 'Queue stopped before start',
						};
						continue;
					}

					// One quest throwing (network error escaping the session
					// layer) must not kill the whole queue: record it as this
					// quest's failure and continue with the independent ones.
					let result: AutoRunResult;
					try {
						result = await this.runWithSession(
							scope,
							job.quest,
							sessionUsed,
							job.account,
							(progress) =>
								onProgress?.(
									job.quest,
									progress,
									index,
									jobs.length,
									job.account,
								),
						);
					} catch (error) {
						const message =
							error instanceof Error ? error.message : String(error);
						result = {
							finished: false,
							progress:
								job.quest.user_status?.progress?.[
									AutoService.taskTypeOf(job.quest) ?? ''
								]?.value ?? 0,
							target: AutoService.targetOf(job.quest),
							taskType: AutoService.taskTypeOf(job.quest),
							message: `Quest attempt failed: ${message}`,
							error: message,
						};
					}

					if (sessionUsed && result.finished) {
						this.recordSessionResult(job.account, sessionUsed, 200, null);
					} else if (sessionUsed && this.looksUnauthorized(result)) {
						this.recordSessionResult(
							job.account,
							sessionUsed,
							statusFromMessage(result.error ?? result.message) ?? 401,
							result.error ?? result.message,
						);
					}

					results[index] = {
						questId: job.quest.id,
						quest: job.quest.config.messages.quest_name,
						account: job.account,
						message: result.message,
						finished: result.finished,
						taskType: result.taskType,
						progress: result.progress,
						target: result.target,
						error: result.error ?? (result.finished ? null : result.message),
						attempts: result.attempts,
					};
				}
			};

			await Promise.all(
				Array.from({ length: concurrency }, () => worker()),
			);

			for (const [index, result] of results.entries()) {
				summary.results.push(result);

				if (result.finished) summary.completed++;
				else if (pendingIndexes.has(index)) summary.pending = (summary.pending ?? 0) + 1;
				else if (rotationSkipped.has(index) || this.isStopping(scope))
					summary.skipped++;
				else summary.failed++;
			}

			return summary;
		} finally {
			this.running.delete(key);
		}
	}
}
