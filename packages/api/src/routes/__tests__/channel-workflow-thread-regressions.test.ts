import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// These unit fixtures replace database/scope ports and have no canonical policy
// metadata. Keep their fixture assistant and inject only metadata construction;
// actual current assistants/epochs are enforced by the complete real SQL matrix.
vi.mock('../../context-scope/execution-context.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../context-scope/execution-context.js')>()
  return { ...actual,resolveExecutionContextSystem: (input: Parameters<typeof actual.resolveExecutionContextSystem>[0],
    deps: Parameters<typeof actual.resolveExecutionContextSystem>[1] = {}) => actual.resolveExecutionContextSystem(input,{
      ...deps,pinPolicyEpoch: async () => ({isCurrent: async () => true, matches: () => true}),resolveAssistant: async () => input.assistant,
    }) }
})
import { z } from 'zod'
import { buildTool } from '@use-brian/agent-runtime/tools/types.js'
import type { query } from '../../db/client.js'
import { createChannelQuestionStore } from '../../workflow/channel-questions.js'
import { maybeHandleChannelWorkflowContext, type ChannelWorkflowContextParams } from '../channel-workflow-context.js'
import { resolveSlackThreadScope } from '../slack.js'
import { resolveFeishuThreadScope } from '../feishu.js'

const mocks = vi.hoisted(() => ({ registry: vi.fn(), execute: vi.fn(), revoked: false }))
vi.mock('../../db/workspace-store.js', () => ({ getWorkspaceRoleSystem: async () => 'member' }))
vi.mock('../../context-scope/resolve-turn-scope.js', async original => {
  const access = (input: { userId: string; workspaceId: string; assistant: { id: string } }) => ({
    userId: input.userId, workspaceId: input.workspaceId, assistantId: input.assistant.id,
    assistantKind: 'standard', clearance: 'internal', compartments: [], mutationCompartments: [],
    projectIds: [], visibilityAssistantIds: [input.assistant.id],
  })
  return {
    ...await original<typeof import('../../context-scope/resolve-turn-scope.js')>(),
    resolveTurnScopeSystem: async (input: Parameters<typeof access>[0]) => ({ access: access(input),
      effectiveCompartments: [], writeCompartments: [], effectiveProjectIds: [], writeProjectIds: [] }),
    resolveLiveAccessCeilingSystem: async (input: Parameters<typeof access>[0]) => {
      if (mocks.revoked) throw new Error('membership revoked')
      return access(input)
    },
  }
})
vi.mock('../../workflow/channel-delivery.js', () => ({
  resolveWorkflowDeliveryDestination: async ({ channelId }: { channelId: string }) => ({
    channelId, binding: 'fixture-binding', session: { id: 'fixture-session', anchorKind: 'none' }, sharedAudience: true,
    scope: { clearance: 'internal', compartments: [], projectIds: [] }, isCurrent: async () => true,
  }),
}))
vi.mock('../../workflow/mcp-bridge.js', () => ({ buildWorkflowToolRegistry: mocks.registry }))
const address = {
  integrationId: '00000000-0000-4000-8000-000000000001', workspaceId: '00000000-0000-4000-8000-000000000002',
  assistantId: '00000000-0000-4000-8000-000000000003', userId: '00000000-0000-4000-8000-000000000004', channelId: 'conversation',
}
let db: PGlite
const store = createChannelQuestionStore((async (sql, args) => db.query(sql, args)) as typeof query)
beforeAll(async () => {
  db = new PGlite()
  for (const [table, id] of [['channel_integrations', address.integrationId], ['workspaces', address.workspaceId],
    ['assistants', address.assistantId], ['users', address.userId]]) {
    await db.exec(`CREATE TABLE ${table} (id uuid PRIMARY KEY)`)
    await db.query(`INSERT INTO ${table} VALUES ($1)`, [id])
  }
  await db.exec(readFileSync(new URL('../../../migrations/561_workflow_channel_questions.sql', import.meta.url), 'utf8'))
}, 30_000)
afterAll(async () => { await db?.close() })
beforeEach(async () => {
  await db.exec('TRUNCATE workflow_channel_questions')
  vi.clearAllMocks()
  mocks.revoked = false
  mocks.execute.mockResolvedValue({ data: 'ok' })
  mocks.registry.mockResolvedValue(new Map([['answer', buildTool({ name: 'answer', description: '',
    inputSchema: z.object({ questionId: z.string(), answer: z.string() }),
    isConcurrencySafe: false, isReadOnly: false, requiresConfirmation: false, execute: mocks.execute,
  })]]))
})
async function question(messageId: string, threadRef?: string) {
  const token = await store.create({ ...address, threadRef, question: { question: 'Where?', options: ['dev', 'prod'], allowCustom: false },
    response: { toolName: 'answer', arguments: { questionId: messageId }, answerField: 'answer' } })
  await store.attach(token, messageId)
  return (await store.find(address, { token }))[0]!
}
function input(channelType: 'slack' | 'feishu', replyToMessageId?: string): ChannelWorkflowContextParams {
  const incoming = { text: '2', messageId: 'answer-message', replyToMessageId, raw: {}, channelId: address.channelId }
  const session = channelType === 'slack' ? resolveSlackThreadScope(incoming, true)
    : resolveFeishuThreadScope({ ...incoming, chatId: address.channelId }, true)
  return { ...address, channelType, messageText: '2', incoming, sessionChannelId: session.sessionChannelId,
    isIdentified: true, assistant: { id: address.assistantId, workspaceId: address.workspaceId, ownerUserId: address.userId,
      name: 'Assistant', kind: 'standard', systemPrompt: null, clearance: 'internal' }, questionStore: store,
    connectorStore: {} as never, mcpSettingsStore: {} as never }
}
describe('native inbound thread → durable SQL → response action', () => {
  it.each(['slack', 'feishu'] as const)('accepts top-level %s answers despite outbound thread allocation', async channel => {
    await question('top-level-prompt')
    const params = input(channel)
    expect(params.sessionChannelId).toBe('conversation:thread:answer-message')
    expect(await maybeHandleChannelWorkflowContext(params)).toBe('Your answer was sent.')
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith({ questionId: 'top-level-prompt', answer: 'prod' }, expect.any(Object))
  })
  it.each(['consumed', 'expired'])('answers a child Slack question after its root is %s', async status => {
    const root = await question('root-question')
    if (status === 'consumed') await store.consume(root, 'old-answer')
    else await db.query("UPDATE workflow_channel_questions SET expires_at=now()-interval '1 second' WHERE token=$1", [root.token])
    await question('child-question', 'root-question')
    expect(await maybeHandleChannelWorkflowContext(input('slack', 'root-question'))).toBe('Your answer was sent.')
    expect(mocks.execute).toHaveBeenCalledExactlyOnceWith({ questionId: 'child-question', answer: 'prod' }, expect.any(Object))
  })
  it('does not arbitrarily execute either action when root and child Slack questions are both active', async () => {
    await question('root-question'); await question('child-question', 'root-question')
    expect(await maybeHandleChannelWorkflowContext(input('slack', 'root-question'))).toContain('ambiguous')
    expect(mocks.execute).not.toHaveBeenCalled()
  })
  it('keeps exact Feishu quote tombstones distinct from implicit Slack thread replies', async () => {
    await store.consume(await question('root-question'), 'old-answer')
    await question('child-question', 'root-question')
    expect(await maybeHandleChannelWorkflowContext(input('feishu', 'root-question'))).toContain('expired or was already answered')
    expect(mocks.execute).not.toHaveBeenCalled()
  })
})

