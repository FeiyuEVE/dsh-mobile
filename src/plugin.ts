import type { Context } from '@deepseek-ai/cordis'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm/message'
// dsh 0.1.7 的 V4 会话格式取消了通用的 catch-all `plugin` 来源 kind，改为「每个生产者
// 在自己的模块里用声明合并声明自己的 kind」（见 dsh-llm 的 MessageSourceMap JSDoc）。
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
// Side-effect type import: activates dsh-commands' Context augmentation so
// `ctx.commands` and its handler types resolve without a runtime dependency.
import type {} from '@deepseek-ai/dsh-commands'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { createRequire } from 'node:module'
import { X509Certificate } from 'node:crypto'
import { copyFile, lstat, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parseControlFile, parseGatewayConfig, type PluginConfig, type ResolvedGatewayConfig } from './config.js'
import { assertSupportedDshVersion } from './compatibility.js'
import { collectConnectionDiagnostics } from './diagnostics.js'
import { MOBILE_CUSTOMIZATION_GUIDE } from './mobile-guide.js'
import {
  FollowingMobileAccessRuntime,
  JsonMobileAccessControlStore,
  MobileAccessGatewayController,
  type MobileAccessRuntime,
} from './control.js'
import {
  AccountController,
  DEFAULT_TOKEN_TTL_MS,
  JsonAccountStore,
  JsonTokenStore,
  tokenSnapshotLimit,
} from './account.js'
import { LOG_QUERY_HEADER, LOG_QUERY_KEY, MobileAccessGateway } from './gateway.js'
import {
  LOGS_QUERY_ERROR_MESSAGES,
  buildLogsSearchRequest,
  parseLogsQuery,
  readLogsSearchResponse,
  type ElasticsearchLogsBody,
} from './logs-query.js'
import { createMobileAccessService, type MobileAccessService } from './extensions.js'
import { listComputerImages, readComputerImage } from './computer-images.js'
import {
  HttpError,
  LOCAL_ADMIN_PREFIX,
  assertLocalAdminTrust,
  parseRequestTarget,
  readJsonObject,
  sendFailure,
  sendJson,
} from './http-security.js'
import { FunnelController, funnelExecutable } from './funnel.js'
import { CpolarController } from './cpolar.js'
import { CpolarComponentManager, type CpolarComponentStatus } from './cpolar-component.js'
import { configuredRemoteProvider, JsonRemoteProviderStore, type RemoteProvider } from './remote.js'
import { parseAuthority, parseCidr } from './network.js'
import {
  materializeManagedSetup,
  parseManagedSetup,
  selectLanNetwork,
  type ManagedSetup,
} from './managed-setup.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** `/mobile` 交给 agent 的自定义需求：折叠成一行 context 注入行（form=notice）。 */
    'dsh-mobile': { kind: 'dsh-mobile' } & ContextFormed
  }
}

/** Stable Cordis plugin name. */
export const name = 'dsh-mobile'

/** 一个月 token 表的资源上限：单账号场景够用，超出按 lastSeenAt 淘汰最旧一枚。 */
const ACCOUNT_MAX_TOKENS = 32
/** 登录尝试上限：按源地址的固定窗口限流，与配对尝试同一量级。 */
const ACCOUNT_MAX_LOGIN_ATTEMPTS = 10

/**
 * 账号与一个月 token 的存放位置（account.json / tokens.json）。
 *
 * 默认在 profile 的设备状态文件旁边；配了 `accountDir` 就多进程共用同一份 ——
 * **这是「三服统一鉴权」的落点**：正式服 / 测试服（将来还有自救服务）指向同一个
 * 目录，在任意一台登录，另一台立刻认这枚 token。
 */
