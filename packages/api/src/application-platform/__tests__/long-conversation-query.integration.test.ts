/** Full bounded dialogue, including its historical query-domain ancestry. [COMP:api/native-turn-frame] */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getAppPool, getPool } from '../../db/client.js'
import { readRetainedContextFrame, writeSessionContextRevision } from '../../db/session-context-revisions.js'
import { captureConversationQuery } from '../../db/conversation-store.js'
import { persistentContextFixture } from './fixtures/persistent-context.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const messageCount = 540
const annotationCount = 38
let f: Awaited<ReturnType<typeof persistentContextFixture>>

async function capture(throughSequence: number, topicThroughSequence: number) {
  const authority = await f.modelContext(f.firstId)
  return readRetainedContextFrame(authority, [], async client => {
    await client.query("SET LOCAL statement_timeout='15s'")
    return captureConversationQuery(client, f.workspaceId, { sessionId: f.session.id, throughSequence, topicThroughSequence })
  })
}

describe.sequential('[COMP:api/native-turn-frame] full history of a long conversation', () => {
  beforeAll(async () => {
    f = await persistentContextFixture()
    await f.history()
    await f.pool.query(`INSERT INTO session_messages
      (workspace_id,session_id,sequence_num,role,content,sensitivity,compartments,project_ids,scope_version,scope_held)
      SELECT $1,$2,n,CASE WHEN n%2=0 THEN 'assistant' ELSE 'user' END,
        jsonb_build_array(jsonb_build_object('type','text','text','Fictional dialogue '||n||' '||repeat('example ',18))),
        'internal','{}','{}',1,false FROM generate_series(4,$3::int) n`, [f.workspaceId, f.session.id, messageCount])
    const parents = await f.pool.query<{ id: string }>(
      'SELECT id FROM session_messages WHERE session_id=$1 ORDER BY sequence_num DESC LIMIT $2 OFFSET 1',
      [f.session.id, annotationCount],
    )
    // Each real publication binds its own earlier selector. The final capture must
    // freshly check all overlapping domains even though their point receipts overlap.
    for (const [index, parent] of parents.rows.entries()) {
      const historical = await capture(256 + index * 4, 0)
      const annotation = await writeSessionContextRevision({
        sessionId: f.session.id, parentId: parent.id, kind: 'message_annotation',
        content: { topicLabel: 'Fictional topic ' + index, topicConfidence: 0.9, replyToText: null },
        authority: await f.modelContext(f.firstId),
        derivation: { producer: 'fixture:historical-topic', sources: [historical.history[0].sources[0]] },
      })
      expect(annotation).not.toBeNull()
    }
  }, 360_000)

  afterAll(async () => {
    try { await f?.cleanup() }
    finally { await getAppPool().end(); await getPool().end() }
  })

  it('delivers the complete ordered selection, its topic heads and both domain receipts', async () => {
    const current = await capture(messageCount, messageCount - 1)
    const history = current.history.slice(1).map(row => row.row!)
    expect(history.map(message => message.sequenceNum)).toEqual(Array.from({ length: messageCount }, (_, index) => index + 1))
    expect(history[0].content).toEqual([{ type: 'text', text: 'Fictional earlier request' }])
    expect(history.at(-1)?.content).toEqual([{ type: 'text', text: expect.stringContaining('Fictional dialogue 540 ') }])
    expect(current.annotations.slice(1).map(row => row.row!.topicLabel)).toEqual(
      Array.from({ length: annotationCount }, (_, index) => 'Fictional topic ' + (annotationCount - 1 - index)),
    )
    for (const rows of [current.history, current.annotations]) {
      expect(rows[0].row).toBeNull()
      expect(rows[0].sources[0]).toMatchObject({ workspaceId: f.workspaceId, resourceKind: 'application_field' })
      for (const row of rows.slice(1)) expect(rows[0].sources).toContainEqual(row.sources[0])
    }
  }, 30_000)

  it('rechecks a held source and withdraws only the topic heads that depended on its historical selection', async () => {
    await f.pool.query(`INSERT INTO scope_resource_states
      (workspace_id,resource_kind,resource_id,resource_version,review_state,classification_revision,holding_reason)
      SELECT workspace_id,'session_message',id,scope_version::text,'held',1,'Fictional historical source hold'
      FROM session_messages WHERE session_id=$1 AND sequence_num=400`, [f.session.id])
    const current = await capture(messageCount, messageCount - 1)
    expect(current.history).toHaveLength(messageCount)
    expect(current.history.some(row => row.row?.sequenceNum === 400)).toBe(false)
    expect(current.history[1].row?.sequenceNum).toBe(1)
    expect(current.annotations.slice(1).map(row => row.row!.topicLabel)).toEqual(
      Array.from({ length: annotationCount - 2 }, (_, index) => 'Fictional topic ' + (annotationCount - 3 - index)),
    )
  }, 30_000)
})
