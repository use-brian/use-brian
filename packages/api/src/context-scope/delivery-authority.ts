import type { PoolClient } from 'pg'
import { createHash } from 'node:crypto'
import { withRLSTransaction, type query } from '../db/client.js'
import { runWithVerifiedReceiverAccess } from '../db/agent-access-context.js'
/** Current destination-audience authorization for restricted output. [COMP:api/delivery-authority] */
import type { DeliveryAudienceDenialDetail } from '@use-brian/core/workflow/executor.js'
import {
  intersectAccessCeilings,
  type AccessCeiling,
} from '@use-brian/agent-runtime/security/access-ceiling.js'
import { ContextScopeAccumulator, type ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import { canRead, isSensitivity, maxSensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import { parseTopicChannelId } from '@use-brian/channels'
import { getGroupAudienceBindingsSystem, recoveredTelegramInputAt, type ChannelIntegrationStore, type DeliveryAudienceBinding } from '../db/channel-integrations.js'
import { findSessionByChannel, readSessionById, type Session } from '../db/sessions.js'
import { providerChannelIdFromSession } from '../db/session-channel-id.js'
import { policyFor } from '../session-kind.js'
import { findAssistantById } from '../db/users.js'
import { getWorkspaceRoleSystem } from '../db/workspace-store.js'
import { projectRoomAudienceCeiling, resolveLiveAccessCeilingSystem, type TurnScopeBinding } from './resolve-turn-scope.js'
import { scopeEvidenceFailureOf, validateAudienceScopeEvidence, type ScopeEvidenceFailure } from './caller-evidence.js'
import { roomAudienceCeiling } from '../routes/_room-binding.js'
import { isWebTransport } from '../session-kind.js'
import { isWechatRecipientCurrentSystem } from '../db/channel-identity-bindings.js'
import { deliveryFailureMetadata, isAudienceScopeRestriction, projectDeliveryFailureMetadata, type DeliveryFailureMetadata } from './delivery-failure.js'

export type DeliveryAudienceInput = {
  workspaceId: string
  assistantId: string
  userId: string
  channelType: string
  channelId: string
  /**
   * The session key when it differs from the chat: a thread-scoped channel
   * session (`<chat>:thread:<root>`, Feishu / Slack reply-in-thread). The
   * recipient's personal session lives under THIS id, so the individual-DM
   * lookup must use it; looking under the bare chat finds no session (or an
   * older one owned by someone else) and judges the member as anonymous.
   * Bindings stay keyed by `channelId`.
   */
  sessionChannelId?: string
  channelIntegrationId?: string
  sessionId?: string
  recipientType?: 'individual' | 'group'
  /**
   * How the recipient was resolved for this turn. A guest (channel DM from a
   * non-member, public API / share-link visitor) is `external`; a published
   * full-scope lane is `assistant`. Default `member`. Judging a guest as a
   * member refuses every turn, because the strict member lookup can never
   * find them.
   */
  recipientMode?: 'member' | 'external' | 'assistant'
  /**
   * Set ONLY by a live channel turn in a group, where `userId` is the human
   * who just spoke there through their own linked provider account (the same
   * Telegram account connected to their Brian account). A workspace member
   * speaking in an approved group may receive their own personal context in
   * the reply: who else is in that group was chosen by the owner or admin who
   * added the bot, not a reason to refuse.
   * Workflows, relays and replays never set it, so they stay at the binding.
   */
  groupSpeaker?: boolean
  scopeEvidence?: ScopeEvidence
}

/**
 * Why a destination was refused, for choosing the user-facing explanation.
 * Deliberately coarse: it never names the Team, Project or clearance that
 * failed, so a refusal cannot become an existence oracle.
 */

/**
 * The exact rule that refused, for logs and analytics only. Unlike `detail`
 * it may be fine-grained, because it never reaches the model or the client;
 * without it every refusal reads the same and the incident behind it cannot
 * be told from a policy decision or a database timeout.
 */
export type DeliveryAudienceDiagnostic =
  | ScopeEvidenceFailure
  | 'session_missing'
  | 'session_assistant_missing'
  | 'session_not_owner'
  | 'member_not_found'
  | 'member_ceiling_error'
  | 'binding_audience_mismatch'
  | 'binding_expired'
  | 'binding_approver_not_admin'
  | 'binding_recipient_conflict'
  | 'no_binding_ceiling'
  | 'wechat_recipient_unbound'

type Denial = DeliveryFailureMetadata & {
  allowed: false
  reason: 'delivery_audience_unverified'
  detail?: DeliveryAudienceDenialDetail
  diagnostic?: DeliveryAudienceDiagnostic
}

export type DeliveryAudienceDecision =
  | { allowed: true; evidence: ScopeEvidence }
  | Denial

export type DeliveryAudienceEnvelopeDecision =
  | {
      allowed: true
      ceiling: AccessCeiling
      /** Shared scope for incoming Telegram text under an explicit or recovered input policy. */
      inputCeiling?: AccessCeiling
      /** Latest applicable approval, in milliseconds since the epoch. */
      inputApprovedAt?: number
      /** Fingerprint of the applicable approved bindings, for in-flight rechecks. */
      bindingRevision?: string
      source: 'member' | 'binding' | 'public'
    }
  | Denial

export type AuthorizeDeliveryAudience = (
  input: DeliveryAudienceInput,
) => Promise<DeliveryAudienceDecision>

export type ResolveDeliveryAudienceEnvelope = (
  input: DeliveryAudienceInput,
) => Promise<DeliveryAudienceEnvelopeDecision>

export class DeliveryAudienceUnverifiedError extends Error {
  readonly reason = 'delivery_audience_unverified'
  readonly retrySafe = false
  readonly detail: DeliveryAudienceDenialDetail | undefined
  /** Internal only; see `DeliveryAudienceDiagnostic`. */
  readonly diagnostic: DeliveryAudienceDiagnostic | undefined
  readonly verificationPhase: DeliveryFailureMetadata['verificationPhase']
  readonly verificationSqlstateClass: DeliveryFailureMetadata['verificationSqlstateClass']
  constructor(detail?: DeliveryAudienceDenialDetail, diagnostic?: DeliveryAudienceDiagnostic, failure?: unknown) {
    super('The current destination is not authorized for this response.')
    this.name = 'DeliveryAudienceUnverifiedError'
    this.detail = detail
    this.diagnostic = diagnostic
    const metadata = projectDeliveryFailureMetadata(this, failure)
    this.verificationPhase = metadata.verificationPhase
    this.verificationSqlstateClass = metadata.verificationSqlstateClass
  }
}

export function isDeliveryAudienceUnverifiedError(
  error: unknown,
): error is DeliveryAudienceUnverifiedError {
  return typeof error === 'object' && error !== null
    && (error as { reason?: unknown }).reason === 'delivery_audience_unverified'
}

/** Consume a positive proof only while it still covers the complete scope. */
export async function admitCurrentDeliveryEvidence(
  accumulator: ContextScopeAccumulator,
  prove: (evidence: ScopeEvidence) => Promise<ScopeEvidence>,
  onStable?: () => void,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const snapshot = accumulator.evidence
    const fingerprint = JSON.stringify(snapshot)
    const { sensitivity, compartments, projectIds } = await prove(snapshot)
    const current = accumulator.evidence
    const stable = JSON.stringify(current) === fingerprint
    if (!stable) {
      // The accumulator appends new roots in read order. A native re-read can
      // also replace an existing version, which cannot stand in for the old one.
      const previous = snapshot.sources ?? []
      const sources = current.sources ?? []
      if (attempt > 0 || sources.length <= previous.length
        || previous.some((source, index) => JSON.stringify(source) !== JSON.stringify(sources[index]))) {
        throw new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable', { verificationPhase: 'delivery_evidence_stability' })
      }
    }
    // Keep every higher label observed by either proof. The next candidate
    // comes from the live accumulator and includes the newly enrolled roots.
    accumulator.note({ sensitivity, compartments, projectIds })
    if (stable) {
      onStable?.()
      return
    }
  }
}

type Dependencies = {
  integrationStore?: ChannelIntegrationStore
  now?: () => number
  findAssistant?: typeof findAssistantById
  findSession?: typeof readSessionById
  findChannelSession?: typeof findSessionByChannel
  getWorkspaceRole?: typeof getWorkspaceRoleSystem
  resolveLiveAccess?: typeof resolveLiveAccessCeilingSystem
  validateEvidence?: typeof validateAudienceScopeEvidence
  /** The workflow sender must confirm the live Telegram identity for scoped DMs. */
  verifyTelegramWorkflowRecipient?: (input: DeliveryAudienceInput) => Promise<boolean>
  /** A workflow-created record cannot establish that its user owns a provider address. */
  verifyStoredWorkflowRecipient?: (input: DeliveryAudienceInput, session: Session) => Promise<boolean>
  isWechatRecipientCurrent?: typeof isWechatRecipientCurrentSystem
}

function denial(detail?: DeliveryAudienceDenialDetail, diagnostic?: DeliveryAudienceDiagnostic, failure?: unknown): Denial {
  return projectDeliveryFailureMetadata({
    allowed: false,
    reason: 'delivery_audience_unverified',
    ...(detail ? { detail } : {}),
    ...(diagnostic ? { diagnostic } : {}),
  } as const, failure)
}

function denied(detail?: DeliveryAudienceDenialDetail, diagnostic?: DeliveryAudienceDiagnostic, failure?: unknown): DeliveryAudienceDecision {
  return denial(detail, diagnostic, failure)
}

function envelopeDenied(detail?: DeliveryAudienceDenialDetail, diagnostic?: DeliveryAudienceDiagnostic): DeliveryAudienceEnvelopeDecision {
  return denial(detail, diagnostic)
}

/** Stored workflows may lack a provider event. Infer only known address formats. */
export function externalAudienceType({ channelType, channelId, recipientType }: DeliveryAudienceInput): 'individual' | 'group' | null {
  if (recipientType) return recipientType
  const bare = parseTopicChannelId(channelId).chatId
  if (channelType === 'telegram') return bare.startsWith('-') ? 'group' : 'individual'
  if (channelType === 'slack') return bare.startsWith('D') ? 'individual' : /^[CG]/.test(bare) ? 'group' : null
  if (channelType === 'whatsapp') {
    if (bare.endsWith('@g.us')) return 'group'
    if (bare.endsWith('@s.whatsapp.net') || /^\+?\d{8,15}$/.test(bare)) return 'individual'
  }
  return null
}

export function bindingCeiling(
  workspaceId: string,
  binding: DeliveryAudienceBinding,
): AccessCeiling {
  // Company-wide is an explicit universe (null), never the empty arrays:
  // `[]` means General only, which withholds every unbounded connector.
  // A stored entry that somehow carries both fails narrow to its lists; only
  // a group-wide entry (no recipient) may be company-wide.
  const companyWide = binding.companyWide === true
    && binding.compartments.length === 0
    && binding.projectIds.length === 0
    && !binding.recipientUserId
  return {
    workspaceId,
    userId: binding.recipientUserId ?? '',
    clearance: binding.clearance,
    compartments: companyWide ? null : [...binding.compartments],
    mutationCompartments: companyWide ? null : [...binding.compartments],
    projectIds: companyWide ? null : [...binding.projectIds],
    visibilityAssistantIds: null,
  }
}

type CeilingResult =
  | { ceiling: AccessCeiling; diagnostic?: undefined }
  | { ceiling: null; diagnostic: DeliveryAudienceDiagnostic }

/**
 * A workspace member as a RECIPIENT. Labels (clearance, Teams, Projects) stay
 * capped by the answering assistant, whose reads produced the evidence; the
 * assistant-visibility axis is dropped because assistants are readers, not
 * audiences. A member receiving on their own screen, DM, or an approved
 * group they are speaking in may see any of their assistants' rows (decision D2). Consults keep the
 * axis: there the receiver IS an assistant (`validateCallerScopeEvidence`).
 */
async function memberCeiling(
  workspaceId: string,
  assistantId: string,
  userId: string,
  deps: Required<Pick<Dependencies, 'findAssistant' | 'resolveLiveAccess'>>,
  mode: DeliveryAudienceInput['recipientMode'] = 'member',
  session?: TurnScopeBinding,
): Promise<CeilingResult> {
  const assistant = await deps.findAssistant(assistantId)
  if (!assistant || (assistant.workspaceId ?? '') !== workspaceId) {
    return { ceiling: null, diagnostic: 'session_assistant_missing' }
  }
  try {
    const ceiling = await deps.resolveLiveAccess({ userId, assistant, workspaceId, memberMode: mode,
      ...(session ? { session } : {}),
    })
    return { ceiling: { ...ceiling, visibilityAssistantIds: null } }
  } catch (error) {
    // A lost membership and a failed lookup both refuse, but only one of them
    // is a policy answer. Keep the cause in the log, never in the response.
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'context_not_available' || (error as Error)?.message === 'authority_unavailable') {
      return { ceiling: null, diagnostic: 'member_not_found' }
    }
    console.warn('[delivery-authority] member ceiling lookup failed:', (error as Error)?.message ?? error)
    return { ceiling: null, diagnostic: 'member_ceiling_error' }
  }
}

