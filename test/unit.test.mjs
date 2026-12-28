import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DevecoAdapter, buildRequestBody } from '../lib/adapter.js'
import { DevecoAuth, DevecoCatalog, DevecoError, loadDevEcoAuth, normalizeModelConfig, devecoPaths } from '../lib/deveco.js'
import { toOpenAiMessages, toOpenAiTools } from '../lib/messages.js'
import { BlockSink, SseParser, mapUsage, upstreamError } from '../lib/stream.js'

const MODEL = {
  id: 'Example-DevEco-Model',
  name: 'Example-DevEco-Model',
  description: 'mep',
  contextWindow: 1048576,
  maxOutput: 1000,
  thinkingMode: 'on',
  reasoningEfforts: ['low', 'high', 'max'],
  defaultEffort: 'high',
  toolCall: true,
  upstreamInputModalities: ['text', 'image'],
}

function rawCatalog() {
  return {
    code: 200,
    body: {
      inner_models: [{
        protocol: 'openai',
        group_name: 'mep',
        group_name_cn: 'mep',
        model_configs: [
          {
            id: 0,
            model_id: 'Example-DevEco-Model',
            thinking_mode: 'on',
            input_modalities: ['text', 'image'],
            context_window: 1048576,
            output: 131072,
            tool_call_mode: 'tool_calls',
            reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
          },
          {
            id: 1,
            model_id: 'Helper-Only-Model',
            thinking_mode: 'configurable',
            input_modalities: ['text'],
            context_window: 32768,
            output: 8192,
            tool_call_mode: 'none',
          },
        ],
        task_default_model_map: { blacklist: 'Helper-Only-Model' },
      }],
    },
  }
}

