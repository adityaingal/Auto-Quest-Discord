import { createHash } from 'node:crypto';
import { EmbedBuilder, type User } from 'discord.js';
import {
	ELIGIBILITY_LABELS,
	PLATFORM_NAMES,
	QuestEligibility,
	REWARD_TYPE_NAMES,
} from '../models/enums';
import { QuestDetail, QuestView } from '../models/quest';
import {
	COLORS,
	EMOJI,
	formatDuration,
	formatTaskDuration,
	relativeTime,
	renderProgressBar,
} from './theme';
import { officialQuestUrl } from '../utils/questUrl';
import { AutoService } from '../services/autoService';

const STATUS_EMOJI: Record<QuestEligibility, string> = {
	[QuestEligibility.AVAILABLE]: EMOJI.available,
	[QuestEligibility.ENROLLED]: EMOJI.enrolled,
	[QuestEligibility.IN_PROGRESS]: EMOJI.inProgress,
	[QuestEligibility.COMPLETED]: EMOJI.completed,
	[QuestEligibility.EXPIRED]: EMOJI.expired,
	[QuestEligibility.UNAVAILABLE]: EMOJI.unavailable,
};

const STATUS_COLOR: Record<QuestEligibility, number> = {
	[QuestEligibility.AVAILABLE]: COLORS.primary,
	[QuestEligibility.ENROLLED]: COLORS.info,
	[QuestEligibility.IN_PROGRESS]: COLORS.warning,
	[QuestEligibility.COMPLETED]: COLORS.success,
	[QuestEligibility.EXPIRED]: COLORS.danger,
	[QuestEligibility.UNAVAILABLE]: COLORS.neutral,
};

/** Status shown in a public announcement, derived only from published facts. */
export type AnnouncementStatus =
	| 'available'
	| 'upcoming'
	| 'expired'
	| 'unavailable'
	| 'enrolled'
	| 'in-progress'
	| 'completed';

const ANNOUNCEMENT_STATUS_COLOR: Record<AnnouncementStatus, number> = {
	available: COLORS.primary,
	upcoming: COLORS.info,
	expired: COLORS.danger,
	unavailable: COLORS.neutral,
	enrolled: COLORS.info,
	'in-progress': COLORS.warning,
	completed: COLORS.success,
};

const ANNOUNCEMENT_STATUS_LABEL: Record<AnnouncementStatus, string> = {
	available: '🟢 Available',
	upcoming: '🔵 Upcoming',
	expired: '🔴 Expired',
	unavailable: '⚫ Unavailable',
	enrolled: '🔵 Enrolled',
	'in-progress': '🟡 In progress',
	completed: '✅ Completed',
};

const SECTION_DIVIDER = '━━━━━━━━━━━━━━━━━━';

/** Human labels for the task types Discord actually publishes. */
const TASK_LABELS: Record<string, string> = {
	PLAY_ON_DESKTOP: 'Play on Desktop 🖥️',
	PLAY_ON_XBOX: 'Play on Xbox 🎮',
	PLAY_ON_PLAYSTATION: 'Play on PlayStation 🎮',
	STREAM_ON_DESKTOP: 'Stream on Desktop 🖥️',
	WATCH_VIDEO: 'Watch video 🎬',
	WATCH_VIDEO_ON_MOBILE: 'Watch video on mobile 📱',
	PLAY_ACTIVITY: 'Play activity 🎲',
	ACHIEVEMENT_IN_GAME: 'In-game achievement 🏅',
	ACHIEVEMENT_IN_ACTIVITY: 'Activity achievement 🏅',
};

export function eligibilityLabel(quest: {
	eligibility: QuestEligibility;
}): string {
	return `${STATUS_EMOJI[quest.eligibility]} ${
		ELIGIBILITY_LABELS[quest.eligibility]
	}`;
}

type SupportInfo = {
	status: 'supported' | 'manual_action_required' | 'unsupported';
	reason: string;
	manualAction: string | null;
};

/**
 * The automation support of a quest. Uses the classification attached by
 * QuestService when present and derives it from the task type otherwise
 * (catalogue/public views never went through QuestService).
 */
export function supportOf(quest: QuestView): SupportInfo {
	if (quest.supportStatus) {
		return {
			status: quest.supportStatus,
			reason:
				quest.supportReason ??
				'This quest type can be automated by this bot.',
			manualAction: quest.manualAction ?? null,
		};
	}

	const classified = AutoService.classifySupport(
		quest.taskTypes[0] ?? quest.tasks[0]?.type ?? null,
	);
	return {
		status: classified.status,
		reason: classified.reason,
		manualAction: classified.manualAction ?? null,
	};
}

const SUPPORT_LABELS: Record<SupportInfo['status'], string> = {
	supported: '✅ Supported',
	manual_action_required: '⚠️ Manual action required',
	unsupported: '❌ Unsupported',
};

const SUPPORT_SHORT_LABELS: Record<SupportInfo['status'], string> = {
	supported: 'Supported',
	manual_action_required: 'Manual action required',
	unsupported: 'Unsupported',
};

export function supportLabel(quest: QuestView): string {
	return SUPPORT_LABELS[supportOf(quest).status];
}

export function supportShortLabel(quest: QuestView): string {
	return SUPPORT_SHORT_LABELS[supportOf(quest).status];
}

/**
 * The "Automation support" field value: status, why, and - for quests the
 * bot cannot finish - exactly what the user has to do manually. A completed
 * quest additionally gets the manual-claim note; claiming is never done
 * automatically (Discord requires its client/captcha flow).
 */
function supportFieldValue(
	quest: QuestView,
	includeClaimGuidance = true,
): string {
	const support = supportOf(quest);

	// An expired quest cannot be completed or claimed whatever its task
	// type - say so first instead of implying it is still automatable.
	if (quest.eligibility === QuestEligibility.EXPIRED) {
		return [
			'⛔ Expired - this quest can no longer be completed or claimed.',
			`Task-type support: ${SUPPORT_LABELS[support.status]}`,
			support.reason,
		]
			.join('\n')
			.slice(0, 1024);
	}

	const lines = [SUPPORT_LABELS[support.status], support.reason];

	if (support.manualAction) {
		lines.push(`Manual: ${support.manualAction}`);
	}

	if (
		includeClaimGuidance &&
		quest.eligibility === QuestEligibility.COMPLETED &&
		!quest.progress?.claimedAt
	) {
		lines.push(
			'Completed - claim the reward manually in Discord (use **Open Quest** / **Claim in Discord** below).',
		);
	}

	return lines.join('\n').slice(0, 1024);
}

