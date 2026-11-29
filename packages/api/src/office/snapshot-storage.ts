/** Office snapshot write plumbing. [COMP:api/office-generation] */
import type { Sensitivity } from '@use-brian/agent-runtime/security/sensitivity.js'
import type { FilesContext } from '@use-brian/core/workspace-files/api.js'

export type OfficeSnapshotWriteInput = {
  userId: string
  artifact: {
    id: string
    workspaceId: string
    sensitivity: Sensitivity
    compartments: string[]
    projectIds: string[]
  }
  expectedVersion: number
  hash: string
  bytes: Uint8Array
}

export function buildOfficeSnapshotWrite(input: OfficeSnapshotWriteInput) {
  const { userId, artifact, expectedVersion, hash, bytes } = input
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
      expectedVersion >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError('expectedVersion must have a safe nonnegative next version')
  }
  if (typeof hash !== 'string' || hash.length !== 64 || !/^[0-9a-f]+$/i.test(hash)) {
    throw new TypeError('hash must be 64 hexadecimal characters')
  }
  if (typeof artifact.id !== 'string' || artifact.id.length !== 36 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(artifact.id)) {
    throw new TypeError('artifact.id must be a UUID')
  }
  const context: FilesContext = {
    userId,
    workspaceId: artifact.workspaceId,
    assistantKind: 'standard',
    clearance: artifact.sensitivity,
    writeSensitivity: artifact.sensitivity,
    writeCompartments: [...artifact.compartments],
    writeProjectIds: [...artifact.projectIds],
  }
  return {
    context,
    request: {
      path: `/office/anchors/${artifact.id}/${expectedVersion + 1}-${hash}.json`,
      bytes,
      mime: 'application/json',
      sensitivity: artifact.sensitivity,
    },
  }
}
