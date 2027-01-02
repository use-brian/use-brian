import { createHash } from 'node:crypto'
import { readFile, glob } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ESLint } from 'eslint'
import stylelint from 'stylelint'
import config, { files } from './eslint.config.mjs'
import styles from './stylelint.config.mjs'
import { inspectHTML, isWarning } from './html.mjs'

export const root = fileURLToPath(new URL('../', import.meta.url))
export async function inspect(cwd = root) {
  const findings = []
  const lint = new ESLint({
    cwd,
    overrideConfigFile: true,
    overrideConfig: config,
    allowInlineConfig: false,
  })
  const scripts = await Array.fromAsync(glob(files, { cwd }))
  const css = await Array.fromAsync(glob('src/**/*.css', { cwd }))
  if (!css.length || !scripts.length) throw Error('Missing frontend sources')
  for (const file of [...scripts, ...css, 'index.html'].sort()) {
    const path = resolve(cwd, file)
    const code = await readFile(path, 'utf8')
    const lines = code.split('\n')
    function add(rule, severity, message, { line, column, endLine, endColumn }) {
      let excerpt = lines.slice(line - 1, endLine ?? line)
      if (endColumn) excerpt[excerpt.length - 1] = excerpt.at(-1).slice(0, endColumn - 1)
      excerpt[0] = excerpt[0].slice(column - 1)
      const digest = createHash('sha256').update(excerpt.join('\n').trim()).digest('hex')
      const key = [file, rule, digest].join(' ')
      findings.push({ file, rule, line, column, severity, message, key })
    }
    if (/\b(?:eslint|stylelint)-(?:disable|enable)\b|@ts-(?:ignore|nocheck)/.test(code))
      throw Error('Inline check suppression in ' + file)
    if (file.endsWith('.css')) {
      const { results } = await stylelint.lint({
        code,
        codeFilename: path,
        config: styles,
        ignoreDisables: true,
        cwd,
      })
      const [result] = results
      if (
        results.length !== 1 ||
        result.ignored ||
        result.invalidOptionWarnings.length ||
        result.parseErrors.length
      )
        throw Error('Incomplete CSS coverage in ' + file)
      for (const warning of result.warnings)
        add(warning.rule, warning.severity, warning.text, warning)
    } else if (file.endsWith('.html')) {
      inspectHTML(code, (rule, loc, message) =>
        add('brian-html/' + rule, isWarning(rule) ? 'warning' : 'error', message, {
          line: loc.startLine,
          column: loc.startCol,
          endLine: loc.endLine,
          endColumn: loc.endCol,
        }),
      )
    } else {
      const results = await lint.lintText(code, { filePath: path })
      if (results.length !== 1 || relative(cwd, results[0].filePath) !== file)
        throw Error('Missing ESLint result for ' + file)
      for (const m of results[0].messages) {
        if (m.fatal || !m.ruleId) throw Error(file + ':' + m.line + ' ' + m.message)
        const rule = m.ruleId.startsWith('brian-html/')
          ? 'brian-html/' + m.message.split(' ')[0]
          : m.ruleId
        add(rule, m.severity === 2 ? 'error' : 'warning', m.message, m)
      }
    }
  }
  return findings
}

export function compare(findings, baseline) {
  const remaining = new Map(Object.entries(baseline))
  const added = []
  for (const item of findings) {
    const count = remaining.get(item.key)
    if (!count) added.push(item)
    else if (count === 1) remaining.delete(item.key)
    else remaining.set(item.key, count - 1)
  }
  return { added, stale: [...remaining.keys()] }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const findings = await inspect()
  const baseline = JSON.parse(await readFile(new URL('./baseline.json', import.meta.url), 'utf8'))
  const strict = process.argv.includes('--strict')
  const { added, stale } = compare(findings, strict ? {} : baseline)
  const counts = {}
  for (const item of findings) counts[item.rule] = (counts[item.rule] ?? 0) + 1
  console.table(counts)
  for (const item of added)
    console.error(
      `${item.file}:${item.line}:${item.column} ${item.severity} ${item.rule} ${item.message}`,
    )
  for (const key of stale) console.warn('Remove resolved baseline entry:', key)
  console.log(
    `${findings.length - added.length} inherited findings, ${added.length} ${strict ? 'total' : 'new'} findings, ${stale.length} stale entries`,
  )
  if (added.length) process.exitCode = 1
}