async function validate(
  evidence: ScopeEvidence,
  ceiling: AccessCeiling,
  validateEvidence: typeof validateAudienceScopeEvidence,
): Promise<DeliveryAudienceDecision> {
  try {
    return { allowed: true, evidence: await validateEvidence(evidence, ceiling) }
  } catch (error) {
    const diagnostic = scopeEvidenceFailureOf(error) ?? 'verification_error'
    if (diagnostic === 'verification_error') {
      console.warn('[delivery-authority] evidence verification failed:', diagnostic, deliveryFailureMetadata(error))
    }
    return denied(undefined, diagnostic, error)
  }
}

async function integrationForTarget(
  input: DeliveryAudienceInput,
  store: ChannelIntegrationStore | undefined,
) {
  if (!store) return null
  return input.channelIntegrationId
    ? store.getCredentialsForAssistantIntegrationSystem(
        input.workspaceId,
        input.assistantId,
        input.channelIntegrationId,
        input.channelType,
        input.channelId,
      )
    : store.getCredentialsForAssistantSystem(input.assistantId, input.channelType)
}

function resolvedDependencies(dependencies: Dependencies) {
  return {
    now: dependencies.now ?? Date.now,
    findAssistant: dependencies.findAssistant ?? findAssistantById,
    findSession: dependencies.findSession ?? readSessionById,
    findChannelSession: dependencies.findChannelSession ?? findSessionByChannel,
    getWorkspaceRole: dependencies.getWorkspaceRole ?? getWorkspaceRoleSystem,
    resolveLiveAccess: dependencies.resolveLiveAccess ?? resolveLiveAccessCeilingSystem,
    validateEvidence: dependencies.validateEvidence ?? validateAudienceScopeEvidence,
    verifyStoredWorkflowRecipient: dependencies.verifyStoredWorkflowRecipient,
    isWechatRecipientCurrent: dependencies.isWechatRecipientCurrent ?? isWechatRecipientCurrentSystem,
    integrationStore: dependencies.integrationStore,
  }
}

