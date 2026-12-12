import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyHttpError } from '../bot/integrations/userSession';

test('401 is an authentication rejection and is never retried', () => {
	const classified = classifyHttpError(401, '401: Unauthorized');
	assert.equal(classified.category, 'unauthorized');
	assert.equal(classified.authRejected, true);
	assert.equal(classified.retryable, false);
	assert.equal(classified.httpStatus, 401);
});

test('403 is a permission rejection and is never retried', () => {
	const classified = classifyHttpError(403, '403: Forbidden');
	assert.equal(classified.category, 'forbidden');
	assert.equal(classified.authRejected, true);
	assert.equal(classified.retryable, false);
});

test('429 is retryable and respects Retry-After', () => {
	const fromParam = classifyHttpError(429, 'rate limited', 2500);
	assert.equal(fromParam.category, 'rate_limited');
	assert.equal(fromParam.retryable, true);
	assert.equal(fromParam.authRejected, false);
	assert.equal(fromParam.retryAfterMs, 2500);

	const fromText = classifyHttpError(
		429,
		'You are being rate limited. Retry after 2s.',
	);
	assert.equal(fromText.retryAfterMs, 2000);

	const fromBody = classifyHttpError(429, '{"retry_after": 1.5}');
	assert.equal(fromBody.retryAfterMs, 1500);
});

test('5xx errors are retryable server errors', () => {
	for (const status of [500, 502, 503]) {
		const classified = classifyHttpError(status, 'Internal Server Error');
		assert.equal(classified.category, 'server_error');
		assert.equal(classified.retryable, true);
		assert.equal(classified.authRejected, false);
	}
});

test('network failures and timeouts (status 0) are retryable', () => {
	const timeout = classifyHttpError(0, 'request timeout');
	assert.equal(timeout.category, 'timeout');
	assert.equal(timeout.retryable, true);

	const network = classifyHttpError(0, 'fetch failed: socket network error');
	assert.equal(network.category, 'network');
	assert.equal(network.retryable, true);
	assert.equal(network.authRejected, false);
});

test('other 4xx errors are not retried and do not disable the session', () => {
	const classified = classifyHttpError(404, 'Unknown Quest');
	assert.equal(classified.category, 'client_error');
	assert.equal(classified.retryable, false);
	assert.equal(classified.authRejected, false);
});
