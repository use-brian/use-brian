// [COMP:app-web/channel-recordings] Real controls and styles with synthetic recording endpoints.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { resolveCollabSingletonAliases } from '../../../scripts/collab-singletons.mjs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const app = fileURLToPath(new URL('..', import.meta.url));
const cache = await mkdtemp(join(tmpdir(), 'channel-recovery-vite-'));
const output = process.env.CHANNEL_RECOVERY_OUTPUT || join(tmpdir(), 'channel-recovery-browser');
await mkdir(output, { recursive: true });
const transport = join(app, 'scripts/fixtures/channel-recovery-browser-transport.tsx');
const server = await createServer({ configFile: false, envFile: false, root: app, cacheDir: cache,
  plugins: [react(), tailwind()], optimizeDeps: { entries: ['scripts/fixtures/channel-recovery-browser.html'] }, css: { postcss: { plugins: [] } }, define: { 'process.env': '{}' },
  resolve: { dedupe: ['react', 'react-dom'], alias: [
    ...['next/navigation', 'next/link', '@/lib/auth-fetch', './auth-fetch'].map(find => ({ find, replacement: transport })),
    { find: '@', replacement: join(app, 'src') },
    ...Object.entries(resolveCollabSingletonAliases(new URL('../package.json', import.meta.url))).map(([find, replacement]) => ({ find, replacement })),
  ] }, server: { port: 0, host: '127.0.0.1', hmr: false, fs: { allow: [resolve(app, '../../..'), cache] } } });

let browser;
const errors = [];
const results = [];
try {
  await server.listen();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  await context.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(20_000);
  const url = `http://127.0.0.1:${server.httpServer.address().port}/scripts/fixtures/channel-recovery-browser.html`;
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(url);
    const settings = page.getByRole('button', { name: 'Group recording', exact: true });
    await settings.waitFor();
    assert.deepEqual(await page.evaluate(() => window.recoveryFixture.requests), []);
    assert.equal(await page.getByRole('alert').count(), 0);
    if (width === 390) assert.ok((await settings.boundingBox()).height >= 44);
    await settings.click();
    const stop = page.getByRole('button', { name: 'Stop recording', exact: true });
    await stop.waitFor();
    assert.equal(await page.getByRole('link', { name: 'Open saved chat' }).getAttribute('href'),
      '/w/fictional-workspace/chat?s=saved-chat');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: join(output, `settings-${width}.png`), fullPage: true });
    await stop.click();
    let dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await page.evaluate(() => window.recoveryFixture.requests.filter(r => r.method === 'PATCH').length), 0);
    await stop.click();
    dialog = page.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Stop recording', exact: true }).click();
    await page.getByText('Stopped', { exact: true }).waitFor();
    const requests = await page.evaluate(() => window.recoveryFixture.requests);
    assert.deepEqual(requests.find(r => r.method === 'PATCH').body,
      { revision: 3, enabled: false, destination: 'personal', projectId: null });
    assert.ok(requests.every(r => !r.path.includes('legacy-recovery') && !r.path.includes('recording-owner')));
    results.push({ width, openedOnDemand: true, paused: true });
  }
  await page.reload();
  await page.evaluate(() => { window.recoveryFixture.fixture.ownership = 'needs_confirmation'; });
  await page.getByRole('button', { name: 'Group recording' }).click();
  await page.getByText('No group recordings are available to manage with this account.').waitFor();
  assert.equal(await page.getByRole('button').count(), 1);
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'results.json'), JSON.stringify({ results, errors }, null, 2));
  console.log(JSON.stringify({ output, results }));
} finally {
  await browser?.close(); await server.close(); await rm(cache, { recursive: true, force: true });
}
