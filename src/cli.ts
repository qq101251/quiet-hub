import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

export const DEFAULT_CLI_TIMEOUT_MS = 15_000
export const DEFAULT_CLI_CONCURRENCY = 4

export interface CliError {
  code: string
  message: string
}

export interface CliResult<T = unknown> {
  ok: boolean
  result?: T
  error?: CliError
  raw?: string
  stderr?: string
}

export interface BotListRow {
  id: string
  name: string
  agent?: string
  paused?: boolean
  linked?: string[]
  specialty?: string
  chats?: { count?: number; home?: boolean }
  server?: { name?: string; on?: string } | null
}

export interface BotChatRow {
  id: string
  title?: string
  lastActivityAt?: number
  lastAsked?: string | null
  lastSaid?: string | null
  home?: boolean
  homeOf?: string
  self?: boolean
  closed?: boolean
}

export interface CliDecisionReply {
  label?: string
  detail?: string
  recommended?: boolean
}

export interface CliDecision {
  question?: string
  replies?: CliDecisionReply[]
}

export interface CliItemQuestion {
  eventId?: string
  text?: string
  gist?: string
  decisions?: CliDecision[]
}

export interface BotItemRow {
  uid?: string
  number: number
  owner?: { botId?: string; name?: string }
  title?: string
  description?: string | null
  doneMeans?: string | null
  status?: string
  chat?: { id?: string; kind?: string; title?: string } | null
  question?: CliItemQuestion | null
  version?: number
  lastActivityAt?: number
  updatedAt?: number
  createdAt?: number
}

export interface CliItemEvent {
  id?: string | number
  kind?: string
  actor?: unknown
  data?: unknown
  at?: number
}

export interface BotItemListResult {
  botId?: string
  botName?: string
  items: BotItemRow[]
  counts?: Record<string, number>
}

export interface BotItemShowResult {
  item: BotItemRow
  events?: CliItemEvent[]
}

export type OrcaBinaryKind = 'exe' | 'cmd' | 'bin'

export interface OrcaBinary {
  path: string
  kind: OrcaBinaryKind
}

export const ENVIRONMENT_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

export function isValidEnvironmentName(value: unknown): value is string {
  return typeof value === 'string' && ENVIRONMENT_NAME_PATTERN.test(value)
}

export function applyEnvironmentArgs(
  args: readonly string[],
  environment?: string | null
): { ok: true; args: string[] } | { ok: false; error: CliError } {
  if (environment === undefined || environment === null || environment === '') {
    return { ok: true, args: [...args] }
  }
  if (!isValidEnvironmentName(environment)) {
    return {
      ok: false,
      error: { code: 'invalid_environment', message: '无效的配对环境名' }
    }
  }
  const next = [...args]
  const jsonIndex = next.lastIndexOf('--json')
  if (jsonIndex >= 0) next.splice(jsonIndex, 0, '--environment', environment)
  else next.push('--environment', environment)
  return { ok: true, args: next }
}

function remoteEnvironmentOf(bot: BotListRow): string | null {
  const server = bot?.server
  if (!server || typeof server !== 'object') return null
  const on = typeof server.on === 'string' ? server.on.trim() : ''
  if (on) return on
  const name = typeof server.name === 'string' ? server.name.trim() : ''
  return name || null
}

export function detectTargetEnvironment(
  bots: readonly BotListRow[] | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const rawOverride = env.MY_HUB_TARGET_ENV
  if (typeof rawOverride === 'string' && rawOverride.trim() !== '') {
    const override = rawOverride.trim()
    return isValidEnvironmentName(override) ? override : null
  }
  if (!Array.isArray(bots) || bots.length === 0) return null
  const named = bots.filter((bot) => typeof bot?.name === 'string' && bot.name.trim() !== '')
  if (named.length === 0) return null
  let localCount = 0
  const counts = new Map<string, number>()
  for (const bot of named) {
    const target = remoteEnvironmentOf(bot)
    if (!target) {
      localCount += 1
      continue
    }
    if (!isValidEnvironmentName(target)) continue
    counts.set(target, (counts.get(target) ?? 0) + 1)
  }
  if (localCount > 0 || counts.size === 0) return null
  let best: string | null = null
  let bestCount = 0
  for (const [name, count] of counts) {
    if (count > bestCount) {
      best = name
      bestCount = count
    }
  }
  return best
}

