import { execFile, spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

export const HELPER_DIR_NAME = 'quiet-hub'
export const HELPER_CACHE_DIR_NAME = 'orca-quiet-hub-cache'
export const HELPER_FILE_PREFIX = 'tab-focus-helper-'
export const HELPER_SOURCE_RELATIVE = path.join('native', 'tab-focus-helper.cs')
export const HELPER_HASH_LENGTH = 12
export const DEFAULT_PING_TIMEOUT_MS = 1500
export const DEFAULT_LIST_TIMEOUT_MS = 1500
export const DEFAULT_FOCUS_TIMEOUT_MS = 1200
export const REQUEST_OVERHEAD_MS = 1000
export const COMPILE_TIMEOUT_MS = 20_000

const ZH_STATUS_PREFIXES = ['工作中', '需要你', '已完成', '待处理', '进行中'] as const
const EN_STATUS_PREFIXES = ['Working', 'Needs you', 'Done', 'Completed'] as const
const OUTER_TITLE_MARKERS = [
  ' 关闭选项卡',
  ' Close tab',
  ', 支线聊天',
  '，支线聊天',
  '支线聊天：',
  '支线聊天:',
  ', Side chat',
  '，Side chat',
  'Side chat:',
  'Side chat：'
] as const

export interface TabCandidate {
  name: string
  closeName: string
  title: string
  outerTitle: string
  normalizedTitle: string
  isHome: boolean
  offscreen: boolean
}

export interface TabMatchRequest {
  title?: string | null
  isHome?: boolean
  excludeTitles?: readonly string[] | null
}

export interface TabMatchResult {
  match: TabCandidate | null
  duplicateCount: number
  matchKind: 'home' | 'exact' | 'normalized' | ''
}

export interface TabListResult {
  ok: boolean
  tabs: TabCandidate[]
  source?: string
  reason?: string
}

export interface FocusTabRequest {
  title: string
  isHome: boolean
  timeoutMs?: number
  excludeTitles?: readonly string[]
  fresh?: boolean
}

export interface FocusTabResult {
  ok: boolean
  matched?: boolean
  invoked?: boolean
  duplicateCount?: number
  title?: string
  isHome?: boolean
  matchKind?: string
  source?: string
  reason?: string
  error?: string
}

export interface TabFocusBridgeLike {
  listTabs(timeoutMs?: number): Promise<TabListResult | null>
  focusTab(request: FocusTabRequest): Promise<FocusTabResult | null>
  dispose(): void
  disableAndCleanup?(): Promise<void> | void
}

export interface HelperSpawnOptions {
  windowsHide: boolean
  stdio: ['pipe', 'pipe', 'pipe']
  env: NodeJS.ProcessEnv
}

export type HelperSpawn = (
  file: string,
  args: readonly string[],
  options: HelperSpawnOptions
) => ChildProcessWithoutNullStreams

export interface CompileOutcome {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  error?: string
}

export type CompileRunner = (
  file: string,
  args: readonly string[],
  options: { windowsHide: boolean; timeoutMs: number }
) => Promise<CompileOutcome>

export interface TabFocusBridgeOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  sourcePath?: string
  helperDir?: string
  cscPath?: string | null
  spawn?: HelperSpawn
  runCompiler?: CompileRunner
  requestOverheadMs?: number
  log?: (message: string) => void
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function stripStatusPrefixes(input: string): string {
  let value = String(input ?? '').trim()
  for (let round = 0; round < 4; round += 1) {
    let changed = false
    for (const prefix of ZH_STATUS_PREFIXES) {
      if (!value.startsWith(prefix)) continue
      const rest = value.slice(prefix.length)
      if (!rest || /^\s/.test(rest)) {
        value = rest.trimStart()
        changed = true
        break
      }
    }
    if (changed) continue
    const lower = value.toLowerCase()
    for (const prefix of EN_STATUS_PREFIXES) {
      if (!lower.startsWith(prefix.toLowerCase())) continue
      const rest = value.slice(prefix.length)
      if (!rest || /^\s/.test(rest)) {
        value = rest.trimStart()
        changed = true
        break
      }
    }
    if (!changed) break
  }
  return value
}

export function normalizeTabTitle(raw: string): string {
  let value = String(raw ?? '').trim()
  if (!value) return ''
  const zhIndex = value.indexOf(' 关闭选项卡')
  const enIndex = value.toLowerCase().indexOf(' close tab')
  const cuts = [zhIndex, enIndex].filter((index) => index >= 0)
  if (cuts.length) value = value.slice(0, Math.min(...cuts))
  return stripStatusPrefixes(value.trim()).trim()
}

export function isCloseButtonName(name: string): boolean {
  const text = String(name ?? '').trim()
  if (!text) return false
  if (text.startsWith('关闭选项卡')) return true
  if (text.toLowerCase().startsWith('close tab')) {
    return text.length === 9 || /\s/.test(text.charAt(9))
  }
  return false
}

export function isBrowserTabName(name: string): boolean {
  const text = String(name ?? '').trim()
  if (!text) return false
  let rest = ''
  if (text.toLowerCase().startsWith('browser')) rest = text.slice(7)
  else if (text.startsWith('浏览器')) rest = text.slice(3)
  else return false
  rest = rest.trimStart().replace(/^[,，:：]\s*/, '')
  return rest.startsWith('关闭选项卡') || rest.toLowerCase().startsWith('close tab')
}

export function extractCloseTitle(closeName: string): string {
  const text = String(closeName ?? '').trim()
  if (text.startsWith('关闭选项卡')) return text.slice(5).trim()
  if (text.toLowerCase().startsWith('close tab')) {
    if (text.length === 9 || /\s/.test(text.charAt(9))) return text.slice(9).trim()
  }
  return ''
}

export function isHomeTabName(name: string, hasCloseButton: boolean): boolean {
  if (hasCloseButton) return false
  const text = String(name ?? '').trim()
  if (!text) return false
  if (text.includes('支线聊天') || text.toLowerCase().includes('side chat')) return false
  if (text.includes('关闭选项卡') || text.toLowerCase().includes('close tab')) return false
  if (text === '主聊天') return true
  if (text.startsWith('主聊天') && text.length > 3) {
    const next = text.charAt(3)
    if (next === ',' || next === '，' || next === ':' || next === '：') return true
  }
  const lower = text.toLowerCase()
  if (lower === 'home') return true
  if (lower.startsWith('home') && text.length > 4) {
    const next = text.charAt(4)
    if (next === ',' || next === '，' || next === ':' || next === '：' || /\s/.test(next)) return true
  }
  return false
}

export function deriveOuterTitle(name: string): string {
  let value = String(name ?? '').trim()
  const lower = value.toLowerCase()
  let cut = -1
  for (const marker of OUTER_TITLE_MARKERS) {
    const found = lower.indexOf(marker.toLowerCase())
    if (found >= 0 && (cut < 0 || found < cut)) cut = found
  }
  if (cut >= 0) value = value.slice(0, cut)
  value = value.trimEnd().replace(/[,，]+$/g, '').trimEnd()
  return stripStatusPrefixes(value.trim()).trim()
}

export function classifyTabNode(raw: unknown): TabCandidate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const localized = textOf(record.localizedControlType)
  if (localized && localized.toLowerCase() !== 'sortable') return null
  const controlType = textOf(record.controlType)
  if (controlType && controlType.toLowerCase() !== 'button') return null
  const name = textOf(record.name).trim()
  const closeName = (textOf(record.closeName) || textOf(record.closeLabel)).trim()
  if (!name || isCloseButtonName(name)) return null
  if (isBrowserTabName(name) || isBrowserTabName(closeName)) return null
  const hasClose = closeName.length > 0
  const offscreen = record.offscreen === true || record.isOffscreen === true
  if (isHomeTabName(name, hasClose)) {
    return {
      name,
      closeName,
      title: '主聊天',
      outerTitle: '主聊天',
      normalizedTitle: '主聊天',
      isHome: true,
      offscreen
    }
  }
  const closeTitle = extractCloseTitle(closeName)
  const outerTitle = deriveOuterTitle(name)
  const title = closeTitle || outerTitle
  if (!title) return null
  return {
    name,
    closeName,
    title,
    outerTitle,
    normalizedTitle: normalizeTabTitle(title),
    isHome: false,
    offscreen
  }
}

