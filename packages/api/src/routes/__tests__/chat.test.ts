import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { chatRoutes, mayUsePersonalChatSession, createResearchWorkerDrainPrompt, appAssistantForbidsResearch, appAssistantForbidsCoordinator, isAdaptiveResearchEligible, isUserBlocked, sanitizeTitle, buildActivePageInstruction, buildActiveRecordingInstruction, recordingStartGuidance, recordingParticipantsUpdatedReceipt, buildViewingSkillBlock, resolveStickyChannelId, isAppSurface, attachUserVisibleContext, settleInlineToolApproval, buildAttachedRecordingContext, buildUnscopedFileAttachmentInstruction, mayOfferWorkspaceChatHandoff, turnInputAdmission, SSE_KEEPALIVE_INTERVAL_MS, filterBrainSurfaceTools } from '../chat.js'
import { createUpdateViewedSkillTool, workspaceSkillRevision } from '../../skills/update-viewed-skill-tool.js'
import { policyFor } from '../../session-kind.js'
import type { ConfirmationResolver } from '@use-brian/agent-runtime/mcp/types.js'
import type { Message } from '@use-brian/agent-runtime/providers/types.js'
import type { Tool, ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import type { PendingApproval, PendingApprovalsStore } from '../../db/pending-approvals-store.js'
import { createInProcessRequester, createTestApp } from './helpers.js'

describe('[COMP:api/brain-entry-edit] transient Brain tool policy', () => {
  const tool = (name: string, isReadOnly: boolean) => ({
    name,
    isReadOnly,
  }) as Tool
  const tools = new Map<string, Tool>([
    ['search', tool('search', true)],
    // Read-only search would reveal folded write schemas whose executor is
    // intentionally absent on these bounded Brain lanes.
    ['mcp_search', tool('mcp_search', true)],
    ['mcp_call', tool('mcp_call', false)],
    ['inspectRowProvenance', tool('inspectRowProvenance', true)],
    ['updateBrainEntry', tool('updateBrainEntry', false)],
    ['delegateDocEdit', tool('delegateDocEdit', false)],
    ['saveMemory', tool('saveMemory', false)],
  ])

  it('makes inspection sessions mechanically read-only', () => {
    expect([...filterBrainSurfaceTools(tools, {
      inspection: true,
      editSession: false,
      scopedOpenEntry: false,
      allowBrainUpdate: false,
    }).keys()]).toEqual(['search', 'inspectRowProvenance'])
  })

  it('keeps reads plus only the confirmed row update for edit/open-entry turns', () => {
    expect([...filterBrainSurfaceTools(tools, {
      inspection: false,
      editSession: true,
      scopedOpenEntry: false,
      allowBrainUpdate: true,
    }).keys()]).toEqual([
      'search',
      'inspectRowProvenance',
      'updateBrainEntry',
    ])
    expect([...filterBrainSurfaceTools(tools, {
      inspection: false,
      editSession: false,
      scopedOpenEntry: true,
      allowBrainUpdate: true,
    }).keys()]).not.toContain('delegateDocEdit')
  })

  it('does not fall back to an unscoped writer when the bound row vanished', () => {
    expect([...filterBrainSurfaceTools(tools, {
      inspection: false,
      editSession: true,
      scopedOpenEntry: false,
      allowBrainUpdate: false,
    }).keys()]).toEqual(['search', 'inspectRowProvenance'])
  })
})

describe('[COMP:api/chat-route] personal-only session admission', () => {
  const personal = { userId: 'user-1', visibility: 'personal', channelType: 'web', anchorKind: null, appOrigin: 'chat' }

  it("admits only the acting human's unanchored personal web conversation", () => {
    expect(mayUsePersonalChatSession(personal, 'user-1')).toBe(true)
    expect(mayUsePersonalChatSession({ ...personal, visibility: 'owner' }, 'user-1')).toBe(true)
    expect(mayUsePersonalChatSession(personal, 'user-2')).toBe(false)
    for (const row of [
      { visibility: 'workspace' },
      { anchorKind: 'doc_thread' },
      { anchorKind: 'office_file' },
      { mode: 'draft' },
      { channelType: 'telegram' },
      { channelType: 'workflow' },
      { appOrigin: 'doc' },
    ]) expect(mayUsePersonalChatSession({ ...personal, ...row }, 'user-1')).toBe(false)
  })

  it('rejects an unsupported audience or missing native authentication at the actual route boundary', async () => {
    const route = chatRoutes({} as never).stack.find(layer => layer.route?.path === '/')!.route!.stack[0].handle
    for (const [principal, audience, status, code] of [
      [{}, 'workspace', 400, 'invalid_session_audience'],
      [{}, 'personal', 401, 'personal_session_auth_required'],
      [{ userId: 'user-1' }, 'personal', 401, 'personal_session_auth_required'],
      [{ userId: 'user-1', authSessionId: 'auth-1' }, 'personal', 401, 'personal_session_auth_required'],
    ] as const) {
      const response = { status: vi.fn(), json: vi.fn() }
      response.status.mockReturnValue(response)
      await route({ body: { message: 'Use my browser', sessionAudience: audience }, ...principal } as never, response as never, vi.fn())
      expect(response.status).toHaveBeenCalledWith(status)
      expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ code }))
    }
  })

  it('enforces the narrowing constraint before turn execution for ID and sticky-channel resumes', () => {
    const source = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8')
    const gate = source.indexOf("requestedSessionAudience === 'personal' && !mayUsePersonalChatSession(session, user.id)")
    expect(gate).toBeGreaterThan(source.indexOf('session = await findSessionById(requestedSessionId)'))
    expect(gate).toBeGreaterThan(source.indexOf('session = await findSessionByChannel({'))
    expect(gate).toBeLessThan(source.indexOf('const resolvedExecution = await resolveExecutionContextSystem('))
    expect(source.slice(0, gate)).toContain("const appOrigin = requestedSessionAudience === 'personal' ? 'chat'")
    const validation = source.slice(source.indexOf("if (requestedSessionAudience !== undefined"), source.indexOf('let requestedRoomResponseGroup:'))
    expect(validation).toContain("requestedSessionAudience !== 'personal'")
    expect(validation).toContain('!req.userId || !req.authSessionId || req.authVersion === undefined')
  })
})

