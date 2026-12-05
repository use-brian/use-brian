import { connectedWorkspaceTool } from './connected-workspace.js'
import { privateOAuthMemoryTool } from './private-memory-tools.js'
import type { WorkspaceMcpProfile } from '../workspace-mcp/profile.js'
import { workspaceMcpCatalogForRequest } from '../workspace-mcp/catalog.js'
import { workspaceDiscoveryNames } from '../workspace-mcp/discovery.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import type { CaptureConfiguration,EngineeringHistoryCommand } from '@use-brian/shared'
/**
 * Brain MCP server — Streamable HTTP endpoint.
 *
 * `POST /api/brain/mcp` is an MCP server (initialize / tools/list /
 * tools/call) that external AI clients — Claude Code, Claude Desktop,
 * ChatGPT — connect to. It is API-key authed (`sk_brain_`), NOT JWT: the
 * endpoint is mounted WITHOUT `requireAuth`.
 *
 * Stateless transport: a fresh `McpServer` + transport is built per request,
 * with the tool surface scope-gated to the authenticating key. The MCP
 * protocol itself is handled by `@modelcontextprotocol/sdk` (the same SDK
 * the connector client already uses) — Use Brian is an MCP client elsewhere;
 * this makes it also an MCP server.
 *
 * Component tag: [COMP:api/brain-mcp].
 * Spec: docs/architecture/features/programmatic-access.md.
 */

import { applyMemoryAllowance, memoryConnectionRequired, memoryConnectionUnavailable, type MemoryAllowance } from './memory-allowance.js'
import { Router } from 'express'
import { serveStatelessMcp } from './stateless.js'
import { createMemoryExportTool, type MemoryExportMcpOptions } from './memory-bulk-export.js'
import type { Embedder } from '@use-brian/core/embeddings/embedder.js'
import type { Tool } from '@use-brian/agent-runtime/tools/types.js'
import type { BrainKeyStore } from '../db/brain-keys-store.js'
import type { OAuthAuthorizationStore } from '../db/oauth-authorization-store.js'
import type { BrainEpisodeIngestor } from '../ingest-port.js'
import { authenticateBrainRequest, getAuthenticatedBrainCredentialCurrent, getAuthenticatedCrmCredentialParent } from './auth.js'
import type { BrainAuth } from './auth.js'
import type {
  ProgrammaticCaptureInput,
  ProgrammaticCaptureResult,
} from '../ingest/programmatic-capture.js'
import type { AppStoreScope } from '@use-brian/brian-app'
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import type { BrainKeyScope } from '../db/brain-keys-store.js'
import {
  buildBrainTools,
  type BrainTool,
  makeBrainContextResolver,
  resolveAgentCapabilities,
  type BrainCrmTools,
  type BrainDocTools,
  type BrainFileTools,
  type BrainBrandTools,
  type BrainMemoryTools,
  type BrainRetrievalTools,
  type BrainTaskTools,
} from './tools.js'

type HomeApplicationProfile = {
  homeAppId: string
  workspaceId: string
  authorizeCatalog: () => Promise<() => Promise<BrainTool[]>>
}