async function resolveEnvelope(
  input: DeliveryAudienceInput,
  deps: ReturnType<typeof resolvedDependencies>,
): Promise<DeliveryAudienceEnvelopeDecision> {
  if (isWebTransport(input.channelType)) {
    const member = await memberCeiling(input.workspaceId, input.assistantId, input.userId, deps, input.recipientMode)
    return member.ceiling
      ? { allowed: true, ceiling: member.ceiling, source: 'member' }
      : envelopeDenied(undefined, member.diagnostic)
  }

  // WeChat: the recipient is authorized only as the exact QR-bound sender of
  // a current binding for this account, named by the session key. This runs
  // BEFORE the session shortcut below, so an old private session (a raw peer
  // id, or a binding version that has since been revoked or re-paired) can
  // never authorize delivery, whatever the evidence says - even none.
  // See scoped-context.md → "Channel credential receipts".
  if (input.channelType === 'wechat') {
    let current = false
    try {
      current = await deps.isWechatRecipientCurrent({
        workspaceId: input.workspaceId,
        accountId: input.userId,
        peerId: input.channelId,
        sessionChannelId: input.sessionChannelId,
        channelIntegrationId: input.channelIntegrationId,
      })
    } catch (error) {
      console.warn('[delivery-authority] wechat recipient check failed:', (error as Error)?.message ?? error)
    }
    if (!current) return envelopeDenied(undefined, 'wechat_recipient_unbound')
    const member = await memberCeiling(input.workspaceId, input.assistantId, input.userId, deps, input.recipientMode)
    return member.ceiling
      ? { allowed: true, ceiling: member.ceiling, source: 'member' }
      : envelopeDenied(undefined, member.diagnostic)
  }

  const inferredType = externalAudienceType(input)
  const loadBindings = async () => {
    const integration = await integrationForTarget(input, deps.integrationStore)
    const addressedGroup = inferredType==='group' && input.sessionChannelId
      && providerChannelIdFromSession(input.channelType,input.sessionChannelId)===input.channelId
      ? input.sessionChannelId : input.channelId
    const parent = parseTopicChannelId(providerChannelIdFromSession(input.channelType,addressedGroup)).chatId
    const candidates = integration && inferredType === 'group' && deps.integrationStore?.getGroupAudienceBindingsSystem
      ? await deps.integrationStore.getGroupAudienceBindingsSystem(input.workspaceId, input.channelType, addressedGroup, input)
      : integration?.config?.deliveryAudienceBindings
    return candidates?.filter(candidate => candidate.version === 1
      && (candidate.channelId === addressedGroup || candidate.channelId === parent)) ?? []
  }
  // An explicit workflow approval remains the authority as the first output
  // creates its record. A new row cannot replace the approved recipient.
  const workflowBindings = deps.verifyStoredWorkflowRecipient && inferredType === 'individual' ? await loadBindings() : undefined
  if (workflowBindings?.length) return resolveApprovedBindings(input, deps, workflowBindings)
  if (inferredType === 'individual') {
    const personalSession = await deps.findChannelSession({
      assistantId: input.assistantId,
      userId: input.userId,
      channelType: input.channelType,
      channelId: input.sessionChannelId ?? input.channelId,
    })
    if (personalSession && (!personalSession.workspaceId || personalSession.workspaceId === input.workspaceId)
      && policyFor(personalSession).deliveryCeiling.ceiling === 'owner'
      && (!deps.verifyStoredWorkflowRecipient || await deps.verifyStoredWorkflowRecipient(input, personalSession))) {
      const member = await memberCeiling(input.workspaceId, input.assistantId, input.userId, deps, input.recipientMode, personalSession)
      if (member.ceiling) return { allowed: true, ceiling: member.ceiling, source: 'member' }
    }
  }

  return resolveApprovedBindings(input, deps, workflowBindings ?? await loadBindings())
}

