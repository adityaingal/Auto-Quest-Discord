import { createHash } from 'node:crypto';
import { Repositories, TokenRow } from '../database/repositories';
import { TokenVault } from '../utils/crypto';
import { Logger } from '../utils/logger';
import { NotFoundError, ValidationError } from '../utils/errors';

export type TokenType = 'bot' | 'user';

export type TokenRecord = {
	id: number;
	label: string;
	type: TokenType;
	applicationId: string | null;
	botUserId: string | null;
	botUsername: string | null;
	accountId: string | null;
	accountUsername: string | null;
	status: string;
	createdAt: string;
	lastCheckedAt: string | null;
	/** Persistent auth state: unknown | valid | rejected | failed. */
	authState: string;
	lastAuthAt: string | null;
	lastAuthHttpStatus: number | null;
	lastAuthError: string | null;
	lastAuthFailureAt: string | null;
	/** Masked token - the plain value is never returned or logged. */
	masked: string;
	/** Short fingerprint so two tokens can be told apart. */
	fingerprint: string;
	/** Null for owner/operator tokens added before per-user ownership. */
	ownerUserId: string | null;
};

export type TokenCheck = {
	valid: boolean;
	username: string | null;
	id: string | null;
	message: string;
	/** Discord HTTP status when the check reached Discord, else null. */
	httpStatus?: number | null;
};

/**
 * Live session health as tracked by AutoService in memory (structurally
 * compatible with its SessionHealth snapshot). Contains no credentials.
 */
export type SessionHealthHint = {
	label: string;
	state: string;
	httpStatus: number | null;
	category: string | null;
	lastError: string | null;
	lastFailureAt: string | null;
	lastSuccessAt: string | null;
	disabled: boolean;
	failures: number;
	successes: number;
};

/** Redacted diagnostic view of one stored token (`!token status`). */
export type TokenStatusView = {
	id: number;
	label: string;
	type: TokenType;
	accountUsername: string | null;
	botUsername: string | null;
	/** Stored status column (active / invalid / unreadable / ...). */
	storedStatus: string;
	lastCheckedAt: string | null;
	fingerprint: string;
	health: SessionHealthHint | null;
	disabled: boolean;
	recommendation: string;
	/** Persistent auth state from the database (migration 15). */
	authState: string;
	lastAuthAt: string | null;
	lastAuthHttpStatus: number | null;
	lastAuthError: string | null;
	lastAuthFailureAt: string | null;
	/**
	 * Dashboard indicator. CONNECTED is only shown with a live successful
	 * validation this run - never inferred from stored data alone. EXPIRED
	 * is deliberately not auto-assigned: Discord's 401 does not distinguish
	 * an expired credential from a revoked one.
	 */
	displayStatus:
		| 'CONNECTED'
		| 'DISCONNECTED'
		| 'AUTHENTICATION REJECTED'
		| 'REQUIRES LOGIN'
		| 'NETWORK ERROR';
};

/**
 * Manages bot tokens and (optionally) user tokens.
 *
 * Bot tokens are the official way to authenticate a Discord bot. User tokens
 * are only accepted when the operator explicitly asks for them, they are
 * stored encrypted like every other credential, and they are only used for
 * the quest endpoints that Discord exposes to a signed-in user.
 */
export class TokenService {
	constructor(
		private readonly repositories: Repositories,
		private readonly vault: TokenVault,
	) {}

	static mask(token: string): string {
		if (token.length <= 12) return '***';
		return `${token.slice(0, 6)}...${token.slice(-4)}`;
	}

	static fingerprint(token: string): string {
		return createHash('sha256')
			.update(token)
			.digest('hex')
			.slice(0, 8);
	}

	/**
	 * A bot token encodes the placeholder id 123456789012345678 in its first
	 * segment, a user token encodes the real account id.
	 */
	static looksLikeUserToken(token: string): boolean {
		const first = token.split('.')[0];
		if (!first || first.length < 20) return false;

		try {
			const decoded = Buffer.from(first, 'base64').toString('utf8');
			if (decoded === '123456789012345678') return false;

			return /^\d{15,20}$/.test(decoded);
		} catch {
			return false;
		}
	}

