import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DevecoGateway,
  anthropicUsage,
  fromAnthropicMessages,
  fromOpenAiMessages,
  loadOrCreateGatewayKey,
  normalizeModelId,
  openAiFinishReason,
  openAiUsage,
  tokenMatches,
} from '../lib/gateway.js'

const MODEL = 'Example-DevEco-Model'

/** A deterministic stand-in: one reasoning block, one text block, one tool call. */
function fakeAdapter({ fail = false, failOn = null } = {}) {
  return {
    async listModels(provider) {
      return [{ provider, id: MODEL, name: MODEL, contextWindow: 1000, maxOutput: 100 }]
    },
    stream(options) {
      const chunks = []
      if (fail) {
        chunks.push({ type: 'finish', reason: { kind: 'error', failure: { message: 'upstream exploded', code: 'SERVER', status: 500 } } })
      } else {
        chunks.push({ type: 'block-start', index: 0, blockType: 'reasoning' })
        chunks.push({ type: 'reasoning-delta', index: 0, text: 'thinking ' })
        chunks.push({ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking ' } })
        chunks.push({ type: 'block-start', index: 1, blockType: 'text' })
        chunks.push({ type: 'text-delta', index: 1, text: 'hello ' })
        chunks.push({ type: 'text-delta', index: 1, text: 'world' })
        chunks.push({ type: 'block-end', index: 1, block: { type: 'text', text: 'hello world' } })
        if (options.tools?.length > 0) {
          chunks.push({ type: 'block-start', index: 2, blockType: 'tool-call' })
          chunks.push({ type: 'tool-call-delta', index: 2, id: 'call_1', name: 'lookup', argumentsDelta: '{"a":' })
          chunks.push({ type: 'tool-call-delta', index: 2, id: 'call_1', name: 'lookup', argumentsDelta: '1}' })
          chunks.push({ type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_1', name: 'lookup', arguments: '{"a":1}' } })
        }
        chunks.push({ type: 'usage', usage: { inputTokens: 3, outputTokens: 5, totalTokens: 30, cacheReadTokens: 22, reasoningTokens: 2 } })
        chunks.push({ type: 'finish', reason: { kind: options.tools?.length > 0 ? 'tool-calls' : 'stop' } })
      }
      return (async function* () {
        for (const chunk of chunks) {
          if (failOn?.signal?.aborted) return
          yield chunk
        }
      })()
    },
  }
}

async function startGateway(adapter, options = {}) {
  const key = `dfm-${crypto.randomBytes(24).toString('base64url')}`
  const gateway = new DevecoGateway({ adapter, key, port: 0, ...options })
  const { url } = await gateway.start()
  return { gateway, url, key }
}

function sseFrames(text) {
  return text.split('\n\n').filter(Boolean).map(frame => {
    const line = frame.split('\n').find(part => part.startsWith('data: '))
    return line === undefined ? undefined : line.slice(6)
  }).filter(value => value !== undefined && value !== '[DONE]').map(value => JSON.parse(value))
}

test('normalizes caller model ids with and without provider prefixes', () => {
  assert.equal(normalizeModelId('DeepSeek-V4.1-Flash-1017'), 'DeepSeek-V4.1-Flash-1017')
  assert.equal(normalizeModelId('deveco-free-model/DeepSeek-V4.1-Flash-1017'), 'DeepSeek-V4.1-Flash-1017')
  assert.equal(normalizeModelId('deveco/DeepSeek-V4.1-Flash-1017'), 'DeepSeek-V4.1-Flash-1017')
  assert.equal(normalizeModelId('  deveco-code/X  '), 'X')
  assert.equal(normalizeModelId(undefined), '')
})

test('rejects an empty key and compares bearer keys in constant time', () => {
  assert.equal(tokenMatches('', ''), false)
  assert.equal(tokenMatches('a', ''), false)
  assert.equal(tokenMatches('dfm-abc', 'dfm-abc'), true)
  assert.equal(tokenMatches('dfm-abd', 'dfm-abc'), false)
})

test('gateway key is persisted once with owner-only permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deveco-gateway-key-'))
  try {
    const first = loadOrCreateGatewayKey(dir)
    assert.match(first.key, /^dfm-[A-Za-z0-9_-]{20,}$/)
    assert.equal(first.created, true)
    const second = loadOrCreateGatewayKey(dir)
    assert.equal(second.key, first.key)
    assert.equal(second.created, false)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(second.file).mode & 0o777, 0o600)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('projects OpenAI messages with tool calls and tool results onto DSH vocabulary', () => {
  const request = fromOpenAiMessages([
    { role: 'system', content: 'be nice' },
    { role: 'user', content: 'weather?' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"city":"S"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'sunny 23' },
    { role: 'assistant', content: 'It is sunny.' },
  ])
  assert.equal(request.system, 'be nice')
  assert.deepEqual(request.messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant'])
  const call = request.messages[1].content.find(block => block.type === 'tool-call')
  assert.deepEqual({ id: call.id, name: call.name, arguments: call.arguments }, { id: 'call_1', name: 'lookup', arguments: '{"city":"S"}' })
  assert.equal(request.messages[2].source.callId, 'call_1')
  assert.equal(request.messages[2].content[0].text, 'sunny 23')
})

test('projects Anthropic messages, hoisting tool_result parts into tool messages', () => {
  const request = fromAnthropicMessages([
    { role: 'user', content: [{ type: 'text', text: 'weather?' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { city: 'S' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'sunny' }] }, { type: 'text', text: 'thanks' }] },
  ], [{ type: 'text', text: 'sys one' }, { type: 'text', text: 'sys two' }])
  assert.equal(request.system, 'sys one\n\nsys two')
  assert.deepEqual(request.messages.map(message => message.role), ['user', 'assistant', 'tool', 'user'])
  assert.equal(request.messages[1].content[0].type, 'reasoning')
  assert.equal(request.messages[1].content[1].arguments, '{"city":"S"}')
  assert.equal(request.messages[2].content[0].text, 'sunny')
  assert.equal(request.messages[3].content[0].text, 'thanks')
})

test('usage and finish projections match both wire vocabularies', () => {
  const usage = { inputTokens: 3, outputTokens: 5, totalTokens: 30, cacheReadTokens: 22, reasoningTokens: 2 }
  assert.deepEqual(openAiUsage(usage), {
    prompt_tokens: 25,
    completion_tokens: 5,
    total_tokens: 30,
    prompt_tokens_details: { cached_tokens: 22 },
    completion_tokens_details: { reasoning_tokens: 2 },
  })
  assert.deepEqual(anthropicUsage(usage), { input_tokens: 25, output_tokens: 5 })
  assert.equal(openAiFinishReason({ kind: 'tool-calls' }), 'tool_calls')
  assert.equal(openAiFinishReason({ kind: 'max-tokens' }), 'length')
  assert.equal(openAiFinishReason({ kind: 'stop' }), 'stop')
})

test('refuses a non-loopback bind instead of listening on the network', async () => {
  const gateway = new DevecoGateway({ adapter: fakeAdapter(), key: 'dfm-test', host: '0.0.0.0', port: 0 })
  await assert.rejects(() => gateway.start(), error => /loopback/.test(error.message))
})

test('requires a key on models and completion routes but not on health', async () => {
  const { gateway, url } = await startGateway(fakeAdapter())
  try {
    const health = await fetch(`${url}/health`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)

    for (const path of ['/v1/models', '/v1/chat/completions', '/v1/messages']) {
      const response = await fetch(url + path, {
        method: path === '/v1/models' ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: path === '/v1/models' ? undefined : JSON.stringify({ model: MODEL, messages: [] }),
      })
      assert.equal(response.status, 401, `expected 401 for ${path}`)
      const body = await response.json()
      assert.equal(body.error.code, 'invalid_api_key')
    }
  } finally {
    await gateway.close()
  }
})

test('answers base-URL discovery probes on GET / and GET /v1 without a key', async () => {
  const { gateway, url } = await startGateway(fakeAdapter())
  try {
    for (const path of ['/', '/v1']) {
      const response = await fetch(url + path)
      assert.equal(response.status, 200, `expected 200 for GET ${path}`)
      const body = await response.json()
      assert.equal(body.object, 'list')
      assert.equal(body.provider, 'deveco-free-model')
      assert.equal(body.openai, `${url}/v1`)
      assert.equal(body.anthropic, url)
    }
  } finally {
    await gateway.close()
  }
})

test('names a wrong method on discovery paths instead of a bare 404', async () => {
  const { gateway, url } = await startGateway(fakeAdapter())
  try {
    const response = await fetch(`${url}/v1`, { method: 'POST' })
    assert.equal(response.status, 405)
    assert.match((await response.json()).error.message, /POST \/v1\/chat\/completions/)
  } finally {
    await gateway.close()
  }
})

test('accepts the key as bearer, x-api-key, or query parameter', async () => {
  const { gateway, url, key } = await startGateway(fakeAdapter())
  try {
    for (const headers of [{ authorization: `Bearer ${key}` }, { 'x-api-key': key }]) {
      const response = await fetch(`${url}/v1/models`, { headers })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.object, 'list')
      assert.deepEqual(body.data.map(model => model.id), [MODEL])
    }
    const query = await fetch(`${url}/v1/models?key=${encodeURIComponent(key)}`)
    assert.equal(query.status, 200)
  } finally {
    await gateway.close()
  }
})

test('rejects an unknown model and a malformed body with wire-shaped errors', async () => {
  const { gateway, url, key } = await startGateway(fakeAdapter())
  try {
    const unknown = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'nope', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(unknown.status, 404)
    assert.equal((await unknown.json()).error.code, 'model_not_found')

    const missing = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    })
    assert.equal(missing.status, 400)

    const broken = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: '{not json',
    })
    assert.equal(broken.status, 400)
  } finally {
    await gateway.close()
  }
})