export function parseTabCandidates(raw: unknown): TabCandidate[] {
  let items: unknown[] = []
  if (Array.isArray(raw)) items = raw
  else if (raw && typeof raw === 'object' && Array.isArray((raw as { tabs?: unknown }).tabs)) {
    items = (raw as { tabs: unknown[] }).tabs
  }
  const result: TabCandidate[] = []
  for (const item of items) {
    const candidate = classifyTabNode(item)
    if (candidate) result.push(candidate)
  }
  return result
}

function isExcludedTab(tab: TabCandidate, excludes: readonly string[]): boolean {
  if (!excludes.length) return false
  for (const excluded of excludes) {
    if (excluded === tab.normalizedTitle) return true
    if (tab.isHome && (excluded === '主聊天' || excluded.toLowerCase() === 'home')) return true
  }
  return false
}

export function selectMatchingTab(
  candidates: readonly TabCandidate[],
  request: TabMatchRequest
): TabMatchResult {
  const rawTitle = String(request.title ?? '').trim()
  const normalizedRequest = normalizeTabTitle(rawTitle)
  const isHome = request.isHome === true
  const excludes: string[] = []
  for (const entry of request.excludeTitles ?? []) {
    const normalized = normalizeTabTitle(String(entry ?? ''))
    if (normalized) excludes.push(normalized)
  }
  const exactTitle: TabCandidate[] = []
  const exactOuter: TabCandidate[] = []
  const normalizedMatches: TabCandidate[] = []
  for (const tab of candidates ?? []) {
    if (!tab || tab.isHome !== isHome) continue
    if (isExcludedTab(tab, excludes)) continue
    if (isHome) {
      exactTitle.push(tab)
      continue
    }
    if (rawTitle && tab.title === rawTitle) {
      exactTitle.push(tab)
      continue
    }
    if (rawTitle && tab.outerTitle === rawTitle) {
      exactOuter.push(tab)
      continue
    }
    if (
      normalizedRequest &&
      (tab.normalizedTitle === normalizedRequest ||
        normalizeTabTitle(tab.outerTitle) === normalizedRequest)
    ) {
      normalizedMatches.push(tab)
    }
  }
  if (exactTitle.length) {
    return {
      match: exactTitle[0],
      duplicateCount: exactTitle.length,
      matchKind: isHome ? 'home' : 'exact'
    }
  }
  if (exactOuter.length) {
    return { match: exactOuter[0], duplicateCount: exactOuter.length, matchKind: 'exact' }
  }
  if (normalizedMatches.length) {
    return {
      match: normalizedMatches[0],
      duplicateCount: normalizedMatches.length,
      matchKind: 'normalized'
    }
  }
  return { match: null, duplicateCount: 0, matchKind: '' }
}

