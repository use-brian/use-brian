/** Event source variants supported by the workflow builder. */
export type BuilderEventSourceRef =
  | {
      type: 'connector'
      /** `connector_instance.id` whose ingest events feed this workflow. */
      connectorInstanceId: string
      /** Denormalized `connector_instance.provider` — 'github' | 'fathom' | … */
      provider: string
    }
  | {
      type: 'channel'
      /** `channel_integrations.id` whose inbound messages feed this workflow. */
      channelIntegrationId: string
      /** Denormalized channel type — 'slack' | 'telegram' | 'feishu' | 'whatsapp'. */
      channel: string
    }
  | {
      type: 'page'
      /**
       * The watched page (`saved_views.id`). Two event shapes fire it, both
       * relative to this page:
       *   - a page is **created or moved directly under** it — the watched
       *     page is the new `nest_parent_id` (action `created` / `moved`);
       *   - the watched page **itself is updated** (action `updated`).
       * This is the source's identity — the `connectorInstanceId` /
       * `channelIntegrationId` analog that `sourceMatches` compares exactly.
       * Workspace-root pages (`nest_parent_id IS NULL`) carry the
       * `PAGE_EVENT_ROOT` sentinel, so "created/moved at the workspace root" is
       * not targetable by a uuid subscription; a root page's own `updated`
       * event still is (it carries the page's own uuid).
       */
      pageId: string
    }
  | {
      /**
       * The workspace's task table — an *internal*, **id-less** source: there
       * is no natural "one task to watch", so the subscription scope is every
       * task write in the workspace and `match` does all the selection.
       * Lifecycle actions (`created` | `completed` | `blocked` | `reopened` |
       * `assigned` | `tagged` | `status_changed` | `updated`) ride `inChannels`;
       * task tags ride the task-only `match.tags` filter (full set on `created`,
       * ADDED set on updates — appearance semantics). Events reach the
       * dispatcher from the task write path (`task-event-fanout.ts` →
       * `taskLifecycleToDispatchEvent`), not a poller or webhook. See
       * docs/architecture/features/workflow.md → "Task event source".
       */
      type: 'task'
    }
  | {
      /**
       * Committed CRM operations from `crm_domain_event_outbox`. This source
       * is workspace-wide and id-less; event types ride `match.inChannels`
       * and stable definition/purpose/plan/event/pipeline/stage keys ride
       * `match.tags`.
       */
      type: 'crm'
    }

/**
 * Declarative selectivity on one event subscription. Every present field is
 * AND-combined; the list within a field is OR-combined; an absent field is
 * not a constraint. Evaluated by `matchesEvent` (`event-trigger.ts`) — there
 * is no filter registry, the struct *is* the filter.
 *
 * `fromBots` defaults to `false`: a bot-authored event fires a workflow only
 * when its subscription opts in. That default is the self-loop guard — a
 * workflow that posts back into a watched channel does not re-trigger itself
 * unless it explicitly asked to see bot traffic.
 */
export type EventMatch = {
  /** Case-insensitive substring of the event text. Cap 64. */
  keywords?: string[]
  /** Event actor id (Slack user id, GitHub login) ∈ list. Cap 128. */
  fromActors?: string[]
  /**
   * Event sub-channel (Slack channel id, GitHub repo, lifecycle action) ∈
   * list. Evaluated against the event's action **set** when the producer
   * emits one (`DispatchEvent.actions`), so a multi-facet write (a task
   * update that both completes and tags) satisfies a filter on either facet. Cap 128.
   */
  inChannels?: string[]
  /** Any entity the event mentions ∈ list. Cap 128. */
  mentions?: string[]
  /**
   * Event tags ∩ list ≠ ∅. The tags depend on the source:
   * for tasks the full set on `created` and the ADDED set on updates
   * (appearance semantics), for knowledge the entry's current frontmatter
   * tags, for brand the brand slug, and for CRM the closed stable catalog
   * keys. A `tags` filter
   * on a connector / channel / page subscription never matches. Cap 64.
   */
  tags?: string[]
  /**
   * Current live task tags ∩ list ≠ ∅. Task-only and independent of
   * `tags`, whose appearance semantics remain unchanged. Cap 64.
   */
  currentTags?: string[]
  /** Task only. Match any listed explicit post-write Project home ID. Not the visibility scope. Empty means any home. */
  taskProjectIds?: string[]
  /** Allow bot-authored events to fire this subscription. Default false. */
  fromBots?: boolean
}

/**
 * Canvas position of one node on the builder board, in board-space pixels.
 * Pure presentation state — the executor never reads it.
 */
export type WorkflowNodePosition = { x: number; y: number }

/** Workflow-level model alias — matches the per-assistant column vocabulary. */
export type WorkflowModelAlias = 'standard' | 'pro' | 'max'
