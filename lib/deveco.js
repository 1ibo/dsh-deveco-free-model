import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PROVIDER_ID = 'deveco-free-model'
export const PROVIDER_NAME = 'DevEco Code'
export const DEFAULT_AUTH_ORIGIN = 'https://cn.devecostudio.huawei.com'
export const DEFAULT_ENDPOINT = `${DEFAULT_AUTH_ORIGIN}/sse/codeGenie/maas/v2`
export const DEFAULT_CLIENT_VERSION = '0.3.1-stable'

const ACCESS_TOKEN_LIFETIME_MS = 30 * 60 * 1000
const REFRESH_MARGIN_MS = 60 * 1000
const SENSITIVE_AUTH_KEYS = new Set(['access', 'refresh', 'key', 'token'])
const DEFAULT_CATALOG_TTL_MS = 5 * 60 * 1000
const CATALOG_TIMEOUT_MS = 8000
const REFRESH_TIMEOUT_MS = 15000
const CREDENTIAL_FAILURE_CODES = new Set([
  'DEVECO_AUTH_REQUIRED',
  'AUTH_REFRESH_FAILED',
  'DEVECO_AUTH_REFRESH_FAILED',
  'INVALID_CREDENTIAL',
  'PERMISSION_DENIED',
])

/** An error whose fields are safe to carry into an LLM failure chunk. */
export class DevecoError extends Error {
  constructor(message, { code = 'DEVECO_ERROR', status, type, retryAfterMs, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'DevecoError'
    this.code = code
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.status = status
    if (typeof type === 'string' && type !== '') this.type = type
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) this.retryAfterMs = Math.trunc(retryAfterMs)
  }
}

/** Resolve the standard DevEco Code config, data and cache directories. */
export function devecoPaths(env = process.env) {
  const home = os.homedir()
  return {
    configDir: env.DEVECO_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'deveco'),
    dataDir: env.DEVECO_DATA_DIR || path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'deveco'),
    cacheDir: env.DEVECO_CACHE_DIR || path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'deveco'),
  }
}

function openGcm(ciphertext, iv, authTag, key) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(authTag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()])
}

function sealGcm(data, key) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    timeStamp: Date.now(),
  }
}

function isEncryptedBlob(value) {
  return value !== null && typeof value === 'object'
    && value.algorithm === 'aes-256-gcm'
    && typeof value.version === 'number'
    && typeof value.ciphertext === 'string'
    && typeof value.iv === 'string'
    && typeof value.authTag === 'string'
    && typeof value.timeStamp === 'number'
}

function decryptText(blob, key) {
  if (!isEncryptedBlob(blob)) throw new Error('not an encrypted DevEco blob')
  return openGcm(blob.ciphertext, blob.iv, blob.authTag, key).toString('utf8')
}

function loadDek(configDir) {
  const wrappedPath = path.join(configDir, 'token.dek')
  let wrapped
  try {
    wrapped = JSON.parse(fs.readFileSync(wrappedPath, 'utf8'))
  } catch (cause) {
    throw new DevecoError('找不到本机 DevEco Code 的登录密钥。请在终端运行 `deveco auth login` 后再试。 / No local DevEco Code signing key found. Run `deveco auth login` in a terminal, then retry.', {
      code: 'DEVECO_AUTH_REQUIRED',
      cause,
    })
  }
  try {
    if (!wrapped || typeof wrapped.kekId !== 'string' || typeof wrapped.encryptedDek !== 'string') {
      throw new Error('malformed token.dek')
    }
    const kekPath = path.join(configDir, 'keys', `${wrapped.kekId}.bin`)
    const kek = fs.readFileSync(kekPath)
    const dek = openGcm(wrapped.encryptedDek, wrapped.iv, wrapped.authTag, kek)
    if (dek.length !== 32) throw new Error('unexpected DEK length')
    return dek
  } catch (cause) {
    throw new DevecoError('无法读取本机 DevEco Code 的登录密钥。请重新运行 `deveco auth login`。 / Cannot read the local DevEco Code signing key. Run `deveco auth login` again.', {
      code: 'DEVECO_AUTH_REQUIRED',
      cause,
    })
  }
}

