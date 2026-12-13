import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

import React from 'react'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** Evaluate the real browser bundle and materialize its factory. */
function loadBundle() {
  const captured = []
  const window = { __ModuleLoader__: { load: (row) => { captured.push(row) } } }
  vm.runInNewContext(source, { window, console })
  assert.equal(captured.length, 1, 'the bundle registers exactly one module row')
  const row = captured[0]
  const mod = row.factory((request) => {
    if (request === 'react') return React
    throw new Error(`unexpected require: ${request}`)
  })
  return { row, mod }
}

const { row, mod } = loadBundle()

const liveProviders = [{ id: 'opencode-go', name: 'OpenCode Go' }]
const otherProviders = [{ id: 'deepseek-official', name: 'DeepSeek' }]
const piAiNamespace = (providers) => ({ ns: 'llm-pi-ai', value: { providers } })
const pluginNamespace = (apiKeyEnv) => ({ ns: 'opencode-go-sync', value: { apiKeyEnv } })

test('the bundle registers the plugin module under its package id', () => {
  assert.equal(row.id, 'dsh-opencode-sync')
  assert.equal(mod.name, 'opencode-go-sync')
  for (const service of ['slots', 'locale', 'remote', 'remote.llm', 'remote.credentials', 'remote.settings']) {
    assert.ok(mod.inject.includes(service), `missing inject: ${service}`)
  }
})

test('the card replaces the built-in row once the plugin owns the route', () => {
  const state = mod.settingsCardState({
    namespaces: [piAiNamespace({}), pluginNamespace('OPENCODE_GO_API_KEY')],
    providers: liveProviders,
    credential: { configured: true, masked: 'OPEN…1234', writable: true },
  })
  assert.equal(state.visible, true)
  assert.equal(state.live, true)
  assert.equal(state.builtinConfigured, false)
  assert.equal(state.ref, 'OPENCODE_GO_API_KEY')
  assert.equal(state.keyConfigured, true)
  assert.equal(state.masked, 'OPEN…1234')
})

