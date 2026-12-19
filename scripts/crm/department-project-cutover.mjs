import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID as id } from 'node:crypto'
import pg from 'pg'
import { register } from 'tsx/esm/api'
import { seedConsent } from './department-project-consent.mjs'
import { seedPrivateHistory, filePrivateMessage, verifyPrivateHistory } from './department-project-private-history.mjs'
import { verifyQuarantineGovernance } from './department-project-quarantine-governance.mjs'
import { createLocalFixture } from './local-fixture.mjs'

const [flag, pgBin] = process.argv.slice(2)
if (flag !== '--pg-bin' || !pgBin) throw new Error('Usage: node scripts/crm/department-project-cutover.mjs --pg-bin <PostgreSQL 18 bin directory with pgvector>')
const cutoverFile = '8401_all_workspace_department_project_cutover.sql'
// Fixed ordering: migrate the second tenant first, then hit the first tenant's blocker.
const other = '00000000-0000-4000-8000-000000000001', otherProject = id(), otherTeam = id()
const w = '10000000-0000-4000-8000-000000000001', owner = id(), seller = id(), accountant = id(), bystander = id(), outsiderOwner = id()
const sales = id(), finance = id(), assistant = id(), old = id(), chat = id(), message = id(), task = id()
const converted = id(), aogb = id()
const salesLabel = `team:${sales}`, oldLabel = `project:${old}`

async function connected(url, run) {
  const db = new pg.Client({ connectionString: url })
  await db.connect()
  try { return await run(db) } finally { await db.end() }
}

// [COMP:api/migration-execution-sql] Exercise child-before-root physical order.
const rootTask='ffffffff-ffff-4000-8000-000000000001', childTask=id(), otherAssistant=id()
let privateHistory, unrelatedHistory, taskHistory, beforeReaders, verifyConsent
const homeFile = '8400_z_seed_home_departments.sql'
const preflightBoundary = '8386_project_department_migration_preview.sql'
const fixture = await createLocalFixture({ pgBin, beforeApplyFile:['8203_private_legacy_history.sql', preflightBoundary, homeFile, cutoverFile],
  beforeApply: ({adminUrl,appUrl,file}) => connected(adminUrl, async db => {
    if (file === preflightBoundary) {
      const sql = await readFile(new URL('../operations/project-cutover-preflight.sql', import.meta.url), 'utf8')
      const results = await db.query(sql)
      assert.equal(results.at(-1).command, 'ROLLBACK')
      assert.ok(results.at(-2).rows.some(row => row.workspace_id === w && row.reason === 'department reads disabled'))
      return
    }
    if (file === homeFile) return seedLegacyProjects(db)
    if (file === cutoverFile) return checkRollback(db,appUrl)
    for (const user of [owner, seller, accountant, bystander, outsiderOwner]) {
      await db.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [user])
    }
    await db.query("INSERT INTO workspaces(id,name,owner_user_id,department_read_v2,project_shared_spaces) VALUES($1,'Cutover test',$2,false,false)", [w, owner])
    await db.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential'),($1,$3,'member','confidential'),($1,$4,'member','confidential'),($1,$5,'member','confidential'),($1,$6,'admin','confidential')", [w, owner, seller, accountant, bystander, outsiderOwner])
    await db.query("INSERT INTO assistants(id,name,workspace_id,kind,clearance,team_scope_mode) VALUES($1,'Cutover test assistant',$2,'standard','internal','all')", [assistant, w])
    await db.query("INSERT INTO workspaces(id,name,owner_user_id,department_read_v2,project_shared_spaces) VALUES($1,'Other workspace',$2,true,false)", [other, outsiderOwner])
    await db.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential'),($1,$3,'member','confidential')", [other,outsiderOwner,owner])
    await db.query("INSERT INTO assistants(id,name,workspace_id,kind,clearance,team_scope_mode) VALUES($1,'Other assistant',$2,'primary','internal','all')", [otherAssistant,other])
    taskHistory = await seedPrivateHistory(db,{owner,seller:outsiderOwner,assistant:otherAssistant})
    privateHistory = await seedPrivateHistory(db,{owner,seller,assistant})
    unrelatedHistory = await seedPrivateHistory(db,{owner,seller,assistant})
  }) })
