/**
 * Model registry — the single declarative source of truth for model identity.
 *
 * Every list that used to be hand-maintained per model — `MODEL_MAP`, the
 * `*_TIER_MODELS` sets, `tierForModel`, the Postgres tier CASE, cost-tracker
 * pricing, context-window limits, provider alias maps — is DERIVED from the
 * rows below. Adding a model is one row here; no other literal model/tier set
 * may exist outside this module (graded invariant `registry-literal-drift`).
 *
 * Spec: docs/architecture/platform/model-registry.md (authoritative; includes
 * the class-vs-tier distinction and the aliasing semantics). Plan of record:
 * docs/plans/model-registry.md.
 *
 * Vocabulary:
 *   - `class`  — the *intelligence/routing* class (L4/L5 anchored buckets).
 *     Standard and Pro share one class ('standard-pro'): same models, they
 *     differ by tool-round budget and credit weight only.
 *   - `tier`   — the *billing* label a recorded `usage_tracking.model` id
 *     classifies to. One class can serve two tiers (standard-pro), which is
 *     why rows carry both.
 *   - `alias`  — the canonical selector/recording id of the row.
 *   - `idAliases` — other ids that resolve AND classify to this row: legacy
 *     aliases, resolved provider ids, bare tier keys recorded defensively.
 *   - `priceAliases` — ids that price at this row's rates but deliberately do
 *     NOT classify to its tier (they fall through to 'other'), so historical
 *     `usage_tracking` rows never silently reprice/reclassify. The live
 *     examples: `gemini-pro` (pre-tier rows stay 'other') and the embedder's
 *     namespaced `gemini:gemini-embedding-001`.
 */

// Explicit personal selector, not a globally routable or PAYG registry alias.
export const QWEN_CODING_PLAN = { selector: 'qwen-coding-plan', model: 'qwen3.7-plus' } as const
export const ALIYUN_TOKEN_PLAN = { selector: 'aliyun-token-plan', model: QWEN_CODING_PLAN.model } as const
export type PersonalPlanSelector = typeof QWEN_CODING_PLAN.selector | typeof ALIYUN_TOKEN_PLAN.selector
export function isPersonalPlan(model: unknown): model is PersonalPlanSelector {
  return model === QWEN_CODING_PLAN.selector || model === ALIYUN_TOKEN_PLAN.selector
}

// ── Types ──────────────────────────────────────────────────────

/** Anchored intelligence/routing class (L4/L5). */
export type ModelClass = 'standard-pro' | 'max' | 'research' | 'background' | 'metered'

/** Billing tier a recorded model id classifies to (`usage_tracking` axis). */
export type ModelTier = 'standard' | 'pro' | 'max' | 'research' | 'embedding' | 'other'

/** Keys of the chat selector map (MODEL_MAP). */
export type ChatTierKey = 'standard' | 'pro' | 'max' | 'research'

/** Provider a row dispatches to. `openai-compat:<label>` names one configured
 * OpenAI-compatible endpoint (e.g. `openai-compat:dashscope-intl`). */
export type ModelProvider =
  | 'gemini'
  | 'anthropic'
  | 'openai-codex'
  | 'xai'
  | 'typesafe'
  | 'openai-decisions'
  | `openai-compat:${string}`

/**
 * Provider availability with an optional live per-model entitlement gate.
 *
 * Plain Sets retain the static-provider behavior. The OSS Codex lane uses
 * `MutableProviderAvailability`: the provider is configured only while the
 * isolated ChatGPT account is connected, and `isModelAvailable` intersects
 * registry rows with the current account-scoped `model/list` catalog.
 */
export type ProviderAvailability = ReadonlySet<string> & {
  isModelAvailable?(provider: string, apiModelId: string): boolean
  preferredProvider?: string | null
}

export class MutableProviderAvailability
  extends Set<string>
  implements ProviderAvailability
{
  readonly #modelCatalogs = new Map<string, ReadonlySet<string>>()
  preferredProvider: string | null = null

  setPreferredProvider(provider: string | null): void {
    this.preferredProvider = provider
  }

  setStaticProvider(provider: string, configured: boolean): void {
    if (configured) this.add(provider)
    else {
      this.delete(provider)
      this.#modelCatalogs.delete(provider)
    }
  }

  setModelCatalog(provider: string, models: ReadonlySet<string> | null): void {
    if (models === null) {
      this.delete(provider)
      this.#modelCatalogs.delete(provider)
      return
    }
    this.add(provider)
    this.#modelCatalogs.set(provider, new Set(models))
  }

  isModelAvailable(provider: string, apiModelId: string): boolean {
    if (!this.has(provider)) return false
    const catalog = this.#modelCatalogs.get(provider)
    return catalog ? catalog.has(apiModelId) : true
  }
}

/** One input-length pricing bracket. `upToInputTokens: Infinity` = top bracket. */
export type RateBracket = {
  upToInputTokens: number
  inPerMTok: number
  outPerMTok: number
}

/**
 * List price, never promo (L6). `cacheReadPerMTok` is the effective cache-read
 * rate; vendors with no cache discount record the full input rate. Gemini
 * charges cache *storage* per hour, not a write fee — `cacheWritePerMTok`
 * mirrors input as an approximation (pre-existing cost-tracker convention).
 */
export type ModelRates = {
  brackets: readonly RateBracket[]
  thinkingOutPerMTok?: number
  cacheReadPerMTok: number
  cacheWritePerMTok: number
}

export type ModelCapabilities = {
  tools: boolean
  vision: boolean
  thinking: boolean
  /**
   * The adapter hands `application/pdf` bytes to the model as a native
   * document part (Gemini `inlineData`). `false` means a PDF must be
   * distilled to Markdown text before dispatch — see
   * `providers/document-adaptation.ts`, which reads exactly this field.
   *
   * REQUIRED, deliberately: TS forces every present and future row to state
   * its PDF posture. The prior gate inferred it from the provider id
   * (`!provider.startsWith('openai-compat')`), which silently misclassified
   * `openai-codex` (shipped a fake `data:application/pdf` image URL) and
   * `anthropic` (dropped the block). A capability cannot be inferred from a
   * name. Spec: docs/architecture/engine/file-handling.md.
   */
  nativePdf: boolean
}

export type DecisionPrimitiveCapability = 'choice' | 'boolean' | 'score'

/** Decision-only capability metadata. It is declared per model, never inferred
 * from the provider name, so narrower future models fail admission honestly. */
