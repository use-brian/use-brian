import { describe, expect, it } from 'vitest'
import { recordedWorkflowDecision, renderRecordedProposalPreview } from '../recorded-proposal-preview.js'

describe('[COMP:workflow/tools] Telegram proposal preview and consent', () => {
  const address = '-1000000000111:topic:24'
  const draft = {
    proposedAction: 'update',
    proposedWorkflowId: 'a28c9a0a-9f42-4412-a885-a28307f1e096',
    proposedName: 'Calibration',
    proposedEnabled: false,
    proposedTrigger: {
      kind: 'schedule', timezone: 'UTC', schedule: { type: 'daily', time: '12:00' },
      mode: 'user', delivery: { channel: 'telegram' },
      policy: { nagIntervalMins: 10, nagUntilKeyword: 'checked' },
    },
    proposedScheduleDestination: { channelType: 'telegram', channelId: '-1000000000222:topic:3' },
    definition: {
      startStepId: 'notify',
      steps: [{ id: 'notify', type: 'tool_call', toolName: 'calibrationNotice', arguments: { line: 'west' } }],
    },
    summary: 'Run calibrationNotice.',
    warnings: ['Check the new destination.'],
  }

  it('shows the exact edit, external delivery destination, schedule policy, tool arguments and warnings', () => {
    const visible = renderRecordedProposalPreview(draft, address)
    expect(visible).toContain(draft.proposedWorkflowId)
    expect(visible).toContain('Disable this workflow.')
    expect(visible).toContain('Follow your current time zone.')
    expect(visible).toContain('every 10 minutes until “checked”')
    expect(visible).toContain('Deliver to telegram -1000000000222:topic:3')
    expect(visible).toContain('"line":"west"')
    expect(visible).toContain(draft.warnings[0])
    expect(visible).not.toContain('this Telegram conversation')
  })

  it('requires a resolved destination and the complete preview to fit in one message', () => {
    expect(renderRecordedProposalPreview({ ...draft, proposedScheduleDestination: undefined }, address)).toBeUndefined()
    expect(renderRecordedProposalPreview({ ...draft, warnings: ['w'.repeat(4000)] }, address)).toBeUndefined()
  })

  it('recognizes direct decisions, leaving questions, conditions and quoted approval alone', () => {
    for (const yes of ['Yes, create this schedule.', 'go ahead', '✅', '確認。', '确认', 'はい！']) {
      expect(recordedWorkflowDecision(yes)).toBe('allow')
    }
    for (const no of ['No.', '不同意', 'いいえ']) expect(recordedWorkflowDecision(no)).toBe('deny')
    for (const other of ['Yes, if you change the time.', '"yes"', 'Yes?', 'はい？', '不同意嗎']) {
      expect(recordedWorkflowDecision(other)).toBeUndefined()
    }
  })
})
