/** Office codec/persistence adapter for the shared doc-sync service.
 * [COMP:doc-sync/office-collab] */
import { createHash } from 'node:crypto'
import * as Y from 'yjs'
import {
  encodeOfficeState,
  appendOfficeCommand,
  officeCommandIds,
  officeCommandMatches,
  documentSuggestionWasApplied,
  officeStateVector,
  preflightOfficeCandidate,
  replaceOfficeSnapshot,
  snapshotToYDoc,
  yDocToSnapshot,
  type OfficeArtifactSnapshot,
  type OfficeCommand,
} from '@use-brian/office-model'
import type { SysQuery } from './persistence.js'

export function officeSnapshotUpdate(snapshot: OfficeArtifactSnapshot): Uint8Array {
  return encodeOfficeState(snapshotToYDoc(snapshot))
}

export function officeCanonicalSnapshotHash(snapshot: OfficeArtifactSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
}

class OfficeLiveHeadConflict extends Error {
  constructor() {
    super('Office collaboration base no longer matches the immutable head')
    this.name = 'OfficeLiveHeadConflict'
  }
}

/** A service secret proves only transport identity. Snapshot replacement is
 * authorized by an exact binding to the already-committed immutable head. */
export async function verifyOfficeCommittedHead(params: {
  artifactId: string
  expectedVersion: number
  canonicalHash: string
  query: SysQuery
}): Promise<boolean> {
  const rows = await params.query<{ headVersion: number; snapshotHash: string }>(
    `SELECT a.head_version::int AS "headVersion", v.snapshot_hash AS "snapshotHash"
       FROM office_artifacts a
       JOIN office_artifact_versions v ON v.id = a.head_version_id
      WHERE a.id = $1 AND a.lifecycle_state = 'active'`,
    [params.artifactId],
  )
  const row = rows[0]
  return row?.headVersion === params.expectedVersion && row.snapshotHash === params.canonicalHash
}

/** Apply a committed AI/import head to the authoritative live Y.Doc in place.
 * The caller owns access/secret checks; this helper owns canonical validation
 * and command-log compaction. */
export function replaceLiveOfficeSnapshot(ydoc: Y.Doc, snapshot: OfficeArtifactSnapshot): OfficeArtifactSnapshot {
  replaceOfficeSnapshot(ydoc, snapshot)
  const materialized = yDocToSnapshot(ydoc)
  const preflight = preflightOfficeCandidate(materialized)
  if (!preflight.ok) throw new Error(`Office replacement snapshot failed preflight: ${preflight.diagnostics.map((item) => `${item.path}: ${item.message}`).join('; ')}`)
  return materialized
}

export async function loadOfficeUpdate(params: {
  artifactId: string
  query: SysQuery
}): Promise<{ update: Uint8Array; baseVersion: number } | null> {
  const rows = await params.query<{ ydoc: Buffer; baseVersion: number }>(
    'SELECT ydoc, base_version::int AS "baseVersion" FROM office_collab_documents WHERE artifact_id = $1',
    [params.artifactId],
  )
  return rows[0]?.ydoc ? { update: new Uint8Array(rows[0].ydoc), baseVersion: rows[0].baseVersion } : null
}

type OfficeSnapshotStoreParams = {
  artifactId: string
  ydoc: Y.Doc
  query: SysQuery
  expectedBaseVersion?: number
  committedHead?: { version: number; snapshotHash: string; onlyIfUnedited?: boolean }
  /** Re-audit the room's recipients before integrating persisted updates. */
  beforeMerge?: () => Promise<void>
}
type StoredOfficeSnapshot = { snapshot: OfficeArtifactSnapshot; hash: string; baseVersion: number; seq: number }