/** Shared with room admission: never derive the group audience from a bot. */
export async function resolveGroupAudienceSystem(
  input: DeliveryAudienceInput,
  client?: Pick<PoolClient, 'query'>,
  options?: { lockApproval: true },
): Promise<DeliveryAudienceEnvelopeDecision> {
  if (options?.lockApproval) {
    // A single workspace epoch covers config changes, new installations and
    // revocations, including approvals absent at the start of the transaction.
    if (!client || input.channelType !== 'telegram') return envelopeDenied(undefined, 'verification_error')
    const locked = await client.query(
      'SELECT revision FROM public.telegram_recording_authority_epochs WHERE workspace_id=$1 FOR SHARE NOWAIT',
      [input.workspaceId],
    )
    if (!locked.rows.length) return envelopeDenied(undefined, 'verification_error')
  }
  const execute: typeof query | undefined = client ? (sql, values) => client.query(sql, values) : undefined
  const bindings = await getGroupAudienceBindingsSystem(input.workspaceId, input.channelType, input.channelId, input, execute)
  const deps = resolvedDependencies(client ? { getWorkspaceRole: async (userId, workspaceId) =>
    (await client.query<{ role: 'owner' | 'admin' | 'member' }>(
      `SELECT role FROM workspace_members WHERE workspace_id=$1 AND user_id=$2${options?.lockApproval ? ' FOR SHARE NOWAIT' : ''}`,
      [workspaceId, userId],
    )).rows[0]?.role ?? null } : {})
  return resolveApprovedBindings({ ...input, recipientType: 'group', groupSpeaker: false }, deps, bindings)
}

