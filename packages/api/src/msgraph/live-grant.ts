import { packMsGraphTokens, unpackMsGraphTokens, type MsGraphTokens, type MsGraphTokenStore } from './token.js'

/** A live tool can outlast the grant that created it. Bind each request to its
 * original full-access account, then fence any rotation with the raw predecessor. */
export function createLiveMsGraphTokenStore(
  initial: string,
  read: () => Promise<string | null>,
  rotate: (previous: string, next: string) => Promise<boolean>,
  changed: () => Error = () => new Error('Microsoft Teams connection changed. Reload the connector.'),
): MsGraphTokenStore {
  const original = unpackMsGraphTokens(initial)
  let legacyRefresh = original?.refreshToken
  const predecessors = new WeakMap<MsGraphTokens, string>()
  return {
    async getTokens() {
      const blob = await read()
      const tokens = blob && unpackMsGraphTokens(blob)
      if (!original || original.chatOnly || !tokens || tokens.chatOnly
        || tokens.tenantId !== original.tenantId || tokens.objectId !== original.objectId
        || tokens.appClientId !== original.appClientId
        || ((!original.objectId || !original.tenantId) && tokens.refreshToken !== legacyRefresh)) throw changed()
      predecessors.set(tokens, blob)
      return tokens
    },
    async verifyRefreshFailure(current) {
      if (await read() !== predecessors.get(current)) throw changed()
    },
    async persistTokens(next, current) {
      const previous = predecessors.get(current)
      if (!previous || !await rotate(previous, packMsGraphTokens(next))) throw changed()
      legacyRefresh = next.refreshToken
    },
  }
}
