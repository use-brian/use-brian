/** Actual boot consult transport, Workflow executor and durable owner receiving. [COMP:api/inter-assistant-executor] */
import { chatTierDefaults } from '@use-brian/shared/model-registry'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { LLMProvider, StreamChunk } from '@use-brian/agent-runtime/providers/types.js'
import { advanceWorkflowRun } from '@use-brian/core/workflow/executor.js'
import { registerAssistants } from '../../boot/assistants.register.js'
import { captureAuthoringAuthoritySystem, resolveWorkflowRunScope } from '../../context-scope/workflow-authority.js'
import { getAppPool, getPool } from '../../db/client.js'
import { createDbCapabilityStore } from '../../db/capability-store.js'
import { createConnectionStore } from '../../db/connection-store.js'
import { createDbMemoryStore } from '../../db/memory-store.js'
import { createOssUsageStore } from '../../db/oss-usage-store.js'
import { createDbWorkflowRunStore, createDbWorkflowStore } from '../../db/workflow-store.js'
import { findOrCreateSession, findSessionByChannel } from '../../db/sessions.js'
import { conversationAnchorWriteAdmissionActive, initializeConversationVisibility } from '../../db/conversation-visibility.js'
import { createWorkflowChannelDelivery, resolveWorkflowDeliveryDestination } from '../channel-delivery.js'
import type { ChannelIntegrationStore } from '../../db/channel-integrations.js'
import { persistentContextFixture } from '../../application-platform/__tests__/fixtures/persistent-context.js'

const proModel = chatTierDefaults().pro

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

