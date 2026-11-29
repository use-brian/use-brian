import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { getAppPool, getPool } from '../client.js'
import { createOfficeArtifactStore } from '../office-artifacts.js'

const { assertLocalFixture } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()
const pool = getPool(), artifacts = createOfficeArtifactStore()
afterAll(async () => { await getAppPool().end(); await pool.end() })

async function fixture() {
  const userId = randomUUID(), workspaceId = randomUUID()
  await pool.query('INSERT INTO users(id,auth_provider_id) VALUES($1::uuid,$1::text)', [userId])
  await pool.query("INSERT INTO workspaces(id,name,owner_user_id) VALUES($1,'Office observation fixture',$2)", [workspaceId, userId])
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')", [workspaceId, userId])
  const artifact = await artifacts.createShell({ userId, workspaceId, family: 'document', title: 'Before revision', templateVersionId: null, capabilityVersion: 1, sensitivity: 'internal' })
  const source = await artifacts.captureObservation(userId, artifact)
  if (!source) throw new Error('Expected an admitted Office observation')
  const read = async () => (await pool.query('SELECT read_office_observation($1,$2) AS source', [workspaceId, source.resourceId])).rows[0]!.source
  return { userId, workspaceId, artifact, source, read }
}

describe('[COMP:api/office-access] captured Office content identity (PG18)', () => {
  it('preserves an earlier read across a content edit and gives the new read its own identity', async () => {
    const f = await fixture()
    expect(await f.read()).toMatchObject({ version: f.source.version, held: false })
    await pool.query("UPDATE office_artifacts SET title='After revision',updated_at=now() WHERE id=$1", [f.artifact.id])
    const current = await artifacts.get(f.userId, f.artifact.id)
    if (!current) throw new Error('Expected revised artifact')
    const after = await artifacts.captureObservation(f.userId, current)
    expect(after).not.toBeNull()
    expect(after!.resourceId).not.toBe(f.source.resourceId)
    expect(after!.version).not.toBe(f.source.version)
    expect(await f.read()).toMatchObject({ ...f.source, held: false })
    const stored = (await pool.query('SELECT content_version FROM office_scope_observations WHERE id=$1', [f.source.resourceId])).rows[0]!.content_version
    expect(stored).toBe(f.source.version)
  })

  it('still permanently holds old observations when access policy changes and is restored', async () => {
    const f = await fixture()
    await pool.query("UPDATE office_artifacts SET default_workspace_role='deny' WHERE id=$1", [f.artifact.id])
    expect(await f.read()).toEqual({ held: true })
    await pool.query("UPDATE office_artifacts SET default_workspace_role='edit' WHERE id=$1", [f.artifact.id])
    expect(await f.read()).toEqual({ held: true })
    expect((await pool.query('SELECT held FROM office_scope_observations WHERE id=$1', [f.source.resourceId])).rows[0]!.held).toBe(true)
  })

  it('still holds captured content after classification changes', async () => {
    const f = await fixture()
    await pool.query("UPDATE office_artifacts SET sensitivity='confidential' WHERE id=$1", [f.artifact.id])
    expect(await f.read()).toEqual({ held: true })
  })
})