async function persistOfficeSnapshot(params: OfficeSnapshotStoreParams & { expectedSeq?: number }): Promise<StoredOfficeSnapshot | null> {
  const snapshot = yDocToSnapshot(params.ydoc)
  if (snapshot.artifactId !== params.artifactId) throw new Error('Office collaboration document artifact mismatch')
  const preflight = preflightOfficeCandidate(snapshot)
  if (!preflight.ok) throw new Error(`Office collaboration snapshot failed preflight: ${preflight.diagnostics.map((item) => `${item.path}: ${item.message}`).join('; ')}`)
  const canonical = JSON.stringify(snapshot)
  const hash = createHash('sha256').update(canonical).digest('hex')
  if (params.committedHead?.onlyIfUnedited && hash !== params.committedHead.snapshotHash) throw new OfficeLiveHeadConflict()
  const rows = await params.query<{ baseVersion: number; seq: number }>(
    `INSERT INTO office_collab_documents
       (artifact_id, workspace_id, ydoc, state_vector, canonical_hash, base_version, seq, updated_at)
     SELECT $1,a.workspace_id,$3,$4,$5,a.head_version,1,now()
       FROM office_artifacts a
      WHERE a.id = $1 AND a.workspace_id = $2 AND a.lifecycle_state = 'active'
        AND (($6::bigint IS NOT NULL AND a.head_version = $6)
          OR ($7::bigint IS NOT NULL
            AND $8::text IS NOT NULL
            AND a.head_version = $7
            AND EXISTS (
              SELECT 1 FROM office_artifact_versions version
               WHERE version.id = a.head_version_id
                 AND version.snapshot_hash = $8
            )))
     ON CONFLICT (artifact_id) DO UPDATE SET
       ydoc = CASE WHEN $10::boolean THEN office_collab_documents.ydoc ELSE EXCLUDED.ydoc END,
       state_vector = CASE WHEN $10::boolean THEN office_collab_documents.state_vector ELSE EXCLUDED.state_vector END,
       canonical_hash = EXCLUDED.canonical_hash,
       base_version = EXCLUDED.base_version,
       seq = CASE
         WHEN office_collab_documents.base_version = EXCLUDED.base_version
          AND office_collab_documents.canonical_hash = EXCLUDED.canonical_hash
         THEN office_collab_documents.seq
         ELSE office_collab_documents.seq + 1
       END,
       updated_at = now()
     WHERE ($6::bigint IS NOT NULL
            AND office_collab_documents.base_version = $6
            AND EXCLUDED.base_version = $6
            AND office_collab_documents.seq = $9::bigint)
        OR ($7::bigint IS NOT NULL
            AND $8::text IS NOT NULL
            AND EXCLUDED.base_version = $7
            AND (NOT $10::boolean OR office_collab_documents.canonical_hash = $8)
            AND EXISTS (
          SELECT 1
            FROM office_artifacts head
            JOIN office_artifact_versions version ON version.id = head.head_version_id
           WHERE head.id = $1
             AND head.head_version = $7
             AND version.snapshot_hash = $8
        ))
     RETURNING base_version::int AS "baseVersion", seq::int AS seq`,
    [
      params.artifactId,
      snapshot.workspaceId,
      Buffer.from(encodeOfficeState(params.ydoc)),
      Buffer.from(officeStateVector(params.ydoc)),
      hash,
      params.expectedBaseVersion ?? null,
      params.committedHead?.version ?? null,
      params.committedHead?.snapshotHash ?? null,
      params.expectedSeq ?? null,
      params.committedHead?.onlyIfUnedited ?? false,
    ],
  )
  return rows[0] ? { snapshot, hash, baseVersion: rows[0].baseVersion, seq: rows[0].seq } : null
}

/** Reconcile same-base REST/offline writes before persisting a live room.
 * A versioned replacement remains an intentional replacement, never a merge. */
