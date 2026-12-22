import { describe, expect, it } from 'vitest'
import { SourceProtocolError } from '@use-brian/brian-app/connector'
import { DeliveryAudienceUnverifiedError } from '../../context-scope/delivery-authority.js'
import { AuthorityChangedError } from '../../context-scope/authority-lease.js'
import {
  ChannelPlanRequiredError,
  CONTEXT_NOT_AVAILABLE_MESSAGE,
  CUSTOM_MODEL_IMAGE_REJECTION,
  channelUserErrorText,
  createFallbackNotices,
} from '../_channel-error-text.js'

describe('[COMP:api/channel-error-text] channel sendError text', () => {
  it('announces each serving destination once without exposing profile identifiers', () => {
    const state: import('../../custom-llm-runtime.js').ProfileFallbackState = {}
    const take = createFallbackNotices(state)
    expect(take()).toEqual([])
    state.customProfileId = 'private-id'
    const custom = take()
    expect(custom.map(n => n.code)).toEqual(['custom_model_quota_fallback'])
    expect(custom[0].message).not.toContain('private-id')
    expect(take()).toEqual([])
    state.deployment = { reason: 'http_status', status: 503, model: 'fixture' }
    expect(take().map(n => n.code)).toEqual(['custom_model_endpoint_fallback'])
    expect(take()).toEqual([])
  })

  it.each([false, true])('uses the fixed access notice when authority changes (possible effects: %s)', possibleEffects => {
    const error = new AuthorityChangedError(possibleEffects)
    error.message = 'PRIVATE provider payload; usage limit'
    error.cause = new Error('PRIVATE connector configuration')
    expect(channelUserErrorText(error, 'Please retry')).toBe(channelUserErrorText(new DeliveryAudienceUnverifiedError()))
    expect(channelUserErrorText(error)).not.toMatch(/PRIVATE|usage limit|Please retry/)
  })

  it('does not classify an arbitrary vendor error by its authority-looking name', () => {
    const error = new Error('Vendor failure')
    error.name = 'AuthorityChangedError'
    expect(channelUserErrorText(error)).toBe('Something went wrong. Please try again.')
  })

  it.each([
    ['source_access_denied', 'This chat does not have access to the source needed for this reply.'],
    ['source_unavailable', 'Could not verify the source needed for this reply.'],
    ['source_protocol_invalid', 'Could not verify the source needed for this reply.'],
    ['source_effect_uncertain', 'Could not verify the source needed for this reply. If you asked me to take an action, check whether it went through before asking again.'],
  ] as const)('uses a truthful source refusal for %s before generic authority copy', (code, expected) => {
    const error = Object.assign(new SourceProtocolError(code), { reason: 'authority_changed', message: 'PRIVATE source payload' })
    expect(channelUserErrorText(error)).toBe(expected)
  })

  it('explains a delivery refusal and asks users to check saved changes before repeating a request', () => {
    const error = new DeliveryAudienceUnverifiedError(undefined, 'source_held')
    const text = channelUserErrorText(error)
    expect(text).toBe("I can't show the result in this chat. If you asked me to take an action, check whether it went through before asking again.")
    expect(text).not.toContain('Please try again')
  })

  it.each(['source_held', 'verification_error', 'member_not_found'] as const)(
    'keeps %s and private runtime details out of the access notice', (diagnostic) => {
      const error = new DeliveryAudienceUnverifiedError('evidence_exceeds_audience', diagnostic)
      error.message = 'Private fixture source at restricted.example with record 00000000-0000-0000-0000-000000000001; usage limit'
      const text = channelUserErrorText(error, 'Channel-specific retry advice')
      expect(text).toContain('show the result in this chat')
      expect(text).toContain('check whether it went through')
      expect(text).not.toMatch(/source_held|verification_error|member_not_found|evidence_exceeds_audience|restricted\.example|00000000|usage limit|Channel-specific/)
    },
  )

  it('keeps a failed recipient-proof checkout distinct from an access denial on messaging channels', () => {
    const checkout = new DeliveryAudienceUnverifiedError(undefined, 'verification_error', { verificationPhase: 'pool_checkout' })
    expect(channelUserErrorText(checkout)).toMatch(/^We couldn’t finish checking the context for this reply\./)
    expect(channelUserErrorText(new DeliveryAudienceUnverifiedError(undefined, 'clearance', checkout)))
      .toContain("I can't show the result in this chat")
  })

  it('does not classify arbitrary vendor wording as a typed audience refusal', () => {
    const error = new Error('The current destination is not authorized for this response.')
    error.name = 'DeliveryAudienceUnverifiedError'
    expect(channelUserErrorText(error)).toBe('Something went wrong. Please try again.')
  })

  it('surfaces the custom-model inline-image refusal verbatim', () => {
    expect(channelUserErrorText(new Error(CUSTOM_MODEL_IMAGE_REJECTION)))
      .toBe(CUSTOM_MODEL_IMAGE_REJECTION)
  })

  it('keeps near-miss vendor wording out of the reply (exact match only)', () => {
    const nearMiss = new Error(
      'Custom model endpoints currently support text and tools only. Upstream vendor detail that must stay private.',
    )
    expect(channelUserErrorText(nearMiss)).toBe('Something went wrong. Please try again.')
  })

  it.each([
    'You have reached your usage limit for today.',
    'Private fixture details for restricted.example; usage limit',
  ])('uses fallback copy for untrusted usage-limit wording: %s', (message) => {
    const error = new Error(message)
    error.name = 'ChannelPlanRequiredError'
    expect(channelUserErrorText(error)).toBe('Something went wrong. Please try again.')
  })

  it('renders the server-owned billing notice even when the error has diagnostic text', () => {
    const error = new ChannelPlanRequiredError()
    error.message = 'Private fixture details for restricted.example; usage limit'
    error.cause = new Error('Private billing diagnostic')
    expect(channelUserErrorText(error, 'Channel-specific fallback'))
      .toBe('This workspace has no active Use Brian plan. The workspace owner can pick a plan at usebrian.ai/plans, or self-host the open-source version.')
  })

  it('surfaces the safe context-not-available recovery without context metadata', () => {
    expect(channelUserErrorText(new Error(CONTEXT_NOT_AVAILABLE_MESSAGE)))
      .toBe(CONTEXT_NOT_AVAILABLE_MESSAGE)
    expect(CONTEXT_NOT_AVAILABLE_MESSAGE).not.toMatch(/[0-9a-f]{8}-[0-9a-f-]{27,}/i)
  })

  it('replaces arbitrary provider/runtime errors with the generic retry line', () => {
    expect(channelUserErrorText(new Error('Stream idle for 90000ms (no deliverable chunk — prefill window)')))
      .toBe('Something went wrong. Please try again.')
  })

  it('honours a channel-specific fallback', () => {
    expect(channelUserErrorText(new Error('boom'), 'Something went wrong while handling your email. Please try again.'))
      .toBe('Something went wrong while handling your email. Please try again.')
  })
})
