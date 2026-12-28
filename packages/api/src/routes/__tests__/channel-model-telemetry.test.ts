// [COMP:api/codex-provider] Actual served-model telemetry survives absent billing.
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { calculateCost } from '@use-brian/agent-runtime/billing/cost-tracker.js'
import { describe, expect, it, vi } from 'vitest'
import { logProfileFallbacks } from '../../turn/prepare.js'
import { createTurnTiming } from '../turn-timings.js'

const pipelineSource = readFileSync(new URL('../channel-pipeline.ts', import.meta.url), 'utf8')
const tree = ts.createSourceFile('channel-pipeline.ts', pipelineSource, ts.ScriptTarget.Latest, true)
let telemetry = ''
function visit(node: ts.Node) {
  if (ts.isIfStatement(node) && node.expression.getText(tree) === 'usage' && node.thenStatement.getText(tree).includes("eventName: 'turn_completed'")) telemetry = node.getText(tree)
  ts.forEachChild(node, visit)
}
visit(tree)
if (!telemetry) throw new Error('Missing actual channel terminal telemetry')

describe('[COMP:api/codex-provider] channel model telemetry', () => {
  it('retains the deployment model even if the last call returned to primary', () => {
    const logEvent = vi.fn()
    logProfileFallbacks({ logEvent }, { userId: 'actor', channelType: 'fixture' }, {
      customLlm: null, model: 'primary', logicalTier: 'standard', profileFallback: {
        serving: 'primary', customProfileId: 'backup', deployment: { model: 'deployed', reason: 'http_status', status: 503 },
      },
    })
    expect(logEvent.mock.calls.map(([event]) => event.metadata)).toEqual([
      { endpoint_profile: 'primary', fallback_profile: 'backup' },
      { endpoint_profile: 'primary', served_model: 'deployed', model_tier: 'standard', reason: 'http_status', status: 503 },
    ])
  })

  it.each(['platform', 'user'] as const)('records actual %s served model without an optional usage store', keySource => {
    let elapsed = 0
    const timing = createTurnTiming(() => elapsed)
    elapsed = 250
    timing.observe('channel_reply_receipt')
    const logEvent = vi.fn(), scope = {
      timing,
      usageStore: undefined, analytics: { logEvent }, userId: 'actor', assistant: { id: 'assistant' }, session: { id: 'session' },
      channelType: 'fixture', preparedModel: { providerKeySource: keySource },
      usage: { inputTokens: 2, outputTokens: 3, calculatedCostUsd: 0.1 },
      event: { response: { model: 'actual-served-model', stopReason: 'end_turn' } },
      calculateCost, sanitizeAnalytics: (value: unknown) => value,
    }
    new Function(...Object.keys(scope), ts.transpileModule(telemetry,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(scope))
    expect(logEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ eventName: 'turn_completed',
      metadata: expect.objectContaining({ model: 'actual-served-model', input_tokens: 2, output_tokens: 3,
        channel_reply_receipt_at_ms: 250, cost_usd_micro: keySource === 'user' ? 0 : 100_000 }) }))
  })
})
