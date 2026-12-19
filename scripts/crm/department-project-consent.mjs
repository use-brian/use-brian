// [COMP:api/migration-execution-sql] Exercise real consent issuance and the
// retirement scan on both selected and unbound OAuth authorizations.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export async function seedConsent(db, {workspace,actor,assistant,project,cutover}) {
  const client = randomUUID(), grant = randomUUID()
  const session = (await db.query("INSERT INTO auth_sessions(user_id,auth_version,device_label) VALUES($1,0,'Fixture') RETURNING id",[actor])).rows[0].id
  await db.query("SELECT set_config('app.current_user_id',$1,false),set_config('app.external_key_session',$2,false)",[actor,session])
  await db.query("INSERT INTO oauth_clients(client_id,redirect_uris) VALUES($1,ARRAY['https://client.example/callback'])",[client])
  const consent = {version:1,assistantId:assistant,operationNames:['getWorkspaceContext'],connectorBindings:{},
    maxClearance:'internal',compartments:[],mutationCompartments:[],projectIds:[project],visibilityAssistantIds:[assistant],
    contextGroupId:null,contextProjectId:null,expiresAt:new Date(Date.now()+86400000).toISOString()}
  const insert = value => db.query(`INSERT INTO oauth_authorizations(id,workspace_id,user_id,client_id,workspace_mcp_consent)
    VALUES($1,$2,$3,$4,$5)`,[grant,workspace,actor,client,value])
  for (const change of [{contextProjectId:project},{departmentRead:{projects:{[project]:'member'}}}]) {
    await db.query('BEGIN')
    try {
      await insert({...consent,...change})
      await assert.rejects(db.query(cutover),/department_project_cutover_has_scope: public.oauth_authorizations.workspace_mcp_consent/)
    } finally { await db.query('ROLLBACK') }
  }
  await insert(consent)
  return async db => {
    const {rows} = await db.query('SELECT workspace_mcp_consent,revoked_at FROM oauth_authorizations WHERE id=$1',[grant])
    assert.deepEqual(rows,[{workspace_mcp_consent:consent,revoked_at:null}])
    const result = await db.query(`SELECT p.id, p.department_id FROM workspace_projects p JOIN owned_workspace_project_provision_receipts r
      ON r.workspace_id=p.workspace_id AND r.destination_id=p.id WHERE r.workspace_id=$1 AND r.source_id=$2`,[workspace,project])
    assert.equal(result.rowCount,1)
    assert.ok(!rows[0].workspace_mcp_consent.projectIds.includes(result.rows[0].id))
    await assert.rejects(db.query(`INSERT INTO workspace_projects(id,workspace_id,name,normalized_name,created_by,department_id)
      VALUES($1,$2,'Reused','reused',$3,$4)`,[project,workspace,actor,result.rows[0].department_id]),/department_project_required/)
  }
}
