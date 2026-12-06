import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { AuthorityChangedError } from '../context-scope/authority-lease.js'

type InitialReadEvidence = {
  checks: Map<string, () => Promise<void>>
  admittedForReply: number
  pendingReply?: Promise<void>
  refused?: AuthorityChangedError
}

// Only an admitted read can attach a check to its original server execution.
// Model input and retained recipient output share the resulting refusal state.
const evidenceByExecution = new WeakMap<ExecutionContext, InitialReadEvidence>()

export function retainInitialReadEvidence(execution: ExecutionContext, key: string, check: () => Promise<void>): void {
  const evidence: InitialReadEvidence = evidenceByExecution.get(execution) ?? { checks: new Map(), admittedForReply: 0 }
  if (evidence.refused) throw evidence.refused
  if (!evidence.checks.has(key)) evidence.checks.set(key, check)
  evidenceByExecution.set(execution, evidence)
}

export function hasInitialReadEvidence(execution: ExecutionContext): boolean {
  return evidenceByExecution.has(execution)
}

export async function assertInitialReadEvidenceCurrent(execution: ExecutionContext | undefined): Promise<void> {
  const evidence = execution && evidenceByExecution.get(execution)
  if (!evidence) return
  if (evidence.refused) throw evidence.refused
  try {
    const checks = [...evidence.checks.values()]
    await Promise.all(checks.map(check => check()))
    evidence.admittedForReply = Math.max(evidence.admittedForReply, checks.length)
  } catch {
    evidence.refused ??= new AuthorityChangedError()
  }
  if (evidence.refused) throw evidence.refused
}

/** A separately admitted initial read is valid for the rest of this original
 * reply. Provider dispatch, persistence and other recipients still verify live. */
export async function assertOriginalReplyInitialReadsCurrent(execution: ExecutionContext | undefined): Promise<void> {
  const evidence = execution && evidenceByExecution.get(execution)
  if (!evidence) return
  if (evidence.refused) throw evidence.refused
  const admitNew = async () => {
    const checks = [...evidence.checks.values()]
    try {
      await Promise.all(checks.slice(evidence.admittedForReply).map(check => check()))
      evidence.admittedForReply = Math.max(evidence.admittedForReply, checks.length)
    } catch {
      evidence.refused ??= new AuthorityChangedError()
    }
  }
  while (!evidence.refused && evidence.admittedForReply < evidence.checks.size) {
    evidence.pendingReply ??= admitNew().finally(() => { evidence.pendingReply = undefined })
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