describe('[COMP:api/chat-route] input errors before the stream starts', () => {
  it('returns a coded JSON refusal when the chat body or message has the wrong shape', async () => {
    const request = createInProcessRequester(createTestApp('/api/chat', chatRoutes({} as never)))
    const body = { message: { trim: 'Fictional private request marker' } }
    for (const payload of [[], body]) {
      const response = await request('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      expect(response.status).toBe(400)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(await response.json()).toEqual({
        code: 'invalid_chat_input',
        error: payload === body ? 'Chat message must be text.' : 'Send chat input as a JSON object.',
      })
    }
  })
})

describe('[COMP:api/chat-route] staged recording context', () => {
  it('treats upload as storage only and asks for purpose before processing', () => {
    const context = buildAttachedRecordingContext([
      {
        id: 'rec-1',
        workspaceId: 'ws-1',
        title: 'customer-call.mp4',
        fileName: 'customer-call.mp4',
        status: 'awaiting_upload',
        durationMs: 20 * 60 * 1000,
      },
    ], () => 2)

    expect(context).toContain('uploaded and staged; processing has NOT started')
    expect(context).toContain('Uploading is NOT consent')
    expect(context).toContain('Ask what outcome the user wants')
    expect(context).toContain('authorizes first transcription immediately')
    expect(context).toContain('estimated processing cost 2 credits')
    expect(context).not.toContain('transcribing in the background')
  })

  it('describes an already queued recording without asking to stage it again', () => {
    const context = buildAttachedRecordingContext([
      {
        id: 'rec-2',
        workspaceId: 'ws-1',
        title: null,
        fileName: 'meeting.m4a',
        status: 'queued',
        durationMs: 60_000,
      },
    ])

    expect(context).toContain('transcription is in progress')
    expect(context).not.toContain('Uploading is NOT consent')
  })
})

describe('[COMP:api/chat-route] unscoped file attachment intent', () => {
  it('asks for the purpose of a file-only turn without treating upload as consent', () => {
    const instruction = buildUnscopedFileAttachmentInstruction(true, '')

    expect(instruction).toContain('context only, not as consent')
    expect(instruction).toContain('Ask what outcome the user wants')
    expect(instruction).toContain('create tasks')
  })

  it('does not override an instruction supplied with the file', () => {
    expect(buildUnscopedFileAttachmentInstruction(true, 'Summarize this contract')).toBe('')
    expect(buildUnscopedFileAttachmentInstruction(false, '')).toBe('')
  })

  it('treats a voice note transcript as the instruction (M5Q-15)', () => {
    expect(buildUnscopedFileAttachmentInstruction(true, '', ['Summarise the fictional plan'])).toBe('')
    expect(buildUnscopedFileAttachmentInstruction(true, '', ['  '])).toContain('without instructions')
  })
})

describe('[COMP:api/workspace-chat-handoff] per-turn admission', () => {
  it('admits owner-scoped web chats in the current workspace', () => {
    expect(
      mayOfferWorkspaceChatHandoff(
        { visibility: 'owner', channelType: 'web', anchorKind: null },
        'workspace-1',
      ),
    ).toBe(true)
  })

  it('rejects workspace rooms, non-web sessions, and workspace-less assistants', () => {
    expect(
      mayOfferWorkspaceChatHandoff(
        { visibility: 'workspace', channelType: 'web', anchorKind: null },
        'workspace-1',
      ),
    ).toBe(false)
    expect(
      mayOfferWorkspaceChatHandoff(
        { visibility: 'owner', channelType: 'telegram', anchorKind: null },
        'workspace-1',
      ),
    ).toBe(false)
    expect(
      mayOfferWorkspaceChatHandoff(
        { visibility: 'owner', channelType: 'web', anchorKind: null },
        null,
      ),
    ).toBe(false)
  })
})

describe('[COMP:api/chat-route] inline approval durability', () => {
  function resolver(resolve: ConfirmationResolver['resolve']): ConfirmationResolver {
    return { resolve, waitForDecision: vi.fn() }
  }

  it('settles a durable rejection before waking the live resolver', async () => {
    const order: string[] = []
    const respond = vi.fn(async () => {
      order.push('row')
      return { status: 'rejected' } as PendingApproval
    })
    const resolve = vi.fn(() => order.push('resolver'))

    await expect(
      settleInlineToolApproval({
        approvalId: 'approval-1',
        toolCallId: 'tool-1',
        decision: 'deny',
        comment: 'Use the draft account instead',
        responderUserId: 'user-1',
        resolver: resolver(resolve),
        pendingApprovalsStore: {
          respond,
          getByIdSystem: vi.fn(),
        } as Pick<PendingApprovalsStore, 'respond' | 'getByIdSystem'>,
      }),
    ).resolves.toBe('durable')

    expect(respond).toHaveBeenCalledWith(
      'approval-1',
      'rejected',
      'user-1',
      'Use the draft account instead',
      'deny',
    )
    expect(resolve).toHaveBeenCalledWith(
      'tool-1',
      'deny',
      'Use the draft account instead',
    )
    expect(order).toEqual(['row', 'resolver'])
  })

  it('does not wake the live resolver when the durable update fails', async () => {
    const resolve = vi.fn()
    const failure = new Error('database unavailable')

    await expect(
      settleInlineToolApproval({
        approvalId: 'approval-1',
        toolCallId: 'tool-1',
        decision: 'allow',
        responderUserId: 'user-1',
        resolver: resolver(resolve),
        pendingApprovalsStore: {
          respond: vi.fn().mockRejectedValue(failure),
          getByIdSystem: vi.fn(),
        } as Pick<PendingApprovalsStore, 'respond' | 'getByIdSystem'>,
      }),
    ).rejects.toThrow('database unavailable')

    expect(resolve).not.toHaveBeenCalled()
  })

  it('keeps legacy confirmations working when no durable row was created', async () => {
    const resolve = vi.fn()
    const respond = vi.fn()

    await expect(
      settleInlineToolApproval({
        toolCallId: 'tool-1',
        decision: 'allow',
        responderUserId: 'user-1',
        resolver: resolver(resolve),
        pendingApprovalsStore: {
          respond,
          getByIdSystem: vi.fn(),
        } as Pick<PendingApprovalsStore, 'respond' | 'getByIdSystem'>,
      }),
    ).resolves.toBe('legacy')

    expect(respond).not.toHaveBeenCalled()
    expect(resolve).toHaveBeenCalledWith('tool-1', 'allow', undefined)
  })
})

