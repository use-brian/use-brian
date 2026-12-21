/** [COMP:api/native-chat-read-cost] Full-context send, durable reply and follow-up. */
import { performance } from 'node:perf_hooks'
import { writeFile } from 'node:fs/promises'
import pg from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { LLMProvider } from '@use-brian/agent-runtime/providers/types.js'
import type { BootResult } from '../../boot.js'
import { withBootstrap } from '../../__tests__/fixtures/bootstrap-role.js'
import { authSessionStore } from '../../db/auth-session-store.js'
import { createDbCapabilityStore } from '../../db/capability-store.js'
import { createDbFileStore } from '../../db/file-store.js'
import { createDbWorkspaceFilesStore } from '../../db/workspace-files-store.js'
import { persistentContextFixture } from './fixtures/persistent-context.js'
import { openContextChatSession, seedContextChatMemory, seedSharedMemoryAncestry } from './fixtures/context-chat-memory.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const providerState = vi.hoisted(() => ({ provider: null as LLMProvider | null }))
vi.mock('../../boot/providers.register.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../boot/providers.register.js')>()
  return { ...original, async registerProviders(...args: Parameters<typeof original.registerProviders>) {
    const registered = await original.registerProviders(...args)
    if (!providerState.provider) throw new Error('Missing deterministic provider')
    registered.configuredProviders.setStaticProvider('gemini', true)
    args[0].late.provider = providerState.provider
    return { ...registered, provider: providerState.provider }
  } }
})

const secret = 'fictional-context-budget-secret'
const colorFact = 'Fixture permanent badge color is ultraviolet'
const reference = 'fictional-release-checklist.txt'
let boot: BootResult
let answer: string
let providerInputs: string[] = []
let requestedFileId: string | undefined
type Sample = { firstTextMs: number; completionMs: number }
const measurements: Record<string, Sample[]> = {}
let beforeOutput: (() => Promise<void>) | undefined

beforeAll(async () => {
  providerState.provider = {
    name: 'context-cost', models: ['fixture'],
    async *stream() {
      yield { type: 'message_start', model: 'fixture' }
      yield { type: 'text_delta', text: 'Fictional classifier reply' }
      yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
    },
    createSession(options) {
      return { async *send(messages) {
        providerInputs.push(JSON.stringify({ options, messages }))
        const discover = options.tools?.some(tool => tool.name === 'readChatHistory')
        if (discover || requestedFileId) {
          const fileId = requestedFileId
          if (!discover) requestedFileId = undefined
          const id = discover ? 'fixture_context_lookup' : 'fixture_file_lookup'
          yield { type: 'message_start', model: 'fixture' }
          yield { type: 'tool_use_start', id, name: discover ? 'readChatHistory' : 'readFileContent' }
          yield { type: 'tool_use_delta', id, input: JSON.stringify(discover ? {} : { fileId }) }
          yield { type: 'tool_use_end', id }
          yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } }
          return
        }
        await beforeOutput?.()
        yield { type: 'message_start', model: 'fixture' }
        yield { type: 'text_delta', text: answer }
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
      } }
    },
  }
  const { bootOpenApi } = await import('../../boot.js')
  boot = await bootOpenApi({ env: { JWT_SECRET: secret, NODE_ENV: 'test',
    API_URL: 'http://127.0.0.1:4000', APP_URL: 'http://127.0.0.1:3003' },
    runWorkers: false, startLocalSubscriptionProvider: false })
})
afterAll(async () => {
  await boot?.shutdown()
  const output = process.env.BRIAN_CONTEXT_CHAT_COST_OUTPUT
  if (output) await writeFile(output, JSON.stringify(measurements), { mode: 0o600 })
})

