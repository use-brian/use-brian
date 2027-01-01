import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { summarize } from './benchmark/score.mjs'

test('frontend instructions and client skill copies agree', async () => {
  const read = (path) => readFile('../' + path, 'utf8')
  const agents = await read('AGENTS.md')
  assert.equal(agents, await read('CLAUDE.md'))
  const paths = await readdir('../.agents/skills')
  assert.deepEqual(paths, await readdir('../.claude/skills'))
  for (const skill of ['ui-work', 'ui-debug', 'ui-review', 'tune-styling']) {
    const path = '/skills/' + skill + '/SKILL.md'
    const source = await read('.agents' + path)
    assert.equal(source, await read('.claude' + path))
    assert.ok(source.includes('name: ' + skill + '\n') && agents.includes(skill))
  }
  for (const file of [
    'docs/frontend/styling.md',
    'docs/development/project-setup.md',
    'frontend/quality/benchmark/README.md',
  ])
    assert.ok((await read(file)).length)
})

test('experiment replay requires complete pairs and separates quality, gates and cost', () => {
  const manifest = {
    plan: { gates: ['test'] },
    trials: [
      { id: 'a', variant: 'control' },
      { id: 'b', variant: 'hint' },
    ],
  }
  const usage = {
    model: 'fixture',
    input: 100,
    cache: 80,
    output: 100,
    total: 200,
    usd: 0.1,
    rates: { input: 1, cache: 0.2, output: 2 },
  }
  const base = {
    id: 'a',
    infrastructureError: false,
    builder: usage,
    reviewer: usage,
    gates: [true],
    grade: [5, 5, 5, 5],
  }
  const alt = { ...base, id: 'b', builder: { ...usage, input: 90, total: 190 } }
  const { report } = summarize(manifest, [alt, base])
  assert.equal(report.control.score, 100)
  assert.equal(report.hint.qualifies, true)
  assert.equal(report.hint.combined.total, 390)
  const failed = summarize(manifest, [base, { ...alt, gates: [false] }]).report.hint
  assert.equal(failed.qualifies, false)
  assert.equal(failed.score, 50)
  assert.equal(failed.builder.perClean, null)
  assert.equal(
    summarize(manifest, [base, { ...alt, builder: { ...usage, rates: null } }]).report.hint.combined
      .cold,
    null,
  )
  assert.throws(() => summarize(manifest, [base]))
  assert.throws(() => summarize(manifest, [base, base]))
})
