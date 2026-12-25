// Shared panel <-> worker contract for QuietHub for Orca (quiet-hub).
// Frozen thin interface: both backend (src/) and frontend (panel/) import exclusively from here.

export type TimeWindow = '24h' | 'today' | '3d' | '7d'
export type ThemeOverride = 'auto' | 'light' | 'dark'
export type ChatOrigin = 'human_started' | 'human_joined' | 'bot_mail' | 'automation' | 'other'
export type ChatState = 'working' | 'needs_you' | 'done'

export interface NeedsYouOption {
  label: string
  detail: string
  recommended: boolean
}

export interface NeedsYouItem {
  number: number
  bot: string
  chatId: string | null
  chatTitle: string
  title: string
  comment: string
  question: string
  options: NeedsYouOption[]
  eventId: string | null
  version: number | null
  lastActivityAt: number
  pendingAnswered?: boolean
}

export interface HubChat {
  id: string
  bot: string
  title: string
  isHome: boolean
  origin: ChatOrigin
  state: ChatState
  updatedAt: number
  lastActivityAt?: number
  lastHumanAt?: number
  ageMinutes: number
  hasNeedsYou: boolean
  unread: boolean
  workspaceId?: string | null
}

export interface HubPrefs {
  pinnedIds: string[]
  hiddenIds: string[]
  collapsedBots: string[]
  readAtByChat: Record<string, number>
  timeWindow: TimeWindow
  themeOverride: ThemeOverride
}

export interface HubStats {
  needsYouCount: number
  workingCount: number
  doneCount: number
  noiseFilteredCount: number
  totalScanned: number
}

export interface HubSnapshot {
  generatedAt: number
  sourceMode: 'sqlite+cli' | 'cli-fallback'
  stats: HubStats
  needsYouItems: NeedsYouItem[]
  myChats: HubChat[]
  noiseChats: HubChat[]
  avatars: Record<string, string>
  prefs: HubPrefs
  activeChatId: string | null
  warnings: string[]
}

export interface JumpInput {
  bot: string
  chatId: string | null
  workspaceId?: string | null
}

export interface JumpResult {
  ok: boolean
  error?: string
  message?: string
  jumped?: boolean
}

export interface AnswerInput {
  number: number
  bot: string
  chatId: string | null
  question?: string
  reply: string
  expectedEventId?: string | null
  expectedVersion?: number | null
}

export interface AnswerResult {
  ok: boolean
  message: string
}

export function applyPinnedOrder(
  currentPinnedIds: readonly string[],
  requestedIds: readonly string[]
): string[] {
  const currentClean: string[] = []
  const allowed = new Set<string>()
  for (const raw of currentPinnedIds) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (!id || allowed.has(id)) continue
    allowed.add(id)
    currentClean.push(id)
  }
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of requestedIds) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (!id || !allowed.has(id) || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  for (const id of currentClean) {
    if (!seen.has(id)) {
      seen.add(id)
      result.push(id)
    }
  }
  return result
}

declare module 'orca' {
  interface PluginRequests {
    'hub.snapshot': {
      input?: { force?: boolean }
      output: HubSnapshot
    }
    'hub.jump': {
      input: JumpInput
      output: JumpResult
    }
    'hub.answer': {
      input: AnswerInput
      output: AnswerResult
    }
    'hub.togglePin': {
      input: { chatId: string }
      output: { pinnedIds: string[] }
    }
    'hub.reorderPins': {
      input: { pinnedIds: string[] }
      output: { pinnedIds: string[] }
    }
    'hub.toggleHide': {
      input: { chatId: string; hidden?: boolean }
      output: { hiddenIds: string[] }
    }
    'hub.restoreHidden': {
      input?: Record<string, never>
      output: { hiddenIds: string[] }
    }
    'hub.toggleBotCollapse': {
      input: { bot: string; collapsed?: boolean }
      output: { collapsedBots: string[] }
    }
    'hub.setAllBotsCollapsed': {
      input: { bots: string[]; collapsed: boolean }
      output: { collapsedBots: string[] }
    }
    'hub.markRead': {
      input: { chatId: string; updatedAt: number }
      output: { ok: true }
    }
    'hub.setTimeWindow': {
      input: { timeWindow: TimeWindow }
      output: { ok: true }
    }
    'hub.setTheme': {
      input: { themeOverride: ThemeOverride }
      output: { ok: true }
    }
  }

  interface PluginPanelEvents {
    'hub.updated': HubSnapshot
    'hub.toast': { message: string; tone?: 'info' | 'success' | 'error' }
  }
}
