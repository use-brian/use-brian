import { isDeepStrictEqual } from 'node:util'
import {
  DEPARTMENT_ISOLATION_BOUNDARIES,
  DEPARTMENT_ISOLATION_CASES,
  DEPARTMENT_ISOLATION_CASE_IDS,
  DEPARTMENT_ISOLATION_MANIFEST_REVISION,
  DEPARTMENT_ISOLATION_SUITES,
  TELEGRAM_DISPATCH_ACCEPTANCE,
  departmentIsolationManifestCoverage,
} from '../../packages/shared/src/department-isolation-coverage.ts'

// [COMP:ci/execution-topology] Partial receipts never certify the full matrix.
export function parseShard(value) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value)
  if (!match) throw new Error('Expected --shard <index>/<total>')
  const [index, total] = match.slice(1).map(Number)
  if (total < 2 || total > DEPARTMENT_ISOLATION_SUITES.length || index > total) {
    throw new Error('Shard index/total is out of range')
  }
  return { index, total }
}

// Vitest's JSON reporter carries the fixture's scenario ID in its display title.
export const telegramDispatchAcceptancePattern = `\\[scenario:(${TELEGRAM_DISPATCH_ACCEPTANCE.scenarioIds.join('|')})\\]$`

const nativeGroups = [
  ['derived-store', 'kernel', 'runtime-kernel', 'strict-intake', 'ui', 'compatibility'],
  ['access-store', 'entrypoints', 'ingest-application-replay'],
  ['workflow-authority', 'operation-stores', 'access-policy', 'review-lifecycle'],
  ['organization'],
  ['native-query-capacity'],
  ['retained-conversation'],
  ['recovered-topic-history'],
  ['recovered-calendar-history'],
]

export function fixtureChecksForSuites(suites) {
  if (!suites.some(suite => suite.packageDir !== 'apps/api')) return []
  const checks = ['scripts/__tests__/prepared-fixture.integration.test.mjs']
  // All native fixtures check their own clones. Exercise migration lock waits once per matrix.
  if (suites.some(suite => suite.id === 'derived-store')) {
    checks.push('scripts/__tests__/migration-diagnostics.integration.test.mjs')
    checks.push('scripts/__tests__/migration-retries.integration.test.mjs')
  }
  return checks
}

/** The CI matrix and receipt partition must use the same production topology. */
export function acceptanceShards(profile = 'full') {
  if (!['full', 'current'].includes(profile)) throw new Error('Unknown acceptance profile')
  const historical = profile === 'full' ? DEPARTMENT_ISOLATION_SUITES.filter(suite => suite.packageDir === 'apps/api').length : 0
  return Array.from({ length: historical + nativeGroups.length }, (_, index) => index + 1)
}

/** Whole-job budgets include setup and every serialized case, not slower reads. */
export function acceptanceMatrices(profile = 'full', { compareCalendarArm = false } = {}) {
  const shards = acceptanceShards(profile)
  const matrix = shards.map(shard => {
    const suites = suitesForShard({ index: shard, total: shards.length }, profile)
    const calendar = suites.some(suite => suite.id === 'recovered-calendar-history')
    const retained = suites.some(suite => suite.id === 'retained-conversation')
    const entry = {
      shard, timeoutMinutes: calendar || retained ? 45 : 20, runner: 'ubuntu-latest', labelSuffix: '',
      artifactName: `department-isolation-shard-${shard}`,
    }
    return { calendar, retained, entry }
  })
  const calendar = [matrix.find(item => item.calendar).entry]
  const remaining = matrix.filter(item => !item.calendar)
    .sort((a, b) => Number(b.retained) - Number(a.retained)).map(item => item.entry)
  if (compareCalendarArm) {
    calendar.unshift({ ...calendar[0], runner: 'ubuntu-24.04-arm', labelSuffix: ' ARM64 comparison',
      artifactName: 'calendar-comparison-arm64' })
  }
  return { remaining: { include: remaining }, calendar: { include: calendar } }
}

