/**
 * FilesApi — surface the chat tools call. Implementation lives in the
 * API layer (`packages/api/src/files/files-api.ts`) and stitches together
 * the GCS client + workspace-files store + audit emission.
 *
 * Decoupled from the store and GCS so the core package can be tested
 * with a fake FilesApi without pulling pg or @google-cloud/storage.
 */

import type { DerivedWriteEvidence } from '@use-brian/agent-runtime/security/derived-scope.js'
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import type {
  FileSensitivity,
  WorkspaceFile,
  WorkspaceFileIndexRow,
  WorkspaceFileMetaPatch,
} from './types.js'

export type FilesContext = {
  /** Host-only origin for durable transfer admission. */
  executionContext?: import('@use-brian/agent-runtime/security/execution-context.js').ExecutionContext
  /** Per-call trusted source snapshots from the executing tool accumulator. Never a transport field. */
  derivation?: DerivedWriteEvidence
  workspaceId: string
  userId: string
  assistantId?: string | null
  /**
   * A human caller writing into one assistant's partition (watch audio recorded
   * for a chosen assistant). Reads see workspace-shared rows plus that
   * assistant's; writes stamp the row's assistant scope while authorship stays
   * human. Internal only, never a transport or model field. Ignored when
   * `assistantId` is set.
   */
  scopeAssistantId?: string | null
  /**
   * Calling assistant's kind. Drives whether the universal access
   * predicate drops the assistant_id partition (primary widens to
   * workspace-wide). Absent = legacy caller; treated as 'standard'.
   */
  assistantKind?: 'primary' | 'standard' | 'app'
  /**
   * Maximum sensitivity the actor may read. Undefined = passthrough
   * (system callers; default behaviour pre-WU-4.2b).
   */
  clearance?: Sensitivity
  /**
   * Effective compartment grant (MLS category axis — `member ∩ assistant`).
   * Forwarded to `buildAccessPredicate`'s `compartments <@ $grant` clause.
   * `null`/`undefined` = universe (clause dropped). See docs/plans/compartment-axis.md.
   */
  compartments?: string[] | null
  /** Independent mutation authority; temporary read grants do not expand it. */
  mutationCompartments?: string[] | null
  /** Effective Project read grant. Null/undefined is universe. */
  projectIds?: string[] | null
  /** Trusted high-water write stamp resolved from the turn. */
  writeSensitivity?: Sensitivity
  writeCompartments?: string[]
  writeProjectIds?: string[]
}

export type FilesQuotaError = {
  kind: 'quota_exceeded'
  currentBytes: number
  limitBytes: number
  attemptedBytes: number
}

export type FilesNotFoundError = {
  kind: 'not_found'
  reference: string
}

export type FilesConflictError = {
  reason?: 'changed'
  kind: 'conflict'
  path: string
}

type FilesReadOnlyError = {
  reason?: 'scope' | 'release_required'
  kind: 'read_only'
  path: string
}

export type FilesError = FilesQuotaError | FilesNotFoundError | FilesConflictError | FilesReadOnlyError

export type FilesResult<T> = { ok: true; value: T } | { ok: false; error: FilesError }

export const FILE_DOWNLOAD_FORMATS = ['original', 'audio'] as const
export type FileDownloadFormat = typeof FILE_DOWNLOAD_FORMATS[number]

export type FileDownloadTicket = { url: string; expiresAt: string; fileName: string }

type FileDownloadResult = FilesResult<{
  file: WorkspaceFile
  url: string
  expiresAt: string
  fileName?: string
}> | { ok: false; error: { kind: 'audio_export_unsupported' } }

export type FilesWriteParams = {
  path: string
  content: string
  /** Inferred from extension when omitted. */
  mime?: string
  title?: string | null
  summary?: string | null
  tags?: string[]
  sensitivity?: FileSensitivity
}

/**
 * Like {@link FilesWriteParams} but carries raw bytes verbatim instead of a
 * UTF-8 string — the path used to promote a cached upload (image, PDF, any
 * binary) into the workspace file primitive without corrupting it. `mime` is
 * required (binary can't be inferred from a string).
 */
