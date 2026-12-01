import { createMemory } from '../../db/memories.js'
import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { getAppPool, getPool, queryWithRLS } from '../../db/client.js'
import { chatDatabaseTimingSnapshot, withChatDatabaseTiming } from '../../db/chat-database-timing.js'
import { createWorkspaceFile, supersedeWorkspaceFile } from '../../db/workspace-files.js'
import { createSearchAdapters, readSearchItem } from '../adapters.js'
import * as searchDb from '../database.js'
import { createWorkspaceSearchService } from '../service.js'
import { projectOfficeSearchBatch } from '../office-projection.js'
import type { WorkspaceSearchFamily } from '@use-brian/shared'
import { encodeOfficeState, officeStateVector, snapshotToYDoc } from '@use-brian/office-model'
import { officeSearchFixture } from './office-fixtures.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
const pool = getPool()
const q = (sql: string, values: unknown[] = []) => pool.query(sql,values)
const sources = createSearchAdapters()
const search = createWorkspaceSearchService(sources)
afterAll(async () => { await getAppPool().end(); await pool.end() })

/** Drain the shared projection queue: suites that ran earlier in the same
 * database may have queued artifacts ahead of this fixture's. */
async function projectAll() {
  for (let round = 0; round < 50 && await projectOfficeSearchBatch(async () => null, 100) > 0; round += 1) { /* drain */ }
}

async function fixture() {
  const userId=randomUUID(),other=randomUUID(),workspaceId=randomUUID(),foreign=randomUUID(),assistant=randomUUID()
  for (const id of [userId,other]) await q('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)',[id])
  await q("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Search fixture',$3),($2,'Other fixture',$4)",[workspaceId,foreign,userId,other])
  await q("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential'),($1,$3,'member','internal'),($4,$3,'owner','confidential')",[workspaceId,userId,other,foreign])
  await q("INSERT INTO assistants(id,name,workspace_id,kind,clearance) VALUES($1,'Fixture assistant',$2,'primary','confidential')",[assistant,workspaceId])
  return {userId,other,workspaceId,foreign,assistant}
}

async function run(f: { userId:string;workspaceId:string },kind:WorkspaceSearchFamily,query='needle') {
  return sources[kind]({...f,query,offset:0,limit:50,signal:new AbortController().signal})
}

