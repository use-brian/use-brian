import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { cleanRuntimeEnvironment } from '../crm/local-fixture.mjs'
import { calendarPartition } from '../testing/calendar-isolation.mjs'
import { embeddedTestFiles } from '../testing/embedded-database-tests.mjs'
import {
  DEPARTMENT_ISOLATION_BOUNDARIES, DEPARTMENT_ISOLATION_CASES, DEPARTMENT_ISOLATION_SUITES,
  TELEGRAM_DISPATCH_ACCEPTANCE,
} from '../../packages/shared/src/department-isolation-coverage.ts'
import { acceptanceMatrices, acceptanceShards, createAcceptanceReport, fixtureChecksForSuites, mergeAcceptanceReports, parseShard, suitesForShard } from '../testing/department-isolation-report.mjs'

const metadata = { revision: 'fixture-revision', sourceHashes: { 'fixture.ts': 'hash' }, dirtySourceHashes: {},
  migration: { latest: 'fixture.sql', count: 1, ledgerHash: 'fixture-ledger' } }

function receipts(profile = 'full', calendarWorkload = 'extended') {
  const indexes = acceptanceShards(profile)
  const total = indexes.length
  return indexes.map(index => {
    const shard = parseShard(`${index}/${total}`)
    const suites = suitesForShard(shard, profile).map(suite => ({ id: suite.id, testFiles: [...suite.testFiles], executionError: null }))
    const assertions = suites.flatMap(suite => suite.testFiles.flatMap(testFile => {
      const titles = testFile === TELEGRAM_DISPATCH_ACCEPTANCE.testFile
        ? TELEGRAM_DISPATCH_ACCEPTANCE.scenarioIds.map(id => `fixture coverage [scenario:${id}]`) : [
        suite.id === 'recovered-calendar-history' && calendarWorkload === 'compact'
          ? 'recovered Telegram Calendar continuation (compact) fixture coverage' : 'fixture coverage',
      ]
      return titles.map(title => ({ suiteId: suite.id, testFile, status: 'passed', durationMs: 1, fullName: title, title }))
    }))
    for (const selector of [
      ...DEPARTMENT_ISOLATION_CASES.flatMap(entry => entry.assertions),
      ...DEPARTMENT_ISOLATION_BOUNDARIES.flatMap(entry => entry.tests),
    ]) {
      if (suites.some(suite => suite.id === selector.suiteId)) assertions.push({
        ...selector, fullName: selector.titleIncludes, status: 'passed', durationMs: 1,
      })
    }
    return createAcceptanceReport({ metadata, suites, assertions, shard, profile, calendarWorkload })
  })
}