export type DecisionModelCapabilities = {
  adapterId: string
  wireModelId: string
  primitives: readonly DecisionPrimitiveCapability[]
  batch: boolean
  maxOptions: number
  maxQuestions: number
  maxRubricLevels: number
  maxInputTokens: number
  /** Complete state plus any one question, when the provider has a separate limit. */
  maxQuestionInputTokens?: number
  uncertainty: readonly ('native_distribution' | 'self_reported' | 'unavailable')[]
}

type ModelRegistryBase = {
  /** Canonical selector/recording id. Unique across alias/idAliases/priceAliases. */
  alias: string
  /** Human product name for user-facing pickers ("Gemini 3.1 Pro"). Aliases
   * and wire ids stay the technical identities; every UI label prefers this.
   * Alias rows of one underlying model share one displayName. */
  displayName: string
  provider: ModelProvider
  /** The id sent on the wire — a dated snapshot where the vendor offers one (L13). */
  apiModelId: string
  class: ModelClass
  tier: ModelTier
  /** `legacy` rows exist for classification/pricing of historical rows only —
   * they are never callable and never appear in menus. */
  status: 'active' | 'legacy'
  /** Successor for a saved selector. Historical classification and pricing use the original row. */
  servingSuccessor?: string
  /** Marks this row as the chat selector default: `MODEL_MAP[chatTierKey] = alias`. */
  chatTierKey?: ChatTierKey
  /** Offered in selection menus (workspace/assistant/session pickers). False
   * for fallback-only rows (claude-haiku), the internal background lane, and
   * every legacy row. Metered rows with `menu: true` are pickable ONLY
   * through the metered confirm flow (plan L8/L10). */
  menu?: boolean
  /** Ids that resolve AND classify to this row. */
  idAliases?: readonly string[]
  /** Ids that price at this row's rates but classify as 'other' (see header). */
  priceAliases?: readonly string[]
  /** Record `alias` (not `apiModelId`) in usage tracking — the synthetic
   * billing ids that keep Standard/Research billable-distinct from the tier
   * sharing their underlying model. Since the (model, tier) decouple
   * (migration 342) the recorded `model_tier` column carries billing, so
   * these ids are belt-and-suspenders; the flag comes off once every main
   * recording seam stamps `modelTier` explicitly (plan L9 retirement). */
  recordAlias?: boolean
  /** Absent = unpriced: cost tracking falls back to `UNKNOWN_MODEL_RATES`
   * (pre-existing behavior for ids that never had a pricing row). */
  rates?: ModelRates
  contextWindow: number
  /** Informational until the routing provider consumes it (plan §4.2). */
  maxOutput: number
  /** Model-specific minimum initial-response window; provider idle and loop liveness share it. */
  firstResponseTimeoutMs?: number
  /** Pinned Codex runtime's reviewed native tool-search contract. Absent stays eager. */
  codexNativeDeferredTools?: boolean
  /** Per-provider quirk-wrapper stack override (plan L2; consumed by the
   * routing provider, not yet by boot). */
  wrappers?: readonly string[]
  /** Same-class-only outage fallback (plan L2; consumed by the routing provider). */
  fallbackAlias?: string
}

export type ChatModelRegistryRow = ModelRegistryBase & {
  /** Omitted on legacy rows for backward-compatible authored data; omitted means chat. */
  inference?: 'chat'
  capabilities: ModelCapabilities
  decisionCapabilities?: never
}

export type DecisionModelRegistryRow = ModelRegistryBase & {
  inference: 'decision'
  capabilities: ModelCapabilities
  decisionCapabilities: DecisionModelCapabilities
  chatTierKey?: never
  menu?: false
  fallbackAlias?: never
}

export type ModelRegistryRow = ChatModelRegistryRow | DecisionModelRegistryRow

// ── Shared rate blobs (one underlying vendor SKU = one blob) ───

const FLASH3_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.50, outPerMTok: 3.00 }],
  cacheReadPerMTok: 0.05,
  cacheWritePerMTok: 0.50,
}

const FLASH35_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 1.50, outPerMTok: 9.00 }],
  cacheReadPerMTok: 0.15,
  cacheWritePerMTok: 1.50,
}

const FLASH36_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 1.50, outPerMTok: 7.50 }],
  cacheReadPerMTok: 0.15,
  cacheWritePerMTok: 1.50,
}

const FLASH38_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 1.50, outPerMTok: 7.50 }],
  cacheReadPerMTok: 0.15,
  cacheWritePerMTok: 1.50,
}

const PRO31_RATES: ModelRates = {
  brackets: [
    { upToInputTokens: 200_000, inPerMTok: 2.00, outPerMTok: 12.00 },
    { upToInputTokens: Infinity, inPerMTok: 4.00, outPerMTok: 18.00 },
  ],
  cacheReadPerMTok: 0.20,
  cacheWritePerMTok: 2.00,
}

const HYDROGEN_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 1.50, outPerMTok: 7.50 }],
  cacheReadPerMTok: 0.075,
  cacheWritePerMTok: 0, // Implicit caching only.
}

const ARGON_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 4.00, outPerMTok: 20.00 }],
  cacheReadPerMTok: 0.20,
  cacheWritePerMTok: 0, // Explicit caching is unsupported; implicit cache has no write operation.
}

const FLASH35_LITE_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.30, outPerMTok: 2.50 }],
  cacheReadPerMTok: 0.03,
  cacheWritePerMTok: 0.30,
}

const FLASH25_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.30, outPerMTok: 2.50 }],
  cacheReadPerMTok: 0.03,
  cacheWritePerMTok: 0.30,
}

const FLASH_LITE_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.25, outPerMTok: 1.50 }],
  cacheReadPerMTok: 0.025,
  cacheWritePerMTok: 0.25,
}

const FREE_RATES: ModelRates = {
  brackets: [{ upToInputTokens: Infinity, inPerMTok: 0, outPerMTok: 0 }],
  cacheReadPerMTok: 0,
  cacheWritePerMTok: 0,
}

// ── The registry ───────────────────────────────────────────────

