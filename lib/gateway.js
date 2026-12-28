/**
 * Local OpenAI/Anthropic-compatible gateway for the DevEco Code provider.
 *
 * Other agents on this machine (Claude Code, Cline, OpenCode, another DSH
 * install, a script) cannot call DSH's browser server: those routes are gated by
 * the DSH session cookie. This listener is its own loopback HTTP server with its
 * own bearer key, like the reference plugin's forward listener — one port the
 * user owns, one key every caller presents.
 *
 * Wires:
 * - OpenAI Chat Completions: `POST /v1/chat/completions` (`stream` optional)
 * - OpenAI model list:      `GET  /v1/models`
 * - Anthropic Messages:     `POST /v1/messages` (`stream` optional)
 * - Liveness:               `GET  /health` (no key; exposes no secret)
 *
 * The `/v1` prefix is optional on the two completion paths, so both
 * `http://127.0.0.1:18901/v1` and `http://127.0.0.1:18901` work as a base URL.
 *
 * @module lib/gateway.js
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DevecoError, PROVIDER_ID } from './deveco.js'

const MAX_BODY_BYTES = 8 * 1024 * 1024
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])
const MODEL_PREFIXES = [`${PROVIDER_ID}/`, 'deveco/', 'deveco-code/']
export const DEFAULT_GATEWAY_PORT = 18901

/** One HTTP status plus a wire-shaped error body. */
class HttpError extends Error {
  constructor(status, message, type = 'invalid_request_error', code = undefined) {
    super(message)
    this.status = status
    this.type = type
    this.code = code
  }
}

/** Strip an optional provider prefix from a caller-supplied model id. */
export function normalizeModelId(value) {
  if (typeof value !== 'string') return ''
  const id = value.trim()
  for (const prefix of MODEL_PREFIXES) {
    if (id.toLowerCase().startsWith(prefix)) return id.slice(prefix.length)
  }
  return id
}

/** Resolve DSH's home directory the same way the reference plugin does. */
export function resolveDshHome(env = process.env) {
  const explicit = env.DSH_HOME
  return typeof explicit === 'string' && explicit !== '' ? explicit : path.join(os.homedir(), '.dsh')
}

/** Read a persisted gateway key, minting one on first use (0600 file). */
export function loadOrCreateGatewayKey(directory) {
  const file = path.join(directory, 'gateway-key')
  try {
    const stored = fs.readFileSync(file, 'utf8').trim()
    if (/^dfm-[A-Za-z0-9_-]{20,}$/.test(stored)) return { key: stored, file, created: false }
  } catch {}
  const key = `dfm-${crypto.randomBytes(24).toString('base64url')}`
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600 })
  return { key, file, created: true }
}

/** Constant-time bearer-key comparison; an empty key never matches. */
export function tokenMatches(presented, expected) {
  if (typeof presented !== 'string' || presented === '' || typeof expected !== 'string' || expected === '') return false
  const a = crypto.createHash('sha256').update(presented).digest()
  const b = crypto.createHash('sha256').update(expected).digest()
  return crypto.timingSafeEqual(a, b)
}

function presentKey(req, url) {
  const header = req.headers.authorization
  if (typeof header === 'string' && /^bearer\s+/i.test(header)) return header.replace(/^bearer\s+/i, '').trim()
  const apiKey = req.headers['x-api-key']
  if (typeof apiKey === 'string' && apiKey !== '') return apiKey.trim()
  const query = url.searchParams.get('key')
  if (typeof query === 'string' && query !== '') return query
  return ''
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, `request body exceeds ${MAX_BODY_BYTES} bytes`, 'invalid_request_error', 'body_too_large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  let parsed
  try { parsed = JSON.parse(text) } catch {
    throw new HttpError(400, 'request body is not valid JSON', 'invalid_request_error', 'invalid_json')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'request body must be a JSON object', 'invalid_request_error', 'invalid_json')
  }
  return parsed
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/** Map DSH's disjoint TokenUsage onto an OpenAI `usage` object. */
export function openAiUsage(usage) {
  const input = usage?.inputTokens ?? 0
  const cached = usage?.cacheReadTokens ?? 0
  const output = usage?.outputTokens ?? 0
  const body = {
    prompt_tokens: input + cached,
    completion_tokens: output,
    total_tokens: input + cached + output,
  }
  if (cached > 0) body.prompt_tokens_details = { cached_tokens: cached }
  if ((usage?.reasoningTokens ?? 0) > 0) body.completion_tokens_details = { reasoning_tokens: usage.reasoningTokens }
  return body
}