describe('request-scoped live workflow response authority', () => {
  it.each(['preflight policy', 'claim', 'execution policy'] as const)(
    'revocation during %s prevents execution and preserves the claim tombstone', async stage => {
      const row = await question('prompt')
      let policyCalls = 0
      const tool = buildTool({ name: 'answer', description: '',
        inputSchema: z.object({ questionId: z.string(), answer: z.string() }),
        isConcurrencySafe: false, isReadOnly: false, requiresConfirmation: false, execute: mocks.execute })
      tool.resolveConfirmation = async () => {
        policyCalls++
        if ((stage === 'preflight policy' && policyCalls === 1)
          || (stage === 'execution policy' && policyCalls === 2)) mocks.revoked = true
        return false
      }
      mocks.registry.mockResolvedValue(new Map([[tool.name, tool]]))
      const consume = vi.fn(async (...args: Parameters<typeof store.consume>) => {
        const claimed = await store.consume(...args)
        if (stage === 'claim') mocks.revoked = true
        return claimed
      })
      const params = { ...input('feishu', 'prompt'), questionStore: { ...store, consume } }
      expect(await maybeHandleChannelWorkflowContext(params)).not.toBe('Your answer was sent.')
      expect(mocks.execute).not.toHaveBeenCalled()
      expect(consume).toHaveBeenCalledTimes(stage === 'preflight policy' ? 0 : 1)
      if (stage !== 'preflight policy') {
        // Regranting cannot replay a claimed answer, even with a fresh request lease.
        mocks.revoked = false
        expect(await maybeHandleChannelWorkflowContext(params)).toContain('expired or was already answered')
        expect(await store.isQuestionMessage(address.integrationId, address.channelId, 'prompt')).toBe(true)
        expect(await store.consume(row, 'second-answer')).toBe(false)
        expect(consume).toHaveBeenCalledTimes(1)
        expect(mocks.execute).not.toHaveBeenCalled()
      }
    },
  )
})
