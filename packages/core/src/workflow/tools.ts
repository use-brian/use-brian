import { WorkspaceCredentialDelegationSchema } from '@use-brian/agent-runtime/security/workspace-delegation.js'
/**
 * Chat tools for the workflow primitive.
 *
 * Seven tools:
 *   - proposeWorkflow   — validate a draft definition; return summary +
 *                         warnings. No DB writes. Confirmation step for
 *                         both create and edit.
 *   - createWorkflow    — persist a validated definition (new workflow).
 *   - updateWorkflow    — patch an existing workflow's definition / name /
 *                         description / enabled. Re-validates the definition.
 *   - getWorkflow       — full detail read (definition + metadata). The read
 *                         the model needs to edit a workflow; `listWorkflows`
 *                         is summary-only.
 *   - runWorkflow       — manual trigger. Returns terminal outcome (or
 *                         awaiting_wait when Phase B activates).
 *   - listWorkflows     — workspace-scoped list.
 *   - getWorkflowRun    — step trail + status for a run.
 *
 * Phase B adds `scheduleWorkflow`. Authoring stays the same; the scheduling
 * tool is registered alongside this set in `apps/api/src/index.ts` so the
 * model sees a coherent surface.
 *
 * [COMP:workflow/tools]
 */

import { z } from 'zod'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { buildTool, type Tool, type ToolContext } from '@use-brian/agent-runtime/tools/types.js'
import { isAttendedTurn } from '@use-brian/agent-runtime/tools/capability-gate.js'
import { accessCeilingContains, pinToolAuthoringAuthority, type AuthoringAuthority } from '../security/index.js'
import { NO_TOOL_TIMEOUT } from '@use-brian/agent-runtime/engine/tool-executor.js'
import { CrmDomainEventTypeSchema } from '../application-platform/operation-contract.js'
import {
  CURRENT_CHAT_CHANNEL_ID,
  maxFanOutWidth,
  WorkflowDefinitionSchema,
  WorkflowTriggerSchema,
  STEP_TYPE_VALUES,
  WORKFLOW_TRIGGER_KINDS,
  WORKFLOW_EVENT_SOURCE_TYPES,
} from './schemas.js'
import { TASK_LIFECYCLE_ACTIONS } from './task-event-trigger.js'
import { KNOWLEDGE_LIFECYCLE_ACTIONS } from './knowledge-event-trigger.js'
import { parallelRegionSteps } from './graph.js'
import { stepAdvisories } from './advisories.js'
import { RESERVED_OUTCOME_VAR_NAMES } from './types.js'
import type {
  AssistantCallStep,
  WorkflowDefinition,
  WorkflowRecord,
  WorkflowRunRecord,
  WorkflowRunStore,
  WorkflowStepRunRecord,
  WorkflowStore,
  WorkflowTrigger,
  WorkflowTriggerKind,
} from './types.js'
import {
  advanceWorkflowRun,
  type DeliverToChannel,
  type ExecutorDeps,
  type RunOutcome,
} from './executor.js'
import {
  clearWorkflowScheduleTriggers,
  syncWorkflowScheduleTrigger,
  staticPageAnchorId,
} from './scheduled-trigger.js'
import type { JobStore, ScheduledJob } from '../scheduling/types.js'
import { computeNextRun, type StructuredSchedule } from '../scheduling/schedule.js'
import { CRON_TURN_FRAMING } from './one-step.js'
import {
  coerceDeliverChannel,
  describeDelivery,
  formatRelativeTime,
  resolveDeliveryChannel,
  resolveTargetViewDetailed,
  sendDeliveryConfirmation,
  type DeliveryTargetResolver,
  type ViewWorkspaceResolver,
} from '../scheduling/delivery-resolution.js'
import { loadBuiltinSkills } from '../skills/loader.js'

/** Per-user cap on enabled recurring schedules — mirrors createScheduledJob. */
const MAX_ENABLED_RECURRING = 100

export type WorkflowToolEvent =
  | { type: 'workflow_created'; workflowId: string; name: string; userId: string; workspaceId: string }
  | { type: 'workflow_updated'; workflowId: string; name: string; userId: string; workspaceId: string }
  | { type: 'workflow_run_started'; runId: string; workflowId: string; trigger: WorkflowTriggerKind }

export type WorkflowToolDeps = {
  workflowStore: WorkflowStore
  runStore: WorkflowRunStore
  /** Executor-scoped deps; `runStore` and `workflowStore` are shared. */
  executorDeps: ExecutorDeps
  onEvent?: (event: WorkflowToolEvent) => void
  /** Enumerates the only stable keys accepted by CRM event `match.tags`. */
  listCrmWorkflowEventFilterKeys?: (workspaceId: string) => Promise<string[]>
  /**
   * Page-anchor authoring lookup — backs the `assistant_call.page`
   * existence + workspace checks in proposeWorkflow / createWorkflow /
   * updateWorkflow. Implemented over `savedViewStore.getById` (RLS-scoped
   * to the AUTHORING user). Absent (tests, minimal boots) = store-backed
   * checks are skipped; the runtime gate in the callee executor stays
   * authoritative.
   */
  resolvePageAnchor?: (
    userId: string,
    pageId: string,
  ) => Promise<{ workspaceId: string; state: 'draft' | 'saved'; name: string } | null>
  /**
   * Workspace-skill listing for the `assistant_call` skill-attachment checks
   * in proposeWorkflow / createWorkflow / updateWorkflow (`skillAttachmentIssues`):
   * a dangling attached slug is an error; a workspace skill named in prompt
   * prose but not attached is a warning. Implemented over
   * `skillStore.listForWorkspace` (RLS-scoped to the AUTHORING user). Absent
   * (tests, minimal boots) = store-backed checks are skipped; the callee's
   * runtime governance gate stays authoritative. See
   * docs/architecture/features/workflow.md → "assistant_call skills".
   */
  listAuthorableSkills?: (
    userId: string,
    workspaceId: string,
  ) => Promise<Array<{ slug: string; name: string }>>
  /**
   * Safe API-key metadata for chat authoring of an external-client workflow.
   * The API implementation is RLS-gated and never returns plaintext or hash.
   */
  listAuthorableClientApiKeys?: (
    userId: string,
    assistantId: string,
  ) => Promise<Array<{
    id: string
    assistantId: string
    name: string
    scope: 'chat' | 'agent'
    audience: 'external' | 'internal'
    anonymousContext: 'thin' | 'full'
    toolPolicy: 'assistant' | 'public_research'
    status: 'active' | 'revoked'
    createdAt: string
    lastUsedAt: string | null
  }>>
  /**
   * The workflow's ACTUAL firing rows (any creator, any channel) — backs the
   * `triggerJobs` field on `getWorkflow` so drift between the
   * `workflows.trigger` column and reality is visible (the 2026-06-10
   * incident: trigger said "manual" while two hourly cron jobs fired).
   * Wired from `jobStore.listFiringJobsForWorkflowSystem`; the tool
   * authorizes via the workspace-scoped workflow read before calling.
   * Absent (tests, minimal boots) → `triggerJobs` is omitted.
   *
   * Channel-blind on purpose: a delivery-backed reminder fires from a row
   * carrying its messaging channel, and surfacing only `channel_type='workflow'`
   * rows here hid a duplicate 09:00 row on the one screen opened to find it
   * (2026-08-08).
   */
  listTriggerJobs?: (workflowId: string) => Promise<
    Array<{
      id: string
      schedule: unknown
      timezone: string
      enabled: boolean
      nextRunAt: Date
      lastStatus: string | null
      userId: string
    }>
  >
  /**
   * Authoring-time tool-name check — `true` iff a name is a registered
   * built-in tool. Backs the `tool_call` warning that catches a hallucinated
   * tool name (e.g. `search`) before it fails the run with `tool_not_found`.
   * Wired from the live tool registry (`allTools.has`) so it also sees the
   * MCP gateway tools. A connector action is not in this set and surfaces a
   * (still-accurate) "ensure the connector is connected" hint. Absent (tests,
   * minimal boots) → the check is skipped.
   */
  isKnownTool?: (toolName: string) => boolean
  /**
   * Authoring-time exact lookup against the scoped runtime registry. Unlike
   * `isKnownTool`, this resolves connected custom HTTP/CLI tools for the
   * workflow's workspace and acting assistant.
   */
  resolveKnownWorkflowTools?: (args: {
    userId: string
    workspaceId: string
    assistantId: string
    toolNames: string[]
    authoringAuthority: AuthoringAuthority
    contextGroupId: string | null
    contextProjectId: string | null
  }) => Promise<string[]>
  /**
   * Scheduling substrate — lets the authoring tools attach a schedule trigger
   * in one call (scheduling-authoring-unification). `jobStore` + `resolvePrimary`
   * back the workflow-trigger row; the delivery resolvers port the reminder
   * ergonomics (topic capture, confirmation ping, target label) onto the
   * workflow path. All optional: absent → a `schedule` trigger is rejected with
   * a clear message and the tools behave exactly as before.
   * See docs/architecture/features/workflow.md.
   */
  jobStore?: JobStore
  resolvePrimary?: (workspaceId: string) => Promise<string | null>
  resolveDeliveryTarget?: DeliveryTargetResolver
  deliverToChannel?: DeliverToChannel
  resolveViewWorkspace?: ViewWorkspaceResolver
  /**
   * Authoring-time delivery-target reachability check (the `channel_not_found`
   * incident). For a step's resolved `(channelType, channelId)` it confirms the
   * target is actually postable — Slack: the BYO bot's token is valid AND the
   * channel resolves via `conversations.info` (a non-Slack session stamping a
   * web/Telegram session id as the Slack channel is the exact failure mode).
   * Returns `{ ok:false, reason }` so the authoring tools block create/update
   * instead of persisting a workflow whose every fire silently fails delivery.
   * Absent (tests, minimal boots) → the check is skipped and the executor's
   * best-effort soft-fail stays the only guard. See
   * docs/architecture/engine/scheduled-jobs.md → "Channel delivery".
   */
  validateDeliveryTarget?: (args: {
    workspaceId?: string
    assistantId: string
    channelType: 'telegram' | 'slack' | 'whatsapp' | 'feishu'
    channelId: string
    channelIntegrationId?: string
  }) => Promise<{ ok: boolean; reason?: string }>
  /**
   * Authoring-time connector preflight (the GitHub `Bad credentials` incident).
   * Given a tool name a step references (`tool_call.toolName` or an
   * `assistant_call.tools[]` entry), resolves the owning built-in connector and
   * probes its credentials with one cheap authenticated call. Returns `null`
   * when the name is NOT a built-in connector tool (a first-party / brain tool —
   * nothing to preflight), else `{ ok, provider, reason, policy }`. `ok:false`
   * blocks authoring so a workflow can't be created against a connector that is
   * disconnected or whose token is revoked/expired. `policy` is the tool's
   * effective allow/ask/block policy (registry default tightened by the user's
   * L1/L2 rows, resolved against `assistantId` when given): an `ask`/`block`
   * tool pinned on an `assistant_call` step blocks authoring too — the callee
   * surface drops non-`allow` tools at run time, so the step as authored can
   * never execute it (a `tool_call` step, which pauses in the unified
   * Approvals queue, is the approved path). Absent → skipped. See
   * docs/architecture/features/workflow.md → "Authoring validation".
   */
  preflightConnectorTool?: (args: {
    userId: string
    toolName: string
    assistantId?: string
    /**
     * The workspace/team id the workflow is authored in, so the credential
     * probe resolves team-native + team-grant sources the same way the runtime
     * does (not just the per-user store). Absent → per-user only.
     */
    workspaceId?: string | null
  }) => Promise<{
    ok: boolean
    provider: string
    reason?: string
    policy?: 'allow' | 'ask' | 'block'
  } | null>
  /**
   * Authoring-time Slack channel discovery — backs the `listSlackChannels`
   * tool so the model can target a real Slack channel id (`C…`/`G…`) from any
   * session (including web/Telegram) instead of guessing, then set it on the
   * step's `deliver.channelId`. With no `channelId`, enumerates the BYO bot's
   * channels via Slack `conversations.list`; with a concrete id, performs the
   * authoritative `conversations.info` lookup so browse-list absence is never
   * confused with lack of access. Absent (tests, minimal boots) → the tool
   * reports that discovery is unavailable. See docs/architecture/features/workflow.md.
   */
  listSlackChannels?: (args: { assistantId: string; channelId?: string }) => Promise<
    | { ok: true; channels: Array<{ id: string; name: string; isMember: boolean }>; note?: string }
    | { ok: false; reason: string }
  >
  /**
   * Authoring-time Slack member discovery — backs the `listSlackMembers`
   * tool so the model can embed real `<@U…>` mention ids in step prompts /
   * message text. Slack only notifies on real member ids; without a
   * directory the model improvises broken forms (`<@handle>`, plain
   * `@name`) that render as text and ping nobody (the mis-tagged standup
   * incident). Enumerates via Slack `users.list` (BYO token, `users:read`).
   * Absent (tests, minimal boots) → the tool reports discovery unavailable.
   */
  listSlackMembers?: (args: { assistantId: string }) => Promise<
    | { ok: true; members: Array<{ id: string; handle: string; displayName: string; realName: string }> }
    | { ok: false; reason: string }
  >
  /** Internal/test escape hatch. Production authoring must consume a proposal receipt. */
  allowLegacyDirectWrites?: boolean
  /**
   * Root secret the proposal-receipt HMAC key is derived from (boot passes
   * `JWT_SECRET`). Absent → a per-process random key.
   */
  proposalReceiptSecret?: string
}

const idShape = z.string().uuid()

/**
 * `getWorkflowRun`'s `runId` — DELIBERATELY not `idShape`. The interface
 * (`run-history.tsx`, the run-detail header) only ever shows an 8-character
 * prefix, never a full UUID, so a strict-UUID schema made the id the user
 * can actually see structurally invalid input. use-brian#278: the model
 * worked around that by zero-padding a short id into a fake UUID
 * (`090aa843` → `090aa843-0000-0000-0000-000000000000`), which the store
 * then correctly failed to find — silently turning "I cannot resolve this"
 * into "this run does not exist", a false claim about the user's own data.
 *
 * No `.min()` here: the "too short to resolve" rejection is a friendly,
 * explicit tool error from `resolveRunId` (see below), not a raw zod
 * validation failure — mirrors how `getMemory` / `saveMemory` accept a bare
 * `z.string()` id/prefix and resolve it in `execute()`.
 */
const runIdShape = z
  .string()
  .describe(
    'The run identifier: the full UUID, OR an identifier prefix of at least 8 characters — exactly what the interface shows under each run. ' +
      'Pass it VERBATIM, exactly as the interface displayed it or the user typed it. NEVER pad, truncate-then-extend, or invent characters to force it into a full UUID shape: a fabricated id resolves to nothing, and this tool cannot tell "you made this up" apart from "the run does not exist" — so a made-up id becomes a false claim about the user\'s data. ' +
      'If the id is too short, ambiguous, or does not resolve, this tool says so explicitly in its own words; trust that message over guessing the rest of the id yourself.',
  )

/** Minimum characters to attempt prefix resolution — matches exactly what
 *  the interface renders (`run.id.slice(0, 8)`). Shorter input is rejected
 *  outright rather than attempted, so a stray one- or two-character token
 *  can never scan the run table (use-brian#278). */
const RUN_ID_PREFIX_MIN_LEN = 8

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The only characters a UUID prefix can contain. Guards the store's
 *  `LIKE $1 || '%'` from wildcard injection — `%` and `_` are LIKE
 *  metacharacters, so an unvalidated prefix is a pattern rather than a
 *  prefix. See the rejection branch in `resolveRunId`. */
const RUN_ID_PREFIX_RE = /^[0-9a-f-]+$/i

/** Default bound on `getWorkflow`'s `recentRuns` — enough to answer "how did
 *  the last few runs go?" without flooding context with full history (the
 *  step trail stays behind `getWorkflowRun`, which has no such cap). */
const RECENT_RUNS_DEFAULT_LIMIT = 10

/**
 * Zod surface for an inline trigger on the authoring tools. Loosened to a
 * passthrough object so the tool accepts the discriminated union without
 * duplicating it (the query-loop converter would flatten the union's variants
 * into one merged object for Gemini anyway); `WorkflowTriggerSchema` is the
 * real validator applied in `execute`. Optional — omit to leave the workflow
 * `manual`.
 *
 * The description is the model's ALWAYS-ON knowledge of the trigger surface,
 * so it must be complete, closed-world, and true to what `execute` accepts —
 * the 2026-07 "Task Created event must be configured in the web builder"
 * hallucination was this text asserting event triggers were web-only while
 * the server accepted them here. Kind and source-type lists interpolate the
 * compile-time-checked constants from `schemas.ts`; never hand-write them.
 */
export const TRIGGER_INPUT_DESCRIPTION =
  `Optional trigger. The ONLY trigger kinds that exist: ${WORKFLOW_TRIGGER_KINDS.join(' | ')}. ` +
  `If the user asks to trigger on anything outside these kinds (and, for events, outside the source types below), that capability does not exist — say so plainly instead of improvising. Omit for manual (run on demand). ` +
  `\n- \`{ kind: "schedule", schedule: {type: "daily"|"weekly"|"monthly"|"once"|"cron", ...}, timezone?, mode?, delivery?: { channel: "telegram"|"slack"|"whatsapp"|"feishu" }, policy?: { silentUntilFire?, nagIntervalMins?, nagUntilKeyword? } }\` ` +
  `fires on a cadence in ONE call — scheduling is a workflow trigger, so no separate scheduling step or tool is needed. \`delivery.channel\` pushes the result to the user (for a recurring reminder the exact chat + Telegram topic are captured automatically from this session); \`policy\` covers "remind every N min until <keyword>" and silent-until-fire. ` +
  `\n- \`{ kind: "event", event: { sources: [{ source, match? }, ...] } }\` fires from a workspace signal and IS fully authorable here. The ONLY source types: ${WORKFLOW_EVENT_SOURCE_TYPES.join(' | ')}. ` +
  `Shapes: \`{ type: "connector", connectorInstanceId, provider }\` (a CONNECTED connector instance), \`{ type: "channel", channelIntegrationId, channel }\` (a connected chat integration; get channelIntegrationId from listChannels.integrationId, never listChannels.id), \`{ type: "page", pageId }\` (a doc page + its direct children), \`{ type: "task" }\` (the workspace's tasks — id-less), \`{ type: "knowledge" }\` (the workspace's knowledge base — id-less), \`{ type: "brand" }\` (workspace brand — id-less), \`{ type: "crm" }\` (committed CRM operations — id-less). ` +
  `\`match\` narrows firing: keywords / fromActors / inChannels / mentions / tags (task, knowledge, brand, and CRM events) / currentTags (task only, checks the task's full live tag set) / fromBots (default false — bot- or assistant-authored events only fire with \`fromBots: true\`). ` +
  `For a connected email account (\`provider: "imap"\`) source: \`mentions\` matches the addresses the mail was sent to (To/Cc, lowercase - scope a workflow to one alias with \`mentions: ["bd@example.com"]\`), \`inChannels\` the folder (\`["INBOX"]\`), \`fromActors\` the sender address; the mailbox's own sent mail, bulk and no-reply senders are bot events. The run's \`{{input.event.message_id}}\` is the id imapGetMessage reads and imapSendMessage takes as \`inReplyTo\`; \`{{input.event.to}}\` / \`sender\` / \`subject\` are also available. ` +
  `Task lifecycle actions are matched via \`match.inChannels\`: ${TASK_LIFECYCLE_ACTIONS.join(' / ')}. Use \`status_changed\` for any real transition (not creation or a same-status edit), and \`match.taskProjectIds\` for one or more explicit Project home UUIDs (task only, OR within the list). This does not grant access to the Project or match labels or visibility scope. Knowledge lifecycle actions, same axis: ${KNOWLEDGE_LIFECYCLE_ACTIONS.join(' / ')} — for knowledge, \`keywords\` matches the entry TITLE and \`tags\` its frontmatter tags; there is no path filter, so scope by path with a \`branch\` step on \`{{input.event.path}}\`. CRM event types, also via \`match.inChannels\`: ${CrmDomainEventTypeSchema.options.join(' / ')}; \`match.tags\` takes only stable definition/purpose/plan/event/ticket/pipeline/stage keys returned by the CRM catalog, never guessed labels. A connector/channel source id that does not reference a live connected source never fires — verify it is connected first. ` +
  `Each entry nests the source under a \`source\` key — e.g. a task tagged 'triage' is \`{ source: { type: "task" }, match: { inChannels: ["tagged"], tags: ["triage"] } }\` (do NOT flatten \`type\` to the entry top level). ` +
  `\n- \`{ kind: "webhook", match?: { condition } }\` fires from an external signed POST. The kind can be set here, but the webhook URL slug + signing secret are provisioned in the web builder — tell the user the workflow cannot receive deliveries until they complete that step there.`

