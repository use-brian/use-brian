import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootCompositionSource } from '../../boot/__tests__/composition-source.js'
import { pipelineProperties, serviceSource } from './channel-pipeline-wiring.js'
import { channelExecutionServices, channelStoreServices, type ChannelStoreServices } from '../channel-turn-services.js'

const routesDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const skillStoreNames = [
  'workspaceSkillStore',
  'workspaceSkillEnablementStore',
  'workspaceSkillFilesStore',
]
const storeNames = ['workflowStore', ...skillStoreNames]
const channelRoutes = [
  'slack.ts',
  'telegram-byo.ts',
  'discord.ts',
  'whatsapp-cloud.ts',
  'msteams.ts',
  'feishu.ts',
  'wechat.ts',
  'custom-channel-bridge.ts',
]

describe('[COMP:api/channel-pipeline] shared store wiring', () => {
  it('passes shared stores from the pipeline into injectSkills', () => {
    const pipeline = readFileSync(join(routesDir, 'channel-pipeline.ts'), 'utf8')
    const injectAt = pipeline.indexOf('const skillResult = await injectSkills({')
    expect(injectAt).toBeGreaterThan(-1)
    const injectBlock = pipeline.slice(injectAt, injectAt + 3_000)
    expect(injectBlock).toContain('workspaceSkillStore: workspaceSkillStore ?? createDbWorkspaceSkillStore()')
    expect(injectBlock).toContain('workspaceSkillEnablementStore:')
    expect(injectBlock).toContain('workspaceSkillEnablementStore ?? createDbWorkspaceSkillEnablementStore()')
    expect(injectBlock).toContain('workspaceSkillFilesStore: params.workspaceSkillFilesStore')
  })

  it('forwards shared stores through every channel route', () => {
    // Distinct sentinels detect dropped or cross-wired ports; no store is invoked.
    const options = Object.fromEntries(storeNames.map(key => [key, Symbol(key)])) as unknown as ChannelStoreServices
    for (const file of channelRoutes) {
      const properties = pipelineProperties(file)
      const receiver = serviceSource(file)
      const composed = properties.includes(`...channelStoreServices(${receiver})`)
      if (!composed) expect(properties, file).toContain(`...channelExecutionServices(${receiver})`)
      const forwarded = composed ? channelStoreServices(options) : channelExecutionServices(options)
      expect(forwarded, file).toMatchObject(options)
      for (const key of storeNames) {
        expect(properties.some(property => property === key || property.startsWith(`${key}:`)), file).toBe(false)
      }
    }
  })

  it('supplies shared stores at every boot channel mount', () => {
    const boot = bootCompositionSource()
    const mounts = [
      'telegramByoRoutes({',
      'slackRoutes({',
      'whatsappCloudRoutes({',
      'msteamsRoutes({',
      'discordRoutes({',
      'wechatRoutes({',
      'feishuRoutes({',
      'customChannelBridgeRoutes({',
    ]
    for (const mount of mounts) {
      const at = boot.indexOf(mount)
      expect(at, `${mount} mount not found`).toBeGreaterThan(-1)
      const block = boot.slice(at, at + 3_500)
      for (const storeName of storeNames) {
        expect(block, `${mount} does not supply ${storeName}`).toContain(storeName)
      }
    }

    const directPipelineAt = boot.indexOf('await processChannelMessage({')
    expect(directPipelineAt).toBeGreaterThan(-1)
    const directPipelineBlock = boot.slice(directPipelineAt, directPipelineAt + 6_000)
    for (const storeName of storeNames) {
      expect(directPipelineBlock).toContain(storeName)
    }
  })
})
