import { CatalogProvider } from '../integrations/catalogProvider';
import { QuestDetail, QuestView } from '../models/quest';
import { Quest } from '../../src/quest';
import { Logger } from '../utils/logger';
import { AutoService } from './autoService';
import { toQuestDetail } from './questAdapter';
import { AccountScope } from './scope';

/**
 * Public announcements never print an account label, user id or progress.
 * Live quests are therefore relabelled with one neutral source name.
 */
export const LIVE_QUEST_SOURCE = 'live-session';

/**
 * The catalogue plus the live quests of all linked sessions. The catalogue
 * remains the authoritative fallback; a live quest with the same id wins
 * because it is newer.
 */
export type PublicQuestSource = {
	reload(): void;
	list(): Promise<QuestView[]>;
	require(questId: string): Promise<QuestDetail>;
};

/** Used by tests and deployments without linked user sessions. */
export function catalogueQuestSource(
	catalog: CatalogProvider,
): PublicQuestSource {
	return {
		reload: () => catalog.reload(),
		list: () => catalog.list(),
		require: (questId) => catalog.require(questId),
	};
}

export function createPublicQuestSource(options: {
	catalog: CatalogProvider;
	autoService: AutoService;
	scope: AccountScope;
}): PublicQuestSource {
	const { catalog, autoService, scope } = options;
	let live: Map<string, QuestDetail> = new Map();

	return {
		reload(): void {
			catalog.reload();
		},

		async list(): Promise<QuestView[]> {
			live = new Map();

			let lists: Awaited<
				ReturnType<AutoService['listAllLiveQuests']>
			> = [];
			try {
				lists = await autoService.listAllLiveQuests(scope);
			} catch (error) {
				Logger.warn(
					`Live quest source unavailable: ${(error as Error).message}`,
				);
			}

			for (const list of lists) {
				if (list.error || list.quests.length === 0) continue;

				for (const payload of list.quests) {
					const quest = Quest.create(payload as never);
					// The account name is deliberately discarded here.
					live.set(
						quest.id,
						toQuestDetail(quest, LIVE_QUEST_SOURCE, true),
					);
				}
			}

			if (live.size > 0) {
				Logger.info(
					`Public quest source merged ${live.size} live quest(s) with the catalogue.`,
				);
			}

			const catalogue = await catalog.list();
			const merged: QuestView[] = [];
			const seen = new Set<string>();

			for (const detail of live.values()) {
				merged.push(detail);
				seen.add(detail.id);
			}
			for (const quest of catalogue) {
				if (seen.has(quest.id)) continue;
				merged.push(quest);
				seen.add(quest.id);
			}

			return merged;
		},

		async require(questId: string): Promise<QuestDetail> {
			const cached = live.get(questId);
			return cached ?? catalog.require(questId);
		},
	};
}
