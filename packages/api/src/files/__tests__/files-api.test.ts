import { randomUUID } from 'node:crypto'
import { runWithAgentAccess } from '../../db/agent-access-context.js'
import { createAuthorityLease, runWithAuthorityLease } from '../../context-scope/authority-lease.js'
import { WorkspaceAccessError } from '../../workspace-access/policy.js'
import { pinAccessCeiling } from '@use-brian/agent-runtime/security/access-ceiling.js'
import { DerivedScopeError } from '@use-brian/agent-runtime/security/derived-scope.js'
import { describe, it, expect, vi } from 'vitest'
import { Writable } from 'node:stream'
import {
  createFilesApi,
  DEFAULT_MAX_BYTES_PER_WORKSPACE,
  STORAGE_LIMIT_BYTES_BY_PLAN,
  storageLimitBytesForPlan,
  type FilesClientResolver,
} from '../files-api.js'
import { parseStorageBucket } from '../gcs-client.js'
import type { GcsFilesClient } from '../gcs-client.js'
import type {
  WorkspaceFile,
  WorkspaceFileCreateInput,
  WorkspaceFileIndexRow,
  WorkspaceFileMetaPatch,
  WorkspaceFilesStore,
} from '@use-brian/core/workspace-files/types.js'
import type { WorkspaceAuditStore } from '../../db/workspace-audit-store.js'

function makeFakeGcs(): GcsFilesClient & { blobs: Map<string, Buffer>; mimes: Map<string, string> } {
  const blobs = new Map<string, Buffer>()
  const mimes = new Map<string, string>()
  return {
    blobs,
    mimes,
    async writeBlob(key, bytes, metadata) {
      blobs.set(key, bytes)
      mimes.set(key, metadata.mime)
    },
    async appendBlob(key, bytes) {
      const existing = blobs.get(key)
      if (!existing) throw new Error(`gcs fake: missing key ${key}`)
      blobs.set(key, Buffer.concat([existing, bytes]))
    },
    async readBlob(key) {
      const b = blobs.get(key)
      if (!b) return null
      const mime = mimes.get(key) ?? 'application/octet-stream'
      return { bytes: b, mime, metadata: { workspaceId: '', mime } }
    },
    async statBlob(key) {
      const b = blobs.get(key)
      if (!b) return null
      return { sizeBytes: b.length, mime: mimes.get(key) ?? 'application/octet-stream', updatedAt: null }
    },
    async deleteBlob(key) {
      blobs.delete(key)
      mimes.delete(key)
    },
    async signedReadUrl(key) {
      return `https://signed.example/${key}`
    },
    async signedWriteUrl(key) {
      return `https://signed.example/${key}?upload=1`
    },
    writeStream(key, opts) {
      const chunks: Buffer[] = []
      return new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk))
          cb()
        },
        final(cb) {
          blobs.set(key, Buffer.concat(chunks))
          mimes.set(key, opts.mime)
          cb()
        },
      })
    },
  }
}

function makeFakeStore(): WorkspaceFilesStore & { rows: Map<string, WorkspaceFile> } {
  const rows = new Map<string, WorkspaceFile>()
  return {
    rows,
    async create(_userId, input: WorkspaceFileCreateInput) {
      for (const r of rows.values()) {
        if (r.workspaceId === input.workspaceId && r.path === input.path && !r.validTo) {
          // Shaped like the real pg error — `code` is what the API classifies
          // on, so a fake that omits it would test a violation that can't happen.
          const dupe = Object.assign(
            new Error('duplicate key value violates unique constraint "uq_workspace_files_current_path"'),
            { code: '23505' },
          )
          throw dupe
        }
      }
      const id = input.id ?? `wf-${rows.size + 1}`
      const now = new Date()
      const row: WorkspaceFile = {
        id,
        scopeVersion: '1',
        compartments: input.compartments ?? [], projectIds: input.projectIds ?? [],
        workspaceId: input.workspaceId,
        path: input.path,
        parentPath: input.parentPath,
        name: input.name,
        title: input.title ?? null,
        summary: input.summary ?? null,
        mime: input.mime,
        sizeBytes: input.sizeBytes,
        tags: input.tags ?? [],
        relatedIds: input.relatedIds ?? [],
        storageUri: input.storageUri,
        sensitivity: input.sensitivity ?? 'internal',
        metadata: input.metadata ?? {},
        userId: input.userId ?? null,
        assistantId: input.assistantId ?? null,
        source: input.source ?? 'user',
        sourceEpisodeId: input.sourceEpisodeId ?? null,
        verifiedByUserId: null,
        verifiedAt: null,
        validFrom: now,
        validTo: null,
        supersededBy: null,
        retractedAt: null,
        retractedReason: null,
        retractedBy: null,
        createdByUserId: input.createdByUserId ?? null,
        createdByAssistantId: input.createdByAssistantId ?? null,
        createdAt: now,
        updatedAt: now,
      }
      rows.set(id, row)
      return row
    },
    async getById(ctx, id) {
      const r = rows.get(id)
      return r && r.workspaceId === ctx.workspaceId && !r.validTo ? r : null
    },
    async getByPath(ctx, path) {
      for (const r of rows.values()) {
        if (r.workspaceId === ctx.workspaceId && r.path === path && !r.validTo) return r
      }
      return null
    },
    async updateMeta(_userId, workspaceId, id, patch: WorkspaceFileMetaPatch) {
      const r = rows.get(id)
      if (!r || r.workspaceId !== workspaceId) return null
      if (patch.title !== undefined) r.title = patch.title
      if (patch.summary !== undefined) r.summary = patch.summary
      if (patch.tags !== undefined) r.tags = patch.tags
      if (patch.relatedIds !== undefined) r.relatedIds = patch.relatedIds
      if (patch.sensitivity !== undefined) r.sensitivity = patch.sensitivity
      r.updatedAt = new Date()
      return r
    },
    async updateSize(_userId, workspaceId, id, sizeBytes) {
      const r = rows.get(id)
      if (!r || r.workspaceId !== workspaceId) return null
      r.sizeBytes = sizeBytes
      r.updatedAt = new Date()
      return r
    },
    async delete(_userId, workspaceId, id) {
      const r = rows.get(id)
      if (!r || r.workspaceId !== workspaceId) return false
      rows.delete(id)
      return true
    },
    async listByPath() { return [] as WorkspaceFileIndexRow[] },
    async searchByText() { return [] as WorkspaceFileIndexRow[] },
    async listIndexRanked() { return [] as WorkspaceFileIndexRow[] },
    async sumSizeBytes(ctx) {
      let sum = 0
      for (const r of rows.values()) {
        if (r.workspaceId === ctx.workspaceId) sum += r.sizeBytes
      }
      return sum
    },
    async supersede(_userId, workspaceId, id, patch) {
      const old = rows.get(id)
      if (!old || old.workspaceId !== workspaceId || old.validTo || old.scopeVersion !== patch.expectedScopeVersion) return null
      const successor = { ...structuredClone(old), id: randomUUID(), storageUri: patch.storageUri,
        sizeBytes: patch.sizeBytes, scopeVersion: '1', sensitivity: patch.sensitivity ?? old.sensitivity,
        compartments: [...new Set([...(old.compartments ?? []), ...(patch.compartments ?? [])])],
        projectIds: [...new Set([...(old.projectIds ?? []), ...(patch.projectIds ?? [])])] }
      old.validTo = new Date(); old.supersededBy = successor.id
      rows.set(successor.id, successor)
      return successor
    },
    async getHistory() { return [] },
    async retractByStorageBucketSystem(workspaceId, bucket, scheme, _reason) {
      let n = 0
      for (const r of rows.values()) {
        if (r.workspaceId === workspaceId && r.storageUri.startsWith(`${scheme}://${bucket}/`) && !r.retractedAt) {
          r.retractedAt = new Date()
          r.validTo = new Date()
          n++
        }
      }
      return n
    },
  }
}

