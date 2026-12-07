// [COMP:invariants/migrations] Restore the frozen SQL that predates the migration size limit.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

const defaultArchive = fileURLToPath(new URL('./legacy-migrations/', import.meta.url))
const defaultDestination = fileURLToPath(new URL('../migrations/', import.meta.url))
const manifestHash = 'ab6ac1e608b6b11873d75de5179baafe72cd196ae95af26aa6e6753f1d477f51'
const archiveHash = '5d5ad64bc662cb4e40b3d24a9d12894d3e98ab309fd390920dbdd9f1c760165c'

function verify(bytes, digest, name) {
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error(`Legacy migration checksum mismatch: ${name}`)
  }
}

function alreadyRestored(path, entry) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.size !== entry.size) {
    throw new Error(`Invalid restored migration: ${path}`)
  }
  verify(readFileSync(path), entry.digest, path)
  return true
}

function publishFile(path, bytes, entry) {
  // Publish a fully written file without overwriting an existing edit or
  // exposing partial bytes to another build restoring the same checkout.
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, bytes, { flag: 'wx' })
    try {
      linkSync(temporary, path)
    } catch (error) {
      if (error.code !== 'EEXIST' || !alreadyRestored(path, entry)) throw error
    }
  } finally {
    if (lstatSync(temporary, { throwIfNoEntry: false })) unlinkSync(temporary)
  }
}

export function restoreLegacyMigrations(destination = defaultDestination, archiveDirectory = defaultArchive) {
  const manifest = readFileSync(join(archiveDirectory, 'manifest.txt'))
  verify(manifest, manifestHash, 'manifest.txt')
  const archive = readFileSync(join(archiveDirectory, 'migrations.br'))
  verify(archive, archiveHash, 'migrations.br')

  // The Brotli payload is the concatenation of the originals in manifest order.
  let length = 0
  const missing = []
  for (const row of manifest.toString('utf8').trimEnd().split('\n')) {
    const [digest, sizeText, name] = row.split(' ')
    const entry = { digest, size: Number(sizeText), name, offset: length }
    length += entry.size
    if (!alreadyRestored(join(destination, name), entry)) missing.push(entry)
  }
  if (!missing.length) return

  const sql = brotliDecompressSync(archive, { maxOutputLength: length })
  if (sql.length !== length) throw new Error('Invalid legacy migration archive length')
  mkdirSync(destination, { recursive: true })
  for (const entry of missing) {
    const bytes = sql.subarray(entry.offset, entry.offset + entry.size)
    verify(bytes, entry.digest, entry.name)
    publishFile(join(destination, entry.name), bytes, entry)
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) throw new Error('Usage: node restore-legacy-migrations.mjs')
  restoreLegacyMigrations()
}
