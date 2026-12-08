/**
 * Owns the `opencode-go` LLM route with a model catalog synced live from the
 * OpenCode Go gateway (https://opencode.ai/docs/console/go/).
 *
 * Why a dedicated plugin: the shipped pi-ai catalog is a build-time snapshot,
 * and the llm-pi-ai configuration schema cannot express a mixed-protocol
 * route whose new models each carry their own wire protocol. This plugin
 * reuses pi-ai's own OpenCode Go provider (auth, the four protocol streams
 * with their session-header wrapper) and replaces only its model list,
 * rebuilt from GET /inference/go/v1/models:
 *
 *   - ids the installed catalog still describes keep their curated objects;
 *   - ids only the live listing knows are built from the listing's own
 *     protocol, endpoint, capacity, reasoning, and pricing metadata;
 *   - ids the gateway dropped disappear from the route.
 *
 * Resilience, because a boot-time sync is not enough:
 *   - the credential seam is resolved per attempt, so a first attempt that
 *     runs before the credentials service is ready retries instead of
 *     sticking with the stale snapshot;
 *   - failures retry on a backoff ladder (2s … 15min) rather than waiting for
 *     the next periodic tick; a transient network or TLS failure therefore
 *     costs seconds, not hours;
 *   - the last successful listing is cached on disk, so an offline boot shows
 *     the real upstream catalog instead of the 2026-10 snapshot;
 *   - every attempt writes ~/.cache/dsh-opencode-sync/status.json, which is
 *     what makes "why is my list wrong" answerable after the fact.
 *
 * Take-over contract: llm-pi-ai's user config must not declare an
 * `opencode-go` route (its profile would race this registration with
 * DUPLICATE_ADAPTER). Leave that plugin's providers empty in the profile.
 *
 * @module dsh-opencode-sync
 */