export function tabSignature(tabs: readonly TabCandidate[]): string {
  const parts = tabs.map((tab) => `${tab.isHome ? 'h' : 's'}:${tab.title}`)
  return `${tabs.length}|${parts.join('\u0001')}`
}

export function helperSourceHash(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, HELPER_HASH_LENGTH)
}

export function resolveHelperSourcePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.MY_HUB_TAB_HELPER_SOURCE === 'string' ? env.MY_HUB_TAB_HELPER_SOURCE.trim() : ''
  if (override) return override
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '..', HELPER_SOURCE_RELATIVE)
}

export function resolveLegacyHelperDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const local = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : ''
  if (!local) return null
  return path.join(local, HELPER_DIR_NAME)
}

export function resolveHelperDir(env: NodeJS.ProcessEnv = process.env): string {
  for (const key of ['ORCA_PLUGIN_CACHE_DIR', 'ORCA_PLUGIN_DATA_DIR', 'ORCA_PLUGIN_STORAGE_DIR'] as const) {
    const pluginDir = typeof env[key] === 'string' ? env[key]!.trim() : ''
    if (pluginDir) return path.join(pluginDir, HELPER_DIR_NAME)
  }
  return path.join(os.tmpdir(), HELPER_CACHE_DIR_NAME)
}

