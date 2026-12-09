/**
 * Pure helpers that merge the OpenCode Go gateway's live model listing with
 * pi-ai's installed catalog snapshot.
 *
 * This module must stay dependency-free so it can be exercised outside the
 * harness; the plugin entry (index.js) supplies the pi-ai objects.
 *
 * Merge policy, per live chat entry, in live order:
 *   1. The id exists in the installed catalog -> reuse that catalog Model
 *      object verbatim (protocol, endpoint, compat, thinking map, cost all
 *      keep their curated values).
 *   2. Otherwise build a Model object from the entry's own metadata:
 *      wire protocol from `recommended_api`, endpoint from the protocol's
 *      `base_url` (the Anthropic SDK appends `/v1` itself, so a trailing
 *      `/v1` is stripped), capacities from `limit`, modalities from
 *      `modalities.input`, reasoning levels from `capabilities.reasoning`,
 *      compat mirroring the patterns the installed catalog uses per protocol,
 *      and cost from the published per-million prices.
 *   3. Installed-catalog ids the live listing no longer advertises are
 *      appended when `keepShipped` is enabled (the default), so a model the
 *      picker already offered never disappears underneath a running task.
 *
 * Entries whose `recommended_api` maps to no known protocol are skipped and
 * reported, never fatal: one unrecognized upstream addition must not take
 * the whole route down.
 */

/** Gateway `recommended_api` value -> pi-ai wire protocol. */
export const PROTOCOL_OF = {
  'chat-completions': 'openai-completions',
  responses: 'openai-responses',
  messages: 'anthropic-messages',
  interactions: 'google-generative-ai',
  'generate-content': 'google-generative-ai',
}

/** Fallback endpoints per protocol, used when the entry publishes none. */
export const DEFAULT_BASE_URLS = {
  'openai-completions': 'https://opencode.ai/inference/go/openai/v1',
  'openai-responses': 'https://opencode.ai/inference/go/openai/v1',
  'anthropic-messages': 'https://opencode.ai/inference/go/anthropic',
  'google-generative-ai': 'https://opencode.ai/inference/go/google/v1beta',
}

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const numberOr = (value, fallback) =>
  (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback)

const positiveInt = (value, fallback) =>
  (Number.isInteger(value) && value > 0 ? value : fallback)

/** Endpoint for one protocol, preferring the entry's own published base URL. */
function baseUrlOf(entry, piApi) {
  const block = (entry.api ?? {})[entry.recommended_api] ?? Object.values(entry.api ?? {})[0]
  let url = DEFAULT_BASE_URLS[piApi]
  if (typeof block?.base_url === 'string' && block.base_url.length > 0) {
    url = block.base_url
    // The Anthropic SDK appends `/v1/messages` itself; the gateway publishes
    // the API root with a trailing `/v1`, so normalize it away.
    if (piApi === 'anthropic-messages' && url.endsWith('/v1')) url = url.slice(0, -3)
  }
  return url
}

/** pi-ai thinkingLevelMap from the gateway's effort vocabulary. */
function thinkingLevelMapOf(reasoning) {
  const efforts = Array.isArray(reasoning.effort) ? reasoning.effort : undefined
  if (efforts === undefined) {
    // Reasoning is supported but no levels are published: offer the base
    // ladder with identity spellings, the vocabulary every OpenAI-compatible
    // reasoning endpoint accepts.
    return { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null }
  }
  const map = {}
  for (const level of THINKING_LEVELS) map[level] = null
  for (const effort of efforts) {
    if (effort === 'none') map.off = 'none'
    else if (THINKING_LEVELS.includes(effort)) map[effort] = String(effort)
  }
  return map
}

/** Modality list in pi-ai vocabulary from the gateway's MIME-type list. */
function inputOf(entry) {
  const inputs = Array.isArray(entry.modalities?.input) ? entry.modalities.input : ['text']
  return inputs.some((m) => String(m).startsWith('image')) ? ['text', 'image'] : ['text']
}

