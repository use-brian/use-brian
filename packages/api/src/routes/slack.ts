import { claimChannelEvent } from '../db/channel-event-dedup.js'
import { dispatchIncomingMessageEvent } from '../message-events.js'
import { roomInteractionScope, channelConfirmations, confirmationMessage, type ChannelInteractionScope } from './channel-interactions.js'
import { isWorkspaceAdmin, postPassiveChannelMessage, resolveRoomBinding } from '../channel-room/room.js'
// REBRAND-CUTOVER: this file contains sidan.ai runtime values that must flip to usebrian.ai when DNS + Vercel domains + OAuth consoles + webhooks are cut over. Grep REBRAND-CUTOVER.
/**
 * Slack webhook route — per-channel BYO credentials.
 *
 * See docs/architecture/channels/adapter-pattern.md → "Slack Credential Provisioning".
 * Component tag: [COMP:api/slack-route].
 *
 * The route is mounted at `/webhook/slack/:channelId` — the workspace
 * `channels` id. The *answering* assistant is resolved from the channel:
 * `channel_assistants` routes per Slack conversation, falling back to the
 * channel default (see docs/architecture/channels/adapter-pattern.md). Each request:
 *
 *   1. Fetches the Slack integration from channel_integrations by the URL's
 *      channel id (no RLS — the request has no authenticated user yet).
 *   2. Verifies the HMAC-SHA256 signature against THIS integration's
 *      signing secret (not a global env var). Uses req.rawBody.
 *   3. Responds to Slack's url_verification challenge inline.
 *   4. Builds a per-request SlackAdapter from the decrypted bot token.
 *   5. Resolves the answering assistant via `channels` / `channel_assistants`,
 *      resolves the Slack sender → a platform user, runs the query loop.
 *
 * The raw body is preserved by the global `express.json({ verify })` hook
 * in `packages/api/src/index.ts` — don't mount `express.json()` again here
 * or the rawBody property will be lost.
 */

import { Router } from 'express'
import type { Request } from 'express'
import {
  createSlackAdapter,
  createSlackApi,
  describeSlackError,
  isSlackApiError,
  verifySlackSignature,
} from '@use-brian/channels'
import type {
  IncomingMessage,
  SlackAdapterConfig,
  SlackApi,
  SlackConversationMessage,
} from '@use-brian/channels'
import { findAssistantById, findUserById } from '../db/users.js'
import { query } from '../db/client.js'
import { withChatLock } from '../db/chat-lock.js'
import { resolveChannelUser, fetchSlackProfile, ensureAssistantMember, channelLinkBindsHere, type ChannelUserStore } from '../db/channel-user-store.js'
import type { LinkCodeStore } from '../db/link-codes.js'
import type { LinkedAccountStore } from '../db/linked-accounts.js'
import { completeLinkClaim } from './link-claim.js'
import { resolveAssistantForSurface, resolveRoutingForSurface, getChannelForWebhook } from '../db/channels-store.js'
import { sanitize as sanitizeAnalytics } from '@use-brian/core/analytics/logger.js'
import { parseFileContent } from '@use-brian/core/files/parsers.js'
import { resolveRealtimeThreadAddressing } from '@use-brian/core/ingest/realtime-thread-targets.js'
import { buildTool } from '@use-brian/agent-runtime/tools/types.js'
import { z } from 'zod'
import type { ContentBlock } from '@use-brian/agent-runtime/providers/types.js'
import type { AnalyticsLogger } from '@use-brian/core/analytics/logger.js'
import type { MemoryStore } from '@use-brian/core/memory/types.js'
import type { WorkflowEventDispatcher } from '@use-brian/core/workflow/event-trigger.js'
import type { UsageStore } from '@use-brian/agent-runtime/billing/cost-tracker.js'
import type { McpSettingsStore } from '@use-brian/agent-runtime/mcp/types.js'
import type { LLMProvider } from '@use-brian/agent-runtime/providers/types.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import type { ChannelIntegrationStore } from '../db/channel-integrations.js'
import type { ConnectorStore } from '../db/connector-store.js'
import { humanizeToolName, describeToolInput } from '@use-brian/shared'
import { processChannelMessage } from './channel-pipeline.js'
import { channelUserErrorText } from './_channel-error-text.js'
import { billingPartyForAssistant } from '../billing-party.js'
import type { DeferredConfirmationStore } from '../db/deferred-confirmation-store.js'
import { ensureSlackConnectorInstance } from '../ingest/slack-connector-instance.js'
import { cacheInboundImageTag } from './channel-file-cache.js'
import { classifyMedia, buildDocumentFiledReply, buildOversizeDocReply } from '../ingest/channel-media-intake.js'
import { dispatchReactionFeedback } from '../feedback/reaction-dispatch.js'
import {
  buildSlackSessionChannelId,
  findSessionByChannel,
  findSlackVisibleMessageByChannelId,
  getSessionMessages,
} from '../db/sessions.js'

/**
 * Pipeline-C ingest port. The Slack webhook stays in the open core; the
 * rules-engine ingestor that turns channel traffic into brain Episodes is a
 * closed (hosted) implementation injected via `buildChannelHosts`. Absent
 * (OSS) → chat still works, channel traffic just isn't distilled into the
 * brain. The closed `ingest/slack-webhook-ingest.ts` implements this type.
 */
export type SlackWebhookIngestInput = {
  /** Workspace the resulting Episode belongs to. */
  workspaceId: string
  /** Owning user/assistant — billing party + extraction attribution. */
  userId: string
  assistantId: string | null
  /** Paired `connector_instance.id` keying the rule + batch lookup. */
  connectorInstanceId: string
  /** Slack team / workspace id (T*). */
  teamId: string
  /** Slack channel id (C* / D* / G*). */
  channelId: string
  /** Slack ts — used as the synthetic thread root for single-message events. */
  ts: string
  /** Parent thread ts; falls back to `ts` for a standalone message. */
  threadTs: string | null
  /** Author Slack user id. Absent for bot-only messages. */
  userSlackId: string | null
  /** Message text. */
  text: string
  /** True when the message author is a bot — bot traffic is skipped. */
  isBot: boolean
  /**
   * Slack bot token for this integration — used to resolve `<@U…>` mention
   * ids to names via `users.info` before extraction. When absent, mentions
   * are left unresolved (names fall back to any embedded `|label`).
   */
  botToken?: string
}

export type SlackWebhookIngestor = {
  /**
   * Route one inbound Slack message through the connector instance's
   * DB-backed rules and, depending on the routing decision, either
   * materialize an Episode inline (`realtime`) or append to a scheduled
   * batch (`scheduled`). Resolves to:
   *   - `{ episodeId }` when realtime extraction ran,
   *   - `null` for `drop` matches, scheduled enqueues, bot traffic,
   *     empty text, an unprovisioned CI, or a no-match outcome.
   */
  ingest: (input: SlackWebhookIngestInput) => Promise<{ episodeId: string } | null>
}

type SlackRouteOptions = {
  /** Servable background-lane model, resolved at boot; forwarded to the
   * channel pipeline so its background calls work without a Google key. */
  backgroundModel?: string
  decisionRuntime?: import('@use-brian/core/decisions/hydra.js').DecisionExecutionPort
  provider: LLMProvider
  configuredProviders?: import('@use-brian/shared/model-registry').ProviderAvailability
  resolveWorkspaceCustomLlm?: import('../custom-llm-runtime.js').WorkspaceCustomLlmResolver
  createTurnConnectorAudit?: import('../connector-action-port.js').CreateTurnConnectorAudit
  /** Live watch feed (live-work.md §5.2) — threaded by hand at every mount; see ChannelPipelineParams. */
  publishSessionEvent?: import('../session-event-port.js').PublishSessionEvent
  systemPrompt: string
  tools: Map<string, Tool>
  memoryStore: MemoryStore
  usageStore?: UsageStore
  checkCreditBudget?: import('./route-helpers.js').CreditBudgetGate
  integrationStore: ChannelIntegrationStore
  channelUserStore?: ChannelUserStore
  /** Link-code claim (identity healing). When both set, a 6-char code in DM merges the Slack user into the code owner. See docs/architecture/platform/identity-healing.md. */
  linkedAccountStore?: LinkedAccountStore
  linkCodeStore?: LinkCodeStore
  workerManager?: import('@use-brian/core/workers/worker.js').WorkerManager
  connectorStore?: ConnectorStore
  mcpSettingsStore?: McpSettingsStore
  assistantConnectorStore?: import('../db/assistant-connector-store.js').AssistantConnectorStore
  /** Stage 4 of the team-connector promotion: enables team-exposure grant consumption. */
  connectorGrantStore?: import('../db/connector-grant-store.js').ConnectorGrantStore
  /** Stage 5: enables team-native connector_instance consumption. */
  connectorInstanceStore?: import('../db/connector-instance-store.js').ConnectorInstanceStore
  workspaceToolPolicyStore?: import('../db/workspace-tool-policy-store.js').WorkspaceToolPolicyStore
  knowledgeStore?: import('@use-brian/core/knowledge/types.js').KnowledgeStoreInterface
  /** Temporary, channel-neutral thread authority store. */
  realtimeThreadTargetStore?: import('@use-brian/core/ingest/realtime-thread-targets.js').RealtimeThreadTargetStore
  knowledgeCaptureRuleStore?: import('../knowledge/capture-rules.js').KnowledgeCaptureRuleStore
  gdriveFilesStore?: import('@use-brian/core/tools/base/gdrive-files.js').GDriveFilesStore
  /** Workspace files store (Q3 §10). Optional. */
  workspaceFilesStore?: import('@use-brian/core/workspace-files/types.js').WorkspaceFilesStore
  /** Files orchestration API. Enables outbound documents (`sendFile`). */
  filesApi?: import('@use-brian/core/workspace-files/api.js').FilesApi
  /** Promotes an over-threshold text paste to a durable artifact
   *  (large-content-artifacts §Phase 3.2). Absent ⇒ pastes pass through. */
  artifactPromoter?: import('../files/artifact-promote.js').ArtifactPromoter | null
  /** Transient upload cache (`file_cache`). When present, inbound images are
   *  cached so the turn carries a promotable `<attached_file id="…">` tag
   *  (save-on-request — see routes/channel-file-cache.ts). Absent ⇒ images
   *  ride content blocks with no reference, as before. */
  fileStore?: import('@use-brian/core/files/types.js').FileStore
  /**
   * Route a pulled media reference (a download URL) through the channel-media
   * intake (audio/video → recording → brain). Boot wires this over
   * `acquireAndIngest`; absent → media stays LLM-content-blocks only. See
   * docs/plans/channel-media-ingest.md §Phase 5.
   */
  ingestChannelMediaRef?: (input: {
    source: { url: string; headers?: Record<string, string> }
    mime: string
    fileName: string | null
    sizeBytes: number | null
    sender: { id: string; name: string | null }
    /** Conversation/chat id — correlates the pre-flight-confirm reply turn. */
    conversationId: string
    workspaceId: string
    assistantId: string
    actingUserId: string
  }) => Promise<import('../ingest/channel-media-intake.js').ChannelMediaIntakeResult>
  analytics?: AnalyticsLogger
  skillStore?: import('../db/skill-store.js').SkillStore
  workflowStore?: import('@use-brian/core/workflow/types.js').WorkflowStore
  workspaceSkillStore?: import('../db/skill-store.js').WorkspaceSkillStore
  workspaceSkillEnablementStore?: import('../db/workspace-skill-enablement-store.js').WorkspaceSkillEnablementStore
  workspaceSkillFilesStore?: import('../db/workspace-skill-files-store.js').WorkspaceSkillFilesStore
  deferredConfirmationStore?: DeferredConfirmationStore
  episodicStore?: import('@use-brian/core/memory/episodic-types.js').EpisodicStore
  sessionStateStore?: import('@use-brian/core/memory/session-state-types.js').SessionStateStore
  crmEmailDraftStore?: import('@use-brian/core/crm/email-drafts.js').CrmEmailDraftStore
  capabilityStore: import('@use-brian/core/authorization/types.js').CapabilityStore
  /**
   * Connector-action audit deps. When both are set + the answering
   * assistant is workspace-scoped, every outbound Slack `chat.postMessage`
   * / `chat.update` emits a `connector_action` Episode + audit row.
   *
   * TODO: migrate Slack to the unified `connector_instance` substrate
   * (see `docs/architecture/integrations/connector-actions.md`
   * → "Slack write actions (temp path)"). Until then the audit is
   * emitted at the bot-socket boundary rather than the tool boundary.
   */
  connectorActionStore?: import('../db/connector-actions-store.js').ConnectorActionStore
  episodesStore?: import('../db/episodes-store.js').DbEpisodesStore
  /**
   * Closed-seam audit factory (`connector-action-port.ts`). Binds the hosted
   * payload-classifier emission; absent (OSS) → outbound sends un-audited.
   */
  buildConnectorActionAudit?: import('../connector-action-port.js').BuildConnectorActionAudit
  /**
   * Shared workflow event-trigger dispatcher. When set, every inbound Slack
   * webhook is also fed to it — a `trigger.kind='event'` workflow whose
   * `event.sources[]` names this Slack channel integration fires. Best-effort
   * and independent of chat handling. See workflow-builder.md §Event trigger.
   */
  workflowEventDispatcher?: WorkflowEventDispatcher
  /**
   * Pipeline B ingestor for Slack channel messages. When set + the channel
   * has the `'ingest'` capability enabled, every inbound message is also
   * routed through the in-memory rule list and — on a realtime match —
   * materialized as a `slack_thread` Episode + extracted. Best-effort,
   * runs after the workflow-event dispatch and never blocks chat.
   * See docs/architecture/brain/ingest-pipeline.md → "Source adapters".
   */
  slackWebhookIngestor?: SlackWebhookIngestor
}