/** Map DSH's disjoint TokenUsage onto an Anthropic `usage` object. */
export function anthropicUsage(usage) {
  return {
    input_tokens: (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0),
    output_tokens: usage?.outputTokens ?? 0,
  }
}

export function openAiFinishReason(reason) {
  if (reason?.kind === 'tool-calls') return 'tool_calls'
  if (reason?.kind === 'max-tokens') return 'length'
  return 'stop'
}

export function anthropicStopReason(reason) {
  if (reason?.kind === 'tool-calls') return 'tool_use'
  if (reason?.kind === 'max-tokens') return 'max_tokens'
  return 'end_turn'
}

function toToolInput(argumentsText) {
  if (typeof argumentsText !== 'string' || argumentsText.trim() === '') return {}
  try {
    const parsed = JSON.parse(argumentsText)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed }
  } catch {
    return { _raw: argumentsText }
  }
}

/** Caller text content -> DSH text blocks. Images become an explicit note. */
function toBlocks(content) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part !== '') blocks.push({ type: 'text', text: part })
      continue
    }
    if (part === null || typeof part !== 'object') continue
    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
      const text = typeof part.text === 'string' ? part.text : ''
      if (text !== '') blocks.push({ type: 'text', text })
    } else if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') {
      blocks.push({ type: 'text', text: '[image input omitted: this provider currently accepts text only]' })
    }
  }
  return blocks
}

function textOf(blocks) {
  return blocks.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

/** OpenAI tool definitions -> DSH flat ToolSchema list. */
function fromOpenAiTools(tools) {
  if (!Array.isArray(tools)) return undefined
  const out = []
  for (const tool of tools) {
    const fn = tool?.type === 'function' && tool.function && typeof tool.function === 'object' ? tool.function : tool
    if (typeof fn?.name !== 'string' || fn.name.trim() === '') continue
    out.push({
      name: fn.name.trim(),
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters !== null && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
    })
  }
  return out.length > 0 ? out : undefined
}

/** Anthropic tool definitions -> DSH flat ToolSchema list. */
function fromAnthropicTools(tools) {
  if (!Array.isArray(tools)) return undefined
  const out = []
  for (const tool of tools) {
    if (typeof tool?.name !== 'string' || tool.name.trim() === '') continue
    const schema = tool.input_schema ?? tool.parameters
    out.push({
      name: tool.name.trim(),
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: schema !== null && typeof schema === 'object' ? schema : { type: 'object', properties: {} },
    })
  }
  return out.length > 0 ? out : undefined
}

/** Convert OpenAI Chat Completions messages into DSH message vocabulary. */
export function fromOpenAiMessages(messages) {
  const systemParts = []
  const out = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    if (role === 'system' || role === 'developer') {
      const blocks = toBlocks(message.content)
      const text = textOf(blocks)
      if (text !== '') systemParts.push(text)
      continue
    }
    if (role === 'tool' || role === 'function') {
      const callId = typeof message.tool_call_id === 'string' ? message.tool_call_id
        : typeof message.name === 'string' ? message.name : ''
      const blocks = toBlocks(message.content)
      out.push({ role: 'tool', source: { kind: 'tool', callId }, content: blocks.length > 0 ? blocks : [{ type: 'text', text: '(no output)' }], ...(message.is_error === true ? { isError: true } : {}) })
      continue
    }
    if (role === 'assistant') {
      const blocks = toBlocks(message.content)
      if (typeof message.reasoning_content === 'string' && message.reasoning_content !== '') {
        blocks.unshift({ type: 'reasoning', text: message.reasoning_content })
      }
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const fn = call?.function ?? {}
        const id = typeof call?.id === 'string' ? call.id : ''
        const name = typeof fn.name === 'string' ? fn.name : ''
        if (id === '' || name === '') continue
        blocks.push({ type: 'tool-call', id, name, arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}) })
      }
      if (blocks.length > 0) out.push({ role: 'assistant', content: blocks })
      continue
    }
    if (role === 'user') {
      const blocks = toBlocks(message.content)
      if (blocks.length > 0) out.push({ role: 'user', content: blocks })
    }
  }
  return { system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined, messages: out }
}