describe('[COMP:api/chat-route] sanitizeTitle', () => {
  it('strips bold markdown', () => {
    expect(sanitizeTitle('This Friday, **April 10, 2026**, events')).toBe(
      'This Friday, April 10, 2026, events',
    )
  })

  it('strips italic markdown (both star and underscore variants)', () => {
    expect(sanitizeTitle('*Weekend* plans with _friends_')).toBe('Weekend plans with friends')
  })

  it('strips inline code and leading heading', () => {
    expect(sanitizeTitle('## `build` pipeline notes')).toBe('build pipeline notes')
  })

  it('strips enclosing double and single quotes', () => {
    expect(sanitizeTitle('"Friday plans"')).toBe('Friday plans')
    expect(sanitizeTitle("'Friday plans'")).toBe('Friday plans')
  })

  it('strips trailing punctuation', () => {
    expect(sanitizeTitle('Friday plans!')).toBe('Friday plans')
    expect(sanitizeTitle('Friday plans?')).toBe('Friday plans')
    expect(sanitizeTitle('Friday plans.')).toBe('Friday plans')
  })

  it('takes only the first line when the model emits a title + explanation', () => {
    const raw = 'Friday dinner plans\n\nThis title summarises the user asking about...'
    expect(sanitizeTitle(raw)).toBe('Friday dinner plans')
  })

  it('trims to the last whole word within the max length', () => {
    const raw = 'This Friday there are several notable events and also happenings'
    const out = sanitizeTitle(raw, 40)
    expect(out.length).toBeLessThanOrEqual(40)
    // The output must be a prefix of the input, cut at a word boundary —
    // i.e. the character immediately after the output in the input (if any)
    // must be a space.
    expect(raw.startsWith(out)).toBe(true)
    const nextChar = raw.charAt(out.length)
    expect(nextChar === '' || nextChar === ' ').toBe(true)
  })

  it('regression: the exact broken title from the bug report is cleaned up', () => {
    // From the screenshot: "This Friday, **April 10, 2026**, there are several notable e"
    // The markdown must be stripped AND the output must end on a word boundary.
    const raw = 'This Friday, **April 10, 2026**, there are several notable events happening'
    const out = sanitizeTitle(raw)
    expect(out).not.toContain('**')
    expect(out).not.toMatch(/\se$/) // no truncated "e" at end
    expect(out.length).toBeLessThanOrEqual(48)
  })

  it('returns an empty string for pure whitespace', () => {
    expect(sanitizeTitle('   \n\n   ')).toBe('')
  })

  it('passes short clean titles through unchanged', () => {
    expect(sanitizeTitle('Friday dinner with Neal')).toBe('Friday dinner with Neal')
  })

  it('handles non-English content (Cantonese title)', () => {
    expect(sanitizeTitle('星期五同朋友食飯')).toBe('星期五同朋友食飯')
  })
})

describe('[COMP:brain/assistant-blocklist-evaluator] isUserBlocked', () => {
  const userA = '11111111-1111-1111-1111-111111111111'
  const userB = '22222222-2222-2222-2222-222222222222'
  const userC = '33333333-3333-3333-3333-333333333333'

  it('returns false for an empty blocklist', () => {
    expect(isUserBlocked([], userA)).toBe(false)
  })

  it('returns false when the blocklist is null (defensive — column is NOT NULL in DB)', () => {
    expect(isUserBlocked(null, userA)).toBe(false)
  })

  it('returns false when the blocklist is undefined (defensive — column is NOT NULL in DB)', () => {
    expect(isUserBlocked(undefined, userA)).toBe(false)
  })

  it('returns true when the user is the sole entry in the blocklist', () => {
    expect(isUserBlocked([userA], userA)).toBe(true)
  })

  it('returns false when the user is absent from a non-empty blocklist', () => {
    expect(isUserBlocked([userB, userC], userA)).toBe(false)
  })

  it('returns true when the user is one of several entries', () => {
    expect(isUserBlocked([userB, userA, userC], userA)).toBe(true)
  })
})