type Options = {
  resourceMetadataUrl?: string
  memoryAllowance?: MemoryAllowance
  bulkMemoryExport?: MemoryExportMcpOptions
  workspaceProfile?: WorkspaceMcpProfile
  brainKeyStore: BrainKeyStore
  /**
   * Optional OAuth 2.1 authorization store. When set, the MCP endpoint also
   * accepts `oat_*` access tokens issued via /api/brain/oauth/token. When
   * unset, only the legacy `sk_brain_*` keys authenticate. See
   * programmatic-access.md → "OAuth 2.1 mode".
   */
  authorizationStore?: OAuthAuthorizationStore
  /**
   * Chat-side tool sets, reused as boot-time singletons so brain-key calls
   * emit the same analytics events and write the same entity-link edges as
   * chat-side calls. See programmatic-access.md → "Tool wiring".
   */
  memoryTools: BrainMemoryTools
  taskTools: BrainTaskTools
  credentialTools?: Record<string, Tool>
  crmTools: BrainCrmTools
  retrievalTools: BrainRetrievalTools
  /**
   * Workspace filesystem tools. Optional — only the deployments that
   * configure a blob client (GCS / local-disk) build the file tools, so a
   * files-less deploy passes `undefined` and the brain MCP omits the file
   * surface. `saveFileToBrain` (byte upload) is not part of this set.
   */
  fileTools?: BrainFileTools
  /** Brand primitive tools — `getBrand` (both scopes) + `saveBrandDraft` (write scope, draft-only). */
  brandTools?: BrainBrandTools
  /**
   * Doc-page tools (`readPage` / `editPage` / `deletePage`). Optional — only
   * deployments that build the doc stores pass it; a doc-less deploy omits the
   * page surface. `readPage` rides both key scopes, `editPage` / `deletePage`
   * require a `read_write` key. See `BrainDocTools`.
   */
  docTools?: BrainDocTools
  /**
   * Programmatic ingest entry to Pipeline B. When wired, the `ingestToBrain`
   * tool decomposes content into entities / edges / memories / tasks instead of
   * a flat memory write. Built at boot via `createBrainEpisodeIngestor`. When
   * unset (minimal deploy), `ingestToBrain` falls back to a direct `saveMemory`.
   * See programmatic-access.md → "Tool wiring".
   */
  ingest?: BrainEpisodeIngestor
  /** Deterministic Pipeline-C routing and pooling for routed ingest calls. */
  programmaticCapture?: (
    auth: BrainAuth,
    input: ProgrammaticCaptureInput,
  ) => Promise<ProgrammaticCaptureResult>
  captureConfiguration?: (auth:BrainAuth)=>Promise<CaptureConfiguration>
  engineeringHistory?: (auth:BrainAuth,input:EngineeringHistoryCommand,ctx:ToolContext)=>Promise<unknown>
  /**
   * The shared agent capability toolset (agent-facing capability surface) —
   * built at boot via `buildAgentToolset`. Optional: a deploy without it
   * keeps the data-plane-only brain MCP. Reads are exposed on both key
   * scopes; writes only on read_write keys whose bound primary assistant
   * holds the `configure` capability (`resolveAgentGate`).
   */
  agentTools?: { reads: Map<string, Tool>; writes: Map<string, Tool> }
  /**
   * Query embedder for the `searchRecording` tool's vector arm
   * (recording-to-brain). Optional — without it, recording retrieval degrades
   * to keyword (ILIKE) search. The same embedder that powers `retrievalTools`.
   */
  embedder?: Pick<Embedder, 'embed'>
  /**
   * Computer-use R2: the logic-block store behind `writeBrowserSkill` — the
   * OSS authoring skill's brain-sync tool. Optional; write-scope keys only.
   */
  browserSkills?: import('@use-brian/core/sandbox/browser-skills.js').BrowserSkillStore
  /** Task execution read/pause and external progress reporting. */
  taskExecutionTools?: Record<'getTaskExecution' | 'controlTaskExecution' | 'bindExternalTaskExecution' | 'reportTaskProgress', import('@use-brian/agent-runtime/tools/types.js').Tool>
  /** Saved research command tools (features/research.md). */
  researchTools?: Record<string, import('@use-brian/agent-runtime/tools/types.js').Tool>
  approvalReviewTools?: Record<string, import('@use-brian/agent-runtime/tools/types.js').Tool>
  /**
   * Resolve a custom Home app's commerce-store tools, bound to the workspace
   * primary assistant — the same binding the agent capability toolset uses.
   *
   * A resolver rather than a prebuilt map because the tools are per-workspace:
   * they carry that workspace's connector credentials and rotate tokens as a
   * side effect. Boot owns the connector plumbing; this module stays ignorant
   * of it. Returning `[]` (no store connected, no grant) is normal.
   */
  /**
   * Custom Home app bridge. Without this, `authenticateBrainRequest` skips
   * the bridge-token path entirely and every Home app gets a flat 401 — which
   * is exactly what happened between the feature shipping and this wiring:
   * the documented bridge sample could not work.
   *
   * `getApp` resolves the LIVE row so a revoked grant stops working on the
   * next call. `consumeBudget` charges the app's daily allowance, the same
   * way the KV endpoints do; a data call that costs nothing would leave the
   * only unbounded path in the bridge.
   */
  homeApps?: {
    secret: string
    getApp: (appId: string) => Promise<{
      id: string
      workspaceId: string
      status: string
      grantedScopes: { data: import('@use-brian/brian-app').AppDataScope; store?: AppStoreScope } | null
      maxClearance: Sensitivity | null
    } | null>
    consumeBudget?: (appId: string) => Promise<{ allowed: boolean }>
    applicationProfile?: (req: import('express').Request) => Promise<HomeApplicationProfile | null>
  }
  storeTools?: (params: {
    workspaceId: string
    storeScope: AppStoreScope
    actingUserId?: string
  }) => Promise<Tool[]>
  /**
   * Hand a task to the workspace assistant on a Home app's behalf
   * (`scopes.agent: 'ask'`). The consult is capped at the app's own tool
   * ceiling by the caller, so it cannot reach past `scopes.store`.
   */
  agentTask?: (params: {
    workspaceId: string
    storeScope: AppStoreScope
    appId: string
    actingUserId?: string
    maxClearance: BrainAuth['maxClearance']
    task: string
  }) => Promise<string>
}

