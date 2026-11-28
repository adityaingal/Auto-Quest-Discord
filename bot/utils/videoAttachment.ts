import { AttachmentBuilder } from 'discord.js';
import { verifiedMediaUrl } from './media';

/**
 * A playable video is attached to the announcement message, not stuffed into
 * the embed: Discord only renders uploaded media as a video player. The embed
 * itself stays a single embed.
 */
export type QuestVideoAttachment = {
	builder: AttachmentBuilder;
	filename: string;
	bytes: number;
};

export type QuestVideoDownloader = (
	rawUrl: string | null | undefined,
) => Promise<QuestVideoAttachment | null>;

const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;

/** Discord can only play these extensions as an uploaded attachment. */
function videoFilename(url: string): string | null {
	try {
		const extension = new URL(url).pathname.match(/\.(mp4|webm)$/i)?.[1];
		return extension ? `quest-promo.${extension.toLowerCase()}` : null;
	} catch {
		return null;
	}
}

/**
 * Downloads an official Discord CDN promo within a conservative size cap.
 * Anything unverified, too large, redirected or unavailable returns null so
 * the caller falls back to the published banner instead of breaking a scan.
 */
export const downloadQuestVideo: QuestVideoDownloader = async (rawUrl) => {
	const url = verifiedMediaUrl(rawUrl, 'video');
	const filename = url ? videoFilename(url) : null;
	if (!url || !filename) return null;

	try {
		const response = await fetch(url, {
			redirect: 'error',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!response.ok || !response.body) return null;

		const declared = Number(response.headers.get('content-length'));
		if (Number.isFinite(declared) && declared > MAX_VIDEO_BYTES) {
			return null;
		}

		const reader = response.body.getReader();
		const chunks: Buffer[] = [];
		let total = 0;

		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;

			total += value.byteLength;
			if (total > MAX_VIDEO_BYTES) {
				await reader.cancel();
				return null;
			}
			chunks.push(Buffer.from(value));
		}

		if (total === 0) return null;

		return {
			builder: new AttachmentBuilder(Buffer.concat(chunks), {
				name: filename,
				description: 'Official quest promo',
			}),
			filename,
			bytes: total,
		};
	} catch {
		return null;
	}
};
