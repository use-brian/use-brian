/** [COMP:brand/prompt-context] Approved Brand context on the actual public link. */
import { emptyBrandRecord } from '@use-brian/shared'
import { chatTierDefaults } from '@use-brian/shared/model-registry'
import type { LLMProvider, StreamFn } from '@use-brian/agent-runtime/providers/types.js'
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { persistentContextFixture } from '../../application-platform/__tests__/fixtures/persistent-context.js'
import { publicChatRoutes } from '../../routes/public-chat.js'
import { createBrandStore } from '../brand-store.js'
import { createChatLinkStore } from '../chat-link-store.js'
import { createDbCapabilityStore } from '../capability-store.js'
import { getAppPool, getPool } from '../client.js'
import { initializeConversationVisibility, publicConversationHistoryActive } from '../conversation-visibility.js'
import { createDbMemoryStore } from '../memory-store.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
const proModel = chatTierDefaults().pro

beforeAll(async () => {
  await initializeConversationVisibility()
  expect(publicConversationHistoryActive()).toBe(true)
}, 120_000)
afterAll(async () => { await getAppPool().end(); await getPool().end() })

describe('[COMP:brand/prompt-context] public link Brand context', () => {
  it('publishes only the approved Brand digest within the link conversation cap', async () => {
    const f = await persistentContextFixture()
    const links = createChatLinkStore()
    const brands = createBrandStore()
    const capabilities = createDbCapabilityStore()
    const visitorId = 'fictional-brand-visitor'
    let linkId: string | undefined
    try {
      await f.pool.query('UPDATE workspaces SET external_sharing_enabled=true WHERE id=$1', [f.workspaceId])
      await capabilities.grant({ assistantId: f.assistantId, capability: 'brand', grantedByUserId: f.ownerId })
      const link = await links.create({ assistantId: f.assistantId, createdBy: f.ownerId })
      linkId = link.id
      const approvedName = 'Fictional Approved Brand'
      const draftName = 'Fictional Unapproved Brand'
      const brand = await brands.create(f.ownerId, f.workspaceId, {
        name: 'Fictional Brand Record', slug: 'fictional-brand', sensitivity: 'public', draft: emptyBrandRecord(approvedName),
      })
      expect(await brands.approve(f.ownerId, f.workspaceId, brand.id, f.ownerId)).toBeTruthy()
      expect(await brands.saveDraft(f.ownerId, f.workspaceId, brand.id, emptyBrandRecord(draftName))).toBeTruthy()

      const prompts: string[] = []
      let usedDiscovery = false
      const answer: StreamFn = async function* (input) {
        prompts.push(JSON.stringify({ systemPrompt: input.systemPrompt, messages: input.messages }))
        yield { type: 'message_start', model: proModel }
        if (!usedDiscovery && input.tools?.some(tool => tool.name === 'readChatHistory')) {
          usedDiscovery = true
          const id = 'brand-context'
          yield { type: 'tool_use_start', name: 'readChatHistory', id }
          yield { type: 'tool_use_delta', input: '{}', id }
          yield { type: 'tool_use_end', id }
          yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } }
          return
        }
        yield { type: 'text_delta', text: 'Fictional public answer' }
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
      }
      const provider: LLMProvider = { name: 'fixture', models: [proModel], stream: answer,
        createSession(options) { return { send: messages => answer({ ...options, messages }) } } }
      const app = express().use(express.json()).use('/api', publicChatRoutes({
        chatLinkStore: links, provider, tools: new Map(), systemPrompt: 'Fictional public Brand turn',
        memoryStore: createDbMemoryStore(), capabilityStore: capabilities,
      }))
      const send = (message: string) => request(app).post(`/api/public/chat/${link.token}/messages`).send({ visitorId, message })
      await send('Fictional first public request').expect(200)
      expect(usedDiscovery).toBe(true)
      expect(prompts.join('\n')).toContain(approvedName)
      expect(prompts.join('\n')).not.toContain(draftName)

      await f.pool.query("UPDATE workspace_brands SET sensitivity='confidential' WHERE id=$1", [brand.id])
      prompts.length = 0
      usedDiscovery = false
      await send('Fictional second public request').expect(200)
      expect(usedDiscovery).toBe(true)
      expect(prompts.join('\n')).not.toContain(approvedName)
      expect(prompts.join('\n')).not.toContain(draftName)
    } finally {
      await f.cleanup()
      if (linkId) await f.pool.query("DELETE FROM users WHERE auth_provider='channel' AND auth_provider_id=$1", [`chatlink:${linkId}:${visitorId}`])
    }
  })
})