async function resolveApprovedBindings(input: DeliveryAudienceInput, deps: ReturnType<typeof resolvedDependencies>, bindings: DeliveryAudienceBinding[]): Promise<DeliveryAudienceEnvelopeDecision> {
  const inferredType = externalAudienceType(input)
  if (bindings.length === 0) {
    return {
      allowed: true,
      source: 'public',
      ceiling: {
        workspaceId: input.workspaceId,
        // This is an anonymous recipient. Keeping the actor empty is how the
        // final evidence check rejects personal rows even when the sender is a
        // workspace member.
        userId: '',
        clearance: 'public',
        compartments: [],
        mutationCompartments: [],
        projectIds: [],
        visibilityAssistantIds: null,
      },
    }
  }
  let ceiling: AccessCeiling | null = null
  for (const binding of bindings) {
    if (inferredType && binding.audienceType !== inferredType) return envelopeDenied(undefined, 'binding_audience_mismatch')
    if (binding.inputClearance !== undefined && (
      input.channelType !== 'telegram' || binding.audienceType !== 'group' || !binding.channelId.startsWith('-')
      || !isSensitivity(binding.inputClearance) || !canRead(binding.clearance, binding.inputClearance)
    )) return envelopeDenied(undefined, 'binding_audience_mismatch')
    if (binding.expiresAt) {
      const expiresAt = Date.parse(binding.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= deps.now()) return envelopeDenied(undefined, 'binding_expired')
    }
    const approverRole = await deps.getWorkspaceRole(binding.approvedByUserId, input.workspaceId)
    if (approverRole !== 'owner' && approverRole !== 'admin') return envelopeDenied(undefined, 'binding_approver_not_admin')

    let candidate = bindingCeiling(input.workspaceId, binding)
    if (binding.recipientUserId) {
      if (binding.audienceType !== 'individual') return envelopeDenied(undefined, 'binding_audience_mismatch')
      const current = await memberCeiling(
        input.workspaceId,
        input.assistantId,
        binding.recipientUserId,
        deps,
      )
      if (!current.ceiling) return envelopeDenied(undefined, current.diagnostic)
      candidate = intersectAccessCeilings(candidate, current.ceiling)
    }
    // A topic may inherit its parent-chat cap, but neither array order nor a
    // duplicate entry may widen it. Every applicable envelope participates.
    if (ceiling && ceiling.userId !== candidate.userId) return envelopeDenied(undefined, 'binding_recipient_conflict')
    ceiling = ceiling ? intersectAccessCeilings(ceiling, candidate) : candidate
  }
  if (!ceiling) return envelopeDenied(undefined, 'no_binding_ceiling')
  const revisions = bindings.map(binding => JSON.stringify([binding.version, binding.channelId, binding.audienceType,
    binding.clearance, binding.inputClearance, [...binding.compartments].sort(), [...binding.projectIds].sort(),
    binding.companyWide ?? false, binding.recipientUserId, binding.expiresAt, binding.approvedByUserId, binding.approvedAt])).sort()
  const bindingRevision = createHash('sha256').update(JSON.stringify(revisions)).digest('hex')
  if (inferredType === 'group' && !ceiling.userId) {
    // Every bot sees the same provider message. A lower input tier on one
    // approval cannot relax the sensitivity required by another approval.
    let inputScope
    if (bindings.some((binding) => binding.inputClearance !== undefined)) {
      const inputApprovedAt = Math.max(...bindings.map((binding) => Date.parse(binding.approvedAt)))
      if (!Number.isFinite(inputApprovedAt)) return envelopeDenied(undefined, 'binding_audience_mismatch')
      const clearance = maxSensitivity(...bindings.map((binding) => binding.inputClearance ?? binding.clearance))
      inputScope = { inputCeiling: { ...ceiling, clearance }, inputApprovedAt }
    }
    if (!inputScope && input.channelType === 'telegram' && ceiling.clearance === 'confidential'
      && bindings.every(binding => Number.isFinite(binding[recoveredTelegramInputAt]))) {
      // The store attests the complete original approval set, assistant,
      // installation and exact provider address. The activation time excludes
      // old deliveries, even when first observed after the upgrade.
      const inputApprovedAt = Math.max(...bindings.map(binding => binding[recoveredTelegramInputAt]!))
      inputScope = { inputCeiling: { ...ceiling, clearance: 'internal' as const }, inputApprovedAt }
    }
    const speaker = await groupSpeakerCeiling(input, ceiling, deps)
    return { allowed: true, ceiling: speaker ?? ceiling, ...inputScope, source: 'binding', bindingRevision }
  }
  return { allowed: true, ceiling, source: 'binding', bindingRevision }
}

