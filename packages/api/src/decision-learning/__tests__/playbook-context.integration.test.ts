import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { ContextScopeAccumulator } from '@use-brian/agent-runtime/security/context-scope.js'
import type { ExecutionDestinationScope } from '@use-brian/agent-runtime/security/destination-scope.js'
import { createExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { briefFixture, researchMessage, researchSession } from '../../research/__tests__/fixture.js'
import { getAppPool, getPool } from '../../db/client.js'
import { loadDecisionPlaybookContext } from '../playbook-context.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
const pool = getPool()
afterAll(async () => { await getAppPool().end(); await pool.end() })

const RULE = 'Lead with a short summary, then list the findings as bullet points.'

describe('[COMP:api/decision-playbook-context] model prompt through the installed read boundary', () => {
  it('filters decision guidance and research lessons before returning prompt text and keeps evidence for admitted rules', async () => {
    const f = await briefFixture()
    const workspaceId = f.workspaceId, userId = f.people.financeLead, assistantId = f.assistants.brian
    const team = `team:${f.finance}`, project = `project:${f.projectId}`
    // Seed one already-admitted lesson and its support so the regression reaches
    // the real prompt loader independently of the feedback capture workflow.
    const sessionId = await researchSession(f, userId)
    const messageId = await researchMessage(f, sessionId, 'user', 'Prefer an opening summary.', userId)
    const [activityId, eventId, lessonId] = [randomUUID(), randomUUID(), randomUUID()]
    await pool.query(`INSERT INTO research_activities(id,workspace_id,session_id,actor_user_id,assistant_id,entry,idempotency_key)
      VALUES($1,$2,$3,$4,$5,'explicit',$1::uuid::text)`, [activityId, workspaceId, sessionId, userId, assistantId])
    await pool.query(`INSERT INTO decision_events(id,idempotency_key,workspace_id,actor_user_id,assistant_id,session_id,
        event_kind,source_kind,source_id,declared_scope,visibility,sensitivity)
      VALUES($1,$1::uuid::text,$2,$3,$4,$5,'research.followup_recorded','session_message',$6,'user','owner','internal')`,
      [eventId, workspaceId, userId, assistantId, sessionId, messageId])
    await pool.query(`INSERT INTO research_feedback(workspace_id,activity_id,message_id,message_version,actor_user_id,output_key,
        association,decision_event_id,sensitivity,compartments)
      VALUES($1,$2,$3,1,$4,'fixture','explicit_reply',$5,'internal',$6)`, [workspaceId, activityId, messageId, userId, eventId, [team]])
    await pool.query(`INSERT INTO assistant_playbook_rules(id,workspace_id,assistant_id,rule,status,created_by,
        applies_to_user_id,applicability_kind,research_scope,decision_sensitivity,semantic_key)
      VALUES($1,$2,$3,$4,'active','research_reflection',$5,'research','user','internal',$1::uuid::text)`, [lessonId, workspaceId, assistantId, RULE, userId])
    await pool.query(`INSERT INTO decision_derivations(workspace_id,decision_event_id,artifact_kind,artifact_id,relation)
      VALUES($1,$2,'assistant_playbook_rule',$3,'supports')`, [workspaceId, eventId, lessonId])
    await pool.query(`INSERT INTO assistant_playbook_rules(assistant_id,rule,status,created_by,applies_to_user_id,decision_sensitivity,decision_compartments,decision_project_ids)
      VALUES ($1,'General public rule','active','owner',NULL,'public','{}','{}'),
             ($1,'Confidential rule','active','owner',NULL,'confidential','{}','{}'),
             ($1,'Department rule','active','owner',NULL,'internal',$3,'{}'),
             ($1,'Project rule','active','owner',NULL,'internal',$4,$5),
             ($1,'Personal rule','active','decision_reflection',$2,'public','{}','{}')`, [assistantId, userId, [team], [project], [f.projectId]])

    const load = async (destination: ExecutionDestinationScope, sharedAudience = false) => {
      const execution = createExecutionContext({
        identity: { kind: 'attended', principal: { kind: 'workspace_member', userId } },
        ownership: { kind: 'workspace', workspaceId },
        access: { userId, workspaceId, assistantId, assistantKind: 'primary', clearance: 'internal', compartments: [team, project],
          mutationCompartments: [team, project], projectIds: [f.projectId], visibilityAssistantIds: [assistantId],
          departmentRead: { userId, workspaceId, assistantId, base: 'internal', departments: { [f.finance]: 'internal' },
            projects: { [f.projectId]: 'member' }, contextDepartment: null, binding: null, cap: null } },
        destination,
        writeDefaults: { compartments: [], projectIds: [] },
        authority: { assertCurrent: async () => {}, execute: async operation => operation() },
        lifecycle: { sessionId: sessionId, channelId: 'fixture', channelType: 'web', abortSignal: new AbortController().signal },
      })
      const accumulator = new ContextScopeAccumulator()
      const result = await loadDecisionPlaybookContext({ workspaceId, assistantId, actorUserId: userId, externalPrincipal: false,
        operationKind: 'chat_turn', operationId: randomUUID(), logLabel: 'test', research: { projectId: null },
        invocation: { execution, accumulator, sharedAudience } })
      expect(result.readFailed).toBe(false)
      return { rules: result.playbookRules.sort(), evidence: accumulator.evidence }
    }

    await expect(load({ clearance: 'public', compartments: [], projectIds: [] }, true)).resolves.toEqual({
      rules: ['General public rule'], evidence: { sensitivity: 'public', compartments: [], projectIds: [] },
    })
    await expect(load({ clearance: 'internal', compartments: [], projectIds: [] })).resolves.toEqual({
      rules: ['General public rule', 'Personal rule'], evidence: { sensitivity: 'public', compartments: [], projectIds: [] },
    })
    await expect(load({ clearance: 'confidential', compartments: [team, project], projectIds: [f.projectId] })).resolves.toEqual({
      rules: ['Department rule', 'General public rule', RULE, 'Personal rule', 'Project rule'].sort(),
      evidence: { sensitivity: 'internal', compartments: [team, project].sort(), projectIds: [f.projectId] },
    })
  })
})