describe('[COMP:api/chat-route] isAdaptiveResearchEligible', () => {
  // Baseline: a paid, workspace-scoped, non-app assistant with an
  // unpinned mode — the case adaptive entry is for. (Message presence
  // is guarded at the call site, not in this policy predicate.)
  const base = {
    requestedMode: undefined as 'default' | 'research' | undefined,
    workspaceId: 'ws-1',
    userPlan: 'pro',
    assistantKind: 'standard' as string | null | undefined,
  }

  it('is eligible for a paid, workspace-scoped, non-app assistant with an unpinned mode', () => {
    expect(isAdaptiveResearchEligible(base)).toBe(true)
  })

  it('treats a primary assistant the same as standard (eligible)', () => {
    expect(isAdaptiveResearchEligible({ ...base, assistantKind: 'primary' })).toBe(true)
  })

  it("regression: kind='app' (doc/feed) is NEVER adaptively eligible", () => {
    // The bug: a doc assistant got auto-upgraded into research mode,
    // which strips renderPage/renderView and breaks page authoring.
    expect(isAdaptiveResearchEligible({ ...base, assistantKind: 'app' })).toBe(false)
  })

  it("does not run adaptively when the caller pinned mode: 'research' (manual entry)", () => {
    expect(isAdaptiveResearchEligible({ ...base, requestedMode: 'research' })).toBe(false)
  })

  it("does not run adaptively when the caller pinned mode: 'default' (explicit opt-out)", () => {
    expect(isAdaptiveResearchEligible({ ...base, requestedMode: 'default' })).toBe(false)
  })

  it('assesses free workspaces with research allowance', () => {
    expect(isAdaptiveResearchEligible({ ...base, userPlan: 'free' })).toBe(true)
  })

  it('is eligible when the deployment disables research plan policy', () => {
    expect(isAdaptiveResearchEligible({
      ...base,
      userPlan: 'free',
      researchPlanGate: false,
    })).toBe(true)
  })

  it('is not eligible without a workspace (research requires workspace billing)', () => {
    expect(isAdaptiveResearchEligible({ ...base, workspaceId: null })).toBe(false)
    expect(isAdaptiveResearchEligible({ ...base, workspaceId: undefined })).toBe(false)
  })
})

describe('[COMP:api/chat-route] appAssistantForbidsResearch', () => {
  // Governs the EXPLICIT mode:'research' toggle force-off. Only `kind='app'`
  // assistants remain (feed/distribution) and they forbid research. Doc is no
  // longer an app type — doc research runs on the host assistant (the primary
  // by default), which is not kind='app', so it is allowed.
  it('forbids research for ALL app assistants (only feed remains)', () => {
    expect(appAssistantForbidsResearch('app')).toBe(true)
  })

  it('allows research for standard and primary assistants', () => {
    expect(appAssistantForbidsResearch('standard')).toBe(false)
    expect(appAssistantForbidsResearch('primary')).toBe(false)
  })

  it('does not forbid on null/undefined kind (non-app default)', () => {
    expect(appAssistantForbidsResearch(null)).toBe(false)
    expect(appAssistantForbidsResearch(undefined)).toBe(false)
  })
})

describe('[COMP:api/chat-route] appAssistantForbidsCoordinator', () => {
  // Closes the coordinator triggers — the explicit mode:'research' toggle AND
  // the Pro/Max splitter — for ALL `kind='app'` assistants (only feed remains).
  // Coordinator mode strips authoring/execution tools. Doc-surface turns are
  // also kept out of coordinator mode (via the !onDocSurface guard in the
  // route), so a primary authoring on doc stays page-authoring.
  it("forbids coordinator for kind='app'", () => {
    expect(appAssistantForbidsCoordinator('app')).toBe(true)
  })

  it('allows coordinator for standard and primary assistants', () => {
    expect(appAssistantForbidsCoordinator('standard')).toBe(false)
    expect(appAssistantForbidsCoordinator('primary')).toBe(false)
  })

  it('does not forbid on null/undefined kind (non-app default)', () => {
    expect(appAssistantForbidsCoordinator(null)).toBe(false)
    expect(appAssistantForbidsCoordinator(undefined)).toBe(false)
  })
})

describe('[COMP:api/chat-route] doc surface policy', () => {
  // The surface signal that drives doc-skill injection independent of which
  // assistant is talking. True when the session originated in apps/app-web
  // (appOrigin='doc') or is a doc comment thread.
  it('is true for an appOrigin=doc session', () => {
    expect(policyFor({ appOrigin: 'doc', channelType: 'web', anchorKind: null }).docSurface).toBe(true)
  })
  it('is true for a doc_thread channel (comment reply)', () => {
    expect(policyFor({ appOrigin: null, channelType: 'doc_thread', anchorKind: null }).docSurface).toBe(true)
  })
  it('is false for ordinary web / telegram sessions', () => {
    expect(policyFor({ appOrigin: null, channelType: 'web', anchorKind: null }).docSurface).toBe(false)
    expect(policyFor({ appOrigin: 'web', channelType: 'telegram', anchorKind: null }).docSurface).toBe(false)
  })
})

describe('[COMP:api/chat-route] isAppSurface', () => {
  // The app-web workspace surfaces (SurfaceChatPanel origins, mig 255) get
  // the doc tools injected AMBIENTLY — weak on-request steering, not the
  // page-first protocol. Full Chat is included; Doc itself is not.
  it('is true for every SurfaceChatPanel origin', () => {
    for (const origin of ['brain', 'studio', 'workflow', 'approvals', 'knowledge-base', 'chat']) {
      expect(isAppSurface({ appOrigin: origin, channelType: 'web', anchorKind: null })).toBe(true)
    }
  })
  it('is false for doc and unscoped sessions', () => {
    expect(isAppSurface({ appOrigin: 'doc', channelType: 'web', anchorKind: null })).toBe(false)
    expect(isAppSurface({ appOrigin: null, channelType: 'web', anchorKind: null })).toBe(false)
  })
})


