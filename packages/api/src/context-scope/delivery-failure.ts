/** Fixed internal diagnostics and coarse copy classification. [COMP:api/delivery-authority] */
import { SOURCE_ACTIONS, SourceProtocolError, type SourceAction } from '@use-brian/brian-app/connector'

const sourcePhases = ['source_prepare', 'source_pin', 'source_freshness'] as const
const phases = ['native_proof', 'ancestry', 'anonymous_field_proof', 'current_source', 'ancestry_recheck', 'delivery_evidence_stability',
  'retained_context', 'conversation_history_capture', 'prompt_memory_metadata', 'prompt_memory_capture', 'prompt_memory_projection', 'pool_checkout',
  'tool_catalog', 'capability_grants',
  ...sourcePhases] as const
export type DeliveryVerificationPhase = typeof phases[number]
export type DeliveryFailureMetadata = {
  verificationPhase?: DeliveryVerificationPhase
  verificationSqlstateClass?: string
  sourceProtocolCode?: SourceProtocolError['code']
  sourceVerificationAction?: SourceAction
}

const protocolCodes = {
  source_access_denied: true,
  source_protocol_invalid: true,
  source_unavailable: true,
  source_effect_uncertain: true,
} satisfies Record<SourceProtocolError['code'], true>

type SourcePhase = typeof sourcePhases[number]
const sourceFailures = new WeakMap<object, { phase?: SourcePhase; action?: SourceAction; code?: SourceProtocolError['code'] }>()
const readVerificationFailures = new WeakMap<object, ContextVerificationUnavailableError>()

/** Preserve the original error and its privately held cause across source boundaries. */
export function recordSourceVerificationFailure(error: unknown, phase: SourcePhase, action: SourceAction): void {
  if (error instanceof Error && sourcePhases.includes(phase) && SOURCE_ACTIONS.includes(action) && !sourceFailures.has(error)) {
    sourceFailures.set(error, { phase, action })
  }
}

// Only recognized PostgreSQL codes contribute their class. Never retain SQL,
// vendor prose, relation names, source identities or arbitrary error properties.
const sqlstates = new Set([
  '08000', '08001', '08003', '08004', '08006', '08007', '08P01',
  '22023', '22P02', '40001', '40P01', '42501',
  '53000', '53100', '53200', '53300', '53400', '54000', '54001', '54011',
  '55000', '55006', '55P03', '57014', '57P01', '57P02', '57P03',
  '58000', '58030', 'XX000', 'XX001', 'XX002',
])
const sqlstateClasses = new Set([...sqlstates].map(code => code.slice(0, 2)))

/** Bounded, cycle-safe extraction; unknown metadata is absent, never guessed. */
export function deliveryFailureMetadata(error: unknown, phase?: DeliveryVerificationPhase): DeliveryFailureMetadata {
  const metadata: DeliveryFailureMetadata = phase && phases.includes(phase) ? { verificationPhase: phase } : {}
  const seen = new Set<object>()
  let sourcePhase: SourcePhase | undefined
  for (let depth = 0; depth < 8 && typeof error === 'object' && error !== null && !seen.has(error); depth++) {
    seen.add(error)
    try {
      const candidate = error as Record<string, unknown>
      const candidatePhase = candidate.verificationPhase
      const candidateClass = candidate.verificationSqlstateClass
      const candidateCode = candidate.code
      if (error instanceof SourceProtocolError && typeof candidateCode === 'string' && Object.hasOwn(protocolCodes, candidateCode)) {
        metadata.sourceProtocolCode ??= candidateCode as SourceProtocolError['code']
      }
      const sourceFailure = sourceFailures.get(error)
      if (sourceFailure?.code) metadata.sourceProtocolCode ??= sourceFailure.code
      if (sourceFailure?.action) metadata.sourceVerificationAction ??= sourceFailure.action
      sourcePhase ??= sourceFailure?.phase
      if (phases.includes(candidatePhase as DeliveryVerificationPhase)) {
        metadata.verificationPhase = candidatePhase as DeliveryVerificationPhase
      }
      if (typeof candidateClass === 'string' && sqlstateClasses.has(candidateClass)) {
        metadata.verificationSqlstateClass = candidateClass
      }
      if (typeof candidateCode === 'string' && sqlstates.has(candidateCode)) {
        metadata.verificationSqlstateClass = candidateCode.slice(0, 2)
      }
      error = candidate.cause
    } catch { break }
  }
  if (sourcePhase) metadata.verificationPhase = sourcePhase
  return metadata
}

/** A denial may cross an internal DTO boundary without carrying the raw exception. */
export function projectDeliveryFailureMetadata<T extends object>(target: T, failure: unknown, defaultPhase?: DeliveryVerificationPhase) {
  const { sourceProtocolCode: code, sourceVerificationAction: action, ...metadata } = deliveryFailureMetadata(failure, defaultPhase)
  const interruption = deliveryVerificationReadFailure(failure)
  if (interruption) readVerificationFailures.set(target, interruption)
  if (code || action) {
    const phase = sourcePhases.find(phase => phase === metadata.verificationPhase)
    sourceFailures.set(target, { code, action, phase })
  }
  return Object.assign(target, metadata)
}

export function deliveryFailureAnalytics(error: unknown): Record<string, string> {
  const metadata = deliveryFailureMetadata(error)
  return {
    ...(metadata.verificationPhase ? { verification_phase: metadata.verificationPhase } : {}),
    ...(metadata.verificationSqlstateClass ? { verification_sqlstate_class: metadata.verificationSqlstateClass } : {}),
    ...(metadata.sourceProtocolCode ? { source_protocol_code: metadata.sourceProtocolCode } : {}),
    ...(metadata.sourceVerificationAction ? { source_verification_action: metadata.sourceVerificationAction } : {}),
  }
}

