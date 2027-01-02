// Opt in only against a disposable local API. This creates a synthetic workspace.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from '../../frontend/quality/node_modules/playwright/index.mjs'
import { startServer } from '../src/server.mjs'

const backend = process.env.BRIAN_TEST_API_URL
assert.match(
  backend ?? '',
  /^http:\/\/127\.0\.0\.1:\d+$/,
  'Set BRIAN_TEST_API_URL to a disposable loopback test API',
)
async function post(path, body) {
  const response = await fetch(`${backend}/api/workspaces${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
    redirect: 'error',
  })
  assert.ok(response.ok, `${path}: ${response.status}`)
  return response.json()
}
const { id } = await post('', { name: `Synthetic ${Date.now()}` })
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
const site = await startServer({
  backend,
  root: fileURLToPath(new URL('../../frontend/dist/', import.meta.url)),
  port: 0,
})
try {
  const page = await browser.newPage({ extraHTTPHeaders: { 'X-Brian-Desktop': site.secret } })
  page.setDefaultTimeout(6000)
  await page.addInitScript((workspace) => {
    localStorage.setItem('workspace', workspace)
    window.MediaRecorder = class extends MediaRecorder {
      start(timeslice) {
        this.addEventListener('dataavailable', ({ data }) => {
          if (data.size) window.hasAudio = true
        })
        super.start(timeslice)
      }
    }
    // Never send audio to a real transcription service in tests.
    window.SpeechRecognition = class {
      start() {
        this.onresult({
          resultIndex: 0,
          results: [{ 0: { transcript: 'Synthetic transcript' }, isFinal: true }],
        })
      }
      stop() {
        this.onend()
      }
    }
  }, id)
  await page.goto(site.origin)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const click = (name) => button(name).click()
  const label = (name) => page.getByLabel(name, { exact: true })
  const choose = async (field, name) => {
    await label(field).click()
    await page.getByRole('option', { name, exact: true }).click()
  }
  const save = async (action = 'Create') => {
    await click(action)
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
  }
  for (const name of [
    'Page',
    'Feed',
    'Memory',
    'Brain',
    'Knowledge Graph',
    'Skills Library',
    'Google Workspace',
    'Shopify',
  ]) {
    await click('Install ' + name)
    await button(name).waitFor()
  }
  await button('Memory').press('Enter')
  await click('New memory')
  await label('Title').fill('Preference')
  await label('Content').fill('Violet')
  await save()
  await page.reload()
  await click('Brain')
  await click('All sources')
  await page.getByText('Preference', { exact: true }).waitFor()
  for (const [app, action, title, field, status, next] of [
    ['Feed', 'New post', 'Launch', 'Content', 'Submit for review', 'In review'],
    ['Skills Library', 'New skill', 'Copy editor', 'Instructions', 'Enable skill', 'Enabled'],
  ]) {
    await click(app)
    await click(action)
    await label('Title').fill(title)
    await label(field).fill('Check spelling')
    await save()
    await page.getByText(title, { exact: true }).click()
    await choose('Choose action', status)
    await save('Save')
    await page.getByText(next, { exact: true }).waitFor()
  }
  await click('Knowledge Graph')
  for (const title of ['Ana', 'Ben']) {
    await click('New entity')
    await label('Title').fill(title)
    await label('Entity type').fill('Person')
    await save()
  }
  await click('Relationships')
  await click('New relationship')
  await label('Relationship label').fill('Knows')
  await choose('From', 'Ana')
  await choose('To', 'Ben')
  await save()
  await page.getByText('Ana → Knows → Ben').waitFor()
  for (const [name, tool] of [
    ['Google Workspace', 'googleCalendarListEvents'],
    ['Shopify', 'shopifyListProducts'],
  ]) {
    await click(name)
    await page.getByText(tool, { exact: true }).click()
    await click('Close')
  }
  const pageCall = async (name, args) => {
    const reply = await post(`/${id}/mcp/page`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })
    return reply.result.structuredContent
  }
  const { pageId } = await pageCall('renderPage', { title: 'Recording test' })
  await click('Page')
  await click('Recordings')
  await click('New recording')
  await page.getByRole('checkbox', { name: 'Live transcription' }).click()
  await click('Start recording')
  await page.waitForFunction(
    () => document.querySelector('textarea[name=transcript]')?.value === 'Synthetic transcript',
  )
  await page.waitForFunction(() => window.hasAudio)
  await click('Stop recording')
  await button('Start recording').waitFor()
  await click('Save recording')
  await page
    .getByText(/Recording test ·/)
    .first()
    .click()
  await page.getByText('Synthetic transcript').waitFor()
  await click('Load audio')
  await page.locator('audio').waitFor()
  await click('Append transcript to Page')
  await button('Transcript added to Page.').waitFor()
  assert.match((await pageCall('exportPage', { pageId })).markdown, /Synthetic transcript/)
  await click('Close')
  await page.setViewportSize({ width: 320, height: 700 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
  console.log('Desktop gateway and plugin smoke test passed')
} finally {
  await browser.close()
  site.close()
}
