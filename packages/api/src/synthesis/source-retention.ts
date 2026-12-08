/** Keep independently governed findings out of native synthesis sinks. [COMP:api/synthesize] */
import type { PoolClient } from 'pg'
import { SourceProtocolError } from '@use-brian/brian-app/connector'
import type { ScopeSource } from '@use-brian/agent-runtime/security/derived-scope.js'
import { readExternalSourceAncestors } from '../application-platform/external-source-ancestry.js'
import { readPersistentSessionContextAncestors } from '../db/session-context-ancestry.js'

export async function assertSynthesisSourceRetention(workspaceId: string, sources: readonly ScopeSource[], client?: Pick<PoolClient, 'query'>): Promise<void> {
  const roots = [...sources, ...await readPersistentSessionContextAncestors(workspaceId, sources, client)]
  if (roots.some(source => source.resourceKind === 'external_source') || (await readExternalSourceAncestors(workspaceId, roots, client)).length) {
    throw new SourceProtocolError('source_access_denied')
  }
}