/**
 * A workspace member speaking in an approved group, through their own linked
 * account, gets their own personal context, still capped by the group's
 * approved labels and their own live access. Their role does not matter: the
 * group's audience was chosen by the owner or admin who added the bot, and
 * everyone in it reads every reply whoever asks. Guests stay at the shared
 * binding, which reads only unowned rows. A failed lookup (including a sender
 * who is not a member) degrades to that shared ceiling rather than refusing.
 */
async function groupSpeakerCeiling(
  input: DeliveryAudienceInput,
  shared: AccessCeiling,
  deps: ReturnType<typeof resolvedDependencies>,
): Promise<AccessCeiling | null> {
  if (!input.groupSpeaker || !input.userId || (input.recipientMode ?? 'member') !== 'member') return null
  const member = await memberCeiling(input.workspaceId, input.assistantId, input.userId, deps)
  if (!member.ceiling) {
    console.warn('[delivery-authority] group speaker kept at the shared ceiling:', member.diagnostic)
    return null
  }
  return intersectAccessCeilings({ ...shared, userId: input.userId }, member.ceiling)
}

/** Resolve the current recipient ceiling before prompt/tool assembly. */
export function createDeliveryAudienceEnvelopeResolver(
  dependencies: Dependencies = {},
): ResolveDeliveryAudienceEnvelope {
  const deps = resolvedDependencies(dependencies)
  return (input) => resolveEnvelope(input, deps)
}

