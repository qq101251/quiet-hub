import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ChatOrigin, NeedsYouItem } from './protocol.ts'
import {
  parseRemotePayload,
  type RemoteIndexData,
  type RemoteIndexFailure,
  type RemoteIndexResult,
  type RemoteIndexSuccess,
  type RemoteOriginEntry
} from './remote.ts'

export const LAN_INDEX_PATH = '/v1/index'
export const LAN_INDEX_TTL_MS = 5000
export const LAN_FETCH_TIMEOUT_MS = 2500
export const LAN_MIN_TOKEN_LENGTH = 32
export const LAN_MAX_INLINE_AVATAR_BYTES = 64 * 1024
export const LAN_MAX_MASCOT_REF_CHARS = 100
export const LAN_CACHE_CONTROL = 'no-store'
export const LAN_BIND_RETRY_DELAYS_MS: readonly number[] = [200, 300, 400, 500, 600, 800, 1000]

export interface LanServerConfig {
  mode: 'server'
  bind: string
  port: number
  token: string
}

export interface LanClientConfig {
  mode: 'client'
  endpoints: string[]
  token: string
}

export type LanConfig = LanServerConfig | LanClientConfig

function normalizeRemoteAddress(remoteAddress: unknown): string {
  let value = typeof remoteAddress === 'string' ? remoteAddress.trim().toLowerCase() : ''
  if (!value) return ''
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length)
    if (net.isIPv4(mapped)) return mapped
  }
  return value
}

export function isAllowedLanAddress(remoteAddress: string | null | undefined): boolean {
  const address = normalizeRemoteAddress(remoteAddress)
  if (!address) return false
  if (address === '::1') return true
  if (!net.isIPv4(address)) return false
  const octets = address.split('.').map((part) => Number(part))
  if (octets.length !== 4) return false
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [first, second] = octets
  if (first === 127) return true
  if (first === 10) return true
  if (first === 172 && second >= 16 && second <= 31) return true
  if (first === 192 && second === 168) return true
  if (first === 100 && second >= 64 && second <= 127) return true
  return false
}

export function verifyBearerToken(
  authHeader: string | readonly string[] | null | undefined,
  expectedToken: string
): boolean {
  if (typeof authHeader !== 'string' || typeof expectedToken !== 'string') return false
  if (!expectedToken || !authHeader.startsWith('Bearer ')) return false
  const provided = authHeader.slice('Bearer '.length)
  if (!provided) return false
  const providedBytes = Buffer.from(provided, 'utf8')
  const expectedBytes = Buffer.from(expectedToken, 'utf8')
  if (providedBytes.length === 0 || providedBytes.length !== expectedBytes.length) return false
  return crypto.timingSafeEqual(providedBytes, expectedBytes)
}

export function isAllowedLanEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return false
  let parsed: URL
  try {
    parsed = new URL(endpoint.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  if (parsed.username || parsed.password) return false
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost') return true
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  return isAllowedLanAddress(bare)
}

export function parseLanConfig(raw: unknown): LanConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const token = typeof record.token === 'string' ? record.token.trim() : ''
  if (token.length < LAN_MIN_TOKEN_LENGTH) return null
  if (record.mode === 'server') {
    const bind =
      typeof record.bind === 'string' && record.bind.trim() ? record.bind.trim() : '127.0.0.1'
    if (bind !== 'localhost' && net.isIP(bind) === 0) return null
    const port = typeof record.port === 'number' ? record.port : Number(record.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { mode: 'server', bind, port, token }
  }
  if (record.mode === 'client') {
    if (!Array.isArray(record.endpoints)) return null
    const endpoints: string[] = []
    for (const entry of record.endpoints) {
      if (!isAllowedLanEndpoint(entry)) continue
      const trimmed = entry.trim()
      if (!endpoints.includes(trimmed)) endpoints.push(trimmed)
    }
    if (!endpoints.length) return null
    return { mode: 'client', endpoints, token }
  }
  return null
}

export function resolveLanConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.MY_HUB_LAN_CONFIG === 'string' ? env.MY_HUB_LAN_CONFIG.trim() : ''
  if (override) return override
  return path.join(os.homedir(), '.secrets', 'my-hub-lan.json')
}

