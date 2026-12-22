/** [COMP:providers/endpoint-fallback] One bounded, explicitly authorized
 * sequence per chat call. A backup's own routing policy is never followed. */
import type { LLMProvider, Message, ProviderSession, StreamChunk } from './types.js'
import { createAccumulator } from './accumulator.js'
import { excludesFallback, extractStatus, isFallbackStatus } from './wrap-fallback.js'
import { assertInputAuthority } from './input-authority.js'

export type EndpointFallbackReason = 'quota' | 'http_status'
export type EndpointFallbackEvent = {
  destination: 'custom' | 'deployment'
  model: string
  reason: EndpointFallbackReason
  status: number | null
}
export type WrapEndpointFallbackOptions = {
  customFallback?: LLMProvider
  onServing?: (side: 'primary' | EndpointFallbackEvent['destination']) => void
  onFallback?: (event: EndpointFallbackEvent) => void
}

type Failure = Pick<EndpointFallbackEvent, 'reason' | 'status'>

function classify(error: unknown): Failure | null {
  if (excludesFallback(error)) return null
  const status = extractStatus(error)
  if (error instanceof Error && typeof error.cause === 'string' &&
      (status === 429 || status === 403 || (status === null && error.message.includes('returned an error mid-stream'))) &&
      /\b(?:hour|week|month) allocated quota exceeded\b/i.test(error.cause)) {
    return { reason: 'quota', status }
  }
  return isFallbackStatus(status)
    ? { reason: 'http_status', status } : null
}

export function wrapEndpointFallback(
  primary: LLMProvider,
  deployment: LLMProvider | undefined,
  opts?: WrapEndpointFallbackOptions,
): LLMProvider {
  const routes = [
    { side: 'primary', provider: primary },
    { side: 'custom', provider: opts?.customFallback },
    { side: 'deployment', provider: deployment },
  ] as const

  async function* attempt(
    run: (provider: LLMProvider, isPrimary: boolean) => AsyncIterable<StreamChunk>,
    check?: () => Promise<void>, signal?: AbortSignal,
  ): AsyncGenerator<StreamChunk> {
    let failure: Failure | null = null
    let original: unknown
    for (const { side, provider } of routes) {
      if (!provider) continue
      signal?.throwIfAborted()
      await assertInputAuthority(check)
      signal?.throwIfAborted()
      // A synthetic message_start is not a successful answer. Only commit
      // when visible output starts; never replay a partial answer or tool.
      const pending: StreamChunk[] = []
      let committed = false
      try {
        for await (const chunk of run(provider, side === 'primary')) {
          if (!committed) {
            if (chunk.type !== 'text_delta' && chunk.type !== 'thinking_delta' && chunk.type !== 'tool_use_start') {
              pending.push(chunk)
              continue
            }
            committed = true
            opts?.onServing?.(side)
            if (failure && side !== 'primary') {
              const model = pending.find(chunk => chunk.type === 'message_start')?.model ?? provider.models[0] ?? provider.name
              opts?.onFallback?.({ ...failure, destination: side, model })
            }
            yield* pending
          }
          yield chunk
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (committed) throw error
        failure = classify(error)
        if (!failure) throw error
        if (side === 'primary') original = error
        continue
      }
      // Preserve the engine's empty-stream handling. Do not advance the chain.
      if (!committed) {
        if (side !== 'primary') throw original
        opts?.onServing?.(side)
        yield* pending
      }
      return
    }
    throw original
  }

  return {
    name: primary.name,
    models: primary.models,
    toolSchemaMode: model => primary.toolSchemaMode?.(model) ?? 'eager',
    supportedThinkingLevels(model, route) {
      const levels = primary.supportedThinkingLevels?.(model, route) ?? []
      return levels.filter(level => routes.slice(1).every(({ provider }) =>
        !provider || provider.supportedThinkingLevels?.(model, route)?.includes(level)))
    },
    stream(request) {
      return attempt(provider => provider.stream(request), request.assertInputAuthority, request.signal)
    },
    createSession(options): ProviderSession {
      // Sessions receive deltas. Rebuild the primary after a swap so the
      // next tool result is paired with the backup's matching tool call.
      let current: ProviderSession | undefined
      const transcript: Message[] = []
      return {
        async *send(messages, sendOptions) {
          const acc = createAccumulator()
          const stream = attempt((provider, isPrimary) => {
            if (isPrimary && current) return current.send(messages, sendOptions)
            const session = provider.createSession(options)
            current = isPrimary ? session : undefined
            return session.send([...transcript, ...messages], sendOptions)
          }, sendOptions?.assertInputAuthority ?? options.assertInputAuthority, sendOptions?.signal ?? options.signal)
          let complete = false
          try {
            for await (const chunk of stream) { acc.push(chunk); yield chunk }
            const response = acc.finish()
            transcript.push(...messages)
            if (response.content.length) transcript.push({ role: 'assistant', content: response.content })
            complete = true
          } finally {
            if (!complete) current = undefined
          }
        },
      }
    },
  }
}
