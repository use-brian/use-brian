/**
 * Workflow channel delivery — pushes an `assistant_call` step's text output
 * to a user channel. The execution-side counterpart of the
 * `assistant_call.deliver` step field.
 *
 * Reuses the per-channel adapter path the scheduled-job executor uses
 * (`packages/api/src/scheduling/executor.ts`): Telegram BYO token → shared
 * default, Slack BYO, WhatsApp connector. DB-first — the message is
 * persisted into the messaging-channel delivery session before the push, so
 * a failed push still surfaces in that channel's history.
 *
 * Web is NOT a delivery target: the web UI is a pull surface, so a scheduled
 * / workflow push there only landed an unsolicited message in the user's main
 * chat thread. `web` deliveries are dropped here (a no-op) — scheduled output
 * goes to a messaging channel or, for a doc-maintaining job, updates the
 * page in place (the one-step reminder workflow omits `deliver` entirely).
 * Legacy jobs whose stored `deliver.channelType` is still 'web' become silent
 * no-ops on their next fire.
 *
 * This bridges the scheduling ⇄ workflow gap — it gives a one-step workflow
 * the channel-delivery capability a scheduled job has.
 *
 * Spec: docs/architecture/engine/scheduled-jobs.md → "Channel delivery".
 *
 * [COMP:workflow/channel-delivery]
 */

