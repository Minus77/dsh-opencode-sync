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
 *   - ids the gateway stopped advertising leave the route, unless
 *     `keepShippedModels` asks for a stable list that keeps them.
 *
 * Ownership hand-over, because a takeover must never orphan the route:
 *   - the profile's `llm-pi-ai` row may still declare `opencode-go`. In that
 *     case another adapter owns the route and `registerAdapter` would throw
 *     `DUPLICATE_ADAPTER`; this plugin treats that as a normal "not yet"
 *     state, keeps the existing route (and its models) serving, and claims
 *     the route automatically as soon as the owner releases it — no restart
 *     and no window in which the picker is empty;
 *   - every other registration failure is contained and retried instead of
 *     escaping into the loader, so a broken plugin cannot take the model list
 *     (or a running task) down with it.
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
 * @module dsh-opencode-sync
 */
import { assertUsableApiKey, LlmError, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { opencodeGoProvider } from '@earendil-works/pi-ai/providers/opencode-go'
import z from '@deepseek-ai/schemastery'
import { buildModelList, liveChatIds } from './lib/models.js'
import { isRegionError, regionErrorText, rewriteRegionErrorEvent } from './lib/region-error.js'
import { readCache, writeCache, writeStatus } from './lib/store.js'

export const name = 'opencode-go-sync'

export const inject = ['llm']

/** Plugin version, recorded in the status file and the log lines below. */
export const VERSION = '1.3.0'

/** Credential reference used when the plugin row configures none. */
const DEFAULT_API_KEY_ENV = 'OPENCODE_GO_API_KEY'

export const Config = z.object({
  /**
   * Credential reference resolved per request and for each refresh. Volatile so
   * the browser half can read the configured reference from the settings
   * document and offer the key there, without restarting the plugin.
   */
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_ENV).volatile(),
  /** Picker group label; the route key itself stays `opencode-go`. */
  displayName: z.string().default('OpenCode Go'),
  /** Live listing endpoint the catalog syncs from. */
  modelsUrl: z.string().default('https://opencode.ai/inference/go/v1/models'),
  /** Hours between refreshes after a successful sync; 0 refreshes once. */
  refreshHours: z.number().default(1),
  /** Total fetch attempts per sync before waiting for the next tick. */
  attempts: z.number().default(3),
  /**
   * Keep every model the installed pi-ai catalog describes even when the live
   * listing no longer advertises it. Off by default: the picker mirrors the
   * gateway, so retired models disappear. Turn it on when a stable list
   * matters more than an exact mirror.
   */
  keepShippedModels: z.boolean().default(false),
})

const ROUTE = 'opencode-go'

/** Delays before successive retries when a sync attempt fails. */
const RETRY_LADDER_MS = [2_000, 5_000, 15_000, 45_000, 120_000, 300_000, 900_000]

/** How often an unclaimed route is re-checked while its owner keeps it busy. */
const ROUTE_RETRY_MS = 10_000

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

