/**
 * apps/doc-sync — the doc realtime-collaboration sync service.
 *
 * A dedicated, single-instance (Cloud Run min=max=1) Hocuspocus Yjs
 * WebSocket server. It is the one authoritative in-memory holder per live
 * page document: it authenticates + clearance-gates each connection, lazily
 * loads a doc from Postgres on first activation, broadcasts CRDT updates to
 * all peers (human tabs + the server-side AI client), and persists a debounced
 * snapshot. See docs/architecture/features/doc.md → "Real-time collaboration".
 *
 * Reuses `@use-brian/api` (auth + DB pool) and `@use-brian/doc-model` (the
 * shared schema + encode). The testable logic lives in `auth-hook.ts`,
 * `clearance-gate.ts`, `persistence.ts`; this file is the wiring.
 */

import dotenv from 'dotenv'
import { resolve } from 'node:path'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { WebSocketServer } from 'ws'
import { Hocuspocus } from '@hocuspocus/server'
import * as Y from 'yjs'
import { subPageMoveGuardSchema } from '@use-brian/core/doc/sub-page-move.js'
import { applyVerifiedSubPageMove } from './sub-page-move.js'
import { getPool, query, queryWithRLS } from '@use-brian/api/db/client.js'
import { resolveOfficeAccess } from '@use-brian/api/office/access.js'
import {
  applyOpsToYDoc,
  FRAGMENT_FIELD,
  healBlockIds,
  yDocToSnapshot,
  deriveRunStep,
  deriveRunBlockId,
  type DocOp,
  type AssistantRunChannel,
} from '@use-brian/doc-model'
import { resolveAuth } from './auth-hook.js'
import { authSessionStore } from '@use-brian/api/db/auth-session-store.js'
import { assertDrawingProtocol } from './drawing-protocol.js'
import {
  assertPageAccess,
  assertPageMutationAccess,
  isReadOnlyRole,
  revalidatePageRoom,
  sweepPageRooms,
  type PageAuthorityDeps,
  type PageRoomConnection,
  type PageRoomDocument,
  type RlsQuery,
} from './clearance-gate.js'
import {
  loadPageUpdate,
  maybeEnqueueBrainIngest,
  notifyPageUpdated,
  notifyOfficeCheckpoint,
  type SysQuery,
} from './persistence.js'
import { bridgeConnection } from './ws-bridge.js'
import {
  assertBriefDirection,
  briefLayoutFor,
  directionChangedByOps,
  recoverBriefDocument,
  storePageSnapshotGuarded,
} from './brief-guard.js'
import { createRunRegistry, type RunRegistry } from './run-registry.js'
import { parseSyncDocumentName } from './document-router.js'
import { handleOfficeCommand } from './office-command-handler.js'
import { loadOfficeUpdate, officeCanonicalSnapshotHash, officeSnapshotUpdate, readOfficeSuggestionStatus, replaceLiveOfficeSnapshot, storeOfficeSnapshot, verifyOfficeCommittedHead } from './office-collab.js'
import { OfficeArtifactSnapshotSchema, OfficeUuidSchema, OfficeCommandSchema, applyOfficeSuggestion, yDocToSnapshot as yDocToOfficeSnapshot } from '@use-brian/office-model'
import { revalidateOfficeRoom, sweepOfficeRooms, type OfficeAuthorityDeps, type OfficeRoomDocument } from './office-authority.js'

// Local dev: load the monorepo-root .env (the service runs from
// apps/doc-sync, so the default cwd .env isn't where the shared
// JWT_SECRET / DATABASE_URL live). In prod, env comes from the platform and
// this is a no-op. Mirrors packages/api/scripts/migrate.ts.
dotenv.config({ path: resolve(import.meta.dirname, '..', '..', '..', '.env') })

const PORT = parseInt(process.env.PORT || '8080', 10)
const JWT_SECRET = process.env.JWT_SECRET
const DOC_SYNC_SECRET = process.env.DOC_SYNC_SECRET
// API base for the reverse-direction auto-on-save brain-ingest enqueue
// (doc-sync → API `/internal/ingest-page`). Authed with the SAME DOC_SYNC_SECRET
// the API→doc-sync `/internal/apply` direction uses (see persistence.ts +
// packages/api/src/doc/internal-ingest-route.ts). Unset → the auto-ingest path
// is simply off (manual ingest still works through the API directly).
const API_INTERNAL_URL = process.env.API_INTERNAL_URL
// Cooldown between auto-enqueues of one page. Mirrors INGEST_COOLDOWN_MS in
// packages/api/src/doc/internal-ingest-route.ts (the API re-gates, but a local
// gate avoids a POST on every 2s debounce).
const BRAIN_INGEST_COOLDOWN_MS = 5 * 60 * 1000

// Self-loop guard input for the content-edit page-event trigger. The debounced
// `onStoreDocument` settle can't tell a human WebSocket edit from an AI
// `patchPage` apply — both mutate the same live doc — so we record every page an
// `/internal/apply` (the trusted, secret-gated AI write path) touched here, and
// the next settle drains it: a drained pageId means the window included a system
// write, so the emitted `updated` event is marked `isSystem` (→ `isBot`), which
// a default `fromBots: false` subscription drops. A window mixing a human + an
// AI edit is conservatively marked system (favours breaking a workflow's
// write→trigger→write self-loop over firing on the human edit; the next
// purely-human settle fires normally). Single-instance service (min=max=1), so
// this in-memory set is authoritative.
const pagesWithSystemWriteSinceStore = new Set<string>()

if (!JWT_SECRET) {
  console.error('[doc-sync] JWT_SECRET is required. Refusing to start.')
  process.exit(1)
}
if (!process.env.DATABASE_URL) {
  console.error('[doc-sync] DATABASE_URL is required. Refusing to start.')
  process.exit(1)
}

