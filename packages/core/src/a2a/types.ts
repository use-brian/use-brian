/**
 * A2A wire-format types for `consultAssistant`.
 *
 * Pragmatic adoption of Google A2A's noun model (Task / A2AMessage / Part /
 * Artifact) without the JSON-RPC envelope. In-process today; a thin binding
 * layer maps these types onto A2A's spec shape when external endpoints land.
 *
 * Naming note: this module's `Capability` is what an assistant exposes to
 * external callers (one declared action with typed I/O and a constrained tool
 * surface). It is NOT the same concept as `SkillMeta` in
 * `packages/core/src/skills/`, which models internal markdown prompt bundles
 * the assistant loads to guide its own behavior. At the wire binding,
 * `Capability` serializes into A2A spec's `AgentCard.skills[]` field.
 *
 * See docs/architecture/integrations/a2a.md for the full spec.
 *
 * [COMP:a2a/types]
 */

import type { z } from 'zod'
import type { ResearchDepthConfig } from '../engine/research-depth.js'
import type { ErrorCode } from './limits.js'
import type { WorkspaceCredentialDelegation } from '@use-brian/agent-runtime/security/workspace-delegation.js'

// ── Identity ────────────────────────────────────────────────────────────

/**
 * Top-level entry points that can initiate a consult chain. Includes
 * `'a2a-external'` from day one so the deferred external-endpoint work is a
 * binding implementation, not an enum migration.
 */
export type ChannelType =
  | 'web'
  | 'telegram'
  | 'slack'
  | 'feishu'
  | 'cron'
  | 'workflow'
  | 'a2a-external'

/**
 * Carried in every `ConsultRequest` so the destination can resolve sharing
 * rules and authorization.
 */
export type CallerIdentity = {
  workspaceId: string
  assistantId: string
  /** `null` for cron / workflow / system-initiated callers. */
  userId: string | null
  channelType: ChannelType
}

// ── Parts ───────────────────────────────────────────────────────────────

/**
 * Discriminated union over content kinds. Building block of `A2AMessage` and
 * `Artifact`. Mirrors A2A spec's Part discriminator exactly.
 */
export type Part =
  | { kind: 'text'; text: string }
  | {
      kind: 'file'
      mimeType: string
      ref:
        | { type: 'inline'; bytes: string }
        | { type: 'url'; uri: string }
    }
  | { kind: 'data'; data: Record<string, unknown> }

// ── Messages and Artifacts ──────────────────────────────────────────────
// Spec rule: messages = conversation, artifacts = result. Conflating them
// is one of the most common A2A implementation bugs; we keep them separate.

export type A2AMessage = {
  messageId: string
  role: 'user' | 'agent'
  parts: Part[]
  contextId?: string
  taskId?: string
}

export type Artifact = {
  artifactId: string
  /** Human-readable label, e.g. "threads-post-id". */
  name?: string
  parts: Part[]
}

// ── Tasks ───────────────────────────────────────────────────────────────

export type TaskState =
  | 'submitted'
  | 'working'
  /** Destination is asking caller for more input (A2A spec state; unused by the in-process transport). */
  | 'input_required'
  /** External caller needs auth (deferred — external endpoints only). */
  | 'auth_required'
  | 'completed'
  | 'failed'
  | 'canceled'

export type TaskStatus = {
  state: TaskState
  /**
   * Optional. For `input_required`: question for the caller. For `failed`:
   * error explanation. For terminal success states: typically omitted.
   */
  message?: A2AMessage
  /** ISO 8601. */
  timestamp: string
}

export type Task = {
  taskId: string
  contextId: string
  status: TaskStatus
  artifacts: Artifact[]
  /**
   * Populated only in free mode for multi-turn conversation context.
   * Restricted-mode capability invocations leave this undefined.
   */
  history?: A2AMessage[]
}

// ── Capability surface ──────────────────────────────────────────────────

/**
 * One declared external action a specialist assistant can perform.
 *
 * `id` format: `<domain>.<entity>.<action>` namespaced dot-path, lowerCamelCase
 * per segment. Examples: `distribution.threads.publishPost`,
 * `crm.contact.create`.
 *
 * `exposedTools` is the **single source of truth for leafness**: a capability
 * is a leaf iff `'consultAssistant' ∉ exposedTools`. The destination's query
 * loop receives only these tool names when running this capability.
 */
export type Capability = {
  id: string
  name: string
  description: string
  inputSchema: z.ZodType<unknown>
  outputSchema?: z.ZodType<unknown>
  exposedTools: string[]
}

/**
 * Directory entry for a specialist assistant. The actual registry that holds
 * cards is §3's responsibility — this type defines the row shape.
 */
