import type { Quest as QuestShape } from '../../src/interface';
import { Quest } from '../../src/quest';
import { QuestDetail, QuestView } from '../models/quest';
import { toQuestDetail, toQuestView } from '../services/questAdapter';
import {
	IntegrationUnavailableError,
	NotFoundError,
} from '../utils/errors';
import { QuestCatalog } from './questProvider';

/**
 * Public, unauthenticated quest catalogue. It uses the documented public API
 * at https://discordquest.com/document/ and sends no Discord token, cookie or
 * account data. Every value that reaches a message is copied from published
 * quest configuration only.
 */

export const PUBLIC_CATALOGUE_SOURCE = 'public-catalogue';
export const DEFAULT_CATALOGUE_URL =
	'https://api.discordquest.com/api/quests';

const ALLOWED_HOSTS = new Set(['api.discordquest.com']);
const QUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_PAGES = 100;

type JsonRecord = Record<string, unknown>;

type FetchLike = (
	input: string | URL,
	init?: RequestInit,
) => Promise<Response>;

type Page = {
	items: unknown[];
	nextUrl: string | null;
	currentPage: number | null;
	nextPage: number | null;
	cursor: string | null;
	hasMore: boolean;
};

type FetchedPage = {
	status: number;
	etag: string | null;
	retryAfterMs: number | null;
	data: unknown;
	notModified: boolean;
};

export type PublicCatalogueStats = {
	source: string;
	pages: number;
	total: number;
	invalid: number;
	duplicates: number;
	fetchedAt: string | null;
};

export type PublicQuestCatalogueOptions = {
	url?: string;
	fetch?: FetchLike;
	cacheMinutes?: number;
	timeoutMs?: number;
	retries?: number;
	maxPages?: number;
	sleep?: (ms: number) => Promise<void>;
};

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
	return typeof value === 'string' && value.trim()
		? value.trim()
		: null;
}

function number(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value)
		? value
		: null;
}

function nested(value: unknown, path: string): unknown {
	let current = value;
	for (const key of path.split('.')) {
		if (!isRecord(current)) return undefined;
		current = current[key];
	}
	return current;
}

function firstString(...values: unknown[]): string | null {
	for (const value of values) {
		const found = text(value);
		if (found) return found;
	}
	return null;
}

function firstNumber(...values: unknown[]): number | null {
	for (const value of values) {
		const found = number(value);
		if (found !== null) return found;
	}
	return null;
}

function firstBoolean(...values: unknown[]): boolean | null {
	for (const value of values) {
		if (typeof value === 'boolean') return value;
		const found = text(value);
		if (found && /^(true|1|yes)$/i.test(found)) return true;
		if (found && /^(false|0|no)$/i.test(found)) return false;
	}
	return null;
}

function pickString(source: JsonRecord, key: string): string | undefined {
	const value = text(source[key]);
	return value ?? undefined;
}

function pickNumber(source: JsonRecord, key: string): number | undefined {
	const value = number(source[key]);
	return value ?? undefined;
}

function pickStrings(source: JsonRecord, keys: string[]): JsonRecord {
	const result: JsonRecord = {};
	for (const key of keys) {
		const value = pickString(source, key);
		if (value !== undefined) result[key] = value;
	}
	return result;
}

/** Copies only published task type and target - never application or account data. */
function publicTasks(raw: unknown): JsonRecord | undefined {
	if (!isRecord(raw) || !isRecord(raw.tasks)) return undefined;

	const tasks: JsonRecord = {};
	for (const [key, value] of Object.entries(raw.tasks)) {
		if (!isRecord(value)) continue;
		const type = pickString(value, 'type') ?? key;
		if (!QUEST_ID.test(type)) continue;
		tasks[type] = {
			type,
			target: Math.max(0, Math.floor(pickNumber(value, 'target') ?? 0)),
		};
	}

	return Object.keys(tasks).length > 0 ? { tasks } : undefined;
}

