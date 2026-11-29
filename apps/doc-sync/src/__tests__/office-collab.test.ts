import { describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { DocumentSnapshot } from '@use-brian/office-model'
import { appendOfficeCommand, applyOfficeSuggestion, officeSnapshotPreconditionHash, SpreadsheetSnapshotSchema, documentSuggestionWasApplied, getDocumentFragment, yDocToSnapshot } from '@use-brian/office-model'
import { parseSyncDocumentName } from '../document-router.js'
import { loadOfficeUpdate, officeCanonicalSnapshotHash, readOfficeSuggestionStatus, officeSnapshotUpdate, replaceLiveOfficeSnapshot, storeOfficeSnapshot, verifyOfficeCommittedHead } from '../office-collab.js'
import type { SysQuery } from '../persistence.js'

const id = (suffix: number): string => `00000000-0000-4000-8000-${suffix.toString().padStart(12, '0')}`
const snapshot: DocumentSnapshot = {
  schemaVersion: 1,
  capabilityVersion: 1,
  artifactId: id(1),
  workspaceId: id(2),
  family: 'document',
  locale: 'en-US',
  defaultLanguage: 'en-US',
  templateVersionId: id(3),
  rootId: id(4),
  title: 'Shared doc',
  resources: [],
  accessibility: { title: 'Shared doc' },
  sections: [{ id: id(5), page: { widthPt: 612, heightPt: 792, marginTopPt: 72, marginRightPt: 72, marginBottomPt: 72, marginLeftPt: 72, orientation: 'portrait' }, header: [], footer: [], showPageNumber: true, nodes: [] }],
}

describe('[COMP:doc-sync/office-collab] Generic Office collaboration routing', () => {
  it('accepts and persists a spreadsheet suggestion and its applied receipt together', async () => {
    const { sections: _sections, ...common } = snapshot
    const sheet = SpreadsheetSnapshotSchema.parse({ ...common, family: 'spreadsheet', activeSheetId: id(30), worksheets: [{
      id: id(30), name: 'Evidence', cells: [{ id: id(31), address: 'A1', valueType: 'string', value: '', style: {}, locked: false }],
      merges: [], rowDimensions: [], columnDimensions: [], freeze: { rows: 0, columns: 0 }, images: [], validations: [], conditionalFormats: [],
      print: { margins: { leftIn: 0, rightIn: 0, topIn: 0, bottomIn: 0, headerIn: 0, footerIn: 0 } },
    }] })
    const doc = new Y.Doc()
    Y.applyUpdate(doc, officeSnapshotUpdate(sheet))
    const envelope = { artifactId: sheet.artifactId, baseVersion: 0, actor: { type: 'assistant' as const, id: id(20) }, origin: 'ai' as const }
    const command = { ...envelope, kind: 'batch' as const, commandId: id(32), expectedSnapshotHash: officeSnapshotPreconditionHash(sheet), commands: [{ ...envelope, kind: 'setSpreadsheetCell' as const, commandId: id(33), sheetId: id(30), cellId: id(31), address: 'A1', valueType: 'string' as const, value: '00123' }] }
    applyOfficeSuggestion(doc, command, id(34))
    let stored: Buffer | undefined
    const query: SysQuery = async (_sql, params) => { stored = params[2] as Buffer; return [{ baseVersion: 0 }] as never[] }
    const receipt = await storeOfficeSnapshot({ artifactId: sheet.artifactId, ydoc: doc, query })
    expect(receipt.snapshot).toMatchObject({ worksheets: [{ cells: [{ value: '00123' }] }] })
    const restored = new Y.Doc()
    Y.applyUpdate(restored, stored!)
    expect(documentSuggestionWasApplied(restored, id(34))).toBe(true)
    const before = Y.encodeStateAsUpdate(restored)
    applyOfficeSuggestion(restored, command, id(34))
    expect(Y.encodeStateAsUpdate(restored)).toEqual(before)
    expect(() => applyOfficeSuggestion(restored, { ...command, commandId: id(36) }, id(35))).toThrow(/precondition changed/)
    expect(Y.encodeStateAsUpdate(restored)).toEqual(before)
  })

  it.each(['normal', 'racing', 'denied'] as const)('reconciles same-base REST commands without overwrites (%s)', async state => {
    const { sections: _sections, ...common } = snapshot
    const sheet = SpreadsheetSnapshotSchema.parse({ ...common, family: 'spreadsheet', activeSheetId: id(30), worksheets: [{
      id: id(30), name: 'Concurrent edits', cells: [
        { id: id(31), address: 'A1', valueType: 'string', value: 'Original A', style: {}, locked: false },
        { id: id(32), address: 'B1', valueType: 'string', value: 'Original B', style: {}, locked: false },
      ], merges: [], rowDimensions: [], columnDimensions: [], freeze: { rows: 0, columns: 0 }, images: [], validations: [], conditionalFormats: [],
      print: { margins: { leftIn: 0, rightIn: 0, topIn: 0, bottomIn: 0, headerIn: 0, footerIn: 0 } },
    }] })
    const initial = officeSnapshotUpdate(sheet), browser = new Y.Doc(), rest = new Y.Doc()
    Y.applyUpdate(browser, initial); Y.applyUpdate(rest, initial)
    const envelope = { artifactId: sheet.artifactId, baseVersion: 0, actor: { type: 'user' as const, id: id(20) }, origin: 'manual' as const }
    appendOfficeCommand(browser, { ...envelope, commandId: id(61), kind: 'setSpreadsheetCell', sheetId: id(30), cellId: id(31), address: 'A1', valueType: 'string', value: 'Browser edit' })
    appendOfficeCommand(rest, { ...envelope, commandId: id(62), kind: 'setSpreadsheetCell', sheetId: id(30), cellId: id(32), address: 'B1', valueType: 'string', value: 'REST edit' })
    let persisted: Buffer = Buffer.from(Y.encodeStateAsUpdate(rest)), seq = 2, writes = 0
    const query: SysQuery = async (sql, params) => {
      if (sql.trimStart().startsWith('SELECT')) return [{ ydoc: persisted, baseVersion: 0, seq }] as never[]
      expect(sql).toContain('office_collab_documents.seq = $9::bigint')
      expect(params[8]).toBe(seq)
      if (++writes === 1 && state === 'racing') {
        appendOfficeCommand(rest, { ...envelope, commandId: id(63), kind: 'setSpreadsheetCell', sheetId: id(30), cellId: id(33), address: 'C1', valueType: 'string', value: 'Racing REST edit' })
        persisted = Buffer.from(Y.encodeStateAsUpdate(rest)); seq++
        return [] as never[]
      }
      persisted = params[2] as Buffer
      return [{ baseVersion: 0, seq: ++seq }] as never[]
    }
    const beforeMerge = vi.fn(async () => { if (state === 'denied') throw new Error('audience_denied') })
    try {
      if (state === 'denied') {
        const before = Y.encodeStateAsUpdate(browser)
        await expect(storeOfficeSnapshot({ artifactId: sheet.artifactId, ydoc: browser, expectedBaseVersion: 0, query, beforeMerge })).rejects.toThrow('audience_denied')
        expect(Y.encodeStateAsUpdate(browser)).toEqual(before)
        expect(writes).toBe(0)
        return
      }
      const receipt = await storeOfficeSnapshot({ artifactId: sheet.artifactId, ydoc: browser, expectedBaseVersion: 0, query, beforeMerge })
      expect(beforeMerge).toHaveBeenCalledTimes(state === 'racing' ? 2 : 1)
      if (receipt.snapshot.family !== 'spreadsheet') throw new Error('Expected spreadsheet')
      expect(receipt.snapshot.worksheets[0].cells.map(cell => cell.value)).toEqual(state === 'racing' ? ['Browser edit', 'REST edit', 'Racing REST edit'] : ['Browser edit', 'REST edit'])
      const restored = new Y.Doc()
      try {
        Y.applyUpdate(restored, persisted)
        expect(yDocToSnapshot(restored)).toEqual(receipt.snapshot)
        expect(yDocToSnapshot(browser)).toEqual(receipt.snapshot)
      } finally { restored.destroy() }
    } finally { browser.destroy(); rest.destroy() }
  })

  it('reads receipt status without transactions, updates, or writes; prefers live state', async () => {
    const doc = new Y.Doc()
    const before = Y.encodeStateAsUpdate(doc)
    const shared = doc.share.size
    const updates = vi.fn()
    doc.on('update', updates)
    const query = vi.fn(async () => { throw new Error('must not query with live state') })
    expect(await readOfficeSuggestionStatus({ artifactId: id(1), suggestionId: id(34), liveDocument: () => doc, query })).toBe(false)
    expect(doc.share.size).toBe(shared)
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before)
    expect(query).not.toHaveBeenCalled()
    doc.getMap<boolean>('appliedSuggestionIds').set(id(34), true)
    updates.mockClear()
    const accepted = Y.encodeStateAsUpdate(doc)
    expect(await readOfficeSuggestionStatus({ artifactId: id(1), suggestionId: id(34), liveDocument: () => doc, query })).toBe(true)
    expect(updates).not.toHaveBeenCalled()
    expect(Y.encodeStateAsUpdate(doc)).toEqual(accepted)
    const durable: SysQuery = async (sql) => { expect(sql).toMatch(/^SELECT /); return [{ ydoc: Buffer.from(accepted), baseVersion: 4 }] as never[] }
    expect(await readOfficeSuggestionStatus({ artifactId: id(1), suggestionId: id(34), liveDocument: () => undefined, query: durable })).toBe(true)
    expect(Y.encodeStateAsUpdate(doc)).toEqual(accepted)
  })

  it('keeps historical bare page names and recognizes explicit namespaces', () => {
    expect(parseSyncDocumentName('page-id')).toEqual({ kind: 'page', id: 'page-id', legacyBareName: true })
    expect(parseSyncDocumentName('page:page-id')).toEqual({ kind: 'page', id: 'page-id', legacyBareName: false })
    expect(parseSyncDocumentName(`office:${id(1)}`)).toEqual({ kind: 'office', id: id(1), legacyBareName: false })
    expect(() => parseSyncDocumentName('unknown:id')).toThrow(/unsupported/)
  })

  it('loads stored Office state as Yjs update bytes', async () => {
    const bytes = Buffer.from(officeSnapshotUpdate(snapshot))
    const query: SysQuery = async () => [{ ydoc: bytes, baseVersion: 4 }] as never[]
    expect(await loadOfficeUpdate({ artifactId: snapshot.artifactId, query })).toEqual({ update: new Uint8Array(bytes), baseVersion: 4 })
  })

  it('persists one deterministic canonical hash and state vector', async () => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, officeSnapshotUpdate(snapshot))
    const calls: { sql: string; params: unknown[] }[] = []
    const query: SysQuery = async (sql, params) => {
      calls.push({ sql, params })
      return [{ baseVersion: 4 }] as never[]
    }
    const receipt = await storeOfficeSnapshot({ artifactId: snapshot.artifactId, ydoc: doc, query })
    expect(receipt.snapshot).toEqual(snapshot)
    expect(receipt.hash).toMatch(/^[a-f0-9]{64}$/)
    expect(receipt.baseVersion).toBe(4)
    expect(calls).toHaveLength(1)
    expect(calls[0].sql).toContain('office_collab_documents.canonical_hash = EXCLUDED.canonical_hash')
    expect(calls[0].sql).toContain('office_collab_documents.base_version = $6')
    expect(calls[0].sql).toContain('version.snapshot_hash = $8')
    expect(calls[0].sql).toContain('a.head_version = $6')
    expect(calls[0].params[2]).toBeInstanceOf(Buffer)
    expect(calls[0].params[3]).toBeInstanceOf(Buffer)
  })

  it('persists fragment edits as the exact canonical Document snapshot', async () => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, officeSnapshotUpdate(snapshot))
    const section = getDocumentFragment(doc).get(0)
    if (!(section instanceof Y.XmlElement)) throw new Error('section required')
    const body = section.get(1)
    if (!(body instanceof Y.XmlElement)) throw new Error('body required')
    const paragraph = new Y.XmlElement('paragraph')
    paragraph.setAttribute('id', id(8))
    paragraph.setAttribute('styleName', 'Body')
    paragraph.setAttribute('alignment', 'start')
    const text = new Y.XmlText()
    text.insert(0, 'Persisted characters', { officeRun: { id: id(9), style: { fontFamily: 'Arial', fontSizePt: 11, bold: false, italic: false, underline: false, strike: false, color: '#111111' } } })
    paragraph.insert(0, [text])
    doc.transact(() => body.insert(0, [paragraph]), 'manual')
    const calls: { params: unknown[] }[] = []
    const query: SysQuery = async (_sql, params) => { calls.push({ params }); return [{ baseVersion: 5 }] as never[] }

    const stored = await storeOfficeSnapshot({ artifactId: snapshot.artifactId, ydoc: doc, query })

    expect(stored.snapshot).toEqual(yDocToSnapshot(doc))
    expect(stored.snapshot.family === 'document' && stored.snapshot.sections[0].nodes[0]).toMatchObject({ kind: 'paragraph' })
    expect(stored.hash).toMatch(/^[a-f0-9]{64}$/)
    expect(calls[0].params[2]).toEqual(Buffer.from(Y.encodeStateAsUpdate(doc)))
  })

  it('broadcasts an accepted generated batch to every connected state-vector peer', () => {
    const authoritative = new Y.Doc()
    Y.applyUpdate(authoritative, officeSnapshotUpdate(snapshot))
    const firstClient = new Y.Doc()
    const secondClient = new Y.Doc()
    Y.applyUpdate(firstClient, Y.encodeStateAsUpdate(authoritative))
    Y.applyUpdate(secondClient, Y.encodeStateAsUpdate(authoritative))
    applyOfficeSuggestion(authoritative, {
      artifactId: snapshot.artifactId,
      baseVersion: 0,
      actor: { type: 'assistant', id: id(20) },
      origin: 'ai',
      commandId: id(21),
      kind: 'insertDocumentNode',
      sectionId: id(5),
      index: 0,
      node: { id: id(22), kind: 'paragraph', styleName: 'Body', alignment: 'start', runs: [{ id: id(23), text: 'Accepted once', style: { fontFamily: 'Arial', fontSizePt: 11, bold: false, italic: false, underline: false, strike: false, color: '#111111' } }] },
    }, id(24))
    Y.applyUpdate(firstClient, Y.encodeStateAsUpdate(authoritative, Y.encodeStateVector(firstClient)))
    Y.applyUpdate(secondClient, Y.encodeStateAsUpdate(authoritative, Y.encodeStateVector(secondClient)))
    expect(yDocToSnapshot(firstClient)).toEqual(yDocToSnapshot(authoritative))
    expect(yDocToSnapshot(secondClient)).toEqual(yDocToSnapshot(authoritative))
  })

  it('rejects a snapshot whose canonical artifact id does not match the route', async () => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, officeSnapshotUpdate(snapshot))
    const query: SysQuery = async () => [] as never[]
    await expect(storeOfficeSnapshot({ artifactId: id(99), ydoc: doc, query })).rejects.toThrow(/artifact mismatch/)
  })

  it('fails a stale-base settle instead of adopting a newer immutable head', async () => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, officeSnapshotUpdate(snapshot))
    const query: SysQuery = async (sql, params) => {
      if (!sql.trimStart().startsWith('SELECT')) expect(params[5]).toBe(3)
      return [] as never[]
    }
    await expect(storeOfficeSnapshot({ artifactId: snapshot.artifactId, ydoc: doc, query, expectedBaseVersion: 3 })).rejects.toThrow(/base no longer matches/)
  })

  it('authorizes replacement only against the exact active immutable head', async () => {
    const hash = officeCanonicalSnapshotHash(snapshot)
    const matching: SysQuery = async () => [{ headVersion: 5, snapshotHash: hash }] as never[]
    await expect(verifyOfficeCommittedHead({ artifactId: snapshot.artifactId, expectedVersion: 5, canonicalHash: hash, query: matching })).resolves.toBe(true)
    await expect(verifyOfficeCommittedHead({ artifactId: snapshot.artifactId, expectedVersion: 4, canonicalHash: hash, query: matching })).resolves.toBe(false)
    await expect(verifyOfficeCommittedHead({ artifactId: snapshot.artifactId, expectedVersion: 5, canonicalHash: 'b'.repeat(64), query: matching })).resolves.toBe(false)
  })

  it('replaces the authoritative live document without merging stale base content', () => {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, officeSnapshotUpdate(snapshot))
    const revised = { ...snapshot, title: 'Revised live title' }
    expect(replaceLiveOfficeSnapshot(doc, revised)).toEqual(revised)
    expect(replaceLiveOfficeSnapshot(doc, revised)).toEqual(revised)
  })
})