export const MODEL_REGISTRY: readonly ModelRegistryRow[] = [
  // ── Chat tiers (Gemini incumbents — every class's default, L10) ──
  // Pro and Max share Hydrogen. Each tier has its own recording id.
  {
    alias: 'gemini-3.8-flash-standard',
    displayName: 'Gemini 3.8 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3.8-flash',
    class: 'standard-pro',
    tier: 'standard',
    status: 'active',
    chatTierKey: 'standard',
    menu: true,
    recordAlias: true,
    fallbackAlias: 'claude-haiku-4-5',
    rates: FLASH38_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    alias: 'gemini-4-hydrogen-pro',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'gemini',
    apiModelId: 'gemini-4-hydrogen',
    class: 'standard-pro',
    tier: 'pro',
    status: 'active',
    chatTierKey: 'pro',
    menu: true,
    recordAlias: true,
    fallbackAlias: 'claude-haiku-4-5',
    rates: HYDROGEN_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    alias: 'gemini-3.8-flash-pro',
    displayName: 'Gemini 3.8 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3.8-flash',
    class: 'standard-pro',
    tier: 'pro',
    status: 'legacy',
    servingSuccessor: 'gemini-4-hydrogen-pro',
    menu: false,
    recordAlias: true,
    fallbackAlias: 'claude-haiku-4-5',
    rates: FLASH38_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    alias: 'gemini-3.6-flash-standard',
    displayName: 'Gemini 3.6 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3.6-flash',
    class: 'standard-pro',
    tier: 'standard',
    status: 'legacy',
    servingSuccessor: 'gemini-3.8-flash-standard',
    menu: false,
    recordAlias: true,
    fallbackAlias: 'claude-haiku-4-5',
    rates: FLASH36_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    alias: 'gemini-3.6-flash-pro',
    displayName: 'Gemini 3.6 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3.6-flash',
    class: 'standard-pro',
    tier: 'pro',
    status: 'legacy',
    servingSuccessor: 'gemini-4-hydrogen-pro',
    menu: false,
    recordAlias: true,
    fallbackAlias: 'claude-haiku-4-5',
    rates: FLASH36_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    alias: 'gemini-4-argon-research',
    displayName: 'Gemini 4 Argon',
    provider: 'gemini',
    apiModelId: 'gemini-4-argon',
    class: 'research',
    tier: 'research',
    status: 'active',
    chatTierKey: 'research',
    menu: true,
    idAliases: ['gemini-4-argon'],
    recordAlias: true,
    rates: ARGON_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    firstResponseTimeoutMs: 900_000,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    alias: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    provider: 'gemini',
    apiModelId: 'gemini-3.5-flash-lite',
    class: 'background',
    tier: 'standard',
    status: 'active',
    rates: FLASH35_LITE_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    // Standard chat tier — Flash 3, the same model as Pro, on a tighter
    // tool-round budget. Synthetic id keeps it billable-distinct from Pro.
    alias: 'gemini-3-flash-standard',
    displayName: 'Gemini 3 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3-flash-preview',
    class: 'standard-pro',
    tier: 'standard',
    status: 'legacy',
    menu: false,
    recordAlias: true,
    fallbackAlias: 'claude-haiku-4-5', // same class (standard-pro), L2
    rates: FLASH3_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    // Pro tier — Gemini Flash 3. Records its resolved provider id.
    alias: 'gemini-flash-3',
    displayName: 'Gemini 3 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3-flash-preview',
    class: 'standard-pro',
    tier: 'pro',
    status: 'legacy',
    menu: false,
    // 'pro' = bare tier key recorded defensively; 'gemini-3-flash-preview' =
    // the resolved provider id actually recorded; 'gemini-flash' = legacy alias.
    idAliases: ['pro', 'gemini-3-flash-preview', 'gemini-flash'],
    fallbackAlias: 'claude-haiku-4-5', // same class (standard-pro), L2
    rates: FLASH3_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    alias: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'gemini',
    apiModelId: 'gemini-4-hydrogen',
    class: 'max',
    tier: 'max',
    status: 'active',
    chatTierKey: 'max',
    menu: true,
    rates: HYDROGEN_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    alias: 'gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3.8-flash',
    class: 'max',
    tier: 'max',
    status: 'legacy',
    servingSuccessor: 'gemini-4-hydrogen',
    menu: false,
    idAliases: ['max'],
    rates: FLASH38_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    // Historical Research identity and Pro 3.1 rates. Argon uses a new id
    // so old Research rows and older Pro-3.1-as-Max rows never reprice.
    alias: 'gemini-3-pro-research',
    displayName: 'Gemini 3.1 Pro',
    provider: 'gemini',
    apiModelId: 'gemini-3.1-pro-preview',
    class: 'research',
    tier: 'research',
    status: 'legacy',
    menu: false,
    idAliases: ['research'],
    recordAlias: true,
    rates: PRO31_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },

  // ── Background lane (internal routing, no menu) ──────────────
  {
    // Extraction/classifier/title workhorse — call sites pin this id directly
    // (deliberate; see cost-and-pricing.md → "Standard-tier routing").
    // Classifies Standard for analytics. The retired preview SKU rides along
    // so pre-2026-05-25 rows classify and price unchanged.
    alias: 'gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash Lite',
    provider: 'gemini',
    apiModelId: 'gemini-3.1-flash-lite',
    class: 'background',
    tier: 'standard',
    status: 'legacy',
    idAliases: ['gemini-3.1-flash-lite-preview'],
    rates: FLASH_LITE_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },

  // ── Decision-only models (never eligible for chat routing) ───
  {
    alias: 'typesafe-jev-1.13',
    displayName: 'Jev 1.13',
    provider: 'typesafe',
    apiModelId: 'jev-1.13.0',
    class: 'background',
    tier: 'other',
    status: 'active',
    menu: false,
    idAliases: ['jev-1.13'],
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.042, outPerMTok: 0 }],
      cacheReadPerMTok: 0.042,
      cacheWritePerMTok: 0.042,
    },
    contextWindow: 64_000,
    maxOutput: 0,
    capabilities: { tools: false, vision: false, thinking: false, nativePdf: false },
    inference: 'decision',
    decisionCapabilities: {
      adapterId: 'typesafe',
      wireModelId: 'jev-1.13.0',
      primitives: ['choice', 'boolean', 'score'],
      batch: true,
      maxOptions: 255,
      maxQuestions: 64,
      maxRubricLevels: 10,
      maxInputTokens: 64_000,
      maxQuestionInputTokens: 32_000,
      uncertainty: ['native_distribution'],
    },
  },

  {
    // Native /v1/decisions, NOT Codex subscription chat or Responses.
    // Keep its selector/recording identity distinct even though the wire
    // model name is shared with the subscription row. Rates: OpenAI Decisions
    // guide + GPT-6 Luna pricing, reviewed 2026-11-11. Host admission remains
    // deliberately narrower than the general model's advertised context.
    alias: 'openai-decisions-gpt-6-luna',
    displayName: 'GPT-6 Luna Decisions',
    provider: 'openai-decisions',
    apiModelId: 'gpt-6-luna',
    class: 'background',
    tier: 'other',
    status: 'active',
    menu: false,
    recordAlias: true,
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.1, outPerMTok: 0 }],
      cacheReadPerMTok: 0.01,
      cacheWritePerMTok: 0.125,
    },
    contextWindow: 64_000,
    maxOutput: 0,
    capabilities: { tools: false, vision: false, thinking: false, nativePdf: false },
    inference: 'decision',
    decisionCapabilities: {
      adapterId: 'openai-decisions',
      wireModelId: 'gpt-6-luna',
      primitives: ['choice', 'boolean', 'score'],
      batch: true,
      maxOptions: 255,
      maxQuestions: 400,
      maxRubricLevels: 10,
      maxInputTokens: 64_000,
      maxQuestionInputTokens: 32_000,
      uncertainty: ['native_distribution'],
    },
  },

  // ── Legacy rows (classification/pricing of historical usage only) ──
  {
    // Prior Max default. Preserve its identity and original rates for
    // historical usage; active requests use the current Max default.
    alias: 'gemini-3.7-flash',
    displayName: 'Gemini 3.7 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3.7-flash',
    class: 'max',
    tier: 'max',
    status: 'legacy',
    rates: FLASH36_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    // Prior Max default (2026-07-27 through 2026-08-15). Keep its original
    // list rates and Max classification so historical rows never reprice
    // when the active default moves to Flash 3.8.
    alias: 'gemini-3.6-flash',
    displayName: 'Gemini 3.6 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3.6-flash',
    class: 'max',
    tier: 'max',
    status: 'legacy',
    rates: FLASH36_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    // Prior Max default (2026-05 through 2026-07-27). Keep its original
    // $1.50/$9.00 rates and Max classification so historical rows never
    // reprice when the active default moves to Flash 3.6.
    alias: 'gemini-3.5-flash',
    displayName: 'Gemini 3.5 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-3.5-flash',
    class: 'max',
    tier: 'max',
    status: 'legacy',
    rates: FLASH35_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    // Prior Max default + pre-2026-06-02 research turns (billed as Max).
    // Stays tier 'max' so historical rows never reprice. `gemini-pro` is a
    // priceAlias, NOT an idAlias: rows recorded under it have always
    // classified 'other' and must keep doing so.
    alias: 'gemini-3.1-pro-preview',
    displayName: 'Gemini 3.1 Pro',
    provider: 'gemini',
    apiModelId: 'gemini-3.1-pro-preview',
    class: 'max',
    tier: 'max',
    status: 'legacy',
    priceAliases: ['gemini-pro'],
    rates: PRO31_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    // Retired chat model (pre-Gemini-3 era). Classifies 'other', priced for
    // historical rows.
    alias: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    provider: 'gemini',
    apiModelId: 'gemini-2.5-flash',
    class: 'background',
    tier: 'other',
    status: 'legacy',
    idAliases: ['gemini-flash-25'],
    rates: FLASH25_RATES,
    contextWindow: 1_048_576,
    maxOutput: 65_536,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: true },
  },
  {
    // Legacy Standard tier (superseded by Flash Lite). Always $0 (Google AI
    // Studio free tier) — kept so historical cost math still computes.
    alias: 'gemma-4-26b-a4b-it',
    displayName: 'Gemma 4 26B',
    provider: 'gemini',
    apiModelId: 'gemma-4-26b-a4b-it',
    class: 'background',
    tier: 'other',
    status: 'legacy',
    idAliases: ['gemma-4-26b'],
    rates: FREE_RATES,
    contextWindow: 131_072,
    maxOutput: 8_192,
    capabilities: { tools: false, vision: false, thinking: false, nativePdf: false },
  },

  // ── Anthropic (outage fallback + deferred) ───────────────────
  {
    // The outage-only fallback model (`FALLBACK_PROVIDER_ENABLED`). The
    // anthropic provider records the resolved snapshot id, so it rides along
    // as a priceAlias-equivalent via apiModelId pricing.
    alias: 'claude-haiku-4-5',
    displayName: 'Claude Haiku 4.5',
    provider: 'anthropic',
    apiModelId: 'claude-haiku-4-5-20251001',
    class: 'standard-pro',
    tier: 'other',
    status: 'active',
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 1.00, outPerMTok: 5.00 }],
      cacheReadPerMTok: 0.10,
      cacheWritePerMTok: 1.25,
    },
    contextWindow: 200_000,
    maxOutput: 64_000,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    apiModelId: 'claude-sonnet-4-6',
    class: 'max',
    tier: 'other',
    status: 'legacy',
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 3.00, outPerMTok: 15.00 }],
      cacheReadPerMTok: 0.30,
      cacheWritePerMTok: 3.75,
    },
    contextWindow: 200_000,
    maxOutput: 64_000,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.6',
    provider: 'anthropic',
    apiModelId: 'claude-opus-4-6',
    class: 'research',
    tier: 'other',
    status: 'legacy',
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 5.00, outPerMTok: 25.00 }],
      cacheReadPerMTok: 0.50,
      cacheWritePerMTok: 6.25,
    },
    contextWindow: 200_000,
    maxOutput: 32_000,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },

  // ── ChatGPT subscription via the pinned Codex app-server ─────
  //
  // These are reviewed identities from model/list in the pinned runtime.
  // Live account discovery remains the entitlement authority: a row appears
  // only when `MutableProviderAvailability` also contains its apiModelId.
  // Tier is an OSS auto-routing bucket, not a hosted credit classification;
  // hosted never configures `openai-codex`.
  // Within each Auto tier, list newer generations first. Terra wins the 6.1 Pro tie.
  {
    alias: 'gpt-6-luna',
    codexNativeDeferredTools: true,
    displayName: 'GPT-6 Luna',
    provider: 'openai-codex',
    apiModelId: 'gpt-6-luna',
    class: 'standard-pro',
    tier: 'standard',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-5.6-luna',
    codexNativeDeferredTools: true,
    displayName: 'GPT-5.6 Luna',
    provider: 'openai-codex',
    apiModelId: 'gpt-5.6-luna',
    class: 'standard-pro',
    tier: 'standard',
    status: 'active',
    menu: true,
    // ChatGPT-plan traffic has no per-token API charge to Brian. OpenAI quota
    // and reset limits remain the subscription provider's authority.
    rates: FREE_RATES,
    contextWindow: 400_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-6.2-sol-pro',
    displayName: 'GPT-6.2 Sol',
    provider: 'openai-codex',
    apiModelId: 'gpt-6.2-sol',
    class: 'standard-pro',
    tier: 'pro',
    status: 'active',
    menu: true,
    recordAlias: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-6.1-terra',
    codexNativeDeferredTools: true,
    displayName: 'GPT-6.1 Terra',
    provider: 'openai-codex',
    apiModelId: 'gpt-6.1-terra',
    class: 'standard-pro',
    tier: 'pro',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    // A separate selector preserves the existing Sol Max identity and routes.
    alias: 'gpt-6.1-sol-pro',
    displayName: 'GPT-6.1 Sol',
    provider: 'openai-codex',
    apiModelId: 'gpt-6.1-sol',
    class: 'standard-pro',
    tier: 'pro',
    status: 'active',
    menu: true,
    recordAlias: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-6-sol',
    codexNativeDeferredTools: true,
    displayName: 'GPT-6 Sol',
    provider: 'openai-codex',
    apiModelId: 'gpt-6-sol',
    class: 'standard-pro',
    tier: 'pro',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-5.6-terra',
    codexNativeDeferredTools: true,
    displayName: 'GPT-5.6 Terra',
    provider: 'openai-codex',
    apiModelId: 'gpt-5.6-terra',
    class: 'standard-pro',
    tier: 'pro',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 400_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-6.2-sol',
    codexNativeDeferredTools: true,
    displayName: 'GPT-6.2 Sol',
    provider: 'openai-codex',
    apiModelId: 'gpt-6.2-sol',
    class: 'max',
    tier: 'max',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-6.1-sol',
    codexNativeDeferredTools: true,
    displayName: 'GPT-6.1 Sol',
    provider: 'openai-codex',
    apiModelId: 'gpt-6.1-sol',
    class: 'max',
    tier: 'max',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-5.6-sol',
    codexNativeDeferredTools: true,
    displayName: 'GPT-5.6 Sol',
    provider: 'openai-codex',
    apiModelId: 'gpt-5.6-sol',
    class: 'max',
    tier: 'max',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 400_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-6.2-astra',
    codexNativeDeferredTools: true,
    displayName: 'GPT-6.2 Astra',
    provider: 'openai-codex',
    apiModelId: 'gpt-6.2-astra',
    class: 'research',
    tier: 'research',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-6-astra',
    codexNativeDeferredTools: true,
    displayName: 'GPT-6 Astra',
    provider: 'openai-codex',
    apiModelId: 'gpt-6-astra',
    class: 'research',
    tier: 'research',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 272_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-5.5',
    codexNativeDeferredTools: true,
    displayName: 'GPT-5.5',
    provider: 'openai-codex',
    apiModelId: 'gpt-5.5',
    class: 'research',
    tier: 'research',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 400_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },
  {
    alias: 'gpt-5.2',
    displayName: 'GPT-5.2',
    provider: 'openai-codex',
    apiModelId: 'gpt-5.2',
    class: 'research',
    tier: 'research',
    status: 'active',
    menu: true,
    rates: FREE_RATES,
    contextWindow: 400_000,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: true, thinking: true, nativePdf: false },
  },

  // ── xAI (special-purpose X-search plumbing, not a chat provider) ──
  {
    alias: 'grok-4-1-fast',
    displayName: 'Grok 4.1 Fast',
    provider: 'xai',
    apiModelId: 'grok-4-1-fast',
    class: 'background',
    tier: 'other',
    status: 'active',
    rates: {
      // xAI does not charge for cache writes on the Responses API.
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.20, outPerMTok: 0.50 }],
      cacheReadPerMTok: 0.05,
      cacheWritePerMTok: 0,
    },
    contextWindow: 2_000_000,
    maxOutput: 8_192,
    capabilities: { tools: false, vision: false, thinking: true, nativePdf: false },
  },
  {
    alias: 'grok-4-1-fast-non-reasoning',
    displayName: 'Grok 4.1 Fast (non-reasoning)',
    provider: 'xai',
    apiModelId: 'grok-4-1-fast-non-reasoning',
    class: 'background',
    tier: 'other',
    status: 'active',
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.20, outPerMTok: 0.50 }],
      cacheReadPerMTok: 0.05,
      cacheWritePerMTok: 0,
    },
    contextWindow: 2_000_000,
    maxOutput: 8_192,
    capabilities: { tools: false, vision: false, thinking: false, nativePdf: false },
  },

  // ── Wave-1 ports (plan §5.1, locked 2026-07-21; DashScope intl) ──
  //
  // All metered-first (L14): billed 5 + ceil(cost/$0.040) credits through
  // the metered ledger, never CREDIT_PER_TIER (tier 'other' keeps them out
  // of the per-tier credit counts). Every row is TEXT-ONLY — the L7
  // capability gate serves vision turns via the class default. Curated
  // promotion (Pro menu for qwen3.7-plus / deepseek-v4-flash, background
  // default for qwen3.5-flash) is an assessed registry edit gated on the
  // behavioral-evals rig — verdicts recorded in docs/plans/model-registry.md
  // §5.1. Rates are DashScope intl LIST prices (researched 2026-07-20/21),
  // never promo (L6).
  {
    // Pro-menu candidate (zh/Cantonese quality + 1M context is the case,
    // not price). 20% cache read; DashScope implicit cache has no write fee.
    // Thinking-mode output is priced higher by the vendor but unrecorded
    // here: TokenUsage carries no thinking split, so COGS uses the plain
    // output rate (understates thinking-heavy turns — the metered estimate
    // notes this; revisit when usage decomposition lands).
    alias: 'qwen3.7-plus',
    displayName: 'Qwen 3.7 Plus',
    provider: 'openai-compat:dashscope-intl',
    apiModelId: 'qwen3.7-plus',
    class: 'metered',
    tier: 'other',
    status: 'active',
    menu: true,
    rates: {
      brackets: [
        { upToInputTokens: 256_000, inPerMTok: 0.40, outPerMTok: 1.60 },
        { upToInputTokens: Infinity, inPerMTok: 1.20, outPerMTok: 4.80 },
      ],
      cacheReadPerMTok: 0.08, // 20% of the base-bracket input rate
      cacheWritePerMTok: 0,
    },
    contextWindow: 1_000_000,
    maxOutput: 16_384,
    capabilities: { tools: true, vision: false, thinking: true, nativePdf: false },
  },
  {
    // Cheapest credible Pro-class candidate (beats Flash 3 on II/GPQA/
    // MCP-Atlas). Rig must probe the reported tool-chain decay past ~8
    // calls before any Pro promotion (plan §5.1).
    alias: 'deepseek-v4-flash',
    displayName: 'DeepSeek V4 Flash',
    provider: 'openai-compat:dashscope-intl',
    apiModelId: 'deepseek-v4-flash',
    class: 'metered',
    tier: 'other',
    status: 'active',
    menu: true,
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.20, outPerMTok: 0.40 }],
      cacheReadPerMTok: 0.04, // 20% cache
      cacheWritePerMTok: 0,
    },
    contextWindow: 131_072,
    maxOutput: 8_192,
    capabilities: { tools: true, vision: false, thinking: true, nativePdf: false },
  },
  {
    // Background-lane candidate (Flash Lite replacement, 2.5-3.75x cheaper
    // sticker). Internal routing only, NEVER a menu: its gate is
    // extraction-quality evals, not the chat rig — a background regression
    // poisons the brain silently. Nothing pins it until that verdict.
    alias: 'qwen3.5-flash',
    displayName: 'Qwen 3.5 Flash',
    provider: 'openai-compat:dashscope-intl',
    apiModelId: 'qwen3.5-flash',
    class: 'background',
    tier: 'standard',
    status: 'active',
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.10, outPerMTok: 0.40 }],
      cacheReadPerMTok: 0.02, // 20% cache
      cacheWritePerMTok: 0,
    },
    contextWindow: 1_000_000,
    maxOutput: 16_384,
    capabilities: { tools: true, vision: false, thinking: true, nativePdf: false },
  },
  {
    // Permanent metered resident: fails the Max anchor ~3.3x at list and
    // the Max-tier inclusion was REJECTED (settled 2026-07-21 — plan §5,
    // do not re-litigate). Its offering IS a metered profile at the honest
    // price. LIST rates, not the launch promo (L6). Snapshot-pinned (L13).
    alias: 'qwen3.7-max',
    displayName: 'Qwen 3.7 Max',
    provider: 'openai-compat:dashscope-intl',
    apiModelId: 'qwen3.7-max-2026-06-08',
    class: 'metered',
    tier: 'other',
    status: 'active',
    menu: true,
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 5.00, outPerMTok: 15.00 }],
      cacheReadPerMTok: 0.50,  // explicit cache: 10% read
      cacheWritePerMTok: 6.25, // explicit cache: 125% write
    },
    contextWindow: 262_144,
    maxOutput: 32_768,
    capabilities: { tools: true, vision: false, thinking: true, nativePdf: false },
  },
  {
    // Permanent metered resident: capability-credible vs Pro 3.1 (ties
    // SWE-bench 80.6) but EXCLUDED from the cache discount on Model Studio
    // — cache reads bill the FULL input rate, which is priced in here so
    // its metered estimates stay truthful (the plan §5 counterexample for
    // why sticker classification is forbidden).
    alias: 'deepseek-v4-pro',
    displayName: 'DeepSeek V4 Pro',
    provider: 'openai-compat:dashscope-intl',
    apiModelId: 'deepseek-v4-pro',
    class: 'metered',
    tier: 'other',
    status: 'active',
    menu: true,
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 2.40, outPerMTok: 4.80 }],
      cacheReadPerMTok: 2.40, // cache-discount EXCLUDED: full input rate
      cacheWritePerMTok: 0,
    },
    contextWindow: 131_072,
    maxOutput: 8_192,
    capabilities: { tools: true, vision: false, thinking: true, nativePdf: false },
  },

  // ── Embeddings (own cost class; the models themselves are out of scope
  //    here — changing them invalidates the brain vector store, L11) ──
  {
    // Input-only pricing; the batch response carries no usage metadata, so
    // callers record the ~4-chars/token estimate as inputTokens. The
    // embedder's namespaced model_id prices here but classifies 'other'
    // (pre-existing behavior — those rows are overhead-excluded anyway).
    alias: 'gemini-embedding-001',
    displayName: 'Gemini Embedding 001',
    provider: 'gemini',
    apiModelId: 'gemini-embedding-001',
    class: 'background',
    tier: 'embedding',
    status: 'active',
    priceAliases: ['gemini:gemini-embedding-001'],
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.025, outPerMTok: 0 }],
      cacheReadPerMTok: 0,
      cacheWritePerMTok: 0,
    },
    contextWindow: 2_048,
    maxOutput: 0,
    capabilities: { tools: false, vision: false, thinking: false, nativePdf: false },
  },
  {
    // DashScope (Qwen) embeddings — used when a deployment has no Google
    // credential (LLM adapter = alicloud). A distinct vector space from Gemini
    // (not interchangeable), so it carries its own namespaced model_id; the
    // embedding worker records + prices under this id. Classification-excluded
    // like the other embedding rows; present so a Qwen-only deploy prices its
    // embedding COGS instead of falling to the unknown-model rate.
    alias: 'text-embedding-v3',
    displayName: 'Qwen Text Embedding v3',
    provider: 'openai-compat:dashscope-intl',
    apiModelId: 'text-embedding-v3',
    class: 'background',
    tier: 'embedding',
    status: 'active',
    priceAliases: ['dashscope:text-embedding-v3'],
    rates: {
      brackets: [{ upToInputTokens: Infinity, inPerMTok: 0.07, outPerMTok: 0 }],
      cacheReadPerMTok: 0,
      cacheWritePerMTok: 0,
    },
    contextWindow: 8_192,
    maxOutput: 0,
    capabilities: { tools: false, vision: false, thinking: false, nativePdf: false },
  },
  {
    // Retired embedding endpoints — classification only, deliberately
    // unpriced (historical cost math used the unknown-model fallback).
    alias: 'text-embedding-004',
    displayName: 'Text Embedding 004',
    provider: 'gemini',
    apiModelId: 'text-embedding-004',
    class: 'background',
    tier: 'embedding',
    status: 'legacy',
    contextWindow: 2_048,
    maxOutput: 0,
    capabilities: { tools: false, vision: false, thinking: false, nativePdf: false },
  },
  {
    alias: 'text-embedding-005',
    displayName: 'Text Embedding 005',
    provider: 'gemini',
    apiModelId: 'text-embedding-005',
    class: 'background',
    tier: 'embedding',
    status: 'legacy',
    contextWindow: 2_048,
    maxOutput: 0,
    capabilities: { tools: false, vision: false, thinking: false, nativePdf: false },
  },
]