/** Handles the current rewards_config and the older top-level rewards shape. */
function publicRewards(raw: unknown): JsonRecord | undefined {
	const source = isRecord(raw) ? raw : {};
	const legacy = Array.isArray(source.rewards) ? source.rewards : [];
	const modern = isRecord(source.rewards_config)
		? source.rewards_config
		: source;
	const rewards = Array.isArray(modern.rewards)
		? modern.rewards
		: legacy;

	const platforms = Array.isArray(modern.platforms)
		? modern.platforms.filter(
				(value): value is number =>
					typeof value === 'number' && Number.isFinite(value),
			)
		: [];

	const normalized = rewards.flatMap((entry): JsonRecord[] => {
		if (!isRecord(entry)) return [];
		const messages = isRecord(entry.messages) ? entry.messages : {};
		const instructions = isRecord(
			messages.redemption_instructions_by_platform,
		)
			? pickString(messages.redemption_instructions_by_platform, '0')
			: undefined;

		const reward: JsonRecord = {
			type: pickNumber(entry, 'type') ?? 0,
			messages: {
				name: pickString(messages, 'name'),
				redemption_instructions_by_platform: instructions
					? { '0': instructions }
					: undefined,
			},
		};
		const sku = pickString(entry, 'sku_id');
		const orbs = pickNumber(entry, 'orb_quantity');
		const premium =
			pickNumber(entry, 'quantity') ??
			pickNumber(entry, 'premium_orb_quantity');
		const asset = pickString(entry, 'asset');
		const redemption = pickString(entry, 'redemption_link');
		if (sku) reward.sku_id = sku;
		if (orbs !== undefined) reward.orb_quantity = orbs;
		if (premium !== undefined) reward.quantity = premium;
		if (asset) reward.asset = asset;
		if (redemption) reward.redemption_link = redemption;

		return [reward];
	});

	const result: JsonRecord = { rewards: normalized, platforms };
	const expiry = pickString(modern, 'rewards_expire_at');
	if (expiry) result.rewards_expire_at = expiry;

	return result;
}

/**
 * Builds a fresh object from known public fields. Unknown fields - especially
 * user_status, ad targeting, tokens or account labels - are deliberately
 * dropped before the legacy parser ever sees the response.
 */
function publicQuestPayload(raw: unknown): QuestShape | null {
	if (!isRecord(raw)) return null;

	const id = text(raw.id);
	if (!id || !QUEST_ID.test(id)) return null;

	const config = isRecord(raw.config) ? raw.config : null;
	if (!config) return null;

	const messages = isRecord(config.messages) ? config.messages : {};
	const name = pickString(messages, 'quest_name');
	const startsAt = pickString(config, 'starts_at');
	const expiresAt = pickString(config, 'expires_at');
	if (!name || !startsAt || !expiresAt) return null;

	const starts = Date.parse(startsAt);
	const expires = Date.parse(expiresAt);
	if (Number.isNaN(starts) || Number.isNaN(expires) || expires < starts) {
		return null;
	}

	// A preview is an unpublished configuration, not an announced quest.
	if (raw.preview === true) return null;

	const application = isRecord(config.application)
		? pickStrings(config.application, ['id', 'name', 'link'])
		: {};
	const assets = isRecord(config.assets)
		? pickStrings(config.assets, [
				'hero',
				'hero_video',
				'quest_bar_hero',
				'quest_bar_hero_video',
				'game_tile',
				'logotype',
		  ])
		: {};
	const cta = isRecord(config.cta_config)
		? pickStrings(config.cta_config, ['link', 'button_label', 'subtitle'])
		: {};
	const videoAssets = isRecord(
		nested(config, 'video_metadata.assets'),
	)
		? pickStrings(nested(config, 'video_metadata.assets') as JsonRecord, [
				'video_player_video',
				'video_player_thumbnail',
				'quest_bar_preview_video',
				'quest_bar_preview_thumbnail',
		  ])
		: {};

	const clean: JsonRecord = {
		id,
		config: {
			id: pickString(config, 'id') ?? id,
			config_version: pickNumber(config, 'config_version') ?? 0,
			starts_at: startsAt,
			expires_at: expiresAt,
			application,
			assets,
			messages: pickStrings(messages, [
				'quest_name',
				'game_title',
				'game_publisher',
			]),
			cta_config: cta,
			rewards_config: publicRewards(config),
		},
		user_status: null,
		preview: false,
	};

	const features = config.features;
	if (typeof features === 'number' || Array.isArray(features)) {
		(clean.config as JsonRecord).features = features;
	}

	const sharePolicy = pickString(config, 'share_policy');
	if (sharePolicy) {
		(clean.config as JsonRecord).share_policy = sharePolicy;
	}

	const taskConfig = publicTasks(config.task_config);
	if (taskConfig) {
		(clean.config as JsonRecord).task_config = taskConfig;
	}
	const taskConfigV2 = publicTasks(config.task_config_v2);
	if (taskConfigV2) {
		(clean.config as JsonRecord).task_config_v2 = taskConfigV2;
	}

	if (Object.keys(videoAssets).length > 0) {
		(clean.config as JsonRecord).video_metadata = {
			assets: videoAssets,
		};
	}

	const targetedContent = Array.isArray(raw.targeted_content)
		? raw.targeted_content.filter(
				(value): value is number =>
					typeof value === 'number' && Number.isFinite(value),
			)
		: [];
	clean.targeted_content = targetedContent;

	return clean as unknown as QuestShape;
}