type ContextVerificationFailure = 'serialization_conflict' | 'statement_timeout' | 'statement_canceled' | 'lock_timeout' | 'lock_unavailable' | 'pool_timeout'

export const CONTEXT_VERIFICATION_UNAVAILABLE_MESSAGE = 'We couldn’t finish checking the context for this reply.'

/** A read-side checkout failure can cross the audience decision boundary without its private cause. */
export function isAudienceCheckoutUnavailable(error: { diagnostic?: string; verificationPhase?: string }): boolean {
  return error.verificationPhase === 'pool_checkout' && error.diagnostic === 'verification_error'
}

/** An interrupted required read has no authority to continue or replay. */
export class ContextVerificationUnavailableError extends Error {
  readonly code = 'context_verification_unavailable'
  readonly retrySafe = false
  declare readonly verificationPhase?: DeliveryVerificationPhase
  constructor(readonly verificationFailure: ContextVerificationFailure, cause: unknown, phase: DeliveryVerificationPhase) {
    super(CONTEXT_VERIFICATION_UNAVAILABLE_MESSAGE, { cause })
    this.name = 'ContextVerificationUnavailableError'
    projectDeliveryFailureMetadata(this, cause, phase)
  }
}

function hasPublicationOutcome(error: object): boolean {
  return 'publicationOutcome' in error || 'operationMayHaveExecuted' in error && error.operationMayHaveExecuted === true
}

export function isContextVerificationReadFailure(error: unknown): error is ContextVerificationUnavailableError {
  return error instanceof ContextVerificationUnavailableError && !hasPublicationOutcome(error)
}

/** Preserve a classified failed read through opaque audience decisions. */
export function deliveryVerificationReadFailure(error: unknown): ContextVerificationUnavailableError | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const failure = isContextVerificationReadFailure(error) ? error : readVerificationFailures.get(error)
  if (!failure || hasPublicationOutcome(error) || ('reason' in error && error.reason === 'authority_changed')) return undefined
  const diagnostic = (error as { diagnostic?: unknown }).diagnostic
  if (diagnostic !== undefined && diagnostic !== 'source_unverifiable' && diagnostic !== 'verification_error') return undefined
  return failure
}

// A context transaction may already have committed observation bookkeeping.
// Keep its failure reportable, but never use it to open another snapshot.
const committedOrUncertain = new WeakSet<ContextVerificationUnavailableError>()
export function preventContextRefresh(error: ContextVerificationUnavailableError): void {
  committedOrUncertain.add(error)
}

export function canRefreshContextRead(error: unknown): boolean {
  const failure = deliveryVerificationReadFailure(error)
  return !!failure && !committedOrUncertain.has(failure) && failure.verificationFailure !== 'statement_canceled'
    && ['conversation_history_capture', 'prompt_memory_metadata', 'prompt_memory_capture', 'prompt_memory_projection',
      'ancestry', 'native_proof', 'pool_checkout'].includes(failure.verificationPhase ?? '')
}

/** Call only at the failed read boundary. An authoritative refusal stays a refusal. */
export function contextVerificationUnavailable(error: unknown, phase: DeliveryVerificationPhase): ContextVerificationUnavailableError | undefined {
  const seen = new Set<Error>()
  let cause = error
  while (cause instanceof Error && seen.size < 8 && !seen.has(cause)) {
    seen.add(cause)
    try {
      // COMMIT uncertainty and a verified authorization decision take priority
      // over any availability error nested inside them.
      if (hasPublicationOutcome(cause)
        || 'reason' in cause && cause.reason === 'authority_changed'
        || 'diagnostic' in cause && typeof cause.diagnostic === 'string'
          && !['source_unverifiable', 'verification_error'].includes(cause.diagnostic)) return undefined
      if (cause instanceof ContextVerificationUnavailableError) return cause
      const code = (cause as Error & { code?: unknown }).code
      let failure: ContextVerificationFailure | undefined
      if (code === '57014') {
        failure = cause.message === 'canceling statement due to statement timeout' ? 'statement_timeout' : 'statement_canceled'
      } else if (code === '55P03') {
        failure = cause.message === 'canceling statement due to lock timeout' ? 'lock_timeout' : 'lock_unavailable'
      } else if (code === undefined && (cause.message === 'timeout exceeded when trying to connect'
        || cause.message === 'Connection terminated due to connection timeout')) {
        failure = 'pool_timeout'
      }
      if (failure) return new ContextVerificationUnavailableError(failure, error, failure === 'pool_timeout' ? 'pool_checkout' : phase)
      cause = cause.cause
    } catch { return undefined }
  }
  return undefined
}

const restrictions = new Set(['workspace', 'user_visibility', 'assistant_visibility', 'clearance', 'teams', 'projects', 'source_reclassified'])
export function isAudienceScopeRestriction(diagnostic: string | undefined): boolean {
  return diagnostic !== undefined && restrictions.has(diagnostic)
}

const approvalFailures = new Set(['binding_audience_mismatch', 'binding_expired', 'binding_approver_not_admin', 'no_binding_ceiling'])
/** Explicit coarse legacy outcomes remain usable; an uncertain diagnostic wins. */
export function deliveryAudienceFailureKind(error: { detail?: string; diagnostic?: string }): 'unbound' | 'restriction' | 'unverified' {
  if (error.diagnostic !== undefined) {
    if (approvalFailures.has(error.diagnostic)) return 'unbound'
    if (!isAudienceScopeRestriction(error.diagnostic)) return 'unverified'
    return error.detail === 'unbound' ? 'unbound' : 'restriction'
  }
  return error.detail === 'unbound' ? 'unbound' : error.detail === 'evidence_exceeds_audience' ? 'restriction' : 'unverified'
}
