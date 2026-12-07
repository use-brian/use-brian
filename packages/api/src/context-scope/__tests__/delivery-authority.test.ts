import { describe, expect, it, vi } from 'vitest'
import type { AccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import { ContextScopeAccumulator, createdRowEvidence, scopeEvidenceFromRows, type ScopeEvidence } from '@use-brian/agent-runtime/security/context-scope.js'
import type { ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import { bindScopeSource } from '@use-brian/agent-runtime/security/source-evidence.js'
import { recoveredTelegramInputAt, type ChannelIntegrationStore, type DeliveryAudienceBinding } from '../../db/channel-integrations.js'
import type { Session } from '../../db/sessions.js'
import {
  admitCurrentDeliveryEvidence,
  bindingCeiling,
  createDeliveryAudienceAuthorizer,
  createDeliveryAudienceEnvelopeResolver,
  DeliveryAudienceUnverifiedError,
} from '../delivery-authority.js'
import { deliveryFailureAnalytics } from '../delivery-failure.js'
import { connectorExposureAllowed } from '../connector-exposure.js'
import { validateAudienceScopeEvidence } from '../caller-evidence.js'

const WS = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const ASSISTANT = '33333333-3333-4333-8333-333333333333'
const APPROVER = '44444444-4444-4444-8444-444444444444'
const PROJECT = '55555555-5555-4555-8555-555555555555'
const OTHER_ASSISTANT = '77777777-7777-4777-8777-777777777777'
const OTHER_USER = '88888888-8888-4888-8888-888888888888'

// Current-label revalidation reads the database; these tests exercise the
// per-source policy, so every source is reported unchanged.
// Source ancestry is covered by the real DB/HTTP source fixture. These tests exercise native audience rules.
vi.mock('../../application-platform/external-source-ancestry.js', () => ({ readExternalSourceAncestors: async () => [] }))
vi.mock('../../application-platform/field-evidence.js', () => ({ readApplicationFieldAncestors: async () => [] }))
vi.mock('../../db/client.js', () => ({ query: async () => { throw new Error('Unexpected direct database query in delivery-authority fixture') }, getPool: () => ({
  query: async (sql: string, params: unknown[]) => {
    if (!sql.includes('read_resource_page_dependencies') || !(params[1] as string[]).every(kind => ['memory', 'session_message'].includes(kind))) {
      throw new Error('Unexpected delivery fixture source lookup')
    }
    return { rows: (params[1] as string[]).map(() => ({ dependencies: [] })) }
  },
}) }))
vi.mock('../../db/derived-scope-store.js', () => ({
  readCurrentScopeSources: async (_client: unknown, _workspaceId: string, sources: ScopeSource[]) =>
    sources.map((source) => ({ state: 'current', source })),
}))

function source(id: string, assistantId: string | null, userId: string | null = USER): ScopeSource {
  return {
    workspaceId: WS, userId, assistantId, sensitivity: 'internal', compartments: [], projectIds: [],
    resourceKind: 'memory', resourceId: id, version: '1',
  }
}

function ceiling(overrides: Partial<AccessCeiling> = {}): AccessCeiling {
  return {
    workspaceId: WS,
    userId: USER,
    clearance: 'confidential',
    compartments: ['finance'],
    mutationCompartments: ['finance'],
    projectIds: [PROJECT],
    visibilityAssistantIds: null,
    ...overrides,
  }
}

describe('[COMP:api/delivery-authority] evidence enrollment during an audience check', () => {
  const history = { ...source(PROJECT, null, null), resourceKind: 'session_message' as const }

  it('checks a completed task read and the higher floor found by the first proof before delivery', async () => {
    const accumulator = new ContextScopeAccumulator({ sources: [history] })
    const task = { ...source(APPROVER, null), resourceKind: 'task' }
    const prove = vi.fn(async (evidence: ScopeEvidence) => evidence)
    prove.mockImplementationOnce(async evidence => {
      accumulator.noteSource(task)
      return { ...evidence, sensitivity: 'confidential', compartments: ['finance'] }
    })
    const onStable = vi.fn()
    await admitCurrentDeliveryEvidence(accumulator, prove, onStable)
    expect(prove.mock.calls[1]?.[0]).toMatchObject({
      sources: [history, task], sensitivity: 'confidential', compartments: ['finance'],
    })
    expect(onStable).toHaveBeenCalledOnce()
  })

  it('uses one proof when the accumulated evidence is stable', async () => {
    const accumulator = new ContextScopeAccumulator({ sources: [history] })
    const prove = vi.fn(async (evidence: ScopeEvidence) => evidence)
    const onStable = vi.fn()
    await admitCurrentDeliveryEvidence(accumulator, prove, onStable)
    expect(prove).toHaveBeenCalledExactlyOnceWith(accumulator.evidence)
    expect(onStable).toHaveBeenCalledOnce()
  })

  it('admits new history with a fresh proof before applying the audience decision', async () => {
    const accumulator = new ContextScopeAccumulator()
    const prove = vi.fn(async (evidence: ScopeEvidence) => evidence)
    prove.mockImplementationOnce(async evidence => {
      await Promise.resolve()
      accumulator.noteSource(history)
      return evidence
    })
    const onStable = vi.fn()
    await admitCurrentDeliveryEvidence(accumulator, prove, onStable)
    expect(prove.mock.calls).toEqual([[expect.not.objectContaining({ sources: expect.any(Array) })], [accumulator.evidence]])
    expect(onStable).toHaveBeenCalledOnce()
  })

  it('refuses newly enrolled history that the current recipient cannot read', async () => {
    const accumulator = new ContextScopeAccumulator()
    const prove = vi.fn(async (evidence: ScopeEvidence) => validateAudienceScopeEvidence(evidence, ceiling()))
    prove.mockImplementationOnce(async evidence => {
      accumulator.noteSource({ ...history, userId: OTHER_USER })
      return evidence
    })
    const onStable = vi.fn()
    await expect(admitCurrentDeliveryEvidence(accumulator, prove, onStable))
      .rejects.toMatchObject({ diagnostic: 'user_visibility' })
    expect(prove).toHaveBeenCalledTimes(2)
    expect(onStable).not.toHaveBeenCalled()
  })

  it('preserves a live refusal even when a history page finishes during its proof', async () => {
    const accumulator = new ContextScopeAccumulator()
    const refused = new DeliveryAudienceUnverifiedError(undefined, 'source_held')
    const prove = vi.fn(async () => {
      accumulator.noteSource(history)
      throw refused
    })
    const onStable = vi.fn()
    await expect(admitCurrentDeliveryEvidence(accumulator, prove, onStable)).rejects.toBe(refused)
    expect(prove).toHaveBeenCalledOnce()
    expect(onStable).not.toHaveBeenCalled()
  })

  it('withholds a reply if a concurrent read both adds a source and replaces an original version', async () => {
    const original = source(PROJECT, null)
    const accumulator = new ContextScopeAccumulator({ sources: [original] })
    const prove = vi.fn(async (evidence: ScopeEvidence) => {
      accumulator.note({ sources: [{ ...original, version: '2' }, source(APPROVER, null)] })
      return evidence
    })
    const onStable = vi.fn()
    await expect(admitCurrentDeliveryEvidence(accumulator, prove, onStable)).rejects.toMatchObject({
      diagnostic: 'source_unverifiable', verificationPhase: 'delivery_evidence_stability',
    })
    expect(prove).toHaveBeenCalledOnce()
    expect(onStable).not.toHaveBeenCalled()
  })

  it('withholds the effect when evidence changes during the refreshed proof', async () => {
    const accumulator = new ContextScopeAccumulator()
    const prove = vi.fn(async (evidence: ScopeEvidence) => {
      if (evidence.sources?.length) accumulator.noteSensitivity('confidential')
      else accumulator.noteSource(history)
      return evidence
    })
    const onStable = vi.fn()
    await expect(admitCurrentDeliveryEvidence(accumulator, prove, onStable))
      .rejects.toMatchObject({ diagnostic: 'source_unverifiable' })
    expect(prove).toHaveBeenCalledTimes(2)
    expect(onStable).not.toHaveBeenCalled()
  })
})

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: '66666666-6666-4666-8666-666666666666',
    assistantId: ASSISTANT,
    userId: USER,
    channelType: 'web',
    channelId: 'room',
    appId: 'Use Brian',
    appOrigin: 'chat',
    status: 'idle',
    compactSummary: null,
    compactionCount: 0,
    compactBoundarySequence: null,
    title: null,
    downgradeNoticeSent: false,
    downgradeNoticePinMessageId: null,
    mode: null,
    visibility: 'owner', anchorKind: 'none', anchorRef: null, clearanceSource: 'assistant',
    effectiveClearance: null,
    contextGroupId: null,
    contextProjectId: null,
    contextCompartments: [],
    contextLockedAt: null,
    createdAt: new Date(),
    lastActiveAt: new Date(),
    ...overrides,
  }
}