export function suitesForShard(shard, profile = 'full') {
  if (!['full', 'current'].includes(profile)) throw new Error('Unknown acceptance profile')
  if (profile === 'current') {
    const suites = DEPARTMENT_ISOLATION_SUITES.filter(suite => suite.packageDir !== 'apps/api')
    if (!shard) return suites
    if (shard.total !== nativeGroups.length) throw new Error(`Current acceptance uses ${nativeGroups.length} shards`)
    return suites.filter(suite => nativeGroups[shard.index - 1].includes(suite.id))
  }
  if (!shard) return [...DEPARTMENT_ISOLATION_SUITES]
  // Each complete embedded upgrade owns a runner; no runner repeats three chains.
  const historical = DEPARTMENT_ISOLATION_SUITES.filter(suite => suite.packageDir === 'apps/api')
  if (shard.total <= historical.length) throw new Error('Full acceptance needs historical and native shards')
  if (shard.total === historical.length + nativeGroups.length && shard.index > historical.length) {
    return DEPARTMENT_ISOLATION_SUITES.filter(suite => nativeGroups[shard.index - historical.length - 1].includes(suite.id))
  }
  return shard.index <= historical.length
    ? [historical[shard.index - 1]]
    : DEPARTMENT_ISOLATION_SUITES.filter(suite => suite.packageDir !== 'apps/api')
      .filter((_, index) => index % (shard.total - historical.length) === shard.index - historical.length - 1)
}

function evidenceFor(selectors, assertions) {
  return selectors.map(selector => {
    const suiteAssertions = assertions.filter(assertion => assertion.suiteId === selector.suiteId)
    const fileAssertions = suiteAssertions.filter(assertion => assertion.testFile.endsWith(selector.testFile))
    const matches = fileAssertions.filter(assertion => assertion.fullName.includes(selector.titleIncludes))
    return {
      ...selector,
      actual: matches.map(({ testFile, fullName, status, durationMs }) => ({ testFile, fullName, status, durationMs })),
      passed: matches.length > 0 && matches.every(match => match.status === 'passed'),
      ...(matches.length === 0 ? { candidates: (fileAssertions.length ? fileAssertions : suiteAssertions)
        .map(({ testFile, fullName, status }) => ({ testFile, fullName, status })) } : {}),
    }
  })
}

export function createAcceptanceReport({ metadata, suites, assertions, foundation = false, shard = null, profile = 'full', calendarWorkload = 'extended' }) {
  if (!['compact', 'extended'].includes(calendarWorkload)) throw new Error('Unknown Calendar workload')
  const manifestCoverage = departmentIsolationManifestCoverage()
  suitesForShard(shard, profile)
  const historicalIds = new Set(DEPARTMENT_ISOLATION_SUITES.filter(suite => suite.packageDir === 'apps/api').map(suite => suite.id))
  const applicable = selectors => selectors.filter(selector => profile === 'full' || !historicalIds.has(selector.suiteId))
  const deferred = selectors => selectors.filter(selector => !applicable(selectors).includes(selector))
  const partial = foundation || shard !== null
  const cases = partial ? [] : DEPARTMENT_ISOLATION_CASES.map(entry => {
    const evidence = evidenceFor(applicable(entry.assertions), assertions)
    return { id: entry.id, passed: evidence.length > 0 && evidence.every(item => item.passed), evidence, deferred: deferred(entry.assertions) }
  })
  const boundaries = partial ? [] : DEPARTMENT_ISOLATION_BOUNDARIES.map(entry => {
    const evidence = evidenceFor(applicable(entry.tests), assertions)
    return { id: entry.id, family: entry.family, cases: [...entry.cases],
      passed: evidence.length > 0 && evidence.every(item => item.passed), evidence, deferred: deferred(entry.tests) }
  })
  const expected = foundation
    ? DEPARTMENT_ISOLATION_SUITES.filter(suite => !['review-lifecycle', 'ui', 'compatibility'].includes(suite.id))
    : suitesForShard(shard, profile)
  const expectedIds = expected.map(suite => suite.id).sort()
  const actualIds = suites.map(suite => suite.id).sort()
  const suitesPassed = isDeepStrictEqual(expectedIds, actualIds)
    && assertions.every(assertion => expectedIds.includes(assertion.suiteId) && assertion.status === 'passed')
    && expected.every(suite => {
      const result = suites.find(result => result.id === suite.id)
      const actual = assertions.filter(assertion => assertion.suiteId === suite.id)
      return result && !result.executionError && actual.length > 0
        && (suite.id !== 'recovered-calendar-history'
          || actual.every(assertion => assertion.fullName.includes('recovered Telegram Calendar continuation (compact)') === (calendarWorkload === 'compact')))
        && isDeepStrictEqual(result.testFiles, [...suite.testFiles])
        && actual.every(assertion => suite.testFiles.includes(assertion.testFile))
        && suite.testFiles.every(file => actual.some(assertion => assertion.testFile === file))
        && (!suite.testFiles.includes(TELEGRAM_DISPATCH_ACCEPTANCE.testFile)
          || isDeepStrictEqual(actual.filter(assertion => assertion.testFile === TELEGRAM_DISPATCH_ACCEPTANCE.testFile)
            .map(assertion => assertion.title?.match(telegramDispatchAcceptancePattern)?.[1]).sort(),
          [...TELEGRAM_DISPATCH_ACCEPTANCE.scenarioIds].sort()))
    })
  return {
    ...metadata,
    formatVersion: 3, profile, calendarWorkload, mode: foundation ? 'foundation' : shard ? 'shard' : 'full',
    createdAt: new Date().toISOString(), shard,
    manifestRevision: DEPARTMENT_ISOLATION_MANIFEST_REVISION,
    manifestCoverage: { ...manifestCoverage, caseIds: [...DEPARTMENT_ISOLATION_CASE_IDS],
      boundaryIds: DEPARTMENT_ISOLATION_BOUNDARIES.map(entry => entry.id) },
    suites, assertions, cases, boundaries,
    counts: { suites: suites.length, assertions: assertions.length,
      passed: assertions.filter(item => item.status === 'passed').length,
      failed: assertions.filter(item => item.status === 'failed').length,
      skipped: assertions.filter(item => !['passed', 'failed'].includes(item.status)).length },
    suitesPassed,
    profileAccepted: !partial && manifestCoverage.complete && suitesPassed
      && cases.every(entry => entry.passed || (entry.evidence.length === 0 && entry.deferred.length > 0))
      && boundaries.every(entry => entry.passed || (entry.evidence.length === 0 && entry.deferred.length > 0)),
    fullMatrixAccepted: profile === 'full' && calendarWorkload === 'extended' && !partial && manifestCoverage.complete && suitesPassed
      && cases.length === DEPARTMENT_ISOLATION_CASE_IDS.length && cases.every(entry => entry.passed)
      && boundaries.length === DEPARTMENT_ISOLATION_BOUNDARIES.length && boundaries.every(entry => entry.passed),
  }
}

