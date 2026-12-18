/** The canonical graph can project only its publication consumer's verified values. [COMP:api/native-turn-frame] */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyRLSGucs, getAppPool, getPool, rollbackAndRelease, runWithAgentAccess } from '../../db/client.js'
import { captureConversationQuery, conversationCaptureSources } from '../../db/conversation-store.js'
import { readRetainedContextFrame } from '../../db/session-context-revisions.js'
import { persistentContextFixture } from './fixtures/persistent-context.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

type Root = { kind: string; id: string; version: string }
type Graph = Record<string, Record<string, unknown>>
let f: Awaited<ReturnType<typeof persistentContextFixture>>

async function compare(roots: Root[]) {
  const { execution } = await f.modelContext(f.firstId)
  // Both private graph entrypoints run under the fixture owner with the same
  // caller settings. The separate publication suite exercises the app role.
  const client = await f.pool.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    await runWithAgentAccess(execution.security.access, () => applyRLSGucs(client, f.firstId, f.assistantId))
    const { rows: [graphs] } = await client.query<{ full: Graph; proof: Graph }>(
      `SELECT conversation_dag($1,$2,'[]') AS full,
        conversation_dag($1,$2,'{"projection":"publication"}') AS proof`,
      [f.workspaceId, JSON.stringify(roots)],
    )
    const values = (graph: Graph) => Object.fromEntries(Object.entries(graph)
      .filter(([key]) => key.startsWith('field:') || key.startsWith('native:'))
      .map(([key, entry]) => [key, entry?.value]))
    expect(values(graphs.proof)).toEqual(values(graphs.full))
    expect(graphs.proof.current).toEqual(graphs.full.current)
    return graphs
  } finally { await rollbackAndRelease(client) }
}

describe.sequential('[COMP:api/native-turn-frame] publication proof projection', () => {
  beforeAll(async () => { f = await persistentContextFixture(); await f.history() })
  afterAll(async () => {
    try { await f?.cleanup() }
    finally { await getAppPool().end(); await getPool().end() }
  })

  it('returns the same verified empty cohort', async () => {
    expect((await compare([])).proof).toEqual({ current: {} })
  })

  it('preserves mixed field and native values before and after a historical source hold', async () => {
    const selected = await readRetainedContextFrame(await f.modelContext(f.firstId), [], client =>
      captureConversationQuery(client, f.workspaceId, { sessionId: f.session.id, throughSequence: 3, topicThroughSequence: 2 }))
    const message = selected.history[2].row!
    const point = selected.history[2].sources[0]
    const native = { kind: 'session_message', id: message.id, version: '1' }
    const roots = [...conversationCaptureSources(selected, f.workspaceId)
      .map(source => ({ kind: source.resourceKind, id: source.resourceId, version: source.version })), native]
    const key = 'field:' + point.resourceId + ':' + point.version
    const { full, proof } = await compare(roots)
    expect(proof[key].value).toMatchObject({ held: false })
    expect(proof['native:session_message:' + native.id + ':1'].value).toBe(true)
    // Enforce a bounded proof representation at the consumer boundary independent
    // of machine speed. The complete query includes domain children and point rows.
    expect(JSON.stringify(proof).length).toBeLessThan(JSON.stringify(full).length / 2)
    await f.pool.query(`INSERT INTO scope_resource_states
      (workspace_id,resource_kind,resource_id,resource_version,review_state,classification_revision,holding_reason)
      VALUES ($1,'session_message',$2,'1','held',1,'Fictional historical source hold')`, [f.workspaceId, message.id])
    const held = await compare(roots)
    expect(held.proof[key].value).not.toMatchObject({ held: false })
  })
})
