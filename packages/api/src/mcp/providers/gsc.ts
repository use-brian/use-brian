/**
 * Google Search Console provider (M3 WP2).
 *
 * See docs/architecture/integrations/mcp.md → "Provider activation".
 */
import { createSearchConsoleTools } from '@use-brian/core/tools/base/gsc.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import { gateToolsOnActionGrants } from '../../safety/assert-action-allowed.js'
import { createSearchConsoleApi, unpackSearchConsoleCredentials, type SearchConsoleCredentials } from '../../gsc/client.js'
import { notConnectedNotice, expiredCredentialsNotice } from './notices.js'
import type { ProviderModule, ProviderActivationContext } from './types.js'
import { describeFactoryTools, inertPort, memoDescribe } from './describe.js'
import { runLanes } from './lanes.js'
import { collectInstanceTools, type InstanceToolLane } from './instance-tools.js'

// ── Built-in Google Search Console connector ────────────────
// Four read-only tools over a BYO service-account key. Cloned from the
// WordPress injector minus the files plumbing (nothing here reads or writes
// workspace files). The default property rides in the credential envelope,
// so `defaultSite()` never touches instance config. One instance per
// service account (multi-instance via `extraInstances`).
// See docs/architecture/integrations/search-console.md.

export type SearchConsoleLane = InstanceToolLane

export async function activateSearchConsoleLane(ctx: ProviderActivationContext, lane: SearchConsoleLane): Promise<Tool[]> {
  const { assistantId, stores: { connectorStore, assistantConnectorGrantsStore } } = ctx
  const { credsOverride, userId } = lane

  const primaryCredentials = async (): Promise<string | null> => {
    if (credsOverride) return credsOverride()
    return (await connectorStore.getCredentials(userId, 'gsc'))?.client_secret ?? null
  }

  const resolveEnvelope = async (load: () => Promise<string | null>): Promise<SearchConsoleCredentials> => {
    const encoded = await load()
    const envelope = encoded ? unpackSearchConsoleCredentials(encoded) : null
    if (!envelope) throw new Error('Google Search Console connector credentials are missing or invalid')
    return envelope
  }

  function buildTools(
    load: () => Promise<string | null>,
    governanceId: string = 'gsc',
  ): Tool[] {
    // One api (and so one token cache) per tool set: the envelope is
    // resolved lazily on first call and the client reused after that.
    let apiPromise: Promise<{ api: ReturnType<typeof createSearchConsoleApi>; defaultSite: string | null }> | null = null
    const bound = () => {
      if (!apiPromise) {
        apiPromise = resolveEnvelope(load).then((envelope) => ({
          api: createSearchConsoleApi(envelope),
          defaultSite: envelope.defaultSite,
        })).catch((err: unknown) => {
          apiPromise = null
          throw err
        })
      }
      return apiPromise
    }
    return gateToolsOnActionGrants(createSearchConsoleTools({
      listSites: async () => (await bound()).api.listSites(),
      query: async (siteUrl, body) => (await bound()).api.querySearchAnalytics(siteUrl, body),
      inspectUrl: async (siteUrl, url, languageCode) => (await bound()).api.inspectUrl(siteUrl, url, languageCode),
      listSitemaps: async (siteUrl) => (await bound()).api.listSitemaps(siteUrl),
      defaultSite: async () => (await bound()).defaultSite,
    }), 'gsc', assistantConnectorGrantsStore, assistantId, governanceId)
  }

  return collectInstanceTools(ctx, lane, {
    provider: 'gsc', label: 'Google Search Console', extraUnit: 'account',
    notConnected: notConnectedNotice('Google Search Console', 'search performance, URL index status, sitemaps'),
    buildPrimary: async (unavailable) => {
      const encoded = await primaryCredentials()
      if (!encoded || !unpackSearchConsoleCredentials(encoded)) {
        unavailable?.push(expiredCredentialsNotice('Google Search Console'))
        return
      }
      return buildTools(primaryCredentials)
    },
    buildExtra: buildTools,
  })
}

export const gscProvider: ProviderModule<readonly SearchConsoleLane[]> = {
  family: 'gsc',
  describe: memoDescribe(() => describeFactoryTools('gsc', { gsc: () => createSearchConsoleTools(inertPort('gsc')) })),
  activate: (ctx, lanes) => runLanes(lanes, (lane) => activateSearchConsoleLane(ctx, lane)),
}