/** The "Last attempt" field value, or null when no attempt was recorded. */
function attemptFieldValue(quest: QuestView): string | null {
	const attempt = quest.attempt;
	if (
		!attempt ||
		(!attempt.lastAttemptAt &&
			!attempt.lastError &&
			!attempt.lastResult &&
			attempt.retryCount === 0)
	) {
		return null;
	}

	const lines: string[] = [];

	const authMatch = /\b(401|403)\b/.exec(attempt.lastError ?? '');
	if (authMatch) {
		lines.push(
			`Discord rejected this session with HTTP ${authMatch[1]}. The session has been disabled. Check authentication through the supported account login flow before using it again.`,
		);
	}

	if (attempt.lastAttemptAt) {
		lines.push(
			`Last attempt: ${new Date(attempt.lastAttemptAt).toUTCString()}`,
		);
	}
	if (attempt.lastResult) {
		lines.push(`Result: ${attempt.lastResult}`);
	}
	if (attempt.retryCount > 0) {
		lines.push(`Retries: ${attempt.retryCount}`);
	}
	if (attempt.accountLabel) {
		lines.push(`Account: \`${attempt.accountLabel}\``);
	}
	if (attempt.lastError) {
		lines.push(`Error: ${attempt.lastError.slice(0, 400)}`);
	}

	return lines.length ? lines.join('\n').slice(0, 1024) : null;
}

export function questListEmbed(
	quests: QuestView[],
	source: string,
	live: boolean,
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle('QUEST COMPLETER')
		.setDescription(
			`Showing **${quests.length}** quest${
				quests.length === 1 ? '' : 's'
			} from the **${source}** source.`,
		)
		.setFooter({
			text: live
				? 'Live data - use the dropdown to inspect a quest'
				: 'Catalogue snapshot - link an account for live state',
		})
		.setTimestamp();

	const lines = quests.slice(0, 10).map((quest) => {
		const platform = quest.platforms
			.map((id) => PLATFORM_NAMES[id] ?? `Platform ${id}`)
			.join(', ');

		return `${STATUS_EMOJI[quest.eligibility]} **${quest.name}**\n` +
			`\`${quest.id}\` - ${quest.applicationName ?? 'unknown app'} - ${
				platform || 'no platform'
			} - ${supportShortLabel(quest)}`;
	});

	if (lines.length === 0) {
		embed.setDescription('No quests are currently available.');
		return embed;
	}

	embed.addFields({
		name: 'Available quests',
		value: lines.join('\n\n').slice(0, 1024),
	});

	if (quests.length > 10) {
		embed.addFields({
			name: 'More',
			value: `${quests.length - 10} further quests - use the dropdown to see them.`,
		});
	}

	return embed;
}

export function questDetailEmbed(quest: QuestDetail): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(STATUS_COLOR[quest.eligibility])
		.setTitle(`QUEST: ${quest.name}`)
		.setDescription(
			`${quest.gameTitle ?? 'Unknown game'}${
				quest.publisher ? ` - ${quest.publisher}` : ''
			}`,
		)
		.addFields(
			{
				name: 'Status',
				value: eligibilityLabel(quest),
				inline: true,
			},
			{
				name: 'Application ID',
				value: quest.applicationId ? `\`${quest.applicationId}\`` : 'unknown',
				inline: true,
			},
			{
				name: 'Platform',
				value:
					quest.platforms
						.map((id) => PLATFORM_NAMES[id] ?? `Platform ${id}`)
						.join(', ') || 'unspecified',
				inline: true,
			},
			{
				name: 'Task types',
				value: quest.taskTypes.length
					? quest.taskTypes.map((type) => `\`${type}\``).join(', ')
					: 'none',
				inline: true,
			},
			{
				name: 'Requirement',
				value: quest.tasks.length
					? quest.tasks
							.map(
								(task) =>
									`\`${task.type}\` - ${formatDuration(task.target)}`,
							)
							.join('\n')
					: 'unknown',
				inline: true,
			},
			{
				name: 'Expires',
				value: quest.expiresAt
					? `${new Date(quest.expiresAt).toUTCString()} (${relativeTime(
							quest.expiresAt,
						)})`
					: 'unknown',
				inline: true,
			},
		)
		.setFooter({
			text: `Quest ID ${quest.id} - source: ${quest.source}${
				quest.live ? ' (live)' : ''
			}`,
		})
		.setTimestamp();

	embed.addFields({
		name: 'Automation support',
		value: supportFieldValue(quest),
	});

	const attemptText = attemptFieldValue(quest);
	if (attemptText) {
		embed.addFields({ name: 'Last attempt', value: attemptText });
	}

	if (quest.progress) {
		embed.addFields({
			name: 'Progress',
			value: `${renderProgressBar(quest.progress.percent)}\n` +
				`${quest.progress.value}s / ${quest.progress.target}s`,
		});
	}

	if (quest.rewards.length > 0) {
		embed.addFields({
			name: 'Rewards',
			value: quest.rewards
				.map((reward) => {
					const type =
						REWARD_TYPE_NAMES[reward.type] ?? `Type ${reward.type}`;
					return `**${reward.name}** (${type})${
						reward.orbQuantity ? ` - ${reward.orbQuantity} Orbs` : ''
					}`;
				})
				.join('\n'),
		});
	}

	return embed;
}

/**
 * The Questor style panel embed. It is the main view of a quest: the banner,
 * the reward, the requirements, the progress and the account status.
 */
