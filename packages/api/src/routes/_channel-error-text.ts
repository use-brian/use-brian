import { SourceProtocolError } from '@use-brian/brian-app/connector'
import { isDeliveryAudienceUnverifiedError } from '../context-scope/delivery-authority.js'
import { CONTEXT_VERIFICATION_UNAVAILABLE_MESSAGE, deliveryVerificationReadFailure, isAudienceCheckoutUnavailable } from '../context-scope/delivery-failure.js'
import { isAuthorityChangedError } from '../context-scope/authority-lease.js'
import { CHECK_TURN_ACTION_OUTCOME } from './chat-provider-error.js'

/**
 * A channel turn never carries an explicit `custom:<id>` selection, so it
 * reaches a custom endpoint through the workspace's TIER ROUTE - and a tier
 * route captures every built-in model in the picker too. "Use the web app to
 * choose a built-in model", the wording this constant carried until
 * 2026-08-19, therefore sent the user somewhere that refuses the same image
 * for the same reason. Name the setting that actually lifts the restriction.
 *
 * Since the same day this sentence is also RARE: a tier-routed turn whose
 * endpoint cannot read images is served by a built-in model instead (see
 * `CUSTOM_MODEL_IMAGE_FALLBACK_NOTICE`). It survives for the one case with
 * nowhere to fall back to - a deployment whose only configured model is the
 * endpoint itself - so it must not promise a built-in that does not exist.
 */
export const CUSTOM_MODEL_IMAGE_REJECTION =
  'This workspace routes its models to an endpoint that cannot read images, and no built-in model is configured to answer instead. Send the message without the image, or point this tier at a model that reads images in Settings > Models.'

/**
 * Said when the fallback DID happen: the endpoint could not read the image,
 * so a built-in model answered this one turn.
 *
 * It exists because byo-llm-key.md forbids a SILENT fallback, not a fallback:
 * moving a turn to a provider the workspace admin did not choose is only
 * acceptable while the person reading the answer can see that it happened.
 * Delete this sentence and the fallback becomes the thing the spec forbids.
 */
export const CUSTOM_MODEL_IMAGE_FALLBACK_NOTICE =
  'This workspace routes its models to an endpoint that cannot read images, so a built-in Brian model answered this message.'

/**
 * Said when a custom endpoint FAILED and a built-in model answered instead
 * (migration 491's per-connection opt-in). Sibling of the image notice above
 * and it exists for the same reason: byo-llm-key.md forbids a SILENT
 * fallback, not a fallback.
 *
 * It differs from the image case in what it tells the reader to DO. An image
 * refusal is a permanent capability limit, so its wording points at Settings.
 * This one reports a transient outage the admin has already pre-authorised
 * Brian to route around, so it stays short: the person reading it needs to
 * know the answer came from a different model (it may not match the
 * endpoint's usual voice or knowledge), not to go change a setting. Naming
 * the endpoint or the upstream error here would leak connection detail into
 * a room whose members are not necessarily workspace admins; the operator
 * detail lives in the log line and the `custom_llm_endpoint_fallback` event.
 */
export const CUSTOM_MODEL_QUOTA_FALLBACK_NOTICE =
  'The subscription quota ran out. This turn used the workspace’s backup endpoint, which may incur API charges.'

export const CUSTOM_MODEL_ENDPOINT_FALLBACK_NOTICE =
  'This workspace routes its models to a custom endpoint that failed on this message, so a built-in Brian model answered instead.'

/**
 * Safe refusal for an immutable channel session whose Team or Project is no
 * longer selectable. It deliberately names no context id or inaccessible
 * metadata; the typed server error remains available to API callers while a
 * person in a messaging channel gets an actionable recovery path.
 */
export const CONTEXT_NOT_AVAILABLE_MESSAGE =
  "This chat's Team or Project context is no longer available. Ask a workspace admin to restore it, or start a new chat in an available context."

const DELIVERY_AUDIENCE_NOTICE =
  `I can't show the result in this chat. ${CHECK_TURN_ACTION_OUTCOME}`

export const CHANNEL_INCOMPLETE_TURN_NOTICE =
  `I could not finish this reply. ${CHECK_TURN_ACTION_OUTCOME}`

/** One source refusal sentence for web and channel responses. */
export function sourceProtocolErrorText(error: SourceProtocolError, operationMayHaveExecuted: boolean): string {
  const message = error.code === 'source_access_denied'
    ? 'This chat does not have access to the source needed for this reply.'
    : 'Could not verify the source needed for this reply.'
  return operationMayHaveExecuted ? `${message} ${CHECK_TURN_ACTION_OUTCOME}` : message
}

/** The reply failed after the original turn entered an operation that may mutate state. */
export class ChannelTurnIncompleteError extends Error {
  constructor() {
    super(CHANNEL_INCOMPLETE_TURN_NOTICE)
    this.name = 'ChannelTurnIncompleteError'
  }
}

const WORKSPACE_PLAN_REQUIRED_NOTICE =
  'This workspace has no active Use Brian plan. The workspace owner can pick a plan at usebrian.ai/plans, or self-host the open-source version.'

/** Raised by Brian's workspace budget gate when a hosted plan is required. */
export class ChannelPlanRequiredError extends Error {
  constructor() {
    super(WORKSPACE_PLAN_REQUIRED_NOTICE)
    this.name = 'ChannelPlanRequiredError'
  }
}

/** Maps server-owned channel outcomes to fixed text. Budget downgrades use `onDowngraded`. */
export function channelUserErrorText(
  err: Error,
  fallback = 'Something went wrong. Please try again.',
): string {
  if (err instanceof SourceProtocolError) {
    return sourceProtocolErrorText(err, err.code === 'source_effect_uncertain'
      || 'operationMayHaveExecuted' in err && err.operationMayHaveExecuted === true)
  }
  if (deliveryVerificationReadFailure(err)
    || isDeliveryAudienceUnverifiedError(err) && isAudienceCheckoutUnavailable(err)) {
    return `${CONTEXT_VERIFICATION_UNAVAILABLE_MESSAGE} ${CHECK_TURN_ACTION_OUTCOME}`
  }
  if (isAuthorityChangedError(err) || isDeliveryAudienceUnverifiedError(err)) return DELIVERY_AUDIENCE_NOTICE
  if (err instanceof ChannelTurnIncompleteError) return CHANNEL_INCOMPLETE_TURN_NOTICE
  if (err instanceof ChannelPlanRequiredError) return WORKSPACE_PLAN_REQUIRED_NOTICE
  if (err.message === CUSTOM_MODEL_IMAGE_REJECTION) return CUSTOM_MODEL_IMAGE_REJECTION
  if (err.message === CONTEXT_NOT_AVAILABLE_MESSAGE) return CONTEXT_NOT_AVAILABLE_MESSAGE
  return fallback
}
