import { describe, expect, it, vi } from 'vitest'
import { appendCoordinatedOfficeCommand, appendCoordinatedOfficeOfflineCommands, type OfficeCommandWrite } from '../coordinated-command.js'
import type { DocumentSnapshot } from '@use-brian/office-model'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const snapshot: DocumentSnapshot = {
  schemaVersion: 1, capabilityVersion: 1, artifactId: id(1), workspaceId: id(2), rootId: id(3), family: 'document', title: 'Coordinated result',
  locale: 'en-US', defaultLanguage: 'en-US', templateVersionId: null, resources: [], accessibility: { title: 'Coordinated result' },
  sections: [{ id: id(4), page: { widthPt: 612, heightPt: 792, marginTopPt: 72, marginRightPt: 72, marginBottomPt: 72, marginLeftPt: 72, orientation: 'portrait' }, header: [], footer: [], showPageNumber: false, nodes: [] }],
}
const input: OfficeCommandWrite = { userId: id(5), artifactId: id(1), expectedSeq: 1, command: { commandId: id(6), artifactId: id(1), baseVersion: 0, actor: { type: 'user', id: id(5) }, origin: 'manual', kind: 'setObjectProperty', targetId: id(3), path: ['title'], value: snapshot.title } }
const ack = { snapshot, seq: 2, baseVersion: 0, canonicalHash: 'a'.repeat(64) }
const options = { syncUrl: 'ws://localhost:8080', syncSecret: 'fixture-only' }

describe('authoritative Office command transport', () => {
  it('posts through the configured coordinator and validates its acknowledgement', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(ack))), fallback = vi.fn()
    expect(await appendCoordinatedOfficeCommand(input, fallback, { ...options, fetchImpl })).toEqual(ack)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://localhost:8080/internal/office/command')
    expect(init.redirect).toBe('error')
    expect((init.headers as Record<string, string>)['x-doc-sync-secret']).toBe('fixture-only')
    expect(JSON.parse(init.body as string)).toEqual(input)
    expect(fallback).not.toHaveBeenCalled()
  })
  it('sends offline groups to the same coordinator without entering the SQL fallback', async () => {
    const { command, ...identity } = input, offline = { ...identity, commands: [{ ...command, origin: 'offline' as const }] };
    const fallback = vi.fn(), fetchImpl = vi.fn(async () => new Response(JSON.stringify(ack)));
    expect(await appendCoordinatedOfficeOfflineCommands(offline, fallback, { ...options, fetchImpl })).toEqual(ack);
    expect(JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual(offline);
    expect(fallback).not.toHaveBeenCalled();
    await expect(appendCoordinatedOfficeOfflineCommands(offline, fallback, { ...options, fetchImpl: async () => { throw new Error('offline coordinator unavailable') } })).rejects.toThrow('offline coordinator unavailable');
    expect(fallback).not.toHaveBeenCalled();
  });

  it('retains the legacy offline fallback only for an unconfigured coordinator', async () => {
    const { command, ...identity } = input, offline = { ...identity, commands: [{ ...command, origin: 'offline' as const }] }, fallback = vi.fn(async () => ack);
    expect(await appendCoordinatedOfficeOfflineCommands(offline, fallback, { syncUrl: '', syncSecret: '' })).toEqual(ack);
    expect(fallback).toHaveBeenCalledExactlyOnceWith(offline);
  });

  it('uses SQL fallback only when coordination is explicitly unconfigured', async () => {
    const fallback = vi.fn(async () => ack)
    expect(await appendCoordinatedOfficeCommand(input, fallback, { syncSecret: '', syncUrl: '' })).toEqual(ack)
    expect(fallback).toHaveBeenCalledExactlyOnceWith(input)
  })
  it.each([403, 404, 409])('preserves refusal semantics for HTTP %s without a second writer', async status => {
    const fallback = vi.fn(), fetchImpl = vi.fn(async () => new Response('{}', { status }))
    expect(await appendCoordinatedOfficeCommand(input, fallback, { ...options, fetchImpl })).toBe(status === 409 ? 'conflict' : null)
    expect(fallback).not.toHaveBeenCalled()
  })
  it.each([{}, [], { ...ack, seq: 0 }, { ...ack, baseVersion: -1 }, { ...ack, canonicalHash: 'invalid' }, { ...ack, snapshot: { ...snapshot, artifactId: id(99) } }])('rejects malformed acknowledgements without falling back', async body => {
    const fallback = vi.fn(), fetchImpl = vi.fn(async () => new Response(JSON.stringify(body)))
    await expect(appendCoordinatedOfficeCommand(input, fallback, { ...options, fetchImpl })).rejects.toThrow('Invalid Office command acknowledgement')
    expect(fallback).not.toHaveBeenCalled()
  })
  it('never falls back after a transport error or server failure', async () => {
    const fallback = vi.fn()
    for (const fetchImpl of [vi.fn(async () => { throw new Error('connection lost') }), vi.fn(async () => new Response('{}', { status: 503 }))]) {
      await expect(appendCoordinatedOfficeCommand(input, fallback, { ...options, fetchImpl })).rejects.toThrow()
      expect(fallback).not.toHaveBeenCalled()
    }
  })
})