// Adapters from the pure helpers' injected-query shape to the real pool.
const rlsQuery: RlsQuery = (userId, sql, params) =>
  queryWithRLS(userId, sql, params as unknown[]).then((r) => r.rows as never[])
const sysQuery: SysQuery = (sql, params) =>
  query(sql, params as unknown[]).then((r) => r.rows as never[])
const officeAuthorityDeps: OfficeAuthorityDeps = {
  validateSession: claims => authSessionStore.validateAccess(claims),
  resolveAccess: resolveOfficeAccess,
}
const pageAuthorityDeps: PageAuthorityDeps = {
  validateSession: claims => authSessionStore.validateAccess(claims),
  query: rlsQuery,
}

// Forward declaration so the `connected` hook (defined inside the Hocuspocus
// config) can reach the run registry, which is created *after* the instance
// because its publisher needs `hocuspocus`. No connection can fire before the
// server starts listening at the bottom of this file, so it's always assigned.
let runRegistry: RunRegistry
const officeDocumentBaseVersions = new WeakMap<Y.Doc, number>()
const officeReplacementSettleHashes = new WeakMap<Y.Doc, string>()

const hocuspocus = new Hocuspocus({
  name: 'doc-sync',
  quiet: true,
  // Persist ~2s after the last edit, but at least every 10s under sustained
  // typing, so an ungraceful crash loses at most the debounce window.
  debounce: 2000,
  maxDebounce: 10000,
  unloadImmediately: false,

  // Late-joiner seeding for assistant-run presence: when a tab connects, re-assert
  // any active run for its page into the document's awareness so the newcomer sees
  // "working" immediately (covers a run triggered from Telegram/Slack while no
  // browser was open). Idempotent — republish on an idle page broadcasts nothing.
  async connected(data) {
    const target = parseSyncDocumentName(data.documentName)
    if (target.kind === 'page') runRegistry.republish(target.id)
  },

  async onAuthenticate(data) {
    const auth = resolveAuth({
      token: data.token,
      jwtSecret: JWT_SECRET,
      syncSecret: DOC_SYNC_SECRET,
    })
    if (auth.kind === 'reject') throw new Error(`unauthorized: ${auth.reason}`)
    const target = parseSyncDocumentName(data.documentName)
    // Internal Office mutations use the secret-gated HTTP endpoints, where
    // their durable suggestion/head binding is verified. A service WebSocket
    // would otherwise become an unbounded read/write capability.
    if (auth.kind === 'service') throw new Error('unauthorized: service_socket_denied')
    if (!(await authSessionStore.validateAccess(auth))) {
      throw new Error('unauthorized: revoked_session')
    }
    if (target.kind === 'office') {
      const access = await resolveOfficeAccess(auth.userId, target.id)
      if (!access) throw new Error('unauthorized: office_access_denied')
      data.connectionConfig.readOnly = !access.canEdit
      return {
        userId: auth.userId,
        sessionId: auth.sessionId,
        authVersion: auth.authVersion,
        workspaceId: access.workspaceId,
        role: access.role,
        office: true as const,
      }
    }
    // End-user: enforce the page clearance gate + resolve the member's role
    // before joining the doc.
    const access = await assertPageAccess({
      userId: auth.userId,
      pageId: target.id,
      query: rlsQuery,
    })
    // Phase 3 write-filter (§13 D2): view/comment members join the live doc
    // READ-ONLY — Hocuspocus's MessageReceiver drops their doc-mutating updates
    // server-side (awareness/presence still flow; comments go via REST, not
    // Yjs). edit/full stay read-write; the service connection (returned above)
    // is never gated. The read-only predicate lives with the role resolver so
    // the write-filter and the role vocabulary never drift.
    data.connectionConfig.readOnly = isReadOnlyRole(access.role)
    return {
      userId: auth.userId,
      sessionId: auth.sessionId,
      authVersion: auth.authVersion,
      workspaceId: access.workspaceId,
      clearance: access.clearance,
      role: access.role,
      drawingProtocol: auth.drawingProtocol,
    }
  },

  // Lifecycle/grant/clearance changes must affect an already-open tab,
  // not only its next reconnect. Re-resolve before every inbound message and
  // flip the connection read-only before MessageReceiver handles an update.
  // Awareness remains available for read-only Archive/Trash previews.
  async beforeHandleMessage(data) {
    const target = parseSyncDocumentName(data.documentName)
    const context = data.context as {
      service?: true
      userId?: string
      sessionId?: string
      authVersion?: number
    } | undefined
    if (context?.service) return
    if (!context?.userId || !(await authSessionStore.validateAccess({
      userId: context.userId,
      sessionId: context.sessionId,
      authVersion: context.authVersion,
    }))) {
      throw new Error('unauthorized: revoked_session')
    }
    if (target.kind === 'page') {
      const results = await revalidatePageRoom({
        pageId: target.id,
        document: data.document as unknown as PageRoomDocument,
        deps: pageAuthorityDeps,
      })
      if (results.get(data.connection as unknown as PageRoomConnection) === 'denied') {
        throw new Error('unauthorized: page_access_denied')
      }
      return
    }
    const results = await revalidateOfficeRoom({
      artifactId: target.id,
      document: data.document as unknown as OfficeRoomDocument,
      deps: officeAuthorityDeps,
    })
    if (results.get(data.connection as never) === 'denied') {
      throw new Error('unauthorized: office_access_denied')
    }
  },

  async beforeSync(data) {
    const target = parseSyncDocumentName(data.documentName)
    if (target.kind !== 'page' || data.context?.service) return
    assertDrawingProtocol({ doc: data.document, protocol: data.context?.drawingProtocol,
      type: data.type, update: data.payload, connection: data.connection })
    // A bound Brief's Direction changes only through brief_publish: refuse the
    // update before Hocuspocus integrates or broadcasts it (project-briefs.md).
    if (data.type !== 0) {
      assertBriefDirection({ doc: data.document, type: data.type, update: data.payload,
        layout: await briefLayoutFor(target.id, sysQuery), connection: data.connection })
    }
  },

  async onLoadDocument(data) {
    const target = parseSyncDocumentName(data.documentName)
    if (target.kind === 'office') {
      const loaded = await loadOfficeUpdate({ artifactId: target.id, query: sysQuery })
      if (loaded) {
        const doc = data.document as unknown as Y.Doc
        Y.applyUpdate(doc, loaded.update)
        officeDocumentBaseVersions.set(doc, loaded.baseVersion)
      }
      return data.document
    }
    const loaded = await loadPageUpdate({ pageId: target.id, query: sysQuery })
    const ydoc = data.document as unknown as Y.Doc
    if (loaded) {
      // A `legacy-seed` is a fresh encoding of `saved_views.page`, not this
      // doc's own history — applying one to a doc that ALREADY has body content
      // appends a second copy of the whole page rather than reconciling with
      // it. `pageToYDocUpdate` is authored under a fixed clientID so a repeat
      // seed is normally an idempotent no-op, but that only holds while the
      // CAS blocks are byte-identical; if `saved_views.page` changed between
      // the two loads (the synthesis / blueprint-projection path CAS-writes it
      // behind the sync service's back) the clocks diverge and both copies
      // survive. Emptiness is the invariant that holds either way: only ever
      // seed a blank doc. Prod incident 2026-07-21 — pages fdd1b6eb /
      // b2e1f6ef came back with their entire body twice.
      const seedable =
        loaded.origin === 'persisted' || ydoc.getXmlFragment(FRAGMENT_FIELD).length === 0
      if (seedable) {
        Y.applyUpdate(ydoc, loaded.update)
      } else {
        console.warn(
          `[doc-sync] skipped legacy seed for ${target.id}: document already holds content`,
        )
      }
    }
    // Stamp missing blockIds (and heal forks) the moment the doc becomes
    // live, before any client or AI read derives ids from it — editor-created
    // nodes carry `blockId: null` and would otherwise get a different
    // fabricated id on every conversion. See healBlockIds + the same call in
    // storePageSnapshot.
    ydoc.transact(() => healBlockIds(ydoc.getXmlFragment(FRAGMENT_FIELD)))
    return data.document
  },

  async onStoreDocument(data) {
    const target = parseSyncDocumentName(data.documentName)
    if (target.kind === 'office') {
      const doc = data.document as unknown as Y.Doc
      const stored = await storeOfficeSnapshot({
        artifactId: target.id,
        ydoc: doc,
        query: sysQuery,
        expectedBaseVersion: officeDocumentBaseVersions.get(doc),
        beforeMerge: async () => { await revalidateOfficeRoom({ artifactId: target.id, document: data.document as unknown as OfficeRoomDocument, deps: officeAuthorityDeps }) },
      })
      officeDocumentBaseVersions.set(doc, stored.baseVersion)
      const replacementHash = officeReplacementSettleHashes.get(doc)
      if (replacementHash !== undefined) {
        officeReplacementSettleHashes.delete(doc)
        if (replacementHash === stored.hash) return
      }
      if (API_INTERNAL_URL && DOC_SYNC_SECRET) {
        const checkpoint = await notifyOfficeCheckpoint({ artifactId: target.id, expectedVersion: stored.baseVersion, canonicalHash: stored.hash, config: { apiBaseUrl: API_INTERNAL_URL, syncSecret: DOC_SYNC_SECRET } })
        if (checkpoint.status === 'checkpointed') officeDocumentBaseVersions.set(doc, checkpoint.version)
      }
      return
    }
    const pageId = target.id
    // Recovers a missed Brief publication notice (see brief-guard.ts).
    const { page } = await storePageSnapshotGuarded({ pageId, ydoc: data.document as unknown as Y.Doc, query: sysQuery })
    // Drain the self-loop flag for this settle window BEFORE any early return, so
    // a system write is never left pending to mis-mark a later human edit.
    const wroteBySystem = pagesWithSystemWriteSinceStore.delete(pageId)
    if (API_INTERNAL_URL && DOC_SYNC_SECRET) {
      // Content-edit page-event trigger (workflow `page` source). Best-effort,
      // fire-and-forget: a body edit fires an `updated` event so a workflow
      // watching this page runs. Fires on every content settle — the API-side
      // dispatcher is a cheap no-op for pages nobody subscribes to.
      void notifyPageUpdated({
        pageId,
        isSystem: wroteBySystem,
        config: { apiBaseUrl: API_INTERNAL_URL, syncSecret: DOC_SYNC_SECRET },
      })
      // Auto-on-save brain-ingest enqueue (canvas-brain-distillation.md
      // deviation). Best-effort, fire-and-forget, gated by the per-page toggle +
      // dedup + cooldown inside the helper — never blocks / breaks this store.
      void maybeEnqueueBrainIngest({
        pageId,
        page,
        query: sysQuery,
        config: {
          apiBaseUrl: API_INTERNAL_URL,
          syncSecret: DOC_SYNC_SECRET,
          cooldownMs: BRAIN_INGEST_COOLDOWN_MS,
        },
      })
    }
  },
})

