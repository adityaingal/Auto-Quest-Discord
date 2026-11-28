import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadQuestVideo } from '../bot/utils/videoAttachment';

function fakeResponse(chunks: Uint8Array[], contentLength?: string) {
	let index = 0;

	return {
		ok: true,
		headers: {
			get: (name: string) =>
				name.toLowerCase() === 'content-length'
					? (contentLength ?? null)
					: null,
		},
		body: {
			getReader: () => ({
				read: async () =>
					index < chunks.length
						? { done: false, value: chunks[index++] }
						: { done: true, value: undefined },
				cancel: async () => undefined,
			}),
		},
	} as never;
}

test('an official promo is downloaded into a playable attachment', async (t) => {
	const original = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = original;
	});

	globalThis.fetch = (async (input: string | URL | Request) => {
		assert.equal(
			String(input),
			'https://cdn.discordapp.com/quests/x/promo.mp4',
		);
		return fakeResponse([Uint8Array.from([1, 2, 3])], '3');
	}) as never;

	const result = await downloadQuestVideo(
		'https://cdn.discordapp.com/quests/x/promo.mp4',
	);

	assert.equal(result?.filename, 'quest-promo.mp4');
	assert.equal(result?.bytes, 3);
	assert.equal(result?.builder.name, 'quest-promo.mp4');
});

test('an untrusted media host is never fetched', async (t) => {
	const original = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = original;
	});

	let fetched = false;
	globalThis.fetch = (async () => {
		fetched = true;
		throw new Error('must not be called');
	}) as never;

	const result = await downloadQuestVideo(
		'https://example.com/quests/x/promo.mp4',
	);

	assert.equal(result, null);
	assert.equal(fetched, false);
});

test('an oversized promo is skipped before download', async (t) => {
	const original = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = original;
	});

	globalThis.fetch = (async () =>
		fakeResponse([], String(21 * 1024 * 1024))) as never;

	const result = await downloadQuestVideo(
		'https://cdn.discordapp.com/quests/x/promo.mp4',
	);

	assert.equal(result, null);
});