function sse(payloads) {
  return payloads.map(payload => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`).join('')
}

function mockAdapter({ auth = { getToken: async () => 'test-token' }, catalog = { get: async () => [MODEL] }, fetchImpl, config = {} } = {}) {
  return new DevecoAdapter({
    auth,
    catalog,
    fetchImpl,
    config: {
      endpoint: 'https://gateway.invalid/v2',
      clientVersion: '9.9.9',
      toolImprovementEnabled: false,
      rateLimitDelaysMs: [0],
      ...config,
    },
  })
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('normalizes live DevEco models and removes upstream blacklisted entries', () => {
  const models = normalizeModelConfig(rawCatalog())
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'Example-DevEco-Model')
  assert.equal(models[0].contextWindow, 1048576)
  assert.deepEqual(models[0].reasoningEfforts, ['low', 'high', 'max'])
  assert.equal(models[0].defaultEffort, 'high')
  assert.deepEqual(models[0].upstreamInputModalities, ['text', 'image'])
})

test('resolves hostile Windows path overrides only where configured', () => {
  const paths = devecoPaths({ DEVECO_CONFIG_DIR: 'C:/tmp/cfg', DEVECO_DATA_DIR: 'C:/tmp/data', DEVECO_CACHE_DIR: 'C:/tmp/cache' })
  assert.deepEqual(paths, { configDir: 'C:/tmp/cfg', dataDir: 'C:/tmp/data', cacheDir: 'C:/tmp/cache' })
})

test('projects current and legacy DSH tool histories onto OpenAI chat messages', () => {
  const rows = toOpenAiMessages([
    { role: 'system', content: [{ type: 'text', text: 'rules' }] },
    { role: 'user', content: [{ type: 'text', text: 'weather?' }] },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'hidden thought' },
        { type: 'text', text: 'checking' },
        { type: 'tool-call', id: 'call_1', name: 'lookup_weather', arguments: '{"city":"Shanghai"}' },
        { type: 'tool-call', id: 'call_2', name: 'never_answered', arguments: '{}' },
      ],
    },
    { role: 'tool', source: { kind: 'tool', callId: 'call_1' }, content: [{ type: 'text', text: '23C sunny' }] },
    { role: 'tool', source: { kind: 'tool', callId: 'call_orphan' }, content: [{ type: 'text', text: 'stale result' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'It is sunny.' }] },
    // A v3-style user wrapper with a tool result followed by new user text.
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_3', name: 'read', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_3', content: [{ type: 'text', text: 'file body' }] }, { type: 'text', text: 'now explain' }] },
  ])
  assert.equal(rows[0].role, 'system')
  assert.equal(rows[1].role, 'user')
  assert.equal(rows[2].role, 'assistant')
  assert.equal(rows[2].content, 'checking')
  assert.deepEqual(rows[2].tool_calls.map(call => call.id), ['call_1'])
  assert.equal(rows[3].role, 'tool')
  assert.equal(rows[3].tool_call_id, 'call_1')
  assert.equal(rows[4].content, 'It is sunny.')
  assert.equal(rows[6].role, 'tool')
  assert.equal(rows[6].content, 'file body')
  assert.equal(rows[7].role, 'user')
  assert.equal(rows[7].content, 'now explain')
  assert.ok(!rows.some(row => row.role === 'tool' && row.tool_call_id === 'call_orphan'))
  assert.ok(!rows.some(row => row.tool_calls?.some(call => call.id === 'call_2')))
})

test('projects tool definitions and defaults missing schemas', () => {
  const tools = toOpenAiTools([
    { name: 'lookup_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
    { name: 'noargs', description: 'does nothing' },
    { description: 'invalid without name' },
  ])
  assert.equal(tools.length, 2)
  assert.equal(tools[0].type, 'function')
  assert.equal(tools[0].function.name, 'lookup_weather')
  assert.deepEqual(tools[1].function.parameters, { type: 'object', properties: {} })
})

test('builds the DevEco Chat Completions request with tools and reasoning enabled', () => {
  const body = buildRequestBody({ ...MODEL, defaultMaxTokens: 500 }, {
    system: 'be concise',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [{ name: 'lookup_weather', description: 'weather', parameters: { type: 'object', properties: {} } }],
    reasoningEffort: 'max',
    maxTokens: 100000,
  })
  assert.equal(body.model, 'Example-DevEco-Model')
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[1].content, 'hi')
  assert.equal(body.tools[0].function.name, 'lookup_weather')
  assert.deepEqual(body.thinking, { type: 'enabled' })
  assert.equal(body.reasoning_effort, 'max')
  assert.equal(body.max_tokens, 1000)
  assert.equal(body.stream, true)
})

test('maps streamed reasoning, text, split tool calls, usage, and finish', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return new Response(sse([
      { choices: [{ index: 0, delta: { reasoning_content: 'think ' } }] },
      { choices: [{ index: 0, delta: { content: 'hello ', reasoning_content: 'more' } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Shanghai"}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 7 } } },
      '[DONE]',
    ]), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
  }
  const authCalls = []
  const auth = { getToken: async options => { authCalls.push(options); return 'test-token' } }
  const adapter = mockAdapter({ auth, fetchImpl })
  const resolved = await adapter.resolveModel('deveco-free-model', MODEL.id)
  assert.equal(resolved.id, MODEL.id)
  assert.equal(resolved.reasoning.defaultEffort, 'high')
  assert.equal(resolved.inputModalities[0], 'text')
  assert.equal(resolved.defaultMaxTokens, 1000)
  const chunks = await collect(adapter.stream({
    provider: 'deveco-free-model',
    model: MODEL.id,
    sessionId: 'session-test-1',
    system: 'be concise',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [{ name: 'lookup_weather', description: 'weather', parameters: { type: 'object', properties: {} } }],
    reasoningEffort: 'max',
    maxTokens: 123,
  }, resolved))

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://gateway.invalid/v2/chat/completions')
  const headers = calls[0].init.headers
  assert.equal(headers.authorization, 'Bearer test-token')
  assert.equal(headers['x-deveco-client'], 'deveco-code@9.9.9')
  assert.match(headers['x-deveco-session'], /^ses_[a-f0-9]{26}$/)
  assert.match(headers['x-deveco-task'], /^msg_[a-f0-9]{26}$/)
  assert.match(headers['chat-id'], /^[a-f0-9]{32}$/)
  assert.equal(headers['session-id'], headers['x-deveco-session'])
  assert.equal(headers['x-deveco-improvement-enabled'], 'false')
  assert.equal(typeof headers['user-agent'], 'string')
  assert.equal(calls[0].body.reasoning_effort, 'max')
  assert.deepEqual(calls[0].body.thinking, { type: 'enabled' })
  assert.equal(calls[0].body.max_tokens, 123)
  assert.equal(calls[0].body.tools[0].function.name, 'lookup_weather')
  assert.deepEqual(authCalls, [{ forceRefresh: false }])

  const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  assert.deepEqual(blocks.map(block => block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(blocks[0].text, 'think more')
  assert.equal(blocks[1].text, 'hello ')
  assert.deepEqual(blocks[2], { type: 'tool-call', id: 'call_1', name: 'lookup_weather', arguments: '{"city":"Shanghai"}' })
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage').usage, {
    inputTokens: 6,
    outputTokens: 20,
    totalTokens: 30,
    cacheReadTokens: 4,
    reasoningTokens: 7,
  })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('uses a stable DevEco session for the same DSH session and a fresh task id per call', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push(init.headers)
    return new Response(sse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }, '[DONE]']), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  const adapter = mockAdapter({ fetchImpl })
  const options = { provider: 'deveco-free-model', model: MODEL.id, sessionId: 'session-abc', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  await collect(adapter.stream(options))
  await collect(adapter.stream(options))
  assert.equal(seen[0]['x-deveco-session'], seen[1]['x-deveco-session'])
  assert.equal(seen[0]['chat-id'], seen[1]['chat-id'])
  assert.notEqual(seen[0]['x-deveco-task'], seen[1]['x-deveco-task'])
})

test('refreshes once and replays an identically built request after HTTP 401', async () => {
  const fetchImpl = async (_url, init) => {
    if (JSON.parse(init.body).messages.some(message => message.role === 'user')) {
      // The second fetch has the headers of a fresh auth attempt too.
    }
    callCount += 1
    if (callCount === 1) return new Response('{"error":{"message":"expired"}}', { status: 401, headers: { 'content-type': 'application/json' } })
    return new Response(sse([{ choices: [{ index: 0, delta: { content: 'retried' }, finish_reason: 'stop' }] }, '[DONE]']), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  let callCount = 0
  const authCalls = []
  const auth = { getToken: async options => { authCalls.push(options.forceRefresh); return options.forceRefresh ? 'fresh-token' : 'stale-token' } }
  const seenAuth = []
  const adapter = mockAdapter({
    auth,
    fetchImpl: async (url, init) => {
      seenAuth.push(init.headers.authorization)
      return fetchImpl(url, init)
    },
  })
  const chunks = await collect(adapter.stream({
    provider: 'deveco-free-model', model: MODEL.id, sessionId: 'session-retry',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  assert.deepEqual(authCalls, [false, true])
  assert.deepEqual(seenAuth, ['Bearer stale-token', 'Bearer fresh-token'])
  assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.text, 'retried')
})

test('two consecutive 401 responses become actionable re-login guidance', async () => {
  let requests = 0
  const authCalls = []
  const adapter = mockAdapter({
    auth: {
      getToken: async options => {
        authCalls.push(Boolean(options?.forceRefresh))
        return options?.forceRefresh ? 'fresh-token' : 'stale-token'
      },
    },
    fetchImpl: async () => {
      requests += 1
      return new Response('{"error":{"message":"expired or revoked"}}', { status: 401, headers: { 'content-type': 'application/json' } })
    },
  })
  const chunks = await collect(adapter.stream({
    provider: 'deveco-free-model', model: MODEL.id, sessionId: 'session-two-401',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  const finish = chunks.at(-1)
  assert.equal(requests, 2)
  assert.deepEqual(authCalls, [false, true])
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'INVALID_CREDENTIAL')
  assert.equal(finish.reason.failure.status, 401)
  assert.match(finish.reason.failure.message, /deveco auth login/)
  assert.match(finish.reason.failure.message, /reload the DSH window/)
})

test('turns a 200 SSE error envelope into a retryable terminal failure', async () => {
  const fetchImpl = async () => new Response(
    'event: error\ndata: {"error":{"message":"The server is busy.","type":"ModelServiceRateLimit","code":"403"}}\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
  const adapter = mockAdapter({ fetchImpl })
  const chunks = await collect(adapter.stream({
    provider: 'deveco-free-model', model: MODEL.id, sessionId: 'session-busy',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'RATE_LIMIT')
  assert.equal(finish.reason.failure.status, 403)
  assert.match(finish.reason.failure.message, /server is busy/)
})

test('classifies DevEco\'s in-stream UserSessionLimitExceeded 403 as a rate limit and says what to do', async () => {
  const fetchImpl = async () => new Response(
    'event: error\ndata: {"error":{"message":"New session request rate exceeded. Please retry later or set up a custom model.","type":"UserSessionLimitExceeded","code":"403"}}\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
  const adapter = mockAdapter({ fetchImpl, config: { rateLimitRetries: 0 } })
  const chunks = await collect(adapter.stream({
    provider: 'deveco-free-model', model: MODEL.id, sessionId: 'session-session-limit',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  // The embedded 403 must not be read as a permission failure.
  assert.equal(finish.reason.failure.code, 'RATE_LIMIT')
  assert.equal(finish.reason.failure.status, 403)
  assert.match(finish.reason.failure.message, /New session request rate exceeded/)
  assert.match(finish.reason.failure.message, /new sessions/)
  assert.match(finish.reason.failure.message, /current conversation/)
})

test('treats a high-demand queue notice as retryable rate limiting', () => {
  const error = upstreamError(200, {
    error: {
      message: 'The model is currently under high demand. You are now in position 85 of the queue. Thank you for your patience.',
      type: 'QueueError',
    },
  })
  assert.equal(error.code, 'RATE_LIMIT')
  assert.match(error.message, /retry shortly|later/i)
})

test('retries an in-stream rate limit before delivering and succeeds on the next attempt', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    if (calls === 1) {
      return new Response(
        'event: error\ndata: {"error":{"message":"New session request rate exceeded.","type":"UserSessionLimitExceeded","code":"403"}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    return new Response(sse([{ choices: [{ index: 0, delta: { content: 'recovered' }, finish_reason: 'stop' }] }, '[DONE]']), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  const adapter = mockAdapter({ fetchImpl })
  const chunks = await collect(adapter.stream({
    provider: 'deveco-free-model', model: MODEL.id, sessionId: 'session-limit-recover',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  assert.equal(calls, 2)
  const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  assert.equal(blocks.map(block => block.text).join(''), 'recovered')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('does not retry a rate limit once answer content was already delivered', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response(sse([
      { choices: [{ index: 0, delta: { content: 'partial answer' } }] },
      { error: { message: 'New session request rate exceeded.', type: 'UserSessionLimitExceeded', code: '403' } },
      '[DONE]',
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const adapter = mockAdapter({ fetchImpl })
  const chunks = await collect(adapter.stream({
    provider: 'deveco-free-model', model: MODEL.id, sessionId: 'session-limit-after-delivery',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }))
  assert.equal(calls, 1)
  const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  assert.equal(blocks.map(block => block.text).join(''), 'partial answer')
  assert.equal(chunks.at(-1).reason.failure.code, 'RATE_LIMIT')
})

test('SSE parser handles CRLF, split chunks, comments, and multi-line data', () => {
  const parser = new SseParser()
  const events = [
    ...parser.feed('id: 1\r\ndata: {"a":'),
    ...parser.feed('1}\r\n\r\n: keepalive\n\nevent: done\ndata: line1\ndata: line2\n\n'),
    ...parser.flush(),
  ]
  assert.deepEqual(events, [
    { event: '', data: '{"a":1}' },
    { event: 'done', data: 'line1\nline2' },
  ])
})

test('usage mapping subtracts cached prompt tokens and retains reasoning counts', () => {
  assert.deepEqual(mapUsage({
    prompt_tokens: 100,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 80 },
    completion_tokens_details: { reasoning_tokens: 12 },
  }), { inputTokens: 20, outputTokens: 20, totalTokens: 120, cacheReadTokens: 80, reasoningTokens: 12 })
  assert.equal(mapUsage(null), undefined)
})

test('block sink buffers repeated tool names and emits indexed blocks', () => {
  const out = []
  const sink = new BlockSink(chunk => out.push(chunk))
  sink.reasoning('think')
  sink.text('hello')
  sink.toolDelta({ index: 0, id: 'call_1', function: { name: 'look' } })
  sink.toolDelta({ index: 0, function: { name: 'up' } })
  sink.toolDelta({ index: 0, function: { arguments: '{"q":' } })
  sink.toolDelta({ index: 0, function: { arguments: '"x"}' } })
  sink.closeAll()
  const end = out.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  assert.deepEqual(end.map(block => block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(end[2].name, 'lookup')
  assert.equal(end[2].arguments, '{"q":"x"}')
})

function sealRaw(data, key) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
  return { ciphertext: ciphertext.toString('base64'), iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64') }
}

function sealBlob(text, key) {
  return { version: 1, algorithm: 'aes-256-gcm', ...sealRaw(Buffer.from(text, 'utf8'), key), timeStamp: Date.now() }
}

function makeAuthFixture({ expires = Date.now() + 60 * 60 * 1000 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-deveco-free-model-test-'))
  const paths = { configDir: path.join(root, 'config'), dataDir: path.join(root, 'data'), cacheDir: path.join(root, 'cache') }
  fs.mkdirSync(path.join(paths.configDir, 'keys'), { recursive: true })
  fs.mkdirSync(paths.dataDir, { recursive: true })
  const kek = crypto.randomBytes(32)
  const dek = crypto.randomBytes(32)
  const wrapped = sealRaw(dek, kek)
  fs.writeFileSync(path.join(paths.configDir, 'keys', 'kek-v1.bin'), kek)
  fs.writeFileSync(path.join(paths.configDir, 'token.dek'), JSON.stringify({
    version: 1, algorithm: 'aes-256-gcm', kekId: 'kek-v1', encryptedDek: wrapped.ciphertext, iv: wrapped.iv, authTag: wrapped.authTag, timeStamp: Date.now(),
  }))
  const jwt = `e30.${Buffer.from(JSON.stringify({ userId: 'tester', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`
  fs.writeFileSync(path.join(paths.configDir, 'token.enc'), JSON.stringify(sealBlob(jwt, dek)))
  fs.writeFileSync(path.join(paths.dataDir, 'auth.json'), JSON.stringify({
    deveco: {
      type: 'oauth', access: sealBlob('fixture-access', dek), refresh: sealBlob('', dek),
      isRealName: true, expires,
    },
  }, null, 2))
  return { root, paths, dek, jwt }
}

test('reads the machine-local DevEco auth envelope without changing it', () => {
  const fixture = makeAuthFixture()
  try {
    const auth = loadDevEcoAuth(fixture.paths)
    assert.equal(auth.access, 'fixture-access')
    assert.equal(auth.jwt, fixture.jwt)
    assert.equal(auth.isRealName, true)
    assert.equal(auth.expires > Date.now(), true)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('missing DevEco login produces an actionable auth error', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-deveco-free-model-missing-'))
  try {
    assert.throws(() => loadDevEcoAuth({ configDir: path.join(root, 'c'), dataDir: path.join(root, 'd'), cacheDir: path.join(root, 'x') }), error => {
      assert.ok(error instanceof DevecoError)
      assert.equal(error.code, 'DEVECO_AUTH_REQUIRED')
      assert.match(error.message, /deveco auth login/)
      return true
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('refreshes an expired DevEco access token with the CLI JWT and persists it encrypted', async () => {
  const fixture = makeAuthFixture({ expires: Date.now() - 100 })
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), headers: init.headers })
    return new Response(JSON.stringify({
      status: true,
      userInfo: { accessToken: 'refreshed-access', refreshToken: 'refreshed-refresh', realName: 'true', nationalCode: 'CN' },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const auth = new DevecoAuth({ paths: fixture.paths, fetchImpl })
    const token = await auth.getToken()
    assert.equal(token, 'refreshed-access')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://cn.devecostudio.huawei.com/authrouter/auth/api/jwToken/check')
    assert.equal(requests[0].headers.refresh, 'true')
    assert.equal(requests[0].headers.jwtToken, fixture.jwt)
    const after = loadDevEcoAuth(fixture.paths)
    assert.equal(after.access, 'refreshed-access')
    assert.equal(after.refresh, 'refreshed-refresh')
    assert.ok(after.expires > Date.now() + 29 * 60 * 1000)
    const onDisk = fs.readFileSync(path.join(fixture.paths.dataDir, 'auth.json'), 'utf8')
    assert.ok(!onDisk.includes('refreshed-access'))
    assert.ok(!onDisk.includes('refreshed-refresh'))
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('upstream errors map transport-like and rate-limit failures to stable codes', () => {
  const error = upstreamError(429, { error: { message: 'slow down', type: 'rate_limit_error' } })
  assert.equal(error.code, 'RATE_LIMIT')
  assert.equal(error.status, 429)
  const invalid = upstreamError(400, { error: { message: 'bad request' } })
  assert.equal(invalid.code, 'CLIENT_ERROR')
})

test('model catalog does not hide a missing or rejected DevEco sign-in behind stale CLI cache', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-deveco-free-model-catalog-auth-'))
  try {
    fs.writeFileSync(path.join(dir, 'deveco-models-aaaaaaaa.json'), JSON.stringify(rawCatalog()))
    const auth = { getToken: async () => { throw new DevecoError('DevEco sign-in required', { code: 'DEVECO_AUTH_REQUIRED' }) } }
    const catalog = new DevecoCatalog(auth, { cacheDir: dir, fetchImpl: async () => { throw new Error('should not be called') } })
    await assert.rejects(() => catalog.get(), error => error.code === 'DEVECO_AUTH_REQUIRED' && /sign-in required/.test(error.message))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('model catalog falls back to the newest DevEco CLI cache only after authentication succeeds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-deveco-free-model-catalog-cache-'))
  try {
    fs.writeFileSync(path.join(dir, 'deveco-models-bbbbbbbb.json'), JSON.stringify(rawCatalog()))
    const auth = { getToken: async () => 'valid-token' }
    const warnings = []
    const catalog = new DevecoCatalog(auth, {
      cacheDir: dir,
      clientVersion: 'unit-test',
      fetchImpl: async () => { throw new Error('network offline') },
      logger: { warn: message => warnings.push(message) },
    })
    const models = await catalog.get({ force: true })
    assert.deepEqual(models.map(model => model.id), ['Example-DevEco-Model'])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /using DevEco CLI cache/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