function authorizer(options: {
  integration?: Record<string, unknown> | null
  exactSession?: Session | null
  originSession?: Session | null
  approverRole?: 'owner' | 'admin' | 'member' | null
  live?: AccessCeiling
} = {}) {
  const integrationStore = {
    getCredentialsForAssistantSystem: vi.fn(async () => options.integration ?? null),
    getCredentialsForAssistantIntegrationSystem: vi.fn(async () => options.integration ?? null),
  } as unknown as ChannelIntegrationStore
  return createDeliveryAudienceAuthorizer({
    integrationStore,
    findAssistant: vi.fn(async () => ({ id: ASSISTANT, workspaceId: WS })) as never,
    findSession: vi.fn(async () => options.originSession ?? null),
    findChannelSession: vi.fn(async () => options.exactSession ?? null),
    getWorkspaceRole: vi.fn(async () => options.approverRole ?? null),
    resolveLiveAccess: vi.fn(async () => options.live ?? ceiling()),
  })
}

describe('[COMP:api/delivery-authority] destination-bound output policy', () => {
  it('resolves an unbound group to a public General execution ceiling', async () => {
    const resolve = createDeliveryAudienceEnvelopeResolver({
      integrationStore: {
        getCredentialsForAssistantSystem: vi.fn(async () => null),
      } as unknown as ChannelIntegrationStore,
    })
    await expect(resolve({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'telegram',
      channelId: '-100123',
      recipientType: 'group',
    })).resolves.toMatchObject({
      allowed: true,
      source: 'public',
      ceiling: { clearance: 'public', compartments: [], projectIds: [] },
    })
  })

  it('uses a group binding without requiring the external sender to be a member', async () => {
    const resolveLiveAccess = vi.fn(async () => ceiling())
    const resolve = createDeliveryAudienceEnvelopeResolver({
      integrationStore: {
        getCredentialsForAssistantSystem: vi.fn(async () => ({
          config: { deliveryAudienceBindings: [{
            version: 1,
            channelId: '-100123',
            audienceType: 'group',
            clearance: 'internal',
            compartments: ['finance'],
            projectIds: [],
            recipientUserId: null,
            expiresAt: null,
            approvedByUserId: APPROVER,
            approvedAt: '2026-09-29T00:00:00.000Z',
          }] },
        })),
      } as unknown as ChannelIntegrationStore,
      getWorkspaceRole: vi.fn(async () => 'admin' as const),
      resolveLiveAccess,
    })

    await expect(resolve({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: 'external-shadow-user',
      channelType: 'telegram',
      channelId: '-100123',
      recipientType: 'group',
    })).resolves.toMatchObject({
      allowed: true,
      source: 'binding',
      ceiling: { clearance: 'internal', compartments: ['finance'] },
    })
    expect(resolveLiveAccess).not.toHaveBeenCalled()
  })

  it('intersects parent-chat and exact-topic bindings regardless of array order', async () => {
    const resolve = createDeliveryAudienceEnvelopeResolver({
      integrationStore: {
        getCredentialsForAssistantSystem: vi.fn(async () => ({
          config: { deliveryAudienceBindings: [
            {
              version: 1, channelId: '-100123', audienceType: 'group',
              clearance: 'confidential', compartments: ['finance'], projectIds: [PROJECT],
              recipientUserId: null, expiresAt: null, approvedByUserId: APPROVER,
              approvedAt: '2026-09-29T00:00:00.000Z',
            },
            {
              version: 1, channelId: '-100123:topic:42', audienceType: 'group',
              clearance: 'internal', compartments: [], projectIds: [],
              recipientUserId: null, expiresAt: null, approvedByUserId: APPROVER,
              approvedAt: '2026-09-29T00:00:00.000Z',
            },
          ] },
        })),
      } as unknown as ChannelIntegrationStore,
      getWorkspaceRole: vi.fn(async () => 'owner' as const),
    })

    await expect(resolve({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'telegram',
      channelId: '-100123:topic:42',
      recipientType: 'group',
    })).resolves.toMatchObject({
      allowed: true,
      source: 'binding',
      ceiling: {
        clearance: 'internal',
        compartments: [],
        projectIds: [],
      },
    })
  })

  it('allows only public unscoped output to an unbound external audience', async () => {
    const authorize = authorizer()
    await expect(authorize({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'slack',
      channelId: 'C-FICTIONAL',
      scopeEvidence: { sensitivity: 'public', compartments: [], projectIds: [] },
    })).resolves.toMatchObject({ allowed: true })
    await expect(authorize({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'slack',
      channelId: 'C-FICTIONAL',
      scopeEvidence: { sensitivity: 'internal', compartments: [], projectIds: [] },
    })).resolves.toEqual({ allowed: false, reason: 'delivery_audience_unverified', detail: 'unbound', diagnostic: 'clearance' })
  })

  it('rechecks an exact owner-approved binding and its current approver role', async () => {
    const integration = {
      config: {
        deliveryAudienceBindings: [{
          version: 1,
          channelId: '-100123',
          audienceType: 'group',
          clearance: 'confidential',
          compartments: ['finance'],
          projectIds: [PROJECT],
          recipientUserId: null,
          expiresAt: null,
          approvedByUserId: APPROVER,
          approvedAt: '2026-09-28T00:00:00.000Z',
        }],
      },
    }
    const input = {
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'telegram',
      channelId: '-100123:topic:42',
      scopeEvidence: { sensitivity: 'confidential' as const, compartments: ['finance'], projectIds: [PROJECT] },
    }
    await expect(authorizer({ integration, approverRole: 'owner' })(input))
      .resolves.toMatchObject({ allowed: true })
    await expect(authorizer({ integration, approverRole: 'member' })(input))
      .resolves.toEqual({ allowed: false, reason: 'delivery_audience_unverified', diagnostic: 'binding_approver_not_admin' })
  })

  it('intersects a private binding with the recipient current membership', async () => {
    const integration = {
      config: {
        deliveryAudienceBindings: [{
          version: 1,
          channelId: 'D-FICTIONAL',
          audienceType: 'individual',
          clearance: 'confidential',
          compartments: ['finance'],
          projectIds: [PROJECT],
          recipientUserId: USER,
          expiresAt: null,
          approvedByUserId: APPROVER,
          approvedAt: '2026-09-28T00:00:00.000Z',
        }],
      },
    }
    const authorize = authorizer({
      integration,
      approverRole: 'admin',
      live: ceiling({ compartments: [], mutationCompartments: [] }),
    })
    await expect(authorize({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'slack',
      channelId: 'D-FICTIONAL',
      scopeEvidence: { sensitivity: 'internal', compartments: ['finance'], projectIds: [] },
    })).resolves.toEqual({ allowed: false, reason: 'delivery_audience_unverified', detail: 'evidence_exceeds_audience', diagnostic: 'teams' })
  })

  it('refuses an expired binding even when its former approver is still admin', async () => {
    const authorize = createDeliveryAudienceAuthorizer({
      now: () => Date.parse('2026-09-28T12:00:00.000Z'),
      integrationStore: {
        getCredentialsForAssistantSystem: vi.fn(async () => ({
          config: { deliveryAudienceBindings: [{
            version: 1,
            channelId: 'C-FICTIONAL',
            audienceType: 'group',
            clearance: 'confidential',
            compartments: ['finance'],
            projectIds: [],
            recipientUserId: null,
            expiresAt: '2026-09-28T11:59:59.000Z',
            approvedByUserId: APPROVER,
            approvedAt: '2026-09-27T00:00:00.000Z',
          }] },
        })),
      } as unknown as ChannelIntegrationStore,
      getWorkspaceRole: vi.fn(async () => 'admin' as const),
    })
    await expect(authorize({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'slack',
      channelId: 'C-FICTIONAL',
      scopeEvidence: { sensitivity: 'internal', compartments: ['finance'] },
    })).resolves.toEqual({ allowed: false, reason: 'delivery_audience_unverified', diagnostic: 'binding_expired' })
  })

  it('uses the immutable room Team/Project envelope for an origin session', async () => {
    const authorize = authorizer({
      originSession: session({
        visibility: 'workspace',
        effectiveClearance: 'internal',
        contextCompartments: ['finance'],
        contextProjectId: PROJECT,
      }),
    })
    await expect(authorize({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'web',
      channelId: 'default',
      sessionId: '66666666-6666-4666-8666-666666666666',
      scopeEvidence: { sensitivity: 'internal', compartments: ['finance'], projectIds: [PROJECT] },
    })).resolves.toMatchObject({ allowed: true })
    await expect(authorize({
      workspaceId: WS,
      assistantId: ASSISTANT,
      userId: USER,
      channelType: 'web',
      channelId: 'default',
      sessionId: '66666666-6666-4666-8666-666666666666',
      scopeEvidence: { sensitivity: 'internal', compartments: ['legal'], projectIds: [PROJECT] },
    })).resolves.toEqual({ allowed: false, reason: 'delivery_audience_unverified', diagnostic: 'teams' })
  })

  // 2026-10-12: a research turn in a workspace room saved a personal note,
  // the note came back as a READ source, and the room refused the finished
  // answer. The turn's own created row carries labels only.
  it('delivers a room turn that created a personal note, and still refuses one that read it', async () => {
    const authorize = authorizer({
      originSession: session({ visibility: 'workspace', effectiveClearance: 'confidential' }),
    })
    const note = bindScopeSource({ id: 'note-1', sensitivity: 'confidential', compartments: [], projectIds: [] }, {
      workspaceId: WS, resourceKind: 'memory', resourceId: '77777777-7777-4777-8777-777777777777', version: '1',
      userId: USER, assistantId: null, sensitivity: 'confidential', compartments: [], projectIds: [],
    })
    const input = {
      workspaceId: WS, assistantId: ASSISTANT, userId: USER, channelType: 'web', channelId: 'default',
      sessionId: '66666666-6666-4666-8666-666666666666',
    }
    await expect(authorize({ ...input, scopeEvidence: createdRowEvidence([note]) }))
      .resolves.toMatchObject({ allowed: true })
    await expect(authorize({ ...input, scopeEvidence: scopeEvidenceFromRows([note]) }))
      .resolves.toMatchObject({ allowed: false, diagnostic: 'user_visibility' })
  })
})