/**
 * Assistant-run presence registry — the authoritative per-page record of "an
 * assistant is working here". `apps/api`'s chat route opens/heartbeats/closes a
 * run via the `/internal/run/*` endpoints below; the publisher writes the state
 * into the live document's Yjs awareness (`setLocalStateField('assistantRun',
 * …)`) so every connected tab — and, via the `connected` hook above,
 * late-joiners — sees it. `null` clears the field → the client reads idle. A
 * page with no loaded document has no tabs to notify, so the publisher no-ops
 * there; the `connected` hook re-asserts the state when a tab eventually opens.
 */
runRegistry = createRunRegistry({
  publish(pageId, state) {
    const doc = hocuspocus.documents.get(pageId)
    if (!doc) return
    // Presence contains protected actor/work metadata too. Keep the registry's
    // pure synchronous contract, but gate the actual awareness broadcast on a
    // current audit of every recipient.
    void revalidatePageRoom({
      pageId,
      document: doc as unknown as PageRoomDocument,
      deps: pageAuthorityDeps,
    }).then(() => doc.awareness.setLocalStateField('assistantRun', state))
      .catch(error => console.error('[doc-sync] page presence access audit error', error))
  },
})

// TTL safety-net: drop any run whose heartbeat lapsed (a turn that crashed
// without sending `end`) so a page never shows "working" forever.
const runSweepTimer = setInterval(() => {
  try {
    runRegistry.sweep()
  } catch (err) {
    console.error('[doc-sync] run sweep error', err)
  }
}, 30_000)
runSweepTimer.unref()

