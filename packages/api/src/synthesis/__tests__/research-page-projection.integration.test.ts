import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import { createExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import type { LLMProvider, StreamFn } from '@use-brian/agent-runtime/providers/types.js'
import { persistentContextFixture } from '../../application-platform/__tests__/fixtures/persistent-context.js'
import { createDbBlueprintRecordStore } from '../../db/blueprint-records-store.js'
import { createDbDocPageStore } from '../../db/doc-page-store.js'
import { createDbPageTemplateStore } from '../../db/page-templates-store.js'
import { createDbSavedViewStore } from '../../db/saved-views-store.js'
import { createDbWorkspaceGroupStore } from '../../db/workspace-group-store.js'
import { getAppPool, getPool, queryWithRLS } from '../../db/client.js'
import { createResearchSynthesizer } from '../research-synthesizer.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
afterAll(async () => { await getAppPool().end(); await getPool().end() })

describe('[COMP:api/synthesize] research findings at the actual Page write', () => {
  it.each([
    { scenario: 'eligible internal Page', cap: 'internal', sensitivity: 'internal', change: null, published: false, projected: true },
    { scenario: 'eligible published Page', cap: 'public', sensitivity: 'public', change: null, published: true, projected: true },
    { scenario: 'Page below the source floor', cap: 'public', sensitivity: 'internal', change: null, published: false, projected: false },
    { scenario: 'Page reclassified after the projector read', cap: 'internal', sensitivity: 'internal', change: 'page', published: false, projected: false },
    { scenario: 'eligible internal Teamspace Page', cap: 'public', sensitivity: 'internal', change: 'stable-teamspace', published: false, projected: true },
    { scenario: 'Teamspace reclassified without a Page revision', cap: 'public', sensitivity: 'internal', change: 'teamspace', published: false, projected: false },
  ] as const)('keeps the scoped record and checks the Page in its CAS ($scenario)', async ({ cap, sensitivity, change, published, projected }) => {
    const f = await persistentContextFixture()
    const pageId = randomUUID()
    const findings = 'Fictional research finding for the governed record.'
    try {
      let teamspaceId: string | null = null
      const compartments: string[] = []
      if (change === 'teamspace' || change === 'stable-teamspace') {
        const groups = createDbWorkspaceGroupStore()
        const team = await groups.createTeam(f.ownerId, f.workspaceId, { name: 'Fictional research department', key: 'research-department' })
        await groups.addMember(f.ownerId, team.id, f.ownerId)
        compartments.push(team.compartmentKey!)
        teamspaceId = randomUUID()
        await f.pool.query(`INSERT INTO teamspaces(id,workspace_id,name,sensitivity,workspace_group_id,created_by)
          VALUES($1,$2,'Fictional research department','internal',$3,$4)`, [teamspaceId, f.workspaceId, team.id, f.ownerId])
      }
      await f.pool.query(`INSERT INTO saved_views(id,workspace_id,created_by,name,entity,view_type,state,clearance,page,teamspace_id)
        VALUES($1,$2,$3,'Fictional research Page','tasks','table','saved',$4,'{"blocks":[]}',$5)`,
      [pageId, f.workspaceId, f.ownerId, cap, teamspaceId])
      if (published) await f.pool.query(`INSERT INTO page_grants(page_id,principal_type,principal_ref,role,indexable,created_by)
        VALUES($1,'published',$2,'view',false,$3)`, [pageId, pageId, f.ownerId])
      const original = await f.execution()
      const execution = createExecutionContext({ ...original, access: { ...original.security.access, compartments, mutationCompartments: compartments },
        authority: original.security.authority, writeDefaults: original.security.writeDefaults,
        destination: { clearance: 'internal', compartments, projectIds: [] } })
      const invocation = { execution, accumulator: new ContextScopeAccumulator({ sensitivity }) }
      const pages = createDbDocPageStore(), records = createDbBlueprintRecordStore()
      const pageTemplateStore = createDbPageTemplateStore()
      const template = await pageTemplateStore.create(f.ownerId, { workspaceId: f.workspaceId, name: 'Fictional research template',
        category: 'knowledge', blocks: [], extraction: {
          fields: [{ key: 'summary', heading: 'Summary', instruction: 'Summarize the findings.', type: 'string', required: true }], capture: [],
        } })
      if (change === 'page') {
        await queryWithRLS(f.ownerId, `INSERT INTO blueprint_records(workspace_id,blueprint_id,spec_snapshot,subject,anchor_key,
          source_kind,source_id,created_by,sensitivity,page_id) VALUES($1,$2,'[]','Earlier fictional fill',$3,'research',$4::uuid::text,$5,$6,$4::uuid)`,
        [f.workspaceId, template.id, `research-synthesis:${pageId}`, pageId, f.ownerId, sensitivity])
      }
      let requests = 0, checkedRace = false
      const stream: StreamFn = async function* (input) {
        yield { type: 'message_start', model: 'fixture' }
        const round = requests++
        if (round < 2) {
          const id = `synthesis-${round}`, name = round === 0 ? 'searchSource' : 'writeField'
          if (round === 1) expect(JSON.stringify(input.messages)).toContain(findings)
          yield { type: 'tool_use_start', id, name }
          yield { type: 'tool_use_delta', id, input: JSON.stringify(round === 0 ? {} : { key: 'summary', value: findings }) }
          yield { type: 'tool_use_end', id }
          yield { type: 'message_end', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } }
          return
        }
        yield { type: 'text_delta', text: 'Finished' }
        yield { type: 'message_end', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
      }
      const provider: LLMProvider = { name: 'fixture', models: ['fixture'], stream,
        createSession: options => ({ send: messages => stream({ ...options, messages }) }) }
      const run = createResearchSynthesizer({
        provider, model: 'fixture', resolveLlm: null, savedViewStore: createDbSavedViewStore(), blueprintRecordStore: records,
        crmStore: {} as never, taskStore: {} as never, workflowRunStore: {} as never, workspaceDirectory: {} as never,
        pageTemplateStore,
        docPageStore: { ...pages, async getVersionedPage(...input) {
          const snapshot = await pages.getVersionedPage(...input)
          expect(snapshot?.page).toBeTruthy()
          if (change && change !== 'stable-teamspace' && !checkedRace) {
            checkedRace = true
            if (change === 'page') await f.pool.query("UPDATE saved_views SET clearance='public' WHERE id=$1", [pageId])
            else await f.pool.query("UPDATE teamspaces SET sensitivity='public' WHERE id=$1", [teamspaceId])
          }
          return snapshot
        } },
      })
      const result = await run({ blueprintSlug: template.id, findings, pageId, workspaceId: f.workspaceId, userId: f.ownerId,
        assistantId: f.assistantId, invocation, sensitivity })

      expect(requests).toBe(3)
      expect(checkedRace).toBe(change === 'page' || change === 'teamspace')
      expect(result?.pageId).toBe(projected ? pageId : null)
      expect(await records.getById(f.ownerId, result!.recordId!)).toMatchObject({ sensitivity, status: 'complete',
        fields: { summary: findings }, pageId: projected ? pageId : null })
      const visible = (await f.pool.query('SELECT page FROM saved_views WHERE id=$1', [pageId])).rows[0].page
      expect(JSON.stringify(visible).includes(findings)).toBe(projected)
    } finally { await f.cleanup() }
  })
})
