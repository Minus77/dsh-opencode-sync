import assert from 'node:assert/strict'
import test from 'node:test'

import { buildModelList, liveChatIds } from '../lib/models.js'

const shipped = (id, api = 'openai-completions') => ({
  id,
  name: id,
  api,
  provider: 'opencode-go',
  input: ['text'],
  cost: {},
  contextWindow: 1,
  maxTokens: 1,
  type: 'chat',
})

const shippedById = new Map([
  ['deepseek-v4.1-flash', shipped('deepseek-v4.1-flash')],
  ['glm-5.2', shipped('glm-5.2')],
  ['gemini-4-argon-contributor', shipped('gemini-4-argon-contributor', 'google-generative-ai')],
])
const knownApis = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])
const live = [
  { id: 'deepseek-v4.1-flash', type: 'chat', recommended_api: 'chat-completions' },
  {
    id: 'glm-5.4',
    type: 'chat',
    name: 'GLM 5.4',
    recommended_api: 'chat-completions',
    modalities: { input: ['text'] },
    limit: { context: 200000, output: 32768 },
    cost: { text: { input: { price: 0.1, cache: { read: 0.01 } }, output: { price: 0.2 } } },
  },
  { id: 'embed-only', type: 'embedding', recommended_api: 'chat-completions' },
  { id: 'weird', type: 'chat', recommended_api: 'unknown-wire' },
]

test('mirrors the gateway by default: retired catalog ids are dropped', () => {
  const { models, skipped } = buildModelList(shippedById, live, knownApis, 'opencode-go')
  assert.deepEqual(models.map((model) => model.id), ['deepseek-v4.1-flash', 'glm-5.4'])
  assert.deepEqual(skipped, ['weird: protocol "unknown-wire" is not served by this provider'])
})

test('keeps them only when a stable list is requested', () => {
  const { models } = buildModelList(shippedById, live, knownApis, 'opencode-go', { keepShipped: true })
  assert.deepEqual(models.map((model) => model.id), [
    'deepseek-v4.1-flash',
    'glm-5.4',
    'glm-5.2',
    'gemini-4-argon-contributor',
  ])
})

test('reuses the curated catalog object verbatim', () => {
  const { models } = buildModelList(shippedById, live, knownApis, 'opencode-go')
  assert.equal(models[0], shippedById.get('deepseek-v4.1-flash'))
})

test('builds new models from their own metadata', () => {
  const built = buildModelList(shippedById, live, knownApis, 'opencode-go').models.find((model) => model.id === 'glm-5.4')
  assert.equal(built.api, 'openai-completions')
  assert.equal(built.contextWindow, 200000)
  assert.equal(built.maxTokens, 32768)
  assert.equal(built.cost.cacheWrite, 0)
  assert.equal(built.cost.cacheRead, 0.01)
  assert.equal(built.baseUrl, 'https://opencode.ai/inference/go/openai/v1')
})

test('an empty listing serves nothing by default and the catalog when asked', () => {
  assert.deepEqual(buildModelList(shippedById, [], knownApis, 'opencode-go').models, [])
  assert.equal(buildModelList(shippedById, [], knownApis, 'opencode-go', { keepShipped: true }).models.length, 3)
})

test('liveChatIds reports chat entries in listing order', () => {
  assert.deepEqual(liveChatIds(live), ['deepseek-v4.1-flash', 'glm-5.4', 'weird'])
})