// ── Index maps (built once; loud failure on identity collisions) ──

const byClassifierId = new Map<string, ModelRegistryRow>()
const byPricingId = new Map<string, ModelRegistryRow>()

function registerId(map: Map<string, ModelRegistryRow>, id: string, row: ModelRegistryRow): void {
  const existing = map.get(id)
  if (existing && existing !== row) {
    throw new Error(
      `model-registry: id '${id}' claimed by both '${existing.alias}' and '${row.alias}' — every id must belong to exactly one row`,
    )
  }
  map.set(id, row)
}

for (const row of MODEL_REGISTRY) {
  registerId(byClassifierId, row.alias, row)
  for (const id of row.idAliases ?? []) registerId(byClassifierId, id, row)
  registerId(byPricingId, row.alias, row)
  for (const id of row.idAliases ?? []) registerId(byPricingId, id, row)
  for (const id of row.priceAliases ?? []) registerId(byPricingId, id, row)
}

// apiModelId also prices (an outage-fallback turn records the resolved
// snapshot id, e.g. `claude-haiku-4-5-20251001`). Rows sharing an apiModelId
// share a rate blob within the same inference lane; native Decisions and
// subscription chat may deliberately differ and must record their own alias.
// First row wins, and it never overrides an id already claimed as an alias.
for (const row of MODEL_REGISTRY) {
  if (!byPricingId.has(row.apiModelId)) byPricingId.set(row.apiModelId, row)
}

