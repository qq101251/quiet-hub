import { DatabaseSync } from 'node:sqlite'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  BotChatRow,
  BotItemRow,
  BotItemShowResult,
  BotListRow,
  CliItemEvent,
  OrcaCli
} from './cli.ts'
import type {
  ChatOrigin,
  ChatState,
  NeedsYouItem,
  NeedsYouOption
} from './protocol.ts'
import {
  isValidRemoteSshHost,
  readRemoteOriginAndAvatarIndex,
  REMOTE_SSH_TIMEOUT_MS,
  type ReadRemoteIndexOptions,
  type RemoteIndexResult,
  type RemoteIndexSuccess
} from './remote.ts'
import {
  LAN_FETCH_TIMEOUT_MS,
  LAN_INDEX_TTL_MS,
  readRemoteLanIndex,
  type LanClientConfig
} from './lan-sync.ts'

export const DEFAULT_SCAN_LIMIT = 300
export const MAX_COMMENT_CHARS = 1500
export const REMOTE_LAST_GOOD_GRACE_MS = 5 * 60 * 1000
export const REMOTE_STALE_WARNING_MS = 30 * 1000
export const REMOTE_STALE_WARNING = '远程索引重连中，暂显示最近缓存'

export interface BotInfo {
  dirName: string
  dirPath: string
  id: string
  name: string
  avatar: string
}

export interface BotLookup {
  byDir: Map<string, BotInfo>
  byId: Map<string, BotInfo>
}

export interface ScannedChat {
  id: string
  bot: string
  title: string
  isHome: boolean
  origin: ChatOrigin
  turnState: string | null
  updatedAt: number
  lastActivityAt?: number
  lastHumanAt?: number
  workspaceId: string | null
}

export interface OriginCacheEntry {
  updatedAt: number
  origin: ChatOrigin
  lastHumanAt?: number
}

export interface NeedsYouLoadResult {
  items: NeedsYouItem[]
  warnings: string[]
}

export interface HubBaseData {
  sourceMode: 'sqlite+cli' | 'cli-fallback'
  bots: BotInfo[]
  botLookup: BotLookup
  chats: ScannedChat[]
  scannedCount: number
  scannedIds: Set<string>
  needsYouItems: NeedsYouItem[]
  warnings: string[]
  avatarRefs?: Record<string, string>
}

export interface TitleResolver {
  (chatId: string): string | null
  close(): void
}

export function normalizeLaunchDir(dirPath: string): string {
  const cleaned = String(dirPath ?? '').trim()
  if (!cleaned) return ''
  return path.resolve(cleaned).replace(/[\\/]+$/, '').toLowerCase()
}

export function scanBotDirs(botsRoot: string): BotInfo[] {
  const bots: BotInfo[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(botsRoot, { withFileTypes: true })
  } catch {
    return bots
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dirPath = path.join(botsRoot, entry.name)
    const botFile = path.join(dirPath, 'bot.json')
    try {
      const raw = fs.readFileSync(botFile, 'utf8')
      const parsed = JSON.parse(raw) as { id?: unknown; name?: unknown; avatar?: unknown }
      const id = typeof parsed.id === 'string' ? parsed.id : ''
      const name =
        typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : entry.name
      const avatar = typeof parsed.avatar === 'string' ? parsed.avatar : ''
      bots.push({ dirName: entry.name, dirPath, id, name, avatar })
    } catch {
    }
  }
  bots.sort((left, right) => left.name.localeCompare(right.name))
  return bots
}

export function buildBotLookup(bots: readonly BotInfo[]): BotLookup {
  const byDir = new Map<string, BotInfo>()
  const byId = new Map<string, BotInfo>()
  for (const bot of bots) {
    const dirKey = normalizeLaunchDir(bot.dirPath)
    if (dirKey) byDir.set(dirKey, bot)
    if (bot.id) byId.set(bot.id, bot)
  }
  return { byDir, byId }
}