function makeFakeAudit(): WorkspaceAuditStore & { events: Array<{ eventType: string; subjectId: string | null; details: Record<string, unknown> }> } {
  const events: Array<{ eventType: string; subjectId: string | null; details: Record<string, unknown> }> = []
  return {
    events,
    async append(params) {
      events.push({
        eventType: params.eventType,
        subjectId: params.subjectId ?? null,
        details: params.details ?? {},
      })
    },
    async list() { return [] },
  }
}

const ctx = { workspaceId: 'workspace_1', userId: 'user_1', assistantId: 'assistant_1' }

describe('[COMP:files/api] createFilesApi.write', () => {
  it('keeps assistants out of the public website media library but lets the person-scoped media route write it', async () => {
    const gcs = makeFakeGcs()
    const api = createFilesApi({ gcs, store: makeFakeStore(), auditStore: makeFakeAudit(), bucket: 'b' })
    const path = '/doc/website-media/x-photo.png'
    const blocked = await api.writeBytes(ctx, { path, bytes: Buffer.from('png'), mime: 'image/png' })
    expect(blocked).toMatchObject({ ok: false, error: { kind: 'read_only' } })
    expect(gcs.blobs.size).toBe(0)
    const person = { ...ctx, assistantId: null }
    const written = await api.writeBytes(person, { path, bytes: Buffer.from('png'), mime: 'image/png' })
    expect(written.ok).toBe(true)
    expect(await api.delete(ctx, path)).toMatchObject({ ok: false, error: { kind: 'read_only' } })
    expect(await api.setMeta(ctx, path, { title: 'renamed' })).toMatchObject({ ok: false, error: { kind: 'read_only' } })
    expect((await api.write(ctx, { path: '/doc/website-media-notes.md', content: 'not the library' })).ok).toBe(true)
  })

  it('writes blob, inserts row, emits audit', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const audit = makeFakeAudit()
    const api = createFilesApi({ gcs, store, auditStore: audit, bucket: 'sidanclaw-files-test' })
    const result = await api.write(ctx, { path: '/notes.md', content: 'hello world' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(gcs.blobs.size).toBe(1)
    const blob = [...gcs.blobs.values()][0]
    expect(blob.toString('utf-8')).toBe('hello world')
    expect(store.rows.size).toBe(1)
    expect(audit.events).toHaveLength(1)
    expect(audit.events[0].eventType).toBe('file.created')
    expect(audit.events[0].details).toMatchObject({ path: '/notes.md', mime: 'text/markdown', size_bytes: 11 })
  })

  it('rejects duplicate path with conflict', async () => {
    const api = createFilesApi({
      gcs: makeFakeGcs(),
      store: makeFakeStore(),
      auditStore: makeFakeAudit(),
      bucket: 'b',
    })
    await api.write(ctx, { path: '/x.md', content: '1' })
    const second = await api.write(ctx, { path: '/x.md', content: '2' })
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.error.kind).toBe('conflict')
    }
  })

  it('rejects when quota would be exceeded', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    // Pre-fill store with bytes near the cap.
    await store.create('user_1', {
      workspaceId: ctx.workspaceId,
      path: '/big.bin',
      parentPath: '/',
      name: 'big.bin',
      mime: 'application/octet-stream',
      sizeBytes: DEFAULT_MAX_BYTES_PER_WORKSPACE - 10,
      storageUri: 'gs://b/k',
    })
    const api = createFilesApi({ gcs, store, auditStore: makeFakeAudit(), bucket: 'b' })
    const result = await api.write(ctx, { path: '/over.md', content: 'this is more than ten bytes' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.kind).toBe('quota_exceeded')
    }
    // No blob should have been written.
    expect(gcs.blobs.size).toBe(0)
  })

  it('rolls back a staged object after a definite DB constraint refusal', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const originalCreate = store.create.bind(store)
    store.create = vi.fn(async () => {
      throw Object.assign(new Error('simulated DB failure'), { code: '23514' })
    }) as typeof store.create

    const api = createFilesApi({ gcs, store, auditStore: makeFakeAudit(), bucket: 'b' })
    await expect(api.write(ctx, { path: '/r.md', content: 'data' })).rejects.toThrow('simulated DB failure')
    expect(gcs.blobs.size).toBe(0)
    expect(originalCreate).toBeDefined()
  })

  it('maps an insert-time unique violation to conflict, not a bare throw', async () => {
    // The `getByPath` gate is a CURRENT-version, access-scoped read; the DB
    // constraint is neither. A row the caller cannot see — one that left the
    // current window between the check and the insert, or one above their
    // clearance — passes the gate and still collides at INSERT. That has to
    // answer `conflict` (which the surface can explain) rather than a 500.
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    store.create = vi.fn(async () => {
      throw Object.assign(
        new Error('duplicate key value violates unique constraint "uq_workspace_files_current_path"'),
        { code: '23505' },
      )
    }) as typeof store.create

    const api = createFilesApi({ gcs, store, auditStore: makeFakeAudit(), bucket: 'b' })
    const result = await api.write(ctx, { path: '/hidden.md', content: 'data' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.kind).toBe('conflict')
    }
    // Blob rollback still runs — the bytes must not outlive the failed insert.
    expect(gcs.blobs.size).toBe(0)
  })
})