function createAccountController(resolved: ResolvedGatewayConfig): AccountController {
  const directory = resolved.accountDir
  const mode = resolved.accountFileMode
  return new AccountController(
    new JsonAccountStore(join(directory, 'account.json'), mode),
    // 文件容量是「活跃上限 + 撤销保留余量」：撤销记录还要留 7 天给设备列表看，
    // 直接拿 maxTokens 当文件上限会让「打满 → 踢一台 → 再登录」写出超长快照。
    new JsonTokenStore(join(directory, 'tokens.json'), tokenSnapshotLimit(ACCOUNT_MAX_TOKENS), mode),
    {
      tokenTtlMs: DEFAULT_TOKEN_TTL_MS,
      maxTokens: ACCOUNT_MAX_TOKENS,
      rateLimitWindowMs: resolved.rateLimitWindowMs,
      maxLoginAttempts: ACCOUNT_MAX_LOGIN_ATTEMPTS,
      maxRateLimitKeys: resolved.maxRateLimitKeys,
      // 共用目录必须有跨进程读改写锁：两个进程各自「整份快照替换」会互相覆盖
      lockPath: join(directory, '.account.lock'),
    },
  )
}

/**
 * 日志查询路由的**进程内**共享键（GET /api/mobile-logs）：网关代理时注入请求头
 * `x-log-query`，本路由比对同一值。两半同进程，键随机生成、不落盘、不进客户端。
 * 0.3.41 起取代原先的静态 `LOG_QUERY_TOKEN`（App 曾内置同一份拷贝 ⇒ 谁都能读
 * 移动端日志）；客户端现在的凭据是账号会话，由网关侧 `authorize()` 裁决。
 */
// 与网关共用（gateway.ts 的 LOG_QUERY_KEY）；测试 import 自本模块保持兼容。
export { LOG_QUERY_KEY, LOG_QUERY_HEADER } from './gateway.js'

/** The stock WebServer serves the control card; Connection authenticates the loopback DSH origin. */
export const inject = ['webServer', 'commands', 'connection']

interface BrowserAuthenticatedConnection {
  authenticatedUrl?: (baseUrl: string) => string
}

// DSH 0.3 moved browser authentication out of connection. Match the
// host's own remote-connection provider and query only this webServer.
interface BrowserEntryContext {
  emit(subject: Context['webServer'], event: 'webserver/entry-url', base: string,
    entries: Array<{ readonly url: string }>): void
}

function upstreamAuthenticatedUrl(ctx: Context, upstreamOrigin: URL): string | undefined {
  const connection = (ctx as Context & { readonly connection?: BrowserAuthenticatedConnection }).connection
  if (typeof connection?.authenticatedUrl === 'function') {
    return connection.authenticatedUrl(upstreamOrigin.origin)
  }
  const entries: Array<{ readonly url: string }> = []
  const source = ctx as Context & BrowserEntryContext
  source.emit(ctx.webServer, 'webserver/entry-url', upstreamOrigin.origin, entries)
  for (const entry of entries) {
    if (!URL.canParse(entry.url)) continue
    const target = new URL(entry.url)
    if (target.origin !== upstreamOrigin.origin || target.pathname !== '/'
      || target.username || target.password || target.hash) continue
    if (target.searchParams.size === 1 && target.searchParams.get('token')) return target.href
  }
  return undefined
}

function installedDshVersion(): unknown {
  const manifest = createRequire(import.meta.url)('@deepseek-ai/dsh-host-webserver/package.json') as unknown
  if (manifest === null || typeof manifest !== 'object') return undefined
  return (manifest as { readonly version?: unknown }).version
}

function mapAdminError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EADDRNOTAVAIL') return new HttpError(409, 'network_address_changed')
  if (code === 'EADDRINUSE') return new HttpError(409, 'listen_port_in_use')
  if (error instanceof Error && error.message.startsWith('saved LAN interface ')) {
    return new HttpError(409, 'network_interface_unavailable')
  }
  if (error instanceof Error && error.message === 'cpolar_authtoken_invalid') {
    return new HttpError(400, 'cpolar_authtoken_invalid')
  }
  if (error instanceof Error && error.message.startsWith('cpolar_')) {
    return new HttpError(409, error.message)
  }
  return new HttpError(500, 'internal_error')
}

