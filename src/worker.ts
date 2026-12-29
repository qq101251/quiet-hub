import type { OrcaWorkerApi } from 'orca/worker'
import {
  applyPinnedOrder,
  type AnswerInput,
  type AnswerResult,
  type HubChat,
  type HubPrefs,
  type HubSnapshot,
  type HubStats,
  type JumpInput,
  type JumpResult,
  type NeedsYouItem,
  type ThemeOverride,
  type TimeWindow
} from './protocol.ts'

export { applyPinnedOrder }
import {
  createOrcaCli,
  detectTargetEnvironment,
  isValidEnvironmentName,
  type BotListRow,
  type OrcaCli,
  type WorktreePsResult
} from './cli.ts'
import { AvatarResolver, resolveAvatarRefs } from './avatars.ts'
import {
  buildLanIndexData,
  loadLanConfig,
  startLanIndexServer,
  type LanConfig,
  type LanIndexServerHandle
} from './lan-sync.ts'
import {
  HubDataLoader,
  clearRemoteIndexCache,
  computeChatState,
  initialFirstSeenAt,
  isChatUnread,
  normalizeEventId,
  resolveDefaultDataPaths,
  truncateText,
  type HubBaseData
} from './session-db.ts'
import {
  TabFocusBridge,
  cleanupCompiledHelpers,
  tabSignature,
  type FocusTabRequest,
  type FocusTabResult,
  type TabFocusBridgeLike
} from './tab-focus-bridge.ts'

export const POST_BUDGET_BYTES = 220 * 1024
export const RESPONSE_BUDGET_BYTES = 900 * 1024
export const PENDING_ANSWER_TTL_MS = 90_000
export const BASE_TTL_MS = 1200
export const EVENT_DEBOUNCE_MS = 350
export const WORKTREE_INDEX_TTL_MS = 5000
export const TAB_SYNC_WAIT_MS = 1000
export const TAB_SYNC_POLL_MS = 60
export const TAB_SYNC_MIN_SETTLE_MS = 100
export const TAB_FOCUS_FIRST_TIMEOUT_MS = 1200
export const TAB_FOCUS_RETRY_TIMEOUT_MS = 1500
export const TAB_LIST_TIMEOUT_MS = 1500

export interface TabFocusTiming {
  syncWaitMs?: number
  syncPollMs?: number
  syncMinSettleMs?: number
  firstTimeoutMs?: number
  retryTimeoutMs?: number
  listTimeoutMs?: number
}

const STORAGE_KEYS = {
  prefs: 'hub.prefs.v1',
  firstSeen: 'hub.firstSeen.v1',
  pending: 'hub.pendingAnswered.v1',
  activeChatId: 'hub.activeChatId.v1'
} as const

const TIME_WINDOWS: readonly TimeWindow[] = ['24h', 'today', '3d', '7d']
const THEME_OVERRIDES: readonly ThemeOverride[] = ['auto', 'light', 'dark']

interface BaseWithAvatars extends HubBaseData {
  avatars: Record<string, string>
}

export interface WorktreeIndex {
  botWorkspaces: Map<string, string>
  chatPaneKeys: Map<string, string>
}

export function buildWorktreeIndex(result: WorktreePsResult | null | undefined): WorktreeIndex {
  const botWorkspaces = new Map<string, string>()
  const chatPaneKeys = new Map<string, string>()
  const rows = Array.isArray(result?.worktrees) ? result!.worktrees! : []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const worktreeId = typeof row.worktreeId === 'string' ? row.worktreeId.trim() : ''
    const bot = typeof row.bot === 'string' ? row.bot.trim() : ''
    if (worktreeId && bot) {
      const existing = botWorkspaces.get(bot)
      if (row.botHome || !existing) botWorkspaces.set(bot, worktreeId)
    }
    const agents = Array.isArray(row.agents) ? row.agents : []
    for (const agent of agents) {
      if (!agent || typeof agent !== 'object') continue
      const paneKey = typeof agent.paneKey === 'string' ? agent.paneKey.trim() : ''
      let sessionId = typeof agent.orcaSessionId === 'string' ? agent.orcaSessionId.trim() : ''
      if (!sessionId && typeof agent.address === 'string') {
        sessionId = agent.address.startsWith('orca_session_id:')
          ? agent.address.slice('orca_session_id:'.length).trim()
          : ''
      }
      if (paneKey && sessionId) chatPaneKeys.set(sessionId, paneKey)
    }
  }
  return { botWorkspaces, chatPaneKeys }
}

export interface HubWorkerDeps {
  cli?: OrcaCli
  loader?: HubDataLoader
  avatars?: AvatarResolver
  now?: () => number
  env?: NodeJS.ProcessEnv
  scanLimit?: number
  lanConfig?: LanConfig | null
  tabFocusBridge?: TabFocusBridgeLike | null
  tabFocusTiming?: TabFocusTiming
}

let runtimeDeps: HubWorkerDeps = {}
let activeRuntime: HubRuntime | null = null

export function __setWorkerDeps(deps: HubWorkerDeps | null): void {
  runtimeDeps = deps ?? {}
}

function isTimeWindow(value: unknown): value is TimeWindow {
  return typeof value === 'string' && (TIME_WINDOWS as readonly string[]).includes(value)
}

function isThemeOverride(value: unknown): value is ThemeOverride {
  return typeof value === 'string' && (THEME_OVERRIDES as readonly string[]).includes(value)
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function normalizeTimestampRecord(value: unknown): Record<string, number> {
  const result: Record<string, number> = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'number' && Number.isFinite(entry)) result[key] = entry
  }
  return result
}

function normalizePrefs(raw: unknown, fallbackTheme: ThemeOverride): HubPrefs {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    pinnedIds: normalizeStringArray(record.pinnedIds),
    hiddenIds: normalizeStringArray(record.hiddenIds),
    collapsedBots: normalizeStringArray(record.collapsedBots),
    readAtByChat: normalizeTimestampRecord(record.readAtByChat),
    timeWindow: isTimeWindow(record.timeWindow) ? record.timeWindow : '24h',
    themeOverride: isThemeOverride(record.themeOverride) ? record.themeOverride : fallbackTheme
  }
}

function normalizePollInterval(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return 8
  return Math.min(60, Math.max(3, Math.round(numeric)))
}

function clonePrefs(prefs: HubPrefs): HubPrefs {
  return {
    pinnedIds: [...prefs.pinnedIds],
    hiddenIds: [...prefs.hiddenIds],
    collapsedBots: [...prefs.collapsedBots],
    readAtByChat: { ...prefs.readAtByChat },
    timeWindow: prefs.timeWindow,
    themeOverride: prefs.themeOverride
  }
}

function isHumanOrigin(origin: HubChat['origin']): boolean {
  return origin === 'human_started' || origin === 'human_joined'
}

export interface FallbackNoiseChat {
  id: string
  title: string
  bot?: string
  isHome?: boolean
  hasNeedsYou?: boolean
}

export interface FallbackNoiseOptions {
  knownBots?: Iterable<string>
  pinnedIds?: Iterable<string>
}

const FALLBACK_RUN_TITLE = /^run\s*\d+/i
const FALLBACK_ROLE_PREFIX = /^([^:：]{1,32})\s*[:：]/

export function isLikelyFallbackNoise(
  chat: FallbackNoiseChat,
  options: FallbackNoiseOptions = {}
): boolean {
  if (!chat) return false
  const title = typeof chat.title === 'string' ? chat.title.trim() : ''
  if (chat.isHome === true || title === 'Home' || !title) return false
  if (chat.hasNeedsYou === true) return false
  if (options.pinnedIds) {
    for (const id of options.pinnedIds) {
      if (id === chat.id) return false
    }
  }
  if (FALLBACK_RUN_TITLE.test(title)) return true
  if (title.includes('巡检') || title.includes('自动保洁')) return true
  const prefixMatch = FALLBACK_ROLE_PREFIX.exec(title)
  if (prefixMatch) {
    const prefix = prefixMatch[1].trim().toLowerCase()
    if (prefix) {
      if (chat.bot && chat.bot.trim().toLowerCase() === prefix) return true
      if (options.knownBots) {
        for (const botName of options.knownBots) {
          if (typeof botName === 'string' && botName.trim().toLowerCase() === prefix) return true
        }
      }
    }
  }
  return false
}

