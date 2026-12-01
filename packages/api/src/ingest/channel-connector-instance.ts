/**
 * Shared channel -> connector_instance provisioning.
 *
 * Slack, WhatsApp, Feishu, and Teams keep channel credentials on
 * `channel_integrations` while Pipeline C rules live on a metadata-only
 * workspace `connector_instance`. This helper owns that common lifecycle so a
 * new channel source can reuse the insert, optional rule seed, and link steps.
 *
 * [COMP:api/channel-connector-instance]
 */

import { DEFAULT_INGEST_RULES } from '@use-brian/core/ingest/default-rules.js'
import { withRLSTransaction } from '../db/client.js'

import { CHANNEL_CONNECTOR_ACCOUNT_IDENTIFIED_SQL, channelConnectorDisplayName, type ChannelConnectorProvider } from '../db/channel-connector-provider.js'

export type EnsureChannelConnectorInstanceInput = {
  channelIntegrationId: string
  actingUserId: string
  provider: ChannelConnectorProvider
  fallbackLabel?: string
  expectedIdentityGeneration?: number
  /** Feishu is default-off until an observed group is explicitly enabled. */
  initialIngestionEnabled?: boolean
  buildConfig?: (meta: { teamId: string | null }) => Record<string, unknown>
}

export async function ensureChannelConnectorInstance(
  input: EnsureChannelConnectorInstanceInput,
): Promise<string> {
  return withRLSTransaction(input.actingUserId, async client => {
    // A reinstall updates this same row. Hold its lock until the instance,
    // optional ingest rules and exact association have all committed.
    const linked = await client.query<{
      id: string | null; workspace_id: string; team_name: string | null; team_id: string | null; has_ingest: boolean
    }>(
      `SELECT ci.connector_instance_id AS id, c.workspace_id, ci.team_name, ci.team_id,
              ('ingest' = ANY(c.enabled_capabilities)) AS has_ingest
         FROM channel_integrations ci JOIN channels c ON c.id = ci.channel_id
        WHERE ci.id = $1 AND ci.channel_type = $2 AND c.channel_type = $2
          AND ci.status = 'active' AND c.status = 'active'
          AND ${CHANNEL_CONNECTOR_ACCOUNT_IDENTIFIED_SQL}
          AND ($3::bigint IS NULL OR ci.identity_generation = $3)
        FOR UPDATE OF ci`,
      [input.channelIntegrationId, input.provider, input.expectedIdentityGeneration ?? null],
    )
    const row = linked.rows[0]
    if (!row) throw new Error('Channel integration is unavailable or its identity changed')
    if (row.id) return row.id

    const config = {
      channel_integration_id: input.channelIntegrationId,
      ...(input.buildConfig?.({ teamId: row.team_id }) ?? {}),
    }
    const ingestionEnabled = input.initialIngestionEnabled ?? row.has_ingest
    const ci = await client.query<{ id: string }>(
      `INSERT INTO connector_instance
         (scope, workspace_id, provider, label, sensitivity, connected,
          ingestion_enabled, created_by, config)
       VALUES ('workspace', $1, $2, $3, 'internal', true, $4, $5, $6::jsonb)
       RETURNING id`,
      [
        row.workspace_id,
        input.provider,
        row.team_name ?? input.fallbackLabel ?? channelConnectorDisplayName(input.provider),
        ingestionEnabled,
        input.actingUserId,
        JSON.stringify(config),
      ],
    )
    const connectorInstanceId = ci.rows[0].id

    const templates = input.provider === 'msteams' ? [] : DEFAULT_INGEST_RULES[input.provider]
    if (templates.length > 0) {
      // The rules table is a hosted Pipeline-C overlay. OSS still creates the
      // metadata CI so channel state stays edition-neutral, but skips seeding
      // when the overlay is absent.
      const hasIngestRules =
        (await client.query<{ t: string | null }>(`SELECT to_regclass('public.ingest_rules') AS t`))
          .rows[0]?.t != null
      if (hasIngestRules) {
        const values: unknown[] = [connectorInstanceId, input.provider]
        const tuples = templates.map((template, index) => {
          const base = 3 + index * 6
          values.push(
            index,
            template.filter_type,
            JSON.stringify(template.filter_params),
            template.routing_mode,
            template.routing_schedule ?? null,
            template.alert ?? false,
          )
          return `($1, $2, $${base}, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`
        })
        await client.query(
          `INSERT INTO ingest_rules
             (connector_instance_id, source, rule_order, filter_type,
              filter_params, routing_mode, routing_schedule, alert)
           VALUES ${tuples.join(', ')}`,
          values,
        )
      }
    }

    await client.query(
      `UPDATE channel_integrations SET connector_instance_id = $1 WHERE id = $2`,
      [connectorInstanceId, input.channelIntegrationId],
    )
    return connectorInstanceId
  })
}
