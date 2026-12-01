/**
 * [COMP:doc/sub-page-tool] createSubPage — Notion sub-page primitive.
 *
 * Verifies the tool persists a draft nested under its parent
 * (`nestParentId = parentPageId`) and returns the pinned
 * `{ pageId, version, outline }` shape. Mock stores mirror the
 * `views/__tests__/tools.test.ts` setup.
 */

import { describe, expect, it, vi } from 'vitest'
import type { CrmStore } from '../../crm/types.js'
import type { TaskStore } from '../../tasks/types.js'
import type { WorkflowRunStore } from '../../workflow/types.js'
import type { SavedView, SavedViewStore } from '../../views/types.js'
import { createDocTools, createCreateSubPageTool } from '../tools.js'
import type { DocPageStore, DocToolDeps } from '../tools.js'
import { outlineSchema } from '../page-schemas.js'
import { blocksToMarkdown } from '../to-markdown.js'
import type { Page } from '../page-types.js'

const WORKSPACE_ID = '00000000-0000-0000-0000-000000000010'
const USER_ID = '00000000-0000-0000-0000-000000000020'
const PARENT_ID = '00000000-0000-0000-0000-0000000000a1'
const STALE_PARENT_ID = '00000000-0000-0000-0000-0000000000b2'
const CREATED_PARENT_ID = '00000000-0000-0000-0000-0000000000c3'

function ctx(overrides: { workspaceId?: string | null } = {}) {
  return {
    userId: USER_ID,
    assistantId: 'asst-1',
    sessionId: 'sess-1',
    appId: 'Use Brian',
    channelType: 'web',
    channelId: 'web-1',
    workspaceId: overrides.workspaceId === undefined ? WORKSPACE_ID : overrides.workspaceId,
    abortSignal: new AbortController().signal,
  }
}

function fakeTaskStore(): TaskStore {
  return { create: vi.fn(), getById: vi.fn(), list: vi.fn().mockResolvedValue([]), update: vi.fn() }
}

function fakeCrmStore(): CrmStore {
  const empty = vi.fn().mockResolvedValue([])
  return {
    createCompany: vi.fn(),
    getCompanyById: vi.fn(),
    listCompanies: empty,
    updateCompany: vi.fn(),
    createContact: vi.fn(),
    getContactById: vi.fn(),
    listContacts: empty,
    updateContact: vi.fn(),
    createDeal: vi.fn(),
    getDealById: vi.fn(),
    listDeals: empty,
    updateDeal: vi.fn(),
    setDealStage: vi.fn(),
    batchLabels: vi.fn().mockResolvedValue(new Map()),
  }
}

function fakeWorkflowRunStore(): WorkflowRunStore {
  return {
    createRun: vi.fn(),
    getRunById: vi.fn(),
    getRunSystem: vi.fn(),
    updateRun: vi.fn(),
    createStepRun: vi.fn(),
    updateStepRun: vi.fn(),
    listStepRuns: vi.fn(),
    listRunsForWorkflow: vi.fn().mockResolvedValue([]),
    resolveRunsByIdPrefix: vi.fn().mockResolvedValue([]),
    listRunsForPage: vi.fn().mockResolvedValue([]),
    getLatestOutcomeForWorkflowSystem: vi.fn().mockResolvedValue(null),
  }
}

function fakeDocPageStore(): DocPageStore {
  return { getVersionedPage: vi.fn(), applyPatch: vi.fn() }
}

function makeSavedView(over: Partial<SavedView>): SavedView {
  return {
    id: 'sv-child',
    workspaceId: WORKSPACE_ID,
    createdBy: USER_ID,
    name: 'Untitled',
    nameOrigin: 'placeholder',
    anchorKey: null,
    linkedRecordingId: null,
    fullWidth: false,
    clearance: 'internal',
    description: null,
    icon: null,
    entity: 'tasks',
    viewType: 'table',
    binding: { entity: 'tasks', viewType: 'table' },
    page: { blocks: [] },
    state: 'draft',
    nestParentId: null,
    position: 0,
    originPrompt: null,
    autoPruneAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    brainSyncEnabled: false,
    brainLastIngestHash: null,
    brainLastIngestAt: null,
    createdEventPending: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  }
}