describe('[COMP:search/workspace-service] Real PostgreSQL search authority and source coverage', () => {
  it('uses a non-owner, non-bypass role for every user query',async()=>{
    const f=await fixture()
    expect((await queryWithRLS(f.userId,'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows)
      .toEqual([{rolsuper:false,rolbypassrls:false}])
  })

  it('searches task descriptions and completed tasks, excludes foreign, retracted and private rows',async()=>{
    const f=await fixture()
    const insert=async(w:string,owner:string|null,title:string,status='done')=>(await q(`INSERT INTO tasks(workspace_id,user_id,title,status,attributes,created_by_user_id)
      VALUES($1,$2,$3,$4,'{"description":"needle body"}',$5) RETURNING id`,[w,owner,title,status,f.userId])).rows[0].id
    const visible=await insert(f.workspaceId,null,'Completed task')
    await insert(f.foreign,null,'Foreign needle')
    await insert(f.workspaceId,f.other,'Private needle')
    const deleted=await insert(f.workspaceId,null,'Deleted needle')
    await q('UPDATE tasks SET retracted_at=now() WHERE id=$1',[deleted])
    expect(await run(f,'tasks')).toMatchObject([{id:visible,status:'done',match:'body',snippet:'Completed task needle body'}])
    const forbidden=await search({userId:f.userId,workspaceId:f.foreign},{q:'needle',kind:'tasks'})
    expect(forbidden.items).toEqual([])
  })

  it('applies live department edges and clearance even for a workspace owner and clears revoked matches',async()=>{
    const f=await fixture(),department=randomUUID(),key=`team:${department}`
    await q(`INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key)
      VALUES($1,$2,'Fixture department',$3,'team',$1::uuid::text,$4)`,[department,f.workspaceId,f.other,key])
    await q(`INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id)
      VALUES($1,$2,'Fixture department',$3,'team',$4)`,[f.workspaceId,key,f.other,department])
    const id=(await q(`INSERT INTO tasks(workspace_id,title,sensitivity,compartments,created_by_user_id)
      VALUES($1,'needle confidential','confidential',$2,$3) RETURNING id`,[f.workspaceId,[key],f.other])).rows[0].id
    expect(await run(f,'tasks')).toEqual([])
    await q("INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin) VALUES($1,$2,'user',$3,'internal','store')",[f.workspaceId,department,f.userId])
    expect(await run(f,'tasks')).toEqual([])
    await q("UPDATE department_edges SET clearance='confidential' WHERE department_id=$1 AND user_id=$2",[department,f.userId])
    expect((await run(f,'tasks')).map(row=>row.id)).toEqual([id])
    expect(await readSearchItem(f,'tasks',`task:${id}`,new AbortController().signal)).toMatchObject({id,text:'needle confidential'})
    await q('DELETE FROM department_edges WHERE department_id=$1 AND user_id=$2',[department,f.userId])
    expect(await readSearchItem(f,'tasks',`task:${id}`,new AbortController().signal)).toBeNull()
    expect(await run(f,'tasks')).toEqual([])
  })

  it('searches canonical Page block text while keeping other users drafts private',async()=>{
    const f=await fixture()
    const insert=async(owner:string,state:string)=>(await q(`INSERT INTO saved_views(workspace_id,created_by,name,entity,view_type,binding,state,page)
      VALUES($1,$2,'Page title','tasks','table','{}',$3,'{"blocks":[{"type":"paragraph","text":"needle body"}]}') RETURNING id`,[f.workspaceId,owner,state])).rows[0].id
    const saved=await insert(f.userId,'saved'),draft=await insert(f.userId,'draft')
    await insert(f.other,'draft')
    expect((await run(f,'pages')).map(row=>row.id).sort()).toEqual([saved,draft].sort())
  })

  it('searches memories and entry bodies, folds chunks into their canonical knowledge entry',async()=>{
    const f=await fixture()
    const memory=(await createMemory({assistantId:f.assistant,workspaceId:f.workspaceId,userId:f.userId,summary:'Memory title',detail:'needle memory',createdByUserId:f.userId,sensitivity:'internal'})).id
    const entry=(await q("INSERT INTO knowledge_entries(workspace_id,path,title,content,created_by) VALUES($1,'fixture.md','Entry title','needle entry',$2) RETURNING id",[f.workspaceId,f.userId])).rows[0].id
    const source = (await q("INSERT INTO workspace_knowledge_sources(workspace_id,source_type,repo) VALUES($1,'github','example/handbook') RETURNING id",[f.workspaceId])).rows[0].id
    const sibling = (await q("INSERT INTO knowledge_entries(workspace_id,source_id,path,title,content) VALUES($1,$2,'fixture.md','Entry title','Independent body') RETURNING id",[f.workspaceId,source])).rows[0].id
    for(let i=0;i<3;i++)await q("INSERT INTO kb_chunks(workspace_id,knowledge_entry_id,source_path,chunk_index,chunk_text,title,created_by_user_id,user_id,source) VALUES($1,$4,'fixture.md',$2,'needle chunk','Entry title',$3,$3,'user')",[f.workspaceId,i,f.userId,entry])
    const found=await run(f,'knowledge')
    expect(found.map(row=>row.id).sort()).toEqual([memory,entry].sort())
    expect(found.find(row=>row.id===entry)?.target).toEqual({type:'knowledge',id:entry,path:'fixture.md'})
    expect((await run(f,'knowledge','chunk')).map(row=>row.id)).toEqual([entry])
    expect(await readSearchItem(f,'knowledge',`knowledge:${sibling}`,new AbortController().signal)).toMatchObject({id:sibling,text:'Independent body'})
  })

  it('searches people, companies, deals and custom/operator record text without collapsing equal titles',async()=>{
    const f=await fixture(),ids:string[]=[]
    for(const kind of ['person','company','deal','project'])ids.push((await q(`INSERT INTO entities(workspace_id,kind,display_name,attributes,source,created_by_user_id)
      VALUES($1,$2,'Same title','{"description":"needle body"}','user',$3) RETURNING id`,[f.workspaceId,kind,f.userId])).rows[0].id)
    const type=(await q(`INSERT INTO entity_types(workspace_id,name,properties,created_by)
      VALUES($1,'Fixture records','[{"name":"title","config":{"kind":"text"}},{"name":"body","config":{"kind":"text"}}]',$2) RETURNING id`,[f.workspaceId,f.userId])).rows[0].id
    ids.push((await q(`INSERT INTO entity_instances(workspace_id,entity_type_id,data,created_by,last_edited_by)
      VALUES($1,$2,'{"title":{"kind":"text","value":"Same title"},"body":{"kind":"text","value":"needle body"}}',$3,$3) RETURNING id`,[f.workspaceId,type,f.userId])).rows[0].id)
    expect((await run(f,'records')).map(row=>row.id).sort()).toEqual(ids.sort())
  })

  it('searches workflow descriptions and titles without exposing definitions or webhook secrets',async()=>{
    const f=await fixture()
    const id=(await q(`INSERT INTO workflows(workspace_id,created_by,name,description,definition,enabled)
      VALUES($1,$2,'Workflow title','needle description','{"secret":"hidden credential"}',false) RETURNING id`,[f.workspaceId,f.userId])).rows[0].id
    expect(await run(f,'workflows')).toMatchObject([{id,snippet:'needle description',target:{type:'workflow',id}}])
    expect(await run(f,'workflows','credential')).toEqual([])
  })

  it('keeps a pending Office projection partial instead of returning an empty complete result',async()=>{
    const f=await fixture()
    const id = (await q("INSERT INTO office_artifacts(workspace_id,family,title,creator_user_id,owner_user_id,capability_version,sensitivity) VALUES($1,'document','needle Office',$2,$2,1,'internal') RETURNING id",[f.workspaceId,f.userId])).rows[0].id
    const read = () => readSearchItem(f,'office',`office:${id}`,new AbortController().signal)
    expect(await search(f,{q:'needle',kind:'office'})).toMatchObject({items:[],completeness:'partial',unavailableFamilies:['office']})
    expect(await read()).toBeNull()
    await projectAll()
    expect(await run(f,'office')).toHaveLength(1)
    expect(await read()).toMatchObject({id,text:'',target:{type:'office',id,family:'document'}})
  })

  it('uses four driver round trips per active family and skips exhausted families on uneven pages', async () => {
    const f = await fixture()
    const tasks = await q(`INSERT INTO tasks(workspace_id,title,created_by_user_id)
      SELECT $1,'needle ' || n,$2 FROM generate_series(1,7) AS n RETURNING id`, [f.workspaceId,f.userId])
    const workflow = await q(`INSERT INTO workflows(workspace_id,created_by,name,definition)
      VALUES($1,$2,'needle','{}') RETURNING id`, [f.workspaceId,f.userId])
    const workflowKey = `workflow:${workflow.rows[0].id}`

    // Establish each connection and finish its sentinel query before counting.
    const app = getAppPool()
    const clients = await Promise.all(Array.from({ length: 8 }, () => app.connect()))
    try { await Promise.all(clients.map(client => client.query('SELECT 1'))) }
    finally { clients.forEach(client => client.release()) }

    let cursor: string | undefined
    const keys: string[] = []
    for (const activeFamilies of [8,2,2]) {
      const { page, timing } = await withChatDatabaseTiming(async () => {
        const page = await search(f, { q: 'needle', limit: 3, cursor })
        return { page, timing: chatDatabaseTimingSnapshot() }
      })
      expect(timing.db_app_checkout_count).toBe(activeFamilies)
      expect(timing.db_app_query_count).toBe(activeFamilies * 4)
      expect(page.completeness).toBe('complete')
      keys.push(...page.items.map(item => item.key))
      cursor = page.nextCursor ?? undefined
    }
    expect(keys[0]).toBe(workflowKey)
    expect([...keys].sort()).toEqual([workflowKey, ...tasks.rows.map(({ id }) => `task:${id}`)].sort())
    expect(cursor).toBeUndefined()
  })

  it('rechecks active and point-read authority and detects a newly pending Office revision during pagination', async () => {
    const f = await fixture()
    const department = randomUUID(), key = `team:${department}`
    await q(`INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key)
      VALUES($1,$2,'Fixture department',$3,'team',$1::uuid::text,$4)`, [department,f.workspaceId,f.other,key])
    await q(`INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id)
      VALUES($1,$2,'Fixture department',$3,'team',$4)`, [f.workspaceId,key,f.other,department])
    await q(`INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin)
      VALUES($1,$2,'user',$3,'confidential','store')`, [f.workspaceId,department,f.userId])
    const tasks = await q(`INSERT INTO tasks(workspace_id,title,sensitivity,compartments,created_by_user_id)
      VALUES($1,'needle','internal','{}',$2),($1,'needle next','internal','{}',$2),
        ($1,'needle confidential','confidential',$3,$2) RETURNING id`, [f.workspaceId,f.userId,[key]])
    const [firstId,nextId,revokedId] = tasks.rows.map(row => row.id)
    const insertOffice = (title: string) => q(`INSERT INTO office_artifacts(workspace_id,family,title,creator_user_id,owner_user_id,capability_version,sensitivity)
      VALUES($1,'document',$2,$3,$3,1,'internal') RETURNING id`, [f.workspaceId,title,f.userId])
    const ready = await insertOffice('needle')
    await projectAll()
    const first = await search(f, { q: 'needle', limit: 2 })
    expect(first.items.map(item => item.id)).toEqual([ready.rows[0].id, firstId])
    expect(first.completeness).toBe('complete')
    const read = () => readSearchItem(f, 'tasks', `task:${revokedId}`, new AbortController().signal)
    expect(await read()).toMatchObject({ id: revokedId })

    await q('DELETE FROM department_edges WHERE department_id=$1 AND user_id=$2', [department,f.userId])
    const office = await insertOffice('needle Office')
    const second = await search(f, { q: 'needle', limit: 1, cursor: first.nextCursor! })
    expect(second.items.map(item => item.id)).toEqual([nextId])
    expect(second).toMatchObject({ completeness: 'partial', unavailableFamilies: ['office'] })
    expect(await read()).toBeNull()

    await projectAll()
    const last = await search(f, { q: 'needle', limit: 1, cursor: second.nextCursor! })
    expect(last.items.map(item => item.id)).toEqual([office.rows[0].id])
    expect(last).toMatchObject({ completeness: 'complete', nextCursor: null, unavailableFamilies: [] })
  })

  it('applies current actor and read-only timeout together and keeps an independently timed-out family partial', async () => {
    const f = await fixture()
    const signal = new AbortController().signal
    expect(await searchDb.searchDatabase(f, signal, `SELECT current_setting('app.current_user_id') AS actor,
      current_setting('transaction_read_only') AS read_only, current_setting('statement_timeout') AS timeout`, []))
      .toEqual([{ actor: f.userId, read_only: 'on', timeout: '1500ms' }])
    await q(`INSERT INTO tasks(workspace_id,title,created_by_user_id) VALUES($1,'needle',$2)`, [f.workspaceId,f.userId])
    let failure: unknown
    const slow = createWorkspaceSearchService({ ...sources, files: async input => {
      await searchDb.searchDatabase(input, input.signal, 'SELECT pg_sleep($1)', [5]).catch(error => {
        failure = error
        throw error
      })
      return []
    } })
    const result = await slow(f, { q: 'needle' })
    expect(result.items).toMatchObject([{ kind: 'tasks' }])
    expect(result).toMatchObject({ completeness: 'partial', unavailableFamilies: ['files'] })
    expect(result.nextCursor).toBeTruthy()
    expect(failure).toMatchObject({ code: '57014' })
  })

  it('searches extracted file text and recording transcripts once per canonical artifact',async()=>{
    const f=await fixture()
    const file=(await q(`INSERT INTO workspace_files(workspace_id,name,path,storage_uri,created_by_user_id,user_id)
      VALUES($1,'Fixture text','/fixture.txt','fixture://text',$2,$2) RETURNING id`,[f.workspaceId,f.userId])).rows[0].id
    for(let i=0;i<3;i++)await q(`INSERT INTO file_segments(workspace_id,file_id,segment_index,char_start,char_end,content,user_id,created_by_user_id)
      VALUES($1,$2,$3,0,20,'needle extracted text',$4,$4)`,[f.workspaceId,file,i,f.userId])
    const episode=(await q(`INSERT INTO episodes(workspace_id,source_kind,occurred_at,user_id,assistant_id,summary_text,source_ref,created_by_user_id)
      VALUES($1,'recording',now(),$2,$3,'Recording fixture','{}',$2) RETURNING id`,[f.workspaceId,f.userId,f.assistant])).rows[0].id
    await q(`INSERT INTO recordings(id,workspace_id,title,mime,gcs_key,user_id,created_by_user_id)
      VALUES($1,$2,'Recording fixture','audio/wav','fixture.wav',$3,$3)`,[episode,f.workspaceId,f.userId])
    for(let i=0;i<3;i++)await q(`INSERT INTO transcript_segments(workspace_id,recording_id,segment_index,start_ms,end_ms,segment_text,user_id,created_by_user_id)
      VALUES($1,$2,$3,0,1000,'needle transcript',$4,$4)`,[f.workspaceId,episode,i,f.userId])
    expect((await run(f,'files')).map(row=>row.id).sort()).toEqual([file,episode].sort())
    expect(await readSearchItem(f,'files',`recording:${episode}`,new AbortController().signal))
      .toMatchObject({id:episode,text:'needle transcript needle transcript needle transcript',target:{type:'recording',id:episode}})
    await q('UPDATE workspace_files SET user_id=$2 WHERE id=$1',[file,f.other])
    expect((await run(f,'files')).map(row=>row.id)).toEqual([episode])
  })

  it('returns complete selective and broad Files results across 751 files and 3,004 segments', async () => {
    const f = await fixture()
    const { rows: [{ id }] } = await q(`WITH files AS (
        INSERT INTO workspace_files(workspace_id, name, path, storage_uri, user_id, created_by_user_id)
        SELECT $1, 'Fixture file ' || n, '/fixture-' || n, 'fixture://text', $2, $2
        FROM generate_series(1, 751) n RETURNING id, path
      ), segments AS (
        INSERT INTO file_segments(workspace_id, file_id, segment_index, char_start, char_end, content, user_id, created_by_user_id)
        SELECT $1, files.id, n, n * 110, n * 110 + 110,
          rpad(CASE WHEN files.path='/fixture-751' AND n=3 THEN 'ordinary needle' ELSE 'ordinary text' END, 110, ' abc'), $2, $2
        FROM files CROSS JOIN generate_series(0, 3) n
      ) SELECT id FROM files WHERE path='/fixture-751'`, [f.workspaceId, f.userId])

    const selective = await search(f, { q: 'needle', kind: 'files', limit: 5 })
    expect(selective).toMatchObject({ completeness: 'complete', unavailableFamilies: [], items: [
      { id, key: `file:${id}`, match: 'body', snippet: expect.stringContaining('ordinary needle') },
    ] })
    expect(await readSearchItem(f, 'files', `file:${id}`, new AbortController().signal)).toMatchObject({
      id, text: expect.stringContaining('ordinary needle'),
    })

    const broad = await search(f, { q: 'ordinary', kind: 'files', limit: 5 })
    expect(broad).toMatchObject({ completeness: 'complete', unavailableFamilies: [], nextCursor: expect.any(String) })
    expect(broad.items).toHaveLength(5)
    expect(new Set(broad.items.map(item => item.key)).size).toBe(5)
    expect(broad.items.every(item => item.match === 'body')).toBe(true)
  })

  it('rechecks derived and predecessor Page access and returns only live, admitted segment text', async () => {
    const f = await fixture(), space = randomUUID()
    const reader = { workspaceId: f.workspaceId, userId: f.other }
    await q("INSERT INTO teamspaces(id,workspace_id,name,created_by) VALUES($1,$2,'Source space',$3)", [space, f.workspaceId, f.userId])
    await q('INSERT INTO teamspace_members(teamspace_id,user_id) VALUES($1,$2),($1,$3)', [space, f.userId, f.other])
    const { rows: [{ page_event_revision: revision }] } = await q(`INSERT INTO saved_views(workspace_id,created_by,name,entity,view_type,page,state,clearance,teamspace_id)
      VALUES($1,$2,'Source Page','tasks','table','{"blocks":[]}','saved','internal',$3) RETURNING page_event_revision`, [f.workspaceId, f.userId, space])
    const { rows: [{ source }] } = await q("SELECT read_scope_source($1,'page_event_changed',$2) AS source", [f.workspaceId, revision])
    const derivedFile = (name: string, path: string) => createWorkspaceFile(f.userId, {
      workspaceId: f.workspaceId, name, path, parentPath: '/', mime: 'text/plain', sizeBytes: 20,
      storageUri: 'fixture://page-text', createdByUserId: f.userId, source: 'extracted',
    }, { derivation: { producer: 'fixture:search-page-text', sources: [source] } })
    const derived = await derivedFile('Direct extraction', '/direct-extraction.txt')
    const predecessor = await derivedFile('Old extraction', '/versioned-extraction.txt')
    const successor = await supersedeWorkspaceFile(f.userId, f.workspaceId, predecessor.id, {
      editorUserId: f.userId, storageUri: 'fixture://new-page-text', sizeBytes: 21,
    })
    expect(successor).not.toBeNull()
    const successorId = successor!.id
    expect((await q(`SELECT superseded_by=$2 AS "linksSuccessor", valid_to IS NOT NULL AS closed,
      NOT EXISTS(SELECT 1 FROM scope_derivations WHERE workspace_id=$3 AND resource_kind='workspace_file' AND resource_id=$2) AS "noDirectDerivation"
      FROM workspace_files WHERE id=$1`, [predecessor.id, successorId, f.workspaceId])).rows)
      .toEqual([{ linksSuccessor: true, closed: true, noDirectDerivation: true }])

    const ordinary = randomUUID(), privateFile = randomUUID(), expired = randomUUID()
    await q(`INSERT INTO workspace_files
      (id, workspace_id, name, path, storage_uri, user_id, created_by_user_id, valid_from, valid_to) VALUES
      ($3,$1,'Ordinary file','/ordinary.txt','fixture://text',NULL,$2,now(),NULL),
      ($4,$1,'Private file','/private.txt','fixture://text',$2,$2,now(),NULL),
      ($5,$1,'Expired file','/expired.txt','fixture://text',NULL,$2,now()-interval '2 days',now()-interval '1 day')`,
    [f.workspaceId, f.userId, ordinary, privateFile, expired])
    await q(`INSERT INTO file_segments(workspace_id,file_id,segment_index,char_start,char_end,content,user_id,created_by_user_id,valid_from,valid_to,retracted_at)
      SELECT $1, segment.file_id, segment.n, 0, length(segment.body), segment.body, segment.owner, $2,
        coalesce(segment.starts, now()), segment.ends, segment.retracted
      FROM (VALUES
        ($3::uuid,0,'needle ordinary',NULL::uuid,NULL::timestamptz,NULL::timestamptz,NULL::timestamptz),
        ($3,1,'needle expired segment',NULL,now()-interval '2 days',now()-interval '1 day',NULL),
        ($3,2,'needle future segment',NULL,now()+interval '1 day',NULL,NULL),
        ($3,3,'needle retracted segment',NULL,NULL,NULL,now()),
        ($3,4,'needle private segment',$2,NULL,NULL,NULL),
        ($4,0,'needle private parent',NULL,NULL,NULL,NULL),
        ($5,0,'needle expired parent',NULL,NULL,NULL,NULL),
        ($6,0,'needle derived text',NULL,NULL,NULL,NULL),
        ($7,0,'needle successor text',NULL,NULL,NULL,NULL)
      ) segment(file_id,n,body,owner,starts,ends,retracted)`, [f.workspaceId, f.userId, ordinary, privateFile, expired, derived.id, successorId])

    const list = () => search(reader, { q: 'needle', kind: 'files' })
    const preview = (id: string) => readSearchItem(reader, 'files', `file:${id}`, new AbortController().signal)
    const visible = await list()
    expect(visible.completeness).toBe('complete')
    expect(visible.items.map(item => item.id).sort()).toEqual([ordinary, derived.id, successorId].sort())
    expect(visible.items.find(item => item.id === ordinary)?.snippet).toBe('needle ordinary')
    expect(await preview(ordinary)).toMatchObject({ text: 'needle ordinary' })
    expect(await preview(derived.id)).toMatchObject({ text: 'needle derived text' })
    expect(await preview(successorId)).toMatchObject({ text: 'needle successor text' })
    for (const hidden of [privateFile, expired, predecessor.id]) expect(await preview(hidden)).toBeNull()

    await q('DELETE FROM teamspace_members WHERE teamspace_id=$1 AND user_id=$2', [space, f.other])
    expect(await list()).toMatchObject({ completeness: 'complete', items: [{ id: ordinary }] })
    expect(await preview(derived.id)).toBeNull()
    expect(await preview(successorId)).toBeNull()
  })

  it('assembles one file and four segments despite unrelated files, with current authority', async () => {
    const f = await fixture()
    const addFiles = async (first: number, last: number) => {
      const result = await q(`WITH inserted AS (
          INSERT INTO workspace_files(workspace_id, name, path, storage_uri, user_id, created_by_user_id)
          SELECT $1, 'Fixture ' || n, '/fixture-' || n, 'fixture://text', $2, $2
          FROM generate_series($3::int, $4::int) n RETURNING id, path
        ), segments AS (
          INSERT INTO file_segments(workspace_id, file_id, segment_index, char_start, char_end, content, user_id, created_by_user_id)
          SELECT $1, inserted.id, n, n * 9, n * 9 + 9, 'segment ' || n, $2, $2
          FROM inserted CROSS JOIN generate_series(0, 3) n
        ) SELECT id FROM inserted WHERE path = concat('/fixture-', $4::int)`, [f.workspaceId, f.userId, first, last])
      return result.rows[0].id as string
    }
    const id = await addFiles(1, 256)
    const signal = new AbortController().signal
    const key = `file:${id}`
    type Plan = { 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: Plan[] }
    const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)]
    const search = vi.spyOn(searchDb, 'searchDatabase')
    const explainRead = async (lookedUpKey: string, expected: unknown, parentRows: number, segmentRows: number) => {
      expect(await readSearchItem(f, 'files', lookedUpKey, signal)).toEqual(expected)
      const [, , sql, values] = search.mock.calls.at(-1)!
      const { rows } = await queryWithRLS<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
        f.userId, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, values,
      )
      const plan = nodes(rows[0]!['QUERY PLAN'][0].Plan)
      const projected = plan.find(node => node['Relation Name'] === 'workspace_files')!
      const segments = plan.find(node => node['Relation Name'] === 'file_segments')!
      expect(projected['Actual Rows'] * projected['Actual Loops']).toBe(parentRows)
      expect(segments['Actual Rows'] * segments['Actual Loops']).toBe(segmentRows)
      expect(plan.some(node => node['Relation Name'] === 'recordings')).toBe(false)
    }
    const allowed = {
      key, id, title: 'Fixture 256', text: 'segment 0 segment 1 segment 2 segment 3', kind: 'files', status: null,
      target: { type: 'brain', id, primitive: 'files' },
    }
    try {
      await explainRead(key, allowed, 1, 4)
      await addFiles(257, 512)
      await explainRead(key, allowed, 1, 4)
      await explainRead(`file:${randomUUID()}`, null, 0, 0)
      await q('UPDATE workspace_files SET user_id=$2 WHERE id=$1', [id, f.other])
      await explainRead(key, null, 0, 0)
      expect(await readSearchItem({ ...f, userId: f.other }, 'files', key, signal)).toMatchObject({ id })
      await q('DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2', [f.workspaceId, f.other])
      expect(await readSearchItem({ ...f, userId: f.other }, 'files', key, signal)).toBeNull()
      search.mockClear()
      for (const invalid of [`record:${id}`, `file:${id}\n`, 'file:malformed-uuid']) {
        expect(await readSearchItem(f, 'files', invalid, signal)).toBeNull()
      }
      expect(search).not.toHaveBeenCalled()
    } finally {
      search.mockRestore()
    }
  })

  it('searches visible Personal/shared messages but never another persons Personal chat, reasoning or tool payloads',async()=>{
    const f=await fixture()
    const session=async(owner:string,visibility:string,title='Conversation fixture')=>(await q(`INSERT INTO sessions(assistant_id,user_id,channel_type,channel_id,workspace_id,visibility,title,effective_clearance,app_origin)
      VALUES($1,$2,'web',$3,$4,$5,$6,'internal','chat') RETURNING id`,[f.assistant,owner,randomUUID(),f.workspaceId,visibility,title])).rows[0].id
    const message=async(id:string,owner:string|null,content:unknown)=>(await q(`INSERT INTO session_messages(session_id,role,content,sequence_num,workspace_id,user_id,assistant_id,sensitivity,compartments,project_ids,scope_version,scope_held)
      VALUES($1,'assistant',$2,1,$3,$4,$5,'internal','{}','{}',1,false) RETURNING id`,[id,JSON.stringify(content),f.workspaceId,owner,f.assistant])).rows[0].id
    const personal=await session(f.userId,'owner'),privateOther=await session(f.other,'owner'),shared=await session(f.other,'workspace')
    await message(personal,f.userId,[{type:'text',text:'needle personal reply'}])
    await message(privateOther,f.other,[{type:'text',text:'needle other private reply'}])
    await message(shared,null,[{type:'text',text:'needle shared reply'}])
    const hidden=await session(f.userId,'owner')
    await message(hidden,f.userId,[{type:'thinking',thinking:'needle hidden reasoning'},{type:'tool_use',name:'secret',input:{value:'needle credential'}},{type:'text',text:'needle private narration'}])
    expect((await run(f,'conversations')).map(row=>row.id).sort()).toEqual([personal,shared].sort())
    expect(await run(f,'conversations','credential')).toEqual([])
    await q("UPDATE sessions SET effective_clearance='confidential' WHERE id=$1",[shared])
    expect((await run({...f,userId:f.other},'conversations')).map(row=>row.id)).toEqual([privateOther])
  })

  it.each(['document','presentation','spreadsheet'] as const)('projects persisted %s text and rechecks source ACLs on every search',async family=>{
    const f=await fixture()
    const id=(await q(`INSERT INTO office_artifacts(workspace_id,family,title,creator_user_id,owner_user_id,capability_version,sensitivity)
      VALUES($1,$2,'Office fixture',$3,$3,1,'internal') RETURNING id`,[f.workspaceId,family,f.userId])).rows[0].id
    const doc=snapshotToYDoc(officeSearchFixture(family,id,f.workspaceId))
    await q(`INSERT INTO office_collab_documents(artifact_id,workspace_id,ydoc,state_vector,canonical_hash,base_version)
      VALUES($1,$2,$3,$4,$5,0)`,[id,f.workspaceId,Buffer.from(encodeOfficeState(doc)),Buffer.from(officeStateVector(doc)),'a'.repeat(64)])
    doc.destroy()
    await projectAll()
    expect(await run(f,'office')).toMatchObject([{id,snippet:expect.stringContaining('needle Office body'),target:{type:'office',id,family}}])
    const file=(await q("INSERT INTO workspace_files(workspace_id,name,path,storage_uri,created_by_user_id) VALUES($1,'snapshot.json',$2,'fixture://snapshot',$3) RETURNING id",[f.workspaceId,`/snapshot-${id}.json`,f.userId])).rows[0].id
    const version=(await q(`INSERT INTO office_artifact_versions(artifact_id,workspace_id,version,snapshot_file_id,snapshot_hash,operation_clock,schema_version,capability_version,author_type,origin)
      VALUES($1,$2,1,$3,$4,''::bytea,1,1,'user','manual') RETURNING id`,[id,f.workspaceId,file,'a'.repeat(64)])).rows[0].id
    const department=randomUUID(),key=`team:${department}`
    await q(`INSERT INTO workspace_groups(id,workspace_id,name,created_by,kind,key,compartment_key)
      VALUES($1,$2,'Fixture source department',$3,'team',$1::uuid::text,$4)`,[department,f.workspaceId,f.other,key])
    await q(`INSERT INTO workspace_compartments(workspace_id,key,label,created_by,managed_by,managed_ref_id)
      VALUES($1,$2,'Fixture source department',$3,'team',$4)`,[f.workspaceId,key,f.other,department])
    const source=(await q(`INSERT INTO office_artifact_sources(artifact_id,artifact_version_id,workspace_id,source_kind,source_id,sensitivity,required_compartments)
      VALUES($1,$2,$3,'user_attested','fixture','internal',$4) RETURNING id`,[id,version,f.workspaceId,[key]])).rows[0].id
    expect(await run(f,'office')).toEqual([])
    expect((await queryWithRLS(f.userId,'SELECT body FROM workspace_search_office_text WHERE artifact_id=$1',[id])).rows).toEqual([])
    await q('UPDATE office_artifact_sources SET retracted_at=now() WHERE id=$1',[source])
    // Canonical source inheritance raises the root permanently; retraction alone cannot declassify it.
    expect(await run(f,'office')).toEqual([])
    await q("INSERT INTO department_edges(workspace_id,department_id,principal_kind,user_id,clearance,origin) VALUES($1,$2,'user',$3,'internal','store')",[f.workspaceId,department,f.userId])
    expect(await run(f,'office')).toHaveLength(1)
    await q("INSERT INTO office_artifact_grants(artifact_id,workspace_id,user_id,role) VALUES($1,$2,$3,'deny')",[id,f.workspaceId,f.userId])
    expect(await run(f,'office')).toEqual([])
  })

  it('ranks Unicode/CJK titles ahead of body matches',async()=>{
    const f=await fixture()
    await q(`INSERT INTO tasks(workspace_id,title,attributes,created_by_user_id)
      VALUES($1,'ＡＴＬＡＳ','{}',$2),($1,'季度產品計劃','{}',$2),($1,'A weak suggestion','{"description":"產品"}',$2)`,[f.workspaceId,f.userId])
    expect((await run(f,'tasks','atlas'))[0]?.match).toBe('exact')
    expect((await run(f,'tasks','產品')).map(item=>item.match)).toEqual(['tokens','body'])
    expect(await run(f,'tasks','%')).toEqual([])
  })
})
