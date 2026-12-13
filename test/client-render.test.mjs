import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** Evaluate the real browser bundle and materialize its factory. */
function loadBundle() {
  const captured = []
  const window = { __ModuleLoader__: { load: (row) => { captured.push(row) } } }
  vm.runInNewContext(source, { window, console })
  const row = captured[0]
  return row.factory((request) => {
    if (request === 'react') return React
    throw new Error(`unexpected require: ${request}`)
  })
}

const mod = loadBundle()

/** A controller whose snapshot is set directly, for render tests. */
function stubController(snapshot) {
  const store = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
  }
  return { store, load: async () => {}, save: async () => {} }
}

/** English copy, so the assertions read what a user reads. */
const EN = {
  'title': 'OpenCode Go',
  'owned': 'Served by this plugin',
  'explain': 'Served by dsh-opencode-sync.',
  'keyLabel': 'API key',
  'keySaved': 'Key saved for {ref}',
  'keyMissing': 'No key stored for {ref}',
  'keyPlaceholder': 'Paste the OpenCode Go API key',
  'save': 'Save key',
  'saving': 'Saving…',
  'saved': 'Saved',
  'invalid': 'Enter a key without spaces.',
  'loadFailed': 'Could not read the model settings state: {error}',
  'refresh': 'Recheck',
  'readOnly': 'This key store is read-only.',
  'keyUnavailable': 'Key state is unavailable right now: {error}',
}
const t = (key) => EN[key] ?? key
const render = (snapshot) => renderToStaticMarkup(
  React.createElement(mod.OpenCodeGoCard, { controller: stubController(snapshot), t }),
)

const visibleState = {
  visible: true,
  live: true,
  builtinConfigured: false,
  ref: 'OPENCODE_GO_API_KEY',
  keyConfigured: true,
  masked: 'OPEN…1234',
  writable: true,
  canWrite: true,
}

test('the card renders the saved key state without crashing the slot', () => {
  const html = render({ status: 'ready', state: visibleState })
  assert.match(html, /OpenCode Go/)
  assert.match(html, /OPEN…1234/)
  assert.match(html, /<button[^>]*>Save key<\/button>/)
})

test('the card renders a missing key with the configured reference', () => {
  const html = render({
    status: 'ready',
    state: { ...visibleState, keyConfigured: false, masked: undefined, canWrite: true },
  })
  assert.match(html, /OPENCODE_GO_API_KEY/)
  assert.match(html, /<input[^>]*type="password"/)
})

test('a read-only store disables the key field instead of offering a doomed save', () => {
  const html = render({ status: 'ready', state: { ...visibleState, writable: false, canWrite: false } })
  assert.match(html, /disabled/)
  assert.match(html, /read-only/)
})

test('an unreadable credential store still renders the card and explains the gap', () => {
  const html = render({
    status: 'ready',
    credentialError: 'store offline',
    state: { ...visibleState, keyConfigured: false, masked: undefined, writable: false, canWrite: true },
  })
  assert.match(html, /OpenCode Go/)
  assert.match(html, /Key state is unavailable/)
})

test('a failed page read offers a recovery action instead of an empty slot', () => {
  const html = render({ status: 'error', error: 'offline', state: undefined })
  assert.match(html, /Could not read the model settings state/)
  assert.match(html, /Recheck/)
  assert.match(html, /role="alert"/)
})

test('the card renders nothing while it does not apply', () => {
  assert.equal(render({ status: 'ready', state: { ...visibleState, visible: false } }), '')
  assert.equal(render({ status: 'loading', state: undefined }), '')
})

test('the package manifest declares everything the Host needs to serve the bundle', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.dsh.client.platform, 'web', 'the Host only serves web client bundles')
  assert.equal(manifest.exports['./client'], './client.js', 'the bundle is a published export')
  assert.ok(manifest.files.includes('client.js'), 'packed installs must carry the bundle')
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings-models'),
    'the slot owner must activate first')
  // The Host serves the artifact by that export and identifies it by package name.
  assert.ok(source.includes(`id: '${manifest.name}'`), 'the bundle registers the package id')
  for (const service of ['remote.llm', 'remote.credentials', 'remote.settings']) {
    assert.ok(mod.inject.includes(service), `missing inject: ${service}`)
  }
})