/** Reads the item array and the optional next page of a catalogue response. */
function readPage(payload: unknown): Page {
	if (Array.isArray(payload)) {
		return {
			items: payload,
			nextUrl: null,
			currentPage: null,
			nextPage: null,
			cursor: null,
			hasMore: false,
		};
	}
	if (!isRecord(payload)) {
		return {
			items: [],
			nextUrl: null,
			currentPage: null,
			nextPage: null,
			cursor: null,
			hasMore: false,
		};
	}

	const containers = [payload, payload.data, payload.response];
	let items: unknown[] = [];
	for (const container of containers) {
		if (!isRecord(container)) continue;
		for (const key of ['quests', 'items', 'results', 'data']) {
			if (Array.isArray(container[key])) {
				items = container[key] as unknown[];
				break;
			}
		}
		if (items.length > 0) break;
	}

	const nextUrl = firstString(
		nested(payload, 'next'),
		nested(payload, 'next_url'),
		nested(payload, 'nextUrl'),
		nested(payload, 'links.next'),
		nested(payload, 'pagination.next'),
		nested(payload, 'pagination.next_url'),
		nested(payload, 'meta.next'),
		nested(payload, 'meta.next_url'),
	);

	const currentPage = firstNumber(
		nested(payload, 'page'),
		nested(payload, 'current_page'),
		nested(payload, 'pagination.page'),
		nested(payload, 'meta.page'),
	);
	const totalPages = firstNumber(
		nested(payload, 'total_pages'),
		nested(payload, 'page_count'),
		nested(payload, 'pagination.total_pages'),
		nested(payload, 'meta.total_pages'),
	);
	const explicitNextPage = firstNumber(
		nested(payload, 'next_page'),
		nested(payload, 'pagination.next_page'),
		nested(payload, 'meta.next_page'),
	);
	const cursor = firstString(
		nested(payload, 'cursor'),
		nested(payload, 'pagination.cursor'),
		nested(payload, 'meta.cursor'),
		nested(payload, 'next_cursor'),
	);
	const hasMoreFlag = firstBoolean(
		nested(payload, 'has_more'),
		nested(payload, 'hasMore'),
		nested(payload, 'pagination.has_more'),
		nested(payload, 'pagination.hasMore'),
		nested(payload, 'meta.has_more'),
		nested(payload, 'meta.hasMore'),
	);
	const hasMore =
		Boolean(nextUrl) ||
		explicitNextPage !== null ||
		Boolean(cursor) ||
		hasMoreFlag === true ||
		(totalPages !== null && currentPage !== null && currentPage < totalPages) ||
		(totalPages !== null && items.length > 0 && currentPage === null);

	return {
		items,
		nextUrl,
		currentPage,
		nextPage: explicitNextPage,
		cursor,
		hasMore,
	};
}