export function mergeAcceptanceReports(reports, expectedMetadata, profile = 'full', calendarWorkload = 'extended') {
  if (!reports.length) throw new Error('No acceptance shard reports found')
  const total = reports[0].shard?.total
  parseShard(`1/${total}`)
  if (reports.length !== total) throw new Error('Missing acceptance shards')
  const seen = new Set()
  for (const report of reports) {
    if (report.formatVersion !== 3 || report.profile !== profile || report.mode !== 'shard' || report.fullMatrixAccepted !== false) {
      throw new Error('Expected a partial acceptance shard receipt')
    }
    if ((report.calendarWorkload ?? 'extended') !== calendarWorkload) throw new Error('Acceptance Calendar workload mismatch')
    const shard = parseShard(`${report.shard?.index}/${report.shard?.total}`)
    if (shard.total !== total || seen.has(shard.index)) throw new Error('Duplicate or inconsistent acceptance shards')
    seen.add(shard.index)
    for (const key of ['revision', 'sourceHashes', 'dirtySourceHashes']) {
      if (!isDeepStrictEqual(report[key], expectedMetadata[key])) throw new Error(`Acceptance ${key} mismatch`)
    }
    if (report.manifestRevision !== DEPARTMENT_ISOLATION_MANIFEST_REVISION) throw new Error('Acceptance manifest mismatch')
    if (!report.migration?.ledgerHash || !isDeepStrictEqual(report.migration, reports[0].migration)) {
      throw new Error('Acceptance migration mismatch')
    }
    const checked = createAcceptanceReport({ metadata: {}, suites: report.suites, assertions: report.assertions, shard, profile, calendarWorkload })
    if (!checked.suitesPassed) throw new Error(`Acceptance shard ${shard.index} has incomplete or failed execution`)
  }
  const ordered = [...reports].sort((a, b) => a.shard.index - b.shard.index)
  return createAcceptanceReport({
    metadata: { ...expectedMetadata, migration: reports[0].migration, shards: ordered.map(report => report.shard),
      shardTimings: ordered.filter(report => report.timing).map(report => ({ shard: report.shard.index, ...report.timing })) },
    suites: ordered.flatMap(report => report.suites), assertions: ordered.flatMap(report => report.assertions), profile, calendarWorkload,
  })
}