// ── Lookups ────────────────────────────────────────────────────

/** Row a selector/recorded id classifies to (alias + idAliases). */
export function registryRow(id: string): ModelRegistryRow | undefined {
  return byClassifierId.get(id)
}

/** Resolve a retired selector only when preparing a new request or reading a saved preference. */
export function servingModelAlias(id: string): string {
  return registryRow(id)?.servingSuccessor ?? id
}

/** Row an id prices at (alias + idAliases + priceAliases + apiModelId). */
export function registryRowForPricing(id: string): ModelRegistryRow | undefined {
  return byPricingId.get(id)
}

export function isDecisionModelRow(row: ModelRegistryRow): row is DecisionModelRegistryRow {
  return row.inference === 'decision'
}

export function isChatModelRow(row: ModelRegistryRow): row is ChatModelRegistryRow {
  return row.inference !== 'decision'
}

/** Active decision-only catalog. Registration is discovery, not activation. */
export function decisionModelRows(): readonly DecisionModelRegistryRow[] {
  return MODEL_REGISTRY.filter(
    (row): row is DecisionModelRegistryRow => row.status === 'active' && isDecisionModelRow(row),
  )
}

/** Every id (alias + idAliases) classifying to the given billing tier, in
 * registry order. This IS the derivation of the old `*_TIER_MODELS` sets. */
