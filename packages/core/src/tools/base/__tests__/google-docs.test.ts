/**
 * Unit tests for the Google Docs tools.
 * Component tag: [COMP:tools/google-docs].
 *
 * Verifies createGoogleDocsTools: the four-tool surface + flags, the
 * read tool's data passthrough + failure-copy rendering (`describeGoogleError`), the write tools'
 * authorized-file confirmation bypass (resolveConfirmation → false only
 * when the doc id is in authorizedFiles), the always-prompt create, and
 * appendText's "Text appended successfully." fallback.
 */

import { describe, it, expect, vi } from 'vitest'
import { createGoogleDocsTools, type GoogleDocsApi } from '../google-docs.js'
import { GoogleApiError } from '../_google-error.js'
import type { AuthorizedFile } from '../google-drive.js'
import type { Tool, ToolContext } from '@use-brian/agent-runtime/tools/types.js'

const ctx: ToolContext = {
  userId: 'u-1',
  assistantId: 'a-1',
  sessionId: 's-1',
  appId: 'Use Brian',
  channelType: 'web',
  channelId: 'c-1',
  abortSignal: new AbortController().signal,
}

function stubApi(over: Partial<GoogleDocsApi> = {}): GoogleDocsApi {
  return {
    getContent: vi.fn().mockResolvedValue({ title: 'Doc', body: 'hello' }),
    appendText: vi.fn().mockResolvedValue(undefined),
    replaceText: vi.fn().mockResolvedValue({ replaced: 2 }),
    create: vi.fn().mockResolvedValue({ documentId: 'd-new', title: 'New', url: 'http://x' }),
    ...over,
  }
}

function byName(tools: Tool[], name: string): Tool {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`tool ${name} not found`)
  return t
}

const authFile: AuthorizedFile = {
  id: 'd-ok',
  name: 'Picked',
  mimeType: 'application/vnd.google-apps.document',
  addedAt: '2026-05-16T00:00:00Z',
}

describe('[COMP:tools/google-docs] createGoogleDocsTools', () => {
  it('exposes the four docs tools with read/write flags', () => {
    const tools = createGoogleDocsTools(stubApi())
    expect(tools.map((t) => t.name)).toEqual([
      'googleDocsGetContent',
      'googleDocsAppendText',
      'googleDocsReplaceText',
      'googleDocsCreate',
    ])
    const get = byName(tools, 'googleDocsGetContent')
    expect(get.isReadOnly).toBe(true)
    expect(get.isConcurrencySafe).toBe(true)
    expect(get.requiresConfirmation).toBe(false)
    for (const w of ['googleDocsAppendText', 'googleDocsReplaceText', 'googleDocsCreate']) {
      const tool = byName(tools, w)
      expect(tool.isReadOnly).toBe(false)
      expect(tool.requiresConfirmation).toBe(true)
    }
  })

  it('getContent forwards the document id and returns the api payload', async () => {
    const api = stubApi()
    const tools = createGoogleDocsTools(api)
    // Start the injected callback synchronously; don't read the ID again to
    // format a diagnostic on a successful read.
    const documentId = vi.fn(() => 'd-1')
    const pending = byName(tools, 'googleDocsGetContent').execute({ get documentId() { return documentId() } }, ctx)
    expect(api.getContent).toHaveBeenCalledWith('d-1')
    const res = await pending
    expect(documentId).toHaveBeenCalledTimes(1)
    expect(res.data).toEqual({ title: 'Doc', body: 'hello' })
    expect(res.isError).toBeFalsy()
  })

  it('getContent renders a Google 404 as a diagnosis that names the id, the discovery tool, and the verdict', async () => {
    const api = stubApi({
      getContent: vi.fn().mockRejectedValue(
        new GoogleApiError({ api: 'Docs', status: 404, message: 'Requested entity was not found.', reason: 'notFound' }),
      ),
    })
    const tools = createGoogleDocsTools(api)
    const res = await byName(tools, 'googleDocsGetContent').execute({ documentId: 'd-x' }, ctx)
    expect(res.isError).toBe(true)
    expect(res.data).toContain('Google Docs could not find document `d-x`')
    expect(res.data).toContain('Docs API error (404)')
    expect(res.data).toContain('Call `googleDriveListFiles`')
    expect(res.data).toContain('Retrying this exact id will keep failing')
  })

  it('getContent frames a plain (non-Google) throw with the tool and a no-retry verdict', async () => {
    const api = stubApi({ getContent() { throw new Error('not found') } })
    const tools = createGoogleDocsTools(api)
    const res = await byName(tools, 'googleDocsGetContent').execute({ documentId: 'd-x' }, ctx)
    expect(res.isError).toBe(true)
    expect(res.data).toContain('Google Docs `googleDocsGetContent` on document `d-x` failed: not found')
    expect(res.data).toContain('Retrying the same arguments will not help')
  })

  it('appendText prompts for an un-authorized doc and skips for an authorized one', async () => {
    const tools = createGoogleDocsTools(stubApi(), [authFile])
    const append = byName(tools, 'googleDocsAppendText')
    expect(await append.resolveConfirmation?.(ctx, { documentId: 'd-other' })).toBe(true)
    expect(await append.resolveConfirmation?.(ctx, { documentId: 'd-ok' })).toBe(false)
  })

  it('appendText returns a fallback confirmation when the api yields nothing', async () => {
    const tools = createGoogleDocsTools(stubApi())
    const res = await byName(tools, 'googleDocsAppendText').execute(
      { documentId: 'd-1', text: 'more' },
      ctx,
    )
    expect(res.data).toBe('Text appended successfully.')
  })

  it('replaceText forwards the find/replace pair to the api', async () => {
    const api = stubApi()
    const tools = createGoogleDocsTools(api)
    await byName(tools, 'googleDocsReplaceText').execute(
      { documentId: 'd-1', findText: 'old', replaceText: 'new' },
      ctx,
    )
    expect(api.replaceText).toHaveBeenCalledWith('d-1', 'old', 'new')
  })

  it('create always prompts — even with a fully-authorized file list', async () => {
    const tools = createGoogleDocsTools(stubApi(), [authFile])
    expect(await byName(tools, 'googleDocsCreate').resolveConfirmation?.(ctx, { title: 'X' })).toBe(
      true,
    )
  })
})
