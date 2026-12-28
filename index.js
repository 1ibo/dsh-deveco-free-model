import path from 'node:path'
import { DevecoAdapter } from './lib/adapter.js'
import { PROVIDER_ID } from './lib/deveco.js'
import { DEFAULT_GATEWAY_PORT, DevecoGateway, loadOrCreateGatewayKey, resolveDshHome } from './lib/gateway.js'

export const name = 'deveco-free-model'
export const inject = ['llm']

/** Where the gateway key and its published address live under DSH_HOME. */
const DATA_DIR_NAME = 'deveco-free-model'

function gatewayConfig(config) {
  const raw = config?.gateway
  const section = raw !== null && typeof raw === 'object' ? raw : {}
  const port = Number(section.port)
  return {
    enabled: section.enabled === true,
    host: typeof section.host === 'string' && section.host !== '' ? section.host : '127.0.0.1',
    port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_GATEWAY_PORT,
  }
}

/**
 * Register the DevEco Code model provider, and — when enabled — a loopback
 * OpenAI/Anthropic-compatible gateway so other local agents can use the same
 * sign-in. The gateway is off unless `gateway.enabled` is true because it is a
 * network-facing door that needs an explicit owner decision.
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const adapter = new DevecoAdapter({ config, logger })
  const registration = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
  ctx.effect(() => () => { registration() }, 'deveco-free-model: LLM provider')
  logger.info?.('deveco-free-model: registered provider deveco-free-model')

  const gateway = gatewayConfig(config)
  if (!gateway.enabled) return

  const directory = path.join(resolveDshHome(), DATA_DIR_NAME)
  let instance
  try {
    const { key } = loadOrCreateGatewayKey(directory)
    instance = new DevecoGateway({ adapter, key, host: gateway.host, port: gateway.port, logger, directory })
  } catch (error) {
    logger.warn?.(`deveco-free-model: local gateway not started (${error?.message ?? error})`)
    return
  }
  const starting = instance.start()
  starting.then(
    ({ url }) => logger.info?.(`deveco-free-model: local gateway listening on ${url} (OpenAI /v1, Anthropic /v1/messages)`),
    error => logger.warn?.(`deveco-free-model: local gateway not started (${error?.message ?? error})`),
  )
  ctx.effect(() => () => {
    void starting.catch(() => {}).then(() => instance.close()).catch(() => {})
  }, 'deveco-free-model: local gateway')
}