/** The in-flight query loop for one Slack channel: its abort handle and the
 *  `ts` of the inbound message it is answering. */
export type ActiveSlackTurn = { controller: AbortController; messageId?: string }

/**
 * Resolve the Slack reply target and Brian conversation id together so they
 * cannot drift. Thread delivery uses Slack's separate `thread_ts`; session
 * storage encodes that same root under the base channel id.
 */
export function resolveSlackThreadScope(
  incoming: Pick<IncomingMessage, 'channelId' | 'messageId' | 'replyToMessageId'>,
  replyInThread: boolean,
): { threadTs: string | undefined; sessionChannelId: string } {
  const threadTs = replyInThread
    ? (incoming.replyToMessageId ?? incoming.messageId)
    : undefined
  return {
    threadTs,
    sessionChannelId: buildSlackSessionChannelId(incoming.channelId, threadTs),
  }
}

export async function resolveSlackAddressing(input: {
  incoming: Pick<IncomingMessage, 'channelId' | 'replyToMessageId' | 'isGroupChat' | 'isMentioned'>
  requireMention: boolean
  workspaceId: string | null
  assistantId: string
  targetStore?: import('@use-brian/core/ingest/realtime-thread-targets.js').RealtimeThreadTargetStore
}): Promise<{
  accepted: boolean
  target: import('@use-brian/core/ingest/realtime-thread-targets.js').RealtimeThreadTarget | null
}> {
  const explicitlyAddressed =
    !input.incoming.isGroupChat ||
    !input.requireMention ||
    input.incoming.isMentioned === true
  return resolveRealtimeThreadAddressing({
    explicitlyAddressed,
    workspaceId: input.workspaceId,
    assistantId: input.assistantId,
    channelType: 'slack',
    conversationRef: input.incoming.channelId,
    threadRef: input.incoming.replyToMessageId,
    targetStore: input.targetStore,
  })
}

/**
 * Edit-to-retry only cancels the running loop when the edited message IS
 * the one that loop is answering. Both ids must be known for that claim
 * to hold - an unknown id on either side is "some other message", never
 * "probably the same one", because the cost of a wrong abort is a dead
 * turn for an unrelated request.
 */
export function shouldAbortForEdit(
  active: ActiveSlackTurn,
  editedMessageId: string | undefined,
): boolean {
  return !!active.messageId && !!editedMessageId && active.messageId === editedMessageId
}

export type SlackSenderResolution = {
  userId: string
  isIdentified: boolean
  /** true when a link-code binding decided the identity (email path skipped). */
  viaLink: boolean
}

/**
 * Resolve the Slack sender to a platform user — LINK FIRST, then email.
 *
 * `linked_identities (provider='slack')` is written when a user pastes a
 * link code (step 5a-link below) — an OAuth-authenticated web session
 * asserting "this Slack `U…` is me", the strongest proof on the healing
 * ladder. Until 2026-08-19 the inbound path never read it: it went straight
 * to `resolveChannelUser`, which matches the Slack PROFILE email. That is
 * wrong whenever the profile email is not the email of the account the
 * person actually uses (a company Slack address vs a Gmail sign-in): the
 * sender is routed as a different real user who is not a member of the
 * workspace, every workspace-scoped read comes back empty under RLS, and
 * the assistant reports "no workflows / not found" as fact. Ken's Slack
 * on 2026-08-18 ran that way for weeks. Telegram BYO consulted the link
 * first all along (`telegram-byo.ts` Step 1); this mirrors it through the
 * shared `channelLinkBindsHere` rule — the link is honoured only when it routes
 * to this assistant, or the linked user is the billing-party owner, or the
 * linked user is a member of this assistant's workspace. Membership is the
 * same gate RLS applies downstream, so honouring the link cannot widen
 * what the sender can read.
 *
 * An unresolved sender has no execution identity. Billing ownership cannot
 * substitute for the sender, including passive attribution and room approvals.
 * See docs/architecture/channels/channel-user-identity.md → "Slack".
 */
export async function resolveSlackSender(params: {
  slackUserId: string
  assistantId: string
  ownerId: string
  workspaceId: string | null
  linkedAccountStore?: Pick<LinkedAccountStore, 'findByProvider'>
  channelUserStore?: ChannelUserStore
  fetchProfile: () => Promise<{ email: string | null; displayName: string | null }>
  /** Test seams — default to the real lookups. */
  deps?: {
    linkBindsHere?: typeof channelLinkBindsHere
    findUser?: (id: string) => Promise<{ id: string } | null>
    ensureMember?: (assistantId: string, userId: string) => Promise<void>
    resolveByEmail?: typeof resolveChannelUser
  }
}): Promise<SlackSenderResolution | null> {
  const { slackUserId, assistantId, ownerId, workspaceId } = params
  const linkBindsHere = params.deps?.linkBindsHere ?? channelLinkBindsHere
  const findUser = params.deps?.findUser ?? findUserById
  const ensureMember = params.deps?.ensureMember ?? ensureAssistantMember
  const resolveByEmail = params.deps?.resolveByEmail ?? resolveChannelUser

  // Step 1: an explicit link wins over the provider-revealed email.
  if (params.linkedAccountStore) {
    try {
      const linked = await params.linkedAccountStore.findByProvider('slack', slackUserId)
      if (linked?.userId && await linkBindsHere(linked, assistantId, ownerId, workspaceId)) {
        const found = await findUser(linked.userId)
        if (found) {
          await ensureMember(assistantId, found.id)
          return { userId: found.id, isIdentified: true, viaLink: true }
        }
      }
    } catch (err) {
      console.error('[slack] linked-identity lookup failed, falling back to email resolution:', err)
    }
  }

  // Step 2: provider email → existing user, else shadow (unchanged path).
  if (params.channelUserStore) {
    try {
      const resolved = await resolveByEmail(
        params.channelUserStore,
        'slack',
        slackUserId,
        assistantId,
        params.fetchProfile,
      )
      return { userId: resolved.user.id, isIdentified: resolved.isIdentified, viaLink: false }
    } catch (err) {
      console.error('[slack] channel user resolution failed:', err)
    }
  }

  return null
}

