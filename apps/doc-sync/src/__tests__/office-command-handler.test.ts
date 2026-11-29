import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { encodeOfficeState, snapshotToYDoc, yDocToSnapshot, type DocumentSnapshot } from '@use-brian/office-model'
import { handleOfficeCommand, type OfficeCommandHandlerPorts } from '../office-command-handler.js'
import { officeCanonicalSnapshotHash } from '../office-collab.js'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const snapshot: DocumentSnapshot = { schemaVersion: 1, capabilityVersion: 1, artifactId: id(1), workspaceId: id(2), rootId: id(3), family: 'document', title: 'Original', locale: 'en-US', defaultLanguage: 'en-US', templateVersionId: null, resources: [], accessibility: { title: 'Original' }, sections: [{ id: id(4), page: { widthPt: 612, heightPt: 792, marginTopPt: 72, marginRightPt: 72, marginBottomPt: 72, marginLeftPt: 72, orientation: 'portrait' }, header: [], footer: [], showPageNumber: false, nodes: [] }] }
const input = { userId: id(5), artifactId: id(1), expectedSeq: 1, command: { commandId: id(6), artifactId: id(1), baseVersion: 0, actor: { type: 'user', id: id(5) }, origin: 'manual', kind: 'setObjectProperty', targetId: id(3), path: ['title'], value: 'REST edit' } }
const docs: Y.Doc[] = [], servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  for (const doc of docs.splice(0)) doc.destroy()
})

function fixture() {
  const doc = snapshotToYDoc(snapshot); docs.push(doc)
  let bytes: Buffer = Buffer.from(encodeOfficeState(doc)), hash = officeCanonicalSnapshotHash(yDocToSnapshot(doc)), seq = 1, active = 0, maximumActive = 0
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.trimStart().startsWith('SELECT')) return [{ ydoc: bytes, baseVersion: 0, seq }]
    if (params[8] !== seq) return []
    if (params[4] !== hash) seq++
    bytes = params[2] as Buffer; hash = params[4] as string
    return [{ baseVersion: 0, seq }]
  })
  const ports: OfficeCommandHandlerPorts = {
    authorized: req => req.headers['x-doc-sync-secret'] === 'fixture-only',
    async readJson(req) { let text = ''; for await (const chunk of req) text += chunk; return JSON.parse(text) },
    resolveAccess: vi.fn(async () => ({ canEdit: true, lifecycleState: 'active' })),
    open: vi.fn(async () => { maximumActive = Math.max(maximumActive, ++active); return { doc, baseVersion: 0, setBaseVersion: vi.fn(), close: vi.fn(async () => { active-- }) } }),
    revalidate: vi.fn(async () => undefined), query: query as OfficeCommandHandlerPorts['query'],
  }
  const server = createServer((req, res) => { void handleOfficeCommand(req, res, ports).catch(() => { res.writeHead(500); res.end('{}') }) })
  servers.push(server)
  const ready = new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const send = async (body: unknown = input, secret = 'fixture-only') => {
    await ready
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing listener')
    const response = await fetch(`http://127.0.0.1:${address.port}/internal/office/command`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-doc-sync-secret': secret }, body: JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, text, body: JSON.parse(text) }
  }
  return { doc, ports, query, send, seq: () => seq, maximumActive: () => maximumActive }
}

