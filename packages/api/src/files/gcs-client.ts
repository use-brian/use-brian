/**
 * GCS-backed blob storage for the workspace filesystem primitive
 * (company-brain §10, Q3 Phase A).
 *
 * Owns the bytes layer: write/read/delete/append against
 * `gs://<bucket>/<workspace_id>/<file_id>`. The structural / discovery
 * layer (path, title, summary, tags, search_vector) lives in the
 * `workspace_files` table and is the responsibility of
 * `packages/api/src/db/workspace-files-store.ts`. The file API
 * (`files-api.ts`) stitches the two together.
 *
 * Auth: Application Default Credentials by default. On Cloud Run the
 * service account identity is used automatically; for local dev run
 * `gcloud auth application-default login`. No credentials file is read.
 *
 * Bring-your-own storage (BYO): when explicit `credentials` (a customer
 * service-account key) are passed, the client authenticates *as that SA*
 * against the customer's own bucket instead of ADC. This is the only
 * difference between the app-default client and a per-workspace BYO client;
 * the resolver that decides which to build lives in the (closed) overlay —
 * see docs/plans/byo-google-storage.md and docs/architecture/features/files.md.
 *
 * The client is a thin wrapper around the SDK — a `GcsFilesClient`
 * interface lets tests substitute an in-memory fake (see
 * `packages/api/src/files/__tests__/files-api.test.ts`). Never hit a
 * real bucket from tests.
 *
 * The SDK loads on first use (`loadGoogleCloudStorage`), never at module
 * evaluation: the storage-key helpers here are imported on the chat path, and
 * an ordinary turn must not load `@google-cloud/storage` (M4 step 5,
 * docs/plans/oss-chat-m4-runtime-separation-plan.md). `writeStream` stays
 * synchronous by returning a `deferredWritable` whose `final` waits for the
 * real upload stream to finish, so a pipeline still resolves only after GCS
 * has the object.
 */

