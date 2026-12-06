import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const installationBackedRoutes = [
  'telegram-byo.ts',
  'discord.ts',
  'whatsapp-cloud.ts',
  'msteams.ts',
  'slack.ts',
  'feishu.ts',
  'wechat.ts',
  'custom-channel-bridge.ts',
] as const

describe('[COMP:api/channel-live-authority] exact destination authority wiring', () => {
  it.each(installationBackedRoutes)(
    '%s forwards its exact integration and live store to the common pipeline',
    (file) => {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      expect(source).toContain('processChannelMessage({')
      expect(source).toMatch(/channelIntegrationId:\s*(?:params\.(?:integrationId|channelIntegrationId)|integration\.id)/)
      expect(source).toMatch(/channelIntegrationStore:\s*(?:params|options)\.integrationStore/)
    },
  )

  it('does not treat the interactive provider session as a second origin recipient', () => {
    const source = readFileSync(new URL('../channel-pipeline.ts', import.meta.url), 'utf8')
    const audienceCall = source.match(/authorizeDeliveryAudience\(\{([\s\S]*?)\n\s*\}\)/)?.[1] ?? ''
    expect(audienceCall).toContain('...audienceInput')
    expect(audienceCall).not.toContain('sessionId')
    expect(source).toContain('ignoreSessionBinding: isGroupChat')
  })

  it('keeps hidden session state outside an isolated public audience', () => {
    const source = readFileSync(new URL('../channel-pipeline.ts', import.meta.url), 'utf8')
    expect(source).toContain('if (sessionStateStore && !isolatedAudience)')
    const adapterSink = source.match(/sink: \{ kind: 'adapter',([\s\S]*?)afterLoop: async \(\) => \{([\s\S]*?)const result = await runTurnSessionStateDiff\(/)
    const outputAdmission = adapterSink?.[1] ?? ''
    expect(outputAdmission).toContain('originalReply: true, admitOutput: async (_context, eventKind) => {')
    expect(outputAdmission).toMatch(/assertReplyBinding\(\)\s+abortController\.signal\.throwIfAborted\(\)\s+return\s+}\s+await assertDeliveryAudience\(\)/)
    const postLoop = adapterSink?.[2] ?? ''
    expect(postLoop).toMatch(/await flushBufferedTurns\([^\n]+\)\s+if \(yieldedProviderError \|\| !sessionStateStore \|\| !isIdentified \|\| isolatedAudience\) return\s+try \{/)
    expect(source.match(/runTurnSessionStateDiff\(/g)).toHaveLength(1)
    expect(source).toContain('maximumAccessCurrent: currentAudienceMaximum')
    expect(source).toContain('persistSessionSummary: !room && !isolatedAudience')
    expect(source).toContain('persistLongTermContext: !room && !isolatedAudience && roomShape.memoryWrites')
    expect(source).toContain('getClaimsForLatestAssistantMessage(session.id, true)')
    const pendingRecordingBlock = source.match(
      /Pre-flight-confirm reply correlation[\s\S]*?listPendingRecordingConfirmationsForSession\(channelSessionKey\)/,
    )?.[0] ?? ''
    expect(pendingRecordingBlock).toContain('if (!isolatedAudience) {')
  })
})
