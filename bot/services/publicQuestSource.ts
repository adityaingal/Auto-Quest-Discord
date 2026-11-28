import { QuestCatalog } from '../integrations/questProvider';

/**
 * Normalised view of the source used by the public monitor. It never merges
 * live sessions or account-scoped quests: public announcements are derived
 * only from the public catalogue.
 */
export type PublicQuestSourceStats = {
	source: string;
	pages: number;
	total: number;
	invalid: number;
	duplicates: number;
	fetchedAt: string | null;
};

export type PublicQuestSource = QuestCatalog & {
	stats(): PublicQuestSourceStats;
};

function statsFor(catalog: QuestCatalog): PublicQuestSourceStats {
	const stats = (catalog as { stats?: () => PublicQuestSourceStats }).stats;
	return (
		stats?.call(catalog) ?? {
			source: catalog.name,
			pages: 0,
			total: 0,
			invalid: 0,
			duplicates: 0,
			fetchedAt: null,
		}
	);
}

/** Adapts any non-live catalogue to the monitor's source interface. */
export function publicQuestSource(catalog: QuestCatalog): PublicQuestSource {
	return {
		name: catalog.name,
		live: false,
		reload: () => catalog.reload(),
		list: () => catalog.list(),
		listFor: (discordUserId) => catalog.listFor(discordUserId),
		get: (questId, discordUserId) =>
			catalog.get(questId, discordUserId ?? ''),
		require: (questId) => catalog.require(questId),
		stats: () => statsFor(catalog),
	};
}

/** Backwards-compatible name used by tests and catalogue-only deployments. */
export const catalogueQuestSource = publicQuestSource;