function decryptAuthFields(info, dek) {
  if (!info || typeof info !== 'object') return info
  const out = {}
  for (const [field, value] of Object.entries(info)) {
    if (!SENSITIVE_AUTH_KEYS.has(field)) {
      out[field] = value
    } else if (isEncryptedBlob(value)) {
      out[field] = decryptText(value, dek)
    } else if (typeof value === 'string') {
      out[field] = value
    }
  }
  return out
}

function decryptAuthData(raw, dek) {
  const out = {}
  for (const [provider, info] of Object.entries(raw ?? {})) out[provider] = decryptAuthFields(info, dek)
  return out
}

function encryptAuthFields(info, dek) {
  if (!info || typeof info !== 'object') return info
  const out = {}
  for (const [field, value] of Object.entries(info)) {
    if (SENSITIVE_AUTH_KEYS.has(field) && typeof value === 'string') {
      out[field] = sealGcm(Buffer.from(value, 'utf8'), dek)
    } else {
      out[field] = value
    }
  }
  return out
}

function encryptAuthData(data, dek) {
  const out = {}
  for (const [provider, info] of Object.entries(data)) out[provider] = encryptAuthFields(info, dek)
  return out
}

function authEntryPath(paths) {
  return path.join(paths.dataDir, 'auth.json')
}

/**
 * Read the DevEco Code OAuth entry using the same machine-local envelope as
 * DevEco Code itself. The access token, JWT and derived DEK never leave this
 * module except as the returned access token.
 */
export function loadDevEcoAuth(paths = devecoPaths()) {
  const authPath = authEntryPath(paths)
  let rawAuth
  try {
    rawAuth = JSON.parse(fs.readFileSync(authPath, 'utf8'))
  } catch (cause) {
    throw new DevecoError('未找到本机 DevEco Code 登录凭据。请在终端运行 `deveco auth login`，完成后重新加载 DSH 窗口或重开应用。 / No local DevEco Code sign-in was found. Run `deveco auth login` in a terminal, then reload the DSH window or reopen the app.', {
      code: 'DEVECO_AUTH_REQUIRED',
      cause,
    })
  }
  try {
    const dek = loadDek(paths.configDir)
    const rawEntry = rawAuth?.deveco
    if (!rawEntry || rawEntry.type !== 'oauth') throw new Error('deveco OAuth entry is missing')
    const entry = decryptAuthFields(rawEntry, dek)
    if (typeof entry.access !== 'string' || entry.access === '') throw new Error('deveco access token is missing')
    let jwt
    try {
      const jwtBlob = JSON.parse(fs.readFileSync(path.join(paths.configDir, 'token.enc'), 'utf8'))
      jwt = decryptText(jwtBlob, dek)
    } catch {
      jwt = undefined
    }
    return {
      access: entry.access,
      refresh: typeof entry.refresh === 'string' ? entry.refresh : '',
      expires: typeof entry.expires === 'number' ? entry.expires : 0,
      isRealName: entry.isRealName === true,
      jwt,
      dek,
      rawAuth,
      authPath,
    }
  } catch (cause) {
    if (cause instanceof DevecoError) throw cause
    throw new DevecoError('无法读取本机 DevEco Code 登录凭据。请重新运行 `deveco auth login`。 / Cannot read the local DevEco Code sign-in. Run `deveco auth login` again.', {
      code: 'DEVECO_AUTH_REQUIRED',
      cause,
    })
  }
}

function jwtPayload(jwt) {
  try {
    const body = jwt.split('.')[1]
    if (!body) return undefined
    return JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  } catch {
    return undefined
  }
}

