import { Quest } from '../../src/quest';
import { QuestDetail, QuestView } from '../models/quest';

/**
 * A source of quest data. Implementations must never invent data - if a
 * source cannot answer, it throws IntegrationUnavailableError.
 */
export interface QuestProvider {
	readonly name: string;
	/** True when the provider can return per-user live state. */
	readonly live: boolean;

	list(): Promise<QuestView[]>;
	listFor(discordUserId: string): Promise<QuestView[]>;
	get(questId: string, discordUserId: string): Promise<QuestDetail | null>;
}

/**
 * A non-live quest catalogue. Both the bundled snapshot and the public HTTP
 * catalogue expose the same small surface to the bot services.
 */
export interface QuestCatalog extends QuestProvider {
	/** Re-reads the catalogue. Implementations may cache validated responses. */
	reload(): void | Promise<void>;
	/** Throws when the quest is not part of the catalogue. */
	require(questId: string): Promise<QuestDetail>;
}
