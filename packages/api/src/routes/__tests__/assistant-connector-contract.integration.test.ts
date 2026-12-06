/** Persisted assistant connector enablement, including multi-account overrides. */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createDbAssistantConnectorStore } from '../../db/assistant-connector-store.js'
import { getAppPool, getPool, query } from '../../db/client.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
afterAll(async () => { await getAppPool().end(); await getPool().end() })

let assistant: string, otherAssistant: string
const settings = () => createDbAssistantConnectorStore()
beforeEach(async () => {
  const owner = randomUUID(), workspace = randomUUID()
  assistant = randomUUID(); otherAssistant = randomUUID()
  await query("INSERT INTO users(id,auth_provider,auth_provider_id) VALUES($1::uuid,'test',$1::text)", [owner])
  await query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Connector contract',$2)", [workspace, owner])
  for (const id of [assistant, otherAssistant]) {
    await query("INSERT INTO assistants(id,workspace_id,owner_user_id,name,kind) VALUES($1,$2,$3,'Fixture assistant','standard')", [id, workspace, owner])
  }
})

describe('[COMP:api/assistant-connector-store] persisted read settings contract', () => {
  it('defaults on, falls back to the provider, lets the exact account override it, and isolates assistants', async () => {
    const account = 'imap:fixture-account'
    expect(await settings().isEnabled(assistant, account, 'imap')).toBe(true)
    expect(await settings().listForAssistant(assistant)).toEqual([])
    await settings().setEnabled(assistant, 'imap', false)
    expect(await settings().isEnabled(assistant, 'imap')).toBe(false)
    expect(await settings().isEnabled(assistant, account, 'imap')).toBe(false)
    await settings().setEnabled(assistant, account, true)
    expect(await settings().isEnabled(assistant, account, 'imap')).toBe(true)
    await settings().setEnabled(assistant, account, false)
    expect(await settings().isEnabled(assistant, account, 'imap')).toBe(false)
    expect((await settings().listForAssistant(assistant)).sort((a, b) => a.connectorId.localeCompare(b.connectorId))).toEqual([
      { connectorId: 'imap', enabled: false }, { connectorId: account, enabled: false },
    ])
    expect(await settings().isEnabled(otherAssistant, account, 'imap')).toBe(true)
    expect(await settings().listForAssistant(otherAssistant)).toEqual([])
  })
})