describe('[COMP:api/delivery-authority] exact shared Project room audience', () => {
  const room = session({ visibility: 'workspace', effectiveClearance: 'internal', contextProjectId: PROJECT, contextCompartments: [`project:${PROJECT}`] })
  const live = ceiling({ compartments: null, projectIds: null, departmentRead: {
    workspaceId: WS, userId: USER, assistantId: ASSISTANT, base: 'confidential', departments: { finance: 'confidential' },
    binding: null, contextDepartment: null, cap: null, projects: { [PROJECT]: 'member', [OTHER_USER]: 'member' },
  } })
  const input = { workspaceId: WS, assistantId: ASSISTANT, userId: USER, channelType: 'web', channelId: 'room', sessionId: room.id }
  const evidence = { sensitivity: 'internal' as const, compartments: [`project:${PROJECT}`], projectIds: [PROJECT] }
  it('checks both current boundaries, keeping the sink anonymous, room-capped and Project-only', async () => {
    const recipients: AccessCeiling[] = []
    const resolveLiveAccess = vi.fn(async () => live)
    const authorize = createDeliveryAudienceAuthorizer({
      findSession: async () => room, findAssistant: async () => ({ id: ASSISTANT, workspaceId: WS }) as never,
      resolveLiveAccess, validateEvidence: async (value, recipient) => {
        recipients.push(recipient); return validateAudienceScopeEvidence(value, recipient)
      },
    })
    expect(await authorize({ ...input, scopeEvidence: evidence })).toMatchObject({ allowed: true })
    expect(resolveLiveAccess).toHaveBeenCalledTimes(2)
    expect(recipients[0]).toMatchObject({ userId: '', clearance: 'internal', projectIds: [PROJECT],
      departmentRead: { base: 'internal', departments: {}, projects: { [PROJECT]: 'member' } } })
    expect(recipients[0]!.departmentRead!.projects).not.toHaveProperty(OTHER_USER)
    expect(recipients[1]!.userId).toBe(USER)
  })
  it.each<[NonNullable<AccessCeiling['departmentRead']>['projects']]>([[undefined], [{}], [{ [PROJECT]: 'oversight' }]])('never treats stored labels, ownership or oversight as roster admission: %j', async projects => {
    const admitted = { ...live, departmentRead: { ...live.departmentRead!, projects } }
    expect(await authorizer({ originSession: room, live: admitted })({ ...input, scopeEvidence: evidence }))
      .toMatchObject({ allowed: false, diagnostic: 'projects' })
  })
  it.each<[ScopeEvidence, string]>([
    [{ ...evidence, compartments: [`project:${OTHER_USER}`], projectIds: [OTHER_USER] }, 'projects'],
    [{ ...evidence, compartments: ['team:finance'] }, 'teams'],
    [{ ...evidence, sensitivity: 'confidential' }, 'clearance'],
    [{ ...evidence, sources: [source('private-project-memory', null)] }, 'user_visibility'],
  ])('retains independent sibling, Department, clearance and private-source denials (%s)', async (value, diagnostic) => {
    expect(await authorizer({ originSession: room, live })({ ...input, scopeEvidence: value }))
      .toMatchObject({ allowed: false, diagnostic })
  })
  it.each([null, 'invalid'])('retains the normalized internal room cap when stored clearance is %j', async effectiveClearance => {
    const authorize = authorizer({ originSession: { ...room, effectiveClearance }, live })
    expect(await authorize({ ...input, scopeEvidence: { ...evidence, sensitivity: 'confidential' } }))
      .toMatchObject({ allowed: false, diagnostic: 'clearance' })
    expect(await authorize({ ...input, scopeEvidence: evidence })).toMatchObject({ allowed: true })
  })
  it('rechecks recipient admission after a successful sink proof', async () => {
    const resolveLiveAccess = vi.fn().mockResolvedValueOnce(live).mockResolvedValueOnce({ ...live, departmentRead: { ...live.departmentRead!, projects: {} } })
    const authorize = createDeliveryAudienceAuthorizer({ findSession: async () => room,
      findAssistant: async () => ({ id: ASSISTANT, workspaceId: WS }) as never, resolveLiveAccess })
    expect(await authorize({ ...input, scopeEvidence: evidence })).toMatchObject({ allowed: false, diagnostic: 'teams' })
    expect(resolveLiveAccess).toHaveBeenCalledTimes(2)
  })
  it.each([
    { contextProjectId: null }, { contextGroupId: OTHER_USER },
    { contextCompartments: [`project:${PROJECT}`, `project:${OTHER_USER}`] },
  ])('rejects inconsistent immutable room envelopes: %j', async patch => {
    expect(await authorizer({ originSession: { ...room, ...patch }, live })({ ...input, scopeEvidence: evidence }))
      .toMatchObject({ allowed: false, diagnostic: 'projects' })
  })
})