export type FilesWriteBytesParams = {
  path: string
  bytes: Uint8Array
  mime: string
  title?: string | null
  summary?: string | null
  tags?: string[]
  sensitivity?: FileSensitivity
  /** Trusted upload boundary only: original filename, hashed with bytes by FilesApi.
   * Authored/derived writes never opt in. Not an HTTP or model argument. */
  reusableUploadName?: string
  /** Internal-only Office PDF lease marker. Public tools never set this. */
  sessionOwned?: true
}

export type FilesReadResult = {
  file: WorkspaceFile
  content: string
}

/** Byte-preserving read — the read mirror of {@link FilesWriteBytesParams}. */
export type FilesReadBytesResult = {
  file: WorkspaceFile
  bytes: Uint8Array
}

/** Identity of the current bytes, with the authorized workspace file head. */
export type FilesByteVersion = {
  file: WorkspaceFile
  version: string
  byteCount: number
  rangeReads: boolean
}

export type FilesSearchParams = {
  query?: string
  tag?: string
  parentPath?: string
  limit?: number
}

/**
 * The surface chat tools call. Each method takes a `FilesContext` so the
 * tool's `execute(input, context)` can pass it through transparently.
 *
 * Errors land in the `FilesResult` envelope where they are user-facing
 * (quota, not-found, conflict, read-only). Other failures throw.
 */
export type FilesApi = {
  /** Short-lived transfer for the admitted file revision or its audio track. */
  download?(ctx: FilesContext, idOrPath: string, format?: FileDownloadFormat): Promise<FileDownloadResult>
  write(ctx: FilesContext, params: FilesWriteParams): Promise<FilesResult<WorkspaceFile>>

  /** Write raw bytes verbatim (binary-safe). Used to persist an uploaded
   *  attachment to the workspace file primitive, preserving the original. */
  writeBytes(ctx: FilesContext, params: FilesWriteBytesParams): Promise<FilesResult<WorkspaceFile>>

  append(ctx: FilesContext, idOrPath: string, content: string): Promise<FilesResult<WorkspaceFile>>

  /** Metadata only — no blob fetch. Backs `sendFile`'s gates (sensitivity, size). */
  stat(ctx: FilesContext, idOrPath: string): Promise<FilesResult<WorkspaceFile>>

  read(ctx: FilesContext, idOrPath: string): Promise<FilesResult<FilesReadResult>>

  /** Row + raw bytes, byte-preserving (binary-safe — `read` decodes UTF-8 and
   *  would corrupt binary). Backs outbound document delivery. */
  readBytes(ctx: FilesContext, idOrPath: string): Promise<FilesResult<FilesReadBytesResult>>

  statByteVersion?(ctx: FilesContext, id: string): Promise<FilesResult<FilesByteVersion>>
  readByteVersion?(ctx: FilesContext, head: FilesByteVersion, range?: { start: number; end: number }): Promise<FilesResult<FilesReadBytesResult>>

  search(ctx: FilesContext, params: FilesSearchParams): Promise<WorkspaceFileIndexRow[]>

  setMeta(
    ctx: FilesContext,
    idOrPath: string,
    patch: WorkspaceFileMetaPatch,
  ): Promise<FilesResult<WorkspaceFile>>

  delete(ctx: FilesContext, idOrPath: string): Promise<FilesResult<{ id: string; path: string }>>
}

type FileUploadManifest = {
  uploadId: string; fileId: string; chunkSizeBytes: number; expiresAt: string;
  parts: { index: number; offset: number; sizeBytes: number; url: string }[];
  uploadHeaders?: Record<string,string>; nextPart?: number; partCount?: number;
}
export type FileTransferService = {
  start(ctx: FilesContext, input: {fileName:string; mime:string; sizeBytes:number; sha256?:string; partLimit?:number}):Promise<FileUploadManifest>;
  parts(ctx: FilesContext, uploadId:string, start:number, limit:number):Promise<FileUploadManifest>;
  complete(ctx: FilesContext, uploadId:string):Promise<WorkspaceFile>;
  abort(ctx: FilesContext, uploadId:string):Promise<void>;
}