/** Cost per million tokens in pi-ai's Model.cost shape. */
function costOf(entry) {
  const text = entry.cost?.text
  return {
    input: numberOr(text?.input?.price, 0),
    output: numberOr(text?.output?.price, 0),
    cacheRead: numberOr(text?.input?.cache?.read, 0),
    cacheWrite: 0,
  }
}

/** Compat block mirroring the installed catalog's per-protocol patterns. */
function compatOf(entry, piApi) {
  const capabilities = entry.capabilities ?? {}
  if (piApi === 'openai-completions') {
    const compat = {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsStrictMode: capabilities.structured_output === true,
      maxTokensField: 'max_tokens',
    }
    if (capabilities.system_updates === true) {
      compat.supportsMidConvoSystemMessages = true
      compat.supportsMidConvoToolAdditions = true
    }
    return compat
  }
  if (piApi === 'openai-responses') return { sessionAffinityFormat: 'openai-nosession' }
  return undefined
}

/** One live entry -> one pi-ai Model object, or undefined when unusable. */
function liveModelOf(entry, piApi, provider) {
  const id = entry?.id
  if (typeof id !== 'string' || id.length === 0) return undefined
  const reasoning = entry.capabilities?.reasoning
  const thinks = reasoning?.supported === true
  const model = {
    id,
    name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : id,
    api: piApi,
    provider,
    baseUrl: baseUrlOf(entry, piApi),
    input: inputOf(entry),
    cost: costOf(entry),
    contextWindow: positiveInt(entry.limit?.context, 1_000_000),
    maxTokens: positiveInt(entry.limit?.output, 131_072),
    type: 'chat',
  }
  if (thinks) {
    model.reasoning = true
    model.thinkingLevelMap = thinkingLevelMapOf(reasoning)
  } else {
    model.reasoning = false
  }
  const compat = compatOf(entry, piApi)
  if (compat !== undefined) model.compat = compat
  return model
}

/**
 * Merge a live listing with the installed catalog.
 *
 * @param shippedById - Map of installed-catalog Model objects by id.
 * @param live - the gateway's `data` array from GET /models.
 * @param knownApis - Set of wire protocols the serving provider dispatches.
 * @param provider - route key stamped onto newly built models.
 * @param options - `keepShipped: false` mirrors the gateway exactly and drops
 *   installed-catalog ids the listing omits; the default keeps them.
 * @returns `{ models, skipped }` — merged list in live order (then retained
 *   installed-catalog ids), plus live ids that could not be served and why.
 */
export function buildModelList(shippedById, live, knownApis, provider, options = {}) {
  const keepShipped = options.keepShipped !== false
  const models = []
  const seen = new Set()
  const skipped = []
  for (const entry of Array.isArray(live) ? live : []) {
    if ((entry?.type ?? 'chat') !== 'chat') continue
    const id = entry?.id
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
    const shipped = shippedById.get(id)
    if (shipped !== undefined) {
      models.push(shipped)
      seen.add(id)
      continue
    }
    const piApi = PROTOCOL_OF[entry.recommended_api]
    if (piApi === undefined || !knownApis.has(piApi)) {
      skipped.push(`${id}: protocol "${String(entry.recommended_api)}" is not served by this provider`)
      continue
    }
    const model = liveModelOf(entry, piApi, provider)
    if (model === undefined) continue
    models.push(model)
    seen.add(id)
  }
  if (keepShipped) {
    for (const [id, model] of shippedById) {
      if (seen.has(id)) continue
      models.push(model)
      seen.add(id)
    }
  }
  return { models, skipped }
}

/** Chat-model ids of a live listing, for change detection and logging. */
export function liveChatIds(live) {
  const ids = []
  for (const entry of Array.isArray(live) ? live : []) {
    if ((entry?.type ?? 'chat') !== 'chat') continue
    if (typeof entry?.id === 'string' && entry.id.length > 0) ids.push(entry.id)
  }
  return ids
}