function persistAuthSnapshot(paths, snapshot, refreshed) {
  const raw = JSON.parse(fs.readFileSync(snapshot.authPath, 'utf8'))
  const data = decryptAuthData(raw, snapshot.dek)
  const current = data.deveco
  if (current && typeof current.access === 'string' && current.access !== snapshot.access
    && typeof current.expires === 'number' && current.expires - Date.now() > REFRESH_MARGIN_MS) {
    // Another DevEco process refreshed after our request read the file. Use its
    // newer token instead of overwriting it with ours.
    return { access: current.access, expires: current.expires }
  }
  data.deveco = {
    ...(current && typeof current === 'object' ? current : {}),
    type: 'oauth',
    access: refreshed.access,
    refresh: refreshed.refresh ?? current?.refresh ?? '',
    expires: refreshed.expires,
    isRealName: refreshed.isRealName ?? current?.isRealName ?? false,
  }
  const encrypted = encryptAuthData(data, snapshot.dek)
  const temp = `${snapshot.authPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.mkdirSync(path.dirname(snapshot.authPath), { recursive: true })
    fs.writeFileSync(temp, JSON.stringify(encrypted, null, 2), { mode: 0o600 })
    fs.renameSync(temp, snapshot.authPath)
  } catch (cause) {
    try { fs.unlinkSync(temp) } catch {}
    throw new DevecoError('DevEco Code 登录已刷新，但无法写回凭据文件。请重新运行 `deveco auth login`。 / DevEco Code refreshed the sign-in, but could not write the credential file. Run `deveco auth login` again.', {
      code: 'DEVECO_AUTH_REFRESH_FAILED',
      cause,
    })
  }
  return { access: refreshed.access, expires: refreshed.expires }
}

/**
 * Handles DevEco Code's short-lived access token and single-flight refresh.
 * The refresh check is DevEco's own `jwToken/check` endpoint with the JWT kept
 * encrypted by the installed CLI, so no password or API key is involved.
 */
export class DevecoAuth {
  constructor({
    paths = devecoPaths(),
    authOrigin = DEFAULT_AUTH_ORIGIN,
    fetchImpl = (...args) => globalThis.fetch(...args),
    now = () => Date.now(),
    logger,
  } = {}) {
    this.paths = paths
    this.authOrigin = authOrigin
    this.fetchImpl = fetchImpl
    this.now = now
    this.logger = logger
    this.inflight = undefined
  }

  async getToken({ forceRefresh = false } = {}) {
    const snapshot = loadDevEcoAuth(this.paths)
    const margin = REFRESH_MARGIN_MS
    if (!forceRefresh && snapshot.access && snapshot.expires - this.now() > margin) return snapshot.access
    if (this.inflight) return this.inflight
    const task = this.refresh(snapshot).finally(() => {
      if (this.inflight === task) this.inflight = undefined
    })
    this.inflight = task
    return task
  }

  async refresh(snapshot) {
    if (!snapshot.jwt || typeof snapshot.jwt !== 'string') {
      throw new DevecoError('DevEco Code 登录已过期且没有可用的刷新令牌。请在终端运行 `deveco auth login`。 / DevEco Code sign-in has expired and no refresh token is available. Run `deveco auth login` in a terminal.', {
        code: 'DEVECO_AUTH_REQUIRED',
      })
    }
    const payload = jwtPayload(snapshot.jwt)
    if (payload?.exp && this.now() >= payload.exp * 1000) {
      throw new DevecoError('DevEco Code 登录已过期。请在终端运行 `deveco auth login` 后再试。 / DevEco Code sign-in has expired. Run `deveco auth login` in a terminal, then retry.', {
        code: 'DEVECO_AUTH_REQUIRED',
      })
    }
    let response
    try {
      const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(REFRESH_TIMEOUT_MS) : undefined
      response = await this.fetchImpl(`${this.authOrigin}/authrouter/auth/api/jwToken/check`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          refresh: 'true',
          jwtToken: snapshot.jwt,
        },
        signal,
      })
    } catch (cause) {
      throw new DevecoError('刷新 DevEco Code 登录失败：无法连接到登录服务。请检查网络后重试，或重新运行 `deveco auth login`。 / Could not refresh the DevEco Code sign-in: the auth service is unreachable. Check the network or run `deveco auth login` again.', {
        code: 'AUTH_REFRESH_FAILED',
        cause,
      })
    }
    const text = await response.text().catch(() => '')
    let result
    try { result = JSON.parse(text) } catch {}
    if (!response.ok || result?.status !== true || !result?.userInfo?.accessToken) {
      const detail = result?.userInfo?.message || result?.message || text.slice(0, 240)
      throw new DevecoError(
        `刷新 DevEco Code 登录失败 (HTTP ${response.status})${detail ? `：${detail}` : ''}。请重新运行 \`deveco auth login\`。 / Could not refresh the DevEco Code sign-in (HTTP ${response.status})${detail ? `: ${detail}` : ''}. Run \`deveco auth login\` again.`,
        { code: response.status === 401 || response.status === 403 ? 'DEVECO_AUTH_REQUIRED' : 'AUTH_REFRESH_FAILED', status: response.status },
      )
    }
    const country = typeof result.userInfo.nationalCode === 'string' ? result.userInfo.nationalCode.trim().toUpperCase() : ''
    if (country !== '' && country !== 'CN') {
      throw new DevecoError('DevEco Code 内置模型仅支持中国大陆地区账号。 / DevEco Code built-in models are only available to mainland China accounts.', { code: 'PERMISSION_DENIED', status: 403 })
    }
    const refreshed = {
      access: result.userInfo.accessToken,
      refresh: typeof result.userInfo.refreshToken === 'string' ? result.userInfo.refreshToken : '',
      isRealName: String(result.userInfo.realName) === 'true',
      expires: this.now() + ACCESS_TOKEN_LIFETIME_MS,
    }
    const saved = persistAuthSnapshot(this.paths, snapshot, refreshed)
    return saved.access
  }
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function parseReasoningEffort(value) {
  if (typeof value !== 'string' || value === '') return { levels: [], defaultEffort: undefined }
  let parsed
  try { parsed = JSON.parse(value) } catch { return { levels: [], defaultEffort: undefined } }
  const raw = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? parsed.level : undefined
  const levels = Array.isArray(raw)
    ? [...new Set(raw.filter(level => typeof level === 'string' && level !== ''))]
    : []
  const preferred = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.default === 'string'
    ? parsed.default
    : undefined
  const defaultEffort = preferred && levels.includes(preferred) ? preferred : levels.includes('high') ? 'high' : levels[0]
  return { levels, defaultEffort }
}