describe('authoritative Office command HTTP boundary', () => {
  it('applies in the active room and acknowledges persisted state; retries do not apply twice', async () => {
    const f = fixture(), first = await f.send()
    expect(first.status, first.text).toBe(200)
    expect(first.body.snapshot.title).toBe('REST edit')
    expect(yDocToSnapshot(f.doc).title).toBe('REST edit')
    expect(first.body.seq).toBe(2)
    const retry = await f.send()
    expect(retry.status, retry.text).toBe(200)
    expect(retry.body).toEqual(first.body)
    expect(f.seq()).toBe(2)
    expect((await f.send({ ...input, command: { ...input.command, value: 'Reused ID with different intent' } })).status).toBe(409)
    expect(f.ports.revalidate).toHaveBeenCalled()
  })
  it('atomically reconnects an offline group and acknowledges an identical retry without replaying it', async () => {
    const f = fixture(), { command, ...identity } = input;
    const body = { ...identity, commands: [{ ...command, origin: 'offline' }, { ...command, commandId: id(7), origin: 'offline', path: ['accessibility', 'title'], value: 'Reconnected' }] };
    const first = await f.send(body);
    expect(first.status, first.text).toBe(200);
    expect(first.body.snapshot).toMatchObject({ title: 'REST edit', accessibility: { title: 'Reconnected' } });
    expect((await f.send(body)).body).toEqual(first.body);
    const before = encodeOfficeState(f.doc);
    expect((await f.send({ ...body, commands: [body.commands[0], { ...command, commandId: id(8), origin: 'offline', value: 'Ambiguous partial retry' }] })).status).toBe(409);
    expect(encodeOfficeState(f.doc)).toEqual(before);
  });

  it('rejects the entire offline group before publication if its last candidate is invalid', async () => {
    const f = fixture(), before = encodeOfficeState(f.doc), { command, ...identity } = input;
    expect((await f.send({ ...identity, commands: [{ ...command, origin: 'offline' }, { ...command, commandId: id(7), origin: 'offline', path: ['accessibility', 'title'], value: '' }] })).status).toBe(409);
    expect(encodeOfficeState(f.doc)).toEqual(before);
    expect(f.seq()).toBe(1);
  });

  it('accepts an empty offline group as a current-state acknowledgement', async () => {
    const f = fixture(), { command: _command, ...identity } = input;
    const result = await f.send({ ...identity, expectedSeq: 0, commands: [] });
    expect(result.status).toBe(200);
    expect(result.body.snapshot).toEqual(snapshot);
    expect(f.seq()).toBe(1);
  });

  it.each([
    { ...input, commands: [] },
    { userId: input.userId, artifactId: input.artifactId, expectedSeq: 1, commands: [input.command] },
    { userId: input.userId, artifactId: input.artifactId, expectedSeq: 1, commands: [{ ...input.command, origin: 'offline', actor: { type: 'user', id: id(99) } }] },
  ])('rejects ambiguous or substituted offline transport authority before opening', async body => {
    const f = fixture();
    expect((await f.send(body)).status).toBe(400);
    expect(f.ports.open).not.toHaveBeenCalled();
  });

  it('preflights the candidate before publishing any invalid command to the room', async () => {
    const f = fixture(), before = encodeOfficeState(f.doc)
    const command = { commandId: id(8), artifactId: input.artifactId, baseVersion: 0, actor: input.command.actor, origin: 'manual', kind: 'insertDocumentNode', sectionId: id(4), index: 0,
      node: { id: id(9), kind: 'image', resourceId: id(10), altText: '', decorative: false, widthPt: 100, heightPt: 50 },
    }
    expect((await f.send({ ...input, command })).status).toBe(409)
    expect(encodeOfficeState(f.doc)).toEqual(before)
    expect(f.seq()).toBe(1)
  })

  it('serializes simultaneous REST senders so one stale sequence cannot authorize two commands', async () => {
    const f = fixture()
    const replies = await Promise.all([f.send(), f.send({ ...input, command: { ...input.command, commandId: id(7), value: 'Second command' } })])
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 409])
    expect(f.maximumActive()).toBe(1)
    expect(f.seq()).toBe(2)
  })
  it('checks the service secret before parsing or opening a room', async () => {
    const f = fixture()
    expect((await f.send(input, 'wrong')).status).toBe(401)
    expect(f.ports.resolveAccess).not.toHaveBeenCalled()
    expect(f.ports.open).not.toHaveBeenCalled()
    expect(f.query).not.toHaveBeenCalled()
  })
  it.each([{ canEdit: false, lifecycleState: 'active' }, { canEdit: true, lifecycleState: 'archived' }, null])('refuses unavailable or non-editing actors before opening', async access => {
    const f = fixture(); vi.mocked(f.ports.resolveAccess).mockResolvedValue(access)
    expect((await f.send()).status).toBe(403)
    expect(f.ports.open).not.toHaveBeenCalled()
    expect(f.query).not.toHaveBeenCalled()
  })
  it('rechecks actor authority before integrating or publishing updates', async () => {
    const f = fixture(), before = encodeOfficeState(f.doc)
    vi.mocked(f.ports.resolveAccess).mockResolvedValueOnce({ canEdit: true, lifecycleState: 'active' }).mockResolvedValue(null)
    expect((await f.send()).status).toBe(403)
    expect(encodeOfficeState(f.doc)).toEqual(before)
    expect(f.query.mock.calls.some(([sql]) => sql.trimStart().startsWith('INSERT'))).toBe(false)
  })
  it('does not publish after recipient revalidation fails', async () => {
    const f = fixture(), before = encodeOfficeState(f.doc)
    vi.mocked(f.ports.revalidate).mockRejectedValue(new Error('audience_denied'))
    expect((await f.send()).status).toBe(500)
    expect(encodeOfficeState(f.doc)).toEqual(before)
  })
  it.each([
    { ...input, expectedSeq: 0 },
    { ...input, artifactId: id(99) },
    { ...input, command: { ...input.command, actor: { type: 'assistant', id: input.userId } } },
    { ...input, command: { ...input.command, actor: { type: 'user', id: id(99) } } },
    { ...input, command: { ...input.command, origin: 'ai' } },
    { ...input, command: { commandId: id(7), artifactId: input.artifactId, baseVersion: 0, actor: input.command.actor, origin: 'manual', kind: 'batch', commands: [{ ...input.command, actor: { type: 'user', id: id(99) } }] } },
  ])('rejects malformed or substituted command authority before room access', async body => {
    const f = fixture()
    expect((await f.send(body)).status).toBe(400)
    expect(f.ports.open).not.toHaveBeenCalled()
    expect(f.query).not.toHaveBeenCalled()
  })
})