test('serves a non-streaming OpenAI completion with reasoning, text, tools, and usage', async () => {
  const { gateway, url, key } = await startGateway(fakeAdapter())
  try {
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: `deveco-free-model/${MODEL}`,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
      }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.object, 'chat.completion')
    assert.equal(body.model, MODEL)
    assert.equal(body.choices[0].finish_reason, 'tool_calls')
    assert.equal(body.choices[0].message.content, 'hello world')
    assert.equal(body.choices[0].message.reasoning_content, 'thinking ')
    assert.deepEqual(body.choices[0].message.tool_calls, [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"a":1}' } }])
    assert.equal(body.usage.prompt_tokens, 25)
    assert.equal(body.usage.total_tokens, 30)
  } finally {
    await gateway.close()
  }
})

test('streams OpenAI deltas with renumbered tool calls and optional usage frame', async () => {
  const { gateway, url, key } = await startGateway(fakeAdapter())
  try {
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
      }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)
    const frames = sseFrames(await response.text())
    const deltas = frames.flatMap(frame => frame.choices ?? []).map(choice => choice.delta)
    assert.equal(deltas[0].role, 'assistant')
    assert.equal(deltas.filter(delta => delta.reasoning_content).map(delta => delta.reasoning_content).join(''), 'thinking ')
    assert.equal(deltas.filter(delta => delta.content).map(delta => delta.content).join(''), 'hello world')
    const toolDeltas = deltas.flatMap(delta => delta.tool_calls ?? [])
    assert.equal(toolDeltas[0].index, 0)
    assert.equal(toolDeltas[0].id, 'call_1')
    assert.equal(toolDeltas[0].function.name, 'lookup')
    assert.equal(toolDeltas.map(call => call.function?.arguments ?? '').join(''), '{"a":1}')
    const finishing = frames.flatMap(frame => frame.choices ?? []).find(choice => choice.finish_reason !== null)
    assert.equal(finishing.finish_reason, 'tool_calls')
    const usageFrame = frames.find(frame => frame.usage !== undefined)
    assert.equal(usageFrame.usage.completion_tokens, 5)
  } finally {
    await gateway.close()
  }
})