function fakeSavedViewStore(opts: { parentExists?: boolean } = {}): SavedViewStore {
  const parentExists = opts.parentExists ?? true
  return {
    create: vi.fn(),
    getById: vi.fn().mockImplementation(async (_userId: string, id: string) =>
      parentExists && id === PARENT_ID ? makeSavedView({ id: PARENT_ID, name: 'Parent' }) : null,
    ),
    list: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    getPage: vi.fn(),
    updatePage: vi.fn(),
    setState: vi.fn(),
    setAutoPruneAt: vi.fn(),
    setAutoTitle: vi.fn(),
    createDraft: vi.fn().mockImplementation(async ({ id, name, entity, viewType, binding, page, nestParentId }) =>
      makeSavedView({ id: id ?? 'sv-child', name, entity, viewType, binding, page, nestParentId: nestParentId ?? null }),
    ),
    findIdByAnchorKey: vi.fn().mockResolvedValue(null),
    commitCreatedEvent: vi.fn().mockResolvedValue(true),
    reparent: vi.fn().mockResolvedValue(true),
    reorderSiblings: vi.fn().mockResolvedValue(undefined),
    pruneExpiredDraftsSystem: vi.fn().mockResolvedValue([]),
    getBrainSyncStateSystem: vi.fn().mockResolvedValue(null),
    getPageEventContextSystem: vi.fn().mockResolvedValue(null),
  }
}

function deps(over: Partial<DocToolDeps> = {}): DocToolDeps {
  return {
    savedViewStore: fakeSavedViewStore(),
    docPageStore: fakeDocPageStore(),
    taskStore: fakeTaskStore(),
    crmStore: fakeCrmStore(),
    workflowRunStore: fakeWorkflowRunStore(),
    workspaceDirectory: {
      listMembers: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue(null),
      batchGet: vi.fn().mockResolvedValue(new Map()),
    },
    ...over,
  }
}

describe('[COMP:doc/sub-page-tool] createSubPage happy path', () => {
  it('persists a draft nested under the parent and returns pageId/version/outline', async () => {
    const d = deps({ anchorPageId: PARENT_ID })
    const tool = createCreateSubPageTool(d)
    const res = await tool.execute(
      { parentPageId: PARENT_ID, title: 'Q3 Planning' },
      ctx(),
    )

    expect(res.isError).toBeUndefined()
    const data = res.data as { kind: string; pageId: string; version: number; outline: unknown }
    expect(data.kind).toBe('doc_sub_page')
    expect(data.pageId).toBe('sv-child')
    expect(data.version).toBe(1)
    expect(() => outlineSchema.parse(data.outline)).not.toThrow()

    expect(d.savedViewStore.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        workspaceId: WORKSPACE_ID,
        name: 'Q3 Planning',
        nestParentId: PARENT_ID,
      }),
    )
  })

  it('seeds the draft with the supplied page when provided', async () => {
    const d = deps()
    const tool = createCreateSubPageTool(d)
    const res = await tool.execute(
      {
        parentPageId: PARENT_ID,
        title: 'Seeded',
        page: { blocks: [{ kind: 'heading', id: 'h1', level: 1, text: 'Hi' }] },
      },
      ctx(),
    )
    expect(res.isError).toBeUndefined()
    expect(d.savedViewStore.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        page: { blocks: [{ kind: 'heading', id: 'h1', level: 1, text: 'Hi' }] },
        nestParentId: PARENT_ID,
      }),
    )
  })

  it('preserves authored text through model input validation, child persistence and export', async () => {
    const d = deps()
    const tool = createCreateSubPageTool(d)
    const input = tool.inputSchema.parse({
      parentPageId: PARENT_ID,
      title: 'Decisions',
      page: { blocks: [
        { kind: 'bulleted_list_item', id: 'one', text: 'Ship **Monday**', richText: {} },
        { kind: 'bulleted_list_item', id: 'two', text: 'Review the [scope](https://example.org/scope)',
          richText: { type: 'doc', content: [{ type: 'paragraph' }] } },
        { kind: 'bulleted_list_item', id: 'three', text: 'Fallback',
          richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'pageMention', attrs: { title: 'Notes' } }] }] } },
      ] },
    })
    const result = await tool.execute(input, ctx())
    expect(result.isError).toBeUndefined()
    const [{ page }] = vi.mocked(d.savedViewStore.createDraft).mock.calls[0]
    expect(blocksToMarkdown(page!)).toContain('Ship **Monday**')
    expect(blocksToMarkdown(page!)).toContain('[scope](https://example.org/scope)')
    expect(blocksToMarkdown(page!)).toContain('Notes')
  })

  it('emits a sub_page_created event on success', async () => {
    const onEvent = vi.fn()
    const tool = createCreateSubPageTool(deps({ onEvent }))
    await tool.execute({ parentPageId: PARENT_ID, title: 'X' }, ctx())
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sub_page_created', parentPageId: PARENT_ID, pageId: 'sv-child' }),
      expect.objectContaining({ userId: USER_ID }),
    )
  })
})

