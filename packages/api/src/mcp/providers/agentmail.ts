/**
 * Assistant Email (agentmail) provider (M3 WP2).
 *
 * The injector body below moved verbatim from `mcp/inject.ts`. It builds the
 * family's tools into a provider-local map (never the turn's shared map):
 * credentials bound per lane, health probe,
 * policy (`applyToolPolicies`) and instance variants. The lane function and
 * `ProviderModule` at the end are the family's activation surface.
 *
 * See docs/architecture/integrations/mcp.md → "Provider activation".
 */
import { createAgentmailTools, type AgentmailToolApi } from '@use-brian/core/tools/base/agentmail.js'
import type { McpSettingsStore } from '@use-brian/agent-runtime/mcp/types.js'
import { readToolPolicies, type ToolPolicy } from '@use-brian/agent-runtime/mcp/policy.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import type { EmailInboxProvider } from '../../agentmail/provider.js'
import { renderEmailBody } from '@use-brian/channels'
import type { ConnectorActionAudit, ConnectorActionPreflight } from '../../connector-action-port.js'
import { AuthorityChangedError } from '../../context-scope/authority-lease.js'
import { enforceLiveToolPolicy } from '../activation.js'
import type { ProviderModule, ProviderActivationContext } from './types.js'
import { describeFactoryTools, inertPort, memoDescribe } from './describe.js'
import { runLanes } from './lanes.js'

// ── Assistant Email (agentmail) injection ─────────────────────
//
// The assistant's OWN mailbox tools (agentmail.md → "Connector tools").
// One tool set covers every inbox handled by this assistant (decision D1): the
// tools take an optional `fromInbox` and default to its first (oldest) inbox.
// Sends and drafts reuse the Gmail governance chain — `ask` classification
// (OFFICIAL_CONNECTOR_TOOLS), the selected inbox’s tool policy, then advisory
// connector_actions classification + audit.

type PreparedInbox = {
  address: string
  governanceId: string
  instanceId: string
  policies: ReadonlyMap<string, ToolPolicy>
  isCurrent(): Promise<boolean>
}