describe('[COMP:files/api] createFilesApi.writeBytes', () => {
  it('marks protected Office anchors noIndex at insertion, leaving ordinary files unchanged', async () => {
    const store=makeFakeStore(), gcs=makeFakeGcs()
    const api=createFilesApi({gcs,store,auditStore:makeFakeAudit(),bucket:'b'})
    for(const prefix of ['/office/anchors/10000000-0000-4000-8000-000000000001','/ordinary']) {
      const saved=await api.writeBytes(ctx,{path:`${prefix}/snapshot.json`,bytes:new Uint8Array([1]),mime:'application/json',sensitivity:'public'})
      expect(saved.ok).toBe(true)
      if(saved.ok)expect(saved.value.metadata.noIndex).toBe(prefix.startsWith('/office/anchors/')?true:undefined)
    }
  })

  it('stores raw binary bytes verbatim with the given mime', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const audit = makeFakeAudit()
    const api = createFilesApi({ gcs, store, auditStore: audit, bucket: 'b' })

    // Bytes that are NOT valid UTF-8 — a utf-8 round-trip (the `write` path)
    // would corrupt these. JPEG SOI + a high byte.
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00])
    const result = await api.writeBytes(ctx, {
      path: '/uploads/photo.jpg',
      bytes,
      mime: 'image/jpeg',
      title: 'Photo',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.mime).toBe('image/jpeg')
    expect(result.value.sizeBytes).toBe(5)
    const blob = [...gcs.blobs.values()][0]
    expect([...blob]).toEqual([0xff, 0xd8, 0xff, 0xe0, 0x00]) // byte-exact, not re-encoded
    expect(audit.events.find((e) => e.eventType === 'file.created')).toBeTruthy()
  })

  it('rejects a duplicate path with conflict (no overwrite)', async () => {
    const api = createFilesApi({
      gcs: makeFakeGcs(),
      store: makeFakeStore(),
      auditStore: makeFakeAudit(),
      bucket: 'b',
    })
    await api.writeBytes(ctx, { path: '/u/a.png', bytes: new Uint8Array([1]), mime: 'image/png' })
    const second = await api.writeBytes(ctx, { path: '/u/a.png', bytes: new Uint8Array([2]), mime: 'image/png' })
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.error.kind).toBe('conflict')
  })
})

describe('[COMP:files/api] createFilesApi.append', () => {
  it('publishes a successor and preserves historical bytes', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const audit = makeFakeAudit()
    const api = createFilesApi({ gcs, store, auditStore: audit, bucket: 'b' })
    await api.write(ctx, { path: '/log.md', content: 'one\n' })
    const result = await api.append(ctx, '/log.md', 'two\n')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.sizeBytes).toBe(8)
    expect([...gcs.blobs.values()].map(blob => blob.toString('utf-8'))).toEqual(['one\n', 'one\ntwo\n'])
    const previous = [...store.rows.values()].find(row => row.validTo)!
    expect(previous.supersededBy).toBe(result.value.id)
    expect(previous.id).not.toBe(result.value.id)
    expect(audit.events.find((e) => e.eventType === 'file.appended')).toBeTruthy()
  })

  it('not_found when path does not exist', async () => {
    const api = createFilesApi({
      gcs: makeFakeGcs(),
      store: makeFakeStore(),
      auditStore: makeFakeAudit(),
      bucket: 'b',
    })
    const result = await api.append(ctx, '/missing.md', 'x')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.kind).toBe('not_found')
  })
})

describe('[COMP:files/api] createFilesApi.read', () => {
  it('returns content + entry', async () => {
    const api = createFilesApi({
      gcs: makeFakeGcs(),
      store: makeFakeStore(),
      auditStore: makeFakeAudit(),
      bucket: 'b',
    })
    await api.write(ctx, { path: '/r.md', content: 'payload' })
    const result = await api.read(ctx, '/r.md')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.content).toBe('payload')
    expect(result.value.file.path).toBe('/r.md')
  })

  it('returns not_found when row missing', async () => {
    const api = createFilesApi({
      gcs: makeFakeGcs(),
      store: makeFakeStore(),
      auditStore: makeFakeAudit(),
      bucket: 'b',
    })
    const result = await api.read(ctx, '/nope.md')
    expect(result.ok).toBe(false)
  })
})

describe('[COMP:files/api] createFilesApi.stat', () => {
  it('returns the row without touching the blob layer', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const api = createFilesApi({ gcs, store, auditStore: makeFakeAudit(), bucket: 'b' })
    await api.write(ctx, { path: '/s.md', content: 'payload' })

    // Blow away the blob — stat must still succeed (metadata only).
    gcs.blobs.clear()
    const result = await api.stat(ctx, '/s.md')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.path).toBe('/s.md')
    expect(result.value.sizeBytes).toBe(Buffer.byteLength('payload'))
  })

  it('returns not_found when row missing', async () => {
    const api = createFilesApi({
      gcs: makeFakeGcs(),
      store: makeFakeStore(),
      auditStore: makeFakeAudit(),
      bucket: 'b',
    })
    const result = await api.stat(ctx, '/nope.md')
    expect(result.ok).toBe(false)
  })
})

describe('[COMP:files/api] createFilesApi.readBytes', () => {
  it('returns the raw bytes verbatim (binary-safe, no UTF-8 decode)', async () => {
    const api = createFilesApi({
      gcs: makeFakeGcs(),
      store: makeFakeStore(),
      auditStore: makeFakeAudit(),
      bucket: 'b',
    })
    // Bytes that do NOT round-trip through a UTF-8 decode (0xFF is invalid).
    const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0x01])
    await api.writeBytes(ctx, { path: '/img.png', bytes: original, mime: 'image/png' })

    const result = await api.readBytes(ctx, '/img.png')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(Buffer.from(result.value.bytes).equals(original)).toBe(true)
    expect(result.value.file.mime).toBe('image/png')
  })

  it('returns not_found when the blob is missing (orphaned row)', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const api = createFilesApi({ gcs, store, auditStore: makeFakeAudit(), bucket: 'b' })
    await api.write(ctx, { path: '/orphan.md', content: 'x' })
    gcs.blobs.clear()
    const result = await api.readBytes(ctx, '/orphan.md')
    expect(result.ok).toBe(false)
  })
})