import type { Bucket, Storage } from '@google-cloud/storage'
import { finished, Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { downloadDisposition } from './file-download.js'

export type GcsObjectMetadata = {
  workspaceId: string
  createdByUserId?: string
  createdByAssistantId?: string
  mime: string
}

export type GcsBlob = {
  bytes: Buffer
  mime: string
  metadata: GcsObjectMetadata
}

/** Object metadata WITHOUT the bytes — see `statBlob`. */
export type GcsBlobStat = {
  sizeBytes: number
  mime: string
  updatedAt: Date | null
  version?: string
}

export type GcsFilesClient = {
  /**
   * Write a blob with workspace-scoped custom metadata. Overwrites any
   * existing object at the same key. The caller is responsible for
   * ordering the GCS write before the DB insert (see `files-api.ts`).
   */
  writeBlob(key: string, bytes: Buffer, metadata: GcsObjectMetadata): Promise<void>

  /**
   * Read-modify-write append. Pulls the existing object, concatenates,
   * writes back. v1 uses a simple round-trip; if append-heavy workloads
   * become real, swap to GCS compose API on a future ticket.
   */
  appendBlob(key: string, bytes: Buffer): Promise<void>

  /** Returns null if the object does not exist (404). */
  readBlob(key: string): Promise<GcsBlob | null>

  /** End is exclusive. A missing or replaced version returns null. */
  readBlobRange?(key: string, version: string, start: number, end: number): Promise<Buffer | null>

  /**
   * Size + content type WITHOUT downloading the object. `readBlob` already
   * fetches this metadata, but only after `file.download()` — unusable for a
   * recording, where the object is hundreds of megabytes and the bytes are
   * deliberately never brought into the process (the whole pipeline streams
   * signed URLs through ffmpeg for exactly this reason).
   *
   * Returns null when the object does not exist.
   */
  statBlob(key: string): Promise<GcsBlobStat | null>

  /** Idempotent — silent no-op on 404. */
  deleteBlob(key: string): Promise<void>

  /** V4 signed read URL. Passing a download name makes the response an attachment. ttlSec defaults to 1h. */
  signedReadUrl(key: string, ttlSec?: number, opts?: { downloadName?: string }): Promise<string>

  /**
   * V4 signed WRITE (PUT) URL for direct-to-GCS upload — the client PUTs the
   * bytes straight to GCS so a large recording (100s of MB) never streams
   * through the API process. ttlSec defaults to 1h. Used by the recording
   * upload flow (recording-to-brain). The PUT request must use the same
   * `contentType` if one is bound here.
   */
  signedWriteUrl(key: string, opts?: { contentType?: string; ttlSec?: number }): Promise<string>

  /**
   * Open a resumable GCS write stream for `key`. Lets a producer (a channel
   * connector relaying inbound media, the pull-by-URL fetcher) pipe bytes
   * straight to GCS without ever buffering the whole object in memory — the
   * space-efficient ingress for large channel media. See
   * docs/plans/channel-media-ingest.md. Pair with `streamUrlToGcs` for the
   * pull case.
   */
  writeStream(key: string, opts: { mime: string; metadata?: GcsObjectMetadata }): Writable

  /**
   * Extra request headers a direct PUT to `signedWriteUrl` must carry. GCS
   * and S3 need none; Azure Blob requires `x-ms-blob-type: BlockBlob`, which a
   * SAS cannot embed. Routes that hand a signed URL to a browser or connector
   * echo this beside the URL (`uploadHeaders`).
   */
  signedWriteHeaders?: Readonly<Record<string, string>>
}

/**
 * A customer service-account key, parsed from the JSON Google hands out.
 * Only `client_email` is named statically; the signing secret and the rest
 * of the key ride along via the index signature and are passed straight to
 * `new Storage({ credentials })` without ever being referenced by name in
 * our code (so the secret is never logged or destructured).
 */
export type GcsServiceAccountCredentials = {
  client_email: string
  project_id?: string
  [k: string]: unknown
}

export type GcsClientOptions = {
  bucket: string
  projectId?: string
  /**
   * Explicit BYO credentials. When omitted, the client uses Application
   * Default Credentials (the app's own service account) — unchanged behavior.
   */
  credentials?: GcsServiceAccountCredentials
}

type GoogleCloudStorageModule = typeof import('@google-cloud/storage')
let storageModule: Promise<GoogleCloudStorageModule> | null = null

/**
 * Load `@google-cloud/storage` once, at first use. A failed load is not
 * cached (the next call retries) and surfaces as an actionable error naming
 * the package, never as a missing object.
 */
export function loadGoogleCloudStorage(): Promise<GoogleCloudStorageModule> {
  storageModule ??= import('@google-cloud/storage').catch((error: unknown) => {
    storageModule = null
    throw new Error(`gcs: the "@google-cloud/storage" package could not be loaded (${error instanceof Error ? error.message : String(error)}); install it in the deploying package or select another storage backend`, { cause: error })
  })
  return storageModule
}

/**
 * A synchronous `Writable` over a destination that opens asynchronously.
 * Writes wait for the destination and forward with its backpressure; `final`
 * ends the destination and completes only when it has finished (for GCS,
 * when the upload is committed); a destination error or open failure
 * destroys this stream with that error.
 */
export function deferredWritable(open: () => Promise<Writable>): Writable {
  let target: Promise<Writable> | null = null
  const ready = (): Promise<Writable> => (target ??= open().then((destination) => {
    destination.once('error', (error) => out.destroy(error))
    return destination
  }))
  const out: Writable = new Writable({
    write(chunk, encoding, callback) {
      ready().then((destination) => { destination.write(chunk, encoding, (error) => callback(error ?? null)) }, callback)
    },
    final(callback) {
      ready().then((destination) => {
        finished(destination, { readable: false }, (error) => callback(error ?? null))
        destination.end()
      }, callback)
    },
    destroy(error, callback) {
      if (target) target.then((destination) => { if (!destination.destroyed) destination.destroy(error ?? undefined) }, () => {})
      callback(error)
    },
  })
  return out
}

export function createGcsFilesClient({ bucket: bucketName, projectId, credentials }: GcsClientOptions): GcsFilesClient {
  const opts: NonNullable<ConstructorParameters<typeof Storage>[0]> = {}
  if (projectId) opts.projectId = projectId
  if (credentials) opts.credentials = credentials as unknown as NonNullable<typeof opts.credentials>
  let bucketPromise: Promise<Bucket> | null = null
  // Built at first use; a failed load or construction is not cached.
  const bucketHandle = (): Promise<Bucket> => (bucketPromise ??= loadGoogleCloudStorage()
    .then(({ Storage: StorageClient }) => new StorageClient(Object.keys(opts).length > 0 ? opts : undefined).bucket(bucketName))
    .catch((error: unknown) => { bucketPromise = null; throw error }))

  return {
    async writeBlob(key, bytes, metadata) {
      const bucket = await bucketHandle()
      await bucket.file(key).save(bytes, {
        contentType: metadata.mime,
        metadata: {
          contentType: metadata.mime,
          metadata: {
            'workspace-id': metadata.workspaceId,
            ...(metadata.createdByUserId ? { 'created-by-user-id': metadata.createdByUserId } : {}),
            ...(metadata.createdByAssistantId ? { 'created-by-assistant-id': metadata.createdByAssistantId } : {}),
            mime: metadata.mime,
          },
        },
      })
    },

    async appendBlob(key, bytes) {
      const existing = await this.readBlob(key)
      if (!existing) {
        throw new Error(`gcs: cannot append — blob not found at ${key}`)
      }
      const combined = Buffer.concat([existing.bytes, bytes])
      const bucket = await bucketHandle()
      await bucket.file(key).save(combined, {
        contentType: existing.mime,
        metadata: {
          contentType: existing.mime,
          metadata: {
            'workspace-id': existing.metadata.workspaceId,
            ...(existing.metadata.createdByUserId ? { 'created-by-user-id': existing.metadata.createdByUserId } : {}),
            ...(existing.metadata.createdByAssistantId ? { 'created-by-assistant-id': existing.metadata.createdByAssistantId } : {}),
            mime: existing.mime,
          },
        },
      })
    },

    async readBlob(key) {
      const bucket = await bucketHandle()
      try {
        const file = bucket.file(key)
        const [contents] = await file.download()
        const [meta] = await file.getMetadata()
        const custom = (meta.metadata ?? {}) as Record<string, string | undefined>
        const mime = (typeof meta.contentType === 'string' && meta.contentType) || custom.mime || 'application/octet-stream'
        return {
          bytes: contents,
          mime,
          metadata: {
            workspaceId: custom['workspace-id'] ?? '',
            createdByUserId: custom['created-by-user-id'],
            createdByAssistantId: custom['created-by-assistant-id'],
            mime,
          },
        }
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 404) {
          return null
        }
        throw err
      }
    },

    async readBlobRange(key, version, start, end) {
      const bucket = await bucketHandle()
      try {
        const [bytes] = await bucket.file(key, { generation: version }).download({ start, end: end - 1, validation: false })
        return bytes
      } catch (err: unknown) {
        if ([404, 412, 416].includes(Number((err as { code?: unknown })?.code))) return null
        throw err
      }
    },

    async statBlob(key) {
      const bucket = await bucketHandle()
      try {
        const [meta] = await bucket.file(key).getMetadata()
        const custom = (meta.metadata ?? {}) as Record<string, string | undefined>
        // GCS reports `size` as a string (it is an int64).
        const size = typeof meta.size === 'string' ? Number(meta.size) : (meta.size ?? 0)
        return {
          sizeBytes: Number.isFinite(size) ? Number(size) : 0,
          mime:
            (typeof meta.contentType === 'string' && meta.contentType) ||
            custom.mime ||
            'application/octet-stream',
          updatedAt: meta.updated ? new Date(meta.updated) : null,
          ...(meta.generation === undefined ? {} : { version: String(meta.generation) }),
        }
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 404) {
          return null
        }
        throw err
      }
    },

    async deleteBlob(key) {
      const bucket = await bucketHandle()
      try {
        await bucket.file(key).delete()
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 404) {
          return
        }
        throw err
      }
    },

    async signedReadUrl(key, ttlSec = 3600, opts) {
      const bucket = await bucketHandle()
      const [url] = await bucket.file(key).getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: Date.now() + ttlSec * 1000,
        ...(opts?.downloadName ? { responseDisposition: downloadDisposition(opts.downloadName) } : {}),
      })
      return url
    },

    async signedWriteUrl(key, opts) {
      const bucket = await bucketHandle()
      const [url] = await bucket.file(key).getSignedUrl({
        version: 'v4',
        action: 'write',
        expires: Date.now() + (opts?.ttlSec ?? 3600) * 1000,
        ...(opts?.contentType ? { contentType: opts.contentType } : {}),
      })
      return url
    },

    writeStream(key, opts) {
      return deferredWritable(async () => (await bucketHandle()).file(key).createWriteStream({
        resumable: true,
        contentType: opts.mime,
        metadata: {
          contentType: opts.mime,
          metadata: {
            ...(opts.metadata?.workspaceId ? { 'workspace-id': opts.metadata.workspaceId } : {}),
            ...(opts.metadata?.createdByUserId ? { 'created-by-user-id': opts.metadata.createdByUserId } : {}),
            ...(opts.metadata?.createdByAssistantId
              ? { 'created-by-assistant-id': opts.metadata.createdByAssistantId }
              : {}),
            mime: opts.mime,
          },
        },
      }))
    },
  }
}