// ── Linked members speaking in an approved group ──

const SPEAKER_GROUP = '-100777'

function approvedGroupDeps(options: {
  speakerRole: 'owner' | 'admin' | 'member' | null
  live?: AccessCeiling | (() => Promise<AccessCeiling>)
  recipientUserId?: string | null
  companyWide?: boolean
  compartments?: string[]
}) {
  const binding = {
    version: 1,
    channelId: SPEAKER_GROUP,
    audienceType: 'group',
    clearance: 'confidential',
    compartments: options.compartments ?? [],
    projectIds: [],
    recipientUserId: options.recipientUserId ?? null,
    expiresAt: null,
    approvedByUserId: APPROVER,
    approvedAt: '2026-09-29T00:00:00.000Z',
    ...(options.companyWide ? { companyWide: true } : {}),
  }
  const live = options.live ?? ceiling({ clearance: 'internal', compartments: [], mutationCompartments: [], projectIds: [] })
  return {
    integrationStore: {
      getCredentialsForAssistantSystem: vi.fn(async () => ({ config: { deliveryAudienceBindings: [binding] } })),
      getCredentialsForAssistantIntegrationSystem: vi.fn(async () => ({ config: { deliveryAudienceBindings: [binding] } })),
    } as unknown as ChannelIntegrationStore,
    findAssistant: vi.fn(async () => ({ id: ASSISTANT, workspaceId: WS })) as never,
    findSession: vi.fn(async () => null),
    findChannelSession: vi.fn(async () => null),
    getWorkspaceRole: vi.fn(async (userId: string) => (userId === APPROVER ? 'owner' : options.speakerRole)) as never,
    resolveLiveAccess: vi.fn(typeof live === 'function' ? live : async () => live),
  }
}

