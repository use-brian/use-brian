import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspect, compare } from './lint.mjs'

async function fixture(
  t,
  {
    css = '.row {color:var(--foreground)}',
    ts = 'export const value=1',
    jsx = 'export const ok=<span />',
    html = '<main></main>',
  } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), 'brian-style-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await mkdir(join(cwd, 'src'))
  for (const [file, code] of Object.entries({
    'src/sample.css': css,
    'src/sample.ts': ts,
    'src/component.tsx': jsx,
    'index.html': html,
  }))
    await writeFile(join(cwd, file), code)
  return inspect(cwd)
}

test('accepts tokens, neutral inset focus and forced-color outlines', async (t) => {
  const issues = await fixture(t, {
    css: '.card { border:1px solid var(--border) } button:focus-visible {box-shadow: inset 0 0 0 2px var(--ring)} @media (forced-colors:active) {button:focus-visible {outline: 2px solid Highlight}}',
    ts: 'const html = `<div style="color:var(--foreground)">${value}</div>`',
  })
  assert.deepEqual(issues, [])
})

test('portable Brian Made CSS and JSX rules execute on real source globs', async (t) => {
  const issues = await fixture(t, {
    css: '.card {border-left: 1px solid var(--primary);color:#234567;border-radius:31px} a:focus-visible {outline: 2px solid var(--ring)}',
    jsx: 'const ui=<><select/><button className="bg-red-500 focus:ring-2">Save</button><img src="/icon.png"/></>',
  })
  for (const rule of [
    'brian-ui/no-native-select',
    'jsx-a11y/alt-text',
    'brian-ui/no-untranslated-copy',
    'brian-ui/prefer-shared-controls',
    'declaration-property-value-allowed-list',
    'brian-ui/no-accent-card-edge',
  ])
    assert.ok(
      issues.some((x) => x.rule === rule),
      rule,
    )
  for (const file of ['src/sample.css', 'src/component.tsx'])
    for (const rule of ['brian-ui/no-hardcoded-colors', 'brian-ui/no-focus-ring'])
      assert.ok(
        issues.some((x) => x.file === file && x.rule === rule),
        file + ' ' + rule,
      )
})

test('HTML, nested templates and DOM styles have coverage outside JSX', async (t) => {
  const issues = await fixture(t, {
    html: '<div style="color:#abc"></div>',
    ts: 'const markup = `<section>${ok ? "<select></select>" : ""}<div style="background:red"></div></section>`; el.style.color = "blue"',
  })
  assert.equal(issues.filter((x) => x.rule === 'brian-html/no-hardcoded-colors').length, 3)
  assert.equal(issues.filter((x) => x.rule === 'brian-html/no-native-select').length, 1)
})

test('existing debt cannot mask duplicates, changed sources or moved files', async (t) => {
  const [item] = await fixture(t, { ts: 'const el="<select></select>"' })
  const baseline = { [item.key]: 1 }
  assert.deepEqual(compare([item], baseline), { added: [], stale: [] })
  assert.equal(compare([item, item], baseline).added.length, 1)
  const changed = await fixture(t, {
    ts: 'const el="<select disabled></select>"',
    html: '<select></select>',
  })
  assert.equal(compare(changed, baseline).added.length, 2)
})

test('blocks suppressions and syntax failures', async (t) => {
  await assert.rejects(fixture(t, { ts: '// eslint-disable-next-line\nlet a=1' }), /suppression/)
  await assert.rejects(fixture(t, { css: '/* stylelint-disable */ .a{color:red}' }), /suppression/)
  await assert.rejects(fixture(t, { ts: 'const a = ;' }), /sample.ts/)
})