export function tierModelIds(tier: ModelTier): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const row of MODEL_REGISTRY) {
    if (row.tier !== tier) continue
    ids.add(row.alias)
    for (const id of row.idAliases ?? []) ids.add(id)
  }
  return ids
}

/** Billing tier for a recorded model id — 'other' when unknown, so drift
 * surfaces on dashboards instead of being silently swallowed. */
export function tierForModelId(id: string): ModelTier {
  return byClassifierId.get(id)?.tier ?? 'other'
}

/** The chat selector defaults (`MODEL_MAP`): chat tier key → row alias. */
export function chatTierDefaults(): Record<ChatTierKey, string> {
  const map = {} as Record<ChatTierKey, string>
  for (const row of MODEL_REGISTRY) {
    if (isChatModelRow(row) && row.chatTierKey) map[row.chatTierKey] = row.alias
  }
  return map
}

/**
 * Postgres CASE expression classifying a `model` column into the same tier
 * labels as `tierForModelId()` — keeps the JS/SQL classifiers symmetric so
 * dashboards never disagree. Arm order matches the historical classifier
 * (standard, pro, research, max, embedding).
 */
export function tierCaseExpression(column = 'model'): string {
  const arm = (tier: ModelTier) => Array.from(tierModelIds(tier)).join("','")
  return `
  CASE
    WHEN ${column} IN ('${arm('standard')}') THEN 'standard'
    WHEN ${column} IN ('${arm('pro')}')      THEN 'pro'
    WHEN ${column} IN ('${arm('research')}') THEN 'research'
    WHEN ${column} IN ('${arm('max')}')      THEN 'max'
    WHEN ${column} IN ('${arm('embedding')}')     THEN 'embedding'
    ELSE 'other'
  END
`
}

