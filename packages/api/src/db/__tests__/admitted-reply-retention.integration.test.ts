import { afterAll, describe, expect, it } from 'vitest'
import { executionToolContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { boundScopeSources } from '@use-brian/agent-runtime/security/source-evidence.js'
import { persistentContextFixture } from '../../application-platform/__tests__/fixtures/persistent-context.js'
import { admitModelInput, createTurnDeliveryAdmission } from '../../context-scope/admission.js'
import { getAppPool, getPool } from '../client.js'
import { publishBufferedWebConversation, publishNativeSessionMessageBatch } from '../conversation-store.js'
import { createBufferedWebPublication } from '../conversation-publication-recovery.js'
import { addSessionMessage } from '../sessions.js'
import { takeTurnLease } from '../../turn/lease.js'
import { readNativeConversationHistory } from '../chat-presentation.js'
import { authSessionStore } from '../auth-session-store.js'
const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

afterAll(async () => { await getAppPool().end(); await getPool().end() })
describe.sequential('[COMP:api/native-turn-frame] admitted original reply retention', () => {
  it.each([false,true])('saves after membership withdrawal with full lineage while later history still refuses (buffered=%s)', async buffered => {
    const f = await persistentContextFixture()
    try {
      const history = await f.history()
      const authored = await addSessionMessage({ sessionId:f.session.id, role:'user', senderUserId:f.firstId,
        content:[{type:'text',text:'Fictional current member input.'}],scope:f.envelope })
      history.push(authored)
      const slot = await takeTurnLease({ sessionId: f.session.id, admission: 'room', assistantId: f.assistantId })
      if (!slot.taken) throw new Error('Fixture did not acquire its original turn')
      const authority = await f.modelContext(f.firstId)
      authority.accumulator.note({ sources: history.flatMap(boundScopeSources) })
      const context = { ...executionToolContext(authority.execution, { appId: 'fixture' }), scopeAccumulator: authority.accumulator }
      const delivery = createTurnDeliveryAdmission(authority.execution, authority.accumulator, f.session, undefined, f.envelope)!
      await admitModelInput(context)
      const admittedReply = delivery.retainAdmittedReply(context,slot.token)!
      const operation = buffered ? createBufferedWebPublication(authority,authored.id,slot.token) : undefined
      const device = (await authSessionStore.create(f.firstId, { deviceLabel: 'Admitted reply fixture', userAgent: null, ipAddress: null }))!
      await f.pool.query('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [f.workspaceId, f.firstId])
      const sources = authority.accumulator.evidence.sources!
      const input = { sessionId: f.session.id, authority, derivation: { producer: 'fixture:admitted-reply', sources },
        derivationTarget: f.envelope, messages: [{ role: 'assistant', senderAssistantId: f.assistantId,
          content: [{ type: 'text', text: 'Fictional admitted reply retained after withdrawal.' }] }],
        publication: { turnToken: slot.token } }
      // The ordinary writer still refuses the same withdrawn principal.
      await expect(publishNativeSessionMessageBatch(input)).rejects.toBeTruthy()
      const command={ ...input, publication: { ...input.publication, admittedReply } }
      const saved = operation ? await publishBufferedWebConversation({...command,operation}) : await publishNativeSessionMessageBatch(command)
      expect(saved).toHaveLength(1)
      const lineage = (await f.pool.query(`WITH RECURSIVE edges(kind,id,version) AS (
        SELECT source_kind,source_id,source_version FROM scope_derivations d JOIN scope_derivation_sources e
          ON e.workspace_id=d.workspace_id AND e.derivation_id=d.id
          WHERE d.workspace_id=$1 AND d.resource_kind='session_message' AND d.resource_id=$2
        UNION SELECT e.source_kind,e.source_id,e.source_version FROM edges p JOIN scope_derivations d
          ON d.workspace_id=$1 AND d.resource_kind=p.kind AND d.resource_id=p.id AND d.resource_version=p.version
          JOIN scope_derivation_sources e ON e.workspace_id=d.workspace_id AND e.derivation_id=d.id
      ) SELECT id::text FROM edges`, [f.workspaceId, saved[0].id])).rows.map(row => row.id)
      for (const source of sources) expect(lineage).toContain(source.resourceId)
      await expect(readNativeConversationHistory({ userId: f.firstId, authSessionId: device.id,
        authVersion: device.authVersion }, f.session.id)).rejects.toBeTruthy()
      expect((await f.pool.query('SELECT id FROM session_messages WHERE id=$1', [saved[0].id])).rowCount).toBe(1)
      delivery.dispose()
    } finally { await f.cleanup() }
  }, 45_000)

  it('rejects an app-owned temporary carrier instead of treating JSON or GUCs as admission', async () => {
    const client = await getAppPool().connect()
    try {
      await client.query('BEGIN')
      await client.query('CREATE TEMP TABLE native_admitted_reply_retention(binding jsonb NOT NULL) ON COMMIT DROP')
      await client.query('INSERT INTO pg_temp.native_admitted_reply_retention VALUES($1)', [JSON.stringify({ admitted: true })])
      await expect(client.query('SELECT lock_native_session_context_publication(NULL,NULL)')).rejects.toMatchObject({ code: '42501', message: 'native_admitted_reply_carrier_invalid' })
    } finally { await client.query('ROLLBACK'); client.release() }
  })
})