import { assertUsableApiKey, LlmError, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { opencodeGoProvider } from '@earendil-works/pi-ai/providers/opencode-go'
import z from '@deepseek-ai/schemastery'
import { buildModelList, liveChatIds } from './lib/models.js'
import { readCache, writeCache, writeStatus } from './lib/store.js'

export const name = 'opencode-go-sync'

export const inject = ['llm']

export const Config = z.object({
  /** Credential reference resolved per request and for each refresh. */
  apiKeyEnv: z.string().default('OPENCODE_GO_API_KEY'),
  /** Picker group label; the route key itself stays `opencode-go`. */
  displayName: z.string().default('OpenCode Go'),
  /** Live listing endpoint the catalog syncs from. */
  modelsUrl: z.string().default('https://opencode.ai/inference/go/v1/models'),
  /** Hours between refreshes after a successful sync; 0 refreshes once. */
  refreshHours: z.number().default(1),
  /** Total fetch attempts per sync before waiting for the next tick. */
  attempts: z.number().default(3),
})

const ROUTE = 'opencode-go'

/** Delays before successive retries when a sync attempt fails. */
const RETRY_LADDER_MS = [2_000, 5_000, 15_000, 45_000, 120_000, 300_000, 900_000]

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

export function apply(ctx, config) {
  const apiKeyEnv = config.apiKeyEnv
  const displayName = config.displayName
  const modelsUrl = config.modelsUrl
  const refreshMs = Math.max(Number(config.refreshHours) || 0, 0) * 3_600_000
  const attemptLimit = Math.max(Number(config.attempts) || 1, 1)

  // The shipped provider contributes auth and the four protocol streams
  // (each wrapped with the gateway's required session header); only its
  // model list is replaced. This mirrors llm-pi-ai's reuseCatalogProvider:
  // the thin provider serves the merged list while every request dispatches
  // through the shipped provider, so per-model protocols and the session
  // header keep working for newly built models too.
  const shipped = opencodeGoProvider()
  const shippedModels = shipped.getModels()
  const shippedById = new Map(shippedModels.map((model) => [model.id, model]))
  const knownApis = new Set(shippedModels.map((model) => model.api))
  const providerOf = (models) => ({
    id: ROUTE,
    name: displayName,
    auth: shipped.auth,
    getModels: () => models,
    stream: (model, context, options) => shipped.stream(model, context, options),
    streamSimple: (model, context, options) => shipped.streamSimple(model, context, options),
  })

  const makeProfile = (piProvider) => ({
    provider: ROUTE,
    displayName,
    apiKeyEnv,
    headers: {},
    streamIdleTimeoutMs: 300_000,
    maxRequestImageBytes: 20 * 1024 * 1024,
    maxRequestImages: 50,
    imageOffloadCountQuantum: 10,
    requestImagePixelBudget: 2048 * 2048,
    requestImageMaxBytes: 1024 * 1024,
    modelErrors: new Map(),
    configuredMaxTokens: new Map(),
    piProvider,
  })

  // Serve the best catalog available right now: the cached live listing when
  // one exists, else the installed snapshot. Either way the first sync
  // replaces it as soon as the gateway answers.
  let currentIds = []
  let source = 'shipped'
  console.log('[opencode-go-sync] module loaded (v1.1)')
  writeStatus({
    bootedAt: new Date().toISOString(),
    version: '1.1.0',
    phase: 'module-loaded',
  })

  const applyCatalog = (models, ids, nextSource) => {
    profilesMap = new Map([[ROUTE, makeProfile(providerOf(models))]])
    currentIds = ids
    source = nextSource
  }

  let profilesMap
  const cached = readCache()
  if (cached !== undefined) {
    const { models, skipped } = buildModelList(shippedById, cached, knownApis, ROUTE)
    if (models.length > 0) {
      applyCatalog(models, liveChatIds(cached), 'cache')
      for (const reason of skipped) ctx.logger.debug(`${name}: cached listing skipped ${reason}`)
    }
  }
  if (profilesMap === undefined) {
    applyCatalog([...shippedModels], shippedModels.map((model) => model.id), 'shipped')
  }

  const profiles = () => profilesMap

  const resolveApiKey = async (provider) => {
    const credentials = ctx.get('credentials')
    const hit = credentials !== undefined
      ? (await credentials.resolve(apiKeyEnv))?.value
      : launchEnvironmentOf(ctx).get(apiKeyEnv)?.value
    if (typeof hit === 'string' && hit.length > 0) {
      return assertUsableApiKey(hit, name, apiKeyEnv)
    }
    throw new LlmError(
      `${name}: no credential for route "${provider}"; ${apiKeyEnv} is not set — store it through`
      + ' the credentials service or export it, or change the plugin\'s apiKeyEnv',
      'MISSING_CREDENTIAL',
    )
  }

  const adapter = new PiAiAdapter({
    profiles,
    resolveApiKey,
    // Request-level apiKey always authenticates this route; the empty
    // injection falls back to pi-ai's in-memory defaults, which only matter
    // for provider-native logins this route never uses.
    auth: { credentials: undefined, authContext: undefined },
    prepareHeaders: (request, headers) => headers,
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments,
      (hostPath) => ctx.get('fs')?.processPathFromHostPath(hostPath),
      ref,
    ),
    onReplayDegrade: ({ provider, model, reason }) => {
      ctx.logger.warn(`${name}: unusable replay state on ${provider}/${model} (${reason})`)
    },
    onThinkingOmitted: ({ provider, model, count }) => {
      ctx.logger.debug(`${name}: omitted stale thinking from ${count} message(s) on ${provider}/${model}`)
    },
  })

  const registration = ctx.llm.registerAdapter([ROUTE], adapter)
  ctx.effect(() => () => registration.dispose(), `${name}: route registration`)

  /** One gateway round trip; returns the listing or throws. */
  const fetchListing = async () => {
    const key = await resolveApiKey(ROUTE)
    const response = await fetch(modelsUrl, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'User-Agent': 'dsh-opencode-sync/1.1 (DeepSeek Harness plugin)',
      },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${modelsUrl}`)
    const body = await response.json()
    const listing = Array.isArray(body?.data) ? body.data : (Array.isArray(body?.models) ? body.models : undefined)
    if (listing === undefined) throw new Error('listing reply carried no data array')
    if (liveChatIds(listing).length === 0) throw new Error('listing returned no chat models')
    return listing
  }

  /**
   * Try the gateway up to `attemptLimit` times. Any failure keeps the current
   * catalog serving and records why.
   * @returns true when a listing was applied.
   */
  const syncOnce = async (reason) => {
    let lastError
    for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
      try {
        const listing = await fetchListing()
        const { models, skipped } = buildModelList(shippedById, listing, knownApis, ROUTE)
        if (models.length === 0) throw new Error('listing produced no serviceable models')
        for (const why of skipped) ctx.logger.warn(`${name}: skipped ${why}`)
        const ids = liveChatIds(listing)
        const added = ids.filter((id) => !currentIds.includes(id))
        const removed = currentIds.filter((id) => !ids.includes(id))
        applyCatalog(models, ids, 'live')
        writeCache(listing)
        writeStatus({
          bootedAt: bootedAt,
          version: '1.1.0',
          lastAttemptAt: new Date().toISOString(),
          lastSuccessAt: new Date().toISOString(),
          ok: true,
          reason,
          attempt,
          source: 'live',
          modelCount: models.length,
          added,
          removed,
          skipped,
          modelsUrl,
        })
        if (added.length > 0 || removed.length > 0 || source !== 'live') {
          try {
            ctx.emit('llm/models-updated', ROUTE)
          } catch (error) {
            ctx.logger.warn(`${name}: could not announce the new catalog (${String(error)})`)
          }
        }
        ctx.logger.info(
          `${name}: synced ${models.length} models (${reason})`
          + `${added.length === 0 ? '' : `; added ${added.join(', ')}`}`
          + `${removed.length === 0 ? '' : `; removed ${removed.join(', ')}`}`,
        )
        return true
      } catch (error) {
        lastError = error
        ctx.logger.warn(`${name}: sync attempt ${attempt}/${attemptLimit} failed (${error?.message ?? error})`)
        if (attempt < attemptLimit) await sleep(500 * attempt)
      }
    }
    writeStatus({
      bootedAt: bootedAt,
      version: '1.1.0',
      lastAttemptAt: new Date().toISOString(),
      lastSuccessAt: undefined,
      ok: false,
      reason,
      source,
      modelCount: profilesMap.get(ROUTE)?.piProvider?.getModels?.().length ?? null,
      error: String(lastError?.message ?? lastError),
      modelsUrl,
    })
    return false
  }

  const bootedAt = new Date().toISOString()
  let timer
  let failureStreak = 0
  const schedule = (ms) => {
    if (timer !== undefined) clearTimeout(timer)
    if (!Number.isFinite(ms) || ms <= 0) return
    timer = setTimeout(() => { void tick('periodic') }, ms)
  }
  const tick = async (reason) => {
    const ok = await syncOnce(reason)
    if (ok) {
      failureStreak = 0
      schedule(refreshMs)
      return
    }
    const delay = RETRY_LADDER_MS[Math.min(failureStreak, RETRY_LADDER_MS.length - 1)]
    failureStreak += 1
    ctx.logger.warn(`${name}: retrying the model sync in ${Math.round(delay / 1000)}s`)
    schedule(delay)
  }

  ctx.effect(() => () => { if (timer !== undefined) clearTimeout(timer) }, `${name}: sync timer`)
  void tick('boot')
}