export function readFocusedFlag(value: unknown): boolean | undefined {
  if (!value || typeof value !== 'object') return undefined
  const focused = (value as { focused?: unknown }).focused
  return typeof focused === 'boolean' ? focused : undefined
}

export interface RunCliOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
  cwd?: string
  binary?: OrcaBinary | string | null
  limiter?: LimiterLike
  maxBuffer?: number
  environment?: string
}

export interface LimiterLike {
  acquire(): Promise<() => void>
}

const WHITELIST_PREFIXES: readonly (readonly string[])[] = [
  ['bot', 'list'],
  ['bot', 'chats'],
  ['bot', 'chats', 'open'],
  ['bot', 'item', 'list'],
  ['bot', 'item', 'show'],
  ['worktree', 'ps'],
  ['agent', 'send'],
  ['orchestration', 'send'],
  ['plugin', 'list'],
  ['plugin', 'open']
]

const CALLER_ENV_KEYS = [
  'ORCA_TERMINAL_HANDLE',
  'ORCA_SESSION_ID',
  'ORCA_BOT_ID',
  'ORCA_BOT_NAME',
  'ORCA_CHAT_ID',
  'ORCA_RUN_ID',
  'ORCA_DISPATCH_ID',
  'ORCA_TASK_ID',
  'ORCA_PARENT_SESSION_ID',
  'ORCA_PARENT_TERMINAL_HANDLE',
  'ORCA_WORKER_ID',
  'ORCA_ORCHESTRATION_ID',
  'ORCA_HANDLE',
  'ORCA_CONTEXT_ID',
  'ORCA_AGENT_ID',
  'ORCA_ENVIRONMENT',
  'ORCA_PAIRING_CODE'
]

export class Semaphore implements LimiterLike {
  private active = 0
  private readonly waiters: Array<() => void> = []
  private readonly max: number

  constructor(max: number) {
    this.max = Math.max(1, Math.floor(max))
  }

  acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = (): void => {
        this.active += 1
        let released = false
        resolve(() => {
          if (released) return
          released = true
          this.active -= 1
          const next = this.waiters.shift()
          if (next) next()
        })
      }
      if (this.active < this.max) grant()
      else this.waiters.push(grant)
    })
  }
}

const defaultLimiter = new Semaphore(DEFAULT_CLI_CONCURRENCY)

export function cleanCallerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...base }
  const identityPattern =
    /^ORCA_.*(?:SESSION|STRUCTURED|TERMINAL|HANDLE|BOT|CHAT|RUN|DISPATCH|TASK|PARENT|WORKER|AGENT|ROLE|CALLER|ORCHESTRATION|CONTEXT|PLUGIN|PANEL|ENVIRONMENT|PAIRING).*$/i
  for (const key of Object.keys(clean)) {
    if (CALLER_ENV_KEYS.includes(key.toUpperCase()) || identityPattern.test(key)) delete clean[key]
  }
  return clean
}

export function isWhitelistedArgs(args: readonly string[]): boolean {
  if (!Array.isArray(args) || args.length < 2) return false
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) return false
  }
  return WHITELIST_PREFIXES.some((prefix) => {
    if (args.length < prefix.length) return false
    return prefix.every((part, index) => args[index] === part)
  })
}