export async function storeOfficeSnapshot(params: OfficeSnapshotStoreParams): Promise<StoredOfficeSnapshot> {
  if (params.committedHead || params.expectedBaseVersion === undefined) {
    const saved = await persistOfficeSnapshot(params)
    if (!saved) throw new OfficeLiveHeadConflict()
    return saved
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const [current] = await params.query<{ ydoc: Buffer; baseVersion: number; seq: number }>(
      'SELECT ydoc, base_version::int AS "baseVersion", seq::int AS seq FROM office_collab_documents WHERE artifact_id=$1',
      [params.artifactId],
    )
    if (current && current.baseVersion !== params.expectedBaseVersion) throw new OfficeLiveHeadConflict()
    if (current) {
      await params.beforeMerge?.()
      // Preflight the merge before Yjs publishes it: transactions cannot roll
      // back, and an async recipient audit can let another client edit meanwhile.
      const before = yDocToSnapshot(params.ydoc)
      if (before.family === 'document') {
        // Legacy REST Document commands replace the XML fragment. Merging a
        // concurrent replacement would delete unrelated live paragraphs.
        // Such commands must enter through the authoritative room instead.
        const local = Y.decodeStateVector(officeStateVector(params.ydoc))
        for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVectorFromUpdate(current.ydoc))) {
          if ((local.get(client) ?? 0) < clock) throw new OfficeLiveHeadConflict()
        }
      }
      const staged = new Y.Doc()
      try {
        Y.applyUpdate(staged, encodeOfficeState(params.ydoc))
        Y.applyUpdate(staged, new Uint8Array(current.ydoc))
        const merged = yDocToSnapshot(staged)
        if (before.artifactId !== params.artifactId || merged.artifactId !== before.artifactId || merged.workspaceId !== before.workspaceId) throw new OfficeLiveHeadConflict()
        const preflight = preflightOfficeCandidate(merged)
        if (!preflight.ok) throw new Error('Office persisted-state merge failed preflight')
        Y.applyUpdate(params.ydoc, new Uint8Array(current.ydoc), 'office-persisted-merge')
      } finally { staged.destroy() }
    }
    const saved = await persistOfficeSnapshot({ ...params, expectedSeq: current?.seq ?? 0 })
    if (saved) return saved
    // A competing writer won after the read. Merge its state and retry rather
    // than replacing either writer with an older same-base snapshot.
  }
  throw new OfficeLiveHeadConflict()
}

/** Called under the room's REST-command queue. Commands enter the very same
 * Y.Doc as WebSocket edits, including current uncheckpointed Document text. */
export function applyOfficeRoomCommand(params: OfficeSnapshotStoreParams & { expectedSeq: number; command: OfficeCommand }): Promise<StoredOfficeSnapshot | 'conflict'> {
  return applyOfficeRoomCommands({ ...params, commands: [params.command] })
}

/** Offline reconnects publish the complete validated group atomically. A mixed
 * old/new group needs recovery rather than guessing whether intervening live
 * edits were included in its last acknowledgement. Exact retries remain safe. */
export async function applyOfficeRoomCommands(params: OfficeSnapshotStoreParams & { expectedSeq: number; commands: OfficeCommand[] }): Promise<StoredOfficeSnapshot | 'conflict'> {
  const current = await storeOfficeSnapshot(params)
  const ids = officeCommandIds(params.ydoc)
  if (new Set(params.commands.map(command => command.commandId)).size !== params.commands.length) return 'conflict'
  const existing = params.commands.filter(command => ids.includes(command.commandId))
  if (existing.length) return existing.length === params.commands.length && existing.every(command => officeCommandMatches(params.ydoc, command)) ? current : 'conflict'
  if (!params.commands.length) return current
  if (current.seq !== params.expectedSeq || params.commands.some(command => current.baseVersion !== command.baseVersion || command.artifactId !== params.artifactId)) return 'conflict'
  await params.beforeMerge?.()
  const staged = new Y.Doc()
  try {
    Y.applyUpdate(staged, encodeOfficeState(params.ydoc))
    for (const command of params.commands) appendOfficeCommand(staged, command)
    if (!preflightOfficeCandidate(yDocToSnapshot(staged)).ok) return 'conflict'
    // No await between staging and publication: include every received edit,
    // and never broadcast a candidate that the persistence guard will reject.
    Y.applyUpdate(params.ydoc, encodeOfficeState(staged), 'office-rest-command')
  } catch { return 'conflict' }
  finally { staged.destroy() }
  return storeOfficeSnapshot(params)
}

/** Receipt lookup never opens/disconnects a writer connection or persists state. */
export async function readOfficeSuggestionStatus(params: {
  artifactId: string
  suggestionId: string
  liveDocument: () => Y.Doc | undefined
  query: SysQuery
}): Promise<boolean> {
  const live = params.liveDocument()
  if (live) return documentSuggestionWasApplied(live, params.suggestionId)
  const loaded = await loadOfficeUpdate(params)
  // A live document may have appeared while the durable read was in flight.
  const current = params.liveDocument()
  if (current) return documentSuggestionWasApplied(current, params.suggestionId)
  if (!loaded) return false
  const restored = new Y.Doc()
  try {
    Y.applyUpdate(restored, loaded.update)
    return documentSuggestionWasApplied(restored, params.suggestionId)
  } finally { restored.destroy() }
}
