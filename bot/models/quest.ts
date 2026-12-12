import { QuestEligibility } from './enums';

export type QuestTaskView = {
	type: string;
	target: number;
};

export type QuestRewardView = {
	name: string;
	type: number;
	orbQuantity: number | null;
	redemptionLink: string | null;
	instructions: string | null;
	/** Published SKU id - shown only when Discord supplied one. */
	skuId?: string | null;
	/** Validated official reward image, when the asset is an image. */
	imageUrl?: string | null;
	/** Published fractional-premium amount, when the reward has one. */
	premiumOrbs?: number | null;
};

export type QuestProgressView = {
	value: number;
	target: number;
	percent: number;
	enrolledAt: string | null;
	completedAt: string | null;
	claimedAt: string | null;
};

/** The last stored automation attempt for a quest, when one was recorded. */
export type QuestAttemptView = {
	lastAttemptAt: string | null;
	lastError: string | null;
	retryCount: number;
	lastResult: string | null;
	accountLabel: string | null;
	supportStatus:
		| 'supported'
		| 'manual_action_required'
		| 'unsupported'
		| null;
	manualAction: string | null;
};

export type QuestView = {
	id: string;
	name: string;
	applicationId: string | null;
	applicationName: string | null;
	/** Verified https application destination, when Discord published one. */
	applicationLink: string | null;
	/** Published feature flags (bitmask or list). Null when omitted. */
	features: number | number[] | null;
	gameTitle: string | null;
	publisher: string | null;
	contentType: number | null;
	platforms: number[];
	tasks: QuestTaskView[];
	taskTypes: string[];
	eligibility: QuestEligibility;
	progress: QuestProgressView | null;
	rewards: QuestRewardView[];
	expiresAt: string | null;
	startsAt: string | null;
	source: string;
	/** True when the data comes from a live Discord response. */
	live: boolean;
	/** The CDN banner of the quest, when Discord published one. */
	imageUrl: string | null;
	/** Automation support classification for this quest task type. */
	supportStatus?: 'supported' | 'manual_action_required' | 'unsupported';
	supportReason?: string | null;
	manualAction?: string | null;
	/** Last stored automation attempt for this quest, when one exists. */
	attempt?: QuestAttemptView | null;
};

export type QuestDetail = QuestView & {
	description: string | null;
	sharePolicy: string | null;
	ctaLabel: string | null;
	ctaLink: string | null;
	/** Validated official video URL, when Discord published one. */
	videoUrl: string | null;
	/** Validated official video thumbnail, when Discord published one. */
	thumbnailUrl: string | null;
};
