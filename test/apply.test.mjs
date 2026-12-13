import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// The plugin keeps its cache and status under the harness home. Point it at a
// throwaway directory before the entry reads either, so a test boot can never
// touch the operator's real sync state.
const home = mkdtempSync(join(tmpdir(), 'dsh-opencode-sync-test-'))
process.env.HOME = home

// The boot tick must never reach the real gateway: a test run stays offline and
// deterministic, and a live request would also write a cache the next test
// reads. A valid listing lets a boot sync succeed, so `refreshHours: 0`
// schedules no retry and leaves no timer running into the next test.
let fetchCalls = 0
globalThis.fetch = async () => {
  fetchCalls += 1
  return {
    ok: true,
    async json() {
      return { data: [{ id: 'glm-5.4', type: 'chat', name: 'GLM 5.4', recommended_api: 'chat-completions' }] }
    },
  }
}

const { Config, VERSION, apply, inject, name } = await import('../index.js')

const statusPath = join(home, '.cache', 'dsh-opencode-sync', 'status.json')
const readStatus = () => JSON.parse(readFileSync(statusPath, 'utf8'))

test('the recorded version tracks the published manifest', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, manifest.version)
})

/** Minimal Host context: records registrations, owns no real service. */
function fakeContext({ resolveKey } = {}) {
  const effects = []
  const listeners = []
  let registered
  let settingsConfigured
  const ctx = {
    fiber: {},
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    get: (service) => {
      if (service === 'credentials') {
        return { resolve: async (ref) => (resolveKey === undefined ? { value: 'test-key' } : resolveKey(ref)) }
      }
      return undefined
    },
    inject: (services, callback) => {
      if (services.includes('settings')) {
        callback({
          effect: (body) => { const dispose = body(); return () => { void dispose } },
          settings: {
            configure: (presentation) => { settingsConfigured = presentation; return () => {} },
          },
        })
      }
    },
    effect: (body, label) => {
      effects.push({ label, dispose: body() })
      return () => {}
    },
    on: (event, listener) => { listeners.push({ event, listener }); return () => {} },
    emit: () => {},
    llm: {
      registerAdapter: (routes, adapter) => {
        registered = { routes, adapter }
        const handle = () => {}
        handle.replace = () => {}
        return handle
      },
    },
  }
  return { ctx, effects, listeners, registered: () => registered, settingsConfigured: () => settingsConfigured }
}

test('the entry still owns the route and suppresses the generic settings page', async () => {
  assert.equal(name, 'opencode-go-sync')
  assert.deepEqual(inject, ['llm'])
  const { ctx, effects, listeners, registered, settingsConfigured } = fakeContext()
  apply(ctx, Config({ refreshHours: 0, attempts: 1 }))
  const registration = registered()
  assert.ok(registration !== undefined, 'the route was registered')
  assert.deepEqual(registration.routes, ['opencode-go'])
  assert.ok(effects.some((entry) => String(entry.label).includes('route registration')))
  assert.ok(listeners.some((entry) => entry.event === 'llm/adapters-updated'))
  assert.deepEqual(settingsConfigured(), { auto: false }, 'the generic settings page stays suppressed')
})

test('the adapter serves the installed catalog before any sync lands', async () => {
  const { ctx, registered } = fakeContext()
  apply(ctx, Config({ refreshHours: 0, attempts: 1 }))
  const models = await registered().adapter.listModels('opencode-go')
  assert.ok(models.length > 0, 'the shipped catalog is served while the gateway is unreachable')
  for (const model of models) assert.equal(model.provider, 'opencode-go')
})

test('the credential reference is re-read on every attempt, not captured once', async () => {
  const { ctx } = fakeContext({ resolveKey: () => undefined })
  const config = Config({ refreshHours: 0, attempts: 1, apiKeyEnv: 'FIRST_KEY' })
  const before = fetchCalls
  apply(ctx, config)
  // The boot attempt fails fast on the missing credential; no network call.
  await new Promise((resolve) => { setTimeout(resolve, 150) })
  assert.match(readStatus().error, /FIRST_KEY/)
  assert.equal(fetchCalls, before, 'a missing credential fails before the gateway request')

  // A live settings edit replaces the volatile value; the retry ladder re-reads it.
  config.apiKeyEnv[Symbol.for('cosmokit.volatile.write')]('SECOND_KEY')
  await new Promise((resolve) => { setTimeout(resolve, 2_400) })
  assert.match(readStatus().error, /SECOND_KEY/)
  assert.doesNotMatch(readStatus().error, /FIRST_KEY/)
})

test.after(() => { rmSync(home, { recursive: true, force: true }) })