export function questPanelEmbed(
	quest: QuestView,
	accountLabel?: string | null,
	filter?: 'all' | 'videos' | 'games' | 'manual',
	automationEnabled = true,
): EmbedBuilder {
	const reward = quest.rewards[0] ?? null;
	const rewardText = reward
		? `${reward.name}${
				reward.orbQuantity ? ` - ${reward.orbQuantity} Orbs` : ''
			}`
		: 'none';

	const progress = quest.progress;
	const percent = progress?.percent ?? 0;
	const progressValue = progress
		? `${renderProgressBar(percent)}\n${progress.value}s / ${progress.target}s (${percent}%)`
		: QuestEligibility.COMPLETED === quest.eligibility
			? 'Complete'
			: 'Not started - enroll in the Discord client';

	const tasks = quest.tasks.length
		? quest.tasks
				.map(
					(task) =>
						`\`${task.type}\` - ${formatDuration(task.target)}`,
				)
				.join('\n')
		: 'unknown';

	const attemptText = attemptFieldValue(quest);

	const embed = new EmbedBuilder()
		.setColor(STATUS_COLOR[quest.eligibility])
		.setTitle('QUEST COMPLETER')
		.setDescription(
			[
				`**${quest.name}**`,
				`${quest.gameTitle ?? quest.applicationName ?? 'Unknown game'}${
					quest.publisher ? ` - ${quest.publisher}` : ''
				}`,
				'',
				eligibilityLabel(quest),
			].join('\n'),
		)
		.addFields(
			{ name: 'Rewards', value: rewardText, inline: true },
			{
				name: 'Task types',
				value: quest.taskTypes.length
					? quest.taskTypes.map((type) => `\`${type}\``).join(', ')
					: 'none',
				inline: true,
			},
			{
				name: 'Account',
				value: accountLabel
					? `\`${accountLabel}\``
					: 'No account linked - /quest access',
				inline: true,
			},
			{ name: 'Requirement', value: tasks, inline: false },
			{ name: 'Progress', value: progressValue, inline: false },
			{
				name: 'Automation support',
				value: supportFieldValue(quest),
				inline: false,
			},
			...(automationEnabled
				? []
				: [
						{
							name: 'Mode',
							value:
								'READ-ONLY MODE - quest automation is disabled (QUEST_AUTOMATION=false). Tracking, manual guidance and results remain available; nothing is auto-completed.',
							inline: false,
						},
				  ]),
			...(attemptText
				? [
						{
							name: 'Last attempt',
							value: attemptText,
							inline: false,
						},
				  ]
				: []),
		)
		.setFooter({
			text: `Quest ID ${quest.id} - ${quest.source}${
				quest.live ? ' (live)' : ''
			}`,
		})
		.setTimestamp();

	if (quest.imageUrl) {
		embed.setImage(quest.imageUrl);
	}

	return embed;
}

/** The home view of the unified owner command panel. */
export function ownerPanelEmbed(
	page: number,
	pages: number,
	total: number,
	group?: string,
): EmbedBuilder {
	return new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle(
			group
				? `OWNER PANEL · ${group.toUpperCase()}`
				: 'OWNER CONTROL PANEL',
		)
		.setDescription(
			[
				'Pick a command below, fill in the modal and the result appears here.',
				'The text commands (`!token`, `!admin`, `!whitelist`, `!quest`) still work as before.',
			].join('\n\n'),
		)
		.addFields(
			{ name: 'Commands', value: String(total), inline: true },
			{ name: 'Page', value: `${page + 1} / ${pages}`, inline: true },
		)
		.setFooter({
			text: 'Owner + admins - !help lists every text command',
		});
}

/** The result view after an owner command was run from the panel. */
export function ownerPanelResultEmbed(
	label: string,
	text: string,
): EmbedBuilder {
	return new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle(`OWNER PANEL · ${label}`)
		.setDescription(text.slice(0, 4000) || 'Done.');
}

/** The owner profile panel: just the Discord avatar and the username. */
export function ownerProfileEmbed(
	user: User | null,
	hint?: string,
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle('USER PROFILE');

	if (!user) {
		return embed.setDescription(
			hint ?? 'Select a user with **Enter User ID** to view their profile.',
		);
	}

	const avatar = user.displayAvatarURL({ size: 1024 });

	return embed
		.setDescription(`**${user.username}**\n\`${user.id}\``)
		.setThumbnail(avatar)
		.setImage(avatar);
}

export function progressEmbed(
	entries: {
		questId: string;
		questName: string;
		status: string;
		value: number;
		target: number;
		percent: number;
		updatedAt: string;
	}[],
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle('PROGRESS')
		.setDescription(
			entries.length
				? 'Recorded progress for your account.'
				: 'No progress recorded yet. Link an account and run `/quest refresh`.',
		)
		.setTimestamp();

	for (const entry of entries.slice(0, 10)) {
		embed.addFields({
			name: entry.questName,
			value: `${renderProgressBar(entry.percent)}\n` +
				`${entry.value}s / ${entry.target}s - ${entry.status}\n` +
				`_updated ${relativeTime(entry.updatedAt)}_`,
		});
	}

	return embed;
}

export type QueueEntry = {
	name: string;
	/** The account the quest belongs to. */
	account: string;
	taskType: string | null;
	value: number;
	target: number;
	state: 'queued' | 'running' | 'done' | 'failed' | 'skipped';
	questId?: string;
	startedAt?: string | null;
	completedAt?: string | null;
	supportStatus?: string | null;
	errorCategory?: string | null;
	attempts?: number;
	errorMessage?: string | null;
};

/** Completed-quest boxes per live-panel page. */
export const QUEUE_COMPLETED_PER_PAGE = 3;

export function queueCompletedPages(entries: QueueEntry[]): number {
	const done = entries.filter((entry) => entry.state === 'done').length;
	return Math.max(1, Math.ceil(done / QUEUE_COMPLETED_PER_PAGE));
}

function queuePercent(entry: QueueEntry): number {
	if (entry.target <= 0) return 0;
	return Math.min(100, Math.round((entry.value / entry.target) * 100));
}

function queueClock(iso: string | null | undefined): string {
	if (!iso) return '-';
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? '-' : date.toUTCString().slice(17, 25);
}

function queueErrorCategory(entry: QueueEntry): string {
	if (entry.errorCategory) return entry.errorCategory;
	const text = entry.errorMessage ?? '';
	if (/\b401\b|\b403\b/.test(text)) return 'AUTH_REJECTED';
	if (/\b429\b|rate limit/i.test(text)) return 'RATE_LIMITED';
	if (/timeout|timed out|network|fetch failed/i.test(text)) return 'NETWORK';
	if (/expired/i.test(text)) return 'EXPIRED';
	return 'FAILED';
}