it.each(['sparse', 'dense'] as const)('finishes two context-aware turns within five seconds each with %s history', async history => {
  const f = await persistentContextFixture('internal')
  try {
    const { workspaceId, assistantId, ownerId } = f
    await f.pool.query("UPDATE workspaces SET plan='pro', department_read_v2=true WHERE id=$1", [workspaceId])
    const factId = await seedContextChatMemory(f, history === 'dense', secret, colorFact)
    await createDbCapabilityStore().grant({ assistantId, capability: 'files', grantedByUserId: ownerId })
    await createDbWorkspaceFilesStore().create(ownerId, { workspaceId, path: '/' + reference,
      parentPath: '/', name: reference, mime: 'text/plain', sizeBytes: 10, storageUri: 'fixture://' + reference,
      summary: 'Fictional release reference', createdByUserId: ownerId, sensitivity: 'internal' })
    const { session, token, deviceId } = await openContextChatSession(f, secret)
    const attachmentText = 'The fictional launch window opens on Thursday.'
    const attachment = await createDbFileStore().cache({
      sessionId: session.id, workspaceId, assistantId, userId: ownerId, fileName: 'launch-note.txt',
      mimeType: 'text/plain', content: attachmentText, sizeBytes: Buffer.byteLength(attachmentText),
    })
    const replies = ['Ultraviolet, with the release checklist for Thursday.', 'The checklist still specifies ultraviolet.']
    const questions = ['Read the launch note. Which day, badge color and checklist are we using?', 'Remind me why those go together.']
    const samples: Sample[] = []
    for (const [turn, message] of questions.entries()) {
      answer = replies[turn]!
      providerInputs = []
      requestedFileId = turn === 0 ? attachment.id : undefined
      let body = '', firstTextMs: number | undefined
      const start = performance.now()
      await request(boot.app).post('/api/chat').set('Authorization', 'Bearer ' + token)
        .send({ sessionId: session.id, assistantId, workspaceId, appOrigin: 'chat', model: 'pro', message,
          ...(turn === 0 ? { fileIds: [attachment.id] } : {}) })
        .buffer(true).parse((stream, done) => {
          stream.on('data', (chunk: Buffer) => {
            body += chunk.toString()
            if (firstTextMs === undefined && /(?:^|\n)event: text_delta\r?\ndata: [^\n]+\r?\n\r?\n/.test(body)) {
              firstTextMs = performance.now() - start
            }
          })
          stream.on('end', () => done(null, body))
          stream.on('error', done)
        }).expect(200)
      const completionMs = performance.now() - start
      expect(body).toContain('event: done')
      expect(body).not.toContain('event: error')
      expect(body).toContain('event: text_delta\ndata: ' + JSON.stringify({ text: answer }))
      if (firstTextMs === undefined) throw new Error('Missing first text frame')
      samples.push({ firstTextMs, completionMs })
      expect(providerInputs).toHaveLength(turn === 0 ? 3 : 2)
      expect(providerInputs[0]).not.toContain(colorFact)
      expect(providerInputs[0]).not.toContain(reference)
      expect(providerInputs[1]).toContain(colorFact)
      expect(providerInputs[1]).toContain(reference)
      if (turn === 0) {
        expect(providerInputs[0]).toContain(attachment.id)
        expect(providerInputs[2]).toContain(attachmentText)
      }
      if (turn > 0) expect(providerInputs[1]).toContain(replies[turn - 1])
      const reopened = await request(boot.app).get('/api/sessions/' + session.id + '/messages')
        .set('Authorization', 'Bearer ' + token).expect(200)
      expect(reopened.body.at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: answer }] })
    }
    // The immediate in-process provider adds no deliberate wait. HTTP through
    // stream closure is a conservative upper bound including durable completion.
    measurements[history] = samples
    console.info('[context-aware-chat]', history, 'completion_ms', samples.map(sample => Math.round(sample.completionMs)))
    // M7 checks the destination on each frame and fresh source rights at
    // dispatch and publication. Change each after the provider has its input.
    answer = 'Fictional reply subject to withdrawal'
    providerInputs = []
    beforeOutput = history === 'dense' ? async () => {
      await f.pool.query('UPDATE memories SET scope_held=true WHERE workspace_id=$1 AND id=$2', [workspaceId, factId])
    } : async () => { expect(await authSessionStore.revokeForUser(ownerId, deviceId)).toBe(true) }
    const response = await request(boot.app).post('/api/chat').set('Authorization', 'Bearer ' + token)
      .send({ sessionId: session.id, assistantId, workspaceId, appOrigin: 'chat', model: 'pro',
        message: 'What is the current permanent badge color?' }).expect(200)
    expect(providerInputs.some(input => input.includes(colorFact))).toBe(true)
    expect(response.text).toContain('event: error')
    if (history === 'sparse') expect(response.text).not.toContain(answer)
    const stored = await f.pool.query(
      'SELECT id FROM session_messages WHERE session_id=$1 AND content @> $2::jsonb',
      [session.id, JSON.stringify([{ type: 'text', text: answer }])],
    )
    expect(stored.rows).toEqual([])
    for (const sample of samples) expect(sample.completionMs).toBeLessThanOrEqual(5000)
  } finally {
    beforeOutput = undefined
    requestedFileId = undefined
    await boot.ctx.analytics.flush()
    await f.cleanup()
  }
}, 120_000)

