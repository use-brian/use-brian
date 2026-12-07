import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { AuthorityChangedError } from '../context-scope/authority-lease.js'
import { projectDeliveryFailureMetadata, type DeliveryVerificationPhase } from '../context-scope/delivery-failure.js'

type InitialReadEvidence = {
  checks: Map<string, { check: () => Promise<void>; phase?: DeliveryVerificationPhase }>
  admittedForReply: number
  pendingReply?: Promise<void>
  refused?: AuthorityChangedError
}

// Only an admitted read can attach a check to its original server execution.
// Model input and retained recipient output share the resulting refusal state.
const evidenceByExecution = new WeakMap<ExecutionContext, InitialReadEvidence>()

export function retainInitialReadEvidence(execution: ExecutionContext, key: string, check: () => Promise<void>, phase?: DeliveryVerificationPhase): void {
  const evidence: InitialReadEvidence = evidenceByExecution.get(execution) ?? { checks: new Map(), admittedForReply: 0 }
  if (evidence.refused) throw evidence.refused
  if (!evidence.checks.has(key)) evidence.checks.set(key, { check, phase })
  evidenceByExecution.set(execution, evidence)
}

export function hasInitialReadEvidence(execution: ExecutionContext): boolean {
  return evidenceByExecution.has(execution)
}

async function admitReads(evidence: InitialReadEvidence, from: number): Promise<void> {
  const checks = [...evidence.checks.values()]
  await Promise.all(checks.slice(from).map(async ({ check, phase }) => {
    try {
      await check()
    } catch (cause) {
      evidence.refused ??= projectDeliveryFailureMetadata(new AuthorityChangedError(), cause, phase)
      throw evidence.refused
    }
  }))
  if (evidence.refused) throw evidence.refused
  evidence.admittedForReply = Math.max(evidence.admittedForReply, checks.length)
}

export async function assertInitialReadEvidenceCurrent(execution: ExecutionContext | undefined): Promise<void> {
  const evidence = execution && evidenceByExecution.get(execution)
  if (!evidence) return
  if (evidence.refused) throw evidence.refused
  await admitReads(evidence, 0)
}

/** A separately admitted initial read is valid for the rest of this original
 * reply. Provider dispatch, persistence and other recipients still verify live. */
export async function assertOriginalReplyInitialReadsCurrent(execution: ExecutionContext | undefined): Promise<void> {
  const evidence = execution && evidenceByExecution.get(execution)
  if (!evidence) return
  if (evidence.refused) throw evidence.refused
  while (!evidence.refused && evidence.admittedForReply < evidence.checks.size) {
    evidence.pendingReply ??= admitReads(evidence, evidence.admittedForReply).finally(() => { evidence.pendingReply = undefined })
    await evidence.pendingReply
  }
  if (evidence.refused) throw evidence.refused
}

/** Physical handoff fence for a grant enrolled between async checks. */
export function assertOriginalReplyInitialReadsAdmitted(execution: ExecutionContext | undefined): void {
  const evidence = execution && evidenceByExecution.get(execution)
  if (evidence?.refused) throw evidence.refused
  if (evidence && evidence.admittedForReply !== evidence.checks.size) throw new AuthorityChangedError()
}

export function closeInitialReadEvidence(execution: ExecutionContext | undefined): void {
  const evidence = execution && evidenceByExecution.get(execution)
  if (!evidence) return
  evidence.checks.clear()
  evidence.refused ??= new AuthorityChangedError()
}
