import { createHash, randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { appendOfficeCommand, DocumentSnapshotSchema, SpreadsheetSnapshotSchema, yDocToSnapshot, type DocumentSnapshot, type OfficeArtifactSnapshot } from '@use-brian/office-model'
import { createOfficeArtifactStore } from '@use-brian/api/db/office-artifacts.js'
import { createOfficeLiveStore } from '@use-brian/api/db/office-live.js'
import { listOfficeNativeImportSources } from '@use-brian/api/db/workspace-files.js'
import { getAppPool, getPool } from '@use-brian/api/db/client.js'
import { applyOfficeRoomCommand, applyOfficeRoomCommands, officeSnapshotUpdate, replaceLiveOfficeSnapshot, storeOfficeSnapshot } from '../office-collab.js'

const { assertLocalFixture } = await import(new URL('../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
const pool = getPool()
const artifacts = createOfficeArtifactStore()
afterAll(async () => { await getAppPool().end(); await pool.end() })

function snapshot(artifactId: string, workspaceId: string, title: string): DocumentSnapshot {
  return {
    schemaVersion: 1, capabilityVersion: 1, artifactId, workspaceId, family: 'document',
    locale: 'en-US', defaultLanguage: 'en-US', templateVersionId: null, rootId: randomUUID(),
    title, resources: [], accessibility: { title }, sections: [{ id: randomUUID(),
      page: { widthPt: 612, heightPt: 792, marginTopPt: 72, marginRightPt: 72, marginBottomPt: 72, marginLeftPt: 72, orientation: 'portrait' },
      header: [], footer: [], showPageNumber: false, nodes: [],
    }],
  }
}

const hash = (value: OfficeArtifactSnapshot) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const doc = (value: OfficeArtifactSnapshot) => {
  const result = new Y.Doc()
  Y.applyUpdate(result, officeSnapshotUpdate(value))
  return result
}

async function mixedWriterFixture(family: 'document' | 'spreadsheet' = 'document') {
  const workspaceId = randomUUID(), owner = randomUUID(), file = randomUUID()
  await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [owner])
  await pool.query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Concurrent Office fixture',$2)", [workspaceId, owner])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')", [workspaceId, owner])
  const artifact = await artifacts.createShell({ userId: owner, workspaceId, family, title: 'Mixed writers', templateVersionId: null, capabilityVersion: 1, sensitivity: 'internal' })
  const initial = snapshot(artifact.id, workspaceId, 'Mixed writers')
  const paragraphs = ['Original A', 'Original B', 'Original C'].map(text => ({ id: randomUUID(), kind: 'paragraph' as const, styleName: 'Body', alignment: 'start' as const,
    runs: [{ id: randomUUID(), text, style: { fontFamily: 'Arial', fontSizePt: 11, bold: false, italic: false, underline: false, strike: false, color: '#111111' } }],
  }))
  initial.sections[0].nodes = paragraphs
  const sheetId = randomUUID(), { sections: _sections, ...common } = initial
  const canonical = family === 'document' ? DocumentSnapshotSchema.parse(initial) : SpreadsheetSnapshotSchema.parse({ ...common, family, activeSheetId: sheetId, worksheets: [{
    id: sheetId, name: 'Concurrent edits', cells: paragraphs.map((paragraph, index) => ({ id: paragraph.id, address: `${String.fromCharCode(65 + index)}1`, valueType: 'string', value: paragraph.runs[0].text, style: {}, locked: false })),
    merges: [], rowDimensions: [], columnDimensions: [], freeze: { rows: 0, columns: 0 }, images: [], validations: [], conditionalFormats: [],
    print: { margins: { leftIn: 0, rightIn: 0, topIn: 0, bottomIn: 0, headerIn: 0, footerIn: 0 } },
  }] })
  await pool.query("INSERT INTO workspace_files(id,workspace_id,path,name,storage_uri) VALUES($1,$2,'/mixed.json','mixed.json','fixture://mixed')", [file, workspaceId])
  const version = await artifacts.commitVersion({ userId: owner, artifactId: artifact.id, snapshotTitle: initial.title, expectedVersion: 0, snapshotFileId: file, snapshotHash: hash(canonical), operationClock: new Uint8Array(), schemaVersion: 1, capabilityVersion: 1, origin: 'manual', authorType: 'user', authorUserId: owner, summary: 'Concurrent writer fixture' })
  if (!version) throw new Error('Missing initial version')
  const browser = doc(canonical), live = createOfficeLiveStore()
  const query = async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows
  const saved = await storeOfficeSnapshot({ artifactId: artifact.id, ydoc: browser, committedHead: { version: 1, snapshotHash: hash(canonical) }, query })
  const command = (index: number, text: string) => {
    const base = { commandId: randomUUID(), artifactId: artifact.id, baseVersion: 1, actor: { type: 'user' as const, id: owner }, origin: 'manual' as const }
    return family === 'document' ? { ...base, kind: 'updateText' as const, targetId: paragraphs[index].id, runs: [{ ...paragraphs[index].runs[0], text }] }
      : { ...base, kind: 'setSpreadsheetCell' as const, sheetId, cellId: paragraphs[index].id, address: `${String.fromCharCode(65 + index)}1`, valueType: 'string' as const, value: text }
  }
  return { artifact, owner, browser, live, query, saved, command }
}

describe('[COMP:doc-sync/office-collab] PostgreSQL head fencing', () => {
  it('lists authorized native upload originals without exposing private, foreign-workspace or higher-label files', async () => {
    const f = await mixedWriterFixture(), normal = randomUUID(), privateFile = randomUUID(), higher = randomUUID()
    try {
      const foreignWorkspace = randomUUID()
      await pool.query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Other import workspace',$2)",[foreignWorkspace,f.owner])
      await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')",[foreignWorkspace,f.owner])
      await pool.query("INSERT INTO workspace_files(id,workspace_id,path,name,storage_uri,mime) VALUES($1,$2,'/doc/foreign.docx','foreign.docx','fixture://foreign','application/vnd.openxmlformats-officedocument.wordprocessingml.document')",[randomUUID(),foreignWorkspace])
      await pool.query(`INSERT INTO workspace_files(id,workspace_id,path,name,storage_uri,mime,sensitivity,user_id)
        VALUES($1,$4,'/doc/original.docx','original.docx','fixture://native','application/vnd.openxmlformats-officedocument.wordprocessingml.document','internal',NULL),
              ($2,$4,'/doc/private.docx','private.docx','fixture://private','application/vnd.openxmlformats-officedocument.wordprocessingml.document','internal',$5),
              ($3,$4,'/doc/higher.docx','higher.docx','fixture://higher','application/vnd.openxmlformats-officedocument.wordprocessingml.document','confidential',NULL)`, [normal,privateFile,higher,f.artifact.workspaceId,f.owner])
      const rows = await listOfficeNativeImportSources({ workspaceId: f.artifact.workspaceId, userId: f.owner, assistantId: f.owner, assistantKind: 'standard', clearance: 'internal' })
      expect(rows.map(row => row.id)).toEqual([normal])
    } finally { f.browser.destroy() }
  })
  it('atomically refuses a changed import source and records the captured source with a valid version', async () => {
    const f = await mixedWriterFixture(), source = randomUUID(), snapshotFile = randomUUID()
    try {
      await pool.query(`INSERT INTO workspace_files(id,workspace_id,path,name,storage_uri,mime,size_bytes)
        VALUES($1,$3,'/doc/native.docx','native.docx','fixture://native','application/vnd.openxmlformats-officedocument.wordprocessingml.document',10),
              ($2,$3,'/native.json','native.json','fixture://snapshot','application/json',1)`, [source,snapshotFile,f.artifact.workspaceId])
      const [row] = (await pool.query('SELECT scope_version::text AS version FROM workspace_files WHERE id=$1',[source])).rows
      const target = await artifacts.createShell({ userId: f.owner, workspaceId: f.artifact.workspaceId, family: 'document', title: 'Native source fence', templateVersionId: null, capabilityVersion: 1, sensitivity: 'internal' })
      const params = { userId: f.owner, artifactId: target.id, snapshotTitle: target.title, expectedVersion: 0, snapshotFileId: snapshotFile, snapshotHash: 'a'.repeat(64), operationClock: new Uint8Array(), schemaVersion: 1, capabilityVersion: 1, origin: 'import' as const, authorType: 'import' as const, summary: 'Imported', importSource: { fileId: source, scopeVersion: 'stale', sizeBytes: 10, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', hash: 'b'.repeat(64) } }
      expect(await artifacts.commitVersion(params)).toBeNull()
      expect((await artifacts.get(f.owner,target.id))?.headVersion).toBe(0)
      const committed = await artifacts.commitVersion({ ...params, importSource: { ...params.importSource, scopeVersion: row.version } })
      expect(committed?.version).toBe(1)
      expect((await pool.query('SELECT source_id,source_version,source_hash FROM office_artifact_sources WHERE artifact_id=$1',[target.id])).rows).toEqual([{ source_id: source, source_version: `${row.version}:10`, source_hash: 'b'.repeat(64) }])
    } finally { f.browser.destroy() }
  })
  it('promotes an identical disabled-transport draft with a sequence fence and no Yjs rewrite', async () => {
    const f = await mixedWriterFixture()
    try {
      await pool.query('UPDATE office_collab_documents SET base_version=0 WHERE artifact_id=$1',[f.artifact.id])
      const before = (await pool.query('SELECT ydoc,state_vector,seq FROM office_collab_documents WHERE artifact_id=$1',[f.artifact.id])).rows[0]
      const params = { userId: f.owner, artifactId: f.artifact.id, expectedSeq: before.seq, version: 1, snapshotHash: hash(yDocToSnapshot(f.browser)) }
      expect(await f.live.promoteImportedDraft({ ...params, expectedSeq: before.seq+1 })).toBe(false)
      expect(await f.live.promoteImportedDraft({ ...params, snapshotHash: 'f'.repeat(64) })).toBe(false)
      expect(await f.live.promoteImportedDraft(params)).toBe(true)
      const after = (await pool.query('SELECT ydoc,state_vector,seq,base_version::int AS base FROM office_collab_documents WHERE artifact_id=$1',[f.artifact.id])).rows[0]
      expect(after).toEqual({ ...before, base: 1 })
    } finally { f.browser.destroy() }
  })
  it('acknowledges initial-import retries without replacing Yjs history or overwriting accepted edits', async () => {
    const f = await mixedWriterFixture()
    const original = yDocToSnapshot(f.browser), retry = doc(original)
    try {
      const before = (await pool.query('SELECT ydoc,seq FROM office_collab_documents WHERE artifact_id=$1', [f.artifact.id])).rows[0]
      await storeOfficeSnapshot({ artifactId: f.artifact.id, ydoc: retry, query: f.query, committedHead: { version: 1, snapshotHash: hash(original), onlyIfUnedited: true } })
      const after = (await pool.query('SELECT ydoc,seq FROM office_collab_documents WHERE artifact_id=$1', [f.artifact.id])).rows[0]
      expect(after.ydoc).toEqual(before.ydoc)
      expect(after.seq).toBe(before.seq)
      appendOfficeCommand(f.browser, f.command(0, 'Accepted after import'))
      await storeOfficeSnapshot({ artifactId: f.artifact.id, ydoc: f.browser, query: f.query, expectedBaseVersion: 1 })
      const edited = (await pool.query('SELECT ydoc,canonical_hash FROM office_collab_documents WHERE artifact_id=$1', [f.artifact.id])).rows[0]
      await expect(storeOfficeSnapshot({ artifactId: f.artifact.id, ydoc: retry, query: f.query, committedHead: { version: 1, snapshotHash: hash(original), onlyIfUnedited: true } })).rejects.toThrow(/base no longer matches/)
      expect((await pool.query('SELECT ydoc,canonical_hash FROM office_collab_documents WHERE artifact_id=$1', [f.artifact.id])).rows[0]).toEqual(edited)
    } finally { retry.destroy(); f.browser.destroy() }
  })
  it('refuses a legacy REST Document replacement without deleting either writer\'s edits', async () => {
    const { artifact, owner, browser, live, query, saved, command } = await mixedWriterFixture()
    try {
      const rest = await live.appendCommand({ userId: owner, artifactId: artifact.id, expectedSeq: saved.seq, command: command(1, 'REST edit') })
      if (!rest || rest === 'conflict') throw new Error('REST edit rejected')
      appendOfficeCommand(browser, command(0, 'Browser edit'))
      expect(yDocToSnapshot(browser)).toMatchObject({ sections: [{ nodes: [{ runs: [{ text: 'Browser edit' }] }, { runs: [{ text: 'Original B' }] }, { runs: [{ text: 'Original C' }] }] }] })
      const before = Y.encodeStateAsUpdate(browser)
      await expect(storeOfficeSnapshot({ artifactId: artifact.id, ydoc: browser, expectedBaseVersion: 1, query })).rejects.toThrow(/base no longer matches/)
      const current = await live.get(owner, artifact.id)
      expect(current).toEqual(rest)
      expect(Y.encodeStateAsUpdate(browser)).toEqual(before)
    } finally { browser.destroy() }
  })

  it('applies REST commands in the authoritative Document room and repairs a lost acknowledgement exactly once', async () => {
    const { artifact, owner, browser, live, query, command } = await mixedWriterFixture()
    try {
      appendOfficeCommand(browser, command(0, 'Browser edit'))
      const settled = await storeOfficeSnapshot({ artifactId: artifact.id, ydoc: browser, expectedBaseVersion: 1, query })
      const change = command(1, 'Coordinated REST edit')
      if (change.kind !== 'updateText') throw new Error('Expected Document command')
      const input = { artifactId: artifact.id, ydoc: browser, expectedBaseVersion: 1, query, expectedSeq: settled.seq, command: change }
      const receipt = await applyOfficeRoomCommand(input)
      if (receipt === 'conflict' || receipt.snapshot.family !== 'document') throw new Error('Coordinated command rejected')
      expect(receipt.snapshot.sections[0].nodes.map(node => 'runs' in node ? node.runs.map(run => run.text).join('') : '')).toEqual(['Browser edit', 'Coordinated REST edit', 'Original C'])
      expect((await live.get(owner, artifact.id))?.snapshot).toEqual(receipt.snapshot)
      expect(yDocToSnapshot(browser)).toEqual(receipt.snapshot)
      expect(await applyOfficeRoomCommand(input)).toEqual(receipt)
      expect(await applyOfficeRoomCommand({ ...input, command: { ...change, runs: [{ ...change.runs[0], text: 'Different intent with reused ID' }] } })).toBe('conflict')
      expect(await applyOfficeRoomCommand({ ...input, command: command(2, 'Stale command') })).toBe('conflict')
      expect((await live.get(owner, artifact.id))?.seq).toBe(receipt.seq)
      expect(yDocToSnapshot(browser)).toEqual(receipt.snapshot)
    } finally { browser.destroy() }
  })

  it('reconnects a complete offline group in the authoritative Document without losing live paragraphs', async () => {
    const { artifact, owner, browser, live, query, command } = await mixedWriterFixture()
    try {
      appendOfficeCommand(browser, command(0, 'Online A'))
      const settled = await storeOfficeSnapshot({ artifactId: artifact.id, ydoc: browser, expectedBaseVersion: 1, query })
      const commands = [command(1, 'Offline B'), command(2, 'Offline C')].map(value => ({ ...value, origin: 'offline' as const }))
      const input = { artifactId: artifact.id, ydoc: browser, expectedBaseVersion: 1, query, expectedSeq: settled.seq, commands }
      const result = await applyOfficeRoomCommands(input)
      if (result === 'conflict' || result.snapshot.family !== 'document') throw new Error('Offline group rejected')
      expect(result.snapshot.sections[0].nodes.map(node => 'runs' in node ? node.runs.map(run => run.text).join('') : '')).toEqual(['Online A', 'Offline B', 'Offline C'])
      expect((await live.get(owner, artifact.id))?.snapshot).toEqual(result.snapshot)
      expect(await applyOfficeRoomCommands(input)).toEqual(result)
      const before = Y.encodeStateAsUpdate(browser)
      expect(await applyOfficeRoomCommands({ ...input, commands: [commands[0], { ...command(2, 'Uncertain overlap'), origin: 'offline' }] })).toBe('conflict')
      expect(Y.encodeStateAsUpdate(browser)).toEqual(before)
    } finally { browser.destroy() }
  })

  it.each([false, true])('merges spreadsheet REST updates with live edits under a SQL sequence fence (racing=%s)', async racing => {
    const { artifact, owner, browser, live, query, saved, command } = await mixedWriterFixture('spreadsheet')
    try {
      const rest = await live.appendCommand({ userId: owner, artifactId: artifact.id, expectedSeq: saved.seq, command: command(1, 'REST edit') })
      if (!rest || rest === 'conflict') throw new Error('REST command rejected')
      appendOfficeCommand(browser, command(0, 'Browser edit'))
      let raced = false
      const receipt = await storeOfficeSnapshot({ artifactId: artifact.id, ydoc: browser, expectedBaseVersion: 1, query: async (sql, params) => {
        if (racing && !raced && sql.trimStart().startsWith('INSERT')) {
          raced = true
          const result = await live.appendCommand({ userId: owner, artifactId: artifact.id, expectedSeq: rest.seq, command: command(2, 'Racing REST edit') })
          if (!result || result === 'conflict') throw new Error('Racing REST command rejected')
        }
        return query(sql, params)
      } })
      if (receipt.snapshot.family !== 'spreadsheet') throw new Error('Expected spreadsheet')
      expect(receipt.snapshot.worksheets[0].cells.map(cell => cell.value)).toEqual(['Browser edit', 'REST edit', racing ? 'Racing REST edit' : 'Original C'])
      expect((await live.get(owner, artifact.id))?.snapshot).toEqual(receipt.snapshot)
      expect(yDocToSnapshot(browser)).toEqual(receipt.snapshot)
      expect(receipt.seq).toBe(rest.seq + (racing ? 2 : 1))
    } finally { browser.destroy() }
  })

  it('keeps an old room from adopting a newer head and permits only its exact canonical replacement', async () => {
    const workspaceId = randomUUID(), owner = randomUUID(), file1 = randomUUID(), file2 = randomUUID()
    await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [owner])
    await pool.query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Office live fixture',$2)", [workspaceId, owner])
    await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')", [workspaceId, owner])
    const artifact = await artifacts.createShell({ userId: owner, workspaceId, family: 'document', title: 'Live fixture', templateVersionId: null, capabilityVersion: 1, sensitivity: 'internal' })
    const first = snapshot(artifact.id, workspaceId, 'First head')
    await pool.query("INSERT INTO workspace_files(id,workspace_id,path,name,storage_uri) VALUES($1,$2,'/first.json','first.json','fixture://first'),($3,$2,'/second.json','second.json','fixture://second')", [file1, workspaceId, file2])
    const v1 = await artifacts.commitVersion({ userId: owner, artifactId: artifact.id, snapshotTitle: first.title, expectedVersion: 0, snapshotFileId: file1, snapshotHash: hash(first), operationClock: new Uint8Array(), schemaVersion: 1, capabilityVersion: 1, origin: 'manual', authorType: 'user', authorUserId: owner, summary: 'First fixture head' })
    if (!v1) throw new Error('first version missing')
    const firstDoc = doc(first)
    await storeOfficeSnapshot({ artifactId: artifact.id, ydoc: firstDoc, committedHead: { version: 1, snapshotHash: hash(first) }, query: async (sql, params) => (await pool.query(sql, params)).rows })

    const liveEdit = { ...first, title: 'Authorized live edit', accessibility: { title: 'Authorized live edit' } }
    const liveDoc = new Y.Doc()
    Y.applyUpdate(liveDoc, Y.encodeStateAsUpdate(firstDoc))
    replaceLiveOfficeSnapshot(liveDoc, liveEdit)
    const liveReceipt = await storeOfficeSnapshot({ artifactId: artifact.id, ydoc: liveDoc, expectedBaseVersion: 1, query: async (sql, params) => (await pool.query(sql, params)).rows })
    const second = { ...first, title: 'Second immutable head', accessibility: { title: 'Second immutable head' } }
    const secondDoc = doc(second)
    const secondHeadHash = hash(second)
    const v2 = await artifacts.commitVersion({ userId: owner, artifactId: artifact.id, snapshotTitle: second.title, expectedVersion: 1, snapshotFileId: file2, snapshotHash: secondHeadHash, operationClock: new Uint8Array(), schemaVersion: 1, capabilityVersion: 1, origin: 'ai', authorType: 'system', summary: 'Second fixture head' })
    if (!v2) throw new Error('second version missing')

    await expect(storeOfficeSnapshot({ artifactId: artifact.id, ydoc: liveDoc, expectedBaseVersion: 1, query: async (sql, params) => (await pool.query(sql, params)).rows })).rejects.toThrow(/base no longer matches/)
    expect((await pool.query('SELECT base_version::int AS base,canonical_hash AS hash FROM office_collab_documents WHERE artifact_id=$1', [artifact.id])).rows).toEqual([{ base: 1, hash: liveReceipt.hash }])

    const replacement = await storeOfficeSnapshot({ artifactId: artifact.id, ydoc: secondDoc, committedHead: { version: 2, snapshotHash: secondHeadHash }, query: async (sql, params) => (await pool.query(sql, params)).rows })
    expect(replacement.baseVersion).toBe(2)
    expect(replacement.hash).toBe(hash(yDocToSnapshot(secondDoc)))
    expect((await pool.query('SELECT base_version::int AS base,canonical_hash AS hash FROM office_collab_documents WHERE artifact_id=$1', [artifact.id])).rows).toEqual([{ base: 2, hash: replacement.hash }])

    const wrongWorkspace = doc({ ...second, workspaceId: randomUUID() })
    await expect(storeOfficeSnapshot({ artifactId: artifact.id, ydoc: wrongWorkspace, expectedBaseVersion: 2, query: async (sql, params) => (await pool.query(sql, params)).rows })).rejects.toThrow(/base no longer matches/)
    expect((await pool.query('SELECT base_version::int AS base,canonical_hash AS hash FROM office_collab_documents WHERE artifact_id=$1', [artifact.id])).rows).toEqual([{ base: 2, hash: replacement.hash }])

    await pool.query('DELETE FROM office_collab_documents WHERE artifact_id=$1', [artifact.id])
    await expect(storeOfficeSnapshot({ artifactId: artifact.id, ydoc: liveDoc, expectedBaseVersion: 1, query: async (sql, params) => (await pool.query(sql, params)).rows })).rejects.toThrow(/base no longer matches/)
    expect((await pool.query('SELECT artifact_id FROM office_collab_documents WHERE artifact_id=$1', [artifact.id])).rows).toEqual([])
    await expect(storeOfficeSnapshot({ artifactId: artifact.id, ydoc: secondDoc, committedHead: { version: 2, snapshotHash: secondHeadHash }, query: async (sql, params) => (await pool.query(sql, params)).rows })).resolves.toMatchObject({ baseVersion: 2 })

    firstDoc.destroy(); liveDoc.destroy(); secondDoc.destroy(); wrongWorkspace.destroy()
  })
})