describe('[COMP:api/inter-assistant-executor] actual workflow and A2A receiving', () => {
  afterAll(async () => { await getAppPool().end(); await getPool().end() })

  it('keeps the first linked workflow DM current when its receiving record is created, and fences a changed approval', async () => {
    const { pool, workspaceId, ownerId, assistantId, cleanup } = await persistentContextFixture('internal')
    try {
      await initializeConversationVisibility()
      const channelId = '15550001219', channelIntegrationId = randomUUID()
      const target = { workspaceId, assistantId, userId:ownerId, channelType:'telegram', channelId, channelIntegrationId }
      await pool.query("INSERT INTO linked_identities(id,user_id,provider,provider_id) VALUES($1,$2,'telegram',$3)",
        [randomUUID(), ownerId, channelId])
      expect(await findSessionByChannel(target)).toBeNull()
      let deliveryAudienceBindings: import('../../db/channel-integrations.js').DeliveryAudienceBinding[] = []
      const integrationStore = { getCredentialsForAssistantIntegrationSystem: async () => ({ id:channelIntegrationId,
        config:{ deliveryAudienceBindings }, credentials:{bot_token:'synthetic-delivery-token'} }) } as unknown as ChannelIntegrationStore
      const first = await resolveWorkflowDeliveryDestination(target, integrationStore)
      expect(first?.session.id).toBe((await findSessionByChannel(target))?.id)
      expect(await first?.isCurrent()).toBe(true)
      expect((await resolveWorkflowDeliveryDestination(target, integrationStore, {existingOnly:true}))?.binding).toBe(first?.binding)
      const send = vi.fn(async () => Response.json({ ok: true, result: { message_id: 47 } }))
      vi.stubGlobal('fetch', send)
      const deliver = createWorkflowChannelDelivery({ integrationStore })
      const request = { ...target, channelType:'telegram' as const, text:'First verified workflow message.',
        scopeEvidence:{sensitivity:'public' as const}, destinationBinding:first!.binding }
      expect(await deliver(request)).toMatchObject({status:'delivered',channelId,messageId:'47'})
      expect(send).toHaveBeenCalledOnce()
      deliveryAudienceBindings = [{version:1, channelId,audienceType:'individual',clearance:'public',
        compartments:[],projectIds:[],recipientUserId:ownerId,expiresAt:null,approvedByUserId:ownerId,approvedAt:new Date().toISOString()}]
      expect(await first?.isCurrent()).toBe(false)
      expect(await deliver(request)).toMatchObject({status:'skipped',reason:'delivery_audience_unverified'})
      expect(send).toHaveBeenCalledOnce()
      const approved = await resolveWorkflowDeliveryDestination(target, integrationStore, {existingOnly:true})
      expect(approved?.scope.clearance).toBe('public')
      expect(await approved?.isCurrent()).toBe(true)
      deliveryAudienceBindings = []
      expect(await approved?.isCurrent()).toBe(false)
    } finally { vi.unstubAllGlobals(); await cleanup() }
  })

  it.each([false, true])('runs both entrypoints through the booted owner (workflow invokes specialist: %s)', async (delegateWorkflow) => {
    const fixture = await persistentContextFixture('confidential')
    const { pool, workspaceId, ownerId, assistantId } = fixture
    try {
      await pool.query("UPDATE workspaces SET plan='pro',department_read_v2=$2 WHERE id=$1", [workspaceId, delegateWorkflow])
      const specialist = randomUUID()
      await pool.query(`INSERT INTO assistants(id,name,owner_user_id,workspace_id,kind,clearance)
        VALUES($1,'Fictional receiving assistant',$2,$3,'standard',$4)`, [specialist, ownerId, workspaceId, delegateWorkflow ? 'internal' : 'confidential'])
      const expectedText = 'Fictional scoped answer.'
      let providerCalls = 0
      async function* response(): AsyncGenerator<StreamChunk> {
        providerCalls++
        yield { type: 'message_start', model: proModel }
        yield { type: 'text_delta', text: `Message body:\n${expectedText} (Word count: ~3)` }
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 3 } }
      }
      const provider: LLMProvider = { name: 'fictional-receiver', models: [], stream: response,
        createSession: () => ({ send: response }) }
      const workflows = createDbWorkflowStore(), runs = createDbWorkflowRunStore()
      const { consultTransport } = await registerAssistants({
        provider, allTools: new Map(), memoryStore: createDbMemoryStore(), capabilityStore: createDbCapabilityStore(),
        workflowRunStore: runs, connectionStore: createConnectionStore(), usageStore: createOssUsageStore(),
        ports: {}, env: {}, late: {},
      } as Parameters<typeof registerAssistants>[0])
      const caller = await fixture.execution(ownerId)
      const direct = await consultTransport.send({
        target: { workspaceId, assistantId: specialist },
        caller: { workspaceId, assistantId, userId: ownerId, channelType: 'web' },
        callerAccessCeiling: caller.security.ceiling,
        message: { messageId: randomUUID(), role: 'user', parts: [{ kind: 'text', text: 'Fictional A2A request.' }] },
        chain: { path: [assistantId], budget: 2, depth: 0 },
      })
      expect(direct.task.status.state).toBe('completed')
      expect(direct.task.history?.at(-1)?.parts).toEqual([{ kind: 'text', text: expectedText }])
      const workflowReceiver = delegateWorkflow ? specialist : assistantId
      const channelId = '15550001334'
      const channelIntegrationId = randomUUID()
      let destinationId: string | undefined
      let unlinkBeforeSend = false
      const credentials = vi.fn(async () => {
        if (unlinkBeforeSend) await pool.query("DELETE FROM linked_identities WHERE provider='telegram' AND provider_id=$1 AND user_id=$2", [channelId, ownerId])
        return { id: channelIntegrationId, credentials: { bot_token: 'synthetic-receiver-token' } }
      })
      const integrationStore = { getCredentialsForAssistantIntegrationSystem: credentials } as unknown as ChannelIntegrationStore
      const telegramSend = vi.fn(async (url: unknown) => {
        expect(String(url)).toMatch(/\/sendMessage$/)
        return Response.json({ ok: true, result: { message_id: 23 } })
      })
      if (delegateWorkflow) {
        await initializeConversationVisibility()
        expect(conversationAnchorWriteAdmissionActive()).toBe(true)
        await pool.query("INSERT INTO linked_identities(id,user_id,provider,provider_id) VALUES($1,$2,'telegram',$3)", [randomUUID(), ownerId, channelId])
        const destination = await findOrCreateSession({ assistantId: specialist, userId: ownerId, channelType: 'telegram', channelId })
        destinationId = destination.id
        vi.stubGlobal('fetch', telegramSend)
      }
      const authoringAuthority = await captureAuthoringAuthoritySystem({ workspaceId, userId: ownerId, assistantId })
      const workflow = await workflows.create({ workspaceId, userId: ownerId, name: 'Fictional workflow receiving',
        authoringAuthority,
        definition: { startStepId: 'collect', steps: [{ id: 'collect', type: 'assistant_call',
          target: { assistantId: delegateWorkflow ? specialist : 'primary' }, prompt: 'Return one fictional scoped answer.',
          ...(delegateWorkflow ? { deliver: { channelType: 'telegram', channelId, channelIntegrationId } } : {}), }] },
      })
      const run = await runs.createRun({ workspaceId, workflowId: workflow.id, triggeredBy: ownerId, triggerKind: 'event' })
      const deps = { workflowStore: workflows, runStore: runs, consultTransport,
        resolvePrimary: async () => assistantId, resolveRunScope: resolveWorkflowRunScope, buildToolRegistry: async () => new Map(),
        ...(delegateWorkflow ? { deliverToChannel: createWorkflowChannelDelivery({ integrationStore }) } : {}),
      }
      const outcome = await advanceWorkflowRun(deps, run.id)
      expect(outcome.kind).toBe('completed')
      if (delegateWorkflow) {
        const { rows: [step] } = await pool.query('SELECT output FROM workflow_step_runs WHERE run_id=$1 AND step_id=$2', [run.id, 'collect'])
        expect(step?.output).toMatchObject({ __delivery: { status: 'delivered', messageId: '23' } })
        expect(telegramSend).toHaveBeenCalledOnce()
        expect(credentials).toHaveBeenCalledWith(workspaceId, specialist, channelIntegrationId, 'telegram', channelId)
        const { rows: [message] } = await pool.query(`SELECT m.channel_message_id, m.user_id, ARRAY(
          SELECT DISTINCT src.kind FROM application_scope_lineage($2,ARRAY['session_message'],ARRAY[m.id],ARRAY[m.scope_version::text]) src
          ORDER BY src.kind
        ) AS lineage FROM session_messages m WHERE m.session_id=$1`, [destinationId, workspaceId])
        expect(message).toMatchObject({ channel_message_id: '23', user_id: ownerId })
        expect(message.lineage).toContain('application_field')
      }
      const completions = (await pool.query<{ assistantId: string; inputRef: string; released: boolean; outputs: unknown[] }>(`
        SELECT c.assistant_id AS "assistantId", c.input_ref AS "inputRef", s.turn_lease_token IS NULL AS released, c.outputs
        FROM native_turn_completions c JOIN sessions s ON s.id=c.session_id
        WHERE c.workspace_id=$1 AND c.lane='callee' AND c.published_reply AND NOT c.stopped`, [workspaceId])).rows
      expect(completions).toHaveLength(2)
      expect(completions).toEqual(expect.arrayContaining([
        expect.objectContaining({ assistantId: specialist, inputRef: expect.any(String), released: true, outputs: [expect.any(Object)] }),
        expect.objectContaining({ assistantId: workflowReceiver, inputRef: run.id, released: true, outputs: [expect.any(Object)] }),
      ]))
      expect(providerCalls).toBe(2)
      const billed = (await pool.query(`SELECT assistant_id AS "assistantId", input_tokens::integer AS "inputTokens", output_tokens::integer AS "outputTokens"
        FROM oss_usage_tracking WHERE workspace_id=$1`, [workspaceId])).rows
      expect(billed).toHaveLength(2)
      expect(billed).toEqual(expect.arrayContaining([
        { assistantId: specialist, inputTokens: 5, outputTokens: 3 },
        { assistantId: workflowReceiver, inputTokens: 5, outputTokens: 3 },
      ]))
      if (delegateWorkflow) {
        unlinkBeforeSend = true
        const revoked = await runs.createRun({ workspaceId, workflowId: workflow.id, triggeredBy: ownerId, triggerKind: 'event' })
        await advanceWorkflowRun(deps, revoked.id)
        const { rows: [step] } = await pool.query('SELECT output FROM workflow_step_runs WHERE run_id=$1 AND step_id=$2', [revoked.id, 'collect'])
        expect(step?.output).toMatchObject({ __delivery: { status: 'skipped', reason: 'delivery_audience_unverified' } })
        expect(telegramSend).toHaveBeenCalledOnce()
        expect(credentials.mock.calls.every(args => JSON.stringify(args) === JSON.stringify([workspaceId, specialist, channelIntegrationId, 'telegram', channelId]))).toBe(true)
      }
    } finally { vi.unstubAllGlobals(); await fixture.cleanup() }
  })
})