/**
 * Tier classifier over `usage_tracking`: trust the recorded `model_tier`
 * (migration 342, the (model, tier) decouple) and fall back to the model-id
 * CASE for pre-342 rows — so historical rows classify exactly as recorded
 * while new rows can decouple tier from model id.
 */
export function tierClassifierExpression(modelColumn = 'model', tierColumn = 'model_tier'): string {
  return `COALESCE(${tierColumn}, ${tierCaseExpression(modelColumn)})`
}

/** List rates for cost tracking; undefined for unknown/unpriced ids. */
export function modelRates(id: string): ModelRates | undefined {
  return byPricingId.get(id)?.rates
}

/** First bracket the given input size fits under; the top bracket otherwise. */
export function bracketFor(rates: ModelRates, inputTokens: number): RateBracket {
  for (const b of rates.brackets) {
    if (inputTokens <= b.upToInputTokens) return b
  }
  return rates.brackets[rates.brackets.length - 1]!
}

/**
 * A measured per-tier token mix (from `usage_tracking`): what fraction of a
 * tier's blended token volume is uncached input, cache reads, plain output,
 * and thinking output. Shares must sum to 1; `typicalInputTokens` selects the
 * length bracket a typical call of this tier lands in.
 */
export type TokenMix = {
  inputShare: number
  cacheReadShare: number
  outputShare: number
  thinkingShare?: number
  typicalInputTokens: number
}

/**
 * The L6 "effective rate": one honest USD-per-Mtok number for a model at a
 * tier's measured mix — blended across input/cache/output shares,
 * length-bracket-aware, thinking-mode-aware, computed from LIST rates (the
 * registry never stores promo pricing). This is the number the frozen bucket
 * anchors compare against (graded invariant `bucket-anchor-fit`); sticker
 * price classification is forbidden because cache terms and brackets flip
 * real orderings — see docs/plans/model-registry.md §5 for two live
 * counterexamples.
 */