function isExecutableFile(binPath: string): boolean {
  try {
    const stat = fs.statSync(binPath)
    if (!stat.isFile()) return false
    if (process.platform !== 'win32') fs.accessSync(binPath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function pathDirs(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? ''
  const parts = raw.split(path.delimiter)
  const dirs: string[] = []
  for (const part of parts) {
    const cleaned = part.trim().replace(/^"|"$/g, '')
    if (cleaned) dirs.push(cleaned)
  }
  return dirs
}

function windowsCandidates(env: NodeJS.ProcessEnv): string[] {
  const dirs = pathDirs(env)
  const local = env.LOCALAPPDATA
  if (local) dirs.push(path.join(local, 'Programs', 'orca', 'resources', 'bin'))
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]) {
    if (root) dirs.push(path.join(root, 'orca', 'resources', 'bin'))
  }
  return dirs
}

export function resolveOrcaBinary(env: NodeJS.ProcessEnv = process.env): OrcaBinary | null {
  const override = env.MY_HUB_ORCA_BIN ?? env.ORCA_CLI_PATH
  if (override && isExecutableFile(override)) {
    const ext = path.extname(override).toLowerCase()
    return { path: override, kind: ext === '.cmd' || ext === '.bat' ? 'cmd' : 'exe' }
  }

  if (process.platform === 'win32') {
    const dirs = windowsCandidates(env)
    for (const dir of dirs) {
      const exePath = path.join(dir, 'orca.exe')
      if (isExecutableFile(exePath)) return { path: exePath, kind: 'exe' }
    }
    for (const dir of dirs) {
      const cmdPath = path.join(dir, 'orca.cmd')
      if (isExecutableFile(cmdPath)) {
        const siblingExe = path.join(dir, 'orca.exe')
        if (isExecutableFile(siblingExe)) return { path: siblingExe, kind: 'exe' }
        return { path: cmdPath, kind: 'cmd' }
      }
    }
    for (const dir of dirs) {
      const binPath = path.join(dir, 'orca')
      if (isExecutableFile(binPath)) return { path: binPath, kind: 'exe' }
    }
    return null
  }

  for (const dir of pathDirs(env)) {
    const binPath = path.join(dir, 'orca')
    if (isExecutableFile(binPath)) return { path: binPath, kind: 'bin' }
  }
  for (const binPath of [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/usr/local/bin/orca',
    '/opt/orca/bin/orca'
  ]) {
    if (isExecutableFile(binPath)) return { path: binPath, kind: 'bin' }
  }
  return null
}

export function resolveOrcaAssetsDir(
  env: NodeJS.ProcessEnv = process.env,
  binary: OrcaBinary | null = resolveOrcaBinary(env)
): string | null {
  const override = env.MY_HUB_ORCA_ASSETS
  if (override && fs.existsSync(override)) return override

  const candidates: string[] = []
  if (binary) {
    const resolved = path.resolve(binary.path)
    const binDir = path.dirname(resolved)
    const dirs = [binDir, path.dirname(binDir), path.dirname(path.dirname(binDir))]
    for (const dir of dirs) {
      candidates.push(
        path.join(dir, 'app.asar.unpacked', 'out', 'renderer', 'assets'),
        path.join(dir, 'out', 'renderer', 'assets'),
        path.join(dir, 'resources', 'app.asar.unpacked', 'out', 'renderer', 'assets')
      )
    }
  }

  if (env.LOCALAPPDATA) {
    candidates.push(
      path.join(
        env.LOCALAPPDATA,
        'Programs',
        'orca',
        'resources',
        'app.asar.unpacked',
        'out',
        'renderer',
        'assets'
      )
    )
  }
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (root) {
      candidates.push(
        path.join(
          root,
          'orca',
          'resources',
          'app.asar.unpacked',
          'out',
          'renderer',
          'assets'
        )
      )
    }
  }
  candidates.push(
    '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/renderer/assets',
    '/opt/Orca/resources/app.asar.unpacked/out/renderer/assets',
    '/usr/lib/orca/resources/app.asar.unpacked/out/renderer/assets'
  )

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate
    } catch {
    }
  }
  return null
}