describe('[COMP:api/chat-route] buildActivePageInstruction', () => {
  // Regression guard for the 2026-06-02 orphan-page incident: a user wrote
  // their project bullets into "New draft", asked the doc assistant (from
  // that page's comment thread) to organize them, and the model authored a
  // SEPARATE "Project Portfolio" page via renderPage — leaving the open page
  // untouched and the new page invisible to the user. Root cause: the
  // non-empty branch advertised renderPage ("To author a brand-new page call
  // renderPage") as a co-equal option. The fix steers every active-page turn
  // to an in-place edit brief and keeps raw write verbs in the child context.
  it('empty page: builds in place through the delegation gateway', () => {
    const out = buildActivePageInstruction({ isEmptyPage: true, isCommentThread: false })
    expect(out).toContain('EMPTY')
    expect(out).toContain('`delegateDocEdit`')
    expect(out).not.toContain('`patchPage`')
    expect(out).not.toContain('`renderPage`')
  })

  it('non-empty page: delegates an in-place result and only permits a new page explicitly', () => {
    const out = buildActivePageInstruction({ isEmptyPage: false, isCommentThread: false })
    expect(out).toContain('`delegateDocEdit`')
    expect(out).toContain('looking at THIS')
    expect(out).toContain('open page id and that heading’s block id')
    expect(out).toMatch(/separate new page only when.*explicitly/i)
    expect(out).not.toContain('`patchPage`')
  })

  it('non-empty comment-thread reply: requires the brief to stay in place', () => {
    const out = buildActivePageInstruction({ isEmptyPage: false, isCommentThread: true })
    expect(out).toContain('comment-thread reply')
    expect(out).toMatch(/brief must require an in-place edit/i)
  })

  it('comment-thread flag is inert on an empty page (the empty guard already forbids renderPage)', () => {
    const thread = buildActivePageInstruction({ isEmptyPage: true, isCommentThread: true })
    const noThread = buildActivePageInstruction({ isEmptyPage: true, isCommentThread: false })
    expect(thread).toBe(noThread)
  })
})

describe('[COMP:api/chat-route] active recording speaker mutation', () => {
  it('steers speaker assertions to recording metadata rather than a doc edit', () => {
    const out = buildActiveRecordingInstruction('rec-1', true)
    expect(out).toContain('`assignRecordingSpeakers`')
    expect(out).toContain('`listContacts` / `saveContact`')
    expect(out).toContain('Do NOT add speaker assignments to the page prose')
  })

  it('refreshes a linked Page after a confirmed transcription start and ignores a quote or unrelated tool', () => {
    const out = buildActiveRecordingInstruction('rec-1', false)
    expect(out).toContain('id=rec-1')
    expect(out).not.toContain('assignRecordingSpeakers')
    expect(recordingStartGuidance([], true)).toContain('startTranscription: true')
    expect(recordingStartGuidance([], false)).toBeNull()
    expect(recordingStartGuidance([{ role: 'assistant', content: [
      { type: 'tool_use', name: 'reprocessRecording', id: 'quote', input: { recordingId: 'rec-1' } },
    ] }], false)).toContain('startTranscription: true')
    const receipt = { name: 'reprocessRecording', content: JSON.stringify({
      kind: 'recording_transcription_queued', recordingId: 'rec-1', status: 'queued',
    }) }
    expect(recordingParticipantsUpdatedReceipt(receipt)).toEqual({ recordingId: 'rec-1' })
    expect(recordingParticipantsUpdatedReceipt({ ...receipt, isError: true })).toBeNull()
    expect(recordingParticipantsUpdatedReceipt({ ...receipt, name: 'assignRecordingSpeakers' })).toBeNull()
    expect(recordingParticipantsUpdatedReceipt({ ...receipt, content: 'CONFIRMATION REQUIRED' })).toBeNull()
  })

  it('accepts only a successful typed assignment receipt for client invalidation', () => {
    const content = JSON.stringify({
      kind: 'recording_speakers_assigned',
      recordingId: 'rec-1',
      pageId: 'page-1',
    })
    expect(
      recordingParticipantsUpdatedReceipt({ name: 'assignRecordingSpeakers', content }),
    ).toEqual({ recordingId: 'rec-1', pageId: 'page-1' })
    expect(
      recordingParticipantsUpdatedReceipt({ name: 'assignRecordingSpeakers', content, isError: true }),
    ).toBeNull()
    expect(recordingParticipantsUpdatedReceipt({ name: 'delegateDocEdit', content })).toBeNull()
  })
})

describe('[COMP:api/chat-route] buildViewingSkillBlock', () => {
  const base = {
    rowId: 'row-1',
    name: 'Research HKTV Mall Shop Contacts',
    description: 'Finds decision-maker contacts for HKTV Mall shops',
    whenToUse: 'Use when researching a specific HKTV Mall shop',
    content: '1. Establish the anchor.\n2. Verify identity.',
    state: 'active' as const,
    activatedAt: new Date('2026-06-01T00:00:00Z'),
  }

  it('carries the identity, the saved body, and the "this skill" resolution line', () => {
    const out = buildViewingSkillBlock(base)
    expect(out).toContain('# Currently viewing — workspace skill')
    expect(out).toContain('"Research HKTV Mall Shop Contacts"')
    expect(out).toContain('row id: row-1')
    expect(out).toContain('status: active')
    expect(out).toContain('When to use: Use when researching a specific HKTV Mall shop')
    expect(out).toContain('1. Establish the anchor.')
    expect(out).toContain('this skill')
  })

  it('steers requested edits to the scoped update tool instead of manual copy/save', () => {
    const out = buildViewingSkillBlock(base)
    expect(out).toContain('last SAVED version')
    expect(out).toContain('`updateViewedSkill`')
    expect(out).toContain('user will approve')
    expect(out).not.toContain('apply and save it themselves')
  })

  it('derives status: stale wins, never-activated reads as suggested', () => {
    expect(
      buildViewingSkillBlock({ ...base, state: 'stale' }),
    ).toContain('status: stale (needs re-review)')
    expect(
      buildViewingSkillBlock({ ...base, activatedAt: undefined }),
    ).toContain('status: suggested')
  })

  it('omits the when-to-use line when absent and truncates an over-cap legacy body', () => {
    const noWhen = buildViewingSkillBlock({ ...base, whenToUse: undefined })
    expect(noWhen).not.toContain('When to use:')
    const long = buildViewingSkillBlock({ ...base, content: 'x'.repeat(7000) })
    expect(long).toContain('…(truncated)')
    expect(long.length).toBeLessThan(7000)
  })
})