async function seedLegacyProjects(db) {
    await seedAogb(db)
    await db.query("INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1,$2,'Other Sales',$3,'team','sales',$4)", [otherTeam,other,outsiderOwner,`team:${otherTeam}`])
    await db.query("INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by) VALUES($1,$2,'Atlas','atlas',$3)", [otherProject,other,outsiderOwner])
    for (const [department, name] of [[sales,'Sales'], [finance,'Finance']]) {
      await db.query("INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key) VALUES($1,$2,$3,$4,'team',$5,$6)", [department,w,name,owner,name.toLowerCase(),`team:${department}`])
      await db.query("INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id) VALUES($1,$2,$3,$4,'team',$5)", [w,`team:${department}`,name,owner,department])
      await db.query("INSERT INTO department_edges(workspace_id,department_id,principal_kind,assistant_id,clearance,origin) VALUES($1,$2,'assistant',$3,'internal','store') ON CONFLICT DO NOTHING", [w,department,assistant])
    }
    for (const [department, user] of [[sales,seller],[finance,accountant],[sales,bystander]]) {
      await db.query("INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin) VALUES($1,$2,'user',$3,'internal','store') ON CONFLICT DO NOTHING", [w,department,user])
    }
    await db.query("INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by) VALUES($1,$2,'Atlas','atlas',$3)", [old,w,owner])
    await db.query("INSERT INTO project_shared_scopes(project_id,workspace_id,origin,status) VALUES($1,$2,'created','active')", [old,w])
    await db.query('INSERT INTO project_shared_owners(workspace_id,project_id,user_id) VALUES($1,$2,$3)', [w,old,owner])
    for (const user of [seller,accountant]) await db.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,user_id,origin) VALUES($1,$2,'user',$3,'invited')",[w,old,user])
    await db.query("INSERT INTO project_shared_members(workspace_id,project_id,principal_kind,assistant_id,origin) VALUES($1,$2,'assistant',$3,'invited')", [w,old,assistant])
    await db.query("INSERT INTO sessions(id,workspace_id,assistant_id,user_id,channel_type,channel_id,app_origin,visibility,effective_clearance,context_group_id,context_project_id,context_compartments) VALUES($1::uuid,$2,$3,$4,'web',$1::text,'chat','workspace','internal',$5,$6,$7)", [chat,w,assistant,owner,sales,old,[oldLabel,salesLabel]])
    await db.query("INSERT INTO session_messages(id,session_id,workspace_id,role,content,sequence_num,sensitivity,compartments,project_ids,assistant_id,scope_version,scope_held) VALUES($1,$2,$3,'user',$4::jsonb,1,'internal',$5,$6,$7,1,false)", [message,chat,w,JSON.stringify([{type:'text',text:'Existing transcript'}]),[oldLabel,salesLabel],[old],assistant])
    await filePrivateMessage(db,privateHistory,{w,assistant,old,sales})
    await db.query('UPDATE workspaces SET department_read_v2=true,project_shared_spaces=true WHERE id=$1', [w])
    await db.query("SELECT set_config('app.current_user_id',$1,false)", [owner])
    await db.query("INSERT INTO tasks(id,workspace_id,title,sensitivity,project_ids,compartments,home_kind,home_id) VALUES($1,$2,'Existing task','internal',$3,$4,'project',$5)", [task,w,[old],[oldLabel,salesLabel],old])
}
async function checkTaskReaders(appUrl) {
  return connected(appUrl, async db => {
    await verifyPrivateHistory(db,taskHistory)
    const readers = []
    for (const actor of [outsiderOwner,owner,seller]) {
      await db.query("SELECT set_config('app.current_user_id',$1,false)", [actor])
      readers.push((await db.query('SELECT id,parent_id FROM tasks WHERE workspace_id=$1 AND id=ANY($2) ORDER BY id',
        [other,[rootTask,childTask]])).rows)
    }
    assert.deepEqual(readers[0],[{id:childTask,parent_id:rootTask},{id:rootTask,parent_id:null}])
    assert.deepEqual(readers[2],[])
    return readers
  })
}
async function checkRollback(db,appUrl) {
    await db.query('CREATE TABLE public.cutover_dependency_test(project_id uuid REFERENCES workspace_projects(id) ON DELETE CASCADE)')
    await db.query('ALTER TABLE public.cutover_dependency_test ENABLE ROW LEVEL SECURITY')
    await db.query('ALTER TABLE public.cutover_dependency_test FORCE ROW LEVEL SECURITY')
    // Permit fixture insertion, but not reads. The owner-pool scanner must
    // discover the reference even when application RLS would hide it.
    await db.query('CREATE POLICY fixture_insert ON public.cutover_dependency_test FOR INSERT WITH CHECK (true)')
    await db.query('INSERT INTO public.cutover_dependency_test VALUES ($1)', [old])
    const sql = await readFile(new URL(`../../packages/api/migrations/${cutoverFile}`,import.meta.url),'utf8')
    await assert.rejects(db.query(sql),new RegExp(`workspace ${w}: department_project_cutover_has_reference: public.cutover_dependency_test`))
    await db.query('ROLLBACK')
    assert.equal((await db.query('SELECT id FROM workspace_projects WHERE id=$1',[otherProject])).rowCount,1)
    assert.equal((await db.query('SELECT 1 FROM owned_workspace_department_project_cutovers')).rowCount,0)
    assert.equal((await db.query('SELECT 1 FROM conversation_envelopes WHERE session_id=$1',[privateHistory.chat])).rowCount,0)
    assert.equal((await db.query('SELECT 1 FROM conversation_legacy_history_enrollments WHERE session_id=$1',[privateHistory.chat])).rowCount,0)
    assert.equal((await db.query('SELECT context_project_id FROM sessions WHERE id=$1',[chat])).rows[0].context_project_id,old)
    assert.deepEqual((await db.query('SELECT project_ids FROM tasks WHERE id=$1',[task])).rows[0].project_ids,[old])
    assert.equal((await db.query("SELECT relforcerowsecurity FROM pg_class WHERE oid='public.cutover_dependency_test'::regclass")).rows[0].relforcerowsecurity,true)
    await db.query('DROP TABLE public.cutover_dependency_test')
    await db.query("SELECT set_config('app.current_user_id',$1,false)",[outsiderOwner])
    await db.query("SELECT classify_conversation_envelope($1,true)",[taskHistory.chat])
    for (const [key,parent] of [[rootTask,null],[childTask,rootTask]]) {
      await db.query(`INSERT INTO tasks(id,workspace_id,title,sensitivity,project_ids,compartments,source,source_session_id,created_by_user_id,parent_id)
        VALUES($1,$2,'Chat task','internal',$3,'{}','user',$4,$5,$6)`,[key,other,[otherProject],taskHistory.chat,outsiderOwner,parent])
    }
    const blocked = /department_project_cutover_has_retained_web_chats_or_tasks/
    const {tsImport} = await import('tsx/esm/api')
    const {toMigrationExecutionSql} = await tsImport('../../packages/api/src/migrations/execution-sql.ts',import.meta.url)
    await assert.rejects(db.query(toMigrationExecutionSql(sql,cutoverFile)),blocked)
    await db.query('ROLLBACK')
    assert.equal((await db.query('SELECT enroll_conversation_legacy_history($1) AS ok',[taskHistory.chat])).rows[0].ok,true)
    beforeReaders = await checkTaskReaders(appUrl)
    await assert.rejects(db.query(sql),blocked)
    await db.query('ROLLBACK')
    assert.equal((await db.query('SELECT 1 FROM owned_workspace_task_focus_moves')).rowCount,0)
    const {atomicMigrationSql} = await tsImport('../../packages/api/src/migrations/transaction-sql.ts',import.meta.url)
    verifyConsent = await seedConsent(db,{workspace:other,actor:outsiderOwner,assistant:otherAssistant,project:otherProject,
      cutover:atomicMigrationSql(toMigrationExecutionSql(sql,cutoverFile),cutoverFile)})
}
async function seedAogb(db) {
    // Seed only the predecessor state. Home and its authority must come from the migration.
    await db.query(`INSERT INTO workspaces(id,name,owner_user_id,department_read_v2,project_shared_spaces)
      VALUES($1,'Converted workspace',$2,true,true)`, [converted,owner])
    await db.query(`INSERT INTO workspace_members(workspace_id,user_id,role,clearance)
      VALUES($1,$2,'owner','confidential')`, [converted,owner])
    await db.query(`INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by)
      VALUES($1,$2,'AOGB','aogb',$3)`, [aogb,converted,owner])
    await db.query(`INSERT INTO project_shared_scopes(project_id,workspace_id,origin,status)
      VALUES($1,$2,'converted','active')`, [aogb,converted])
    await db.query('INSERT INTO project_shared_owners(workspace_id,project_id,user_id) VALUES($1,$2,$3)', [converted,aogb,owner])
    assert.equal((await db.query(`SELECT id FROM workspace_groups WHERE workspace_id=$1 AND kind='team' AND status='active'`, [converted])).rowCount,0)
}
const unregister = register()
try {
  const { runMigrations } = await import('../../packages/api/scripts/migrate.ts')
  const home = await connected(fixture.adminUrl, async db => {
    const { rows: teams } = await db.query(`SELECT id,name FROM workspace_groups
      WHERE workspace_id=$1 AND kind='team' AND status='active'`, [converted])
    assert.deepEqual(teams.map(team => team.name), ['Home'])
    const department = teams[0].id
    assert.equal((await db.query(`SELECT 1 FROM department_owners o JOIN department_edges e
      USING(workspace_id,department_id,user_id) WHERE o.workspace_id=$1 AND o.department_id=$2
      AND o.user_id=$3 AND e.principal_kind='user' AND e.expires_at IS NULL`, [converted,department,owner])).rowCount,1)
    assert.equal((await db.query('SELECT id FROM workspace_projects WHERE id=$1', [aogb])).rowCount,0)
    assert.equal((await db.query(`SELECT p.id FROM owned_workspace_project_provision_receipts r
      JOIN workspace_projects p ON p.workspace_id=r.workspace_id AND p.id=r.destination_id AND p.department_id=r.department_id
      JOIN project_shared_scopes s ON s.workspace_id=p.workspace_id AND s.project_id=p.id
      JOIN project_shared_owners o ON o.workspace_id=p.workspace_id AND o.project_id=p.id
      WHERE r.workspace_id=$1 AND r.source_id=$2 AND r.department_id=$3 AND o.user_id=$4
      AND p.name='AOGB' AND p.status='active' AND s.status='active'
      AND p.department_seed_source_project_id IS NULL AND NOT p.department_browse_enabled`, [converted,aogb,department,owner])).rowCount,1)
    return department
  })
  await connected(fixture.appUrl, async db => {
    await db.query("SELECT set_config('app.current_user_id',$1,false)", [owner])
    const { rows: [project] } = await db.query(`SELECT create_native_department_project($1,$2,'After cutover',NULL,NULL,'{}','{}') AS id`, [converted,home])
    assert.deepEqual((await db.query(`SELECT department_id,name,status FROM workspace_projects WHERE workspace_id=$1 AND id=$2`,
      [converted,project.id])).rows, [{department_id:home,name:'After cutover',status:'active'}])
  })
  const projects = await connected(fixture.adminUrl, async db => {
    assert.equal((await db.query('SELECT id FROM workspace_projects WHERE id=$1',[otherProject])).rowCount,0)
    assert.equal((await db.query('SELECT 1 FROM owned_workspace_project_provision_receipts WHERE workspace_id=$1 AND source_id=$2 AND department_id=$3',[other,otherProject,otherTeam])).rowCount,1)
    assert.equal((await db.query('SELECT 1 FROM workspaces w WHERE NOT EXISTS (SELECT FROM owned_workspace_department_project_cutovers c WHERE c.workspace_id=w.id)')).rowCount,0)
    assert.deepEqual((await db.query('SELECT native_turn_helpers_current() AS turn, native_turn_publication_contract() AS publication, native_retained_helpers_current() AS retained')).rows,
      [{turn:true,publication:true,retained:true}])
    assert.deepEqual((await db.query('SELECT id,context_project_id,context_compartments FROM sessions WHERE id=$1',[chat])).rows,
      [{ id: chat, context_project_id: null, context_compartments: [salesLabel] }])
    assert.deepEqual((await db.query('SELECT id,session_id,content,compartments,project_ids FROM session_messages WHERE id=$1',[message])).rows,
      [{ id: message, session_id: chat, content: [{type:'text',text:'Existing transcript'}], compartments: [salesLabel], project_ids: [] }])
    assert.deepEqual((await db.query('SELECT id,title,home_kind,home_id,project_ids,compartments FROM tasks WHERE id=$1',[task])).rows,
      [{ id: task, title: 'Existing task', home_kind: null, home_id: null, project_ids: [], compartments: [salesLabel] }])
    assert.deepEqual((await db.query(`SELECT project_ids, compartments FROM session_messages WHERE id=$1`,[privateHistory.later])).rows,
      [{project_ids:[],compartments:[salesLabel]}])
    assert.equal((await db.query('SELECT conversation_legacy_enrolled($1,$2,$3,$4) AS enrolled',[privateHistory.chat,w,seller,assistant])).rows[0].enrolled,true)
    assert.equal((await db.query('SELECT 1 FROM conversation_envelopes WHERE session_id=$1',[unrelatedHistory.chat])).rowCount,0)
    const { rows } = await db.query('SELECT id,name,department_id,status FROM workspace_projects WHERE workspace_id=$1',[w])
    assert.equal(rows.length, 2)
    assert.deepEqual(new Set(rows.map(p => p.department_id)), new Set([sales,finance]))
    assert.ok(rows.every(p => p.id !== old && p.status === 'active' && p.name === 'Atlas'))
    return rows
  })
  await connected(fixture.adminUrl, async db => {
    for (const [key,parent] of [[rootTask,null],[childTask,rootTask]]) {
      assert.deepEqual((await db.query(`SELECT t.title,t.source_session_id,t.parent_id,t.project_ids,t.compartments,
          m.previous_scope->'projectIds' AS prior,a.widening
        FROM tasks t JOIN owned_workspace_task_focus_moves m ON m.task_id=t.id AND m.workspace_id=t.workspace_id
        JOIN context_scope_reclassification_events a ON a.row_id=t.id::text AND a.workspace_id=t.workspace_id
        WHERE t.id=$1 AND t.workspace_id=$2`,[key,other])).rows,
        [{title:'Chat task',source_session_id:taskHistory.chat,parent_id:parent,project_ids:[],compartments:[],prior:[otherProject],widening:false}])
    }
  })
  await connected(fixture.adminUrl,verifyConsent)
  assert.deepEqual(await checkTaskReaders(fixture.appUrl),beforeReaders)
  await connected(fixture.appUrl, db => verifyPrivateHistory(db, privateHistory))
  const [salesProject, financeProject] = [sales,finance].map(d => projects.find(p => p.department_id === d).id)
  const { listChatAssistants, resolveChatScope } = await import('../../packages/api/src/workspace-access/chat-assistants.ts')
  const acting = { id: assistant, workspaceId: w, kind: 'standard', clearance: 'internal', compartments: null, defaultCompartments: [], teamScopeMode: 'all', projectScopeMode: 'all' }
  await connected(fixture.appUrl, async db => {
    await db.query("SELECT set_config('app.current_user_id',$1,false)", [seller])
    const binding = { contextGroupId: null, contextProjectId: salesProject }
    assert.deepEqual((await listChatAssistants(seller,w,{ ...binding, audience:'personal' },db)).map(a => a.id), [assistant])
    const { activeProjectId, writeCompartments, access } = await resolveChatScope(db,seller,w,acting,binding)
    assert.equal(activeProjectId,salesProject)
    assert.deepEqual(writeCompartments,[`project:${salesProject}`,salesLabel])
    assert.deepEqual(access.departmentRead.projects,{[salesProject]:'member'})
    await assert.rejects(resolveChatScope(db,seller,w,acting,{ ...binding, contextProjectId:financeProject }))
  })
  const visible = async (user, actingAssistant = '') => connected(fixture.appUrl, async db => {
    await db.query("SELECT set_config('app.current_user_id',$1,false),set_config('app.v2_assistant_id',$2,false)", [user,actingAssistant])
    return (await db.query('SELECT id FROM workspace_projects WHERE workspace_id=$1 ORDER BY id',[w])).rows.map(p => p.id)
  })
  assert.deepEqual(await visible(seller),[salesProject])
  assert.deepEqual(await visible(accountant),[financeProject])
  assert.deepEqual(await visible(bystander),[])
  assert.deepEqual(await visible(outsiderOwner),[])
  assert.deepEqual(await visible(seller,assistant),[salesProject])
  await connected(fixture.adminUrl, async db => {
    await db.query("UPDATE workspace_access_policies SET setup_state='ready',access_mode='simple',default_department_id=$2 WHERE workspace_id=$1", [w,sales])
  })
  const nativeTask = id()
  const privateSale = await connected(fixture.adminUrl, async db => {
    await db.query("UPDATE workspace_members SET role='admin' WHERE workspace_id=$1 AND user_id=$2", [w,bystander])
    await db.query("SELECT set_config('app.current_user_id',$1,false)", [bystander])
    const { id: privateSale } = (await db.query("SELECT create_native_department_project($1,$2,'Sensitive',NULL,NULL,'{}','{}') AS id", [w,sales])).rows[0]
    await db.query("INSERT INTO tasks(id,workspace_id,title,sensitivity,project_ids,compartments) VALUES($1,$2,'Sales-only task','internal',$3,$4)",
      [nativeTask,w,[privateSale],[`project:${privateSale}`,salesLabel]])
    return privateSale
  })
  assert.deepEqual(await visible(bystander),[privateSale])
  assert.ok(!(await visible(owner)).includes(privateSale))
  for (const [user, expected] of [[bystander,true],[owner,false],[seller,false],[accountant,false]]) {
    await connected(fixture.appUrl, async db => {
      await db.query("SELECT set_config('app.current_user_id',$1,false)", [user])
      assert.equal((await db.query('SELECT id FROM tasks WHERE id=$1', [nativeTask])).rowCount, Number(expected))
    })
  }
  process.env.DATABASE_URL = fixture.adminUrl
  process.env.DATABASE_URL_APP = fixture.appUrl
  const { createWorkspaceChatSession } = await import('../../packages/api/src/db/sessions.ts')
  const { getPool,getAppPool } = await import('../../packages/api/src/db/client.ts')
  try {
    const { verifyHomeOnboarding } = await import('./department-project-home-onboarding.mjs')
    await verifyHomeOnboarding(getPool(),getAppPool())
    const shared = await createWorkspaceChatSession({ assistantId:assistant, starterUserId:seller, workspaceId:w,
      effectiveClearance:'internal', contextProjectId:salesProject, authenticatedHuman:true })
    assert.equal(shared.contextProjectId,salesProject)
    assert.deepEqual(shared.contextCompartments,[`project:${salesProject}`,salesLabel])
    await assert.rejects(createWorkspaceChatSession({ assistantId:assistant, starterUserId:seller, workspaceId:w,
      effectiveClearance:'internal', contextProjectId:financeProject, authenticatedHuman:true }))
    const { createDbWorkflowRunStore,createDbWorkflowStore } = await import('../../packages/api/src/db/workflow-store.ts')
    const { captureAuthoringAuthoritySystem,resolveWorkflowRunScope } = await import('../../packages/api/src/context-scope/workflow-authority.ts')
    const { advanceWorkflowRun } = await import('../../packages/core/src/workflow/executor.ts')
    await connected(fixture.appUrl, async db => {
      await db.query("SELECT set_config('app.current_user_id',$1,false),set_config('app.v2_assistant_id',$2,false)",[seller,assistant])
      const workflow = id(), labels = [`project:${salesProject}`,salesLabel]
      const definition = {startStepId:'check',steps:[{id:'check',type:'branch',condition:true,nextStepIdIfTrue:null,nextStepIdIfFalse:null}]}
      const author = await captureAuthoringAuthoritySystem({userId:seller,workspaceId:w,assistantId:assistant,contextGroupId:sales,contextProjectId:salesProject})
      assert.deepEqual((await db.query(`INSERT INTO workflows(id,workspace_id,created_by,name,definition,context_project_id,context_group_id,authoring_authority)
        VALUES($1,$2,$3,'Sales workflow',$6,$4,$5,$7) RETURNING context_compartments`,[workflow,w,seller,salesProject,sales,definition,author])).rows,
        [{context_compartments:labels}])
      const store = createDbWorkflowRunStore()
      const { id:run } = await store.createRun({workflowId:workflow,workspaceId:w,triggeredBy:seller,triggerKind:'manual'})
      // Missing execution evidence must still hide the newly queued record.
      assert.equal((await db.query('SELECT id FROM workflow_runs WHERE id=$1',[run])).rowCount,0)
      const outcome = await advanceWorkflowRun({workflowStore:createDbWorkflowStore(),runStore:store,
        resolvePrimary:async () => assistant,resolveRunScope:resolveWorkflowRunScope,
        buildToolRegistry:async () => new Map()},run)
      assert.equal(outcome.kind,'completed',JSON.stringify(outcome))
      assert.equal(outcome.stepCount,1)
      assert.deepEqual((await db.query('SELECT context_compartments,context_project_ids FROM workflow_runs WHERE id=$1',[run])).rows,
        [{context_compartments:labels,context_project_ids:[salesProject]}])
      await db.query("SELECT set_config('app.current_user_id',$1,false)",[accountant])
      assert.equal((await db.query('SELECT id FROM workflows WHERE id=$1',[workflow])).rowCount,0)
      assert.equal((await db.query('SELECT id FROM workflow_runs WHERE id=$1',[run])).rowCount,0)
      await assert.rejects(store.createRun({workflowId:workflow,workspaceId:w,triggeredBy:accountant,triggerKind:'manual'}), /workflow_run_department_unavailable/)
    })
    await connected(fixture.adminUrl, db => db.query(`INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin)
      VALUES($1,$2,'user',$3,'internal','store') ON CONFLICT DO NOTHING`, [w,sales,owner]))
    await connected(fixture.appUrl, db => verifyQuarantineGovernance(db, {
      workspace: w, project: privateSale, task: nativeTask, owner, lead: bystander, retainedOwner: seller,
      removeRetainedOwnerEdge: () => connected(fixture.adminUrl, async admin => {
        assert.equal((await admin.query('DELETE FROM department_edges WHERE workspace_id=$1 AND department_id=$2 AND user_id=$3',
          [w,sales,seller])).rowCount,1)
      }),
      shortenEdge: () => connected(fixture.adminUrl, async admin => {
        assert.equal((await admin.query(`UPDATE department_edges SET expires_at=now()+interval '1 day'
          WHERE workspace_id=$1 AND department_id=$2 AND user_id=$3 AND expires_at IS NULL`, [w,sales,bystander])).rowCount,1)
      }),
    }))
  } finally { await Promise.all([...new Set([getPool(),getAppPool()])].map(pool=>pool.end())) }
  const { verifyInterimUpgrade } = await import('./department-project-home-onboarding.mjs')
  await connected(fixture.adminUrl, db => verifyInterimUpgrade(db, owner, homeFile, () => runMigrations({databaseUrl:fixture.adminUrl})))
  assert.equal((await runMigrations({databaseUrl:fixture.adminUrl})).appliedCount,0)
  console.log('Native PostgreSQL department Project cutover verified')
} finally { await fixture.dispose(); await unregister() }
