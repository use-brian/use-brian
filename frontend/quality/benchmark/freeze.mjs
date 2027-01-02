import { createHash, randomInt, randomUUID } from 'node:crypto'
import { cp, readdir, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'

const plan = JSON.parse(await readFile(new URL('./plan.json', import.meta.url)))
const finalist = process.argv[2]
if (finalist && !['hint', 'reminder'].includes(finalist)) throw Error('Expected hint or reminder')
const dir = resolve('quality/results', 'plan-' + randomUUID())
const tree = resolve(dir, 'tree')
await mkdir(tree, { recursive: true })
const hashes = {}
for (const path of [
  'AGENTS.md',
  'CLAUDE.md',
  '.agents/skills',
  '.claude/skills',
  'docs/frontend',
  'docs/development',
  'frontend/src',
  'frontend/public',
  'frontend/quality/benchmark',
  'frontend/quality/packages',
  'frontend/quality/package.json',
  'frontend/quality/package-lock.json',
  'frontend/quality/baseline.json',
  ...(await readdir('quality'))
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => 'frontend/quality/' + name),
  'frontend/package.json',
  'frontend/package-lock.json',
  'frontend/components.json',
  'frontend/index.html',
  'frontend/tsconfig.json',
  'frontend/vite.config.ts',
]) {
  await cp(resolve('..', path), resolve(tree, path), {
    recursive: true,
    filter: (src) => !['node_modules', 'results', '.DS_Store'].includes(basename(src)),
  })
}
for (const file of await readdir(tree, { recursive: true, withFileTypes: true })) {
  if (file.isSymbolicLink()) throw Error('Unexpected symlink in trial snapshot')
  if (!file.isFile()) continue
  const path = resolve(file.parentPath, file.name)
  hashes[path.slice(tree.length + 1)] = createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
}
const trials = []
for (const task of plan.tasks.filter((t) => !!t.heldOut === !!finalist)) {
  const order = finalist ? ['control', finalist] : Object.keys(plan.variants)
  while (order.length) {
    const [variant] = order.splice(randomInt(order.length), 1)
    const id = randomUUID()
    trials.push({ id, task: task.id, variant })
    await mkdir(resolve(dir, id))
  }
}
const manifest = { plan, finalist, hashes, trials }
await writeFile(resolve(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
console.log(dir, trials.length, 'planned submissions. No model calls.')