export function slackRoutes(options: SlackRouteOptions): Router {
  const router = Router()

  router.post<{ channelId: string }>('/:channelId', async (req, res) => {
    const { channelId } = req.params

    // ── URL verification (must be BEFORE integration lookup) ────
    // Slack sends this challenge when the user creates their app
    // from the manifest. At that point no integration row exists
    // yet — the user hasn't pasted credentials into Use Brian. The
    // challenge contains no sensitive data, so responding without
    // auth is safe and required for the "Create from manifest" flow.
    const body = req.body as { type?: string; challenge?: string }
    if (body.type === 'url_verification' && body.challenge) {
      res.json({ challenge: body.challenge })
      return
    }

    // Setup manifests can still point at the temporary verification URL.
    // It has no integration; reject it before PostgreSQL casts channel_id to UUID.
    if (!z.string().uuid().safeParse(channelId).success) {
      res.status(404).end()
      return
    }

    const rawBody = (req as Request & { rawBody?: string }).rawBody ?? JSON.stringify(req.body)

    // 1. Fetch integration (skips RLS — webhooks arrive pre-auth)
    const integration = await options.integrationStore.getByChannelForWebhook(
      channelId,
      'slack',
    )
    if (!integration) {
      res.status(404).end()
      return
    }

    // 2. Verify the Slack signature with the integration's signing secret
    const slackCreds = integration.credentials as import('../db/channel-integrations.js').SlackCredentials
    if (
      !verifySlackSignature({
        signingSecret: slackCreds.signing_secret,
        signature: req.header('x-slack-signature') ?? undefined,
        timestamp: req.header('x-slack-request-timestamp') ?? undefined,
        body: rawBody,
      })
    ) {
      res.status(401).end()
      return
    }

    // Acknowledge the webhook immediately — Slack retries if we don't ACK
    // within 3 seconds, and the queryLoop can take much longer.
    res.status(200).end()

    // Fire-and-forget: touch last_event_at so the UI can show freshness.
    options.integrationStore.touchLastEventAt(integration.id).catch((err) => {
      console.error('[slack] touchLastEventAt failed:', err)
    })

    // ── Deferred best-effort producers (workflow-event + ingest) ──
    // Both are best-effort and must run for EVERY inbound event — including
    // non-mention messages and ingest-only channels where `chat` is disabled —
    // so they fire from the `finally` below, on every exit path. They are
    // DEFERRED (not fired here) so they do NOT compete with the user-facing
    // chat turn for the small connection pool during a burst: each inbound
    // message otherwise fans out a chat turn PLUS these producers concurrently,
    // and on a `PG_POOL_MAX=2` pool that races the reply into a
    // `timeout exceeded when trying to connect` (the 2026-06-29 Slack
    // pool-exhaustion incident — see docs/architecture/platform/deployment.md
    // → "fleet-wide connection budget"). Running them after the turn settles
    // keeps interactive latency on the user's connection budget, not the
    // brain-extraction one.
    //   - workflow event-trigger producer: an `event`-trigger workflow can
    //     fire on any Slack message (bot-authored or not, @mention or not), so
    //     it sees the raw event.
    //   - Pipeline B ingest producer (the fifth ingest producer; the four
    //     polled ones — github / gmail / calendar / fathom — handle
    //     webhook-less sources): routes the message through `slackDefaultRules`
    //     first-match-wins; a realtime match materializes a `slack_thread`
    //     Episode and runs Pipeline B. Gated on the channel's `'ingest'`
    //     capability. See `ingest/slack-webhook-ingest.ts`.
    let backgroundProducersDrained = false
    const drainBackgroundProducers = (): void => {
      if (backgroundProducersDrained) return
      backgroundProducersDrained = true
      void dispatchSlackWorkflowEvent(
        options.workflowEventDispatcher,
        req.body,
        integration.id,
        channelId,
        integration.botUserId ?? undefined,
        (integration.config ?? {}) as SlackAdapterConfig,
      ).catch((err) =>
        console.error('[slack] workflow event dispatch failed:', err),
      )
      if (options.slackWebhookIngestor) {
        void dispatchSlackIngest(
          options.slackWebhookIngestor,
          req.body,
          channelId,
          integration.id,
          integration.connectorInstanceId,
          slackCreds.bot_token,
          integration.identityGeneration,
        ).catch((err) =>
          console.error('[slack] ingest dispatch failed:', err),
        )
      }
    }

    // ── Reaction feedback producer ────────────────────────────────
    // `reaction_added` events on an assistant message become brain
    // feedback signal (👍 / 👎 → `recordFeedback` → analytics_events
    // for the reflection consolidation to read). Ambiguous emoji,
    // reactions on user messages, and reactions on messages
    // predating the channel-id plumbing are silently ignored.
    // Best-effort, never blocks chat. See docs/architecture/brain/corrections.md.
    if (options.channelUserStore) {
      void dispatchSlackReactionFeedback({
        body: req.body,
        botToken: slackCreds.bot_token,
        channelsRowId: channelId,
        channelUserStore: options.channelUserStore,
        linkedAccountStore: options.linkedAccountStore,
      }).catch((err) =>
        console.error('[slack] reaction feedback dispatch failed:', err),
      )
    }

    // Parse → resolve → chat turn run inside this try so the deferred
    // background producers above drain in `finally` on EVERY exit path
    // (early return, chat-turn success/failure, or unexpected error),
    // preserving "they always run". The body indentation is kept flat
    // intentionally — this is an additive try/finally wrap, not a ~280-line
    // re-indent.
    try {
    // 4. Build a per-request adapter with this integration's bot token + config.
    //
    // The outbound audit hook is deferred — at construction time we don't
    // know which assistant will answer (that's resolved AFTER parsing).
    // The mutable holder is set once the assistant is resolved (below),
    // and `safeAudit` consults it at send-time. If the assistant
    // resolution fails (404), `outboundAuditHolder.fn` stays null and
    // sends through `chat.postMessage` are not audited — same posture as
    // the pre-audit codepath.
    const slackConfig = (integration.config ?? {}) as SlackAdapterConfig
    let extractedMessage: IncomingMessage | null = null
    const outboundAuditHolder: {
      fn:
        | null
        | ((event: import('@use-brian/channels').SlackOutboundAudit) => Promise<void>)
    } = { fn: null }
    const adapter = createSlackAdapter({
      botToken: slackCreds.bot_token,
      botUserId: integration.botUserId ?? undefined,
      config: slackConfig,
      // The route applies the normal mention gate after assistant resolution,
      // where it can also consult an active realtime thread target.
      deferMentionGate: true,
      onMessage: (msg) => { extractedMessage = msg },
      onOutboundAudit: async (event) => {
        if (outboundAuditHolder.fn) await outboundAuditHolder.fn(event)
      },
    })

    // Drive the adapter's event handler — it parses the Slack payload,
    // filters bot messages, checks @mentions for group chats, and invokes
    // onMessage for the single normalized IncomingMessage.
    adapter.handleEvent(req.body)
    if (!extractedMessage) return

    const incoming: IncomingMessage = extractedMessage

    // 5. Resolve the answering assistant via the workspace channel.
    //    `channel_assistants` routes per external surface — the Slack
    //    conversation id picks a surface-specific assistant, else the channel
    //    default. Capability gate: a revoked channel, or one with `chat`
    //    disabled, rejects inbound. See docs/architecture/channels/adapter-pattern.md.
    const channel = await getChannelForWebhook(channelId)
    if (!channel || channel.status !== 'active' || !channel.enabledCapabilities.includes('chat')) {
      console.warn(`[slack] channel ${channelId} not accepting chat — ignoring inbound`)
      return
    }
    const resolvedRouting = await resolveRoutingForSurface(channelId, incoming.channelId)
    if (!resolvedRouting) {
      console.error(`[slack] channel ${channelId} has no assistant routing — ignoring inbound`)
      return
    }
    const resolvedAssistantId = resolvedRouting.assistantId

    const assistant = await findAssistantById(resolvedAssistantId)
    if (!assistant) {
      console.error(`[slack] assistant ${resolvedAssistantId} not found (integration orphaned?)`)
      return
    }
    // Override the assistant's default tier with the routing row's modelAlias.
    // Migration 197 made the routing row the source of truth; the Settings
    // tab value stays as the seed for fresh attachments only.
    assistant.defaultModelAlias = resolvedRouting.modelAlias
    // Post-089 ownership XOR: team assistants have NULL owner_user_id and
    // team access flows through teams.owner_user_id. `billingPartyForAssistant`
    // is the single source of truth for "the authoritative user behind
    // this assistant" and handles both XOR branches. Used downstream for
    // session ownership, memory attribution, and budget gating.
    // See docs/architecture/integrations/mcp.md.
    const ownerId = await billingPartyForAssistant({
      id: assistant.id,
      ownerUserId: assistant.ownerUserId ?? null,
      workspaceId: assistant.workspaceId ?? null,
    })

    // ── Connector-action audit wiring (Slack temp path) ──────────
    //
    // With the assistant resolved, set the deferred audit hook so every
    // outbound `chat.postMessage` / `chat.update` writes a
    // `connector_action` Episode + audit row. Workspace-scoped chats
    // only — personal assistants don't have a workspace partition.
    // `audience_clearance` is derived from the Slack channel id prefix:
    //   - 'D' (DM) → internal
    //   - 'G' (private group) → internal
    //   - 'C' (public channel) → public
    //   - default → public (safer ceiling)
    if (
      assistant.workspaceId &&
      options.connectorActionStore &&
      options.episodesStore &&
      options.buildConnectorActionAudit
    ) {
      const workspaceId = assistant.workspaceId
      const assistantId = assistant.id
      const assistantClearance = assistant.clearance
      const userId = ownerId
      const connectorActionStore = options.connectorActionStore
      const episodesStore = options.episodesStore
      const buildAudit = options.buildConnectorActionAudit

      function audienceFromSlackChannelId(channel: string): 'public' | 'internal' {
        const ch = channel.charAt(0).toUpperCase()
        if (ch === 'D' || ch === 'G') return 'internal'
        return 'public'
      }

      outboundAuditHolder.fn = async (event) => {
        const audienceClearance = audienceFromSlackChannelId(event.channel)
        // Truncate text for audit payload — Slack messages can be up
        // to 4000 chars and the body is the largest field on the row.
        const text = event.text.length > 4096 ? event.text.slice(0, 4096) + '…(truncated)' : event.text
        const auditPayload: Record<string, unknown> = {
          channel: event.channel,
          thread_ts: event.ts ?? null,
          text,
          length: event.text.length,
        }
        if (event.status === 'failed' && event.error) {
          auditPayload.error = event.error
        }
        try {
          // Audit emission goes through the open connector-action PORT — the
          // closed emission primitive (payload classifier + env) is bound by
          // the composition root's `buildConnectorActionAudit`. Open build
          // leaves the factory unset and outbound sends run un-audited.
          const audit = buildAudit({
            workspaceId,
            assistantClearance,
            sensitivityAccumulator: undefined,
            connectorActionStore,
            episodesStore,
          })
          await audit.emit(
            { userId, assistantId },
            {
              connectorId: 'slack',
              actionKind: event.kind,
              audienceClearance,
              status: event.status,
              externalId: event.externalTs
                ? `${event.channel}:${event.externalTs}`
                : null,
              payload: auditPayload,
            },
          )
        } catch (auditErr) {
          console.warn(
            '[slack] connector_action audit emit failed (best-effort, suppressed):',
            auditErr instanceof Error ? auditErr.message : String(auditErr),
          )
        }
      }
    }

    // Access control — silently ignore messages from unauthorized users
    if (!slackUserAllowed(slackConfig, incoming.userId)) return

    // Addressing gate. An exact, unexpired realtime thread target may admit an
    // otherwise unmentioned channel reply. This is deliberately after access
    // control and assistant/workspace resolution; a target never grants user
    // identity or workspace access.
    const addressing = await resolveSlackAddressing({
      incoming,
      requireMention: slackConfig.requireMention ?? true,
      workspaceId: assistant.workspaceId,
      assistantId: assistant.id,
      targetStore: options.realtimeThreadTargetStore,
    })
    // A channel bound to this workspace is one room (unified-sessions §4.4).
    const roomBinding = await resolveRoomBinding({
      assistant, channelType: 'slack', channelIntegrationId: integration.id, isGroupChat: incoming.isGroupChat,
    })
    const resolveSender = async () => incoming.userId
      ? resolveSlackSender({
          slackUserId: incoming.userId,
          assistantId: resolvedAssistantId,
          ownerId,
          workspaceId: assistant.workspaceId ?? null,
          linkedAccountStore: options.linkedAccountStore,
          channelUserStore: options.channelUserStore,
          fetchProfile: () => fetchSlackProfile(incoming.userId, slackCreds.bot_token),
        })
      : null
    if (!addressing.accepted) {
      // D4: an un-mentioned message in a room is a post that runs no turn. A
      // top-level message in a reply-in-thread channel belongs to no room yet.
      const passiveScope = incoming.replyToMessageId
        ? buildSlackSessionChannelId(incoming.channelId, incoming.replyToMessageId)
        : slackConfig.replyInThread === true ? null : incoming.channelId
      if (roomBinding && passiveScope && incoming.text) {
        const sender = await resolveSender()
        if (!sender) return
        await postPassiveChannelMessage({
          assistant: { id: assistant.id, name: assistant.name, workspaceId: assistant.workspaceId },
          channelType: 'slack',
          channelIntegrationId: integration.id,
          isGroupChat: true,
          sessionChannelId: passiveScope,
          senderUserId: sender.userId,
          senderName: incoming.senderDisplay ?? null,
          text: incoming.text,
          channelMessageId: incoming.messageId ?? null,
        })
      }
      return
    }
    const realtimeThreadTarget = addressing.target

    // Ack reaction — instant visual feedback before processing starts
    if (slackConfig.ackReaction && incoming.messageId) {
      adapter.reactToMessage?.(incoming.channelId, incoming.messageId, slackConfig.ackReaction)
        .catch(() => {}) // non-critical
    }

    // Compute thread target: if replyInThread is enabled, reply in the
    // existing thread (thread_ts) or start a new thread on the user's message (ts).
    const { threadTs, sessionChannelId } = resolveSlackThreadScope(
      incoming,
      slackConfig.replyInThread === true || realtimeThreadTarget !== null,
    )
    // Slack delivery still needs the bare channel id + thread_ts, but Brian's
    // session identity must include the thread root. Until this split, every
    // native Slack thread in one DM/channel appended to the same transcript.

    const senderScope: ChannelInteractionScope = {
      channelType: 'slack', integrationId: channelId,
      conversationId: incoming.channelId, senderId: incoming.userId, sessionId: sessionChannelId,
    }
    // A room's turn belongs to the room: any reader stops it, the addresser
    // or an admin answers its confirmations.
    const interactionScope = roomBinding ? roomInteractionScope(senderScope) : senderScope
    if (incoming.isEdit) channelConfirmations.abortForEdit(interactionScope, incoming.messageId)
    if (channelConfirmations.handleStop(interactionScope, incoming.text)) return

    // 5a-link. Link-code claim — a 6-char alphanumeric code in a Slack
    //          message binds this Slack user to the sidan web user that
    //          generated the code. Merges sessions/memories. See
    //          docs/architecture/platform/identity-healing.md.
    if (
      options.linkCodeStore &&
      options.linkedAccountStore &&
      incoming.userId &&
      incoming.text
    ) {
      const trimmed = incoming.text.trim().toUpperCase()
      if (/^[A-Z0-9]{6}$/.test(trimmed)) {
        const candidate = await options.linkCodeStore.findValidCode(trimmed)
        if (candidate) {
          try {
            const code = await options.linkCodeStore.claim(trimmed, incoming.userId)
            if (!code) return
            await options.linkedAccountStore.upsert({
              userId: code.userId,
              assistantId: code.assistantId,
              provider: 'slack',
              providerId: incoming.userId,
              providerMetadata: { channelId: incoming.channelId },
            })
            const claim = await completeLinkClaim({
              provider: 'slack',
              realUserId: code.userId,
              providerId: incoming.userId,
              evidence: { codeId: code.id, channelId: incoming.channelId },
              receivingAssistant: { id: assistant.id, name: assistant.name ?? null },
              analytics: options.analytics,
            })
            await adapter.sendMessage(incoming.channelId, {
              text: claim.text,
            }, threadTs ? { threadTs } : undefined).catch((err) => {
              console.error('[slack] link confirmation send failed:', err)
            })
            return
          } catch (err) {
            console.error('[slack] link-code claim failed:', err)
            // Fall through to normal processing — the user can retry.
          }
        }
      }
    }

    // 5b. Resolve channel user identity — maps Slack user → platform user.
    //     Link first (a claimed link code binds this Slack id to the account
    //     the person actually uses), then the profile-email path.
    //     See docs/architecture/channels/channel-user-identity.md → "Slack".
    const sender = await resolveSender()
    if (!sender) {
      await adapter.sendMessage(incoming.channelId, { text: 'Your identity could not be verified. Please try again shortly.' },
        threadTs ? { threadTs } : undefined).catch(() => {})
      return
    }
    const { userId: channelUserId, isIdentified } = sender

    const interaction = roomBinding
      ? await channelConfirmations.handleRoom(interactionScope, { kind: 'text', text: incoming.text }, {
          senderId: incoming.userId,
          isAdmin: async () => isWorkspaceAdmin(channelUserId, roomBinding.workspaceId),
        })
      : channelConfirmations.handle(interactionScope, { kind: 'text', text: incoming.text })
    if (interaction.handled) return

    // 6. Sequentialize per Slack channel via Postgres advisory lock.
    //    Awaited (not fire-and-forget) so the deferred background producers
    //    drain AFTER the user-facing reply, never concurrently with it.
    try {
      await withChatLock(`slack:${sessionChannelId}`, () =>
        processMessage({
          backgroundModel: options.backgroundModel,
          decisionRuntime: options.decisionRuntime,
          adapter,
          incoming,
          assistant,
          channelUserId,
          ownerId,
          isIdentified,
          integrationId: integration.id,
          archiveConnectorInstanceId: integration.connectorInstanceId,
          threadTs,
          sessionChannelId,
          realtimeThreadTarget,
          room: roomBinding !== null,
          botToken: slackCreds.bot_token,
          ...options,
          interactionScope,
          questionIntegrationId: integration.id,
        }),
      )
    } catch (err) {
      console.error(`[slack] error processing message for chat ${incoming.channelId}:`, err)
      // Surface the terminal failure as an analytics row. Without this, a
      // dropped reply (e.g. a pool-exhaustion "timeout exceeded when trying
      // to connect" when a burst makes pool checkouts wait past
      // connectionTimeoutMillis — see docs/architecture/platform/deployment.md
      // → "fleet-wide connection budget") is invisible: no retry, no user
      // signal, only this console line. Reuses the `chat_route_error`
      // taxonomy so sessions can self-diagnose via analytics_events. The
      // channel-pipeline's own try/catch covers query-loop failures; this
      // catches everything earlier in the turn that bubbles up to the route.
      options.analytics?.logEvent({
        userId: ownerId,
        assistantId: assistant.id,
        eventName: 'chat_route_error',
        channelType: 'slack',
        metadata: {
          error_type: sanitizeAnalytics((err as Error)?.name ?? 'unknown'),
          error_message: sanitizeAnalytics(((err as Error)?.message ?? '').slice(0, 200)),
          stage: sanitizeAnalytics('slack_route_catch'),
        },
      })
    }
    } catch (err) {
      // Safety net: anything earlier in parse/resolve that throws after the
      // 200 ACK used to surface as an unhandled rejection. Log and continue so
      // the `finally` still drains the background producers.
      console.error('[slack] inbound processing error:', err)
    } finally {
      drainBackgroundProducers()
    }
  })

  return router
}

