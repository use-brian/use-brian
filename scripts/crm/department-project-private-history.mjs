import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

// Called before migration 8203. Let the real one-time capture authenticate
// these rows; the fixture never edits a receipt or disables a trigger.
export async function seedPrivateHistory(db, { owner, seller, assistant }) {
  const chat = randomUUID(), saved = randomUUID(), later = randomUUID()
  const content = [{type:'text', text:'Original private transcript'}]
  await db.query(`INSERT INTO sessions(id,user_id,assistant_id,channel_type,channel_id,app_origin,visibility,
      context_binding_origin,effective_clearance,context_compartments)
    VALUES($1::uuid,$2,$3,'web',$1::text,'chat','personal','legacy','internal','{}')`, [chat,seller,assistant])
  await db.query(`INSERT INTO session_messages(id,session_id,role,sequence_num,content)
    VALUES($1,$2,'user',1,$3::jsonb)`, [saved,chat,JSON.stringify(content)])
  return { owner,seller,chat,saved,content,later }
}

export async function filePrivateMessage(db, { chat, later }, { w, old, sales, assistant }) {
  // The cutover itself must classify and enroll this historical root.
  assert.equal((await db.query('SELECT 1 FROM conversation_envelopes WHERE session_id=$1',[chat])).rowCount,0)
  assert.equal((await db.query('SELECT count(*)::int AS count FROM session_legacy_history_messages WHERE session_id=$1',[chat])).rows[0].count,1)
  assert.equal((await db.query('SELECT 1 FROM conversation_legacy_history_enrollments WHERE session_id=$1',[chat])).rowCount,0)
  await db.query(`INSERT INTO session_messages(id,session_id,workspace_id,role,sequence_num,content,sensitivity,
      compartments,project_ids,assistant_id,scope_version,scope_held)
    VALUES($1,$2,$3,'user',2,$4::jsonb,'internal',$5,$6,$7,1,false)`,
    [later,chat,w,JSON.stringify([{type:'text',text:'Later Sales message'}]),[`project:${old}`,`team:${sales}`],[old],assistant])
}

export async function verifyPrivateHistory(appDb, {owner,seller,chat,saved,content}) {
  await appDb.query('BEGIN')
  try {
    for (const actor of [seller,owner]) {
      await appDb.query("SELECT set_config('app.current_user_id',$1,true)",[actor])
      assert.deepEqual((await appDb.query(`SELECT id,visibility,context_group_id,context_project_id,context_compartments
        FROM sessions WHERE id=$1`,[chat])).rows, actor===seller ? [{id:chat,visibility:'personal',context_group_id:null,
        context_project_id:null,context_compartments:[]}] : [])
      assert.deepEqual((await appDb.query('SELECT id,content FROM session_messages WHERE session_id=$1 AND id=$2',[chat,saved])).rows,
        actor===seller ? [{id:saved,content}] : [])
    }
  } finally { await appDb.query('ROLLBACK') }
}