export type SpecialistCard = {
  assistantId: string
  workspaceId: string
  name: string
  description: string
  capabilities: Capability[]
  /** Whether this specialist accepts free-mode (no `capabilityId`) consultation. */
  acceptsFreeChat: boolean
}

// ── Loop-prevention envelope ────────────────────────────────────────────

/**
 * Required on every `ConsultRequest`. Three layered defenses:
 *
 * - `path`: visited set (assistantIds, ordered first-caller → most recent).
 *   Cycle detected if `target.assistantId ∈ path`.
 * - `depth`: hard cap (mode-specific via `CONSULT_LIMITS`). Denormalized;
 *   `depth === path.length` always.
 * - `budget`: remaining consults allowed in this top-level chain. Initialized
 *   from `INITIAL_BUDGET[entryPoint]` at top level; decremented per consult.
 *
 * See docs/architecture/integrations/a2a.md → "Loop prevention".
 */
export type ConsultChain = {
  path: string[]
  depth: number
  budget: number
}

// ── The primitive ───────────────────────────────────────────────────────

/**
 * Mode discriminator: `target.capabilityId` present = restricted mode (typed
 * input, fixed tool surface, structured artifact result). Absent = free mode
 * (free-text conversation, full tool surface, conversational reply).
 */
/** Declared next to its schema in the runtime security subset; one symbol. */
export type { WorkspaceCredentialDelegation }
export type ConsultRequest = {
  callerWorkspaceDelegation?: WorkspaceCredentialDelegation
  /** Server-owned starting ceiling, never a model or public request argument. */
  callerAccessCeiling?: import('@use-brian/agent-runtime/security/access-ceiling.js').AccessCeiling
  callerDestination?: import('@use-brian/agent-runtime/security/destination-scope.js').ExecutionDestinationScope
  callerSharedAudience?: boolean
  /** Server-owned high-water evidence behind the question, never a tool argument. */
  callerScopeEvidence?: import('@use-brian/agent-runtime/security/context-scope.js').ScopeEvidence
  target: {
    workspaceId: string
    assistantId: string
    capabilityId?: string
  }
  message: A2AMessage
  /** Continues an existing context if set; starts a new context if absent. */
  contextId?: string
  /** Trusted scope inherited from the caller turn/workflow snapshot. */
  contextScope?: {
    groupId: string | null
    projectId: string | null
  }
  /**
   * Optional per-consult tool allow-list. When set, the destination's query
   * loop is restricted to *only* these tool names — the final filter applied
   * after mode resolution. Set by workflow `assistant_call` steps that pin a
   * `tools` restriction. Absent = the destination's normal tool surface.
   */
  allowedTools?: string[]
  /**
   * Frozen run-wide external-client authority. Only the workflow executor
   * sets it; the callee revalidates the live API key and reconstructs the
   * isolated shadow context before any model call.
   */
  externalClientPrincipal?: {
    apiKeyId: string
    externalUserId: string
  }
  /**
   * Optional allow-list of brain skill slugs to offer the callee. Set by a
   * workflow `assistant_call` step carrying a `skills` field. When non-empty
   * the callee executor injects the `useSkill` tool over exactly these skills
   * (each still gated by the callee assistant's enablement + clearance) and
   * appends the matching "Available Skills" prompt fragment. Absent / empty =
   * no skill surface (the historical A2A behavior). Independent of
   * `allowedTools` — skills are injected after that filter.
   */
  skills?: string[]
  /**
   * Optional list of brain skill slugs the callee is FORCED to run. Set by a
   * workflow `assistant_call` step carrying an `enforcedSkills` field. Each
   * (governance-passing) skill's instructions are injected into the callee
   * system prompt under a `# Required Skills` block instead of being offered
   * via `useSkill`, so the callee runs them regardless of its own choice.
   * Same enablement + clearance gating as `skills`; an enforced slug is not
   * also offered for discovery. Absent / empty = no enforced skills.
   */
  enforcedSkills?: string[]
  /**
   * Optional research-depth override for the callee's agentic loop. Set by a
   * workflow `assistant_call` step (or a scheduled job, via its one-step
   * workflow) carrying a `depth` field. Absent = the callee's default budget.
   * See `packages/core/src/engine/research-depth.ts`.
   */
  depth?: ResearchDepthConfig
  /**
   * Optional model alias for the callee's query loop — set by a workflow's
   * top-level `modelAlias` so every `assistant_call` step uses the workflow's
   * configured tier. Resolved against `MODEL_MAP` at call time; absent =
   * historical default (Pro tier).
   */
  modelAlias?: 'standard' | 'pro' | 'max'
  /**
   * Optional user-channel delivery target. Set by workflow `assistant_call`
   * steps that carry a `deliver` field (scheduled-job reminders). When
   * present, the callee executor surfaces `ask`-policy tool confirmations to
   * this channel instead of stripping them. Absent = ordinary A2A — the
   * inter-assistant approval was already granted, so confirmations are
   * stripped. See docs/architecture/engine/scheduled-jobs.md →
   * "Deferred confirmations".
   */
  deliver?: {
    channelType: 'web' | 'telegram' | 'slack' | 'whatsapp' | 'msteams' | 'custom' | 'feishu'
    channelId: string
    channelIntegrationId?: string
    /** Native thread resolved by the workflow executor before the callee runs. */
    threadRef?: string
    replyToTrigger?: {
      actorId: string
      recipientType: 'individual' | 'group'
      providerAccountId: string
      occurredAt: string
    }
  }
  /**
   * Optional page anchor for a workflow `assistant_call` step. Always a
   * concrete `saved_views` id by the time it is on the wire — the workflow
   * executor resolves `{ create }` / `{ fromStep }` variants to a flat uuid
   * before the consult. The callee executor gates access (RLS + workspace +
   * clearance), injects the doc tools, and runs the callee with
   * `ToolContext.docViewId` set — a doc-anchored session, exactly like an
   * interactive doc chat turn. See
   * docs/architecture/features/workflow.md → "assistant_call page anchor".
   */
  pageAnchorId?: string
  /**
   * Originating workflow id, set for a workflow `assistant_call` step. Two
   * uses in the callee executor: (1) memory continuity — memories the step
   * writes are auto-tagged `workflow:<id>` and prior-run memories carrying
   * that tag are surfaced so a recurring workflow saves only new facts; (2)
   * a stable session/worker scope key. Absent for ordinary askAssistant
   * consults. See docs/architecture/features/workflow.md →
   * "assistant_call memory continuity".
   */
  workflowId?: string
  /**
   * Optional blueprint slug to FILL on a research `assistant_call` step
   * (structural-synthesis P4). When set together with `pageAnchorId` on a
   * research-tier step, the callee executor runs the research fan-out as the
   * gather, then fills this blueprint into the anchored page via the synthesis
   * engine (structured authoring) instead of free-form authoring. A built-in
   * skill id, workspace skill slug, or page-template id. Absent → free authoring.
   * See docs/architecture/brain/structural-synthesis.md → "The three fill modes".
   */
  blueprintId?: string
  /**
   * The originating workflow RUN id, set alongside `workflowId` for a
   * workflow `assistant_call` step. Blueprint records the callee saves are
   * stamped `source_kind='workflow', source_id=<runId>` so the next run's
   * `{{lastRun.output.<key>}}` resolves to this run's typed output. Absent
   * for ordinary askAssistant consults.
   */
  workflowRunId?: string
  /** Engine-owned step identity for destination-bound publication consent. */
  workflowStepId?: string
  /**
   * Internal prompt-attribution context for workflow assistant calls. The
   * actor stays in `caller.userId`; this envelope carries only operation
   * identity and an optional frozen email/tool applicability key. It is never
   * rendered into model text.
   */
  decisionContext?: {
    operationId: string
    externalPrincipal: boolean
    applicability?: {
      kind: 'email' | 'tool'
      key?: string | null
    }
  }
  caller: CallerIdentity
  chain: ConsultChain
}