export function effectiveRatePerMTok(rates: ModelRates, mix: TokenMix): number {
  const bracket = bracketFor(rates, mix.typicalInputTokens)
  const thinkingRate = rates.thinkingOutPerMTok ?? bracket.outPerMTok
  return (
    mix.inputShare * bracket.inPerMTok +
    mix.cacheReadShare * rates.cacheReadPerMTok +
    mix.outputShare * bracket.outPerMTok +
    (mix.thinkingShare ?? 0) * thinkingRate
  )
}

/** Pre-registry behavior, preserved: an unknown model prices at Flash 3
 * rates rather than $0, so drift shows up as nonzero cost. */
export const UNKNOWN_MODEL_RATES: ModelRates = FLASH3_RATES

/** Input-token window for a known id; undefined for unknown ids (callers
 * apply their own substring fallback — see core's `resolveInputTokenLimit`). */
export function modelContextWindow(id: string): number | undefined {
  return byPricingId.get(id)?.contextWindow
}

/** Alias → wire id map for one provider (every registered id whose string
 * differs from the row's `apiModelId`). Replaces the per-provider
 * `MODEL_ALIASES` literals. */
export function providerAliasMap(provider: ModelProvider): Record<string, string> {
  const map: Record<string, string> = {}
  for (const [id, row] of byPricingId) {
    if (row.provider !== provider) continue
    if (id !== row.apiModelId) map[id] = row.apiModelId
  }
  return map
}

/** Ids the provider must RECORD as-is (not as their resolved apiModelId) —
 * the synthetic billing ids. Replaces gemini's `SYNTHETIC_TIER_IDS`. */
export function recordedAliasIds(provider: ModelProvider): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const row of MODEL_REGISTRY) {
    if (row.provider === provider && row.recordAlias) ids.add(row.alias)
  }
  return ids
}

/**
 * Menu contents for one class: active, menu-flagged rows in registry order.
 * The selection surfaces (workspace defaults, assistant overrides, session
 * picker) list exactly these; metered-class entries are pickable ONLY
 * through the metered confirm flow (plan L8/L10). Availability still
 * requires the row's provider key at boot (L12) — callers pass the set of
 * configured provider keys so keyless models are absent, never erroring.
 */
export function isRegistryModelAvailable(
  row: ModelRegistryRow,
  configuredProviders?: ProviderAvailability,
): boolean {
  if (!configuredProviders) return true
  if (!configuredProviders.has(row.provider)) return false
  return configuredProviders.isModelAvailable?.(row.provider, row.apiModelId) ?? true
}

export function menuForClass(
  cls: ModelClass,
  configuredProviders?: ProviderAvailability,
): ModelRegistryRow[] {
  return MODEL_REGISTRY.filter((row) =>
    isChatModelRow(row) &&
    row.class === cls &&
    row.status === 'active' &&
    row.menu === true &&
    isRegistryModelAvailable(row, configuredProviders),
  )
}

/** Workspace tier assignments use ordinary chat models. Self-managed providers
 * can serve any of the four policy tiers with the same exact model. */
export function canRouteManagedModel(row: ModelRegistryRow, tier: ChatTierKey, selfManagedProviders: boolean): boolean {
  return isChatModelRow(row) && row.status === 'active' && row.menu === true &&
    (row.class === 'standard-pro' || row.class === 'max' || row.class === 'research') &&
    (selfManagedProviders || row.tier === tier)
}

/** One choice per provider wire model. Preserve an existing exact assignment
 * before preferring a tier-specific selector or the canonical wire alias. */
export function managedRouteModelMenu(
  tier: ChatTierKey,
  selfManagedProviders: boolean,
  configuredProviders: ProviderAvailability,
  savedAlias?: string | null,
): ModelRegistryRow[] {
  const saved = savedAlias ? registryRow(savedAlias) : undefined
  const choices = new Map<string, ModelRegistryRow>()
  function preference(row: ModelRegistryRow): number {
    if (row === saved) return 3
    if (row.tier === tier) return 2
    if (row.alias === row.apiModelId) return 1
    return 0
  }
  for (const row of MODEL_REGISTRY) {
    if (!canRouteManagedModel(row, tier, selfManagedProviders) || !isRegistryModelAvailable(row, configuredProviders)) continue
    const key = `${row.provider}/${row.apiModelId}`
    const current = choices.get(key)
    if (!current || preference(row) > preference(current)) choices.set(key, row)
  }
  return [...choices.values()]
}

/**
 * Active rows of a class from configured providers, IGNORING the `menu` flag.
 *
 * `menuForClass` is the user-facing selection surface, so it requires
 * `menu === true`. The `background` class is internal routing only and is
 * deliberately never menu-flagged (see the `qwen3.5-flash` row — "Internal
 * routing only, NEVER a menu"), which makes every background model invisible
 * to `menuForClass`. Substitution for background lanes (auto-title, topic and
 * research classifiers, session-state diff) must therefore go through here,
 * or a Qwen-only deployment falls through to a metered CHAT model and pays
 * chat prices for a 32-token title.
 */
export function activeForClass(
  cls: ModelClass,
  configuredProviders?: ProviderAvailability,
): ModelRegistryRow[] {
  return MODEL_REGISTRY.filter((row) =>
    isChatModelRow(row) &&
    row.class === cls &&
    row.status === 'active' &&
    isRegistryModelAvailable(row, configuredProviders),
  )
}

const CHAT_TIER_KEYS: ReadonlySet<string> = new Set(['standard', 'pro', 'max', 'research'])

/** Callable ids for a provider's `models` listing: active, non-embedding
 * rows' alias + idAliases, minus the bare chat tier keys (those belong to
 * the resolver, not the provider). */
export function providerModelIds(provider: ModelProvider): readonly string[] {
  const ids: string[] = []
  for (const row of MODEL_REGISTRY) {
    if (!isChatModelRow(row) || row.provider !== provider || row.status !== 'active' || row.tier === 'embedding') continue
    for (const id of [row.alias, ...(row.idAliases ?? [])]) {
      if (!CHAT_TIER_KEYS.has(id)) ids.push(id)
    }
  }
  return ids
}

/** Every id that can be recorded and priced for one provider. Unlike
 * `providerModelIds`, this includes embeddings and historical aliases so
 * ledger queries cover old and new usage rows. */
export function providerPricingIds(provider: ModelProvider): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const row of MODEL_REGISTRY) {
    if (row.provider !== provider) continue
    ids.add(row.alias)
    ids.add(row.apiModelId)
    for (const id of row.idAliases ?? []) ids.add(id)
    for (const id of row.priceAliases ?? []) ids.add(id)
  }
  return ids
}
