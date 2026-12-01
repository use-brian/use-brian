import { describe, expect, it, vi } from 'vitest'
import type { AccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import type { ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { createAuthorityLease } from '../../context-scope/authority-lease.js'
import { applyDocReplyFallback } from '../chat.js'

const context: ToolContext = {
  userId: 'fictional-user',
  assistantId: 'fictional-assistant',
  sessionId: 'fictional-session',
  workspaceId: 'fictional-workspace',
  appId: 'Use Brian',
  channelType: 'web',
  channelId: 'fictional-channel',
  abortSignal: new AbortController().signal,
}
const ceiling: AccessCeiling = {
  workspaceId: context.workspaceId!,
  userId: context.userId,
  clearance: 'internal',
  compartments: [],
  mutationCompartments: [],
  projectIds: [],
  visibilityAssistantIds: [context.assistantId],
}
const pageId = 'fictional-page'
const draft = 'The next fictional milestone is ready for review.'

function setup() {
  const execute = vi.fn(async () => ({ data: 'Page edited', isError: false }))
  const readPage = vi.fn(async (): Promise<{ page: { blocks: Array<{ id: string }> } } | null> => ({ page: { blocks: [] } }))
  const resolveCeiling = vi.fn(async (): Promise<AccessCeiling | null> => ceiling)
  const input: Parameters<typeof applyDocReplyFallback>[0] = {
    pageId,
    turns: [{ content: [{ type: 'text', text: draft }] }],
    writtenPageIds: new Set(),
    delegateDocEdit: { execute },
    authority: createAuthorityLease(ceiling, resolveCeiling),
    readPage,
    context,
  }
  return { input, readPage, execute, resolveCeiling }
}

describe('[COMP:api/doc-reply-fallback] delegated reply-to-page edit', () => {
  it('delegates an empty-page reply through the original invocation', async () => {
    const { input, readPage, execute } = setup()
    await expect(applyDocReplyFallback(input)).resolves.toEqual({ placed: true, reason: 'ok', anchored: false })
    expect(readPage).toHaveBeenCalledExactlyOnceWith(context.userId, pageId)
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      intent: 'edit',
      pageId,
      instruction: expect.stringContaining('The open page is empty; build it in place.'),
    }, context)
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ instruction: expect.stringContaining(draft) }), context)
  })

  it('passes the Space for AI anchor to the delegate on a populated page', async () => {
    const { input, readPage, execute } = setup()
    const anchorBlockId = 'fictional-block'
    readPage.mockResolvedValue({ page: { blocks: [{ id: anchorBlockId }] } })
    await expect(applyDocReplyFallback({ ...input, anchorBlockId })).resolves.toEqual({ placed: true, reason: 'ok', anchored: true })
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      intent: 'edit',
      pageId,
      instruction: expect.stringContaining(`Insert the content immediately after block ${anchorBlockId}.`),
    }, context)
  })

  it('skips a page already edited by the original turn even with an anchor', async () => {
    const { input, readPage, execute } = setup()
    await expect(applyDocReplyFallback({
      ...input, anchorBlockId: 'fictional-block', writtenPageIds: new Set([pageId]),
    })).resolves.toBeNull()
    expect(readPage).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([{ page: { blocks: [{ id: 'existing' }] } }, null])(
    'skips an ordinary reply when there is no visible empty page',
    async (page) => {
      const { input, readPage, execute } = setup()
      readPage.mockResolvedValue(page)
      await expect(applyDocReplyFallback(input)).resolves.toBeNull()
      expect(execute).not.toHaveBeenCalled()
    },
  )

  it('refuses the edit if authority is withdrawn after the page read', async () => {
    const { input, resolveCeiling, readPage, execute } = setup()
    resolveCeiling.mockResolvedValueOnce(ceiling).mockResolvedValueOnce(ceiling).mockResolvedValue(null)
    await expect(applyDocReplyFallback(input)).rejects.toMatchObject({ reason: 'authority_changed', retrySafe: false })
    expect(readPage).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it('reports a denied delegate result without retrying the edit', async () => {
    const { input, execute } = setup()
    execute.mockResolvedValue({ data: 'Edit denied', isError: true })
    await expect(applyDocReplyFallback(input)).resolves.toEqual({ placed: false, reason: 'delegate_failed', anchored: false })
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