function payloadObject(entry: unknown): Record<string, unknown> | null {
  if (typeof entry === 'string') {
    try {
      const parsed = JSON.parse(entry) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
  if (!entry || typeof entry !== 'object') return null
  const record = entry as Record<string, unknown>
  if (typeof record.payload_json === 'string') return payloadObject(record.payload_json)
  if (record.payload && typeof record.payload === 'object') {
    return record.payload as Record<string, unknown>
  }
  return record
}

function bodyOf(payload: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!payload) return null
  const body = payload.body
  return body && typeof body === 'object' ? (body as Record<string, unknown>) : null
}

function hasTypedBy(body: Record<string, unknown> | null): boolean {
  if (!body) return false
  const value = body.typedBy
  return value !== undefined && value !== null && value !== false
}

export function classifyOriginFromMessages(messages: readonly unknown[]): ChatOrigin {
  if (!Array.isArray(messages) || messages.length === 0) return 'other'
  const payloads = messages.map((entry) => payloadObject(entry))
  const firstPayload = payloads[0]
  const firstBody = bodyOf(firstPayload)

  if (hasTypedBy(firstBody)) return 'human_started'

  for (let index = 1; index < payloads.length; index += 1) {
    if (hasTypedBy(bodyOf(payloads[index]))) return 'human_joined'
  }

  if (firstBody) {
    if (
      firstBody.automationRun !== undefined ||
      firstBody.origin === 'automation-run' ||
      firstPayload?.origin === 'automation-run'
    ) {
      return 'automation'
    }
    if (firstBody.from !== undefined && firstBody.from !== null) return 'bot_mail'
  }
  return 'other'
}

export function computeChatState(
  turnState: string | null | undefined,
  hasNeedsYou: boolean
): ChatState {
  if (turnState === 'open') return 'working'
  if (hasNeedsYou) return 'needs_you'
  return 'done'
}

export const UNREAD_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const FRESH_COMPLETION_WINDOW_MS = 30 * 60 * 1000

export function initialFirstSeenAt(updatedAt: number, now: number): number {
  if (
    Number.isFinite(updatedAt) &&
    updatedAt > 0 &&
    updatedAt <= now &&
    now - updatedAt <= FRESH_COMPLETION_WINDOW_MS
  ) {
    return Math.max(0, updatedAt - 1)
  }
  return now
}

export function isChatUnread(params: {
  state: ChatState
  updatedAt: number
  readAt?: number
  firstSeenAt: number
  now: number
}): boolean {
  if (params.state !== 'done') return false
  const baseline = params.readAt ?? params.firstSeenAt
  if (!(params.updatedAt > baseline)) return false
  if (params.now - params.updatedAt > UNREAD_MAX_AGE_MS) return false
  return true
}

export function truncateText(text: string, maxChars: number): string {
  const value = String(text ?? '')
  if (maxChars <= 0) return ''
  if (value.length <= maxChars) return value
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`
}

export function normalizeEventId(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') {
    return Number.isFinite(value) ? `e${Math.trunc(value)}` : null
  }
  const text = String(value).trim()
  if (!text) return null
  if (text.startsWith('e')) return text
  if (/^\d+$/.test(text)) return `e${text}`
  return text
}

function isRecommendedOption(
  option: Record<string, unknown>,
  question: Record<string, unknown>,
  optionIndex: number
): boolean {
  if (option.recommended === true) return true
  const questionRecommended = question.recommended
  if (typeof questionRecommended === 'number' && questionRecommended === optionIndex) return true
  if (typeof questionRecommended === 'string') {
    const label = typeof option.label === 'string' ? option.label : ''
    if (label && label === questionRecommended) return true
  }
  return false
}

function optionsFromAskQuestions(questions: unknown): NeedsYouOption[] {
  if (!Array.isArray(questions)) return []
  const options: NeedsYouOption[] = []
  for (const rawQuestion of questions) {
    if (!rawQuestion || typeof rawQuestion !== 'object') continue
    const question = rawQuestion as Record<string, unknown>
    if (!Array.isArray(question.options)) continue
    question.options.forEach((rawOption, optionIndex) => {
      if (!rawOption || typeof rawOption !== 'object') return
      const option = rawOption as Record<string, unknown>
      const label = String(option.label ?? option.text ?? option.title ?? '').trim()
      if (!label) return
      const detail = String(option.detail ?? option.description ?? '').trim()
      options.push({
        label,
        detail,
        recommended: isRecommendedOption(option, question, optionIndex)
      })
    })
  }
  return options
}

export interface ParsedNeedsYouContent {
  comment: string
  question: string
  options: NeedsYouOption[]
  eventId: string | null
}

export function parseAskFromEventData(
  event: { id?: string | number; data?: unknown } | null | undefined,
  fallback: { title?: string; description?: string | null; doneMeans?: string | null } = {}
): ParsedNeedsYouContent {
  let data: Record<string, unknown> | null = null
  if (event && event.data !== undefined && event.data !== null) {
    if (typeof event.data === 'string') {
      try {
        const parsed = JSON.parse(event.data) as unknown
        data = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
      } catch {
        data = null
      }
    } else if (typeof event.data === 'object') {
      data = event.data as Record<string, unknown>
    }
  }

  const ask =
    data && data.ask && typeof data.ask === 'object'
      ? (data.ask as Record<string, unknown>)
      : null
  const questions = ask && Array.isArray(ask.questions) ? ask.questions : []
  const firstQuestion =
    questions[0] && typeof questions[0] === 'object'
      ? (questions[0] as Record<string, unknown>)
      : null

  const eventText = data && typeof data.text === 'string' ? data.text : ''
  const askContext = ask && typeof ask.context === 'string' ? ask.context : ''
  const fallbackText =
    (typeof fallback.description === 'string' && fallback.description) ||
    (typeof fallback.doneMeans === 'string' && fallback.doneMeans) ||
    ''
  const commentSource = eventText.trim() ? eventText : askContext.trim() ? askContext : fallbackText
  const questionSource =
    firstQuestion && typeof firstQuestion.prompt === 'string' && firstQuestion.prompt.trim()
      ? firstQuestion.prompt
      : typeof fallback.title === 'string'
        ? fallback.title
        : ''

  return {
    comment: truncateText(commentSource, MAX_COMMENT_CHARS),
    question: questionSource,
    options: optionsFromAskQuestions(questions),
    eventId: normalizeEventId(event?.id)
  }
}

interface SessionMetaRow {
  id: string
  launchDirectory: string | null
  updatedAt: number | null
  lastTurnAt: number | null
  title: string | null
  turnState: string | null
  workspaceId: string | null
}

function mapSessionRow(
  row: Record<string, unknown>,
  lookup: BotLookup
): { meta: SessionMetaRow; bot: BotInfo } | null {
  const launchDirectory =
    typeof row.launchDirectory === 'string' ? row.launchDirectory : String(row.launchDirectory ?? '')
  if (!launchDirectory) return null
  const bot = lookup.byDir.get(normalizeLaunchDir(launchDirectory))
  if (!bot) return null
  const id = String(row.id ?? '')
  if (!id) return null
  const updatedAtRaw = typeof row.updatedAt === 'number' ? row.updatedAt : Number(row.updatedAt ?? 0)
  const updatedAt = Number.isFinite(updatedAtRaw) && updatedAtRaw > 0 ? updatedAtRaw : 0
  const lastTurnAtRaw =
    typeof row.lastTurnAt === 'number' ? row.lastTurnAt : Number(row.lastTurnAt ?? 0)
  const lastTurnAt = Number.isFinite(lastTurnAtRaw) && lastTurnAtRaw > 0 ? lastTurnAtRaw : 0
  return {
    bot,
    meta: {
      id,
      launchDirectory,
      updatedAt,
      lastTurnAt,
      title: typeof row.title === 'string' ? row.title : '',
      turnState: typeof row.turnState === 'string' ? row.turnState : null,
      workspaceId: typeof row.workspaceId === 'string' && row.workspaceId ? row.workspaceId : null
    }
  }
}

type SessionStatement = ReturnType<DatabaseSync['prepare']>

const FIRST_USER_MESSAGE_SQL =
  "SELECT payload_json FROM journal_items WHERE session_id = ? AND epoch = ? AND kind = 'message' AND message_role = 'user' AND hidden = 0 ORDER BY ordinal ASC LIMIT 1"

const HUMAN_PROMPT_STATS_SQL = `SELECT COUNT(*) AS cnt,
    MAX(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.observedAt') END) AS lastHumanAt
  FROM journal_items
  WHERE session_id = ? AND epoch = ?
    AND hidden = 0 AND prompt = 1
    AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.body.from') END) IS NULL
    AND payload_json LIKE '%"typedBy"%'
    AND json_extract(payload_json, '$.body.typedBy') IS NOT NULL
    AND json_extract(payload_json, '$.body.typedBy') != 0`

const HUMAN_PROMPT_STATS_FALLBACK_SQL = `SELECT COUNT(*) AS cnt,
    MAX(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.observedAt') END) AS lastHumanAt
  FROM journal_items
  WHERE session_id = ? AND epoch = ?
    AND kind = 'message' AND message_role = 'user' AND hidden = 0
    AND payload_json LIKE '%"typedBy"%'
    AND json_extract(payload_json, '$.body.typedBy') IS NOT NULL
    AND json_extract(payload_json, '$.body.typedBy') != 0`

export function detectJournalPromptColumn(db: DatabaseSync): boolean {
  try {
    const columns = db
      .prepare('PRAGMA table_info(journal_items)')
      .all() as Array<Record<string, unknown>>
    return columns.some((column) => Boolean(column) && column.name === 'prompt')
  } catch {
    return false
  }
}

function tryPrepare(db: DatabaseSync, sql: string): SessionStatement | null {
  try {
    return db.prepare(sql)
  } catch {
    return null
  }
}

interface OriginReadResult {
  origin: ChatOrigin
  lastHumanAt: number
}

interface OriginReader {
  read(
    sessionId: string,
    updatedAt: number,
    lastTurnAt: number,
    originCache: Map<string, OriginCacheEntry>
  ): OriginReadResult
}

function createOriginReader(db: DatabaseSync): OriginReader {
  const hasPromptColumn = detectJournalPromptColumn(db)
  const stateEpochStmt = tryPrepare(
    db,
    'SELECT epoch FROM journal_chat_state WHERE session_id = ?'
  )
  const fallbackEpochStmt = tryPrepare(
    db,
    "SELECT epoch FROM journal_items WHERE session_id = ? AND kind = 'message' AND message_role = 'user' AND hidden = 0 ORDER BY ordinal ASC LIMIT 1"
  )
  const firstMessageStmt = tryPrepare(db, FIRST_USER_MESSAGE_SQL)
  const humanPromptStatsStmt = tryPrepare(
    db,
    hasPromptColumn ? HUMAN_PROMPT_STATS_SQL : HUMAN_PROMPT_STATS_FALLBACK_SQL
  )
  return {
    read(sessionId, updatedAt, lastTurnAt, originCache) {
      const cacheKey = `${sessionId}:${updatedAt}:${lastTurnAt}`
      const cached = originCache.get(cacheKey)
      if (cached && cached.updatedAt === updatedAt && cached.lastHumanAt !== undefined) {
        return { origin: cached.origin, lastHumanAt: cached.lastHumanAt }
      }
      let origin: ChatOrigin = 'other'
      let lastHumanAt = 0
      try {
        let epoch: string | null = null
        try {
          const stateRow = stateEpochStmt?.get(sessionId) as
            | { epoch?: string | null }
            | undefined
          epoch = stateRow && typeof stateRow.epoch === 'string' ? stateRow.epoch : null
        } catch {
          epoch = null
        }
        if (!epoch) {
          try {
            const fallbackEpoch = fallbackEpochStmt?.get(sessionId) as
              | { epoch?: string | null }
              | undefined
            epoch =
              fallbackEpoch && typeof fallbackEpoch.epoch === 'string'
                ? fallbackEpoch.epoch
                : null
          } catch {
            epoch = null
          }
        }
        if (epoch) {
          let firstPayloads: unknown[] = []
          try {
            firstPayloads = (firstMessageStmt?.all(sessionId, epoch) as unknown[]) ?? []
          } catch {
            firstPayloads = []
          }
          const firstOrigin = classifyOriginFromMessages(firstPayloads)
          origin = firstOrigin
          try {
            const stats = humanPromptStatsStmt?.get(sessionId, epoch) as
              | { cnt?: number | null; lastHumanAt?: number | null }
              | undefined
            const cnt = stats ? Number(stats.cnt) || 0 : 0
            const observedRaw = stats ? Number(stats.lastHumanAt) : 0
            if (cnt > 0 || firstOrigin === 'human_started') {
              if (firstOrigin !== 'human_started' && cnt > 0) origin = 'human_joined'
              if (Number.isFinite(observedRaw) && observedRaw > 0) lastHumanAt = observedRaw
            }
          } catch {
          }
        }
      } catch {
        origin = 'other'
        lastHumanAt = 0
      }
      originCache.set(cacheKey, { updatedAt, origin, lastHumanAt })
      return { origin, lastHumanAt }
    }
  }
}

function buildScannedChat(
  meta: SessionMetaRow,
  bot: BotInfo,
  originCache: Map<string, OriginCacheEntry>,
  originReader: OriginReader
): ScannedChat {
  const rawUpdatedAt = meta.updatedAt || 0
  const lastTurnAt = meta.lastTurnAt || 0
  const { origin, lastHumanAt } = originReader.read(meta.id, rawUpdatedAt, lastTurnAt, originCache)
  const realLastActivityAt = lastTurnAt > 0 ? lastTurnAt : lastHumanAt > 0 ? lastHumanAt : rawUpdatedAt
  const title = meta.title || ''
  return {
    id: meta.id,
    bot: bot.name,
    title,
    isHome: title === 'Home',
    origin,
    turnState: meta.turnState,
    updatedAt: realLastActivityAt,
    lastActivityAt: realLastActivityAt,
    lastHumanAt,
    workspaceId: meta.workspaceId
  }
}

export interface ReadChatsParams {
  sessionDbPath: string
  lookup: BotLookup
  limit?: number
  originCache?: Map<string, OriginCacheEntry>
}

export interface ReadChatsResult {
  chats: ScannedChat[]
  scannedCount: number
  titlesById: Map<string, string>
}

export function readRecentBotChats(params: ReadChatsParams): ReadChatsResult {
  const limit = params.limit ?? DEFAULT_SCAN_LIMIT
  const originCache = params.originCache ?? new Map<string, OriginCacheEntry>()
  const db = new DatabaseSync(params.sessionDbPath, { readOnly: true })
  try {
    const originReader = createOriginReader(db)
    const rows = db
      .prepare(
        `SELECT session_id AS id,
                json_extract(record_json, '$.launchDirectory') AS launchDirectory,
                json_extract(record_json, '$.updatedAt') AS updatedAt,
                json_extract(record_json, '$.lastTurn.at') AS lastTurnAt,
                json_extract(record_json, '$.conversationName') AS title,
                json_extract(record_json, '$.lastTurn.state') AS turnState,
                json_extract(record_json, '$.location.workspaceId') AS workspaceId
         FROM agent_session_records
         WHERE json_extract(record_json, '$.launchDirectory') IS NOT NULL`
      )
      .all() as Array<Record<string, unknown>>

    const matched: Array<{ meta: SessionMetaRow; bot: BotInfo }> = []
    for (const row of rows) {
      const mapped = mapSessionRow(row, params.lookup)
      if (mapped) matched.push(mapped)
    }
    const rankOf = (meta: SessionMetaRow): number =>
      meta.lastTurnAt && meta.lastTurnAt > 0 ? meta.lastTurnAt : (meta.updatedAt ?? 0)
    matched.sort((left, right) => rankOf(right.meta) - rankOf(left.meta))
    const recent = matched.slice(0, limit)
    const chats: ScannedChat[] = []
    const titlesById = new Map<string, string>()
    for (const entry of recent) {
      const chat = buildScannedChat(entry.meta, entry.bot, originCache, originReader)
      chats.push(chat)
      if (chat.title) titlesById.set(chat.id, chat.title)
    }
    return { chats, scannedCount: chats.length, titlesById }
  } finally {
    db.close()
  }
}

export interface ReadChatsByIdsParams {
  sessionDbPath: string
  ids: readonly string[]
  lookup: BotLookup
  originCache?: Map<string, OriginCacheEntry>
}

export function readChatsByIds(params: ReadChatsByIdsParams): ScannedChat[] {
  if (!params.ids.length) return []
  const originCache = params.originCache ?? new Map<string, OriginCacheEntry>()
  const db = new DatabaseSync(params.sessionDbPath, { readOnly: true })
  try {
    const originReader = createOriginReader(db)
    const statement = db.prepare(
      `SELECT session_id AS id,
              json_extract(record_json, '$.launchDirectory') AS launchDirectory,
              json_extract(record_json, '$.updatedAt') AS updatedAt,
              json_extract(record_json, '$.lastTurn.at') AS lastTurnAt,
              json_extract(record_json, '$.conversationName') AS title,
              json_extract(record_json, '$.lastTurn.state') AS turnState,
              json_extract(record_json, '$.location.workspaceId') AS workspaceId
       FROM agent_session_records
       WHERE session_id = ?`
    )
    const chats: ScannedChat[] = []
    for (const id of params.ids) {
      const row = statement.get(id) as Record<string, unknown> | undefined
      if (!row) continue
      const mapped = mapSessionRow(row, params.lookup)
      if (!mapped) continue
      chats.push(buildScannedChat(mapped.meta, mapped.bot, originCache, originReader))
    }
    return chats
  } finally {
    db.close()
  }
}

export function createSessionTitleResolver(sessionDbPath: string): TitleResolver {
  let db: DatabaseSync | null = null
  let statement: ReturnType<DatabaseSync['prepare']> | null = null
  let broken = false
  const resolver = ((chatId: string): string | null => {
    if (broken || !chatId) return null
    try {
      if (!db) {
        db = new DatabaseSync(sessionDbPath, { readOnly: true })
        statement = db.prepare(
          "SELECT json_extract(record_json, '$.conversationName') AS title FROM agent_session_records WHERE session_id = ?"
        )
      }
      const row = statement?.get(chatId) as { title?: string | null } | undefined
      return row && typeof row.title === 'string' ? row.title : null
    } catch {
      broken = true
      return null
    }
  }) as TitleResolver
  resolver.close = () => {
    try {
      db?.close()
    } catch {
    }
    db = null
    statement = null
  }
  return resolver
}

export interface ReadNeedsYouSqliteParams {
  itemsDbPath: string
  bots?: readonly BotInfo[]
  botNamesById?: Map<string, string>
  pendingAnswered?: Record<string, number>
  now?: number
  resolveChatTitle?: (chatId: string) => string | null
}

function botNameForItem(
  ownerBotId: string,
  botNamesById: Map<string, string> | undefined
): string {
  const name = botNamesById?.get(ownerBotId)
  return name && name.trim() ? name : ownerBotId || '未知角色'
}

function isPendingAnswered(
  pendingAnswered: Record<string, number> | undefined,
  number: number,
  now: number
): boolean {
  if (!pendingAnswered) return false
  const expiresAt = pendingAnswered[String(number)]
  return typeof expiresAt === 'number' && expiresAt > now
}

export function readNeedsYouFromSqlite(
  params: ReadNeedsYouSqliteParams
): NeedsYouLoadResult | null {
  const now = params.now ?? Date.now()
  const botNamesById = new Map<string, string>(params.botNamesById ?? [])
  for (const bot of params.bots ?? []) {
    if (bot.id) botNamesById.set(bot.id, bot.name)
  }
  let db: DatabaseSync
  try {
    db = new DatabaseSync(params.itemsDbPath, { readOnly: true })
  } catch {
    return null
  }
  try {
    const rows = db
      .prepare(
        `SELECT uid, number, owner_bot_id, chat_id, title, description, done_means,
                question_event, version, last_activity_at
         FROM items
         WHERE status = 'needs_you'
         ORDER BY last_activity_at DESC, number DESC`
      )
      .all() as Array<Record<string, unknown>>

    const eventById = db.prepare('SELECT id, kind, data FROM item_events WHERE id = ?')
    const latestComment = db.prepare(
      "SELECT id, kind, data FROM item_events WHERE item_uid = ? AND kind = 'commented' ORDER BY id DESC LIMIT 1"
    )

    const items: NeedsYouItem[] = []
    for (const row of rows) {
      const number = Number(row.number)
      if (!Number.isFinite(number)) continue
      const uid = String(row.uid ?? '')
      const ownerBotId = String(row.owner_bot_id ?? '')
      const chatIdRaw = row.chat_id === null || row.chat_id === undefined ? '' : String(row.chat_id)
      const chatId = chatIdRaw || null
      const title = String(row.title ?? '')
      const description =
        typeof row.description === 'string' && row.description ? row.description : null
      const doneMeans =
        typeof row.done_means === 'string' && row.done_means ? row.done_means : null
      const questionEventRaw = row.question_event
      const questionEvent =
        questionEventRaw === null || questionEventRaw === undefined
          ? null
          : Number(questionEventRaw)

      let eventRow: { id?: number; kind?: string; data?: string } | undefined = undefined
      if (questionEvent !== null && Number.isFinite(questionEvent)) {
        eventRow = eventById.get(questionEvent) as
          | { id?: number; kind?: string; data?: string }
          | undefined
      }
      if (!eventRow) {
        eventRow = latestComment.get(uid) as
          | { id?: number; kind?: string; data?: string }
          | undefined
      }
      const parsed = parseAskFromEventData(
        eventRow ? { id: eventRow.id, data: eventRow.data } : null,
        { title, description, doneMeans }
      )
      const eventId =
        questionEvent !== null && Number.isFinite(questionEvent)
          ? normalizeEventId(questionEvent)
          : parsed.eventId

      const chatTitle = chatId && params.resolveChatTitle ? params.resolveChatTitle(chatId) || '' : ''
      const item: NeedsYouItem = {
        number,
        bot: botNameForItem(ownerBotId, botNamesById),
        chatId,
        chatTitle,
        title,
        comment: parsed.comment,
        question: parsed.question,
        options: parsed.options,
        eventId,
        version: typeof row.version === 'number' ? row.version : null,
        lastActivityAt: Number(row.last_activity_at) || 0
      }
      if (isPendingAnswered(params.pendingAnswered, number, now)) item.pendingAnswered = true
      items.push(item)
    }
    return { items, warnings: [] }
  } catch {
    return null
  } finally {
    try {
      db.close()
    } catch {
    }
  }
}

export interface ReadNeedsYouCliParams {
  cli: OrcaCli
  bots?: readonly BotInfo[]
  botNames?: readonly string[]
  pendingAnswered?: Record<string, number>
  now?: number
  environment?: string
}

function parseCliItemToNeedsYou(
  item: BotItemRow,
  events: readonly CliItemEvent[] | undefined,
  fallbackBotName: string,
  pendingAnswered: Record<string, number> | undefined,
  now: number
): NeedsYouItem | null {
  const number = Number(item.number)
  if (!Number.isFinite(number)) return null
  const question = item.question && typeof item.question === 'object' ? item.question : null
  const decisions = question && Array.isArray(question.decisions) ? question.decisions : []
  const options: NeedsYouOption[] = []
  for (const decision of decisions) {
    if (!decision || typeof decision !== 'object') continue
    const replies = Array.isArray(decision.replies) ? decision.replies : []
    for (const reply of replies) {
      if (!reply || typeof reply !== 'object') continue
      const label = String(reply.label ?? '').trim()
      if (!label) continue
      options.push({
        label,
        detail: String(reply.detail ?? '').trim(),
        recommended: reply.recommended === true
      })
    }
  }

  let comment = question && typeof question.text === 'string' ? question.text : ''
  if (!comment.trim() && Array.isArray(events)) {
    for (const event of events) {
      if (!event || event.kind !== 'commented') continue
      try {
        const data =
          typeof event.data === 'string'
            ? (JSON.parse(event.data) as Record<string, unknown>)
            : (event.data as Record<string, unknown> | undefined)
        if (data && typeof data.text === 'string') {
          comment = data.text
          break
        }
      } catch {
      }
    }
  }
  if (!comment.trim() && typeof item.description === 'string') comment = item.description
  if (!comment.trim() && typeof item.doneMeans === 'string') comment = item.doneMeans

  const questionText =
    (decisions[0] && typeof decisions[0].question === 'string' && decisions[0].question) ||
    (question && typeof question.text === 'string' && question.text) ||
    item.title ||
    ''
  const chatId = item.chat && typeof item.chat.id === 'string' && item.chat.id ? item.chat.id : null
  const chatTitle = item.chat && typeof item.chat.title === 'string' ? item.chat.title : ''
  const result: NeedsYouItem = {
    number,
    bot: item.owner?.name || fallbackBotName,
    chatId,
    chatTitle,
    title: item.title || '',
    comment: truncateText(comment, MAX_COMMENT_CHARS),
    question: questionText,
    options,
    eventId: normalizeEventId(question?.eventId),
    version: typeof item.version === 'number' ? item.version : null,
    lastActivityAt: Number(item.lastActivityAt ?? item.updatedAt ?? 0) || 0
  }
  if (isPendingAnswered(pendingAnswered, number, now)) result.pendingAnswered = true
  return result
}

export async function readNeedsYouFromCli(
  params: ReadNeedsYouCliParams
): Promise<NeedsYouLoadResult> {
  const now = params.now ?? Date.now()
  const warnings: string[] = []
  let botNames: string[] = []
  if (params.botNames && params.botNames.length) {
    botNames = [...params.botNames]
  } else {
    const listResult = await params.cli.botList(params.environment)
    if (listResult.ok && Array.isArray(listResult.result?.bots)) {
      botNames = listResult
        .result!.bots.map((bot: BotListRow) => bot.name)
        .filter((name): name is string => typeof name === 'string' && Boolean(name))
    } else if (listResult.error) {
      warnings.push(`读取角色列表失败：${listResult.error.message}`)
    }
  }
  if (!botNames.length && params.bots) botNames = params.bots.map((bot) => bot.name)

  const listResults = await Promise.all(
    botNames.map(async (botName) => ({
      botName,
      result: await params.cli.botItemList(botName, 'needs_you', params.environment)
    }))
  )

  const collected: Array<{ botName: string; item: BotItemRow }> = []
  const seen = new Set<number>()
  for (const { botName, result } of listResults) {
    if (!result.ok) {
      if (result.error) warnings.push(`${botName} 待拍板列表读取失败：${result.error.message}`)
      continue
    }
    const items = Array.isArray(result.result?.items) ? result.result!.items : []
    for (const item of items) {
      const number = Number(item.number)
      if (!Number.isFinite(number) || seen.has(number)) continue
      if (item.status && item.status !== 'needs_you') continue
      seen.add(number)
      collected.push({ botName, item })
    }
  }

  const showResults = await Promise.all(
    collected.map(async ({ botName, item }) => ({
      botName,
      item,
      show: await params.cli.botItemShow(item.number, params.environment)
    }))
  )
  const parsedItems: NeedsYouItem[] = []
  for (const entry of showResults) {
    let parsed: NeedsYouItem | null = null
    if (entry.show.ok && entry.show.result && entry.show.result.item) {
      const shown = entry.show.result as BotItemShowResult
      parsed = parseCliItemToNeedsYou(
        shown.item,
        shown.events,
        entry.botName,
        params.pendingAnswered,
        now
      )
    } else {
      parsed = parseCliItemToNeedsYou(
        entry.item,
        undefined,
        entry.botName,
        params.pendingAnswered,
        now
      )
    }
    if (parsed) parsedItems.push(parsed)
  }
  parsedItems.sort((left, right) => right.lastActivityAt - left.lastActivityAt)
  return { items: parsedItems, warnings }
}

export interface ReadChatsFromCliResult {
  chats: ScannedChat[]
  scannedCount: number
  warnings: string[]
  bots?: BotListRow[]
}

export async function readChatsFromCli(params: {
  cli: OrcaCli
  bots: readonly BotInfo[]
  limit?: number
  pinnedIds?: readonly string[]
  all?: boolean
  environment?: string
}): Promise<ReadChatsFromCliResult> {
  const limit = params.limit ?? DEFAULT_SCAN_LIMIT
  const warnings: string[] = []
  let botRows: BotListRow[] = []
  if (params.bots.length > 0) {
    botRows = params.bots.map((bot) => ({ id: bot.id, name: bot.name }))
  } else {
    const listResult = await params.cli.botList(params.environment)
    if (listResult.ok && Array.isArray(listResult.result?.bots)) {
      botRows = listResult.result!.bots
    } else if (listResult.error) {
      warnings.push(`读取角色列表失败：${listResult.error.message}`)
    }
  }
  const names = botRows
    .map((bot) => bot.name)
    .filter((name): name is string => typeof name === 'string' && Boolean(name))

  const results = await Promise.all(
    names.map(async (botName) => ({
      botName,
      result: await params.cli.botChats(botName, Boolean(params.all), params.environment)
    }))
  )
  const all: ScannedChat[] = []
  for (const { botName, result } of results) {
    if (!result.ok) {
      if (result.error) warnings.push(`${botName} 会话列表读取失败：${result.error.message}`)
      continue
    }
    const chats: BotChatRow[] = Array.isArray(result.result?.chats) ? result.result!.chats : []
    for (const chat of chats) {
      if (!chat || typeof chat.id !== 'string' || !chat.id) continue
      const title = typeof chat.title === 'string' ? chat.title : ''
      const lastActivityAt = Number(chat.lastActivityAt ?? 0) || 0
      all.push({
        id: chat.id,
        bot: botName,
        title: title || (chat.home ? 'Home' : ''),
        isHome: chat.home === true,
        origin: 'other',
        turnState: null,
        updatedAt: lastActivityAt,
        lastActivityAt,
        lastHumanAt: 0,
        workspaceId: null
      })
    }
  }
  all.sort((left, right) => right.updatedAt - left.updatedAt)
  const recent = all.slice(0, limit)
  const pinned = new Set(params.pinnedIds ?? [])
  if (pinned.size) {
    const present = new Set(recent.map((chat) => chat.id))
    for (const chat of all) {
      if (pinned.has(chat.id) && !present.has(chat.id)) {
        recent.push(chat)
        present.add(chat.id)
      }
    }
  }
  return { chats: recent, scannedCount: Math.min(all.length, limit), warnings, bots: botRows }
}

export interface HubDataLoaderOptions {
  botsRoot: string
  sessionDbPath: string
  itemsDbPath: string
  limit?: number
  remoteIndexReader?: RemoteIndexReader
  lanClientConfig?: LanClientConfig | null
}

export type RemoteIndexReader = (
  sshHost: string,
  options?: ReadRemoteIndexOptions
) => Promise<RemoteIndexResult>

export interface RemoteLoadContext {
  environment: string
  bots: readonly BotListRow[]
  sshEnabled?: boolean
  sshHost?: string
}

export interface LoadBaseParams {
  cli: OrcaCli
  pendingAnswered?: Record<string, number>
  pinnedIds?: readonly string[]
  now?: number
  remote?: RemoteLoadContext | null
}

function buildRemoteBots(
  rows: readonly BotListRow[],
  avatarRefs: Record<string, string>
): BotInfo[] {
  const bots: BotInfo[] = []
  const seen = new Set<string>()
  for (const row of rows ?? []) {
    const name = typeof row?.name === 'string' ? row.name.trim() : ''
    if (!name || seen.has(name)) continue
    seen.add(name)
    bots.push({
      dirName: name,
      dirPath: '',
      id: typeof row.id === 'string' ? row.id : '',
      name,
      avatar: typeof avatarRefs[name] === 'string' ? avatarRefs[name] : ''
    })
  }
  bots.sort((left, right) => left.name.localeCompare(right.name))
  return bots
}

export class HubDataLoader {
  private readonly originCache = new Map<string, OriginCacheEntry>()
  private readonly options: HubDataLoaderOptions
  private lastGoodRemote: { env: string; at: number; index: RemoteIndexSuccess } | null = null

  constructor(options: HubDataLoaderOptions) {
    this.options = options
  }

  private async loadNeedsYouViaCli(
    params: LoadBaseParams,
    bots: BotInfo[],
    now: number,
    environment: string | undefined,
    warnings: string[]
  ): Promise<NeedsYouLoadResult> {
    try {
      const needsYou = await readNeedsYouFromCli({
        cli: params.cli,
        bots,
        botNames: bots.map((bot) => bot.name),
        pendingAnswered: params.pendingAnswered,
        now,
        environment
      })
      warnings.push(...needsYou.warnings)
      return needsYou
    } catch (error) {
      warnings.push(`待拍板事项读取失败：${error instanceof Error ? error.message : String(error)}`)
      return { items: [], warnings: [] }
    }
  }

  private async loadRemoteBase(
    params: LoadBaseParams,
    remote: RemoteLoadContext
  ): Promise<HubBaseData> {
    const now = params.now ?? Date.now()
    const limit = this.options.limit ?? DEFAULT_SCAN_LIMIT
    const pinned = new Set(params.pinnedIds ?? [])
    const warnings: string[] = []
    const botRows = Array.isArray(remote.bots) ? remote.bots : []
    const allowedNames = new Set(
      botRows
        .map((row) => (typeof row?.name === 'string' ? row.name.trim() : ''))
        .filter((name) => Boolean(name))
    )
    const rawSshHost = typeof remote.sshHost === 'string' ? remote.sshHost.trim() : ''
    const sshOptIn = remote.sshEnabled === true
    const lanClientConfig =
      this.options.lanClientConfig && this.options.lanClientConfig.mode === 'client'
        ? this.options.lanClientConfig
        : null
    const reader = this.options.remoteIndexReader ?? readRemoteOriginAndAvatarIndex
    let fetched: RemoteIndexResult | null = null
    let remoteProbeAttempted = false
    if (lanClientConfig) {
      remoteProbeAttempted = true
      try {
        fetched = await readRemoteLanIndex(lanClientConfig, {
          now: () => now,
          timeoutMs: LAN_FETCH_TIMEOUT_MS,
          ttlMs: LAN_INDEX_TTL_MS
        })
      } catch (error) {
        fetched = {
          ok: false,
          code: 'lan_failed',
          error: error instanceof Error ? error.message : String(error),
          fetchedAt: now
        }
      }
    } else if (sshOptIn) {
      if (!rawSshHost) {
        this.lastGoodRemote = null
        warnings.push('已开启 SSH 探测但未填写主机名，当前使用基础列表模式')
      } else if (!isValidRemoteSshHost(rawSshHost)) {
        this.lastGoodRemote = null
        warnings.push('SSH 远程主机名无效，当前使用基础列表模式')
      } else {
        remoteProbeAttempted = true
        try {
          fetched = await reader(rawSshHost, {
            now: () => now,
            timeoutMs: REMOTE_SSH_TIMEOUT_MS
          })
        } catch (error) {
          fetched = {
            ok: false,
            code: 'ssh_failed',
            error: error instanceof Error ? error.message : String(error),
            fetchedAt: now
          }
        }
      }
    } else {
      this.lastGoodRemote = null
    }

    let index: RemoteIndexSuccess | null = fetched && fetched.ok ? fetched : null
    if (index) {
      this.lastGoodRemote = { env: remote.environment, at: now, index }
    } else if (remoteProbeAttempted) {
      const lastGood = this.lastGoodRemote
      if (
        lastGood &&
        lastGood.env === remote.environment &&
        now - lastGood.at <= REMOTE_LAST_GOOD_GRACE_MS
      ) {
        index = lastGood.index
        if (now - lastGood.at > REMOTE_STALE_WARNING_MS) warnings.push(REMOTE_STALE_WARNING)
      }
    }

    if (index) {
      const botAvatars = index.botAvatars
      const bots = buildRemoteBots(botRows, botAvatars)
      const scanned: ScannedChat[] = []
      for (const [id, entry] of Object.entries(index.origins)) {
        if (!id || !entry || typeof entry !== 'object') continue
        const bot = typeof entry.bot === 'string' ? entry.bot.trim() : ''
        if (!bot || !allowedNames.has(bot)) continue
        const title = typeof entry.title === 'string' ? entry.title : ''
        const lastActivityRaw = Number(entry.lastActivityAt)
        const updatedRaw = Number(entry.updatedAt)
        const lastHumanRaw = Number(entry.lastHumanAt)
        const lastHumanAt = Number.isFinite(lastHumanRaw) && lastHumanRaw > 0 ? lastHumanRaw : 0
        const realLastActivityAt =
          Number.isFinite(lastActivityRaw) && lastActivityRaw > 0
            ? lastActivityRaw
            : Number.isFinite(updatedRaw) && updatedRaw > 0
              ? updatedRaw
              : lastHumanAt
        scanned.push({
          id,
          bot,
          title,
          isHome: title === 'Home',
          origin: entry.origin,
          turnState: entry.state ?? null,
          updatedAt: realLastActivityAt,
          lastActivityAt: realLastActivityAt,
          lastHumanAt,
          workspaceId: entry.workspaceId ?? null
        })
      }
      scanned.sort(
        (left, right) =>
          (right.lastActivityAt ?? right.updatedAt) - (left.lastActivityAt ?? left.updatedAt)
      )
      const chats = scanned.slice(0, limit)
      if (pinned.size) {
        const present = new Set(chats.map((chat) => chat.id))
        for (const chat of scanned) {
          if (pinned.has(chat.id) && !present.has(chat.id)) {
            chats.push(chat)
            present.add(chat.id)
          }
        }
      }
      let needsYou: NeedsYouLoadResult
      if (Array.isArray(index.needsYouItems)) {
        needsYou = {
          items: index.needsYouItems.map((item) => {
            const copy: NeedsYouItem = {
              ...item,
              options: item.options.map((option) => ({ ...option }))
            }
            if (isPendingAnswered(params.pendingAnswered, copy.number, now)) {
              copy.pendingAnswered = true
            } else {
              delete copy.pendingAnswered
            }
            return copy
          }),
          warnings: []
        }
      } else {
        needsYou = await this.loadNeedsYouViaCli(
          params,
          bots,
          now,
          remote.environment,
          warnings
        )
      }
      const avatarRefs: Record<string, string> = {}
      for (const bot of bots) {
        const ref = botAvatars[bot.name]
        if (typeof ref === 'string' && ref) avatarRefs[bot.name] = ref
      }
      return {
        sourceMode: 'sqlite+cli',
        bots,
        botLookup: buildBotLookup(bots),
        chats,
        scannedCount: chats.length,
        scannedIds: new Set(chats.map((chat) => chat.id)),
        needsYouItems: needsYou.items,
        warnings,
        avatarRefs
      }
    }

    const bots = buildRemoteBots(botRows, {})
    if (remoteProbeAttempted) {
      warnings.push('远程来源分类暂不可用，已切基础列表模式')
    }
    let chats: ScannedChat[] = []
    let scannedCount = 0
    try {
      const fallback = await readChatsFromCli({
        cli: params.cli,
        bots,
        limit,
        pinnedIds: [...pinned],
        all: true,
        environment: remote.environment
      })
      chats = fallback.chats
      scannedCount = fallback.scannedCount
      warnings.push(...fallback.warnings)
    } catch (error) {
      warnings.push(`会话 CLI 读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const needsYou = await this.loadNeedsYouViaCli(
      params,
      bots,
      now,
      remote.environment,
      warnings
    )
    return {
      sourceMode: 'cli-fallback',
      bots,
      botLookup: buildBotLookup(bots),
      chats,
      scannedCount,
      scannedIds: new Set(chats.map((chat) => chat.id)),
      needsYouItems: needsYou.items,
      warnings,
      avatarRefs: {}
    }
  }

  async loadBase(params: LoadBaseParams): Promise<HubBaseData> {
    if (params.remote) return this.loadRemoteBase(params, params.remote)
    const now = params.now ?? Date.now()
    const limit = this.options.limit ?? DEFAULT_SCAN_LIMIT
    const warnings: string[] = []
    const bots = scanBotDirs(this.options.botsRoot)
    const botLookup = buildBotLookup(bots)
    const pinned = new Set(params.pinnedIds ?? [])

    let sourceMode: 'sqlite+cli' | 'cli-fallback' = 'sqlite+cli'
    let chats: ScannedChat[] = []
    let scannedCount = 0
    let scannedIds = new Set<string>()
    let cliBots: BotListRow[] | undefined

    try {
      const recent = readRecentBotChats({
        sessionDbPath: this.options.sessionDbPath,
        lookup: botLookup,
        limit,
        originCache: this.originCache
      })
      chats = recent.chats
      scannedCount = recent.scannedCount
      scannedIds = new Set(chats.map((chat) => chat.id))
      const missingPinned = [...pinned].filter((id) => !scannedIds.has(id))
      if (missingPinned.length) {
        try {
          const extras = readChatsByIds({
            sessionDbPath: this.options.sessionDbPath,
            ids: missingPinned,
            lookup: botLookup,
            originCache: this.originCache
          })
          chats = [...chats, ...extras]
        } catch {
          warnings.push('部分置顶会话读取失败')
        }
      }
    } catch {
      sourceMode = 'cli-fallback'
      warnings.push('会话只读库不可用，已降级为纯 orca CLI 模式')
      try {
        const fallback = await readChatsFromCli({
          cli: params.cli,
          bots,
          limit,
          pinnedIds: [...pinned]
        })
        chats = fallback.chats
        scannedCount = fallback.scannedCount
        scannedIds = new Set(chats.slice(0, limit).map((chat) => chat.id))
        cliBots = fallback.bots
        warnings.push(...fallback.warnings)
      } catch (error) {
        warnings.push(`会话 CLI 读取失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    let needsYou: NeedsYouLoadResult | null = null
    if (sourceMode === 'sqlite+cli') {
      const resolver = createSessionTitleResolver(this.options.sessionDbPath)
      try {
        needsYou = readNeedsYouFromSqlite({
          itemsDbPath: this.options.itemsDbPath,
          bots,
          botNamesById: cliBots
            ? new Map(cliBots.map((bot) => [bot.id, bot.name] as [string, string]))
            : undefined,
          pendingAnswered: params.pendingAnswered,
          now,
          resolveChatTitle: resolver
        })
      } finally {
        resolver.close()
      }
      if (!needsYou) {
        warnings.push('待拍板事项库不可用，已回退到 orca CLI 读取')
      }
    }
    if (!needsYou) {
      try {
        needsYou = await readNeedsYouFromCli({
          cli: params.cli,
          bots,
          botNames: cliBots?.map((bot) => bot.name),
          pendingAnswered: params.pendingAnswered,
          now
        })
        if (sourceMode === 'cli-fallback') warnings.push('待拍板事项已由 orca CLI 读取')
        warnings.push(...needsYou.warnings)
      } catch (error) {
        warnings.push(`待拍板事项读取失败：${error instanceof Error ? error.message : String(error)}`)
        needsYou = { items: [], warnings: [] }
      }
    }

    if (this.originCache.size > 1200) {
      const keepIds = new Set(chats.map((chat) => chat.id))
      for (const key of [...this.originCache.keys()]) {
        const sep = key.indexOf(':')
        const id = sep >= 0 ? key.slice(0, sep) : key
        if (!keepIds.has(id)) this.originCache.delete(key)
      }
    }

    return {
      sourceMode,
      bots,
      botLookup,
      chats,
      scannedCount,
      scannedIds,
      needsYouItems: needsYou.items,
      warnings
    }
  }
}

export function resolveDefaultDataPaths(env: NodeJS.ProcessEnv = process.env): {
  botsRoot: string
  dataDir: string
  sessionDbPath: string
  itemsDbPath: string
} {
  const home = env.USERPROFILE ?? env.HOME ?? ''
  const botsRoot = env.MY_HUB_BOTS_DIR || path.join(home, '.orca', 'bots')
  let dataDir = env.MY_HUB_ORCA_DATA_DIR || ''
  if (!dataDir) {
    if (process.platform === 'win32') {
      const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming')
      dataDir = path.join(appData, 'orca')
    } else if (process.platform === 'darwin') {
      dataDir = path.join(home, 'Library', 'Application Support', 'orca')
    } else {
      dataDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')
    }
  }
  return {
    botsRoot,
    dataDir,
    sessionDbPath: env.MY_HUB_SESSION_DB || path.join(dataDir, 'agent-session-domain.db'),
    itemsDbPath: env.MY_HUB_ITEMS_DB || path.join(dataDir, 'bot-items.sqlite')
  }
}

export { clearRemoteIndexCache, readRemoteOriginAndAvatarIndex } from './remote.ts'