/** Thrown when an inbound media stream exceeds the byte ceiling. The caller maps
 *  this to a "too large, use the upload link" reply rather than a 500. */
export class MediaTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly maxBytes: number,
  ) {
    super(`media stream exceeded ${maxBytes} bytes (saw ${bytes})`)
    this.name = 'MediaTooLargeError'
  }
}

/**
 * Stream a remote URL straight into GCS without ever buffering it — the
 * space-efficient pull-by-URL ingress for channel media (Slack `url_private`,
 * Discord CDN, a self-hosted Telegram Bot API file URL, any cloud link). Bytes
 * flow `fetch(url)` → a byte-counting transform → the GCS write stream, chunk by
 * chunk; the running counter (and a `content-length` pre-check) abort with
 * `MediaTooLargeError` past `maxBytes`, so a hostile/oversized source can't blow
 * memory or storage.
 *
 * `openWrite` is injected (returns the destination `Writable`, e.g.
 * `client.writeStream(key, …)`) so this orchestration unit-tests with an
 * in-memory collector and a fake fetch — no GCS, no network.
 */
export async function streamUrlToGcs(args: {
  url: string
  headers?: Record<string, string>
  openWrite: (mime: string) => Writable
  maxBytes: number
  fetchFn?: typeof fetch
}): Promise<{ bytesWritten: number; mime: string }> {
  const fetchFn = args.fetchFn ?? fetch
  const res = await fetchFn(args.url, args.headers ? { headers: args.headers } : {})
  if (!res.ok || !res.body) {
    throw new Error(`media fetch failed (HTTP ${res.status})`)
  }
  const mime = res.headers.get('content-type') ?? 'application/octet-stream'
  const declared = Number(res.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > args.maxBytes) {
    throw new MediaTooLargeError(declared, args.maxBytes)
  }

  let bytesWritten = 0
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      bytesWritten += chunk.length
      if (bytesWritten > args.maxBytes) {
        cb(new MediaTooLargeError(bytesWritten, args.maxBytes))
        return
      }
      cb(null, chunk)
    },
  })

  const source = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0])
  await pipeline(source, counter, args.openWrite(mime))
  return { bytesWritten, mime }
}