describe('[COMP:files/api] createFilesApi.delete', () => {
  it('removes blob and row, emits audit', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const audit = makeFakeAudit()
    const api = createFilesApi({ gcs, store, auditStore: audit, bucket: 'b' })
    await api.write(ctx, { path: '/d.md', content: 'x' })
    const result = await api.delete(ctx, '/d.md')
    expect(result.ok).toBe(true)
    expect(gcs.blobs.size).toBe(0)
    expect(store.rows.size).toBe(0)
    expect(audit.events.find((e) => e.eventType === 'file.deleted')).toBeTruthy()
  })

  it('reads an imported original by relative key and refuses source mutations', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const api = createFilesApi({ gcs, store, auditStore: makeFakeAudit(), bucket: 'local-root' })
    const relativePath = 'existing/research.md'
    await gcs.writeBlob(relativePath, Buffer.from('source bytes'), {
      workspaceId: ctx.workspaceId,
      mime: 'text/markdown',
    })
    await store.create(ctx.userId, {
      id: 'imported-file-id',
      workspaceId: ctx.workspaceId,
      path: '/local/existing/research.md',
      parentPath: '/local/existing',
      name: 'research.md',
      title: 'research.md',
      mime: 'text/markdown',
      sizeBytes: 12,
      storageUri: 'file:///srv/files/existing/research.md',
      createdByUserId: ctx.userId,
      metadata: {
        localDirectory: {
          connectorInstanceId: 'local-instance',
          relativePath,
          fingerprint: '12:1',
          readOnly: true,
        },
      },
    })

    const read = await api.read(ctx, '/local/existing/research.md')
    expect(read.ok && read.value.content).toBe('source bytes')
    const append = await api.append(ctx, '/local/existing/research.md', 'changed')
    expect(append.ok ? null : append.error.kind).toBe('read_only')
    const deleted = await api.delete(ctx, '/local/existing/research.md')
    expect(deleted.ok ? null : deleted.error.kind).toBe('read_only')
    expect(gcs.blobs.get(relativePath)?.toString()).toBe('source bytes')
    expect(store.rows.size).toBe(1)
  })
})

describe('[COMP:files/byo-resolver] per-workspace client routing', () => {
  // Two named buckets behind a single resolver: the workspace's CURRENT
  // target ("byo-bucket") for new writes, and an older "app-bucket" that
  // pre-BYO files still live in. forUri must route by each file's storage_uri.
  function makeRoutingHarness() {
    const appGcs = makeFakeGcs()
    const byoGcs = makeFakeGcs()
    const resolver: FilesClientResolver = {
      async forWorkspace() {
        return { gcs: byoGcs, bucket: 'byo-bucket', byo: true }
      },
      async forUri(_workspaceId, storageUri) {
        return parseStorageBucket(storageUri) === 'byo-bucket' ? byoGcs : appGcs
      },
    }
    return { appGcs, byoGcs, resolver }
  }

  it('writes new files to the workspace forWorkspace() bucket', async () => {
    const { appGcs, byoGcs, resolver } = makeRoutingHarness()
    const api = createFilesApi({ resolver, store: makeFakeStore(), auditStore: makeFakeAudit() })
    const result = await api.write(ctx, { path: '/n.md', content: 'hi' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.storageUri.startsWith('gs://byo-bucket/')).toBe(true)
    expect(byoGcs.blobs.size).toBe(1)
    expect(appGcs.blobs.size).toBe(0)
  })

  it('reads an existing file from the bucket recorded in its storage_uri', async () => {
    const { appGcs, byoGcs, resolver } = makeRoutingHarness()
    const store = makeFakeStore()
    // Simulate a file written BEFORE the BYO switch: bytes in app-bucket, and a
    // matching index row whose storage_uri points there.
    const fileId = 'pre-byo-1'
    await appGcs.writeBlob(`${ctx.workspaceId}/${fileId}`, Buffer.from('legacy'), {
      workspaceId: ctx.workspaceId,
      mime: 'text/plain',
    })
    await store.create('user_1', {
      id: fileId,
      workspaceId: ctx.workspaceId,
      path: '/legacy.md',
      parentPath: '/',
      name: 'legacy.md',
      mime: 'text/plain',
      sizeBytes: 6,
      storageUri: `gs://app-bucket/${ctx.workspaceId}/${fileId}`,
    })
    const api = createFilesApi({ resolver, store, auditStore: makeFakeAudit() })
    const result = await api.read(ctx, '/legacy.md')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.content).toBe('legacy') // came from app-bucket, not byo-bucket
    expect(byoGcs.blobs.size).toBe(0)
  })

  it('maps every plan to its published storage tier and falls back to free', () => {
    const GIB = 1024 * 1024 * 1024
    expect(storageLimitBytesForPlan('free')).toBe(1 * GIB)
    expect(storageLimitBytesForPlan('pro')).toBe(20 * GIB)
    expect(storageLimitBytesForPlan('max_5x')).toBe(100 * GIB)
    expect(storageLimitBytesForPlan('max_10x')).toBe(200 * GIB)
    expect(storageLimitBytesForPlan('enterprise')).toBe(200 * GIB)
    expect(storageLimitBytesForPlan(null)).toBe(DEFAULT_MAX_BYTES_PER_WORKSPACE)
    expect(storageLimitBytesForPlan(undefined)).toBe(DEFAULT_MAX_BYTES_PER_WORKSPACE)
    expect(storageLimitBytesForPlan('not_a_plan')).toBe(DEFAULT_MAX_BYTES_PER_WORKSPACE)
  })

  it('honors the injected plan-derived limit above the free tier', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    // Well past the free 1 GiB cap, comfortably inside max_10x's 200 GB.
    await store.create('user_1', {
      workspaceId: ctx.workspaceId,
      path: '/big.bin',
      parentPath: '/',
      name: 'big.bin',
      mime: 'application/octet-stream',
      sizeBytes: 150 * 1024 * 1024 * 1024,
      storageUri: 'gs://b/k',
    })
    const api = createFilesApi({
      gcs,
      store,
      auditStore: makeFakeAudit(),
      bucket: 'b',
      storageLimitBytesFor: async () => STORAGE_LIMIT_BYTES_BY_PLAN.max_10x,
    })
    const okResult = await api.write(ctx, { path: '/fits.md', content: 'fits on max_10x' })
    expect(okResult.ok).toBe(true)

    const proApi = createFilesApi({
      gcs: makeFakeGcs(),
      store,
      auditStore: makeFakeAudit(),
      bucket: 'b',
      storageLimitBytesFor: async () => STORAGE_LIMIT_BYTES_BY_PLAN.pro,
    })
    const overResult = await proApi.write(ctx, { path: '/over.md', content: 'over on pro' })
    expect(overResult.ok).toBe(false)
    if (!overResult.ok && overResult.error.kind === 'quota_exceeded') {
      expect(overResult.error.limitBytes).toBe(STORAGE_LIMIT_BYTES_BY_PLAN.pro)
    } else {
      expect.fail('expected quota_exceeded carrying the pro limit')
    }
  })

  it('lifts the soft quota when the workspace is on BYO storage', async () => {
    const { resolver } = makeRoutingHarness() // forWorkspace().byo === true
    const store = makeFakeStore()
    await store.create('user_1', {
      workspaceId: ctx.workspaceId,
      path: '/big.bin',
      parentPath: '/',
      name: 'big.bin',
      mime: 'application/octet-stream',
      sizeBytes: DEFAULT_MAX_BYTES_PER_WORKSPACE - 1,
      storageUri: 'gs://byo-bucket/k',
    })
    const api = createFilesApi({ resolver, store, auditStore: makeFakeAudit() })
    const result = await api.write(ctx, { path: '/more.md', content: 'well over one byte' })
    expect(result.ok).toBe(true) // no quota_exceeded — cap lifted under BYO
  })
})