function retryAfterMs(value: string | null): number | null {
	if (!value) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) {
		return Math.max(0, Math.min(10_000, Math.floor(seconds * 1000)));
	}
	const date = Date.parse(value);
	return Number.isNaN(date)
		? null
		: Math.max(0, Math.min(10_000, date - Date.now()));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PublicQuestCatalogueProvider implements QuestCatalog {
	public readonly name = PUBLIC_CATALOGUE_SOURCE;
	public readonly live = false;

	private readonly baseUrl: string;
	private readonly origin: string;
	private readonly fetchPage: FetchLike;
	private readonly cacheMs: number;
	private readonly timeoutMs: number;
	private readonly retries: number;
	private readonly maxPages: number;
	private readonly sleep: (ms: number) => Promise<void>;

	private snapshot: Quest[] | null = null;
	private pages = new Map<string, Quest[]>();
	private etags = new Map<string, string>();
	private loading: Promise<void> | null = null;
	private lastPages = 0;
	private lastInvalid = 0;
	private lastDuplicates = 0;
	private fetchedAt: string | null = null;

	constructor(options: PublicQuestCatalogueOptions = {}) {
		const url = new URL(options.url ?? DEFAULT_CATALOGUE_URL);
		if (
			url.protocol !== 'https:' ||
			url.username ||
			url.password ||
			!ALLOWED_HOSTS.has(url.hostname.toLowerCase())
		) {
			throw new IntegrationUnavailableError(
				'Public quest catalogue',
				'the configured URL is not an allowed public HTTPS catalogue',
			);
		}

		this.baseUrl = url.toString();
		this.origin = url.origin;
		this.fetchPage = options.fetch ?? fetch;
		this.cacheMs = Math.max(0, options.cacheMinutes ?? 5) * 60_000;
		this.timeoutMs = options.timeoutMs ?? 15_000;
		this.retries = Math.max(1, options.retries ?? 3);
		this.maxPages = Math.max(1, options.maxPages ?? MAX_PAGES);
		this.sleep = options.sleep ?? sleep;
	}

	stats(): PublicCatalogueStats {
		return {
			source: this.name,
			pages: this.lastPages,
			total: this.snapshot?.length ?? 0,
			invalid: this.lastInvalid,
			duplicates: this.lastDuplicates,
			fetchedAt: this.fetchedAt,
		};
	}

	async reload(): Promise<void> {
		if (this.loading) return this.loading;

		if (
			this.snapshot &&
			this.fetchedAt &&
			Date.now() - Date.parse(this.fetchedAt) < this.cacheMs
		) {
			return;
		}

		this.loading = this.loadPages().finally(() => {
			this.loading = null;
		});
		return this.loading;
	}

	async list(): Promise<QuestView[]> {
		if (!this.snapshot) await this.reload();
		if (!this.snapshot) {
			throw new IntegrationUnavailableError(
				'Public quest catalogue',
				'no validated catalogue snapshot is available',
			);
		}

		return this.snapshot.map((quest) =>
			toQuestView(quest, this.name, false),
		);
	}

	async listFor(): Promise<QuestView[]> {
		return this.list();
	}

	async get(
		questId: string,
		_discordUserId?: string,
	): Promise<QuestDetail | null> {
		if (!this.snapshot) await this.reload();
		const quest = this.snapshot?.find((entry) => entry.id === questId);
		return quest ? toQuestDetail(quest, this.name, false) : null;
	}

	async require(questId: string): Promise<QuestDetail> {
		const detail = await this.get(questId);
		if (!detail) {
			throw new NotFoundError(
				`Quest \`${questId}\` is not in the public catalogue.`,
			);
		}
		return detail;
	}

	private allowedUrl(raw: string | null, current: string): URL | null {
		if (!raw) return null;

		try {
			const url = new URL(raw, current);
			if (
				url.protocol !== 'https:' ||
				url.origin !== this.origin ||
				url.username ||
				url.password
			) {
				return null;
			}
			return url;
		} catch {
			return null;
		}
	}

	private nextUrl(page: Page, currentUrl: string): string | null {
		if (!page.hasMore) return null;

		const current = new URL(currentUrl);
		const absolute = this.allowedUrl(page.nextUrl, currentUrl);
		if (absolute) {
			return absolute.toString() === currentUrl ? null : absolute.toString();
		}

		if (page.cursor) {
			current.searchParams.set('cursor', page.cursor);
			current.searchParams.delete('page');
			return current.toString();
		}

		const nextPage =
			page.nextPage ??
			(page.currentPage !== null ? page.currentPage + 1 : null);
		if (nextPage !== null) {
			current.searchParams.set('page', String(nextPage));
			return current.toString();
		}

		return null;
	}

	private async fetchJson(
		url: string,
		etag: string | null,
	): Promise<FetchedPage> {
		let attempt = 0;

		while (attempt < this.retries) {
			attempt++;
			const headers: Record<string, string> = {
				accept: 'application/json',
				'user-agent': 'Auto-Quest-Discord/2.1.0 public-catalogue',
			};
			if (etag) headers['if-none-match'] = etag;

			let response: Response;
			try {
				response = await this.fetchPage(url, {
					headers,
					redirect: 'error',
					signal: AbortSignal.timeout(this.timeoutMs),
				});
			} catch (error) {
				if (attempt >= this.retries) {
					throw new IntegrationUnavailableError(
						'Public quest catalogue',
						`request failed: ${(error as Error).message}`,
					);
				}
				await this.sleep(500 * 2 ** (attempt - 1));
				continue;
			}

			const retry = retryAfterMs(response.headers.get('retry-after'));
			const temporary =
				response.status === 408 ||
				response.status === 425 ||
				response.status === 429 ||
				response.status >= 500;

			if (response.status === 304) {
				return {
					status: 304,
					etag,
					retryAfterMs: null,
					data: null,
					notModified: true,
				};
			}

			if (!response.ok) {
				if (temporary && attempt < this.retries) {
					await this.sleep(retry ?? 500 * 2 ** (attempt - 1));
					continue;
				}
				throw new IntegrationUnavailableError(
					'Public quest catalogue',
					`HTTP ${response.status}`,
				);
			}

			const declared = Number(response.headers.get('content-length'));
			if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
				throw new IntegrationUnavailableError(
					'Public quest catalogue',
					'the response is too large to validate safely',
				);
			}

			let body: string;
			try {
				body = await response.text();
			} catch (error) {
				if (attempt >= this.retries) {
					throw new IntegrationUnavailableError(
						'Public quest catalogue',
						`response could not be read: ${(error as Error).message}`,
					);
				}
				await this.sleep(500 * 2 ** (attempt - 1));
				continue;
			}
			if (body.length > MAX_RESPONSE_BYTES) {
				throw new IntegrationUnavailableError(
					'Public quest catalogue',
					'the response is too large to validate safely',
				);
			}

			try {
				return {
					status: response.status,
					etag: response.headers.get('etag'),
					retryAfterMs: retry,
					data: JSON.parse(body) as unknown,
					notModified: false,
				};
			} catch {
				throw new IntegrationUnavailableError(
					'Public quest catalogue',
					'the response was not valid JSON',
				);
			}
		}

		throw new IntegrationUnavailableError(
			'Public quest catalogue',
			'all request attempts failed',
		);
	}

	private async loadPages(): Promise<void> {
		let url = this.baseUrl;
		const visited = new Set<string>();
		const collected: Quest[] = [];
		const seenIds = new Set<string>();
		let invalid = 0;
		let duplicates = 0;
		let pages = 0;

		while (url && visited.size < this.maxPages) {
			if (visited.has(url)) break;
			visited.add(url);

			const response = await this.fetchJson(url, this.etags.get(url) ?? null);
			if (response.etag) this.etags.set(url, response.etag);

			let cached = this.pages.get(url);
			if (!response.notModified) {
				const page = readPage(response.data);
				cached = [];
				for (const item of page.items) {
					const payload = publicQuestPayload(item);
					if (!payload) {
						invalid++;
						continue;
					}
					try {
						cached.push(Quest.create(payload));
					} catch {
						invalid++;
					}
				}
				this.pages.set(url, cached);

				const next = this.nextUrl(page, url);
				url = next && !visited.has(next) ? next : '';
			} else {
				if (!cached) {
					throw new IntegrationUnavailableError(
						'Public quest catalogue',
						'the source returned 304 without a cached page',
					);
				}
				// A cached page cannot describe its own successor; stop here.
				url = '';
			}

			pages++;
			for (const quest of cached) {
				if (seenIds.has(quest.id)) {
					duplicates++;
					continue;
				}
				seenIds.add(quest.id);
				collected.push(quest);
			}
		}

		if (collected.length === 0 && invalid > 0) {
			throw new IntegrationUnavailableError(
				'Public quest catalogue',
				'every published entry failed validation',
			);
		}

		this.snapshot = collected;
		this.lastPages = pages;
		this.lastInvalid = invalid;
		this.lastDuplicates = duplicates;
		this.fetchedAt = new Date().toISOString();
	}
}