function queueSupportLabel(entry: QueueEntry): string {
	if (
		entry.supportStatus === 'manual_action_required' ||
		entry.supportStatus === 'unsupported'
	) {
		return 'MANUAL REQUIRED';
	}
	return 'Supported';
}

function currentQuestBox(
	entry: QueueEntry,
	position: number,
	total: number,
): string {
	const status =
		entry.state === 'running' ? 'PROCESSING' : 'WAITING';
	const icon = entry.state === 'running' ? '🔵' : '🟡';
	const progress =
		entry.target > 0
			? `${queuePercent(entry)}% (${entry.value}s/${entry.target}s)`
			: '-';
	const name = entry.name.slice(0, 60);
	const idPart = entry.questId ? ` (${entry.questId})` : '';
	return [
		'```text',
		'╭━━━━━━━━━━━━━━━━━━━━━━━━━━╮',
		'│       CURRENT QUEST      │',
		'├━━━━━━━━━━━━━━━━━━━━━━━━━━┤',
		`│ Quest: ${name}${idPart}`,
		`│ Account: ${entry.account}`,
		`│ Status: ${icon} ${status}`,
		`│ Progress: ${progress}`,
		`│ Started: ${queueClock(entry.startedAt)}`,
		`│ Type: ${queueSupportLabel(entry)} (${entry.taskType ?? 'unknown'})`,
		`│ Queue Position: ${position}/${total}`,
		'╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯',
		'```',
	].join('\n');
}

function completedQuestBox(entry: QueueEntry): string {
	const name = entry.name.slice(0, 60);
	const idPart = entry.questId ? ` (${entry.questId})` : '';
	const progress =
		entry.target > 0
			? `${queuePercent(entry)}% (${entry.value}s/${entry.target}s)`
			: '100%';
	return [
		'╭─ 🟢 QUEST COMPLETED ─╮',
		`│ ${name}${idPart}`,
		`│ Account: ${entry.account}`,
		`│ Status: VERIFIED · Progress: ${progress}`,
		`│ Completed: ${queueClock(entry.completedAt)}`,
		'╰──────────────╯',
	].join('\n');
}

/**
 * Live queue dashboard: current-quest box, completed boxes (newest first,
 * paginated), pending and failed sections, and a queue overview. Only
 * entries in state `done` are ever shown as completed - the caller sets
 * that state only after Discord-verified completion. Display is capped
 * per section so Discord embed limits always hold.
 */
export function questQueueEmbed(
	entries: QueueEntry[],
	accounts: string | string[] | null,
	done = 0,
	total = 0,
	page = 0,
): EmbedBuilder {
	const names = accounts
		? Array.isArray(accounts)
			? accounts
			: [accounts]
		: [];

	const completedEntries = entries.filter((entry) => entry.state === 'done');
	const runningEntries = entries.filter((entry) => entry.state === 'running');
	const queuedEntries = entries.filter((entry) => entry.state === 'queued');
	const failedEntries = entries.filter((entry) => entry.state === 'failed');
	const skippedEntries = entries.filter((entry) => entry.state === 'skipped');
	const manualEntries = entries.filter(
		(entry) =>
			entry.supportStatus === 'manual_action_required' ||
			entry.supportStatus === 'unsupported',
	);
	const completedCount = completedEntries.length || done;
	const totalCount = total || entries.length;

	const embed = new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle('QUEST COMPLETION CENTER')
		.setTimestamp();

	const accountLine =
		names.length === 0
			? 'Working through the quests.'
			: names.length === 1
				? `Working through the quests of **${names[0]}**.`
				: `Working through the quests of **${names.join(
						', ',
				  )}** - all accounts started at the same time.`;

	if (entries.length === 0) {
		embed.setDescription(`${accountLine}\n\nNothing to do right now.`);
		embed.setFooter({
			text: 'The rewards still have to be claimed in the Discord client.',
		});
		return embed;
	}

	const current = runningEntries[0] ?? queuedEntries[0] ?? null;
	embed.setDescription(
		[
			accountLine,
			'',
			current
				? currentQuestBox(
						current,
						entries.indexOf(current) + 1,
						entries.length,
				  )
				: 'No quest currently processing.',
		]
			.join('\n')
			.slice(0, 4096),
	);

	embed.addFields({
		name: 'Queue Overview',
		value:
			`Total: ${totalCount} · Verified Completed: ${completedCount} · ` +
			`Processing: ${runningEntries.length} · Pending: ${queuedEntries.length} · ` +
			`Failed: ${failedEntries.length} · Skipped: ${skippedEntries.length} · ` +
			`Manual Required: ${manualEntries.length}`,
	});

	// Completed: newest first (by completion time), paginated three per page.
	const newestFirst = [...completedEntries].sort((a, b) => {
		const bt = b.completedAt ? new Date(b.completedAt).getTime() : 0;
		const at = a.completedAt ? new Date(a.completedAt).getTime() : 0;
		return bt - at;
	});
	const pages = queueCompletedPages(entries);
	const safePage = Math.min(Math.max(page, 0), pages - 1);
	const completedPage = newestFirst.slice(
		safePage * QUEUE_COMPLETED_PER_PAGE,
		(safePage + 1) * QUEUE_COMPLETED_PER_PAGE,
	);
	embed.addFields({
		name: `Completed Quests (${completedEntries.length})`,
		value:
			completedPage.length > 0
				? completedPage.map(completedQuestBox).join('\n')
				: 'No quests completed yet.',
	});

	// Pending: queue order, first five waiting quests.
	embed.addFields({
		name: `Pending Quests (${queuedEntries.length})`,
		value:
			queuedEntries.length > 0
				? queuedEntries
						.slice(0, 5)
						.map(
							(entry, index) =>
								`🟡 WAITING #${index + 1} — **${entry.name.slice(0, 60)}**${entry.questId ? ` (${entry.questId})` : ''} (\`${entry.account}\`)`,
						)
						.join('\n') +
					  (queuedEntries.length > 5
						? `\n… and ${queuedEntries.length - 5} more waiting`
						: '')
				: 'No quests waiting.',
	});

	// Failed: first five, with category/attempts/safe error/retry eligibility.
	embed.addFields({
		name: `Failed Quests (${failedEntries.length})`,
		value:
			failedEntries.length > 0
				? failedEntries
						.slice(0, 5)
						.map((entry) => {
							const category = queueErrorCategory(entry);
							const retry =
								category === 'AUTH_REJECTED'
									? 'Retry: no (fix login first)'
									: 'Retry: eligible';
							const error = entry.errorMessage
								? ` · ${entry.errorMessage.slice(0, 120)}`
								: '';
							return `🔴 **${entry.name.slice(0, 60)}**${entry.questId ? ` (${entry.questId})` : ''} — ${category} · attempts: ${entry.attempts ?? 1}${error} · ${retry}`;
						})
						.join('\n') +
					  (failedEntries.length > 5
						? `\n… and ${failedEntries.length - 5} more failed`
						: '')
				: 'No failures.',
	});

	embed.setFooter({
		text: 'The rewards still have to be claimed in the Discord client.',
	});

	return embed;
}