describe('[COMP:ci/execution-topology] complete acceptance across isolated runners', () => {
  it('keeps a selected Calendar skip or failure and refuses missing, duplicate or renamed cases', () => {
    const names = ['history', 'hold']
    for (const status of ['passed', 'failed', 'skipped']) {
      const rows = [{ fullName: 'hold', status }, { fullName: 'history', status: 'skipped' }]
      assert.deepEqual(calendarPartition(rows, '^hold$', names).selected, [rows[0]])
      assert.throws(() => calendarPartition(rows.slice(1), '^hold$', names))
      assert.throws(() => calendarPartition([...rows, rows[0]], '^hold$', names))
      assert.throws(() => calendarPartition(rows, '^renamed$', names))
    }
  })

  it('keys pristine fixtures on installer inputs and server binaries while Calendar assertions execute independently', t => {
    const root = mkdtempSync(join(tmpdir(), 'calendar-cache-key-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const put = (path, bytes) => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), bytes)
    }
    const helper = 'scripts/crm/pristine-fixture.mjs'
    put(helper, readFileSync(new URL('../../' + helper, import.meta.url)))
    execFileSync('git', ['init', '--quiet'], { cwd: root })
    put('bin/pg_config', '#!/bin/sh\nprintf "%s\\n" "$FAKE_PG_DIR"\n')
    chmodSync(join(root, 'bin/pg_config'), 0o700)
    put('bin/postgres', 'test PostgreSQL')
    for (const name of ['pg_trgm', 'vector']) {
      put('bin/' + name + (process.platform === 'darwin' ? '.dylib' : '.so'), name)
      put('bin/extension/' + name + '.control', name)
    }
    put('packages/api/migrations/000.sql', 'initial migration')
    const key = () => {
      const output = join(root, 'output')
      writeFileSync(output, '')
      const githubEnv = join(root, 'github-env')
      writeFileSync(githubEnv, '')
      execFileSync(process.execPath, [helper, '--pg-bin', join(root, 'bin')], { cwd: root,
        env: { ...cleanRuntimeEnvironment(process.env), FAKE_PG_DIR: join(root, 'bin'), GITHUB_OUTPUT: output, GITHUB_ENV: githubEnv, RUNNER_TEMP: root } })
      assert.equal(readFileSync(githubEnv, 'utf8').trim(), 'BRIAN_CALENDAR_FIXTURE_CACHE=' + join(root, 'calendar-pristine'))
      return readFileSync(output, 'utf8').trim()
    }
    const first = key()
    assert.match(first, /^key=calendar-pg-[a-f0-9]{64}$/)
    put('packages/api/src/__tests__/channel-calendar-recovery.integration.test.ts', 'new test')
    assert.equal(key(), first)
    put('packages/api/migrations/9999_new_schema.sql', 'new migration always applied on this run')
    assert.equal(key(), first)
    for (const [path, value] of [
      ['packages/api/migrations/000.sql', 'edited migration'], ['packages/api/migrations/001.sql', 'new migration'],
      ['scripts/rig-admin-role.sql', 'different role setup'], ['packages/api/src/migrations/execution-sql.ts', 'different adapter'],
      ['packages/api/scripts/migrate.ts', 'different installer'], ['bin/postgres', 'different server'],
      ['packages/api/scripts/legacy-migrations/manifest.txt', 'different frozen migration set'],
      ['bin/extension/vector--1.sql', 'different extension SQL'], ['pnpm-lock.yaml', 'new dependencies'],
    ]) {
      const previous = key()
      put(path, value)
      assert.notEqual(key(), previous, path)
    }
  })

  it('registers existing test files within their owning packages', () => {
    for (const suite of DEPARTMENT_ISOLATION_SUITES) {
      for (const file of suite.testFiles) {
        const path = new URL(`../../${suite.packageDir}/${file}`, import.meta.url)
        assert.equal(statSync(path).isFile(), true, `${suite.id}: ${file}`)
      }
    }
  })
  it('requires migration diagnostics and retries once and clone checks on every native shard in both profiles', () => {
    const clones = 'scripts/__tests__/prepared-fixture.integration.test.mjs'
    const locks = 'scripts/__tests__/migration-diagnostics.integration.test.mjs'
    const retries = 'scripts/__tests__/migration-retries.integration.test.mjs'
    for (const profile of ['full', 'current']) {
      const shards = acceptanceShards(profile)
      const checks = shards.map(index => {
        const suites = suitesForShard({ index, total: shards.length }, profile)
        const files = fixtureChecksForSuites(suites)
        assert.equal(files.includes(clones), suites.some(suite => suite.packageDir !== 'apps/api'))
        return files
      })
      assert.equal(checks.flat().filter(file => file === locks).length, 1)
      assert.equal(checks.flat().filter(file => file === retries).length, 1)
      assert.deepEqual(fixtureChecksForSuites(suitesForShard(null, profile)), [clones, locks, retries])
    }
  })
  it('merges receipts that include frozen SQL in a clean checkout without installed packages', t => {
    const root = mkdtempSync(join(tmpdir(), 'ci-report-merge-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const cli = 'scripts/test-department-isolation.mjs'
    const migrationDirectory = 'packages/api/migrations'
    const manifest = 'packages/api/scripts/legacy-migrations/manifest.txt'
    const sources = [cli, 'scripts/testing/calendar-isolation.mjs', 'scripts/testing/department-isolation-report.mjs', 'scripts/crm/local-fixture.mjs', 'scripts/crm/pristine-fixture.mjs',
      'scripts/crm/runtime-role.mjs', 'packages/shared/src/department-isolation-coverage.ts',
      'packages/api/scripts/restore-legacy-migrations.mjs', 'packages/api/scripts/legacy-migrations/migrations.br', manifest]
    const sourceHashes = {}
    for (const path of sources) {
      const data = readFileSync(new URL(`../../${path}`, import.meta.url))
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), data)
      sourceHashes[path] = createHash('sha256').update(data).digest('hex')
    }
    const baseTool = 'packages/core/src/tools/base/future-public-reader.ts'
    const baseToolContent = 'export const fixtureReader = true\n'
    mkdirSync(dirname(join(root, baseTool)), { recursive: true })
    writeFileSync(join(root, baseTool), baseToolContent)
    sourceHashes[baseTool] = createHash('sha256').update(baseToolContent).digest('hex')
    const archivedMigrations = readFileSync(join(root, manifest), 'utf8').trimEnd().split('\n').map(row => {
      const [digest, , filename] = row.split(' ')
      sourceHashes[`${migrationDirectory}/${filename}`] = digest
      return filename
    })
    mkdirSync(join(root, migrationDirectory), { recursive: true })
    writeFileSync(join(root, '.gitignore'), readFileSync(new URL('../../.gitignore', import.meta.url)))
    const options = { cwd: root, env: cleanRuntimeEnvironment(process.env), encoding: 'utf8' }
    const git = args => execFileSync('git', args, options).trim()
    git(['init', '--quiet'])
    git(['add', '.'])
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'])
    const revision = git(['rev-parse', 'HEAD'])
    const directory = join(root, 'receipts')
    mkdirSync(directory)
    const timing = { platform: 'linux', arch: 'x64', node: 'v22.23.5', fixturePreparationMs: 1000, fixtureChecksMs: 200 }
    for (const part of receipts('current', 'compact')) {
      writeFileSync(join(directory, `department-isolation-${part.shard.index}.json`),
        JSON.stringify({ ...part, revision, sourceHashes, dirtySourceHashes: {}, timing }))
    }
    const report = join(root, 'merged.json')
    const args = [cli, '--profile', 'current', '--merge', directory, '--report', report]
    options.env.GITHUB_EVENT_NAME = 'push'
    assert.deepEqual(readdirSync(join(root, migrationDirectory)), [])
    execFileSync(process.execPath, args, options)
    assert.deepEqual(readdirSync(join(root, migrationDirectory)).sort(), archivedMigrations.toSorted())
    const merged = JSON.parse(readFileSync(report, 'utf8'))
    assert.equal(merged.calendarWorkload, 'compact')
    assert.equal(merged.profileAccepted, true)
    assert.deepEqual(merged.shardTimings, acceptanceShards('current').map(shard => ({ shard, ...timing })))
    const archivedFile = join(root, migrationDirectory, archivedMigrations[0])
    writeFileSync(archivedFile, 'modified frozen migration\n')
    const changedMigration = spawnSync(process.execPath, args, options)
    assert.equal(changedMigration.status, 1)
    assert.match(changedMigration.stderr, /Invalid restored migration/)
    rmSync(archivedFile)
    writeFileSync(join(root, baseTool), 'export const fixtureReader = false\n')
    const changedTool = spawnSync(process.execPath, args, options)
    assert.equal(changedTool.status, 1)
    assert.match(changedTool.stderr, /Acceptance sourceHashes mismatch/)
    writeFileSync(join(root, baseTool), baseToolContent)
    rmSync(join(directory, 'department-isolation-1.json'))
    const missing = spawnSync(process.execPath, args, options)
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /Missing acceptance shards/)
  })
  it('keeps heavy embedded replays apart and automatically includes new files', () => {
    const files = readdirSync(new URL('../../apps/api/src/__tests__/', import.meta.url))
    files.push('future-fixture.test.ts', 'helper.ts')
    const partitions = [1, 2, 3, 4].map(shard => embeddedTestFiles(files, shard))
    assert.ok([partitions[0], partitions[1], partitions[3]].every(files => files.length === 1))
    assert.deepEqual(partitions[3], ['publication-catalog-ordering-upgrade.test.ts'])
    assert.ok(!partitions[2].includes('publication-catalog-ordering-upgrade.test.ts'))
    assert.ok(partitions[2].includes('publication-catalog-ordering.test.ts'))
    assert.ok(partitions[2].includes('future-fixture.test.ts'))
    const acceptanceFiles = [1, 2, 3, 4, 5, 6].flatMap(index => suitesForShard(parseShard(`${index}/6`)))
      .filter(suite => suite.packageDir === 'apps/api')
      .flatMap(suite => suite.testFiles.map(file => file.replace(/^src\/__tests__\//, '')))
    assert.deepEqual([...partitions.flat(), ...acceptanceFiles].sort(), files.filter(file => file.endsWith('.test.ts')).sort())
    assert.throws(() => embeddedTestFiles(files, 0), /Expected/)
    assert.throws(() => embeddedTestFiles(files, 5), /Expected/)
    assert.throws(() => embeddedTestFiles([], 1), /Missing/)
    assert.throws(() => embeddedTestFiles(files.filter(file => file !== 'publication-catalog-ordering-upgrade.test.ts'), 4), /Missing isolated embedded/)
  })
  it('partitions every registered suite once and isolates embedded migration replay', () => {
    for (let total = 4; total <= DEPARTMENT_ISOLATION_SUITES.length; total++) {
      const partitions = Array.from({ length: total }, (_, i) => suitesForShard(parseShard(`${i + 1}/${total}`)))
      assert.deepEqual(partitions.slice(0, 3).map(suites => suites.map(suite => suite.id)),
        [['migration-lifecycle'], ['migration-upgrade-591'], ['migration-upgrade-602']])
      assert.ok(partitions.every(suites => suites.length > 0))
      assert.deepEqual(partitions.flat().map(suite => suite.id).sort(), DEPARTMENT_ISOLATION_SUITES.map(suite => suite.id).sort())
    }
    for (const value of ['0/4', '5/4', '1/1', '1/99', '1/4junk', '1.5/4']) assert.throws(() => parseShard(value))
  })

  it('benchmarks the same Calendar shard on ARM without adding a receipt to the acceptance merge', () => {
    for (const profile of ['current', 'full']) {
      const normal = acceptanceMatrices(profile)
      const comparison = acceptanceMatrices(profile, { compareCalendarArm: true })
      const [arm, ...canonical] = comparison.calendar.include
      assert.deepEqual(canonical, normal.calendar.include)
      assert.deepEqual(comparison.remaining, normal.remaining)
      assert.equal(arm.runner, 'ubuntu-24.04-arm')
      assert.doesNotMatch(arm.artifactName, /^department-isolation-shard-/)
      assert.deepEqual(suitesForShard({ index: arm.shard, total: acceptanceShards(profile).length }, profile)
        .map(suite => suite.id), ['recovered-calendar-history'])
      const [baseline] = normal.calendar.include
      assert.equal(baseline.runner, 'ubuntu-latest')
      assert.equal(arm.timeoutMinutes, baseline.timeoutMinutes)
      assert.equal(baseline.artifactName, `department-isolation-shard-${arm.shard}`)
    }
  })

  it('isolates capacity and recovered-history workloads while covering every suite and file exactly once in both production profiles', () => {
    const capacityFile = 'packages/api/src/__tests__/native-query-capture-capacity.integration.test.ts'
    assert.deepEqual(acceptanceShards('full'), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    assert.deepEqual(acceptanceShards('current'), [1, 2, 3, 4, 5, 6, 7, 8])
    assert.throws(() => acceptanceShards('unknown'), /Unknown/)
    for (const profile of ['current', 'full']) {
      const indexes = acceptanceShards(profile)
      const partitions = indexes.map(index => suitesForShard(parseShard(`${index}/${indexes.length}`), profile))
      const { calendar, remaining } = acceptanceMatrices(profile)
      const matrix = [...calendar.include, ...remaining.include]
      assert.deepEqual(matrix.map(entry => entry.shard).toSorted((a, b) => a - b), indexes)
      assert.deepEqual(calendar.include.flatMap(entry => partitions[entry.shard - 1].map(suite => suite.id)), ['recovered-calendar-history'])
      assert.deepEqual(partitions[remaining.include[0].shard - 1].map(suite => suite.id), ['retained-conversation'])
      assert.deepEqual(matrix.filter(entry => entry.timeoutMinutes === 45)
        .flatMap(entry => partitions[entry.shard - 1].map(suite => suite.id)).sort(),
      ['recovered-calendar-history', 'retained-conversation'])
      assert.equal(matrix.filter(entry => entry.timeoutMinutes === 20).length, indexes.length - 2)
      for (const id of ['native-query-capacity', 'retained-conversation', 'recovered-topic-history', 'recovered-calendar-history']) {
        const owners = partitions.filter(suites => suites.some(suite => suite.id === id))
        assert.equal(owners.length, 1)
        assert.deepEqual(owners[0].map(suite => suite.id), [id])
      }
      const files = partitions.flat().flatMap(suite => suite.testFiles.map(file => `${suite.packageDir}/${file}`))
      const expected = suitesForShard(null, profile).flatMap(suite => suite.testFiles.map(file => `${suite.packageDir}/${file}`))
      assert.deepEqual(files.toSorted(), expected.toSorted())
      assert.equal(new Set(files).size, files.length)
      assert.equal(files.filter(file => file === capacityFile).length, 1)
    }
  })

  it('cannot certify missing, failed or skipped capacity or recovered-history execution', () => {
    for (const profile of ['current', 'full']) {
      for (const id of ['native-query-capacity', 'retained-conversation', 'recovered-topic-history', 'recovered-calendar-history']) {
        const missing = receipts(profile).filter(part => !part.suites.some(suite => suite.id === id))
        assert.throws(() => mergeAcceptanceReports(missing, metadata, profile), /Missing/)
        for (const status of ['failed', 'skipped']) {
          const parts = receipts(profile)
          const selected = parts.find(part => part.suites.some(suite => suite.id === id))
          selected.assertions[0].status = status
          assert.throws(() => mergeAcceptanceReports(parts, metadata, profile), /incomplete or failed/)
        }
      }
    }
  })

  it('requires each focused signed Telegram dispatch case exactly once', () => {
    const reports = receipts('current')
    const owner = reports.find(part => part.suites.some(suite => suite.id === 'recovered-topic-history'))
    const index = owner.assertions.findIndex(assertion => assertion.testFile === TELEGRAM_DISPATCH_ACCEPTANCE.testFile)
    const [selected] = owner.assertions.splice(index, 1)
    assert.throws(() => mergeAcceptanceReports(reports, metadata, 'current'), /incomplete or failed/)
    owner.assertions.push(selected, selected)
    assert.throws(() => mergeAcceptanceReports(reports, metadata, 'current'), /incomplete or failed/)
    owner.assertions.pop()
    selected.title = selected.title.replace('fixture coverage', 'New wording for the same case')
    selected.fullName = selected.title
    assert.equal(mergeAcceptanceReports(reports, metadata, 'current').profileAccepted, true)
  })

  it('certifies only a complete matching set, regardless of report arrival order', () => {
    const parts = receipts()
    assert.ok(parts.every(part => part.suitesPassed && !part.fullMatrixAccepted))
    const merged = mergeAcceptanceReports(parts.reverse(), metadata)
    assert.equal(merged.fullMatrixAccepted, true)
    assert.equal(merged.mode, 'full')
    assert.equal(merged.cases.length, 18)
    assert.equal(merged.boundaries.length, DEPARTMENT_ISOLATION_BOUNDARIES.length)
  })

  it('accepts compact Calendar evidence without certifying or mixing it with extended runs', () => {
    const parts = receipts('full', 'compact')
    const merged = mergeAcceptanceReports(parts, metadata, 'full', 'compact')
    assert.equal(merged.profileAccepted, true)
    assert.equal(merged.fullMatrixAccepted, false)
    parts[0].calendarWorkload = 'extended'
    assert.throws(() => mergeAcceptanceReports(parts, metadata, 'full', 'compact'), /workload mismatch/)
    for (const part of parts) part.calendarWorkload = 'extended'
    assert.throws(() => mergeAcceptanceReports(parts, metadata), /incomplete or failed/)
  })

  it('accepts current scope explicitly without certifying deferred historical coverage', () => {
    const parts = receipts('current')
    assert.deepEqual(parts.flatMap(part => part.suites.map(suite => suite.id)).sort(),
      DEPARTMENT_ISOLATION_SUITES.filter(suite => suite.packageDir !== 'apps/api').map(suite => suite.id).sort())
    const merged = mergeAcceptanceReports(parts, metadata, 'current')
    assert.equal(merged.profileAccepted, true)
    assert.equal(merged.fullMatrixAccepted, false)
    assert.ok(merged.cases.some(entry => entry.deferred.length > 0))
    assert.throws(() => mergeAcceptanceReports(parts, metadata, 'full'), /partial acceptance/)
    assert.throws(() => mergeAcceptanceReports(parts.slice(1), metadata, 'current'), /Missing/)
    parts[0].assertions[0].status = 'failed'
    assert.throws(() => mergeAcceptanceReports(parts, metadata, 'current'), /incomplete or failed/)
    assert.throws(() => suitesForShard(parseShard('1/3'), 'current'), /8 shards/)
  })

  it('rejects missing, duplicate, stale and mixed-migration receipts', () => {
    assert.throws(() => mergeAcceptanceReports([], metadata), /No acceptance/)
    assert.throws(() => mergeAcceptanceReports(receipts().slice(1), metadata), /Missing/)
    const duplicate = receipts(); duplicate[1] = duplicate[0]
    assert.throws(() => mergeAcceptanceReports(duplicate, metadata), /Duplicate/)
    for (const key of ['revision', 'sourceHashes', 'dirtySourceHashes', 'manifestRevision', 'migration']) {
      const parts = receipts(); parts[0][key] = 'different'
      assert.throws(() => mergeAcceptanceReports(parts, metadata), /mismatch/)
    }
  })

  it('rechecks execution instead of trusting a saved passing flag', () => {
    for (const mutate of [
      part => { part.assertions = [] },
      part => { part.assertions[0].status = 'skipped' },
      part => { part.assertions[0].status = 'failed' },
      part => { part.suites[0].executionError = 'process exited nonzero' },
      part => { part.suites.push(part.suites[0]) },
      part => { part.suites[0].testFiles = [] },
      part => { part.assertions[0].suiteId = 'unknown' },
      part => { part.assertions[0].testFile = 'unknown.test.ts' },
    ]) {
      const parts = receipts(); mutate(parts[0])
      assert.throws(() => mergeAcceptanceReports(parts, metadata), /incomplete or failed/)
    }
  })

  it('requires executed recovered-topic, Calendar and connector-state journeys in every upgrade profile', () => {
    const journeys = [
      'src/application-platform/__tests__/native-session-parent-audience.integration.test.ts',
      'src/__tests__/native-query-capture-capacity.integration.test.ts',
      'src/__tests__/native-retained-conversation.integration.test.ts',
      'src/application-platform/__tests__/native-retained-acquisition.integration.test.ts',
      'src/application-platform/__tests__/native-retained-edge-parity.integration.test.ts',
      'src/application-platform/__tests__/native-turn-graph.integration.test.ts',
      'src/__tests__/session-annotation-scan.integration.test.ts',
      'src/__tests__/native-recording-ancestry-migration.integration.test.ts',
      'src/application-platform/__tests__/native-recording-file-ancestry.integration.test.ts',
      'src/__tests__/channel-recording-recovery.integration.test.ts',
      'src/__tests__/channel-calendar-recovery.integration.test.ts',
      'src/__tests__/channel-connector-operational-state.integration.test.ts',
      TELEGRAM_DISPATCH_ACCEPTANCE.testFile,
    ]
    for (const profile of ['current', 'full']) {
      for (const file of journeys) {
        const parts = receipts(profile)
        const selected = parts.flatMap(part => part.suites.filter(suite => suite.testFiles.includes(file)))
        assert.equal(selected.length, 1)
        assert.equal(DEPARTMENT_ISOLATION_SUITES.find(suite => suite.id === selected[0].id).integration, true)
        for (const part of parts) part.assertions = part.assertions.filter(assertion => assertion.testFile !== file)
        assert.throws(() => mergeAcceptanceReports(parts, metadata, profile), /incomplete or failed/)
      }
    }
  })

  it('refuses certification when an A01-A18 selector has no executed match', () => {
    const parts = receipts()
    for (const part of parts) part.assertions = part.assertions.filter(assertion => !('titleIncludes' in assertion))
    assert.equal(mergeAcceptanceReports(parts, metadata).fullMatrixAccepted, false)
  })

  it('keeps foundation and zero-test runs uncertified', () => {
    const full = mergeAcceptanceReports(receipts(), metadata)
    assert.equal(createAcceptanceReport({ metadata, suites: full.suites, assertions: full.assertions, foundation: true }).fullMatrixAccepted, false)
    assert.equal(createAcceptanceReport({ metadata, suites: [], assertions: [] }).fullMatrixAccepted, false)
  })
})