const SETUP_KEYS = new Set([
  'version', 'publicOrigin', 'listenHost', 'listenPort', 'upstreamOrigin',
  'publicAuthorities', 'allowedCidrs', 'instanceId', 'pairingCaFile', 'tls',
])

type LoadedSetup = {
  readonly kind: 'fixed'
  readonly config: PluginConfig
} | {
  readonly kind: 'managed'
  readonly config: PluginConfig
  readonly setup: ManagedSetup
}

function withoutSetupKeys(config: PluginConfig): PluginConfig {
  const merged = { ...config } as Record<string, unknown>
  for (const key of SETUP_KEYS) if (key !== 'version') delete merged[key]
  return merged as unknown as PluginConfig
}

async function loadSetup(config: PluginConfig): Promise<LoadedSetup> {
  if (config.setupFile === undefined) return { kind: 'fixed', config }
  if (!isAbsolute(config.setupFile)) throw new Error('setupFile must be an absolute file path')
  let source: string
  try {
    source = await readFile(resolve(config.setupFile), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'fixed', config }
    throw error
  }
  let parsed: unknown
  try { parsed = JSON.parse(source) as unknown }
  catch (error) { throw new Error('mobile setup file is not valid JSON', { cause: error }) }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('mobile setup file must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version === 2) {
    return { kind: 'managed', config: withoutSetupKeys(config), setup: parseManagedSetup(record) }
  }
  if (record.version !== 1 || Reflect.ownKeys(record).some(key => typeof key !== 'string' || !SETUP_KEYS.has(key))) {
    throw new Error('mobile setup file has an unsupported format')
  }
  const { version: _version, ...setup } = record
  return {
    kind: 'fixed',
    config: { ...withoutSetupKeys(config), ...setup } as unknown as PluginConfig,
  }
}

function loopbackTemplate(loaded: LoadedSetup): ResolvedGatewayConfig {
  const base = withoutSetupKeys(loaded.config)
  return parseGatewayConfig({
    ...base,
    ...(loaded.kind === 'managed'
      ? { upstreamOrigin: loaded.setup.upstreamOrigin }
      : loaded.config.upstreamOrigin === undefined ? {} : { upstreamOrigin: loaded.config.upstreamOrigin }),
    listenHost: '127.0.0.1',
    listenPort: 0,
    publicAuthorities: ['127.0.0.1'],
    allowedCidrs: ['127.0.0.0/8'],
    tls: { mode: 'disabled' },
  })
}

async function stableInstanceId(loaded: LoadedSetup, template: ResolvedGatewayConfig): Promise<string> {
  if (loaded.kind !== 'managed') return loaded.config.instanceId ?? template.instanceId
  const certificate = new X509Certificate(await readFile(loaded.setup.tls.caCertFile))
  return certificate.fingerprint256.replaceAll(':', '').toLowerCase()
}

export function remoteGatewayConfig(
  template: ResolvedGatewayConfig,
  publicOrigin: string,
  stateFile: string,
  instanceId: string,
  listenPort = 0,
): ResolvedGatewayConfig {
  const origin = new URL(publicOrigin)
  if (origin.protocol !== 'https:' || origin.username !== '' || origin.password !== ''
    || origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') {
    throw new Error('remote public origin must be an HTTPS origin')
  }
  // The gateway listens on an ephemeral loopback port behind Funnel, while the
  // public authority is HTTPS on 443. Keep that external port explicit so the
  // trust policy never substitutes the private listener port into QR URLs.
  const publicAuthority = origin.port === '' ? `${origin.hostname}:443` : origin.host
  const { pairingCaFile: _pairingCaFile, ...shared } = template
  return Object.freeze({
    ...shared,
    listenHost: '127.0.0.1',
    listenPort,
    authorities: Object.freeze([parseAuthority(publicAuthority)]),
    allowedCidrs: Object.freeze([parseCidr('127.0.0.0/8')]),
    stateFile,
    instanceId,
    tls: Object.freeze({ mode: 'disabled' }),
    publicTls: true,
    discovery: false,
  })
}