// ── Workflow event-trigger producer ─────────────────────────────
//
// The channel half of the workflow `event` trigger. The mention-gating
// SlackAdapter drops bot + non-mention messages — but an `event`-trigger
// workflow may want exactly those (a monitoring bot's alert in #incidents).
// So this parses the raw Slack Events API payload itself and feeds the
// shared `WorkflowEventDispatcher`, which connectors share via the ingest
// `onEvent` seam. See docs/plans/company-brain/workflow-builder.md §Event
// trigger.

type ParsedSlackEvent = {
  /** The Slack event type — `message` (any post) or `app_mention` (the `<@bot>` twin). */
  eventType: 'message' | 'app_mention'
  text: string | null
  actorId: string | null
  channelId: string | null
  mentions: string[]
  files: IncomingMessage['files']
  isBot: boolean
  payload: Record<string, unknown>
}

/** Keep chat and deferred workflow producers on the same sender policy. */
function slackUserAllowed(config: SlackAdapterConfig, userId: string): boolean {
  if (config.userAccessMode === 'allowlist') {
    const allowed = config.allowedUserIds ?? []
    return allowed.length === 0 || allowed.includes(userId)
  }
  if (config.userAccessMode === 'blocklist') return !(config.blockedUserIds ?? []).includes(userId)
  return true
}

/** `<@U123>` mention ids in Slack message text. */
function parseSlackMentions(text: string | null): string[] {
  if (!text) return []
  return [...text.matchAll(/<@([A-Z0-9]+)>/g)].map((m) => m[1])
}

/**
 * Parse a raw Slack Events API payload into the matchable fields the
 * workflow dispatcher needs. Returns null for anything that is not a fresh
 * channel post — URL verification, message edits / deletes, channel joins.
 * A bot post carries `subtype='bot_message'` (legacy) or a `bot_id` with no
 * subtype (modern); both are kept so a workflow can opt into bot traffic.
 */
function parseSlackEventForDispatch(body: unknown): ParsedSlackEvent | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  if (b.type !== 'event_callback') return null
  const ev = b.event
  if (!ev || typeof ev !== 'object') return null
  const e = ev as Record<string, unknown>
  if (e.type !== 'message' && e.type !== 'app_mention') return null
  // file_share is a new user message, even when it has no text. Other
  // subtypes describe lifecycle changes, edits/deletes, or system notices.
  if (typeof e.subtype === 'string' && e.subtype !== 'bot_message' && e.subtype !== 'file_share') return null

  const text = typeof e.text === 'string' ? e.text : null
  const isBot = typeof e.bot_id === 'string' || e.subtype === 'bot_message'
  const actorId =
    typeof e.user === 'string'
      ? e.user
      : typeof e.bot_id === 'string'
        ? e.bot_id
        : null
  const channelId = typeof e.channel === 'string' ? e.channel : null
  const eventType: 'message' | 'app_mention' =
    e.type === 'app_mention' ? 'app_mention' : 'message'

  return {
    eventType,
    text,
    actorId,
    channelId,
    mentions: parseSlackMentions(text),
    files: Array.isArray(e.files) ? e.files.flatMap(file => {
      if (!file || typeof file !== 'object') return []
      const f = file as Record<string, unknown>
      return [{
        url: '', // Workflows need metadata, not Slack's private download URLs.
        name: typeof f.name === 'string' ? f.name : 'attachment',
        mimeType: typeof f.mimetype === 'string' ? f.mimetype : 'application/octet-stream',
        ...(typeof f.size === 'number' ? { sizeBytes: f.size } : {}),
      }]
    }) : [],
    isBot,
    payload: {
      text: text ?? '',
      channel_id: channelId,
      thread_ts: typeof e.thread_ts === 'string' ? e.thread_ts : null,
      ts: typeof e.ts === 'string' ? e.ts : null,
      user: actorId,
      is_bot: isBot,
    },
  }
}

