import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceLlmProviderSettingsStore } from '../../db/workspace-llm-provider-settings.js'
import type { WorkspaceStore } from '../../db/workspace-store.js'
import { workspaceLlmKeysRoutes } from '../workspace-llm-keys.js'

describe('[COMP:api/workspace-llm-keys-route] Gemini credential validation', () => {
  it.each(['put', 'post'] as const)('rejects subscription keys before storing them via %s', async method => {
    const app = express()
    const set = vi.fn()
    const getMasked = vi.fn().mockResolvedValue({ provider: 'gemini', isSet: true, last4: 'test' })
    app.use(express.json(), (req, _res, next) => { req.userId = 'owner'; next() })
    app.use('/api/workspaces/:workspaceId/llm-keys', workspaceLlmKeysRoutes({
      workspaceStore: { getRole: vi.fn().mockResolvedValue('owner') } as unknown as WorkspaceStore,
      llmProviderSettingsStore: { set, getMasked } as unknown as WorkspaceLlmProviderSettingsStore,
    }))
    const url = '/api/workspaces/00000000-0000-4000-8000-000000000010/llm-keys'
    const rejected = await request(app)[method](url).send({ apiKey: ' sk-sp-fictional ' }).expect(400)
    expect(rejected.text).not.toContain('sk-sp-fictional')
    expect(set).not.toHaveBeenCalled()
    expect(getMasked).not.toHaveBeenCalled()
    const accepted = await request(app)[method](url).send({ apiKey: 'gemini-test' }).expect(200)
    expect(set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ apiKey: 'gemini-test', provider: 'gemini' }))
    expect(accepted.body).toEqual({ provider: 'gemini', isSet: true, last4: 'test' })
  })
})
