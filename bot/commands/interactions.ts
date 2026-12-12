import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	Interaction,
	InteractionType,
	MessageFlags,
	StringSelectMenuBuilder,
} from 'discord.js';
import { Services } from '../services';
import { AutoService } from '../services/autoService';
import { AccountScope } from '../services/scope';
import { Logger } from '../utils/logger';
import { toUserMessage } from '../utils/errors';
import { buildQuestPages, buildQuestSelect, buildPagingRow, buildAnnouncementRow } from '../ui/components';
import { errorEmbed, infoEmbed, questDetailEmbed, questListEmbed, questQueueEmbed, queueCompletedPages, queueEntriesFromResults, questResultsEmbed, progressEmbed, questAnnouncementEmbed, checkProgressEmbed } from '../ui/embeds';
import { isAdmin } from './admin';
import { NotFoundError } from '../utils/errors';
import {
	buildOwnerPanelResult,
	runOwnerPanelCommand,
} from './prefix';
import {
	renderQuestPanel,
	renderPublicQuestPanel,
	buildPublicQuestDetailPanel,
	publicQuestPages,
	decodeSegment,
	decodeFilter,
	filterPayloadQuests,
	buildOwnerProfilePanel,
	fetchOwnerPanelUser,
	ownerProfileModal,
	OWNER_PANEL_IDS,
	buildOwnerPanel,
	ownerCommandModal,
	OWNER_COMMANDS,
	OWNER_COMMAND_IDS,
	queueNavRow,
	type QuestFilter,
} from '../ui/panel';
import type { QueueEntry } from '../ui/embeds';
import type { QueueJob, AutoProgress, AutoRunSummary } from '../services/autoService';
import type { QuestPayload } from '../integrations/userSession';

type Handler = (
	interaction: Interaction,
	services: Services,
) => Promise<void>;

/**
 * Routes the message component interactions (buttons and dropdowns) that the
 * command embeds create.
 */
export class InteractionRouter {
	private readonly handlers = new Map<string, Handler>();
	/**
	 * Live queue panels by message id, for Previous/Next paging while (and
	 * shortly after) a queue runs. In-memory only: after a restart the
	 * buttons answer with an expiry note and View Results (SQLite-backed)
	 * remains available.
	 */
	private readonly queuePanels = new Map<
		string,
		{ entries: QueueEntry[]; accounts: string[]; page: number }
	>();

	constructor(private readonly services: Services) {
		this.register('quest:select', this.handleQuestSelect);
		this.register('quest:page', this.handleQuestPage);
		this.register('quest:info', this.handleQuestInfo);
		this.register('quest:refresh', this.handleQuestRefresh);
		this.register('quest:requirements', this.handleQuestRequirements);
		this.register('quest:start_confirm', this.handleStartConfirm);
		this.register('quest:start_cancel', this.handleStartCancel);
		this.register('quest:panel_select', this.handlePanelSelect);
		this.register('quest:panel_prev', this.handlePanelNav);
		this.register('quest:panel_next', this.handlePanelNav);
		this.register('quest:panel_refresh', this.handlePanelRefresh);
		this.register('quest:panel_details', this.handlePanelDetails);
		this.register('quest:panel_progress', this.handlePanelProgress);
		this.register('quest:panel_help', this.handlePanelHelp);
		this.register('quest:access', this.handleQuestAccess);
		this.register('quest:panel_complete_all', this.handleCompleteAll);
		this.register('quest:panel_retry_failed', this.handleRetryFailed);
		this.register('quest:panel_results', this.handlePanelResults);
		this.register('quest:queue_stop', this.handleQueueStop);
		this.register('quest:queue_prev', (interaction, services) =>
			this.handleQueuePage(interaction, services, 'prev'),
		);
		this.register('quest:queue_next', (interaction, services) =>
			this.handleQueuePage(interaction, services, 'next'),
		);
		this.register('quest:panel_retry', this.handlePanelRetryOne);
		this.register('quest:panel_filter', this.handlePanelFilter);
		this.register('quest:check_all', this.handleCheckAll);
		this.register('quest:pub_prev', this.handlePublicNav);
		this.register('quest:pub_next', this.handlePublicNav);
		this.register('quest:pub_refresh', this.handlePublicRefresh);
		this.register('quest:pub_select', this.handlePublicSelect);
		this.register('quest:pub_details', this.handlePublicDetails);
		this.register('quest:pub_open', this.handlePublicOpen);
		this.register('quest:ann_quests', this.handleAnnouncementQuests);
		this.register('quest:ann_refresh', this.handleAnnouncementRefresh);
		this.register('admin:maintenance_confirm', this.handleMaintenance);
		this.register('admin:maintenance_cancel', this.handleMaintenanceCancel);
		this.register(OWNER_PANEL_IDS.input, this.handleOwnerProfileInput);
		this.register(OWNER_PANEL_IDS.refresh, this.handleOwnerProfileRefresh);
		this.register(OWNER_PANEL_IDS.submit, this.handleOwnerProfileSubmit);
		this.register(OWNER_COMMAND_IDS.home, this.handleOwnerPanelHome);
		this.register(OWNER_COMMAND_IDS.back, this.handleOwnerPanelHome);
		this.register(OWNER_COMMAND_IDS.select, this.handleOwnerPanelSelect);
		this.register(OWNER_COMMAND_IDS.prev, this.handleOwnerPanelNav);
		this.register(OWNER_COMMAND_IDS.next, this.handleOwnerPanelNav);
		this.register(OWNER_COMMAND_IDS.again, this.handleOwnerPanelAgain);
		this.register(OWNER_COMMAND_IDS.modal, this.handleOwnerPanelModal);
	}

