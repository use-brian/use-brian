import { createHash } from 'node:crypto'
import { z } from 'zod'
import { accessCeilingContains, intersectAccessCeilings, parseAuthoringAuthority } from '@use-brian/agent-runtime/security/access-ceiling.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { captureSessionAuthority, sessionScopeDependencies } from '../context-scope/authority-lease.js'
import { resolveLiveAccessCeilingSystem } from '../context-scope/resolve-turn-scope.js'
import { decodeSessionAuthorityFacts, sessionAuthorityFactsParameters, type SessionAuthorityFactsInput } from '../context-scope/session-authority-facts.js'
import { currentAgentAccess, runWithAgentAccess } from '../db/agent-access-context.js'
import { query } from '../db/client.js'

const uuid = z.string().uuid()
const factsInput = z.object({
  workspaceId: uuid, userId: uuid, assistantId: uuid, sessionId: uuid,
  credential: z.object({ userId: uuid, sessionId: uuid, authVersion: z.number().int().nonnegative() }).strict().optional(),
  turn: z.object({ token: uuid }).strict().optional(),
  includeDepartments: z.boolean().optional(), includePolicy: z.boolean().optional(),
}).strict()
const envelope = z.object({ kind: z.literal('session'), input: factsInput, fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  authority: z.unknown(), sharedAudience: z.boolean() }).strict()
export class SubPageMoveAuthorityError extends Error {
  constructor() { super('Page move authority unavailable.') }
}
const denied = () => new SubPageMoveAuthorityError()

/** The same metadata-only acquisition used by the session lease, bound to
 * its current kernel token whenever the invocation owner supplies one. */
async function currentFacts(input: SessionAuthorityFactsInput) {
  const result = await query<{ facts: unknown }>(`SELECT public.read_session_authority_facts($1,$2,$3,$4,$5,$6,$7,$8,$9) AS facts
    WHERE $10::uuid IS NULL OR EXISTS(SELECT 1 FROM sessions s WHERE s.id=$4 AND s.status='running'
      AND s.turn_lease_token=$10 AND s.cancel_requested_at IS NULL AND coalesce(s.turn_assistant_id,s.assistant_id)=$3)`,
    [...sessionAuthorityFactsParameters(input), input.turn?.token ?? null])
  const facts = result.rows[0]?.facts
  if (!facts) throw denied()
  return { facts, fingerprint: createHash('sha256').update(JSON.stringify(facts)).digest('hex') }
}

/** Only the authenticated gateway constructs this envelope. The request's
 * tool schema contains neither the actor ceiling nor the session lease. */
export async function captureSubPageMoveAuthority(userId: string, context?: ToolContext) {
  const active = currentAgentAccess()
  const execution = context?.executionContext
  if (!execution || !context || context.userId !== userId || execution.security.access.userId !== userId
    || execution.security.access.assistantId !== context.assistantId || execution.security.access.workspaceId !== context.workspaceId) throw denied()
  const { ceiling } = execution.security
  if (active && (active.userId !== userId || active.workspaceId !== ceiling.workspaceId)) throw denied()
  const limits = parseAuthoringAuthority({ version: 1, assistantId: context.assistantId, ceiling: active ?? ceiling })
  if (!limits) throw denied()
  const authority = { ...limits, ceiling: intersectAccessCeilings(ceiling, limits.ceiling) }
  const capture = await captureSessionAuthority(execution.security.authority, async input => {
    if (input.userId !== userId || input.workspaceId !== ceiling.workspaceId || input.assistantId !== context.assistantId
      || input.sessionId !== execution.lifecycle.sessionId) throw denied()
    const { facts, fingerprint } = await currentFacts(input)
    return { authority: facts, value: { kind: 'session' as const, input, fingerprint, authority,
      sharedAudience: active?.sharedAudience === true || execution.security.access.sharedAudience === true } }
  })
  if (!capture) throw denied()
  return capture.value
}

/** Validate after authenticating the API service. The writer acquires both
 * Page locks under these exact RLS limits, then renews the actor immediately
 * before modifying either live document. Unrestorable leases fail closed. */
export async function withSubPageMoveInvocation<T>(userId: string, raw: unknown, write: (renew: () => Promise<void>) => Promise<T>): Promise<T> {
  const parsed = envelope.safeParse(raw)
  if (!parsed.success) throw denied()
  const value = parsed.data
  const frozen = parseAuthoringAuthority(value.authority)
  const { input } = value
  if (!frozen || input.userId !== userId || frozen.ceiling.userId !== userId
    || frozen.ceiling.workspaceId !== input.workspaceId || frozen.assistantId !== input.assistantId) throw denied()
  const renew = async () => {
    const fresh = await currentFacts(input)
    if (fresh.fingerprint !== value.fingerprint) throw denied()
    const facts = decodeSessionAuthorityFacts(input, fresh.facts)
    if (!facts.credentialCurrent || !facts.assistant || !facts.session || !facts.member) throw denied()
    // Expiring Department/Project edges can change effective access even
    // when the serialized metadata (including their expiry dates) is equal.
    const live = await resolveLiveAccessCeilingSystem({ workspaceId: input.workspaceId, userId,
      assistant: facts.assistant, session: facts.session, memberMode: 'member' }, sessionScopeDependencies(facts))
    if (!accessCeilingContains(live, frozen.ceiling)) throw denied()
  }
  return runWithAgentAccess({ ...frozen.ceiling, sharedAudience: value.sharedAudience }, () => write(renew))
}