interface RemoteStatus {
  readonly enabled: boolean
  readonly state: string
  readonly origin?: string
  readonly loginUrl?: string
  readonly setupUrl?: string
  readonly errorCode?: string
}

function remoteControlPayload(
  provider: RemoteProvider,
  status: RemoteStatus,
  gateway: MobileAccessGateway | undefined,
  providerStatuses: Readonly<Record<RemoteProvider, RemoteStatus>>,
  cpolarComponent: CpolarComponentStatus,
): Record<string, unknown> {
  return {
    provider,
    running: status.enabled,
    state: status.state,
    ...(status.origin === undefined ? {} : { origin: status.origin }),
    ...(status.loginUrl === undefined ? {} : { loginUrl: status.loginUrl }),
    ...(status.setupUrl === undefined ? {} : { setupUrl: status.setupUrl }),
    ...(status.errorCode === undefined ? {} : { errorCode: status.errorCode }),
    ...(gateway === undefined ? {} : { extensions: gateway.extensionStatus() }),
    providers: {
      tailscale: { bundled: true, running: providerStatuses.tailscale.enabled, state: providerStatuses.tailscale.state },
      cpolar: {
        bundled: false,
        running: providerStatuses.cpolar.enabled,
        state: providerStatuses.cpolar.state,
        component: cpolarComponent,
      },
    },
  }
}