describe('[COMP:api/chat-route] updateViewedSkill', () => {
  const original = {
    rowId: 'skill-1',
    workspaceId: 'workspace-1',
    state: 'active' as const,
    name: 'Original skill',
    description: 'Original description',
    content: 'Original instructions',
    sensitivity: 'internal' as const,
  }
  const revision = workspaceSkillRevision(original)
  const context = {
    userId: 'user-1',
    workspaceId: 'workspace-1',
    clearance: 'internal',
  } as ToolContext

  it('is confirmation-gated and updates only the closed-over skill row', async () => {
    const update = vi.fn(async () => ({ name: 'Updated skill', state: 'active' }))
    const getByIdForMember = vi.fn(async () => original)
    const tool = createUpdateViewedSkillTool({
      workspaceSkillStore: { getByIdForMember, update } as never,
      workspaceId: 'workspace-1',
      skillRowId: 'skill-1',
      skillName: 'Original skill',
      expectedRevision: revision,
    })

    expect(tool.requiresConfirmation).toBe(true)
    expect(tool.hiddenFromModel).toBe(false)
    await expect(
      tool.execute({ skillRowId: 'skill-1', expectedRevision: revision, content: 'Revised instructions' }, context),
    ).resolves.toEqual({
      data: 'Saved the approved changes to "Updated skill".',
    })
    expect(update).toHaveBeenCalledWith(
      'user-1',
      'workspace-1',
      'skill-1',
      { content: 'Revised instructions' },
      {
        name: 'Original skill',
        description: 'Original description',
        whenToUse: undefined,
        content: 'Original instructions',
      },
    )
  })

  it('rejects empty updates and fails closed on a workspace mismatch', async () => {
    const update = vi.fn()
    const tool = createUpdateViewedSkillTool({
      workspaceSkillStore: { getByIdForMember: vi.fn(), update } as never,
      workspaceId: 'workspace-1',
      skillRowId: 'skill-1',
      skillName: 'Original skill',
      expectedRevision: revision,
    })

    expect(tool.inputSchema.safeParse({ skillRowId: 'skill-1', expectedRevision: revision }).success).toBe(false)
    await expect(
      tool.execute(
        { skillRowId: 'skill-1', expectedRevision: revision, description: 'New description' },
        { ...context, workspaceId: 'workspace-2' },
      ),
    ).resolves.toMatchObject({ isError: true })
    await expect(
      tool.execute({ skillRowId: 'skill-2', expectedRevision: revision, description: 'New description' }, context),
    ).resolves.toMatchObject({ isError: true })
    expect(update).not.toHaveBeenCalled()
  })

  it('keeps a hidden boot-registry instance for durable approval replay', async () => {
    const update = vi.fn(async () => ({ name: 'Updated skill', state: 'active' }))
    const tool = createUpdateViewedSkillTool({
      workspaceSkillStore: { getByIdForMember: vi.fn(async () => original), update } as never,
    })

    expect(tool.hiddenFromModel).toBe(true)
    await tool.execute({ skillRowId: 'skill-1', expectedRevision: revision, description: 'Updated' }, context)
    expect(update).toHaveBeenCalledWith(
      'user-1',
      'workspace-1',
      'skill-1',
      { description: 'Updated' },
      {
        name: 'Original skill',
        description: 'Original description',
        whenToUse: undefined,
        content: 'Original instructions',
      },
    )
  })

  it('shows proposed values for review and rejects a stale approved update', async () => {
    const current = {
      rowId: 'skill-1',
      workspaceId: 'workspace-1',
      state: 'active',
      name: 'Original skill',
      description: 'Changed since approval',
      content: 'Original instructions',
      sensitivity: 'internal' as const,
    }
    const update = vi.fn()
    const tool = createUpdateViewedSkillTool({
      workspaceSkillStore: { getByIdForMember: vi.fn(async () => current), update } as never,
      workspaceId: 'workspace-1',
      skillRowId: 'skill-1',
      skillName: 'Original skill',
      expectedRevision: revision,
    })
    const input = {
      skillRowId: 'skill-1',
      expectedRevision: revision,
      description: 'Proposed description',
      content: 'Proposed\ninstructions',
    }

    await expect(tool.describeConfirmation!(input, context)).resolves.toEqual([
      'Skill: Original skill',
      'Description: Proposed description',
      'Instructions: Proposed\ninstructions',
      'Effect: Approving verifies and activates this skill at certified confidence.',
    ])
    await expect(tool.execute(input, context)).resolves.toMatchObject({
      isError: true,
      data: expect.stringContaining('while this change waited for the user\'s approval'),
    })
    expect(update).not.toHaveBeenCalled()
  })

  it('fails closed when the assistant clearance is below the skill sensitivity', async () => {
    const confidential = { ...original, sensitivity: 'confidential' as const }
    const update = vi.fn()
    const tool = createUpdateViewedSkillTool({
      workspaceSkillStore: { getByIdForMember: vi.fn(async () => confidential), update } as never,
      workspaceId: 'workspace-1',
      skillRowId: 'skill-1',
      skillName: 'Original skill',
      expectedRevision: revision,
      assistantClearance: 'public',
    })

    await expect(tool.execute({
      skillRowId: 'skill-1',
      expectedRevision: revision,
      description: 'Updated',
    }, context)).resolves.toMatchObject({
      isError: true,
      data: expect.stringContaining('this assistant\'s clearance is public'),
    })
    expect(update).not.toHaveBeenCalled()
  })

  /**
   * Failure copy (docs/architecture/engine/tool-executor.md → "Failure copy").
   * This tool is scoped to ONE open skill and there is no skill-listing tool on
   * the surface, so the only honest discovery pointer is the
   * "Currently viewing — workspace skill" prompt block. Every refusal must name
   * it (or say plainly that no retry can pass), say nothing was saved, and give
   * the retry verdict — the old copy was five bare statements of fact.
   */
  describe('failure copy', () => {
    function scopedTool(overrides: Record<string, unknown> = {}) {
      return createUpdateViewedSkillTool({
        workspaceSkillStore: {
          getByIdForMember: vi.fn(async () => original),
          update: vi.fn(),
        } as never,
        workspaceId: 'workspace-1',
        skillRowId: 'skill-1',
        skillName: 'Original skill',
        expectedRevision: revision,
        ...overrides,
      })
    }

    it('a workspace mismatch names the remedy and forbids the retry', async () => {
      const result = await scopedTool().execute(
        { skillRowId: 'skill-1', expectedRevision: revision, description: 'New' },
        { ...context, workspaceId: 'workspace-2' },
      )
      const data = String((result as { data: string }).data)
      expect(data).toContain('"Original skill"')
      expect(data).toMatch(/was NOT updated/i)
      expect(data).toMatch(/reopen the skill in the Brain skill editor/i)
      expect(data).toMatch(/refused the same way/i)
    })

    it('a wrong rowId names both ids and points at the viewing block', async () => {
      const result = await scopedTool().execute(
        { skillRowId: 'skill-2', expectedRevision: revision, description: 'New' },
        context,
      )
      const data = String((result as { data: string }).data)
      expect(data).toContain('skill-2')
      expect(data).toContain('skill-1')
      expect(data).toMatch(/Nothing was saved/i)
      expect(data).toMatch(/no tool here that lists skills/i)
      expect(data).toContain('Currently viewing — workspace skill')
      expect(data).toMatch(/Do NOT retry this row id/i)
    })

    it('a wrong revision explains the guard and where the right one is', async () => {
      const result = await scopedTool().execute(
        { skillRowId: 'skill-1', expectedRevision: 'f'.repeat(64), description: 'New' },
        context,
      )
      const data = String((result as { data: string }).data)
      expect(data).toContain('ffffffffffff')
      expect(data).toMatch(/stops an approved edit from overwriting a newer version/i)
      expect(data).toContain('Currently viewing — workspace skill')
      expect(data).toMatch(/Do NOT retry this revision/i)
    })

    it('an archived or deleted skill says so and forbids the retry', async () => {
      const result = await scopedTool({
        workspaceSkillStore: {
          getByIdForMember: vi.fn(async () => ({ ...original, state: 'archived' })),
          update: vi.fn(),
        } as never,
      }).execute({ skillRowId: 'skill-1', expectedRevision: revision, description: 'New' }, context)
      const data = String((result as { data: string }).data)
      expect(data).toContain('skill-1')
      expect(data).toMatch(/deleted, archived, or moved to another workspace/i)
      expect(data).toMatch(/Nothing was saved/i)
      expect(data).toMatch(/Do NOT retry this row id/i)
    })

    it('a clearance refusal names both levels and says no retry can pass', async () => {
      const result = await scopedTool({
        workspaceSkillStore: {
          getByIdForMember: vi.fn(async () => ({ ...original, sensitivity: 'confidential' })),
          update: vi.fn(),
        } as never,
        assistantClearance: 'public',
      }).execute({ skillRowId: 'skill-1', expectedRevision: revision, description: 'New' }, context)
      const data = String((result as { data: string }).data)
      expect(data).toMatch(/classified confidential/i)
      expect(data).toMatch(/clearance is public/i)
      expect(data).toMatch(/No wording of this call gets past a clearance gate/i)
      expect(data).toMatch(/Studio/)
    })

    it('a lost write race is reported as unsaved, not as saved', async () => {
      const result = await scopedTool({
        workspaceSkillStore: {
          getByIdForMember: vi.fn(async () => original),
          update: vi.fn(async () => null),
        } as never,
      }).execute({ skillRowId: 'skill-1', expectedRevision: revision, description: 'New' }, context)
      const data = String((result as { data: string }).data)
      expect(data).toContain('"Original skill"')
      expect(data).toMatch(/another editor saved the skill/i)
      expect(data).toMatch(/Nothing was saved/i)
      expect(data).toMatch(/will fail the same way/i)
    })
  })
})