export function loadLanConfig(env: NodeJS.ProcessEnv = process.env): LanConfig | null {
  try {
    const raw = fs.readFileSync(resolveLanConfigPath(env), 'utf8')
    return parseLanConfig(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

function isInlineAvatarDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (!/^data:image\/(png|webp|jpeg|jpg|gif|svg\+xml);base64,/.test(value)) return false
  const comma = value.indexOf(',')
  if (comma < 0) return false
  const base64 = value.slice(comma + 1)
  if (!base64) return false
  const rawBytes = Math.floor((base64.length * 3) / 4)
  return rawBytes > 0 && rawBytes <= LAN_MAX_INLINE_AVATAR_BYTES
}

export interface LanIndexBaseChat {
  id: string
  bot: string
  title: string
  origin: ChatOrigin
  turnState: string | null
  updatedAt: number
  lastActivityAt?: number
  lastHumanAt?: number
  workspaceId: string | null
}

export interface LanIndexBaseBot {
  name: string
  avatar: string
}

export function buildLanIndexData(params: {
  chats: readonly LanIndexBaseChat[]
  bots: readonly LanIndexBaseBot[]
  avatars: Record<string, string>
  needsYouItems: readonly NeedsYouItem[]
}): RemoteIndexData {
  const origins: Record<string, RemoteOriginEntry> = {}
  for (const chat of params.chats ?? []) {
    if (!chat || !chat.id) continue
    const lastHumanAt =
      typeof chat.lastHumanAt === 'number' && Number.isFinite(chat.lastHumanAt) && chat.lastHumanAt > 0
        ? chat.lastHumanAt
        : 0
    const lastActivityRaw =
      typeof chat.lastActivityAt === 'number' &&
      Number.isFinite(chat.lastActivityAt) &&
      chat.lastActivityAt > 0
        ? chat.lastActivityAt
        : 0
    const fallbackUpdatedAt = Number.isFinite(chat.updatedAt) && chat.updatedAt > 0 ? chat.updatedAt : 0
    const realLastActivityAt =
      lastActivityRaw > 0 ? lastActivityRaw : lastHumanAt > 0 ? lastHumanAt : fallbackUpdatedAt
    origins[chat.id] = {
      origin: chat.origin,
      updatedAt: realLastActivityAt,
      lastActivityAt: realLastActivityAt,
      lastHumanAt,
      title: chat.title,
      state: chat.turnState,
      bot: chat.bot,
      workspaceId: chat.workspaceId
    }
  }
  const botAvatars: Record<string, string> = {}
  for (const bot of params.bots ?? []) {
    if (!bot || !bot.name) continue
    const spec = typeof bot.avatar === 'string' ? bot.avatar.trim() : ''
    if (spec.startsWith('mascot:')) {
      if (spec.length <= LAN_MAX_MASCOT_REF_CHARS) botAvatars[bot.name] = spec
      continue
    }
    const resolved = params.avatars ? params.avatars[bot.name] : undefined
    if (isInlineAvatarDataUrl(resolved)) botAvatars[bot.name] = resolved
  }
  const needsYouItems = (params.needsYouItems ?? []).map((item) => {
    const copy: NeedsYouItem = {
      ...item,
      options: Array.isArray(item.options) ? item.options.map((option) => ({ ...option })) : []
    }
    delete copy.pendingAnswered
    return copy
  })
  return {
    origins,
    botAvatars,
    needsYouItems,
    hasNeedsYouItems: true
  }
}

export interface LanIndexRequestOptions {
  token: string
  getIndex: () => Promise<RemoteIndexData> | RemoteIndexData
  log?: (message: string) => void
}

function sendLanJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': LAN_CACHE_CONTROL,
    'Content-Length': String(Buffer.byteLength(body)),
    ...extraHeaders
  })
  res.end(body)
}