// Current Office access is a delivery condition, not a one-time socket grant.
// Active paths also audit immediately before each broadcast; this bounded
// sweep closes a passive revoked peer while its room is otherwise idle.
let officeSweepRunning = false
const officeAccessSweepTimer = setInterval(() => {
  if (officeSweepRunning) return
  officeSweepRunning = true
  void sweepOfficeRooms({
    documents: hocuspocus.documents as unknown as ReadonlyMap<string, OfficeRoomDocument>,
    deps: officeAuthorityDeps,
  }).catch(error => console.error('[doc-sync] Office access sweep error', error))
    .finally(() => { officeSweepRunning = false })
}, 1_000)
officeAccessSweepTimer.unref()

let pageSweepRunning = false
const pageAccessSweepTimer = setInterval(() => {
  if (pageSweepRunning) return
  pageSweepRunning = true
  void sweepPageRooms({
    documents: hocuspocus.documents as unknown as ReadonlyMap<string, PageRoomDocument>,
    deps: pageAuthorityDeps,
  }).catch(error => console.error('[doc-sync] page access sweep error', error))
    .finally(() => { pageSweepRunning = false })
}, 1_000)
pageAccessSweepTimer.unref()

/**
 * Internal apply endpoint — the server-side AI write path. The chat route's
 * `DocGateway` POSTs `{ userId, pageId, ops }` here (gated by the shared
 * `DOC_SYNC_SECRET`). The acting user must still hold current Edit authority.
 * We open a direct connection to the authoritative
 * in-memory doc (loading it if no human is connected), apply the ops via the
 * shared `applyOpsToYDoc`, then Hocuspocus broadcasts the update to every
 * connected human tab and persists the debounced snapshot. This keeps the AI
 * and humans on ONE document — no `saved_views.page` divergence.
 *
 * NOTE (web-QA): the live broadcast + persistence of an AI apply needs a
 * running service + a connected browser to verify end-to-end; the op→doc
 * transform itself is unit-tested in `@use-brian/doc-model` (`apply-ops`).
 */
