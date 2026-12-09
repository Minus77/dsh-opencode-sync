import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isRegionError,
  regionErrorText,
  rewriteRegionErrorEvent,
} from '../lib/region-error.js'

const REGION_MESSAGE = 'opencode-go API error (403): '
  + '{"type":"RegionError","message":"This model is not available in your country"}'

test('recognizes the gateway region rejection wording', () => {
  assert.equal(isRegionError(REGION_MESSAGE), true)
  assert.equal(isRegionError('This model is not available in your country'), true)
  assert.equal(isRegionError('opencode-go API error (403): {"type":"AuthError"}'), false)
  assert.equal(isRegionError(undefined), false)
})

test('replacement text names the real cause and keeps the key out of it', () => {
  const text = regionErrorText('muse-ember-1.1-free', REGION_MESSAGE)
  assert.match(text, /muse-ember-1\.1-free/)
  assert.match(text, /地区不可用/)
  assert.match(text, /不是 API Key 无效/)
  // The adapter classifies 401/403 as AUTH; the replacement must not repeat one.
  assert.doesNotMatch(text, /\b40[13]\b/)
})

test('rewrites only the errorMessage of a region terminal event', () => {
  const event = {
    type: 'error',
    reason: 'error',
    error: {
      role: 'assistant',
      provider: 'opencode-go',
      model: 'muse-ember-1.1-free',
      stopReason: 'error',
      errorMessage: REGION_MESSAGE,
    },
  }
  const rewritten = rewriteRegionErrorEvent(event, 'muse-ember-1.1-free')
  assert.notEqual(rewritten, event)
  assert.equal(rewritten.error.model, 'muse-ember-1.1-free')
  assert.equal(rewritten.error.stopReason, 'error')
  assert.match(rewritten.error.errorMessage, /地区不可用/)
  // The input is not mutated: a replay keeps the provider's original wording.
  assert.equal(event.error.errorMessage, REGION_MESSAGE)
})

test('leaves unrelated and malformed events alone', () => {
  const text = { type: 'text', text: 'hi' }
  assert.equal(rewriteRegionErrorEvent(text, 'x'), text)
  const normal = { type: 'error', error: { errorMessage: 'opencode-go API error (500): boom' } }
  assert.equal(rewriteRegionErrorEvent(normal, 'x'), normal)
  assert.equal(rewriteRegionErrorEvent(null, 'x'), null)
  assert.equal(rewriteRegionErrorEvent({ type: 'error' }, 'x').type, 'error')
})