describe('[COMP:api/chat-route] resolveStickyChannelId', () => {
  it('uses an explicit channelId when provided (feed-web sticky tuning chat)', () => {
    expect(resolveStickyChannelId('tuning', 'some-session-id')).toBe('tuning')
  })

  it('regression: falls back to the requested sessionId so a new chat reunites on one session', () => {
    // A brand-new chat mints a temp UUID, sends it as sessionId, and it misses
    // findSessionById. Reusing it as the sticky channel id is what keeps every
    // turn (and the concurrent double-send) on ONE session row instead of
    // minting a fresh random-channel session per turn (duplicate Recents bug).
    expect(resolveStickyChannelId(undefined, 'temp-uuid-123')).toBe('temp-uuid-123')
    expect(resolveStickyChannelId(null, 'temp-uuid-123')).toBe('temp-uuid-123')
  })

  it('returns undefined when neither is present (caller mints a random channel)', () => {
    expect(resolveStickyChannelId(undefined, undefined)).toBeUndefined()
    expect(resolveStickyChannelId(null, null)).toBeUndefined()
  })

  it('treats whitespace-only values as absent', () => {
    expect(resolveStickyChannelId('   ', '  ')).toBeUndefined()
    expect(resolveStickyChannelId('   ', 'temp-uuid-123')).toBe('temp-uuid-123')
  })
})

