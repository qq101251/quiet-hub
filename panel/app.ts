import type { OrcaFrameApi } from 'orca/frame'
import {
  applyPinnedOrder,
  type AnswerInput,
  type AnswerResult,
  type HubChat,
  type HubSnapshot,
  type JumpInput,
  type JumpResult,
  type NeedsYouItem,
  type ThemeOverride,
  type TimeWindow
} from '../src/protocol.ts'

export const NEEDS_YOU_DEFAULT_LIMIT = 3
export const PIN_DRAG_THRESHOLD_PX = 4

export interface ReorderRect {
  top: number
  height: number
}

export interface ReorderDropTarget {
  toIndex: number
  indicatorIndex: number
  position: 'before' | 'after'
  changed: boolean
}

export function moveItemInArray<T>(
  items: readonly T[],
  fromIndex: number,
  toIndex: number
): T[] {
  const next = items.slice()
  if (
    fromIndex < 0 ||
    fromIndex >= next.length ||
    toIndex < 0 ||
    toIndex >= next.length ||
    fromIndex === toIndex
  ) {
    return next
  }
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)
  return next
}

export function computeReorderDropIndex(
  rects: readonly ReorderRect[],
  pointerY: number,
  fromIndex: number
): ReorderDropTarget {
  const count = rects.length
  if (count <= 1 || fromIndex < 0 || fromIndex >= count) {
    const safeIdx = Math.max(0, Math.min(count - 1, fromIndex))
    return { toIndex: safeIdx, indicatorIndex: safeIdx, position: 'before', changed: false }
  }

  let slot = count
  for (let i = 0; i < count; i += 1) {
    const rect = rects[i]
    const midY = rect.top + rect.height / 2
    if (pointerY < midY) {
      slot = i
      break
    }
  }

  const toIndex = slot > fromIndex ? slot - 1 : slot
  const changed = toIndex !== fromIndex

  let indicatorIndex: number
  let position: 'before' | 'after'
  if (slot <= 0) {
    indicatorIndex = 0
    position = 'before'
  } else if (slot >= count) {
    indicatorIndex = count - 1
    position = 'after'
  } else if (slot > fromIndex) {
    indicatorIndex = slot - 1
    position = 'after'
  } else {
    indicatorIndex = slot
    position = 'before'
  }

  return { toIndex, indicatorIndex, position, changed }
}

export type StatusFilter = 'working' | 'done' | null
export type OverviewChipKey = 'needs_you' | 'working' | 'done'
export type ToastTone = 'info' | 'success' | 'error'

export interface PanelUiViewState {
  timeWindow: TimeWindow
  statusFilter: StatusFilter
  query: string
  showAllNoise: boolean
  pinnedIds: ReadonlySet<string>
  hiddenIds?: ReadonlySet<string>
  collapsedBots: ReadonlySet<string>
  optimisticAnsweredNy: ReadonlySet<number>
  localReadAt: ReadonlyMap<string, number>
  nyExpandedAll?: boolean
  nySectionCollapsed?: boolean
  expandedNy?: ReadonlySet<number>
}

export interface BotGroupView {
  bot: string
  chats: HubChat[]
  collapsed: boolean
  hasWorking: boolean
}

export interface PanelViewModel {
  allActiveNeedsYouCount: number
  activeNeedsYou: NeedsYouItem[]
  visibleNeedsYou: NeedsYouItem[]
  hiddenNeedsYouCount: number
  canCollapseExtraNeeds: boolean
  nySectionCollapsed: boolean
  showNeedsSection: boolean
  workingCount: number
  doneCount: number
  pinnedChats: HubChat[]
  regularCount: number
  hiddenCount: number
  botGroups: BotGroupView[]
  showBotsSection: boolean
  allBotsCollapsed: boolean
}

export interface OverviewActionResult {
  statusFilter: StatusFilter
  nySectionCollapsed: boolean
  scrollToNeeds: boolean
  emptyNeedsToast: boolean
}

export interface HubMockConfig {
  snapshot: HubSnapshot
  hostTheme?: 'light' | 'dark'
  request?: (name: string, input?: unknown) => Promise<unknown> | unknown
}

export interface HubDebugHandle {
  pushSnapshot: (snapshot: HubSnapshot) => void
  pushToast: (message: string, tone?: ToastTone) => void
  setHostTheme: (colorScheme: 'light' | 'dark') => void
  getCalls: () => Array<{ name: string; input: unknown }>
}

declare global {
  interface Window {
    orca?: OrcaFrameApi
    __MY_HUB_MOCK__?: HubMockConfig | HubSnapshot
    __MY_HUB_DEBUG__?: HubDebugHandle
  }
}

const SVG_JUMP =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7"/><path d="M9 7h8v8"/></svg>'

const SVG_PIN =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>'

const SVG_HIDE =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'

const SVG_CHEV =
  '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>'

const SVG_THEME_AUTO =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8"/><path d="M12 16v4"/></svg>'

const SVG_THEME_LIGHT =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="M4.93 4.93l1.41 1.41"/><path d="M17.66 17.66l1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="M6.34 17.66l-1.41 1.41"/><path d="M19.07 4.93l-1.41 1.41"/></svg>'

const SVG_THEME_DARK =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z"/></svg>'

