import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const sum = (values) => values.reduce((x, y) => x + y, 0)
const mean = (values) => sum(values) / values.length
function usage(u) {
  assert.ok(u.model && typeof u.model === 'string')
  const { input, output, cache, total, usd, rates } = u
  for (const n of [input, output, cache, total]) assert.ok(Number.isSafeInteger(n) && n >= 0)
  assert.ok(cache <= input && total >= input + output)
  const money = (n) => Number.isFinite(n) && n >= 0
  assert.ok(usd === null || money(usd))
  if (rates !== null) assert.ok([rates.input, rates.cache, rates.output].every(money))
  const cost = (frac) =>
    rates === null
      ? null
      : (input * ((1 - frac) * rates.input + frac * rates.cache) + output * rates.output) / 1e6
  return { input, output, cache, total, usd, normalized: cost(0.8), cold: cost(0) }
}

export function summarize(manifest, rows) {
  const expected = new Map(manifest.trials.map((t) => [t.id, t]))
  assert.equal(expected.size, manifest.trials.length)
  const groups = new Map()
  const models = new Set()
  for (const row of rows) {
    const trial = expected.get(row.id)
    assert.ok(trial && expected.delete(row.id), 'Duplicate or unknown trial')
    assert.equal(row.infrastructureError, false, 'Unresolved infrastructure failure')
    assert.equal(row.gates.length, manifest.plan.gates.length)
    assert.ok(row.gates.every((x) => typeof x === 'boolean'))
    const clean = row.gates.every(Boolean)
    assert.equal(row.grade.length, 4)
    assert.ok(row.grade.every((n) => Number.isInteger(n) && n >= 0 && n <= 5))
    const q = sum(row.grade)
    assert.ok(q === 20 || row.evidence?.trim(), 'Missing deduction evidence')
    const builder = usage(row.builder),
      reviewer = usage(row.reviewer)
    models.add(JSON.stringify([row.builder.model, row.reviewer.model]))
    const key = trial.variant
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ clean, q, score: q * 2.5 + (clean ? 50 : 0), builder, reviewer })
  }
  assert.equal(expected.size, 0, 'Incomplete trial set')
  assert.equal(models.size, 1, 'Use one frozen model pair per experiment')
  const report = {}
  for (const [variant, batch] of groups) {
    const scores = batch.map((t) => t.score).sort((x, y) => x - y)
    const n = batch.length,
      clean = batch.filter((t) => t.clean).length
    const group = {
      n,
      pass: clean / n,
      quality: mean(batch.map((t) => t.q)),
      score: mean(scores),
      min: scores[0],
      median: (scores[Math.floor(n / 2)] + scores[Math.floor((n - 1) / 2)]) / 2,
      max: scores.at(-1),
    }
    for (const role of ['builder', 'reviewer', 'combined']) {
      const stats = {}
      for (const key of Object.keys(batch[0].builder)) {
        const values = batch
          .map((t) => (role === 'combined' ? [t.builder[key], t.reviewer[key]] : [t[role][key]]))
          .flat()
        stats[key] = values.includes(null) ? null : sum(values) / n
      }
      stats.perClean = clean && stats.usd !== null ? (stats.usd * n) / clean : null
      group[role] = stats
    }
    report[variant] = group
  }
  const control = report.control
  for (const [variant, g] of Object.entries(report)) {
    if (variant === 'control') continue
    g.delta = {
      tokens: g.builder.total - control.builder.total,
      quality: g.quality - control.quality,
      score: g.score - control.score,
    }
    g.qualifies =
      g.n === control.n &&
      g.pass === 1 &&
      g.delta.quality >= 0 &&
      g.delta.score >= 0 &&
      g.combined.normalized !== null &&
      control.combined.normalized !== null &&
      g.combined.normalized <= control.combined.normalized &&
      g.combined.cold !== null &&
      control.combined.cold !== null &&
      g.combined.cold <= control.combined.cold &&
      g.delta.tokens < 0
  }
  return {
    models: JSON.parse([...models][0]),
    phase: manifest.finalist ? 'confirmation' : 'provisional',
    report,
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = resolve(process.argv[2])
  const json = async (path) => JSON.parse(await readFile(resolve(dir, path), 'utf8'))
  const manifest = await json('manifest.json')
  const rows = await Promise.all(
    manifest.trials.map(async ({ id }) => {
      const row = await json(id + '/trial.json')
      assert.equal(row.id, id)
      for (const file of ['first.patch', 'diagnostics.txt', 'review.md'])
        assert.ok((await stat(resolve(dir, id, file))).size > 0, file)
      return row
    }),
  )
  console.log(JSON.stringify(summarize(manifest, rows), null, 2))
}