describe('[COMP:doc/sub-page-tool] move existing blocks', () => {
  const page: Page = { blocks: [
    { kind: 'heading', id: 'section', level: 2, text: 'Planning' },
    { kind: 'text', id: 'decision', text: 'Retain every qualifier.' },
  ] }
  const selection = { parentPageId: PARENT_ID, title: 'Decision', move: { expectedVersion: 4, blockIds: ['decision'], after: 'section' } }
  const read = { page, title: 'Parent', version: 4, icon: null, nameOrigin: 'user' as const }

  it('copies before removing, checks the current source and destination, and replays the original result', async () => {
    const d = deps()
    const tool = createCreateSubPageTool(d)
    vi.mocked(d.docPageStore.getVersionedPage).mockResolvedValue(read)
    vi.mocked(d.docPageStore.applyPatch).mockResolvedValue({ newVersion: 5 })
    expect((await tool.execute(tool.inputSchema.parse(selection), ctx())).isError).toBeUndefined()
    const [{ id: childId, page: child, state }] = vi.mocked(d.savedViewStore.createDraft).mock.calls[0]
    const [patch] = vi.mocked(d.docPageStore.applyPatch).mock.calls[0]
    expect(state).toBe('saved')
    expect(child?.blocks).toEqual([page.blocks[1]])
    expect(patch.moveGuard).toEqual({ expectedVersion: 4, parent: page, child, childId })
    expect(patch.nextPage.blocks).toEqual([page.blocks[0], { id: childId, kind: 'child_page', childPageId: childId }])
    vi.mocked(d.docPageStore.getVersionedPage).mockImplementation(async (_user, id) =>
      id === PARENT_ID ? { ...read, version: 5, page: patch.nextPage }
        : { ...read, title: 'Edited child', version: 7, page: child! })
    vi.mocked(d.savedViewStore.getById).mockImplementation(async (_userId, id) =>
      makeSavedView(id === PARENT_ID ? { id } : { id, nestParentId: PARENT_ID, page: child }))
    expect((await tool.execute(tool.inputSchema.parse(selection), ctx())).data).toMatchObject({
      version: 7, outline: { title: 'Edited child', pageVersion: 7 },
    })
    expect(d.savedViewStore.createDraft).toHaveBeenCalledTimes(1)
    expect(d.docPageStore.applyPatch).toHaveBeenCalledTimes(1)
  })

  it('retains the source when the destination does not contain the selected content', async () => {
    const d = deps()
    const tool = createCreateSubPageTool(d)
    vi.mocked(d.docPageStore.getVersionedPage).mockResolvedValue(read)
    vi.mocked(d.savedViewStore.createDraft).mockResolvedValue(makeSavedView({ nestParentId: PARENT_ID }))
    const result = await tool.execute(tool.inputSchema.parse(selection), ctx())
    expect(result.isError).toBe(true)
    expect(d.docPageStore.applyPatch).not.toHaveBeenCalled()
  })

  it('keeps a generic link-and-delete patch from partially applying a transfer', async () => {
    const d = deps({ turnCreatedPageIds: new Set(['child']) })
    const { patchPage } = createDocTools(d)
    const result = await patchPage.execute(patchPage.inputSchema.parse({
      pageId: PARENT_ID, expectedVersion: 4, ops: [
        { op: 'add', after: 'section', block: { id: 'link', kind: 'child_page', childPageId: 'child' } },
        { op: 'delete', blockId: 'decision' },
      ],
    }), ctx())
    expect(result.isError).toBe(true)
    expect(result.data).toContain('createSubPage with move')
    expect(d.docPageStore.applyPatch).not.toHaveBeenCalled()
  })
})

