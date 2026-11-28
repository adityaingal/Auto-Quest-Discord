/**
 * Official Discord Canary quest links. The URL is always derived from the
 * quest id, never copied from third-party catalogue metadata, and is
 * validated before a link button or a clickable embed title is created.
 */

const CANARY_HOST = 'canary.discord.com';
const QUEST_PATH = /^\/quests\/[A-Za-z0-9_-]{1,64}\/?$/;
const QUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The reference quest URL supplied by the operator. */
export const REFERENCE_QUEST_ID = '1564712834909077515';
export const REFERENCE_QUEST_URL =
	`https://${CANARY_HOST}/quests/${REFERENCE_QUEST_ID}`;

/**
 * Validates an official Canary quest URL. Anything else - including an https
 * URL on a third-party host - is rejected so it can never become a button.
 */
export function verifiedOfficialQuestUrl(
	raw: string | null | undefined,
): string | null {
	const value = raw?.trim();
	if (!value) return null;

	try {
		const url = new URL(value);
		if (url.protocol !== 'https:') return null;
		if (url.hostname.toLowerCase() !== CANARY_HOST) return null;
		if (!QUEST_PATH.test(url.pathname)) return null;

		return url.toString();
	} catch {
		return null;
	}
}

/**
 * Builds the direct Canary quest URL for any published quest id. The reference
 * quest uses the exact operator-supplied URL; all others use the same official
 * pattern with their own id, so the test URL is never reused unexpectedly.
 */
export function officialQuestUrl(
	questId: string | null | undefined,
): string | null {
	const id = questId?.trim();
	if (!id || !QUEST_ID.test(id)) return null;

	const raw =
		id === REFERENCE_QUEST_ID
			? REFERENCE_QUEST_URL
			: `https://${CANARY_HOST}/quests/${id}`;

	return verifiedOfficialQuestUrl(raw);
}