/** Convert Anthropic Messages into DSH message vocabulary, including tool results. */
export function fromAnthropicMessages(messages, system) {
  const systemText = typeof system === 'string'
    ? system
    : Array.isArray(system)
      ? system.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n\n')
      : undefined
  const out = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const parts = Array.isArray(message.content) ? message.content : toBlocks(message.content)
    if (role === 'assistant') {
      const blocks = []
      for (const part of parts) {
        if (typeof part === 'string') { if (part !== '') blocks.push({ type: 'text', text: part }); continue }
        if (part === null || typeof part !== 'object') continue
        if (part.type === 'text' && typeof part.text === 'string' && part.text !== '') blocks.push({ type: 'text', text: part.text })
        else if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking !== '') blocks.push({ type: 'reasoning', text: part.thinking })
        else if (part.type === 'tool_use' && typeof part.id === 'string' && typeof part.name === 'string') {
          blocks.push({ type: 'tool-call', id: part.id, name: part.name, arguments: JSON.stringify(part.input ?? {}) })
        }
      }
      if (blocks.length > 0) out.push({ role: 'assistant', content: blocks })
      continue
    }
    const blocks = []
    for (const part of parts) {
      if (typeof part === 'string') { if (part !== '') blocks.push({ type: 'text', text: part }); continue }
      if (part === null || typeof part !== 'object') continue
      if (part.type === 'text' && typeof part.text === 'string' && part.text !== '') blocks.push({ type: 'text', text: part.text })
      else if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
        const inner = toBlocks(part.content)
        out.push({
          role: 'tool',
          source: { kind: 'tool', callId: part.tool_use_id },
          content: inner.length > 0 ? inner : [{ type: 'text', text: '(no output)' }],
          ...(part.is_error === true ? { isError: true } : {}),
        })
      } else if (part.type === 'image') {
        blocks.push({ type: 'text', text: '[image input omitted: this provider currently accepts text only]' })
      }
    }
    if (blocks.length > 0) out.push({ role: 'user', content: blocks })
  }
  return { system: systemText, messages: out }
}

/** The local gateway. One instance owns one listener. */
export class DevecoGateway {
  constructor({ adapter, key, host = '127.0.0.1', port = DEFAULT_GATEWAY_PORT, logger, directory }) {
    this.adapter = adapter
    this.key = key
    this.host = host
    this.port = port
    this.logger = logger
    this.directory = directory
    this.server = undefined
    this.url = ''
  }

