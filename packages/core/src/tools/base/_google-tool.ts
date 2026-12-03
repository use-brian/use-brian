import type { z } from 'zod'
import { buildTool, type Tool, type ToolInput } from '@use-brian/agent-runtime/tools/types.js'
import { googleFailure, type GoogleApiProduct } from './_google-error.js'

type GoogleToolInput<S extends z.ZodType, Result> = Omit<ToolInput<S>, 'execute'> & {
  run: (input: z.infer<S>) => Promise<Result>
  resultData?: (result: Result, input: z.infer<S>) => unknown
  refusal?: (input: z.infer<S>) => string | undefined
  target?: (input: z.infer<S>) => string | undefined
  discoveryTool?: string
}

/** Keep schema-inferred operations local to each tool; only render the target on failure. */
export function googleToolBuilder(product: GoogleApiProduct) {
  return function buildGoogleTool<S extends z.ZodType, Result>({
    run, resultData, refusal, target, discoveryTool, ...definition
  }: GoogleToolInput<S, Result>): Tool<S> {
    return buildTool({
      ...definition,
      async execute(input) {
        try {
          const reason = refusal?.(input)
          if (reason !== undefined) return { data: reason, isError: true }
          const result = await run(input)
          return { data: resultData ? resultData(result, input) : result }
        } catch (err) {
          return googleFailure(err, { product, tool: definition.name, target: target?.(input), discoveryTool })
        }
      },
    })
  }
}
