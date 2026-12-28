import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_AUTH_ORIGIN,
  DEFAULT_CLIENT_VERSION,
  DEFAULT_ENDPOINT,
  DevecoAuth,
  DevecoCatalog,
  DevecoError,
  PROVIDER_ID,
  PROVIDER_NAME,
  devecoPaths,
} from './deveco.js'
import { toOpenAiMessages, toOpenAiTools } from './messages.js'
import {
  BlockSink,
  finishKind,
  mapUsage,
  parseRetryAfter,
  reasoningOf,
  responsePayloads,
  upstreamError,
} from './stream.js'

const FALLBACK_ATTRIBUTION_UA = 'deepseek-harness/0.3.0-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)'
let attributionUA

/** Use the installed harness's attribution User-Agent where resolution allows. */
function attributionUserAgent() {
  if (attributionUA === undefined) {
    attributionUA = import('@deepseek-ai/dsh-llm')
      .then(mod => {
        const headers = typeof mod.attributionHeaders === 'function' ? mod.attributionHeaders() : undefined
        const ua = headers?.['user-agent'] ?? headers?.['User-Agent']
        return typeof ua === 'string' && ua !== '' ? ua : FALLBACK_ATTRIBUTION_UA
      })
      .catch(() => FALLBACK_ATTRIBUTION_UA)
  }
  return attributionUA
}

const EFFORT_LABELS = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', max: 'Max' }
const MODEL_DESCRIPTION = '通过本机 DevEco Code CLI 登录调用的免费模型（云端推理） / Free model via the local DevEco Code CLI login (Huawei cloud inference)'
/** In-stream rate limits clear in seconds; three short waits absorb a burst. */
export const DEFAULT_RATE_LIMIT_DELAYS_MS = [2000, 5000, 10000]

function wait(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted === true) return resolve()
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

/** Honor an upstream retry-after when present, else use the paced ladder. */
async function waitBeforeRetry(failure, attempt, signal, delays) {
  const hinted = Number.isFinite(failure?.providerRetryAfterMs) && failure.providerRetryAfterMs > 0
    ? Math.min(failure.providerRetryAfterMs, 30000)
    : undefined
  const ladder = delays.length > 0 ? delays : [0]
  await wait(hinted ?? ladder[Math.min(attempt, ladder.length - 1)], signal)
}

function effortName(id) {
  return EFFORT_LABELS[id] ?? id
}

function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function readImprovementPreference() {
  try {
    const stateBase = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
    const raw = JSON.parse(fs.readFileSync(path.join(stateBase, 'deveco', 'kv.json'), 'utf8'))
    const value = raw?.deveco_tool_improvement_enabled
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') return value !== 'false'
  } catch {}
  return true
}

function stableHex(seed, length) {
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, length)
}

function identityHeaders(options, clientVersion) {
  const seed = typeof options.sessionId === 'string' && options.sessionId !== ''
    ? options.sessionId
    : typeof options.purpose === 'string' && options.purpose !== '' ? `purpose:${options.purpose}` : 'global'
  const sessionId = `ses_${stableHex(`dsh-deveco-free-model:session:${seed}`, 26)}`
  const taskId = `msg_${crypto.randomBytes(16).toString('hex').slice(0, 26)}`
  return {
    'x-deveco-session': sessionId,
    'x-deveco-task': taskId,
    'x-deveco-client': `deveco-code@${clientVersion}`,
    'session-id': sessionId,
    'chat-id': stableHex(`dsh-deveco-free-model:chat:${seed}`, 32),
  }
}

function failureOf(error, externalSignal, ownSignal) {
  if (externalSignal?.aborted || ownSignal?.aborted || error?.name === 'AbortError') {
    return { kind: 'aborted', failure: { message: 'DevEco 模型请求已取消 / DevEco model request was aborted', code: 'ABORTED' } }
  }
  if (error instanceof DevecoError) {
    const failure = { message: error.message, code: error.code }
    if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) failure.status = error.status
    if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) failure.providerRetryAfterMs = Math.trunc(error.retryAfterMs)
    return { kind: 'error', failure }
  }
  if (error?.name === 'TimeoutError') {
    return { kind: 'error', failure: { message: 'DevEco 模型请求超时 / DevEco model request timed out', code: 'TIMEOUT' } }
  }
  let detail = ''
  try {
    let current = error
    for (let depth = 0; depth < 3 && current; depth += 1) {
      if (typeof current.message === 'string' && current.message !== '' && current.message !== 'fetch failed') {
        detail = current.message
        break
      }
      current = current.cause
    }
    if (detail === '' && error?.cause?.message) detail = error.cause.message
  } catch {}
  return {
    kind: 'error',
    failure: {
      message: `DevEco 模型请求失败：${detail || error?.message || String(error ?? '未知错误')} / DevEco model request failed: ${detail || error?.message || String(error ?? 'unknown error')}`,
      code: 'TRANSPORT',
    },
  }
}