function excludedModelIds(innerModels) {
  const excluded = new Set()
  for (const group of innerModels) {
    const map = group?.task_default_model_map
    if (!map || typeof map !== 'object') continue
    for (const [key, value] of Object.entries(map)) {
      if (key !== 'blacklist' || typeof value !== 'string') continue
      for (const id of value.split(',').map(part => part.trim()).filter(Boolean)) excluded.add(id)
    }
  }
  return excluded
}

/**
 * Normalize the Huawei modelConfig payload into the metadata DSH needs.
 * Excluded (blacklist) entries are assistant-only upstream; they are not
 * selectable in DevEco Code and must not appear in the DSH picker either.
 */
export function normalizeModelConfig(raw) {
  const innerModels = raw?.body?.inner_models
  if (!Array.isArray(innerModels)) throw new DevecoError('DevEco 模型目录响应格式异常。 / Unexpected DevEco model catalog response.', { code: 'SERVER' })
  const excluded = excludedModelIds(innerModels)
  const models = new Map()
  for (const group of innerModels) {
    if (!Array.isArray(group?.model_configs)) continue
    for (const config of group.model_configs) {
      const id = typeof config?.model_id === 'string' ? config.model_id.trim() : ''
      if (id === '' || excluded.has(id)) continue
      const reasoning = parseReasoningEffort(config.reasoning_effort)
      const contextWindow = positiveInteger(config.context_window, undefined)
      const maxOutput = positiveInteger(Number(config.output), undefined)
      const input = Array.isArray(config.input_modalities)
        ? config.input_modalities.filter(value => value === 'text' || value === 'image')
        : ['text']
      models.set(id, {
        id,
        name: id,
        description: typeof group.group_name_cn === 'string' && group.group_name_cn !== ''
          ? group.group_name_cn
          : typeof group.group_name === 'string' ? group.group_name : undefined,
        contextWindow,
        maxOutput,
        thinkingMode: typeof config.thinking_mode === 'string' ? config.thinking_mode : 'off',
        reasoningEfforts: reasoning.levels,
        defaultEffort: reasoning.defaultEffort,
        toolCall: config.tool_call_mode === 'tool_calls',
        upstreamInputModalities: [...new Set(input)],
      })
    }
  }
  return [...models.values()]
}