/** Mount the resident control route and its optional authenticated LAN gateway. */
export async function apply(ctx: Context, config: PluginConfig): Promise<void> {
  const dshVersion = installedDshVersion()
  assertSupportedDshVersion(dshVersion)
  const loaded = await loadSetup(config)
  const mobileAccess: MobileAccessService = createMobileAccessService(ctx)
  const template = loopbackTemplate(loaded)
  // Query lazily, once the host has registered its authentication providers.
  const upstreamLoginUrl = () => upstreamAuthenticatedUrl(ctx, template.upstreamOrigin)
  const instanceId = await stableInstanceId(loaded, template)
  const stateDirectory = dirname(template.stateFile)
  const remoteDirectory = join(stateDirectory, 'remote')
  const remoteProviderStore = new JsonRemoteProviderStore(
    join(remoteDirectory, 'provider.json'),
    configuredRemoteProvider(process.env),
  )
  let remoteProvider = (await remoteProviderStore.load()).provider
  const cpolarComponent = new CpolarComponentManager({ stateDirectory })
  await cpolarComponent.initialize()
  const unregisterBuiltin = mobileAccess.registerExtension({
    schemaVersion: 1,
    id: 'computer-images',
    name: 'Computer images',
    version: '1.0.0',
    description: 'Authenticated computer-side image browser',
    routes: [
      {
        method: 'GET', path: 'list',
        async handle(request) {
          return { status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(await listComputerImages(request.query.get('path'))) }
        },
      },
      {
        method: 'GET', path: 'image',
        async handle(request) {
          const image = await readComputerImage(request.query.get('path'))
          return { status: 200, contentType: image.contentType, headers: { 'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(image.name)}` }, body: image.body }
        },
      },
    ],
  })
  let lanGateway: MobileAccessGateway | undefined
  const startGateway = async (candidateConfig: PluginConfig): Promise<MobileAccessRuntime> => {
    const resolved = parseGatewayConfig(candidateConfig)
    const candidate = new MobileAccessGateway(
      resolved,
      createAccountController(resolved),
      mobileAccess,
      upstreamLoginUrl,
    )
    await candidate.start()
    lanGateway = candidate
    return {
      close: async () => {
        if (lanGateway === candidate) lanGateway = undefined
        await candidate.close()
      },
    }
  }
  const startRuntime = async (): Promise<MobileAccessRuntime> => {
    if (loaded.kind === 'fixed') return startGateway(loaded.config)
    const following = new FollowingMobileAccessRuntime(async () => {
      const network = selectLanNetwork(undefined, loaded.setup.networkInterface)
      return {
        key: `${network.name}\0${network.address}\0${network.cidr}`,
        start: async () => startGateway({
          ...loaded.config,
          ...await materializeManagedSetup(loaded.setup),
        }),
      }
    }, (error) => {
      process.emitWarning(`DSH Mobile could not follow the current LAN address: ${error instanceof Error ? error.message : String(error)}`, {
        code: 'DSH_MOBILE_NETWORK_REFRESH',
      })
    })
    await following.initialize(2_000)
    return following
  }
  const lanController = new MobileAccessGatewayController(
    new JsonMobileAccessControlStore(parseControlFile(config.controlFile), config.initiallyEnabled),
    startRuntime,
  )
  const remoteDeviceFile = join(remoteDirectory, 'devices.json')
  const legacyCpolarDeviceFile = join(remoteDirectory, 'cpolar', 'devices.json')
  if (remoteProvider === 'cpolar') {
    try {
      await lstat(remoteDeviceFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try { await copyFile(legacyCpolarDeviceFile, remoteDeviceFile) } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code !== 'ENOENT') throw copyError
      }
    }
  }
  const createRemoteGateway = async (publicOrigin: string, listenPort = 0): Promise<MobileAccessGateway> => {
      const resolved = remoteGatewayConfig(
        template,
        publicOrigin,
        remoteDeviceFile,
        instanceId,
        listenPort,
      )
      // ⚠️ 中转（Funnel/Cpolar）网关目前用的是 `remote/` 目录下的**另一套**
      // account.json / tokens.json：启用那条入口时要在它自己的实例上再设一次账号，
      // 局域网签发的 token 在那里不认（每条入口一套认证域）。当前未启用，见 AGENTS。
      const candidate = new MobileAccessGateway(
        resolved,
        createAccountController(resolved),
        mobileAccess,
        upstreamLoginUrl,
      )
      await candidate.start()
      return candidate
  }
  const tailscaleStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'control.json'), false)
  const cpolarStore = new JsonMobileAccessControlStore(join(remoteDirectory, 'cpolar', 'control.json'), false)
  const remoteControllers = {
    tailscale: new FunnelController({
      store: tailscaleStore,
      executable: funnelExecutable(import.meta.url),
      stateDirectory: join(remoteDirectory, 'tailscale'),
      hostname: `dsh-${instanceId.slice(0, 12)}`,
      createGateway: createRemoteGateway,
    }),
    cpolar: new CpolarController({
      store: cpolarStore,
      executable: cpolarComponent.executable,
      configFile: cpolarComponent.configFile,
      region: 'cn',
      createGateway: createRemoteGateway,
    }),
  }
  const remoteController = () => remoteControllers[remoteProvider]
  const remotePayload = (): Record<string, unknown> => remoteControlPayload(
    remoteProvider,
    remoteController().status(),
    remoteController().gateway(),
    {
      tailscale: remoteControllers.tailscale.status(),
      cpolar: remoteControllers.cpolar.status(),
    },
    cpolarComponent.status(),
  )
  const selectRemoteProvider = async (provider: RemoteProvider): Promise<void> => {
    if (provider === remoteProvider) return
    const previousProvider = remoteProvider
    const previous = remoteControllers[previousProvider]
    const restore = previous.status().enabled
    if (restore) await previous.setEnabled(false)
    try {
      await remoteProviderStore.save({ version: 1, provider })
      remoteProvider = provider
    } catch (error) {
      if (restore) await previous.setEnabled(true)
      throw error
    }
  }
  const lanPayload = (): Record<string, unknown> => ({
    running: lanController.isRunning(),
    origin: lanGateway?.address().origin,
    ...(lanGateway === undefined ? {} : { extensions: lanGateway.extensionStatus() }),
  })
  const diagnosticsPayload = async (): Promise<Record<string, unknown>> => {
    let interfaceName: string | undefined
    let networkError: string | undefined
    if (loaded.kind === 'managed') {
      try { interfaceName = selectLanNetwork(undefined, loaded.setup.networkInterface).name }
      catch { networkError = 'network_interface_unavailable' }
    }
    const remote = remoteController().status()
    return collectConnectionDiagnostics({
      dshVersion,
      lan: {
        running: lanController.isRunning(),
        ...(lanGateway === undefined ? {} : { origin: lanGateway.address().origin, port: lanGateway.address().port }),
        ...(loaded.kind === 'managed' ? { configuredInterface: loaded.setup.networkInterface, port: loaded.setup.listenPort } : {}),
        ...(interfaceName === undefined ? {} : { interfaceName }),
        ...(networkError === undefined ? {} : { networkError }),
      },
      remote: {
        provider: remoteProvider,
        running: remote.enabled,
        state: remote.state,
        ...(remote.origin === undefined ? {} : { origin: remote.origin }),
        ...(remote.errorCode === undefined ? {} : { errorCode: remote.errorCode }),
      },
    }) as unknown as Record<string, unknown>
  }

  const adminRoute: WebRoute = {
    kind: 'prefix',
    path: LOCAL_ADMIN_PREFIX,
    handler: async (request, response) => {
      try {
        const target = parseRequestTarget(request.url)
        assertLocalAdminTrust(request, request.method === 'POST')
        if (target.search !== '') throw new HttpError(400, 'bad_request')
        const lanControl = target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/control`
          || target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/lan/control`
        if (request.method === 'GET' && lanControl) {
          sendJson(response, 200, lanPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/diagnostics`) {
          sendJson(response, 200, await diagnosticsPayload(), false)
          return
        }
        if (request.method === 'POST' && lanControl) {
          const body = await readJsonObject(request, 4096)
          if (typeof body.running !== 'boolean') throw new HttpError(400, 'bad_request')
          await lanController.setRunning(body.running)
          sendJson(response, 200, lanPayload(), false)
          return
        }
        if (request.method === 'GET' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/control`) {
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/provider`) {
          const body = await readJsonObject(request, 4096)
          if (body.provider !== 'tailscale' && body.provider !== 'cpolar') throw new HttpError(400, 'bad_request')
          await selectRemoteProvider(body.provider)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/component/install`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await cpolarComponent.install()
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/configure`) {
          const body = await readJsonObject(request, 4096)
          await cpolarComponent.configure(body.authtoken)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/cpolar/component/purge`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteControllers.cpolar.setEnabled(false)
          await cpolarComponent.purge()
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/control`) {
          const body = await readJsonObject(request, 4096)
          if (typeof body.running !== 'boolean') throw new HttpError(400, 'bad_request')
          await remoteController().setEnabled(body.running)
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/reconnect`) {
          await readJsonObject(request, 4096)
          await remoteController().reconnect()
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (request.method === 'POST' && target.decodedPathname === `${LOCAL_ADMIN_PREFIX}/remote/reset`) {
          const body = await readJsonObject(request, 4096)
          if (body.confirm !== true) throw new HttpError(400, 'bad_request')
          await remoteController().reset()
          await rm(remoteDeviceFile, { force: true })
          sendJson(response, 200, remotePayload(), false)
          return
        }
        if (target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/remote/`)) {
          const active = remoteController().gateway()
          if (active === undefined) throw new HttpError(409, 'gateway_stopped')
          await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/remote`).handler(request, response)
          return
        }
        if (target.decodedPathname.startsWith(`${LOCAL_ADMIN_PREFIX}/lan/`)) {
          const active = lanGateway
          if (active === undefined) throw new HttpError(409, 'gateway_stopped')
          await active.localAdminRoute(`${LOCAL_ADMIN_PREFIX}/lan`).handler(request, response)
          return
        }
        const active = lanGateway
        if (active === undefined) throw new HttpError(409, 'gateway_stopped')
        await active.localAdminRoute().handler(request, response)
      } catch (error) {
        const mapped = mapAdminError(error)
        if (response.headersSent) response.destroy()
        else sendFailure(response, mapped.status, mapped.code, false)
      }
    },
  }

  await ctx.effect(async () => {
    const unregister = ctx.webServer.register(adminRoute)
    // App 日志查看：后端代理读 ES（logstash-mobile 索引，见 logging-stack
    // PLUGIN-LOG-INGEST.md）。查询令牌与上报令牌分离，App 内置、低敏；ES
    // 只读 _search，字段白名单，limit 上限 200。
    //
    // 0.3.49：支持 offset 分页（ES `from`）/ q 关键词（`match_phrase` on message），
    // 响应 `total` 是 ES 真实命中数（本页条数改叫 `count`）。参数校验与请求体构造
    // 在 `src/logs-query.ts`，非法参数一律 400（不静默回空页）。
    const logsQueryRoute: WebRoute = {
      kind: 'prefix',
      path: '/api/mobile-logs',
      handler: async (request, response) => {
        try {
          if (request.headers[LOG_QUERY_HEADER] !== LOG_QUERY_KEY) throw new HttpError(401, 'unauthorized')
          const target = new URL(request.url ?? '/', 'http://localhost')
          const query = parseLogsQuery(target.searchParams)
          const es = await fetch('http://10.43.239.195:9200/logstash-mobile/_search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(buildLogsSearchRequest(query)),
            signal: AbortSignal.timeout(6000),
          })
          if (!es.ok) throw new HttpError(502, `es_search_${es.status}`)
          const page = readLogsSearchResponse(await es.json() as ElasticsearchLogsBody)
          sendJson(response, 200, {
            ok: true,
            // 真实命中总数（`hits.total.value`），**不是本页条数**。
            total: page.total,
            totalRelation: page.totalRelation,
            // 本页条数（旧响应里 `total` 的语义，换名保留给老客户端）。
            count: page.logs.length,
            offset: query.offset,
            limit: query.limit,
            logs: page.logs,
          }, false)
        } catch (error) {
          if (response.headersSent) { response.destroy(); return }
          const mapped = mapAdminError(error)
          const detail = LOGS_QUERY_ERROR_MESSAGES[mapped.code]
          if (detail === undefined) sendFailure(response, mapped.status, mapped.code, false)
          else sendJson(response, mapped.status, { error: mapped.code, message: detail }, false)
        }
      },
    }
    const unregisterLogs = ctx.webServer.register(logsQueryRoute)
    const disposeMobileCommand = ctx.commands.register({
      name: 'mobile',
      description: '按需求修改 DSH Mobile 的手机端界面或添加电脑端能力',
      input: { hint: '<要做什么>' },
      handler: ({ agent, rawInput }) => {
        const task = rawInput.trim()
        if (task === '') return { kind: 'error', text: '请带上需求，例如：/mobile 把手机端改成深色主题' }
        // A plugin-source message renders as a collapsed context-injection row
        // (label "dsh-mobile", one-line notice summary) instead of a user bubble,
        // while steering still wakes the agent with the full guide as input.
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: `${MOBILE_CUSTOMIZATION_GUIDE}\n\n用户需求：${task}` }],
          source: {
            kind: 'dsh-mobile',
            form: 'notice',
            summary: boundContextSummary(`/mobile ${task}`),
          },
        }))
        return { kind: 'success', text: '已把需求交给 DSH 处理，改动会在手机端几秒内生效。' }
      },
    })
    try {
      await mobileAccess.startLocal(template.extensionsDir, ctx)
      await lanController.initialize()
      if (remoteProvider === 'tailscale') await cpolarStore.save({ version: 1, enabled: false })
      else await tailscaleStore.save({ version: 1, enabled: false })
      await remoteControllers.tailscale.initialize()
      await remoteControllers.cpolar.initialize()
    } catch (error) {
      unregister()
      unregisterLogs()
      disposeMobileCommand()
      await Promise.all([remoteControllers.tailscale.close(), remoteControllers.cpolar.close()])
      await lanController.close()
      await mobileAccess.stopLocal()
      unregisterBuiltin()
      throw error
    }
    return async () => {
      unregister()
      unregisterLogs()
      disposeMobileCommand()
      await Promise.all([remoteControllers.tailscale.close(), remoteControllers.cpolar.close()])
      await lanController.close()
      await mobileAccess.stopLocal()
      unregisterBuiltin()
    }
  }, 'dsh-mobile: independent LAN and selectable remote access with /mobile command')
}