test('the card stays hidden while llm-pi-ai still configures the route', () => {
  const state = mod.settingsCardState({
    namespaces: [piAiNamespace({ 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' } })],
    providers: liveProviders,
    credential: { configured: true },
  })
  assert.equal(state.visible, false)
  assert.equal(state.builtinConfigured, true)
})

test('the card stays hidden while the route is not served', () => {
  const state = mod.settingsCardState({
    namespaces: [piAiNamespace({})],
    providers: otherProviders,
    credential: undefined,
  })
  assert.equal(state.visible, false)
  assert.equal(state.live, false)
})

test('a custom credential reference is preserved and the default applies', () => {
  const custom = mod.settingsCardState({
    namespaces: [piAiNamespace({}), pluginNamespace('MY_OPENCODE_KEY')],
    providers: liveProviders,
    credential: { configured: false },
  })
  assert.equal(custom.ref, 'MY_OPENCODE_KEY')

  const fallback = mod.settingsCardState({
    namespaces: [piAiNamespace({})],
    providers: liveProviders,
    credential: undefined,
  })
  assert.equal(fallback.ref, 'OPENCODE_GO_API_KEY')
  assert.equal(fallback.keyConfigured, false)
  assert.equal(fallback.writable, false)
})

test('a malformed namespace list never throws', () => {
  for (const namespaces of [undefined, null, [], [{ ns: 'llm-pi-ai' }, { ns: 'opencode-go-sync', value: null }]]) {
    const state = mod.settingsCardState({ namespaces, providers: liveProviders, credential: undefined })
    assert.equal(state.visible, true)
    assert.equal(state.ref, 'OPENCODE_GO_API_KEY')
  }
})

/** Fake client context whose Remote calls are recorded. */
function fakeContext({
  piAiProviders = {},
  providers = liveProviders,
  credential = { configured: true, writable: true },
  credentialFailure,
} = {}) {
  const calls = []
  const events = []
  const namespaces = [piAiNamespace(piAiProviders), pluginNamespace('OPENCODE_GO_API_KEY')]
  const ok = (value) => ({ ok: true, value })
  const ctx = {
    remote: {
      llm: { listProviders: async () => ok(providers) },
      settings: { describe: async () => ok({ namespaces }) },
      credentials: {
        describe: async (refs) => {
          if (credentialFailure !== undefined) return { ok: false, error: { message: credentialFailure } }
          return ok(Object.fromEntries(refs.map((ref) => [ref, credential])))
        },
        set: async (ref, value) => { calls.push({ kind: 'set', ref, value }); return ok({}) },
      },
      $on: (event) => { events.push(event); return () => {} },
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect: (body) => { const dispose = body(); return dispose },
    on: (event) => { events.push(event); return () => {} },
    slots: { inject: (_name, register) => register(), register: (options) => options },
  }
  return { ctx, calls, events }
}

test('loading joins the registry, the settings document, and the credential', async () => {
  const { ctx } = fakeContext()
  const { store, load } = mod.createController(ctx)
  await load()
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.state.visible, true)
  assert.equal(snapshot.state.keyConfigured, true)
})

test('saving a key writes only the credential reference', async () => {
  const { ctx, calls } = fakeContext({ credential: { configured: false, writable: true } })
  const { store, load, save } = mod.createController(ctx)
  await load()
  await save('sk-test-value')
  assert.deepEqual(calls, [{ kind: 'set', ref: 'OPENCODE_GO_API_KEY', value: 'sk-test-value' }])
  assert.equal(store.getSnapshot().notice, 'saved')
})

test('an implausible key never reaches the credential store', async () => {
  const { ctx, calls } = fakeContext()
  const { load, save } = mod.createController(ctx)
  await load()
  for (const value of ['has space', '"quoted"', 'OPENCODE_GO_API_KEY=abc']) {
    await save(value)
  }
  assert.deepEqual(calls, [])
})

test('a failed Remote read is reported instead of thrown', async () => {
  const { ctx } = fakeContext()
  ctx.remote.llm.listProviders = async () => ({ ok: false, error: { message: 'offline' } })
  const { store, load } = mod.createController(ctx)
  await load()
  assert.equal(store.getSnapshot().status, 'error')
  assert.match(store.getSnapshot().error, /offline/)
})

test('an unreadable credential store still shows the card', async () => {
  const { ctx } = fakeContext({ credentialFailure: 'store offline' })
  const { store, load } = mod.createController(ctx)
  await load()
  const snapshot = store.getSnapshot()
  assert.equal(snapshot.status, 'ready', 'the surface survives a credential read failure')
  assert.equal(snapshot.state.visible, true)
  assert.match(snapshot.credentialError, /store offline/)
})

test('a read-only credential store disables writing, an unknown one does not', () => {
  const readOnly = mod.settingsCardState({
    namespaces: [piAiNamespace({})],
    providers: liveProviders,
    credential: { configured: true, writable: false },
  })
  assert.equal(readOnly.canWrite, false)

  const unknown = mod.settingsCardState({
    namespaces: [piAiNamespace({})],
    providers: liveProviders,
    credential: undefined,
  })
  assert.equal(unknown.canWrite, true, 'a missing entry states no write policy')
})

test('a stale load cannot overwrite a newer one', async () => {
  const pending = []
  const { ctx } = fakeContext()
  ctx.remote.llm.listProviders = () => new Promise((resolve) => { pending.push(resolve) })
  const { store, load } = mod.createController(ctx)
  const first = load()
  const second = load()
  assert.equal(pending.length, 2)
  pending[1]({ ok: true, value: liveProviders })
  await second
  pending[0]({ ok: true, value: otherProviders })
  await first
  assert.equal(store.getSnapshot().state.live, true, 'the newer answer wins')
})

test('apply registers one footer card and one invalidation effect', () => {
  const { ctx, events } = fakeContext()
  const registered = []
  const effects = []
  ctx.slots.inject = (name, register) => {
    assert.equal(name, 'settings.models.footer')
    registered.push(register())
  }
  ctx.effect = (body, label) => {
    effects.push({ label, dispose: body() })
    return () => {}
  }
  mod.apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'settings.models.footer')
  assert.equal(registered[0].id, 'dsh-opencode-sync')
  assert.ok(effects.some((entry) => String(entry.label).includes('copy')))
  assert.ok(effects.some((entry) => String(entry.label).includes('invalidations')))
  assert.ok(events.includes('connection/reset'), 'a reconnect re-reads the card state')
  assert.ok(events.includes('llm/adapters-updated'))
  assert.ok(events.includes('settings/document-updated'))
})