const speakerInput = {
  workspaceId: WS,
  assistantId: ASSISTANT,
  userId: USER,
  channelType: 'telegram',
  channelId: `${SPEAKER_GROUP}:topic:15`,
  recipientType: 'group' as const,
  recipientMode: 'member' as const,
  groupSpeaker: true,
}

const ownPersonalRow = { sensitivity: 'internal' as const, compartments: [], projectIds: [], sources: [source('own-memory', null)] }

describe('[COMP:api/delivery-authority] a linked member speaking in an approved group', () => {
  it.each(['source_held', 'source_changed', 'source_unverifiable', 'verification_error', 'shape'] as const)(
    'does not claim the approved audience is too narrow for %s', async diagnostic => {
      const failure = Object.assign(new Error('PRIVATE scope', { cause: Object.assign(new Error('PRIVATE SQL'), { code: '57014' }) }), {
        diagnostic, verificationPhase: 'native_proof', privateSourceId: 'PRIVATE',
      })
      const authorize = createDeliveryAudienceAuthorizer({
        ...approvedGroupDeps({ speakerRole: 'member' }),
        validateEvidence: async () => { throw failure },
      })
      const decision = await authorize(speakerInput)
      expect(decision).toEqual({ allowed: false, reason: 'delivery_audience_unverified', diagnostic,
        verificationPhase: 'native_proof', verificationSqlstateClass: '57' })
      if (decision.allowed) throw new Error('Expected refusal')
      const error = new DeliveryAudienceUnverifiedError(decision.detail, decision.diagnostic, decision)
      expect(error.retrySafe).toBe(false)
      expect(deliveryFailureAnalytics(error)).toEqual({ verification_phase: 'native_proof', verification_sqlstate_class: '57' })
      expect(JSON.stringify(decision)).not.toContain('PRIVATE')
    },
  )

  it.each(['clearance', 'teams', 'projects', 'user_visibility', 'assistant_visibility', 'workspace', 'source_reclassified'] as const)(
    'retains the coarse restriction detail for a proved %s failure', async diagnostic => {
      const authorize = createDeliveryAudienceAuthorizer({
        ...approvedGroupDeps({ speakerRole: 'member' }),
        validateEvidence: async () => { throw Object.assign(new Error('PRIVATE'), { diagnostic }) },
      })
      await expect(authorize(speakerInput)).resolves.toEqual({ allowed: false, reason: 'delivery_audience_unverified',
        detail: 'evidence_exceeds_audience', diagnostic })
    },
  )

  // 2026-10-01: group bindings could never carry personal context, so an
  // owner's own topic-routed Telegram group refused every turn that touched
  // their memories. Who else is in the group is the call of the owner or
  // admin who added the bot, so the speaker's role is not checked.
  it.each(['owner', 'admin', 'member'] as const)('delivers the %s their own personal context', async (role) => {
    const deps = approvedGroupDeps({ speakerRole: role })
    await expect(createDeliveryAudienceEnvelopeResolver(deps)(speakerInput)).resolves.toMatchObject({
      allowed: true,
      source: 'binding',
      // Capped by both the binding (confidential) and live access (internal).
      ceiling: { userId: USER, clearance: 'internal' },
    })
    // Current source-backed delivery is enforced in attended-audience.integration.test.ts.
  })

  it('keeps a sender who is not a workspace member at the shared binding', async () => {
    const deps = approvedGroupDeps({
      speakerRole: null,
      live: async () => { throw Object.assign(new Error('gone'), { code: 'context_not_available' }) },
    })
    await expect(createDeliveryAudienceEnvelopeResolver(deps)(speakerInput))
      .resolves.toMatchObject({ allowed: true, source: 'binding', ceiling: { userId: '' } })
    await expect(createDeliveryAudienceAuthorizer(deps)({ ...speakerInput, scopeEvidence: ownPersonalRow }))
      .resolves.toMatchObject({ allowed: false, detail: 'evidence_exceeds_audience' })
  })

  it('never elevates a caller that is not a live group turn', async () => {
    // Workflows, relays and replays address the group on someone's behalf.
    const deps = approvedGroupDeps({ speakerRole: 'owner' })
    const { groupSpeaker: _omitted, ...onBehalf } = speakerInput
    await expect(createDeliveryAudienceEnvelopeResolver(deps)(onBehalf))
      .resolves.toMatchObject({ allowed: true, ceiling: { userId: '' } })
    await expect(createDeliveryAudienceEnvelopeResolver(deps)({ ...speakerInput, recipientMode: 'external' }))
      .resolves.toMatchObject({ allowed: true, ceiling: { userId: '' } })
  })

  it('never delivers another member\'s personal rows to the speaker', async () => {
    const deps = approvedGroupDeps({ speakerRole: 'admin' })
    await expect(createDeliveryAudienceAuthorizer(deps)({
      ...speakerInput,
      scopeEvidence: { ...ownPersonalRow, sources: [source('foreign-memory', null, OTHER_USER)] },
    })).resolves.toMatchObject({ allowed: false })
  })

  it('degrades to the shared binding when the speaker lookup fails', async () => {
    const deps = approvedGroupDeps({ speakerRole: 'owner', live: async () => { throw new Error('db timeout') } })
    await expect(createDeliveryAudienceEnvelopeResolver(deps)(speakerInput))
      .resolves.toMatchObject({ allowed: true, ceiling: { userId: '' } })
  })

  it('still refuses a group binding that names a single recipient', async () => {
    const deps = approvedGroupDeps({ speakerRole: 'owner', recipientUserId: USER })
    await expect(createDeliveryAudienceEnvelopeResolver(deps)(speakerInput))
      .resolves.toEqual({ allowed: false, reason: 'delivery_audience_unverified', diagnostic: 'binding_audience_mismatch' })
  })
})

