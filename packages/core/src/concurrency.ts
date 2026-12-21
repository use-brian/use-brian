/** Server-side limits. Resolve at construction/operation boundaries, not on
 * module import: the standalone API loads dotenv after importing core. */
const defaults = {
  ORDINARY_WORKER_CONCURRENCY: 4,
  RESEARCH_FOCUSED_CONCURRENCY: 2,
  RESEARCH_STANDARD_CONCURRENCY: 3,
  RESEARCH_DEEP_CONCURRENCY: 5,
  AUTO_SPLIT_MAX_TASKS: 3,
  WORKFLOW_RESEARCH_CONCURRENCY: 5,
  WORKFLOW_RUN_CONCURRENCY: 5,
  WORKFLOW_WORKSPACE_CONCURRENCY: 3,
  WORKFLOW_STEP_CONCURRENCY: 5,
  ENGINES_CONCURRENCY: 4,
  ENGINES_PERPLEXITY_CONCURRENCY: 1,
  WEB_SEARCH_CONCURRENCY: 4,
  BAIDU_SEARCH_CONCURRENCY: 1,
  CHANNEL_MESSAGE_CONCURRENCY: Infinity,
  CHAT_TURN_CONCURRENCY: Infinity,
} as const

export function concurrencyLimit(key: keyof typeof defaults): number {
  const raw = process.env[key]?.trim()
  if (!raw || !/^\d+$/.test(raw)) return defaults[key]
  const value = Number(raw)
  // Reject prefixes, zero (deadlock) and values outside the database int range.
  return value > 0 && value <= 2_147_483_647 ? value : defaults[key]
}