	static normalize(token: string): string {
		let value = token.trim().replace(/^["']|["']$/g, '');

		if (value.toLowerCase().startsWith('bot ')) {
			value = value.slice(4).trim();
		}

		return value;
	}

	/**
	 * Validates a token against Discord.
	 */
	async check(
		rawToken: string,
		expected: TokenType = 'bot',
	): Promise<TokenCheck> {
		const token = TokenService.normalize(rawToken);

		if (!token || token.length < 30) {
			return {
				valid: false,
				username: null,
				id: null,
				message: 'That does not look like a Discord token.',
			};
		}

		const looksLikeUser = TokenService.looksLikeUserToken(token);

		if (expected === 'bot' && looksLikeUser) {
			return {
				valid: false,
				username: null,
				id: null,
				message:
					'That is a **user token** (it starts with an account id). ' +
					'Use `/token add` with type **user** to register it, or `/account link` for the OAuth2 flow.',
			};
		}

		if (expected === 'user' && !looksLikeUser) {
			return {
				valid: false,
				username: null,
				id: null,
				message:
					'That does not look like a user token. A user token starts with the base64 encoded account id.',
			};
		}

		try {
			const response = await fetch(
				'https://discord.com/api/v10/users/@me',
				{
					headers: {
						Authorization: expected === 'bot' ? `Bot ${token}` : token,
						'User-Agent':
							'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9215 Chrome/138.0.7204.251 Electron/37.6.0 Safari/537.36',
					},
				},
			);

			if (!response.ok) {
				return {
					valid: false,
					username: null,
					id: null,
					httpStatus: response.status,
					message:
						response.status === 401
							? 'Discord rejected this token (HTTP 401). It was probably reset or copied incompletely.'
							: `Discord rejected the token (HTTP ${response.status}).`,
				};
			}

			const body = (await response.json()) as {
				id: string;
				username: string;
				bot?: boolean;
			};

			if (expected === 'bot' && !body.bot) {
				return {
					valid: false,
					username: null,
					id: null,
					httpStatus: response.status,
					message:
						'That is a user account token. Use the type **user** to register it.',
				};
			}

			if (expected === 'user' && body.bot) {
				return {
					valid: false,
					username: null,
					id: null,
					httpStatus: response.status,
					message:
						'That is a bot token. Use the type **bot** to register it.',
				};
			}

			return {
				valid: true,
				username: body.username,
				id: body.id,
				httpStatus: response.status,
				message: `Valid ${expected} token for ${body.username} (${body.id}).`,
			};
		} catch (error) {
			return {
				valid: false,
				username: null,
				id: null,
				message: `Could not reach Discord: ${(error as Error).message}`,
			};
		}
	}

	async add(
		label: string,
		rawToken: string,
		type: TokenType = 'bot',
		ownerUserId: string | null = null,
	): Promise<TokenRecord> {
		const cleanLabel = label.trim();
		if (!cleanLabel) {
			throw new ValidationError('Give the token a label.');
		}

		const token = TokenService.normalize(rawToken);
		const check = await this.check(token, type);

		if (!check.valid) {
			throw new ValidationError(check.message);
		}

		const applicationId =
			type === 'bot' ? await this.fetchApplicationId(token) : null;

		this.repositories.addBotToken({
			label: cleanLabel,
			token: this.vault.encrypt(token),
			type,
			application_id: applicationId,
			bot_user_id: type === 'bot' ? check.id : null,
			bot_username: type === 'bot' ? check.username : null,
			account_id: type === 'user' ? check.id : null,
			account_username: type === 'user' ? check.username : null,
			owner_user_id: ownerUserId,
		});

		Logger.info(
			`${type} token "${cleanLabel}" registered for ${check.username}`,
		);

		const record = this.findByLabel(cleanLabel, ownerUserId);
		this.repositories.updateTokenAuthState(record.id, 'valid', {
			httpStatus: check.httpStatus ?? 200,
			success: true,
		});

		return this.findByLabel(cleanLabel, ownerUserId);
	}

	private async fetchApplicationId(
		token: string,
	): Promise<string | null> {
		try {
			const response = await fetch(
				'https://discord.com/api/v10/oauth2/applications/@me',
				{ headers: { Authorization: `Bot ${token}` } },
			);

			if (!response.ok) return null;

			const body = (await response.json()) as { id?: string };
			return body.id ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * Without an owner id every token is returned (the owner view). With an
	 * owner id only that user's tokens are returned; null means legacy
	 * operator-only tokens.
	 */
	list(ownerUserId?: string | null): TokenRecord[] {
		const rows =
			ownerUserId === undefined
				? this.repositories.listBotTokens()
				: this.repositories.listBotTokensByOwner(ownerUserId);

		return rows.map((row) => this.toRecord(row));
	}

	private toRecord(row: TokenRow): TokenRecord {
		let plain = '';
		try {
			plain = this.vault.decrypt(row.token);
		} catch {
			plain = '';
		}

		return {
			id: row.id,
			label: row.label,
			type: row.type,
			applicationId: row.application_id,
			botUserId: row.bot_user_id,
			botUsername: row.bot_username,
			accountId: row.account_id,
			accountUsername: row.account_username,
			status: row.status,
			createdAt: row.created_at,
			lastCheckedAt: row.last_checked_at,
			authState: row.auth_state ?? 'unknown',
			lastAuthAt: row.last_auth_at ?? null,
			lastAuthHttpStatus: row.last_auth_http_status ?? null,
			lastAuthError: row.last_auth_error ?? null,
			lastAuthFailureAt: row.last_auth_failure_at ?? null,
			masked: TokenService.mask(plain),
			fingerprint: TokenService.fingerprint(plain),
			ownerUserId: row.owner_user_id,
		};
	}

	findByLabel(label: string, ownerUserId?: string | null): TokenRecord {
		const rows =
			ownerUserId === undefined
				? this.repositories.listBotTokens()
				: this.repositories.listBotTokensByOwner(ownerUserId);
		const row = rows.find((entry) => entry.label === label);

		if (!row) {
			throw new NotFoundError(`No token with the label "${label}".`);
		}

		return this.toRecord(row);
	}

	remove(id: number, ownerUserId?: string | null): boolean {
		const removed =
			ownerUserId === undefined
				? this.repositories.deleteBotToken(id)
				: this.repositories.deleteBotTokenByOwner(id, ownerUserId);
		if (removed > 0) Logger.info(`Token #${id} removed`);

		return removed > 0;
	}

	getById(
		id: number,
		ownerUserId?: string | null,
	): TokenRecord | undefined {
		const row =
			ownerUserId === undefined
				? this.repositories.getBotToken(id)
				: this.repositories.getBotTokenByOwner(id, ownerUserId);
		return row ? this.toRecord(row) : undefined;
	}

	/**
	 * Diagnostic view for `!token status <id>` / `!dev authcheck`: stored
	 * status plus this run's live session health (when the caller supplies
	 * it) and one recommended administrative action. Never includes the
	 * credential itself - only the masked fingerprint already shown by
	 * `!token list`.
	 */
	statusView(
		id: number,
		health?: SessionHealthHint | null,
		ownerUserId?: string | null,
	): TokenStatusView {
		const record = this.getById(id, ownerUserId);
		if (!record) {
			throw new NotFoundError(`No token with the id ${id}.`);
		}

		const disabled = health?.disabled === true;
		let recommendation: string;

		if (disabled && health?.category === 'unauthorized') {
			recommendation =
				`Discord rejected this session with HTTP ${health.httpStatus ?? 401}. ` +
				`Remove it with !token remove ${id} and do not reuse this copied token. ` +
				'Sign in only through the official Discord client/app (completing any prompts). A copied browser session token added here may be revoked by Discord again, so do not re-add this credential to circumvent the rejection.';
		} else if (disabled && health?.category === 'forbidden') {
			recommendation =
				`Discord answered HTTP ${health.httpStatus ?? 403} Forbidden for this session and it has been disabled. ` +
				`Remove it with !token remove ${id} if it stays rejected; check the account through the supported login flow before using it again.`;
		} else if (record.status === 'invalid') {
			recommendation =
				'Stored as invalid (last !token check failed). Remove it with ' +
				`!token remove ${id}, or revalidate with !token check ${id} after fixing the credential through the supported login flow.`;
		} else if (record.status === 'unreadable') {
			recommendation =
				'The stored token cannot be decrypted (ENCRYPTION_KEY probably changed). Remove it with ' +
				`!token remove ${id} and re-add the credential.`;
		} else if (disabled) {
			recommendation =
				`Session is disabled (${health?.category ?? 'rejected'}). Remove it with !token remove ${id} if this persists.`;
		} else if (health?.category === 'rate_limited') {
			recommendation =
				'Discord rate limited this session. No action needed - the bot backs off and retries within bounds.';
		} else if (!health) {
			recommendation =
				`No live validation this run. Run !token check ${id} to validate now (the result is stored).`;
		} else {
			recommendation = 'No action needed.';
		}

		const displayStatus: TokenStatusView['displayStatus'] =
			disabled || record.authState === 'rejected'
				? 'AUTHENTICATION REJECTED'
				: health?.category === 'network' ||
						health?.category === 'timeout' ||
						health?.category === 'server_error'
					? 'NETWORK ERROR'
					: record.status === 'invalid'
						? 'REQUIRES LOGIN'
						: health?.state === 'active'
							? 'CONNECTED'
							: 'DISCONNECTED';

		return {
			id: record.id,
			label: record.label,
			type: record.type,
			accountUsername: record.accountUsername,
			botUsername: record.botUsername,
			storedStatus: record.status,
			lastCheckedAt: record.lastCheckedAt,
			fingerprint: record.fingerprint,
			health: health ?? null,
			disabled,
			recommendation,
			authState: record.authState,
			lastAuthAt: record.lastAuthAt,
			lastAuthHttpStatus: record.lastAuthHttpStatus,
			lastAuthError: record.lastAuthError,
			lastAuthFailureAt: record.lastAuthFailureAt,
			displayStatus,
		};
	}

	async revalidate(
		id: number,
		ownerUserId?: string | null,
	): Promise<TokenCheck> {
		const row =
			ownerUserId === undefined
				? this.repositories.getBotToken(id)
				: this.repositories.getBotTokenByOwner(id, ownerUserId);
		if (!row) {
			throw new NotFoundError(`No token with the id ${id}.`);
		}

		let plain = '';
		try {
			plain = this.vault.decrypt(row.token);
		} catch {
			this.repositories.touchBotToken(id, 'unreadable');
			return {
				valid: false,
				username: null,
				id: null,
				message:
					'The stored token could not be decrypted - the ENCRYPTION_KEY probably changed.',
			};
		}

		const check = await this.check(plain, row.type);
		this.repositories.touchBotToken(id, check.valid ? 'active' : 'invalid');
		this.repositories.updateTokenAuthState(
			id,
			check.valid
				? 'valid'
				: check.httpStatus === 401 || check.httpStatus === 403
					? 'rejected'
					: 'failed',
			{
				httpStatus: check.httpStatus ?? null,
				error: check.valid ? null : check.message.slice(0, 300),
				success: check.valid,
				failure: !check.valid,
			},
		);

		return check;
	}

	/**
	 * Legacy bot tokens - used to start additional bot instances. User-owned
	 * bot tokens are never started here.
	 */
	resolveUsable(): { label: string; token: string }[] {
		return this.resolveByType('bot', null);
	}

	/**
	 * User tokens for one discord user. Operators can also include the legacy
	 * owner-only tokens.
	 */
	resolveUserSessions(
		ownerUserId: string,
		includeLegacy = false,
	): { label: string; token: string }[] {
		const rows = [...this.repositories.listBotTokensByOwner(ownerUserId)];
		if (includeLegacy) {
			rows.push(...this.repositories.listBotTokensByOwner(null));
		}

		return this.toUsable(rows, 'user');
	}

	private resolveByType(
		type: TokenType,
		ownerUserId: string | null,
	): { label: string; token: string }[] {
		return this.toUsable(
			this.repositories.listBotTokensByOwner(ownerUserId),
			type,
		);
	}

	private toUsable(
		rows: TokenRow[],
		type: TokenType,
	): { label: string; token: string }[] {
		const usable: { label: string; token: string }[] = [];

		for (const row of rows) {
			if (row.type !== type || row.status === 'invalid') continue;

			try {
				usable.push({
					label: row.label,
					token: this.vault.decrypt(row.token),
				});
			} catch {
				this.repositories.touchBotToken(row.id, 'unreadable');
			}
		}

		return usable;
	}
}
