/** External services use canonical owners, never install an ERP module. [COMP:api/external-services] */
import { randomUUID } from 'node:crypto'
import express, { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import type { AccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import type { ExecutionContext } from '@use-brian/agent-runtime/security/execution-context.js'
import { ApplicationPlatformError, applicationCommandSchema, applicationJsonSchema, type ApplicationRecordProjection } from '@use-brian/shared'
import { ApplicationPlatformService } from '../application-platform/service.js'
import { bindExternalServiceReceiptIdentity } from '../application-platform/external-service-receipt-identity.js'
import { createExternalServiceNativeApplicationModule, externalCandidateFields, externalCandidateRecordsQuery } from '../application-platform/native-adapters.js'
import { resolveExecutionContextSystem } from '../context-scope/execution-context.js'
import { AuthorityChangedError, resolveUnboundMemberAccessCeilingSystem } from '../context-scope/authority-lease.js'
import { getPool } from '../db/client.js'
import { chatDatabaseTimingSnapshot, withChatDatabaseTiming } from '../db/chat-database-timing.js'
import { createWorkspaceStore,type WorkspaceStore } from '../db/workspace-store.js'
import { searchWorkspaceFiles } from '../db/workspace-files.js'
import { findAssistantById } from '../db/users.js'
import { serveStatelessMcp } from '../brain-mcp/stateless.js'
import type { BrainTool } from '../brain-mcp/tools.js'
import { createExternalServiceRequestAuthenticator, type ExternalServiceContext } from './context.js'

export const externalServiceCanonicalCapabilities = ['get_files'] as const
const queryKeys = ['get', 'get_companies', 'query', 'file_candidates', 'member_candidates', ...externalServiceCanonicalCapabilities] as const
const commandKeys = ['create_company', 'create_contact', 'patch_company', 'patch_contact'] as const
const queryInput = z.object({ key: z.enum(queryKeys), input: applicationJsonSchema }).strict()
const commandInput = z.object({ key: z.enum(commandKeys), command: applicationCommandSchema }).strict()
type HttpMode = 'query' | 'command' | 'reconcile'
const recordKindInput = z.object({ type: z.enum(['company', 'person', 'deal', 'task', 'file', 'workspace_member']) })
const recordKindByOperation = {
  get_companies: 'company', get_files: 'file', file_candidates: 'file', member_candidates: 'workspace_member',
  create_company: 'company', create_contact: 'person', patch_company: 'company', patch_contact: 'person',
} as const satisfies Record<Exclude<typeof queryKeys[number], 'get' | 'query'> | typeof commandKeys[number], string>
type Dispatcher = Pick<ApplicationPlatformService, 'query' | 'command' | 'reconcile'>
type AuthenticateRequest = () => Promise<ExternalServiceContext | null>

function withCanonicalHttpTiming(mode: HttpMode, req: Request, res: Response, handle: () => Promise<void>) {
  const started = performance.now()
  const keys = mode === 'query' ? queryKeys : commandKeys
  const operation = keys.find(key => key === req.body?.key) ?? 'unknown'
  const recordKind = operation === 'get' || operation === 'query'
    ? recordKindInput.safeParse(req.body.input).data?.type ?? 'unknown'
    : operation === 'unknown' ? 'unknown' : recordKindByOperation[operation]
  return withChatDatabaseTiming(async () => {
    try {
      await handle()
    } finally {
      console.info(JSON.stringify({
        component: 'external-service-canonical', mode, operation, recordKind,
        status: res.headersSent ? res.statusCode : null,
        elapsedMs: Math.round(performance.now() - started),
        ...chatDatabaseTimingSnapshot(),
      }))
    }
  })
}

function maximum(context: ExternalServiceContext): AccessCeiling {
  return { workspaceId: context.workspaceId, userId: context.userId, clearance: context.clearance,
    compartments: context.compartments, mutationCompartments: context.mutationCompartments,
    projectIds: context.projectIds, visibilityAssistantIds: null,
    ...(context.departmentRead ? { departmentRead: context.departmentRead } : {}) }
}

/** Re-resolve membership and OAuth authority at every canonical transaction boundary.
 * The workspace's visible primary assistant may narrow the canonical owner scope.
 * No native-session claim or ERP module registration is manufactured here.
 */
async function resolve(context: ExternalServiceContext, authenticate: AuthenticateRequest, signal: AbortSignal,
  credentialCurrent?: () => Promise<boolean>): Promise<ExecutionContext> {
  const current = async () => {
    const next = await authenticate()
    return next?.revision === context.revision && next.authorizationId === context.authorizationId ? next : null
  }
  const row = (await getPool().query<{ id: string }>(`SELECT id FROM assistants WHERE workspace_id=$1 AND kind='primary'
    AND assistant_visible_to_member($2,id) ORDER BY id LIMIT 1`, [context.workspaceId, context.userId])).rows[0]
  const assistant = row && await findAssistantById(row.id)
  if (!assistant || assistant.workspaceId !== context.workspaceId) throw new ApplicationPlatformError('access_unavailable', 'The canonical workspace context is unavailable.')
  const execution = (await resolveExecutionContextSystem({ workspaceId: context.workspaceId, userId: context.userId, assistant, memberMode: 'member',
    credentialCurrent: credentialCurrent ?? (async () => !!await current()), maximumAccess: maximum(context),
    maximumAccessCurrent: async () => { const next = await current(); return next ? maximum(next) : null },
    identity: { kind: 'programmatic', principal: { kind: 'oauth_token', credentialId: context.authorizationId, actorUserId: context.userId }, credentialOwnerUserId: context.userId },
    ownership: { kind: 'workspace', workspaceId: context.workspaceId },
    ...(context.scope === 'read' ? { surface: { readOnly: true as const } } : {}),
    lifecycle: { sessionId: randomUUID(), sessionPersisted: false, channelId: 'external-service', channelType: 'web', abortSignal: signal },
  }, {resolveLive: resolveUnboundMemberAccessCeilingSystem})).executionContext
  return bindExternalServiceReceiptIdentity(execution, context)
}

export function externalServiceCanonicalRoutes(options: {
  authenticate?: (token: string, serviceId: string) => ReturnType<AuthenticateRequest>
  resolve?: (context: ExternalServiceContext, token: string, signal: AbortSignal) => Promise<ExecutionContext>
  service?: Dispatcher
  searchFiles?: typeof searchWorkspaceFiles
  listMembers?: WorkspaceStore['listMembers']
} = {}): Router {
  const router = Router({ mergeParams: true })
  // Construction is lazy: importing an auth-only router must not open a database.
  let dispatcher = options.service
  const service = () => dispatcher ??= new ApplicationPlatformService([createExternalServiceNativeApplicationModule()])
  router.use(express.json({ limit: '256kb' }))
  router.use('/canonical', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() })
  async function readCandidates(execution: ExecutionContext, type: 'file' | 'workspace_member', ids: string[]) {
    if (!ids.length) return []
    if (ids.length === 1) {
      const record = await service().query(execution, 'native', 'get', {type, id:ids[0], fields:externalCandidateFields[type]})
      return [record as ApplicationRecordProjection]
    }
    const result = await service().query(execution, 'native', externalCandidateRecordsQuery, {type, ids}) as {records: ApplicationRecordProjection[]}
    if (result.records.length !== ids.length || result.records.some((record, index) => record.ref.id !== ids[index] || record.ref.typeKey !== type)) {
      throw new ApplicationPlatformError('access_unavailable', 'The candidates are unavailable.')
    }
    return result.records
  }
  function sameRevision(original: ApplicationRecordProjection, current: ApplicationRecordProjection) {
    return original.ref.version === current.ref.version && original.policyVersion === current.policyVersion
  }
  const invoke = async (execution: ExecutionContext, context: ExternalServiceContext, mode: 'query' | 'command' | 'reconcile', raw: unknown) => {
    // The native owner checks authority at transaction entry. An injected
    // dispatcher has no transaction contract, and discovery runs before one.
    if (options.service) await execution.security.authority.assertCurrent()
    if (mode === 'query') {
      const input = queryInput.parse(raw)
      if (!options.service && (input.key === 'member_candidates' || input.key === 'file_candidates')) {
        await execution.security.authority.assertCurrent()
      }
      if (input.key === 'member_candidates') {
        const selection=z.object({query:z.string().trim().max(200).default(''),limit:z.number().int().min(1).max(100).default(50)}).strict().parse(input.input)
        const list=options.listMembers??createWorkspaceStore().listMembers
        const roster=await list(context.userId,context.workspaceId),needle=selection.query.toLocaleLowerCase()
        const label=(member:typeof roster[number])=>member.userName?.trim()||member.email||member.userId
        const selected=roster.filter(member=>!needle||label(member).toLocaleLowerCase().includes(needle)||member.userId===selection.query).slice(0,selection.limit)
        const ids=selected.map(member=>member.userId)
        const records=await readCandidates(execution,'workspace_member',ids)
        const members=records.map((record,index)=>({record,displayName:label(selected[index])}))
        const current=await list(context.userId,context.workspaceId)
        const currentRecords=await readCandidates(execution,'workspace_member',ids)
        for (let index=0;index<selected.length;index++) {
          const member=current.find(member=>member.userId===selected[index].userId)
          if (!member||label(member)!==members[index].displayName||!sameRevision(records[index],currentRecords[index]))
            throw new ApplicationPlatformError('access_unavailable','The current workspace roster changed.')
        }
        await execution.security.authority.assertCurrent()
        return {members}
      }
      if (input.key === 'file_candidates') {
        const selection=z.object({query:z.string().trim().max(200).default(''),limit:z.number().int().min(1).max(100).default(50)}).strict().parse(input.input)
        const candidates=await (options.searchFiles??searchWorkspaceFiles)(execution.security.access,selection)
        const ids=candidates.map(candidate=>candidate.id)
        if (ids.length) await execution.security.authority.assertCurrent()
        // The native owner captures and reauthorizes this entire ordered cohort
        // before the transaction and the transport's final access check return.
        const records=await readCandidates(execution,'file',ids)
        await execution.security.authority.assertCurrent()
        return {records}
      }
      return service().query(execution, 'native', input.key, input.input)
    }
    if (context.scope !== 'read_write') throw new ApplicationPlatformError('access_unavailable', 'Write consent is required.')
    const input = commandInput.parse(raw)
    return service()[mode](execution, 'native', input.key, input.command)
  }
  const failure = (error: unknown, committed: boolean) => ({
    error: error instanceof z.ZodError ? 'invalid_value' : error instanceof AuthorityChangedError ? 'grant_revoked'
      : error instanceof ApplicationPlatformError ? error.code : 'access_unavailable',
    effect: committed ? 'committed' : error instanceof ApplicationPlatformError ? error.effect
      : error instanceof AuthorityChangedError && error.operationMayHaveExecuted ? 'uncertain' : 'none',
    retrySafe: !committed && error instanceof ApplicationPlatformError && error.retrySafe,
  })
  const handle = async (mode: HttpMode | 'mcp', req: Request, res: Response) => {
    let committed = false
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 60_000)
    timeout.unref()
    if (req.aborted) controller.abort(); else req.once('aborted', () => controller.abort())
    res.once('close', () => { if (!res.writableEnded) controller.abort() })
    try {
      const id = z.string().uuid().parse((req.params as Record<string, string>).serviceId), header = req.headers.authorization
      if (typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]+$/.test(header) || header.length > 256) { res.status(401).json({ error: 'authentication_required', effect: 'none', retrySafe: false }); return }
      const token = header.slice(7)
      const bearer = options.authenticate ? undefined : createExternalServiceRequestAuthenticator(token, id)
      const authenticate = bearer ?? options.authenticate!.bind(undefined, token, id)
      const context = await authenticate()
      if (!context || context.serviceId !== id) { res.status(401).json({ error: 'authentication_required', effect: 'none', retrySafe: false }); return }
      const execution = options.resolve ? await options.resolve(context, token, controller.signal)
        : await resolve(context, authenticate, controller.signal, bearer && (() => bearer.credentialCurrent(context)))
      if (mode === 'mcp') {
        const tool = (name: string, operation: 'query' | 'command' | 'reconcile', inputSchema: BrainTool['inputSchema']): BrainTool => ({
          name, description: operation === 'query' ? 'Read canonical Brian records under current workspace and field permissions.'
            : operation === 'command' ? 'Create or update canonical CRM once with an idempotency key. Reconcile uncertain results before retrying.'
              : 'Read the saved receipt for the exact original canonical CRM command without repeating its effects.', inputSchema,
          handler: async input => {
            let applied = false
            try { const result = await invoke(execution, context, operation, input); applied = operation === 'command'; await execution.security.authority.assertCurrent()
              return { content: [{ type: 'text', text: JSON.stringify(result) }] }
            } catch (error) { return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(error, applied)) }] } }
          },
        })
        const tools = [tool('canonicalQuery', 'query', queryInput.shape)]
        if (context.scope === 'read_write') tools.push(tool('canonicalCommand', 'command', commandInput.shape), tool('canonicalReconcile', 'reconcile', commandInput.shape))
        await serveStatelessMcp(req, res, tools, 'use-brian-external-canonical'); return
      }
      const result = await invoke(execution, context, mode, req.body); committed = mode === 'command'
      await execution.security.authority.assertCurrent()
      res.json(result)
    } catch (error) {
      if (res.headersSent) return
      const body = failure(error, committed)
      res.status(body.error === 'invalid_value' ? 400 : body.error === 'record_version_conflict' ? 409 : 403).json(body)
    } finally { clearTimeout(timeout) }
  }
  for (const mode of ['query', 'command', 'reconcile'] as const) {
    router.post(`/canonical/${mode}`, (req, res) => withCanonicalHttpTiming(mode, req, res, () => handle(mode, req, res)))
  }
  router.post('/canonical/mcp', (req, res) => handle('mcp', req, res))
  return router
}