describe('[COMP:doc/sub-page-tool] createSubPage guards', () => {
  it('errors when no workspace context', async () => {
    const tool = createCreateSubPageTool(deps())
    const res = await tool.execute(
      { parentPageId: PARENT_ID, title: 'X' },
      ctx({ workspaceId: null }),
    )
    expect(res.isError).toBe(true)
  })

  it('errors when the parent page is not visible / missing', async () => {
    const d = deps({ savedViewStore: fakeSavedViewStore({ parentExists: false }) })
    const tool = createCreateSubPageTool(d)
    const res = await tool.execute({ parentPageId: PARENT_ID, title: 'X' }, ctx())
    expect(res.isError).toBe(true)
    expect(d.savedViewStore.createDraft).not.toHaveBeenCalled()
  })

  it('redirects a stale parent id to the validated Page anchor', async () => {
    const onEvent = vi.fn()
    const d = deps({ anchorPageId: PARENT_ID, onEvent })
    const tool = createCreateSubPageTool(d)

    const res = await tool.execute(
      { parentPageId: STALE_PARENT_ID, title: 'Anchored child' },
      ctx(),
    )

    expect(res.isError).toBeUndefined()
    expect(d.savedViewStore.getById).toHaveBeenCalledWith(USER_ID, PARENT_ID)
    expect(d.savedViewStore.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({ nestParentId: PARENT_ID }),
    )
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'sub_page_created', parentPageId: PARENT_ID }),
      expect.anything(),
    )
  })

  it('allows a Page created in the same turn to parent a deeper descendant', async () => {
    const turnCreatedPageIds = new Set([CREATED_PARENT_ID])
    const d = deps({ anchorPageId: PARENT_ID, turnCreatedPageIds })
    vi.mocked(d.savedViewStore.getById).mockResolvedValue(
      makeSavedView({ id: CREATED_PARENT_ID, name: 'Created parent' }),
    )
    const tool = createCreateSubPageTool(d)

    const res = await tool.execute(
      { parentPageId: CREATED_PARENT_ID, title: 'Grandchild' },
      ctx(),
    )

    expect(res.isError).toBeUndefined()
    expect(d.savedViewStore.getById).toHaveBeenCalledWith(USER_ID, CREATED_PARENT_ID)
    expect(d.savedViewStore.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({ nestParentId: CREATED_PARENT_ID }),
    )
    expect(turnCreatedPageIds.has('sv-child')).toBe(true)
  })
})

describe('[COMP:doc/sub-page-tool] createDocTools includes createSubPage', () => {
  it('exposes the sixth tool', () => {
    const tools = createDocTools(deps())
    expect(tools.createSubPage.name).toBe('createSubPage')
  })
})