/**
 * Rebuilds dashboard entries from persisted quest_progress rows (used to
 * restore a live panel after a bot restart). Only the verified stored
 * result maps to `done`; everything else stays failed/skipped/queued.
 */
export function queueEntriesFromResults(
	rows: Array<{
		quest_id: string;
		status: string;
		value: number;
		target: number;
		support_status?: string | null;
		last_result?: string | null;
		last_error?: string | null;
		retry_count?: number;
		account_label?: string | null;
		enrolled_at?: string | null;
		completed_at?: string | null;
		last_attempt_at?: string | null;
		updated_at?: string | null;
	}>,
	names: Map<string, string>,
): QueueEntry[] {
	return rows.map((row) => {
		const verified =
			row.last_result === 'completed_verified' ||
			row.status === 'completed';
		const manual =
			row.last_result === 'manual_action_required' ||
			row.last_result === 'unsupported' ||
			row.support_status === 'manual_action_required' ||
			row.support_status === 'unsupported';
		const state: QueueEntry['state'] = verified
			? 'done'
			: manual
				? 'skipped'
				: row.last_result === 'failed' || row.last_error
					? 'failed'
					: 'queued';

		return {
			name: names.get(row.quest_id) ?? row.quest_id,
			account: row.account_label ?? 'account',
			taskType: null,
			value: row.value,
			target: row.target,
			state,
			questId: row.quest_id,
			startedAt: row.enrolled_at ?? row.last_attempt_at ?? null,
			completedAt: verified
				? (row.completed_at ?? row.last_attempt_at ?? row.updated_at ?? null)
				: null,
			supportStatus: row.support_status ?? null,
			attempts: (row.retry_count ?? 0) + (state === 'failed' ? 1 : 0),
			errorMessage: verified ? null : (row.last_error ?? null),
		};
	});
}

export function errorEmbed(message: string): EmbedBuilder {
	return new EmbedBuilder()
		.setColor(COLORS.danger)
		.setTitle('Something went wrong')
		.setDescription(message);
}

export function successEmbed(message: string): EmbedBuilder {
	return new EmbedBuilder()
		.setColor(COLORS.success)
		.setTitle('Done')
		.setDescription(message);
}

export function infoEmbed(
	title: string,
	description: string,
	fields: { name: string; value: string; inline?: boolean }[] = [],
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle(title)
		.setDescription(description)
		.setTimestamp();

	for (const field of fields) {
		embed.addFields({
			name: field.name,
			value: field.value,
			inline: field.inline ?? true,
		});
	}

	return embed;
}

/**
 * The official quest URL of a quest, but only when the catalogue actually
 * published one over https. A missing or non-https link yields null so no
 * button is ever rendered for an unverified target.
 */
export function verifiedQuestUrl(
	quest: { ctaLink?: string | null },
): string | null {
	const raw = quest.ctaLink?.trim();
	if (!raw) return null;

	try {
		const url = new URL(raw);
		return url.protocol === 'https:' ? url.toString() : null;
	} catch {
		return null;
	}
}

/**
 * An invite is displayed only when it is an https Discord invite. A plain
 * string is always safe as text, but it never becomes a clickable button
 * unless it passes this check.
 */
export function verifiedInviteUrl(raw: string | null | undefined): string | null {
	const value = raw?.trim();
	if (!value) return null;

	try {
		const url = new URL(value);
		if (url.protocol !== 'https:') return null;

		const host = url.hostname.toLowerCase();
		if (host === 'discord.gg') return url.toString();
		if (
			(host === 'discord.com' || host === 'www.discord.com') &&
			url.pathname.startsWith('/invite/')
		) {
			return url.toString();
		}

		return null;
	} catch {
		return null;
	}
}

export const ANNOUNCEMENT_BRAND =
	'Quest Completer | Automatic Quest Monitor';

export type AnnouncementMediaOptions = {
	imagesEnabled?: boolean;
	videosEnabled?: boolean;
	fallback?: 'neutral' | 'omit';
	/** True when a playable promo was attached instead of the banner. */
	videoAttached?: boolean;
	/** Random id used to reconcile a message whose DB write failed. */
	nonce?: string;
};

function platformText(quest: QuestView): string {
	return (
		quest.platforms
			.map((id) => PLATFORM_NAMES[id] ?? `Platform ${id}`)
			.join(', ') || 'unspecified'
	);
}