export function createLanIndexHandler(
  options: LanIndexRequestOptions
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      if (!isAllowedLanAddress(req.socket?.remoteAddress)) {
        sendLanJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      if (!verifyBearerToken(req.headers?.authorization, options.token)) {
        sendLanJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
      let pathname = ''
      try {
        pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      } catch {
        pathname = ''
      }
      if (pathname !== LAN_INDEX_PATH) {
        sendLanJson(res, 404, { ok: false, error: 'not_found' })
        return
      }
      if (req.method !== 'GET') {
        sendLanJson(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET' })
        return
      }
      const data = await options.getIndex()
      sendLanJson(res, 200, {
        ok: true,
        origins: data.origins,
        botAvatars: data.botAvatars,
        needsYouItems: Array.isArray(data.needsYouItems) ? data.needsYouItems : [],
        hasNeedsYouItems: true
      })
    } catch (error) {
      options.log?.(
        `my-hub lan index request failed: ${error instanceof Error ? error.message : String(error)}`
      )
      sendLanJson(res, 500, { ok: false, error: 'index_unavailable' })
    }
  }
}

export interface LanIndexServerOptions extends LanIndexRequestOptions {
  bind: string
  port: number
  retryDelaysMs?: readonly number[]
}

export interface LanIndexServerHandle {
  readonly bind: string
  readonly port: number
  readonly ready: Promise<void>
  close(): Promise<void>
}

export function startLanIndexServer(options: LanIndexServerOptions): LanIndexServerHandle {
  const handler = createLanIndexHandler(options)
  const retryDelaysMs = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs.filter((delay) => Number.isFinite(delay) && delay >= 0)
    : LAN_BIND_RETRY_DELAYS_MS
  let resolveReady: () => void = () => undefined
  let readyResolved = false
  const ready = new Promise<void>((resolve) => {
    resolveReady = () => {
      if (readyResolved) return
      readyResolved = true
      resolve()
    }
  })

  let closed = false
  let closePromise: Promise<void> | null = null
  let activeServer: http.Server | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryCount = 0

  const clearRetryTimer = (): void => {
    if (!retryTimer) return
    clearTimeout(retryTimer)
    retryTimer = null
  }

  const teardownServer = (server: http.Server, onClosed?: () => void): void => {
    server.removeAllListeners('listening')
    server.removeAllListeners('error')
    server.on('error', () => undefined)
    let finished = false
    const done = (): void => {
      if (finished) return
      finished = true
      onClosed?.()
    }
    try {
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
      server.close(() => done())
      if (!server.listening) done()
    } catch {
      done()
    }
  }

  const tryListen = (): void => {
    if (closed) {
      resolveReady()
      return
    }
    const server = http.createServer((req, res) => {
      void handler(req, res)
    })
    activeServer = server
    let attemptSettled = false
    server.once('listening', () => {
      if (closed || activeServer !== server) {
        teardownServer(server)
        return
      }
      attemptSettled = true
      if (retryCount > 0) {
        const address = server.address()
        const boundPort = address && typeof address === 'object' ? address.port : options.port
        options.log?.(`my-hub lan server: 端口 ${boundPort} 重试第 ${retryCount} 次后已就绪`)
      }
      resolveReady()
    })
    server.on('error', (error: NodeJS.ErrnoException) => {
      if (closed || activeServer !== server) {
        teardownServer(server)
        return
      }
      if (attemptSettled) {
        options.log?.(`my-hub lan server error: ${error?.message ?? String(error)}`)
        return
      }
      attemptSettled = true
      activeServer = null
      teardownServer(server)
      if (error && error.code === 'EADDRINUSE') {
        if (retryCount < retryDelaysMs.length) {
          const delay = retryDelaysMs[retryCount]
          retryCount += 1
          retryTimer = setTimeout(() => {
            retryTimer = null
            tryListen()
          }, delay)
          return
        }
        if (retryDelaysMs.length > 0) {
          options.log?.(
            `my-hub lan server: 端口 ${options.port} 已被占用（EADDRINUSE），重试 ${retryDelaysMs.length} 次后仍未释放，已跳过启动`
          )
        } else {
          options.log?.(
            `my-hub lan server: 端口 ${options.port} 已被占用（EADDRINUSE），已跳过启动`
          )
        }
      } else {
        options.log?.(`my-hub lan server error: ${error?.message ?? String(error)}`)
      }
      resolveReady()
    })
    try {
      server.listen(options.port, options.bind)
    } catch (error) {
      attemptSettled = true
      if (activeServer === server) activeServer = null
      teardownServer(server)
      options.log?.(
        `my-hub lan server listen failed: ${error instanceof Error ? error.message : String(error)}`
      )
      resolveReady()
      return
    }
    server.unref()
  }

  tryListen()

  return {
    bind: options.bind,
    get port() {
      const address = activeServer?.address()
      return address && typeof address === 'object' ? address.port : options.port
    },
    ready,
    close: () => {
      if (closePromise) return closePromise
      closed = true
      clearRetryTimer()
      const server = activeServer
      activeServer = null
      resolveReady()
      closePromise = new Promise<void>((resolve) => {
        if (!server) {
          resolve()
          return
        }
        teardownServer(server, resolve)
      })
      return closePromise
    }
  }
}

const lanIndexCache = new Map<string, { at: number; result: RemoteIndexSuccess }>()
const lanIndexInflight = new Map<string, Promise<RemoteIndexResult>>()

export function clearRemoteLanIndexCache(): void {
  lanIndexCache.clear()
  lanIndexInflight.clear()
}

export interface ReadRemoteLanIndexOptions {
  token?: string
  timeoutMs?: number
  ttlMs?: number
  now?: () => number
  cache?: boolean
  cacheKey?: string
}

async function fetchLanEndpoint(
  endpoint: string,
  token: string,
  timeoutMs: number,
  now: () => number
): Promise<RemoteIndexResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
  timer.unref?.()
  let fetchedAt = now()
  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      },
      signal: controller.signal,
      redirect: 'error'
    })
    fetchedAt = now()
    if (!response.ok) {
      try {
        await response.arrayBuffer()
      } catch {
      }
      return {
        ok: false,
        code: 'lan_failed',
        error: `内网索引返回 HTTP ${response.status}`,
        fetchedAt
      }
    }
    const text = await response.text()
    fetchedAt = now()
    const parsed = parseRemotePayload(text)
    if (!parsed.ok) {
      return { ok: false, code: parsed.code, error: parsed.error, fetchedAt }
    }
    return { ok: true, fetchedAt, ...parsed.data }
  } catch (error) {
    fetchedAt = now()
    const name =
      error && typeof error === 'object' && 'name' in error
        ? String((error as { name?: unknown }).name)
        : ''
    if (name === 'AbortError' || name === 'TimeoutError' || controller.signal.aborted) {
      return { ok: false, code: 'timeout', error: '内网索引请求超时', fetchedAt }
    }
    return {
      ok: false,
      code: 'lan_failed',
      error: `内网索引请求失败：${error instanceof Error ? error.message : String(error)}`,
      fetchedAt
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function readRemoteLanIndex(
  config: LanClientConfig,
  options: ReadRemoteLanIndexOptions = {}
): Promise<RemoteIndexResult> {
  const now = options.now ?? (() => Date.now())
  const token = typeof options.token === 'string' ? options.token : config?.token
  const endpoints = Array.isArray(config?.endpoints)
    ? config.endpoints.filter((endpoint) => isAllowedLanEndpoint(endpoint))
    : []
  if (!endpoints.length || typeof token !== 'string' || token.length < LAN_MIN_TOKEN_LENGTH) {
    return { ok: false, code: 'invalid_host', error: '内网索引配置无效', fetchedAt: now() }
  }
  const ttlMs = options.ttlMs ?? LAN_INDEX_TTL_MS
  const cacheEnabled = options.cache !== false && ttlMs > 0
  const cacheKey = options.cacheKey ?? endpoints.join('|')
  if (cacheEnabled) {
    const cached = lanIndexCache.get(cacheKey)
    if (cached && now() - cached.at < ttlMs) return cached.result
    const pending = lanIndexInflight.get(cacheKey)
    if (pending) return pending
  }
  const timeoutMs = options.timeoutMs ?? LAN_FETCH_TIMEOUT_MS
  const promise = (async (): Promise<RemoteIndexResult> => {
    let lastError: RemoteIndexFailure | null = null
    for (const endpoint of endpoints) {
      const attempt = await fetchLanEndpoint(endpoint, token, timeoutMs, now)
      if (attempt.ok) {
        if (cacheEnabled) lanIndexCache.set(cacheKey, { at: now(), result: attempt })
        return attempt
      }
      lastError = attempt
    }
    return (
      lastError ?? {
        ok: false,
        code: 'lan_failed',
        error: '没有可用的内网索引端点',
        fetchedAt: now()
      }
    )
  })()
  if (cacheEnabled) {
    lanIndexInflight.set(cacheKey, promise)
    void promise
      .finally(() => {
        if (lanIndexInflight.get(cacheKey) === promise) lanIndexInflight.delete(cacheKey)
      })
      .catch(() => undefined)
  }
  return promise
}
