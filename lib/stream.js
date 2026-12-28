import { DevecoError } from './deveco.js'

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Parse an SSE stream respecting event boundaries and multi-line data fields. */
export class SseParser {
  constructor() {
    this.buffer = ''
    this.data = []
    this.event = ''
  }

  feed(text) {
    this.buffer += text
    const out = []
    let newline
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      this.#line(line, out)
    }
    return out
  }

  flush() {
    const out = []
    if (this.buffer !== '') {
      let line = this.buffer
      this.buffer = ''
      if (line.endsWith('\r')) line = line.slice(0, -1)
      this.#line(line, out)
    }
    this.#line('', out)
    return out
  }

  #line(line, out) {
    if (line === '') {
      if (this.data.length > 0 || this.event !== '') {
        const data = this.data.join('\n').trim()
        const event = this.event
        this.data = []
        this.event = ''
        if (data !== '') out.push({ event, data })
      }
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') this.data.push(value)
    else if (field === 'event') this.event = value
  }
}

/** Decode an SSE byte stream and yield each non-empty `data:` payload. */
export async function* sseEvents(stream, { onDone = () => {} } = {}) {
  const parser = new SseParser()
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    for (const event of parser.feed(text)) {
      if (event.data === '[DONE]') {
        onDone()
        return
      }
      yield event
    }
  }
  const tail = decoder.decode()
  if (tail !== '') {
    for (const event of parser.feed(tail)) {
      if (event.data === '[DONE]') {
        onDone()
        return
      }
      yield event
    }
  }
  for (const event of parser.flush()) {
    if (event.data === '[DONE]') {
      onDone()
      return
    }
    yield event
  }
}

/** Reads a response body as either a single JSON payload or as SSE frames. */
export async function* responsePayloads(response) {
  const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase()
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const text = await response.text()
    try {
      yield JSON.parse(text)
      return
    } catch {
      // Some gateways label an SSE body as application/json. Feed it through
      // the SSE parser instead of losing a valid stream.
      const parser = new SseParser()
      for (const event of [...parser.feed(text), ...parser.flush()]) {
        if (event.data === '[DONE]') return
        try { yield JSON.parse(event.data) } catch {}
      }
      return
    }
  }
  if (!response.body) return
  for await (const event of sseEvents(response.body)) {
    let payload
    try { payload = JSON.parse(event.data) } catch { continue }
    yield payload
  }
}

/** Convert OpenAI prompt/completion usage into DSH's disjoint TokenUsage. */
export function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const prompt = number(usage.prompt_tokens ?? usage.input_tokens)
  const completion = number(usage.completion_tokens ?? usage.output_tokens)
  const cached = number(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens) ?? 0
  const cacheWrite = number(usage.prompt_tokens_details?.cache_write_tokens)
  const reasoning = number(usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens)
  if (prompt === undefined && completion === undefined) return undefined
  const out = {
    inputTokens: Math.max(0, (prompt ?? 0) - cached),
    outputTokens: completion ?? 0,
    totalTokens: (prompt ?? 0) + (completion ?? 0),
  }
  if (cached > 0) out.cacheReadTokens = cached
  if (cacheWrite !== undefined && cacheWrite > 0) out.cacheWriteTokens = cacheWrite
  if (reasoning !== undefined && reasoning > 0) out.reasoningTokens = reasoning
  return out
}

export function reasoningOf(delta) {
  if (!delta || typeof delta !== 'object') return undefined
  for (const field of ['reasoning_content', 'reasoning', 'reasoning_text', 'thinking']) {
    if (typeof delta[field] === 'string' && delta[field] !== '') return delta[field]
  }
  if (Array.isArray(delta.reasoning_details)) {
    const text = delta.reasoning_details.map(part => typeof part?.text === 'string' ? part.text : '').join('')
    if (text !== '') return text
  }
  return undefined
}

export function finishKind(token) {
  if (token === 'tool_calls' || token === 'tool_use' || token === 'function_call') return { kind: 'tool-calls' }
  if (token === 'length' || token === 'max_tokens' || token === 'max_output_tokens') return { kind: 'max-tokens' }
  return { kind: 'stop' }
}

