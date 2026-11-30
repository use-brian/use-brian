/** [COMP:api/native-turn-frame] Authority changes across Telegram installations. */
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { admitTelegramRecording, changeChannelRecording, confirmChannelRecordingOwner } from '../channel-recording.js'
import { getPool, getAppPool, query, rollbackAndRelease } from '../db/client.js'

const { assertLocalFixture } = await import(new URL('../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)
await assertLocalFixture()

const owner = randomUUID(), workspace = randomUUID(), otherWorkspace = randomUUID()
const channel = randomUUID(), neighboringChannel = randomUUID(), integration = randomUUID(), neighbor = randomUUID()
const assistant = randomUUID(), conversation = '-1000008361001'
const approval = { version: 1, channelId: conversation, clearance: 'internal', approvedByUserId: owner,
  audienceType: 'group', recipientUserId: null, companyWide: true, projectIds: [], compartments: [] }
const otherApproval = { ...approval, channelId: '-1000008361002', clearance: 'public' }
const restrictedApproval = { ...otherApproval, channelId: conversation }
let session: string

async function recordingAllowed(client: Pick<PoolClient, 'query'> = getPool()) {
  const result = await client.query('SELECT conversation_recording_scope($1,$2) AS allowed', [workspace, JSON.stringify([session])])
  return result.rows[0].allowed
}

async function setNeighborApproval(binding: typeof approval, client: Pick<PoolClient, 'query'> = getPool()) {
  await client.query("UPDATE channel_integrations SET config=jsonb_set(config,'{deliveryAudienceBindings}',$2) WHERE id=$1",
    [neighbor, JSON.stringify([binding])])
}

async function revision(id: string, client: Pick<PoolClient, 'query'> = getPool()) {
  const result = await client.query<{ revision: string }>('SELECT revision FROM telegram_recording_authority_epochs WHERE workspace_id=$1', [id])
  return result.rows[0] ? BigInt(result.rows[0].revision) : 0n
}

async function withTransaction(work: (client: PoolClient) => Promise<void>, repeatableRead = false) {
  const client = await getPool().connect()
  try {
    await client.query(repeatableRead ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN')
    await work(client)
  } finally {
    await rollbackAndRelease(client)
  }
}

describe.sequential('[COMP:api/native-turn-frame] Telegram recording authority revision', () => {
  beforeAll(async () => {
    await query("INSERT INTO users(id,auth_provider,auth_provider_id,name) VALUES($1::uuid,'test',$1::text,'Fictional recorder')", [owner])
    await query("INSERT INTO workspaces(id,name,owner_user_id) SELECT id,'Recording workspace',$2 FROM unnest($1::uuid[]) id", [[workspace, otherWorkspace], owner])
    await query("INSERT INTO workspace_members(workspace_id,user_id,role,clearance) VALUES($1,$2,'owner','confidential')", [workspace, owner])
    await query("INSERT INTO assistants(id,workspace_id,name,clearance) VALUES($1,$2,'Recorder','internal')", [assistant, workspace])
    await query("INSERT INTO channels(id,workspace_id,channel_type,display_name) SELECT id,$2,'telegram','Recording bot' FROM unnest($1::uuid[]) id",
      [[channel, neighboringChannel], workspace])
    await query(`INSERT INTO channel_integrations(id,channel_id,channel_type,credentials,bot_user_id,config)
      VALUES($1,$2,'telegram',decode('00','hex'),'908361001',$3),($4,$5,'telegram',decode('00','hex'),'908361002',$6)`,
    [integration, channel, JSON.stringify({ deliveryAudienceBindings: [approval] }), neighbor, neighboringChannel, JSON.stringify({ deliveryAudienceBindings: [otherApproval] })])
    await query('INSERT INTO channel_assistants(channel_id,assistant_id,external_surface_id) VALUES($1,$2,$3)', [channel, assistant, conversation])
    await confirmChannelRecordingOwner(integration, owner)
    const incoming = { integrationId: integration, conversationId: conversation, assistantId: assistant, senderUserId: owner, text: 'Recorded text' }
    const personal = await admitTelegramRecording({ ...incoming, providerMessageId: '1' })
    if (!personal) throw new Error('Recording setup failed')
    await changeChannelRecording({ integrationId: integration, actorId: owner, id: personal.policy.id,
      revision: personal.policy.revision, enabled: true, destination: 'workspace', projectId: null })
    const shared = await admitTelegramRecording({ ...incoming, providerMessageId: '2' })
    if (!shared) throw new Error('Workspace recording setup failed')
    session = shared.session.id
    expect(await recordingAllowed()).toBe(true)
  })

  afterAll(async () => {
    try {
      await query('DELETE FROM workspaces WHERE id=ANY($1::uuid[])', [[workspace, otherWorkspace]])
      expect(await revision(workspace)).toBe(0n)
      await query('DELETE FROM users WHERE id=$1', [owner])
    } finally {
      await getPool().end()
      await getAppPool().end()
    }
  })

  it('keeps a new matching binding behind an in-use recording proof', async () => {
    try {
      await withTransaction(async reader => {
        expect(await recordingAllowed(reader)).toBe(true)
        await withTransaction(async writer => {
          await writer.query("SET LOCAL lock_timeout='100ms'")
          await expect(setNeighborApproval(restrictedApproval, writer)).rejects.toMatchObject({ code: '55P03' })
        })
      })
      await setNeighborApproval(restrictedApproval)
      expect(await recordingAllowed()).toBe(false)
    } finally {
      await setNeighborApproval(otherApproval)
    }
  })

  it('leaves the revision stable for channel labels and unrelated integration settings', async () => {
    const before = await revision(workspace)
    await query("UPDATE channels SET display_name='Renamed recording bot' WHERE id=$1", [channel])
    await query("UPDATE channel_integrations SET last_event_at=now(),config=config||jsonb_build_object('example',true) WHERE id=$1", [neighbor])
    expect(await revision(workspace)).toBe(before)
    expect(await recordingAllowed()).toBe(true)
  })

  it.each([
    ['integration activity', "UPDATE channel_integrations SET last_event_at=now() WHERE id=$1", integration],
    ['route model selection', "UPDATE channel_assistants SET model_alias='pro' WHERE channel_id=$1", channel],
  ])('admits recorded history while a %s update is uncommitted', async (_name, sql, id) => {
    const before = await revision(workspace)
    await withTransaction(async writer => {
      expect((await writer.query(sql, [id])).rowCount).toBe(1)
      expect(await revision(workspace, writer)).toBe(before)
      expect(await recordingAllowed()).toBe(true)
    })
  })

  it('updates authority in both workspaces when a channel carrying a matching binding moves', async () => {
    await setNeighborApproval(restrictedApproval)
    try {
      expect(await recordingAllowed()).toBe(false)
      const beforeOrigin = await revision(workspace), beforeDestination = await revision(otherWorkspace)
      await query('UPDATE channels SET workspace_id=$1 WHERE id=$2', [otherWorkspace, neighboringChannel])
      expect(await revision(workspace)).toBeGreaterThan(beforeOrigin)
      expect(await revision(otherWorkspace)).toBeGreaterThan(beforeDestination)
      expect(await recordingAllowed()).toBe(true)
    } finally {
      await query('UPDATE channels SET workspace_id=$1 WHERE id=$2', [workspace, neighboringChannel])
      await setNeighborApproval(otherApproval)
    }
  })

  it('stops a repeatable-read proof when a newly matching binding committed after its snapshot', async () => {
    try {
      await withTransaction(async reader => {
        await reader.query('SELECT pg_current_snapshot()')
        await setNeighborApproval(restrictedApproval)
        await expect(recordingAllowed(reader)).rejects.toMatchObject({ code: '40001' })
      }, true)
    } finally {
      await setNeighborApproval(otherApproval)
    }
  })

  it('orders a route edit before promoting its parent to Telegram', async () => {
    const parent = randomUUID()
    await query("INSERT INTO channels(id,workspace_id,channel_type,display_name) VALUES($1,$2,'slack','Channel promotion')", [parent, workspace])
    try {
      await withTransaction(async routeWriter => {
        await routeWriter.query('INSERT INTO channel_assistants(channel_id,assistant_id) VALUES($1,$2)', [parent, assistant])
        await withTransaction(async promoter => {
          await promoter.query("SET LOCAL lock_timeout='100ms'")
          await expect(promoter.query("UPDATE channels SET channel_type='telegram' WHERE id=$1", [parent]))
            .rejects.toMatchObject({ code: '55P03' })
        })
      })
      const before = await revision(workspace)
      expect((await query("UPDATE channels SET channel_type='telegram' WHERE id=$1", [parent])).rowCount).toBe(1)
      expect(await revision(workspace)).toBeGreaterThan(before)
    } finally {
      await query('DELETE FROM channels WHERE id=$1', [parent])
    }
  })

  it('keeps both workspaces current when a reparenting snapshot predates the Telegram integration', async () => {
    const legacyChannel = randomUUID()
    await query("INSERT INTO channels(id,workspace_id,channel_type,display_name) VALUES($1,$2,'slack','Legacy channel')", [legacyChannel, otherWorkspace])
    try {
      await withTransaction(async mover => {
        const sourceBefore = await revision(otherWorkspace, mover), destinationBefore = await revision(workspace, mover)
        await query(`INSERT INTO channel_integrations(channel_id,channel_type,credentials,bot_user_id,config)
          VALUES($1,'telegram',decode('00','hex'),'908361003',$2)`,
        [legacyChannel, JSON.stringify({ deliveryAudienceBindings: [restrictedApproval] })])
        const moved = await mover.query('UPDATE channels SET workspace_id=$2 WHERE id=$1', [legacyChannel, workspace])
          .catch(error => {
            expect(error).toMatchObject({ code: '40001' })
            return undefined
          })
        if (moved) {
          expect(moved.rowCount).toBe(1)
          expect(await revision(otherWorkspace, mover)).toBeGreaterThan(sourceBefore)
          expect(await revision(workspace, mover)).toBeGreaterThan(destinationBefore)
        }
      }, true)
      // A fresh move must fence both sides and apply the incoming bot's restriction.
      expect(await recordingAllowed()).toBe(true)
      const sourceBefore = await revision(otherWorkspace), destinationBefore = await revision(workspace)
      await query('UPDATE channels SET workspace_id=$2 WHERE id=$1', [legacyChannel, workspace])
      expect(await revision(otherWorkspace)).toBeGreaterThan(sourceBefore)
      expect(await revision(workspace)).toBeGreaterThan(destinationBefore)
      expect(await recordingAllowed()).toBe(false)
    } finally {
      await query('DELETE FROM channels WHERE id=$1', [legacyChannel])
    }
    expect(await recordingAllowed()).toBe(true)
  })
})