const triggerInputSchema = z
  .object({ kind: z.enum(WORKFLOW_TRIGGER_KINDS) })
  .passthrough()
  .describe(TRIGGER_INPUT_DESCRIPTION)

/**
 * Pointer variant for `createWorkflow` / `updateWorkflow` — same accepted
 * shape, but the full contract text lives once, on `proposeWorkflow` (the
 * mandated first call), mirroring how `definition` docs work ("See
 * proposeWorkflow tool docs for the schema"). Embedding the full text on all
 * three tools tripled its per-turn token cost for no information gain
 * (`prompt-token-cost.test.ts` is the budget).
 */
const triggerInputSchemaRef = z
  .object({ kind: z.enum(WORKFLOW_TRIGGER_KINDS) })
  .passthrough()
  .describe(
    `Optional trigger — same contract as proposeWorkflow's \`trigger\` parameter (see it for the full shapes, event sources, and task actions). ` +
      `The ONLY kinds: ${WORKFLOW_TRIGGER_KINDS.join(' | ')}; anything else does not exist. All kinds are authorable here; only webhook slug/secret provisioning happens in the web builder.`,
  )

const clientBoundaryInputSchema = z
  .object({
    assistantId: z
      .string()
      .uuid()
      .describe('Concrete assistant UUID whose current external chat API-key configuration should be inherited.'),
    apiKeyName: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe('API-key label. Omit when the assistant has exactly one compatible key; required to disambiguate several.'),
    resolve: z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('static'),
        externalUserId: z.string().min(1).max(256),
      }).strict(),
      z.object({
        kind: z.literal('verified_email_pairing'),
      }).strict(),
      z.object({
        kind: z.literal('event_sender_map'),
        clients: z.array(z.object({
          sender: z.string().email().max(320),
          externalUserId: z.string().min(1).max(256),
        }).strict()).min(1).max(500),
      }).strict(),
    ]),
  })
  .strict()
  .describe(
    'Authoring-only lookup for "inherit this assistant public API-key client boundary". ' +
      'Pass the assistant id and client resolver; omit definition.principal. The server selects an active external chat key from safe metadata and stamps its row id into the proposal receipt. The assistant never receives the key secret or hash.',
  )

const PROPOSAL_RECEIPT_PREFIX = 'wf2'
/** Domain label for the receipt key: the same root secret signs other tokens. */
const PROPOSAL_RECEIPT_KEY_LABEL = 'workflow-proposal-receipt-v2'

/**
 * Derive the receipt HMAC key. The receipt is accepted from the caller on
 * stateless surfaces (brain MCP / Assistant MCP), so it must be unforgeable,
 * not merely corruption-evident. No secret (tests, a boot without JWT_SECRET)
 * → a per-process random key: receipts then do not survive a restart.
 */
function deriveProposalReceiptKey(secret: unknown): Buffer {
  if (typeof secret !== 'string' || !secret) return randomBytes(32)
  return createHmac('sha256', secret).update(PROPOSAL_RECEIPT_KEY_LABEL).digest()
}
const PROPOSAL_RECEIPT_MAX_CHARS = 500_000
const PROPOSAL_RECEIPT_MAX_JSON_BYTES = 1_000_000
const workflowTriggerReceiptSchema = WorkflowTriggerSchema as z.ZodType<WorkflowTrigger>

const createProposalInputSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  definition: WorkflowDefinitionSchema,
  trigger: workflowTriggerReceiptSchema.optional(),
  targetViewId: z.string().uuid().optional(),
  /** Trusted authoring-turn Project, frozen into the opaque receipt. */
  contextGroupId: z.string().uuid().nullable().optional(),
  contextProjectId: z.string().uuid().nullable().optional(),
})

const updateProposalInputSchema = z.object({
  workflowId: idShape,
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  definition: WorkflowDefinitionSchema.optional(),
  enabled: z.boolean().optional(),
  trigger: workflowTriggerReceiptSchema.optional(),
  targetViewId: z.string().uuid().nullable().optional(),
  /** Deliver-strip guard escape hatch — travels in the receipt from proposeWorkflow. */
  confirmDeliveryRemoval: z.boolean().optional(),
})

const scopeGrantSchema = z.union([z.null(), z.array(z.string().min(1))])
const authoringAuthoritySchema: z.ZodType<AuthoringAuthority> = z.object({
  workspaceDelegation: WorkspaceCredentialDelegationSchema.optional(),
  version: z.literal(1),
  assistantId: z.string().min(1),
  ceiling: z.object({
    workspaceId: z.string().min(1), userId: z.string().min(1),
    clearance: z.enum(['public', 'internal', 'confidential']),
    compartments: scopeGrantSchema, mutationCompartments: scopeGrantSchema,
    projectIds: scopeGrantSchema, visibilityAssistantIds: scopeGrantSchema,
  }).strict(),
}).strict()
const workflowProposalReceiptSchema = z.discriminatedUnion('action', [
  z.object({ version: z.literal(2), action: z.literal('create'), input: createProposalInputSchema, authoringAuthority: authoringAuthoritySchema }),
  z.object({ version: z.literal(2), action: z.literal('update'), input: updateProposalInputSchema, authoringAuthority: authoringAuthoritySchema }),
])

type WorkflowProposalReceipt = z.infer<typeof workflowProposalReceiptSchema>

function receiptAuthorityAvailable(saved: AuthoringAuthority, context: ToolContext): boolean {
  try {
    const current = pinToolAuthoringAuthority(context)
    return current.assistantId === saved.assistantId
      && accessCeilingContains(current.ceiling, saved.ceiling)
  } catch {
    return false
  }
}

/** Recover the latest proposal unless a later successful workflow write consumed it. */
export function latestWorkflowProposalReceipt(messages: readonly { content: unknown }[]): string | undefined {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const content = messages[messageIndex]?.content
    if (!Array.isArray(content)) continue
    for (let blockIndex = content.length - 1; blockIndex >= 0; blockIndex--) {
      const block = content[blockIndex]
      if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'tool_result') continue
      const result = block as { name?: unknown; content?: unknown; isError?: unknown }
      if (result.isError === true) continue
      if (result.name === 'createWorkflow' || result.name === 'updateWorkflow') return undefined
      if (result.name !== 'proposeWorkflow' || typeof result.content !== 'string') continue
      try {
        const parsed = JSON.parse(result.content) as { proposalReceipt?: unknown }
        return typeof parsed.proposalReceipt === 'string' ? parsed.proposalReceipt : undefined
      } catch {
        // Oversized tool results may be capped after the receipt field, leaving
        // invalid trailing JSON. The receipt alphabet needs no JSON escapes, so
        // recover that first field without accepting arbitrary prose.
        const match = result.content.match(/"proposalReceipt":"(wf2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)"/)
        return match?.[1]
      }
    }
  }
  return undefined
}

function encodeProposalReceipt(receipt: WorkflowProposalReceipt, key: Buffer): string {
  const compressed = deflateRawSync(Buffer.from(JSON.stringify(receipt), 'utf8'))
  const body = compressed.toString('base64url')
  const signature = createHmac('sha256', key).update(compressed).digest('base64url')
  return `${PROPOSAL_RECEIPT_PREFIX}.${body}.${signature}`
}

function decodeProposalReceipt(value: string, key: Buffer):
  | { ok: true; receipt: WorkflowProposalReceipt }
  | { ok: false; error: string } {
  if (value.length > PROPOSAL_RECEIPT_MAX_CHARS) {
    return { ok: false, error: 'The workflow proposal receipt is too large. Re-propose the workflow.' }
  }
  const [prefix, body, signature, extra] = value.split('.')
  if (prefix !== PROPOSAL_RECEIPT_PREFIX || !body || !signature || extra !== undefined) {
    return { ok: false, error: 'The workflow proposal receipt is malformed. Re-propose the workflow.' }
  }
  try {
    const compressed = Buffer.from(body, 'base64url')
    const expected = Buffer.from(createHmac('sha256', key).update(compressed).digest('base64url'))
    const received = Buffer.from(signature)
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
      return { ok: false, error: 'The workflow proposal receipt changed after validation. Re-propose the workflow.' }
    }
    const json = inflateRawSync(compressed, { maxOutputLength: PROPOSAL_RECEIPT_MAX_JSON_BYTES }).toString('utf8')
    const parsed = workflowProposalReceiptSchema.safeParse(JSON.parse(json))
    if (!parsed.success) {
      return { ok: false, error: 'The workflow proposal receipt is invalid. Re-propose the workflow.' }
    }
    return { ok: true, receipt: parsed.data }
  } catch {
    return { ok: false, error: 'The workflow proposal receipt could not be read. Re-propose the workflow.' }
  }
}

const proposalReceiptInput = z
  .string()
  .max(PROPOSAL_RECEIPT_MAX_CHARS)
  .describe('Opaque receipt returned by the successful proposeWorkflow call. Copy it exactly; do not reconstruct workflow fields.')

const receiptWriteInputSchema = z.object({ proposalReceipt: proposalReceiptInput })

const legacyCreateWorkflowInputSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
  definition: z
    .object({
      startStepId: z.union([z.string(), z.array(z.string())]),
      steps: z.array(z.unknown()),
    })
    .passthrough(),
  trigger: triggerInputSchemaRef.optional(),
  targetViewId: z.string().uuid().optional(),
})

const legacyUpdateWorkflowInputSchema = z.object({
  workflowId: idShape,
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  definition: z
    .object({
      startStepId: z.union([z.string(), z.array(z.string())]),
      steps: z.array(z.unknown()),
    })
    .passthrough()
    .optional(),
  enabled: z.boolean().optional(),
  trigger: triggerInputSchemaRef.optional(),
  targetViewId: z.string().uuid().nullable().optional(),
  confirmDeliveryRemoval: z.boolean().optional(),
})

/**
 * Schedule-trigger failure when the scheduling backend is not wired on this
 * surface. The workflow itself is unaffected — say so, and name the
 * recovery (author without a trigger; add the schedule in the web builder).
 */
const SCHEDULING_UNAVAILABLE =
  'The scheduling backend is not wired on this surface, so a schedule trigger cannot be created or updated here. The workflow definition itself is fine — retry without `trigger` (or with `trigger: null`) to save it, and tell the user to add the schedule in the web Workflow builder. Retrying with the same trigger here will fail the same way.'

/** Workflow-id miss: name the id, the discovery tool, and the retry verdict. */
function workflowNotFound(workflowId: string): string {
  return `Workflow ${workflowId} not found in this workspace. Call listWorkflows to see the workflows that exist and re-issue with an id from that list. Do NOT retry this exact id.`
}

/**
 * Channel types whose principal is a KEY, not a person in a chat: the brain
 * MCP (`programmatic`), the assistant MCP, and the public API. On those, the
 * old remedy ("switch to a workspace-scoped chat") is an instruction the
 * caller cannot follow — an external MCP agent has no chat to switch to, and
 * the missing binding is a property of the credential it authenticated with.
 */
const KEYED_AGENT_CHANNELS = new Set(['programmatic', 'assistant_mcp', 'api'])

/**
 * The workspace gate for every workflow tool. The REMEDY branches on who is
 * calling, because the two principals fix this
 * differently and an unfollowable instruction is worse than none: a chat user
 * opens a workspace-scoped chat; a keyed agent cannot, and needs its key
 * re-scoped. Unknown surfaces get the neutral both-ways sentence rather than
 * a guess (docs/architecture/engine/tool-executor.md → "Failure copy").
 */
function workspaceGate(
  context: Pick<ToolContext, 'workspaceId' | 'channelType' | 'attended' | 'executionContext'>,
): { data: string; isError: true } | null {
  if (!context.workspaceId) {
    const remedy = KEYED_AGENT_CHANNELS.has(context.channelType ?? '')
      ? 'The credential this call authenticated with is not workspace-scoped, and no argument change ' +
        'can make it so: a workspace admin must re-issue or re-scope the key against the workspace. ' +
        'Report that to the user.'
      : isAttendedTurn(context)
        ? 'Open a workspace-scoped chat (pick the workspace in the app, or message the workspace ' +
          'assistant) and re-issue the call there. Personal chats have no workflow store to read or write.'
        : 'This surface is not workspace-scoped. If a human is driving it, re-issue the call from a ' +
          'workspace-scoped chat; if it is a key or an automated principal, a workspace admin must ' +
          're-issue or re-scope that credential against the workspace.'
    return {
      data:
        'Workflows live in a workspace, and this call is not bound to one, so there is no workflow ' +
        `store to reach. Nothing was read or changed. ${remedy} Retrying this call unchanged will ` +
        'fail identically.',
      isError: true,
    }
  }
  return null
}

/** Anchor suffix for step summaries — shows the bounded page intent. */
function pageAnchorSummary(page: NonNullable<Extract<WorkflowDefinition['steps'][number], { type: 'assistant_call' }>['page']>): string {
  if ('id' in page) return ` (edits page ${page.id})`
  if ('create' in page) return ` (creates page${page.title ? ` "${page.title}"` : ''})`
  return ` (edits page from step "${page.fromStep}")`
}

function summarize(def: WorkflowDefinition): string {
  const lines: string[] = []
  if (def.principal) {
    lines.push(
      `Runs inherit external-client isolation from assistant ${def.principal.assistantId}; ` +
      'assistant steps are read-only and any IMAP reply is held for explicit approval.',
    )
  }
  // A trigger fan-out's parallelism is the summary's most important fact —
  // the user must see that several entry steps start at once.
  const starts = Array.isArray(def.startStepId) ? def.startStepId : [def.startStepId]
  const startLine =
    starts.length > 1
      ? `Start IN PARALLEL at ${starts.map((s) => `"${s}"`).join(', ')}`
      : `Start at "${starts[0]}"`
  lines.push(`${startLine}. ${def.steps.length} step${def.steps.length === 1 ? '' : 's'}.`)
  for (const step of def.steps) {
    let detail = ''
    switch (step.type) {
      case 'assistant_call':
        detail = `assistant_call → ${step.target.assistantId}${step.page ? pageAnchorSummary(step.page) : ''}`
        if (step.deliver && 'replyToTrigger' in step.deliver) {
          detail += ' (replies to the originating WhatsApp conversation)'
        }
        break
      case 'tool_call':
        detail = `tool_call → ${step.toolName}`
        if (step.approval?.required) detail += ' (approval required every run)'
        if (step.deliver) detail += ` (sends authored notification to ${step.deliver.channelType} ${step.deliver.channelId})`
        break
      case 'wait':
        detail = step.until
          ? `wait ${JSON.stringify(step.until.duration)}`
          : `wait until ${step.at?.datetime}`
        break
      case 'branch':
        detail = `branch (true → ${step.nextStepIdIfTrue ?? '∅'}, false → ${step.nextStepIdIfFalse ?? '∅'})`
        break
    }
    // A fan-out step's parallelism is the summary's most important fact —
    // the user must see that these branches run at the same time.
    if (step.type !== 'branch' && Array.isArray(step.nextStepId) && step.nextStepId.length > 1) {
      detail += ` (then IN PARALLEL: ${step.nextStepId.join(', ')})`
    }
    lines.push(`  • ${step.id}: ${detail}`)
  }
  return lines.join('\n')
}

function warningsFor(
  def: WorkflowDefinition,
  opts: {
    phaseBActive: boolean
    isKnownTool?: (name: string) => boolean
    runtimeKnownToolNames?: ReadonlySet<string>
  },
): string[] {
  const warnings: string[] = []
  for (const step of def.steps) {
    // tool_call against a name that is not a registered built-in tool — the
    // `tool_not_found` / hallucinated-tool failure class (prod: `search`).
    // Skipped when the registry check is unavailable. A connector action is
    // not a built-in, so the message stays accurate for that case too.
    if (
      step.type === 'tool_call'
      && opts.isKnownTool
      && !opts.isKnownTool(step.toolName)
      && !opts.runtimeKnownToolNames?.has(step.toolName)
    ) {
      warnings.push(
        `Step "${step.id}" calls tool "${step.toolName}", which is not a built-in tool. The run fails with \`tool_not_found\` unless it is available in the workflow execution scope. Check the connector connection and execution permissions. Built-in brain search is \`searchBrain\`; web search / fetch is \`mcp_search\`. Double-check the tool name.`,
      )
    }
    if (step.type === 'wait' && !opts.phaseBActive) {
      warnings.push(
        `Step "${step.id}" uses \`wait\`, which requires the schedule extension (Phase B). Authoring is allowed; runtime will fail until Phase B ships.`,
      )
    }
    if (step.type === 'assistant_call' && step.target.capabilityId) {
      warnings.push(
        `Step "${step.id}" sets \`capabilityId\` (restricted-mode A2A). Restricted mode is deferred — V1 supports free-mode only.`,
      )
    }
    // `web` is a pull surface, never a push target: the executor drops a
    // `web` delivery (typed `web_not_a_target`), so the step would silently
    // emit nothing. Steer the author to a messaging channel or a page anchor.
    if (step.type === 'assistant_call' && step.deliver?.channelType === 'web') {
      warnings.push(
        `Step "${step.id}" delivers to the \`web\` channel, which is not a push target — the message will not be sent anywhere. To surface output to the user, deliver to a messaging channel (telegram / slack / whatsapp / feishu), or write to a page via a \`page\` anchor.`,
      )
    }
    // Blueprint binding vs `tools` allow-list — the allow-list is applied
    // AFTER the record tools are injected, so a list that omits
    // `saveBlueprintRecord` strips the very tool the binding directs the
    // callee to use. The runtime enforcement then cannot demand the save
    // (it never fails a step for a tool the callee didn't have), so the
    // binding silently degrades to unbound output. Flag it at authoring time.
    if (
      step.type === 'assistant_call' &&
      step.blueprintId &&
      step.tools &&
      !step.tools.includes('saveBlueprintRecord')
    ) {
      warnings.push(
        `Step "${step.id}" binds blueprint "${step.blueprintId}" but its \`tools\` allow-list omits \`saveBlueprintRecord\`. The allow-list is applied after the record tools are injected, so the callee cannot save the blueprint record and the binding silently produces no typed output. Add "saveBlueprintRecord" to the list or drop the allow-list.`,
      )
    }
    // Slack mentions without member ids — the mis-tagged standup incident.
    // Slack only notifies via `<@MEMBER_ID>`; a prompt that asks the callee
    // to tag/mention people without providing real ids makes the model
    // improvise (`<@handle>`, plain `@name`) and nobody gets pinged. The
    // send-time resolver rewrites what it can, but ids in the prompt are the
    // reliable path — steer the author to `listSlackMembers`.
    if (
      step.type === 'assistant_call' &&
      step.deliver?.channelType === 'slack' &&
      (SLACK_MENTION_ASK.test(step.prompt) || PLAIN_AT_NAME.test(step.prompt)) &&
      !SLACK_MENTION_ID.test(step.prompt)
    ) {
      warnings.push(
        `Step "${step.id}" delivers to Slack and asks to mention people, but the prompt contains no real member id. Slack only notifies via \`<@MEMBER_ID>\` syntax — call \`listSlackMembers\`, then embed the exact ids in the step prompt (e.g. \`<@U0123ABCD>\`); plain \`@name\` renders as text and pings nobody.`,
      )
    }
    // Doc-work-without-anchor — the incident class behind "the workflow runs
    // but never updates the doc". Doc tools (`patchPage`, `createSubPage`, …)
    // are injected ONLY on a page-anchored step. A prompt that tells the
    // callee to edit a page in prose (naming a doc tool, or a page id buried
    // in the text) but carries no `page` anchor gives the callee no page tools
    // at all — every run silently no-ops. Flag it at authoring time.
    if (step.type === 'assistant_call' && !step.page) {
      const mentionsDocTool = DOC_AUTHORING_SIGNAL.test(step.prompt)
      const mentionsPageInProse = UUID_ANYWHERE.test(step.prompt) && /\bpage\b/i.test(step.prompt)
      if (mentionsDocTool || mentionsPageInProse) {
        warnings.push(
          `Step "${step.id}" asks the assistant to edit a doc page (it ${
            mentionsDocTool ? 'names a doc tool' : 'references a page id in the prompt'
          }) but the step has no \`page\` anchor. Doc tools are injected only on a page-anchored step, so the callee will have no page tools and the edit will silently do nothing on every run. Add a \`page\` anchor: \`{ id: "<page uuid>" }\` to edit an existing page, \`{ create: true }\` to make a fresh page each run, or \`{ fromStep: "<earlier step id>" }\` to reuse a page an earlier step created.`,
        )
      }
    }
  }
  return warnings
}