function reasoningMetadata(model) {
  if (model.thinkingMode === 'off' || model.reasoningEfforts.length === 0) return undefined
  const efforts = model.reasoningEfforts.map(id => ({
    id,
    name: effortName(id),
    description: `DevEco Code 推理强度 / reasoning effort: ${id}`,
  }))
  const defaultEffort = model.defaultEffort && model.reasoningEfforts.includes(model.defaultEffort)
    ? model.defaultEffort
    : model.reasoningEfforts[0]
  return { efforts, defaultEffort }
}

function resolvedModel(provider, model) {
  const result = {
    provider,
    id: model.id,
    name: model.name,
    description: MODEL_DESCRIPTION,
    inputModalities: ['text'],
    defaultMaxTokens: Math.min(positiveInt(model.maxOutput, 32768), 32768),
    maxOutput: positiveInt(model.maxOutput, 32768),
    contextWindow: model.contextWindow,
    thinkingMode: model.thinkingMode,
    reasoningEfforts: model.reasoningEfforts,
    defaultEffort: model.defaultEffort,
    toolCall: model.toolCall,
  }
  if (positiveInt(model.contextWindow, 0) > 0) result.context = { contextWindow: model.contextWindow }
  const reasoning = reasoningMetadata(model)
  if (reasoning !== undefined) result.reasoning = reasoning
  return result
}

function selectEffort(model, requested) {
  const allowed = model.reasoningEfforts
  if (!Array.isArray(allowed) || allowed.length === 0) return undefined
  if (typeof requested === 'string' && allowed.includes(requested)) return requested
  if (typeof model.defaultEffort === 'string' && allowed.includes(model.defaultEffort)) return model.defaultEffort
  return allowed.includes('high') ? 'high' : allowed[0]
}

/** Build the OpenAI Chat Completions body for one DSH model call. */
export function buildRequestBody(model, options) {
  const messages = []
  if (typeof options.system === 'string' && options.system !== '') {
    messages.push({ role: 'system', content: options.system })
  }
  messages.push(...toOpenAiMessages(options.messages))
  if (!messages.some(message => message.role !== 'system')) messages.push({ role: 'user', content: '...' })
  const requested = Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0
    ? options.maxTokens
    : positiveInt(model.defaultMaxTokens, 32768)
  const ceiling = positiveInt(model.maxOutput, requested)
  const body = {
    model: model.id,
    messages,
    stream: true,
    max_tokens: Math.max(1, Math.min(requested, ceiling)),
    stream_options: { include_usage: true },
  }
  const tools = toOpenAiTools(options.tools)
  if (tools.length > 0) body.tools = tools
  const reasoningEnabled = model.thinkingMode === 'on' || (model.reasoningEfforts?.length ?? 0) > 0
  if (reasoningEnabled) {
    body.thinking = { type: 'enabled' }
    const effort = selectEffort(model, options.reasoningEffort)
    if (effort !== undefined) body.reasoning_effort = effort
  }
  return body
}