/** Read the newest DevEco CLI modelConfig cache if the live model API is unavailable. */
export function readCachedModelCatalog(cacheDir) {
  let files
  try {
    files = fs.readdirSync(cacheDir)
      .filter(name => /^deveco-models-[a-f0-9]+\.json$/i.test(name))
      .map(name => ({ path: path.join(cacheDir, name), mtime: fs.statSync(path.join(cacheDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
  } catch {
    return []
  }
  for (const file of files) {
    try {
      const models = normalizeModelConfig(JSON.parse(fs.readFileSync(file.path, 'utf8')))
      if (models.length > 0) return models
    } catch {}
  }
  return []
}

/**
 * Live DevEco model roster, cached briefly in memory and backed by the CLI's
 * own modelConfig cache when the cloud endpoint is temporarily unreachable.
 */
export class DevecoCatalog {
  constructor(auth, {
    cacheDir = devecoPaths().cacheDir,
    authOrigin = DEFAULT_AUTH_ORIGIN,
    clientVersion = DEFAULT_CLIENT_VERSION,
    ttlMs = DEFAULT_CATALOG_TTL_MS,
    fetchImpl = (...args) => globalThis.fetch(...args),
    now = () => Date.now(),
    logger,
  } = {}) {
    this.auth = auth
    this.cacheDir = cacheDir
    this.authOrigin = authOrigin
    this.clientVersion = clientVersion
    this.ttlMs = ttlMs
    this.fetchImpl = fetchImpl
    this.now = now
    this.logger = logger
    this.models = undefined
    this.loadedAt = 0
    this.inflight = undefined
  }

  async get({ force = false } = {}) {
    if (!force && this.models !== undefined && this.now() - this.loadedAt < this.ttlMs) return this.models
    if (this.inflight) return this.inflight
    const task = this.load().finally(() => {
      if (this.inflight === task) this.inflight = undefined
    })
    this.inflight = task
    return task
  }

  async load() {
    let token
    try {
      token = await this.auth.getToken()
    } catch (error) {
      // A model list is not useful when the account itself cannot be used.
      // Let the picker show the provider failure and its recovery guidance.
      throw error instanceof DevecoError
        ? error
        : new DevecoError('DevEco Code 登录失败。请检查 `deveco auth login`。 / DevEco Code authentication failed. Check `deveco auth login`.', { code: 'DEVECO_AUTH_REQUIRED', cause: error })
    }
    try {
      let response = await this.request(token)
      if (response.status === 401) {
        try { await response.body?.cancel?.() } catch {}
        const refreshed = await this.auth.getToken({ forceRefresh: true })
        response = await this.request(refreshed)
      }
      if (!response.ok) throw await this.httpError(response)
      const models = normalizeModelConfig(await response.json())
      if (models.length === 0) {
        throw new DevecoError('DevEco 没有返回可选择的内置模型。请检查本机 deveco 登录状态与模型配置。 / DevEco returned no selectable built-in model. Check the local deveco sign-in and model configuration.', { code: 'MODEL_NOT_FOUND' })
      }
      this.models = models
      this.loadedAt = this.now()
      return models
    } catch (error) {
      if (error instanceof DevecoError && CREDENTIAL_FAILURE_CODES.has(error.code)) throw error
      const cached = readCachedModelCatalog(this.cacheDir)
      if (cached.length > 0) {
        this.logger?.warn?.(`deveco-free-model: live model catalog failed (${error?.message ?? error}); using DevEco CLI cache`)
        this.models = cached
        this.loadedAt = this.now()
        return cached
      }
      throw error instanceof DevecoError
        ? error
        : new DevecoError(`无法获取 DevEco Code 模型目录：${error?.message ?? error} / Could not load the DevEco Code model catalog: ${error?.message ?? error}`, { code: 'SERVER', cause: error })
    }
  }

  async request(token) {
    const url = new URL('/codeGenie/modelConfig', this.authOrigin)
    url.searchParams.set('localVersion', '0')
    url.searchParams.set('pluginVersion', `CLI.${this.clientVersion}`)
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(CATALOG_TIMEOUT_MS) : undefined
    return this.fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal,
    })
  }

  async httpError(response) {
    let detail = ''
    try { detail = (await response.text()).slice(0, 300) } catch {}
    const code = response.status === 401 ? 'DEVECO_AUTH_REQUIRED'
      : response.status === 403 ? 'PERMISSION_DENIED'
      : response.status === 429 ? 'RATE_LIMIT'
      : response.status >= 500 ? 'SERVER'
      : 'CLIENT_ERROR'
    return new DevecoError(
      `DevEco 模型目录请求失败 (HTTP ${response.status})${detail ? `：${detail}` : ''} / DevEco model catalog request failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
      { code, status: response.status },
    )
  }
}