async function runtimeKnownToolNames(
  def: WorkflowDefinition,
  context: ToolContext,
  deps: Pick<WorkflowToolDeps, 'isKnownTool' | 'resolveKnownWorkflowTools' | 'resolvePrimary'>,
  authoringAuthority: AuthoringAuthority,
  binding: { contextGroupId: string | null; contextProjectId: string | null },
): Promise<Set<string>> {
  if (!context.workspaceId || !deps.resolveKnownWorkflowTools) {
    return new Set()
  }
  const toolNames = [...new Set(def.steps.flatMap((step) => (
    step.type === 'tool_call'
    && (!deps.isKnownTool || !deps.isKnownTool(step.toolName))
      ? [step.toolName]
      : []
  )))]
  if (toolNames.length === 0) return new Set()

  try {
    const assistantId = def.principal?.assistantId ?? await deps.resolvePrimary?.(context.workspaceId)
    if (!assistantId) return new Set()
    return new Set(await deps.resolveKnownWorkflowTools({
      userId: context.userId,
      workspaceId: context.workspaceId,
      assistantId,
      toolNames,
      authoringAuthority,
      ...binding,
    }))
  } catch (err) {
    console.warn('[workflow/tools] runtime tool-name lookup threw:', err)
    return new Set()
  }
}

/** "Tag/mention someone" intent in a Slack-delivering step's prompt. */
const SLACK_MENTION_ASK = /\b(mention|tag(?:ging)?|ping|notify)\b/i

/** A plain `@name` token (whitespace-preceded, so emails don't match). */
const PLAIN_AT_NAME = /(^|\s)@[A-Za-z0-9][A-Za-z0-9._-]*/

/** A real Slack member-id mention already present in the prompt. */
const SLACK_MENTION_ID = /<@[UW][A-Z0-9]{2,}>/

/** Doc-authoring tool names — naming one in a prompt with no `page` anchor is the no-op signal. */
const DOC_AUTHORING_SIGNAL =
  /\b(patchPage|createSubPage|renderPage|getCurrentPage|appendToPage|appendBlocks|createPage)\b/i

/** A UUID anywhere in free text (page id buried in prompt prose). */
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/**
 * The doc-authoring tools `injectDocTools` gives an anchored callee. Used
 * only for the allow-list authoring warning below — if a step pins `tools`
 * without naming any of these while also carrying a page anchor, the
 * allow-list (applied AFTER doc injection) strips every doc tool and the
 * callee cannot edit its page.
 */
const DOC_TOOL_NAMES = ['getCurrentPage', 'patchPage', 'renderPage', 'createSubPage'] as const

/** Canonical UUID shape — distinguishes static page anchors from `{{...}}` template anchors. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Store-backed page-anchor checks (existence, workspace match, draft
 * warning, allow-list warning). Returns `path: message`-formatted errors
 * matching the zod-issue format the tools already emit. Skipped entirely
 * when the `resolvePageAnchor` dep is absent — the runtime gate in the
 * callee executor stays authoritative either way; this is the fail-at-
 * authoring-time layer (the incident class: page references that fail on
 * every run).
 */
async function pageAnchorIssues(
  def: WorkflowDefinition,
  ctx: { userId: string; workspaceId: string },
  resolve: WorkflowToolDeps['resolvePageAnchor'],
): Promise<{ errors: string[]; warnings: string[] }> {
  const errors: string[] = []
  const warnings: string[] = []
  for (const [i, step] of def.steps.entries()) {
    if (step.type !== 'assistant_call' || !step.page) continue

    // Allow-list composition warning — pure, runs even without the resolver.
    if (step.tools && !step.tools.some((t) => (DOC_TOOL_NAMES as readonly string[]).includes(t))) {
      warnings.push(
        `Step "${step.id}" has a page anchor but its \`tools\` allow-list names no doc tool (${DOC_TOOL_NAMES.join(', ')}). The allow-list is applied after doc-tool injection, so the callee will not be able to edit the page. Add the doc tools you want or drop the allow-list.`,
      )
    }

    // A whole-string `{{vars/input}}` anchor (Phase B) resolves at run time —
    // existence cannot be checked at authoring. Surface a heads-up instead.
    const templateAnchor =
      'id' in step.page && !UUID_SHAPE.test(step.page.id) ? step.page.id : null
    if (templateAnchor) {
      warnings.push(
        `Step "${step.id}" anchors page ${templateAnchor}, resolved at run time. The run fails with invalid_page_anchor if the variable does not hold a page UUID.`,
      )
    }

    if (!resolve) continue
    const checks: Array<{ pathTail: string; id: string; role: 'anchor' | 'parent' }> = []
    if ('id' in step.page && !templateAnchor) {
      checks.push({ pathTail: 'id', id: step.page.id, role: 'anchor' })
    }
    if ('create' in step.page && step.page.nestUnder) {
      checks.push({ pathTail: 'nestUnder', id: step.page.nestUnder, role: 'parent' })
    }
    for (const check of checks) {
      const page = await resolve(ctx.userId, check.id)
      if (!page || page.workspaceId !== ctx.workspaceId) {
        errors.push(
          `steps.${i}.page.${check.pathTail}: page not found in this workspace. Pick an existing page (the id must be a page in the same workspace as the workflow).`,
        )
      } else if (check.role === 'anchor' && page.state === 'draft') {
        warnings.push(
          `Step "${step.id}" anchors the draft page "${page.name}". Drafts auto-prune in 30 days unless saved — save the page to keep this step stable.`,
        )
      }
    }
  }
  return { errors, warnings }
}

/** A saved-skill reference in prompt prose — the bare-word fallback signal. */
const SKILL_PROSE_SIGNAL = /\bskill\b/i

/**
 * `assistant_call` skill-attachment checks. A workflow callee has NO skill
 * surface unless the step attaches one (`skills` = offered via `useSkill`,
 * `enforcedSkills` = injected as mandatory instructions), so a skill named
 * only in prompt prose silently degrades on every run — the 2026-07-07
 * fls.com.hk Middle Mile incident, and the exact skills-shaped analog of the
 * doc-work-without-anchor class. Mirrors `pageAnchorIssues`:
 *
 *  - **error** — an attached slug that is neither a workspace skill slug nor
 *    a built-in skill id (it can never load; the callee would skip it).
 *    Needs the `listAuthorableSkills` dep; skipped without it.
 *  - **warning** — a workspace skill whose slug or (multi-word) name appears
 *    in the prompt while the step attaches nothing matching it. Dep-backed.
 *  - **warning** — the prompt says "skill" but both lists are empty and the
 *    store-backed match found nothing (paraphrased / nonexistent skill, or
 *    minimal boots with no dep). Pure fallback.
 *
 * See docs/architecture/features/workflow.md → "assistant_call skills".
 */
async function skillAttachmentIssues(
  def: WorkflowDefinition,
  ctx: { userId: string; workspaceId: string },
  list: WorkflowToolDeps['listAuthorableSkills'],
): Promise<{ errors: string[]; warnings: string[] }> {
  const errors: string[] = []
  const warnings: string[] = []
  const steps = def.steps
    .map((step, i) => ({ step, i }))
    .filter((s): s is { step: AssistantCallStep; i: number } => s.step.type === 'assistant_call')
  if (steps.length === 0) return { errors, warnings }

  let workspaceSkills: Array<{ slug: string; name: string }> | null = null
  if (list) {
    try {
      workspaceSkills = await list(ctx.userId, ctx.workspaceId)
    } catch (err) {
      // A store blip never blocks authoring — the runtime gate stays authoritative.
      console.warn('[workflow/skillAttachmentIssues] skill listing threw:', err)
    }
  }
  const knownSlugs = new Set<string>()
  if (workspaceSkills) {
    for (const s of workspaceSkills) knownSlugs.add(s.slug.toLowerCase())
    for (const s of loadBuiltinSkills()) knownSlugs.add(s.id.toLowerCase())
  }

  for (const { step, i } of steps) {
    const attached = [...(step.skills ?? []), ...(step.enforcedSkills ?? [])]
    const attachedLower = new Set(attached.map((s) => s.toLowerCase()))

    // Dangling attached slug — can never load; reject at authoring time.
    if (workspaceSkills) {
      for (const [field, slugs] of [
        ['skills', step.skills],
        ['enforcedSkills', step.enforcedSkills],
      ] as const) {
        for (const slug of slugs ?? []) {
          if (!knownSlugs.has(slug.toLowerCase())) {
            errors.push(
              `steps.${i}.${field}: skill "${slug}" not found — it is neither a workspace skill slug nor a built-in skill id, so the callee would skip it on every run. Use the exact slug of an existing skill.`,
            )
          }
        }
      }
    }

    // Workspace skill referenced in prose but not attached. Slugs match on a
    // word boundary; names only when multi-word (single common words would
    // false-positive ordinary prose).
    let proseMatched = false
    if (workspaceSkills) {
      const prompt = step.prompt.toLowerCase()
      for (const s of workspaceSkills) {
        if (attachedLower.has(s.slug.toLowerCase())) continue
        const slugHit = new RegExp(`\\b${escapeRegExp(s.slug)}\\b`, 'i').test(step.prompt)
        const nameHit = s.name.trim().includes(' ') && prompt.includes(s.name.trim().toLowerCase())
        if (slugHit || nameHit) {
          proseMatched = true
          warnings.push(
            `Step "${step.id}" mentions the skill "${s.name}" in its prompt but does not attach it. A workflow callee has no skill surface unless the step attaches one, so the reference silently does nothing at run time. Add "${s.slug}" to the step's \`enforcedSkills\` (always applied — the usual choice for workflows) or \`skills\` (offered via useSkill, the callee chooses); if the mention is incidental, reword the prompt.`,
          )
        }
      }
    }

    // Bare "skill" mention with nothing attached — the pure fallback.
    if (!proseMatched && attached.length === 0 && SKILL_PROSE_SIGNAL.test(step.prompt)) {
      const available = workspaceSkills?.slice(0, 8).map((s) => s.slug)
      warnings.push(
        `Step "${step.id}" tells the callee to use a skill but attaches none (\`skills\` / \`enforcedSkills\` are empty) — skills named only in prompt prose are invisible to the callee. Attach the skill's slug to \`enforcedSkills\` (always applied) or \`skills\` (offered), or reword the prompt if no saved skill is meant.${
          available?.length ? ` Workspace skills: ${available.join(', ')}.` : ''
        }`,
      )
    }
  }
  return { errors, warnings }
}

/** Escape a literal for embedding in a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Connector names that, when a step pulls data from them without a pinned
 * tool, are the fix-D footgun: an `assistant_call` that fetches connector data
 * but lets the model choose tools on the fly will, when the connector errors,
 * fabricate a result from memory/training instead of failing (the GitHub
 * `Bad credentials` → hallucinated summary incident). Paired with a fetch verb
 * to keep the heuristic tight.
 */
const CONNECTOR_DATA_KEYWORD =
  /\b(github|gmail|notion|fathom|(google\s*)?(calendar|drive|docs|sheets|slides)|gcal|gdrive)\b/i
const FETCH_VERB = /\b(summari[sz]|fetch|pull|retriev|gather|list|report on|review|digest|recap|scan)\b/i

const FAILURE_NOTIFICATION_LOCATION = 'Workflow failure notification'

/** The terminal (last-by-order, or sole) `assistant_call` step id — where a
 *  schedule trigger's `delivery` sugar gets stamped. `null` when none. */
function terminalAssistantCallId(def: WorkflowDefinition): string | null {
  for (let i = def.steps.length - 1; i >= 0; i--) {
    if (def.steps[i].type === 'assistant_call') return def.steps[i].id
  }
  return null
}

/**
 * External-dependency authoring checks: delivery-target reachability (fix A)
 * and connector preflight (fix B), plus the fix-D "connector data fetched on
 * the fly" warning. Mirrors `pageAnchorIssues` — errors block create/update;
 * warnings surface for the author to resolve. Network validators are injected
 * (ports) and skipped when absent, so tests / minimal boots are unaffected and
 * the runtime guards stay authoritative.
 */
