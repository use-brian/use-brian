import type { DepartmentReadGrant } from './department-read.js'
import type { ExecutionDestinationScope } from './destination-scope.js'
import type { Sensitivity } from './sensitivity.js'

/**
 * Viewer context required to project a resource into per-viewer access
 * (P1-12 universal projection — see
 * `docs/architecture/platform/sensitivity.md` → "Universal access predicate").
 *
 * `userId` and `assistantId` are nullable on the row but always set on the
 * viewer — a `NULL` on the row means "scope wider than this viewer
 * dimension" and is always visible.
 *
 * `assistantKind` reflects the calling assistant's `assistants.kind`
 * column (`'primary' | 'standard' | 'app'`). The DB-layer predicate
 * treats `'primary'` as the workspace reflector: the `assistant_id`
 * partition is dropped so the primary sees every assistant's rows in
 * its workspace. Confidentiality is still bounded by `clearance` (and
 * primary defaults to `'confidential'` — the highest tier — so
 * downcleared workspaces stay isolated). See
 * `docs/architecture/platform/sensitivity.md` → "Primary widens".
 *
 * `clearance` is the viewer's max readable sensitivity tier. It is
 * **optional**: system callers (consolidation workers, commitment-lifecycle
 * worker, knowledge sync — see `permissions.md` § Privileged-service
 * exception) have no per-viewer sensitivity ceiling. When omitted, the
 * DB-layer predicate drops the `sensitivity_rank` clause and projects only
 * the workspace + visibility-double axes.
 *
 * `compartments` is the viewer's *effective* compartment grant — the
 * non-hierarchical MLS category axis (see `docs/plans/compartment-axis.md`).
 * **Optional**: `undefined`/`null` is the universe grant (cleared into every
 * compartment) and the DB-layer predicate drops the compartment clause. A
 * finite array restricts reads to rows whose compartment set is a subset of
 * the grant (`row.compartments <@ $grant`); an empty array (`[]`) is a viewer
 * cleared into nothing, matching only uncompartmented rows. The canonical
 * turn scope intersects member and assistant grants for legacy reads.
 *
 * The runtime predicate helper lives in `packages/api/src/db/access-predicate.ts`
 * (`buildAccessPredicate(ctx, opts)`). This file owns just the type so it
 * can flow through `@use-brian/core` store interfaces without dragging in
 * the API package.
 */
/**
 * Semantic memory-applicability context for a read: which project, task,
 * operation or activity the current work is about. It narrows which learned
 * memories are eligible; it never grants access. Declared here so the runtime
 * security subset carries no memory-domain import; `memory/learning.ts`
 * re-exports it and asserts it equals its applicability schema without
 * `exceptionTo`.
 */
export type MemoryLearningContext = {
  projectId?: string
  taskId?: string
  operation?: 'email' | 'tool' | 'feed'
  operationKey?: string
  activity?: 'status_update' | 'client_report'
}

export type AccessContext = {
  /** Semantic context only, never an audience grant. */
  memoryContext?: MemoryLearningContext
  /** Host-only explicit review; ordinary model search cannot request this. */
  memoryReview?: boolean
  workspaceId: string
  userId: string
  assistantId: string
  assistantKind: AssistantKind
  /**
   * Deny-only application provenance. Native fallback requires a current host
   * to verify its private execution binding; serialized metadata grants nothing.
   */
  applicationBound?: true
  /** Additional delegated ceiling; [] permits only assistant-public rows. */
  visibilityAssistantIds?: string[] | null
  /**
   * The turn's audience is shared (a room, doc comment thread, Feed draft or
   * team group), so only rows with no user owner are readable: one member's
   * personal context never enters a reply the whole room receives (decision
   * D4). Enforced by the universal predicate for automatic and tool reads.
   */
  sharedAudience?: boolean
  clearance?: Sensitivity
  compartments?: string[] | null
  /** Source mutations, independently bounded by read reach. Omission is legacy only. */
  mutationCompartments?: string[] | null
  /** Effective Project grant. null/undefined is universe; [] is General-only. */
  projectIds?: string[] | null
  /**
   * Bypass the member RLS policy and rely **solely** on the
   * `buildAccessPredicate` WHERE-clause for gating. Only for trusted
   * non-member reads where `userId` is not a workspace member and would
   * otherwise be hidden by RLS — specifically the anonymous public-share
   * render path, whose principal is synthetic. Store reads honour this by
   * running the bare `query()` (system_bypass-enabled) instead of
   * `queryWithRLS(userId, …)`.
   *
   * SAFETY: only ever set together with a pinned `clearance` (e.g.
   * `'public'`). `systemRead: true` with `clearance: undefined` would
   * expose every sensitivity tier — the predicate's clearance clause is
   * the containment.
   *
   * Two producers, both non-member principals by construction:
   *  • `buildPublicAccessContext` — the anonymous public-share render,
   *    pinned to `clearance: 'public'`.
   *  • the `assistant-full` public lane (`routes/public-turn.ts`) — the
   *    chat link and a keyed API key with `anonymous_context = 'full'`,
   *    pinned to the ASSISTANT's own clearance. Before this existed the
   *    lane read an empty brain: it raised the application clearance
   *    ceiling but left member RLS in front of every row.
   *
   * READ paths only, and that is load-bearing rather than incidental —
   * writes stay on `queryWithRLS` under the synthetic principal, so the
   * database is what refuses them.
   */
  systemRead?: boolean
  /**
   * Memory-only alternate projection for an authenticated external client.
   * `packages/api/src/db/memory-access-predicate.ts` consumes this field;
   * the universal `buildAccessPredicate` deliberately ignores it so the
   * exception can never widen entities, knowledge, files, connectors, or any
   * other resource family.
   *
   * A matching memory must still be exact on workspace, non-NULL user,
   * non-NULL assistant, sensitivity <= internal, and this single compartment.
   * Only the external Tier-1 public-turn path may populate the field.
   */
  clientSelfMemory?: {
    compartment: string
    /** Canonical conversation limit. The separate read must still fit here. */
    destination?: ExecutionDestinationScope
  }
  /**
   * Permission model v2 read authority, present only when the workspace's v2
   * read flag is on. The predicate then evaluates department and tier from
   * this grant alone (see `department-read.ts`).
   */
  departmentRead?: DepartmentReadGrant
}

export type AssistantKind = 'primary' | 'standard' | 'app'