/**
 * Feed one raw Slack webhook payload to the workflow event dispatcher.
 * `channelsRowId` is the `channels` row (the webhook URL param) — used to
 * resolve the workspace; `channelIntegrationId` is the `channel_integrations`
 * row id a workflow's `event` source names.
 */
async function dispatchSlackWorkflowEvent(
  dispatcher: WorkflowEventDispatcher | undefined,
  body: unknown,
  channelIntegrationId: string,
  channelsRowId: string,
  botUserId?: string,
  config: SlackAdapterConfig = {},
): Promise<void> {
  const parsed = parseSlackEventForDispatch(body)
  if (!parsed) return
  const channel = await getChannelForWebhook(channelsRowId)
  if (!channel || channel.status !== 'active') return
  if (!parsed.actorId || !parsed.channelId || !slackUserAllowed(config, parsed.actorId)) return
  if (botUserId && parsed.actorId === botUserId) return
  // Slack sends message + app_mention for the same post (with different event_id).
  // Claim only the workflow producer: chat and ingest have independent gates.
  // A mention-only subscription still claims and dispatches normally.
  const ts = parsed.payload.ts
  if (typeof ts === 'string' && parsed.channelId && !await claimChannelEvent(
    channelsRowId, `workflow:slack:${parsed.channelId}:${ts}`,
  )) return
  await dispatchIncomingMessageEvent({
    workspaceId: channel.workspaceId,
    integrationId: channelIntegrationId,
    incoming: {
      channelType: 'slack',
      userId: parsed.actorId ?? '',
      channelId: parsed.channelId ?? '',
      messageId: typeof parsed.payload.ts === 'string' ? parsed.payload.ts : undefined,
      threadId: typeof parsed.payload.thread_ts === 'string' ? parsed.payload.thread_ts : undefined,
      replyToMessageId: typeof parsed.payload.thread_ts === 'string' ? parsed.payload.thread_ts : undefined,
      text: parsed.text ?? '',
      mentions: parsed.mentions,
      files: parsed.files,
      isGroupChat: !parsed.channelId?.startsWith('D'),
      timestamp: Number(parsed.payload.ts ?? NaN),
      raw: body,
    },
    isBot: parsed.isBot,
    payload: parsed.payload,
  }, dispatcher)
}

/**
 * Feed one raw Slack webhook payload to the Pipeline B ingestor.
 *
 * Resolves the workspace via the `channels` row, gates on the `'ingest'`
 * capability (operators opt the channel out of brain ingest by removing
 * `ingest` from `channels.enabled_capabilities`), resolves the answering
 * assistant + owner so the Episode is attributed correctly, then hands
 * the parsed event off. Bot traffic, empty-text events, and filter-misses
 * resolve to `null` inside the ingestor.
 *
 * `channelsRowId` is the `channels` row (the webhook URL param).
 */
async function dispatchSlackIngest(
  ingestor: SlackWebhookIngestor,
  body: unknown,
  channelsRowId: string,
  channelIntegrationId: string,
  connectorInstanceId: string | null,
  botToken: string,
  expectedIdentityGeneration?: number,
): Promise<void> {
  const parsed = parseSlackEventForDispatch(body)
  if (!parsed) return
  // Bot traffic — skip before any DB work.
  if (parsed.isBot) return
  // De-dupe Slack's double delivery of bot-mention messages. A message that
  // @mentions the bot is delivered as BOTH a `message.*` event AND a separate
  // `app_mention` event (the manifest subscribes to both — app_mention is
  // needed for the chat path's reliable mention detection). The `message.*`
  // event already covers every post — mention or not — so ingesting the
  // `app_mention` twin would double-materialize the same `ts`: a redundant
  // extraction pass plus duplicate person/entity writes. Key ingest on the
  // `message` event and drop the app_mention twin. (Confirmed in prod
  // 2026-06-30: every `<@bot>` message appeared 2× in one scheduled batch
  // with an identical ts.) The workflow-event producer above is unaffected —
  // it intentionally still sees both. See ingest-pipeline.md → "Webhook
  // producer (Slack)".
  if (parsed.eventType === 'app_mention') return
  // Need channel + actor + text — without these there is nothing to ingest.
  if (!parsed.channelId || !parsed.text) return

  const channel = await getChannelForWebhook(channelsRowId)
  if (!channel) return
  if (!channel.enabledCapabilities.includes('ingest')) return

  // Resolve the answering assistant via the channel's routing rows — the
  // Episode is attributed to whichever assistant would have answered the
  // message had it been chat. Workspace channels always have a default
  // routing row, but a channel mid-setup may not; skip in that case.
  const assistantId = await resolveAssistantForSurface(channelsRowId, parsed.channelId)
  if (!assistantId) return
  const assistant = await findAssistantById(assistantId)
  if (!assistant) return
  const ownerId = await billingPartyForAssistant({
    id: assistant.id,
    ownerUserId: assistant.ownerUserId ?? null,
    workspaceId: assistant.workspaceId ?? null,
  })

  // Lazy-provision a paired connector_instance if the integration was
  // installed before migration 182 landed (or in the gap between the
  // install upsert and the install-time hook). Idempotent + self-healing.
  let ciId = connectorInstanceId
  if (!ciId) {
    try {
      ciId = await ensureSlackConnectorInstance({
        channelIntegrationId,
        actingUserId: ownerId,
        expectedIdentityGeneration,
      })
    } catch (err) {
      console.error('[slack] CI lazy-provision failed:', err)
      return
    }
  }

  const payload = parsed.payload as Record<string, unknown>
  const teamId = readPayloadString(body, 'team_id')
  const ts = typeof payload.ts === 'string' ? payload.ts : null
  if (!teamId || !ts) return

  await ingestor.ingest({
    workspaceId: channel.workspaceId,
    userId: ownerId,
    assistantId: assistant.id,
    connectorInstanceId: ciId,
    teamId,
    channelId: parsed.channelId,
    ts,
    threadTs: typeof payload.thread_ts === 'string' ? payload.thread_ts : null,
    userSlackId: parsed.actorId,
    text: parsed.text,
    isBot: parsed.isBot,
    botToken,
  })
}

/** Read a top-level string field off a raw Slack `event_callback` body. */
function readPayloadString(body: unknown, key: string): string | null {
  if (!body || typeof body !== 'object') return null
  const v = (body as Record<string, unknown>)[key]
  return typeof v === 'string' && v.length > 0 ? v : null
}

// ── Reaction feedback producer ─────────────────────────────────

/**
 * Parse one Slack `event_callback` body for a `reaction_added` event
 * on a bot message and route it to `dispatchReactionFeedback`.
 *
 * Non-reaction events, reactions on non-message items, and reactions
 * on user messages (item_user != our bot) are silently dropped. The
 * reaction is classified by the shared emoji map; ambiguous emoji
 * yield no feedback signal.
 *
 * `reaction_removed` events are deliberately ignored in v1 — the
 * analytics row stays in place even if the user removes their
 * reaction. Adding retraction is a follow-up (corrections.md
 * §"Emoji reaction retraction").
 *
 * Spec: docs/architecture/brain/corrections.md → "Emoji reactions
 * as feedback signal".
 */
async function dispatchSlackReactionFeedback(params: {
  body: unknown
  botToken: string
  channelsRowId: string
  channelUserStore: ChannelUserStore
  linkedAccountStore?: LinkedAccountStore
}): Promise<void> {
  const { body, botToken, channelsRowId, channelUserStore, linkedAccountStore } = params
  if (!body || typeof body !== 'object') return
  const b = body as Record<string, unknown>
  if (b.type !== 'event_callback') return
  const ev = b.event
  if (!ev || typeof ev !== 'object') return
  const e = ev as Record<string, unknown>
  if (e.type !== 'reaction_added') return

  const item = e.item
  if (!item || typeof item !== 'object') return
  const it = item as Record<string, unknown>
  if (it.type !== 'message') return

  const reactingSlackUserId = typeof e.user === 'string' ? e.user : null
  const itemUserSlackId = typeof e.item_user === 'string' ? e.item_user : null
  const channelId = typeof it.channel === 'string' ? it.channel : null
  const messageTs = typeof it.ts === 'string' ? it.ts : null
  const rawEmoji = typeof e.reaction === 'string' ? e.reaction : null
  if (!reactingSlackUserId || !channelId || !messageTs || !rawEmoji) return

  // Channel gate — skip reactions on revoked / chat-disabled channels.
  const channel = await getChannelForWebhook(channelsRowId)
  if (!channel || channel.status !== 'active' || !channel.enabledCapabilities.includes('chat')) return

  // The lookup inside `dispatchReactionFeedback` filters by
  // `role='assistant'` so reactions on user messages are naturally
  // dropped. `item_user` is referenced here only for clarity.
  void itemUserSlackId

  await dispatchReactionFeedback({
    source: 'slack',
    channelId,
    channelMessageId: messageTs,
    rawEmoji,
    resolveUserId: async (assistantId) => {
      const assistant = await findAssistantById(assistantId)
      if (!assistant) return null
      // Reaction feedback belongs to the actual sender. An unavailable
      // identity skips attribution instead of borrowing the billing owner.
      const ownerId = await billingPartyForAssistant({
        id: assistant.id,
        ownerUserId: assistant.ownerUserId ?? null,
        workspaceId: assistant.workspaceId ?? null,
      })
      // Same link-first resolver as the message path, so a reaction from a
      // linked sender is attributed to the account they actually use.
      const sender = await resolveSlackSender({
        slackUserId: reactingSlackUserId,
        assistantId,
        ownerId,
        workspaceId: assistant.workspaceId ?? null,
        linkedAccountStore,
        channelUserStore,
        fetchProfile: () => fetchSlackProfile(reactingSlackUserId, botToken),
      })
      return sender?.userId ?? null
    },
  })
}

// ── Per-message handler (mirrors the Telegram route) ──────────

