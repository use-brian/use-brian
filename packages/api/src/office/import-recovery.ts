/** Recover IDs only from an independently verified immutable import publication. */
import { officeSnapshotPreconditionHash, type OfficeArtifactSnapshot, type OfficeResourceRef } from '@use-brian/office-model'
import type { ExtractedOfficeResource } from '@use-brian/core/office/package.js'

export function remapImportForRecovery(
  snapshot: OfficeArtifactSnapshot,
  extractedResources: readonly ExtractedOfficeResource[],
  storedSnapshot: OfficeArtifactSnapshot,
): OfficeArtifactSnapshot {
  const reject = (): never => { throw new Error('office_import_recovery_mismatch') }
  const matches = (a: OfficeResourceRef, b: OfficeResourceRef) => a.hash === b.hash && a.mime === b.mime && a.kind === b.kind
  if (snapshot.resources.length !== extractedResources.length || storedSnapshot.resources.length !== extractedResources.length) reject()
  const remaining = [...storedSnapshot.resources]
  const seen = new Set<string>()
  const ids = new Map<string, string>()
  extractedResources.forEach(resource => {
    // Every candidate manifest entry must be backed by extraction, even if its
    // ID already resembles a host ID. Never retain an arbitrary supplied ID.
    if (seen.has(resource.ref.id)) reject()
    seen.add(resource.ref.id)
    const manifest = snapshot.resources.filter(ref => ref.id === resource.ref.id)
    if (manifest.length !== 1 || !matches(manifest[0]!, resource.ref)) reject()
    const index = remaining.findIndex(ref => matches(ref, resource.ref))
    if (index < 0) reject()
    const stored = remaining.splice(index, 1)[0]!
    ids.set(resource.ref.id, stored.id)
  })
  if (remaining.length || new Set(storedSnapshot.resources.map(ref => ref.id)).size !== storedSnapshot.resources.length) reject()
  const candidate = structuredClone(snapshot)
  candidate.resources = candidate.resources.map(ref => ({ ...ref, id: ids.get(ref.id)! }))
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    if (!Array.isArray(value)) {
      const object = value as Record<string, unknown>
      for (const key of ['resourceId', 'posterResourceId', 'captionsResourceId']) {
        if (typeof object[key] === 'string') {
          const id = ids.get(object[key] as string)
          if (!id) reject()
          object[key] = id
        }
      }
    }
    for (const child of Object.values(value)) visit(child)
  }
  visit(candidate)
  // Import context uses current host metadata. A subsequent host rename must
  // not rewrite the title captured in the original canonical publication.
  candidate.title = storedSnapshot.title
  candidate.accessibility.title = storedSnapshot.accessibility.title
  if (officeSnapshotPreconditionHash(candidate) !== officeSnapshotPreconditionHash(storedSnapshot)) reject()
  return candidate
}