async function dependencyIssues(
  def: WorkflowDefinition,
  trigger: WorkflowTrigger | undefined,
  context: ToolContext,
  deps: Pick<WorkflowToolDeps, 'validateDeliveryTarget' | 'preflightConnectorTool' | 'resolvePageAnchor' | 'resolvePrimary'>,
): Promise<{ errors: string[]; warnings: string[] }> {
  const errors: string[] = []
  const warnings: string[] = []

  const triggerReplySteps = def.steps.filter(
    (step): step is AssistantCallStep =>
      step.type === 'assistant_call'
      && !!step.deliver
      && 'replyToTrigger' in step.deliver,
  )
  const failureRepliesToTrigger = !!def.failureDelivery
    && 'replyToTrigger' in def.failureDelivery
  if (triggerReplySteps.length > 0 || failureRepliesToTrigger) {
    const sources = trigger?.kind === 'event' ? trigger.event.sources : []
    const allSourcesAreWhatsApp = sources.length > 0 && sources.every(
      (subscription) =>
        subscription.source.type === 'channel'
        && subscription.source.channel === 'whatsapp',
    )
    if (!allSourcesAreWhatsApp) {
      for (const step of triggerReplySteps) {
        errors.push(
          `Step "${step.id}" uses replyToTrigger, which requires an event trigger containing only WhatsApp channel sources. Use the selected channel's integrationId as source.channelIntegrationId; do not author a recipient phone number.`,
        )
      }
      if (failureRepliesToTrigger) {
        errors.push(
          'Workflow failureDelivery uses replyToTrigger, which requires an event trigger containing only WhatsApp channel sources.',
        )
      }
    }
  }

  // ── A. Delivery-target reachability ──────────────────────────────────────
  if (deps.validateDeliveryTarget) {
    const targets: Array<{
      location: string
      assistantTarget: AssistantCallStep['target']['assistantId']
      channelType: 'telegram' | 'slack' | 'whatsapp' | 'feishu'
      channelId: string
      channelIntegrationId?: string
    }> = []
    for (const step of def.steps) {
      if (
        (step.type === 'assistant_call' || step.type === 'tool_call') &&
        step.deliver &&
        'channelId' in step.deliver &&
        step.deliver.channelType !== 'web' &&
        // Teams targets have no channel-enumeration API to preflight against
        // (the listTeamsChannels equivalent is a P5 follow-up), so they skip
        // reachability validation — the send simply attempts at run time.
        step.deliver.channelType !== 'msteams' &&
        // Custom (bridge-driven) channels likewise: the bridge owns the peer
        // directory, so there is nothing API-side to preflight against.
        step.deliver.channelType !== 'custom'
      ) {
        targets.push({
          location: `Step "${step.id}"`,
          assistantTarget: step.type === 'assistant_call' ? step.target.assistantId : 'primary',
          channelType: step.deliver.channelType,
          channelId: step.deliver.channelId,
          channelIntegrationId: step.deliver.channelIntegrationId,
        })
      }
    }
    if (
      def.failureDelivery
      && 'channelId' in def.failureDelivery
      && def.failureDelivery.channelType !== 'web'
      && def.failureDelivery.channelType !== 'msteams'
      && def.failureDelivery.channelType !== 'custom'
    ) {
      targets.push({
        location: FAILURE_NOTIFICATION_LOCATION,
        assistantTarget: 'primary',
        channelType: def.failureDelivery.channelType,
        channelId: def.failureDelivery.channelId,
        channelIntegrationId: def.failureDelivery.channelIntegrationId,
      })
    }
    // The schedule trigger's `delivery` sugar is stamped onto the terminal
    // assistant_call step at persist time. An explicit `deliver.channelId` on
    // that step WINS (already collected + validated by the step loop above);
    // otherwise resolve it from the session NOW so a cross-type request can't
    // persist a bogus channel id that fails `channel_not_found` on every fire.
    if (trigger?.kind === 'schedule' && trigger.delivery) {
      const channel = trigger.delivery.channel
      const termId = terminalAssistantCallId(def)
      const termStep = termId ? def.steps.find((step) => step.id === termId) : undefined
      if (termStep?.type === 'assistant_call' && !terminalExplicitDeliverId(def, channel)) {
        const resolved = resolveDeliveryChannel(context, channel)
        if (!resolved.channelId) {
          errors.push(unresolvedDeliveryError(channel))
        } else if (resolved.channelType !== 'web') {
          targets.push({
            location: `Step "${termStep.id}"`,
            // Probe the assistant the PERSIST path will stamp, not the one the
            // model authored — otherwise create validates `primary` and then
            // persists the session assistant. Same helper on both sides; see
            // `sessionCapturedDeliveryAssistant`.
            assistantTarget:
              (await sessionCapturedDeliveryAssistant(def, resolved, context, deps.resolvePrimary))
              ?? termStep.target.assistantId,
            channelType: resolved.channelType as 'telegram' | 'slack' | 'whatsapp' | 'feishu',
            channelId: resolved.channelId,
          })
        }
      }
    }
    let primaryAssistantId: string | null | undefined
    for (const t of targets) {
      try {
        // Channel credentials belong to the assistant that will execute and
        // deliver this step, not the assistant hosting the authoring chat.
        // Resolve the durable `primary` sentinel the same way the executor and
        // REST authoring path do. If the resolver is unwired, skip the probe:
        // substituting the chat assistant would recreate the Product → Brian
        // false rejection from production.
        if (t.assistantTarget === 'primary' && primaryAssistantId === undefined) {
          primaryAssistantId = context.workspaceId && deps.resolvePrimary
            ? await deps.resolvePrimary(context.workspaceId)
            : null
        }
        const assistantId = t.assistantTarget === 'primary' ? primaryAssistantId : t.assistantTarget
        if (!assistantId) continue
        const res = await deps.validateDeliveryTarget({
          workspaceId: context.workspaceId ?? undefined,
          assistantId,
          channelType: t.channelType,
          channelId: t.channelId,
          channelIntegrationId: t.channelIntegrationId,
        })
        if (!res.ok) {
          // The destination IS the chat this workflow is being authored from,
          // yet the step executes as some OTHER assistant. A messaging chat is
          // reachable only by the bot bound to the assistant that serves it, so
          // the probe found no usable token, fell through to the shared
          // platform bot, and reported the CHAT as missing. Telling the user to
          // "author from inside the chat" there names the one thing they had
          // already done (2026-09-01).
          const authoredHere =
            t.channelType === context.channelType && t.channelId === context.channelId
          // A failure notification has no `target.assistantId` to fix: the
          // executor always sends it as the workspace primary
          // (`attemptFailureDelivery`), so name that instead of the step copy.
          const isFailureNotification = t.location === FAILURE_NOTIFICATION_LOCATION
          // Inside a chat of this type, "current" is the fix for a wrong id;
          // "author from inside the chat" would name what the user already did.
          const inSameTypeChat = context.channelType === t.channelType
          const guidance = authoredHere && assistantId !== context.assistantId
            ? isFailureNotification
              ? ` This IS the chat the workflow is being authored from, but failure notifications are always sent by the workspace's primary assistant (${assistantId}), and a ${t.channelType} chat can only be reached by the bot bound to the assistant that serves it. Point \`failureDelivery\` at a chat the primary assistant serves, or remove \`failureDelivery\`.`
              : ` This IS the chat the workflow is being authored from, so the destination is correct. The problem is the step: it executes as a different assistant, and a ${t.channelType} chat can only be reached by the bot bound to the assistant that serves it. Set this step's \`target.assistantId\` to "${context.assistantId}" (the assistant hosting this chat), or point \`deliver\` at a chat the step's own assistant is connected to.`
            : t.channelType === 'slack'
              ? ' Call `listSlackChannels` to get a real channel id and set it on the terminal step\'s `deliver` as `{ "channelType": "slack", "channelId": "<id>" }` (the internal id from `listChannels` is not a Slack channel id). Or author the workflow from inside the Slack channel you want the result posted to.'
              : t.channelType === 'telegram'
                ? /chat not found/i.test(res.reason ?? '')
                  ? inSameTypeChat
                    ? ` To deliver to the chat this workflow is being authored from, set channelId to "${CURRENT_CHAT_CHANNEL_ID}". For a different chat, use that chat's numeric Telegram id.`
                    : ` Author from inside the Telegram chat you want the result delivered to and set channelId to "${CURRENT_CHAT_CHANNEL_ID}".`
                  : ''
                : inSameTypeChat
                  ? ` To deliver to the chat this workflow is being authored from, set channelId to "${CURRENT_CHAT_CHANNEL_ID}".`
                  : ` Author from inside the chat you want the result delivered to and set channelId to "${CURRENT_CHAT_CHANNEL_ID}".`
          errors.push(
            `${t.location} delivers to the ${t.channelType} channel "${t.channelId}", which is not reachable: ${
              res.reason ?? 'channel check failed'
            }.${guidance}`,
          )
        }
      } catch (err) {
        // A validator throw is treated as not-blocking (the runtime soft-fail
        // remains) — never let a flaky reachability probe block authoring.
        console.warn('[workflow/dependencyIssues] delivery validator threw:', err)
      }
    }
  }

  // ── B. Connector preflight ───────────────────────────────────────────────
  if (deps.preflightConnectorTool) {
    // Steps in a parallel region (reachable from one fan-out edge but not a
    // sibling edge) can never pause the run — an ask-policy tool_call there
    // is upgraded from warning to hard error below.
    const parallelUnsafe = parallelRegionSteps(def)
    const refs: Array<{
      stepId: string
      toolName: string
      stepType: 'tool_call' | 'assistant_call'
      assistantId?: string
    }> = []
    for (const step of def.steps) {
      if (step.type === 'tool_call') {
        refs.push({ stepId: step.id, toolName: step.toolName, stepType: 'tool_call' })
      }
      if (step.type === 'assistant_call' && step.tools) {
        for (const tn of step.tools) {
          refs.push({
            stepId: step.id,
            toolName: tn,
            stepType: 'assistant_call',
            assistantId: step.target.assistantId,
          })
        }
      }
    }
    // Policy is L2-scoped (per target assistant), so the dedupe key carries
    // the assistant — the same tool on two steps targeting different
    // assistants can legitimately resolve to different policies.
    const probed = new Set<string>()
    for (const ref of refs) {
      const key = `${ref.toolName}\x00${ref.stepType}\x00${ref.assistantId ?? ''}`
      if (probed.has(key)) continue
      probed.add(key)
      try {
        const res = await deps.preflightConnectorTool({
          userId: context.userId,
          toolName: ref.toolName,
          assistantId: ref.assistantId,
          workspaceId: context.workspaceId,
        })
        if (!res) continue
        if (!res.ok) {
          errors.push(
            `Step "${ref.stepId}" uses the ${res.provider} tool "${ref.toolName}", but ${res.provider} is not usable right now: ${
              res.reason ?? 'connection check failed'
            }. Reconnect ${res.provider} (or refresh its token) before creating this workflow — otherwise every run fails here.`,
          )
          continue
        }
        // Policy gate. An `assistant_call` callee's tool surface DROPS
        // non-`allow` policy tools at run time (no interactive approver exists
        // mid-consult — the 2026-07-07 send-step incident: the callee refused /
        // produced nothing, the step "completed", and the send silently never
        // happened). Authoring must therefore reject the pin outright and
        // steer to the step type whose approval semantics exist.
        if (ref.stepType === 'assistant_call' && res.policy === 'ask') {
          errors.push(
            `Step "${ref.stepId}" pins "${ref.toolName}" in its \`tools\` allow-list, but that tool is ask-policy (requires per-use user approval) and an assistant_call step can never execute it — ask-policy tools are removed from the callee's surface at run time. Use a dedicated \`tool_call\` step with \`toolName: "${ref.toolName}"\` instead: it pauses the run in the Approvals queue and executes on the user's approval. (Alternatively the user can set the tool's policy to allow in connector settings.)`,
          )
        } else if (res.policy === 'block') {
          errors.push(
            `Step "${ref.stepId}" references "${ref.toolName}", but that tool is blocked by policy for this ${
              ref.stepType === 'assistant_call' ? 'assistant' : 'user'
            } — every run would fail here. Unblock it in connector settings or drop the step.`,
          )
        } else if (ref.stepType === 'tool_call' && res.policy === 'ask') {
          // Inside a parallel region the pause can never be honoured — the
          // executor fails it typed `pause_in_parallel` (a pause must hold
          // the only live cursor). Outside one it is the designed contract.
          if (parallelUnsafe.has(ref.stepId)) {
            errors.push(
              `Step "${ref.stepId}" invokes the ask-policy tool "${ref.toolName}" on a parallel branch that a sibling branch never rejoins. An approval pauses the WHOLE run, which is impossible while sibling steps are still executing — every run would fail here (\`pause_in_parallel\`). Move this step before the fan-out or after the join, or set the tool's policy to allow.`,
            )
          } else {
            warnings.push(
              `Step "${ref.stepId}" invokes the ask-policy tool "${ref.toolName}": each run will pause in the Approvals queue until the user approves that call. That is the designed contract for approval-gated actions — just make sure the user knows runs are not fully hands-free.`,
            )
          }
        }
      } catch (err) {
        console.warn('[workflow/dependencyIssues] connector preflight threw:', err)
      }
    }
  }

  // ── D. Connector data fetched inside a free-choice assistant_call ─────────
  // No network needed — a pure authoring heuristic. If a step pulls connector
  // data but pins no tool, the model picks tools on the fly and, on a connector
  // error, fabricates rather than failing. Steer to a dedicated tool_call.
  const hasToolCall = def.steps.some((s) => s.type === 'tool_call')
  for (const step of def.steps) {
    if (step.type !== 'assistant_call') continue
    if (step.tools && step.tools.length > 0) continue // already pinned
    if (hasToolCall) continue // a tool_call already fetches deterministically
    if (CONNECTOR_DATA_KEYWORD.test(step.prompt) && FETCH_VERB.test(step.prompt)) {
      warnings.push(
        `Step "${step.id}" asks the assistant to pull data from a connector but pins no tool, so the assistant chooses tools on the fly — and if the connector errors (bad token, not connected) it may fabricate a result from memory instead of failing. Prefer a dedicated \`tool_call\` step that fetches the data (it HALTS the run if the connector errors), storing it via \`storeOutputAs\`, feeding an \`assistant_call\` that summarizes \`{{vars.<name>}}\`. If you keep it as one step, add a \`tools\` allow-list naming the exact connector tool.`,
      )
    }
  }

  // ── E. Trigger-side truth checks ─────────────────────────────────────────
  // A webhook trigger is authorable here, but its URL slug + signing secret
  // are provisioned only in the web builder — without them the receiver can
  // never match a delivery, so the workflow is created dead. Surface that at
  // propose time instead of letting the user discover it from silence.
  if (trigger?.kind === 'webhook') {
    warnings.push(
      'This webhook trigger is saved, but the webhook URL slug + signing secret are provisioned in the web builder (open the workflow there to finish setup). Until then the workflow cannot receive deliveries. Tell the user this explicitly.',
    )
  }
  // An event trigger watching a doc page that does not exist (or is not
  // visible to the author) never fires — same dead-workflow class as a
  // dangling page anchor, so hold it to the same authoring standard.
  if (trigger?.kind === 'event' && deps.resolvePageAnchor) {
    for (const [i, sub] of trigger.event.sources.entries()) {
      if (sub.source.type !== 'page') continue
      try {
        const page = await deps.resolvePageAnchor(context.userId, sub.source.pageId)
        if (!page || page.workspaceId !== context.workspaceId) {
          errors.push(
            `trigger.event.sources[${i}].source.pageId: page not found in this workspace — an event trigger on a missing page never fires. Pick an existing page (or drop this source).`,
          )
        }
      } catch (err) {
        console.warn('[workflow/dependencyIssues] page-source resolver threw:', err)
      }
    }
  }

  return { errors, warnings }
}

/**
 * Per-step output cap in the compact trail. Enough to see what a step
 * actually said/did (a refusal, an error apology, a delivery outcome)
 * without flooding the caller's context with a full research deliverable.
 */
const STEP_OUTPUT_PREVIEW_CHARS = 600

/**
 * One-line, length-capped preview of a step run's persisted output.
 * Unwraps the executor's `{ value }` scalar wrapper for readability and
 * keeps the reserved `__delivery` outcome visible (it is the record of
 * whether a `deliver` step actually reached a channel).
 */
function stepOutputPreview(output: Record<string, unknown> | null): string | null {
  if (output === null) return null
  const keys = Object.keys(output)
  const unwrapped = keys.length === 1 && keys[0] === 'value' ? output.value : output
  if (unwrapped === null || unwrapped === undefined) return null
  let s: string
  if (typeof unwrapped === 'string') s = unwrapped
  else {
    try {
      s = JSON.stringify(unwrapped)
    } catch {
      s = String(unwrapped)
    }
  }
  return s.length > STEP_OUTPUT_PREVIEW_CHARS
    ? `${s.slice(0, STEP_OUTPUT_PREVIEW_CHARS - 3)}...`
    : s
}

function compactStepRun(row: WorkflowStepRunRecord): {
  stepId: string
  type: string
  status: string
  durationMs: number | null
  output: string | null
  error: Record<string, unknown> | null
} {
  return {
    stepId: row.stepId,
    type: row.stepType,
    status: row.status,
    durationMs: row.finishedAt ? row.finishedAt.getTime() - row.startedAt.getTime() : null,
    // Truncated output preview — without it a step's honest refusal / apology
    // text was structurally unreachable from chat, so the calling assistant
    // could only GUESS what a "completed" step actually did (the 2026-07-07
    // send-step incident: the refusal sat in workflow_step_runs.output while
    // chat asserted the email was sent).
    output: stepOutputPreview(row.output),
    error: row.error,
  }
}

function summarizeRun(workflow: WorkflowRecord, outcome: RunOutcome): string {
  if (outcome.kind === 'completed') {
    return `Run completed: "${workflow.name}" — ${outcome.stepCount} step${outcome.stepCount === 1 ? '' : 's'}.`
  }
  if (outcome.kind === 'failed') {
    return `Run failed at step "${outcome.stepId}": ${outcome.error.message}`
  }
  return `Run paused at step "${outcome.stepId}" (${outcome.reason}).`
}

// ── Schedule-trigger helpers (scheduling-authoring-unification) ───────────

type ScheduleTrigger = Extract<WorkflowTrigger, { kind: 'schedule' }>

/**
 * Stamp a resolved delivery target onto the workflow's terminal (last-by-order,
 * or sole) `assistant_call` step — the step whose output the user receives.
 * Turns the schedule trigger's type-only `delivery` sugar into the concrete
 * `assistant_call.deliver` the executor reads. Returns a NEW definition (no
 * mutation); `null` when there is no assistant_call step to deliver from.
 *
 * `retargetAssistantId` (from `sessionCapturedDeliveryAssistant`) rewrites
 * that same step's `target.assistantId`, because the bot that can reach a
 * captured chat belongs to the assistant serving it, not to whichever
 * assistant the model named.
 */
function stampTerminalDeliver(
  def: WorkflowDefinition,
  deliver: { channelType: 'telegram' | 'slack' | 'whatsapp' | 'feishu'; channelId: string },
  retargetAssistantId?: string | null,
): WorkflowDefinition | null {
  let idx = -1
  for (let i = def.steps.length - 1; i >= 0; i--) {
    if (def.steps[i].type === 'assistant_call') {
      idx = i
      break
    }
  }
  if (idx === -1) return null
  const steps = def.steps.map((s, i) => {
    if (i !== idx) return s
    const step = { ...(s as AssistantCallStep), deliver }
    return retargetAssistantId
      ? { ...step, target: { ...step.target, assistantId: retargetAssistantId } }
      : step
  })
  return { ...def, steps }
}

/**
 * An explicit `deliver.channelId` the model set on the terminal `assistant_call`
 * step, when it matches the schedule trigger's `delivery.channel` type — the
 * model named a specific channel (e.g. a Slack `C…` id from `listSlackChannels`).
 * This WINS over the `trigger.delivery` sugar's context resolution, so a
 * channel picked from another session survives the stamp. `null` when the
 * terminal step carries no matching explicit target.
 */
function terminalExplicitDeliverId(
  def: WorkflowDefinition,
  channel: 'telegram' | 'slack' | 'whatsapp' | 'feishu',
): string | null {
  const termId = terminalAssistantCallId(def)
  const termStep = termId ? def.steps.find((s) => s.id === termId) : undefined
  if (termStep?.type !== 'assistant_call') return null
  const d = termStep.deliver
  return d && 'channelId' in d && d.channelType === channel && d.channelId ? d.channelId : null
}

/**
 * The assistant a session-captured delivery must execute as — `null` when no
 * retarget applies.
 *
 * `trigger.delivery` captures the destination from the AUTHORING SESSION (the
 * documented per-group / per-topic capture contract), but neither the
 * authoring reachability probe nor the runtime push resolves the bot token
 * from the chat: both ask the step's execute-as assistant for it
 * (`getCredentialsForAssistantSystem`). Those are different entities the
 * moment a workspace runs several BYO bots in one group — and the only
 * assistant provably routed to the captured chat is the session's own,
 * because the authoring message arrived through that assistant's bot.
 *
 * The `workflow-builder` skill tells the model to default
 * `target.assistantId` to `'primary'`, and a workspace's primary assistant
 * commonly has no channel routing at all. So the probe found no BYO token,
 * fell through to the shared platform bot, and `getChat` answered `chat not
 * found` for a group that bot is not in. On 2026-09-01 that rejected a daily
 * reminder authored inside a Telegram forum topic in a ten-bot workspace,
 * while telling the user to author from inside the chat they were already in;
 * had it persisted, delivery would have failed identically on every fire.
 *
 * So when the sugar resolves to the session's OWN chat and the terminal step
 * still carries the blind `'primary'` default, the step is retargeted to the
 * session assistant — restoring what the legacy `createScheduledJob` path
 * always did (`scheduling/tools.ts` stamps `context.assistantId`). An
 * explicitly named assistant is the author's choice and is never overridden:
 * that case is reported instead, naming the assistant that does serve the
 * chat (see the `authoredHere` guidance in `dependencyIssues`).
 *
 * Retargeting changes which assistant EXECUTES the step, not just which bot
 * delivers it — persona, tools and clearance come with it. That is the
 * intended reading of "remind me from this chat", and it is what the reminder
 * path did before workflows absorbed scheduling.
 *
 * `'primary'` is a DURABLE sentinel (it follows the workspace's primary
 * assistant), so when the session assistant already IS the primary the
 * sentinel is kept rather than frozen to today's id — there is nothing to
 * repair in that case anyway. When the primary cannot be resolved the
 * retarget still applies: a frozen id is a smaller failure than a reminder
 * that can never deliver.
 *
 * See docs/architecture/engine/scheduled-jobs.md → "Channel delivery".
 */
async function sessionCapturedDeliveryAssistant(
  def: WorkflowDefinition,
  resolved: { channelType: string; channelId: string },
  context: { assistantId?: string; channelType: string; channelId: string; workspaceId?: string | null },
  resolvePrimary?: (workspaceId: string) => Promise<string | null>,
): Promise<string | null> {
  if (resolved.channelType !== context.channelType) return null
  if (resolved.channelId !== context.channelId) return null
  const termId = terminalAssistantCallId(def)
  const termStep = termId ? def.steps.find((s) => s.id === termId) : undefined
  if (termStep?.type !== 'assistant_call') return null
  return sessionChatAssistant(termStep.target.assistantId, context, resolvePrimary)
}

/**
 * The retarget rule shared by every session-captured destination (the
 * `trigger.delivery` sugar and the `"current"` chat reference): a step still on
 * the blind `'primary'` default moves to the session assistant, the only one
 * provably routed to the authoring chat. An explicitly named assistant is never
 * overridden, and the durable sentinel is kept when the session assistant IS
 * the primary. `null` = keep the step's target as authored.
 */
async function sessionChatAssistant(
  stepAssistantTarget: unknown,
  context: { assistantId?: string; workspaceId?: string | null },
  resolvePrimary?: (workspaceId: string) => Promise<string | null>,
): Promise<string | null> {
  if (!context.assistantId) return null
  if (stepAssistantTarget !== 'primary') return null
  if (context.workspaceId && resolvePrimary) {
    try {
      if ((await resolvePrimary(context.workspaceId)) === context.assistantId) return null
    } catch (err) {
      console.warn('[workflow/sessionChatAssistant] resolvePrimary threw:', err)
    }
  }
  return context.assistantId
}

/** `resolveCurrentChatDeliveries` over a legacy direct-write tool input. */
async function resolveLegacyCurrentChat(
  input: unknown,
  context: { assistantId?: string; channelType: string; channelId: string; workspaceId?: string | null },
  resolvePrimary?: (workspaceId: string) => Promise<string | null>,
): Promise<{ input: unknown; errors: string[] }> {
  if (!isRecord(input) || !isRecord(input.definition)) return { input, errors: [] }
  const resolved = await resolveCurrentChatDeliveries(input.definition, context, resolvePrimary)
  return { input: { ...input, definition: resolved.definition }, errors: resolved.errors }
}

/** Delivery channel types whose ids are platform chat ids, never Use Brian UUIDs. */
const PLATFORM_CHAT_ID_CHANNELS = new Set(['telegram', 'slack', 'whatsapp', 'feishu'])
/** Channel types a `"current"` reference can resolve against (messaging sessions). */
const CURRENT_CHAT_CHANNELS = new Set(['telegram', 'slack', 'whatsapp', 'feishu', 'msteams', 'custom'])

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Resolve `channelId: "current"` (CURRENT_CHAT_CHANNEL_ID) on every step
 * `deliver` and on `failureDelivery` to the authoring session's own chat,
 * BEFORE the definition is schema-parsed - so the validated, receipted and
 * persisted definition carries the concrete id, and probe and persist agree.
 *
 * "Deliver to this chat" used to exist only as the schedule trigger's
 * `trigger.delivery` sugar. A webhook / event / manual workflow needed a raw
 * platform chat id that nothing exposes to the model (`listChannels` returns
 * Use Brian UUIDs), so a Telegram-group request for a webhook alert workflow
 * guessed its way through five rejected proposals - no id, the channel-row
 * UUID, the integration UUID, the word "current" - and gave up (2026-10-03).
 *
 * Also turns the adjacent malformed shapes into specific errors: a messaging
 * `deliver` with no `channelId` (otherwise the schema's opaque union
 * "Invalid input"), and a UUID where a platform chat id belongs (otherwise a
 * provider "chat not found" that blames the chat). A step on the blind
 * `'primary'` default is retargeted to the session assistant by the same rule
 * as the sugar (`sessionChatAssistant`). `failureDelivery` is not retargeted:
 * the executor always sends it as the workspace primary.
 *
 * See docs/architecture/features/workflow.md → "Authoring validation".
 */
