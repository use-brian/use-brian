import { interpretConfirmationEvent } from '@use-brian/core/mcp/confirmation-events.js'
import { WorkflowDefinitionSchema, WorkflowTriggerSchema } from '@use-brian/core/workflow/schemas.js'
import { z } from 'zod'

const simpleApprovals = new Set(['✅', 'yes please', 'yes, please', 'okay', '確認', '确认', '同意', '好', '可以', 'はい', '承認します', 'お願いします'])
const simpleDenials = new Set(['取消', '不同意', '拒絕', '拒绝', 'いいえ', 'キャンセル'])

/** Only the sender's direct text reaches this function. Conditions and questions require a fresh response. */
export function recordedWorkflowDecision(text?: string): 'allow' | 'deny' | undefined {
  if (!text) return
  const normalized = text.trim().toLowerCase().replace(/[.!。！]+$/u, '').trim()
  const event = interpretConfirmationEvent({ kind: 'text', text: normalized })
  if (event.status === 'decision' && (event.decision === 'allow' || event.decision === 'deny')) return event.decision
  if (simpleApprovals.has(normalized)) return 'allow'
  if (simpleDenials.has(normalized)) return 'deny'
  if (/^(?:(?:yes|ok|okay)[, ]+)?(?:please )?(?:go ahead|(?:i )?(?:approve|confirm|create|save|update|apply|schedule) (?:it|(?:this|the|that) (?:workflow|schedule|reminder|proposal|change)))$/.test(normalized)) return 'allow'
}

const previewSchema = z.object({
  proposedAction: z.enum(['create', 'update']),
  proposedWorkflowId: z.string().optional(),
  proposedName: z.string().nullish(),
  proposedDescription: z.string().nullish(),
  clearDescription: z.boolean().optional(),
  proposedEnabled: z.boolean().optional(),
  proposedTargetViewId: z.string().nullish(),
  proposedContextProjectId: z.string().nullish(),
  confirmDeliveryRemoval: z.boolean().optional(),
  proposedTrigger: WorkflowTriggerSchema.nullish(),
  proposedScheduleDestination: z.object({ channelType: z.string(), channelId: z.string() }).optional(),
  summary: z.string(),
  warnings: z.array(z.string()),
  definition: WorkflowDefinitionSchema,
})

/** Render the validated proposal directly so the message a sender approves describes the frozen write. */
export function renderRecordedProposalPreview(value: unknown, address: string): string | undefined {
  const parsed = previewSchema.safeParse(value)
  if (!parsed.success) return
  const draft = parsed.data
  const { proposedTrigger: trigger, proposedScheduleDestination: destination, definition } = draft
  const operation = draft.proposedAction === 'create' ? 'Create' : 'Update'
  const details = [`${operation} workflow${draft.proposedName ? ' · ' + draft.proposedName : ''}`]
  if (draft.proposedWorkflowId) details.push('Workflow · ' + draft.proposedWorkflowId)
  if (draft.proposedDescription) details.push(draft.proposedDescription)
  if (draft.clearDescription) details.push('Clear the workflow description.')
  if (draft.proposedEnabled !== undefined) details.push(draft.proposedEnabled ? 'Enable this workflow.' : 'Disable this workflow.')
  if (draft.proposedTargetViewId !== undefined) details.push(draft.proposedTargetViewId ? 'Page · ' + draft.proposedTargetViewId : 'Remove the linked page.')
  if (draft.proposedContextProjectId) details.push('Project · ' + draft.proposedContextProjectId)
  if (draft.confirmDeliveryRemoval) details.push('Allow removing the existing delivery destination.')

  if (trigger?.kind === 'schedule') {
    const schedule = trigger.schedule
    const when = schedule.type === 'once' ? schedule.datetime : schedule.type === 'cron' ? schedule.expression
      : schedule.type === 'weekly' ? schedule.days.join(', ') + ' at ' + schedule.time
      : schedule.type === 'monthly' ? 'day ' + schedule.dayOfMonth + ' at ' + schedule.time : schedule.time
    details.push(`${schedule.type} · ${when}${trigger.timezone ? ' (' + trigger.timezone + ')' : ''}`)
    if (trigger.mode === 'user') details.push('Follow your current time zone.')
    if (trigger.policy?.nagIntervalMins) details.push(`Repeat every ${trigger.policy.nagIntervalMins} minutes until “${trigger.policy.nagUntilKeyword}”.`)
    if (trigger.policy?.silentUntilFire) details.push('Stay silent until the scheduled time.')
    if (trigger.delivery) {
      if (!destination) return
      details.push(destination.channelType === 'telegram' && destination.channelId === address
        ? 'Deliver to this Telegram conversation.'
        : `Deliver to ${destination.channelType} ${destination.channelId}.`)
    }
  } else if (trigger) {
    details.push(trigger.kind === 'manual' ? 'Run manually.' : 'Trigger · ' + JSON.stringify(trigger))
  }

  details.push(draft.summary)
  for (const step of definition.steps) {
    // The summary identifies each step's id and kind. Include its actual
    // arguments, conditions, approvals and delivery settings for review.
    const { id, type, ...fields } = step
    if (type === 'assistant_call' && 'prompt' in fields) {
      const { prompt, target, ...settings } = fields
      details.push(prompt)
      if (target.capabilityId) details.push('Capability · ' + target.capabilityId)
      if (Object.keys(settings).length) details.push(id + ' settings · ' + JSON.stringify(settings))
    } else {
      details.push(id + ' · ' + JSON.stringify(fields))
    }
  }
  const { steps, startStepId, layout, ...settings } = definition
  if (Object.keys(settings).length) details.push('Workflow settings · ' + JSON.stringify(settings))
  details.push(...draft.warnings, 'Reply to this message with “yes” or ✅ to approve within 15 minutes.')
  const text = details.join('\n\n')
  return text.length <= 3400 ? text : undefined
}