describe('[COMP:api/delivery-authority] owner thread audience (decision D2)', () => {
  const ownerThread = session({ channelType: 'web', appOrigin: 'doc', visibility: 'owner' })
  const input = {
    workspaceId: WS,
    // The doc dock re-addressed this turn: the answering assistant is not the
    // session's bound one, and the transcript carries both assistants' rows.
    assistantId: OTHER_ASSISTANT,
    userId: USER,
    channelType: 'web',
    channelId: 'default',
    sessionId: ownerThread.id,
    scopeEvidence: { sources: [source('bound-reply', ASSISTANT), source('answering-memory', OTHER_ASSISTANT)] },
  }

  // Source-backed positive moved to attended-native-threads.integration.test.ts.


  it('still refuses another user\'s personal row and another member\'s thread', async () => {
    const live = ceiling({ compartments: null, mutationCompartments: null, projectIds: null })
    await expect(authorizer({ originSession: ownerThread, live })({
      ...input,
      scopeEvidence: { sources: [source('foreign', ASSISTANT, APPROVER)] },
    })).resolves.toMatchObject({ allowed: false, diagnostic: 'user_visibility' })
    await expect(authorizer({ originSession: session({ userId: APPROVER }), live })(input))
      .resolves.toMatchObject({ allowed: false, diagnostic: 'session_not_owner' })
  })

  it('tells a failed membership lookup apart from a lost membership', async () => {
    const failing = (error: Error) => createDeliveryAudienceAuthorizer({
      findAssistant: vi.fn(async () => ({ id: ASSISTANT, workspaceId: WS })) as never,
      findSession: vi.fn(async () => ownerThread),
      findChannelSession: vi.fn(async () => null),
      getWorkspaceRole: vi.fn(async () => null),
      resolveLiveAccess: vi.fn(async () => { throw error }),
    })
    await expect(failing(new Error('authority_unavailable'))(input))
      .resolves.toMatchObject({ allowed: false, diagnostic: 'member_not_found' })
    await expect(failing(new Error('timeout exceeded when trying to connect'))(input))
      .resolves.toMatchObject({ allowed: false, diagnostic: 'member_ceiling_error' })
  })
})

describe('[COMP:api/delivery-authority] non-member recipients', () => {
  const GUEST = '88888888-8888-4888-8888-888888888888'
  const guestSession = session({ userId: GUEST, channelType: 'telegram', channelId: '5550100', appOrigin: null })
  // What resolveLiveAccess yields for each mode: a guest is not a member, so
  // the strict member lookup throws; as an external principal it resolves to
  // public General for that guest.
  const resolveLiveAccess = vi.fn(async (input: { memberMode?: string }) => {
    if (input.memberMode !== 'external') throw new Error('authority_unavailable')
    return ceiling({ userId: GUEST, clearance: 'public', compartments: [], mutationCompartments: [], projectIds: [] })
  })
  const authorize = () => createDeliveryAudienceAuthorizer({
    findAssistant: vi.fn(async () => ({ id: ASSISTANT, workspaceId: WS })) as never,
    findSession: vi.fn(async () => guestSession),
    findChannelSession: vi.fn(async () => guestSession),
    getWorkspaceRole: vi.fn(async () => null),
    resolveLiveAccess: resolveLiveAccess as never,
  })
  const guestInput = {
    workspaceId: WS,
    assistantId: ASSISTANT,
    userId: GUEST,
    channelType: 'telegram',
    channelId: '5550100',
    recipientType: 'individual' as const,
    scopeEvidence: {
      sensitivity: 'public' as const,
      sources: [{ ...source('guest-message', null, GUEST), sensitivity: 'public' as const, resourceKind: 'session_message' }],
    },
  }

  // Source-backed positive moved to attended-native-threads.integration.test.ts.


  it('refuses when the guest is judged as a member, and never widens a guest past public', async () => {
    await expect(authorize()({ ...guestInput, sessionId: guestSession.id, channelType: 'api' }))
      .resolves.toMatchObject({ allowed: false, diagnostic: 'member_not_found' })
    await expect(authorize()({
      ...guestInput,
      recipientMode: 'external',
      scopeEvidence: { sensitivity: 'internal' as const, sources: guestInput.scopeEvidence.sources },
    })).resolves.toMatchObject({ allowed: false, diagnostic: 'clearance' })
  })
})

describe('[COMP:api/delivery-authority] thread-scoped channel DM', () => {
  // Feishu / Slack reply-in-thread key the session by `<chat>:thread:<root>`,
  // while delivery targets the bare chat. The member's personal session lives
  // under the thread key only.
  const threadKey = 'oc_chat:thread:om_root'
  const threadSession = session({ channelType: 'feishu', channelId: threadKey, visibility: 'owner', contextGroupId: 'saved-department' })
  const findChannelSession = vi.fn(async (query: { channelId: string }) =>
    query.channelId === threadKey ? threadSession : null)
  const dependencies = {
    findAssistant: vi.fn(async () => ({ id: ASSISTANT, workspaceId: WS })) as never,
    findSession: vi.fn(async () => null),
    findChannelSession: findChannelSession as never,
    getWorkspaceRole: vi.fn(async () => null),
    resolveLiveAccess: vi.fn(async () => ceiling()),
  }
  const authorize = createDeliveryAudienceAuthorizer(dependencies)
  const resolve = createDeliveryAudienceEnvelopeResolver(dependencies)
  const input = {
    workspaceId: WS,
    assistantId: ASSISTANT,
    userId: USER,
    channelType: 'feishu',
    channelId: 'oc_chat',
    recipientType: 'individual' as const,
    scopeEvidence: { sources: [source('own-memory', ASSISTANT)] },
  }

  it('resolves the member envelope under the personal thread key', async () => {
    await expect(resolve({ ...input, sessionChannelId: threadKey })).resolves.toMatchObject({ allowed: true })
    expect(findChannelSession).toHaveBeenLastCalledWith(expect.objectContaining({ channelId: threadKey }))
    expect(dependencies.resolveLiveAccess).toHaveBeenLastCalledWith(expect.objectContaining({
      session: expect.objectContaining({ contextGroupId: 'saved-department' }),
    }))
  })

  it('judges the member as anonymous when only the bare chat is looked up', async () => {
    await expect(authorize(input)).resolves.toMatchObject({ allowed: false })
  })
})