async function resolveCurrentChatDeliveries(
  definition: Record<string, unknown>,
  context: { assistantId?: string; channelType: string; channelId: string; workspaceId?: string | null },
  resolvePrimary?: (workspaceId: string) => Promise<string | null>,
): Promise<{ definition: Record<string, unknown>; errors: string[] }> {
  const errors: string[] = []
  const sessionIsChat = CURRENT_CHAT_CHANNELS.has(context.channelType) && !!context.channelId
  const thisChat = sessionIsChat
    ? `the ${context.channelType} chat this workflow is being authored from`
    : null

  // Returns the resolved deliver, or null when it was rejected.
  const resolveOne = (deliver: Record<string, unknown>, location: string): Record<string, unknown> | null => {
    const channelType = deliver.channelType
    if (typeof channelType !== 'string' || channelType === 'web' || deliver.replyToTrigger !== undefined) return deliver
    const channelId = deliver.channelId
    if (channelId === undefined) {
      errors.push(
        `${location} delivers to ${channelType} but has no channelId. ` +
          (thisChat && channelType === context.channelType
            ? `To deliver to ${thisChat}, set channelId to "${CURRENT_CHAT_CHANNEL_ID}"; otherwise set the target's concrete ${channelType} chat id.`
            : `Set the target's concrete ${channelType} chat id${channelType === 'slack' ? ' (a C… / G… id from listSlackChannels)' : ''}.`),
      )
      return null
    }
    if (channelId === CURRENT_CHAT_CHANNEL_ID) {
      if (!thisChat) {
        errors.push(
          `${location} uses channelId "${CURRENT_CHAT_CHANNEL_ID}", which means the chat the workflow is being authored from, but this session (${context.channelType}) is not a messaging chat. ` +
            `Author the workflow from inside the chat that should receive it, or set its concrete ${channelType} chat id.`,
        )
        return null
      }
      if (channelType !== context.channelType) {
        errors.push(
          `${location} uses channelId "${CURRENT_CHAT_CHANNEL_ID}" with channelType "${channelType}", but this session is a ${context.channelType} chat. ` +
            `Set channelType to "${context.channelType}" to deliver here, or set a concrete ${channelType} chat id${channelType === 'slack' ? ' (from listSlackChannels)' : ''}.`,
        )
        return null
      }
      return { ...deliver, channelId: context.channelId }
    }
    if (typeof channelId === 'string' && PLATFORM_CHAT_ID_CHANNELS.has(channelType) && UUID_SHAPE.test(channelId)) {
      errors.push(
        `${location} delivers to ${channelType} channelId "${channelId}", which is an internal Use Brian id (from listChannels), not a ${channelType} chat id. ` +
          (thisChat && channelType === context.channelType
            ? `To deliver to ${thisChat}, set channelId to "${CURRENT_CHAT_CHANNEL_ID}".`
            : channelType === 'slack'
              ? 'Call listSlackChannels for the real C… / G… id.'
              : `Use the chat's own ${channelType} id, or author the workflow from inside that chat and set channelId to "${CURRENT_CHAT_CHANNEL_ID}".`),
      )
      return null
    }
    return deliver
  }

  let out: Record<string, unknown> = definition
  if (Array.isArray(definition.steps)) {
    const steps: unknown[] = []
    for (const step of definition.steps) {
      if (!isRecord(step) || !['assistant_call', 'tool_call'].includes(String(step.type)) || !isRecord(step.deliver)) {
        steps.push(step)
        continue
      }
      const wasCurrent = step.deliver.channelId === CURRENT_CHAT_CHANNEL_ID
      const deliver = resolveOne(step.deliver, `Step "${String(step.id)}"`)
      if (!deliver) {
        steps.push(step)
        continue
      }
      let next: Record<string, unknown> = { ...step, deliver }
      if (wasCurrent && isRecord(step.target)) {
        const retarget = await sessionChatAssistant(step.target.assistantId, context, resolvePrimary)
        if (retarget) next = { ...next, target: { ...step.target, assistantId: retarget } }
      }
      steps.push(next)
    }
    out = { ...out, steps }
  }
  const { failureDelivery: _retired, ...active } = out
  return { definition: active, errors }
}

/**
 * Guidance when a schedule trigger's `delivery` sugar cannot be resolved to a
 * concrete channel id from the authoring session (a cross-type request with no
 * matching session/preferred channel). Points at `listSlackChannels` for Slack;
 * for Telegram/WhatsApp the sanctioned path is authoring from inside the chat.
 */
function unresolvedDeliveryError(channel: 'telegram' | 'slack' | 'whatsapp' | 'feishu'): string {
  if (channel === 'slack') {
    return (
      'Cannot resolve which Slack channel to deliver to from this session. Call `listSlackChannels` to get the target channel\'s id, ' +
      'then set it on the terminal step\'s `deliver` as `{ "channelType": "slack", "channelId": "<id>" }` (or drop `trigger.delivery` and author from inside the Slack channel).'
    )
  }
  return (
    `Cannot resolve which ${channel} chat to deliver to from this session. Author the workflow from inside the ${channel} chat you want ` +
    `the result delivered to (the channel is captured there), or set the terminal step's \`deliver\` explicitly.`
  )
}

/**
 * The terminal `assistant_call`'s prompt is the closest analogue to a
 * reminder's free-text instructions (informational + search-matchable on the
 * trigger row). The CRON framing prefix is stripped so search text stays clean.
 */
function deriveReminderInstructions(def: WorkflowDefinition): string {
  for (let i = def.steps.length - 1; i >= 0; i--) {
    const s = def.steps[i]
    if (s.type === 'assistant_call') {
      return s.prompt.startsWith(CRON_TURN_FRAMING)
        ? s.prompt.slice(CRON_TURN_FRAMING.length).trim()
        : s.prompt
    }
  }
  return ''
}

/** Authoring warnings specific to a schedule trigger's delivery sugar. */
/** A Slack channel id in prompt prose (`C0…`/`G0…` — real ids carry the `0`). */
const SLACK_CHANNEL_ID_PROSE = /\b[CG]0[A-Z0-9]{6,}\b/
/** Compose-a-message phrasing ("Your response IS the Slack message"). The
 *  singular `message\b` is deliberate — reading contexts say "messages". */
const MESSAGING_OUTPUT_PHRASE = /\b(?:the|a|your|this)\s+(?:slack|telegram|whatsapp|feishu|lark)\s+message\b/i

/**
 * Messaging output composed with nothing bound to send it — the 2026-08-11
 * Dev Standup incident class. Steps whose prompts carry Slack mention ids
 * (`<@U…>`), a channel id in prose, or "the Slack message" phrasing are
 * message COMPOSERS; if no step in the workflow has a `deliver` binding and
 * the trigger has no `delivery` sugar, every run completes "green" while
 * sending nothing, and nothing downstream can tell a lost message from one
 * never sent. The sibling of the prose-only page-anchor and skill-attachment
 * lints: channel ids in prompt prose do not deliver.
 */
function deliveryIntentWarnings(def: WorkflowDefinition, trigger?: WorkflowTrigger): string[] {
  const anyDeliver = def.steps.some((s) => (s.type === 'assistant_call' || s.type === 'tool_call') && s.deliver !== undefined)
  if (anyDeliver) return []
  if (trigger?.kind === 'schedule' && trigger.delivery) return [] // sugar stamps the terminal step at persist
  const composers = def.steps.filter((s): s is AssistantCallStep =>
    s.type === 'assistant_call'
    && (SLACK_MENTION_ID.test(s.prompt)
      || SLACK_CHANNEL_ID_PROSE.test(s.prompt)
      || MESSAGING_OUTPUT_PHRASE.test(s.prompt)),
  )
  if (composers.length === 0) return []
  const names = composers.map((s) => `"${s.id}"`).join(', ')
  return [
    `Step(s) ${names} compose messaging-channel output (a Slack mention id, channel id, or "the Slack message" phrasing in the prompt), but NO step has a \`deliver\` binding and the trigger has no \`delivery\` — every run will complete without sending anything. Channel ids or send instructions in prompt prose do not deliver. Set \`deliver: { channelType: "slack", channelId: "<C… id>" }\` on each posting step (use \`listSlackChannels\` for real ids), or use \`trigger.delivery\` for a simple reminder.`,
  ]
}

function triggerWarnings(def: WorkflowDefinition, trigger?: WorkflowTrigger): string[] {
  const warnings: string[] = []
  if (trigger?.kind !== 'schedule' || !trigger.delivery) return warnings
  const calls = def.steps.filter((s): s is AssistantCallStep => s.type === 'assistant_call')
  if (calls.length === 0) {
    warnings.push(
      `The schedule trigger delivers to "${trigger.delivery.channel}", but the workflow has no assistant_call step to deliver from. Add one, or drop trigger.delivery.`,
    )
  } else if (calls.length > 1) {
    warnings.push(
      `The schedule trigger's delivery ("${trigger.delivery.channel}") will be applied to the LAST assistant_call step ("${calls[calls.length - 1].id}"). For a multi-step workflow, prefer setting \`deliver\` on the specific step you want to push from.`,
    )
  }
  return warnings
}

/**
 * Reserved-name footgun guard (mig 279). The cross-run hand-off captures vars
 * named `summary` / `state` / `todo` / `blockers` (`RESERVED_OUTCOME_VAR_NAMES`)
 * into the run outcome and surfaces them to the NEXT run as `{{lastRun.<name>}}`.
 * That is only meaningful for a workflow that runs more than once — so on a
 * one-shot (manual / schedule-once, the default), `storeOutputAs` into one of
 * these names is almost always an unintended collision with a private scratch
 * var. Warn so the author renames it (or adds a recurring trigger if they did
 * mean cross-run state). Stays quiet on recurring workflows, where the capture
 * is the intended use. Only `assistant_call` / `tool_call` apply `storeOutputAs`.
 */
/** A trigger that fires more than once (event / webhook / non-once schedule). */
function isRecurringTrigger(trigger?: WorkflowTrigger): boolean {
  if (!trigger) return false
  if (trigger.kind === 'event' || trigger.kind === 'webhook') return true
  if (trigger.kind === 'schedule') return trigger.schedule.type !== 'once'
  return false
}

function reservedOutcomeVarWarnings(def: WorkflowDefinition, trigger?: WorkflowTrigger): string[] {
  if (isRecurringTrigger(trigger)) return []
  const reserved = RESERVED_OUTCOME_VAR_NAMES as readonly string[]
  const warnings: string[] = []
  for (const step of def.steps) {
    if (step.type !== 'assistant_call' && step.type !== 'tool_call') continue
    if (step.storeOutputAs && reserved.includes(step.storeOutputAs)) {
      warnings.push(
        `Step "${step.id}" stores its output as \`${step.storeOutputAs}\`, a reserved cross-run hand-off name: its value is captured into the run outcome and surfaced to the NEXT run as \`{{lastRun.${step.storeOutputAs}}}\`. This workflow isn't recurring, so there is no next run to read it — if \`${step.storeOutputAs}\` is just an intra-run scratch var, rename it (e.g. \`${step.storeOutputAs}_tmp\`); if you meant cross-run state, give the workflow a recurring schedule trigger.`,
      )
    }
  }
  return warnings
}

type ScheduleApplyResult = {
  nextRun: string
  relativeTime?: string
  deliveryChannel?: string
  deliveryTarget?: { channelType: string; label: string; topicId?: number }
  confirmationSent?: boolean
  targetViewId: string | null
  /**
   * Set when a requested / inherited page link was dropped: the schedule
   * still applied, but it will not maintain the page the caller expected.
   * Surfaced on the tool payload so a partial success never reads as a
   * total one (see delivery-resolution.ts `resolveTargetViewDetailed`).
   */
  targetViewWarning?: string
  timezone: string
}

/**
 * Describe the firing schedule returned by an atomic workflow store. For a
 * workflow-only store, publish the row that matches the delivery intent:
 *   - `trigger.delivery` set → a private REMINDER row (channelType=messaging);
 *     the deliver was already stamped onto the terminal step before persist.
 *   - else a resolvable doc page → a private doc-maintaining reminder row
 *     (channelType='doc'); the page is the surface, no channel push.
 *   - else → a workspace-visible WORKFLOW-TRIGGER row via the shared lockstep
 *     helper (the team-automation path).
 * See docs/architecture/features/workflow.md §3, §5.
 */
async function applyScheduleTrigger(
  deps: WorkflowToolDeps,
  context: ToolContext,
  workflowId: string,
  definition: WorkflowDefinition,
  trigger: ScheduleTrigger,
  targetViewId: string | null | undefined,
  contextProjectId: string | null,
  publishedJob?: ScheduledJob,
  resolvedView?: Awaited<ReturnType<typeof resolveTargetViewDetailed>>,
): Promise<ScheduleApplyResult | { error: string }> {
  if (!deps.jobStore) return { error: SCHEDULING_UNAVAILABLE }
  const timezone = publishedJob?.timezone ?? trigger.timezone ?? context.userTimezone ?? 'UTC'
  const schedule = trigger.schedule as StructuredSchedule
  const nextRunAt = publishedJob?.nextRunAt ?? computeNextRun(schedule, timezone)
  const policy = trigger.policy

  const requestedViewId = targetViewId ?? context.docViewId ?? staticPageAnchorId(definition)
  const { viewId, warning: targetViewWarning } = resolvedView ?? await resolveTargetViewDetailed(
    deps.resolveViewWorkspace, requestedViewId, context,
  )

  const explicit = trigger.delivery?.channel
  if (explicit) {
    // REMINDER row (private) — deliver to a messaging channel.
    const channelType = explicit
    const channelId = terminalExplicitDeliverId(definition, explicit) ?? resolveDeliveryChannel(context, explicit).channelId
    if (!publishedJob) await deps.jobStore.create({
      assistantId: context.assistantId,
      userId: context.userId,
      schedule,
      timezone,
      mode: trigger.mode ?? 'local',
      instructions: deriveReminderInstructions(definition),
      channelType,
      channelId,
      nextRunAt,
      silentUntilFire: policy?.silentUntilFire,
      nagIntervalMins: policy?.nagIntervalMins ?? null,
      nagUntilKeyword: policy?.nagUntilKeyword ?? null,
      workflowId,
      viewId,
      contextProjectId,
      contextProjectIds: contextProjectId ? [contextProjectId] : [],
    } as Parameters<JobStore['create']>[0])
    const delivery = await describeDelivery(deps.resolveDeliveryTarget, {
      assistantId: context.assistantId,
      channelType,
      channelId,
    })
    const confirmationSent = await sendDeliveryConfirmation(deps.deliverToChannel, {
      workspaceId: context.workspaceId,
      assistantId: context.assistantId,
      userId: context.userId,
      channelType,
      channelId,
      nextRunAt,
      label: delivery.deliveryTarget?.label,
    })
    return {
      nextRun: nextRunAt.toISOString(),
      ...formatRelativeTime(nextRunAt),
      ...delivery,
      confirmationSent,
      targetViewId: viewId,
      ...(targetViewWarning ? { targetViewWarning } : {}),
      timezone,
    }
  }

  if (publishedJob) {
    return { nextRun: nextRunAt.toISOString(), ...formatRelativeTime(nextRunAt), targetViewId: viewId, timezone,
      ...(targetViewWarning ? { targetViewWarning } : {}) }
  }

  if (viewId) {
    // Doc-maintaining reminder row (private; the page is the output surface).
    await deps.jobStore.create({
      assistantId: context.assistantId,
      userId: context.userId,
      schedule,
      timezone,
      mode: trigger.mode ?? 'local',
      instructions: deriveReminderInstructions(definition),
      channelType: 'doc',
      channelId: viewId,
      nextRunAt,
      silentUntilFire: policy?.silentUntilFire,
      nagIntervalMins: policy?.nagIntervalMins ?? null,
      nagUntilKeyword: policy?.nagUntilKeyword ?? null,
      workflowId,
      viewId,
      contextProjectId,
      contextProjectIds: contextProjectId ? [contextProjectId] : [],
    } as Parameters<JobStore['create']>[0])
    return { nextRun: nextRunAt.toISOString(), ...formatRelativeTime(nextRunAt), targetViewId: viewId, ...(targetViewWarning ? { targetViewWarning } : {}), timezone }
  }

  // WORKFLOW-TRIGGER row (workspace-visible) — the team-automation path.
  if (!deps.resolvePrimary) return { error: SCHEDULING_UNAVAILABLE }
  const synced = await syncWorkflowScheduleTrigger(
    { jobStore: deps.jobStore, resolvePrimary: deps.resolvePrimary },
    {
      workflowId,
      workspaceId: context.workspaceId!,
      userId: context.userId,
      schedule,
      timezone,
      mode: trigger.mode,
      silentUntilFire: policy?.silentUntilFire,
      nagIntervalMins: policy?.nagIntervalMins ?? null,
      nagUntilKeyword: policy?.nagUntilKeyword ?? null,
      viewId,
      contextProjectId,
      contextProjectIds: contextProjectId ? [contextProjectId] : [],
    },
  )
  if ('error' in synced) return { error: synced.error }
  return { nextRun: synced.nextRunAt.toISOString(), ...formatRelativeTime(synced.nextRunAt), targetViewId: viewId, ...(targetViewWarning ? { targetViewWarning } : {}), timezone }
}

/**
 * Enforce the per-user enabled-recurring cap before a recurring schedule
 * trigger creates a row — mirrors createScheduledJob. Returns an error string
 * when over cap (checked before workflow persist so a capped user never orphans
 * a workflow row).
 */
async function recurringCapError(deps: WorkflowToolDeps, userId: string, trigger?: WorkflowTrigger): Promise<string | null> {
  if (trigger?.kind !== 'schedule' || trigger.schedule.type === 'once' || !deps.jobStore) return null
  const enabled = await deps.jobStore.countEnabledRecurring(userId)
  if (enabled >= MAX_ENABLED_RECURRING) {
    return `You have reached the cap of ${MAX_ENABLED_RECURRING} active recurring schedules. Use listWorkflows to find scheduled workflows and disable or delete unused ones first (updateWorkflow with { enabled: false }).`
  }
  return null
}

function reviewedClientReplyTriggerError(
  definition: WorkflowDefinition,
  trigger: WorkflowTrigger,
): string | null {
  const hasReviewedReply = definition.principal
    && definition.steps.some((step) => step.type === 'tool_call')
  if (!hasReviewedReply) return null
  if (
    trigger.kind !== 'event'
    || trigger.event.sources.length === 0
    || trigger.event.sources.some((subscription) =>
      subscription.source.type !== 'connector'
      || subscription.source.provider !== 'imap',
    )
  ) {
    return (
      'An external-client reviewed reply must be triggered exclusively by one or more IMAP connector event sources. ' +
      'Manual, scheduled, webhook, channel, and mixed-source runs cannot construct a source-bound email reply.'
    )
  }
  return null
}