export function parseCliJson<T = unknown>(
  raw: string
): { ok: true; value: T } | { ok: false; error: string } {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').trim()
  if (!text) return { ok: false, error: 'orca CLI 没有输出' }

  const tryParse = (candidate: string): { ok: true; value: T } | null => {
    try {
      return { ok: true, value: JSON.parse(candidate) as T }
    } catch {
      return null
    }
  }

  const direct = tryParse(text)
  if (direct) return direct

  const objectStart = text.indexOf('{')
  const arrayStart = text.indexOf('[')
  const starts = [objectStart, arrayStart].filter((index) => index >= 0)
  if (starts.length > 0) {
    const start = Math.min(...starts)
    const endChar = text[start] === '{' ? '}' : ']'
    const end = text.lastIndexOf(endChar)
    if (end > start) {
      const sliced = tryParse(text.slice(start, end + 1))
      if (sliced) return sliced
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = tryParse(lines[index])
    if (parsed) return parsed
  }
  return { ok: false, error: 'orca CLI 输出了无法解析的 JSON' }
}

interface ExecOutcome {
  stdout: string
  stderr: string
  error: (Error & { code?: string | number; killed?: boolean; signal?: string | null }) | null
}

function quoteCmdArg(arg: string): string {
  if (arg === '') return '""'
  return `"${arg.replace(/"/g, '\\"')}"`
}

function execCollect(
  file: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv
    cwd?: string
    timeoutMs: number
    maxBuffer: number
    signal?: AbortSignal
    windowsVerbatimArguments?: boolean
  }
): Promise<ExecOutcome & { timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let child: ReturnType<typeof execFile> | null = null
    const done = (outcome: ExecOutcome): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      timer = null
      resolve({ ...outcome, timedOut })
    }
    const callback = (
      error: (Error & { code?: string | number; killed?: boolean; signal?: string | null }) | null,
      stdout: string | Buffer,
      stderr: string | Buffer
    ): void => {
      done({
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        error
      })
    }
    try {
      child = execFile(
        file,
        args,
        {
          env: options.env,
          cwd: options.cwd,
          maxBuffer: options.maxBuffer,
          windowsHide: true,
          windowsVerbatimArguments: options.windowsVerbatimArguments,
          signal: options.signal
        },
        callback
      )
      child.on('error', () => {
      })
      timer = setTimeout(() => {
        timedOut = true
        if (process.platform === 'win32' && child?.pid) {
          try {
            execFile(
              'taskkill',
              ['/pid', String(child.pid), '/T', '/F'],
              { windowsHide: true },
              () => undefined
            ).unref?.()
          } catch {
          }
        }
        try {
          child?.kill('SIGKILL')
        } catch {
        }
        done({
          stdout: '',
          stderr: '',
          error: Object.assign(new Error('orca CLI timeout'), { code: 'ETIMEDOUT', killed: true })
        })
      }, options.timeoutMs)
      timer.unref?.()
    } catch (error) {
      done({
        stdout: '',
        stderr: '',
        error: error instanceof Error ? error : new Error(String(error))
      })
    }
  })
}

export function toCliResult<T = unknown>(
  outcome: ExecOutcome,
  timedOut: boolean,
  timeoutMs: number
): CliResult<T> {
  const raw = outcome.stdout
  const stderr = outcome.stderr
  const parsed = parseCliJson<{ ok?: boolean; result?: T; error?: CliError }>(raw)

  if (parsed.ok && parsed.value && typeof parsed.value === 'object' && 'ok' in parsed.value) {
    const envelope = parsed.value
    if (envelope.ok === false) {
      const error = envelope.error
      return {
        ok: false,
        result: envelope.result,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'cli_error',
          message:
            typeof error?.message === 'string' && error.message
              ? error.message
              : stderr.trim() || 'orca CLI 返回失败'
        },
        raw,
        stderr
      }
    }
    return { ok: true, result: envelope.result, raw, stderr }
  }

  if (timedOut || (outcome.error && (outcome.error.killed || outcome.error.signal))) {
    return {
      ok: false,
      error: {
        code: 'timeout',
        message: `orca CLI 超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒未响应`
      },
      raw,
      stderr
    }
  }

  if (outcome.error) {
    const code = String(outcome.error.code ?? '')
    const message =
      code === 'ENOENT'
        ? '找不到 orca CLI 可执行文件'
        : [outcome.error.message, stderr.trim()].filter(Boolean).join('；')
    return {
      ok: false,
      error: { code: code === 'ENOENT' ? 'orca_not_found' : 'cli_failed', message },
      raw,
      stderr
    }
  }

  if (parsed.ok) {
    return { ok: true, result: parsed.value as T, raw, stderr }
  }

  return {
    ok: false,
    error: { code: 'invalid_json', message: parsed.error },
    raw,
    stderr
  }
}

