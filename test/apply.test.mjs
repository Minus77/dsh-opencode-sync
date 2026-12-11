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

const { Config, VERSION, apply, inject, name } = await import('../index.js')

test('the recorded version tracks the published manifest', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, manifest.version)
})

/** Minimal Host context: records registrations, owns no real service. */
function fakeContext() {
  const effects = []
  const listeners = []
  let registered
  let settingsConfigured
  const ctx = {
    fiber: {},
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    get: (service) => {
      if (service === 'credentials') return { resolve: async () => ({ value: 'test-key' }) }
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
    on: (event, listener) => { listeners.push({ event, listener }) },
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

test('the entry still owns the route with a volatile credential reference', async () => {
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

test.after(() => { rmSync(home, { recursive: true, force: true }) })
