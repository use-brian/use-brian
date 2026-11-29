/** Secret-gated REST commands enter the same authoritative room as WebSockets. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type * as Y from 'yjs'
import { OfficeCommandSchema, OfficeUuidSchema } from '@use-brian/office-model'
import { applyOfficeRoomCommands } from './office-collab.js'
import type { SysQuery } from './persistence.js'

type CommandConnection = { doc: Y.Doc; baseVersion: number | undefined; close(): Promise<void>; setBaseVersion(version: number): void }
export type OfficeCommandHandlerPorts = {
  authorized(req: IncomingMessage): boolean
  readJson(req: IncomingMessage): Promise<unknown>
  resolveAccess(userId: string, artifactId: string): Promise<{ canEdit: boolean; lifecycleState: string } | null>
  open(artifactId: string): Promise<CommandConnection>
  revalidate(artifactId: string, doc: Y.Doc): Promise<void>
  query: SysQuery
}

const queues = new Map<string, Promise<void>>()
async function inRoomQueue<T>(id: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(id) ?? Promise.resolve()
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  queues.set(id, pending)
  await previous
  try { return await work() }
  finally { release(); if (queues.get(id) === pending) queues.delete(id) }
}

export async function handleOfficeCommand(req: IncomingMessage, res: ServerResponse, ports: OfficeCommandHandlerPorts): Promise<void> {
  const reply = (status: number, body?: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body ?? {})) }
  if (!ports.authorized(req)) { reply(401); return }
  let payload: unknown
  try { payload = await ports.readJson(req) } catch { reply(400); return }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { reply(400); return }
  const input = payload as Record<string, unknown>
  const userId = OfficeUuidSchema.safeParse(input.userId), artifactId = OfficeUuidSchema.safeParse(input.artifactId)
  const offline = input.commands !== undefined
  const commands = OfficeCommandSchema.array().max(10_000).safeParse(offline ? input.commands : [input.command])
  if (!userId.success || !artifactId.success || !commands.success || (offline && input.command !== undefined) || commands.data.some(command => command.artifactId !== artifactId.data) || !Number.isSafeInteger(input.expectedSeq) || (input.expectedSeq as number) < (offline ? 0 : 1)) { reply(400); return }
  const atoms = commands.data.flatMap(command => command.kind === 'batch' ? [command, ...command.commands] : [command])
  if (atoms.some(atom => atom.artifactId !== artifactId.data || atom.actor.type !== 'user' || atom.actor.id !== userId.data || !(offline ? atom.origin === 'offline' : ['manual', 'offline'].includes(atom.origin)))) { reply(400); return }
  try {
    const result = await inRoomQueue(artifactId.data, async () => {
      const authorize = async () => {
        const access = await ports.resolveAccess(userId.data, artifactId.data)
        if (!access?.canEdit || access.lifecycleState !== 'active') throw new Error('office_command_access_denied')
      }
      await authorize()
      const connection = await ports.open(artifactId.data)
      try {
        if (connection.baseVersion === undefined) return 'conflict' as const
        const saved = await applyOfficeRoomCommands({ artifactId: artifactId.data, ydoc: connection.doc, query: ports.query,
          expectedBaseVersion: connection.baseVersion, expectedSeq: input.expectedSeq as number, commands: commands.data,
          beforeMerge: async () => { await authorize(); await ports.revalidate(artifactId.data, connection.doc) },
        })
        if (saved !== 'conflict') connection.setBaseVersion(saved.baseVersion)
        return saved
      } finally { await connection.close() }
    })
    if (result === 'conflict') { reply(409, { error: 'sequence_conflict' }); return }
    reply(200, { snapshot: result.snapshot, seq: result.seq, baseVersion: result.baseVersion, canonicalHash: result.hash })
  } catch (error) {
    if (error instanceof Error && error.message === 'office_command_access_denied') { reply(403); return }
    if (error instanceof Error && error.name === 'OfficeLiveHeadConflict') { reply(409, { error: 'office_head_conflict' }); return }
    throw error
  }
}
