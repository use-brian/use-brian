/** Remap package-local resource IDs only after host admission. [COMP:api/office-generation] */
import { assertOfficeArtifactSnapshot, type OfficeArtifactSnapshot } from '@use-brian/office-model'
import type { ExtractedOfficeResource } from '@use-brian/core/office/package.js'
import type { OfficeTemplateResourceAdmission } from '@use-brian/core/office/templates/compiler.js'

export function remapSnapshotResources(snapshot: OfficeArtifactSnapshot, admissions: readonly OfficeTemplateResourceAdmission[], extracted: readonly ExtractedOfficeResource[]): OfficeArtifactSnapshot {
  if (admissions.length !== extracted.length) throw new Error('office_import_resource_admission_incomplete')
  const ids = new Map(extracted.map((resource, index) => [resource.ref.id, admissions[index]!.id]))
  const remapped = structuredClone(snapshot)
  remapped.resources = remapped.resources.map(resource => ({ ...resource, id: ids.get(resource.id) ?? resource.id }))
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    if (!Array.isArray(value)) {
      const object = value as Record<string, unknown>
      for (const key of ['resourceId', 'posterResourceId', 'captionsResourceId']) {
        if (typeof object[key] === 'string') object[key] = ids.get(object[key] as string) ?? object[key]
      }
    }
    for (const child of Object.values(value)) visit(child)
  }
  visit(remapped)
  return assertOfficeArtifactSnapshot(remapped)
}