describe('[COMP:files/api] createFilesApi.setMeta', () => {
  it('patches only supplied fields and audits', async () => {
    const audit = makeFakeAudit()
    const api = createFilesApi({
      gcs: makeFakeGcs(),
      store: makeFakeStore(),
      auditStore: audit,
      bucket: 'b',
    })
    await api.write(ctx, { path: '/m.md', content: 'x', title: 'Old' })
    const result = await api.setMeta(ctx, '/m.md', { title: 'New', tags: ['t'] })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.title).toBe('New')
    expect(result.value.tags).toEqual(['t'])
    const event = audit.events.find((e) => e.eventType === 'file.meta_updated')
    expect(event).toBeTruthy()
    expect(event!.details.fields).toEqual(expect.arrayContaining(['title', 'tags']))
  })
})

describe('[COMP:files/api] departmental publication boundaries', () => {
  function fixture() {
    const gcs = makeFakeGcs(), store = makeFakeStore(), audit = makeFakeAudit()
    const api = createFilesApi({ gcs, store, auditStore: audit, bucket: 'fixture-bucket' })
    return { gcs, store, audit, api }
  }

  it('retains a committed create object if the acknowledgement is lost', async () => {
    const f = fixture(), create = f.store.create.bind(f.store)
    f.store.create = async (...args) => { await create(...args); throw new Error('connection lost') }
    await expect(f.api.write(ctx, { path: '/uncertain.txt', content: 'visible bytes' }))
      .rejects.toMatchObject({ code: 'file_publication_uncertain', retrySafe: false })
    expect(f.gcs.blobs.size).toBe(1)
    expect(await f.api.read(ctx, '/uncertain.txt')).toMatchObject({ ok: true, value: { content: 'visible bytes' } })
  })

  it.each(['scope_source_changed', 'scope_evidence_missing', 'scope_workspace_mismatch', 'scope_visibility_incompatible', 'scope_output_not_integrated'] as const)(
    'preserves a typed %s refusal and removes only its unpublished object', async code => {
      const f = fixture(), refusal = new DerivedScopeError(code)
      f.store.create = vi.fn(async () => { throw refusal })
      await expect(f.api.writeBytes(ctx, { path: '/refused.pdf', bytes: new Uint8Array([1, 2]), mime: 'application/pdf' })).rejects.toBe(refusal)
      expect(f.gcs.blobs.size).toBe(0)
      expect(f.store.rows.size).toBe(0)
      expect(f.audit.events).toEqual([])
    },
  )

  it.each(['scope_source_changed', 'scope_evidence_missing', 'scope_workspace_mismatch', 'scope_visibility_incompatible', 'scope_output_not_integrated'] as const)(
    'recognizes an exact native P0001 %s refusal without publishing or retaining staged bytes', async code => {
      const f = fixture()
      f.store.create = vi.fn(async () => { throw Object.assign(new Error(code), { code: 'P0001' }) })
      await expect(f.api.write(ctx, { path: '/native-refusal.txt', content: 'unpublished' }))
        .rejects.toMatchObject({ name: 'DerivedScopeError', code })
      expect(f.gcs.blobs.size).toBe(0)
      expect(f.store.rows.size).toBe(0)
      expect(f.audit.events).toEqual([])
    },
  )

  it('maps a native P0001 scope permission refusal to the supported recovery result', async () => {
    const f = fixture()
    f.store.create = vi.fn(async () => { throw Object.assign(new Error('scope_operation_denied'), { code: 'P0001' }) })
    expect(await f.api.write(ctx, { path: '/native-scope.txt', content: 'unpublished' }))
      .toMatchObject({ ok: false, error: { kind: 'read_only', reason: 'scope' } })
    expect(f.gcs.blobs.size).toBe(0)
    expect(f.audit.events).toEqual([])
  })

  it.each([
    ['page_ancestry_unavailable', 'scope_source_changed'],
    ['page_derivation_output_not_integrated', 'scope_output_not_integrated'],
  ])('preserves the native %s page refusal as %s', async (message, code) => {
    const f = fixture()
    f.store.create = vi.fn(async () => { throw Object.assign(new Error(message), { code: 'P0001' }) })
    await expect(f.api.write(ctx, { path: '/page-refusal.txt', content: 'unpublished' })).rejects.toMatchObject({ name: 'DerivedScopeError', code })
    expect(f.gcs.blobs.size).toBe(0)
    expect(f.audit.events).toEqual([])
  })

  it('preserves an explicit typed admission refusal without claiming an uncertain commit', async () => {
    const f = fixture(), refusal = new WorkspaceAccessError('context_selection_required', 409)
    f.store.create = vi.fn(async () => { throw refusal })
    await expect(f.api.write(ctx, { path: '/admission-refusal.txt', content: 'unpublished' })).rejects.toBe(refusal)
    expect(f.gcs.blobs.size).toBe(0)
    expect(f.audit.events).toEqual([])
  })

  it.each([
    new Error('scope_source_changed'),
    Object.assign(new Error('scope_source_changed: unexpected detail'), { code: 'P0001' }),
    Object.assign(new Error('unknown publication outcome'), { code: 'P0001' }),
  ])('retains bytes for an unrecognized publication outcome (%s)', async error => {
    const f = fixture()
    f.store.create = vi.fn(async () => { throw error })
    await expect(f.api.write(ctx, { path: '/unknown.txt', content: 'possibly published' }))
      .rejects.toMatchObject({ code: 'file_publication_uncertain', retrySafe: false })
    expect(f.gcs.blobs.size).toBe(1)
    expect(f.audit.events).toEqual([])
  })

  it('retains committed bytes when current authority changes after the canonical write', async () => {
    const f = fixture(), create = f.store.create.bind(f.store)
    const starting = pinAccessCeiling({ ...ctx, assistantKind: 'primary', clearance: 'confidential', compartments: null, mutationCompartments: null, projectIds: null })
    let current: typeof starting | null = starting
    const lease = createAuthorityLease(starting, async () => current)
    f.store.create = async (...args) => { const row = await create(...args); current = null; return row }
    await expect(runWithAuthorityLease(lease, () => f.api.write(ctx, { path: '/late-authority.txt', content: 'committed bytes' })))
      .rejects.toMatchObject({ code: 'file_publication_uncertain', retrySafe: false })
    expect(f.store.rows.size).toBe(1)
    expect(f.gcs.blobs.size).toBe(1)
    expect(f.audit.events).toEqual([])
  })

  it.each(['append', 'setMeta', 'delete'] as const)('refuses read-only %s before bytes or metadata change', async operation => {
    const f = fixture()
    await f.api.write({ ...ctx, writeCompartments: ['product'] }, { path: '/protected.txt', content: 'original' })
    const limited = { ...ctx, compartments: ['product'], mutationCompartments: [] }
    const mutate = () => operation === 'append' ? f.api.append(limited, '/protected.txt', 'secret')
      : operation === 'setMeta' ? f.api.setMeta(limited, '/protected.txt', { title: 'Changed' })
      : f.api.delete(limited, '/protected.txt')
    expect(await mutate()).toMatchObject({ ok: false, error: { kind: 'read_only' } })
    expect([...f.gcs.blobs.values()].map(value => value.toString())).toEqual(['original'])
    expect(f.store.rows.size).toBe(1)
    expect([...f.store.rows.values()][0].title).toBeNull()
    expect(f.audit.events.map(event => event.eventType)).toEqual(['file.created'])
  })

  it('refuses an out-of-scope create and inherited append before blob writes', async () => {
    const f = fixture()
    await f.api.write(ctx, { path: '/general.txt', content: 'original' })
    const limited = { ...ctx, compartments: ['product'], mutationCompartments: [], writeCompartments: ['product'] }
    expect(await f.api.write(limited, { path: '/denied.txt', content: 'secret' })).toMatchObject({ ok: false, error: { kind: 'read_only' } })
    expect(await f.api.append(limited, '/general.txt', 'secret')).toMatchObject({ ok: false, error: { kind: 'read_only' } })
    expect([...f.gcs.blobs.values()].map(value => value.toString())).toEqual(['original'])
  })

  it('intersects a reconstructed broad Files context with the active caller', async () => {
    const f = fixture()
    await f.api.write({ ...ctx, writeCompartments: ['product'] }, { path: '/protected.txt', content: 'original' })
    await runWithAgentAccess({ ...ctx, clearance: 'confidential', compartments: ['product'], mutationCompartments: [], projectIds: null }, async () => {
      expect(await f.api.append({ ...ctx, compartments: null, mutationCompartments: null }, '/protected.txt', 'changed'))
        .toMatchObject({ ok: false, error: { kind: 'read_only' } })
    })
    expect([...f.gcs.blobs.values()].map(value => value.toString())).toEqual(['original'])
  })

  it('refuses a requested downgrade before changing metadata or writing a success audit',async()=>{
    const f=fixture()
    await f.api.write(ctx,{path:'/protected.txt',content:'original',sensitivity:'confidential'})
    expect(await f.api.setMeta(ctx,'/protected.txt',{title:'Refused',sensitivity:'internal'}))
      .toMatchObject({ok:false,error:{kind:'read_only',reason:'release_required'}})
    expect(f.audit.events.map(event=>event.eventType)).toEqual(['file.created'])
    expect(await f.api.stat(ctx,'/protected.txt')).toMatchObject({ok:true,value:{sensitivity:'confidential',title:null}})
  })

  it('surfaces a release refusal when the source floor changes after its metadata read',async()=>{
    const f=fixture()
    await f.api.write(ctx,{path:'/changed.txt',content:'original'})
    f.store.updateMeta=vi.fn(async()=>{throw Object.assign(new Error('Audited release required'),{code:'scope_declassification_required'})})
    expect(await f.api.setMeta(ctx,'/changed.txt',{title:'Refused'})).toMatchObject({ok:false,error:{kind:'read_only',reason:'release_required'}})
    expect(f.audit.events.map(event=>event.eventType)).toEqual(['file.created'])
  })

  it('explains a canonical creation scope refusal and removes only the unpublished blob',async()=>{
    const f=fixture()
    f.store.create=vi.fn(async()=>{throw Object.assign(new Error('Department denied'),{code:'scope_operation_denied'})})
    expect(await f.api.write(ctx,{path:'/refused.txt',content:'unpublished'})).toMatchObject({ok:false,error:{kind:'read_only',reason:'scope'}})
    expect(f.gcs.blobs.size).toBe(0)
    expect(f.audit.events).toEqual([])
  })

  it('removes only the unpublished candidate after a confirmed version conflict', async () => {
    const f = fixture()
    await f.api.write(ctx, { path: '/race.txt', content: 'original' })
    f.store.supersede = vi.fn(async () => null)
    expect(await f.api.append(ctx, '/race.txt', 'new')).toMatchObject({ ok: false, error: { kind: 'conflict' } })
    expect([...f.gcs.blobs.values()].map(value => value.toString())).toEqual(['original'])
    expect(f.audit.events.map(event => event.eventType)).toEqual(['file.created'])
  })

  it('retains both objects if a successful supersession loses its acknowledgement', async () => {
    const f = fixture()
    await f.api.write(ctx, { path: '/uncertain.txt', content: 'original' })
    const supersede = f.store.supersede.bind(f.store)
    f.store.supersede = async (...args) => { await supersede(...args); throw new Error('connection lost') }
    await expect(f.api.append(ctx, '/uncertain.txt', ' new')).rejects.toMatchObject({ code: 'file_publication_uncertain', retrySafe: false })
    expect([...f.gcs.blobs.values()].map(value => value.toString())).toEqual(['original', 'original new'])
    expect(await f.api.read(ctx, '/uncertain.txt')).toMatchObject({ ok: true, value: { content: 'original new' } })
  })

  it('retains prior bytes when candidate upload fails', async () => {
    const f = fixture()
    await f.api.write(ctx, { path: '/failed.txt', content: 'original' })
    f.gcs.writeBlob = vi.fn(async () => { throw new Error('storage unavailable') })
    await expect(f.api.append(ctx, '/failed.txt', 'new')).rejects.toThrow('storage unavailable')
    expect(await f.api.read(ctx, '/failed.txt')).toMatchObject({ ok: true, value: { content: 'original' } })
    expect(f.store.rows.size).toBe(1)
  })

  it('rechecks authority after source I/O and before the candidate upload', async () => {
    const f = fixture()
    await f.api.write(ctx, { path: '/revoked.txt', content: 'original' })
    const starting = pinAccessCeiling({ ...ctx, assistantKind: 'primary', clearance: 'confidential', compartments: null, mutationCompartments: null, projectIds: null })
    let current: typeof starting | null = starting
    const lease = createAuthorityLease(starting, async () => current)
    const read = f.gcs.readBlob.bind(f.gcs)
    f.gcs.readBlob = async key => { const blob = await read(key); current = null; return blob }
    await expect(runWithAuthorityLease(lease, () => f.api.append(ctx, '/revoked.txt', 'new'))).rejects.toMatchObject({ reason: 'authority_changed' })
    expect([...f.gcs.blobs.values()].map(value => value.toString())).toEqual(['original'])
    expect(f.store.rows.size).toBe(1)
  })

  it('publishes inherited sensitivity and requirements while keeping predecessor bytes', async () => {
    const f = fixture()
    await f.api.write(ctx, { path: '/scope.txt', content: 'original', sensitivity: 'public' })
    const result = await f.api.append({ ...ctx, compartments: ['product'], mutationCompartments: ['product'],
      writeCompartments: ['product'], writeSensitivity: 'confidential' }, '/scope.txt', ' restricted')
    expect(result).toMatchObject({ ok: true, value: { sensitivity: 'confidential', compartments: ['product'] } })
    const old = [...f.store.rows.values()].find(row => row.validTo)!
    expect(old.sensitivity).toBe('public')
    expect(old.compartments).toEqual([])
    expect([...f.gcs.blobs.values()].map(value => value.toString())).toEqual(['original', 'original restricted'])
  })
})


