import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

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
    for (const file of channelRoutes) {
      const source = readFileSync(join(routesDir, file), 'utf8')
      for (const storeName of storeNames) {
        expect(source, `${file} does not forward ${storeName}`).toMatch(
          new RegExp(`${storeName}: (?:params|options)\\.${storeName}`),
        )
      }
    }
  })

  it('supplies shared stores at every boot channel mount', () => {
    const fileName = join(routesDir, '../boot/channels.register.ts')
    const source = ts.createSourceFile(fileName, readFileSync(fileName, 'utf8'), ts.ScriptTarget.Latest)
    const expected = new Set([
      'telegramByoRoutes', 'slackRoutes', 'whatsappCloudRoutes', 'msteamsRoutes', 'discordRoutes',
      'wechatRoutes', 'feishuRoutes', 'customChannelBridgeRoutes', 'processChannelMessage',
    ])
    const visited = new Set<string>()
    function inspect(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && expected.has(node.expression.text)) {
        const name = node.expression.text
        const deps = node.arguments[0]
        if (!deps || !ts.isObjectLiteralExpression(deps)) throw new Error(`Missing dependency object for ${name}`)
        const keys = deps.properties.map(prop => prop.name?.getText(source))
        for (const store of [...storeNames, 'workspaceToolPolicyStore', 'createTurnConnectorAudit']) {
          expect(keys, `${name} does not supply ${store}`).toContain(store)
        }
        visited.add(name)
      }
      ts.forEachChild(node, inspect)
    }
    inspect(source)
    expect(visited).toEqual(expected)
  })
})