/** Clamp any user-visible text to Discord's hard field limits. */
function fitText(value: string, max: number): string {
	const cleaned = value.replace(/\u0000/g, '');
	return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`;
}

/** Discord renders this as the viewer's local date and relative time. */
function discordTimestamp(iso: string | null): string | null {
	if (!iso) return null;

	const timestamp = Date.parse(iso);
	if (Number.isNaN(timestamp)) return null;

	const seconds = Math.floor(timestamp / 1000);
	return `<t:${seconds}:D> (<t:${seconds}:R>)`;
}

/** Discord publishes features as a bitmask in some snapshots and a list in others. */
function countFeatures(features: number | number[] | null): number | null {
	if (features === null) return null;
	if (Array.isArray(features)) return features.length;
	if (!Number.isFinite(features)) return null;

	let value = Math.max(0, Math.floor(features));
	let count = 0;
	while (value > 0) {
		count += value & 1;
		value >>>= 1;
	}

	return count;
}

function taskLine(task: { type: string; target: number }): string {
	const label =
		TASK_LABELS[task.type] ??
		task.type.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
	const duration = formatTaskDuration(task.target);

	return duration === '0 seconds'
		? `• ${label}`
		: `• ${label} for ${duration}`;
}

type AnnouncementReward = QuestDetail['rewards'][number];

function rewardRows(
	reward: AnnouncementReward,
	index: number,
	total: number,
): string[] {
	const rows =
		total > 1 ? [`**Reward ${index + 1}**`] : [];
	const rewardType = REWARD_TYPE_NAMES[reward.type] ?? `Type ${reward.type}`;

	rows.push(`🏆 Reward Type: ${rewardType}`);
	if (reward.skuId) rows.push(`🎟️ SKU ID: \`${reward.skuId}\``);
	if (reward.name?.trim()) rows.push(`🏷️ Name: ${reward.name.trim()}`);
	if (reward.orbQuantity != null) {
		rows.push(`💎 Orbs Amount: ${reward.orbQuantity}`);
	}
	if (reward.premiumOrbs != null) {
		rows.push(`🔵 Premium Orbs: ${reward.premiumOrbs}`);
	}

	return rows;
}

/**
 * Public status is derived from published dates only. A catalogue snapshot can
 * contain one account's user_status; never surface that in a public channel.
 */
export function announcementStatus(
	quest: Pick<QuestView, 'eligibility' | 'startsAt' | 'expiresAt'>,
): AnnouncementStatus {
	if (quest.eligibility === QuestEligibility.EXPIRED) return 'expired';

	if (quest.startsAt) {
		const starts = Date.parse(quest.startsAt);
		if (!Number.isNaN(starts) && starts > Date.now()) return 'upcoming';
	}

	if (quest.expiresAt) {
		const expires = Date.parse(quest.expiresAt);
		if (!Number.isNaN(expires) && expires <= Date.now()) return 'expired';
	}

	if (quest.eligibility === QuestEligibility.UNAVAILABLE) {
		return 'unavailable';
	}

	return 'available';
}

function announcementDescription(
	quest: QuestDetail,
	options: AnnouncementMediaOptions = {},
): string {
	const status = announcementStatus(quest);
	const noBanner =
		options.fallback !== 'omit' &&
		options.imagesEnabled !== false &&
		!options.videoAttached &&
		!announcementImage(quest, options);
	const lines: string[] = [
		ANNOUNCEMENT_STATUS_LABEL[status],
		...(noBanner
			? ['No official banner was published for this quest.']
			: []),
		SECTION_DIVIDER,
		'**Quest Info**',
	];

	const infoRows = [
		quest.gameTitle ? `🎮 Game Name: ${quest.gameTitle}` : null,
		`🏷️ Quest Name: ${quest.name}`,
		discordTimestamp(quest.startsAt)
			? `📅 Start At: ${discordTimestamp(quest.startsAt)}`
			: null,
		discordTimestamp(quest.expiresAt)
			? `🗓️ Expire At: ${discordTimestamp(quest.expiresAt)}`
			: null,
		quest.applicationName
			? `📱 Application: ${quest.applicationName}`
			: null,
		countFeatures(quest.features) !== null
			? `✨ Features: ${countFeatures(quest.features)}`
			: null,
	].filter((row): row is string => Boolean(row));

	lines.push(...infoRows);
	lines.push(SECTION_DIVIDER, '**Tasks**');

	if (quest.tasks.length > 0) {
		lines.push(...quest.tasks.map(taskLine));
	} else {
		lines.push('• No tasks were published for this quest.');
	}

	lines.push(SECTION_DIVIDER, '**Rewards**');

	if (quest.rewards.length > 0) {
		const visible = quest.rewards.slice(0, 5);
		visible.forEach((reward, index) => {
			lines.push(...rewardRows(reward, index, quest.rewards.length));
		});
		if (quest.rewards.length > visible.length) {
			lines.push(`• +${quest.rewards.length - visible.length} more rewards published`);
		}
	} else {
		lines.push('• No reward was advertised for this quest.');
	}

	return fitText(lines.join('\n'), 4096);
}

function announcementFooter(quest: QuestDetail, nonce?: string): string {
	// A user-session source can carry an account label. Public messages only
	// say that the quest came from a live session, never from which account.
	const source = quest.source.startsWith('user-session')
		? 'live-session'
		: quest.source;

	return fitText(
		[
			ANNOUNCEMENT_BRAND,
			`Quest ID: ${quest.id}`,
			`source: ${source}`,
			nonce ? `ref ${nonce}` : null,
		]
			.filter(Boolean)
			.join(' | '),
		2048,
	);
}

function announcementImage(
	quest: QuestDetail,
	options: AnnouncementMediaOptions,
): string | null {
	if (options.videoAttached || options.imagesEnabled === false) {
		return null;
	}

	return quest.imageUrl ?? quest.thumbnailUrl;
}

function announcementRewardImage(quest: QuestDetail): string | null {
	return quest.rewards.find((reward) => reward.imageUrl)?.imageUrl ?? null;
}

/**
 * The public "new quest" message: one embed, one status indicator, compact
 * sections, and a reward thumbnail. The official banner is used unless a
 * playable promo was attached to the message; then the embed leaves that space
 * empty. It only carries catalogue data - never a token, account or progress.
 */
export function questAnnouncementEmbed(
	quest: QuestDetail,
	options: AnnouncementMediaOptions = {},
): EmbedBuilder {
	const status = announcementStatus(quest);
	const embed = new EmbedBuilder()
		.setColor(ANNOUNCEMENT_STATUS_COLOR[status])
		.setTitle(fitText('New Quest Available!', 256))
		.setDescription(announcementDescription(quest, options))
		.setFooter({ text: announcementFooter(quest, options.nonce) })
		.setTimestamp();

	const url = officialQuestUrl(quest.id);
	if (url) embed.setURL(url);

	const image = announcementImage(quest, options);
	if (image) embed.setImage(image);

	const rewardImage = announcementRewardImage(quest);
	if (rewardImage) embed.setThumbnail(rewardImage);

	return embed;
}

/**
 * Stable hash of the publicly visible quest facts. The nonce, Discord's embed
 * timestamp and media toggles are intentionally excluded: a metadata change is
 * an edit-worthy update, while a new scan or a settings change is not.
 */