describe('[COMP:api/delivery-authority] company-wide group approval', () => {
  // 2026-10-01: an approved group's empty Team/Project lists mean General
  // only, so every company-wide connector (Google Calendar in the incident)
  // was withheld from the group with no way to approve it wider.
  const universe = ceiling({ compartments: null, mutationCompartments: null, projectIds: null })
  const groupBinding = {
    version: 1 as const, channelId: SPEAKER_GROUP, audienceType: 'group' as const, clearance: 'internal' as const,
    compartments: [], projectIds: [], recipientUserId: null, expiresAt: null,
    approvedByUserId: APPROVER, approvedAt: '2026-09-29T00:00:00.000Z',
  }

  it('maps a company-wide binding to universe Team and Project axes, clearance still capped', () => {
    expect(bindingCeiling(WS, { ...groupBinding, companyWide: true })).toMatchObject({
      clearance: 'internal', compartments: null, mutationCompartments: null, projectIds: null,
    })
    expect(bindingCeiling(WS, groupBinding)).toMatchObject({
      compartments: [], mutationCompartments: [], projectIds: [],
    })
  })

  it('fails narrow when a stored entry carries companyWide alongside lists or a recipient', () => {
    expect(bindingCeiling(WS, { ...groupBinding, companyWide: true, compartments: ['team:sales'] }))
      .toMatchObject({ compartments: ['team:sales'], projectIds: [] })
    expect(bindingCeiling(WS, { ...groupBinding, companyWide: true, recipientUserId: USER }))
      .toMatchObject({ compartments: [], projectIds: [] })
  })

  it('lets a company-wide group turn reach a department connector; a General-only group reaches only General ones', async () => {
    const turnOf = (c: AccessCeiling) => ({
      effectiveCompartments: c.compartments,
      effectiveProjectIds: c.projectIds,
      access: { mutationCompartments: c.mutationCompartments },
    })
    const unbounded = { compartments: [], projectIds: [] }

    const wide = await createDeliveryAudienceEnvelopeResolver(
      approvedGroupDeps({ speakerRole: 'owner', companyWide: true, live: universe }),
    )(speakerInput)
    expect(wide.allowed).toBe(true)
    if (!wide.allowed) return
    expect(wide.ceiling).toMatchObject({ compartments: null, projectIds: null })
    expect(connectorExposureAllowed(turnOf(wide.ceiling), unbounded)).toBe(true)

    // Same group, no speaker elevation: the shared ceiling is company-wide too.
    const { groupSpeaker: _omitted, ...onBehalf } = speakerInput
    const shared = await createDeliveryAudienceEnvelopeResolver(
      approvedGroupDeps({ speakerRole: 'owner', companyWide: true, live: universe }),
    )(onBehalf)
    expect(shared.allowed && connectorExposureAllowed(turnOf(shared.ceiling), unbounded)).toBe(true)

    const general = await createDeliveryAudienceEnvelopeResolver(
      approvedGroupDeps({ speakerRole: 'owner', live: universe }),
    )(speakerInput)
    expect(general.allowed).toBe(true)
    if (!general.allowed) return
    expect(connectorExposureAllowed(turnOf(general.ceiling), unbounded)).toBe(true)
    const sales = { compartments: ['team:sales'], projectIds: [] }
    expect(connectorExposureAllowed(turnOf(wide.ceiling), sales)).toBe(true)
    expect(connectorExposureAllowed(turnOf(general.ceiling), sales)).toBe(false)
  })
})

describe('[COMP:api/delivery-authority] WeChat recipient binding (staff identity)', () => {
  // A private owner session under the raw peer id is exactly what an old
  // owner-fallback turn left behind: it must not authorize anything.
  const oldSession = session({ channelType: 'wechat', channelId: 'peer@im.wechat', visibility: 'owner' })
  const deps = (current: boolean | Error) => ({
    findAssistant: vi.fn(async () => ({ id: ASSISTANT, workspaceId: WS })) as never,
    findSession: vi.fn(async () => null),
    findChannelSession: vi.fn(async () => oldSession) as never,
    getWorkspaceRole: vi.fn(async () => 'owner' as const),
    resolveLiveAccess: vi.fn(async () => ceiling()),
    isWechatRecipientCurrent: vi.fn(async () => {
      if (current instanceof Error) throw current
      return current
    }),
  })
  const input = {
    workspaceId: WS,
    assistantId: ASSISTANT,
    userId: USER,
    channelType: 'wechat',
    channelId: 'peer@im.wechat',
    channelIntegrationId: '99999999-9999-4999-8999-999999999999',
    sessionChannelId: 'wechat:chan:b:binding:v1:g1',
    recipientType: 'individual' as const,
  }

  it('checks the exact binding before the session shortcut, and refuses even empty evidence', async () => {
    const d = deps(false)
    await expect(createDeliveryAudienceAuthorizer(d)({ ...input, scopeEvidence: {} }))
      .resolves.toMatchObject({ allowed: false, diagnostic: 'wechat_recipient_unbound' })
    expect(d.findChannelSession).not.toHaveBeenCalled()
    expect(d.isWechatRecipientCurrent).toHaveBeenCalledWith({
      workspaceId: WS, accountId: USER, peerId: 'peer@im.wechat',
      sessionChannelId: 'wechat:chan:b:binding:v1:g1', channelIntegrationId: input.channelIntegrationId,
    })
  })

  it('a lookup failure is a refusal, never permission', async () => {
    await expect(createDeliveryAudienceAuthorizer(deps(new Error('db down')))({ ...input, scopeEvidence: {} }))
      .resolves.toMatchObject({ allowed: false, diagnostic: 'wechat_recipient_unbound' })
  })

  it('a current binding delivers the member\'s own rows as a member recipient', async () => {
    const d = deps(true)
    // Actual paired-recipient source admission is covered by the guarded SQL suite.
    await expect(createDeliveryAudienceEnvelopeResolver(d)(input))
      .resolves.toMatchObject({ allowed: true, source: 'member' })
  })
})


