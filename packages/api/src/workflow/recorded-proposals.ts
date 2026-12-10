/** Private authoring state across verified Telegram Work recording turns. [COMP:workflow/tools] */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { Tool, ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { parseTopicChannelId } from '@use-brian/channels'
import { recordedWorkflowDecision, renderRecordedProposalPreview } from './recorded-proposal-preview.js'
import { query } from '../db/client.js'

type Operation = 'create' | 'update'
type Source = {
  workspaceId: string; sessionId: string; assistantId: string; actorId: string; policyId: string; sequence: number
  messageId: string; replyTo: string | null; authoredText?: string
  binding: { revision: number; address: string; integrationId: string; botId: string; generation: number;
    speakerId: string; audience: string | null; envelope: string | null }
  execution: ExecutionContext; assertCurrent(): Promise<void>
}
type Grant = { id: string; actorId: string; workspaceId: string; action: Operation; messageId: string }
const applying = new AsyncLocalStorage<Grant>()

/** Consume on the RLS writer connection. A failed workflow mutation rolls back its claim. */
export async function consumeRecordedWorkflowProposal(client: PoolClient, actorId: string, workspaceId: string, action: Operation) {
  const grant = applying.getStore()
  if (!grant) return
  if (grant.actorId !== actorId || grant.workspaceId !== workspaceId || grant.action !== action
    || !(await client.query<{ ok: boolean }>('SELECT public.consume_recorded_workflow_proposal($1,$2) AS ok',
      [grant.id,grant.messageId])).rows[0]?.ok) throw new Error('This workflow proposal is no longer available for approval.')
}

export async function clearExpiredRecordedWorkflowProposals() {
  await query('UPDATE recorded_workflow_proposals SET receipt=NULL WHERE receipt IS NOT NULL AND expires_at<=clock_timestamp()')
}

// Implicit delivery on both sides of this handoff belongs to the recorded
// conversation. A stored account preference may change between these turns.
function recordingToolContext(ctx: ToolContext, source: Source): ToolContext {
  return {
    ...ctx,
    preferredChannel: { channelType: 'telegram', channelId: source.binding.address },
    workflowProposalReceipt: undefined,
  }
}

export function recordedWorkflowHandoff(inputTools: Map<string, Tool>, source?: Source) {
  const tools = new Map(inputTools)
  let staged: string | undefined
  let preview: string | undefined
  const decisionKind = recordedWorkflowDecision(source?.authoredText)
  const unavailable = () => ({ isError: true, data: 'There is no current workflow proposal this sender can approve. Reply to the latest preview, or request a new proposal.' })
  const readLink = async (s: Source) => (await query<{ linkId: string; linkedAt: string; epoch: string; approvals: unknown }>(
    `SELECT li.id AS "linkId",extract(epoch FROM li.linked_at)::text AS "linkedAt",epoch.revision::text AS epoch,
      CASE WHEN $4 THEN public.telegram_group_input_approval_set($3,$5,$6) ELSE '[]'::jsonb END AS approvals
      FROM linked_identities li JOIN telegram_recording_authority_epochs epoch ON epoch.workspace_id=$3
      WHERE li.provider='telegram' AND li.provider_id=$1 AND li.user_id=$2`,
    [s.binding.speakerId,s.actorId,s.workspaceId,!!s.binding.audience,s.binding.address,parseTopicChannelId(s.binding.address).chatId])).rows[0]
  const slot = (s: Source) => [s.sessionId,s.assistantId,s.actorId]
  const currentSlot = `session_id=$1 AND assistant_id=$2 AND actor_id=$3 AND binding=$4::jsonb
    AND receipt IS NOT NULL AND expires_at>clock_timestamp() AND source_sequence<$5 AND visible_message_id IS NOT NULL
    AND (visible_message_id=$6 OR ($6 IS NULL AND NOT reply_required AND visible_message_id=(
      SELECT m.channel_message_id FROM session_messages m WHERE m.session_id=$1 AND m.sequence_num<$5 AND m.channel_message_id IS NOT NULL
      ORDER BY m.sequence_num DESC LIMIT 1)))`
  const proposal = tools.get('proposeWorkflow')
  if (source && proposal) tools.set(proposal.name, { ...proposal, async execute(input, ctx) {
    if (ctx.executionContext !== source.execution || ctx.userId !== source.actorId) return unavailable()
    await source.assertCurrent()
    const link = await readLink(source)
    if (!link) return unavailable()
    const result = await proposal.execute(input, recordingToolContext(ctx, source))
    const data = result.data as {ok?: boolean; proposalReceipt?: string; proposedAction?: Operation; confirmationHint?: string} | null
    if (result.isError || !data?.ok) return result
    if (typeof data.proposalReceipt !== 'string' || !['create','update'].includes(data.proposedAction ?? '')) return unavailable()
    if (!tools.has(data.proposedAction === 'create' ? 'createWorkflow' : 'updateWorkflow')) return unavailable()
    await source.assertCurrent()
    const shown = renderRecordedProposalPreview(data, source.binding.address)
    if (!shown) return { isError: true, data: 'This proposal could not be displayed in full. Verify the destination and simplify the workflow, or review it in Studio.' }
    const id = randomUUID()
    const inserted = await query(`INSERT INTO recorded_workflow_proposals AS old
      (session_id,assistant_id,actor_id,binding,source_sequence,id,policy_id,workspace_id,action,receipt,expires_at,source_version)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()+interval '15 minutes',m.scope_version
      FROM session_messages m WHERE m.session_id=$1 AND m.sequence_num=$5 AND m.role='user' AND m.sender_user_id=$3
        AND m.channel_message_id=$12 AND NOT m.scope_held AND NOT scope_review_state_held('session_message',m.id)
      ON CONFLICT(session_id,assistant_id,actor_id) DO UPDATE SET id=excluded.id,binding=excluded.binding,
        policy_id=excluded.policy_id,workspace_id=excluded.workspace_id,
        source_sequence=excluded.source_sequence,action=excluded.action,receipt=excluded.receipt,
        expires_at=excluded.expires_at,source_version=excluded.source_version,visible_version=NULL,visible_message_id=NULL,reply_required=(old.receipt IS NOT NULL AND old.expires_at>clock_timestamp()
          AND (old.visible_message_id IS NOT NULL OR old.reply_required))
      WHERE old.source_sequence<excluded.source_sequence OR (old.source_sequence=excluded.source_sequence AND old.id=$11)
      RETURNING reply_required`,[...slot(source),{...source.binding,...link},source.sequence,id,source.policyId,source.workspaceId,
        data.proposedAction,data.proposalReceipt,staged ?? null,source.messageId])
    if (!inserted.rowCount) return unavailable()
    staged = id
    preview = shown
    const { proposalReceipt: _privateReceipt, ...publicData } = data
    return { ...result, data: { ...publicData, confirmationHint: 'Show the schedule, steps and warnings. Ask the sender to reply to this preview to approve it.' } }
  } })
  const pending = async (s: Source) => {
    const link = await readLink(s)
    if (!link) return
    const args = [...slot(s),{...s.binding,...link},s.sequence,s.replyTo]
    if (decisionKind === 'deny') {
      await query(`UPDATE recorded_workflow_proposals SET receipt=NULL WHERE ${currentSlot}`,args)
      return
    }
    if (decisionKind !== 'allow') return
    return (await query<{id: string; action: Operation; receipt: string}>(`SELECT id,action,receipt FROM recorded_workflow_proposals
      WHERE ${currentSlot}`,args)).rows[0]
  }
  for (const action of ['create','update'] as const) {
    const name = action === 'create' ? 'createWorkflow' : 'updateWorkflow'
    const tool = tools.get(name)
    if (!tool) continue
    tools.set(name, { ...tool, async execute(input, ctx) {
      if (!source || ctx.executionContext !== source.execution || ctx.userId !== source.actorId || decisionKind !== 'allow') return unavailable()
      await source.assertCurrent()
      const selected = await pending(source)
      if (!selected || selected.action !== action || !input || typeof input !== 'object' || Object.keys(input).length) return unavailable()
      return applying.run({ id:selected.id, actorId:source.actorId, workspaceId:source.workspaceId, action, messageId:source.messageId },
        () => tool.execute({ proposalReceipt: selected.receipt }, recordingToolContext(ctx, source)))
    } })
  }
  if (!source) {
    for (const name of ['proposeWorkflow', 'createWorkflow', 'updateWorkflow']) tools.delete(name)
  }
  return {
    tools,
    preview: () => preview,
    async reject() {
      if (source && decisionKind === 'deny') {
        await source.assertCurrent()
        await pending(source)
      }
    },
    async published(messageId: string) {
      if (staged) await query(`UPDATE recorded_workflow_proposals p SET visible_message_id=$2,visible_version=m.scope_version
        FROM session_messages m WHERE p.id=$1 AND p.receipt IS NOT NULL AND p.visible_message_id IS NULL
        AND m.session_id=p.session_id AND m.channel_message_id=$2 AND m.role='assistant' AND NOT m.scope_held`,[staged,messageId])
    },
  }
}
