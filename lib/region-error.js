/**
 * Turn OpenCode's region rejection into an actionable error.
 *
 * The Go gateway answers a region-locked model with
 * `403 {"type":"RegionError","message":"This model is not available in your country"}`.
 * pi-ai renders that as `<provider> API error (403): …` and dsh-llm-pi-ai classifies
 * the leading `403` as `AUTH`, so the picker and the transcript show an
 * authentication failure even though the key is valid and the only fix is a
 * different model (or a network egress in an allowed region).
 *
 * Rewriting the terminal event's `errorMessage` before the adapter classifies it
 * keeps the diagnosis out of `AUTH` and tells the user what actually happened.
 *
 * @module dsh-opencode-sync/lib/region-error
 */

/** Wording shared by the gateway's region errors, matched case-insensitively. */
const REGION_ERROR = /\bRegion(?:al)?Error\b|not available in your (?:country|region)|model is not available in/i

/**
 * Whether a provider error message is a region rejection.
 * @param {unknown} message - provider error text.
 * @returns {boolean} true when the message names OpenCode's region rejection.
 */
export function isRegionError(message) {
  return typeof message === 'string' && REGION_ERROR.test(message)
}

/**
 * Strip the HTTP status from pi-ai's `<provider> API error (403): <body>` prefix.
 * The status is deliberately not carried into the replacement text: the adapter
 * classifies any leading or embedded 401/403 as `AUTH`, which is exactly the
 * misdiagnosis this module removes.
 * @param {string} message - original provider error text.
 * @returns {string} the provider's own wording, without status padding.
 */
function stripStatus(message) {
  return message
    .replace(/^\s*[^\s:]+ API error \(\d{3}\):\s*/i, '')
    .replace(/\(\s*(?:401|403)\s*\)\s*:?\s*/gi, '')
    .trim()
}

/**
 * Build the user-facing replacement message for a region-locked model.
 * @param {string} modelId - model id the request named.
 * @param {string} original - original provider error text.
 * @returns {string} actionable text explaining that the key is not the problem.
 */
export function regionErrorText(modelId, original) {
  const detail = stripStatus(String(original ?? '')).slice(0, 300)
  const suffix = detail === '' ? '' : `原始信息：${detail}`
  return `OpenCode Go：模型 "${modelId}" 在当前地区不可用（官方区域限制 RegionError）。`
    + '这不是 API Key 无效，请更换模型；确需该模型时请使用允许地区的网络出口。'
    + suffix
}

/**
 * Rewrite an OpenCode assistant-stream event when it carries a region error.
 *
 * pi-ai emits terminal failures as `{ type: 'error', error: AssistantMessage }`;
 * dsh-llm-pi-ai reads `error.errorMessage` and classifies it, so replacing that
 * field is enough and leaves every other event byte-identical.
 *
 * @param {unknown} event - one pi-ai assistant-message event.
 * @param {string} modelId - model id the request named.
 * @returns {unknown} the same event, or a shallow copy with the clearer message.
 */
export function rewriteRegionErrorEvent(event, modelId) {
  if (event === null || typeof event !== 'object' || event.type !== 'error') return event
  const payload = event.error
  if (payload === null || typeof payload !== 'object') return event
  const message = payload.errorMessage
  if (!isRegionError(message)) return event
  return { ...event, error: { ...payload, errorMessage: regionErrorText(modelId, message) } }
}
