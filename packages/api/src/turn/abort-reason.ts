/** Pure turn cancellation identity, shared without loading lease/database owners.
 * Keep these classes canonical so every runner recognizes the same Stop and
 * lease-loss reasons. [COMP:api/turn-kernel] */
export class TurnLeaseLostError extends Error {
  readonly code='turn_lease_lost'
  readonly reason='ownership_lost'
  readonly retrySafe=false
  constructor(){super('The original turn no longer owns its lease.');this.name='TurnLeaseLostError'}
}
export class TurnStoppedError extends Error {
  readonly code='turn_stopped'
  readonly reason='stopped_by_user'
  constructor(){super('The original turn was stopped.');this.name='TurnStoppedError'}
}
export function turnAbortKind(signal:AbortSignal):'stop'|'lease_lost'|'abort'|null {
  if(!signal.aborted)return null
  if(signal.reason instanceof TurnLeaseLostError)return 'lease_lost'
  if(signal.reason instanceof TurnStoppedError)return 'stop'
  return 'abort'
}