export function createWorkflowTools(deps: WorkflowToolDeps): {
  proposeWorkflow: Tool
  createWorkflow: Tool
  updateWorkflow: Tool
  getWorkflow: Tool
  runWorkflow: Tool
  listWorkflows: Tool
  getWorkflowRun: Tool
  listSlackChannels: Tool
  listSlackMembers: Tool
} {
  const phaseBActive = deps.executorDeps.pauseRunForWait !== undefined
  const receiptKey = deriveProposalReceiptKey(deps.proposalReceiptSecret)

  const proposeWorkflow = buildTool({
    name: 'proposeWorkflow',
    description:
      `Propose a workflow definition for the user to approve. Validates the draft against the schema and returns a summary the user can read. ` +
      `No database writes. For an edit, pass the workflowId previously returned by getWorkflow. After this returns, present the proposal and ask for explicit confirmation ("yes / create it / go ahead"). On approval, copy only the returned proposalReceipt into createWorkflow or updateWorkflow; never reconstruct name, definition, target, trigger, or assistant ids. Do not repeat workflow/assistant reads, tool searches, connector discovery, or this proposal unless the user changes it or receipt validation fails. ` +
      `Step types (V1): assistant_call (free-mode A2A), tool_call (first-party + MCP allow-policy), wait (not yet available), branch (JSONLogic condition). ` +
      `There is no loop / for-each step: to process each item in a list, propose a recurring schedule trigger that handles one batch per run and carries a cursor across runs via storeOutputAs + {{lastRun.<var>}}, or a research fan-out step for a read-only gather; name these routes when you decline a loop request. ` +
      `Parallel fan-out: set a step's nextStepId to an ARRAY of step ids (max ${maxFanOutWidth()}, distinct) to start those steps IN PARALLEL when it completes. A downstream step that several branches point at is the implicit JOIN — it runs once, after every branch that can still reach it settles, and can read every branch's {{vars.<name>}}. The graph must stay acyclic, and a wait step may not sit on a parallel branch that some sibling branch never rejoins (pausing needs the only live cursor — put waits before the fan-out or after the join). startStepId accepts the same shape: an ARRAY of step ids (max ${maxFanOutWidth()}, distinct) starts every listed step IN PARALLEL the moment the trigger fires — a trigger-level fan-out with the same join and wait rules. ` +
      `Use \`storeOutputAs\` on a step to make its output available as \`{{vars.<name>}}\` in later steps. Use \`{{input.<name>}}\` to reference the trigger payload. ` +
      `Use \`{{run.contextProjectId}}\` and \`{{run.contextGroupId}}\` in step templates for the saved Project and department IDs; unset IDs render empty in text. In a branch condition, use the JSONLogic var path without braces. ` +
      `A later step's prompt must NEVER assert what an earlier step supposedly did (e.g. "...which was emailed to the reviewer") — the earlier step may have failed or refused, and the assertion would be recorded as fact. Thread the earlier step's REAL output via storeOutputAs + {{vars.<name>}} and phrase the prompt conditionally on it. ` +
      `\n\nExternal-client email replies: when the user says to inherit a Studio assistant's public API-key client boundary, pass \`clientBoundary\` with that concrete assistant UUID and a static resolver, an administrator-authored sender-to-externalUserId map, or \`{ kind: "verified_email_pairing" }\`, and OMIT \`definition.principal\`; the server resolves only safe key metadata and never exposes the secret. Verified email pairing fails unless the inbound sender has exactly one pairing written by an identified turn on that exact key and assistant; it never searches workspace CRM. The model step stays read-only and draft-only. To require human review before replying, store that draft and add exactly one \`imapSendMessage\` tool_call with \`to: ["{{input.event.sender}}"]\`, a subject containing \`{{input.event.subject}}\`, \`body: "{{vars.<draft>}}"\`, \`inReplyTo: "{{input.event.message_id}}"\`, no Cc/Bcc/attachments/explicit From, and \`approval: { required: true }\`. This always pauses in Approvals even if connector policy is Allow; never promise automatic sending. ` +
      `\n\nPage editing: when a step should edit or produce a doc page, set the step's \`page\` field — NEVER just mention a page id in the prompt (the callee gets no page tools that way and the step fails on every run). ` +
      `Variants: \`page: {"id": "<page uuid>"}\` edits an existing page; \`page: {"create": true, "title": "...", "nestUnder": "<page uuid>"}\` creates a saved page each run and anchors the step to it (title may use {{vars}}/{{input}}); \`page: {"fromStep": "<stepId>"}\` edits the page an earlier create-step made this run. ` +
      `The callee then runs with the doc tools (getCurrentPage / patchPage / renderPage) against that page.` +
      `\n\nSkills: when a step should follow a saved brain skill, ATTACH it on the step — NEVER just name the skill in the prompt (a workflow callee has no skill surface unless the step attaches one, so a prose-only reference silently does nothing on every run). \`enforcedSkills: ["<slug>"]\` force-loads the skill's instructions every run (the usual choice for workflows); \`skills: ["<slug>"]\` offers it via useSkill and the callee chooses. Use exact skill slugs; an attached slug that matches no workspace skill or built-in id is rejected. ` +
      `For structured output, an assistant_call research step may also set \`blueprintId: "<workspace skill slug | page-template id>"\` together with a \`page\` anchor to fill that blueprint instead of free-form authoring — blueprints themselves are created in the web app (Brain → Blueprints) or minted from a skill's extraction spec; they cannot be created from chat, so never claim otherwise.` +
      `\n\nChannel delivery: a step's \`deliver: { channelType, channelId }\` pushes that step's output to a static messaging destination. To deliver to THIS chat (the one you are authoring from), on any trigger kind, set \`channelId: "${CURRENT_CHAT_CHANNEL_ID}"\` with this chat's channelType; the server substitutes the real chat id (and topic) and shows it in the proposal. Never put an id from listChannels in \`deliver\`: those are internal Use Brian ids, not platform chat ids. For a WhatsApp channel-event workflow that must answer the customer who triggered this run, use exactly \`deliver: { channelType: "whatsapp", replyToTrigger: true }\`; never add a channelId or phone number. This variant is valid only when every event source is a WhatsApp channel integration. To post a THREAD - one parent message with replies under it - use one deliver-step per message and give each follow-up step \`deliver: { ..., thread: { fromStep: "<parent step id>" } }\`: it replies under the message that earlier step posted this run (same channel required; slack, telegram, and feishu). Do NOT concatenate multiple messages into one step's output and expect threading. ` +
      `To MENTION people in a Slack delivery, first call \`listSlackMembers\` and embed the literal \`<@MEMBER_ID>\` ids in the step prompt — plain @name renders as text and notifies nobody.`,
    inputSchema: z.object({
      name: z
        .string()
        .min(1)
        .max(120)
        .describe('Human-readable name. Shown in audit, listings, and approval prompts.'),
      description: z.string().max(2000).nullable().optional(),
      definition: z
        .object({
          startStepId: z.union([z.string(), z.array(z.string())]),
          steps: z.array(z.unknown()),
        })
        .passthrough()
        .describe('Workflow DAG. See proposeWorkflow tool docs for the schema.'),
      clientBoundary: clientBoundaryInputSchema.optional(),
      trigger: triggerInputSchema.optional(),
      workflowId: idShape.optional().describe('Existing workflow id from getWorkflow. Include for an edit; omit for a new workflow.'),
      enabled: z.boolean().optional().describe('Edited enabled state. Only meaningful with workflowId.'),
      targetViewId: z.string().uuid().nullable().optional().describe('Scheduled doc target. Pass null only when clearing it on an edit.'),
      confirmDeliveryRemoval: z
        .boolean()
        .optional()
        .describe('Edits only. Required (true) when the replacement definition removes every `deliver` binding the workflow currently has. Only pass it after the user explicitly confirms the workflow should stop delivering to its channel; it travels in the receipt to updateWorkflow.'),
    }),
    isConcurrencySafe: true,
    isReadOnly: true,
    async execute(input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate

      let definitionInput: Record<string, unknown> = { ...input.definition }
      let selectedClientBoundary: Awaited<ReturnType<NonNullable<WorkflowToolDeps['listAuthorableClientApiKeys']>>>[number] | null = null
      if (input.clientBoundary) {
        if ('principal' in definitionInput) {
          return {
            data: {
              ok: false,
              errors: ['Pass either clientBoundary or definition.principal, never both. Chat authoring should use clientBoundary.'],
            },
            isError: true,
          }
        }
        if (!deps.listAuthorableClientApiKeys) {
          return {
            data: {
              ok: false,
              errors: ['API-key configuration lookup is unavailable in this deployment, so the client boundary cannot be inherited safely.'],
            },
            isError: true,
          }
        }
        let configurations: Awaited<ReturnType<NonNullable<WorkflowToolDeps['listAuthorableClientApiKeys']>>>
        try {
          configurations = await deps.listAuthorableClientApiKeys(context.userId, input.clientBoundary.assistantId)
        } catch {
          return {
            data: {
              ok: false,
              errors: ['The API-key configurations could not be read for that assistant. Check the assistant id and your access, then try again.'],
            },
            isError: true,
          }
        }
        const compatible = configurations.filter((key) =>
          key.assistantId === input.clientBoundary!.assistantId
          && key.status === 'active'
          && key.audience === 'external'
          && key.scope === 'chat',
        )
        const named = input.clientBoundary.apiKeyName?.trim().toLowerCase()
        const matches = named
          ? compatible.filter((key) => key.name.trim().toLowerCase() === named)
          : compatible
        const safeConfigurations = configurations.map((key) => ({
          id: key.id,
          assistantId: key.assistantId,
          name: key.name,
          status: key.status,
          audience: key.audience,
          scope: key.scope,
          anonymousContext: key.anonymousContext,
          toolPolicy: key.toolPolicy,
          createdAt: key.createdAt,
          lastUsedAt: key.lastUsedAt,
        }))
        if (matches.length !== 1) {
          const reason = matches.length === 0
            ? named
              ? `No active external chat API key has label "${input.clientBoundary.apiKeyName}" for that assistant.`
              : 'That assistant has no active external chat API key to inherit.'
            : 'That assistant has several active external chat API keys. Ask the user which API-key label to inherit, then re-propose with apiKeyName.'
          return {
            data: { ok: false, errors: [reason], apiKeyConfigurations: safeConfigurations },
            isError: true,
          }
        }
        selectedClientBoundary = matches[0]
        definitionInput = {
          ...definitionInput,
          principal: {
            kind: 'api_external_client',
            apiKeyId: selectedClientBoundary.id,
            assistantId: selectedClientBoundary.assistantId,
            resolve: input.clientBoundary.resolve,
          },
        }
      }

      // `channelId: "current"` → this chat, before the schema sees it.
      const current = await resolveCurrentChatDeliveries(definitionInput, context, deps.resolvePrimary)
      if (current.errors.length > 0) {
        return {
          data: { ok: false, errors: current.errors, stepTypes: STEP_TYPE_VALUES },
          isError: true,
        }
      }
      const parsed = WorkflowDefinitionSchema.safeParse(current.definition)
      if (!parsed.success) {
        return {
          data: {
            ok: false,
            errors: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
            stepTypes: STEP_TYPE_VALUES,
          },
          isError: true,
        }
      }

      const definition = parsed.data

      // Validate the optional inline trigger against the canonical schema.
      let trigger: WorkflowTrigger | undefined
      if (input.trigger) {
        const t = WorkflowTriggerSchema.safeParse(input.trigger)
        if (!t.success) {
          return {
            data: {
              ok: false,
              errors: t.error.issues.map((i) => `trigger.${i.path.join('.')}: ${i.message}`),
              stepTypes: STEP_TYPE_VALUES,
            },
            isError: true,
          }
        }
        trigger = t.data.kind === 'schedule' && !t.data.timezone
          ? { ...t.data, timezone: context.userTimezone ?? 'UTC' }
          : t.data
      }

      if (trigger?.kind === 'event' && deps.listCrmWorkflowEventFilterKeys) {
        const requested = [...new Set(trigger.event.sources.flatMap((subscription) =>
          subscription.source.type === 'crm' ? subscription.match?.tags ?? [] : [],
        ))]
        if (requested.length > 0) {
          let valid: string[]
          try {
            valid = await deps.listCrmWorkflowEventFilterKeys(context.workspaceId!)
          } catch {
            return {
              data: { ok: false, errors: ['The CRM workflow event catalog could not be read. Retry after CRM is available.'] },
              isError: true,
            }
          }
          const unknown = requested.filter((key) => !valid.includes(key))
          if (unknown.length > 0) {
            return {
              data: {
                ok: false,
                errors: [`Unknown CRM workflow filter key(s): ${unknown.join(', ')}. Valid values: ${valid.slice(0, 500).join(', ')}.`],
              },
              isError: true,
            }
          }
        }
      }

      if (!input.workflowId && input.description === null) {
        return { data: { ok: false, errors: ['description: null is only valid when editing an existing workflow.'] }, isError: true }
      }
      if (!input.workflowId && input.enabled !== undefined) {
        return { data: { ok: false, errors: ['enabled is only valid when editing an existing workflow.'] }, isError: true }
      }
      let existingWorkflow: WorkflowRecord | null = null
      if (input.workflowId) {
        const existing = await deps.workflowStore.getById(context.userId, input.workflowId)
        if (!existing || existing.workspaceId !== context.workspaceId) {
          return { data: workflowNotFound(input.workflowId), isError: true }
        }
        existingWorkflow = existing
      }

      const replyTriggerError = reviewedClientReplyTriggerError(
        definition,
        trigger ?? existingWorkflow?.trigger ?? { kind: 'manual' },
      )
      if (replyTriggerError) {
        return {
          data: { ok: false, errors: [replyTriggerError], stepTypes: STEP_TYPE_VALUES },
          isError: true,
        }
      }

      // Store-backed page-anchor checks — fail the proposal on a dangling
      // anchor instead of authoring a workflow that fails 100% of its runs.
      const anchorIssues = await pageAnchorIssues(
        definition,
        { userId: context.userId, workspaceId: context.workspaceId! },
        deps.resolvePageAnchor,
      )
      // External-dependency checks: delivery-target reachability + connector
      // preflight (fix A / B); the fix-D fabrication-risk warning rides along.
      const depIssues = await dependencyIssues(definition, trigger, context, deps)
      // Skill-attachment checks — a skill named in prose but not attached is
      // the skills-shaped doc-anchor footgun; a dangling attached slug blocks.
      const skillIssues = await skillAttachmentIssues(
        definition,
        { userId: context.userId, workspaceId: context.workspaceId! },
        deps.listAuthorableSkills,
      )
      if (anchorIssues.errors.length > 0 || depIssues.errors.length > 0 || skillIssues.errors.length > 0) {
        return {
          data: {
            ok: false,
            errors: [...anchorIssues.errors, ...depIssues.errors, ...skillIssues.errors],
            stepTypes: STEP_TYPE_VALUES,
          },
          isError: true,
        }
      }

      let authoringAuthority: AuthoringAuthority
      try {
        authoringAuthority = pinToolAuthoringAuthority(context)
      } catch {
        return { data: 'Workflow authoring permissions are unavailable in this turn. Start a new workspace conversation and propose it again.', isError: true }
      }

      const knownRuntimeTools = await runtimeKnownToolNames(definition, context, deps, authoringAuthority, {
        contextGroupId: existingWorkflow ? existingWorkflow.contextGroupId ?? null : context.activeGroupId ?? null,
        contextProjectId: existingWorkflow ? existingWorkflow.contextProjectId ?? null : context.activeProjectId ?? null,
      })

      const proposalReceipt = input.workflowId
        ? encodeProposalReceipt({
            version: 2,
            action: 'update',
            authoringAuthority,
            input: {
              workflowId: input.workflowId,
              name: input.name,
              description: input.description,
              definition,
              enabled: input.enabled,
              trigger,
              targetViewId: input.targetViewId,
              confirmDeliveryRemoval: input.confirmDeliveryRemoval,
            },
          }, receiptKey)
        : encodeProposalReceipt({
            version: 2,
            action: 'create',
            authoringAuthority,
            input: {
              name: input.name,
              description: input.description ?? undefined,
              definition,
              trigger,
              targetViewId: input.targetViewId ?? undefined,
              contextGroupId:
                (context as ToolContext & { activeGroupId?: string | null }).activeGroupId ?? null,
              contextProjectId:
                (context as ToolContext & { activeProjectId?: string | null }).activeProjectId ?? null,
            },
          }, receiptKey)

      context.workflowProposalReceipt = proposalReceipt

      const scheduleChannel = trigger?.kind === 'schedule' ? trigger.delivery?.channel : undefined
      const scheduleDestination = scheduleChannel
        ? terminalExplicitDeliverId(definition, scheduleChannel) ?? resolveDeliveryChannel(context, scheduleChannel).channelId
        : undefined

      return {
        data: {
          ok: true,
          proposalReceipt,
          proposedAction: input.workflowId ? 'update' : 'create',
          ...(input.workflowId ? { proposedWorkflowId: input.workflowId } : {}),
          ...(input.enabled !== undefined ? { proposedEnabled: input.enabled } : {}),
          ...(input.targetViewId !== undefined ? { proposedTargetViewId: input.targetViewId } : {}),
          ...(input.description === null ? { clearDescription: true } : {}),
          ...(input.confirmDeliveryRemoval ? { confirmDeliveryRemoval: true } : {}),
          ...(scheduleChannel && scheduleDestination
            ? { proposedScheduleDestination: { channelType: scheduleChannel, channelId: scheduleDestination } }
            : {}),
          proposedName: input.name,
          proposedDescription: input.description ?? null,
          proposedTrigger: trigger ?? null,
          proposedContextProjectId: input.workflowId
            ? (existingWorkflow as (WorkflowRecord & { contextProjectId?: string | null }) | null)
                ?.contextProjectId ?? null
            : (context as ToolContext & { activeProjectId?: string | null }).activeProjectId ?? null,
          selectedClientBoundary: selectedClientBoundary
            ? {
                id: selectedClientBoundary.id,
                assistantId: selectedClientBoundary.assistantId,
                name: selectedClientBoundary.name,
                status: selectedClientBoundary.status,
                audience: selectedClientBoundary.audience,
                scope: selectedClientBoundary.scope,
                anonymousContext: selectedClientBoundary.anonymousContext,
                toolPolicy: selectedClientBoundary.toolPolicy,
              }
            : null,
          summary: summarize(definition),
          warnings: [
            ...warningsFor(definition, {
              phaseBActive,
              isKnownTool: deps.isKnownTool,
              runtimeKnownToolNames: knownRuntimeTools,
            }),
            ...anchorIssues.warnings,
            ...depIssues.warnings,
            ...skillIssues.warnings,
            ...triggerWarnings(definition, trigger),
            ...deliveryIntentWarnings(definition, trigger),
            ...reservedOutcomeVarWarnings(definition, trigger),
            // Same non-blocking advisories the REST/web-builder path returns
            // (researchMode fan-out trap; contact research on the default
            // budget) — the chat path used to ship these steps unwarned.
            ...stepAdvisories(definition).map((a) => a.message),
          ],
          definition,
          confirmationHint:
            'Show the user this proposal (and the trigger / schedule) and the warnings. Ask for explicit confirmation. On approval, immediately call createWorkflow with {} when proposedAction is create, or updateWorkflow with {} when proposedAction is update. The runtime recovers the receipt from session history; on a stateless surface (MCP / API) pass { proposalReceipt } unchanged instead. Do not repeat discovery, listAssistants, or proposeWorkflow unless the user changes the proposal or the write reports no valid pending proposal.',
        },
      }
    },
  })

  // Chat recovers the receipt from session history and calls with {}.
  // Stateless surfaces (brain MCP, Assistant MCP) have no history, so they pass
  // the signed receipt proposeWorkflow returned. Nested fields stay rejected.
  const pendingWriteInputSchema = z
    .object({ proposalReceipt: proposalReceiptInput.optional() })
    .strict()
    .describe('In a chat session pass {}: the latest approved proposal is recovered from session history. On a stateless surface (MCP / API) pass the proposalReceipt proposeWorkflow returned, unchanged.')
  const createWorkflowInputSchema = deps.allowLegacyDirectWrites
    ? z.union([receiptWriteInputSchema, legacyCreateWorkflowInputSchema])
    : pendingWriteInputSchema

  const createWorkflow = buildTool({
    name: 'createWorkflow',
    description:
      `Persist the latest new-workflow proposal that the user explicitly approved. In a chat session call it with {}: the runtime recovers the exact validated receipt from this session's persisted history. On a stateless surface (MCP / API, no session history) pass { proposalReceipt } exactly as proposeWorkflow returned it. After approval call it immediately. Never re-run proposeWorkflow, reconstruct or resend workflow fields, or run discovery/listAssistants. A call with no pending create proposal is rejected. ` +
      `\n\nTriggering is built into the receipt: proposeWorkflow freezes \`trigger: { kind: "schedule", schedule, ... }\` to schedule it, or \`{ kind: "event", event: { sources } }\` to subscribe to workspace signals. A one-step assistant_call workflow with \`trigger.delivery\` is a reminder; a multi-step workflow is an automation. Confirm the schedule with the user before applying the receipt.`,
    inputSchema: createWorkflowInputSchema,
    requiresConfirmation: false,
    async execute(input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate

      let createInput: z.infer<typeof createProposalInputSchema>
      let authoringAuthority: AuthoringAuthority
      const pendingReceipt = ('proposalReceipt' in input ? input.proposalReceipt : undefined)
        ?? context.workflowProposalReceipt
      if (pendingReceipt) {
        const decoded = decodeProposalReceipt(pendingReceipt, receiptKey)
        if (!decoded.ok) return { data: decoded.error, isError: true }
        if (decoded.receipt.action !== 'create') {
          return { data: 'This receipt is for an existing workflow edit. Apply it with updateWorkflow.', isError: true }
        }
        if (!receiptAuthorityAvailable(decoded.receipt.authoringAuthority, context)) {
          return { data: 'Workflow authoring permissions changed after the proposal. Re-propose it from the current workspace context.', isError: true }
        }
        createInput = decoded.receipt.input
        authoringAuthority = decoded.receipt.authoringAuthority
      } else {
        if (!deps.allowLegacyDirectWrites) {
          return {
            data: 'A validated proposalReceipt is required. Do not reconstruct workflow fields or search for assistants; call proposeWorkflow, show its proposal, then pass its receipt unchanged after approval.',
            isError: true,
          }
        }
        // A receipt already carries the resolved chat id; a legacy direct
        // write may still say "current" (see resolveCurrentChatDeliveries).
        const current = await resolveLegacyCurrentChat(input, context, deps.resolvePrimary)
        if (current.errors.length > 0) {
          return { data: { ok: false, errors: current.errors, stepTypes: STEP_TYPE_VALUES }, isError: true }
        }
        const legacy = createProposalInputSchema.safeParse(current.input)
        if (!legacy.success) {
          // Same tail proposeWorkflow ships: a `steps[].type` issue is
          // unfixable without the closed set of valid types.
          return { data: { ok: false, errors: legacy.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`), stepTypes: STEP_TYPE_VALUES }, isError: true }
        }
        createInput = legacy.data
        try { authoringAuthority = pinToolAuthoringAuthority(context) }
        catch { return { data: 'Workflow authoring permissions are unavailable in this turn.', isError: true } }
      }

      const parsed = WorkflowDefinitionSchema.safeParse(createInput.definition)
      if (!parsed.success) {
        return {
          data: {
            ok: false,
            errors: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
            // Same tail proposeWorkflow ships: a `steps[].type` issue is
            // unfixable without the closed set of valid types, and the model
            // has no other way to enumerate them.
            stepTypes: STEP_TYPE_VALUES,
          },
          isError: true,
        }
      }

      // Validate the optional inline trigger.
      let trigger: WorkflowTrigger | undefined
      if (createInput.trigger) {
        const t = WorkflowTriggerSchema.safeParse(createInput.trigger)
        if (!t.success) {
          return {
            data: { ok: false, errors: t.error.issues.map((i) => `trigger.${i.path.join('.')}: ${i.message}`) },
            isError: true,
          }
        }
        trigger = t.data
        if (trigger.kind === 'schedule' && !deps.jobStore) {
          return { data: SCHEDULING_UNAVAILABLE, isError: true }
        }
      }

      // Same anchor checks as proposeWorkflow — createWorkflow can be called
      // with an edited definition, so it cannot rely on the propose pass.
      const anchorIssues = await pageAnchorIssues(
        parsed.data,
        { userId: context.userId, workspaceId: context.workspaceId! },
        deps.resolvePageAnchor,
      )
      // Delivery-target reachability + connector preflight (fix A / B). Block
      // here too — createWorkflow can be reached with an edited definition.
      const depIssues = await dependencyIssues(parsed.data, trigger, context, deps)
      // Dangling attached skill slugs block here too (same reasoning).
      const skillIssues = await skillAttachmentIssues(
        parsed.data,
        { userId: context.userId, workspaceId: context.workspaceId! },
        deps.listAuthorableSkills,
      )
      if (anchorIssues.errors.length > 0 || depIssues.errors.length > 0 || skillIssues.errors.length > 0) {
        return {
          data: { ok: false, errors: [...anchorIssues.errors, ...depIssues.errors, ...skillIssues.errors] },
          isError: true,
        }
      }

      // Cap check BEFORE persist so a capped user never orphans a workflow row.
      const capError = await recurringCapError(deps, context.userId, trigger)
      if (capError) return { data: capError, isError: true }

      // Schedule trigger with messaging delivery → stamp the resolved chat /
      // topic onto the terminal assistant_call step before persist (the
      // executor reads `assistant_call.deliver`, not the trigger).
      let definition: WorkflowDefinition = parsed.data
      if (trigger?.kind === 'schedule' && trigger.delivery) {
        const channel = trigger.delivery.channel
        // Explicit `deliver.channelId` on the terminal step wins over the sugar
        // (a channel the model picked from another session, e.g. via
        // listSlackChannels) — keep it as-is; dependencyIssues validated it.
        if (!terminalExplicitDeliverId(definition, channel)) {
          const resolved = resolveDeliveryChannel(context, channel)
          if (!resolved.channelId) {
            return { data: { ok: false, errors: [unresolvedDeliveryError(channel)] }, isError: true }
          }
          const stamped = stampTerminalDeliver(
            definition,
            { channelType: channel, channelId: resolved.channelId },
            await sessionCapturedDeliveryAssistant(definition, resolved, context, deps.resolvePrimary),
          )
          if (!stamped) {
            return {
              data: {
                ok: false,
                errors: [
                  'trigger.delivery is set but the workflow has no assistant_call step to deliver from. Add one, or remove trigger.delivery.',
                ],
              },
              isError: true,
            }
          }
          definition = stamped
        }
      }

      if (trigger?.kind === 'schedule' && !trigger.timezone) trigger = { ...trigger, timezone: context.userTimezone ?? 'UTC' }
      const resolvedView = trigger?.kind === 'schedule'
        ? await resolveTargetViewDetailed(deps.resolveViewWorkspace, createInput.targetViewId ?? context.docViewId ?? staticPageAnchorId(definition), context)
        : undefined
      let publishedJob: ScheduledJob | undefined
      const record = await deps.workflowStore.create({
        userId: context.userId,
        workspaceId: context.workspaceId!,
        name: createInput.name,
        description: createInput.description ?? null,
        definition,
        trigger,
        contextGroupId:
          createInput.contextGroupId !== undefined
            ? createInput.contextGroupId
            : (context as ToolContext & { activeGroupId?: string | null }).activeGroupId ?? null,
        contextProjectId:
          createInput.contextProjectId !== undefined
            ? createInput.contextProjectId
            : (context as ToolContext & { activeProjectId?: string | null }).activeProjectId ?? null,
        authoringAuthority,
      }, { scheduleViewId: resolvedView?.viewId, onSchedulePublished: job => { publishedJob = job } })
      context.workflowProposalReceipt = undefined

      deps.onEvent?.({
        type: 'workflow_created',
        workflowId: record.id,
        name: record.name,
        userId: context.userId,
        workspaceId: context.workspaceId!,
      })

      // Attach the firing schedule row (+ delivery / policy / doc link).
      let schedule: ScheduleApplyResult | undefined
      let scheduleError: string | undefined
      if (trigger?.kind === 'schedule') {
        const res = await applyScheduleTrigger(
          deps,
          context,
          record.id,
          definition,
          trigger,
          createInput.targetViewId,
          (record as WorkflowRecord & { contextProjectId?: string | null }).contextProjectId ?? null,
          publishedJob, resolvedView,
        )
        if ('error' in res) scheduleError = res.error
        else schedule = res
      }

      return {
        data: {
          id: record.id,
          name: record.name,
          stepCount: record.definition.steps.length,
          createdAt: record.createdAt.toISOString(),
          triggerKind: record.trigger.kind,
          ...(schedule ?? {}),
          ...(scheduleError ? { scheduleError } : {}),
          ...(trigger?.kind === 'webhook'
            ? {
                webhookNote:
                  'Created, but the webhook URL slug + signing secret are provisioned in the web builder — the workflow cannot receive deliveries until the user finishes setup there. Relay this to the user.',
              }
            : {}),
        },
      }
    },
  })

  const updateWorkflowInputSchema = deps.allowLegacyDirectWrites
    ? z.union([receiptWriteInputSchema, legacyUpdateWorkflowInputSchema])
    : pendingWriteInputSchema

  const updateWorkflow = buildTool({
    name: 'updateWorkflow',
    description:
      `Edit an existing workflow — add a step, remove a step, reorder steps, rewrite a step's fields, OR change its trigger / schedule. Patches any subset of name / description / definition / enabled / trigger. ` +
      `First call \`getWorkflow\`, then \`proposeWorkflow\` with that workflowId and the complete edited values. After explicit confirmation call this tool immediately: with {} in a chat session (the runtime recovers the exact validated receipt from persisted session history), or with { proposalReceipt } exactly as proposeWorkflow returned it on a stateless surface (MCP / API). Never re-run proposal/discovery/listAssistants or reconstruct workflow fields. A call with no pending update proposal is rejected. Never use \`createWorkflow\` for an edit. ` +
      `Editing does not affect runs already in flight — the change applies to the next run.`,
    inputSchema: updateWorkflowInputSchema,
    requiresConfirmation: false,
    async execute(input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate

      let updateInput: z.infer<typeof updateProposalInputSchema>
      let authoringAuthority: AuthoringAuthority
      const pendingReceipt = ('proposalReceipt' in input ? input.proposalReceipt : undefined)
        ?? context.workflowProposalReceipt
      if (pendingReceipt) {
        const decoded = decodeProposalReceipt(pendingReceipt, receiptKey)
        if (!decoded.ok) return { data: decoded.error, isError: true }
        if (decoded.receipt.action !== 'update') {
          return { data: 'This receipt is for a new workflow. Apply it with createWorkflow.', isError: true }
        }
        if (!receiptAuthorityAvailable(decoded.receipt.authoringAuthority, context)) {
          return { data: 'Workflow authoring permissions changed after the proposal. Re-propose it from the current workspace context.', isError: true }
        }
        updateInput = decoded.receipt.input
        authoringAuthority = decoded.receipt.authoringAuthority
      } else {
        if (!deps.allowLegacyDirectWrites) {
          return {
            data: 'A validated update proposalReceipt is required. Do not reconstruct workflow fields or search for assistants; call getWorkflow, then proposeWorkflow with its workflowId, and pass the returned receipt unchanged after approval.',
            isError: true,
          }
        }
        // A receipt already carries the resolved chat id; a legacy direct
        // write may still say "current" (see resolveCurrentChatDeliveries).
        const current = await resolveLegacyCurrentChat(input, context, deps.resolvePrimary)
        if (current.errors.length > 0) {
          return { data: { ok: false, errors: current.errors, stepTypes: STEP_TYPE_VALUES }, isError: true }
        }
        const legacy = updateProposalInputSchema.safeParse(current.input)
        if (!legacy.success) {
          return { data: { ok: false, errors: legacy.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`), stepTypes: STEP_TYPE_VALUES }, isError: true }
        }
        updateInput = legacy.data
        try { authoringAuthority = pinToolAuthoringAuthority(context) }
        catch { return { data: 'Workflow authoring permissions are unavailable in this turn.', isError: true } }
      }

      const existing = await deps.workflowStore.getById(context.userId, updateInput.workflowId)
      if (!existing || existing.workspaceId !== context.workspaceId) {
        return { data: workflowNotFound(updateInput.workflowId), isError: true }
      }

      // Validate the optional trigger up front (before any write).
      let trigger: WorkflowTrigger | undefined
      if (updateInput.trigger) {
        const t = WorkflowTriggerSchema.safeParse(updateInput.trigger)
        if (!t.success) {
          return { data: { ok: false, errors: t.error.issues.map((i) => `trigger.${i.path.join('.')}: ${i.message}`) }, isError: true }
        }
        trigger = t.data
        if (!deps.jobStore) {
          return { data: SCHEDULING_UNAVAILABLE, isError: true }
        }
      }

      const fields: Parameters<WorkflowStore['update']>[2] = {}
      if (updateInput.name !== undefined) {
        fields.name = updateInput.name
        // A user-initiated rename pins the title so the auto-titler stops
        // touching it — mirrors the REST PATCH path (mig 202).
        fields.nameManuallySet = true
      }
      if (updateInput.description !== undefined) fields.description = updateInput.description
      if (updateInput.enabled !== undefined) fields.enabled = updateInput.enabled

      if (updateInput.definition !== undefined) {
        const parsed = WorkflowDefinitionSchema.safeParse(updateInput.definition)
        if (!parsed.success) {
          return {
            data: {
              ok: false,
              errors: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
              // See createWorkflow: the valid step types travel with the
              // rejection, the same way proposeWorkflow's do.
              stepTypes: STEP_TYPE_VALUES,
            },
            isError: true,
          }
        }
        const anchorIssues = await pageAnchorIssues(
          parsed.data,
          { userId: context.userId, workspaceId: context.workspaceId! },
          deps.resolvePageAnchor,
        )
        const skillIssues = await skillAttachmentIssues(
          parsed.data,
          { userId: context.userId, workspaceId: context.workspaceId! },
          deps.listAuthorableSkills,
        )
        if (anchorIssues.errors.length > 0 || skillIssues.errors.length > 0) {
          return { data: { ok: false, errors: [...anchorIssues.errors, ...skillIssues.errors] }, isError: true }
        }

        // Deliver-strip guard — the 2026-08-11 Dev Standup incident: a
        // full-definition rewrite (fan-out restructure) dropped every
        // `deliver` binding, validation passed (nothing left to validate),
        // and the workflow ran "green" for days while sending nothing. A
        // replacement that removes ALL of the workflow's current deliver
        // bindings is almost never intentional, so it must be confirmed
        // explicitly rather than slip through as a side effect of an edit.
        const deliverBindings = (d: WorkflowDefinition) => [
          ...d.steps
            .flatMap((s) => (s.type === 'assistant_call' || s.type === 'tool_call') && s.deliver ? [s.deliver] : []),
        ]
        const oldDelivers = deliverBindings(existing.definition)
        const newDelivers = deliverBindings(parsed.data)
        const sugarStampsDeliver = trigger?.kind === 'schedule' && !!trigger.delivery
        if (
          oldDelivers.length > 0
          && newDelivers.length === 0
          && !sugarStampsDeliver
          && !updateInput.confirmDeliveryRemoval
        ) {
          const channels = [...new Set(oldDelivers.map((delivery) => delivery.channelType))].join(', ')
          return {
            data: {
              ok: false,
              errors: [
                `This replacement definition removes EVERY \`deliver\` binding the workflow currently has (${oldDelivers.length} step(s) deliver to ${channels} today; the new definition delivers nowhere, and no \`trigger.delivery\` is being set). This is how workflows silently stop sending — runs complete without posting anywhere. If the removal is intentional (the workflow now writes to a page, or delivery moves to a new channel later), confirm with the user, then re-run \`proposeWorkflow\` with \`confirmDeliveryRemoval: true\` and apply that new receipt (a legacy direct write passes the same flag on updateWorkflow). Otherwise read the current definition with \`getWorkflow\` and copy its \`deliver\` fields onto the posting steps of your edit.`,
              ],
            },
            isError: true,
          }
        }

        fields.definition = parsed.data
      }

      // Schedule trigger with messaging delivery → stamp the resolved chat /
      // topic onto the terminal assistant_call step (the executor reads
      // `assistant_call.deliver`). Operates on the new definition if one is
      // being set, else the existing one.
      if (trigger?.kind === 'schedule' && trigger.delivery) {
        const base = fields.definition ?? existing.definition
        const channel = trigger.delivery.channel
        // Explicit terminal `deliver.channelId` wins over the sugar (see createWorkflow).
        if (!terminalExplicitDeliverId(base, channel)) {
          const resolved = resolveDeliveryChannel(context, channel)
          if (!resolved.channelId) {
            return { data: { ok: false, errors: [unresolvedDeliveryError(channel)] }, isError: true }
          }
          const stamped = stampTerminalDeliver(
            base,
            { channelType: channel, channelId: resolved.channelId },
            await sessionCapturedDeliveryAssistant(base, resolved, context, deps.resolvePrimary),
          )
          if (!stamped) {
            return {
              data: { ok: false, errors: ['trigger.delivery is set but the workflow has no assistant_call step to deliver from.'] },
              isError: true,
            }
          }
          fields.definition = stamped
        }
        // Explicit target kept: the definition (new or existing) already carries
        // the terminal `deliver`, so nothing to stamp.
      }

      // Mirror the trigger column so the builder renders reality.
      if (trigger !== undefined) fields.trigger = trigger

      // Delivery-target reachability + connector preflight (fix A / B) — only
      // when the definition or trigger is actually changing. A bare
      // `{ enabled: false }` (or rename) must never be blocked by a connector
      // token that has since expired; the runtime guards cover live runs.
      if (updateInput.definition !== undefined || trigger !== undefined) {
        const effectiveDef = fields.definition ?? existing.definition
        const effectiveTrigger = trigger ?? existing.trigger
        const depIssues = await dependencyIssues(effectiveDef, effectiveTrigger, context, deps)
        if (depIssues.errors.length > 0) {
          return { data: { ok: false, errors: depIssues.errors }, isError: true }
        }
      }

      if (updateInput.definition !== undefined || trigger !== undefined || updateInput.enabled === true) {
        fields.authoringAuthority = authoringAuthority
      }

      if (Object.keys(fields).length === 0) {
        return { data: 'Nothing to update — pass at least one of name / description / definition / enabled / trigger.', isError: true }
      }

      const updated = await deps.workflowStore.update(context.userId, updateInput.workflowId, fields)
      if (!updated) {
        return { data: workflowNotFound(updateInput.workflowId), isError: true }
      }
      context.workflowProposalReceipt = undefined

      // Reconcile the firing scheduled_jobs row with the new trigger.
      let schedule: { nextRun: string; relativeTime?: string; targetViewWarning?: string } | undefined
      let scheduleError: string | undefined
      if (trigger !== undefined && deps.jobStore) {
        if (trigger.kind === 'schedule') {
          if (!deps.resolvePrimary) {
            scheduleError = SCHEDULING_UNAVAILABLE
          } else if (
            // A reminder fires from a messaging/doc-channel row the sync helper
            // does not own (it manages only `channel_type='workflow'` rows). It
            // counts as a reminder if the new trigger delivers, or the existing
            // workflow already did. Reconcile by clearing EVERY firing row for
            // this workflow, then re-applying via applyScheduleTrigger — the
            // same proven create path (delivery resolution + ping + label) that
            // builds the correct row shape. This converges to exactly one firing
            // row with no double delivery. (scheduling-authoring-unification §3.)
            !!trigger.delivery ||
            (existing.trigger.kind === 'schedule' && !!existing.trigger.delivery)
          ) {
            const firing = await deps.jobStore.listFiringJobsForWorkflowSystem(updated.id)
            for (const row of firing) await deps.jobStore.delete(row.id).catch(() => {})
            const applied = await applyScheduleTrigger(
              deps,
              context,
              updated.id,
              fields.definition ?? existing.definition,
              trigger,
              updateInput.targetViewId,
              (updated as WorkflowRecord & { contextProjectId?: string | null }).contextProjectId ?? null,
            )
            if ('error' in applied) scheduleError = applied.error
            else {
              schedule = {
                nextRun: applied.nextRun,
                relativeTime: applied.relativeTime,
                ...(applied.targetViewWarning ? { targetViewWarning: applied.targetViewWarning } : {}),
              }
            }
          } else {
            const timezone = trigger.timezone ?? context.userTimezone ?? 'UTC'
            const viewResolution =
              updateInput.targetViewId !== undefined
                ? await resolveTargetViewDetailed(deps.resolveViewWorkspace, updateInput.targetViewId, context)
                : undefined
            const viewIdToSet = viewResolution?.viewId
            const synced = await syncWorkflowScheduleTrigger(
              { jobStore: deps.jobStore, resolvePrimary: deps.resolvePrimary },
              {
                workflowId: updated.id,
                workspaceId: context.workspaceId!,
                userId: context.userId,
                schedule: trigger.schedule as StructuredSchedule,
                timezone,
                mode: trigger.mode,
                silentUntilFire: trigger.policy?.silentUntilFire,
                nagIntervalMins: trigger.policy?.nagIntervalMins ?? null,
                nagUntilKeyword: trigger.policy?.nagUntilKeyword ?? null,
                viewId: viewIdToSet,
              },
            )
            if ('error' in synced) scheduleError = synced.error
            else {
              schedule = {
                nextRun: synced.nextRunAt.toISOString(),
                ...formatRelativeTime(synced.nextRunAt),
                ...(viewResolution?.warning ? { targetViewWarning: viewResolution.warning } : {}),
              }
            }
          }
        } else {
          // Trigger left `schedule` (manual / webhook / event) → stop firing.
          await clearWorkflowScheduleTriggers({ jobStore: deps.jobStore }, updated.id)
        }
      }

      deps.onEvent?.({
        type: 'workflow_updated',
        workflowId: updated.id,
        name: updated.name,
        userId: context.userId,
        workspaceId: context.workspaceId!,
      })

      return {
        data: {
          id: updated.id,
          name: updated.name,
          enabled: updated.enabled,
          triggerKind: updated.trigger.kind,
          stepCount: updated.definition.steps.length,
          summary: summarize(updated.definition),
          updatedAt: updated.updatedAt.toISOString(),
          ...(schedule ?? {}),
          ...(scheduleError ? { scheduleError } : {}),
        },
      }
    },
  })

  const getWorkflow = buildTool({
    name: 'getWorkflow',
    description:
      'Read one workflow in full — its name, description, enabled state, trigger kind, the complete definition (every step + startStepId), `triggerJobs`: the ACTUAL scheduled-trigger rows firing it (any member\'s, with ownedByMe), and `recentRuns`: its most recent runs (bounded, newest first) with each one\'s id, status, trigger kind, start/finish time, and error. If triggerJobs disagrees with triggerKind (e.g. kind "manual" but enabled cron rows listed), the firing rows are the truth — fix the mismatch with `updateWorkflow` (set the correct `trigger`, or `{ enabled: false }` to stop). Use `recentRuns` to answer "how did the last few runs go?" without a separate call, and to resolve a vague reference ("the 6am one") to a run id before calling `getWorkflowRun` for its full step trail. Use this before editing a workflow with `updateWorkflow`; `listWorkflows` returns summaries (with each trigger). Webhook secrets are never returned.',
    inputSchema: z.object({
      workflowId: idShape,
    }),
    isConcurrencySafe: true,
    isReadOnly: true,
    async execute(input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate

      const workflow = await deps.workflowStore.getById(context.userId, input.workflowId)
      if (!workflow || workflow.workspaceId !== context.workspaceId) {
        return { data: workflowNotFound(input.workflowId), isError: true }
      }

      // The ACTUAL scheduled-trigger rows, any creator — `workflows.trigger`
      // is a display column and can drift from reality (the 2026-06-10
      // incident: "manual" while two hourly cron jobs fired). The
      // workspace-scoped getById above is the membership proof for the
      // system-level job read.
      const triggerJobs = deps.listTriggerJobs
        ? (await deps.listTriggerJobs(workflow.id)).map((j) => ({
            id: j.id,
            schedule: j.schedule,
            timezone: j.timezone,
            enabled: j.enabled,
            nextRun: j.nextRunAt.toISOString(),
            lastStatus: j.lastStatus,
            ownedByMe: j.userId === context.userId,
          }))
        : undefined

      // Bounded, newest-first — wraps the same `listRunsForWorkflow` the
      // REST run-history endpoint already uses (only the tool layer was
      // missing it, use-brian#278). Deliberately NOT the step trail; that
      // stays behind getWorkflowRun so this read doesn't balloon. Always
      // present (never omitted) so an empty history reads as "[]", never
      // as a missing field the model might mistake for "not fetched".
      const recentRuns = (
        await deps.runStore.listRunsForWorkflow(context.userId, workflow.id, {
          limit: RECENT_RUNS_DEFAULT_LIMIT,
        })
      ).map((r) => ({
        id: r.id,
        status: r.status,
        triggerKind: r.triggerKind,
        startedAt: r.startedAt.toISOString(),
        finishedAt: r.finishedAt?.toISOString() ?? null,
        error: r.error,
      }))

      return {
        data: {
          id: workflow.id,
          name: workflow.name,
          description: workflow.description,
          enabled: workflow.enabled,
          triggerKind: workflow.trigger.kind,
          // Reality check: manage these with updateScheduledJob /
          // deleteScheduledJob; a mismatch with triggerKind means the
          // display trigger drifted from the firing rows.
          ...(triggerJobs ? { triggerJobs } : {}),
          stepCount: workflow.definition.steps.length,
          summary: summarize(workflow.definition),
          definition: workflow.definition,
          recentRuns,
          createdAt: workflow.createdAt.toISOString(),
          updatedAt: workflow.updatedAt.toISOString(),
        },
      }
    },
  })

  const runWorkflow = buildTool({
    name: 'runWorkflow',
    description:
      `Manually run a workflow. Returns the terminal outcome (completed / failed / paused) along with the step trail, including each step's truncated output. ` +
      `A step status of "completed" means the step's turn finished — it does NOT by itself prove any side-effect (a send, a save) happened. Before telling the user an action occurred, read that step's \`output\` (and \`__delivery\` when present) for evidence; if the output shows a refusal or an error, report that honestly. ` +
      `Use this when the user says "run my X workflow now". For recurring runs, pass a schedule \`trigger\` to \`createWorkflow\` / \`updateWorkflow\` instead.`,
    inputSchema: z.object({
      workflowId: idShape,
      input: z.record(z.unknown()).optional().describe('Optional trigger payload, accessible to steps as `{{input.X}}`.'),
    }),
    // No per-tool wall-clock (2026-08-19): the run's steps are each
    // progress-bounded (stall watchdog) and cost-bounded; the tool returns
    // the honest terminal outcome however long the run legitimately takes.
    timeoutMs: NO_TOOL_TIMEOUT,
    async execute(input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate

      const workflow = await deps.workflowStore.getById(context.userId, input.workflowId)
      if (!workflow || workflow.workspaceId !== context.workspaceId) {
        return { data: workflowNotFound(input.workflowId), isError: true }
      }
      if (!workflow.enabled) {
        return {
          data: `Workflow "${workflow.name}" is disabled, so it will not run. Someone turned it off deliberately — ask the user before re-enabling (updateWorkflow with { workflowId: "${workflow.id}", enabled: true }). Retrying runWorkflow without enabling it will fail the same way.`,
          isError: true,
        }
      }

      const run = await deps.runStore.createRun({
        executionContext: context.executionContext,
        workflowId: workflow.id,
        workspaceId: workflow.workspaceId,
        triggeredBy: context.userId,
        triggerKind: 'manual',
        input: input.input,
      })

      deps.onEvent?.({
        type: 'workflow_run_started',
        runId: run.id,
        workflowId: workflow.id,
        trigger: 'manual',
      })

      const outcome = await advanceWorkflowRun(deps.executorDeps, run.id)

      // Surface step trail for transparency.
      const steps = await deps.runStore.listStepRuns(context.userId, run.id)

      return {
        data: {
          runId: outcome.runId,
          workflowId: workflow.id,
          workflowName: workflow.name,
          status: outcomeStatus(outcome),
          summary: summarizeRun(workflow, outcome),
          stepCount: outcome.kind === 'completed' || outcome.kind === 'failed' ? outcome.stepCount : steps.length,
          finalOutput: outcome.kind === 'completed' ? outcome.finalOutput ?? null : null,
          error: outcome.kind === 'failed' ? outcome.error : null,
          paused: outcome.kind === 'paused' ? { stepId: outcome.stepId, reason: outcome.reason } : null,
          steps: steps.map(compactStepRun),
        },
        isError: outcome.kind === 'failed',
      }
    },
  })

  const listWorkflows = buildTool({
    name: 'listWorkflows',
    description:
      'List workflows in the current workspace with each one\'s trigger and enabled state. Scheduling is a workflow trigger - there is no separate "scheduled job" - so this is also how you find scheduled/recurring work: a `schedule`-kind trigger shows its cadence (so a runaway or mis-scheduled workflow is identifiable here). To reschedule, change cadence/policy, or STOP a schedule, call `updateWorkflow` (set `trigger`, or `{ enabled: false }`); to see the actual firing-trigger rows for one workflow, call `getWorkflow`.',
    inputSchema: z.object({}),
    isConcurrencySafe: true,
    isReadOnly: true,
    async execute(_input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate

      const rows = await deps.workflowStore.list(context.userId, context.workspaceId!)
      if (rows.length === 0) return { data: 'No workflows in this workspace yet.' }

      return {
        data: rows.map((w) => ({
          id: w.id,
          name: w.name,
          description: w.description,
          enabled: w.enabled,
          stepCount: w.definition.steps.length,
          // Trigger summary so this list doubles as the scheduled-workflow
          // finder (scheduling is a trigger, not a separate concept). A
          // `schedule` trigger surfaces its cadence so the model can spot /
          // manage recurring work without a separate scheduled-job reader.
          triggerKind: w.trigger.kind,
          ...(w.trigger.kind === 'schedule'
            ? { schedule: w.trigger.schedule, timezone: w.trigger.timezone ?? null }
            : {}),
          createdAt: w.createdAt.toISOString(),
        })),
      }
    },
  })

  /**
   * Resolve `getWorkflowRun`'s `runId` input to exactly one run in the
   * caller's workspace. use-brian#278 — three distinct outcomes, three
   * distinct messages; never collapse an unresolved id into "does not
   * exist" (that conflation was the original incident).
   *
   * A full UUID keeps the pre-existing exact-match path unchanged: same
   * `getRunById` query, same cost, no behaviour change for callers that
   * already pass one.
   *
   * Workspace filtering happens BEFORE the ambiguity check. RLS scopes
   * `resolveRunsByIdPrefix` to every workspace the calling user belongs
   * to — broader than this conversation's `context.workspaceId` for a
   * multi-workspace user. Filtering after counting would both fake
   * ambiguity from another workspace's run and leak that run's metadata
   * (name, timing, status) into the ambiguity message.
   */
  async function resolveRunId(
    context: ToolContext,
    rawId: string,
  ): Promise<
    | { ok: true; run: WorkflowRunRecord }
    | { ok: false; result: { data: unknown; isError: true } }
  > {
    if (UUID_RE.test(rawId)) {
      const run = await deps.runStore.getRunById(context.userId, rawId)
      if (!run || run.workspaceId !== context.workspaceId) {
        return {
          ok: false,
          result: {
            data: `Could not resolve run ${rawId} in this workspace — the id did not match any run visible here. This is NOT proof the run failed or never happened; it only means this identifier didn't resolve. Call getWorkflow on the relevant workflow to see its recentRuns and use an id from there.`,
            isError: true,
          },
        }
      }
      return { ok: true, run }
    }

    if (rawId.length < RUN_ID_PREFIX_MIN_LEN) {
      return {
        ok: false,
        result: {
          data:
            `"${rawId}" is too short to resolve — a run id prefix needs at least ${RUN_ID_PREFIX_MIN_LEN} characters (the length the interface shows). ` +
            'Copy the id shown under the run, or call getWorkflow to see its recentRuns.',
          isError: true,
        },
      }
    }

    // A run id is a UUID, so a legitimate prefix is hex + dashes and nothing
    // else. Enforcing that here is not cosmetic: the store resolves with
    // `id::text LIKE $1 || '%'`, where `%` and `_` are LIKE METACHARACTERS.
    // An unvalidated prefix is therefore a pattern, not a prefix — eight
    // underscores match every run the caller can see, turning a lookup into
    // an enumeration whose ambiguity list hands back ids, workflow names and
    // timings the caller never named. Parameterisation stops SQL injection;
    // it does not stop wildcard injection. Reject at the edge so the store's
    // "anchored prefix" contract is true rather than merely intended.
    if (!RUN_ID_PREFIX_RE.test(rawId)) {
      return {
        ok: false,
        result: {
          data:
            `"${rawId}" is not a run identifier — run ids are UUIDs, so an id or prefix contains only hex digits (0-9, a-f) and dashes. ` +
            'Pass the id exactly as the interface showed it, or call getWorkflow to see that workflow\'s recentRuns.',
          isError: true,
        },
      }
    }

    // RLS-scoped: may include runs from ANY workspace the user belongs to.
    // Filter to this conversation's workspace BEFORE counting — see the
    // doc comment above.
    const rawCandidates = await deps.runStore.resolveRunsByIdPrefix(context.userId, rawId.toLowerCase())
    const inWorkspace = rawCandidates.filter((r) => r.workspaceId === context.workspaceId)

    if (inWorkspace.length === 0) {
      return {
        ok: false,
        result: {
          // "Could not resolve" ≠ a claim that the run is missing — only the
          // first is warranted from a failed lookup. This wording (and the
          // absence of any "not found" / non-existence phrasing) is the
          // regression guard for the original false answer.
          data:
            `Could not resolve run identifier "${rawId}" in this workspace — the identifier could not be matched against any run. This is NOT a report on whether the run is present; it only means this identifier didn't resolve. ` +
            'Call getWorkflow on the relevant workflow to see its recentRuns, or ask the user for the id shown in the interface.',
          isError: true,
        },
      }
    }

    if (inWorkspace.length > 1) {
      const candidates = await Promise.all(
        inWorkspace.map(async (r) => {
          const wf = await deps.workflowStore.getById(context.userId, r.workflowId)
          return {
            id: r.id,
            workflowName: wf?.name ?? null,
            startedAt: r.startedAt.toISOString(),
            status: r.status,
          }
        }),
      )
      return {
        ok: false,
        result: {
          data: {
            error: `"${rawId}" matches more than one run in this workspace. Ask the user which one they meant (or use a longer / full id).`,
            candidates,
          },
          isError: true,
        },
      }
    }

    return { ok: true, run: inWorkspace[0] }
  }

  const getWorkflowRun = buildTool({
    name: 'getWorkflowRun',
    description:
      'Inspect a workflow run — current status, step trail (with each step\'s truncated output), and any error. Use when the user asks "what happened with my X workflow?", and ALWAYS before asserting or re-asserting that a past run performed an action: the step `output` is the evidence of what actually happened, and a "completed" status alone is not proof of a side-effect. ' +
      'Accepts a short id copied straight from the interface (it shows only an 8-character prefix) as well as a full UUID — pass whatever the user gave you VERBATIM. NEVER pad, truncate-then-extend, or invent characters to force a short id into a full UUID: a fabricated id resolves to nothing, which this tool cannot distinguish from "you made this up". If the id you passed does not resolve, that is NOT proof the run does not exist — call getWorkflow for that workflow\'s recentRuns instead of guessing.',
    inputSchema: z.object({
      runId: runIdShape,
    }),
    isConcurrencySafe: true,
    isReadOnly: true,
    async execute(input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate

      const resolved = await resolveRunId(context, input.runId)
      if (!resolved.ok) return resolved.result

      const run = resolved.run
      const workflow = await deps.workflowStore.getById(context.userId, run.workflowId)
      const steps = await deps.runStore.listStepRuns(context.userId, run.id)

      return {
        data: {
          id: run.id,
          workflowId: run.workflowId,
          workflowName: workflow?.name ?? null,
          status: run.status,
          triggerKind: run.triggerKind,
          currentStepId: run.currentStepId,
          startedAt: run.startedAt.toISOString(),
          finishedAt: run.finishedAt?.toISOString() ?? null,
          error: run.error,
          steps: steps.map(compactStepRun),
        },
      }
    },
  })

  const listSlackChannels = buildTool({
    name: 'listSlackChannels',
    description:
      "Browse Slack channels visible to the delivering assistant's bot: each channel's id (a Slack `C…`/`G…` id) and name. " +
      'If the user supplied a concrete channel, pass it as `channelId`: a Slack id (`C…`/`G…`) performs an authoritative direct lookup for that exact channel; a `#name` is resolved by name against the browse list, and on a miss the browse list comes back with a `note` explaining why. A channel missing from the browse list is NOT proof the bot lacks access; never ask for an invite or reconnect from list absence alone. Use the direct lookup or `proposeWorkflow` to check it. ' +
      'When choosing by name, call this before setting a Slack delivery target, then use the chosen channel\'s `id` on the terminal step\'s `deliver` as `{ channelType: "slack", channelId: "<id>" }`. ' +
      'The internal channel UUID from `listChannels` is NOT a Slack channel id and fails `channel_not_found` — always use an id from here. ' +
      '`isMember: true` marks channels the bot is already in (postable without a join).',
    inputSchema: z.object({
      assistantId: z
        .string()
        .uuid()
        .optional()
        .describe('The delivering assistant (the workflow step target). Defaults to the current assistant.'),
      channelId: z
        .string()
        .min(1)
        .optional()
        .describe('A concrete user-supplied Slack channel id to verify directly. Omit only when browsing channels.'),
    }),
    isReadOnly: true,
    isConcurrencySafe: true,
    async execute(input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate
      if (!deps.listSlackChannels) {
        return {
          data: 'Slack channel discovery is not wired on this surface (no Slack lookup dependency), so channel ids cannot be looked up here. Ask the user for the exact Slack channel id (`C…`/`G…`) and set it directly on the step `deliver`; retrying this tool will not help.',
          isError: true,
        }
      }
      const res = await deps.listSlackChannels({
        assistantId: input.assistantId ?? context.assistantId,
        channelId: input.channelId,
      })
      if (!res.ok) return { data: res.reason, isError: true }
      return { data: res.note ? { note: res.note, channels: res.channels } : { channels: res.channels } }
    },
  })

  const listSlackMembers = buildTool({
    name: 'listSlackMembers',
    description:
      "List the Slack workspace's members this workspace's bot can see: each member's id (a Slack `U…` id), handle, display name, and real name. " +
      'Call this whenever a Slack message should MENTION (tag / notify) specific people — a workflow step prompt, a reminder, or a direct send. ' +
      'Slack only notifies via the literal mention syntax `<@MEMBER_ID>` (e.g. `<@U0123ABCD>`): embed the exact id from here in the message text or step prompt. ' +
      'Plain `@name` renders as text and notifies nobody, and `<@handle>` (a handle inside the id syntax) renders as broken literal text — never use either.',
    inputSchema: z.object({
      assistantId: z
        .string()
        .uuid()
        .optional()
        .describe('The delivering assistant (the workflow step target). Defaults to the current assistant.'),
    }),
    isReadOnly: true,
    isConcurrencySafe: true,
    async execute(input, context) {
      const gate = workspaceGate(context)
      if (gate) return gate
      if (!deps.listSlackMembers) {
        return {
          data: 'Slack member discovery is not wired on this surface (no Slack lookup dependency), so member ids cannot be looked up here. Ask the user for the exact Slack member id (`U…`) to mention; retrying this tool will not help.',
          isError: true,
        }
      }
      const res = await deps.listSlackMembers({ assistantId: input.assistantId ?? context.assistantId })
      if (!res.ok) return { data: res.reason, isError: true }
      return { data: { members: res.members } }
    },
  })

  return {
    proposeWorkflow,
    createWorkflow,
    updateWorkflow,
    getWorkflow,
    runWorkflow,
    listWorkflows,
    getWorkflowRun,
    listSlackChannels,
    listSlackMembers,
  }
}

function outcomeStatus(o: RunOutcome): string {
  if (o.kind === 'completed') return 'completed'
  if (o.kind === 'failed') return 'failed'
  return o.reason === 'wait' ? 'awaiting_wait' : 'awaiting_input'
}
