// [COMP:invariants/migrations]
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { restoreLegacyMigrations } from '../../packages/api/scripts/restore-legacy-migrations.mjs'

const run = promisify(execFile)
const scripts = fileURLToPath(new URL('../../packages/api/scripts/', import.meta.url))
const frozen = readFileSync(new URL('../hooks/legacy-oversized-migrations.txt', import.meta.url), 'utf8')
  .trimEnd().split('\n').map(row => {
    const [blob, path] = row.split(' ')
    return { blob, name: basename(path) }
  })

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'legacy-migration-archive-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('simultaneous Git-free builds restore exactly the frozen Git blobs and resume a partial copy', async t => {
  const root = scratch(t)
  const buildScripts = join(root, 'packages/api/scripts')
  mkdirSync(buildScripts, { recursive: true })
  const cli = join(buildScripts, 'restore-legacy-migrations.mjs')
  cpSync(join(scripts, 'restore-legacy-migrations.mjs'), cli)
  cpSync(join(scripts, 'legacy-migrations'), join(buildScripts, 'legacy-migrations'), { recursive: true })
  const build = () => run(process.execPath, [cli], { cwd: root, env: { ...process.env, PATH: '' } })
  await Promise.all([build(), build()])
  const migrations = join(root, 'packages/api/migrations')
  assert.equal(frozen.length, 77)
  assert.deepEqual(readdirSync(migrations).sort(), frozen.map(({ name }) => name).sort())
  for (const { name, blob } of frozen) {
    const bytes = readFileSync(join(migrations, name))
    const actual = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    assert.equal(actual, blob, name)
  }

  const retained = join(migrations, frozen[1].name)
  const stamp = statSync(retained).mtimeMs
  rmSync(join(migrations, frozen[0].name))
  await build()
  assert.equal(statSync(retained).mtimeMs, stamp)
  assert.equal(readdirSync(migrations).length, frozen.length)
})

test('invalid archive, manifest and existing local SQL fail without overwriting files', t => {
  const root = scratch(t)
  const target = join(root, 'migrations')
  const payload = join(root, 'archive')
  cpSync(join(scripts, 'legacy-migrations'), payload, { recursive: true })
  for (const name of ['migrations.br', 'manifest.txt']) {
    const file = join(payload, name)
    const original = readFileSync(file)
    writeFileSync(file, original.subarray(1))
    assert.throws(() => restoreLegacyMigrations(target, payload), /checksum mismatch/)
    writeFileSync(file, original)
  }

  mkdirSync(target)
  const local = join(target, frozen.at(-1).name)
  writeFileSync(local, 'preserve this local file')
  assert.throws(() => restoreLegacyMigrations(target, payload), /Invalid restored migration/)
  assert.deepEqual(readdirSync(target), [frozen.at(-1).name])
  assert.equal(readFileSync(local, 'utf8'), 'preserve this local file')
})