/** Translate an upstream error envelope into a classified, retry-aware failure. */
export function upstreamError(status, payload, retryAfterMs) {
  const error = payload?.error && typeof payload.error === 'object' ? payload.error : payload ?? {}
  const type = typeof error.type === 'string' ? error.type : ''
  const rawMessage = typeof error.message === 'string' && error.message !== ''
    ? error.message
    : typeof payload?.message === 'string' && payload.message !== ''
      ? payload.message
      : `DevEco 模型请求失败（HTTP ${status ?? '未知'}） / DevEco model request failed (HTTP ${status ?? 'unknown'})`
  const embedded = Number(error.code ?? error.status)
  const numericStatus = Number.isInteger(status) && status >= 400 && status <= 599
    ? status
    : Number.isInteger(embedded) && embedded >= 100 && embedded <= 599 ? embedded : undefined
  const joined = `${type} ${rawMessage}`
  // Rate limits are checked before any status branch: DevEco reports them as an
  // in-stream `error` frame inside a 200 response whose embedded `code` is 403,
  // so a status-first classifier filed "new session rate exceeded" as a
  // permission failure and never reached the retry path.
  //
  // `UserSessionLimitExceeded` is an account-level limit on *creating* new
  // sessions, not on tokens or capacity, and it clears on its own; the queue
  // notices ("you are now in position N") are the same shape.
  const rateLimited = /ModelServiceRateLimit|UserSessionLimitExceeded|FreeUsageLimitError|rate[ _-]?limit|rate exceeded|session (?:request )?limit|too many (?:requests|sessions)|server is busy|under high demand|in position \d+ of the queue|overloaded|try again later/i.test(joined)
  let code
  if (status === 429 || rateLimited) code = 'RATE_LIMIT'
  else if (numericStatus === 401) code = 'INVALID_CREDENTIAL'
  else if (numericStatus === 403) code = 'PERMISSION_DENIED'
  else if (numericStatus === 404) code = 'MODEL_NOT_FOUND'
  else if (numericStatus === 408 || numericStatus === 504) code = 'TIMEOUT'
  else if (numericStatus !== undefined && numericStatus >= 500) code = 'SERVER'
  else if (numericStatus !== undefined && numericStatus >= 400) code = 'CLIENT_ERROR'
  else code = 'SERVER'
  const hint = code === 'RATE_LIMIT'
    ? (type === 'UserSessionLimitExceeded' || /new session/i.test(joined)
      ? '这是华为账号级的“新建会话”频率限制，不是额度或容量不足；稍等几十秒再试，或复用当前对话而不是连续新开会话。 / This is a per-account limit on creating new sessions, not a quota or capacity problem. Wait a moment, and continue the current conversation instead of opening many new ones in quick succession.'
      : '上游正在限流或排队，稍后重试即可。 / The upstream is rate limiting or queueing; retry shortly.')
    : ''
  return new DevecoError(`DevEco 模型返回错误：${rawMessage}${type ? `（${type}）` : ''} / DevEco model returned an error: ${rawMessage}${type ? ` (${type})` : ''}${hint === '' ? '' : `\n${hint}`}`, {
    code,
    status: numericStatus,
    type,
    retryAfterMs,
  })
}

export function parseRetryAfter(value, now = Date.now()) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(0, Math.trunc(seconds * 1000))
  const date = Date.parse(value)
  if (Number.isFinite(date)) return Math.max(0, date - now)
  return undefined
}

/**
 * Convert streamed chat deltas into DSH's indexed block protocol. Text and
 * reasoning may arrive in the same delta, and tool calls may be split across
 * any number of chunks; each opens once, accumulates, and closes at the end.
 */
export class BlockSink {
  constructor(emit) {
    this.emit = emit
    this.open = new Map()
    this.next = 0
    this.sawText = false
    this.sawReasoning = false
    this.sawToolCall = false
  }

  slot(key, kind) {
    let block = this.open.get(key)
    if (block) return block
    block = { index: this.next++, kind, text: '', args: '', id: '', name: '', rawName: '' }
    this.open.set(key, block)
    this.emit({ type: 'block-start', index: block.index, blockType: kind })
    return block
  }

  reasoning(delta) {
    if (typeof delta !== 'string' || delta === '') return
    this.sawReasoning = true
    const block = this.slot('reasoning', 'reasoning')
    block.text += delta
    this.emit({ type: 'reasoning-delta', index: block.index, text: delta })
  }

  text(delta) {
    if (typeof delta !== 'string' || delta === '') return
    this.sawText = true
    const block = this.slot('text', 'text')
    block.text += delta
    this.emit({ type: 'text-delta', index: block.index, text: delta })
  }

  toolDelta(call) {
    if (!call || typeof call !== 'object') return
    this.sawToolCall = true
    const key = `tool:${Number.isInteger(call.index) ? call.index : 0}`
    const block = this.slot(key, 'tool-call')
    if (typeof call.id === 'string' && call.id !== '') block.id = call.id
    const fn = call.function && typeof call.function === 'object' ? call.function : {}
    if (typeof fn.name === 'string' && fn.name !== '') {
      // A name can be repeated in full on every chunk or split into fragments.
      block.rawName = fn.name.startsWith(block.rawName) ? fn.name : block.rawName + fn.name
    }
    if (typeof fn.arguments === 'string' && fn.arguments !== '') {
      if (block.name === '' && block.rawName !== '') block.name = block.rawName
      block.args += fn.arguments
      const delta = {
        type: 'tool-call-delta',
        index: block.index,
        id: block.id || '',
        argumentsDelta: fn.arguments,
      }
      if (block.name !== '') delta.name = block.name
      this.emit(delta)
    }
  }

  closeAll() {
    for (const block of this.open.values()) {
      if (block.kind === 'text' && block.text !== '') {
        this.emit({ type: 'block-end', index: block.index, block: { type: 'text', text: block.text } })
      } else if (block.kind === 'reasoning' && block.text !== '') {
        this.emit({ type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } })
      } else if (block.kind === 'tool-call') {
        if (block.rawName !== '') block.name = block.rawName
        this.emit({
          type: 'block-end',
          index: block.index,
          block: {
            type: 'tool-call',
            id: block.id || '',
            name: block.name || '',
            arguments: block.args === '' ? '{}' : block.args,
          },
        })
      }
    }
    this.open.clear()
  }
}