export type ConsultResponse = {
  /** Notification completed; the human answer is a subsequent chat turn, not task resume. */
  question?: import('@use-brian/agent-runtime/tools/base/ask-question.js').AssistantQuestion
  task: Task
  /** Internal high-water evidence from the callee's surfaced context/tools. */
  scopeEvidence?: import('@use-brian/agent-runtime/security/context-scope.js').ScopeEvidence
  /** Exact provider address and record binding verified during generation. */
  deliveryDestination?: { channelId: string; binding: string }
}

// ── Errors ──────────────────────────────────────────────────────────────

/**
 * JSON-RPC-shaped error. The optional `reason` field carries a stable string
 * tag for chain-rejection cases (`cycle_detected` / `depth_exceeded` /
 * `budget_exhausted`) so the caller's LLM can adapt rather than crash.
 */
export type ConsultError = {
  code: ErrorCode
  message: string
  reason?:
    | 'cycle_detected'
    | 'depth_exceeded'
    | 'budget_exhausted'
    | 'capability_not_found'
    | 'sharing_blocked'
    | 'input_invalid'
  data?: unknown
}

// ── Transport ───────────────────────────────────────────────────────────

/**
 * In-process today; JSON-RPC/HTTP binding later. Same interface either way —
 * §3's call sites do not change when external endpoints land.
 *
 * Cancellation (`tasks/cancel`) and streaming are deferred and will be added
 * at the same time as external endpoints.
 */
export interface ConsultTransport {
  send(request: ConsultRequest): Promise<ConsultResponse>
}