test('serves non-streaming Anthropic messages with thinking and tool_use blocks', async () => {
  const { gateway, url, key } = await startGateway(fakeAdapter())
  try {
    const response = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 100,
        system: 'be nice',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
      }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.type, 'message')
    assert.equal(body.stop_reason, 'tool_use')
    assert.deepEqual(body.content.map(block => block.type), ['thinking', 'text', 'tool_use'])
    assert.equal(body.content[0].thinking, 'thinking ')
    assert.deepEqual(body.content[2].input, { a: 1 })
    assert.equal(body.usage.output_tokens, 5)
  } finally {
    await gateway.close()
  }
})

test('streams Anthropic events in order and closes every block', async () => {
  const { gateway, url, key } = await startGateway(fakeAdapter())
  try {
    const response = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        stream: true,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
      }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    const events = text.split('\n\n').filter(Boolean).map(frame => {
      const name = frame.split('\n').find(line => line.startsWith('event: '))?.slice(7)
      const data = frame.split('\n').find(line => line.startsWith('data: '))?.slice(6)
      return { name, payload: data === undefined ? undefined : JSON.parse(data) }
    })
    const names = events.map(event => event.name)
    assert.equal(names[0], 'message_start')
    assert.equal(names.at(-1), 'message_stop')
    assert.ok(names.includes('content_block_start'))
    assert.ok(names.includes('content_block_stop'))
    const deltas = events.filter(event => event.name === 'content_block_delta').map(event => event.payload.delta)
    assert.equal(deltas.filter(delta => delta.type === 'thinking_delta').map(delta => delta.thinking).join(''), 'thinking ')
    assert.equal(deltas.filter(delta => delta.type === 'text_delta').map(delta => delta.text).join(''), 'hello world')
    assert.equal(deltas.filter(delta => delta.type === 'input_json_delta').map(delta => delta.partial_json).join(''), '{"a":1}')
    const stop = events.find(event => event.name === 'content_block_stop')
    assert.ok(Number.isInteger(stop.payload.index))
    const messageDelta = events.find(event => event.name === 'message_delta')
    assert.equal(messageDelta.payload.delta.stop_reason, 'tool_use')
    assert.equal(messageDelta.payload.usage.output_tokens, 5)
  } finally {
    await gateway.close()
  }
})