export function announcementFingerprint(quest: QuestDetail): string {
	const stable = {
		title: 'New Quest Available!',
		status: announcementStatus(quest),
		description: announcementDescription(quest, {
			imagesEnabled: true,
			videosEnabled: true,
			fallback: 'neutral',
		}),
		url: officialQuestUrl(quest.id),
		image: quest.imageUrl ?? quest.thumbnailUrl,
		thumbnail: announcementRewardImage(quest),
		startUrl: verifiedQuestUrl({ ctaLink: quest.ctaLink }),
	};

	return createHash('sha256')
		.update(JSON.stringify(stable))
		.digest('hex');
}

/**
 * Stable identity of the *published quest content*, independent of the
 * catalogue id. The catalogue sometimes lists several ids with the same name,
 * game, tasks, rewards and dates; the public channel should show that quest
 * only once. Discord ids, nonces, source labels and live state are excluded.
 */
export function publicQuestIdentity(quest: QuestDetail): string {
	const stable = {
		name: quest.name.trim(),
		gameTitle: quest.gameTitle?.trim() ?? null,
		applicationName: quest.applicationName?.trim() ?? null,
		features: quest.features,
		// The catalogue publishes near-identical variants with different
		// starts_at values and per-id banner/video assets. Those are not a
		// different quest, so they are deliberately excluded.
		expiresAt: quest.expiresAt ?? null,
		tasks: quest.tasks
			.map((task) => ({ type: task.type.trim(), target: task.target }))
			.sort((a, b) =>
				`${a.type}:${a.target}`.localeCompare(`${b.type}:${b.target}`),
			),
		rewards: quest.rewards
			.map((reward) => ({
				type: reward.type,
				skuId: reward.skuId ?? null,
				name: reward.name.trim(),
				orbQuantity: reward.orbQuantity,
				premiumOrbs: reward.premiumOrbs ?? null,
			}))
			.sort((a, b) =>
				`${a.type}:${a.skuId ?? ''}:${a.name}`.localeCompare(
					`${b.type}:${b.skuId ?? ''}:${b.name}`,
				),
			),
	};

	return createHash('sha256')
		.update(JSON.stringify(stable))
		.digest('hex');
}

/** Metadata that travels with an uploaded SQLite snapshot. */
export function webhookBackupEmbed(input: {
	hash: string;
	size: number;
	generatedAt: string;
	schemaVersion: number;
}): EmbedBuilder {
	return new EmbedBuilder()
		.setColor(COLORS.info)
		.setTitle('DATABASE SNAPSHOT')
		.setDescription(
			'Encrypted database snapshot for the Quest Completer bot. ' +
				'It contains account tokens - do not share it.',
		)
		.addFields(
			{ name: 'SHA-256', value: `\`${input.hash}\``, inline: false },
			{ name: 'Size (bytes)', value: String(input.size), inline: true },
			{ name: 'Generated at', value: input.generatedAt, inline: true },
			{ name: 'Schema version', value: String(input.schemaVersion), inline: true },
		)
		.setFooter({ text: ANNOUNCEMENT_BRAND })
		.setTimestamp();
}

/** Shown when access is blocked by the mandatory guild membership rule. */
export function membershipRequiredEmbed(
	inviteUrl: string | null,
): EmbedBuilder {
	const invite = verifiedInviteUrl(inviteUrl);

	return new EmbedBuilder()
		.setColor(COLORS.warning)
		.setTitle('SERVER MEMBERSHIP REQUIRED')
		.setDescription(
			`Joining **the support server** is compulsory before you can use this bot, including \`/token add\`.${
				invite
					? `\n\nJoin here: ${invite}`
					: '\n\nAsk the bot owner for an invite.'
			}\n\nJoin the server, then run the command again.`,
		)
		.addFields({
			name: 'Why?',
			value:
				'Every bot command is limited to members of the community server. ' +
				'Joining once is enough - leaving is detected automatically.',
		})
		.setFooter({ text: ANNOUNCEMENT_BRAND })
		.setTimestamp();
}

/** One line of the public quest list, kept short enough for 25 per embed. */
function publicQuestLine(index: number, quest: QuestView): string {
	const reward = quest.rewards[0];
	const rewardText = reward
		? reward.orbQuantity
			? `${reward.orbQuantity} Orbs`
			: reward.name
		: 'no reward';

	const expires = quest.expiresAt
		? new Date(quest.expiresAt).toISOString().slice(0, 10)
		: 'no date';

	return (
		`**${index + 1}. ${quest.name}** - ` +
		`${STATUS_EMOJI[quest.eligibility]} ${ELIGIBILITY_LABELS[quest.eligibility]} - ` +
		`${rewardText} - ${expires} - ${supportShortLabel(quest)}`
	);
}

/**
 * The public "Available Quests" browser. It shows catalogue entries only -
 * no progress, no accounts, no scope-private data - and is paginated in
 * pages of at most 25 (Discord's embed/dropdown limit).
 */
export function publicQuestListEmbed(
	quests: QuestView[],
	page: number,
	pages: number,
): EmbedBuilder {
	const safePage = Math.min(Math.max(page, 0), Math.max(pages - 1, 0));
	const slice = quests.slice(safePage * 25, safePage * 25 + 25);

	const embed = new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle('AVAILABLE QUESTS')
		.setFooter({
			text: `Page ${safePage + 1}/${Math.max(pages, 1)} - catalogue data only`,
		})
		.setTimestamp();

	if (slice.length === 0) {
		embed.setDescription(
			'No quests are available right now. Use **Refresh** to try again.',
		);
		return embed;
	}

	embed.setDescription(
		slice
			.map((quest, index) => publicQuestLine(safePage * 25 + index, quest))
			.join('\n')
			.slice(0, 4000),
	);

	return embed;
}