async function collectAgentmailTools(params: {
  provider: EmailInboxProvider
  inboxes: PreparedInbox[]
  settingsStore: McpSettingsStore
  userId: string
  workspaceId: string
  assistantId: string
  tools: Map<string, Tool>
  connectorActionAudit?: ConnectorActionAudit
}): Promise<void> {
  const { provider, inboxes, settingsStore, userId, assistantId, tools, connectorActionAudit } = params

  const auditedEgress = async <T>(
    actionKind: 'send_email' | 'draft_email',
    auditPayload: Record<string, unknown>,
    classifierPayload: Record<string, unknown>,
    run: () => Promise<T>,
    externalIdOf: (result: T) => string | null,
  ): Promise<T> => {
    let preflight: ConnectorActionPreflight | undefined
    if (connectorActionAudit) {
      preflight = connectorActionAudit.preflight({
        audienceClearance: 'public',
        payload: classifierPayload,
        enforcement: 'advisory',
      })
    }
    try {
      const result = await run()
      if (connectorActionAudit) {
        try {
          await connectorActionAudit.emit(
            { userId, assistantId },
            { connectorId: 'agentmail', actionKind, audienceClearance: 'public', status: 'executed', externalId: externalIdOf(result), payload: auditPayload, preflight },
          )
        } catch (auditErr) {
          console.warn('[mcp-inject] agentmail connector_action audit emit failed (best-effort, suppressed):', auditErr instanceof Error ? auditErr.message : String(auditErr))
        }
      }
      return result
    } catch (err) {
      if (connectorActionAudit) {
        try {
          await connectorActionAudit.emit(
            { userId, assistantId },
            {
              connectorId: 'agentmail', actionKind, audienceClearance: 'public', status: 'failed',
              payload: { ...auditPayload, error: err instanceof Error ? err.message : String(err) },
              preflight,
            },
          )
        } catch (auditErr) {
          console.warn('[mcp-inject] agentmail connector_action audit emit failed (failure path, suppressed):', auditErr instanceof Error ? auditErr.message : String(auditErr))
        }
      }
      throw err
    }
  }

  const inboxAtAddress = (address: string) => inboxes.find(inbox => inbox.address === address.trim().toLowerCase())
  const selectedInbox = (input: unknown) => {
    const from = typeof input === 'object' && input && 'fromInbox' in input ? input.fromInbox : undefined
    return typeof from === 'string' && from ? inboxAtAddress(from) : inboxes[0]
  }
  const deliveryContext = (address: string) => ({
    userId, workspaceId: params.workspaceId,
    connectorInstanceId: inboxAtAddress(address)?.instanceId,
  })

  const api: AgentmailToolApi = {
    async listInboxes() {
      // The original default and allowed addresses stay fixed for this turn.
      return inboxes.map((inbox, i) => ({ address: inbox.address, isDefault: i === 0 }))
    },
    async send(p) {
      const auditPayload = {
        from: p.inboxAddress,
        to: p.to,
        cc: p.cc ?? [],
        bcc: p.bcc ?? [],
        subject: p.subject,
        has_body: Boolean(p.body),
        body_length: p.body.length,
      }
      // The model composes `body` in markdown; render the
      // multipart/alternative pair at this egress boundary. Classification
      // sees the raw markdown transiently; the persisted audit omits it.
      const rendered = renderEmailBody(p.body)
      return auditedEgress(
        'send_email',
        auditPayload,
        { ...auditPayload, body: p.body },
        () =>
          provider.sendMessage(p.inboxAddress, {
            crmPurposeKey: p.crmPurposeKey,
            crmTemplateKey: p.crmTemplateKey,
            to: p.to,
            cc: p.cc,
            bcc: p.bcc,
            subject: p.subject,
            text: rendered.text,
            html: rendered.html,
          }, deliveryContext(p.inboxAddress)),
        (r) => r.messageId,
      )
    },
    async searchThreads(p) {
      const result = await provider.listThreads(p.inboxAddress, {
        limit: p.limit,
        senders: p.senders,
        subject: p.subjectContains,
      })
      // Projection (connector-result rule): documented fields only, never
      // raw vendor JSON.
      return result.threads.map((t) => ({
        threadId: t.threadId,
        inbox: t.inboxId,
        subject: t.subject,
        preview: t.preview,
        senders: t.senders,
        timestamp: t.timestamp,
        messageCount: t.messageCount,
      }))
    },
    async createDraft(p) {
      const auditPayload = {
        from: p.inboxAddress,
        to: p.to,
        cc: p.cc ?? [],
        bcc: p.bcc ?? [],
        subject: p.subject,
        has_body: Boolean(p.body),
        body_length: p.body.length,
        send_at: p.sendAt ?? null,
      }
      // Same markdown → text+html rendering as send — a draft (scheduled or
      // human-sent) leaves as the exact bodies stored here.
      const rendered = renderEmailBody(p.body)
      const draft = await auditedEgress(
        'draft_email',
        auditPayload,
        { ...auditPayload, body: p.body },
        () =>
          provider.createDraft(p.inboxAddress, {
            crmPurposeKey: p.crmPurposeKey,
            crmTemplateKey: p.crmTemplateKey,
            to: p.to,
            cc: p.cc,
            bcc: p.bcc,
            subject: p.subject,
            text: rendered.text,
            html: rendered.html,
            sendAt: p.sendAt,
            inReplyTo: p.inReplyTo,
          }, deliveryContext(p.inboxAddress)),
        (r) => r.draftId,
      )
      return { draftId: draft.draftId, sendAt: draft.sendAt }
    },
  }

  for (const tool of createAgentmailTools(api)) {
    const run = tool.execute
    tool.execute = async (input, context) => {
      const inbox = selectedInbox(input)
      if (!inbox || !await inbox.isCurrent()) return { data: 'This assistant inbox is unavailable.', isError: true }
      try {
        return await run(input, context)
      } finally {
        if (!await inbox.isCurrent().catch(() => false)) throw new AuthorityChangedError(!tool.isReadOnly)
      }
    }
    enforceLiveToolPolicy(tool, async input => {
      const inbox = selectedInbox(input)
      const prepared = inbox?.policies.get(tool.name)
      if (!inbox || !prepared || prepared === 'block') return 'block'
      const [setting] = await readToolPolicies(settingsStore, { assistantId, userId, serverName: inbox.governanceId,
        assistantFallbackServerName: 'agentmail' }, [{ name: tool.name, defaultPolicy: tool.requiresConfirmation ? 'ask' : 'allow' }])
      return setting!.effectivePolicy === 'allow' ? prepared : setting!.effectivePolicy
    })
    tools.set(tool.name, tool)
  }
  console.debug(`[mcp-inject] Assistant Email: injected tools over ${inboxes.length} inbox(es)`)
}

// ── Provider module ───────────────────────────────────────────

/** The Assistant Email lane: the handled inboxes, oldest first, under the workspace policy. */
export type AgentmailLane = {
  workspaceId: string
  provider: EmailInboxProvider
  inboxes: PreparedInbox[]
  settingsStore: McpSettingsStore
  userId: string
  supersedes?: readonly string[]
}

export async function activateAgentmailLane(ctx: ProviderActivationContext, lane: AgentmailLane): Promise<Tool[]> {
  const tools = new Map<string, Tool>()
  await collectAgentmailTools({
    workspaceId: lane.workspaceId,
    provider: lane.provider,
    inboxes: lane.inboxes,
    settingsStore: lane.settingsStore,
    userId: lane.userId,
    assistantId: ctx.assistantId,
    tools,
    connectorActionAudit: ctx.hosted.connectorActionAudit,
  })
  return [...tools.values()]
}

export const agentmailProvider: ProviderModule<readonly AgentmailLane[]> = {
  family: 'agentmail',
  describe: memoDescribe(() => describeFactoryTools('agentmail', { agentmail: () => createAgentmailTools(inertPort('agentmail')) })),
  activate: (ctx, lanes) => runLanes(lanes, (lane) => activateAgentmailLane(ctx, lane)),
}