export async function runCli<T = unknown>(
  args: string[],
  options: RunCliOptions = {}
): Promise<CliResult<T>> {
  const applied = applyEnvironmentArgs(args, options.environment)
  if (!applied.ok) {
    return { ok: false, error: applied.error }
  }
  const finalArgs = applied.args
  if (!isWhitelistedArgs(finalArgs)) {
    return {
      ok: false,
      error: {
        code: 'not_whitelisted',
        message: `命令不在白名单内：${finalArgs.slice(0, 2).join(' ')}`
      }
    }
  }

  const env = cleanCallerEnv(options.env ?? process.env)
  let binary: OrcaBinary | null
  if (options.binary === undefined) {
    binary = resolveOrcaBinary(env)
  } else if (typeof options.binary === 'string') {
    const ext = path.extname(options.binary).toLowerCase()
    binary = { path: options.binary, kind: ext === '.cmd' || ext === '.bat' ? 'cmd' : 'exe' }
  } else {
    binary = options.binary
  }
  if (!binary) {
    return {
      ok: false,
      error: { code: 'orca_not_found', message: '找不到 orca CLI，请确认已安装 Orca 并加入 PATH' }
    }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
  const maxBuffer = options.maxBuffer ?? 16 * 1024 * 1024
  const limiter = options.limiter ?? defaultLimiter
  const release = await limiter.acquire()

  try {
    let file = binary.path
    let execArgs = finalArgs
    let windowsVerbatimArguments = false
    if (process.platform === 'win32' && binary.kind === 'cmd') {
      if (finalArgs.some((arg) => /[\r\n]/.test(arg))) {
        return {
          ok: false,
          error: {
            code: 'unsupported_argument',
            message: 'orca.cmd 无法安全转发多行参数，请安装带 orca.exe 的 Orca CLI'
          }
        }
      }
      const comspec = env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe'
      file = comspec
      const commandLine = [quoteCmdArg(binary.path), ...finalArgs.map(quoteCmdArg)].join(' ')
      execArgs = ['/d', '/s', '/c', `"${commandLine}"`]
      windowsVerbatimArguments = true
    }

    const outcome = await execCollect(file, execArgs, {
      env,
      cwd: options.cwd,
      timeoutMs,
      maxBuffer,
      signal: options.signal,
      windowsVerbatimArguments
    })
    if (outcome.error && outcome.error.name === 'AbortError') {
      return { ok: false, error: { code: 'cancelled', message: 'orca CLI 调用已取消' } }
    }
    return toCliResult<T>(outcome, outcome.timedOut, timeoutMs)
  } finally {
    release()
  }
}

export interface AgentSendInput {
  sessionId: string
  text: string
  environment?: string
}

export interface OrchestrationSendInput {
  from: string
  to: string
  type: string
  item?: number
  subject: string
  body: string
  environment?: string
}

export interface BotChatsOpenResult {
  focused?: boolean
  [key: string]: unknown
}

export interface BotChatsOpenOptions {
  focus?: boolean
}

export interface WorktreeAgentRow {
  paneKey?: string
  orcaSessionId?: string
  conversationName?: string
  address?: string
}

export interface WorktreeRow {
  worktreeId?: string
  bot?: string
  botHome?: boolean
  path?: string
  agents?: WorktreeAgentRow[]
}

export interface WorktreePsResult {
  worktrees?: WorktreeRow[]
}

export interface OrcaCli {
  run<T = unknown>(args: string[], environment?: string): Promise<CliResult<T>>
  botList(
    environment?: string
  ): Promise<CliResult<{ bots: BotListRow[]; unreachable?: Array<{ name: string }> }>>
  botChats(
    bot: string,
    all?: boolean,
    environment?: string
  ): Promise<CliResult<{ bot: string; chats: BotChatRow[] }>>
  botChatsOpen(
    chatId: string,
    bot: string,
    environment?: string,
    options?: BotChatsOpenOptions
  ): Promise<CliResult<BotChatsOpenResult>>
  botItemList(
    bot: string,
    status?: string,
    environment?: string
  ): Promise<CliResult<BotItemListResult>>
  botItemShow(
    number: number | string,
    environment?: string
  ): Promise<CliResult<BotItemShowResult>>
  worktreePs(environment?: string): Promise<CliResult<WorktreePsResult>>
  agentSend(input: AgentSendInput): Promise<CliResult<unknown>>
  orchestrationSend(input: OrchestrationSendInput): Promise<CliResult<unknown>>
  pluginList(environment?: string): Promise<CliResult<unknown>>
  pluginOpen(
    pluginKey: string,
    panel?: string,
    environment?: string
  ): Promise<CliResult<unknown>>
}

export interface CreateOrcaCliOptions {
  env?: NodeJS.ProcessEnv
  binary?: OrcaBinary | string | null
  timeoutMs?: number
  limit?: number
  limiter?: LimiterLike
  maxBuffer?: number
  runner?: <T>(args: string[], options: RunCliOptions) => Promise<CliResult<T>>
}

function sessionIdArg(sessionId: string): string {
  const trimmed = String(sessionId ?? '').trim()
  if (!trimmed) return ''
  return trimmed.startsWith('orca_session_id:') ? trimmed : `orca_session_id:${trimmed}`
}

export function createOrcaCli(options: CreateOrcaCliOptions = {}): OrcaCli {
  const limiter = options.limiter ?? new Semaphore(options.limit ?? DEFAULT_CLI_CONCURRENCY)
  const base: RunCliOptions = {
    env: options.env,
    binary: options.binary,
    timeoutMs: options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    limiter,
    maxBuffer: options.maxBuffer
  }
  const run = <T = unknown>(args: string[], environment?: string): Promise<CliResult<T>> => {
    const applied = applyEnvironmentArgs(args, environment)
    if (!applied.ok) return Promise.resolve({ ok: false, error: applied.error })
    if (options.runner) return options.runner<T>(applied.args, base)
    return runCli<T>(applied.args, base)
  }

  return {
    run,
    botList: (environment) =>
      run<{ bots: BotListRow[]; unreachable?: Array<{ name: string }> }>(
        ['bot', 'list', '--json'],
        environment
      ),
    botChats: (bot, all = false, environment) =>
      run<{ bot: string; chats: BotChatRow[] }>([
        'bot',
        'chats',
        '--bot',
        bot,
        ...(all ? ['--all'] : []),
        '--json'
      ], environment),
    botChatsOpen: (chatId, bot, environment, options) =>
      run<BotChatsOpenResult>(
        [
          'bot',
          'chats',
          'open',
          chatId,
          '--bot',
          bot,
          ...(options?.focus === false ? [] : ['--focus']),
          '--json'
        ],
        environment
      ),
    botItemList: (bot, status, environment) =>
      run<BotItemListResult>([
        'bot',
        'item',
        'list',
        '--bot',
        bot,
        ...(status ? ['--status', status] : []),
        '--json'
      ], environment),
    botItemShow: (number, environment) =>
      run<BotItemShowResult>(['bot', 'item', 'show', String(number), '--json'], environment),
    worktreePs: (environment) =>
      run<WorktreePsResult>(['worktree', 'ps', '--json'], environment),
    agentSend: ({ sessionId, text, environment }) =>
      run<unknown>([
        'agent',
        'send',
        '--id',
        sessionIdArg(sessionId),
        '--text',
        text,
        '--json'
      ], environment),
    orchestrationSend: ({ from, to, type, item, subject, body, environment }) =>
      run<unknown>([
        'orchestration',
        'send',
        '--from',
        from,
        '--to',
        to,
        '--type',
        type,
        ...(item !== undefined ? ['--item', String(item)] : []),
        '--subject',
        subject,
        '--body',
        body,
        '--json'
      ], environment),
    pluginList: (environment) => run<unknown>(['plugin', 'list', '--json'], environment),
    pluginOpen: (pluginKey, panel, environment) =>
      run<unknown>([
        'plugin',
        'open',
        pluginKey,
        ...(panel ? ['--panel', panel] : []),
        '--json'
      ], environment)
  }
}