test('surfaces an upstream failure as an error frame in streaming and a status in JSON', async () => {
  const { gateway, url, key } = await startGateway(fakeAdapter({ fail: true }))
  try {
    const streaming = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const frames = sseFrames(await streaming.text())
    const error = frames.find(frame => frame.error !== undefined)
    assert.match(error.error.message, /upstream exploded/)

    const json = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(json.status, 500)
    assert.match((await json.json()).error.message, /upstream exploded/)
  } finally {
    await gateway.close()
  }
})

test('answers 404 for unknown paths and 405 for a wrong method', async () => {
  const { gateway, url, key } = await startGateway(fakeAdapter())
  try {
    const unknown = await fetch(`${url}/v1/nope`, { headers: { authorization: `Bearer ${key}` } })
    assert.equal(unknown.status, 404)
    const wrong = await fetch(`${url}/v1/chat/completions`, { headers: { authorization: `Bearer ${key}` } })
    assert.equal(wrong.status, 405)
  } finally {
    await gateway.close()
  }
})

test('publishes gateway.json with the base URLs and key, and close is idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deveco-gateway-address-'))
  try {
    const key = `dfm-${crypto.randomBytes(24).toString('base64url')}`
    const gateway = new DevecoGateway({ adapter: fakeAdapter(), key, port: 0, directory: dir })
    const { url } = await gateway.start()
    const published = JSON.parse(fs.readFileSync(path.join(dir, 'gateway.json'), 'utf8'))
    assert.equal(published.url, url)
    assert.equal(published.key, key)
    assert.equal(published.openaiBaseURL, `${url}/v1`)
    assert.equal(published.anthropicBaseURL, url)
    await gateway.close()
    await gateway.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