async function handleInternalApply(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!DOC_SYNC_SECRET || req.headers['x-doc-sync-secret'] !== DOC_SYNC_SECRET) {
    res.writeHead(401)
    res.end()
    return
  }
  let body = ''
  for await (const chunk of req) body += chunk
  let payload: { userId?: unknown; pageId?: unknown; ops?: DocOp[]; moveGuard?: unknown; moveAuthority?: unknown }
  try {
    payload = JSON.parse(body || '{}')
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'invalid json' }))
    return
  }
  const userId = OfficeUuidSchema.safeParse(payload.userId)
  const parsedPageId = OfficeUuidSchema.safeParse(payload.pageId)
  const { ops } = payload
  if (!userId.success || !parsedPageId.success || !Array.isArray(ops)) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'userId, pageId and ops[] required' }))
    return
  }
  const pageId = parsedPageId.data
  const moving = req.url === '/internal/checked-sub-page-move'
  const move = moving ? subPageMoveGuardSchema.safeParse(payload.moveGuard) : null
  if (move && (!move.success || move.data.childId === pageId)) {
    res.writeHead(400)
    res.end()
    return
  }
  const guard = move?.success ? move.data : undefined

  const currentEdit = async () => {
    try {
      await assertPageMutationAccess({ userId: userId.data, pageId, query: rlsQuery })
      return true
    } catch { return false }
  }
  if (!await currentEdit()) {
    res.writeHead(403)
    res.end()
    return
  }
  const loaded = hocuspocus.documents.get(pageId)
  if (loaded) await revalidatePageRoom({ pageId, document: loaded as unknown as PageRoomDocument, deps: pageAuthorityDeps })

  // openDirectConnection bypasses onAuthenticate (this is a trusted service
  // call already gated by the secret) but still runs onLoadDocument, so an
  // unopened page is loaded (or encoded from legacy) before we mutate it.
  const connection = await hocuspocus.openDirectConnection(pageId, { service: true })
  let destination: typeof connection | undefined
  try {
    if (connection.document) {
      await revalidatePageRoom({
        pageId,
        document: connection.document as unknown as PageRoomDocument,
        deps: pageAuthorityDeps,
      })
    }
    if (!await currentEdit()) {
      res.writeHead(403)
      res.end()
      return
    }
    let result: ReturnType<typeof applyOpsToYDoc> = {
      idMap: {},
      skipped: [],
    }
    // Authoritative post-apply page, derived from the live in-memory doc this
    // service just mutated. Returned alongside idMap/skipped so `patchPage`
    // builds its delta + outline (and re-anchor signal) from the TRUE live state
    // instead of re-reading the debounced `documents.snapshot_json` — that
    // snapshot lags this service's ~2s persistence debounce, so mid-loop reads
    // showed the model a stale page and it re-targeted already-deleted blocks
    // until it gave up with a confabulated reply (prod incident 2026-06-11,
    // session d98e2acd). Captured inside the SAME transaction as the apply so a
    // concurrent human edit can't slip between mutate and read.
    let snapshot: { page: unknown; title: string } = { page: { blocks: [] }, title: '' }
    // A bound Brief's Direction is owner-governed: refuse an op batch that
    // would change it before anything is applied or broadcast.
    const briefLayout = await briefLayoutFor(pageId, sysQuery)
    if (briefLayout && connection.document
      && directionChangedByOps(connection.document as unknown as Y.Doc, ops, briefLayout)) {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'brief_direction_protected' }))
      return
    }
    if (guard) {
      await assertPageMutationAccess({ userId: userId.data, pageId: guard.childId, query: rlsQuery })
      destination = await hocuspocus.openDirectConnection(guard.childId, { service: true })
      const [{ withSubPageMoveAuthority }, { SubPageMoveAuthorityError, withSubPageMoveInvocation }] = await Promise.all([
        import('@use-brian/api/db/doc-page-store.js'),
        import('@use-brian/api/doc/sub-page-move-authority.js'),
      ])
      let moved: boolean | null
      try {
        moved = await withSubPageMoveInvocation(userId.data, payload.moveAuthority, renew =>
          withSubPageMoveAuthority(userId.data,pageId,guard.childId,guard.expectedVersion,async () => {
            await renew()
            let verified = false
            await connection.transact(doc => {
              const parent = doc as unknown as Y.Doc
              verified = !!destination?.document && applyVerifiedSubPageMove(parent, destination.document as unknown as Y.Doc, guard, ops)
              if (verified) snapshot = yDocToSnapshot(parent)
            })
            return verified
          }))
      } catch (error) {
        if (!(error instanceof SubPageMoveAuthorityError)) throw error
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'sub_page_move_authority_unavailable' }))
        return
      }
      if (!moved || !connection.document) {
        res.writeHead(409, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'sub_page_move_changed' }))
        return
      }
    } else {
      await connection.transact(doc => {
        const yDoc = doc as unknown as Y.Doc
        result = applyOpsToYDoc(yDoc, ops)
        snapshot = yDocToSnapshot(yDoc)
      })
    }
    // Mark this page as system-written for the next debounced settle, so the
    // content-edit page-event it fires is `isSystem` (the workflow self-loop
    // guard). `/internal/apply` is the ONLY AI/service write path into a doc;
    // human edits arrive over the gated WebSocket bridge, never here. Only mark
    // when at least one op actually applied: a fully-skipped apply changes the
    // doc nothing, so Hocuspocus schedules no settle to drain the flag — leaving
    // it to mis-mark a later human edit as system.
    const skippedIndices = new Set(result.skipped.map(entry => entry.opIndex))
    const writtenOps = ops.filter((op, index) => !skippedIndices.has(index) &&
      (op.op !== 'drawing' || (Array.isArray(op.actions) && op.actions.length > 0)))
    if (writtenOps.length) {
      pagesWithSystemWriteSinceStore.add(pageId)
    }
    // Heartbeat the page's assistant run with a coarse, client-localized step
    // derived from the ops that just landed — perfectly in sync with the blocks
    // appearing in the doc. No-ops if no run is open for this page (e.g. a
    // human-initiated apply outside a tracked turn).
    if (writtenOps.length) runRegistry.progress({
      pageId,
      step: deriveRunStep(writtenOps),
      blockId: deriveRunBlockId(writtenOps),
      toolName: writtenOps.at(-1)?.op === 'drawing' ? 'editDrawing' : 'patchPage',
    })
    if (guard) {
      // Direct disconnect flushes through Hocuspocus's ordinary guarded
      // store hooks. Reconcile the persisted result before sending success.
      await destination?.disconnect()
      await connection.disconnect()
      const persisted = await rlsQuery(userId.data, `SELECT 1 FROM documents d
        JOIN saved_views c ON c.nest_parent_id=d.page_id AND c.id=$2::uuid
        WHERE d.page_id=$1 AND EXISTS(SELECT 1 FROM jsonb_array_elements(d.snapshot_json->'blocks') b
          WHERE b->>'kind'='child_page' AND b->>'childPageId'=$2::text)
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(d.snapshot_json->'blocks') b WHERE b->>'id'=ANY($3::text[]))`,
        [pageId,guard.childId,guard.child.blocks.map(block => block.id)])
      if (!persisted.length) {
        res.writeHead(409)
        res.end()
        return
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({ ...result, page: snapshot.page, title: snapshot.title }),
    )
  } finally {
    if (destination?.document) await destination.disconnect()
    if (connection.document) await connection.disconnect()
  }
}

/** Replace a committed Office head inside the authoritative in-memory Y.Doc.
 * This is the Office twin of `/internal/apply`: API-side generation/revision
 * commits immutable history, then calls here before reporting success so an
 * already-connected editor cannot later settle stale content over that head. */