describe('[COMP:api/delivery-authority] one audience across group bots', () => {
  const parent = {
    version: 1 as const, channelId: '-100123', audienceType: 'group' as const,
    clearance: 'confidential' as const, compartments: ['finance'], projectIds: [PROJECT],
    recipientUserId: null, expiresAt: null, approvedByUserId: APPROVER, approvedAt: '2026-10-17T00:00:00Z',
  }
  const topic = { ...parent, channelId: '-100123:topic:7', clearance: 'internal' as const, compartments: [] }
  async function resolveGroup(bindings: DeliveryAudienceBinding[], role: 'admin' | 'member' = 'admin') {
    const resolve = createDeliveryAudienceEnvelopeResolver({
      integrationStore: {
        getCredentialsForAssistantIntegrationSystem: async () => ({ config: {} }),
        getGroupAudienceBindingsSystem: async () => bindings,
      } as unknown as ChannelIntegrationStore,
      getWorkspaceRole: async () => role,
    })
    return resolve({ workspaceId: WS, assistantId: ASSISTANT, userId: USER, channelType: 'telegram',
      channelId: topic.channelId, channelIntegrationId: 'installation', recipientType: 'group' })
  }

  it('classifies incoming text independently from the maximum permitted reply', async () => {
    const result = await resolveGroup([{ ...parent, inputClearance: 'internal' }])
    expect(result).toMatchObject({
      allowed: true, ceiling: { clearance: 'confidential' },
      inputCeiling: { clearance: 'internal', userId: '', compartments: ['finance'], projectIds: [PROJECT] },
      inputApprovedAt: Date.parse(parent.approvedAt),
    })
    expect(await resolveGroup([parent, topic])).not.toHaveProperty('inputCeiling')
    expect(await resolveGroup([])).toMatchObject({ allowed: true, source: 'public', ceiling: { clearance: 'public' } })
  })

  it('restores only the input of an attested legacy conversation and keeps its audience grants', async () => {
    const activated = Date.parse('2026-12-01T00:00:00Z')
    const restored = { ...parent, [recoveredTelegramInputAt]: activated }
    expect(await resolveGroup([restored])).toMatchObject({
      allowed: true, ceiling: { clearance: 'confidential' },
      inputCeiling: { clearance: 'internal', userId: '', compartments: ['finance'], projectIds: [PROJECT] },
      inputApprovedAt: activated,
    })
    expect(await resolveGroup([parent])).not.toHaveProperty('inputCeiling')
    expect(await resolveGroup([restored, { ...parent, channelId: topic.channelId }])).not.toHaveProperty('inputCeiling')
    expect(await resolveGroup([{ ...restored, inputClearance: 'confidential' }])).toMatchObject({
      inputCeiling: { clearance: 'confidential' }, inputApprovedAt: Date.parse(parent.approvedAt),
    })
  })

  it('requires every active approval to permit a lower classification, irrespective of order', async () => {
    const lowerTopic = { ...topic, inputClearance: 'public' as const, approvedAt: '2026-10-18T00:00:00Z' }
    for (const bindings of [[parent, lowerTopic], [lowerTopic, parent]]) {
      expect(await resolveGroup(bindings)).toMatchObject({
        allowed: true, ceiling: { clearance: 'internal', compartments: [] },
        inputCeiling: { clearance: 'confidential', compartments: [] },
        inputApprovedAt: Date.parse(lowerTopic.approvedAt),
      })
    }
  })

  it('refuses expired, demoted or invalid approval of lower-tier text', async () => {
    const approved = { ...parent, inputClearance: 'internal' as const }
    expect(await resolveGroup([{ ...approved, expiresAt: '2000-01-01T00:00:00Z' }]))
      .toMatchObject({ allowed: false, diagnostic: 'binding_expired' })
    expect(await resolveGroup([approved], 'member'))
      .toMatchObject({ allowed: false, diagnostic: 'binding_approver_not_admin' })
    expect(await resolveGroup([{ ...topic, inputClearance: 'confidential' }]))
      .toMatchObject({ allowed: false, diagnostic: 'binding_audience_mismatch' })
    expect(await resolveGroup([{ ...approved, approvedAt: 'invalid' }]))
      .toMatchObject({ allowed: false, diagnostic: 'binding_audience_mismatch' })
  })

  it('uses the same restrictive group approval whichever installed bot receives it', async () => {
    const binding = (clearance: 'internal' | 'confidential') => ({
      version: 1 as const, channelId: '-100123', audienceType: 'group' as const,
      clearance, compartments: [], projectIds: [], recipientUserId: null,
      expiresAt: null, approvedByUserId: APPROVER, approvedAt: '2026-10-17T00:00:00Z',
    })
    const resolve = createDeliveryAudienceEnvelopeResolver({
      integrationStore: {
        getCredentialsForAssistantIntegrationSystem: async () => ({ config: { deliveryAudienceBindings: [binding('confidential')] } }),
        getGroupAudienceBindingsSystem: async () => [binding('confidential'), binding('internal')],
      } as unknown as ChannelIntegrationStore,
      getWorkspaceRole: async () => 'admin',
    })
    for (const assistantId of [ASSISTANT, OTHER_ASSISTANT]) {
      await expect(resolve({ workspaceId: WS, assistantId, userId: USER, channelType: 'telegram',
        channelId: '-100123:topic:7', channelIntegrationId: 'installation', recipientType: 'group',
      })).resolves.toMatchObject({ allowed: true, source: 'binding', ceiling: { clearance: 'internal', userId: '' } })
    }
  })
})
