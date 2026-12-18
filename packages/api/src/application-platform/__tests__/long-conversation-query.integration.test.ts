/** Full bounded dialogue, including its historical query-domain ancestry. [COMP:api/native-turn-frame] */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getAppPool, getPool } from '../../db/client.js'
import { readRetainedContextFrame, writeSessionContextRevision } from '../../db/session-context-revisions.js'
import { captureConversationQuery, conversationCaptureSources } from '../../db/conversation-store.js'
import { persistentContextFixture } from './fixtures/persistent-context.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const messageCount = 680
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
      (workspace_id,session_id,sequence_num,channel_message_id,role,content,sensitivity,compartments,project_ids,scope_version,scope_held)
      SELECT $1,$2,n,'fixture-message-'||n,CASE WHEN n%2=0 AND n<$3::int THEN 'assistant' ELSE 'user' END,
        jsonb_build_array(jsonb_build_object('type','text','text','Fictional dialogue '||n||' '||repeat('example ',18))),
        'internal','{}','{}',1,false FROM generate_series(4,$3::int) n`, [f.workspaceId, f.session.id, messageCount])
    const sequences = Array.from({ length: annotationCount }, (_, index) => index === annotationCount - 1 ? 403 : 257 + index * 4)
    const parents = await f.pool.query<{ id: string; sequence_num: number }>(
      'SELECT id,sequence_num FROM session_messages WHERE session_id=$1 AND sequence_num=ANY($2::int[]) ORDER BY sequence_num',
      [f.session.id, sequences],
    )
    expect(parents.rows).toHaveLength(annotationCount)
    // The newest historical heads bind hundreds of fields and earlier annotation
    // revisions, as well as the receipt for their own historical query domain.
    for (const [index, parent] of parents.rows.entries()) {
      const through = parent.sequence_num - 1
      const includeAnnotations = index >= annotationCount - 2
      const historical = await capture(through, includeAnnotations ? through : 0)
      const sources = includeAnnotations
        ? conversationCaptureSources(historical, f.workspaceId)
        : [historical.history[0].sources[0]]
      const annotation = await writeSessionContextRevision({
        sessionId: f.session.id, parentId: parent.id, kind: 'message_annotation',
        content: { topicLabel: 'Fictional topic ' + index, topicConfidence: 0.9, replyToText: null },
        authority: await f.modelContext(f.firstId),
        derivation: { producer: 'fixture:historical-topic', sources },
      })
      expect(annotation).not.toBeNull()
    }
  }, 480_000)

  afterAll(async () => {
    try { await f?.cleanup() }
    finally { await getAppPool().end(); await getPool().end() }
  })

  it('delivers the complete ordered selection, its topic heads and both domain receipts', async () => {
    const current = await capture(messageCount, messageCount - 1)
    const history = current.history.slice(1).map(row => row.row!)
    expect(history.map(message => message.sequenceNum)).toEqual(Array.from({ length: messageCount }, (_, index) => index + 1))
    expect(history[0].content).toEqual([{ type: 'text', text: 'Fictional earlier request' }])
    expect(history.at(-1)?.content).toEqual([{ type: 'text', text: expect.stringContaining(`Fictional dialogue ${messageCount} `) }])
    expect(current.annotations.slice(1).map(row => row.row!.topicLabel)).toEqual(
      Array.from({ length: annotationCount }, (_, index) => 'Fictional topic ' + index),
    )
    for (const rows of [current.history, current.annotations]) {
      expect(rows[0].row).toBeNull()
      expect(rows[0].sources[0]).toMatchObject({ workspaceId: f.workspaceId, resourceKind: 'application_field' })
      for (const row of rows.slice(1)) expect(rows[0].sources).toContainEqual(row.sources[0])
    }
  }, 30_000)

  it('publishes a topic from the complete admitted field cohort', async () => {
    const selected = await capture(messageCount, messageCount - 1)
    const sources = conversationCaptureSources(selected, f.workspaceId)
    const parentId = selected.history.at(-1)!.row!.id
    const annotation = await writeSessionContextRevision({
      sessionId: f.session.id, parentId, kind: 'message_annotation',
      content: { topicLabel: 'Current fictional topic', topicConfidence: 0.9, replyToText: null },
      authority: await f.modelContext(f.firstId), derivation: { producer: 'fixture:complete-topic', sources },
    })
    expect(annotation?.parentId).toBe(parentId)
    expect(sources.length).toBeGreaterThan(messageCount)
    const after = await capture(messageCount, messageCount)
    expect(after.annotations.at(-1)?.row).toMatchObject({ sequenceNum: messageCount, topicLabel: 'Current fictional topic' })
  }, 120_000)

  it('rechecks a held source and withdraws only the topic heads that depended on its historical selection', async () => {
    await f.pool.query(`INSERT INTO scope_resource_states
      (workspace_id,resource_kind,resource_id,resource_version,review_state,classification_revision,holding_reason)
      SELECT workspace_id,'session_message',id,scope_version::text,'held',1,'Fictional historical source hold'
      FROM session_messages WHERE session_id=$1 AND sequence_num=400`, [f.session.id])
    const current = await capture(messageCount, messageCount)
    expect(current.history).toHaveLength(messageCount)
    expect(current.history.some(row => row.row?.sequenceNum === 400)).toBe(false)
    expect(current.history[1].row?.sequenceNum).toBe(1)
    expect(current.annotations.slice(1).map(row => row.row!.topicLabel)).toEqual(
      Array.from({ length: annotationCount - 2 }, (_, index) => 'Fictional topic ' + index),
    )
  }, 30_000)
})