export function apply(ctx, config) {
  // Volatile field: read it at use sites so a live edit reaches the next
  // request, and fall back to the default if a Host hands back a plain value.
  const readApiKeyEnv = () => {
    const field = config.apiKeyEnv
    const value = typeof field?.get === 'function' ? field.get() : field
    return typeof value === 'string' && value.length > 0 ? value : DEFAULT_API_KEY_ENV
  }
  const displayName = config.displayName
  // The plugin's own surface is the Models-page footer card, so the generic
  // auto-generated settings page for this namespace is suppressed.
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const modelsUrl = config.modelsUrl
  const refreshMs = Math.max(Number(config.refreshHours) || 0, 0) * 3_600_000
  const attemptLimit = Math.max(Number(config.attempts) || 1, 1)
  const keepShippedModels = config.keepShippedModels === true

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
  // OpenCode answers a region-locked model with `403 RegionError`; pi-ai renders
  // that as a leading 403 and the adapter classifies it as AUTH, so the UI blames
  // the API key. Rewrite the terminal event before that classification runs and
  // keep the original error as the cause for logs.
  const streamWithRegionGuidance = (run) => async function* (model, context, options) {
    try {
      for await (const event of await run.call(shipped, model, context, options)) {
        yield rewriteRegionErrorEvent(event, model.id)
      }
    } catch (error) {
      if (isRegionError(error?.message)) {
        const friendly = new Error(regionErrorText(model.id, error.message))
        friendly.cause = error
        throw friendly
      }
      throw error
    }
  }

  const providerOf = (models) => ({
    id: ROUTE,
    name: displayName,
    auth: shipped.auth,
    getModels: () => models,
    stream: streamWithRegionGuidance(shipped.stream),
    streamSimple: streamWithRegionGuidance(shipped.streamSimple),
  })

  const makeProfile = (piProvider) => ({
    provider: ROUTE,
    displayName,
    apiKeyEnv: readApiKeyEnv(),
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

  const bootedAt = new Date().toISOString()
  /** Route ownership state, reported in every status write until it changes. */
  let routePhase = 'starting'
  /** Status-file fields shared by every write, so one phase never erases another's facts. */
  const statusBase = { bootedAt, version: VERSION }
  const status = (patch) => writeStatus({
    ...statusBase,
    phase: routePhase,
    lastAttemptAt: new Date().toISOString(),
    ...patch,
  })

  // Serve the best catalog available right now: the cached live listing when
  // one exists, else the installed snapshot. Either way the first sync
  // replaces it as soon as the gateway answers.
  let currentIds = []
  let source = 'shipped'

  // `profilesMap` is reassigned on every catalog change; the adapter memoizes
  // by its identity, which is what lets a running request keep the snapshot
  // it started with.
  let profilesMap

  const merge = (listing) => buildModelList(shippedById, listing, knownApis, ROUTE, { keepShipped: keepShippedModels })

  const applyCatalog = (models, nextSource) => {
    profilesMap = new Map([[ROUTE, makeProfile(providerOf(models))]])
    currentIds = models.map((model) => model.id)
    source = nextSource
  }

  const cached = readCache()
  if (cached !== undefined) {
    const { models, skipped } = merge(cached)
    if (models.length > 0) {
      applyCatalog(models, 'cache')
      for (const reason of skipped) ctx.logger.debug(`${name}: cached listing skipped ${reason}`)
    }
  }
  if (profilesMap === undefined) {
    applyCatalog([...shippedModels], 'shipped')
  }

  const profiles = () => profilesMap

  const resolveApiKey = async (provider) => {
    const ref = readApiKeyEnv()
    const credentials = ctx.get('credentials')
    const hit = credentials !== undefined
      ? (await credentials.resolve(ref))?.value
      : launchEnvironmentOf(ctx).get(ref)?.value
    if (typeof hit === 'string' && hit.length > 0) {
      return assertUsableApiKey(hit, name, ref)
    }
    throw new LlmError(
      `${name}: no credential for route "${provider}"; ${ref} is not set — store it through`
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

  // ---------------------------------------------------------------------
  // Route ownership
  // ---------------------------------------------------------------------

  let registration
  let retryTimer
  let disposed = false
  let busyReported = false
  // `registerAdapter` announces the commit before it returns its handle, so a
  // re-entrant listener would otherwise try to claim the route it is claiming.
  let claiming = false

  const claimRoute = (reason) => {
    if (disposed || registration !== undefined || claiming) return registration !== undefined
    claiming = true
    try {
      registration = ctx.llm.registerAdapter([ROUTE], adapter)
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      busyReported = false
      routePhase = 'route-claimed'
      ctx.logger.info(`${name}: provider route "${ROUTE}" is now served by this plugin (${reason})`)
      status({ reason })
      return true
    } catch (error) {
      const duplicate = error?.code === 'DUPLICATE_ADAPTER'
      if (!busyReported || !duplicate) {
        busyReported = true
        if (duplicate) {
          ctx.logger.warn(
            `${name}: provider route "${ROUTE}" is still declared elsewhere (usually the llm-pi-ai row);`
            + ' leaving that adapter serving and retrying. Clear llm-pi-ai\'s `opencode-go` provider to'
            + ' hand the route over — this plugin takes it over immediately, without a restart.',
          )
        } else {
          ctx.logger.error(`${name}: cannot register provider route "${ROUTE}": ${String(error?.message ?? error)}`)
        }
        routePhase = 'route-busy'
        status({
          routeOwnedElsewhere: true,
          reason,
          error: String(error?.message ?? error),
        })
      }
      scheduleRetry()
      return false
    } finally {
      claiming = false
    }
  }

  const scheduleRetry = () => {
    if (disposed || retryTimer !== undefined) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      claimRoute('retry')
    }, ROUTE_RETRY_MS)
    retryTimer.unref?.()
  }

  // A released route is announced through the registry event; claiming it in
  // that same synchronous turn leaves no interval where neither adapter owns
  // `opencode-go`.
  ctx.on('llm/adapters-updated', () => { claimRoute('adapters-updated') })

  ctx.effect(() => () => {
    disposed = true
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    if (registration !== undefined) {
      const release = registration
      registration = undefined
      try {
        release()
      } catch (error) {
        ctx.logger.warn(`${name}: releasing the provider route failed (${String(error?.message ?? error)})`)
      }
    }
  }, `${name}: route registration`)

  claimRoute('apply')

  // ---------------------------------------------------------------------
  // Catalog sync
  // ---------------------------------------------------------------------

  /** One gateway round trip; returns the listing or throws. */
  const fetchListing = async () => {
    const key = await resolveApiKey(ROUTE)
    const response = await fetch(modelsUrl, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'User-Agent': `dsh-opencode-sync/${VERSION} (DeepSeek Harness plugin)`,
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
        const { models, skipped } = merge(listing)
        if (models.length === 0) throw new Error('listing produced no serviceable models')
        for (const why of skipped) ctx.logger.warn(`${name}: skipped ${why}`)
        // Diff the served catalog, not the live listing: with
        // `keepShippedModels` a model the gateway stopped listing is still
        // selectable, so reporting it as removed would be a lie.
        const previous = currentIds
        const firstLiveCatalog = source !== 'live'
        applyCatalog(models, 'live')
        const ids = currentIds
        writeCache(listing)
        const added = ids.filter((id) => !previous.includes(id))
        const removed = previous.filter((id) => !ids.includes(id))
        status({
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
        if (added.length > 0 || removed.length > 0 || firstLiveCatalog) {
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
    status({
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

  let timer
  let failureStreak = 0
  const schedule = (ms) => {
    if (timer !== undefined) clearTimeout(timer)
    if (!Number.isFinite(ms) || ms <= 0) return
    timer = setTimeout(() => { void tick('periodic') }, ms)
    timer.unref?.()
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

  status({})
  void tick('boot')
}