import { createHash } from 'node:crypto'
import { createWorkflowPublicationAuthorizer, createWorkflowPublicationDispatcher, type AuthorizeWorkflowPublication, type DispatchWorkflowPublication } from './publication-consent.js'
import { createChannelQuestionStore, workflowQuestionActions, workflowQuestionReplyHint, type ChannelQuestionStore } from './channel-questions.js'
import type { DeliverToChannel, DeliveryOutcome } from '@use-brian/core/workflow/executor.js'
import { formatAssistantQuestion } from '@use-brian/agent-runtime/tools/base/ask-question.js'
import { ContextScopeAccumulator, resolveWriteScope, type ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import { intersectExecutionDestinations, resolveExecutionContextSystem } from '../context-scope/execution-context.js'
import type { ExecutionDestinationScope } from '@use-brian/agent-runtime/security/destination-scope.js'
import { findAssistantById } from '../db/users.js'
import { runWithVerifiedReceiverAccess } from '../db/agent-access-context.js'
import { resolveLiveAccessCeilingSystem } from '../context-scope/resolve-turn-scope.js'
import { DerivedScopeError } from '@use-brian/agent-runtime/security/derived-scope.js'
import { maxSensitivity, type Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { sanitizeDeliveryText } from '@use-brian/shared'
import {
  createSlackAdapter,
  createTelegramAdapter,
  createWhatsAppAdapter,
  createWhatsAppCloudAdapter,
  createMsTeamsAdapter,
  createFeishuAdapter,
  createCustomAdapter,
  describeSlackError,
  isSlackApiError,
} from '@use-brian/channels'
import type { ChannelIntegrationStore } from '../db/channel-integrations.js'
import type { CustomChannelStore } from '../db/custom-channel-store.js'
import { findOrCreateSession, findSessionByChannel, addSessionMessage, readSessionById, setSessionMessageChannelId, type Session } from '../db/sessions.js'
import { buildThreadSessionChannelId } from '../db/session-channel-id.js'
import { findRoomDeliveryAddress, findRoomForDelivery } from '../channel-room/room.js'
import { getPool, query } from '../db/client.js'
import { conversationAnchorWriteAdmissionActive, legacySessionDestination } from '../db/conversation-visibility.js'
import { hasWorkspaceConversationAudience, isInboxSentinel, policyFor, sessionKindSql } from '../session-kind.js'
import { whatsappCloudUserAllowed } from '../whatsapp/cloud-access.js'
import { createFeishuApi } from '../feishu/client.js'
import type { FeishuCredentials } from '../db/channel-integrations.js'
import {
  createDeliveryAudienceAuthorizer,
  createDeliveryAudienceEnvelopeResolver,
  externalAudienceType,
  resolveGroupAudienceSystem,
  type AuthorizeDeliveryAudience,
  type DeliveryAudienceInput,
} from '../context-scope/delivery-authority.js'
import type { PoolClient } from 'pg'
import { deliveryFailureMetadata } from '../context-scope/delivery-failure.js'

export type WorkflowChannelDeliveryOptions = {
  questionStore?: ChannelQuestionStore
  /** BYO Telegram + Slack credentials. */
  integrationStore?: ChannelIntegrationStore
  /** Shared official Telegram bot — fallback when an assistant has no BYO row. */
  defaultTelegramBotToken?: string
  /** WhatsApp delivery via the wa-connector. */
  waConnectorUrl?: string
  waConnectorSecret?: string
  /** Injectable clock for customer-service-window checks. */
  now?: () => number
  /**
   * Custom (bridge-driven) channel outbox. A custom delivery enqueues a
   * `message` item on the workspace channel for the bridge to pull
   * (docs/architecture/channels/custom-channel.md).
   */
  customChannelStore?: Pick<CustomChannelStore, 'enqueue'>
  /** Injectable final-sink policy; production defaults to live authority. */
  authorizeDeliveryAudience?: AuthorizeDeliveryAudience
  authorizeWorkflowPublication?: AuthorizeWorkflowPublication
  dispatchWorkflowPublication?: DispatchWorkflowPublication
}

type SlackDeliveryReceipt = NonNullable<Extract<DeliveryOutcome, { status: 'failed' }>['receipt']>
class DeliveryAudienceWithdrawn extends Error {}

// Narrow, known no-effect rejections. Unknown/provider-internal/transport errors
// remain uncertain, even when they happen on the first chunk.
// https://docs.slack.dev/reference/methods/chat.postMessage/#errors
const SLACK_NO_EFFECT_REJECTIONS = new Set([
  'channel_not_found', 'not_in_channel', 'missing_scope', 'invalid_auth',
  'not_authed', 'is_archived', 'no_text', 'no_permission',
])

function slackDeliveryFailure(err: unknown, receipt: SlackDeliveryReceipt, threadRef?: string): string {
  const where = threadRef
    ? `Slack channel \`${receipt.channelId}\` (as a reply in thread \`${threadRef}\`)`
    : `Slack channel \`${receipt.channelId}\``
  if (receipt.effect === 'none') {
    const diagnosis = isSlackApiError(err) ? describeSlackError(err)
      : 'Delivery preparation failed before the provider send started.'
    return `Slack delivery failed: no message was posted to ${where}. ${diagnosis} This attempt is safe to retry after correcting the cause and rechecking current authority. Do not tell the user it was sent.`
  }
  const state = receipt.effect === 'complete'
    ? 'Slack acknowledged the delivery, but local delivery bookkeeping failed.'
    : receipt.effect === 'partial'
      ? `Slack delivery is partial: ${receipt.messageIds.length} message(s) were acknowledged.`
      : 'Slack delivery is unconfirmed; messages may already have been posted.'
  // Never reuse describeSlackError here: its per-call remedy cannot account for
  // an earlier accepted chunk and may advise repeating an uncertain write.
  return `${state} Check ${where} and the saved delivery receipt before taking further action. Do not resend the full output: it could duplicate messages. Do not report complete delivery until reconciled.`
}

export function createWorkflowChannelDelivery(
  options: WorkflowChannelDeliveryOptions,
): DeliverToChannel {
  const deliver = createDelivery(options)
  return async (args) => {
    let persistedRowId: string | undefined
    const outcome = await deliver(args, (id) => { persistedRowId = id })
    // The room's transcript carries the provider id of what was posted, so a
    // reply to it resolves like a reply to any other group message.
    if (outcome.status === 'delivered' && outcome.messageId && persistedRowId) {
      await setSessionMessageChannelId(persistedRowId, outcome.messageId).catch((err: unknown) => {
        console.warn('[workflow-delivery] provider message id not recorded:', err)
      })
    }
    return outcome
  }
}

/**
 * The session a delivery is persisted into: the group's room when the group
 * converged (§4.4), else the per-user delivery session.
 */
async function deliverySession(params: DeliveryAudienceInput): Promise<Pick<Session,'id'|'anchorKind'>> {
  const room = conversationAnchorWriteAdmissionActive() ? await findRoomDeliveryAddress(params) : await findRoomForDelivery(params)
  return room ?? findOrCreateSession({
    assistantId: params.assistantId,
    userId: params.userId,
    channelType: params.channelType,
    channelId: params.channelId,
    // An opaque destination is not evidence of a private conversation.
    providerGroup: externalAudienceType(params) !== 'individual',
  })
}

type DeliveryEnvelope = {
  version: string
  visibility: 'workspace' | 'configured_private' | 'private_by_kind'
  cap: Sensitivity
  compartments: string[]
  projects: string[]
}

type WorkflowTriggerReply = NonNullable<Parameters<DeliverToChannel>[0]['replyToTrigger']>
async function readWorkflowTriggerRecipient(input: DeliveryAudienceInput, reply: WorkflowTriggerReply, integrationStore?: ChannelIntegrationStore,
  now = Date.now()) {
  if (input.channelType !== 'whatsapp' || !input.channelIntegrationId) return { denied: 'provider_mismatch' as const }
  const occurredAt = Date.parse(reply.occurredAt)
  if (!Number.isFinite(occurredAt) || now - occurredAt >= 24 * 60 * 60 * 1000) {
    return { denied: 'customer_service_window_expired' as const }
  }
  const integration = await integrationStore?.getCredentialsForAssistantIntegrationSystem(input.workspaceId, input.assistantId,
    input.channelIntegrationId, 'whatsapp', input.channelId)
  if (!integration) return { denied: 'no_integration' as const }
  const { provider, access_token, phone_number_id, graph_api_version } = integration.credentials as Record<string, unknown>
  if (provider !== 'cloud_api' || typeof access_token !== 'string' || typeof phone_number_id !== 'string'
    || phone_number_id !== reply.providerAccountId) return { denied: 'provider_mismatch' as const }
  if (!whatsappCloudUserAllowed(integration.config ?? {}, reply.actorId, reply.recipientType === 'group')) {
    return { denied: 'access_denied' as const }
  }
  return { integrationId: integration.id, accessToken: access_token, phoneNumberId: phone_number_id,
    graphApiVersion: typeof graph_api_version === 'string' ? graph_api_version : undefined }
}

export async function resolveWorkflowDeliveryChannelId(input: Pick<DeliveryAudienceInput, 'assistantId' | 'userId' | 'channelType' | 'channelId'>,
  isTriggerReply = false): Promise<string | null> {
  if (input.channelType !== 'whatsapp' || isTriggerReply || !isInboxSentinel(input.channelId)) return input.channelId
  const latest = await query<{ channel_id: string }>(`SELECT channel_id FROM sessions
    WHERE assistant_id=$1 AND user_id=$2 AND channel_type=$3 AND channel_id LIKE '%@%'
    ORDER BY last_active_at DESC LIMIT 1`, [input.assistantId, input.userId, input.channelType])
  return latest.rows[0]?.channel_id ?? null
}

export function workflowDeliverySessionChannelId(channelType:string, channelId:string, threadRef?:string): string | undefined {
  return threadRef && (channelType === 'slack' || channelType === 'feishu')
    ? buildThreadSessionChannelId(channelId, threadRef) : undefined
}

/** Bind generation to the same provider address, approval and record that the
 * delivery writer will use. The live probe never creates or substitutes a session. */
export async function resolveWorkflowDeliveryDestination(input: DeliveryAudienceInput, integrationStore?: ChannelIntegrationStore,
  options: { existingOnly?: boolean; replyToTrigger?: WorkflowTriggerReply; threadRef?: string } = {}): Promise<{
  channelId: string; scope: ExecutionDestinationScope; sharedAudience: boolean; binding: string; isCurrent: () => Promise<boolean>
  session: Pick<Session, 'id' | 'anchorKind'>; version?: string
} | null> {
  if (input.channelType === 'web') return null
  const original = structuredClone(input)
  const triggerReply = options.replyToTrigger && structuredClone(options.replyToTrigger)
  const resolveAudience = createDeliveryAudienceEnvelopeResolver({ integrationStore,
    verifyStoredWorkflowRecipient: async (target, session) => {
      if (target.channelType === 'telegram' && /^[1-9]\d*$/.test(target.channelId)) return workflowTelegramRecipientCurrent(target)
      // An observed provider-authored turn can prove the original private
      // address. Workflow publication creates only assistant messages.
      return (await query(`SELECT 1 FROM public.session_messages m WHERE m.session_id=$1 AND m.role='user'
        AND m.channel_message_id IS NOT NULL AND (m.sender_user_id=$2 OR m.sender_user_id IS NULL) LIMIT 1`,
      [session.id,target.userId])).rowCount === 1
    },
  })
  const recordRequired = conversationAnchorWriteAdmissionActive()
  const read = async (create: boolean) => {
    const channelId = await resolveWorkflowDeliveryChannelId(original, !!triggerReply)
    if (!channelId) return null
    const sessionChannelId = workflowDeliverySessionChannelId(original.channelType, channelId, options.threadRef) ?? original.sessionChannelId
    const target = { ...original, channelId, sessionChannelId }
    if (triggerReply && (await readWorkflowTriggerRecipient(target, triggerReply, integrationStore)).denied) return null
    let audience = await resolveAudience(target)
    if (!audience.allowed) return null
    if (target.channelType === 'telegram' && /^[1-9]\d*$/.test(channelId) && audience.source === 'member'
      && !await workflowTelegramRecipientCurrent(target)) return null
    const room = recordRequired ? await findRoomDeliveryAddress(target) : await findRoomForDelivery(target)
    const existingSession = room ?? await findSessionByChannel(target)
    const session = existingSession ?? (create ? await deliverySession(target) : null)
    if (!session) return null
    if (!existingSession) {
      const current = await resolveAudience(target)
      if (!current.allowed || current.bindingRevision !== audience.bindingRevision) return null
      audience = current
    }
    const record = recordRequired ? await readDeliveryEnvelope(target, session.id) : undefined
    if (recordRequired && !record) return null
    const legacy = !record ? await readSessionById(session.id) : undefined
    if (!record && (!legacy || legacy.channelType !== target.channelType || legacy.channelId !== channelId)) return null
    const floor = record && { clearance: record.cap, compartments: record.compartments, projectIds: record.projects }
    let scope = intersectExecutionDestinations(floor ?? legacySessionDestination(legacy!,
      audience.source === 'binding' ? audience.ceiling.clearance : undefined), audience.ceiling)
    let sharedAudience = hasWorkspaceConversationAudience(record?.visibility) || audience.ceiling.userId !== target.userId
    let threadRecordVersion: string | undefined
    let threadSessionId: string | undefined
    if (sessionChannelId && sessionChannelId !== channelId) {
      const thread = { ...target, channelId: sessionChannelId }
      const threadRoom = recordRequired ? await findRoomDeliveryAddress(thread) : await findRoomForDelivery(thread)
      const existing = threadRoom ?? await findSessionByChannel(thread)
      if (existing) {
        threadSessionId = existing.id
        const envelope = recordRequired ? await readDeliveryEnvelope(thread, existing.id) : undefined
        if (recordRequired && !envelope) return null
        const legacyThread = !envelope ? await readSessionById(existing.id) : undefined
        if (!envelope && !legacyThread) return null
        const ceiling = envelope ? {clearance:envelope.cap,compartments:envelope.compartments,projectIds:envelope.projects}
          : legacySessionDestination(legacyThread!, scope.clearance)
        scope = intersectExecutionDestinations(scope, ceiling)
        sharedAudience ||= hasWorkspaceConversationAudience(envelope?.visibility)
        threadRecordVersion = envelope?.version
      }
    }
    return {channelId, scope, sharedAudience, session:{id:session.id,anchorKind:session.anchorKind}, version:record?.version,
      workspaceId:original.workspaceId, assistantId:original.assistantId, channelType:original.channelType,
      integrationId:original.channelIntegrationId, sessionChannelId, threadSessionId, threadRecordVersion,
      recipient:audience.ceiling.userId, source:audience.source, bindingRevision:audience.bindingRevision}
  }
  const bound = await read(!options.existingOnly)
  if (!bound) return null
  const signature = JSON.stringify(bound)
  return { channelId: bound.channelId, scope: bound.scope, sharedAudience: bound.sharedAudience,
    session: bound.session, version: bound.version,
    binding: createHash('sha256').update(signature).digest('hex'),
    isCurrent: async () => JSON.stringify(await read(false)) === signature }
}

async function readDeliveryEnvelope(input: DeliveryAudienceInput, sessionId: string,
  write?: { client:PoolClient; shared:boolean }): Promise<DeliveryEnvelope | undefined> {
  const client=write?.client
  if (client && !write?.shared) {
    const pin = await client.query<{ allowed:boolean }>('SELECT public.lock_conversation_member_read($1,$2,$3) AS allowed',
      [input.workspaceId,sessionId,input.userId])
    if (pin.rows[0]?.allowed!==true) return undefined
  }
  const statement = `SELECT e.version::text AS version,e.visibility,e.cap,e.compartments,
    public.conversation_hard_project_ids(e.compartments) AS projects
    FROM public.conversation_envelopes e JOIN public.sessions s ON s.id=e.session_id
    JOIN public.assistants sender ON sender.id=$3 AND sender.workspace_id=e.workspace_id
    ${write?.shared ? 'JOIN public.workspace_members actor ON actor.workspace_id=e.workspace_id AND actor.user_id=$4' : ''}
    WHERE e.session_id=$1 AND e.workspace_id=$2 AND s.channel_type=$5 AND s.channel_id=$6 AND s.archived_at IS NULL
      AND (s.anchor_kind='channel' AND s.archived_at IS NULL AND ${sessionKindSql.workspaceEnvelope('e')}
       AND (s.provider_context_identity IS NULL OR s.provider_context_identity->>'integrationId'=$7)
       OR s.anchor_kind='none' AND s.assistant_id=$3 AND e.starter_user_id=$4 AND ${sessionKindSql.privateEnvelope('e')}
       AND NOT EXISTS(SELECT 1 FROM public.sessions room WHERE room.workspace_id=e.workspace_id
        AND room.channel_type=$5 AND room.channel_id=$6 AND ${sessionKindSql.channelRoomDeliveryAddress('room')}))
      ${!client ? 'AND public.conversation_member_read_allowed(e.workspace_id,e.session_id,$4)'
        : write?.shared ? "AND s.anchor_kind='channel' FOR SHARE OF s,e,actor" : ''}`
  const args = [sessionId,input.workspaceId,input.assistantId,input.userId,input.channelType,input.channelId,input.channelIntegrationId ?? null]
  const result = client ? await client.query<DeliveryEnvelope>(statement,args) : await query<DeliveryEnvelope>(statement,args)
  return result.rows[0]
}

type DeliveryRecordDenial = 'missing_evidence' | 'destination_envelope' | 'destination_floor' | 'shared_audience' | 'quarantined' | 'source_or_write_denied'

async function persistDeliveryMessage(input: DeliveryAudienceInput, session: Pick<Session,'id'|'anchorKind'>, text: string, evidence: ScopeEvidence | undefined,
  onRefusal: (reason: DeliveryRecordDenial, error?: unknown) => void, expectedVersion?: string) {
  const sessionId=session.id
  const message = { sessionId,role:'assistant',content:[{type:'text',text}],senderAssistantId:input.assistantId }
  const derivation = evidence?.sources?.length ? { producer:'delivery:workflow',sources:evidence.sources } : undefined
  if (!conversationAnchorWriteAdmissionActive()) return { message:await addSessionMessage({...message,derivation}),version:null }
  if (!evidence) { onRefusal('missing_evidence'); return null }
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT id FROM public.workspaces WHERE id=$1 FOR UPDATE',[input.workspaceId])
    const shared=session.anchorKind==='channel'
    const envelope = await readDeliveryEnvelope(input,sessionId,{client,shared})
    if (!envelope || expectedVersion && expectedVersion !== envelope.version) {
      await client.query('ROLLBACK'); onRefusal('destination_envelope'); return null
    }
    // The destination pin holds a SHARE lock for its authority proof. Serialize
    // actual sequence allocation with other append owners before writing.
    await client.query('SELECT id FROM public.sessions WHERE id=$1 FOR UPDATE',[sessionId])
    const floor = resolveWriteScope({evidence})
    if (maxSensitivity(floor.sensitivity,envelope.cap)!==envelope.cap
      || floor.compartments.some(label=>!envelope.compartments.includes(label))
      || floor.projectIds.some(project=>!envelope.projects.includes(project))) {
      await client.query('ROLLBACK'); onRefusal('destination_floor'); return null
    }
    if (shared) {
      if (envelope.projects.length) {
        await client.query(`SELECT project_id FROM public.project_shared_scopes WHERE workspace_id=$1
          AND project_id=ANY($2::uuid[]) ORDER BY project_id FOR SHARE`,[input.workspaceId,envelope.projects])
        await client.query(`SELECT project_id FROM public.project_shared_members WHERE user_id=$1
          AND project_id=ANY($2::uuid[]) ORDER BY project_id FOR SHARE`,[input.userId,envelope.projects])
      }
      const current=(await client.query<{allowed:boolean}>('SELECT public.conversation_member_read_allowed($1,$2,$3) AS allowed',
        [input.workspaceId,sessionId,input.userId])).rows[0]?.allowed
      const audience=await resolveGroupAudienceSystem(input,client)
      if (!current || !audience.allowed || maxSensitivity(floor.sensitivity,audience.ceiling.clearance)!==audience.ceiling.clearance
        || audience.ceiling.compartments!==null && floor.compartments.some(label=>!audience.ceiling.compartments?.includes(label))
        || audience.ceiling.projectIds!==null && floor.projectIds.some(project=>!audience.ceiling.projectIds?.includes(project))) {
        await client.query('ROLLBACK'); onRefusal('shared_audience'); return null
      }
    }
    const scope = { workspaceId:input.workspaceId,userId:hasWorkspaceConversationAudience(envelope.visibility) ? null : input.userId,
      assistantId:null,...floor }
    const saved = await addSessionMessage(derivation ? {...message,derivation,derivationTarget:scope} : {...message,scope},client)
    if ((await client.query('SELECT 1 FROM public.conversation_message_quarantine WHERE message_id=$1',[saved.id])).rows.length) {
      await client.query('ROLLBACK'); onRefusal('quarantined'); return null
    }
    await client.query('COMMIT')
    return { message:saved,version:envelope.version }
  } catch(error) {
    await client.query('ROLLBACK')
    if (error instanceof DerivedScopeError || (error as {code?:string}).code==='42501') {
      onRefusal('source_or_write_denied', error)
      return null
    }
    throw error
  } finally { client.release() }
}

async function workflowTelegramRecipientCurrent(input: DeliveryAudienceInput): Promise<boolean> {
  const linked = await query(`SELECT 1 FROM public.linked_identities
    WHERE provider='telegram' AND provider_id=$1 AND user_id=$2`, [input.channelId, input.userId])
  return linked.rowCount === 1
}

/** Use the native transcript writer for native lineage; the legacy system
 * writer cannot certify application-field and session-revision ancestry. */
async function persistWorkflowTelegramDm(input: DeliveryAudienceInput, sessionId: string, text: string, evidence: ScopeEvidence, runId: string, expectedVersion?: string) {
  if (!await workflowTelegramRecipientCurrent(input)) return null
  const [session, assistant, envelope] = await Promise.all([
    readSessionById(sessionId), findAssistantById(input.assistantId), readDeliveryEnvelope(input, sessionId),
  ])
  if (!session || !assistant || !envelope || envelope.visibility !== 'private_by_kind'
    || expectedVersion && envelope.version !== expectedVersion
    || session.anchorKind !== 'none' || session.assistantId !== assistant.id || assistant.workspaceId !== input.workspaceId
    || session.userId !== input.userId || session.channelId !== input.channelId || session.channelType !== 'telegram'
    || policyFor(session).deliveryCeiling.ceiling !== 'owner') return null
  const floor = resolveWriteScope({ evidence })
  if (maxSensitivity(floor.sensitivity, envelope.cap) !== envelope.cap
    || floor.compartments.some(label => !envelope.compartments.includes(label))
    || floor.projectIds.some(project => !envelope.projects.includes(project))) return null
  const live = await resolveLiveAccessCeilingSystem({ userId: input.userId, assistant, session })
  return runWithVerifiedReceiverAccess(live, assistant.id, async () => {
    const { executionContext: execution } = await resolveExecutionContextSystem({
      userId: input.userId, assistant, session, sessionAuthority: session,
      credentialCurrent: async () => await workflowTelegramRecipientCurrent(input)
        && (await readDeliveryEnvelope(input, sessionId))?.version === envelope.version,
      identity: { kind: 'delegated', actorUserId: input.userId, delegationId: runId, parentCeiling: live },
      ownership: { kind: 'workspace', workspaceId: input.workspaceId },
      lifecycle: { sessionId, channelType: 'telegram', channelId: input.channelId, abortSignal: new AbortController().signal },
    })
    const accumulator = new ContextScopeAccumulator(evidence)
    const message = await addSessionMessage({ sessionId, role: 'assistant', content: [{ type: 'text', text }], senderAssistantId: assistant.id,
      derivation: { producer: 'delivery:workflow', sources: evidence.sources ?? [] },
      derivationTarget: { workspaceId: input.workspaceId, userId: input.userId, assistantId: null, ...floor },
      authority: { execution, accumulator },
    })
    return { message, version: envelope.version }
  })
}

function createDelivery(
  options: WorkflowChannelDeliveryOptions,
): (args: Parameters<DeliverToChannel>[0], onPersisted: (rowId: string) => void) => Promise<DeliveryOutcome> {
  return async ({
    workspaceId,
    assistantId,
    userId,
    channelType,
    channelId,
    channelIntegrationId,
    text,
    actions,
    scopeEvidence,
    publication,
    question,
    questionResponse,
    threadRef,
    replyToTrigger,
    destinationBinding,
  }, onPersisted): Promise<DeliveryOutcome> => {
    // Strip any model scaffolding / meta-commentary before it is persisted to
    // the delivery session OR pushed to the channel — a cron-framed turn can
    // echo a "Message body:" planning preamble and a duplicated body (see
    // sanitizeDeliveryText). Idempotent: the core executor already sanitized
    // for the workflow path; this defends every DeliverToChannel caller.
    // Buttons are an optional adapter enhancement, never the only representation.
    // Keep every option in the portable fallback, including on non-interactive channels.
    const deliverable = question ? formatAssistantQuestion(question) : sanitizeDeliveryText(text)
    if (!deliverable) return { status: 'skipped', channelType, reason: 'empty_text' }

    // Web is not a delivery target — drop it (see the file header). The web UI
    // is a pull surface; persisting here would re-introduce the scheduled-job
    // clutter in the user's main chat thread. Doc-maintaining jobs omit
    // `deliver` so they never reach this path; legacy 'web' jobs surface a
    // typed `web_not_a_target` skip so the run-detail page shows the no-op
    // (and the authoring guard steers new workflows away from `web`).
    if (channelType === 'web') return { status: 'skipped', channelType, reason: 'web_not_a_target' }

    // Resolve placeholder routing before the authority check: authorization
    // is always against the exact conversation that will receive the text.
    const targetChannelId = await resolveWorkflowDeliveryChannelId({assistantId, userId, channelType, channelId}, !!replyToTrigger)
    if (!targetChannelId) return { status: 'skipped', channelType, reason: 'no_recipient' }

    let publicationApprovalId: string | undefined
    const authoredPublication = publication && !replyToTrigger && !question && !questionResponse ? publication : undefined
    // Unscoped legacy deliveries have no audience proof to initialize.
    const authorizeAudience: AuthorizeDeliveryAudience = input => (options.authorizeDeliveryAudience
      ?? createDeliveryAudienceAuthorizer({
        integrationStore: options.integrationStore,
        verifyTelegramWorkflowRecipient: authoredPublication ? workflowTelegramRecipientCurrent : undefined,
      }))(input)
    const audienceInput: DeliveryAudienceInput = { workspaceId, assistantId, userId, channelType,
      channelId:targetChannelId,channelIntegrationId,sessionChannelId:workflowDeliverySessionChannelId(channelType,targetChannelId,threadRef),
      recipientType:replyToTrigger?.recipientType,scopeEvidence }
    const refused = { status:'skipped',channelType,reason:'delivery_audience_unverified' } as const
    const bound = destinationBinding ? await resolveWorkflowDeliveryDestination(audienceInput, options.integrationStore,
      {existingOnly:true, replyToTrigger, threadRef}) : undefined
    if (destinationBinding && (!bound || bound.binding !== destinationBinding)) return refused
    // Server-only diagnostics: never log source IDs, output, addresses, or SQL text.
    const reportRefusal = (stage: 'audience' | 'record' | 'pre_dispatch' | 'publication', diagnostic: string | undefined, error?: unknown) => {
      if (publication) console.warn('[workflow-delivery] scoped delivery refused', {
        runId: publication.runId, stepId: publication.stepId, channelType, stage,
        ...(diagnostic ? { diagnostic } : {}), ...deliveryFailureMetadata(error),
      })
    }
    let admittedEvidence = scopeEvidence
    let addressed: { sessionId:string; version:string } | undefined
    const append = async () => {
      if (bound && !await bound.isCurrent()) return false
      const session = bound?.session ?? await deliverySession(audienceInput)
      const nativeDm = conversationAnchorWriteAdmissionActive() && authoredPublication && channelType === 'telegram'
        && /^[1-9]\d*$/.test(targetChannelId) && admittedEvidence?.sources?.length && session.anchorKind !== 'channel'
      const stored = nativeDm && admittedEvidence
        ? await persistWorkflowTelegramDm(audienceInput, session.id, deliverable, admittedEvidence, authoredPublication.runId, bound?.version)
        : await persistDeliveryMessage(audienceInput,session,deliverable,admittedEvidence,
          (diagnostic, error) => reportRefusal('record', diagnostic, error), bound?.version)
      if (!stored) {
        if (nativeDm) reportRefusal('record', 'destination_envelope')
        return false
      }
      onPersisted(stored.message.id)
      if (stored.version!==null) addressed = { sessionId:session.id,version:stored.version }
      return true
    }
    const dispatchAllowed = async () => {
      if (bound && !await bound.isCurrent()) return false
      if (!addressed) return true // predecessor or separately consented external publication
      const current = await authorizeAudience(audienceInput)
      if (!current.allowed) { reportRefusal('pre_dispatch', current.diagnostic, current); return false }
      const unchanged = (await readDeliveryEnvelope(audienceInput,addressed.sessionId))?.version===addressed.version
      if (!unchanged) reportRefusal('pre_dispatch', 'destination_changed')
      return unchanged
    }
    const authorizePublication: AuthorizeWorkflowPublication = options.authorizeWorkflowPublication
      ?? (input => createWorkflowPublicationAuthorizer({ integrationStore: options.integrationStore })(input))
    const publicationInput = publication && !question && !questionResponse && !replyToTrigger
      && channelType === 'telegram' && channelIntegrationId && scopeEvidence !== undefined
      ? { workspaceId, assistantId, userId, channelType, channelId: targetChannelId,
          channelIntegrationId, scopeEvidence, publication } : null
    if (publication && scopeEvidence === undefined) {
      reportRefusal('audience', 'missing_evidence')
      return refused
    }

    // Every unattended producer supplies a trusted snapshot, including the
    // explicit empty/public snapshot. Undefined remains a compatibility path
    // for interactive callers that R3d will bind to their live turn.
    if (scopeEvidence !== undefined) {
      const audience = await authorizeAudience(audienceInput)
      if (!audience.allowed) {
        const consent = publicationInput ? await authorizePublication(publicationInput) : null
        if (consent?.allowed) publicationApprovalId = consent.approvalId
        else {
          reportRefusal('audience', audience.diagnostic, audience)
          return { ...refused, ...(audience.detail ? { detail: audience.detail } : {}) }
        }
      } else admittedEvidence = audience.evidence ?? scopeEvidence
    }

    // Bind every integrated delivery through the same durable capability store.
    // Integration-less transports cannot safely accept actionable questions.
    const store = options.questionStore ?? createChannelQuestionStore()
    const prepareQuestion = async (integrationId: string) => {
      const token = question ? await store.create({
        integrationId, workspaceId, assistantId, userId, channelId: targetChannelId,
        question, response: questionResponse,
        threadRef: channelType === 'slack' || channelType === 'feishu' ? threadRef : undefined,
      }) : undefined
      return {
        token,
        text: deliverable + (token && question ? workflowQuestionReplyHint(token, question, !!questionResponse) : ''),
        actions: actions ?? (token && question && questionResponse ? workflowQuestionActions(token, question) : undefined),
      }
    }
    const attachQuestion = async (token: string | undefined, messageId: string | void) => {
      if (token && messageId) await store.attach(token, messageId)
      if (token && !messageId) throw new Error('Question delivery returned no message ID; replies cannot be bound safely')
    }

    if (replyToTrigger) {
      const recipient = await readWorkflowTriggerRecipient(audienceInput, replyToTrigger, options.integrationStore, options.now?.())
      if (recipient.denied) return { status: 'skipped', channelType, reason: recipient.denied }

      if (!await append()) return refused
      const prepared = await prepareQuestion(recipient.integrationId)
      if (!await dispatchAllowed()) return refused
      const messageId = await createWhatsAppCloudAdapter({
        accessToken: recipient.accessToken,
        phoneNumberId: recipient.phoneNumberId,
        graphApiVersion: recipient.graphApiVersion,
        recipientType: replyToTrigger.recipientType,
      }).sendMessage(targetChannelId, { text: prepared.text, format: 'markdown', actions: prepared.actions })
      await attachQuestion(prepared.token, messageId)
      return {
        status: 'delivered',
        channelType,
        channelId: targetChannelId,
        messageId: messageId || undefined,
      }
    }

    // Ordinary delivery remains DB-first. Publication consent authorizes the
    // provider sink, not a new independently readable transcript. Mixed private
    // sources cannot certify one derived session row; do not drop their lineage
    // to manufacture a copy. The workflow retains the result and original
    // evidence, plus an approval receipt on successful publication.
    if (!publicationApprovalId && !await append()) return refused

    if (channelType === 'telegram') {
      const tokens: Array<{ token: string; integrationId?: string; generation?: number }> = []
      if (options.integrationStore) {
        const integ = channelIntegrationId
          ? await options.integrationStore.getCredentialsForAssistantIntegrationSystem(
              workspaceId,
              assistantId,
              channelIntegrationId,
              'telegram',
              channelId,
            )
          : await options.integrationStore.getCredentialsForAssistantSystem(assistantId, 'telegram')
        const byoToken = integ && (integ.credentials as { bot_token?: string }).bot_token
        if (byoToken) tokens.push({ token: byoToken, integrationId: integ.id, generation: integ.identityGeneration })
      }
      if (!channelIntegrationId && options.defaultTelegramBotToken && (tokens.length === 0 || !question)) {
        tokens.push({ token: options.defaultTelegramBotToken })
      }
      if (tokens.length === 0) return { status: 'skipped', channelType, reason: 'no_integration' }
      // `threadRef` (an earlier delivery's message id) posts this one as a
      // reply; the returned message id lets a later `deliver.thread` step
      // reply under THIS message. See workflow.md → deliver `thread`.
      for (const [index, { token, integrationId, generation }] of tokens.entries()) {
        try {
          if (question && !integrationId) return { status: 'skipped', channelType, reason: 'no_integration' }
          const store = options.questionStore ?? createChannelQuestionStore()
          const questionToken = question && integrationId ? await store.create({
            integrationId, workspaceId, assistantId, userId, channelId, question, response: questionResponse, threadRef,
          }) : undefined
          const send = () => createTelegramAdapter({ token, strictTopic: !!questionToken || !!publicationApprovalId,
            ...(integrationId && generation != null ? { deliveryOrigin: { integrationId, generation } } : {}) }).sendMessage(
            channelId,
            { text: deliverable + (questionToken && question ? workflowQuestionReplyHint(questionToken, question, !!questionResponse) : ''), format: 'markdown',
              actions: actions ?? (questionToken && question && questionResponse ? workflowQuestionActions(questionToken, question) : undefined) },
            threadRef ? { threadTs: threadRef } : undefined,
          )
          let tgMessageId: string | void
          if (publicationApprovalId && publicationInput) {
            // Serialize dispatch with approval/revocation, then revalidate all
            // authority immediately before the provider call inside that boundary.
            const dispatch = options.dispatchWorkflowPublication ?? createWorkflowPublicationDispatcher({ integrationStore: options.integrationStore })
            const result = await dispatch(publicationInput, publicationApprovalId, send)
            if (!result.allowed) { reportRefusal('publication', 'approval_not_current'); return refused }
            tgMessageId = result.messageId
          } else {
            if (!await dispatchAllowed()) return refused
            tgMessageId = await send()
          }
          await attachQuestion(questionToken, tgMessageId)
          return { status: 'delivered', channelType, channelId, messageId: tgMessageId || undefined,
            ...(publicationApprovalId ? { publicationApprovalId } : {}) }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          const canTryNext = index < tokens.length - 1
            && /Telegram API sendMessage:.*chat not found/i.test(message)
          if (!canTryNext) throw err
        }
      }
      throw new Error('Telegram delivery exhausted all configured bots')
    }

    if (channelType === 'slack') {
      if (!options.integrationStore) return { status: 'skipped', channelType, reason: 'no_integration' }
      const integ = channelIntegrationId
        ? await options.integrationStore.getCredentialsForAssistantIntegrationSystem(workspaceId, assistantId, channelIntegrationId, 'slack', channelId)
        : await options.integrationStore.getCredentialsForAssistantSystem(assistantId, 'slack')
      if (!integ) return { status: 'skipped', channelType, reason: 'no_integration' }
      // `threadRef` (an earlier delivery's Slack ts) posts into that thread;
      // the returned ts anchors later `deliver.thread` steps.
      const messageIds: string[] = []
      let attemptedMessages = 0, acknowledgedCalls = 0, failedCalls = 0
      let missingAcknowledgement = false, sendStarted = false, sendCompleted = false
      const receipt = (effect: SlackDeliveryReceipt['effect']): SlackDeliveryReceipt => ({
        channelId, attemptedMessages, messageIds: [...messageIds], effect,
        retrySafe: effect === 'none',
      })
      try {
        const prepared = await prepareQuestion(integ.id)
        const adapter = createSlackAdapter({
          botToken: (integ.credentials as { bot_token: string }).bot_token,
          botUserId: integ.botUserId ?? undefined,
          beforePostMessage: addressed ? async () => {
            if (!await dispatchAllowed()) throw new DeliveryAudienceWithdrawn()
          } : undefined,
          onOutboundAudit: async event => {
            if (event.kind !== 'post_message' || event.channel !== channelId) return
            attemptedMessages++
            if (event.status === 'failed') { failedCalls++; return }
            acknowledgedCalls++
            if (typeof event.externalTs === 'string' && event.externalTs.trim()) {
              if (!messageIds.includes(event.externalTs)) messageIds.push(event.externalTs)
            } else missingAcknowledgement = true
            // Deliberately do not retain event.text, event.error or credentials.
          },
        })
        if (!await dispatchAllowed()) return refused
        sendStarted = true
        const slackTs = await adapter.sendMessage(
          channelId,
          { text: prepared.text, format: 'markdown', actions: prepared.actions },
          threadRef ? { threadTs: threadRef } : undefined,
        )
        if (!slackTs || missingAcknowledgement) throw new Error('slack_acknowledgement_unavailable')
        if (!messageIds.includes(slackTs)) messageIds.push(slackTs)
        attemptedMessages = Math.max(attemptedMessages, messageIds.length)
        sendCompleted = true
        await attachQuestion(prepared.token, slackTs)
        return { status: 'delivered', channelType, channelId, messageId: slackTs, receipt: receipt('complete') }
      } catch (err) {
        const withdrawn = err instanceof DeliveryAudienceWithdrawn
        if (withdrawn && attemptedMessages===0) return refused
        const rejected = isSlackApiError(err) && err.method === 'chat.postMessage'
          && err.httpStatus === undefined && SLACK_NO_EFFECT_REJECTIONS.has(err.code)
          && failedCalls === 1 && !missingAcknowledgement
        const effect = sendCompleted ? 'complete'
          : !sendStarted || rejected && acknowledgedCalls === 0 && attemptedMessages === 1 ? 'none'
            : (rejected || withdrawn && !missingAcknowledgement) && acknowledgedCalls > 0 ? 'partial' : 'unknown'
        const saved = receipt(effect)
        return { status: 'failed', channelType, receipt: saved, error: slackDeliveryFailure(err, saved, threadRef) }
      }
    }

    if (channelType === 'feishu') {
      if (!options.integrationStore) return { status: 'skipped', channelType, reason: 'no_integration' }
      const integ = channelIntegrationId
        ? await options.integrationStore.getCredentialsForAssistantIntegrationSystem(
            workspaceId,
            assistantId,
            channelIntegrationId,
            'feishu',
            channelId,
          )
        : await options.integrationStore.getCredentialsForAssistantSystem(assistantId, 'feishu')
      if (!integ) return { status: 'skipped', channelType, reason: 'no_integration' }
      const credentials = integ.credentials as FeishuCredentials
      const adapter = createFeishuAdapter({
        api: createFeishuApi({
          appId: credentials.app_id,
          appSecret: credentials.app_secret,
          brand: credentials.brand,
        }),
        botOpenId: integ.botUserId ?? undefined,
        config: { replyInThread: integ.config?.replyInThread ?? true },
      })
      const prepared = await prepareQuestion(integ.id)
      if (!await dispatchAllowed()) return refused
      const messageId = await adapter.sendMessage(
        channelId,
        { text: prepared.text, format: 'markdown', actions: prepared.actions },
        threadRef ? { threadTs: threadRef } : undefined,
      )
      await attachQuestion(prepared.token, messageId)
      return { status: 'delivered', channelType, channelId, messageId: messageId || undefined }
    }

    if (channelType === 'msteams') {
      if (!options.integrationStore) return { status: 'skipped', channelType, reason: 'no_integration' }
      const integ = channelIntegrationId
        ? await options.integrationStore.getCredentialsForAssistantIntegrationSystem(workspaceId, assistantId, channelIntegrationId, 'msteams', channelId)
        : await options.integrationStore.getCredentialsForAssistantSystem(assistantId, 'msteams')
      if (!integ) return { status: 'skipped', channelType, reason: 'no_integration' }
      const creds = integ.credentials as { app_id: string; app_password: string; tenant_id: string }
      // Teams proactive delivery needs a serviceUrl — there is no inbound
      // Activity here. Use the last-seen one persisted on the integration config
      // (msteams.md → "Outbound / proactive"); absent it, we cannot reach the
      // conversation yet, so skip rather than fail.
      const serviceUrl = integ.config?.msteamsServiceUrl
      if (!serviceUrl) return { status: 'skipped', channelType, reason: 'no_recipient' }
      const prepared = await prepareQuestion(integ.id)
      if (!await dispatchAllowed()) return refused
      const msgId = await createMsTeamsAdapter({
        appId: creds.app_id,
        appPassword: creds.app_password,
        tenantId: creds.tenant_id,
        serviceUrl,
        botId: integ.botUserId ?? undefined,
      }).sendMessage(channelId, { text: prepared.text, format: 'markdown', actions: prepared.actions })
      await attachQuestion(prepared.token, msgId)
      return { status: 'delivered', channelType, channelId, messageId: msgId || undefined }
    }

    if (channelType === 'custom') {
      if (!options.integrationStore || !options.customChannelStore) {
        return { status: 'skipped', channelType, reason: 'no_integration' }
      }
      // The workspace channel is the delivery "account"; `channelId` here is
      // the peer (conversation) id on the bridged platform. Resolve the
      // channel through the assistant's routing (exact integration when the
      // step pinned one), then enqueue for the bridge.
      const integ = channelIntegrationId
        ? await options.integrationStore.getCredentialsForAssistantIntegrationSystem(
            workspaceId,
            assistantId,
            channelIntegrationId,
            'custom',
            channelId,
          )
        : await options.integrationStore.getCredentialsForAssistantSystem(assistantId, 'custom')
      if (!integ) return { status: 'skipped', channelType, reason: 'no_integration' }
      const workspaceChannelId = integ.channelId
      const enqueue = options.customChannelStore
      const prepared = await prepareQuestion(integ.id)
      if (!await dispatchAllowed()) return refused
      const outboxId = await createCustomAdapter({
        enqueue: (item) => enqueue.enqueue(workspaceChannelId, { type: item.type, peerId: item.peerId, payload: item.payload }),
      }).sendMessage(channelId, {
        text: prepared.text,
        format: 'markdown',
        actions: prepared.actions,
      })
      await attachQuestion(prepared.token, outboxId)
      return { status: 'delivered', channelType, channelId, messageId: outboxId || undefined }
    }

    if (channelType === 'whatsapp') {
      if (!options.waConnectorUrl || !options.waConnectorSecret) {
        return { status: 'skipped', channelType, reason: 'no_integration' }
      }
      if (!targetChannelId.includes('@')) {
        return { status: 'skipped', channelType, reason: 'no_integration' }
      }
      const integ = options.integrationStore && channelIntegrationId
        ? await options.integrationStore.getCredentialsForAssistantIntegrationSystem(
            workspaceId, assistantId, channelIntegrationId, 'whatsapp', targetChannelId)
        : undefined
      // Explicit integration is pinned: never silently deliver through system.
      if ((question || channelIntegrationId) && (!integ || (integ.credentials as { provider?: string }).provider === 'cloud_api' || !integ.channelId)) return { status: 'skipped', channelType, reason: 'no_integration' }
      const prepared = integ ? await prepareQuestion(integ.id) : { text: deliverable, token: undefined, actions }
      if (!await dispatchAllowed()) return refused
      const messageId = await createWhatsAppAdapter({
        connectorUrl: options.waConnectorUrl,
        connectorSecret: options.waConnectorSecret,
        connectionId: integ?.channelId ?? 'system',
      }).sendMessage(targetChannelId, { text: prepared.text, format: 'plain', actions: prepared.actions })
      await attachQuestion(prepared.token, messageId)
      return { status: 'delivered', channelType, channelId: targetChannelId, messageId: messageId || undefined }
    }

    return { status: 'skipped', channelType, reason: 'no_integration' }
  }
}