	private register(prefix: string, handler: Handler): void {
		this.handlers.set(prefix, handler.bind(this));
	}

	async handle(interaction: Interaction): Promise<void> {
		if (
			interaction.type !== InteractionType.MessageComponent &&
			interaction.type !== InteractionType.ModalSubmit
		) {
			return;
		}

		const customId = interaction.customId;
		const prefix = customId.split(':').slice(0, 2).join(':');

		const handler = this.handlers.get(prefix);
		if (!handler) {
			await this.safeReply(interaction, 'Unknown action.');
			return;
		}

		try {
			await handler(interaction, this.services);
		} catch (error) {
			Logger.error(
				`Component interaction failed: ${(error as Error).message}`,
			);
			await this.safeReply(interaction, toUserMessage(error));
		}
	}

	private async safeReply(
		interaction: Interaction,
		message: string,
	): Promise<void> {
		if (!interaction.isRepliable()) return;

		try {
			// A handler that already deferred, replied or updated cannot be
			// answered with reply() again - use editReply there instead. An
			// expired interaction (10062) is simply dropped.
			if (interaction.deferred || interaction.replied) {
				await interaction.editReply({ content: message });
				return;
			}

			await interaction.reply({
				content: message,
				flags:
					interaction.type === InteractionType.MessageComponent ||
					interaction.type === InteractionType.ModalSubmit
						? MessageFlags.Ephemeral
						: undefined,
			});
		} catch {
			// Interaction already acknowledged elsewhere or expired.
		}
	}

	private userId(interaction: Interaction): string {
		return interaction.user.id;
	}

	/**
	 * The scope of the user that clicked the button. It is derived from the
	 * user id, so a component interaction can never reach more than the
	 * matching command would.
	 */
	private scope(
		interaction: Interaction,
		services: Services,
	): AccountScope {
		return services.scopeFor(interaction.user.id);
	}

	private panelPage(customId: string): { group?: string; page: number } {
		const parts = customId.split(':');
		if (parts.length >= 4) {
			return { group: parts[2], page: Number(parts[3] ?? 0) };
		}

		return { page: Number(parts[2] ?? 0) };
	}

	private panelCommandId(customId: string): { group?: string; id: string } {
		const parts = customId.split(':');
		if (parts.length >= 4) {
			return { group: parts[2], id: parts.slice(3).join(':') };
		}

		return { id: parts.slice(2).join(':') };
	}

	private canManage(interaction: Interaction, services: Services): boolean {
		return isAdmin({
			services,
			userId: interaction.user.id,
			member: interaction.member,
		});
	}

	private async denyManager(interaction: Interaction): Promise<void> {
		if (interaction.isRepliable()) {
			await interaction.reply({
				content: 'This panel is for the bot owner and admins only.',
				flags: MessageFlags.Ephemeral,
			});
		}
	}

	private async handleOwnerProfileInput(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isButton()) return;
		if (!this.canManage(interaction, services)) {
			await this.denyManager(interaction);
			return;
		}