type ProcessMessageParams = {
  /** Servable background-lane model, threaded from the route options. */
  backgroundModel?: string
  decisionRuntime?: import('@use-brian/core/decisions/hydra.js').DecisionExecutionPort
  adapter: ReturnType<typeof createSlackAdapter>
  incoming: IncomingMessage
  assistant: { id: string; name: string; ownerUserId: string; defaultModelAlias: string; workspaceId: string | null; systemPrompt: string | null; clearance: 'public' | 'internal' | 'confidential'; kind: 'primary' | 'standard' | 'app' }
  channelUserId: string
  ownerId: string
  isIdentified: boolean
  integrationId: string
  archiveConnectorInstanceId?: string | null
  threadTs?: string
  /** Thread-qualified Brian conversation id; never sent to the Slack API. */
  sessionChannelId: string
  realtimeThreadTarget?: import('@use-brian/core/ingest/realtime-thread-targets.js').RealtimeThreadTarget | null
  /** The conversation is a converged workspace room (unified-sessions §4.4). */
  room?: boolean
  botToken: string
  ingestChannelMediaRef?: SlackRouteOptions['ingestChannelMediaRef']
  provider: LLMProvider
  configuredProviders?: import('@use-brian/shared/model-registry').ProviderAvailability
  resolveWorkspaceCustomLlm?: import('../custom-llm-runtime.js').WorkspaceCustomLlmResolver
  createTurnConnectorAudit?: import('../connector-action-port.js').CreateTurnConnectorAudit
  /** Live watch feed (live-work.md §5.2) — threaded by hand at every mount; see ChannelPipelineParams. */
  publishSessionEvent?: import('../session-event-port.js').PublishSessionEvent
  systemPrompt: string
  tools: Map<string, Tool>
  memoryStore: MemoryStore
  usageStore?: UsageStore
  checkCreditBudget?: import('./route-helpers.js').CreditBudgetGate
  workerManager?: import('@use-brian/core/workers/worker.js').WorkerManager
  connectorStore?: ConnectorStore
  integrationStore: ChannelIntegrationStore
  mcpSettingsStore?: McpSettingsStore
  assistantConnectorStore?: import('../db/assistant-connector-store.js').AssistantConnectorStore
  /** Stage 4 of the team-connector promotion: enables team-exposure grant consumption. */
  connectorGrantStore?: import('../db/connector-grant-store.js').ConnectorGrantStore
  /** Stage 5: enables team-native connector_instance consumption. */
  connectorInstanceStore?: import('../db/connector-instance-store.js').ConnectorInstanceStore
  workspaceToolPolicyStore?: import('../db/workspace-tool-policy-store.js').WorkspaceToolPolicyStore
  knowledgeStore?: import('@use-brian/core/knowledge/types.js').KnowledgeStoreInterface
  knowledgeCaptureRuleStore?: import('../knowledge/capture-rules.js').KnowledgeCaptureRuleStore
  gdriveFilesStore?: import('@use-brian/core/tools/base/gdrive-files.js').GDriveFilesStore
  /** Workspace files store (Q3 §10). Optional. */
  workspaceFilesStore?: import('@use-brian/core/workspace-files/types.js').WorkspaceFilesStore
  /** Files orchestration API. Enables outbound documents (`sendFile`) —
   *  delivered via Slack's external upload flow (needs `files:write`). */
  filesApi?: import('@use-brian/core/workspace-files/api.js').FilesApi
  /** Promotes an over-threshold text paste to a durable artifact
   *  (large-content-artifacts §Phase 3.2). Absent ⇒ pastes pass through. */
  artifactPromoter?: import('../files/artifact-promote.js').ArtifactPromoter | null
  /** Transient upload cache (`file_cache`). When present, inbound images are
   *  cached so the turn carries a promotable `<attached_file id="…">` tag
   *  (save-on-request — see routes/channel-file-cache.ts). Absent ⇒ images
   *  ride content blocks with no reference, as before. */
  fileStore?: import('@use-brian/core/files/types.js').FileStore
  analytics?: AnalyticsLogger
  skillStore?: import('../db/skill-store.js').SkillStore
  workflowStore?: import('@use-brian/core/workflow/types.js').WorkflowStore
  workspaceSkillStore?: import('../db/skill-store.js').WorkspaceSkillStore
  workspaceSkillEnablementStore?: import('../db/workspace-skill-enablement-store.js').WorkspaceSkillEnablementStore
  workspaceSkillFilesStore?: import('../db/workspace-skill-files-store.js').WorkspaceSkillFilesStore
  interactionScope: ChannelInteractionScope
  questionIntegrationId: string
  episodicStore?: import('@use-brian/core/memory/episodic-types.js').EpisodicStore
  sessionStateStore?: import('@use-brian/core/memory/session-state-types.js').SessionStateStore
  crmEmailDraftStore?: import('@use-brian/core/crm/email-drafts.js').CrmEmailDraftStore
  capabilityStore: import('@use-brian/core/authorization/types.js').CapabilityStore
}

/**
 * The Slack-only `reactToMessage` tool, exported as a factory (the
 * `createUpdateViewedSkillTool` pattern in `chat.ts`) so its failure copy is
 * unit-testable without driving a whole webhook turn.
 *
 * Failure-copy contract (docs/architecture/engine/tool-executor.md →
 * "Failure copy"): a reaction that did not land must never read like one that
 * did — the model would tell the user it acknowledged them and the point would
 * be silently dropped. So every failure names the message ts + channel, says
 * outright the message is still unreacted, and carries Slack's diagnosis in
 * Slack's own vocabulary via `describeSlackError` rather than a bare
 * `channel_not_found`-style code.
 */
export function createSlackReactToMessageTool(args: {
  adapter: { reactToMessage?: (channelId: string, messageId: string, emoji: string) => Promise<void> }
  channelId: string
  messageId?: string
}): Tool {
  const { adapter, channelId, messageId } = args
  return buildTool({
    name: 'reactToMessage',
    description: 'React to the user\'s Slack message with an emoji. Use this for quick acknowledgements (thumbsup, eyes, heart, fire, etc.) when a full text reply isn\'t needed, or to add an emoji reaction alongside your text response. The emoji name should be a standard Slack emoji name without colons.',
    inputSchema: z.object({
      emoji: z.string().describe('Slack emoji name without colons, e.g. "thumbsup", "heart", "fire", "eyes", "100"'),
    }),
    isConcurrencySafe: true,
    isReadOnly: false,
    async execute(input) {
      if (!messageId) {
        return {
          data:
            `No reaction was added: this turn did not arrive with a Slack message timestamp, so there is no message for :${input.emoji}: to attach to. ` +
            'Acknowledge in text instead — reactToMessage cannot work on this turn however it is called.',
          isError: true,
        }
      }
      const target = `message ${messageId} in Slack channel ${channelId}`
      if (!adapter.reactToMessage) {
        return {
          data:
            `No reaction was added to ${target}: the Slack adapter serving this workspace exposes no reaction capability, so :${input.emoji}: was never sent. ` +
            'Acknowledge in text instead and do not tell the user you reacted. Retrying will fail the same way.',
          isError: true,
        }
      }
      try {
        await adapter.reactToMessage(channelId, messageId, input.emoji)
        return { data: `Reacted with :${input.emoji}:` }
      } catch (err) {
        return {
          data:
            `Adding the :${input.emoji}: reaction to ${target} failed, so the message is still unreacted. ${describeSlackError(err)} ` +
            'Do not tell the user you reacted to their message; if the acknowledgement matters, say it in text.',
          isError: true,
        }
      }
    },
  })
}

const SLACK_THREAD_ROOT_FALLBACK_CODES: ReadonlySet<string> = new Set([
  'not_allowed_token_type',
  'method_not_supported_for_channel_type',
  'missing_scope',
  'no_permission',
  'channel_not_found',
  'thread_not_found',
])

type SlackVisibleThreadMessage = SlackConversationMessage & {
  /** Synthetic label used only when the provider read fell back to one exact stored row. */
  authorLabel?: string
}

export type SlackCurrentThreadRead = {
  messages: SlackVisibleThreadMessage[]
  truncated: boolean
  coverage: 'full_thread' | 'root_only' | 'recent_channel'
  source: 'slack_replies' | 'slack_history' | 'stored_message'
  /** Diagnosis for a degraded root-only provider read. */
  providerWarning?: string
}

function storedSlackMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return (content as Array<{ type?: string; text?: string }>)
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join(' ')
    .trim()
}

function limitSlackThreadRead(
  read: SlackCurrentThreadRead,
  requestedLimit: number,
): SlackCurrentThreadRead {
  const limit = Math.min(Math.max(requestedLimit, 1), 100)
  if (read.messages.length <= limit) return read
  const root = read.messages[0]
  const messages = limit === 1
    ? [root]
    : [root, ...read.messages.slice(-(limit - 1))]
  return { ...read, messages, truncated: true }
}

/**
 * Read the server-bound current Slack thread. Full replies are preferred. A
 * known bot-token/channel restriction falls back to the exact thread root,
 * first through Slack history and then through one exact locally stored
 * provider-message match. No caller can widen the channel or thread because
 * both identifiers arrive through this closure, not the model's tool input.
 */
export async function readBoundSlackThread(args: {
  api: Pick<SlackApi, 'conversationsReplies' | 'conversationsHistory'>
  channelId: string
  threadTs: string
  limit?: number
  findStoredRoot?: () => Promise<{ role: string; content: unknown } | null>
}): Promise<SlackCurrentThreadRead> {
  const outputLimit = Math.min(Math.max(args.limit ?? 100, 1), 100)
  try {
    const result = await args.api.conversationsReplies(
      args.channelId,
      args.threadTs,
      { limit: outputLimit },
    )
    return {
      messages: result.messages,
      truncated: result.truncated,
      coverage: 'full_thread',
      source: 'slack_replies',
    }
  } catch (replyError) {
    if (
      !isSlackApiError(replyError)
      || !SLACK_THREAD_ROOT_FALLBACK_CODES.has(replyError.code)
    ) {
      throw replyError
    }

    const providerWarning =
      `Slack did not grant a full reply-thread read. ${describeSlackError(replyError)}`
    let fallbackError: unknown = replyError
    try {
      const history = await args.api.conversationsHistory(args.channelId, {
        oldest: args.threadTs,
        latest: args.threadTs,
        inclusive: true,
        limit: 1,
      })
      const root = history.messages.find((message) => message.ts === args.threadTs)
      if (root) {
        return {
          messages: [root],
          truncated: true,
          coverage: 'root_only',
          source: 'slack_history',
          providerWarning,
        }
      }
    } catch (historyError) {
      fallbackError = historyError
    }

    try {
      const stored = await args.findStoredRoot?.()
      const text = storedSlackMessageText(stored?.content)
      if (stored && text) {
        return {
          messages: [{
            type: 'message',
            ts: args.threadTs,
            text,
            authorLabel: stored.role === 'assistant'
              ? 'Assistant (stored visible message)'
              : 'Slack user (stored visible message)',
          }],
          truncated: true,
          coverage: 'root_only',
          source: 'stored_message',
          providerWarning,
        }
      }
    } catch {
      // The provider diagnosis is more actionable than a best-effort local DB
      // fallback failure, so keep the provider error as the terminal result.
    }

    throw fallbackError
  }
}

const SLACK_THREAD_CONTEXT_CHAR_CAP = 24_000
const SLACK_THREAD_MESSAGE_CHAR_CAP = 4_000

