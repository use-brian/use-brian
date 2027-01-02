import { renderedContrast } from './contrast.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { widths, inspectPage, assertInitialReach } from '@brian-made/ui-browser-checks'

const run = new Date().toISOString().replaceAll(':', '-')
const dir = resolve('quality/results', run)
await mkdir(dir, { recursive: true })
console.log('Browser evidence:', dir)
const workspace = {
  id: 'fixture',
  name: 'Personal',
  plugins: { page: false, office: true },
  admin: true,
  tags: [],
}
const history = {
  id: 'sample',
  tag: 'workspace',
  workflow: 'Customer-notifications-and-weekly-workspace-summary',
  trigger: 'message',
  status: 'succeeded',
  startedAt: '2026-12-01T12:00:00Z',
  attempts: 1,
}
const palette = {
  id: 'lagoon',
  version: 1,
  seed: {
    name: 'Lagoon',
    primary: '#087e97',
    accent: '#57d9c2',
    neutral: '#173342',
    mood: 'vivid',
    appearance: 'light',
  },
}
const data = {
  '/api/workspaces': [
    workspace,
    {
      ...workspace,
      id: 'other',
      name: 'use-brian',
      member: 'Hinson',
      tags: ['personal:Hinson', 'team:Product', 'workspace'],
    },
  ],
  '/api/workspaces/other/themes': { themes: [], canGenerate: false, limit: 5 },
  '/api/workspaces/fixture/workflows': [
    { name: 'builtin:build-workflow', builtin: true, version: 1, tag: 'workspace' },
    { name: 'notify', version: 1, tag: 'workspace' },
  ],
  '/api/workspaces/fixture/sequences': [{ name: 'notify', version: 2, tag: 'workspace' }],
  '/api/workspaces/fixture/sequences/notify': {
    name: 'notify',
    version: 2,
    tag: 'workspace',
    actions: ['trim'],
  },
  '/api/workspaces/fixture/workflows/notify': {
    name: 'notify',
    version: 1,
    tag: 'workspace',
    actions: ['@notify'],
  },
  '/api/workspaces/fixture/actions': [
    { name: 'trim', type: 'builtin' },
    { name: 'uppercase', type: 'builtin' },
    {
      name: 'agent',
      type: 'builtin',
      description: 'Process step input with the configured model.',
    },
    { name: 'draftWorkflow', type: 'builtin' },
    { name: 'llm', type: 'builtin' },
    { name: 'listOfficeArtifacts', type: 'mcp', provider: 'office' },
    { name: 'createOfficeArtifact', type: 'mcp', provider: 'office' },
    { name: 'lookup_contact', type: 'api' },
    ...[
      'getOfficeHistory',
      'getOfficeArtifact',
      'reviseOfficeArtifact',
      'restoreOfficeVersion',
      'changeOfficeLifecycle',
      'exportOfficeArtifact',
    ].map((name) => ({ name, type: 'mcp', provider: 'office' })),
  ],
  '/api/workspaces/fixture/plugins': [
    {
      id: 'page',
      name: 'Page',
      installed: false,
      toolCount: 11,
      categories: ['data_retrieval', 'content_creation'],
    },
    {
      id: 'office',
      name: 'Office',
      installed: true,
      toolCount: 8,
      categories: ['data_retrieval', 'content_creation'],
    },
    {
      id: 'projects',
      name: 'Projects & Tasks',
      installed: false,
      toolCount: 8,
      categories: ['project_management', 'data_retrieval', 'data_management', 'task_management'],
    },
    {
      id: 'dispatch',
      name: 'Dispatch Sandbox',
      installed: false,
      description: 'Simulated local jobs and alerts.',
      toolCount: 1,
      categories: ['data_retrieval'],
    },
    {
      id: 'browser',
      name: 'Browser',
      installed: false,
      description: 'Use your Chrome extension to read websites and work with tabs, links and forms.',
      toolCount: 13,
      categories: ['data_retrieval', 'browser_automation'],
    },
    {
      id: 'crm',
      name: 'CRM',
      installed: false,
      toolCount: 12,
      categories: ['contacts', 'data_retrieval', 'data_management', 'sales'],
    },
  ],
  '/api/workspaces/fixture/themes': { themes: [palette], canGenerate: false, limit: 5 },
  '/api/workspaces/fixture/runs': { runs: [history] },
  '/api/workspaces/fixture/runs/sample': {
    ...history,
    metadata: { timestamp: history.startedAt },
    data: {},
    iterations: [
      {
        attempt: 1,
        actions: [{ name: 'listPages', input: {}, output: [], status: 'succeeded' }],
        eval: { passed: true },
      },
    ],
  },
}
data['/api/workspaces/other/plugins'] = data['/api/workspaces/fixture/plugins']
data['/api/workspaces/fixture/runs/new-run'] = {
  ...data['/api/workspaces/fixture/runs/sample'],
  id: 'new-run',
  rerunOf: 'sample',
}
const localChrome = process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app')
const browser = await chromium.launch({
  channel: localChrome && !existsSync(chromium.executablePath()) ? 'chrome' : undefined,
})
const checks = []
const failures = []
try {
  for (const width of widths) {
    const phone = width <= 390
    const context = await browser.newContext({
      viewport: { width, height: 800 },
      hasTouch: phone,
      reducedMotion: 'reduce',
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'light',
      serviceWorkers: 'block',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    page.on('pageerror', (err) => failures.push(err.message))
    const directory = structuredClone(data['/api/workspaces'])
    const users = [
      { id: 'Hinson', teams: ['Product'], admin: true },
      { id: 'Alex', teams: [], admin: false },
    ]
    const teamNames = ['Product']
    let setup = false
    let profile = { displayName: 'Hinson' }
    const chatPosts = []
    const conversation = []
    const posts = []
    const plugins = structuredClone(data['/api/workspaces/fixture/plugins'])
    const records = {
      Projects: [{ id: 'p', tag: 'workspace', title: 'Release', version: 1 }],
      Tasks: [],
      Companies: [{ id: 'co', tag: 'workspace', title: 'Acme', version: 1 }],
      Contacts: [],
      Deals: [
        {
          id: 'd',
          tag: 'workspace',
          title: 'Renewal',
          companyId: 'co',
          amount: '4200',
          currencyCode: 'USD',
          stage: 'proposal',
          version: 1,
        },
      ],
    }
    let codex = { connected: false, pending: false }
    let editedPlan
    let chromeConnected = false
    const createdSequences = []
    const reruns = []
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url())
      const path = url.pathname
      if (url.origin === 'http://brian.test' && path === '/api/workspaces/fixture/browser/connection') {
        if (route.request().method() === 'DELETE') chromeConnected = false
        return route.fulfill({ json: {
          connected: chromeConnected,
          extensionId: 'synthetic',
          pairingToken: route.request().method() === 'POST' ? 'test-only' : undefined,
        } })
      }
      if (
        url.origin === 'http://brian.test' &&
        /^\/api\/workspaces\/(fixture|other)\/codex\//.test(path)
      ) {
        const local = path.startsWith('/api/workspaces/fixture/')
        if (local) assert.equal(setup, false)
        assert.equal(
          route.request().headers().authorization,
          local ? undefined : 'Bearer engineering-key',
        )
        if (path.endsWith('/status')) return route.fulfill({ json: codex })
        if (path.includes('/login/') && !path.endsWith('/cancel')) {
          codex = { connected: false, pending: true, loginId: 'test-attempt' }
          return route.fulfill({
            json: {
              loginId: 'test-attempt',
              url: 'https://auth.openai.com/example',
              userCode: path.endsWith('/device') ? 'ABCD-1234' : undefined,
            },
          })
        }
        if (path.endsWith('/preference')) {
          assert.deepEqual(route.request().postDataJSON(), { model: 'test-model' })
          codex.model = 'test-model'
        } else {
          if (path.endsWith('/cancel'))
            assert.deepEqual(route.request().postDataJSON(), { loginId: 'test-attempt' })
          codex = { connected: false, pending: false }
        }
        return route.fulfill({ json: { ok: true } })
      }
      if (url.origin === 'http://brian.test' && path === '/api/workspaces/fixture/plugins')
        return route.fulfill({ json: plugins })
      if (
        url.origin === 'http://brian.test' &&
        path.startsWith('/api/workspaces/fixture/plugins/')
      ) {
        const plugin = plugins.find((p) => p.id === path.split('/').pop())
        plugin.installed = route.request().method() === 'PUT'
        directory[0].plugins[plugin.id] = plugin.installed
        return route.fulfill({ json: directory[0] })
      }
      if (url.origin === 'http://brian.test' && route.request().method() === 'PUT') {
        const body = route.request().postDataJSON()
        if (path === '/api/workspaces/fixture/workflows/notify') {
          editedPlan = { ...body, version: body.version + 1 }
          return route.fulfill({ json: editedPlan })
        }
        if (path === '/api/workspaces/fixture') {
          Object.assign(directory[0], body)
          return route.fulfill({ json: body })
        }
        if (path === '/api/account/profile') {
          profile = body
          return route.fulfill({ json: profile })
        }
      }
      if (url.origin === 'http://brian.test' && route.request().method() === 'GET') {
        if (path === '/api/workspaces/fixture/actions' && directory[0].plugins.dispatch) {
          return route.fulfill({
            json: [
              ...data[path],
              {
                name: 'getDispatch',
                type: 'mcp',
                provider: 'dispatch',
                description: 'Read a simulated Dispatch job.',
                categories: ['data_retrieval'],
              },
            ],
          })
        }
        if (path === '/api/health') return route.fulfill({ json: { status: 'ok' } })
        if (path === '/api/workspaces') {
          const auth = route.request().headers().authorization
          if (auth === 'Bearer engineering-key') return route.fulfill({ json: [directory[1]] })
          if (auth === 'Bearer design-key' && setup)
            return route.fulfill({
              json: [{ ...directory[0], member: 'Hinson', tags: ['personal:Hinson', 'workspace'] }],
            })
          if (auth || (setup && directory.length === 2))
            return route.fulfill({ status: 401, body: 'member token required' })
          return route.fulfill({
            json: directory.filter((w) => !w.member && (!setup || w.id !== 'fixture')),
          })
        }
        if (path === '/api/workspaces/other/members') return route.fulfill({ json: users })
        if (path === '/api/workspaces/other/teams') return route.fulfill({ json: teamNames })
        if (path.startsWith('/api/workspaces/example') && path.endsWith('/plugins'))
          return route.fulfill({ json: data['/api/workspaces/fixture/plugins'] })
        if (path.startsWith('/api/workspaces/example') && path.endsWith('/themes'))
          return route.fulfill({ json: data['/api/workspaces/other/themes'] })
        if (path === '/api/account/profile') return route.fulfill({ json: profile })
        if (path === '/api/workspaces/other/chat') {
          const tag = url.searchParams.get('tag')
          return route.fulfill({
            json: {
              messages:
                tag === 'team:Product'
                  ? [{ id: '1', sender: 'Alex', text: 'Team update', createdAt: history.startedAt }]
                  : [],
              commands: [],
              more: false,
            },
          })
        }
        if (path === '/api/workspaces/fixture/chat') {
          assert.equal(url.searchParams.get('tag'), 'workspace')
          return route.fulfill({
            json: { messages: conversation, commands: ['clean', 'notify'], more: false },
          })
        }
        if (editedPlan && path === '/api/workspaces/fixture/workflows/notify')
          return route.fulfill({ json: editedPlan })
        if (data[path]) return route.fulfill({ json: data[path] })
        const asset = resolve('dist', '.' + (path === '/' ? '/index.html' : path))
        if (asset.startsWith(resolve('dist') + sep) && existsSync(asset))
          return route.fulfill({ path: asset })
      }
      if (url.origin === 'http://brian.test' && route.request().method() === 'POST') {
        const payload = route.request().postDataJSON()
        if (path === '/api/workspaces/fixture/setup') {
          assert.deepEqual(payload, { id: 'Hinson' })
          setup = true
          return route.fulfill({ json: { token: 'design-key' } })
        }
        if (path === '/api/workspaces/other/teams') {
          assert.deepEqual(payload, { name: 'Engineering', members: ['Hinson', 'Alex'] })
          teamNames.push(payload.name)
          for (const user of users) user.teams.push(payload.name)
          return route.fulfill({ json: {} })
        }
        if (path === '/api/workspaces/fixture/chat') {
          chatPosts.push(payload)
          const run = payload.text.startsWith('/')
          const message = {
            id: String(chatPosts.length),
            sender: '',
            text: payload.text,
            createdAt: history.startedAt,
            ...(run ? { runId: 'sample', status: 'succeeded' } : {}),
          }
          conversation.unshift(message)
          return route.fulfill({
            headers: run ? { 'X-Workflow-Run-ID': 'sample' } : {},
            json: run ? { result: { text: 'HELLO' } } : message,
          })
        }
        if (path === '/api/workspaces/fixture/runs/sample/rerun') {
          reruns.push(payload)
          return route.fulfill({ headers: { 'X-Workflow-Run-ID': 'new-run' }, json: {} })
        }
        if (
          ['/api/workspaces/fixture/mcp/projects', '/api/workspaces/fixture/mcp/crm'].includes(path)
        ) {
          const { name, arguments: args } = payload.params
          const result = (structuredContent) =>
            route.fulfill({ json: { result: { structuredContent } } })
          if (name.startsWith('list')) return result({ items: records[name.slice(4)] })
          if (name === 'createTask') {
            assert.equal(args.projectId, 'p')
            records.Tasks.push({ ...args, id: 't', tag: 'workspace', version: 1 })
            return result(records.Tasks[0])
          }
          if (name === 'updateDeal') {
            assert.equal(args.dealId, 'd')
            assert.equal(args.expectedVersion, 1)
            assert.equal(args.companyId, 'co')
            return result(Object.assign(records.Deals[0], args, { version: 2 }))
          }
        }
        if (path === '/api/workspaces/fixture/sequences') {
          createdSequences.push(payload)
          return route.fulfill({ json: payload })
        }
        if (
          decodeURIComponent(path) ===
          '/api/workspaces/fixture/workflows/builtin:build-workflow/run'
        ) {
          assert.equal(payload.data.text, 'Summarize and uppercase')
          return route.fulfill({
            json: {
              result: {
                workflow: {
                  name: 'summary',
                  trigger: 'message',
                  actions: ['agent', 'uppercase'],
                  agentInstructions: { 1: 'Summarize the input.' },
                  inputMappings: { 2: { text: { step: 1, field: 'text' } } },
                },
              },
            },
          })
        }
        if (path === '/api/workspaces/fixture/workflows') {
          posts.push(payload)
          return route.fulfill({ json: payload })
        }
        if (
          path === '/api/workspaces/fixture/mcp/office' &&
          payload.params.name === 'listOfficeArtifacts'
        )
          return route.fulfill({ json: { result: { structuredContent: { items: [] } } } })
      }
      failures.push('Unexpected request ' + path)
      return route.abort()
    })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const openSidebar = async () => {
      if (phone) await button('Toggle sidebar').tap()
    }
    async function check(state) {
      const id = width + '-' + state
      await page.screenshot({ path: dir + '/' + id + '.png', fullPage: true })
      // Desktop has v1's compact controls. Use the 44px minimum on touch screens.
      const result = await inspectPage(page, {
        minimum: phone ? 44 : 24,
        includeAxeIncomplete: true,
      })
      if (
        (phone && state === 'themes-dark') ||
        (!phone &&
          [
            'workspace-sidebar',
            'history-custom',
            'workflows-combined',
            'chat-welcome',
            'chat-commands',
            'chat-result',
          ].includes(state))
      ) {
        result.contrast = await renderedContrast(page, phone ? '[role=dialog]' : 'aside')
        assert.ok(result.contrast.length >= (phone ? 6 : 13))
        for (const { text, ratio } of result.contrast)
          if (ratio < 4.5) failures.push(id + ' ' + text + ' contrast ' + ratio)
      }
      const identitySurface = {
        'workspace-menu': '[data-slot=popover-content]',
        'account-menu': '[data-slot=popover-content]',
        'workspace-setup': '[data-slot=dialog-content]',
        'ai-builder': '[data-slot=dialog-content]',
        'planner-tools': '[data-slot=dialog-content]',
        'planner-goal': '[data-slot=dialog-content]',
        'workflow-branch': '[data-slot=dialog-content]',
        'outpost-owner': '[data-slot=dialog-content]',
        'outpost-models': '[data-slot=dialog-content]',
        'outpost-device': '[data-slot=dialog-content]',
        'outpost-connected': '[data-slot=dialog-content]',
        'agent-tools': '[data-slot=dialog-content]',
        'agent-prompt': '[data-slot=dialog-content]',
        'workflow-loop': '[data-slot=dialog-content]',
        'new-task': '[data-slot=dialog-content]',
        'edit-deal': '[data-slot=dialog-content]',
        ...(!phone ? { tasks: 'aside', crm: 'aside', 'tasks-empty': 'aside' } : {}),
        'team-edit': '[data-slot=dialog-content]',
        'workspace-teams': '[data-slot=dialog-content]',
        'workspace-add-member': '[data-slot=dialog-content]',
        'workspace-settings': '[data-slot=dialog-content]',
        'chrome-connection': '[data-slot=dialog-content]',
        'chrome-pairing': '[data-slot=dialog-content]',
        profile: '[data-slot=dialog-content]',
        'workspace-readonly': '[data-slot=dialog-content]',
        'workspace-search': '[data-slot=popover-content]',
        ...(phone ? { 'workspace-sidebar': 'aside' } : {}),
      }[state]
      if (identitySurface) {
        result.contrast = await renderedContrast(page, identitySurface)
        assert.ok(result.contrast.length >= 3)
        for (const { text, ratio } of result.contrast)
          if (ratio < 4.5) failures.push(id + ' ' + text + ' contrast ' + ratio)
      }
      checks.push({ id, ...result })
      failures.push(...result.issues.map((issue) => id + ' ' + issue))
    }
    await page.goto('http://brian.test/')
    await button('Install Page').waitFor()
    const tokens = () =>
      page.evaluate(() => {
        const css = getComputedStyle(document.documentElement)
        return ['--background', '--foreground', '--primary', '--radius'].map((k) =>
          css.getPropertyValue(k).trim().toLowerCase(),
        )
      })
    assert.deepEqual(await tokens(), ['#fff', '#37352f', '#2383e2', '12px'])
    assert.equal(await page.locator('aside').count(), 1)
    assert.equal(await page.locator('nav').count(), 1)
    assert.equal(await page.locator('aside').isVisible(), !phone)
    if (!phone) {
      assert.equal((await page.locator('aside').boundingBox()).width, 224)
    }
    await check('plugins-light')
    const activate = async (control) => (phone ? control.tap() : control.press('Enter'))
    const pluginSearch = page.getByRole('searchbox', { name: 'Search plugins' })
    const category = page.getByRole('combobox', { name: 'Plugin category' })
    await activate(category)
    await page.getByRole('option', { name: 'Sales', exact: true }).click()
    assert.equal(await button('Install CRM').count(), 1)
    assert.equal(await button('Install Projects & Tasks').count(), 0)
    await activate(category)
    await page.getByRole('option', { name: 'All categories', exact: true }).click()
    await pluginSearch.fill('task management')
    await button('Install Projects & Tasks').waitFor()
    assert.equal(await button('Install CRM').count(), 0)
    await pluginSearch.fill('data retrieval')
    assert.equal(await button('Install CRM').count(), 1)
    await pluginSearch.fill('')
    const install = button('Install Page')
    await assertInitialReach(install, { minimum: phone ? 44 : 24 })
    await page.getByRole('button', { name: 'Installed 1' }).click()
    assert.equal(await install.count(), 0)
    await button('All plugins').click()
    await install.waitFor()
    await pluginSearch.fill('browser automation')
    await button('Install Browser').waitFor()
    assert.equal(await button('Install CRM').count(), 0)
    await check('browser-plugin')
    await activate(button('Install Browser'))
    await activate(button('Chrome'))
    await button('Connect Chrome').waitFor()
    await check('chrome-connection')
    await activate(button('Connect Chrome'))
    const code = page.getByLabel('Pairing code')
    await code.waitFor()
    assert.equal(await code.inputValue(), 'test-only')
    assert.equal(await page.getByLabel('Relay URL').inputValue(), 'ws://brian.test/api/browser/relay')
    await check('chrome-pairing')
    chromeConnected = true
    await button('Disconnect').waitFor()
    assert.equal(await code.count(), 0)
    await activate(button('Disconnect'))
    await button('Connect Chrome').waitFor()
    assert.equal(chromeConnected, false)
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await pluginSearch.fill('')
    await activate(button('Install Dispatch Sandbox'))
    const sandbox = page.locator('section.card').filter({ hasText: 'Dispatch Sandbox' })
    await activate(sandbox.getByRole('button', { name: '1 MCP tools' }))
    await page.getByText('Read a simulated Dispatch job.').waitFor()
    assert.equal(await page.getByRole('dialog').getByRole('textbox').count(), 0)
    await check('dispatch-tools')
    await page.keyboard.press('Escape')
    await activate(sandbox.getByRole('button', { name: 'Uninstall' }))
    await activate(page.getByRole('dialog').getByRole('button', { name: 'Uninstall', exact: true }))
    await button('Install Dispatch Sandbox').waitFor()
    await openSidebar()
    const sidebarHeader = page.locator('aside > header')
    const workspaceButton = sidebarHeader.getByRole('button', {
      name: 'Switch workspace, Personal',
    })
    const workspaceIcon = sidebarHeader.locator('.team-avatar')
    for (const name of [
      'Workflows',
      'Execution history',
      'Office',
      'Plugins',
      'Local user Set up members',
      'Themes Default',
    ]) {
      assert.equal(await button(name).count(), 1)
    }
    assert.equal(await page.locator('aside').getByText('Sequences', { exact: true }).count(), 0)
    assert.ok(await page.locator('aside .palette-chip').isVisible())
    assert.equal(await page.locator('aside .brand, aside img[src="/icon.png"]').count(), 0)
    assert.equal(await page.locator('aside').getByText('Use Brian', { exact: true }).count(), 0)
    assert.ok(await workspaceButton.isVisible())
    const landmark = await workspaceIcon.boundingBox()
    const collapse = await button('Collapse sidebar').boundingBox()
    assert.equal(landmark.width, 28)
    assert.equal(landmark.height, 28)
    assert.ok(Math.abs(landmark.y + 14 - collapse.y - collapse.height / 2) < 1)
    assert.ok((await workspaceIcon.locator('rect').count()) > 1)
    const picker = button('Themes Default')
    if (phone) await picker.tap()
    else await picker.press('Enter')
    await button('Dark').click()
    assert.equal(await button('Dark').getAttribute('aria-pressed'), 'true')
    assert.deepEqual(await tokens(), ['#191919', '#d4d4d4', '#529cca', '12px'])
    await page.keyboard.press('Tab')
    assert.ok(
      await button('System').evaluate(
        (el) => el.matches(':focus-visible') && getComputedStyle(el).boxShadow.includes('inset'),
      ),
    )
    await check('themes-dark')
    // Base UI's two aria-hidden focus guards must redirect both directions.
    const dialog = page.getByRole('dialog')
    assert.equal(await page.locator('#app').evaluate((el) => el.inert), true)
    await button('Close').focus()
    await page.keyboard.press('Shift+Tab')
    await page.waitForFunction(() => document.activeElement?.textContent === 'Pick colors')
    await page.keyboard.press('Tab')
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Close')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.id === 'theme')
    if (phone) await button('Collapse sidebar').tap()
    else await button('Collapse sidebar').press('Enter')
    assert.equal(await page.locator('aside').isVisible(), false)
    const show = button('Toggle sidebar')
    assert.ok(await show.evaluate((el) => el === document.activeElement))
    if (!phone) assert.ok((await page.locator('.surface').boundingBox()).width >= width - 16)
    await check('plugins-dark')
    if (!phone) {
      // Crossing the drawer breakpoint must not reopen a collapsed desktop sidebar.
      const desktop = page.viewportSize()
      await page.setViewportSize({ width: 390, height: desktop.height })
      await page.locator('aside').waitFor({ state: 'hidden' })
      await page.setViewportSize(desktop)
      assert.equal(await page.locator('aside').isVisible(), false)
      assert.ok(await show.evaluate((el) => el === document.activeElement))
    }
    if (phone) await show.tap()
    else await show.press('Enter')
    assert.ok(await button('Collapse sidebar').evaluate((el) => el === document.activeElement))
    await button('Themes Default Dark').click()
    await button('Lagoon').click()
    await page.locator('html[data-palette="custom"]:not(.dark)').waitFor()
    await button('Execution history').click()
    await page.locator('.run-row').click()
    await button('Rerun').waitFor()
    assert.notEqual((await tokens())[2], '#2383e2')
    await assertInitialReach(button('Rerun'), { minimum: phone ? 44 : 24 })
    await check('history-custom')
    const pick = async (label, option) => {
      await page.getByRole('combobox', { name: label, exact: true }).click()
      await page.getByRole('option', { name: option }).click()
    }
    await button('Rerun').click()
    const event = page.getByRole('textbox', { name: 'Event data' })
    await event.fill('[]')
    await button('Start new run').click()
    await dialog.getByText('Event data must be a valid JSON object.').waitFor()
    await button('Restore original input').click()
    assert.equal(await event.inputValue(), '{}')
    assert.deepEqual(JSON.parse(await page.getByLabel('Event metadata').inputValue()), {
      timestamp: history.startedAt,
    })
    await button('Start new run').click()
    await button('Rerun of sample').click()
    await button('Rerun').click()
    await event.fill('{"text":"edited"}')
    await button('Start new run').click()
    await button('Rerun of sample').waitFor()
    assert.deepEqual(reruns, [{}, { data: { text: 'edited' } }])
    await openSidebar()
    await button('Workflows').click()
    await button('New sequence').waitFor()
    await check('workflows-combined')
    assert.equal(await button('Run').count(), 1)
    await activate(button('Build with AI'))
    await dialog.getByLabel('Workflow requirements').fill('Summarize and uppercase')
    await check('ai-builder')
    await activate(button('Generate draft'))
    await dialog.getByRole('textbox', { name: 'Agent Instruction', exact: true }).waitFor()
    assert.equal(posts.length, 0)
    const system = dialog.getByRole('textbox', { name: 'Agent Instruction', exact: true })
    assert.equal(await system.inputValue(), 'Summarize the input.')
    await system.fill('Summarize in one sentence.')
    await check('agent-prompt')
    const choices = await dialog.getByRole('checkbox').all()
    assert.equal(choices.length, 9)
    let bottom = 0
    for (const choice of choices) {
      const rect = await choice.boundingBox()
      assert.ok(rect.y >= bottom, 'Agent tool checkboxes must not overlap')
      bottom = rect.y + rect.height
    }
    await dialog.getByRole('searchbox', { name: 'Search tools' }).fill('listOffice')
    const grant = dialog.getByRole('checkbox', { name: /listOfficeArtifacts/ })
    assert.equal(await grant.isChecked(), false)
    if (phone) await grant.tap()
    else await grant.press('Space')
    await dialog.getByRole('group', { name: 'Allowed tools (1)' }).scrollIntoViewIfNeeded()
    await check('agent-tools')
    await dialog.getByPlaceholder('release-notes').fill('summary-edited')
    await activate(button('Create workflow'))
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(posts.pop(), {
      name: 'summary-edited',
      trigger: 'message',
      actions: ['agent', 'uppercase'],
      agentInstructions: { 1: 'Summarize in one sentence.' },
      agentTools: { 1: ['listOfficeArtifacts'] },
      inputMappings: { 2: { text: { step: 1, field: 'text' } } },
      onSuccess: '',
      onFailure: '',
    })
    await activate(button('New workflow'))
    await dialog.getByPlaceholder('release-notes').fill('extract-items')
    await pick('Action 1', 'Agent (LLM)')
    assert.equal(await system.inputValue(), '')
    await system.fill('Extract tasks with titles.')
    await activate(button('Add output field'))
    await dialog.getByLabel('Output name').fill('tasks')
    await pick('Output type', 'List of objects')
    await activate(button('Add action'))
    await pick('Action 2', 'uppercase')
    await activate(button('Add action'))
    await pick('Action 3', 'trim')
    await activate(button('Add branch').first())
    await dialog.getByLabel('Condition field').fill('tasks')
    await pick('Run step 2', 'If true')
    await pick('Run step 3', 'Else')
    await dialog.getByLabel('Condition field').scrollIntoViewIfNeeded()
    await check('workflow-branch')
    await activate(button('For each item').first())
    await dialog.getByLabel('List field').fill('tasks')
    await activate(button('+ Map field').first())
    await pick('Source step', 'Current item')
    await dialog.getByRole('textbox', { name: 'Source', exact: true }).fill('title')
    await dialog.getByRole('textbox', { name: 'Destination' }).fill('text')
    const diagram = dialog.getByRole('region', { name: 'Workflow steps' })
    await activate(diagram.getByRole('button', { name: /uppercase/ }))
    assert.ok(
      await dialog
        .getByRole('combobox', { name: 'Action 2' })
        .evaluate((el) => el === document.activeElement),
    )
    await dialog.getByRole('textbox', { name: 'Destination' }).scrollIntoViewIfNeeded()
    await check('workflow-loop')
    await activate(button('Create workflow'))
    await dialog.waitFor({ state: 'hidden' })
    const dynamic = posts.pop()
    assert.deepEqual(dynamic.actions, ['agent', 'uppercase', 'trim'])
    assert.ok(!dynamic.agentTools)
    assert.deepEqual(dynamic.agentInstructions, { 1: 'Extract tasks with titles.' })
    assert.deepEqual(dynamic.agentOutputs, { 1: { tasks: 'array' } })
    assert.deepEqual(dynamic.branches, {
      1: { field: 'tasks', operator: 'notEmpty', then: [2], else: [3] },
    })
    assert.deepEqual(dynamic.forEach, { 2: { step: 1, field: 'tasks' } })
    assert.deepEqual(dynamic.inputMappings, { 2: { text: { item: true, field: 'title' } } })
    await button('Sequences 1').click()
    assert.equal(await button('Run').count(), 0)
    await button('Edit sequence notify').click()
    await page.getByRole('dialog', { name: 'Edit sequence' }).waitFor()
    assert.equal(await dialog.getByRole('combobox', { name: 'Trigger' }).count(), 0)
    await button('Close').click()
    await button('Workflows 1').click()
    await button('Edit workflow notify').click()
    await page.getByRole('dialog', { name: 'Edit workflow' }).waitFor()
    assert.ok((await dialog.getByText('@notify').count()) > 0)
    await pick('Action 1', 'LLM planner')
    await dialog.getByLabel('Goal').fill('Find the latest report.')
    const readOffice = dialog.getByRole('checkbox', { name: /listOfficeArtifacts/ })
    assert.equal(await dialog.getByRole('checkbox').count(), 9)
    const toolSearch = dialog.getByRole('searchbox', { name: 'Search tools' })
    await toolSearch.fill('listOffice')
    assert.equal(await dialog.getByRole('checkbox').count(), 1)
    assert.equal(await readOffice.isChecked(), false)
    if (phone) await readOffice.tap()
    else await readOffice.press('Space')
    assert.ok(await readOffice.isChecked())
    await toolSearch.fill('lookup')
    assert.equal(await readOffice.count(), 0)
    await toolSearch.fill('OfficeArt')
    assert.ok(await readOffice.isChecked())
    await button('Close').scrollIntoViewIfNeeded()
    await check('planner-goal')
    // Check the filtered list separately, including rows below the fold.
    const allowed = dialog.getByRole('group', { name: /Allowed tools/ })
    await allowed.scrollIntoViewIfNeeded()
    const bounds = await dialog.boundingBox()
    for (const option of await allowed.getByRole('checkbox').all()) {
      const rect = await option.boundingBox()
      assert.ok(rect.y >= bounds.y && rect.y + rect.height <= bounds.y + bounds.height)
    }
    await check('planner-tools')
    const toolSamples = checks.at(-1).contrast.filter(({ text }) => text === 'Office')
    assert.equal(toolSamples.length, 5)
    assert.ok(toolSamples.every(({ ratio }) => ratio >= 4.5))
    await button('Close').press('Shift+Tab')
    assert.ok(await button('Save changes').evaluate((el) => el === document.activeElement))
    await page.keyboard.press('Tab')
    assert.ok(await button('Close').evaluate((el) => el === document.activeElement))
    await activate(button('Save changes'))
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(editedPlan.allowedTools, ['listOfficeArtifacts'])
    assert.equal(editedPlan.action, 'llm')
    assert.equal(editedPlan.goal, 'Find the latest report.')
    await button('Edit workflow notify').click()
    await readOffice.waitFor()
    assert.ok(await readOffice.isChecked())
    assert.equal(
      await dialog.getByRole('checkbox', { name: /createOfficeArtifact/ }).isChecked(),
      false,
    )
    await button('Close').click()
    await button('All 2').click()
    const search = page.getByRole('searchbox')
    await search.fill('absent')
    assert.equal(await page.locator('.plan-row').count(), 0)
    await search.fill('NOTIFY')
    assert.equal(await page.locator('.plan-row').count(), 2)
    await button('New sequence').click()
    await dialog.getByPlaceholder('format-text').fill('clean')
    await pick('Action 1', 'trim')
    await button('Create sequence').click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(createdSequences, [{ name: 'clean', actions: ['trim'], inputMappings: {} }])
    await button('New workflow').click()
    await dialog.getByPlaceholder('release-notes').fill('extract')
    await pick('Trigger', 'Webhook')
    await pick('Action 1', 'trim')
    await button('Add action').click()
    await pick('Action 2', 'uppercase')
    await button('+ Map field').click()
    await pick('Source type', 'Path')
    await dialog.getByRole('textbox', { name: 'Source' }).fill('/rows/0/id')
    await dialog.getByRole('textbox', { name: 'Destination' }).fill('text')
    await button('Follow-up workflows').click()
    await pick('On failed evaluation', 'notify')
    await button('Follow-up workflows').click()
    await page.screenshot({ path: dir + '/' + width + '-builder.png' })
    await dialog.getByRole('button', { name: 'Create workflow' }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(posts, [
      {
        name: 'extract',
        actions: ['trim', 'uppercase'],
        trigger: 'webhook',
        onSuccess: '',
        onFailure: 'notify',
        inputMappings: { 2: { text: { step: 1, path: '/rows/0/id' } } },
      },
    ])
    await openSidebar()
    await button('Chat').click()
    const input = page.getByRole('textbox', { name: 'Message', exact: true })
    await page.getByRole('heading', { name: 'What would you like to work on?' }).waitFor()
    assert.equal(await page.locator('#notice').isVisible(), false)
    await check('chat-welcome')
    await input.fill('hello')
    await button('Workflow commands').click()
    await button('/clean').click()
    assert.equal(await input.inputValue(), '/clean hello')
    await input.fill('Team note')
    await input.press('Shift+Enter')
    assert.equal(chatPosts.length, 0)
    await input.fill('Team note')
    await button('Send message').click()
    await page.getByRole('log').getByText('Team note', { exact: true }).waitFor()
    await input.fill('/')
    await button('/notify').waitFor()
    await check('chat-commands')
    await input.press('ArrowDown')
    await input.press('Enter')
    assert.equal(await input.inputValue(), '/notify ')
    assert.equal(chatPosts.length, 1)
    await input.fill('/cl')
    await button('/clean').click()
    assert.equal(await input.inputValue(), '/clean ')
    await input.fill('/clean hello')
    await input.press('Enter')
    await button('View execution details').waitFor()
    await page.getByText(/HELLO/).waitFor()
    assert.deepEqual(chatPosts, [
      { tag: 'workspace', text: 'Team note' },
      { tag: 'workspace', text: '/clean hello' },
    ])
    await check('chat-result')
    await input.fill('Draft')
    await button('View execution details').click()
    await button('Rerun').waitFor()
    await page.getByRole('main').getByRole('button', { name: 'Chat', exact: true }).click()
    await button('View execution details').waitFor()
    assert.equal(await input.inputValue(), 'Draft')
    await openSidebar()
    await button('Office').click()
    await button('New file').click()
    await button('Document').click()
    await page.getByLabel('Document text').fill('unsaved draft')
    await page.locator('#back').click()
    await button('Close').click()
    assert.equal(await page.getByLabel('Document text').inputValue(), 'unsaved draft')
    await page.locator('#back').click()
    await button('Discard').click()
    await button('New file').waitFor()
    await openSidebar()
    const navigate = async (name) => {
      await openSidebar()
      await activate(button(name))
    }
    await activate(button('Plugins'))
    await activate(button('Install Projects & Tasks'))
    await page.getByRole('heading', { name: 'Projects & Tasks', exact: true }).waitFor()
    await button('Install Projects & Tasks').waitFor({ state: 'detached' })
    await activate(button('Install CRM'))
    await button('12 MCP tools').waitFor()
    await navigate('Projects & Tasks')
    await button('New project').waitFor()
    await activate(button('Tasks'))
    await check('tasks-empty')
    await activate(button('New task'))
    await dialog.getByLabel('Title').fill('Check release notes')
    await selectRecord('Project', 'Release')
    await check('new-task')
    await activate(button('Create'))
    await page.getByText('Check release notes', { exact: true }).waitFor()
    await check('tasks')
    await activate(button('Projects'))
    await page.getByText('0 of 1 tasks done', { exact: true }).waitFor()
    await navigate('CRM')
    await activate(page.getByRole('button', { name: /Renewal/ }))
    await selectRecord('Stage', 'Won')
    await check('edit-deal')
    await activate(button('Save changes'))
    await dialog.waitFor({ state: 'hidden' })
    await page.getByText('Won', { exact: true }).waitFor()
    await check('crm')
    await navigate('Plugins')
    for (const name of ['Projects & Tasks', 'CRM']) {
      const card = page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name, exact: true }) })
      await activate(card.getByRole('button', { name: 'Uninstall' }))
      await activate(dialog.getByRole('button', { name: 'Uninstall' }))
      await button('Install ' + name).waitFor()
    }
    Object.assign(directory[0], { outpost: true, codexAdmin: true })
    await navigate('Office')
    await button('New file').waitFor()
    await openSidebar()
    await activate(button('Switch workspace, Personal'))
    await activate(button('Outpost models'))
    await button('Sign in on this computer').waitFor()
    await check('outpost-owner')
    await activate(button('Sign in on this computer'))
    await button('Continue with ChatGPT').waitFor()
    await activate(button('Cancel sign-in'))
    await button('Sign in on this computer').waitFor()
    await activate(button('Close'))
    await dialog.waitFor({ state: 'hidden' })
    Object.assign(directory[0], { outpost: false, codexAdmin: false })
    await activate(button('Office'))
    await button('New file').waitFor()
    await openSidebar()
    await check('workspace-sidebar')
    async function selectRecord(label, option) {
      await activate(dialog.getByRole('combobox', { name: label, exact: true }))
      await activate(page.getByRole('option', { name: option, exact: true }))
    }
    const switcher = button('Switch workspace, Personal')
    await activate(switcher)
    const popover = page.locator('[data-slot=popover-content]')
    await popover.waitFor()
    assert.equal(await button('Personal').getAttribute('aria-current'), 'true')
    await check('workspace-menu')
    assert.equal(await button('Outpost models').count(), 0)
    await button('Settings').focus()
    await page.keyboard.press('Tab')
    assert.ok(
      await popover
        .getByRole('button', { name: 'Set up members' })
        .evaluate((el) => el === document.activeElement),
    )
    await page.keyboard.press('Shift+Tab')
    assert.ok(await button('Settings').evaluate((el) => el === document.activeElement))
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })
    if (!phone) assert.ok(await switcher.evaluate((el) => el === document.activeElement))
    await activate(switcher)
    await activate(button('Settings'))
    await page.getByLabel('Workspace name').waitFor()
    await check('workspace-settings')
    async function checkFocusWrap() {
      await button('Close').focus()
      await page.keyboard.press('Shift+Tab')
      await page.waitForFunction(() => document.activeElement?.textContent === 'Save changes')
      await page.keyboard.press('Tab')
      await page.waitForFunction(
        () => document.activeElement?.getAttribute('aria-label') === 'Close',
      )
    }
    await checkFocusWrap()
    const icon = dialog.locator('svg.team-avatar')
    const original = await icon.innerHTML()
    await activate(button('Regenerate icon'))
    assert.notEqual(await icon.innerHTML(), original)
    const upload = dialog.locator('input[type=file]')
    await upload.setInputFiles('public/icon.png')
    await dialog.locator('img.team-avatar').waitFor()
    await activate(button('Save changes'))
    const uploaded = sidebarHeader.locator('img.team-avatar')
    await uploaded.waitFor()
    assert.ok(
      await uploaded.evaluate(
        (img) => img.naturalWidth === 128 && img.width === 28 && img.height === 28,
      ),
    )
    await activate(switcher)
    await activate(button('Settings'))
    await activate(button('Remove icon'))
    await icon.waitFor()
    await page.getByLabel('Workspace name').fill('Design')
    await activate(button('Save changes'))
    await button('Switch workspace, Design').waitFor()
    assert.ok(Number.isInteger(directory[0].iconSeed))
    assert.equal(directory[0].icon, null)
    await activate(button('Switch workspace, Design'))
    await activate(popover.getByRole('button', { name: 'Set up members' }))
    await page.getByLabel('User ID').fill('Hinson')
    await check('workspace-setup')
    await activate(button('Create administrator'))
    await activate(button('I’ve saved the token'))
    await button('New file').waitFor()
    await dialog.waitFor({ state: 'hidden' })
    await activate(button('Switch workspace, Design'))
    await activate(button('Sign in to another workspace'))
    Object.assign(directory[1], { outpost: true, codexAdmin: true })
    await page.getByLabel('Member token').fill('engineering-key')
    await activate(button('Sign in'))
    await button('Install Page').waitFor()
    assert.equal((await tokens())[2], '#2383e2')
    await openSidebar()
    await check('profile-sidebar')
    await activate(button('Switch workspace, use-brian'))
    await popover.waitFor()
    await check('account-menu')
    await activate(button('Outpost models'))
    const device = button('Sign in with a device code')
    await device.waitFor()
    await check('outpost-models')
    await activate(button('Sign in on this computer'))
    await button('Continue with ChatGPT').waitFor()
    await activate(button('Cancel sign-in'))
    await device.waitFor()
    await activate(device)
    await dialog.getByText('ABCD-1234').waitFor()
    await check('outpost-device')
    codex = {
      connected: true,
      pending: false,
      emailHint: 'a***@example.org',
      plan: 'plus',
      models: ['test-model'],
    }
    await activate(button('Refresh status'))
    await selectRecord('Shared AI model', 'test-model')
    await activate(button('Save changes'))
    await dialog.getByText(/Using the ChatGPT plan/).waitFor()
    await check('outpost-connected')
    await activate(button('Disconnect'))
    await activate(button('Disconnect ChatGPT'))
    await device.waitFor()
    await activate(button('Close'))
    await dialog.waitFor({ state: 'hidden' })
    await button('Install Page').waitFor()
    await activate(button('Switch workspace, use-brian'))
    await button('Hinson').click()
    await page.getByLabel('Display name').waitFor()
    await check('profile')
    await checkFocusWrap()
    await upload.setInputFiles({
      name: 'broken.png',
      mimeType: 'image/png',
      buffer: Buffer.from('invalid'),
    })
    await dialog.getByText(/Choose a PNG/).waitFor()
    await upload.setInputFiles('public/icon.png')
    await dialog.locator('.user-avatar img').waitFor()
    await page.getByLabel('Display name').fill('Hinson Lee')
    await activate(button('Save changes'))
    await button('Hinson Lee Administrator').waitFor()
    assert.equal(profile.displayName, 'Hinson Lee')
    assert.ok(profile.avatar)
    await page.reload()
    await page.getByLabel('Member token').waitFor()
    const signInLogo = page.locator('main .brand img')
    assert.ok(await signInLogo.isVisible())
    assert.ok(
      await signInLogo.evaluate((img) => img.src.endsWith('/icon.png') && img.naturalWidth > 0),
    )
    await page.getByLabel('Member token').fill('engineering-key')
    await activate(button('Unlock'))
    await button('Install Page').waitFor()
    await openSidebar()
    await activate(button('Hinson Lee Administrator'))
    await activate(button('Remove photo'))
    await activate(button('Save changes'))
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(profile.avatar, null)
    await activate(button('Switch workspace, use-brian'))
    await activate(button('Members'))
    await dialog.getByRole('button', { name: 'Teams', exact: true }).click()
    await activate(button('Add team'))
    await page.getByLabel('Team name').fill('Engineering')
    const userBox = dialog.getByRole('checkbox', { name: 'Hinson' })
    const box = await userBox.boundingBox()
    assert.ok(box.width >= (phone ? 44 : 24) && box.height >= (phone ? 44 : 24))
    assert.ok(await userBox.evaluate((el) => parseFloat(getComputedStyle(el).borderTopWidth) > 0))
    if (phone) await userBox.tap()
    else await userBox.press('Space')
    assert.equal(await userBox.getAttribute('aria-checked'), 'true')
    await dialog.getByText('Alex', { exact: true }).click()
    await check('team-edit')
    await activate(button('Add team'))
    await dialog.getByText('Hinson, Alex').waitFor()
    await check('workspace-teams')
    await activate(dialog.getByRole('button', { name: 'Members', exact: true }))
    await activate(button('Add member'))
    await page.getByLabel('User ID').waitFor()
    assert.equal(await dialog.getByRole('combobox').count(), 0)
    await check('workspace-add-member')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await button('Install Page').waitFor()
    await activate(button('Switch workspace, use-brian'))
    await activate(button('New workspace'))
    await page.getByLabel('Name', { exact: true }).waitFor()
    await page.getByLabel('New administrator ID').waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await button('Chat').click()
    await page.getByRole('heading', { name: 'What would you like to work on?' }).waitFor()
    assert.equal(await input.inputValue(), '')
    await input.fill('Personal draft')
    await pick('Chat audience', 'Product')
    await page.getByText('Team update').waitFor()
    assert.equal(await input.inputValue(), '')
    await input.fill('/')
    await page.getByText(/No message workflows yet/).waitFor()
    await check('chat-member')
    await input.press('Escape')
    await pick('Chat audience', 'Hinson')
    await page.getByRole('heading', { name: 'What would you like to work on?' }).waitFor()
    assert.equal(await input.inputValue(), 'Personal draft')
    directory[1].admin = false
    for (let i = 0; i < 6; i++)
      directory.push({
        ...workspace,
        id: 'example' + i,
        name: 'Research and development ' + i + ' international partners',
      })
    await page.reload()
    await page.getByRole('heading', { name: 'Plugins', exact: true }).waitFor()
    await openSidebar()
    await activate(page.getByRole('button', { name: /Switch workspace, Research/ }))
    const workspaceSearch = page.getByRole('searchbox', { name: 'Search workspaces' })
    await workspaceSearch.fill('absent')
    await page.getByText('No matching workspaces').waitFor()
    await workspaceSearch.fill('development 2')
    await check('workspace-search')
    await activate(button('Sign in to a workspace'))
    directory[1].codexAdmin = false
    await page.getByLabel('Member token').fill('engineering-key')
    await activate(button('Sign in'))
    await dialog.waitFor({ state: 'hidden' })
    await page.getByText('Ask a workspace administrator', { exact: false }).waitFor()
    await openSidebar()
    await activate(button('Switch workspace, use-brian'))
    await popover.waitFor()
    assert.equal(await popover.getByRole('button', { name: 'Members' }).count(), 0)
    assert.equal(await button('Outpost models').count(), 0)
    await activate(button('Settings'))
    await dialog.getByText(/Only administrators/).waitFor()
    await check('workspace-readonly')
    assert.equal(await dialog.getByRole('textbox').count(), 0)
    assert.equal(await button('Save changes').count(), 0)
    await page.keyboard.press('Escape')
    await context.close()
  }
} finally {
  await browser.close()
  await writeFile(dir + '/checks.json', JSON.stringify({ checks, failures }, null, 2))
  console.log(
    checks.length,
    'states,',
    checks.reduce((n, c) => n + c.review.length, 0),
    'incomplete axe checks for manual review',
  )
}
assert.deepEqual(failures, [])