/** Object key format: `<workspace_id>/<file_id>`. */
export function buildStorageKey(workspaceId: string, fileId: string): string {
  return `${workspaceId}/${fileId}`
}

/**
 * Storage-backend URI scheme recorded in `workspace_files.storage_uri`. `gs`
 * for GCS buckets (the default), `s3` for S3-compatible buckets, `az` for an
 * Azure Blob container, and `file` for OSS local-directory storage. The scheme is
 * cosmetic for routing (`parseStorageBucket` matches by bucket name), but keeps
 * each file's origin backend legible.
 */
export type StorageUriScheme = 'gs' | 's3' | 'az' | 'file'

/** `<scheme>://bucket/<workspace_id>/<file_id>` URI for the workspace_files.storage_uri column. */
export function buildStorageUri(
  bucket: string,
  workspaceId: string,
  fileId: string,
  scheme: StorageUriScheme = 'gs',
): string {
  return `${scheme}://${bucket}/${buildStorageKey(workspaceId, fileId)}`
}

/**
 * Extract the backend identifier from a `gs://`, `s3://`, `az://`, or `file://` storage
 * URI. Used to route reads of an existing file to whichever backend it
 * actually lives in (a workspace that switched to BYO storage still has older
 * files in the app default bucket — each file's own `storage_uri` is
 * authoritative). Scheme-agnostic: routing is by bucket name, not backend.
 */
export function parseStorageBucket(storageUri: string): string {
  const m = /^(?:gs|s3|az|file):\/\/([^/]+)\//.exec(storageUri)
  if (m) return m[1]
  const fm = /^file:\/\/(.+)\/[^/]+\/[^/]+$/.exec(storageUri)
  if (fm) return fm[1]
  throw new Error(`gcs: cannot parse bucket from storage_uri: ${storageUri}`)
}

/**
 * Extract the OBJECT KEY from a `gs://`, `s3://`, `az://`, or `file://` storage URI.
 *
 * The counterpart to `parseStorageBucket`, and load-bearing for the same
 * reason: `workspace_files.storage_uri` is authoritative per file, so a reader
 * must never re-derive the key from `(workspace_id, file_id)`. Most rows are
 * written by `writeBytes`, where the two agree — but a row that INDEXES bytes
 * already sitting somewhere else does not. Recording media is the case that
 * proved it (`api-platform/src/recordings/media-artifact.ts` indexes
 * `<workspace_id>/recordings/<uuid>` without copying it): every one of those
 * rows read back as `not_found` because the reader looked under
 * `<workspace_id>/<row_id>`, which nothing ever wrote.
 *
 * Bucket-relative by construction: the key is the URI minus the scheme and
 * minus whatever `parseStorageBucket` calls the bucket, so the multi-segment
 * `file://` root parses the same way a single-segment GCS bucket does.
 */
export function parseStorageKey(storageUri: string): string {
  const bucket = parseStorageBucket(storageUri)
  const rest = /^(?:gs|s3|az|file):\/\/(.*)$/.exec(storageUri)?.[1]
  if (rest === undefined || !rest.startsWith(`${bucket}/`)) {
    throw new Error(`gcs: cannot parse object key from storage_uri: ${storageUri}`)
  }
  const key = rest.slice(bucket.length + 1)
  if (!key) throw new Error(`gcs: empty object key in storage_uri: ${storageUri}`)
  return key
}