/** Project Slack's provider objects into bounded, explicitly untrusted text. */
export function formatSlackThreadSnapshot(
  read: SlackCurrentThreadRead,
  opts?: { excludeMessageTs?: string | null },
): string | null {
  const messages = read.messages
    .filter((message) => message.ts !== opts?.excludeMessageTs)
    .filter((message) => typeof message.text === 'string' && message.text.trim().length > 0)
  if (messages.length === 0) return null

  const coverage = read.coverage === 'full_thread'
    ? 'Coverage: provider thread snapshot.'
    : read.coverage === 'recent_channel'
      ? 'Coverage: the most recent channel messages Slack returned, before Brian joined this room.'
      : 'Coverage: root message only. Slack did not grant a full reply read; do not treat this as complete thread history.'
  const lines = [read.coverage === 'recent_channel' ? '# Recent Slack channel messages' : '# Current Slack thread', coverage]
  let length = lines.join('\n\n').length
  let omittedForSize = false

  for (const message of messages) {
    const speaker = message.authorLabel
      ?? (message.bot_id
        ? `Slack bot ${message.bot_id}`
        : message.user
          ? `Slack user ${message.user}`
          : 'Slack message')
    const normalized = message.text!.replace(/\s+/g, ' ').trim()
    const text = normalized.length > SLACK_THREAD_MESSAGE_CHAR_CAP
      ? `${normalized.slice(0, SLACK_THREAD_MESSAGE_CHAR_CAP)}...`
      : normalized
    const line = `- [${message.ts}] ${speaker}: ${text}`
    if (length + line.length + 2 > SLACK_THREAD_CONTEXT_CHAR_CAP) {
      omittedForSize = true
      break
    }
    lines.push(line)
    length += line.length + 1
  }

  if (read.truncated || omittedForSize) {
    lines.push('[Additional visible Slack messages were omitted by the bounded reader.]')
  }
  if (read.providerWarning) lines.push(`Provider note: ${read.providerWarning}`)
  return lines.join('\n\n')
}

/** Read-only tool exposed only on a threaded Slack turn. */
export function createSlackReadCurrentThreadTool(args: {
  readThread: (limit: number) => Promise<SlackCurrentThreadRead>
}): Tool {
  return buildTool({
    name: 'readCurrentSlackThread',
    description:
      'Read the visible messages in this current Slack thread. Use it when the user refers to messages above, earlier discussion, or a vague referent whose context is missing. The server fixes the Slack channel and thread; this tool cannot inspect another conversation.',
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).optional()
        .describe('Maximum visible messages to return. Defaults to 50.'),
    }),
    isConcurrencySafe: true,
    isReadOnly: true,
    async execute(input) {
      try {
        const read = await args.readThread(input.limit ?? 50)
        const snapshot = formatSlackThreadSnapshot(read)
        return {
          data: snapshot
            ?? 'Slack read the current thread successfully, but it contained no visible text messages.',
        }
      } catch (err) {
        return {
          data:
            `The current Slack thread could not be read, so its history is unknown. ${describeSlackError(err)} ` +
            'Do not claim the thread is empty and do not infer what the missing messages said.',
          isError: true,
        }
      }
    },
  })
}

/**
 * Fetch one provider snapshot only for a new/empty exact thread session. The
 * result is returned for the current prompt envelope and is never inserted as
 * authored `session_messages` history.
 */
export async function loadSlackThreadBootstrapContext(args: {
  findSession: () => Promise<{ id: string } | null>
  listSessionMessages: (sessionId: string) => Promise<unknown[]>
  readThread: () => Promise<SlackCurrentThreadRead>
  incomingMessageId?: string | null
}): Promise<{ context: string | null; read: SlackCurrentThreadRead | null }> {
  const session = await args.findSession()
  if (session) {
    const messages = await args.listSessionMessages(session.id)
    if (messages.length > 0) return { context: null, read: null }
  }

  const read = await args.readThread()
  return {
    context: formatSlackThreadSnapshot(read, {
      excludeMessageTs: args.incomingMessageId,
    }),
    read,
  }
}