/** Only the room's exact, live Project member grant may represent its anonymous recipient. */
export function sharedProjectRecipientGrant(ceiling: AccessCeiling, session: Pick<Session, 'contextProjectId' | 'contextGroupId' | 'contextCompartments'>) {
  const project = session.contextProjectId
  if (!project || session.contextGroupId || session.contextCompartments?.length !== 1
    || session.contextCompartments[0] !== `project:${project}`) return undefined
  const grant = projectRoomAudienceCeiling(ceiling, { ...session, effectiveClearance: ceiling.clearance }).departmentRead
  return grant?.projects?.[project] === 'member' ? { ...grant, userId: '' } : undefined
}

/**
 * Resolve and validate the audience immediately before output persistence/send.
 * The returned denial is intentionally opaque: hidden Team/Project names never
 * become an existence oracle in a delivery error.
 */
export function createDeliveryAudienceAuthorizer(dependencies: Dependencies = {}): AuthorizeDeliveryAudience {
  const deps = resolvedDependencies(dependencies)

  return async (input) => {
    const evidence = input.scopeEvidence ?? {}

    // An explicit origin session is an independent sink. Authorize it even
    // when the same relay also pushes to an external provider conversation.
    if (input.sessionId) {
      const session = await deps.findSession(input.sessionId)
      if (!session) return denied(undefined, 'session_missing')
      const owner = await deps.findAssistant(session.assistantId)
      if (!owner || (owner.workspaceId ?? '') !== input.workspaceId) {
        return denied(undefined, 'session_assistant_missing')
      }
      let ceiling: AccessCeiling
      if (policyFor(session).deliveryCeiling.ceiling === 'audience') {
        ceiling = roomAudienceCeiling(input.workspaceId, session)
        const projectId = session.contextProjectId
        if (session.contextCompartments?.some(label => label.startsWith('project:'))) {
          // A stored Project label is a sink restriction, never admission.
          // Resolve the original (person, answering assistant) pair afresh,
          // then retain only the exact room Project and no Departments.
          if (!projectId || session.contextGroupId || session.contextCompartments.length !== 1
            || session.contextCompartments[0] !== `project:${projectId}`) return denied(undefined, 'projects')
          const member = await memberCeiling(input.workspaceId, input.assistantId, input.userId, deps, input.recipientMode)
          if (!member.ceiling) return denied(undefined, member.diagnostic)
          const grant = sharedProjectRecipientGrant({ ...member.ceiling, clearance: ceiling.clearance }, session)
          // Owner oversight reads do not authorize speaking into the room;
          // both live roster edges must still admit this pair as a member.
          if (!grant) return denied(undefined, 'projects')
          // Anonymous destination metadata only, not a replacement SQL actor
          // or a reusable principal grant. Source proofs retain the invocation.
          ceiling = { ...ceiling, departmentRead: grant }
        }
      } else {
        if (session.userId !== input.userId) return denied(undefined, 'session_not_owner')
        // An owner's personal thread (decision D2): its audience is the owner,
        // resolved through the ANSWERING assistant, which on the doc dock may
        // differ from the session's bound one.
        const member = await memberCeiling(input.workspaceId, input.assistantId, session.userId, deps, input.recipientMode)
        if (!member.ceiling) return denied(undefined, member.diagnostic)
        ceiling = member.ceiling
      }
      const sink = await validate(evidence, ceiling, deps.validateEvidence)
      if (!sink.allowed) return denied(undefined, sink.diagnostic, sink)
    }

    const envelope = await resolveEnvelope(input, deps)
    if (!envelope.allowed) return denied(envelope.detail, envelope.diagnostic, envelope)
    const verifyRecipient = dependencies.verifyTelegramWorkflowRecipient
    const verify = verifyRecipient && envelope.source === 'member'
      && input.channelType === 'telegram' && /^[1-9]\d*$/.test(input.channelId) && !input.sessionChannelId
      ? async (value: ScopeEvidence, ceiling: AccessCeiling) => {
          if (!value.sources?.length) return deps.validateEvidence(value, ceiling)
          if (!await verifyRecipient(input)) throw new DeliveryAudienceUnverifiedError(undefined, 'source_unverifiable')
          const assistant = await deps.findAssistant(input.assistantId)
          if (!assistant || assistant.workspaceId !== input.workspaceId) throw new DeliveryAudienceUnverifiedError()
          // The recipient ceiling decides what can be delivered. SQL replays
          // the source queries under the assistant's own visibility instead.
          const access = { ...ceiling, visibilityAssistantIds: assistant.kind === 'primary' ? null : [assistant.id] }
          return runWithVerifiedReceiverAccess(access, assistant.id, () => withRLSTransaction(ceiling.userId,
            client => deps.validateEvidence(value, ceiling, client), assistant.id))
        }
      : deps.validateEvidence
    const decision = await validate(evidence, envelope.ceiling, verify)
    if (decision.allowed) return decision
    const detail = isAudienceScopeRestriction(decision.diagnostic)
      ? envelope.source === 'public' ? 'unbound' : 'evidence_exceeds_audience'
      : undefined
    return denied(detail, decision.diagnostic, decision)
  }
}

