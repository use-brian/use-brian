/** Account identity for workspace connectors provisioned by channel integrations. */
const channelConnectorNames = { slack: 'Slack', whatsapp: 'WhatsApp', feishu: 'Feishu / Lark', msteams: 'Microsoft Teams' } as const
export type ChannelConnectorProvider = keyof typeof channelConnectorNames
export const CHANNEL_CONNECTOR_PROVIDERS = Object.keys(channelConnectorNames) as ChannelConnectorProvider[]
export function channelConnectorDisplayName(provider: string): string {
  return isChannelConnectorProvider(provider) ? channelConnectorNames[provider] : provider
}
export function isChannelConnectorProvider(provider: string): provider is ChannelConnectorProvider {
  return CHANNEL_CONNECTOR_PROVIDERS.some(candidate => candidate === provider)
}

/** The integration aliased as ci must identify the Cloud phone ID or paired number. */
export const CHANNEL_CONNECTOR_ACCOUNT_IDENTIFIED_SQL = `(ci.channel_type <> 'whatsapp' OR CASE
  WHEN ci.bot_user_id IS NOT NULL THEN ci.bot_user_id ~ '^[0-9]+$'
  ELSE regexp_replace(ci.team_name, '[+().[:space:]-]', '', 'g') ~ '^[0-9]{5,15}$' END)`