export function brainMcpRoutes(opts: Options): Router {
  const router = Router()

  router.post('/', async (req, res) => {
    const auth = await authenticateBrainRequest(req, {
      brainKeyStore: opts.brainKeyStore,
      authorizationStore: opts.authorizationStore,
      homeApps: opts.homeApps,
    })
    let application: HomeApplicationProfile | null = null
    if ((!auth || auth.authKind === 'home_app') && opts.homeApps?.applicationProfile && opts.homeApps.consumeBudget) {
      try {
        const profile = await opts.homeApps.applicationProfile(req)
        if (profile && (!auth || profile.workspaceId === auth.workspaceId && profile.homeAppId === auth.keyId)) application = profile
      } catch { /* No app capability from an unavailable authority reader. */ }
    }

    // Application-only Home tokens carry their workspace in the signed binding.
    // Check the same policy before building either MCP catalog or spending a budget.
    const workspaceId = auth?.workspaceId ?? application?.workspaceId
    let contextOnly = false
    try {
      if (workspaceId && opts.memoryAllowance) contextOnly = await opts.memoryAllowance.contextOnly(workspaceId)
    } catch {
      res.status(503).json(memoryConnectionUnavailable)
      return
    }
    if (contextOnly && (auth?.authKind !== 'oauth_token' || !auth.actingUserId || auth.workspaceMcpConsent)) {
      res.status(403).json(memoryConnectionRequired)
      return
    }

    let applicationTools: (() => Promise<BrainTool[]>) | undefined
    if (application) {
      try { applicationTools = await application.authorizeCatalog() } catch { /* Only an admitted application context can contribute tools. */ }
    }
    if (!auth && application && applicationTools && opts.homeApps?.consumeBudget) {
      if (!(await opts.homeApps.consumeBudget(application.homeAppId)).allowed) { res.status(429).json({ error: 'This app has used its daily budget.' }); return }
      try { await serveStatelessMcp(req, res, applicationTools) }
      catch { if (!res.headersSent) res.status(503).json({ error: 'application_access_unavailable', retrySafe: false }) }
      return
    }
    if (!auth) {
      // Uniform 401 — a probe cannot tell a bad key from a revoked one. That
      // is a security property, not a reason to say nothing: the ONE message
      // covers every cause (so it leaks no more than the code does) while
      // still telling an honest client which header to send and where the
      // credential comes from.
      if (opts.resourceMetadataUrl) {
        res.set('WWW-Authenticate', `Bearer resource_metadata="${opts.resourceMetadataUrl}"`)
      }
      res.status(401).json({
        error: 'invalid_brain_key',
        message:
          'Authenticate with `Authorization: Bearer sk_brain_<keyId>_<secret>` (an API key) or ' +
          '`Bearer oat_<authorizationId>_<secret>` (an OAuth 2.1 access token from ' +
          '/api/brain/oauth/token). The credential is missing, malformed, revoked, or expired — ' +
          'these are deliberately indistinguishable, so check all four. An OAuth access token ' +
          'expires after 10 minutes: refresh it with `grant_type=refresh_token` rather than ' +
          'retrying. An API key is issued and rotated in Studio → Programmatic access. Retrying ' +
          'the same credential unchanged will fail identically.',
      })
      return
    }

    // Every Home app bridge call spends one unit of its daily budget — this
    // is a data path, and leaving it free would make it the one unbounded
    // way into the workspace.
    if (auth.authKind === 'home_app' && opts.homeApps?.consumeBudget) {
      const budget = await opts.homeApps.consumeBudget(auth.keyId)
      if (!budget.allowed) {
        res.status(429).json({ error: 'This app has used its daily budget.' })
        return
      }
    }

    try {
      if (auth.workspaceMcpConsent) {
        if (!opts.workspaceProfile) throw new Error('workspace_mcp_profile_unavailable')
        const resolveContext = makeBrainContextResolver(auth.workspaceId, auth.keyId, auth.maxClearance,
          'programmatic', { kind: auth.authKind === 'oauth_token' ? 'oauth_token' : 'brain_key', credentialId: auth.keyId, userId: auth.actingUserId },
          getAuthenticatedBrainCredentialCurrent(auth), getAuthenticatedCrmCredentialParent(auth))
        const tools = await workspaceMcpCatalogForRequest(opts.workspaceProfile, async () => {
          const base = await resolveContext()
          if ('error' in base) throw new Error(base.error)
          return base
        }, auth.workspaceMcpConsent, req.body?.params?._meta?.['usebrian.ai/context-id'], auth.scope === 'read')
        await serveStatelessMcp(req, res, tools, 'use-brian-brain', workspaceDiscoveryNames)
        return
      }
      const legacyTools = async () => {
        // One SDK Server per request, stateless. The tool list is scope-gated:
        // a `read` key never sees `ingestToBrain` in `tools/list`, and the
        // agent write tools appear only when the bound primary assistant holds
        // the `configure` capability (resolved fresh per request so a revoked
        // grant takes effect immediately).
        // All native bridges carry capability metadata, including tasks and files
        // in compositions that omit the control-plane/CRM toolsets.
        const agentActiveCapabilities = await resolveAgentCapabilities(auth.workspaceId)
        const agentWritesEnabled =
          opts.agentTools && auth.scope === 'read_write'
            ? agentActiveCapabilities.has('configure')
            : false
        // Store tools reach a live merchant store, so they are resolved ONLY for a
        // Home app that was granted a tier. No other principal kind gets them:
        // an API key or OAuth token addresses the brain, and widening those to a
        // storefront is a decision nobody has made.
        let storeTools: Tool[] = []
        if (opts.storeTools && auth.authKind === 'home_app' && auth.storeScope !== 'none') {
          try {
            storeTools = await opts.storeTools({
              workspaceId: auth.workspaceId,
              storeScope: auth.storeScope,
              actingUserId: auth.actingUserId,
            })
          } catch (err) {
            // A connector that cannot be reached must not take the whole brain
            // surface down with it — the app's other tools still work, and the
            // missing store tools surface as "not available" rather than a 500.
            console.error('[brain-mcp] store tool resolution failed:', err)
          }
        }

        // An assistant turn costs model time, not one cheap query — so it is
        // exposed only on an explicit `agent` grant, and charged accordingly at
        // the call site rather than riding the flat per-call unit.
        const agentTask =
          opts.agentTask && auth.authKind === 'home_app' && auth.agentScope === 'ask' && auth.actingUserId
            ? opts.agentTask
            : undefined

        let tools = buildBrainTools({
          workspaceId: auth.workspaceId,
          scope: auth.scope,
          keyId: auth.keyId,
          authKind: auth.authKind,
          credentialCurrent: getAuthenticatedBrainCredentialCurrent(auth),
          crmCredentialParent: getAuthenticatedCrmCredentialParent(auth),
          credentialTools: opts.credentialTools,
          actingUserId: auth.actingUserId,
          maxClearance: auth.maxClearance,
          memoryTools: contextOnly
            ? { ...opts.memoryTools,
                saveMemory: privateOAuthMemoryTool('saveMemory', opts.memoryTools.saveMemory, auth),
                getMemory: privateOAuthMemoryTool('getMemory', opts.memoryTools.getMemory, auth),
              }
            : opts.memoryTools,
          taskTools: opts.taskTools,
          crmTools: opts.crmTools,
          retrievalTools: opts.retrievalTools,
          fileTools: opts.fileTools,
          brandTools: opts.brandTools,
          docTools: opts.docTools,
          ingest: opts.ingest,
          ...(opts.programmaticCapture
            ? { routeCapture: (input) => opts.programmaticCapture!(auth, input) }
            : {}),
          ...(opts.captureConfiguration?{captureConfiguration:()=>opts.captureConfiguration!(auth)}:{}),
          ...(opts.engineeringHistory?{engineeringHistory:(input:EngineeringHistoryCommand,ctx:ToolContext)=>opts.engineeringHistory!(auth,input,ctx)}:{}),
          agentTools: opts.agentTools,
          agentActiveCapabilities,
          agentWritesEnabled,
          embedder: opts.embedder,
          browserSkills: opts.browserSkills,
          taskExecutionTools: opts.taskExecutionTools,
          researchTools: opts.researchTools,
          approvalReviewTools: opts.approvalReviewTools,
          storeTools,
          ...(agentTask
            ? {
                agentTask: (task: string) =>
                  agentTask({
                    workspaceId: auth.workspaceId,
                    storeScope: auth.storeScope,
                    appId: auth.keyId,
                    actingUserId: auth.actingUserId,
                    maxClearance: auth.maxClearance,
                    task,
                  }),
              }
            : {}),
        })
        if (opts.memoryAllowance && auth.authKind === 'oauth_token' && auth.actingUserId) {
          tools = applyMemoryAllowance(tools, opts.memoryAllowance, auth.workspaceId, auth.actingUserId, contextOnly)
        }
        if (auth.authKind === 'oauth_token') tools.push(connectedWorkspaceTool(auth))
        const exportTool = opts.bulkMemoryExport ? createMemoryExportTool(auth, opts.bulkMemoryExport) : undefined
        if (exportTool) tools.push(exportTool)
        if (applicationTools) {
          // An optional application profile can fail independently of the Home grant.
          try { tools.push(...await applicationTools()) } catch (error) {
            console.error('[brain-mcp] Home application catalog unavailable:', error)
          }
        }
        return tools
      }
      await serveStatelessMcp(req, res, legacyTools)
    } catch (err) {
      console.error('[brain-mcp] request failed:', err)
      if (!res.headersSent) {
        res.status(500).json({
          error: 'brain_mcp_error',
          retrySafe: false,
          message: 'The MCP request could not be completed. Check the operation outcome before retrying a write; a missing response does not mean no effect occurred.',
        })
      }
    }
  })

  // The MCP Streamable HTTP spec lets a client open a GET SSE stream for
  // server-initiated messages. This tools-only server has none — a 405 tells
  // the client to proceed POST-only.
  router.get('/', (_req, res) => {
    res.status(405).json({ error: 'method_not_allowed' })
  })

  return router
}