/** Capture the origin session and transport constraints of an interactive reply.
 * A new destination, relay or workflow must establish its own permission. */
export async function pinOriginalReplyRecipients(
  input: Omit<DeliveryAudienceInput, 'scopeEvidence'>,
  dependencies: Omit<Dependencies, 'verifyTelegramWorkflowRecipient'> = {},
): Promise<(evidence: ScopeEvidence) => Promise<ScopeEvidence>> {
  const recipients: AccessCeiling[] = []
  const decision = await createDeliveryAudienceAuthorizer({
    ...dependencies,
    validateEvidence: async (empty, ceiling) => {
      recipients.push(structuredClone(ceiling))
      return empty
    },
  })({ ...structuredClone(input), scopeEvidence: {} })
  if (!decision.allowed) throw new DeliveryAudienceUnverifiedError(decision.detail, decision.diagnostic, decision)
  if (!recipients.length) throw new DeliveryAudienceUnverifiedError(undefined, 'verification_error')
  const validateEvidence = dependencies.validateEvidence ?? validateAudienceScopeEvidence
  return async evidence => {
    const result = new ContextScopeAccumulator(evidence)
    for (const recipient of recipients) {
      const proof = await validate(result.evidence, recipient, validateEvidence)
      if (!proof.allowed) throw new DeliveryAudienceUnverifiedError(proof.detail, proof.diagnostic, proof)
      result.note(proof.evidence)
    }
    return result.evidence
  }
}