async function handleInternalOfficeReplace(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!isInternalAuthorized(req)) {
    res.writeHead(401)
    res.end()
    return
  }
  let payload: { artifactId?: unknown; snapshot?: unknown; expectedVersion?: unknown; canonicalHash?: unknown; initialImport?: unknown }
  try {
    payload = (await readJsonBody(req)) as typeof payload
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'invalid json' }))
    return
  }
  if (typeof payload.artifactId !== 'string' || !Number.isInteger(payload.expectedVersion) || typeof payload.canonicalHash !== 'string' || !/^[a-f0-9]{64}$/.test(payload.canonicalHash)) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'artifactId, expectedVersion and canonicalHash required' }))
    return
  }
  const parsed = OfficeArtifactSnapshotSchema.safeParse(payload.snapshot)
  if (!parsed.success || parsed.data.artifactId !== payload.artifactId || officeCanonicalSnapshotHash(parsed.data) !== payload.canonicalHash) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'invalid Office snapshot' }))
    return
  }
  const binding = { artifactId: payload.artifactId, expectedVersion: payload.expectedVersion as number, canonicalHash: payload.canonicalHash, query: sysQuery }
  if (!await verifyOfficeCommittedHead(binding)) {
    res.writeHead(409, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'office_head_conflict' }))
    return
  }
  if (payload.initialImport === true) {
    // Resume an import saga without replaying a replacement over later edits.
    const expectedVersion = payload.expectedVersion as number
    const [current] = await sysQuery<{ baseVersion: number }>('SELECT base_version::int AS "baseVersion" FROM office_collab_documents WHERE artifact_id=$1', [payload.artifactId])
    if (!current || current.baseVersion < expectedVersion) {
      const initial = new Y.Doc()
      try {
        Y.applyUpdate(initial, officeSnapshotUpdate(parsed.data))
        await storeOfficeSnapshot({ artifactId: payload.artifactId as string, ydoc: initial, query: sysQuery,
          committedHead: { version: expectedVersion, snapshotHash: payload.canonicalHash as string, onlyIfUnedited: true } })
      } catch {
        res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'office_head_conflict' })); return
      } finally { initial.destroy() }
    }
    const name = `office:${payload.artifactId}`
    const existingRoom = hocuspocus.documents.get(name)
    if (existingRoom) await revalidateOfficeRoom({ artifactId: payload.artifactId as string, document: existingRoom as unknown as OfficeRoomDocument, deps: officeAuthorityDeps })
    const connection = await hocuspocus.openDirectConnection(name, { service: true })
    try {
      if (!connection.document || !await verifyOfficeCommittedHead(binding)) {
        res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'office_head_conflict' })); return
      }
      await revalidateOfficeRoom({ artifactId: payload.artifactId as string, document: connection.document as unknown as OfficeRoomDocument, deps: officeAuthorityDeps })
      const document = connection.document as unknown as Y.Doc
      if ((officeDocumentBaseVersions.get(document) ?? 0) < expectedVersion) {
        if (officeCanonicalSnapshotHash(yDocToOfficeSnapshot(document)) !== payload.canonicalHash) {
          res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'office_head_conflict' })); return
        }
        officeDocumentBaseVersions.set(document, expectedVersion)
      }
      // Opening the authoritative current room is the acknowledgement. Its
      // newer accepted content and Yjs history are intentionally untouched.
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true }))
    } finally { await connection.disconnect() }
    return
  }
  const staged = new Y.Doc()
  let stagedHash = ''
  try {
    Y.applyUpdate(staged, officeSnapshotUpdate(parsed.data))
    const stored = await storeOfficeSnapshot({
      artifactId: payload.artifactId,
      ydoc: staged,
      query: sysQuery,
      committedHead: { version: payload.expectedVersion as number, snapshotHash: payload.canonicalHash },
    })
    stagedHash = stored.hash
  } catch {
    res.writeHead(409, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'office_head_conflict' }))
    return
  } finally {
    staged.destroy()
  }
  if (!await verifyOfficeCommittedHead(binding)) {
    res.writeHead(409, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'office_head_conflict' }))
    return
  }
  const roomName = `office:${payload.artifactId}`
  const existing = hocuspocus.documents.get(roomName)
  if (existing) await revalidateOfficeRoom({ artifactId: payload.artifactId, document: existing as unknown as OfficeRoomDocument, deps: officeAuthorityDeps })
  const connection = await hocuspocus.openDirectConnection(roomName, { service: true })
  try {
    if (!await verifyOfficeCommittedHead(binding)) {
      res.writeHead(409, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'office_head_conflict' }))
      return
    }
    if (connection.document) {
      await revalidateOfficeRoom({ artifactId: payload.artifactId, document: connection.document as unknown as OfficeRoomDocument, deps: officeAuthorityDeps })
      officeDocumentBaseVersions.set(connection.document as unknown as Y.Doc, payload.expectedVersion as number)
      officeReplacementSettleHashes.set(connection.document as unknown as Y.Doc, stagedHash)
    }
    await connection.transact((doc) => {
      replaceLiveOfficeSnapshot(doc as unknown as Y.Doc, parsed.data)
    })
    if (connection.document) {
      // The staged replacement has a different Yjs history. Persist the exact
      // room history under the same immutable-head proof before acknowledging.
      await storeOfficeSnapshot({ artifactId: payload.artifactId, ydoc: connection.document as unknown as Y.Doc, query: sysQuery,
        committedHead: { version: payload.expectedVersion as number, snapshotHash: payload.canonicalHash },
      })
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  } finally {
    await connection.disconnect()
  }
}