describe('[COMP:api/chat-route] attachUserVisibleContext — provenance boundary', () => {
  const ctx = '# Reply context\nありがとう！明日からいろいろ試してみるよ。'

  it('prefixes visible context while keeping the actual user message last', () => {
    const messages: Message[] = [
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'format this page' },
    ]
    const out = attachUserVisibleContext(messages, ctx)
    expect(out).not.toBeNull()
    expect(out).not.toBe(messages)
    const last = out![out!.length - 1]
    expect(Array.isArray(last.content)).toBe(true)
    const blocks = last.content as Array<{ type: string; text?: string }>
    expect(blocks[0].type).toBe('text')
    expect(blocks[0].text).toContain('<user_visible_context>')
    expect(blocks[0].text).toContain(ctx)
    expect(blocks[0].text!.trimEnd().endsWith('</user_visible_context>')).toBe(true)
    expect(blocks[1]).toEqual({ type: 'text', text: 'format this page' })
    // The input array is untouched — the envelope must never reach the
    // persisted history (cache-prefix invariant).
    expect(typeof messages[1].content).toBe('string')
  })

  it('prefixes the envelope to an existing content-block array', () => {
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] as Message['content'] },
    ]
    const out = attachUserVisibleContext(messages, ctx)
    const blocks = out![0].content as Array<{ type: string; text?: string }>
    expect(blocks).toHaveLength(2)
    expect(blocks[0].text).toContain('<user_visible_context>')
    expect(blocks[1].text).toBe('hello')
  })

  it('returns null when no plain trailing user message can carry the envelope', () => {
    expect(attachUserVisibleContext([{ role: 'assistant', content: 'x' }], ctx)).toBeNull()
    expect(attachUserVisibleContext([], ctx)).toBeNull()
    const toolCarrier: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'tool_result', toolUseId: 't1', name: 'patchPage', content: 'ok' },
        ] as Message['content'],
      },
    ]
    expect(attachUserVisibleContext(toolCarrier, ctx)).toBeNull()
  })

  it('returns the input unchanged for empty visible context', () => {
    const messages: Message[] = [{ role: 'user', content: 'hi' }]
    expect(attachUserVisibleContext(messages, '')).toBe(messages)
    expect(attachUserVisibleContext(messages, '   ')).toBe(messages)
  })

  it('regression: "呢句" can target the visible Japanese quote, never hidden runtime notes', () => {
    const actualQuestion = '呢句咩意思'
    const messages: Message[] = [{ role: 'user', content: actualQuestion }]
    const out = attachUserVisibleContext(messages, ctx)
    const blocks = out![0].content as Array<{ type: string; text?: string }>
    const userRolePayload = blocks.map((block) => block.text ?? '').join('\n')

    expect(userRolePayload).toContain('ありがとう！')
    expect(userRolePayload).not.toContain('# Open commitments')
    expect(userRolePayload).not.toContain('# User Context')
    expect(blocks.at(-1)?.text).toBe(actualQuestion)
  })
})

describe('[COMP:api/chat-route] stream liveness', () => {
  it('keeps the SSE keepalive well inside a 100s proxy idle cut', () => {
    // Cloudflare drops an idle response after 100s; a delegated page build on
    // a slow provider was silent for 145s (2026-08-18) and the client lost
    // its stream while the turn was alive.
    expect(SSE_KEEPALIVE_INTERVAL_MS).toBeLessThanOrEqual(30_000)
  })
})

describe('[COMP:api/chat-route] mid-turn input admission', () => {
  const ordinary = { clientMidTurn: false, isRoom: false }
  const midTurn = { clientMidTurn: true, isRoom: false }

  it('runs an ordinary send', () => {
    expect(turnInputAdmission(ordinary)).toBe('run')
  })

  it('queues a send the client marked mid-turn, instead of starting a second turn', () => {
    // Two loops over one history interleave, and the second reads the first
    // one's half-written state.
    expect(turnInputAdmission(midTurn)).toBe('queue')
  })

  it('never queues a send the client did not mark', () => {
    // The client is the only party that knows whether ITS stream is live, and
    // that is deliberately the whole condition: keying off `sessions.status`
    // instead would make a session left `running` by a crashed turn swallow
    // every later send into an inbox nothing will ever drain.
    expect(turnInputAdmission(ordinary)).toBe('run')
  })

  it('leaves rooms on their own follow-up-turn path', () => {
    // A room message is a durable post every member must see immediately,
    // whether or not the assistant takes it — the opposite of the
    // persist-on-drain contract the inbox is built on.
    expect(turnInputAdmission({ ...midTurn, isRoom: true })).toBe('run')
  })

  it('has no draft rejection: a draft takes room admission like every workspace session (D11)', () => {
    expect(turnInputAdmission({ ...midTurn, isRoom: true })).toBe('run')
    expect(turnInputAdmission({ ...ordinary, isRoom: true })).toBe('run')
  })

  it('mirrors rare control events so Live can intervene beside an open chat stream', () => {
    const source = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8')
    const inputBranch = source.slice(
      source.indexOf("if (event.type === 'turn_input')"),
      source.indexOf("if (event.type === 'assistant_turn')"),
    )
    const confirmationBranch = source.slice(
      source.indexOf("if (event.type === 'tool_confirmation_required')"),
      source.indexOf("if (event.type === 'awaiting_approval')"),
    )
    expect(inputBranch).toContain("sendControlActivityEvent('input_applied'")
    expect(confirmationBranch).toContain("sendControlActivityEvent('tool_confirmation_required'")
  })
})


describe('[COMP:api/chat-route] automatic research allowance', () => {
  it('keeps exhausted free workspaces in ordinary chat', () => {
    expect(isAdaptiveResearchEligible({ requestedMode: undefined, workspaceId: 'workspace-fictional', userPlan: 'free', assistantKind: 'primary', researchQuotaAvailable: false })).toBe(false)
  })
})


describe('[COMP:api/chat-route] automatic research wave limits', () => {
  const failed = [{ workerId: 'worker-fictional', description: 'Evidence gap', status: 'failed' as const, result: 'Unavailable source' }]

  it('synthesizes focused results at the first wave even when a source failed', () => {
    expect(createResearchWorkerDrainPrompt(1)('Findings', failed)).toContain('Synthesize and reply per Phase 4')
  })

  it('permits a targeted retry within the standard budget and synthesizes at its cap', () => {
    const prompt = createResearchWorkerDrainPrompt(2)
    expect(prompt('Findings', failed)).toContain('respawn')
    expect(prompt('Findings', failed)).toContain('retry cap reached')
  })
})
