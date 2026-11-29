/** One authoritative writer for REST commands and connected Office editors. */
import { OfficeArtifactSnapshotSchema, type OfficeCommand } from '@use-brian/office-model'
import type { OfficeLiveSnapshot } from '../db/office-live.js'
import { resolveDocSyncHttp, type DocGatewayOptions } from '../doc/doc-gateway.js'

export type OfficeCommandWrite = { userId: string; artifactId: string; expectedSeq: number; command: OfficeCommand }
export type OfficeOfflineCommandWrite = { userId: string; artifactId: string; expectedSeq: number; commands: OfficeCommand[] }
type CommandResult = OfficeLiveSnapshot | 'conflict' | null

async function appendCoordinatedOfficeWrite(
  input: OfficeCommandWrite | OfficeOfflineCommandWrite,
  fallback: () => Promise<CommandResult>,
  options: DocGatewayOptions = {},
): Promise<CommandResult> {
  const config = resolveDocSyncHttp(options)
  // An unavailable configured coordinator must not create a second SQL-only
  // writer. Only explicitly unconfigured deployments use the REST fallback.
  if (!config) return fallback()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  try {
    const response = await config.doFetch(`${config.httpBase}/internal/office/command`, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-doc-sync-secret': config.syncSecret },
      body: JSON.stringify(input), signal: controller.signal,
    })
    if (response.status === 409) return 'conflict'
    if (response.status === 403 || response.status === 404) return null
    if (!response.ok) throw new Error(`Office command coordination failed: HTTP ${response.status}`)
    const body: unknown = await response.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid Office command acknowledgement')
    const result = body as Record<string, unknown>
    const snapshot = OfficeArtifactSnapshotSchema.safeParse(result.snapshot)
    if (!snapshot.success || snapshot.data.artifactId !== input.artifactId ||
        !Number.isSafeInteger(result.seq) || (result.seq as number) < 1 ||
        !Number.isSafeInteger(result.baseVersion) || (result.baseVersion as number) < 0 ||
        typeof result.canonicalHash !== 'string' || !/^[a-f0-9]{64}$/.test(result.canonicalHash)) throw new Error('Invalid Office command acknowledgement')
    return { snapshot: snapshot.data, seq: result.seq as number, baseVersion: result.baseVersion as number, canonicalHash: result.canonicalHash }
  } finally { clearTimeout(timer) }
}

export function appendCoordinatedOfficeCommand(input: OfficeCommandWrite, fallback: (input: OfficeCommandWrite) => Promise<CommandResult>, options: DocGatewayOptions = {}): Promise<CommandResult> {
  return appendCoordinatedOfficeWrite(input, () => fallback(input), options)
}

export function appendCoordinatedOfficeOfflineCommands(input: OfficeOfflineCommandWrite, fallback: (input: OfficeOfflineCommandWrite) => Promise<CommandResult>, options: DocGatewayOptions = {}): Promise<CommandResult> {
  return appendCoordinatedOfficeWrite(input, () => fallback(input), options)
}
