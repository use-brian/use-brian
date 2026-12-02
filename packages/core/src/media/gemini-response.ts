import type { TokenUsage } from '@use-brian/agent-runtime/providers/types.js'

type GeminiCandidate = { content?: { parts?: Array<{ text?: string }> }; finishReason?: string }
export type GeminiResponse = {
  candidates?: GeminiCandidate[]
  usageMetadata?: {
    promptTokenCount?: number
    candidatesTokenCount?: number
    cachedContentTokenCount?: number
    thoughtsTokenCount?: number
  }
}

/**
 * Billing-accurate usage. Two adjustments that are easy to drop and cost real
 * money if you do: cached tokens are SUBTRACTED from input (Gemini reports them
 * inside promptTokenCount, so counting both double-bills the cache), and
 * thinking tokens are ADDED to output (they are billed as output but reported
 * separately).
 */
export function extractGoogleUsage(meta: GeminiResponse['usageMetadata']): TokenUsage | null {
  if (!meta) return null
  const cached = meta.cachedContentTokenCount ?? 0
  const thoughts = meta.thoughtsTokenCount ?? 0
  return {
    inputTokens: (meta.promptTokenCount ?? 0) - cached,
    outputTokens: (meta.candidatesTokenCount ?? 0) + thoughts,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
  }
}

/** Preserve whitespace between parts and SSE events; only the caller knows the text is complete. */
export function geminiCandidateText(candidate: GeminiCandidate | undefined): string {
  return (candidate?.content?.parts ?? []).map((part) => part.text ?? '').join('')
}
