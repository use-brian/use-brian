/**
 * GitHub provider (M3 WP2).
 *
 * See docs/architecture/integrations/mcp.md → "Provider activation".
 */
import { createGitHubTools } from '@use-brian/core/tools/base/github.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import { gateToolsOnActionGrants } from '../../safety/assert-action-allowed.js'
import { searchRepositories, getRepository, listIssues, getIssue, listPullRequests, getPullRequest, createIssue, createIssueComment, getFileContents, createOrUpdateFile } from '../../github/client.js'
import { notConnectedNotice } from './notices.js'
import type { ProviderModule, ProviderActivationContext } from './types.js'
import { describeFactoryTools, inertPort, memoDescribe } from './describe.js'
import { runLanes } from './lanes.js'
import { bindToolCall } from './bind-tool-call.js'
import { collectInstanceTools, type InstanceToolLane } from './instance-tools.js'

// ── Built-in GitHub connector ────────────────────────────────

export type GitHubLane = InstanceToolLane

export async function activateGitHubLane(ctx: ProviderActivationContext, lane: GitHubLane): Promise<Tool[]> {
  const { assistantId, stores: { connectorStore, assistantConnectorGrantsStore } } = ctx
  const { credsOverride, userId } = lane

  // Build the GitHub tool set bound to a given PAT source. Reused for the
  // primary instance and (renamed) for each extra account.
  function buildTools(getPat: () => Promise<string>, governanceId: string = 'github'): Tool[] {
    const bind = bindToolCall(getPat)
    return gateToolsOnActionGrants(createGitHubTools({
      searchRepositories: bind(searchRepositories),
      getRepository: bind(getRepository),
      listIssues: bind(listIssues),
      getIssue: bind(getIssue),
      listPullRequests: bind(listPullRequests),
      getPullRequest: bind(getPullRequest),
      createIssue: bind(createIssue),
      createIssueComment: bind(createIssueComment),
      getFileContents: bind(getFileContents),
      createOrUpdateFile: bind(createOrUpdateFile),
    }), 'github', assistantConnectorGrantsStore, assistantId, governanceId)
  }

  async function getPat(): Promise<string> {
    if (credsOverride) {
      const pat = await credsOverride()
      if (!pat) throw new Error('GitHub not connected (team-native override returned no creds)')
      return pat
    }
    const creds = await connectorStore.getCredentials(userId, 'github')
    if (!creds) throw new Error('GitHub not connected')
    return creds.client_secret
  }

  return collectInstanceTools(ctx, lane, {
    provider: 'github', label: 'GitHub', extraUnit: 'account',
    notConnected: notConnectedNotice('GitHub', 'repositories, issues, and pull requests'),
    buildPrimary: () => buildTools(getPat),
    buildExtra: (load, governanceId, instanceId) => buildTools(async () => {
      const pat = await load()
      if (!pat) throw new Error(`GitHub instance ${instanceId} has no credentials`)
      return pat
    }, governanceId),
  })
}

export const githubProvider: ProviderModule<readonly GitHubLane[]> = {
  family: 'github',
  describe: memoDescribe(() => describeFactoryTools('github', { github: () => createGitHubTools(inertPort('github')) })),
  activate: (ctx, lanes) => runLanes(lanes, (lane) => activateGitHubLane(ctx, lane)),
}