async function processMessage(params: ProcessMessageParams): Promise<void> {
  const { adapter, incoming, assistant, channelUserId, ownerId, isIdentified, threadTs, botToken, ingestChannelMediaRef } = params
  const threadOpts = threadTs ? { threadTs } : undefined

  const statusThreadTs = incoming.replyToMessageId ?? incoming.messageId
  const statusOpts = {
    ...(statusThreadTs ? { threadTs: statusThreadTs } : threadOpts ? threadOpts : {}),
    messageId: incoming.messageId,
  }

  // ── Slack-specific: download files and build content blocks ──
  const userContentBlocks: ContentBlock[] = []
  // Route AUDIO/VIDEO + DOCUMENT attachments to the brain: AV → recording
  // pipeline (transcribe → Pipeline B; useless as content blocks), documents →
  // durable artifact + file_segments (large-content-artifacts §Phase 3.3).
  // Documents ALSO stay content blocks for this turn (they ride both paths);
  // AV stays excluded from blocks as before. Fire-and-forget; never blocks
  // the reply.
  const isAv = (m: string) => m.startsWith('audio/') || m.startsWith('video/')
  const brainMediaFiles =
    ingestChannelMediaRef && assistant.workspaceId && incoming.files?.length
      ? incoming.files.filter((f) => classifyMedia(f.mimeType, f.name) !== 'unsupported')
      : []
  for (const f of brainMediaFiles) {
    ingestChannelMediaRef!({
      source: { url: f.url, headers: { Authorization: `Bearer ${botToken}` } },
      mime: f.mimeType,
      fileName: f.name,
      sizeBytes: null, // Slack IncomingFile carries no size; the stream byte-cap guards.
      sender: { id: incoming.userId, name: null },
      conversationId: params.sessionChannelId,
      workspaceId: assistant.workspaceId!,
      assistantId: assistant.id,
      actingUserId: ownerId,
    })
      .then(async (result) => {
        // A BIG recording is held for confirmation (pre-flight-confirm invariant):
        // send the templated ask. The user's reply turn drives the confirm tool.
        if (result?.status === 'pending_confirmation') {
          await adapter.sendMessage(incoming.channelId, { text: result.message, format: 'markdown' }, threadOpts)
          return
        }
        // Document outcomes reply per §Phase 0.1/3.3; 'skipped' stays quiet.
        if (result?.status === 'ingested' && result.kind === 'document') {
          await adapter.sendMessage(
            incoming.channelId,
            { text: buildDocumentFiledReply(result.fileName), format: 'markdown' },
            threadOpts,
          )
          return
        }
        if (result?.status === 'rejected' && result.reason === 'doc_too_large') {
          await adapter.sendMessage(
            incoming.channelId,
            {
              text: buildOversizeDocReply('https://app.sidan.ai', result.limitMb ?? 25, result.sizeMb ?? 0),
              format: 'markdown',
            },
            threadOpts,
          )
        }
      })
      .catch((err) => console.error('[slack] media→brain ingest failed:', err))
  }
  // Content blocks: everything except the AV files routed to the brain above
  // (documents ride BOTH paths — durable artifact + this turn's blocks).
  const contentBlockFiles = (incoming.files ?? []).filter((f) => !isAv(f.mimeType))
  if (contentBlockFiles.length) {
    const downloads = await Promise.all(
      contentBlockFiles.map(async (file) => {
        try {
          const resp = await fetch(file.url, {
            headers: { Authorization: `Bearer ${botToken}` },
          })
          if (!resp.ok) {
            console.error(`[slack] file download failed (${resp.status}): ${file.name}`)
            return null
          }
          const contentType = resp.headers.get('content-type') ?? ''
          if (contentType.includes('text/html') && !file.mimeType.includes('text/html')) {
            console.error(`[slack] file download returned HTML (missing files:read scope?): ${file.name}`)
            return null
          }
          const buf = Buffer.from(await resp.arrayBuffer())
          return { ...file, buffer: buf }
        } catch (err) {
          console.error(`[slack] failed to download file: ${file.name}`, err)
          return null
        }
      }),
    )

    const failedFiles = contentBlockFiles.filter((_, i) => !downloads[i])
    if (failedFiles.length > 0) {
      const names = failedFiles.map((f) => f.name).join(', ')
      userContentBlocks.push({
        type: 'text',
        text: `[The user attached ${failedFiles.length} file(s) (${names}) but they could not be downloaded. The Slack app may be missing the "files:read" OAuth scope. Ask the user to re-create their Slack app with the updated manifest from the assistant settings page.]`,
      })
    }

    for (const dl of downloads) {
      if (!dl) continue
      // Images + PDFs share the `inlineData` path — Gemini reads both natively.
      if (dl.mimeType.startsWith('image/') || dl.mimeType === 'application/pdf') {
        userContentBlocks.push({ type: 'image', mimeType: dl.mimeType, data: dl.buffer.toString('base64') })
        // Save-on-request seam. Without the tag the model can SEE the image
        // and hold no reference to it, so "keep this" / "attach this to the
        // email" dead-ends. Empty string on any miss → unchanged behavior.
        const tag = params.fileStore
          ? await cacheInboundImageTag({
              fileStore: params.fileStore,
              channelType: 'slack',
              channelId: params.sessionChannelId,
              // MUST match what processChannelMessage below passes as
              // `userId` — the cache row's session is an idempotent
              // find of the turn's own session, and a mismatch would
              // create a second session and an unreadable cache row.
              userId: channelUserId,
              assistant,
              file: { buffer: dl.buffer, mime: dl.mimeType, fileName: dl.name },
            })
          : ''
        if (tag) userContentBlocks.push({ type: 'text', text: tag })
      } else {
        const parsed = await parseFileContent(dl.buffer, dl.mimeType, dl.name)
        if (parsed.mediaMimeType === 'application/pdf' || parsed.mediaMimeType?.startsWith('image/')) {
          userContentBlocks.push({
            type: 'image',
            mimeType: parsed.mediaMimeType,
            data: dl.buffer.toString('base64'),
          })
        } else {
          userContentBlocks.push({
            type: 'text',
            text: `<attached_file name="${dl.name}" type="${dl.mimeType}">\n${parsed.text}\n</attached_file>`,
          })
        }
      }
    }
  }

  if (incoming.text.trim()) {
    userContentBlocks.unshift({ type: 'text', text: incoming.text })
  } else if (userContentBlocks.length === 0) {
    return
  }

  // ── Slack-specific: provider-visible thread recovery + reaction tools ──
  const extraTools = new Map(params.tools)
  let providerVisibleContext: string | null = null
  let readProviderHistory: (() => Promise<string | null>) | undefined
  if (params.room && !threadTs) {
    // A channel-level room hydrates once from the channel's recent history
    // (D16). Slack returns newest first.
    readProviderHistory = async () => {
      const history = await createSlackApi({ botToken }).conversationsHistory(incoming.channelId, { limit: 50 })
      return formatSlackThreadSnapshot({
        messages: [...history.messages].reverse(),
        truncated: history.messages.length >= 50,
        coverage: 'recent_channel',
        source: 'slack_history',
      }, { excludeMessageTs: incoming.messageId })
    }
  }
  if (threadTs) {
    const slackApi = createSlackApi({ botToken })
    let cachedThreadRead: Promise<SlackCurrentThreadRead> | null = null
    const readThread = async (limit: number): Promise<SlackCurrentThreadRead> => {
      cachedThreadRead ??= readBoundSlackThread({
        api: slackApi,
        channelId: incoming.channelId,
        threadTs,
        // Fetch the maximum once; the automatic snapshot and a later tool call
        // share it, then each caller receives its own bounded projection.
        limit: 100,
        findStoredRoot: async () => {
          const stored = await findSlackVisibleMessageByChannelId({
            assistantId: assistant.id,
            channelId: incoming.channelId,
            channelMessageId: threadTs,
          })
          return stored ? { role: stored.role, content: stored.content } : null
        },
      })
      return limitSlackThreadRead(await cachedThreadRead, limit)
    }

    extraTools.set(
      'readCurrentSlackThread',
      createSlackReadCurrentThreadTool({ readThread }),
    )

    // A room hydrates once from the same thread read (D16), whatever its
    // transcript holds; the pipeline claims it.
    if (params.room) {
      readProviderHistory = async () => formatSlackThreadSnapshot(await readThread(50), {
        excludeMessageTs: incoming.messageId,
      })
    }
    // A top-level message is itself a brand-new thread root, so there cannot
    // be anything above it to hydrate. Replies carry the root ts and are the
    // only turns where an empty exact session can represent a cutover.
    if (incoming.replyToMessageId && !params.room) {
      try {
        const bootstrap = await loadSlackThreadBootstrapContext({
          findSession: () => findSessionByChannel({
            assistantId: assistant.id,
            userId: channelUserId,
            channelType: 'slack',
            channelId: params.sessionChannelId,
          }),
          listSessionMessages: (sessionId) => getSessionMessages(sessionId, { limit: 1 }),
          readThread: () => readThread(50),
          incomingMessageId: incoming.messageId,
        })
        providerVisibleContext = bootstrap.context
        if (bootstrap.read?.coverage === 'root_only') {
          console.warn(
            `[slack] thread context hydration degraded to root-only (${bootstrap.read.source}):`,
            bootstrap.read.providerWarning,
          )
          params.analytics?.logEvent({
            userId: channelUserId,
            assistantId: assistant.id,
            eventName: 'slack_thread_context_hydration_degraded',
            channelType: 'slack',
            metadata: {
              source: sanitizeAnalytics(bootstrap.read.source),
              error_message: sanitizeAnalytics((bootstrap.read.providerWarning ?? '').slice(0, 200)),
            },
          })
        }
      } catch (err) {
        const diagnosis = describeSlackError(err)
        console.warn('[slack] thread context hydration failed; continuing without snapshot:', diagnosis)
        params.analytics?.logEvent({
          userId: channelUserId,
          assistantId: assistant.id,
          eventName: 'slack_thread_context_hydration_failed',
          channelType: 'slack',
          metadata: {
            error_type: sanitizeAnalytics((err as Error)?.name ?? 'unknown'),
            error_message: sanitizeAnalytics(diagnosis.slice(0, 200)),
          },
        })
      }
    }
  }

  const reactToMessage = createSlackReactToMessageTool({
    adapter,
    channelId: incoming.channelId,
    messageId: incoming.messageId,
  })
  extraTools.set('reactToMessage', reactToMessage)

  // ── Slack-specific: tool status timeline ──
  type ToolEntry = { id: string; name: string; description?: string; done: boolean }
  const toolTimeline: ToolEntry[] = []
  let lastStatusUpdate = 0
  const STATUS_THROTTLE_MS = 1200

  function formatToolStatus(): string {
    const active = toolTimeline.filter((t) => !t.done)
    if (active.length > 0) {
      const current = active[active.length - 1]
      return current.description ?? humanizeToolName(current.name)
    }
    if (toolTimeline.length > 0) {
      const last = toolTimeline[toolTimeline.length - 1]
      return `Done: ${last.description ?? humanizeToolName(last.name)}`
    }
    return 'Thinking...'
  }

  async function updateToolStatus(): Promise<void> {
    const now = Date.now()
    if (now - lastStatusUpdate < STATUS_THROTTLE_MS) return
    lastStatusUpdate = now
    await adapter.sendStatus(incoming.channelId, formatToolStatus(), statusOpts).catch(() => {})
  }

  // ── Abort controller ──
  const abortController = new AbortController()

  await processChannelMessage({
    interactionScope: params.interactionScope,
    incomingMessage: incoming,
    questionIntegrationId: params.questionIntegrationId,
    backgroundModel: params.backgroundModel,
    decisionRuntime: params.decisionRuntime,
    userId: channelUserId,
    ownerId,
    assistant: { ...assistant, ownerUserId: ownerId },
    isIdentified,
    channelType: 'slack',
    channelId: incoming.channelId,
    channelIntegrationId: params.integrationId,
    channelIntegrationStore: params.integrationStore,
    sessionChannelId: params.sessionChannelId,
    realtimeThreadTarget: params.realtimeThreadTarget,
    actorChannelId: incoming.userId, // Slack user id (e.g. U0123) → X-Sidanclaw-Actor-Id
    messageText: incoming.text,
    userContentBlocks,
    providerVisibleContext,
    readProviderHistory,
    // Raw paste for the large-paste intercept (Slack has no prefix wrapper).
    rawUserText: incoming.text ?? '',
    isGroupChat: incoming.isGroupChat,
    replyToMessageId: incoming.replyToMessageId ?? null,
    incomingChannelMessageId: incoming.messageId ?? null,
    archiveIncoming: incoming,
    archiveConnectorInstanceId: params.archiveConnectorInstanceId,
    modelAlias: assistant.defaultModelAlias,
    adaptiveResearchEnabled: true,
    abortController,
    provider: params.provider,
    configuredProviders: params.configuredProviders,
    resolveWorkspaceCustomLlm: params.resolveWorkspaceCustomLlm,
    createTurnConnectorAudit: params.createTurnConnectorAudit,
    publishSessionEvent: params.publishSessionEvent,
    systemPrompt: params.systemPrompt,
    tools: extraTools,
    memoryStore: params.memoryStore,
    usageStore: params.usageStore,
    checkCreditBudget: params.checkCreditBudget,
    analytics: params.analytics,
    connectorStore: params.connectorStore,
    mcpSettingsStore: params.mcpSettingsStore,
    assistantConnectorStore: params.assistantConnectorStore,
    connectorGrantStore: params.connectorGrantStore,
    connectorInstanceStore: params.connectorInstanceStore,
    workspaceToolPolicyStore: params.workspaceToolPolicyStore,
    knowledgeStore: params.knowledgeStore,
    knowledgeCaptureRuleStore: params.knowledgeCaptureRuleStore,
    gdriveFilesStore: params.gdriveFilesStore,
    workspaceFilesStore: params.workspaceFilesStore,
    filesApi: params.filesApi,
    artifactPromoter: params.artifactPromoter ?? null,
    skillStore: params.skillStore,
    workflowStore: params.workflowStore,
    workspaceSkillStore: params.workspaceSkillStore,
    workspaceSkillEnablementStore: params.workspaceSkillEnablementStore,
    workspaceSkillFilesStore: params.workspaceSkillFilesStore,
    workerManager: params.workerManager,
    episodicStore: params.episodicStore,
    sessionStateStore: params.sessionStateStore,
    crmEmailDraftStore: params.crmEmailDraftStore,
    capabilityStore: params.capabilityStore,
    hooks: {
      async onProcessingStart() {
        await adapter.sendStatus(incoming.channelId, 'Thinking...', statusOpts).catch(() => {})
      },
      async onStatus(message) {
        await adapter.sendStatus(incoming.channelId, message, statusOpts).catch(() => {})
      },
      async onToolStart(id, name) {
        toolTimeline.push({ id, name, done: false })
        await updateToolStatus()
      },
      async onToolInput(id, name, input) {
        const desc = describeToolInput(name, input)
        if (desc) {
          const entry = toolTimeline.find((t) => t.id === id)
          if (entry) entry.description = desc
          await updateToolStatus()
        }
      },
      async onToolResult(results) {
        for (const block of results) {
          if (block.type === 'tool_result') {
            const entry = toolTimeline.find((t) => t.id === (block as ContentBlock & { toolUseId?: string }).toolUseId)
            if (entry) entry.done = true
          }
        }
        await updateToolStatus()
      },
      async onGoalAccepted(message) {
        await adapter.sendMessage(incoming.channelId, { text: message }, threadOpts)
      },
      async onConfirmationRequired(req) {
        await adapter.sendMessage(incoming.channelId, confirmationMessage(req), threadOpts)
      },
      async sendResponse(text, documents, _question, actions) {
        await adapter.clearStatus?.(incoming.channelId, { messageId: incoming.messageId })
        const finalText = text.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
        // Capture the Slack `ts` so the pipeline stamps it onto the
        // assistant session_message row. The channel-id round-trip is
        // what lets `reaction_added` webhooks later route emoji
        // feedback to the correct turn via
        // `findSessionMessageByChannelId`. See corrections.md.
        let channelMessageId: string | undefined
        if (finalText || documents?.length || actions?.length) {
          channelMessageId = await adapter.sendMessage(
            incoming.channelId,
            { text: finalText, format: 'markdown', documents, actions },
            threadOpts,
          )
        } else {
          // Loud-fail after query-loop's empty-response retries exhausted.
          // See telegram.ts comment + docs/architecture/engine/query-loop.md.
          channelMessageId = await adapter.sendMessage(
            incoming.channelId,
            { text: "I couldn't generate a reply — please rephrase or try again." },
            threadOpts,
          )
        }
        return { channelMessageId }
      },
      async onDowngraded(resetsAt) {
        const resetNote = resetsAt
          ? ` Resets ${new Date(resetsAt).toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, weekday: 'short' })}.`
          : ''
        await adapter.sendMessage(incoming.channelId, {
          text: `Running on the standard model: usage limit reached.${resetNote} Buy extra usage or upgrade in workspace settings for full speed.`,
        }, threadOpts)
        return null
      },
      async sendError(err) {
        // A loop THIS route aborted (a "stop" keyword, or an edit-to-retry
        // of the message being answered) surfaces from the pipeline as an
        // AbortError `error` event. That is the requested outcome, not a
        // failure: "Stopped." was already sent, or the edited message is
        // about to be reprocessed. Saying "Something went wrong" on top
        // misreports a deliberate cancel as a fault.
        if (abortController.signal.aborted) return
        await adapter.sendMessage(incoming.channelId, {
          text: channelUserErrorText(err),
        }, threadOpts)
      },
      async onCleanup() {
        await adapter.clearStatus?.(incoming.channelId, { messageId: incoming.messageId })
      },
    },
  })
}
