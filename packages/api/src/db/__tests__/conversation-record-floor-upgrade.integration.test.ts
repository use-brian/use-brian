/** [COMP:api/conversation-visibility] Review the installed 8307 profile before 8309. */
import pg from 'pg'
import { expect, it } from 'vitest'

const { buildRecordFloorCandidate } = await import(new URL('../../../scripts/conversation-store/build-conversation-record-floor.mjs', import.meta.url).href)
const { recordFloorInstallationSource } = await import(new URL('../../../scripts/conversation-store/installation-authentication-8307.mjs', import.meta.url).href)
const { createLocalFixture, cleanRuntimeEnvironment } = await import(new URL('../../../../../scripts/crm/local-fixture.mjs', import.meta.url).href)

it('authenticates the installed 8307 profile and refuses changed fused admission metadata', async () => {
  const fixture = await createLocalFixture({
    pgBin: process.env.PG_BIN,
    env: cleanRuntimeEnvironment(process.env),
    beforeApplyFile: '8309_conversation_record_lineage.sql',
    beforeApply: async ({ adminUrl }: { adminUrl: string }) => {
      const client = new pg.Client({ connectionString: adminUrl })
      await client.connect()
      try {
        const reviewed = await recordFloorInstallationSource(await buildRecordFloorCandidate())
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
        const proof = await client.query(reviewed.sql)
        expect((Array.isArray(proof) ? proof.at(-1) : proof)?.rows[0]).toMatchObject({ functions: 472, witness_current: true })
        await client.query(reviewed.cleanup)
        await client.query('ROLLBACK')

        await client.query('BEGIN')
        await client.query('ALTER FUNCTION fused_l_message_snapshot(jsonb,uuid,uuid,jsonb) COST 101')
        await expect(client.query(reviewed.sql)).rejects.toThrow('installation_current_guard_changed')
      } finally {
        await client.query('ROLLBACK')
        await client.end()
      }
    },
  })
  await fixture.dispose()
}, 240_000)