describe('[COMP:files/api] current authority after storage I/O', () => {
  it.each(['read','readBytes'] as const)('rechecks the execution lease before returning %s content', async method => {
    const store=makeFakeStore(),gcs=makeFakeGcs(),api=createFilesApi({store,gcs,bucket:'fixture',auditStore:makeFakeAudit()})
    await api.write(ctx,{path:'/guarded.txt',content:'restricted'})
    const starting=pinAccessCeiling({...ctx,assistantKind:'primary',clearance:'confidential',compartments:null,mutationCompartments:null,projectIds:null})
    let current:typeof starting|null=starting
    const lease=createAuthorityLease(starting,async()=>current),read=gcs.readBlob.bind(gcs)
    gcs.readBlob=async key=>{const blob=await read(key);current=null;return blob}
    await expect(runWithAuthorityLease(lease,()=>api[method](ctx,'/guarded.txt'))).rejects.toMatchObject({reason:'authority_changed'})
  })
  it.each(['revision','storage','retraction'] as const)('withholds bytes after a %s change even when an adapter mutates in place', async change => {
    const store=makeFakeStore(),gcs=makeFakeGcs(),api=createFilesApi({store,gcs,bucket:'fixture',auditStore:makeFakeAudit()})
    await api.write(ctx,{path:'/guarded.txt',content:'restricted'})
    const read=gcs.readBlob.bind(gcs)
    gcs.readBlob=async key=>{const blob=await read(key);const row=[...store.rows.values()][0];if(change==='revision')row.scopeVersion='2';else if(change==='storage')row.storageUri='gs://fixture/replaced';else row.retractedAt=new Date();return blob}
    expect(await api.readBytes(ctx,'/guarded.txt')).toMatchObject({ok:false,error:{kind:'not_found'}})
  })
})