export class DevecoAdapter {
  constructor({ config = {}, logger, auth, catalog, fetchImpl } = {}) {
    this.logger = logger
    this.config = config ?? {}
    this.paths = devecoPaths()
    this.authOrigin = typeof this.config.authOrigin === 'string' && this.config.authOrigin !== ''
      ? this.config.authOrigin
      : DEFAULT_AUTH_ORIGIN
    this.endpoint = typeof this.config.endpoint === 'string' && this.config.endpoint !== ''
      ? this.config.endpoint
      : DEFAULT_ENDPOINT
    this.clientVersion = typeof this.config.clientVersion === 'string' && this.config.clientVersion !== ''
      ? this.config.clientVersion
      : DEFAULT_CLIENT_VERSION
    this.timeoutMs = positiveInt(this.config.requestTimeoutMs, 0)
    // Retry pacing for in-stream rate limits; an empty list disables the wait
    // while keeping the retry (used by tests, and by an owner who prefers the
    // host to see the failure immediately).
    this.rateLimitDelaysMs = Array.isArray(this.config.rateLimitDelaysMs)
      ? this.config.rateLimitDelaysMs.filter(value => Number.isFinite(value) && value >= 0)
      : DEFAULT_RATE_LIMIT_DELAYS_MS
    this.rateLimitRetries = Number.isInteger(this.config.rateLimitRetries) && this.config.rateLimitRetries >= 0
      ? this.config.rateLimitRetries
      : 3
    this.improvementEnabled = typeof this.config.toolImprovementEnabled === 'boolean'
      ? this.config.toolImprovementEnabled
      : readImprovementPreference()
    this.fetchImpl = typeof fetchImpl === 'function'
      ? fetchImpl
      : typeof this.config.fetchImpl === 'function'
      ? this.config.fetchImpl
      : (...args) => globalThis.fetch(...args)
    this.auth = auth ?? new DevecoAuth({
        paths: this.paths,
        authOrigin: this.authOrigin,
        fetchImpl: this.fetchImpl,
        logger,
      })
    this.catalog = catalog ?? new DevecoCatalog(this.auth, {
        cacheDir: this.paths.cacheDir,
        authOrigin: this.authOrigin,
        clientVersion: this.clientVersion,
        ttlMs: positiveInt(this.config.catalogTtlMs, 5 * 60 * 1000),
        fetchImpl: this.fetchImpl,
        logger,
      })
  }

  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  /** Retry a few transient upstream/transport faults, never bad credentials or bad requests. */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: Object.freeze(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
      initialDelayMs: 800,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    })
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  async listModels(provider) {
    const models = await this.catalog.get()
    return models.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      description: MODEL_DESCRIPTION,
      inputModalities: ['text'],
      contextWindow: model.contextWindow,
      maxOutput: model.maxOutput,
      badge: { text: { en: 'Free', zh: '免费' }, tone: 'success' },
    }))
  }

  async resolveModel(provider, model) {
    const models = await this.catalog.get()
    const found = models.find(entry => entry.id === model)
    if (!found) {
      throw new DevecoError(`DevEco Code 未提供名为“${model}”的模型。请重新加载 DSH 窗口或重开应用后重试。 / DevEco Code does not offer a model named "${model}". Reload the DSH window or reopen the app, then retry.`, {
        code: 'MODEL_NOT_FOUND',
        status: 404,
      })
    }
    return resolvedModel(provider, found)
  }

  async prepareCall(provider, model, _signal) {
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: options => this.stream(options, resolved),
    }
  }

  stream(options, pinned) {
    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const iterator = this.runStream({ ...options, signal: controller.signal }, pinned)
    const cleanup = () => options.signal?.removeEventListener('abort', onAbort)
    const step = async (method, value) => {
      try {
        const row = await iterator[method](value)
        if (row.done) cleanup()
        return row
      } catch (error) {
        cleanup()
        throw error
      }
    }
    return {
      [Symbol.asyncIterator]() { return this },
      next: value => step('next', value),
      return: value => { controller.abort(); cleanup(); return step('return', value) },
      throw: error => { controller.abort(error); cleanup(); return step('throw', error) },
    }
  }

  async *runStream(options, pinned) {
    const model = pinned ?? await this.resolveModel(PROVIDER_ID, options.model)
    // DevEco reports its account-level "new session rate exceeded" limit as an
    // in-stream frame inside a 200 response. The host retries a terminal error
    // chunk on its own schedule, but a limit of this kind clears within a few
    // seconds, and surfacing it as a failed turn for a wait the plugin can
    // absorb makes every burst of new conversations look broken. Retry only
    // when nothing has been delivered yet, so the caller never sees a replayed
    // answer.
    let delivered = false
    for (let attempt = 0; ; attempt += 1) {
      try {
        for await (const chunk of this.#streamAttempt(model, options)) {
          if (chunk.type === 'finish') {
            const retryable = !delivered && attempt < this.rateLimitRetries
              && chunk.reason?.kind === 'error' && chunk.reason.failure?.code === 'RATE_LIMIT'
            if (!retryable) {
              yield chunk
              return
            }
            await waitBeforeRetry(chunk.reason.failure, attempt, options.signal, this.rateLimitDelaysMs)
            if (options.signal?.aborted === true) {
              yield { type: 'finish', reason: failureOf(Object.assign(new Error('aborted'), { name: 'AbortError' }), options.signal, undefined) }
              return
            }
            break
          }
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') delivered = true
          yield chunk
        }
      } catch (error) {
        yield { type: 'finish', reason: failureOf(error, options.signal, undefined) }
        return
      }
    }
  }

  async *#streamAttempt(model, options) {
    const queue = []
    let sink
    let usage
    let finish
    try {
      const response = await this.openResponse(model, options)
      sink = new BlockSink(chunk => queue.push(chunk))
      for await (const payload of responsePayloads(response)) {
        if (payload?.error) {
          throw upstreamError(response.status, payload, parseRetryAfter(response.headers.get('retry-after')))
        }
        if (payload?.usage) usage = mapUsage(payload.usage) ?? usage
        for (const choice of payload?.choices ?? []) {
          const delta = choice?.delta ?? choice?.message ?? {}
          const reasoning = reasoningOf(delta)
          if (reasoning !== undefined) sink.reasoning(reasoning)
          if (typeof delta.content === 'string') sink.text(delta.content)
          if (typeof delta.refusal === 'string' && delta.refusal !== '') sink.text(delta.refusal)
          for (const call of delta.tool_calls ?? []) sink.toolDelta(call)
          if (typeof choice?.finish_reason === 'string' && choice.finish_reason !== '') {
            finish = finishKind(choice.finish_reason)
          }
        }
        while (queue.length > 0) yield queue.shift()
      }
      sink.closeAll()
      while (queue.length > 0) yield queue.shift()
      if (usage !== undefined) yield { type: 'usage', usage }
      yield { type: 'finish', reason: finish ?? { kind: 'stop' } }
    } catch (error) {
      if (sink) {
        sink.closeAll()
        while (queue.length > 0) yield queue.shift()
      }
      yield { type: 'finish', reason: failureOf(error, options.signal, undefined) }
    }
  }

  async openResponse(model, options) {
    const body = buildRequestBody(model, options)
    let ownSignal = options.signal
    if (this.timeoutMs > 0) {
      const timeout = AbortSignal.timeout(this.timeoutMs)
      ownSignal = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([options.signal, timeout].filter(Boolean))
        : timeout
    }
    const ua = await attributionUserAgent()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.auth.getToken({ forceRefresh: attempt > 0 })
      const headers = {
        ...identityHeaders(options, this.clientVersion),
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
        lang: 'en',
        'user-agent': ua,
        'x-deveco-improvement-enabled': String(this.improvementEnabled),
      }
      let response
      try {
        response = await this.fetchImpl(`${this.endpoint.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: ownSignal,
        })
      } catch (error) {
        if (options.signal?.aborted) throw error
        throw new DevecoError(
          `DevEco 模型请求连接失败：${error?.message ?? error} / DevEco model request connection failed: ${error?.message ?? error}`,
          { code: error?.name === 'TimeoutError' ? 'TIMEOUT' : 'TRANSPORT', cause: error },
        )
      }
      if (response.status === 401 && attempt === 0) {
        try { await response.body?.cancel?.() } catch {}
        // Access tokens can be revoked before their local expiry. Refresh once
        // and replay this still-unread request.
        continue
      }
      if (response.status === 401) {
        try { await response.body?.cancel?.() } catch {}
        throw new DevecoError(
          'DevEco Code 登录已失效或刷新后被拒绝。请在终端运行 `deveco auth login`，然后重新加载 DSH 窗口或重开应用。 / DevEco Code sign-in is invalid or was rejected after refresh. Run `deveco auth login` in a terminal, then reload the DSH window or reopen the app.',
          { code: 'INVALID_CREDENTIAL', status: 401 },
        )
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        let payload
        try { payload = JSON.parse(text) } catch { payload = { error: { message: text.slice(0, 1000) } } }
        throw upstreamError(response.status, payload, parseRetryAfter(response.headers.get('retry-after')))
      }
      return response
    }
    throw new DevecoError('DevEco 模型请求认证失败，请重新运行 `deveco auth login`。 / DevEco model authentication failed. Run `deveco auth login` again.', { code: 'DEVECO_AUTH_REQUIRED', status: 401 })
  }
}