it.each(['normal','once','persistent','then Memory','revoked'] as const)(
  'checks the original turn only on history interruption: %s', async scenario => {
  const f = await persistentContextFixture('internal')
  try {
    await f.pool.query("UPDATE workspaces SET plan='pro', department_read_v2=true WHERE id=$1", [f.workspaceId])
    await f.memory('Fictional context for a history lookup', f.ownerId)
    const { session, token, deviceId } = await openContextChatSession(f, secret)
    const message = 'What was the fictional context for this lookup?'
    answer = 'Fictional history recovered.'
    providerInputs = []
    const original = pg.Client.prototype.query
    let checks = 0, memoryReads = 0
    const captures: unknown[] = []
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const [sql, params] = args
      const run = (values: unknown[]) => Reflect.apply(original, this, values)
      if (typeof sql !== 'string') return run(args)
      if (sql.includes('read_session_authority_facts(') && sql.includes('s.last_turn_lease_token=$10')) checks++
      const history = sql.includes('SELECT public.capture_native_turn_conversation_record(')
      const memory = sql.includes('THEN public.capture_native_prompt_memory_sections')
      if (history) captures.push(params)
      if (memory) memoryReads++
      const interrupt = history && scenario !== 'normal' && (captures.length === 1 || scenario === 'persistent')
        || memory && scenario === 'then Memory'
      if (!interrupt) return run(args)
      const fail = async () => {
        if (scenario === 'revoked') expect(await authSessionStore.revokeForUser(f.ownerId,deviceId)).toBe(true)
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
      }
      const callback = args.at(-1)
      if (typeof callback !== 'function') return fail()
      void fail().catch(error => callback(error))
      return undefined
    } as typeof original)
    let response
    try {
      response = await request(boot.app).post('/api/chat').set('Authorization', 'Bearer ' + token)
        .send({ sessionId: session.id, assistantId: f.assistantId, workspaceId: f.workspaceId, appOrigin: 'chat', model: 'pro', message })
        .expect(200)
    } finally { spy.mockRestore() }
    expect(captures.length).toBeGreaterThan(0)
    expect(checks).toBe(scenario === 'normal' ? 0 : scenario === 'revoked' || scenario === 'persistent' ? 1 : 2)
    if (scenario === 'revoked' || scenario === 'persistent') {
      expect(captures).toHaveLength(scenario === 'revoked' ? 1 : 2)
      expect(providerInputs).toHaveLength(0)
      expect(memoryReads).toBe(0)
    } else {
      if (scenario !== 'normal') expect(captures[1]).toEqual(captures[0])
      expect(memoryReads).toBe(1)
      expect(providerInputs).toHaveLength(scenario === 'then Memory' ? 1 : 2)
    }
    if (scenario === 'once' || scenario === 'normal') {
      expect(response.text).not.toMatch(/event: error|57014|statement_timeout/)
      expect(response.text).toContain('event: done')
      const messages = await request(boot.app).get('/api/sessions/' + session.id + '/messages')
        .set('Authorization', 'Bearer ' + token).expect(200)
      expect(messages.body).toMatchObject([
        { role: 'user', content: [{ type: 'text', text: message }] },
        { role: 'assistant', content: [{ type: 'tool_use', name: 'readChatHistory' }] },
        { role: 'user', content: [{ type: 'tool_result' }] },
        { role: 'assistant', content: [{ type: 'text', text: answer }] },
      ])
    } else {
      expect(response.text).toContain('event: error')
      expect(response.text).toContain(scenario === 'revoked' ? 'authority_changed' : 'context_verification_unavailable')
      expect(response.text).not.toMatch(/event: done|event: text_delta|57014/)
    }
  } finally {
    await boot.ctx.analytics.flush()
    await f.cleanup()
  }
}, 120_000)

