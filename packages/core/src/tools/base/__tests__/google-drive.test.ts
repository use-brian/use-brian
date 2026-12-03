/**
 * Unit tests for the Google Drive tools factory.
 * Component tag: [COMP:tools/google-drive].
 *
 * The three read tools work at both access levels: Google constrains a
 * `drive.file` grant to Picker-selected / app-created files, while a customer
 * BYO `drive.readonly` grant broadens the same calls to full-Drive read.
 * Writes remain withheld from this factory's returned surface.
 */

import { describe, it, expect, vi } from 'vitest'
import { createGoogleDriveTools, type GoogleDriveApi } from '../google-drive.js'
import type { AuthorizedFile } from '../google-drive.js'

function stubApi(): GoogleDriveApi {
  return {
    listFiles: vi.fn(),
    getFile: vi.fn(),
    getFileContent: vi.fn(),
    createFile: vi.fn(),
    updateFile: vi.fn(),
  }
}

describe('[COMP:tools/google-drive] createGoogleDriveTools', () => {
  it('returns the live search/read surface and withholds Drive writes', () => {
    expect(createGoogleDriveTools(stubApi()).map((tool) => tool.name)).toEqual([
      'googleDriveListFiles',
      'googleDriveGetFile',
      'googleDriveGetFileContent',
    ])
  })

  it('reads the folder for dispatch, then renders the current target only on failure', async () => {
    const listFiles = vi.fn().mockRejectedValue(new Error('Drive API error (404): missing'))
    const [list] = createGoogleDriveTools({ ...stubApi(), listFiles })
    const folderIds = ['dispatched', 'present', 'failure-target']
    const result = list.execute({ get folderId() { return folderIds.shift() } }, {
      userId: 'u', assistantId: 'a', sessionId: 's', appId: 'app', channelType: 'web',
      channelId: 'c', abortSignal: new AbortController().signal,
    })
    expect(listFiles.mock.calls).toStrictEqual([[{ query: undefined, maxResults: undefined, folderId: 'dispatched' }]])
    expect(folderIds).toEqual(['present', 'failure-target'])
    expect(await result).toMatchObject({ isError: true, data: expect.stringContaining('folder `failure-target`') })
  })

  it('keeps the same read surface when an authorized-files list is supplied', () => {
    const authorized: AuthorizedFile[] = [
      { id: 'f-1', name: 'Doc', mimeType: 'application/pdf', addedAt: '2026-05-16T00:00:00Z' },
    ]
    expect(createGoogleDriveTools(stubApi(), authorized).map((tool) => tool.name)).toEqual([
      'googleDriveListFiles',
      'googleDriveGetFile',
      'googleDriveGetFileContent',
    ])
  })
})