export function byteLengthJson(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function shrinkSnapshotContent(snapshot: HubSnapshot, budgetBytes: number): HubSnapshot {
  const limits = [1200, 900, 600, 400, 250, 150, 80, 40, 0]
  for (const limit of limits) {
    const shrunk: HubSnapshot = {
      ...snapshot,
      avatars: {},
      needsYouItems: snapshot.needsYouItems.map((item) => ({
        ...item,
        comment: truncateText(item.comment, limit),
        question: limit > 0 ? truncateText(item.question, Math.max(120, limit)) : '',
        options: item.options.map((option) => ({
          label: truncateText(option.label, Math.max(80, limit)),
          detail: truncateText(option.detail, Math.max(60, limit)),
          recommended: option.recommended
        }))
      })),
      warnings: snapshot.warnings.slice(0, 6)
    }
    if (byteLengthJson(shrunk) < budgetBytes) return shrunk
  }
  const minimal: HubSnapshot = {
    ...snapshot,
    avatars: {},
    myChats: snapshot.myChats.slice(0, 80).map((chat) => ({
      ...chat,
      title: truncateText(chat.title, 80)
    })),
    noiseChats: snapshot.noiseChats.slice(0, 10),
    needsYouItems: snapshot.needsYouItems.slice(0, 20).map((item) => ({
      ...item,
      comment: '',
      question: truncateText(item.question, 120),
      options: item.options.slice(0, 8).map((option) => ({
        label: truncateText(option.label, 80),
        detail: truncateText(option.detail, 60),
        recommended: option.recommended
      }))
    })),
    warnings: snapshot.warnings.slice(0, 3)
  }
  if (byteLengthJson(minimal) < budgetBytes) return minimal
  return {
    ...minimal,
    myChats: minimal.myChats.slice(0, 20),
    noiseChats: [],
    needsYouItems: [],
    warnings: []
  }
}

export function fitSnapshotForBudget(snapshot: HubSnapshot, budgetBytes: number): HubSnapshot {
  const withoutAvatars: HubSnapshot = { ...snapshot, avatars: {} }
  if (byteLengthJson(withoutAvatars) >= budgetBytes) {
    return shrinkSnapshotContent(snapshot, budgetBytes)
  }
  const names = Object.keys(snapshot.avatars)
  if (!names.length) return withoutAvatars

  const needsYouBots = new Set(snapshot.needsYouItems.map((item) => item.bot))
  const myBots = new Set(snapshot.myChats.map((chat) => chat.bot))
  const noiseBots = new Set(snapshot.noiseChats.map((chat) => chat.bot))
  const priorityOf = (name: string): number => {
    if (needsYouBots.has(name)) return 0
    if (myBots.has(name)) return 1
    if (noiseBots.has(name)) return 2
    return 3
  }
  const ordered = names.slice().sort((left, right) => {
    const priorityDelta = priorityOf(left) - priorityOf(right)
    if (priorityDelta !== 0) return priorityDelta
    const sizeDelta =
      Buffer.byteLength(snapshot.avatars[left] ?? '', 'utf8') -
      Buffer.byteLength(snapshot.avatars[right] ?? '', 'utf8')
    if (sizeDelta !== 0) return sizeDelta
    return left.localeCompare(right)
  })

  let current = withoutAvatars
  for (const name of ordered) {
    const value = snapshot.avatars[name]
    if (!value) continue
    const candidate: HubSnapshot = {
      ...current,
      avatars: { ...current.avatars, [name]: value }
    }
    if (byteLengthJson(candidate) < budgetBytes) current = candidate
  }
  if (byteLengthJson(current) < budgetBytes) return current
  return shrinkSnapshotContent(current, budgetBytes)
}

export function snapshotDigest(snapshot: HubSnapshot): string {
  return JSON.stringify({ ...snapshot, generatedAt: 0 })
}

export interface AnswerGuardInput {
  expectedEventId?: string | null
  expectedVersion?: number | null
}

export interface LiveAnswerItem {
  status?: string | null
  eventId?: string | null
  version?: number | null
}

export interface CachedAnswerItem {
  eventId?: string | null
  version?: number | null
}

export function evaluateAnswerGuard(
  input: AnswerGuardInput,
  live: LiveAnswerItem,
  cached?: CachedAnswerItem | null
): { ok: boolean; message?: string } {
  if (live.status !== 'needs_you') {
    return { ok: false, message: '该事项已处理或状态已变更，请刷新列表' }
  }
  const expectedEventId =
    input.expectedEventId !== undefined ? input.expectedEventId : (cached?.eventId ?? null)
  const expectedVersion =
    input.expectedVersion !== undefined ? input.expectedVersion : (cached?.version ?? null)

  if (expectedEventId != null) {
    const liveEventId = normalizeEventId(live.eventId)
    const wantedEventId = normalizeEventId(expectedEventId)
    if (liveEventId !== wantedEventId) {
      return { ok: false, message: '事项内容已更新，请刷新后重新确认' }
    }
  }
  if (expectedVersion != null && (live.version ?? null) !== expectedVersion) {
    return { ok: false, message: '事项版本已更新，请刷新后重新确认' }
  }
  return { ok: true }
}

export interface StructuredAnswerMessageInput {
  number: number
  title: string
  question?: string | null
  reply: string
}

export function formatStructuredAnswerMessage(input: StructuredAnswerMessageInput): string {
  const shortTitle = truncateText(String(input.title ?? ''), 80)
  const question = typeof input.question === 'string' ? input.question.trim() : ''
  const lines = [`【通过「我的中枢」拍板回复 · 事项 #${input.number}「${shortTitle}」】`]
  if (question) lines.push(`原问题：${truncateText(question, 160)}`)
  lines.push(
    `我的决定：${String(input.reply ?? '')}`,
    '',
    '请直接按此决定继续推进，并立即将该事项状态从 Needs you 更新为 In progress（勿重复向我发问）。'
  )
  return lines.join('\n')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

class HubRuntime {
  private readonly orca: OrcaWorkerApi
  private readonly cli: OrcaCli
  private readonly loader: HubDataLoader
  private readonly avatars: AvatarResolver
  private readonly now: () => number
  private readonly env: NodeJS.ProcessEnv
  private readonly lanConfig: LanConfig | null
  private readonly tabFocusOverride: TabFocusBridgeLike | null | undefined
  private readonly tabFocusTiming: Required<TabFocusTiming>
  private tabFocusBridge: TabFocusBridgeLike | null = null
  private tabFocusResolved = false
  private tabFocusWarmed = false
  private lanServer: LanIndexServerHandle | null = null
  private remoteSshEnabled = false
  private remoteSshHost = ''
  private windowsTabFocusHelperEnabled = false

  private stateLoaded = false
  private loadingState: Promise<void> | null = null
  private prefs: HubPrefs = normalizePrefs(null, 'auto')
  private firstSeen: Record<string, number> = {}
  private pending: Record<string, number> = {}
  private activeChatId: string | null = null
  private lastOpenedWorkspaceId: string | null = null
  private jumpSeq = 0

  private targetEnvironment: string | null = null
  private lastBotRows: BotListRow[] = []
  private environmentWarning = ''
  private worktreeIndex: WorktreeIndex = {
    botWorkspaces: new Map(),
    chatPaneKeys: new Map()
  }
  private worktreeIndexAt = 0
  private worktreeIndexEnv = ''
  private worktreeIndexPromise: Promise<WorktreeIndex> | null = null
  private worktreeIndexPromiseEnv = ''

  private base: BaseWithAvatars | null = null
  private baseAt = 0
  private basePromise: Promise<BaseWithAvatars> | null = null
  private snapshot: HubSnapshot | null = null
  private deliveredDigest: string | null = null

  private pollTimer: ReturnType<typeof setInterval> | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private polling = false
  private answerChain: Promise<unknown> = Promise.resolve()
  private prefsChain: Promise<unknown> = Promise.resolve()
  private disposed = false
  private readonly disposables: Array<{ dispose(): void }> = []

  constructor(orca: OrcaWorkerApi, deps: HubWorkerDeps = {}) {
    this.orca = orca
    const env = deps.env ?? process.env
    this.env = env
    this.lanConfig = deps.lanConfig !== undefined ? deps.lanConfig : loadLanConfig(env)
    const paths = resolveDefaultDataPaths(env)
    const scanLimit = deps.scanLimit ?? 300
    this.cli = deps.cli ?? createOrcaCli({ env })
    this.loader =
      deps.loader ??
      new HubDataLoader({
        botsRoot: paths.botsRoot,
        sessionDbPath: paths.sessionDbPath,
        itemsDbPath: paths.itemsDbPath,
        limit: scanLimit,
        lanClientConfig: this.lanConfig && this.lanConfig.mode === 'client' ? this.lanConfig : null
      })
    this.avatars = deps.avatars ?? new AvatarResolver({ env })
    this.now = deps.now ?? (() => Date.now())
    this.tabFocusTiming = {
      syncWaitMs: deps.tabFocusTiming?.syncWaitMs ?? TAB_SYNC_WAIT_MS,
      syncPollMs: deps.tabFocusTiming?.syncPollMs ?? TAB_SYNC_POLL_MS,
      syncMinSettleMs: deps.tabFocusTiming?.syncMinSettleMs ?? TAB_SYNC_MIN_SETTLE_MS,
      firstTimeoutMs: deps.tabFocusTiming?.firstTimeoutMs ?? TAB_FOCUS_FIRST_TIMEOUT_MS,
      retryTimeoutMs: deps.tabFocusTiming?.retryTimeoutMs ?? TAB_FOCUS_RETRY_TIMEOUT_MS,
      listTimeoutMs: deps.tabFocusTiming?.listTimeoutMs ?? TAB_LIST_TIMEOUT_MS
    }
    this.tabFocusOverride = deps.tabFocusBridge
  }

  start(): void {
    this.registerHandlers()
    this.registerCommands()
    this.registerEvents()
    this.maybeStartLanServer()
    void this.ensureState()
      .then(() => {
        if (!this.disposed) this.restartPolling()
      })
      .catch((error) => {
        this.orca.log(`my-hub state init failed: ${errorText(error)}`)
      })
  }

  dispose(): void {
    this.disposed = true
    try {
      this.tabFocusBridge?.dispose()
    } catch {
    }
    this.stopLanServer()
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = null
    for (const disposable of this.disposables.splice(0)) {
      try {
        disposable.dispose()
      } catch {
      }
    }
  }

  private registerHandlers(): void {
    const panels = this.orca.panels
    this.disposables.push(
      panels.handle('hub.snapshot', async (input) => this.handleSnapshot(input))
    )
    this.disposables.push(panels.handle('hub.jump', async (input) => this.handleJump(input)))
    this.disposables.push(panels.handle('hub.answer', async (input) => this.handleAnswer(input)))
    this.disposables.push(
      panels.handle('hub.togglePin', async (input) => this.handleTogglePin(input))
    )
    this.disposables.push(
      panels.handle('hub.reorderPins', async (input) => this.handleReorderPins(input))
    )
    this.disposables.push(
      panels.handle('hub.toggleHide', async (input) => this.handleToggleHide(input))
    )
    this.disposables.push(
      panels.handle('hub.restoreHidden', async () => this.handleRestoreHidden())
    )
    this.disposables.push(
      panels.handle('hub.toggleBotCollapse', async (input) => this.handleToggleBotCollapse(input))
    )
    this.disposables.push(
      panels.handle('hub.setAllBotsCollapsed', async (input) =>
        this.handleSetAllBotsCollapsed(input)
      )
    )
    this.disposables.push(
      panels.handle('hub.markRead', async (input) => this.handleMarkRead(input))
    )
    this.disposables.push(
      panels.handle('hub.setTimeWindow', async (input) => this.handleSetTimeWindow(input))
    )
    this.disposables.push(
      panels.handle('hub.setTheme', async (input) => this.handleSetTheme(input))
    )
  }

  private registerCommands(): void {
    const openHandler = async (): Promise<string> => {
      try {
        const keys = await this.resolveOwnPluginKeys()
        let lastError = ''
        for (const key of keys) {
          const result = await this.cli.pluginOpen(key, 'quiet-hub')
          if (result.ok) return '已打开「QuietHub」'
          lastError = result.error?.message || '未知错误'
        }
        return `打开面板失败：${lastError || '未知错误'}`
      } catch (error) {
        return `打开面板失败：${errorText(error)}`
      }
    }
    const refreshHandler = async (): Promise<string> => {
      try {
        const snapshot = await this.refreshNow(true, true)
        return `已刷新：${snapshot.myChats.length} 个会话，${snapshot.needsYouItems.length} 条待拍板`
      } catch (error) {
        return `刷新失败：${errorText(error)}`
      }
    }
    this.disposables.push(this.orca.commands.register('open', openHandler))
    this.disposables.push(this.orca.commands.register('refresh', refreshHandler))
  }

  private async resolveOwnPluginKeys(): Promise<string[]> {
    const keys: string[] = []
    const add = (value: unknown): void => {
      if (typeof value === 'string' && value.trim() && !keys.includes(value.trim())) {
        keys.push(value.trim())
      }
    }
    try {
      const listed = await this.cli.pluginList()
      if (listed.ok && listed.result && typeof listed.result === 'object') {
        const plugins = (listed.result as { plugins?: unknown }).plugins
        if (Array.isArray(plugins)) {
          for (const entry of plugins) {
            if (!entry || typeof entry !== 'object') continue
            const record = entry as { pluginKey?: unknown; name?: unknown }
            const pluginKey = typeof record.pluginKey === 'string' ? record.pluginKey : ''
            if (
              pluginKey === 'quiet-hub' ||
              pluginKey.endsWith('.quiet-hub') ||
              record.name === 'QuietHub for Orca'
            ) {
              add(pluginKey)
            }
          }
        }
      }
    } catch {
    }
    add('quiet-hub')
    add('local.quiet-hub')
    return keys
  }

  private registerEvents(): void {
    this.disposables.push(
      this.orca.events.on('agent.status.changed', () => {
        this.scheduleRefresh()
      })
    )
    this.disposables.push(
      this.orca.events.on('workspace.changed', () => {
        this.scheduleRefresh()
      })
    )
    if (typeof this.orca.settings.onDidChange === 'function') {
      this.disposables.push(
        this.orca.settings.onDidChange(({ key }) => {
          void this.onSettingChanged(key)
        })
      )
    }
  }

  private async ensureState(): Promise<void> {
    if (this.stateLoaded) return
    if (!this.loadingState) {
      this.loadingState = this.loadState().catch((error) => {
        this.loadingState = null
        throw error
      })
    }
    await this.loadingState
  }

  private async loadState(): Promise<void> {
    const safeGet = async (key: string): Promise<unknown> => {
      try {
        return await this.orca.storage.get(key)
      } catch {
        return null
      }
    }
    const safeSetting = async (key: string): Promise<unknown> => {
      try {
        return await this.orca.settings.get(key)
      } catch {
        return undefined
      }
    }
    const [
      rawPrefs,
      rawFirstSeen,
      rawPending,
      rawActive,
      themeSetting,
      pollSetting,
      remoteSshEnabledSetting,
      remoteSshHostSetting,
      windowsTabFocusSetting
    ] = await Promise.all([
      safeGet(STORAGE_KEYS.prefs),
      safeGet(STORAGE_KEYS.firstSeen),
      safeGet(STORAGE_KEYS.pending),
      safeGet(STORAGE_KEYS.activeChatId),
      safeSetting('themeOverride'),
      safeSetting('pollIntervalSec'),
      safeSetting('remoteSshEnabled'),
      safeSetting('remoteSshHost'),
      safeSetting('windowsTabFocusHelperEnabled')
    ])
    const fallbackTheme: ThemeOverride = isThemeOverride(themeSetting) ? themeSetting : 'auto'
    this.prefs = normalizePrefs(rawPrefs, fallbackTheme)
    this.firstSeen = normalizeTimestampRecord(rawFirstSeen)
    this.pending = normalizeTimestampRecord(rawPending)
    this.activeChatId = typeof rawActive === 'string' && rawActive ? rawActive : null
    this.pollSeconds = normalizePollInterval(pollSetting)
    this.remoteSshEnabled = remoteSshEnabledSetting === true
    this.remoteSshHost =
      typeof remoteSshHostSetting === 'string' ? remoteSshHostSetting.trim() : ''
    this.windowsTabFocusHelperEnabled = windowsTabFocusSetting === true
    if (
      !this.windowsTabFocusHelperEnabled &&
      this.tabFocusOverride === undefined &&
      process.platform === 'win32'
    ) {
      cleanupCompiledHelpers({
        env: this.env,
        log: (message) => {
          try {
            this.orca.log(message)
          } catch {
          }
        }
      })
    }
    this.stateLoaded = true
  }

  private pollSeconds = 8

  private restartPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = setInterval(() => {
      void this.pollTick()
    }, this.pollSeconds * 1000)
  }

  private async onSettingChanged(key: string): Promise<void> {
    try {
      await this.ensureState()
      if (key === 'pollIntervalSec') {
        const value = await this.orca.settings.get('pollIntervalSec').catch(() => undefined)
        this.pollSeconds = normalizePollInterval(value)
        if (!this.disposed) this.restartPolling()
        return
      }
      if (key === 'themeOverride') {
        const value = await this.orca.settings.get('themeOverride').catch(() => undefined)
        if (isThemeOverride(value) && value !== this.prefs.themeOverride) {
          this.prefs.themeOverride = value
          await this.persistPrefs()
          await this.emitSnapshotFromCache(false, false)
        }
        return
      }
      if (key === 'remoteSshEnabled' || key === 'remoteSshHost') {
        const [enabledValue, hostValue] = await Promise.all([
          this.orca.settings.get('remoteSshEnabled').catch(() => undefined),
          this.orca.settings.get('remoteSshHost').catch(() => undefined)
        ])
        this.remoteSshEnabled = enabledValue === true
        this.remoteSshHost = typeof hostValue === 'string' ? hostValue.trim() : ''
        clearRemoteIndexCache()
        if (!this.disposed && this.targetEnvironment) {
          await this.refreshNow(true, false)
        }
        return
      }
      if (key === 'windowsTabFocusHelperEnabled') {
        const value = await this.orca.settings
          .get('windowsTabFocusHelperEnabled')
          .catch(() => undefined)
        const nextEnabled = value === true
        this.windowsTabFocusHelperEnabled = nextEnabled
        if (!nextEnabled) {
          await this.disableAndCleanupTabFocusBridge()
        } else if (!this.disposed && this.targetEnvironment) {
          this.maybeWarmTabFocusBridge()
        }
      }
    } catch (error) {
      this.orca.log(`my-hub settings change failed: ${errorText(error)}`)
    }
  }

  private persistPrefs(): Promise<void> {
    const task = async (): Promise<void> => {
      await this.orca.storage.set(STORAGE_KEYS.prefs, clonePrefs(this.prefs))
    }
    const run = this.prefsChain.then(task, task)
    this.prefsChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async persistFirstSeen(): Promise<void> {
    await this.orca.storage.set(STORAGE_KEYS.firstSeen, { ...this.firstSeen })
  }

  private async persistPending(): Promise<void> {
    await this.orca.storage.set(STORAGE_KEYS.pending, { ...this.pending })
  }

  private async resolveEnvironment(): Promise<{ environment: string | null; bots: BotListRow[] }> {
    const overrideRaw =
      typeof this.env.MY_HUB_TARGET_ENV === 'string' ? this.env.MY_HUB_TARGET_ENV.trim() : ''
    this.environmentWarning = ''
    if (overrideRaw && !isValidEnvironmentName(overrideRaw)) {
      this.environmentWarning = '配对环境设置无效，已忽略'
    }
    let listError = ''
    try {
      const listed = await this.cli.botList()
      if (listed.ok && Array.isArray(listed.result?.bots)) {
        this.lastBotRows = listed.result.bots
        this.targetEnvironment = detectTargetEnvironment(listed.result.bots, this.env)
        if (this.targetEnvironment) {
          this.stopLanServer()
          this.maybeWarmTabFocusBridge()
        }
        return { environment: this.targetEnvironment, bots: this.lastBotRows }
      }
      listError = listed.error?.message || 'orca CLI 返回为空'
    } catch (error) {
      listError = errorText(error)
    }
    const inferred = this.lastBotRows.length
      ? detectTargetEnvironment(this.lastBotRows, this.env)
      : detectTargetEnvironment([], this.env)
    this.targetEnvironment = inferred
    if (this.targetEnvironment) {
      this.stopLanServer()
      this.maybeWarmTabFocusBridge()
    }
    if (inferred && listError) {
      this.environmentWarning = `角色列表刷新失败，沿用配对模式：${listError}`
    }
    return { environment: this.targetEnvironment, bots: this.lastBotRows }
  }

  private maybeStartLanServer(): void {
    if (this.disposed || this.targetEnvironment || this.lanServer) return
    const config = this.lanConfig
    if (!config || config.mode !== 'server') return
    this.lanServer = startLanIndexServer({
      bind: config.bind,
      port: config.port,
      token: config.token,
      log: (message) => {
        try {
          this.orca.log(message)
        } catch {
        }
      },
      getIndex: async () => {
        if (this.targetEnvironment) throw new Error('paired mode does not expose lan index')
        const base = this.base ?? (await this.loadBase(false))
        return buildLanIndexData({
          chats: base.chats,
          bots: base.bots,
          avatars: base.avatars,
          needsYouItems: base.needsYouItems
        })
      }
    })
  }

  private stopLanServer(): void {
    const server = this.lanServer
    if (!server) return
    this.lanServer = null
    void server.close().catch(() => undefined)
  }

  private async refreshWorktreeIndex(
    environment: string | null,
    force = false
  ): Promise<WorktreeIndex> {
    const envKey = environment ?? ''
    const now = this.now()
    if (
      !force &&
      this.worktreeIndexEnv === envKey &&
      this.worktreeIndexAt > 0 &&
      now - this.worktreeIndexAt < WORKTREE_INDEX_TTL_MS
    ) {
      return this.worktreeIndex
    }
    if (!force && this.worktreeIndexPromise && this.worktreeIndexPromiseEnv === envKey) {
      return this.worktreeIndexPromise
    }
    const promise = (async (): Promise<WorktreeIndex> => {
      try {
        const result = await this.cli.worktreePs(environment ?? undefined)
        if (result.ok && result.result) {
          const index = buildWorktreeIndex(result.result)
          this.worktreeIndex = index
          this.worktreeIndexAt = this.now()
          this.worktreeIndexEnv = envKey
          return index
        }
      } catch {
      }
      if (this.worktreeIndexEnv !== envKey || this.worktreeIndexAt === 0) {
        this.worktreeIndex = { botWorkspaces: new Map(), chatPaneKeys: new Map() }
        this.worktreeIndexEnv = envKey
        this.worktreeIndexAt = 0
      }
      return this.worktreeIndex
    })()
    this.worktreeIndexPromise = promise
    this.worktreeIndexPromiseEnv = envKey
    try {
      return await promise
    } finally {
      if (this.worktreeIndexPromise === promise) {
        this.worktreeIndexPromise = null
        this.worktreeIndexPromiseEnv = ''
      }
    }
  }

  private async loadBase(force: boolean): Promise<BaseWithAvatars> {
    await this.ensureState()
    const now = this.now()
    if (!force && this.base && now - this.baseAt < BASE_TTL_MS) return this.base
    if (this.basePromise) {
      const inflight = await this.basePromise.catch(() => null)
      if (inflight && !force) return inflight
    }
    const build = async (): Promise<BaseWithAvatars> => {
      const detection = await this.resolveEnvironment()
      let base: HubBaseData
      if (detection.environment) {
        const environment = detection.environment
        const envSshHost =
          typeof this.env.MY_HUB_SSH_HOST === 'string' ? this.env.MY_HUB_SSH_HOST.trim() : ''
        const configuredSshHost = this.remoteSshHost || envSshHost
        base = await this.loader.loadBase({
          cli: this.cli,
          pendingAnswered: { ...this.pending },
          pinnedIds: [...this.prefs.pinnedIds],
          now: this.now(),
          remote: {
            environment,
            bots: detection.bots,
            sshEnabled: this.remoteSshEnabled,
            sshHost: this.remoteSshEnabled ? configuredSshHost : undefined
          }
        })
        const index = await this.refreshWorktreeIndex(environment, false)
        if (index.botWorkspaces.size) {
          base = {
            ...base,
            chats: base.chats.map((chat) =>
              chat.workspaceId
                ? chat
                : { ...chat, workspaceId: index.botWorkspaces.get(chat.bot) ?? null }
            )
          }
        }
      } else {
        base = await this.loader.loadBase({
          cli: this.cli,
          pendingAnswered: { ...this.pending },
          pinnedIds: [...this.prefs.pinnedIds],
          now: this.now()
        })
      }
      if (this.environmentWarning) {
        base = {
          ...base,
          warnings: [...new Set([this.environmentWarning, ...base.warnings])]
        }
      }
      const avatarRefs = base.avatarRefs
      let avatars: Record<string, string>
      if (avatarRefs !== undefined) {
        avatars =
          typeof this.avatars.resolveExternal === 'function'
            ? this.avatars.resolveExternal(avatarRefs)
            : resolveAvatarRefs(avatarRefs, { env: this.env })
      } else {
        avatars = this.avatars.resolveAll(base.bots)
      }
      const withAvatars: BaseWithAvatars = { ...base, avatars }
      this.base = withAvatars
      this.baseAt = this.now()
      return withAvatars
    }
    const promise = build().finally(() => {
      if (this.basePromise === promise) this.basePromise = null
    })
    this.basePromise = promise
    return promise
  }

  private ensureFirstSeen(base: BaseWithAvatars, now: number): boolean {
    let changed = false
    const byId = new Map<string, number>()
    for (const chat of base.chats) byId.set(chat.id, chat.updatedAt)
    for (const chat of base.chats) {
      if (this.firstSeen[chat.id] !== undefined) continue
      this.firstSeen[chat.id] = initialFirstSeenAt(chat.updatedAt || 0, now)
      changed = true
    }
    for (const item of base.needsYouItems) {
      if (!item.chatId || this.firstSeen[item.chatId] !== undefined) continue
      const updatedAt = byId.get(item.chatId) ?? item.lastActivityAt
      this.firstSeen[item.chatId] = initialFirstSeenAt(updatedAt || 0, now)
      changed = true
    }
    if (Object.keys(this.firstSeen).length > 800) {
      const keep = new Set<string>()
      for (const chat of base.chats) keep.add(chat.id)
      for (const item of base.needsYouItems) if (item.chatId) keep.add(item.chatId)
      for (const key of Object.keys(this.firstSeen)) {
        if (!keep.has(key)) {
          delete this.firstSeen[key]
          changed = true
        }
      }
    }
    return changed
  }

  private async composeSnapshot(base: BaseWithAvatars): Promise<HubSnapshot> {
    const now = this.now()
    if (this.ensureFirstSeen(base, now)) {
      try {
        await this.persistFirstSeen()
      } catch (error) {
        this.orca.log(`my-hub persist firstSeen failed: ${errorText(error)}`)
      }
    }

    const needsYouItems: NeedsYouItem[] = base.needsYouItems.map((item) => {
      const copy: NeedsYouItem = { ...item, options: item.options.map((option) => ({ ...option })) }
      if (copy.chatTitle === '') {
        const chat = base.chats.find((candidate) => candidate.id === item.chatId)
        if (chat?.title) copy.chatTitle = chat.title
      }
      if ((this.pending[String(item.number)] ?? 0) > now) copy.pendingAnswered = true
      else delete copy.pendingAnswered
      return copy
    })

    const needsYouChatIds = new Set<string>()
    for (const item of needsYouItems) {
      if (item.chatId) needsYouChatIds.add(item.chatId)
    }

    const pinnedIds = this.prefs.pinnedIds
    const pinnedSet = new Set(pinnedIds)
    const pinnedRank = new Map<string, number>()
    pinnedIds.forEach((id, index) => pinnedRank.set(id, index))

    const chatSortTimestamp = (chat: HubChat): number => {
      const lastHumanAt =
        typeof chat.lastHumanAt === 'number' &&
        Number.isFinite(chat.lastHumanAt) &&
        chat.lastHumanAt > 0
          ? chat.lastHumanAt
          : 0
      if (lastHumanAt > 0) return lastHumanAt
      const lastActivityAt =
        typeof chat.lastActivityAt === 'number' &&
        Number.isFinite(chat.lastActivityAt) &&
        chat.lastActivityAt > 0
          ? chat.lastActivityAt
          : 0
      return lastActivityAt > 0 ? lastActivityAt : chat.updatedAt || 0
    }

    const hubChats: HubChat[] = base.chats.map((chat) => {
      const hasNeedsYou = needsYouChatIds.has(chat.id)
      const state = computeChatState(chat.turnState, hasNeedsYou)
      const firstSeenAt = this.firstSeen[chat.id] ?? now
      const readAt = this.prefs.readAtByChat[chat.id]
      const lastHumanAt =
        typeof chat.lastHumanAt === 'number' &&
        Number.isFinite(chat.lastHumanAt) &&
        chat.lastHumanAt > 0
          ? chat.lastHumanAt
          : 0
      const realLastActivityAt =
        typeof chat.lastActivityAt === 'number' &&
        Number.isFinite(chat.lastActivityAt) &&
        chat.lastActivityAt > 0
          ? chat.lastActivityAt
          : chat.updatedAt || 0
      const sortTimestamp = lastHumanAt > 0 ? lastHumanAt : realLastActivityAt
      const unread = isChatUnread({
        state,
        updatedAt: realLastActivityAt,
        readAt,
        firstSeenAt,
        now
      })
      const title = chat.title || (chat.isHome ? 'Home' : '未命名会话')
      return {
        id: chat.id,
        bot: chat.bot,
        title,
        isHome: chat.isHome,
        origin: chat.origin,
        state,
        updatedAt: realLastActivityAt,
        lastActivityAt: realLastActivityAt,
        lastHumanAt,
        ageMinutes:
          sortTimestamp > 0 ? Math.max(0, Math.floor((now - sortTimestamp) / 60000)) : 0,
        hasNeedsYou,
        unread,
        workspaceId: chat.workspaceId
      }
    })

    const fallbackMode = base.sourceMode === 'cli-fallback'
    const knownBots = new Set(base.bots.map((bot) => bot.name))
    const isMine = (chat: HubChat): boolean => {
      if (isHumanOrigin(chat.origin) || pinnedSet.has(chat.id)) return true
      if (fallbackMode && chat.origin === 'other') {
        return !isLikelyFallbackNoise(chat, { knownBots, pinnedIds: pinnedSet })
      }
      return false
    }
    const myChats = hubChats.filter(isMine)
    myChats.sort((left, right) => {
      const leftPinned = pinnedRank.get(left.id)
      const rightPinned = pinnedRank.get(right.id)
      if (leftPinned !== undefined || rightPinned !== undefined) {
        if (leftPinned === undefined) return 1
        if (rightPinned === undefined) return -1
        return leftPinned - rightPinned
      }
      const delta = chatSortTimestamp(right) - chatSortTimestamp(left)
      if (delta !== 0) return delta
      return (right.lastActivityAt ?? right.updatedAt) - (left.lastActivityAt ?? left.updatedAt)
    })

    const noiseAll = hubChats.filter((chat) => !isMine(chat))
    noiseAll.sort((left, right) => right.updatedAt - left.updatedAt)
    const noiseChats = noiseAll.slice(0, 40)

    const stats: HubStats = {
      needsYouCount: needsYouItems.length,
      workingCount: myChats.filter((chat) => chat.state === 'working').length,
      doneCount: myChats.filter((chat) => chat.state === 'done').length,
      noiseFilteredCount: noiseAll.filter((chat) => base.scannedIds.has(chat.id)).length,
      totalScanned: base.scannedCount
    }

    return {
      generatedAt: now,
      sourceMode: base.sourceMode,
      stats,
      needsYouItems,
      myChats,
      noiseChats,
      avatars: { ...base.avatars },
      prefs: clonePrefs(this.prefs),
      activeChatId: this.activeChatId,
      warnings: [...new Set(base.warnings)]
    }
  }

  private async composeFromBase(base: BaseWithAvatars): Promise<HubSnapshot> {
    return this.composeSnapshot(base)
  }

  private broadcast(snapshot: HubSnapshot): void {
    const fitted = fitSnapshotForBudget(snapshot, POST_BUDGET_BYTES)
    this.orca.panels.post('hub.updated', fitted)
  }

  private async handleSnapshot(input?: { force?: boolean }): Promise<HubSnapshot> {
    await this.ensureState()
    const base = await this.loadBase(Boolean(input?.force))
    const snapshot = await this.composeFromBase(base)
    this.snapshot = snapshot
    this.deliveredDigest = snapshotDigest(snapshot)
    return fitSnapshotForBudget(snapshot, RESPONSE_BUDGET_BYTES)
  }

  private async emitSnapshotFromCache(forceLoad: boolean, always: boolean): Promise<HubSnapshot> {
    await this.ensureState()
    const base = forceLoad || !this.base ? await this.loadBase(forceLoad) : this.base
    const snapshot = await this.composeFromBase(base)
    this.snapshot = snapshot
    const digest = snapshotDigest(snapshot)
    if (always || digest !== this.deliveredDigest) {
      this.deliveredDigest = digest
      this.broadcast(snapshot)
    }
    return snapshot
  }

  private async refreshNow(forceLoad: boolean, always: boolean): Promise<HubSnapshot> {
    await this.ensureState()
    const base = await this.loadBase(forceLoad)
    const snapshot = await this.composeFromBase(base)
    this.snapshot = snapshot
    const digest = snapshotDigest(snapshot)
    if (always || digest !== this.deliveredDigest) {
      this.deliveredDigest = digest
      this.broadcast(snapshot)
    }
    return snapshot
  }

  private scheduleRefresh(): void {
    if (this.disposed) return
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.backgroundRefresh()
    }, EVENT_DEBOUNCE_MS)
  }

  private async backgroundRefresh(): Promise<void> {
    if (this.disposed) return
    try {
      const before = this.snapshot
      const snapshot = await this.refreshNow(true, false)
      await this.checkPendingOutcomes(before, snapshot)
    } catch (error) {
      this.orca.log(`my-hub background refresh failed: ${errorText(error)}`)
    }
  }

  private async pollTick(): Promise<void> {
    if (this.polling || this.disposed) return
    this.polling = true
    try {
      const before = this.snapshot
      const snapshot = await this.refreshNow(true, false)
      await this.checkPendingOutcomes(before, snapshot)
    } catch (error) {
      this.orca.log(`my-hub poll failed: ${errorText(error)}`)
    } finally {
      this.polling = false
    }
  }

  private async checkPendingOutcomes(
    previous: HubSnapshot | null,
    next: HubSnapshot
  ): Promise<void> {
    if (!previous) return
    const previousPending = new Set(
      previous.needsYouItems.filter((item) => item.pendingAnswered).map((item) => item.number)
    )
    if (!previousPending.size) return
    const nextByNumber = new Map(next.needsYouItems.map((item) => [item.number, item]))
    let changed = false
    for (const number of previousPending) {
      const key = String(number)
      if (this.pending[key] === undefined) continue
      const nextItem = nextByNumber.get(number)
      if (nextItem && nextItem.pendingAnswered) continue
      delete this.pending[key]
      changed = true
      if (nextItem) {
        this.orca.panels.post('hub.toast', {
          message: `「${truncateText(nextItem.title, 18)}」提交 90 秒后仍未生效，请刷新后重试`,
          tone: 'error'
        })
      } else {
        this.orca.panels.post('hub.toast', {
          message: '拍板已确认生效',
          tone: 'success'
        })
      }
    }
    if (changed) {
      try {
        await this.persistPending()
      } catch (error) {
        this.orca.log(`my-hub persist pending failed: ${errorText(error)}`)
      }
    }
  }

  private async handleJump(input: JumpInput): Promise<JumpResult> {
    const seq = ++this.jumpSeq
    const isStale = (): boolean => seq !== this.jumpSeq
    const cancelled: JumpResult = { ok: true, jumped: false }

    const bot = typeof input?.bot === 'string' ? input.bot.trim() : ''
    const chatId =
      typeof input?.chatId === 'string' && input.chatId.trim() ? input.chatId.trim() : null
    let workspaceId =
      typeof input?.workspaceId === 'string' && input.workspaceId.trim()
        ? input.workspaceId.trim()
        : null
    const environment = this.targetEnvironment

    if (environment) {
      if (!workspaceId) {
        workspaceId = await this.resolveJumpWorkspace(bot, environment)
        if (isStale()) return cancelled
      }
      if (!workspaceId) return { ok: false, error: '没有可跳转的会话' }

      let currentWsId: string | null = null
      try {
        const context = await this.orca.host.call('workspace.readContext')
        currentWsId = context?.workspaceId ?? null
      } catch {
        currentWsId = this.lastOpenedWorkspaceId
      }
      if (isStale()) return cancelled

      const wasAlreadyInSameBot = currentWsId === workspaceId
      const bridge = chatId && bot ? this.resolveTabFocusBridge() : null
      let beforeSignature: string | null = null
      if (bridge && !wasAlreadyInSameBot) {
        beforeSignature = await this.readTabSignature(bridge)
        if (isStale()) return cancelled
      }

      try {
        await this.orca.host.call('workspace.open', { workspaceId })
      } catch (error) {
        if (isStale()) return cancelled
        return { ok: false, error: `打开工作区失败：${errorText(error)}` }
      }
      if (isStale()) return cancelled

      this.lastOpenedWorkspaceId = workspaceId
      if (chatId) void this.setActiveChat(chatId)
      if (chatId && bot) {
        const attempt = await this.tryTabFocusJump({
          bridge,
          chatId,
          bot,
          environment,
          wasAlreadyInSameBot,
          beforeSignature,
          isCancelled: isStale
        })
        if (isStale()) return cancelled
        if (attempt.result) return attempt.result
        if (!attempt.openedTab) {
          try {
            void this.cli.botChatsOpen(chatId, bot, environment).catch(() => undefined)
          } catch {
          }
        }
      }
      if (isStale()) return cancelled
      const message = this.buildRemoteJumpMessage(bot, chatId, wasAlreadyInSameBot)
      return message ? { ok: true, message } : { ok: true }
    }

    let chatError = ''
    if (chatId && bot) {
      try {
        const opened = await this.cli.botChatsOpen(chatId, bot)
        if (isStale()) return cancelled
        if (opened.ok) {
          await this.setActiveChat(chatId)
          return { ok: true }
        }
        chatError = opened.error?.message || '打开会话失败'
      } catch (error) {
        if (isStale()) return cancelled
        chatError = errorText(error)
      }
    } else if (chatId && !bot) {
      chatError = '缺少角色名，无法打开会话'
    }

    if (!workspaceId) {
      workspaceId = await this.resolveJumpWorkspace(bot, environment)
      if (isStale()) return cancelled
    }
    if (workspaceId) {
      try {
        await this.orca.host.call('workspace.open', { workspaceId })
        if (isStale()) return cancelled
        if (chatId) await this.setActiveChat(chatId)
        return { ok: true }
      } catch (error) {
        if (isStale()) return cancelled
        const workspaceError = errorText(error)
        return {
          ok: false,
          error: chatError
            ? `打开会话失败：${chatError}；打开工作区失败：${workspaceError}`
            : `打开工作区失败：${workspaceError}`
        }
      }
    }
    return { ok: false, error: chatError || '没有可跳转的会话' }
  }

  private async resolveJumpWorkspace(
    bot: string,
    environment: string | null
  ): Promise<string | null> {
    if (!bot) return null
    if (this.worktreeIndexEnv === (environment ?? '')) {
      const cached = this.worktreeIndex.botWorkspaces.get(bot) ?? null
      if (cached) return cached
    }
    const index = await this.refreshWorktreeIndex(environment, false)
    return index.botWorkspaces.get(bot) ?? null
  }

  private findKnownChat(chatId: string): { title: string; isHome: boolean } | null {
    const snapshotChat = this.snapshot
      ? [...this.snapshot.myChats, ...this.snapshot.noiseChats].find((chat) => chat.id === chatId)
      : undefined
    if (snapshotChat) return { title: snapshotChat.title, isHome: snapshotChat.isHome }
    const baseChat = this.base?.chats.find((chat) => chat.id === chatId)
    if (baseChat) return { title: baseChat.title, isHome: baseChat.isHome }
    return null
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
  }

  private resolveTabFocusBridge(): TabFocusBridgeLike | null {
    if (!this.windowsTabFocusHelperEnabled) return null
    if (this.tabFocusResolved) return this.tabFocusBridge
    this.tabFocusResolved = true
    if (this.tabFocusOverride !== undefined) {
      this.tabFocusBridge = this.tabFocusOverride
      return this.tabFocusBridge
    }
    if (process.platform !== 'win32') {
      this.tabFocusBridge = null
      return null
    }
    this.tabFocusBridge = new TabFocusBridge({
      env: this.env,
      log: (message) => {
        try {
          this.orca.log(message)
        } catch {
        }
      }
    })
    return this.tabFocusBridge
  }

  private async disableAndCleanupTabFocusBridge(): Promise<void> {
    const bridge = this.tabFocusBridge
    this.tabFocusBridge = null
    this.tabFocusResolved = false
    this.tabFocusWarmed = false
    if (bridge) {
      try {
        if (typeof bridge.disableAndCleanup === 'function') {
          await bridge.disableAndCleanup()
        } else {
          bridge.dispose()
        }
      } catch (error) {
        try {
          this.orca.log(`my-hub tab helper disable failed: ${errorText(error)}`)
        } catch {
        }
      }
    }
    if (this.tabFocusOverride === undefined && process.platform === 'win32') {
      cleanupCompiledHelpers({
        env: this.env,
        log: (message) => {
          try {
            this.orca.log(message)
          } catch {
          }
        }
      })
    }
  }

  private maybeWarmTabFocusBridge(): void {
    if (!this.windowsTabFocusHelperEnabled) return
    if (this.disposed || this.tabFocusWarmed) return
    if (this.tabFocusOverride !== undefined) return
    if (process.platform !== 'win32') return
    const bridge = this.resolveTabFocusBridge()
    if (!bridge) return
    this.tabFocusWarmed = true
    void bridge.listTabs(Math.max(this.tabFocusTiming.listTimeoutMs, 5000)).catch(() => undefined)
  }

  private async readTabSignature(bridge: TabFocusBridgeLike): Promise<string | null> {
    try {
      const listed = await bridge.listTabs(this.tabFocusTiming.listTimeoutMs)
      if (!listed || !listed.ok) return null
      return tabSignature(listed.tabs)
    } catch {
      return null
    }
  }

  private async waitForTabBarSync(
    bridge: TabFocusBridgeLike,
    beforeSignature: string,
    isCancelled: () => boolean = () => false
  ): Promise<boolean> {
    const startedAt = Date.now()
    const deadline = startedAt + this.tabFocusTiming.syncWaitMs
    while (!isCancelled()) {
      const current = await this.readTabSignature(bridge)
      if (isCancelled()) return false
      if (current !== null && current !== beforeSignature) return true
      const now = Date.now()
      if (now >= deadline) return false
      const remaining = deadline - now
      await this.sleep(Math.min(this.tabFocusTiming.syncPollMs, Math.max(1, remaining)))
    }
    return false
  }

  private async tryTabFocusJump(params: {
    bridge: TabFocusBridgeLike | null
    chatId: string
    bot: string
    environment: string
    wasAlreadyInSameBot: boolean
    beforeSignature: string | null
    isCancelled?: () => boolean
  }): Promise<{ result?: JumpResult; openedTab: boolean }> {
    const { bridge, chatId, bot, environment, wasAlreadyInSameBot, beforeSignature } = params
    const isCancelled = params.isCancelled ?? (() => false)
    if (!bridge || isCancelled()) return { openedTab: false }
    try {
      if (!wasAlreadyInSameBot) {
        if (beforeSignature) {
          await this.waitForTabBarSync(bridge, beforeSignature, isCancelled)
        } else {
          await this.sleep(this.tabFocusTiming.syncWaitMs)
        }
        if (isCancelled()) return { openedTab: false }
        await this.sleep(this.tabFocusTiming.syncMinSettleMs)
        if (isCancelled()) return { openedTab: false }
      }
      const known = this.findKnownChat(chatId)
      const rawTitle = known?.title ?? ''
      const isHome = Boolean(known && (known.isHome || rawTitle === 'Home' || !rawTitle.trim()))
      const title = isHome ? '主聊天' : rawTitle.trim()
      if (!title) return { openedTab: false }

      let fresh = !wasAlreadyInSameBot
      const first = await this.focusTabTimed(bridge, 'first', {
        title,
        isHome,
        timeoutMs: this.tabFocusTiming.firstTimeoutMs,
        fresh
      })
      if (isCancelled()) return { openedTab: false }
      if (first === null) return { openedTab: false }
      let focused = first && first.ok ? first : null
      let openedTab = false
      if (!focused) {
        openedTab = true
        try {
          void this.cli.botChatsOpen(chatId, bot, environment, { focus: false }).catch(() => undefined)
        } catch {
        }
        fresh = false
        const retried = await this.focusTabTimed(bridge, 'retry', {
          title,
          isHome,
          timeoutMs: this.tabFocusTiming.retryTimeoutMs,
          fresh
        })
        if (isCancelled()) return { openedTab }
        focused = retried && retried.ok ? retried : null
      }
      if (!focused) return { openedTab }
      const shownTitle = truncateText(focused.title || title, 18) || '该会话'
      const duplicateHint =
        typeof focused.duplicateCount === 'number' && focused.duplicateCount > 1
          ? '（有同名标签，若不对请点左侧）'
          : ''
      return {
        result: { ok: true, jumped: true, message: `已切到「${shownTitle}」${duplicateHint}` },
        openedTab
      }
    } catch (error) {
      if (isCancelled()) return { openedTab: false }
      this.orca.log(`my-hub tab focus failed: ${errorText(error)}`)
      return { openedTab: false }
    }
  }

  private async focusTabTimed(
    bridge: TabFocusBridgeLike,
    phase: 'first' | 'retry',
    request: FocusTabRequest
  ): Promise<FocusTabResult | null> {
    const startedAt = this.now()
    const result = await bridge.focusTab(request)
    const elapsedMs = this.now() - startedAt
    if (elapsedMs > 800) {
      const outcome = !result ? 'unavailable' : result.ok ? 'hit' : `miss:${result.reason || 'unknown'}`
      try {
        this.orca.log(
          `my-hub tab focus slow [${phase}] ${elapsedMs}ms ${outcome} title="${truncateText(request.title, 24)}" isHome=${request.isHome} fresh=${request.fresh === true}`
        )
      } catch {
      }
    }
    return result
  }

  private buildRemoteJumpMessage(
    bot: string,
    chatId: string | null,
    wasAlreadyInSameBot: boolean
  ): string | undefined {
    if (!chatId) return undefined
    const known = this.findKnownChat(chatId)
    const rawTitle = known?.title ?? ''
    const isHome = Boolean(known && (known.isHome || rawTitle === 'Home' || !rawTitle.trim()))
    const shortTitle = truncateText(isHome ? '主聊天' : rawTitle.trim(), 18) || '该会话'
    if (wasAlreadyInSameBot) {
      return `已在「${bot}」· 跨机限制请点左侧「${shortTitle}」`
    }
    if (!isHome) {
      return `已切到「${bot}」· 若需子会话请点左侧「${shortTitle}」`
    }
    return undefined
  }

  private async setActiveChat(chatId: string): Promise<void> {
    if (this.activeChatId === chatId) return
    this.activeChatId = chatId
    try {
      await this.orca.storage.set(STORAGE_KEYS.activeChatId, chatId)
    } catch (error) {
      this.orca.log(`my-hub persist active chat failed: ${errorText(error)}`)
    }
  }

  private withAnswerLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.answerChain.then(task, task)
    this.answerChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private handleAnswer(input: AnswerInput): Promise<AnswerResult> {
    return this.withAnswerLock(() => this.answerInner(input))
  }

  private async answerInner(input: AnswerInput): Promise<AnswerResult> {
    await this.ensureState()
    const number = Number(input?.number)
    if (!Number.isFinite(number)) return { ok: false, message: '无效的事项编号' }
    const reply = typeof input?.reply === 'string' ? input.reply.trim() : ''
    if (!reply) return { ok: false, message: '请先选择方案或输入拍板意见' }
    const environmentArg = this.targetEnvironment ?? undefined

    const now = this.now()
    const pendingKey = String(number)
    if ((this.pending[pendingKey] ?? 0) > now) {
      return { ok: false, message: '该拍板已提交，正在等待生效，请勿重复提交' }
    }

    const shown = await this.cli.botItemShow(number, environmentArg)
    if (!shown.ok || !shown.result || !shown.result.item) {
      return {
        ok: false,
        message: `无法读取事项状态：${shown.error?.message || 'orca CLI 返回为空'}`
      }
    }
    const liveItem = shown.result.item
    const cached =
      this.snapshot?.needsYouItems.find((item) => item.number === number) ??
      this.base?.needsYouItems.find((item) => item.number === number) ??
      null
    const guard = evaluateAnswerGuard(
      {
        expectedEventId: input.expectedEventId,
        expectedVersion: input.expectedVersion
      },
      {
        status: liveItem.status ?? null,
        eventId: liveItem.question?.eventId ?? null,
        version: typeof liveItem.version === 'number' ? liveItem.version : null
      },
      cached
    )
    if (!guard.ok) {
      return { ok: false, message: guard.message || '事项状态已变更，请刷新列表' }
    }

    const liveChatId =
      liveItem.chat && typeof liveItem.chat.id === 'string' && liveItem.chat.id
        ? liveItem.chat.id
        : typeof input.chatId === 'string' && input.chatId
          ? input.chatId
          : null
    const botName =
      liveItem.owner && typeof liveItem.owner.name === 'string' && liveItem.owner.name
        ? liveItem.owner.name
        : typeof input.bot === 'string'
          ? input.bot
          : ''
    const itemTitle = typeof liveItem.title === 'string' ? liveItem.title : ''
    const questionText =
      (typeof input.question === 'string' && input.question.trim()) ||
      (typeof liveItem.question?.text === 'string' && liveItem.question.text.trim()) ||
      (typeof liveItem.question?.gist === 'string' && liveItem.question.gist.trim()) ||
      (cached && typeof cached.question === 'string' && cached.question.trim()) ||
      ''
    const structuredReply = formatStructuredAnswerMessage({
      number,
      title: itemTitle,
      question: questionText,
      reply
    })

    let submitted = false
    let lastError = ''
    if (liveChatId) {
      try {
        const sent = await this.cli.agentSend(
          environmentArg
            ? { sessionId: liveChatId, text: structuredReply, environment: environmentArg }
            : { sessionId: liveChatId, text: structuredReply }
        )
        if (sent.ok) submitted = true
        else lastError = sent.error?.message || '发送消息失败'
      } catch (error) {
        lastError = errorText(error)
      }
    }
    if (!submitted && botName) {
      try {
        const subject = `回复拍板 #${number}：${truncateText(itemTitle, 48) || '待拍板事项'}`
        const sent = await this.cli.orchestrationSend({
          from: 'plugin:quiet-hub',
          to: `bot:${botName}`,
          type: 'status',
          item: number,
          subject,
          body: structuredReply,
          ...(environmentArg ? { environment: environmentArg } : {})
        })
        if (sent.ok) submitted = true
        else {
          const fallbackError = sent.error?.message || '发送消息失败'
          lastError = lastError ? `${lastError}；${fallbackError}` : fallbackError
        }
      } catch (error) {
        const fallbackError = errorText(error)
        lastError = lastError ? `${lastError}；${fallbackError}` : fallbackError
      }
    }
    if (!submitted) {
      return { ok: false, message: `提交失败：${lastError || '无法投递到对应角色'}` }
    }

    this.pending[pendingKey] = this.now() + PENDING_ANSWER_TTL_MS
    try {
      await this.persistPending()
    } catch (error) {
      this.orca.log(`my-hub persist pending failed: ${errorText(error)}`)
    }
    try {
      await this.refreshNow(true, true)
    } catch (error) {
      this.orca.log(`my-hub post-answer refresh failed: ${errorText(error)}`)
    }
    return {
      ok: true,
      message: `已向「${botName}」发送事项 #${number} 拍板指令，角色接单后自动消卡`
    }
  }

  private async handleTogglePin(input: { chatId: string }): Promise<{ pinnedIds: string[] }> {
    await this.ensureState()
    const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : ''
    if (!chatId) return { pinnedIds: [...this.prefs.pinnedIds] }
    const next = new Set(this.prefs.pinnedIds)
    if (next.has(chatId)) {
      next.delete(chatId)
    } else {
      next.add(chatId)
      if (this.prefs.hiddenIds.includes(chatId)) {
        this.prefs.hiddenIds = this.prefs.hiddenIds.filter((id) => id !== chatId)
      }
    }
    this.prefs.pinnedIds = [...next]
    await this.persistPrefs()
    await this.emitSnapshotFromCache(false, false)
    return { pinnedIds: [...this.prefs.pinnedIds] }
  }

  private async handleReorderPins(input: {
    pinnedIds: string[]
  }): Promise<{ pinnedIds: string[] }> {
    await this.ensureState()
    const requested = Array.isArray(input?.pinnedIds) ? input.pinnedIds : []
    const next = applyPinnedOrder(this.prefs.pinnedIds, requested)
    const unchanged =
      next.length === this.prefs.pinnedIds.length &&
      next.every((id, index) => id === this.prefs.pinnedIds[index])
    if (!unchanged) {
      this.prefs.pinnedIds = next
      await this.persistPrefs()
      await this.emitSnapshotFromCache(false, false)
    }
    return { pinnedIds: [...this.prefs.pinnedIds] }
  }

  private async handleToggleHide(input: {
    chatId: string
    hidden?: boolean
  }): Promise<{ hiddenIds: string[] }> {
    await this.ensureState()
    const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : ''
    if (!chatId) return { hiddenIds: [...this.prefs.hiddenIds] }
    const next = new Set(this.prefs.hiddenIds)
    const shouldHide = input.hidden !== undefined ? Boolean(input.hidden) : !next.has(chatId)
    if (shouldHide && this.prefs.pinnedIds.includes(chatId)) {
      return { hiddenIds: [...this.prefs.hiddenIds] }
    }
    if (shouldHide) next.add(chatId)
    else next.delete(chatId)
    this.prefs.hiddenIds = [...next]
    await this.persistPrefs()
    await this.emitSnapshotFromCache(false, false)
    return { hiddenIds: [...this.prefs.hiddenIds] }
  }

  private async handleRestoreHidden(): Promise<{ hiddenIds: string[] }> {
    await this.ensureState()
    if (this.prefs.hiddenIds.length === 0) return { hiddenIds: [] }
    this.prefs.hiddenIds = []
    await this.persistPrefs()
    await this.emitSnapshotFromCache(false, false)
    return { hiddenIds: [] }
  }

  private async handleToggleBotCollapse(input: {
    bot: string
    collapsed?: boolean
  }): Promise<{ collapsedBots: string[] }> {
    await this.ensureState()
    const bot = typeof input?.bot === 'string' ? input.bot.trim() : ''
    if (!bot) return { collapsedBots: [...this.prefs.collapsedBots] }
    const next = new Set(this.prefs.collapsedBots)
    const shouldCollapse = input.collapsed !== undefined ? Boolean(input.collapsed) : !next.has(bot)
    if (shouldCollapse) next.add(bot)
    else next.delete(bot)
    this.prefs.collapsedBots = [...next]
    await this.persistPrefs()
    await this.emitSnapshotFromCache(false, false)
    return { collapsedBots: [...this.prefs.collapsedBots] }
  }

  private async handleSetAllBotsCollapsed(input: {
    bots: string[]
    collapsed: boolean
  }): Promise<{ collapsedBots: string[] }> {
    await this.ensureState()
    const bots = normalizeStringArray(input?.bots)
    const next = new Set(this.prefs.collapsedBots)
    for (const bot of bots) {
      if (input.collapsed) next.add(bot)
      else next.delete(bot)
    }
    this.prefs.collapsedBots = [...next]
    await this.persistPrefs()
    await this.emitSnapshotFromCache(false, false)
    return { collapsedBots: [...this.prefs.collapsedBots] }
  }

  private async handleMarkRead(input: {
    chatId: string
    updatedAt: number
  }): Promise<{ ok: true }> {
    await this.ensureState()
    const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : ''
    if (!chatId) return { ok: true }
    const updatedAt = Number(input?.updatedAt)
    const timestamp = Math.max(
      this.prefs.readAtByChat[chatId] ?? 0,
      Number.isFinite(updatedAt) ? updatedAt : 0,
      this.now()
    )
    this.prefs.readAtByChat[chatId] = timestamp
    await this.persistPrefs()
    await this.emitSnapshotFromCache(false, false)
    return { ok: true }
  }

  private async handleSetTimeWindow(input: {
    timeWindow: TimeWindow
  }): Promise<{ ok: true }> {
    await this.ensureState()
    if (!isTimeWindow(input?.timeWindow)) {
      throw Object.assign(new Error('无效的时间窗'), { code: 'invalid_params' })
    }
    this.prefs.timeWindow = input.timeWindow
    await this.persistPrefs()
    await this.emitSnapshotFromCache(false, false)
    return { ok: true }
  }

  private async handleSetTheme(input: {
    themeOverride: ThemeOverride
  }): Promise<{ ok: true }> {
    await this.ensureState()
    if (!isThemeOverride(input?.themeOverride)) {
      throw Object.assign(new Error('无效的主题模式'), { code: 'invalid_params' })
    }
    this.prefs.themeOverride = input.themeOverride
    await this.persistPrefs()
    await this.emitSnapshotFromCache(false, false)
    return { ok: true }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
  const runtime = new HubRuntime(orca, runtimeDeps)
  activeRuntime = runtime
  runtime.start()
}

export function deactivate(): void {
  if (activeRuntime) {
    activeRuntime.dispose()
    activeRuntime = null
  }
}