const interruptions = ['native_proof','ancestry','prompt_memory_capture','prompt_memory_projection','paired_prompt_memory_projection'] as const
it.each(interruptions.flatMap(phase => [true,false].map(persistent => ({phase,persistent}))))(
  'PostgreSQL read timeout in $phase during prompt preparation (persistent: $persistent)', async ({phase,persistent}) => {
  const f = await persistentContextFixture('internal')
  try {
    await f.pool.query("UPDATE workspaces SET plan='pro', department_read_v2=true WHERE id=$1", [f.workspaceId])
    // The packed reader falls back when its metadata bound exceeds 100 roots.
    const memoryCount = phase === 'prompt_memory_capture' || phase === 'prompt_memory_projection' ? 1 : 101
    for (let index = 0; index < memoryCount; index++) await f.memory(`Fictional retained context ${index}`, f.ownerId)
    const { session, token } = await openContextChatSession(f, secret)
    answer = 'Fictional context recovered.'
    const requestText = 'What is the retained context for this request?'
    const originalQuery = pg.Client.prototype.query
    let pairedClient: pg.Client | undefined
    let packedClient: pg.Client | undefined
    const packedPackets: unknown[] = []
    let observedSqlstate: unknown
    let timedProofs = 0
    const ancestryBatches: number[] = []
    providerInputs = []
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      // Interrupt the acquisition only. Storage and delivery run normally.
      const run = (queryArgs: unknown[]) => Reflect.apply(originalQuery, this, queryArgs)
      const [sql, params] = args
      if (typeof sql !== 'string') return run(args)
      const packedCapture = sql.includes('THEN public.capture_native_prompt_memory_sections')
      if (packedCapture && (phase === 'prompt_memory_projection' || phase === 'paired_prompt_memory_projection')) {
        packedClient = this
        return (run(args) as Promise<pg.QueryResult<{ value: unknown }>>).then(result => {
          packedPackets.push(result.rows[0]?.value)
          return result
        })
      }
      if (sql.includes("SELECT 'ranked' AS cohort,value,ordinality FROM read_native_memory_query_projection")) pairedClient = this
      const kinds = Array.isArray(params) ? params[1] : undefined
      const memoryBatch = sql.includes('FROM read_external_source_dependencies($1,$2,$3,$4)')
        && Array.isArray(kinds) && kinds.length > 0 && kinds.every(kind => kind === 'memory')
      if (memoryBatch) ancestryBatches.push(kinds.length)
      const groupedSelector = sql.startsWith('SELECT ARRAY(SELECT row_to_json(selected)')
        && sql.includes('AS ranked,') && sql.endsWith('AS workspace')
      let interrupt: boolean
      switch (phase) {
        case 'native_proof':
          interrupt = this === pairedClient && sql === 'SELECT capture_conversation_evidence($1,$2) AS value'
          break
        case 'ancestry':
          interrupt = memoryBatch && kinds.length === 100
          break
        case 'prompt_memory_capture':
          interrupt = packedCapture
          break
        case 'prompt_memory_projection':
          interrupt = this === packedClient && groupedSelector
          break
        case 'paired_prompt_memory_projection':
          interrupt = this === pairedClient && groupedSelector
      }
      if (!interrupt || !persistent && timedProofs) return run(args)
      timedProofs++
      const interrupted = (async () => {
        await run([phase === 'ancestry' ? "SET statement_timeout='25ms'" : "SET LOCAL statement_timeout='25ms'"])
        try {
          return await run([`WITH pause AS MATERIALIZED (SELECT $1::uuid AS workspace_id,pg_sleep(0.2))
            SELECT protected.* FROM pause CROSS JOIN LATERAL (${sql.replace(/\$1\b/, 'pause.workspace_id')}) protected`, params])
        } catch (error) {
          observedSqlstate = (error as { code?: unknown }).code
          throw error
        } finally {
          if (phase === 'ancestry') await run(['RESET statement_timeout'])
        }
      })()
      const callback = args.at(-1)
      if (typeof callback === 'function') {
        void interrupted.then(result => callback(null, result), error => callback(error))
        return undefined
      }
      return interrupted
    } as typeof originalQuery)
    let response
    try {
      response = await request(boot.app).post('/api/chat').set('Authorization', 'Bearer ' + token)
        .send({ sessionId: session.id, assistantId: f.assistantId, workspaceId: f.workspaceId, appOrigin: 'chat', model: 'pro', message: requestText })
        .expect(200)
    } finally { spy.mockRestore() }
    expect(observedSqlstate).toBe('57014')
    expect(timedProofs).toBe(persistent ? 2 : 1)
    if (phase === 'ancestry') expect(ancestryBatches).toEqual(persistent ? [100,100] : [100,100,1])
    if (phase === 'prompt_memory_projection') {
      expect(packedPackets).toHaveLength(2)
      for (const packet of packedPackets) expect(packet).toEqual(expect.objectContaining({ kind: 'sections', indexes: {
        ranked: expect.objectContaining({ state: 'admitted' }), workspace: expect.objectContaining({ state: 'admitted' }),
      } }))
      expect(pairedClient).toBeUndefined()
    }
    if (phase === 'paired_prompt_memory_projection') {
      expect(packedPackets).toEqual([expect.objectContaining({ kind: 'unsupported', reason: 'metadata_cohort_bound' })])
      expect(pairedClient).toBeDefined()
    }
    expect(providerInputs).toHaveLength(persistent ? 1 : 2)
    expect(providerInputs[0]).toContain(requestText)
    expect(providerInputs[0]).not.toContain('Fictional retained context')
    if (!persistent) {
      expect(providerInputs[1]).toContain('Fictional retained context')
      expect(response.text).toContain('event: done')
      expect(response.text).not.toMatch(/event: error|context_verification_unavailable|statement_timeout|57014/)
      const messages = await request(boot.app).get('/api/sessions/' + session.id + '/messages')
        .set('Authorization', 'Bearer ' + token).expect(200)
      expect(messages.body).toMatchObject([
        { role: 'user', content: [{ type: 'text', text: requestText }] },
        { role: 'assistant', content: [{ type: 'tool_use', name: 'readChatHistory' }] },
        { role: 'user', content: [{ type: 'tool_result' }] },
        { role: 'assistant', content: [{ type: 'text', text: answer }] },
      ])
      return
    }
    const errors = [...response.text.matchAll(/^event: error\r?\ndata: ([^\r\n]+)/gm)].map(frame => JSON.parse(frame[1]))
    expect(errors).toEqual([{ code: 'context_verification_unavailable',
      error: 'We couldn’t finish checking the context for this reply.', retrySafe: false, turnId: expect.stringMatching(/^[0-9a-f]{64}$/) }])
    expect(response.text).not.toMatch(/statement_timeout|57014|capture_conversation_evidence|event: text_delta|event: done/)
    const messages = await request(boot.app).get('/api/sessions/' + session.id + '/messages')
      .set('Authorization', 'Bearer ' + token).expect(200)
    expect(messages.body.map((message: { role: string }) => message.role)).toEqual(['user'])
    expect(messages.body[0].content).toEqual([{ type: 'text', text: requestText }])
    expect((await f.pool.query('SELECT status FROM sessions WHERE id=$1', [session.id])).rows).toEqual([{ status: 'failed' }])
    await boot.ctx.analytics.flush()
    const { rows } = await f.pool.query(`SELECT metadata FROM analytics_events WHERE session_id=$1 AND event_name='chat_route_error'`, [session.id])
    const verificationPhase = phase === 'paired_prompt_memory_projection' ? 'prompt_memory_projection' : phase
    expect(rows).toEqual([{ metadata: { error_type: 'ContextVerificationUnavailableError', error_message: 'context_verification_unavailable',
      verification_failure: 'statement_timeout', verification_phase: verificationPhase, verification_sqlstate_class: '57', stage: 'post_session' } }])
  } finally {
    await boot.ctx.analytics.flush()
    await f.cleanup()
  }
}, 120_000)