describe('[COMP:files/upload-identity] upload reuse orchestration', () => {
  it('reuses before quota and storage I/O, preserving the original path and attribution', async () => {
    const store = makeFakeStore(), gcs = makeFakeGcs(), audit = makeFakeAudit()
    const original = await store.create(ctx.userId, {
      workspaceId: ctx.workspaceId, path: '/doc/original.pdf', parentPath: '/doc', name: 'original.pdf',
      mime: 'application/pdf', sizeBytes: 3, storageUri: 'gs://b/original', createdByUserId: ctx.userId,
    })
    store.findReusableUpload = vi.fn(async () => original)
    const api = createFilesApi({ gcs, store, auditStore: audit, bucket: 'b', storageLimitBytesFor: async () => 0 })
    const result = await api.writeBytes(ctx, { path: '/uploads/original.pdf', bytes: Buffer.from('pdf'), mime: 'application/pdf', reusableUploadName: 'original.pdf' })
    expect(result).toEqual({ ok: true, value: original })
    expect(store.findReusableUpload).toHaveBeenCalledWith(expect.objectContaining({ userId: ctx.userId }), expect.objectContaining({ uploadIdentity: expect.stringMatching(/^[a-f0-9]{64}$/), sizeBytes: 3 }))
    expect(gcs.blobs.size).toBe(0)
    expect(audit.events).toHaveLength(0)
  })

  it('cleans only its staging object when the serialized writer finds a concurrent winner', async () => {
    const store = makeFakeStore(), gcs = makeFakeGcs(), audit = makeFakeAudit()
    const original = await store.create(ctx.userId, { workspaceId: ctx.workspaceId, path: '/doc/original.pdf', parentPath: '/doc', name: 'original.pdf', mime: 'application/pdf', sizeBytes: 3, storageUri: 'gs://b/original' })
    gcs.blobs.set('original', Buffer.from('pdf'))
    store.findReusableUpload = vi.fn(async () => null)
    store.create = vi.fn(async () => original)
    const api = createFilesApi({ gcs, store, auditStore: audit, bucket: 'b' })
    const result = await api.writeBytes(ctx, { path: '/uploads/original.pdf', bytes: Buffer.from('pdf'), mime: 'application/pdf', reusableUploadName: 'original.pdf' })
    expect(result).toEqual({ ok: true, value: original })
    expect([...gcs.blobs.keys()]).toEqual(['original'])
    expect(audit.events).toHaveLength(0)
  })

  it.each(['conflict','quota'])('rechecks reuse before a concurrent %s refusal', async reason => {
    const store=makeFakeStore(),gcs=makeFakeGcs()
    const original=await store.create(ctx.userId,{workspaceId:ctx.workspaceId,path:'/uploads/notes.pdf',parentPath:'/uploads',name:'notes.pdf',mime:'application/pdf',sizeBytes:3,storageUri:'gs://b/original'})
    store.findReusableUpload=vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(original)
    if(reason==='quota')store.getByPath=vi.fn(async()=>null)
    const api=createFilesApi({gcs,store,bucket:'b',auditStore:makeFakeAudit(),storageLimitBytesFor:async()=>0})
    expect(await api.writeBytes(ctx,{path:'/uploads/notes.pdf',mime:'application/pdf',bytes:Buffer.from('pdf'),reusableUploadName:'notes.pdf'})).toEqual({ok:true,value:original})
    expect(gcs.blobs.size).toBe(0)
    expect(store.findReusableUpload).toHaveBeenCalledTimes(2)
  })

  it('does not reuse authored, session-owned or derived files through an upload hint', async () => {
    const store = makeFakeStore()
    store.findReusableUpload = vi.fn(async () => null)
    const api = createFilesApi({ gcs: makeFakeGcs(), store, auditStore: makeFakeAudit(), bucket: 'b' })
    await api.writeBytes(ctx, { path: '/authored/notes.txt', bytes: Buffer.from('text'), mime: 'text/plain', reusableUploadName: 'notes.txt' })
    expect(store.findReusableUpload).not.toHaveBeenCalled()
  })
})


