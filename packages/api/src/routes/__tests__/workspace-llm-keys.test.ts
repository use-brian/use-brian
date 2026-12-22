import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceLlmProviderSettingsStore } from '../../db/workspace-llm-provider-settings.js'
import type { WorkspaceStore } from '../../db/workspace-store.js'
import { workspaceLlmKeysRoutes } from '../workspace-llm-keys.js'

describe('[COMP:api/workspace-llm-keys-route] Gemini credential validation', () => {
  it.each(['put', 'post'] as const)('validates key length but not provider prefixes via %s', async method => {
    const app = express()
    const set = vi.fn()
    const getMasked = vi.fn().mockResolvedValue({ provider: 'gemini', isSet: true, last4: 'test' })
    app.use(express.json(), (req, _res, next) => { req.userId = 'owner'; next() })
    app.use('/api/workspaces/:workspaceId/llm-keys', workspaceLlmKeysRoutes({
      workspaceStore: { getRole: vi.fn().mockResolvedValue('owner') } as unknown as WorkspaceStore,
      llmProviderSettingsStore: { set, getMasked } as unknown as WorkspaceLlmProviderSettingsStore,
    }))
    const url = '/api/workspaces/00000000-0000-4000-8000-000000000010/llm-keys'
    await request(app)[method](url).send({ apiKey: '' }).expect(400)
    await request(app)[method](url).send({ apiKey: 'x'.repeat(513) }).expect(400)
    expect(set).not.toHaveBeenCalled()
    expect(getMasked).not.toHaveBeenCalled()
    for (const apiKey of ['gemini-test', 'sk-sp-fictional-test']) {
      const accepted = await request(app)[method](url).send({ apiKey }).expect(200)
      expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey, provider: 'gemini' }))
      expect(accepted.body).toEqual({ provider: 'gemini', isSet: true, last4: 'test' })
    }
  })
})