		await interaction.showModal(ownerProfileModal());
	}

	private async handleOwnerProfileRefresh(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isButton()) return;
		if (!this.canManage(interaction, services)) {
			await this.denyManager(interaction);
			return;
		}

		const id = decodeSegment(interaction.customId.split(':')[2]);
		const user = await fetchOwnerPanelUser(services, id ?? undefined);

		await interaction.update({
			...buildOwnerProfilePanel(
				user,
				user ? undefined : 'No Discord user found for that id.',
			),
		});
	}

	private async handleOwnerProfileSubmit(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isModalSubmit()) return;
		if (!this.canManage(interaction, services)) {
			await this.denyManager(interaction);
			return;
		}

		await interaction.deferUpdate();

		const user = await fetchOwnerPanelUser(
			services,
			interaction.fields.getTextInputValue(OWNER_PANEL_IDS.userId),
		);

		await interaction.editReply({
			...buildOwnerProfilePanel(
				user,
				user
					? undefined
					: 'No Discord user found for that id. Press **Enter User ID** to try again.',
			),
		});
	}

	private async handleOwnerPanelHome(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isButton()) return;
		if (!this.canManage(interaction, services)) {
			await this.denyManager(interaction);
			return;
		}

		const group = interaction.customId.split(':')[2];
		await interaction.update({ ...buildOwnerPanel(0, group) });
	}

	private async handleOwnerPanelNav(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isButton()) return;
		if (!this.canManage(interaction, services)) {
			await this.denyManager(interaction);
			return;
		}

		const { group, page: current } = this.panelPage(interaction.customId);
		const next = interaction.customId.startsWith(OWNER_COMMAND_IDS.next);
		await interaction.update({
			...buildOwnerPanel(next ? current + 1 : current - 1, group),
		});
	}

	private async handleOwnerPanelSelect(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isStringSelectMenu()) return;
		if (!this.canManage(interaction, services)) {
			await this.denyManager(interaction);
			return;
		}

		const id = interaction.values[0];
		const { group } = this.panelPage(interaction.customId);
		const modal = ownerCommandModal(id, group);

		if (!modal) {
			await interaction.deferUpdate();
			const result = await runOwnerPanelCommand(
				services,
				interaction.user.id,
				id,
				[],
			);
			await interaction.editReply({
				...buildOwnerPanelResult(id, result, group),
			});
			return;
		}

		await interaction.showModal(modal);
	}

	private async handleOwnerPanelAgain(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isButton()) return;
		if (!this.canManage(interaction, services)) {
			await this.denyManager(interaction);
			return;
		}

		const { group, id } = this.panelCommandId(interaction.customId);
		const modal = ownerCommandModal(id, group);

		if (!modal) {
			await interaction.deferUpdate();
			const result = await runOwnerPanelCommand(
				services,
				interaction.user.id,
				id,
				[],
			);
			await interaction.editReply({
				...buildOwnerPanelResult(id, result, group),
			});
			return;
		}

		await interaction.showModal(modal);
	}

	private async handleOwnerPanelModal(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isModalSubmit()) return;
		if (!this.canManage(interaction, services)) {
			await this.denyManager(interaction);
			return;
		}

		const { group, id } = this.panelCommandId(interaction.customId);
		const command = OWNER_COMMANDS.find((entry) => entry.id === id);
		const args = (command?.fields ?? []).map((_, index) =>
			interaction.fields.getTextInputValue(`field_${index}`).trim(),
		);

		while (args.length > 0 && args[args.length - 1] === '') {
			args.pop();
		}

		await interaction.deferUpdate();
		const result = await runOwnerPanelCommand(
			services,
			interaction.user.id,
			id,
			args,
		);
		await interaction.editReply({
			...buildOwnerPanelResult(id, result, group),
		});
	}

	private async handleQuestSelect(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const value = (
			interaction.message.components as unknown as {
				components?: { options?: { value?: string }[] }[];
			}[]
		)
			.flatMap((row) => row.components ?? [])
			.find((component) => component.options)
			?.options?.[0]?.value;

		if (!value) return;

		const quest = await services.questService.get(
			value,
			this.scope(interaction, services),
		);

		await interaction.update({
			embeds: [questDetailEmbed(quest)],
			components: [
				new ActionRowBuilder<ButtonBuilder>().addComponents(
					new ButtonBuilder()
						.setCustomId(`quest:info:${quest.id}`)
						.setLabel('Quest Information')
						.setStyle(ButtonStyle.Primary),
					new ButtonBuilder()
						.setCustomId(`quest:refresh:${quest.id}`)
						.setLabel('Refresh Progress')
						.setStyle(ButtonStyle.Secondary),
					new ButtonBuilder()
						.setCustomId(`quest:requirements:${quest.id}`)
						.setLabel('View Requirements')
						.setStyle(ButtonStyle.Secondary),
				),
			],
		});
	}

	private async handleQuestPage(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const page = Number(interaction.customId.split(':')[2] ?? 0);
		const { quests, source, live } = await services.questService.list(
			this.scope(interaction, services),
		);
		const pages = buildQuestPages(quests);
		const safePage = Math.min(Math.max(page, 0), pages.length - 1);

		await interaction.update({
			embeds: [questListEmbed(quests, source, live)],
			components: [
				buildQuestSelect(pages[safePage], safePage),
				buildPagingRow(safePage, pages.length),
			],
		});
	}

	private async handleQuestInfo(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const questId = interaction.customId.split(':')[2];
		const quest = await services.questService.get(
			questId,
			this.scope(interaction, services),
		);

		await interaction.update({ embeds: [questDetailEmbed(quest)] });
	}

	private async handleQuestRefresh(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const questId = interaction.customId.split(':')[2];
		const quest = await services.questService.status(
			questId,
			this.scope(interaction, services),
		);

		services.questService.recordProgress(
			this.userId(interaction),
			quest,
		);

		await interaction.update({
			embeds: [questDetailEmbed(quest)],
			components: [],
		});
	}

	private async handleQuestRequirements(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const questId = interaction.customId.split(':')[2];
		const quest = await services.questService.get(
			questId,
			this.scope(interaction, services),
		);

		const lines = quest.tasks.length
			? quest.tasks
					.map(
						(task) =>
							`\`${task.type}\` - ${task.target} seconds required`,
					)
					.join('\n')
			: 'No task configuration was published for this quest.';

		await interaction.update({
			embeds: [
				{
					color: 0x5865f2,
					title: `REQUIREMENTS: ${quest.name}`,
					description: lines,
					footer: { text: `Quest ID ${quest.id}` },
				},
			],
			components: [],
		});
	}

	private async handleStartConfirm(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const questId = interaction.customId.split(':')[2];
		const result = await services.questService.start(
			questId,
			this.scope(interaction, services),
		);

		await interaction.update({
			embeds: [
				{
					color: result.started ? 0x57f287 : 0xfee75c,
					title: `START: ${result.quest.name}`,
					description: result.message,
				},
			],
			components: [],
		});
	}

	private async handleStartCancel(
		interaction: Interaction,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		await interaction.update({
			content: 'Cancelled - nothing was started.',
			components: [],
		});
	}

	private async handleMaintenance(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		if (!isAdmin({
			services,
			userId: interaction.user.id,
			member: interaction.member,
		})) {
			await interaction.reply({
				content: 'Only admins can change the maintenance mode.',
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const enabled = !services.adminService.isMaintenance();
		services.adminService.setMaintenance(enabled);
		services.adminService.audit(
			interaction.user.id,
			'maintenance',
			enabled ? 'on' : 'off',
		);

		await interaction.update({
			content: `Maintenance mode is now **${
				enabled ? 'on' : 'off'
			}**.`,
			components: [],
		});
	}

	private async handleMaintenanceCancel(
		interaction: Interaction,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		await interaction.update({
			content: 'Nothing was changed.',
			components: [],
		});
	}

	private async handlePanelFilter(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const parts = interaction.customId.split(':');
		// quest:panel_filter:<filter>:<account>
		const rawFilter = parts[2];
		const filter =
			rawFilter === 'videos' || rawFilter === 'games' || rawFilter === 'manual'
				? rawFilter
				: 'all';
		const account = decodeSegment(parts[3]);

		const scope = services.scopeFor(interaction.user.id);
		const payload = await renderQuestPanel(
			services,
			scope,
			null,
			account,
			0,
			filter,
		);

		await interaction.update({ ...payload });
	}

	private async handlePanelSelect(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const scope = services.scopeFor(interaction.user.id);
		const account = decodeSegment(interaction.customId.split(':')[3]);
		const filter = decodeFilter(interaction.customId.split(':')[4]);
		const questId = interaction.isStringSelectMenu()
			? interaction.values[0]
			: undefined;

		if (!questId) return;

		const page = Number(interaction.customId.split(':')[2] ?? 0);
		const payload = await renderQuestPanel(
			services,
			scope,
			questId,
			account,
			page,
			filter,
		);

		await interaction.update({ ...payload });
	}

	private async handlePanelNav(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const scope = services.scopeFor(interaction.user.id);
		const parts = interaction.customId.split(':');
		const page = Number(parts[2] ?? 0);
		const account = decodeSegment(parts[3]);
		// quest:panel_prev|next:<page>:<account>:<filter>:<questId>
		// (messages sent before the filter segment existed have
		// the quest id in parts[4] instead)
		const hasFilter =
			parts[4] === 'all' ||
			parts[4] === 'videos' ||
			parts[4] === 'games' ||
			parts[4] === 'manual';
		const filter = hasFilter ? decodeFilter(parts[4]) : 'all';
		const questId = hasFilter ? parts[5] ?? null : parts[4] ?? null;

		const target =
			interaction.customId.startsWith('quest:panel_next:')
				? page + 1
				: Math.max(0, page - 1);

		const payload = await renderQuestPanel(
			services,
			scope,
			questId,
			account,
			target,
			filter,
		);

		await interaction.update({ ...payload });
	}

	private async handlePanelRefresh(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const parts = interaction.customId.split(':');
		const questId = parts[2];
		const account = decodeSegment(parts[3]);
		const filter = decodeFilter(parts[4]);

		const scope = services.scopeFor(interaction.user.id);
		const payload = await renderQuestPanel(
			services,
			scope,
			questId,
			account,
			0,
			filter,
		);

		await interaction.update({ ...payload });
	}

	private async handlePanelDetails(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const parts = interaction.customId.split(':');
		const questId = parts[2];
		const account = decodeSegment(parts[3]);

		const scope = services.scopeFor(interaction.user.id);
		const quest = await services.questService.get(
			questId,
			scope,
			account,
		);

		await interaction.reply({
			embeds: [questDetailEmbed(quest)],
			flags: MessageFlags.Ephemeral,
		});
	}

	private async handlePanelProgress(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const parts = interaction.customId.split(':');
		const questId = parts[2];
		const account = decodeSegment(parts[3]);

		const scope = services.scopeFor(interaction.user.id);
		const quest = await services.questService.status(
			questId,
			scope,
			account,
		);

		const percent = quest.progress?.percent ?? 0;
		const lines = [
			`**${quest.name}**`,
			'',
			`Progress: ${quest.progress ? `${percent}% (${quest.progress.value}s / ${quest.progress.target}s)` : 'not enrolled'}`,
			`Enrolled at: ${quest.progress?.enrolledAt ?? 'not enrolled'}`,
			`Completed at: ${quest.progress?.completedAt ?? 'not completed'}`,
		].join('\n');

		await interaction.reply({
			embeds: [
				progressEmbed(
					[
						{
							questId: quest.id,
							questName: quest.name,
							status: quest.eligibility,
							value: quest.progress?.value ?? 0,
							target: quest.progress?.target ?? 0,
							percent,
							updatedAt: quest.expiresAt ?? new Date().toISOString(),
						},
					],
				),
			],
			flags: MessageFlags.Ephemeral,
		});
	}

	private async handlePanelHelp(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const parts = interaction.customId.split(':');
		const account = decodeSegment(parts[3]);
		const scope = services.scopeFor(interaction.user.id);

		const status = services.accountService.status(scope.userId);

		const embed = infoEmbed('QUEST HELP', 'Why a quest may be unavailable.', [
			{
				name: 'How a quest works',
				value:
					'Quests are sponsored missions. Complete the required task in the Discord client and the reward is granted to the linked account.',
			},
			{
				name: 'Common reasons a quest is unavailable',
				value: [
					'- The quest expired',
					'- The quest is only offered on a platform you do not have',
					'- The quest is only for certain regions',
					'- You already completed it',
				].join('\n'),
			},
			{
				name: 'Account access',
				value: status.linked
					? `Linked as ${status.discordUsername ?? 'unknown'} - quest access is available.`
					: 'No account is linked. Run `/quest access` to link one with the official OAuth2 flow.',
			},
			{
				name: 'Enrollment',
				value:
					'Enrolling happens in the Discord client: open Quest Home, pick the quest and press Start.',
			},
		]);

		await interaction.reply({
			embeds: [embed],
			flags: MessageFlags.Ephemeral,
		});
	}

	private async handleQuestAccess(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		if (interaction.customId === 'quest:access:disconnect') {
			await interaction.update({
				content:
					'Disconnect your account? This deletes the linked account and its stored credentials.',
				components: [
					new ActionRowBuilder<ButtonBuilder>().addComponents(
						new ButtonBuilder()
							.setCustomId('quest:access:confirm')
							.setLabel('Delete the link')
							.setStyle(ButtonStyle.Danger),
						new ButtonBuilder()
							.setCustomId('quest:access:cancel')
							.setLabel('Keep it')
							.setStyle(ButtonStyle.Secondary),
					),
				],
			});
			return;
		}

		if (interaction.customId === 'quest:access:confirm') {
			const removed = services.accountService.unlink(
				interaction.user.id,
			);

			await interaction.update({
				content:
					removed > 0
						? 'The linked account and its stored credentials were deleted.'
						: 'There was no linked account - nothing to remove.',
				components: [],
			});
			return;
		}

		await interaction.update({
			content: 'Nothing was changed.',
			components: [],
		});
	}

	// ------------------------------------------------- public quest browser

	/**
	 * Previous/Next of the public "Available Quests" browser. The page is
	 * carried in the custom id; the data always comes from the authoritative
	 * catalogue and never from a scope.
	 */
	private async handlePublicNav(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const parts = interaction.customId.split(':');
		const page = Number(parts[2] ?? 0);
		const target = interaction.customId.startsWith('quest:pub_next:')
			? page + 1
			: Math.max(0, page - 1);

		const payload = await renderPublicQuestPanel(services, target);
		await interaction.update({ ...payload });
	}

	/** Refresh of the public browser - re-reads the catalogue file. */
	private async handlePublicRefresh(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const page = Number(interaction.customId.split(':')[2] ?? 0);

		try {
			await services.catalog.reload();
		} catch (error) {
			// A broken catalogue must not break the panel - the cached
			// snapshot keeps serving.
			Logger.warn(
				`Catalogue reload failed: ${(error as Error).message}`,
			);
		}

		const payload = await renderPublicQuestPanel(services, page);
		await interaction.update({ ...payload });
	}

	/** Selecting a quest in the public browser opens its detail view. */
	private async handlePublicSelect(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isStringSelectMenu()) return;

		const page = Number(interaction.customId.split(':')[2] ?? 0);
		const questId = interaction.values[0];
		if (!questId) return;

		const detail = await services.catalog.require(questId);
		await interaction.update({
			...buildPublicQuestDetailPanel(detail, page),
		});
	}

	/**
	 * "Quest Details" on the list shows the first quest of the shown page -
	 * the select menu picks any other quest of the page.
	 */
	private async handlePublicDetails(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const page = Number(interaction.customId.split(':')[2] ?? 0);
		const quests = await services.catalog.list();
		const pages = publicQuestPages(quests);
		const safePage = Math.min(Math.max(page, 0), pages.length - 1);
		const first = pages[safePage]?.[0];

		if (!first) {
			await interaction.reply({
				content: 'No quests are available right now.',
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const detail = await services.catalog.get(first.id, '');
		if (!detail) {
			await interaction.reply({
				content: 'That quest is no longer in the catalogue.',
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		await interaction.update({
			...buildPublicQuestDetailPanel(detail, safePage),
		});
	}

	/** Re-opens the detail view of one quest from the public browser. */
	private async handlePublicOpen(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const parts = interaction.customId.split(':');
		const page = Number(parts[2] ?? 0);
		const questId = parts.slice(3).join(':');

		const detail = await services.catalog.require(questId);
		await interaction.update({
			...buildPublicQuestDetailPanel(detail, page),
		});
	}

	/** The "Available Quests" button of an announcement. */
	private async handleAnnouncementQuests(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const payload = await renderPublicQuestPanel(services, 0);
		await interaction.reply({
			...payload,
			flags: MessageFlags.Ephemeral,
		});
	}

	/**
	 * Legacy handler for announcements posted before the "Refresh" button was
	 * removed from new panels. Keeping it means those old messages do not
	 * turn into failed interactions.
	 */
	private async handleAnnouncementRefresh(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const questId = interaction.customId.split(':')[2];

		try {
			const detail = await services.catalog.require(questId);

			const row = buildAnnouncementRow(detail);
			await interaction.update({
				embeds: [questAnnouncementEmbed(detail)],
				components: row ? [row] : [],
			});
		} catch (error) {
			if (!(error instanceof NotFoundError)) throw error;

			await interaction.update({
				content: 'This quest is no longer in the catalogue.',
				embeds: [],
				components: [],
			});
		}
	}

	/**
	 * "Check All Quest Progress": refreshes the progress of the accounts of
	 * the **clicking user** (scope from `interaction.user.id`), recalculates
	 * the percentages from the verified API values and replies with the
	 * summary. It never claims a reward and never touches another scope.
	 */
	private async handleCheckAll(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isButton()) return;

		const scope = services.scopeFor(interaction.user.id);

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		const summary = await services.questService.checkAll(scope);
		await interaction.editReply({
			embeds: [checkProgressEmbed(summary)],
		});
	}

	/** Retry button of the single quest shown in the panel. */
	private async handlePanelRetryOne(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;
		const parts = interaction.customId.split(':');
		const questId = parts[2];
		const account = decodeSegment(parts[3]);
		await this.runQuestQueue(interaction as any, services, { account, filter: 'all', questId, retryOnly: false, title: 'RETRY QUEST' });
	}

	private async handleRetryFailed(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;
		const parts = interaction.customId.split(':');
		const account = decodeSegment(parts[2]);
		const filter = decodeFilter(parts[3]);
		await this.runQuestQueue(interaction as any, services, { account, filter, retryOnly: true, title: 'RETRY FAILED QUESTS' });
	}

	/** View Results: stored attempt outcomes for the caller's own account. */
	private async handlePanelResults(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		const scope = services.scopeFor(interaction.user.id);
		const rows = services.progressService.list(scope.userId);

		const names = new Map<string, string>();
		try {
			const listed = await services.questService.list(scope);
			for (const quest of listed.quests) names.set(quest.id, quest.name);
		} catch {
			// Names are a convenience - ids are shown when the list fails.
		}

		await interaction.editReply({
			embeds: [
				questResultsEmbed(
					rows.map((row) => ({
						questId: row.quest_id,
						questName: names.get(row.quest_id) ?? row.quest_id,
						supportStatus: row.support_status ?? null,
						lastResult: row.last_result ?? null,
						lastError: row.last_error ?? null,
						retryCount: row.retry_count ?? 0,
						lastAttemptAt: row.last_attempt_at ?? row.updated_at ?? null,
					})),
				),
			],
		});
	}

	private async runQuestQueue(
		interaction: any,
		services: Services,
		opts: { account: string | null; filter: QuestFilter; questId?: string; retryOnly?: boolean; title: string },
	): Promise<void> {
		const scope = services.scopeFor(interaction.user.id);
		if (!services.autoService.isAutomationEnabled()) {
			await interaction.reply({ content: 'Quest automation is disabled on this bot (QUEST_AUTOMATION=false) - it is in read-only mode. Quests can be tracked here and completed manually in Discord.', flags: MessageFlags.Ephemeral });
			return;
		}
		if (!services.autoService.enabled(scope)) {
			await interaction.reply({ content: 'No account/session configured. Add a user token with `/token add` (type user).', flags: MessageFlags.Ephemeral });
			return;
		}
		if (services.autoService.isRunning(scope)) {
			await interaction.reply({ content: 'A quest queue is already running. Stop it first with `!quest stop`.', flags: MessageFlags.Ephemeral });
			return;
		}
		let onlyQuestIds = null;
		if (opts.retryOnly) {
			const failed = services.progressService.listFailed(scope.userId);
			onlyQuestIds = new Set(failed.map((r) => r.quest_id));
			if (onlyQuestIds.size === 0) {
				await interaction.reply({ embeds: [infoEmbed('NOTHING TO RETRY', 'No failed automatable quests were found for this account.')], flags: MessageFlags.Ephemeral });
				return;
			}
		}
		const planInfo = await services.autoService.planQueueDetailed(scope, { account: opts.account, quest: opts.questId, onlyQuestIds });
		// The Manual filter is a viewing filter: those quests need genuine
		// client activity, so list them instead of running anything.
		if (opts.filter === 'manual') {
			const manualLines = planInfo.unsupported.length
				? planInfo.unsupported.slice(0, 15).map((item) => '- `' + item.account + '` - ' + item.quest + (item.taskType ? ' (' + item.taskType + ')' : ''))
				: ['No manual-action or unsupported quests are available right now.'];
			await interaction.reply({ embeds: [infoEmbed('MANUAL QUESTS', manualLines.join('\n').slice(0, 3900) + '\n\nComplete these manually in the Discord client, then claim any reward there.')], flags: MessageFlags.Ephemeral });
			return;
		}
		let plan = planInfo.jobs;
		if (opts.filter && opts.filter !== 'all') plan = plan.filter((job) => filterPayloadQuests([job.quest], opts.filter).length > 0);
		const accounts = [...new Set(plan.map((job) => job.account))];
		if (plan.length === 0) {
			const lines = [
				'Accounts checked: **' + planInfo.accounts.length + '**',
				'Quests seen: **' + planInfo.available + '**',
				'Runnable: **' + planInfo.runnable + '**',
			];
			if (planInfo.errors.length > 0) { lines.push('', '**Account/session issues:**'); for (const e of planInfo.errors.slice(0,5)) lines.push('- ' + e); }
			if (planInfo.unsupported.length > 0) { lines.push('', '**Manual action required / unsupported (not auto-completed):**'); for (const item of planInfo.unsupported.slice(0,10)) lines.push('- `' + item.account + '` - ' + item.quest + (item.taskType ? ' (' + item.taskType + ')' : '')); if (planInfo.unsupported.length>10) lines.push('- ...and ' + (planInfo.unsupported.length-10) + ' more'); }
			if (planInfo.runnable > 0 && opts.filter && opts.filter !== 'all') lines.push('', 'No quests in the selected filter (' + opts.filter + ').');
			if (planInfo.runnable===0 && planInfo.errors.length===0 && planInfo.unsupported.length===0) lines.push('', opts.retryOnly ? 'No failed supported quests matched this selection.' : 'No supported quests are available to run right now (or they are already completed/expired).');
			await interaction.reply({ embeds: [infoEmbed('NOTHING TO DO', lines.join('\n').slice(0,3900))], flags: MessageFlags.Ephemeral });
			return;
		}
		const entries: (QueueEntry & { quest: QuestPayload })[] = plan.map((job) => {
			const task = AutoService.taskTypeOf(job.quest);
			const target = AutoService.targetOf(job.quest);
			const progressValue = task ? (job.quest.user_status?.progress?.[task]?.value ?? 0) : 0;
			return {
				name: job.quest.config.messages.quest_name,
				account: job.account,
				taskType: task,
				value: progressValue,
				target,
				state: 'queued' as const,
				quest: job.quest,
				questId: job.quest.id,
				supportStatus: AutoService.classifySupport(task).status,
				startedAt: null,
				completedAt: null,
				attempts: 0,
				errorMessage: null,
			};
		});
		const panelState: { entries: QueueEntry[]; accounts: string[]; page: number } = {
			entries,
			accounts,
			page: 0,
		};
		const publishQueue = () => {
			const doneCount = entries.filter((e) => e.state === 'done').length;
			const pages = queueCompletedPages(entries);
			panelState.page = Math.min(Math.max(0, panelState.page), pages - 1);
			return {
				embeds: [questQueueEmbed(entries, accounts, doneCount, entries.length, panelState.page)],
				components: [queueNavRow(panelState.page, pages)],
			};
		};
		const sent = await interaction.reply({ ...publishQueue(), flags: MessageFlags.Ephemeral });
		let panelMessageId: string | undefined = (sent as { id?: string } | undefined)?.id;
		if (!panelMessageId) {
			try {
				panelMessageId = (await interaction.fetchReply()).id;
			} catch {}
		}
		if (panelMessageId) {
			if (this.queuePanels.size >= 20) {
				const oldest = this.queuePanels.keys().next().value;
				if (oldest) this.queuePanels.delete(oldest);
			}
			this.queuePanels.set(panelMessageId, panelState);
		}
		let summary: AutoRunSummary | null = null;
		let lastEdit = 0;
		try {
			summary = await services.autoService.runAll(scope, async (_quest, progress, index) => {
				const entry = entries[index]; if(!entry) return;
				entry.taskType = progress.taskType; entry.value = progress.value; entry.target = progress.target; entry.state = progress.state as QueueEntry['state'];
				if (progress.state === 'running' && !entry.startedAt) entry.startedAt = new Date().toISOString();
				const now = Date.now(); if(now-lastEdit < 1500) return; lastEdit = now;
				try { await interaction.editReply(publishQueue()); } catch {}
			}, { account: opts.account, plan });
		} catch (error) { Logger.error('Quest queue failed: ' + (((error as any) && (error as any).message) || String(error))); }
		for (const result of ((summary && summary.results) || [])) {
			const entry = entries.find((candidate) => candidate.quest.id === result.questId);
			if (!entry) continue;
			entry.state = result.finished ? 'done' : 'failed';
			entry.value = result.progress ?? entry.value;
			entry.target = result.target ?? entry.target;
			entry.startedAt = entry.startedAt ?? new Date().toISOString();
			entry.completedAt = result.finished ? new Date().toISOString() : entry.completedAt ?? null;
			entry.attempts = result.attempts ?? entry.attempts ?? 1;
			entry.errorMessage = result.finished ? null : (result.error ?? result.message);
			const support = AutoService.classifySupport(result.taskType);
			const before = services.repositories.getProgress(scope.userId, result.questId);
			services.progressService.recordAttempt({
				discordUserId: scope.userId, questId: result.questId,
				status: result.finished ? 'completed' : (support.status === 'supported' ? 'failed' : 'manual_action_required'),
				value: result.progress ?? before?.value ?? 0,
				target: result.target ?? before?.target ?? 0,
				percent: result.target ? Math.min(100, Math.round(((result.progress ?? 0) / result.target) * 100)) : (before?.percent ?? 0),
				enrolledAt: before?.enrolled_at ?? null,
				completedAt: result.finished ? new Date().toISOString() : null,
				claimedAt: before?.claimed_at ?? null,
				taskType: result.taskType,
				supportStatus: support.status,
				manualActionRequired: support.manualAction ?? null,
				lastError: result.finished ? null : (result.error ?? result.message),
				lastResult: result.finished ? 'completed_verified' : (support.status === 'supported' ? 'failed' : support.status),
				accountLabel: result.account,
				incrementRetry: !result.finished,
			});
		}
		try { await interaction.editReply(publishQueue()); } catch {}
		const failedLines = ((summary && summary.results) || []).filter((r)=>!r.finished).slice(0,8).map((r)=>'- ' + r.quest + ': ' + r.message);
		try {
			await interaction.followUp({ content: ['**' + opts.title + '**', 'Completed (verified): ' + ((summary&&summary.completed)||0), 'Failed: ' + ((summary&&summary.failed)||0), 'Skipped: ' + ((summary&&summary.skipped)||0), 'Pending: ' + ((summary&&summary.pending)||0), ...(failedLines.length ? ['', '**Details:**', ...failedLines] : []), '', 'Reward claiming is manual in Discord (captcha/client flow).'].join('\n').slice(0,1900), flags: MessageFlags.Ephemeral });
		} catch {}
	}

	/** Stop Queue button on the live panel: stops after the current quest. */
	private async handleQueueStop(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;
		services.autoService.requestStop(
			services.scopeFor(interaction.user.id),
		);
		await interaction.reply({
			content:
				'Stop requested - the queue will stop after the current quest. Completed quests stay recorded.',
			flags: MessageFlags.Ephemeral,
		});
	}

	/** Previous/Next over the completed-quest pages of a live panel. */
	private async handleQueuePage(
		interaction: Interaction,
		services: Services,
		dir: 'prev' | 'next',
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const messageId = interaction.message?.id;
		let state = messageId ? this.queuePanels.get(messageId) : undefined;

		// Restart recovery: the in-memory panel is gone, but the persisted
		// attempt records in SQLite can rebuild the dashboard. Only the
		// verified stored result becomes a completed quest.
		if (!state) {
			const scope = services.scopeFor(interaction.user.id);
			const rows = services.progressService.list(scope.userId);
			if (rows.length === 0) {
				await interaction.reply({
					content:
						'This live panel is no longer available (the bot may have restarted) and no stored results were found. Use View Results on the quest panel.',
					flags: MessageFlags.Ephemeral,
				});
				return;
			}

			const names = new Map<string, string>();
			try {
				const listed = await services.questService.list(scope);
				for (const quest of listed.quests) names.set(quest.id, quest.name);
			} catch {
				// Ids are shown when the live list is unavailable.
			}

			const entries = queueEntriesFromResults(rows, names);
			state = {
				entries,
				accounts: [
					...new Set(
						entries
							.map((entry) => entry.account)
							.filter((account) => account !== 'account'),
					),
				],
				page: 0,
			};
			if (messageId) this.queuePanels.set(messageId, state);
		}

		const pages = queueCompletedPages(state.entries);
		state.page = Math.min(
			Math.max(0, state.page + (dir === 'next' ? 1 : -1)),
			pages - 1,
		);
		const done = state.entries.filter(
			(entry) => entry.state === 'done',
		).length;

		await interaction.update({
			embeds: [
				questQueueEmbed(
					state.entries,
					state.accounts,
					done,
					state.entries.length,
					state.page,
				),
			],
			components: [queueNavRow(state.page, pages)],
		});
	}

	/**
	 * The Complete All button. It shows which quests are queued for the
	 * user's scope, runs them (with a live, throttled progress embed),
	 * records every attempt and finishes with a summary. The reply is
	 * ephemeral - nobody else sees it.
	 */
	private async handleCompleteAll(
		interaction: Interaction,
		services: Services,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return;

		const account = decodeSegment(interaction.customId.split(':')[2]);
		const filter = decodeFilter(interaction.customId.split(':')[3]);
		await this.runQuestQueue(interaction as any, services, {
			account,
			filter,
			retryOnly: false,
			title: 'COMPLETE ALL QUESTS',
		});
	}
}