it('delivers a private chat reply with both a CRM self profile and an offered skill revision', async () => {
  const f = await persistentContextFixture()
  try {
    const { workspaceId, assistantId, ownerId } = f
    await f.pool.query("UPDATE workspaces SET plan='pro', department_read_v2=true WHERE id=$1", [workspaceId])
    const person = await f.pool.query<{ id: string }>(
      `INSERT INTO entities(workspace_id,kind,display_name,attributes,user_id,created_by_user_id,source)
       VALUES($1,'person','Fictional Profile','{"self":true,"profile":{"name":"Fictional Profile"}}',$2,$2,'manual') RETURNING id`,
      [workspaceId, ownerId],
    )
    await f.pool.query('UPDATE users SET entity_id=$1 WHERE id=$2', [person.rows[0].id, ownerId])
    const skill = await f.pool.query<{ id: string }>(
      `INSERT INTO workspace_skills(workspace_id,author_id,slug,name,description,content,sensitivity,state,activated_at)
       VALUES($1,$2,'fixture-inventory','Fixture inventory','Count fictional widgets','Count the widgets in the fixture.','internal','active',now()) RETURNING id`,
      [workspaceId, ownerId],
    )
    async function greet() {
      const { session, token } = await openContextChatSession(f, secret)
      providerInputs = []
      const response = await request(boot.app).post('/api/chat').set('Authorization', 'Bearer ' + token)
        .send({ workspaceId, assistantId, sessionId: session.id, appOrigin: 'chat', message: 'hi' })
        .expect(200)
      const reopened = await request(boot.app).get('/api/sessions/' + session.id + '/messages')
        .set('Authorization', 'Bearer ' + token).expect(200)
      return { stream: response.text, messages: reopened.body }
    }

    answer = 'Hello from the fixture.'
    for (const enabled of [false, true]) {
      if (enabled) await f.pool.query(
        'INSERT INTO workspace_skill_enablement(workspace_skill_id,assistant_id,enabled_by_user_id) VALUES($1,$2,$3)',
        [skill.rows[0].id, assistantId, ownerId],
      )
      const { stream, messages } = await greet()
      expect(stream).toContain('event: done')
      expect(providerInputs).toHaveLength(2)
      expect(providerInputs[0]).not.toContain('fixture-inventory')
      expect(providerInputs[1].includes('fixture-inventory')).toBe(enabled)
      expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: answer }] })
    }

    // Replacing the revision after model dispatch invalidates durable
    // publication, even while the original chat audience is still authorized.
    beforeOutput = async () => {
      await f.pool.query('UPDATE workspace_skills SET content=$2 WHERE id=$1', [skill.rows[0].id, 'Revised fixture instructions.'])
    }
    const { stream, messages } = await greet()
    expect(providerInputs[1]).toContain('fixture-inventory')
    expect(stream).toContain('event: error')
    expect(stream).not.toContain('event: done')
    expect(messages.map((row: { role: string }) => row.role)).toEqual(['user'])
  } finally {
    beforeOutput = undefined
    await boot.ctx.analytics.flush()
    await f.cleanup()
  }
}, 60_000)