/** Apply an accepted Document suggestion exactly once in the authoritative room. */
async function handleInternalOfficeSuggestionStatus(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isInternalAuthorized(req)) { res.writeHead(401); res.end(); return }
  let payload: { userId?: unknown; artifactId?: unknown; suggestionId?: unknown }
  try { payload = await readJsonBody(req) as typeof payload } catch {
    res.writeHead(400); res.end(); return
  }
  const userId = OfficeUuidSchema.safeParse(payload?.userId)
  const artifactId = OfficeUuidSchema.safeParse(payload?.artifactId)
  const suggestionId = OfficeUuidSchema.safeParse(payload?.suggestionId)
  if (!userId.success || !artifactId.success || !suggestionId.success) { res.writeHead(400); res.end(); return }
  const access = await resolveOfficeAccess(userId.data, artifactId.data)
  if (!access?.canEdit) { res.writeHead(403); res.end(); return }
  const suggestion = await sysQuery<{ artifactId: string }>('SELECT artifact_id AS "artifactId" FROM office_suggestions WHERE id=$1 AND artifact_id=$2', [suggestionId.data, artifactId.data])
  if (!suggestion[0]) { res.writeHead(404); res.end(); return }
  const applied = await readOfficeSuggestionStatus({
    artifactId: artifactId.data, suggestionId: suggestionId.data, query: sysQuery,
    liveDocument: () => hocuspocus.documents.get(`office:${artifactId.data}`) as Y.Doc | undefined,
  })
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ applied }))
}

async function handleInternalOfficeSuggestion(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isInternalAuthorized(req)) { res.writeHead(401); res.end(); return }
  let payload: { userId?: unknown; artifactId?: unknown; suggestionId?: unknown; command?: unknown }
  try { payload = (await readJsonBody(req)) as typeof payload } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid json' })); return
  }
  const userId = OfficeUuidSchema.safeParse(payload.userId)
  const artifactId = OfficeUuidSchema.safeParse(payload.artifactId)
  const suggestionId = OfficeUuidSchema.safeParse(payload.suggestionId)
  const command = OfficeCommandSchema.safeParse(payload.command)
  if (!userId.success || !artifactId.success || !suggestionId.success || !command.success || command.data.artifactId !== artifactId.data) {
    res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid Office suggestion' })); return
  }
  const access = await resolveOfficeAccess(userId.data, artifactId.data)
  if (!access?.canEdit) { res.writeHead(403); res.end(); return }
  const rows = await sysQuery<{ commandBatch: unknown; status: string }>(
    'SELECT command_batch AS "commandBatch", status FROM office_suggestions WHERE id=$1 AND artifact_id=$2',
    [suggestionId.data, artifactId.data],
  )
  const stored = rows[0]
  const storedCommand = stored ? OfficeCommandSchema.safeParse(stored.commandBatch) : null
  if (!stored || (stored.status !== 'open' && stored.status !== 'conflicted') || !storedCommand?.success || JSON.stringify(storedCommand.data) !== JSON.stringify(command.data)) {
    res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'suggestion_conflict' })); return
  }
  const connection = await hocuspocus.openDirectConnection(`office:${artifactId.data}`, { service: true })
  try {
    if (connection.document) await revalidateOfficeRoom({ artifactId: artifactId.data, document: connection.document as unknown as OfficeRoomDocument, deps: officeAuthorityDeps })
    try {
      await connection.transact((doc) => {
        applyOfficeSuggestion(doc as unknown as Y.Doc, command.data, suggestionId.data)
      })
    } catch {
      res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'suggestion_conflict' })); return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true }))
  } finally { await connection.disconnect() }
}

/** Shared `DOC_SYNC_SECRET` gate for the internal (server-to-server) routes. */
function isInternalAuthorized(req: IncomingMessage): boolean {
  return (
    !!DOC_SYNC_SECRET && req.headers['x-doc-sync-secret'] === DOC_SYNC_SECRET
  )
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  let body = ''
  for await (const chunk of req) body += chunk
  return JSON.parse(body || '{}')
}

/**
 * Internal assistant-run presence endpoint — twins of `/internal/apply`. The
 * chat route's `DocGateway` POSTs run lifecycle here (secret-gated):
 *   - `/internal/run/start`    { pageId, actor{id,name,color?}, channel? }
 *   - `/internal/run/progress` { pageId, step?, toolName?, blockId? }
 *   - `/internal/run/end`      { pageId }
 * Each mutates the in-memory registry, which publishes the state into the
 * page's Yjs awareness for all connected tabs.
 */
async function handleInternalRun(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!isInternalAuthorized(req)) {
    res.writeHead(401)
    res.end()
    return
  }
  const action = (req.url ?? '').slice('/internal/run/'.length).split(/[?/]/)[0]
  let payload: {
    pageId?: string
    actor?: { id?: string; name?: string; color?: string }
    channel?: string
    step?: unknown
    toolName?: string
    blockId?: string
  }
  try {
    payload = (await readJsonBody(req)) as typeof payload
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'invalid json' }))
    return
  }
  const { pageId } = payload
  if (!pageId || typeof pageId !== 'string') {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'pageId required' }))
    return
  }
  if (action === 'start') {
    const a = payload.actor
    if (!a || typeof a.id !== 'string' || typeof a.name !== 'string') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'actor {id,name} required' }))
      return
    }
    runRegistry.start({
      pageId,
      actor: { id: a.id, name: a.name, color: a.color },
      channel: (payload.channel as AssistantRunChannel) ?? 'unknown',
    })
  } else if (action === 'progress') {
    runRegistry.progress({
      pageId,
      step: payload.step as never,
      toolName: payload.toolName,
      blockId: payload.blockId,
    })
  } else if (action === 'end') {
    runRegistry.end(pageId)
  } else {
    res.writeHead(404)
    res.end()
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))
}