const HELPER_BINARY_PATTERN = new RegExp(
  `^${HELPER_FILE_PREFIX}[0-9a-f]{${HELPER_HASH_LENGTH}}\\.exe(?:\\.\\d+\\.tmp)?$`,
  'i'
)

export function cleanupHelperBinariesInDir(
  dir: string,
  log?: (message: string) => void
): number {
  if (!dir) return 0
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!HELPER_BINARY_PATTERN.test(name)) continue
    try {
      fs.rmSync(path.join(dir, name), { force: true })
      removed += 1
    } catch (error) {
      log?.(
        `my-hub tab helper cleanup failed (${name}): ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return removed
}

export function cleanupCompiledHelpers(options: {
  env?: NodeJS.ProcessEnv
  helperDir?: string
  includeLegacyDir?: boolean
  log?: (message: string) => void
} = {}): number {
  const env = options.env ?? process.env
  const targetDir = options.helperDir ?? resolveHelperDir(env)
  let removed = cleanupHelperBinariesInDir(targetDir, options.log)
  if (options.includeLegacyDir !== false) {
    const legacyDir = resolveLegacyHelperDir(env)
    if (legacyDir && path.resolve(legacyDir).toLowerCase() !== path.resolve(targetDir).toLowerCase()) {
      removed += cleanupHelperBinariesInDir(legacyDir, options.log)
    }
  }
  return removed
}

export function resolveCscPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const systemRoot = textOf(env.SystemRoot) || textOf(env.WINDIR) || 'C:\\Windows'
  const candidates = [
    path.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ]
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
    }
  }
  return null
}

export function buildCompileArgs(sourcePath: string, outPath: string, cscPath: string): string[] {
  const wpfDir = path.join(path.dirname(cscPath), 'WPF')
  return [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    `/out:${outPath}`,
    `/r:${path.join(wpfDir, 'UIAutomationClient.dll')}`,
    `/r:${path.join(wpfDir, 'UIAutomationTypes.dll')}`,
    `/r:${path.join(wpfDir, 'WindowsBase.dll')}`,
    sourcePath
  ]
}

const defaultSpawn: HelperSpawn = (file, args, options) =>
  spawn(file, [...args], {
    windowsHide: options.windowsHide,
    stdio: options.stdio,
    env: options.env
  }) as ChildProcessWithoutNullStreams

const defaultCompileRunner: CompileRunner = (file, args, options) =>
  new Promise((resolve) => {
    try {
      execFile(
        file,
        [...args],
        { windowsHide: options.windowsHide, timeout: options.timeoutMs },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ ok: true, code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
            return
          }
          const code = typeof (error as { code?: unknown }).code === 'number'
            ? ((error as { code: number }).code)
            : null
          resolve({
            ok: false,
            code,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            error: error.message
          })
        }
      )
    } catch (error) {
      resolve({
        ok: false,
        code: null,
        stdout: '',
        stderr: '',
        error: error instanceof Error ? error.message : String(error)
      })
    }
  })

class HelperRequestError extends Error {
  readonly retryable: boolean

  constructor(message: string, retryable: boolean) {
    super(message)
    this.retryable = retryable
  }
}

interface PendingRequest {
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

export class TabFocusBridge implements TabFocusBridgeLike {
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly sourcePath: string
  private readonly helperDir: string
  private readonly cscPath: string | null
  private readonly spawnFn: HelperSpawn
  private readonly compileRunner: CompileRunner
  private readonly requestOverheadMs: number
  private readonly log: (message: string) => void

  private helperPath: string | null = null
  private ensurePromise: Promise<string | null> | null = null
  private compileFailureLogged = false

  private child: ChildProcessWithoutNullStreams | null = null
  private starting: Promise<ChildProcessWithoutNullStreams | null> | null = null
  private readonly pending = new Map<string, PendingRequest>()
  private stdoutBuffer = ''
  private stderrTail = ''
  private sequence = 0
  private disposed = false
  private exitHook: (() => void) | null = null

  constructor(options: TabFocusBridgeOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.sourcePath = options.sourcePath ?? resolveHelperSourcePath(this.env)
    this.helperDir = options.helperDir ?? resolveHelperDir(this.env)
    this.cscPath = options.cscPath !== undefined ? options.cscPath : resolveCscPath(this.env)
    this.spawnFn = options.spawn ?? defaultSpawn
    this.compileRunner = options.runCompiler ?? defaultCompileRunner
    this.requestOverheadMs = options.requestOverheadMs ?? REQUEST_OVERHEAD_MS
    this.log = options.log ?? (() => undefined)
  }

  get supported(): boolean {
    return this.platform === 'win32'
  }

  private logFailureOnce(message: string): void {
    if (this.compileFailureLogged) return
    this.compileFailureLogged = true
    this.log(message)
  }

  ensureHelper(): Promise<string | null> {
    if (!this.supported || this.disposed) return Promise.resolve(null)
    if (this.helperPath) return Promise.resolve(this.helperPath)
    if (this.ensurePromise) return this.ensurePromise
    const promise = this.prepareHelper().then(
      (result) => {
        if (result) this.helperPath = result
        return result
      },
      (error) => {
        this.logFailureOnce(`my-hub tab helper prepare failed: ${error instanceof Error ? error.message : String(error)}`)
        return null
      }
    )
    this.ensurePromise = promise
    void promise.then(
      () => {
        if (this.ensurePromise === promise) this.ensurePromise = null
      },
      () => {
        if (this.ensurePromise === promise) this.ensurePromise = null
      }
    )
    return promise
  }

  private async prepareHelper(): Promise<string | null> {
    let source: Buffer
    try {
      source = fs.readFileSync(this.sourcePath)
    } catch (error) {
      this.logFailureOnce(`my-hub tab helper source missing: ${this.sourcePath}`)
      return null
    }
    const hash = helperSourceHash(source)
    const targetName = `${HELPER_FILE_PREFIX}${hash}.exe`
    const targetPath = path.join(this.helperDir, targetName)
    fs.mkdirSync(this.helperDir, { recursive: true })
    this.cleanupStaleHelpers(targetName)
    try {
      const stat = fs.statSync(targetPath)
      if (stat.isFile() && stat.size > 0) return targetPath
    } catch {
    }
    if (!this.cscPath) {
      this.logFailureOnce('my-hub tab helper unavailable: csc.exe not found')
      return null
    }
    const tempPath = `${targetPath}.${process.pid}.tmp`
    const args = buildCompileArgs(this.sourcePath, tempPath, this.cscPath)
    const outcome = await this.compileRunner(this.cscPath, args, {
      windowsHide: true,
      timeoutMs: COMPILE_TIMEOUT_MS
    })
    if (this.disposed) {
      try {
        fs.rmSync(tempPath, { force: true })
      } catch {
      }
      return null
    }
    if (!outcome.ok) {
      try {
        fs.rmSync(tempPath, { force: true })
      } catch {
      }
      this.logFailureOnce(
        `my-hub tab helper compile failed: ${(outcome.stderr || outcome.error || '').trim().slice(0, 400)}`
      )
      return null
    }
    try {
      const stat = fs.statSync(tempPath)
      if (!stat.isFile() || stat.size <= 0) return null
      fs.renameSync(tempPath, targetPath)
      this.log(`my-hub tab helper compiled: ${targetName}`)
      return targetPath
    } catch (error) {
      try {
        fs.rmSync(tempPath, { force: true })
      } catch {
      }
      try {
        const existing = fs.statSync(targetPath)
        if (existing.isFile() && existing.size > 0) return targetPath
      } catch {
      }
      this.logFailureOnce(`my-hub tab helper compile output invalid: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  private cleanupStaleHelpers(keepName: string): void {
    let names: string[]
    try {
      names = fs.readdirSync(this.helperDir)
    } catch {
      return
    }
    const pattern = new RegExp(`^${HELPER_FILE_PREFIX}[0-9a-f]{${HELPER_HASH_LENGTH}}\\.exe$`, 'i')
    for (const name of names) {
      if (name === keepName || !pattern.test(name)) continue
      try {
        fs.rmSync(path.join(this.helperDir, name), { force: true })
      } catch {
      }
    }
  }

  private ensureChild(): Promise<ChildProcessWithoutNullStreams | null> {
    if (this.disposed) return Promise.resolve(null)
    if (this.child) return Promise.resolve(this.child)
    if (this.starting) return this.starting
    const start = (async (): Promise<ChildProcessWithoutNullStreams | null> => {
      const exe = await this.ensureHelper()
      if (!exe || this.disposed) return null
      if (this.child) return this.child
      try {
        const child = this.spawnFn(exe, [], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, ...this.env }
        })
        this.attachChild(child)
        return child
      } catch (error) {
        this.log(`my-hub tab helper spawn failed: ${error instanceof Error ? error.message : String(error)}`)
        return null
      }
    })()
    this.starting = start
    const clear = (): void => {
      if (this.starting === start) this.starting = null
    }
    void start.then(clear, clear)
    return start
  }

  private attachChild(child: ChildProcessWithoutNullStreams): void {
    this.child = child
    this.stdoutBuffer = ''
    this.stderrTail = ''
    try {
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
    } catch {
    }
    child.stdout.on('data', (chunk: unknown) => this.handleStdout(child, String(chunk)))
    child.stderr.on('data', (chunk: unknown) => {
      if (this.child !== child) return
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-2000)
    })
    child.stdout.on('error', () => undefined)
    child.stderr.on('error', () => undefined)
    child.stdin.on('error', () => this.handleChildGone(child))
    child.on('error', (error: unknown) => {
      if (this.child === child) {
        this.log(`my-hub tab helper error: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.handleChildGone(child)
    })
    child.on('exit', () => this.handleChildGone(child))
    child.on('close', () => this.handleChildGone(child))
    try {
      child.unref?.()
    } catch {
    }
    this.installExitHook()
  }

  private installExitHook(): void {
    if (this.exitHook) return
    const hook = (): void => {
      try {
        this.child?.stdin?.end()
      } catch {
      }
    }
    this.exitHook = hook
    process.once('exit', hook)
    process.once('beforeExit', hook)
  }

  private removeExitHook(): void {
    const hook = this.exitHook
    if (!hook) return
    this.exitHook = null
    process.removeListener('exit', hook)
    process.removeListener('beforeExit', hook)
  }

  private handleChildGone(child: ChildProcessWithoutNullStreams): void {
    if (this.child === child) {
      this.child = null
      this.stdoutBuffer = ''
    }
    if (!this.pending.size) return
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      entry.reject(new HelperRequestError('helper_exited', true))
    }
  }

  private handleStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.child !== child) return
    this.stdoutBuffer += chunk
    if (this.stdoutBuffer.length > 4 * 1024 * 1024) this.stdoutBuffer = ''
    let newline = this.stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
      newline = this.stdoutBuffer.indexOf('\n')
      if (!line) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const record = parsed as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id : ''
      if (!id) continue
      const pending = this.pending.get(id)
      if (!pending) continue
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.resolve(record)
    }
  }

  private sendLine(
    child: ChildProcessWithoutNullStreams,
    id: string,
    line: string,
    timeoutMs: number
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (!child.stdin) {
        reject(new HelperRequestError('stdin_unavailable', true))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (this.child === child) {
          this.child = null
          this.stdoutBuffer = ''
          try {
            child.kill()
          } catch {
          }
        }
        reject(new HelperRequestError('timeout', false))
      }, Math.max(50, timeoutMs))
      this.pending.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(line, 'utf8')
      } catch {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new HelperRequestError('write_failed', true))
      }
    })
  }

  private async request(
    payload: Record<string, unknown>,
    timeoutMs: number
  ): Promise<Record<string, unknown> | null> {
    if (!this.supported || this.disposed) return null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const child = await this.ensureChild()
      if (!child) return null
      const id = `r${++this.sequence}${attempt > 0 ? 'x' : ''}`
      const line = `${JSON.stringify({ ...payload, id })}\n`
      try {
        return await this.sendLine(child, id, line, timeoutMs)
      } catch (error) {
        const retryable = error instanceof HelperRequestError && error.retryable
        if (retryable && attempt === 0 && !this.disposed) continue
        return null
      }
    }
    return null
  }

  async ping(timeoutMs = DEFAULT_PING_TIMEOUT_MS): Promise<boolean> {
    const response = await this.request({ action: 'ping' }, timeoutMs)
    return Boolean(response && response.ok === true && response.pong === true)
  }

  async listTabs(timeoutMs = DEFAULT_LIST_TIMEOUT_MS): Promise<TabListResult | null> {
    const response = await this.request({ action: 'list_tabs' }, timeoutMs)
    if (!response) return null
    if (response.ok !== true) {
      return { ok: false, tabs: [], reason: textOf(response.reason) || 'list_failed' }
    }
    return {
      ok: true,
      tabs: parseTabCandidates(response.tabs),
      source: textOf(response.source)
    }
  }

  async focusTab(request: FocusTabRequest): Promise<FocusTabResult | null> {
    const pollTimeout = Math.min(15_000, Math.max(0, Math.round(Number(request.timeoutMs ?? DEFAULT_FOCUS_TIMEOUT_MS) || 0)))
    const payload: Record<string, unknown> = {
      action: 'focus_tab',
      title: String(request.title ?? ''),
      isHome: request.isHome === true,
      timeoutMs: pollTimeout
    }
    if (Array.isArray(request.excludeTitles) && request.excludeTitles.length) {
      payload.excludeTitles = request.excludeTitles.map((entry) => String(entry))
    }
    if (request.fresh === true) payload.fresh = true
    const response = await this.request(payload, pollTimeout + this.requestOverheadMs)
    if (!response) return null
    if (response.ok !== true) {
      return {
        ok: false,
        reason: textOf(response.reason) || 'focus_failed',
        error: textOf(response.error),
        source: textOf(response.source)
      }
    }
    return {
      ok: true,
      matched: response.matched === true,
      invoked: response.invoked === true,
      duplicateCount: typeof response.duplicateCount === 'number' ? response.duplicateCount : 0,
      title: textOf(response.title),
      isHome: response.isHome === true,
      matchKind: textOf(response.matchKind),
      source: textOf(response.source)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.removeExitHook()
    const child = this.child
    this.child = null
    this.stdoutBuffer = ''
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      entry.reject(new HelperRequestError('disposed', false))
    }
    if (!child) return
    try {
      child.stdin?.end()
    } catch {
    }
    const killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill()
      } catch {
      }
    }, 500)
    killTimer.unref?.()
  }

  async disableAndCleanup(): Promise<void> {
    const child = this.child
    this.dispose()
    this.helperPath = null
    if (child && child.exitCode === null) {
      const exited = new Promise<void>((resolve) => {
        let done = false
        const finish = (): void => {
          if (done) return
          done = true
          resolve()
        }
        try {
          child.once('exit', finish)
          child.once('close', finish)
          child.kill()
        } catch {
          finish()
        }
        const timer = setTimeout(finish, 300)
        timer.unref?.()
      })
      await exited
    }
    cleanupCompiledHelpers({
      env: this.env,
      helperDir: this.helperDir,
      log: this.log
    })
  }
}

export function createTabFocusBridge(options: TabFocusBridgeOptions = {}): TabFocusBridge | null {
  const bridge = new TabFocusBridge(options)
  return bridge.supported ? bridge : null
}