/** The detail view of one quest for the public browser. */
export function publicQuestDetailEmbed(quest: QuestDetail): EmbedBuilder {
	const reward = quest.rewards[0] ?? null;

	const embed = new EmbedBuilder()
		.setColor(STATUS_COLOR[quest.eligibility])
		.setTitle(`QUEST: ${quest.name}`)
		.setDescription(
			[
				quest.gameTitle ?? quest.applicationName ?? 'Unknown game',
				quest.publisher ? `by ${quest.publisher}` : null,
			]
				.filter(Boolean)
				.join(' - '),
		)
		.addFields(
			{ name: 'Status', value: eligibilityLabel(quest), inline: true },
			{ name: 'Platform', value: platformText(quest), inline: true },
			{
				name: 'Reward',
				value: reward
					? `${reward.name}${reward.orbQuantity ? ` - ${reward.orbQuantity} Orbs` : ''}`
					: 'none advertised',
				inline: true,
			},
			{
				name: 'Requirements',
				value: quest.tasks.length
					? quest.tasks
							.map(
								(task) =>
									`\`${task.type}\` - ${formatDuration(task.target)}`,
							)
							.join('\n')
					: 'unknown',
			},
			{
				name: 'Expires',
				value: quest.expiresAt
					? `${new Date(quest.expiresAt).toUTCString()} (${relativeTime(
							quest.expiresAt,
						)})`
					: 'unknown',
				inline: true,
			},
		)
		.setFooter({ text: `Quest ID ${quest.id} - source: ${quest.source}` })
		.setTimestamp();

	embed.addFields({
		name: 'Automation support',
		value: supportFieldValue(quest, false),
	});

	if (quest.imageUrl) {
		embed.setImage(quest.imageUrl);
	}

	return embed;
}

/**
 * The summary of "Check All Quest Progress". It only counts the caller's
 * own quests; the reply is ephemeral and no reward is ever claimed here.
 */
export function checkProgressEmbed(summary: {
	total: number;
	available: number;
	inProgress: number;
	completed: number;
	expired: number;
	unavailable: number;
	claimable: number;
	live: boolean;
	accounts: string[];
	quests?: QuestView[];
}): EmbedBuilder {
	const lines = [
		summary.live
			? `Refreshed from **${summary.accounts.length}** authenticated account${
					summary.accounts.length === 1 ? '' : 's'
				} (${summary.accounts.join(', ')}).`
			: 'No authenticated account answered - the last recorded progress is shown.',
		'',
		'Progress values come from Discord responses only. Nothing was claimed automatically.',
	];

	const embed = new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle('QUEST PROGRESS CHECK')
		.setDescription(lines.join('\n'))
		.addFields(
			{ name: 'Total quests', value: String(summary.total), inline: true },
			{
				name: 'Available',
				value: String(summary.available),
				inline: true,
			},
			{
				name: 'In progress',
				value: String(summary.inProgress),
				inline: true,
			},
			{
				name: 'Completed',
				value: String(summary.completed),
				inline: true,
			},
			{ name: 'Expired', value: String(summary.expired), inline: true },
			{
				name: 'Claimable rewards',
				value: String(summary.claimable),
				inline: true,
			},
		)
		.setTimestamp();

	if (summary.quests && summary.quests.length > 0) {
		// Support is only meaningful for quests that can still be played.
		// Expired/completed/unavailable quests are excluded so a supported
		// task type on a dead quest never inflates the actionable count.
		const actionable = summary.quests.filter(
			(quest) =>
				quest.eligibility === QuestEligibility.AVAILABLE ||
				quest.eligibility === QuestEligibility.ENROLLED ||
				quest.eligibility === QuestEligibility.IN_PROGRESS,
		);
		const countSupport = (status: SupportInfo['status']) =>
			actionable.filter((quest) => supportOf(quest).status === status)
				.length;
		const excluded = summary.quests.length - actionable.length;
		const manualOrUnsupported =
			countSupport('manual_action_required') +
			countSupport('unsupported');

		embed.addFields({
			name: 'Automation support (active quests)',
			value:
				`✅ Supported: ${countSupport('supported')} | ` +
				`⚠️ Manual action required: ${countSupport('manual_action_required')} | ` +
				`❌ Unsupported: ${countSupport('unsupported')}\n` +
				`Expired/completed/unavailable quests (${excluded}) are excluded.` +
				(manualOrUnsupported > 0
					? '\nManual/unsupported quests are listed in the panel - complete and claim those in Discord.'
					: ''),
		});
	}

	return embed;
}

/** One stored attempt outcome, as shown by View Results. */
export type QuestResultEntry = {
	questId: string;
	questName: string;
	supportStatus: string | null;
	lastResult: string | null;
	lastError: string | null;
	retryCount: number;
	lastAttemptAt: string | null;
};

/**
 * Stored results of previous runs ("View Results"): counts come from the
 * persisted attempt outcomes only. A quest is listed as completed only
 * when its stored result is the verified one; claiming stays manual.
 */
export function questResultsEmbed(
	entries: QuestResultEntry[],
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLORS.primary)
		.setTitle('QUEST RESULTS')
		.setTimestamp();

	if (entries.length === 0) {
		embed.setDescription(
			'No quest attempts recorded yet for your account. Run Complete All, Retry Failed, or open a quest to track it here.',
		);
		return embed;
	}

	const byResult = (result: string) =>
		entries.filter((entry) => entry.lastResult === result).length;
	const completed = byResult('completed_verified');
	const failed = byResult('failed');
	const manual =
		byResult('manual_action_required') + byResult('unsupported');
	const other = entries.length - completed - failed - manual;

	embed.setDescription(
		'Stored results from previous runs for your account. Nothing is marked completed without Discord-verified state, and claiming rewards remains manual in Discord.',
	);
	embed.addFields({
		name: 'Summary',
		value:
			`Completed: ${completed} | Failed: ${failed} | ` +
			`Manual required: ${manual} | Tracked: ${other}`,
	});

	const lines = entries.slice(0, 10).map((entry) => {
		const parts = [
			`**${entry.questName}**`,
			entry.lastResult ?? entry.supportStatus ?? 'tracked',
			`retries: ${entry.retryCount}`,
		];
		if (entry.lastAttemptAt) {
			parts.push(relativeTime(entry.lastAttemptAt));
		}
		if (entry.lastError) {
			parts.push(`error: ${entry.lastError.slice(0, 160)}`);
		}
		return parts.join(' · ');
	});

	embed.addFields({
		name: 'Recent attempts',
		value: lines.join('\n').slice(0, 1024),
	});

	if (entries.length > 10) {
		embed.addFields({
			name: 'More',
			value: `${entries.length - 10} further recorded quest(s).`,
		});
	}

	return embed;
}