export function esc(value: unknown): string {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function fmtTitle(chat: Pick<HubChat, 'isHome' | 'title'>): string {
  if (chat.isHome || chat.title === 'Home' || !chat.title.trim()) {
    return '主聊天'
  }
  return chat.title
}

export function renderRowTitleHtml(
  chat: Pick<HubChat, 'bot' | 'isHome' | 'title'>,
  isPinnedZone: boolean
): string {
  const title = fmtTitle(chat)
  if (isPinnedZone && (chat.isHome || title === '主聊天') && chat.bot.trim()) {
    return `<span class="row-title row-title-pinned-home"><span class="row-title-bot">${esc(chat.bot)}</span><span class="row-title-home-suffix"> · ${esc(title)}</span></span>`
  }
  return `<span class="row-title">${esc(title)}</span>`
}

export function fmtAge(mins: number | null | undefined): string {
  if (mins == null || !Number.isFinite(mins) || mins <= 1) return '刚刚'
  const rounded = Math.floor(mins)
  if (rounded < 60) return `${rounded}m`
  const hours = Math.floor(rounded / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}天`
}

export function resolveNoiseNote(
  snapshot: Pick<HubSnapshot, 'warnings' | 'noiseChats' | 'stats'>,
  showAllNoise: boolean
): { text: string; title: string } {
  const warnings = Array.isArray(snapshot.warnings) ? snapshot.warnings : []
  if (warnings.length > 0) {
    return { text: warnings[0], title: warnings.join('；') }
  }
  const text = showAllNoise
    ? `已展开 ${snapshot.noiseChats.length} 条机器互发与定时`
    : `已过滤 ${snapshot.stats.noiseFilteredCount} 条机器互发与定时`
  return { text, title: '' }
}

export function getSortTimestamp(chat: HubChat): number {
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

export function getEffectiveAgeMinutes(chat: HubChat, nowMs: number): number {
  if (typeof chat.ageMinutes === 'number' && Number.isFinite(chat.ageMinutes)) {
    return Math.max(0, chat.ageMinutes)
  }
  const ts = getSortTimestamp(chat)
  if (ts > 0 && nowMs > 0) {
    return Math.max(0, Math.floor((nowMs - ts) / 60000))
  }
  return 0
}

export function startOfLocalDay(epochMs: number): number {
  const d = new Date(epochMs)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

const EMPTY_READ_AT: ReadonlyMap<string, number> = new Map()

export function matchWindow(
  chat: HubChat,
  win: TimeWindow,
  pinnedIds: ReadonlySet<string>,
  nowMs: number,
  localReadAt?: ReadonlyMap<string, number>
): boolean {
  if (
    pinnedIds.has(chat.id) ||
    chat.state === 'working' ||
    chat.hasNeedsYou ||
    isChatUnread(chat, localReadAt ?? EMPTY_READ_AT)
  ) {
    return true
  }
  const mins = getEffectiveAgeMinutes(chat, nowMs)
  if (win === '24h') return mins <= 1440
  if (win === 'today') {
    const ts = getSortTimestamp(chat)
    if (ts > 0 && nowMs > 0) {
      return ts >= startOfLocalDay(nowMs)
    }
    return mins <= 1440
  }
  if (win === '3d') return mins <= 4320
  return mins <= 10080
}

export function matchQuery(bot: string, title: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return `${bot} ${title}`.toLowerCase().includes(q)
}

export function isChatUnread(chat: HubChat, localReadAt: ReadonlyMap<string, number>): boolean {
  const localTs = localReadAt.get(chat.id)
  if (localTs !== undefined && chat.updatedAt <= localTs) {
    return false
  }
  return Boolean(chat.unread)
}

export function resolveEffectiveTheme(
  override: ThemeOverride,
  hostColorScheme: 'light' | 'dark'
): 'light' | 'dark' {
  return override === 'auto' ? hostColorScheme : override
}

export function nextThemeOverride(current: ThemeOverride): ThemeOverride {
  if (current === 'auto') return 'light'
  if (current === 'light') return 'dark'
  return 'auto'
}

export function defaultSelectedOptionIndex(item: NeedsYouItem): number {
  if (!item.options || item.options.length === 0) return -1
  const recIdx = item.options.findIndex((o) => o.recommended)
  return recIdx >= 0 ? recIdx : 0
}

export function resolveAnswerReply(
  item: NeedsYouItem,
  selectedIdx: number | undefined,
  draft: string | undefined
): string {
  const trimmedDraft = (draft ?? '').trim()
  if (trimmedDraft) {
    return trimmedDraft
  }
  const idx = selectedIdx !== undefined ? selectedIdx : defaultSelectedOptionIndex(item)
  if (idx >= 0 && item.options[idx]) {
    return item.options[idx].label.trim()
  }
  return ''
}

export function resolveJumpSuccessMessage(result: JumpResult, fallbackLabel?: string): string | null {
  if (!result.ok) return null
  if (result.jumped === false && !result.message) return null
  return result.message || fallbackLabel || null
}

export function buildFallbackAvatar(botName: string): string {
  const ch = (botName || '?').trim().charAt(0) || '?'
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="18" fill="#3b82f6"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#fff" font-size="28" font-family="sans-serif" font-weight="700">${esc(ch)}</text></svg>`
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
}

export function mergeAvatarCache(
  cache: Map<string, string>,
  avatars: Record<string, string> | null | undefined
): void {
  if (!avatars) return
  for (const [botName, uri] of Object.entries(avatars)) {
    if (typeof uri === 'string' && uri.trim()) {
      cache.set(botName, uri)
    }
  }
}

export function resolveAvatar(
  botName: string,
  snapshotAvatars: Record<string, string> | null | undefined,
  resolvedAvatarCache: ReadonlyMap<string, string>,
  fallbackAvatarCache?: Map<string, string>
): string {
  const fromSnapshot = snapshotAvatars?.[botName]
  if (typeof fromSnapshot === 'string' && fromSnapshot.trim()) {
    return fromSnapshot
  }
  const fromResolved = resolvedAvatarCache.get(botName)
  if (fromResolved) {
    return fromResolved
  }
  let cachedFallback = fallbackAvatarCache?.get(botName)
  if (!cachedFallback) {
    cachedFallback = buildFallbackAvatar(botName)
    fallbackAvatarCache?.set(botName, cachedFallback)
  }
  return cachedFallback
}

export function applyOverviewChipAction(
  chip: OverviewChipKey,
  current: {
    statusFilter: StatusFilter
    nySectionCollapsed: boolean
    allActiveNeedsYouCount: number
  }
): OverviewActionResult {
  if (chip === 'needs_you') {
    return {
      statusFilter: null,
      nySectionCollapsed: false,
      scrollToNeeds: current.allActiveNeedsYouCount > 0,
      emptyNeedsToast: current.allActiveNeedsYouCount === 0
    }
  }
  return {
    statusFilter: current.statusFilter === chip ? null : chip,
    nySectionCollapsed: current.nySectionCollapsed,
    scrollToNeeds: false,
    emptyNeedsToast: false
  }
}

export function computeViewModel(snapshot: HubSnapshot, ui: PanelUiViewState): PanelViewModel {
  const nowMs = snapshot.generatedAt || Date.now()
  const hasQuery = Boolean(ui.query.trim())
  const allActiveNy = snapshot.needsYouItems.filter(
    (it) => !it.pendingAnswered && !ui.optimisticAnsweredNy.has(it.number)
  )
  const activeNeedsYou = allActiveNy.filter((it) => matchQuery(it.bot, it.title, ui.query))
  const showNeedsSection = !ui.statusFilter && (activeNeedsYou.length > 0 || hasQuery)

  const nyExpandedAll = Boolean(ui.nyExpandedAll)
  const nySectionCollapsed = Boolean(ui.nySectionCollapsed) && !hasQuery
  let visibleNeedsYou: NeedsYouItem[]
  if (nySectionCollapsed) {
    visibleNeedsYou = []
  } else if (hasQuery || nyExpandedAll || activeNeedsYou.length <= NEEDS_YOU_DEFAULT_LIMIT) {
    visibleNeedsYou = activeNeedsYou
  } else {
    visibleNeedsYou = activeNeedsYou.filter(
      (it, idx) => idx < NEEDS_YOU_DEFAULT_LIMIT || Boolean(ui.expandedNy?.has(it.number))
    )
  }
  const hiddenNeedsYouCount = nySectionCollapsed
    ? 0
    : Math.max(0, activeNeedsYou.length - visibleNeedsYou.length)
  const canCollapseExtraNeeds =
    !nySectionCollapsed &&
    !hasQuery &&
    nyExpandedAll &&
    activeNeedsYou.length > NEEDS_YOU_DEFAULT_LIMIT

  const hiddenIds = ui.hiddenIds ?? new Set<string>()
  const pool = ui.showAllNoise
    ? [...snapshot.myChats, ...snapshot.noiseChats]
    : [...snapshot.myChats]
  const winPool = pool.filter((c) =>
    matchWindow(c, ui.timeWindow, ui.pinnedIds, nowMs, ui.localReadAt)
  )
  const hiddenCount = winPool.filter((c) => !ui.pinnedIds.has(c.id) && hiddenIds.has(c.id)).length
  const unhiddenWinPool = winPool.filter((c) => ui.pinnedIds.has(c.id) || !hiddenIds.has(c.id))

  const workingCount = unhiddenWinPool.filter((c) => c.state === 'working').length
  const doneCount = unhiddenWinPool.filter((c) => c.state !== 'working').length

  const matchStatus = (c: HubChat): boolean => {
    if (ui.statusFilter === 'working') return c.state === 'working'
    if (ui.statusFilter === 'done') return c.state !== 'working'
    return true
  }

  const visible = unhiddenWinPool.filter(
    (c) => matchStatus(c) && matchQuery(c.bot, fmtTitle(c), ui.query)
  )
  const pinnedRank = new Map<string, number>()
  let pinOrder = 0
  for (const id of ui.pinnedIds) {
    pinnedRank.set(id, pinOrder)
    pinOrder += 1
  }
  const pinnedChats = visible
    .filter((c) => ui.pinnedIds.has(c.id))
    .sort((left, right) => (pinnedRank.get(left.id) ?? 0) - (pinnedRank.get(right.id) ?? 0))
  const regular = visible
    .filter((c) => !ui.pinnedIds.has(c.id))
    .sort((left, right) => {
      const delta = getSortTimestamp(right) - getSortTimestamp(left)
      if (delta !== 0) return delta
      return (right.lastActivityAt ?? right.updatedAt) - (left.lastActivityAt ?? left.updatedAt)
    })

  const groupMap = new Map<string, HubChat[]>()
  for (const chat of regular) {
    let list = groupMap.get(chat.bot)
    if (!list) {
      list = []
      groupMap.set(chat.bot, list)
    }
    list.push(chat)
  }

  const botGroups: BotGroupView[] = Array.from(groupMap.entries())
    .map(([bot, chats]) => ({
      bot,
      chats,
      collapsed: ui.collapsedBots.has(bot),
      hasWorking: chats.some((c) => c.state === 'working'),
      maxSortTs: chats.reduce((max, c) => Math.max(max, getSortTimestamp(c)), 0)
    }))
    .sort((left, right) => right.maxSortTs - left.maxSortTs)
    .map(({ bot, chats, collapsed, hasWorking }) => ({ bot, chats, collapsed, hasWorking }))

  const showBotsSection = true
  const allBotsCollapsed =
    botGroups.length > 0 && botGroups.every((g) => ui.collapsedBots.has(g.bot))

  return {
    allActiveNeedsYouCount: allActiveNy.length,
    activeNeedsYou,
    visibleNeedsYou,
    hiddenNeedsYouCount,
    canCollapseExtraNeeds,
    nySectionCollapsed,
    showNeedsSection,
    workingCount,
    doneCount,
    pinnedChats,
    regularCount: regular.length,
    hiddenCount,
    botGroups,
    showBotsSection,
    allBotsCollapsed
  }
}

function truncateText(text: string, maxLen: number): string {
  const s = text.trim()
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s
}

interface HubBridge {
  requestSnapshot(input?: { force?: boolean }): Promise<HubSnapshot>
  requestJump(input: JumpInput): Promise<JumpResult>
  requestAnswer(input: AnswerInput): Promise<AnswerResult>
  requestTogglePin(chatId: string): Promise<{ pinnedIds: string[] }>
  requestReorderPins(pinnedIds: string[]): Promise<{ pinnedIds: string[] }>
  requestToggleHide(chatId: string, hidden?: boolean): Promise<{ hiddenIds: string[] }>
  requestRestoreHidden(): Promise<{ hiddenIds: string[] }>
  requestToggleBotCollapse(bot: string, collapsed?: boolean): Promise<{ collapsedBots: string[] }>
  requestSetAllBotsCollapsed(bots: string[], collapsed: boolean): Promise<{ collapsedBots: string[] }>
  requestMarkRead(chatId: string, updatedAt: number): Promise<{ ok: true }>
  requestSetTimeWindow(timeWindow: TimeWindow): Promise<{ ok: true }>
  requestSetTheme(themeOverride: ThemeOverride): Promise<{ ok: true }>
  onUpdated(handler: (snapshot: HubSnapshot) => void): () => void
  onToast(handler: (payload: { message: string; tone?: ToastTone }) => void): () => void
  onTheme(handler: (payload: { colorScheme: 'light' | 'dark' }) => void): () => void
  initialHostTheme(): 'light' | 'dark'
}

function detectDomTheme(): 'light' | 'dark' {
  const cls = document.documentElement.classList
  if (cls.contains('dark')) return 'dark'
  if (cls.contains('light')) return 'light'
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

function isHubSnapshot(value: unknown): value is HubSnapshot {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'myChats' in value &&
      'needsYouItems' in value &&
      'prefs' in value
  )
}

function createBridge(): HubBridge {
  const frameOrca = window.orca
  if (frameOrca?.plugin) {
    return {
      requestSnapshot: (input) =>
        input
          ? (
              frameOrca.plugin.request as (
                name: 'hub.snapshot',
                arg?: { force?: boolean }
              ) => Promise<HubSnapshot>
            )('hub.snapshot', input)
          : frameOrca.plugin.request('hub.snapshot'),
      requestJump: (input) => frameOrca.plugin.request('hub.jump', input),
      requestAnswer: (input) => frameOrca.plugin.request('hub.answer', input),
      requestTogglePin: (chatId) => frameOrca.plugin.request('hub.togglePin', { chatId }),
      requestReorderPins: (pinnedIds) =>
        frameOrca.plugin.request('hub.reorderPins', { pinnedIds }),
      requestToggleHide: (chatId, hidden) =>
        frameOrca.plugin.request(
          'hub.toggleHide',
          hidden !== undefined ? { chatId, hidden } : { chatId }
        ),
      requestRestoreHidden: () => frameOrca.plugin.request('hub.restoreHidden'),
      requestToggleBotCollapse: (bot, collapsed) =>
        frameOrca.plugin.request('hub.toggleBotCollapse', { bot, collapsed }),
      requestSetAllBotsCollapsed: (bots, collapsed) =>
        frameOrca.plugin.request('hub.setAllBotsCollapsed', { bots, collapsed }),
      requestMarkRead: (chatId, updatedAt) =>
        frameOrca.plugin.request('hub.markRead', { chatId, updatedAt }),
      requestSetTimeWindow: (timeWindow) =>
        frameOrca.plugin.request('hub.setTimeWindow', { timeWindow }),
      requestSetTheme: (themeOverride) =>
        frameOrca.plugin.request('hub.setTheme', { themeOverride }),
      onUpdated: (handler) => {
        const sub = frameOrca.plugin.on('hub.updated', handler)
        return () => sub.dispose()
      },
      onToast: (handler) => {
        const sub = frameOrca.plugin.on('hub.toast', handler)
        return () => sub.dispose()
      },
      onTheme: (handler) => {
        const sub = frameOrca.on('theme', handler)
        return () => sub.dispose()
      },
      initialHostTheme: () => detectDomTheme()
    }
  }

  // Standalone / Playwright preview mock fallback via window.__MY_HUB_MOCK__
  const rawMock = window.__MY_HUB_MOCK__
  const mockConfig: HubMockConfig | null = rawMock
    ? isHubSnapshot(rawMock)
      ? { snapshot: rawMock }
      : rawMock
    : null

  const updatedListeners = new Set<(snapshot: HubSnapshot) => void>()
  const toastListeners = new Set<(payload: { message: string; tone?: ToastTone }) => void>()
  const themeListeners = new Set<(payload: { colorScheme: 'light' | 'dark' }) => void>()
  const calls: Array<{ name: string; input: unknown }> = []

  let mockSnapshot: HubSnapshot | null = mockConfig
    ? structuredClone(mockConfig.snapshot)
    : null

  window.__MY_HUB_DEBUG__ = {
    pushSnapshot: (snapshot) => {
      mockSnapshot = structuredClone(snapshot)
      updatedListeners.forEach((fn) => fn(structuredClone(snapshot)))
    },
    pushToast: (message, tone) => {
      toastListeners.forEach((fn) => fn({ message, tone }))
    },
    setHostTheme: (colorScheme) => {
      themeListeners.forEach((fn) => fn({ colorScheme }))
    },
    getCalls: () => calls.slice()
  }

  async function mockRequest<T>(name: string, input: unknown): Promise<T> {
    calls.push({ name, input })
    if (mockConfig?.request) {
      return (await mockConfig.request(name, input)) as T
    }
    if (!mockSnapshot) {
      throw new Error('当前不在 Orca 宿主中，且未注入预览数据。')
    }
    if (name === 'hub.snapshot') {
      return structuredClone(mockSnapshot) as T
    }
    if (name === 'hub.jump') {
      const inp = input as JumpInput
      if (inp.chatId) mockSnapshot.activeChatId = inp.chatId
      return { ok: true } as T
    }
    if (name === 'hub.answer') {
      const inp = input as AnswerInput
      mockSnapshot.needsYouItems = mockSnapshot.needsYouItems.filter(
        (it) => it.number !== inp.number
      )
      return { ok: true, message: '已提交拍板' } as T
    }
    if (name === 'hub.togglePin') {
      const { chatId } = input as { chatId: string }
      const set = new Set(mockSnapshot.prefs.pinnedIds)
      if (set.has(chatId)) {
        set.delete(chatId)
      } else {
        set.add(chatId)
        if (Array.isArray(mockSnapshot.prefs.hiddenIds)) {
          mockSnapshot.prefs.hiddenIds = mockSnapshot.prefs.hiddenIds.filter((id) => id !== chatId)
        }
      }
      mockSnapshot.prefs.pinnedIds = Array.from(set)
      return { pinnedIds: mockSnapshot.prefs.pinnedIds } as T
    }
    if (name === 'hub.reorderPins') {
      const inp = input as { pinnedIds?: string[] }
      const requested = Array.isArray(inp?.pinnedIds) ? inp.pinnedIds : []
      mockSnapshot.prefs.pinnedIds = applyPinnedOrder(mockSnapshot.prefs.pinnedIds, requested)
      return { pinnedIds: mockSnapshot.prefs.pinnedIds.slice() } as T
    }
    if (name === 'hub.toggleHide') {
      const { chatId, hidden } = input as { chatId: string; hidden?: boolean }
      const current = Array.isArray(mockSnapshot.prefs.hiddenIds) ? mockSnapshot.prefs.hiddenIds : []
      const set = new Set(current)
      const shouldHide = hidden !== undefined ? Boolean(hidden) : !set.has(chatId)
      if (shouldHide && mockSnapshot.prefs.pinnedIds.includes(chatId)) {
        return { hiddenIds: Array.from(set) } as T
      }
      if (shouldHide) set.add(chatId)
      else set.delete(chatId)
      mockSnapshot.prefs.hiddenIds = Array.from(set)
      return { hiddenIds: mockSnapshot.prefs.hiddenIds } as T
    }
    if (name === 'hub.restoreHidden') {
      mockSnapshot.prefs.hiddenIds = []
      return { hiddenIds: [] } as T
    }
    if (name === 'hub.toggleBotCollapse') {
      const { bot, collapsed } = input as { bot: string; collapsed?: boolean }
      const set = new Set(mockSnapshot.prefs.collapsedBots)
      const next = collapsed !== undefined ? collapsed : !set.has(bot)
      if (next) set.add(bot)
      else set.delete(bot)
      mockSnapshot.prefs.collapsedBots = Array.from(set)
      return { collapsedBots: mockSnapshot.prefs.collapsedBots } as T
    }
    if (name === 'hub.setAllBotsCollapsed') {
      const { bots, collapsed } = input as { bots: string[]; collapsed: boolean }
      const set = new Set(mockSnapshot.prefs.collapsedBots)
      for (const bot of bots) {
        if (collapsed) set.add(bot)
        else set.delete(bot)
      }
      mockSnapshot.prefs.collapsedBots = Array.from(set)
      return { collapsedBots: mockSnapshot.prefs.collapsedBots } as T
    }
    if (name === 'hub.markRead') {
      const { chatId, updatedAt } = input as { chatId: string; updatedAt: number }
      mockSnapshot.prefs.readAtByChat[chatId] = updatedAt
      for (const c of [...mockSnapshot.myChats, ...mockSnapshot.noiseChats]) {
        if (c.id === chatId && c.updatedAt <= updatedAt) c.unread = false
      }
      return { ok: true } as T
    }
    if (name === 'hub.setTimeWindow') {
      const { timeWindow } = input as { timeWindow: TimeWindow }
      mockSnapshot.prefs.timeWindow = timeWindow
      return { ok: true } as T
    }
    if (name === 'hub.setTheme') {
      const { themeOverride } = input as { themeOverride: ThemeOverride }
      mockSnapshot.prefs.themeOverride = themeOverride
      return { ok: true } as T
    }
    throw new Error(`未知请求: ${name}`)
  }

  return {
    requestSnapshot: (input) => mockRequest<HubSnapshot>('hub.snapshot', input),
    requestJump: (input) => mockRequest<JumpResult>('hub.jump', input),
    requestAnswer: (input) => mockRequest<AnswerResult>('hub.answer', input),
    requestTogglePin: (chatId) => mockRequest<{ pinnedIds: string[] }>('hub.togglePin', { chatId }),
    requestReorderPins: (pinnedIds) =>
      mockRequest<{ pinnedIds: string[] }>('hub.reorderPins', { pinnedIds }),
    requestToggleHide: (chatId, hidden) =>
      mockRequest<{ hiddenIds: string[] }>(
        'hub.toggleHide',
        hidden !== undefined ? { chatId, hidden } : { chatId }
      ),
    requestRestoreHidden: () => mockRequest<{ hiddenIds: string[] }>('hub.restoreHidden', {}),
    requestToggleBotCollapse: (bot, collapsed) =>
      mockRequest<{ collapsedBots: string[] }>('hub.toggleBotCollapse', { bot, collapsed }),
    requestSetAllBotsCollapsed: (bots, collapsed) =>
      mockRequest<{ collapsedBots: string[] }>('hub.setAllBotsCollapsed', { bots, collapsed }),
    requestMarkRead: (chatId, updatedAt) =>
      mockRequest<{ ok: true }>('hub.markRead', { chatId, updatedAt }),
    requestSetTimeWindow: (timeWindow) =>
      mockRequest<{ ok: true }>('hub.setTimeWindow', { timeWindow }),
    requestSetTheme: (themeOverride) =>
      mockRequest<{ ok: true }>('hub.setTheme', { themeOverride }),
    onUpdated: (handler) => {
      updatedListeners.add(handler)
      return () => updatedListeners.delete(handler)
    },
    onToast: (handler) => {
      toastListeners.add(handler)
      return () => toastListeners.delete(handler)
    },
    onTheme: (handler) => {
      themeListeners.add(handler)
      return () => themeListeners.delete(handler)
    },
    initialHostTheme: () => mockConfig?.hostTheme ?? detectDomTheme()
  }
}

export function bootstrapPanel(): void {
  const sidebarEl = document.getElementById('sidebar')
  if (!sidebarEl) return

  const bridge = createBridge()

  const overviewBar = document.getElementById('overviewBar') as HTMLElement
  const ovNeedsEl = document.getElementById('ovNeeds') as HTMLElement
  const ovWorkingEl = document.getElementById('ovWorking') as HTMLElement
  const ovDoneEl = document.getElementById('ovDone') as HTMLElement
  const searchInput = document.getElementById('searchInput') as HTMLInputElement
  const winTabsEl = document.getElementById('winTabs') as HTMLElement
  const sidebarScroll = document.getElementById('sidebarScroll') as HTMLElement
  const loadingView = document.getElementById('loadingView') as HTMLElement
  const errorView = document.getElementById('errorView') as HTMLElement
  const errorMsgEl = document.getElementById('errorMsg') as HTMLElement
  const btnRetry = document.getElementById('btnRetry') as HTMLButtonElement
  const sectionsWrap = document.getElementById('sectionsWrap') as HTMLElement
  const secNeeds = document.getElementById('secNeeds') as HTMLElement
  const nyCountEl = document.getElementById('nyCount') as HTMLElement
  const btnToggleNeedsSection = document.getElementById('btnToggleNeedsSection') as HTMLButtonElement
  const nyBodyEl = document.getElementById('nyBody') as HTMLElement
  const nyListEl = document.getElementById('nyList') as HTMLElement
  const btnNeedsMore = document.getElementById('btnNeedsMore') as HTMLButtonElement
  const secPinned = document.getElementById('secPinned') as HTMLElement
  const pinCountEl = document.getElementById('pinCount') as HTMLElement
  const pinListEl = document.getElementById('pinList') as HTMLElement
  const secBots = document.getElementById('secBots') as HTMLElement
  const chatCountEl = document.getElementById('chatCount') as HTMLElement
  const btnClearFilter = document.getElementById('btnClearFilter') as HTMLButtonElement
  const btnToggleAllBots = document.getElementById('btnToggleAllBots') as HTMLButtonElement
  const botGroupsEl = document.getElementById('botGroups') as HTMLElement
  const hiddenBarEl = document.getElementById('hiddenBar') as HTMLElement
  const btnRestoreHidden = document.getElementById('btnRestoreHidden') as HTMLButtonElement
  const noiseNoteEl = document.getElementById('noiseNote') as HTMLElement
  const noiseToggleEl = document.getElementById('noiseToggle') as HTMLElement
  const noiseSwitchEl = document.getElementById('noiseSwitch') as HTMLElement
  const btnTheme = document.getElementById('btnTheme') as HTMLButtonElement
  const toastEl = document.getElementById('toast') as HTMLElement
  const toastMsgEl = document.getElementById('toastMsg') as HTMLElement

  let snapshot: HubSnapshot | null = null
  let hostColorScheme: 'light' | 'dark' = bridge.initialHostTheme()
  let themeOverride: ThemeOverride = 'auto'
  let timeWindow: TimeWindow = '24h'
  let statusFilter: StatusFilter = null
  let query = ''
  let showAllNoise = false
  let activeChatId: string | null = null
  let nyExpandedAll = false
  let nySectionCollapsed = false

  const pinnedIds = new Set<string>()
  const hiddenIds = new Set<string>()
  const collapsedBots = new Set<string>()
  const expandedNy = new Set<number>()
  const selectedOpt = new Map<number, number>()
  const draftText = new Map<number, string>()
  const submittingNy = new Set<number>()
  const optimisticAnsweredNy = new Set<number>()
  const localReadAt = new Map<string, number>()

  const inFlight = {
    pin: 0,
    hide: 0,
    collapse: 0,
    timeWindow: 0,
    theme: 0,
    jump: 0
  }

  interface PinDragState {
    pointerId: number
    chatId: string
    fromIndex: number
    startX: number
    startY: number
    rowEl: HTMLElement
    active: boolean
    rows: HTMLElement[]
    rects: ReorderRect[]
    drop: ReorderDropTarget | null
  }

  let pinDrag: PinDragState | null = null
  let suppressNextPinClick = false
  let suppressPinClickTimer: ReturnType<typeof setTimeout> | null = null
  let pendingRenderAfterDrag = false

  let toastTimer: ReturnType<typeof setTimeout> | null = null
  const resolvedAvatarCache = new Map<string, string>()
  const fallbackAvatarCache = new Map<string, string>()

  function getAvatar(botName: string): string {
    return resolveAvatar(botName, snapshot?.avatars, resolvedAvatarCache, fallbackAvatarCache)
  }

  function showToast(message: string, tone: ToastTone = 'info'): void {
    toastMsgEl.textContent = message
    toastEl.classList.remove('tone-error')
    if (tone === 'error') {
      toastEl.classList.add('tone-error')
    }
    toastEl.classList.add('show')
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('show')
    }, 3200)
  }

  function applyTheme(): void {
    const effective = resolveEffectiveTheme(themeOverride, hostColorScheme)
    document.documentElement.setAttribute('data-theme', effective)

    if (themeOverride === 'auto') {
      btnTheme.innerHTML = SVG_THEME_AUTO
      const label = `主题：跟随 Orca（当前${effective === 'dark' ? '深色' : '亮色'}，点击切换）`
      btnTheme.title = label
      btnTheme.setAttribute('aria-label', label)
    } else if (themeOverride === 'light') {
      btnTheme.innerHTML = SVG_THEME_LIGHT
      btnTheme.title = '主题：清透亮色（点击切换）'
      btnTheme.setAttribute('aria-label', '主题：清透亮色（点击切换）')
    } else {
      btnTheme.innerHTML = SVG_THEME_DARK
      btnTheme.title = '主题：通透深色（点击切换）'
      btnTheme.setAttribute('aria-label', '主题：通透深色（点击切换）')
    }
  }

  function syncWindowButtons(): void {
    winTabsEl.querySelectorAll<HTMLButtonElement>('[data-win]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.win === timeWindow)
    })
  }

  function buildOptionsHtml(item: NeedsYouItem, sel: number): string {
    return item.options
      .map((opt, idx) => {
        const detailHtml = opt.detail
          ? `<span class="ny-opt-detail">${esc(opt.detail)}</span>`
          : ''
        return `
          <button type="button" class="ny-opt ${sel === idx ? 'selected' : ''}" data-ny-opt="${item.number}" data-idx="${idx}">
            <span class="ny-opt-main">
              <span>${esc(opt.label)}</span>
              ${detailHtml}
            </span>
            ${opt.recommended ? '<span class="rec-tag">推荐</span>' : ''}
          </button>
        `
      })
      .join('')
  }

  function createNeedsYouCard(item: NeedsYouItem): HTMLElement {
    const exp = expandedNy.has(item.number)
    const sel = selectedOpt.has(item.number)
      ? (selectedOpt.get(item.number) ?? -1)
      : defaultSelectedOptionIndex(item)
    const draft = draftText.get(item.number) ?? ''
    const isSubmitting = submittingNy.has(item.number)
    const jumpTitle = item.chatTitle
      ? `跳去对应会话：${item.bot} · ${item.chatTitle}`
      : `跳去对应会话：${item.bot}`

    const article = document.createElement('article')
    article.className = `ny-card${exp ? ' expanded' : ''}`
    article.dataset.nyCard = String(item.number)
    article.innerHTML = `
      <div class="ny-head" data-ny-toggle="${item.number}" title="点击展开或收起拍板内容">
        <div class="ny-av-wrap">
          <img class="ny-av" src="${esc(getAvatar(item.bot))}" alt="${esc(item.bot)}" />
          <span class="ny-av-badge"></span>
        </div>
        <div class="ny-title-col">
          <div class="ny-title">${esc(item.title)}</div>
        </div>
        <button type="button" class="ny-jump-btn" data-ny-jump="${item.number}" title="${esc(jumpTitle)}" aria-label="跳去对应会话">${SVG_JUMP}</button>
      </div>
      <div class="ny-drawer">
        <div class="ny-body-scroll"${item.comment.trim() ? '' : ' hidden'}>${esc(item.comment)}</div>
        <div class="ny-q-wrap">
          <div class="ny-q"${item.question.trim() ? '' : ' hidden'}>${esc(item.question)}</div>
          <div class="ny-opts"${item.options.length > 0 ? '' : ' hidden'}>${buildOptionsHtml(item, sel)}</div>
          <input type="text" class="ny-input" data-ny-draft="${item.number}" value="${esc(draft)}" placeholder="或直接输入你的拍板意见..." />
        </div>
        <div class="ny-foot">
          <button type="button" class="foot-jump" data-ny-jump="${item.number}">跳去对应会话 ${SVG_JUMP}</button>
          <button type="button" class="foot-submit" data-ny-submit="${item.number}"${isSubmitting ? ' disabled' : ''}>${isSubmitting ? '提交中...' : '提交拍板'}</button>
        </div>
      </div>
    `
    article.dataset.optsSig = JSON.stringify({ sel, opts: item.options })
    return article
  }

  function patchNeedsYouCard(card: HTMLElement, item: NeedsYouItem): void {
    const exp = expandedNy.has(item.number)
    card.classList.toggle('expanded', exp)

    const avatarEl = card.querySelector<HTMLImageElement>('.ny-av')
    const desiredAvatar = getAvatar(item.bot)
    if (avatarEl && avatarEl.getAttribute('src') !== desiredAvatar) {
      avatarEl.src = desiredAvatar
      avatarEl.alt = item.bot
    }

    const titleEl = card.querySelector<HTMLElement>('.ny-title')
    if (titleEl && titleEl.textContent !== item.title) {
      titleEl.textContent = item.title
    }

    const jumpBtn = card.querySelector<HTMLButtonElement>('.ny-jump-btn')
    if (jumpBtn) {
      const jumpTitle = item.chatTitle
        ? `跳去对应会话：${item.bot} · ${item.chatTitle}`
        : `跳去对应会话：${item.bot}`
      if (jumpBtn.title !== jumpTitle) jumpBtn.title = jumpTitle
    }

    const bodyEl = card.querySelector<HTMLElement>('.ny-body-scroll')
    if (bodyEl) {
      bodyEl.hidden = !item.comment.trim()
      if (bodyEl.textContent !== item.comment) {
        const prevBodyScroll = bodyEl.scrollTop
        bodyEl.textContent = item.comment
        bodyEl.scrollTop = prevBodyScroll
      }
    }

    const qEl = card.querySelector<HTMLElement>('.ny-q')
    if (qEl) {
      qEl.hidden = !item.question.trim()
      if (qEl.textContent !== item.question) {
        qEl.textContent = item.question
      }
    }

    const sel = selectedOpt.has(item.number)
      ? (selectedOpt.get(item.number) ?? -1)
      : defaultSelectedOptionIndex(item)
    const optsSig = JSON.stringify({ sel, opts: item.options })
    const optsEl = card.querySelector<HTMLElement>('.ny-opts')
    if (optsEl) {
      optsEl.hidden = item.options.length === 0
      if (card.dataset.optsSig !== optsSig) {
        optsEl.innerHTML = buildOptionsHtml(item, sel)
        card.dataset.optsSig = optsSig
      }
    }

    // Never overwrite or disturb an actively focused input (protects typing & IME)
    const inputEl = card.querySelector<HTMLInputElement>('.ny-input')
    if (inputEl && document.activeElement !== inputEl) {
      const desiredDraft = draftText.get(item.number) ?? ''
      if (inputEl.value !== desiredDraft) {
        inputEl.value = desiredDraft
      }
    }

    const submitBtn = card.querySelector<HTMLButtonElement>('.foot-submit')
    if (submitBtn) {
      const isSubmitting = submittingNy.has(item.number)
      submitBtn.disabled = isSubmitting
      const label = isSubmitting ? '提交中...' : '提交拍板'
      if (submitBtn.textContent !== label) submitBtn.textContent = label
    }
  }

  function reconcileNeedsYouList(items: NeedsYouItem[]): void {
    if (items.length === 0) {
      if (!nyListEl.querySelector('.empty-hint') || nyListEl.querySelector('[data-ny-card]')) {
        nyListEl.innerHTML = '<div class="empty-hint">当前没有待你拍板的事项</div>'
      }
      return
    }

    const emptyEl = nyListEl.querySelector('.empty-hint')
    if (emptyEl) emptyEl.remove()

    const existingByNum = new Map<number, HTMLElement>()
    nyListEl.querySelectorAll<HTMLElement>('article[data-ny-card]').forEach((el) => {
      const num = Number(el.dataset.nyCard)
      if (Number.isFinite(num)) existingByNum.set(num, el)
    })

    const nextNumbers = new Set(items.map((it) => it.number))
    for (const [num, el] of existingByNum.entries()) {
      if (!nextNumbers.has(num)) {
        el.remove()
        existingByNum.delete(num)
      }
    }

    const desiredNodes: HTMLElement[] = items.map((item) => {
      const existing = existingByNum.get(item.number)
      if (existing) {
        patchNeedsYouCard(existing, item)
        return existing
      }
      return createNeedsYouCard(item)
    })

    // Sync DOM order while avoiding moving any card that currently holds active focus
    const activeEl = document.activeElement
    for (let i = 0; i < desiredNodes.length; i += 1) {
      const desired = desiredNodes[i]
      const currentAtIndex = nyListEl.children[i] as HTMLElement | undefined
      if (currentAtIndex === desired) continue
      if (activeEl && desired.contains(activeEl)) {
        // Keep focused card stationary; move the blocking sibling after it instead
        if (currentAtIndex) {
          nyListEl.insertBefore(currentAtIndex, desired.nextSibling)
          i -= 1
        }
        continue
      }
      nyListEl.insertBefore(desired, currentAtIndex ?? null)
    }
  }

  function renderChatRow(chat: HubChat, isPinnedZone: boolean, nowMs: number): string {
    const title = fmtTitle(chat)
    const isAct = activeChatId === chat.id
    const isPin = pinnedIds.has(chat.id)
    const isUnread = isChatUnread(chat, localReadAt)
    const isWork = chat.state === 'working'
    const isNeeds = chat.hasNeedsYou
    const age = fmtAge(getEffectiveAgeMinutes(chat, nowMs))

    const indicator = isWork
      ? '<span class="spinner" title="进行中"></span>'
      : isNeeds
        ? '<span class="dot dot-needs" title="待拍板"></span>'
        : isUnread
          ? '<span class="dot dot-unread" title="刚跑完未读"></span>'
          : '<span class="dot dot-done" title="已完成"></span>'

    const leadHtml = isPinnedZone
      ? `<span class="pin-av-wrap"><img class="pin-av" src="${esc(getAvatar(chat.bot))}" alt="${esc(chat.bot)}" /></span><span class="pin-status-inline">${indicator}</span>`
      : `<span class="st-slot">${indicator}</span>`

    const noiseBadge =
      chat.origin === 'bot_mail'
        ? '<span class="noise-tag">邮件</span>'
        : chat.origin === 'automation'
          ? '<span class="noise-tag">定时</span>'
          : ''

    const cls = [
      'chat-row',
      isAct ? 'active' : '',
      isUnread ? 'unread' : '',
      isWork ? 'working' : ''
    ]
      .filter(Boolean)
      .join(' ')

    const hideBtnHtml = isPinnedZone
      ? ''
      : `<button type="button" class="hide-btn" data-hide-id="${esc(chat.id)}" title="隐藏此会话" aria-label="隐藏此会话">${SVG_HIDE}</button>`

    return `
      <div class="${cls}" data-chat-id="${esc(chat.id)}"${isPinnedZone ? ' tabindex="0"' : ''} title="${esc(chat.bot)} · ${esc(title)}">
        ${leadHtml}
        ${renderRowTitleHtml(chat, isPinnedZone)}
        ${noiseBadge}
        <span class="row-age">${esc(age)}</span>
        ${hideBtnHtml}
        <button type="button" class="pin-btn ${isPin ? 'pinned' : ''}" data-pin-id="${esc(chat.id)}" title="${isPin ? '取消置顶' : '置顶会话'}" aria-label="${isPin ? '取消置顶' : '置顶会话'}">${SVG_PIN}</button>
      </div>
    `
  }

  function render(): void {
    if (!snapshot) return

    const prevScrollTop = sidebarScroll.scrollTop
    const nowMs = snapshot.generatedAt || Date.now()
    const vm = computeViewModel(snapshot, {
      timeWindow,
      statusFilter,
      query,
      showAllNoise,
      pinnedIds,
      hiddenIds,
      collapsedBots,
      optimisticAnsweredNy,
      localReadAt,
      nyExpandedAll,
      nySectionCollapsed,
      expandedNy
    })

    // 1. Overview bar counts & active chip states (needs_you never enters persistent active state)
    ovNeedsEl.textContent = String(vm.allActiveNeedsYouCount)
    ovWorkingEl.textContent = String(vm.workingCount)
    ovDoneEl.textContent = String(vm.doneCount)
    overviewBar.querySelectorAll<HTMLButtonElement>('[data-ov]').forEach((btn) => {
      const key = btn.dataset.ov
      const isActive = key !== 'needs_you' && statusFilter === key
      btn.classList.toggle('active', isActive)
      if (key !== 'needs_you') {
        btn.setAttribute('aria-pressed', String(isActive))
      }
    })

    // 2. Needs You section (keyed in-place reconciliation, preserves focus, drafts & fold states)
    const hasQuery = Boolean(query.trim())
    nyCountEl.textContent = String(vm.activeNeedsYou.length)
    secNeeds.style.display = vm.showNeedsSection ? 'block' : 'none'
    secNeeds.classList.toggle('collapsed', vm.nySectionCollapsed)
    nyBodyEl.hidden = vm.nySectionCollapsed

    btnToggleNeedsSection.hidden = vm.activeNeedsYou.length === 0 || hasQuery
    btnToggleNeedsSection.textContent = vm.nySectionCollapsed ? '展开' : '折叠'
    btnToggleNeedsSection.setAttribute('aria-expanded', String(!vm.nySectionCollapsed))

    if (!vm.nySectionCollapsed) {
      reconcileNeedsYouList(vm.visibleNeedsYou)
      if (vm.hiddenNeedsYouCount > 0) {
        btnNeedsMore.hidden = false
        btnNeedsMore.textContent = `展开其余 ${vm.hiddenNeedsYouCount} 条待拍板 ▾`
      } else if (vm.canCollapseExtraNeeds) {
        btnNeedsMore.hidden = false
        btnNeedsMore.textContent = '收起多余待拍板 ▴'
      } else {
        btnNeedsMore.hidden = true
      }
    }

    // 3. Pinned section
    pinCountEl.textContent = String(vm.pinnedChats.length)
    secPinned.style.display = vm.pinnedChats.length > 0 ? 'block' : 'none'
    if (pinDrag?.active) {
      pendingRenderAfterDrag = true
    } else {
      pinListEl.innerHTML = vm.pinnedChats.map((c) => renderChatRow(c, true, nowMs)).join('')
    }

    // 4. Bot groups section + explicit removable status filter pill
    chatCountEl.textContent = String(vm.regularCount)
    if (statusFilter === 'working') {
      btnClearFilter.hidden = false
      btnClearFilter.textContent = '筛选：进行中 ×'
      btnClearFilter.className = 'filter-pill filter-working'
      btnClearFilter.setAttribute('aria-label', '清除进行中筛选')
    } else if (statusFilter === 'done') {
      btnClearFilter.hidden = false
      btnClearFilter.textContent = '筛选：已完成 ×'
      btnClearFilter.className = 'filter-pill filter-done'
      btnClearFilter.setAttribute('aria-label', '清除已完成筛选')
    } else {
      btnClearFilter.hidden = true
      btnClearFilter.textContent = ''
      btnClearFilter.className = 'filter-pill'
    }
    secBots.style.display = vm.showBotsSection ? 'block' : 'none'
    if (vm.botGroups.length === 0) {
      botGroupsEl.innerHTML = '<div class="empty-hint">当前筛选条件下没有会话</div>'
    } else {
      botGroupsEl.innerHTML = vm.botGroups
        .map(
          (g) => `
            <div class="bot-group ${g.collapsed ? 'collapsed' : ''}" data-bot-group="${esc(g.bot)}">
              <button type="button" class="bot-head" data-bot-toggle="${esc(g.bot)}">
                <span class="bot-av-wrap"><img class="bot-av" src="${esc(getAvatar(g.bot))}" alt="${esc(g.bot)}" /></span>
                <span class="bot-name">${esc(g.bot)}</span>
                <span class="bot-meta">
                  ${g.hasWorking ? '<span class="spinner" title="运行中"></span>' : ''}
                  <span class="bot-cnt">${g.chats.length}</span>
                  ${SVG_CHEV}
                </span>
              </button>
              <div class="bot-rows">${g.chats.map((c) => renderChatRow(c, false, nowMs)).join('')}</div>
            </div>
          `
        )
        .join('')
    }

    btnToggleAllBots.textContent = vm.allBotsCollapsed ? '全部展开' : '全部折叠'

    if (vm.hiddenCount > 0) {
      hiddenBarEl.hidden = false
      btnRestoreHidden.textContent = `已隐藏 ${vm.hiddenCount} 条 · 恢复`
    } else {
      hiddenBarEl.hidden = true
      btnRestoreHidden.textContent = ''
    }

    // 5. Bottom noise bar
    noiseSwitchEl.classList.toggle('on', showAllNoise)
    noiseSwitchEl.setAttribute('aria-checked', String(showAllNoise))
    const noiseNote = resolveNoiseNote(snapshot, showAllNoise)
    noiseNoteEl.textContent = noiseNote.text
    noiseNoteEl.title = noiseNote.title

    sidebarScroll.scrollTop = prevScrollTop
  }

  function applyIncomingSnapshot(next: HubSnapshot): void {
    snapshot = next
    mergeAvatarCache(resolvedAvatarCache, next.avatars)
    loadingView.hidden = true
    errorView.hidden = true
    sectionsWrap.hidden = false

    if (inFlight.pin === 0) {
      pinnedIds.clear()
      for (const id of next.prefs.pinnedIds) pinnedIds.add(id)
    }
    if (inFlight.hide === 0) {
      hiddenIds.clear()
      if (Array.isArray(next.prefs.hiddenIds)) {
        for (const id of next.prefs.hiddenIds) hiddenIds.add(id)
      }
    }
    if (inFlight.collapse === 0) {
      collapsedBots.clear()
      for (const bot of next.prefs.collapsedBots) collapsedBots.add(bot)
    }
    if (inFlight.timeWindow === 0) {
      timeWindow = next.prefs.timeWindow
      syncWindowButtons()
    }
    if (inFlight.theme === 0) {
      themeOverride = next.prefs.themeOverride
      applyTheme()
    }
    if (inFlight.jump === 0 && next.activeChatId) {
      activeChatId = next.activeChatId
    }

    // Reconcile optimistic answered set once backend reflects removal or pendingAnswered
    const stillPendingNumbers = new Set(
      next.needsYouItems.filter((it) => !it.pendingAnswered).map((it) => it.number)
    )
    for (const num of Array.from(optimisticAnsweredNy)) {
      if (!stillPendingNumbers.has(num)) {
        optimisticAnsweredNy.delete(num)
      }
    }

    // Prune confirmed local read markers
    for (const [chatId, ts] of Array.from(localReadAt.entries())) {
      const backendReadTs = next.prefs.readAtByChat[chatId] ?? 0
      if (backendReadTs >= ts) {
        localReadAt.delete(chatId)
      }
    }

    render()
  }

  async function loadSnapshot(force = false): Promise<void> {
    if (!snapshot) {
      loadingView.hidden = false
      errorView.hidden = true
      sectionsWrap.hidden = true
    }
    try {
      const snap = await bridge.requestSnapshot(force ? { force: true } : undefined)
      applyIncomingSnapshot(snap)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!snapshot) {
        loadingView.hidden = true
        sectionsWrap.hidden = true
        errorMsgEl.textContent = msg || '无法连接到后端服务，请稍后重试。'
        errorView.hidden = false
      } else {
        showToast(`刷新失败：${msg}`, 'error')
      }
    }
  }

  function findChatById(chatId: string): HubChat | undefined {
    if (!snapshot) return undefined
    return (
      snapshot.myChats.find((c) => c.id === chatId) ??
      snapshot.noiseChats.find((c) => c.id === chatId)
    )
  }

  function findNeedsYouByNumber(num: number): NeedsYouItem | undefined {
    return snapshot?.needsYouItems.find((it) => it.number === num)
  }

  async function handleJump(
    input: JumpInput,
    toastLabel?: string,
    markReadChat?: HubChat
  ): Promise<void> {
    if (input.chatId) {
      activeChatId = input.chatId
    }
    if (markReadChat) {
      localReadAt.set(markReadChat.id, Math.max(markReadChat.updatedAt, Date.now()))
    }
    render()

    inFlight.jump += 1
    try {
      const jumpPromise = bridge.requestJump(input)
      const tasks: [Promise<JumpResult>, Promise<{ ok: true }> | null] = [
        jumpPromise,
        markReadChat
          ? bridge.requestMarkRead(markReadChat.id, markReadChat.updatedAt)
          : null
      ]
      const [jumpSettled] = await Promise.allSettled([
        tasks[0],
        ...(tasks[1] ? [tasks[1]] : [])
      ])

      if (jumpSettled.status === 'rejected') {
        const msg =
          jumpSettled.reason instanceof Error
            ? jumpSettled.reason.message
            : String(jumpSettled.reason)
        showToast(`跳转失败：${msg}`, 'error')
      } else if (!jumpSettled.value.ok) {
        showToast(jumpSettled.value.error || '跳转会话失败', 'error')
      } else {
        const message = resolveJumpSuccessMessage(jumpSettled.value, toastLabel)
        if (message) showToast(message, 'info')
      }
    } finally {
      inFlight.jump = Math.max(0, inFlight.jump - 1)
    }
  }

  async function handleAnswerSubmit(num: number): Promise<void> {
    if (submittingNy.has(num)) return
    const item = findNeedsYouByNumber(num)
    if (!item) return

    const reply = resolveAnswerReply(item, selectedOpt.get(num), draftText.get(num))
    if (!reply) {
      showToast('请先选择方案或输入拍板意见', 'error')
      const inputEl = nyListEl.querySelector<HTMLInputElement>(
        `input[data-ny-draft="${num}"]`
      )
      inputEl?.focus()
      return
    }

    submittingNy.add(num)
    render()

    try {
      const result = await bridge.requestAnswer({
        number: item.number,
        bot: item.bot,
        chatId: item.chatId,
        question: item.question,
        reply,
        expectedEventId: item.eventId,
        expectedVersion: item.version
      })
      submittingNy.delete(num)

      if (result.ok) {
        expandedNy.delete(num)
        selectedOpt.delete(num)
        draftText.delete(num)
        optimisticAnsweredNy.add(num)
        render()
        showToast(
          result.message || `已提交「${truncateText(item.title, 18)}」拍板`,
          'success'
        )
      } else {
        render()
        showToast(result.message || '拍板提交失败，已保留你的草稿', 'error')
      }
    } catch (err) {
      submittingNy.delete(num)
      render()
      const msg = err instanceof Error ? err.message : String(err)
      showToast(`提交失败：${msg || '请稍后重试'}`, 'error')
    }
  }

  async function handleTogglePin(chatId: string): Promise<void> {
    const wasPinned = pinnedIds.has(chatId)
    const wasHidden = hiddenIds.has(chatId)
    if (wasPinned) {
      pinnedIds.delete(chatId)
    } else {
      pinnedIds.add(chatId)
      if (wasHidden) hiddenIds.delete(chatId)
    }
    render()

    inFlight.pin += 1
    try {
      const res = await bridge.requestTogglePin(chatId)
      if (inFlight.pin === 1 && Array.isArray(res.pinnedIds)) {
        pinnedIds.clear()
        for (const id of res.pinnedIds) pinnedIds.add(id)
        render()
      }
    } catch (err) {
      if (wasPinned) pinnedIds.add(chatId)
      else pinnedIds.delete(chatId)
      if (wasHidden) hiddenIds.add(chatId)
      render()
      const msg = err instanceof Error ? err.message : String(err)
      showToast(`置顶更新失败：${msg}`, 'error')
    } finally {
      inFlight.pin = Math.max(0, inFlight.pin - 1)
    }
  }

  function getPinnedRowElements(): HTMLElement[] {
    return Array.from(pinListEl.querySelectorAll<HTMLElement>('.chat-row[data-chat-id]'))
  }

  function focusPinnedRow(chatId: string | undefined): void {
    if (!chatId) return
    const target = getPinnedRowElements().find((el) => el.dataset.chatId === chatId)
    target?.focus()
  }

  async function handleReorderPins(
    requestedVisibleIds: string[],
    focusChatId?: string
  ): Promise<void> {
    const prevOrder = Array.from(pinnedIds)
    const nextOrder = applyPinnedOrder(prevOrder, requestedVisibleIds)
    const unchanged =
      nextOrder.length === prevOrder.length &&
      nextOrder.every((id, idx) => id === prevOrder[idx])
    if (unchanged) return

    pinnedIds.clear()
    for (const id of nextOrder) pinnedIds.add(id)
    render()
    focusPinnedRow(focusChatId)

    inFlight.pin += 1
    try {
      const res = await bridge.requestReorderPins(requestedVisibleIds)
      if (inFlight.pin === 1 && Array.isArray(res.pinnedIds)) {
        pinnedIds.clear()
        for (const id of res.pinnedIds) pinnedIds.add(id)
        render()
        focusPinnedRow(focusChatId)
      }
    } catch (err) {
      pinnedIds.clear()
      for (const id of prevOrder) pinnedIds.add(id)
      render()
      focusPinnedRow(focusChatId)
      const msg = err instanceof Error ? err.message : String(err)
      showToast(`置顶排序保存失败：${msg}`, 'error')
    } finally {
      inFlight.pin = Math.max(0, inFlight.pin - 1)
    }
  }

  function clearPinDragIndicators(rows: readonly HTMLElement[]): void {
    for (const row of rows) {
      row.classList.remove('dragging', 'drop-before', 'drop-after')
    }
  }

  function armSuppressPinClick(): void {
    suppressNextPinClick = true
    if (suppressPinClickTimer) clearTimeout(suppressPinClickTimer)
    suppressPinClickTimer = setTimeout(() => {
      suppressNextPinClick = false
      suppressPinClickTimer = null
    }, 180)
  }

  function detachPinDragListeners(): void {
    window.removeEventListener('pointermove', onPinPointerMove)
    window.removeEventListener('pointerup', onPinPointerUp)
    window.removeEventListener('pointercancel', onPinPointerCancel)
  }

  function finishPinDrag(commit: boolean): void {
    const state = pinDrag
    if (!state) return
    pinDrag = null
    detachPinDragListeners()

    if (state.active) {
      document.body.classList.remove('pin-dragging')
      clearPinDragIndicators(state.rows)
      try {
        if (state.rowEl.hasPointerCapture?.(state.pointerId)) {
          state.rowEl.releasePointerCapture(state.pointerId)
        }
      } catch {
      }
      armSuppressPinClick()
    }

    const shouldReorder = commit && state.active && state.drop && state.drop.changed
    if (shouldReorder && state.drop) {
      pendingRenderAfterDrag = false
      const visibleIds = state.rows.map((el) => el.dataset.chatId ?? '').filter(Boolean)
      const nextVisibleIds = moveItemInArray(visibleIds, state.fromIndex, state.drop.toIndex)
      void handleReorderPins(nextVisibleIds)
      return
    }

    if (pendingRenderAfterDrag) {
      pendingRenderAfterDrag = false
      render()
    }
  }

  function onPinPointerMove(e: PointerEvent): void {
    const state = pinDrag
    if (!state || e.pointerId !== state.pointerId) return

    if (!state.active) {
      const dist = Math.hypot(e.clientX - state.startX, e.clientY - state.startY)
      if (dist < PIN_DRAG_THRESHOLD_PX) return
      state.active = true
      state.rows = getPinnedRowElements()
      state.fromIndex = state.rows.indexOf(state.rowEl)
      if (state.rows.length <= 1 || state.fromIndex < 0) {
        finishPinDrag(false)
        return
      }
      state.rects = state.rows.map((el) => {
        const rect = el.getBoundingClientRect()
        return { top: rect.top, height: rect.height }
      })
      document.body.classList.add('pin-dragging')
      state.rowEl.classList.add('dragging')
      try {
        state.rowEl.setPointerCapture?.(state.pointerId)
      } catch {
      }
    }

    e.preventDefault()
    const drop = computeReorderDropIndex(state.rects, e.clientY, state.fromIndex)
    state.drop = drop
    for (let i = 0; i < state.rows.length; i += 1) {
      const row = state.rows[i]
      row.classList.toggle('drop-before', drop.changed && i === drop.indicatorIndex && drop.position === 'before')
      row.classList.toggle('drop-after', drop.changed && i === drop.indicatorIndex && drop.position === 'after')
    }
  }

  function onPinPointerUp(e: PointerEvent): void {
    if (!pinDrag || e.pointerId !== pinDrag.pointerId) return
    finishPinDrag(true)
  }

  function onPinPointerCancel(e: PointerEvent): void {
    if (!pinDrag || e.pointerId !== pinDrag.pointerId) return
    finishPinDrag(false)
  }

  async function handleToggleHide(chatId: string): Promise<void> {
    if (pinnedIds.has(chatId)) return
    const wasHidden = hiddenIds.has(chatId)
    if (wasHidden) hiddenIds.delete(chatId)
    else hiddenIds.add(chatId)
    render()

    inFlight.hide += 1
    try {
      const res = await bridge.requestToggleHide(chatId, !wasHidden)
      if (inFlight.hide === 1 && Array.isArray(res.hiddenIds)) {
        hiddenIds.clear()
        for (const id of res.hiddenIds) hiddenIds.add(id)
        render()
      }
      if (!wasHidden) showToast('已隐藏会话，可在底部一键恢复', 'info')
    } catch (err) {
      if (wasHidden) hiddenIds.add(chatId)
      else hiddenIds.delete(chatId)
      render()
      const msg = err instanceof Error ? err.message : String(err)
      showToast(`隐藏失败：${msg}`, 'error')
    } finally {
      inFlight.hide = Math.max(0, inFlight.hide - 1)
    }
  }

  async function handleRestoreHidden(): Promise<void> {
    const prev = Array.from(hiddenIds)
    if (prev.length === 0) return
    hiddenIds.clear()
    render()

    inFlight.hide += 1
    try {
      const res = await bridge.requestRestoreHidden()
      if (inFlight.hide === 1 && Array.isArray(res.hiddenIds)) {
        hiddenIds.clear()
        for (const id of res.hiddenIds) hiddenIds.add(id)
        render()
      }
      showToast(`已恢复 ${prev.length} 条会话`, 'success')
    } catch (err) {
      for (const id of prev) hiddenIds.add(id)
      render()
      const msg = err instanceof Error ? err.message : String(err)
      showToast(`恢复失败：${msg}`, 'error')
    } finally {
      inFlight.hide = Math.max(0, inFlight.hide - 1)
    }
  }

  async function handleToggleBotCollapse(bot: string): Promise<void> {
    const nextCollapsed = !collapsedBots.has(bot)
    if (nextCollapsed) collapsedBots.add(bot)
    else collapsedBots.delete(bot)
    render()

    inFlight.collapse += 1
    try {
      const res = await bridge.requestToggleBotCollapse(bot, nextCollapsed)
      if (inFlight.collapse === 1 && Array.isArray(res.collapsedBots)) {
        collapsedBots.clear()
        for (const b of res.collapsedBots) collapsedBots.add(b)
        render()
      }
    } catch {
      // Keep local collapse UI state even if persistence fails transiently
    } finally {
      inFlight.collapse = Math.max(0, inFlight.collapse - 1)
    }
  }

  async function handleToggleAllBots(): Promise<void> {
    const visibleBots = Array.from(
      botGroupsEl.querySelectorAll<HTMLElement>('[data-bot-group]')
    )
      .map((el) => el.dataset.botGroup ?? '')
      .filter(Boolean)
    if (visibleBots.length === 0) return

    const allCollapsed = visibleBots.every((b) => collapsedBots.has(b))
    const nextCollapsed = !allCollapsed
    for (const bot of visibleBots) {
      if (nextCollapsed) collapsedBots.add(bot)
      else collapsedBots.delete(bot)
    }
    render()

    inFlight.collapse += 1
    try {
      const res = await bridge.requestSetAllBotsCollapsed(visibleBots, nextCollapsed)
      if (inFlight.collapse === 1 && Array.isArray(res.collapsedBots)) {
        collapsedBots.clear()
        for (const b of res.collapsedBots) collapsedBots.add(b)
        render()
      }
    } catch {
      // Keep local collapse UI state
    } finally {
      inFlight.collapse = Math.max(0, inFlight.collapse - 1)
    }
  }

  async function handleSetTimeWindow(nextWin: TimeWindow): Promise<void> {
    if (timeWindow === nextWin) return
    timeWindow = nextWin
    syncWindowButtons()
    render()

    inFlight.timeWindow += 1
    try {
      await bridge.requestSetTimeWindow(nextWin)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showToast(`时间窗保存失败：${msg}`, 'error')
    } finally {
      inFlight.timeWindow = Math.max(0, inFlight.timeWindow - 1)
    }
  }

  async function handleCycleTheme(): Promise<void> {
    const next = nextThemeOverride(themeOverride)
    themeOverride = next
    applyTheme()
    const label =
      next === 'auto' ? '主题：跟随 Orca' : next === 'light' ? '主题：清透亮色' : '主题：通透深色'
    showToast(label, 'info')

    inFlight.theme += 1
    try {
      await bridge.requestSetTheme(next)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showToast(`主题保存失败：${msg}`, 'error')
    } finally {
      inFlight.theme = Math.max(0, inFlight.theme - 1)
    }
  }

  // Event bindings
  overviewBar.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-ov]')
    if (!btn || !btn.dataset.ov) return
    const chip = btn.dataset.ov as OverviewChipKey
    const allActiveNeedsYouCount = snapshot
      ? snapshot.needsYouItems.filter(
          (it) => !it.pendingAnswered && !optimisticAnsweredNy.has(it.number)
        ).length
      : 0
    const next = applyOverviewChipAction(chip, {
      statusFilter,
      nySectionCollapsed,
      allActiveNeedsYouCount
    })
    statusFilter = next.statusFilter
    nySectionCollapsed = next.nySectionCollapsed
    render()

    if (next.emptyNeedsToast) {
      showToast('当前没有待拍板', 'info')
    } else if (next.scrollToNeeds) {
      const containerRect = sidebarScroll.getBoundingClientRect()
      const targetRect = secNeeds.getBoundingClientRect()
      const targetTop = Math.max(
        0,
        sidebarScroll.scrollTop + (targetRect.top - containerRect.top) - 4
      )
      if (typeof sidebarScroll.scrollTo === 'function') {
        sidebarScroll.scrollTo({ top: targetTop, behavior: 'smooth' })
      } else {
        sidebarScroll.scrollTop = targetTop
      }
    }
  })

  btnToggleNeedsSection.addEventListener('click', () => {
    nySectionCollapsed = !nySectionCollapsed
    render()
  })

  btnNeedsMore.addEventListener('click', () => {
    nyExpandedAll = !nyExpandedAll
    render()
  })

  btnClearFilter.addEventListener('click', () => {
    if (statusFilter !== null) {
      statusFilter = null
      render()
    }
  })

  searchInput.addEventListener('input', () => {
    query = searchInput.value
    render()
  })

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && searchInput.value) {
      searchInput.value = ''
      query = ''
      render()
    }
  })

  winTabsEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-win]')
    if (!btn || !btn.dataset.win) return
    void handleSetTimeWindow(btn.dataset.win as TimeWindow)
  })

  btnRetry.addEventListener('click', () => {
    void loadSnapshot(true)
  })

  btnToggleAllBots.addEventListener('click', () => {
    void handleToggleAllBots()
  })

  btnRestoreHidden.addEventListener('click', () => {
    void handleRestoreHidden()
  })

  function toggleNoise(): void {
    showAllNoise = !showAllNoise
    render()
  }

  noiseToggleEl.addEventListener('click', () => {
    toggleNoise()
  })

  noiseSwitchEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      toggleNoise()
    }
  })

  btnTheme.addEventListener('click', () => {
    void handleCycleTheme()
  })

  pinListEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || pinDrag) return
    const target = e.target as HTMLElement | null
    if (!target || target.closest('.pin-btn')) return
    const row = target.closest<HTMLElement>('.chat-row[data-chat-id]')
    if (!row || !row.dataset.chatId || !pinListEl.contains(row)) return
    const rows = getPinnedRowElements()
    if (rows.length <= 1) return
    const fromIndex = rows.indexOf(row)
    if (fromIndex < 0) return

    pinDrag = {
      pointerId: e.pointerId,
      chatId: row.dataset.chatId,
      fromIndex,
      startX: e.clientX,
      startY: e.clientY,
      rowEl: row,
      active: false,
      rows,
      rects: [],
      drop: null
    }
    window.addEventListener('pointermove', onPinPointerMove, { passive: false })
    window.addEventListener('pointerup', onPinPointerUp)
    window.addEventListener('pointercancel', onPinPointerCancel)
  })

  pinListEl.addEventListener('keydown', (e) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
    const target = e.target as HTMLElement | null
    const row = target?.closest<HTMLElement>('.chat-row[data-chat-id]')
    if (!row || !row.dataset.chatId || !pinListEl.contains(row)) return
    const rows = getPinnedRowElements()
    if (rows.length <= 1) return
    const fromIndex = rows.indexOf(row)
    if (fromIndex < 0) return
    const toIndex = e.key === 'ArrowUp' ? fromIndex - 1 : fromIndex + 1
    if (toIndex < 0 || toIndex >= rows.length) return
    e.preventDefault()
    const visibleIds = rows.map((el) => el.dataset.chatId ?? '').filter(Boolean)
    const movedId = row.dataset.chatId
    const nextVisibleIds = moveItemInArray(visibleIds, fromIndex, toIndex)
    void handleReorderPins(nextVisibleIds, movedId)
  })

  sidebarScroll.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    if (!target) return

    const nyJump = target.closest<HTMLElement>('[data-ny-jump]')
    if (nyJump) {
      e.stopPropagation()
      const num = Number(nyJump.dataset.nyJump)
      const item = findNeedsYouByNumber(num)
      if (item) {
        const suffix = item.chatTitle ? ` · ${truncateText(item.chatTitle, 18)}` : ''
        void handleJump(
          { bot: item.bot, chatId: item.chatId },
          `已直达「${item.bot}${suffix}」`
        )
      }
      return
    }

    const nyToggle = target.closest<HTMLElement>('[data-ny-toggle]')
    if (nyToggle) {
      const num = Number(nyToggle.dataset.nyToggle)
      if (expandedNy.has(num)) expandedNy.delete(num)
      else expandedNy.add(num)
      render()
      return
    }

    const nyOpt = target.closest<HTMLElement>('[data-ny-opt]')
    if (nyOpt) {
      const num = Number(nyOpt.dataset.nyOpt)
      const idx = Number(nyOpt.dataset.idx)
      selectedOpt.set(num, idx)
      render()
      return
    }

    const nySubmit = target.closest<HTMLElement>('[data-ny-submit]')
    if (nySubmit) {
      const num = Number(nySubmit.dataset.nySubmit)
      void handleAnswerSubmit(num)
      return
    }

    const hideBtn = target.closest<HTMLElement>('[data-hide-id]')
    if (hideBtn && hideBtn.dataset.hideId) {
      e.stopPropagation()
      void handleToggleHide(hideBtn.dataset.hideId)
      return
    }

    const pinBtn = target.closest<HTMLElement>('[data-pin-id]')
    if (pinBtn && pinBtn.dataset.pinId) {
      e.stopPropagation()
      void handleTogglePin(pinBtn.dataset.pinId)
      return
    }

    const botToggle = target.closest<HTMLElement>('[data-bot-toggle]')
    if (botToggle && botToggle.dataset.botToggle) {
      void handleToggleBotCollapse(botToggle.dataset.botToggle)
      return
    }

    const chatRow = target.closest<HTMLElement>('[data-chat-id]')
    if (chatRow && chatRow.dataset.chatId) {
      if (suppressNextPinClick && pinListEl.contains(chatRow)) {
        suppressNextPinClick = false
        if (suppressPinClickTimer) {
          clearTimeout(suppressPinClickTimer)
          suppressPinClickTimer = null
        }
        e.preventDefault()
        e.stopPropagation()
        return
      }
      const chat = findChatById(chatRow.dataset.chatId)
      if (chat) {
        void handleJump(
          { bot: chat.bot, chatId: chat.id, workspaceId: chat.workspaceId ?? null },
          undefined,
          chat
        )
      }
    }
  })

  sidebarScroll.addEventListener('input', (e) => {
    const inp = (e.target as HTMLElement | null)?.closest<HTMLInputElement>('[data-ny-draft]')
    if (!inp) return
    const num = Number(inp.dataset.nyDraft)
    if (Number.isFinite(num)) {
      draftText.set(num, inp.value)
    }
  })

  sidebarScroll.addEventListener('keydown', (e) => {
    const inp = (e.target as HTMLElement | null)?.closest<HTMLInputElement>('[data-ny-draft]')
    if (!inp) return
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      const num = Number(inp.dataset.nyDraft)
      if (Number.isFinite(num)) {
        void handleAnswerSubmit(num)
      }
    }
  })

  // Host & worker event subscriptions
  bridge.onTheme(({ colorScheme }) => {
    hostColorScheme = colorScheme
    applyTheme()
  })
  bridge.onUpdated((nextSnap) => {
    applyIncomingSnapshot(nextSnap)
  })
  bridge.onToast(({ message, tone }) => {
    showToast(message, tone ?? 'info')
  })

  applyTheme()
  syncWindowButtons()
  void loadSnapshot(false)
}

if (typeof document !== 'undefined') {
  bootstrapPanel()
}