  /** Bind the listener. A non-loopback host is refused, never rebound. */
  async start() {
    if (this.server !== undefined) return { url: this.url, port: this.port }
    if (!LOOPBACK_HOSTS.has(this.host)) {
      throw new DevecoError(
        `本地网关只允许绑定回环地址，收到 "${this.host}"。 / The local gateway binds a loopback address only; got "${this.host}".`,
        { code: 'CLIENT_ERROR' },
      )
    }
    if (!this.key) throw new DevecoError('本地网关缺少访问密钥。 / The local gateway has no access key.', { code: 'CLIENT_ERROR' })
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch(error => this.#fail(error, res))
    })
    server.headersTimeout = 30_000
    server.requestTimeout = 0
    await new Promise((resolve, reject) => {
      const onError = error => { server.off('listening', onListening); reject(error) }
      const onListening = () => { server.off('error', onError); resolve() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.port, this.host)
    }).catch(error => {
      throw new DevecoError(
        `本地网关无法监听 ${this.host}:${this.port}（${error?.code ?? error?.message}）。修改 gateway.port 后重试。 / The local gateway could not bind ${this.host}:${this.port} (${error?.code ?? error?.message}). Change gateway.port and retry.`,
        { code: 'CLIENT_ERROR', cause: error },
      )
    })
    const address = server.address()
    this.port = typeof address === 'object' && address !== null ? address.port : this.port
    this.url = `http://${this.host.includes(':') ? `[${this.host}]` : this.host}:${this.port}`
    this.server = server
    this.#writeAddress()
    return { url: this.url, port: this.port }
  }

  /** Publish url and key for other local agents; the key file stays 0600. */
  #writeAddress() {
    if (!this.directory) return
    try {
      fs.mkdirSync(this.directory, { recursive: true })
      const file = path.join(this.directory, 'gateway.json')
      fs.writeFileSync(file, JSON.stringify({
        url: this.url,
        key: this.key,
        openaiBaseURL: `${this.url}/v1`,
        anthropicBaseURL: this.url,
        wires: ['openai-chat-completions', 'anthropic-messages'],
        updatedAt: new Date().toISOString(),
      }, null, 2), { mode: 0o600 })
    } catch (error) {
      this.logger?.warn?.(`deveco-free-model: could not write gateway.json (${error?.message ?? error})`)
    }
  }

  async close() {
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    await new Promise(resolve => server.close(() => resolve()))
  }

  async #authorize(req, url) {
    if (!tokenMatches(presentKey(req, url), this.key)) {
      throw new HttpError(401, 'missing or invalid API key; send Authorization: Bearer <key> or x-api-key', 'authentication_error', 'invalid_api_key')
    }
  }

  async #models() {
    const listed = await this.adapter.listModels(PROVIDER_ID)
    return Array.isArray(listed) ? listed : []
  }

  async #requireModel(requested) {
    const id = normalizeModelId(requested)
    if (id === '') throw new HttpError(400, 'model is required', 'invalid_request_error', 'model_required')
    const models = await this.#models()
    const found = models.find(model => model.id === id)
    if (found === undefined) {
      const available = models.map(model => model.id).join(', ') || '(none)'
      throw new HttpError(404, `unknown model "${requested}"; available: ${available}`, 'invalid_request_error', 'model_not_found')
    }
    return found
  }

  #stream(modelId, options, signal) {
    return this.adapter.stream({
      provider: PROVIDER_ID,
      model: modelId,
      messages: options.messages,
      system: options.system,
      tools: options.tools,
      maxTokens: options.maxTokens,
      reasoningEffort: options.reasoningEffort,
      sessionId: options.sessionId,
      purpose: 'gateway',
      signal,
    })
  }

  #fail(error, res) {
    if (res.headersSent) {
      try { res.end() } catch {}
      return
    }
    const status = error instanceof HttpError ? error.status
      : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status
        : 502
    sendJson(res, status, { error: { message: error?.message ?? String(error), type: error?.type ?? 'upstream_error', code: error?.code } })
  }

  async handle(req, res) {
    let url
    try { url = new URL(req.url ?? '/', 'http://localhost') } catch {
      return sendJson(res, 400, { error: { message: 'invalid request URL', type: 'invalid_request_error' } })
    }
    const route = url.pathname.replace(/\/+$/, '') || '/'
    try {
      // Clients commonly probe GET / (or GET /v1) before trusting a base URL:
      // an OpenAI-compatible client treats a non-JSON or 404 answer there as an
      // unusable endpoint, and some Anthropic clients read `/v1` for capability
      // discovery. Neither probe carries a secret, so both answer without the key.
      if ((route === '/' || route === '/v1') && req.method === 'GET') {
        return sendJson(res, 200, {
          object: 'list',
          service: 'dsh-deveco-free-model',
          provider: PROVIDER_ID,
          openai: `${this.url}/v1`,
          anthropic: this.url,
          data: [{ id: 'deveco-free-model', object: 'provider', owned_by: 'deveco-code' }],
          wires: ['openai-chat-completions', 'anthropic-messages'],
        })
      }
      if (route === '/health' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          service: 'dsh-deveco-free-model',
          provider: PROVIDER_ID,
          wires: ['openai-chat-completions', 'anthropic-messages'],
        })
      }
      if (route === '/v1/models' && req.method === 'GET') {
        await this.#authorize(req, url)
        const models = await this.#models()
        return sendJson(res, 200, {
          object: 'list',
          data: models.map(model => ({ id: model.id, object: 'model', created: 0, owned_by: 'deveco-code' })),
        })
      }
      if ((route === '/v1/chat/completions' || route === '/chat/completions') && req.method === 'POST') {
        await this.#authorize(req, url)
        const body = await readJsonBody(req)
        const model = await this.#requireModel(body.model)
        return await this.#openAiChat(req, res, body, model)
      }
      if ((route === '/v1/messages' || route === '/messages') && req.method === 'POST') {
        await this.#authorize(req, url)
        const body = await readJsonBody(req)
        const model = await this.#requireModel(body.model)
        return await this.#anthropicMessages(req, res, body, model)
      }
      if (['/v1/chat/completions', '/chat/completions', '/v1/messages', '/messages'].includes(route)) {
        throw new HttpError(405, `${req.method} is not allowed on ${route}`, 'invalid_request_error')
      }
      // A POST/other method on the discovery paths is a caller mistake worth naming.
      if (['/', '/v1', '/health'].includes(route)) {
        throw new HttpError(405, `${req.method} is not allowed on ${route}; use GET, or POST /v1/chat/completions or POST /v1/messages`, 'invalid_request_error')
      }
      return sendJson(res, 404, { error: { message: `no route for ${req.method} ${route}`, type: 'invalid_request_error' } })
    } catch (error) {
      return this.#fail(error, res)
    }
  }

  /** OpenAI Chat Completions; DSH blocks are re-projected to the caller's wire. */
  async #openAiChat(req, res, body, model) {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    req.once('aborted', onAbort)
    const id = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`
    const created = Math.floor(Date.now() / 1000)
    const base = { id, object: 'chat.completion.chunk', created, model: model.id }
    const request = fromOpenAiMessages(body.messages)
    const options = {
      messages: request.messages,
      system: request.system ?? (typeof body.system === 'string' ? body.system : undefined),
      tools: fromOpenAiTools(body.tools),
      maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens
        : typeof body.max_completion_tokens === 'number' ? body.max_completion_tokens : undefined,
      reasoningEffort: typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined,
      sessionId: typeof body.session_id === 'string' ? body.session_id : undefined,
    }
    try {
      if (body.stream !== true) {
        const chunks = []
        for await (const chunk of this.#stream(model.id, options, controller.signal)) chunks.push(chunk)
        const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
        const finish = chunks.find(chunk => chunk.type === 'finish')?.reason
        if (finish?.kind === 'error' || finish?.kind === 'aborted') {
          throw Object.assign(new Error(finish?.failure?.message ?? 'DevEco Code request failed'), {
            status: finish?.failure?.status ?? (finish?.kind === 'aborted' ? 499 : 502),
            code: finish?.failure?.code,
          })
        }
        const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('')
        const reasoning = blocks.filter(block => block.type === 'reasoning').map(block => block.text).join('')
        const toolCalls = blocks.filter(block => block.type === 'tool-call').map((block, index) => ({
          id: block.id || `call_${index}`,
          type: 'function',
          function: { name: block.name, arguments: block.arguments === '' ? '{}' : block.arguments },
        }))
        const message = { role: 'assistant', content: text === '' ? (toolCalls.length > 0 ? null : '') : text }
        if (reasoning !== '') message.reasoning_content = reasoning
        if (toolCalls.length > 0) message.tool_calls = toolCalls
        const usage = chunks.find(chunk => chunk.type === 'usage')?.usage
        return sendJson(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model: model.id,
          choices: [{ index: 0, message, finish_reason: openAiFinishReason(finish) }],
          ...(usage === undefined ? {} : { usage: openAiUsage(usage) }),
        })
      }

      const includeUsage = body.stream_options?.include_usage === true
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const write = payload => res.write(`data: ${JSON.stringify(payload)}\n\n`)
      write({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
      let toolIndex = -1
      const openedTools = new Set()
      let finishReason = 'stop'
      let usage
      for await (const chunk of this.#stream(model.id, options, controller.signal)) {
        if (chunk.type === 'reasoning-delta' && chunk.text !== '') {
          write({ ...base, choices: [{ index: 0, delta: { reasoning_content: chunk.text }, finish_reason: null }] })
        } else if (chunk.type === 'text-delta' && chunk.text !== '') {
          write({ ...base, choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }] })
        } else if (chunk.type === 'tool-call-delta') {
          const key = chunk.index ?? 0
          const args = chunk.argumentsDelta ?? ''
          if (!openedTools.has(key)) {
            openedTools.add(key)
            toolIndex += 1
            write({
              ...base,
              choices: [{
                index: 0,
                delta: { tool_calls: [{ index: toolIndex, id: chunk.id || `call_${toolIndex}`, type: 'function', function: { name: chunk.name ?? '', arguments: args } }] },
                finish_reason: null,
              }],
            })
          } else if (args !== '') {
            write({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: toolIndex, function: { arguments: args } }] }, finish_reason: null }] })
          }
        } else if (chunk.type === 'usage') {
          usage = chunk.usage
        } else if (chunk.type === 'finish') {
          if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
            write({ error: { message: chunk.reason?.failure?.message ?? 'DevEco Code request failed', type: 'upstream_error', code: chunk.reason?.failure?.code } })
            res.write('data: [DONE]\n\n')
            return res.end()
          }
          finishReason = openAiFinishReason(chunk.reason)
        }
      }
      write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })
      if (includeUsage && usage !== undefined) write({ ...base, choices: [], usage: openAiUsage(usage) })
      res.write('data: [DONE]\n\n')
      res.end()
    } finally {
      req.off('aborted', onAbort)
    }
  }

  /** Anthropic Messages; same DSH stream, translated to Anthropic SSE events. */
  async #anthropicMessages(req, res, body, model) {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    req.once('aborted', onAbort)
    const id = `msg_${crypto.randomBytes(12).toString('hex')}`
    const request = fromAnthropicMessages(body.messages, body.system)
    const options = {
      messages: request.messages,
      system: request.system,
      tools: fromAnthropicTools(body.tools),
      maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
      reasoningEffort: typeof body.reasoning_effort === 'string'
        ? body.reasoning_effort
        : body.thinking?.type === 'enabled' ? 'high' : undefined,
      sessionId: typeof body.metadata?.user_id === 'string' ? body.metadata.user_id : undefined,
    }
    try {
      if (body.stream !== true) {
        const chunks = []
        for await (const chunk of this.#stream(model.id, options, controller.signal)) chunks.push(chunk)
        const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
        const finish = chunks.find(chunk => chunk.type === 'finish')?.reason
        if (finish?.kind === 'error' || finish?.kind === 'aborted') {
          throw Object.assign(new Error(finish?.failure?.message ?? 'DevEco Code request failed'), {
            status: finish?.failure?.status ?? (finish?.kind === 'aborted' ? 499 : 502),
            code: finish?.failure?.code,
          })
        }
        const content = []
        for (const block of blocks) {
          if (block.type === 'reasoning' && block.text !== '') content.push({ type: 'thinking', thinking: block.text })
          else if (block.type === 'text' && block.text !== '') content.push({ type: 'text', text: block.text })
          else if (block.type === 'tool-call') {
            content.push({ type: 'tool_use', id: block.id || `toolu_${content.length}`, name: block.name, input: toToolInput(block.arguments) })
          }
        }
        return sendJson(res, 200, {
          id,
          type: 'message',
          role: 'assistant',
          model: model.id,
          content,
          stop_reason: anthropicStopReason(finish),
          stop_sequence: null,
          usage: anthropicUsage(chunks.find(chunk => chunk.type === 'usage')?.usage),
        })
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      const event = (name, payload) => res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`)
      event('message_start', {
        type: 'message_start',
        message: {
          id, type: 'message', role: 'assistant', model: model.id,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      })
      event('ping', { type: 'ping' })
      let current
      // Tool calls open on their first named delta; buffered arguments are
      // flushed when the name finally resolves.
      const toolBuffers = new Map()
      let usage
      let stopReason = 'end_turn'
      const closeCurrent = () => {
        if (current === undefined) return
        event('content_block_stop', { type: 'content_block_stop', index: current })
        current = undefined
      }
      for await (const chunk of this.#stream(model.id, options, controller.signal)) {
        if (chunk.type === 'block-start') {
          closeCurrent()
          if (chunk.blockType === 'text') {
            event('content_block_start', { type: 'content_block_start', index: chunk.index, content_block: { type: 'text', text: '' } })
            current = chunk.index
          } else if (chunk.blockType === 'reasoning') {
            event('content_block_start', { type: 'content_block_start', index: chunk.index, content_block: { type: 'thinking', thinking: '' } })
            current = chunk.index
          } else if (chunk.blockType === 'tool-call') {
            toolBuffers.set(chunk.index, { id: '', name: '', args: '' })
          }
        } else if (chunk.type === 'reasoning-delta' && chunk.text !== '') {
          event('content_block_delta', { type: 'content_block_delta', index: chunk.index, delta: { type: 'thinking_delta', thinking: chunk.text } })
        } else if (chunk.type === 'text-delta' && chunk.text !== '') {
          event('content_block_delta', { type: 'content_block_delta', index: chunk.index, delta: { type: 'text_delta', text: chunk.text } })
        } else if (chunk.type === 'tool-call-delta') {
          const index = chunk.index ?? 0
          const entry = toolBuffers.get(index) ?? { id: '', name: '', args: '' }
          toolBuffers.set(index, entry)
          if (chunk.id) entry.id = chunk.id
          if (chunk.name) entry.name = chunk.name
          entry.args += chunk.argumentsDelta ?? ''
          if (entry.name !== '' && entry.id === '') entry.id = `toolu_${crypto.randomBytes(8).toString('hex')}`
          if (entry.name !== '' && !entry.opened) {
            entry.opened = true
            closeCurrent()
            event('content_block_start', {
              type: 'content_block_start',
              index,
              content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} },
            })
            current = index
            if (entry.args !== '') {
              event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: entry.args } })
              entry.args = ''
            }
          } else if (entry.opened && entry.args !== '') {
            event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: entry.args } })
            entry.args = ''
          }
        } else if (chunk.type === 'block-end') {
          const block = chunk.block
          if (block?.type === 'tool-call') {
            const entry = toolBuffers.get(chunk.index) ?? { id: block.id, name: block.name, args: '' }
            if (!entry.opened && (block.name ?? '') !== '') {
              entry.id = entry.id || block.id || `toolu_${crypto.randomBytes(8).toString('hex')}`
              entry.name = block.name
              closeCurrent()
              event('content_block_start', {
                type: 'content_block_start',
                index: chunk.index,
                content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} },
              })
              current = chunk.index
            }
            const pending = entry.args !== '' ? entry.args : entry.opened ? '' : (block.arguments ?? '')
            if (pending !== '' && pending !== '{}') {
              event('content_block_delta', { type: 'content_block_delta', index: chunk.index, delta: { type: 'input_json_delta', partial_json: pending } })
            }
            entry.args = ''
          }
        } else if (chunk.type === 'usage') {
          usage = chunk.usage
        } else if (chunk.type === 'finish') {
          if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
            event('error', { type: 'error', error: { type: 'api_error', message: chunk.reason?.failure?.message ?? 'DevEco Code request failed' } })
            return res.end()
          }
          stopReason = anthropicStopReason(chunk.reason)
        }
      }
      closeCurrent()
      event('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: anthropicUsage(usage) })
      event('message_stop', { type: 'message_stop' })
      res.end()
    } finally {
      req.off('aborted', onAbort)
    }
  }
}