it('shares packed Memory proof work and checks source access again before publishing', async () => {
  const f = await persistentContextFixture('internal')
  let restoreTracking = false
  try {
    restoreTracking = await withBootstrap(async db => {
      const { rows } = await db.query<{ allowed: boolean }>(
        "SELECT has_parameter_privilege('app_user','track_functions','SET') AS allowed",
      )
      if (rows[0].allowed) return false
      await db.query('GRANT SET ON PARAMETER track_functions TO app_user')
      return true
    })
    const { workspaceId, assistantId } = f
    await f.pool.query("UPDATE workspaces SET plan='pro', department_read_v2=true WHERE id=$1", [workspaceId])
    const { facts, sourceFile } = await seedSharedMemoryAncestry(f)
    const { session, token } = await openContextChatSession(f, secret)
    const post = (sessionId: string, authorization: string) => request(boot.app).post('/api/chat')
      .set('Authorization', 'Bearer ' + authorization).send({ workspaceId, assistantId, sessionId,
        appOrigin: 'chat', model: 'standard', message: 'What are the two fictional labels?' }).expect(200)
    const read = (sessionId: string, authorization: string) => request(boot.app).get('/api/sessions/' + sessionId + '/messages')
      .set('Authorization', 'Bearer ' + authorization).expect(200)

    const originalQuery = pg.Client.prototype.query
    const captures: Array<{ packet: unknown; calls: Map<string, number> }> = []
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const run = (queryArgs: unknown[]) => Reflect.apply(originalQuery, this, queryArgs)
      const [sql] = args
      if (typeof sql !== 'string' || !sql.includes('THEN public.capture_native_prompt_memory_sections_v2(')) return run(args)
      return (async () => {
        await run(["SET LOCAL track_functions='all'"])
        const counts = async () => (await run([`SELECT funcname,calls::int AS calls
          FROM pg_stat_xact_user_functions WHERE schemaname='public'`])).rows as Array<{ funcname: string; calls: number }>
        const before = new Map((await counts()).map(row => [row.funcname, row.calls]))
        const result = await run(args)
        const calls = new Map((await counts()).map(row => [row.funcname, row.calls - (before.get(row.funcname) ?? 0)]))
        captures.push({ packet: result.rows[0].value, calls })
        return result
      })()
    } as typeof originalQuery)
    answer = 'The two fictional labels are violet and orange.'
    providerInputs = []
    let response
    try { response = await post(session.id, token) } finally { spy.mockRestore() }
    expect(captures).toHaveLength(1)
    expect(captures[0].packet).toMatchObject({ kind: 'sections', indexes: {
      ranked: { state: 'admitted' }, workspace: { state: 'admitted' },
    } })
    expect(captures[0].calls.get('observe_native_prompt_memory_field_once')).toBe(6)
    expect(captures[0].calls.get('application_current_field_snapshot') ?? 0).toBe(0)
    expect(captures[0].calls.get('application_compute_field_envelope')).toBe(6)
    const { rows: masks } = await f.pool.query<{ rankedOnly: boolean }>(`
      SELECT 'created_at'=ANY(fields) AS "rankedOnly"
      FROM application_field_resources WHERE workspace_id=$1 AND type_key='memory' AND selection='query'
      GROUP BY fields ORDER BY "rankedOnly"`, [workspaceId])
    expect(masks).toEqual([{ rankedOnly: false }, { rankedOnly: true }])
    for (const fact of facts) expect(providerInputs.at(-1)).toContain(fact)
    expect(response.text).toContain('event: done')
    expect(response.text).toContain('event: assistant_message_saved')
    expect((await read(session.id, token)).body.at(-1)).toMatchObject({
      role: 'assistant', content: [{ type: 'text', text: answer }],
    })

    const pending = await openContextChatSession(f, secret)
    answer = 'Fictional reply whose upstream source is now held.'
    providerInputs = []
    beforeOutput = async () => {
      await f.pool.query('UPDATE workspace_files SET scope_held=true WHERE workspace_id=$1 AND id=$2', [workspaceId, sourceFile.id])
    }
    const invalidated = await post(pending.session.id, pending.token)
    beforeOutput = undefined
    for (const fact of facts) expect(providerInputs.at(-1)).toContain(fact)
    expect(invalidated.text).toContain('event: error')
    expect(invalidated.text).not.toContain('event: done')
    expect((await read(pending.session.id, pending.token)).body.map((row: { role: string }) => row.role)).toEqual(['user'])

    const fresh = await openContextChatSession(f, secret)
    providerInputs = []
    answer = 'There is no current source for the fictional labels.'
    const refreshed = await post(fresh.session.id, fresh.token)
    expect(refreshed.text).toContain('event: done')
    expect(refreshed.text).toContain('event: text_delta\ndata: ' + JSON.stringify({ text: answer }))
    expect(providerInputs).toHaveLength(2)
    for (const fact of facts) expect(providerInputs[1]).not.toContain(fact)
  } finally {
    beforeOutput = undefined
    if (restoreTracking) await withBootstrap(db => db.query('REVOKE SET ON PARAMETER track_functions FROM app_user'))
    await boot.ctx.analytics.flush()
    await f.cleanup()
  }
}, 60_000)