describe('[COMP:files/api] short-lived exact-head downloads',()=>{
  it('returns a 60-second signed URL without loading bytes into the API process',async()=>{
    const gcs=makeFakeGcs(),store=makeFakeStore(),api=createFilesApi({gcs,store,auditStore:makeFakeAudit(),bucket:'b'})
    const saved=await api.writeBytes(ctx,{path:'/large.bin',bytes:Buffer.from([0,255]),mime:'application/octet-stream'})
    expect(saved.ok).toBe(true)
    const read=vi.spyOn(gcs,'readBlob'),sign=vi.spyOn(gcs,'signedReadUrl')
    const result=await api.download!(ctx,'/large.bin')
    expect(result.ok).toBe(true)
    expect(sign).toHaveBeenCalledWith(expect.any(String), 60, { downloadName: 'large.bin' })
    expect(read).not.toHaveBeenCalled()
    if(result.ok)expect(Date.parse(result.value.expiresAt)-Date.now()).toBeLessThanOrEqual(60_000)
  })
  it('withholds a signed URL if the file head changes while it is being signed',async()=>{
    const gcs=makeFakeGcs(),store=makeFakeStore(),api=createFilesApi({gcs,store,auditStore:makeFakeAudit(),bucket:'b'})
    const saved=await api.writeBytes(ctx,{path:'/changed.bin',bytes:Buffer.from([1]),mime:'application/octet-stream'})
    if(!saved.ok)throw new Error('fixture')
    gcs.signedReadUrl=async()=>{store.rows.get(saved.value.id)!.scopeVersion='2';return 'https://storage.example/temporary'}
    await expect(api.download!(ctx,'/changed.bin')).resolves.toMatchObject({ok:false,error:{kind:'not_found'}})
  })

  it('offers audio on a video file without a recording row and preserves existing audio files', async () => {
    const gcs = makeFakeGcs()
    const sign = vi.spyOn(gcs, 'signedReadUrl').mockResolvedValue('https://storage.example/private-source')
    const prepareAudioDownload = vi.fn(() => ({
      url: 'https://api.example/audio-ticket', expiresAt: '2026-11-02T00:00:00Z', fileName: 'meeting.m4a',
    }))
    const api = createFilesApi({ gcs, store: makeFakeStore(), auditStore: makeFakeAudit(), bucket: 'b', prepareAudioDownload })
    await api.writeBytes(ctx, { path: '/meeting.webm', bytes: Buffer.from('video'), mime: 'video/webm' })
    await api.writeBytes(ctx, { path: '/interview.ogg', bytes: Buffer.from('audio'), mime: 'audio/ogg' })
    await api.writeBytes(ctx, { path: '/notes.txt', bytes: Buffer.from('text'), mime: 'text/plain' })

    await expect(api.download!(ctx, '/meeting.webm', 'audio')).resolves.toMatchObject({
      ok: true, value: { file: { name: 'meeting.webm' }, url: 'https://api.example/audio-ticket', fileName: 'meeting.m4a' },
    })
    expect(sign).toHaveBeenLastCalledWith(expect.any(String), 900)
    expect(prepareAudioDownload).toHaveBeenCalledWith({
      url: 'https://storage.example/private-source', expiresAt: expect.any(String), fileName: 'meeting.webm',
    })
    await expect(api.download!(ctx, '/interview.ogg', 'audio')).resolves.toMatchObject({ ok: true, value: { file: { name: 'interview.ogg' } } })
    expect(sign).toHaveBeenLastCalledWith(expect.any(String), 60, { downloadName: 'interview.ogg' })
    await expect(api.download!(ctx, '/notes.txt', 'audio')).resolves.toEqual({ ok: false, error: { kind: 'audio_export_unsupported' } })
    expect(prepareAudioDownload).toHaveBeenCalledTimes(1)
    expect(sign).toHaveBeenCalledTimes(2)
  })

  it('does not mint an audio grant after the authorized source revision changes', async () => {
    const gcs = makeFakeGcs()
    const store = makeFakeStore()
    const prepareAudioDownload = vi.fn()
    const api = createFilesApi({ gcs, store, auditStore: makeFakeAudit(), bucket: 'b', prepareAudioDownload })
    const saved = await api.writeBytes(ctx, { path: '/meeting.webm', bytes: Buffer.from('video'), mime: 'video/webm' })
    if (!saved.ok) throw new Error('fixture upload failed')
    gcs.signedReadUrl = async () => {
      store.rows.get(saved.value.id)!.scopeVersion = '2'
      return 'https://storage.example/private-source'
    }
    await expect(api.download!(ctx, '/meeting.webm', 'audio')).resolves.toMatchObject({ ok: false, error: { kind: 'not_found' } })
    expect(prepareAudioDownload).not.toHaveBeenCalled()
  })
})