/**
 * `/internal/brief-sync` { pageId }: after `brief_publish` commits, the API
 * asks the live holder to merge the committed persisted state so connected
 * tabs see the accepted Direction now. Idempotent; a page with no loaded
 * document has nothing to merge (it loads the committed state on open).
 */
async function handleInternalBriefSync(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isInternalAuthorized(req)) {
    res.writeHead(401)
    res.end()
    return
  }
  let payload: { pageId?: unknown }
  try {
    payload = (await readJsonBody(req)) as typeof payload
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'invalid json' }))
    return
  }
  const pageId = OfficeUuidSchema.safeParse(payload.pageId)
  if (!pageId.success) {
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'pageId required' }))
    return
  }
  const loaded = hocuspocus.documents.get(pageId.data)
  const merged = loaded
    ? await recoverBriefDocument({ pageId: pageId.data, ydoc: loaded as unknown as Y.Doc, query: sysQuery })
    : false
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ merged, loaded: !!loaded }))
}

// Plain HTTP server for the Cloud Run health probe, the internal AI apply
// endpoint, and the WS upgrade to Hocuspocus.
const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
  if (req.url && req.url.startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('ok')
    return
  }
  if (req.method === 'POST' && (req.url === '/internal/checked-sub-page-move' || req.url?.startsWith('/internal/apply'))) {
    handleInternalApply(req, res).catch((err) => {
      console.error('[doc-sync] /internal/apply error', err)
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'apply failed' }))
    })
    return
  }
  if (req.method === 'POST' && req.url === '/internal/brief-sync') {
    handleInternalBriefSync(req, res).catch((err) => {
      console.error('[doc-sync] /internal/brief-sync error', err)
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'brief sync failed' }))
    })
    return
  }
  if (req.method === 'POST' && req.url && req.url.startsWith('/internal/office/replace')) {
    handleInternalOfficeReplace(req, res).catch((err) => {
      console.error('[doc-sync] /internal/office/replace error', err)
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Office replace failed' }))
    })
    return
  }
  if (req.method === 'POST' && req.url === '/internal/office/command') {
    handleOfficeCommand(req, res, {
      authorized: isInternalAuthorized, readJson: readJsonBody, resolveAccess: resolveOfficeAccess, query: sysQuery,
      async open(artifactId) {
        const connection = await hocuspocus.openDirectConnection(`office:${artifactId}`, { service: true })
        if (!connection.document) { await connection.disconnect(); throw new Error('Office room unavailable') }
        const doc = connection.document as unknown as Y.Doc
        return { doc, baseVersion: officeDocumentBaseVersions.get(doc), setBaseVersion: version => officeDocumentBaseVersions.set(doc, version), close: () => connection.disconnect() }
      },
      async revalidate(artifactId, doc) { await revalidateOfficeRoom({ artifactId, document: doc as unknown as OfficeRoomDocument, deps: officeAuthorityDeps }) },
    }).catch(err => {
      console.error('[doc-sync] /internal/office/command error', err)
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Office command failed' }))
    })
    return
  }
  if (req.method === 'POST' && req.url === '/internal/office/suggestion-status') {
    handleInternalOfficeSuggestionStatus(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Office suggestion status failed' }))
    })
    return
  }
  if (req.method === 'POST' && req.url === '/internal/office/suggestion') {
    handleInternalOfficeSuggestion(req, res).catch((err) => {
      console.error('[doc-sync] /internal/office/suggestion error', err)
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Office suggestion failed' }))
    })
    return
  }
  if (req.method === 'POST' && req.url && req.url.startsWith('/internal/run/')) {
    handleInternalRun(req, res).catch((err) => {
      console.error('[doc-sync] /internal/run error', err)
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'run failed' }))
    })
    return
  }
  res.writeHead(404)
  res.end()
})

const wss = new WebSocketServer({ noServer: true })
httpServer.on('upgrade', (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, (ws) => {
    // `ws` WebSocket + node IncomingMessage satisfy Hocuspocus's structural
    // WebSocketLike/Request at runtime; the lib's nominal types differ.
    //
    // Hocuspocus v4's `handleConnection` RETURNS a ClientConnection and
    // attaches no socket listeners — we must forward message/close ourselves
    // or the socket stays open-but-unread and the client loops "Reconnecting…".
    // See `ws-bridge.ts` for the full rationale.
    const connection = hocuspocus.handleConnection(ws as never, request as never)
    bridgeConnection(connection as never, ws, (err) =>
      console.error('[doc-sync] ws connection error', err),
    )
  })
})

httpServer.listen(PORT, () => {
  console.log(`[doc-sync] listening on :${PORT}`)
  // One-time signal so a silent auto-ingest is diagnosable: env unset here means
  // the enqueue never fires (distinct from a per-page toggle being off).
  console.log(
    API_INTERNAL_URL && DOC_SYNC_SECRET
      ? `[doc-sync] auto brain-ingest ENABLED → ${API_INTERNAL_URL}/internal/ingest-page`
      : '[doc-sync] auto brain-ingest DISABLED (API_INTERNAL_URL / DOC_SYNC_SECRET unset)',
  )
})

// Graceful shutdown: flush pending debounced stores so a redeploy on the
// single instance loses nothing, then close.
let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(runSweepTimer)
  clearInterval(officeAccessSweepTimer)
  console.log(`[doc-sync] ${signal} — flushing pending document stores`)
  try {
    hocuspocus.flushPendingStores()
    // Give the flush a moment to complete its async writes, then drop peers.
    await new Promise((r) => setTimeout(r, 1500))
    hocuspocus.closeConnections()
  } catch (err) {
    console.error('[doc-sync] shutdown error', err)
  }
  await getPool().end().catch(() => {})
  httpServer.close(() => process.exit(0))
  // Hard exit if close hangs.
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
