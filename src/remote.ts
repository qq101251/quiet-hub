import { spawn } from 'node:child_process'
import type { ChatOrigin, NeedsYouItem, NeedsYouOption } from './protocol.ts'
import { isValidEnvironmentName } from './cli.ts'

export const REMOTE_SSH_TIMEOUT_MS = 15000
export const REMOTE_SSH_CONNECT_TIMEOUT_SEC = 4
export const REMOTE_INDEX_TTL_MS = 15_000
export const REMOTE_MAX_UPLOAD_BYTES = 64 * 1024
export const REMOTE_MAX_AVATAR_DATA_URL_CHARS = 140 * 1024
export const REMOTE_MAX_STDOUT_CHARS = 4 * 1024 * 1024
export const REMOTE_MAX_COMMENT_CHARS = 1500

export interface RemoteOriginEntry {
  origin: ChatOrigin
  updatedAt: number
  lastActivityAt?: number
  lastHumanAt?: number
  title: string
  state: string | null
  bot?: string
  workspaceId?: string | null
}

export interface RemoteIndexData {
  origins: Record<string, RemoteOriginEntry>
  botAvatars: Record<string, string>
  needsYouItems?: NeedsYouItem[]
  hasNeedsYouItems?: boolean
}

export interface RemoteIndexSuccess extends RemoteIndexData {
  ok: true
  fetchedAt: number
}

export interface RemoteIndexFailure {
  ok: false
  code:
    | 'invalid_host'
    | 'timeout'
    | 'ssh_failed'
    | 'remote_error'
    | 'invalid_output'
    | 'lan_failed'
  error: string
  fetchedAt: number
}

export type RemoteIndexResult = RemoteIndexSuccess | RemoteIndexFailure

export interface RemoteExecResult {
  stdout: string
  stderr: string
  code: number | null
  timedOut?: boolean
  error?: Error | null
}

export interface RemoteExecOptions {
  input: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
}

export type RemoteExecutor = (
  file: string,
  args: readonly string[],
  options: RemoteExecOptions
) => Promise<RemoteExecResult>

export interface ReadRemoteIndexOptions {
  executor?: RemoteExecutor
  sshBinary?: string
  script?: string
  timeoutMs?: number
  ttlMs?: number
  now?: () => number
  env?: NodeJS.ProcessEnv
  cache?: boolean
  cacheKey?: string
}

export const REMOTE_INDEX_SCRIPT = `;(async () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const os = require('node:os')
  const { DatabaseSync } = require('node:sqlite')
  const SCAN_LIMIT = 300
  const MAX_UPLOAD = 64 * 1024
  const MAX_COMMENT_CHARS = 1500
  const home = os.homedir()
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  const dbCandidates = [
    process.env.MY_HUB_REMOTE_SESSION_DB,
    path.join(appData, 'orca', 'agent-session-domain.db'),
    path.join(appData, 'orca', 'profiles', 'local-default', 'agent-session-domain.db'),
    path.join(home, 'Library', 'Application Support', 'orca', 'agent-session-domain.db'),
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca', 'agent-session-domain.db')
  ].filter((value) => typeof value === 'string' && value.length > 0)
  let dbPath = null
  for (const candidate of dbCandidates) {
    try {
      if (fs.statSync(candidate).isFile()) { dbPath = candidate; break }
    } catch (error) {}
  }
  if (!dbPath) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'remote session database not found' }))
    return
  }
  const norm = (value) => {
    let text = path.resolve(String(value)).split(path.sep).join('/').toLowerCase()
    while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1)
    return text
  }
  const botsRoot = process.env.MY_HUB_REMOTE_BOTS_DIR || path.join(home, '.orca', 'bots')
  const botAvatars = {}
  const dirToBot = new Map()
  const botNamesById = new Map()
  try {
    for (const entry of fs.readdirSync(botsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dirPath = path.join(botsRoot, entry.name)
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dirPath, 'bot.json'), 'utf8'))
        const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : entry.name
        const avatar = typeof raw.avatar === 'string' ? raw.avatar.trim() : ''
        dirToBot.set(norm(dirPath), name)
        if (typeof raw.id === 'string' && raw.id.trim()) botNamesById.set(raw.id.trim(), name)
        let avatarRef = avatar.startsWith('mascot:') ? avatar : ''
        if (avatar.startsWith('upload:')) {
          const formats = [['png', 'image/png'], ['webp', 'image/webp'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'], ['svg', 'image/svg+xml']]
          for (const format of formats) {
            const file = path.join(dirPath, 'avatar.' + format[0])
            try {
              const stat = fs.statSync(file)
              if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_UPLOAD) continue
              avatarRef = 'data:' + format[1] + ';base64,' + fs.readFileSync(file).toString('base64')
              break
            } catch (error) {}
          }
        }
        if (avatarRef) botAvatars[name] = avatarRef
      } catch (error) {}
    }
  } catch (error) {}

  const payloadObject = (entry) => {
    if (typeof entry === 'string') {
      try {
        const parsed = JSON.parse(entry)
        return parsed && typeof parsed === 'object' ? parsed : null
      } catch (error) { return null }
    }
    if (!entry || typeof entry !== 'object') return null
    if (typeof entry.payload_json === 'string') return payloadObject(entry.payload_json)
    if (entry.payload && typeof entry.payload === 'object') return entry.payload
    return entry
  }
  const bodyOf = (payload) => {
    if (!payload) return null
    return payload.body && typeof payload.body === 'object' ? payload.body : null
  }
  const hasTypedBy = (body) => {
    if (!body) return false
    return body.typedBy !== undefined && body.typedBy !== null && body.typedBy !== false
  }
  const classifyOrigin = (messages) => {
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
        (firstPayload && firstPayload.origin === 'automation-run')
      ) {
        return 'automation'
      }
      if (firstBody.from !== undefined && firstBody.from !== null) return 'bot_mail'
    }
    return 'other'
  }
  const normalizeEventId = (value) => {
    if (value === null || value === undefined) return null
    if (typeof value === 'number') return Number.isFinite(value) ? 'e' + Math.trunc(value) : null
    const text = String(value).trim()
    if (!text) return null
    if (text.startsWith('e')) return text
    if (/^[0-9]+$/.test(text)) return 'e' + text
    return text
  }
  const truncateText = (text, maxChars) => {
    const value = String(text === null || text === undefined ? '' : text)
    if (maxChars <= 0) return ''
    if (value.length <= maxChars) return value
    return value.slice(0, Math.max(0, maxChars - 1)) + '…'
  }
  const isRecommendedOption = (option, question, optionIndex) => {
    if (option.recommended === true) return true
    const questionRecommended = question.recommended
    if (typeof questionRecommended === 'number' && questionRecommended === optionIndex) return true
    if (typeof questionRecommended === 'string') {
      const label = typeof option.label === 'string' ? option.label : ''
      if (label && label === questionRecommended) return true
    }
    return false
  }
  const optionsFromAskQuestions = (questions) => {
    if (!Array.isArray(questions)) return []
    const options = []
    for (const rawQuestion of questions) {
      if (!rawQuestion || typeof rawQuestion !== 'object') continue
      const question = rawQuestion
      if (!Array.isArray(question.options)) continue
      question.options.forEach((rawOption, optionIndex) => {
        if (!rawOption || typeof rawOption !== 'object') return
        const option = rawOption
        const label = String(
          option.label !== undefined
            ? option.label
            : option.text !== undefined
              ? option.text
              : option.title !== undefined
                ? option.title
                : ''
        ).trim()
        if (!label) return
        const detail = String(
          option.detail !== undefined
            ? option.detail
            : option.description !== undefined
              ? option.description
              : ''
        ).trim()
        options.push({
          label: label,
          detail: detail,
          recommended: isRecommendedOption(option, question, optionIndex)
        })
      })
    }
    return options
  }
  const parseNeedsYouContent = (event, fallback) => {
    let data = null
    if (event && event.data !== undefined && event.data !== null) {
      if (typeof event.data === 'string') {
        try {
          const parsed = JSON.parse(event.data)
          data = parsed && typeof parsed === 'object' ? parsed : null
        } catch (error) { data = null }
      } else if (typeof event.data === 'object') {
        data = event.data
      }
    }
    const ask = data && data.ask && typeof data.ask === 'object' ? data.ask : null
    const questions = ask && Array.isArray(ask.questions) ? ask.questions : []
    const firstQuestion = questions[0] && typeof questions[0] === 'object' ? questions[0] : null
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
      eventId: normalizeEventId(event ? event.id : null)
    }
  }

  const db = new DatabaseSync(dbPath, { readOnly: true })
  const titleById = new Map()
  const origins = {}
  try {
    const records = db.prepare(
      "SELECT session_id AS id, " +
      "json_extract(record_json, '$.launchDirectory') AS launchDirectory, " +
      "json_extract(record_json, '$.updatedAt') AS updatedAt, " +
      "json_extract(record_json, '$.lastTurn.at') AS lastTurnAt, " +
      "json_extract(record_json, '$.conversationName') AS title, " +
      "json_extract(record_json, '$.lastTurn.state') AS state, " +
      "json_extract(record_json, '$.location.workspaceId') AS workspaceId " +
      'FROM agent_session_records ' +
      "ORDER BY CASE WHEN json_extract(record_json, '$.lastTurn.at') > 0 THEN json_extract(record_json, '$.lastTurn.at') ELSE COALESCE(json_extract(record_json, '$.updatedAt'), 0) END DESC"
    ).all()
    for (const row of records) {
      const id = String(row.id || '')
      if (id) titleById.set(id, typeof row.title === 'string' ? row.title : '')
    }
    const epochRows = db.prepare('SELECT session_id AS id, epoch FROM journal_chat_state WHERE epoch IS NOT NULL').all()
    const epochById = new Map()
    for (const row of epochRows) epochById.set(String(row.id), row.epoch)
    let hasPromptColumn = false
    try {
      const columns = db.prepare('PRAGMA table_info(journal_items)').all()
      hasPromptColumn = columns.some((column) => column && column.name === 'prompt')
    } catch (error) { hasPromptColumn = false }
    const firstMessageStmt = db.prepare(
      "SELECT payload_json FROM journal_items WHERE session_id = ? AND epoch = ? AND kind = 'message' AND message_role = 'user' AND hidden = 0 ORDER BY ordinal ASC LIMIT 1"
    )
    const humanPromptStatsSql = hasPromptColumn
      ? "SELECT COUNT(*) AS cnt, MAX(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.observedAt') END) AS lastHumanAt FROM journal_items WHERE session_id = ? AND epoch = ? AND hidden = 0 AND prompt = 1 AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.body.from') END) IS NULL AND payload_json LIKE '%\\"typedBy\\"%' AND json_extract(payload_json, '$.body.typedBy') IS NOT NULL AND json_extract(payload_json, '$.body.typedBy') != 0"
      : "SELECT COUNT(*) AS cnt, MAX(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.observedAt') END) AS lastHumanAt FROM journal_items WHERE session_id = ? AND epoch = ? AND kind = 'message' AND message_role = 'user' AND hidden = 0 AND payload_json LIKE '%\\"typedBy\\"%' AND json_extract(payload_json, '$.body.typedBy') IS NOT NULL AND json_extract(payload_json, '$.body.typedBy') != 0"
    let humanPromptStatsStmt = null
    try { humanPromptStatsStmt = db.prepare(humanPromptStatsSql) } catch (error) { humanPromptStatsStmt = null }
    const fallbackEpochStmt = db.prepare(
      "SELECT epoch FROM journal_items WHERE session_id = ? AND kind = 'message' AND message_role = 'user' AND hidden = 0 ORDER BY ordinal ASC LIMIT 1"
    )
    let matched = 0
    for (const row of records) {
      if (matched >= SCAN_LIMIT) break
      if (!row.launchDirectory) continue
      const bot = dirToBot.get(norm(row.launchDirectory))
      if (!bot) continue
      const id = String(row.id || '')
      if (!id) continue
      matched += 1
      let epoch = epochById.get(id) || null
      if (!epoch) {
        try {
          const fallback = fallbackEpochStmt.get(id)
          epoch = fallback && fallback.epoch ? fallback.epoch : null
        } catch (error) { epoch = null }
      }
      let payloads = []
      if (epoch) {
        try { payloads = firstMessageStmt.all(id, epoch) } catch (error) { payloads = [] }
      }
      let origin = classifyOrigin(payloads)
      let lastHumanAt = 0
      if (epoch && humanPromptStatsStmt) {
        try {
          const stats = humanPromptStatsStmt.get(id, epoch)
          const cnt = stats ? Number(stats.cnt) || 0 : 0
          const observedRaw = stats ? Number(stats.lastHumanAt) : 0
          if (cnt > 0 || origin === 'human_started') {
            if (origin !== 'human_started' && cnt > 0) origin = 'human_joined'
            if (Number.isFinite(observedRaw) && observedRaw > 0) lastHumanAt = observedRaw
          }
        } catch (error) {}
      }
      const lastTurnAtRaw = Number(row.lastTurnAt)
      const lastTurnAt = Number.isFinite(lastTurnAtRaw) && lastTurnAtRaw > 0 ? lastTurnAtRaw : 0
      const updatedAtRaw = Number(row.updatedAt)
      const fallbackUpdatedAt = Number.isFinite(updatedAtRaw) && updatedAtRaw > 0 ? updatedAtRaw : 0
      const realLastActivityAt = lastTurnAt > 0 ? lastTurnAt : (lastHumanAt > 0 ? lastHumanAt : fallbackUpdatedAt)
      origins[id] = {
        origin: origin,
        updatedAt: realLastActivityAt,
        lastActivityAt: realLastActivityAt,
        lastHumanAt: lastHumanAt,
        title: typeof row.title === 'string' ? row.title : '',
        state: typeof row.state === 'string' ? row.state : null,
        bot: bot,
        workspaceId: typeof row.workspaceId === 'string' && row.workspaceId ? row.workspaceId : null
      }
    }
  } finally {
    try { db.close() } catch (error) {}
  }

  const itemDbCandidates = [
    process.env.MY_HUB_REMOTE_ITEMS_DB,
    path.join(path.dirname(dbPath), 'bot-items.sqlite')
  ].filter((value) => typeof value === 'string' && value.length > 0)
  let itemsDbPath = null
  for (const candidate of itemDbCandidates) {
    try {
      if (fs.statSync(candidate).isFile()) { itemsDbPath = candidate; break }
    } catch (error) {}
  }
  let needsYouItems = null
  if (itemsDbPath) {
    let itemsDb = null
    try {
      itemsDb = new DatabaseSync(itemsDbPath, { readOnly: true })
      const itemRows = itemsDb.prepare(
        "SELECT uid, number, owner_bot_id, chat_id, title, description, done_means, question_event, version, last_activity_at " +
        "FROM items WHERE status = 'needs_you' ORDER BY last_activity_at DESC, number DESC"
      ).all()
      const eventById = itemsDb.prepare('SELECT id, kind, data FROM item_events WHERE id = ?')
      const latestComment = itemsDb.prepare(
        "SELECT id, kind, data FROM item_events WHERE item_uid = ? AND kind = 'commented' ORDER BY id DESC LIMIT 1"
      )
      const items = []
      for (const row of itemRows) {
        const number = Number(row.number)
        if (!Number.isFinite(number)) continue
        const uid = String(row.uid === null || row.uid === undefined ? '' : row.uid)
        const ownerBotId = String(row.owner_bot_id === null || row.owner_bot_id === undefined ? '' : row.owner_bot_id)
        const chatIdRaw = row.chat_id === null || row.chat_id === undefined ? '' : String(row.chat_id)
        const chatId = chatIdRaw || null
        const title = String(row.title === null || row.title === undefined ? '' : row.title)
        const description = typeof row.description === 'string' && row.description ? row.description : null
        const doneMeans = typeof row.done_means === 'string' && row.done_means ? row.done_means : null
        const questionEventRaw = row.question_event
        const questionEvent = questionEventRaw === null || questionEventRaw === undefined ? null : Number(questionEventRaw)
        let eventRow = undefined
        if (questionEvent !== null && Number.isFinite(questionEvent)) {
          eventRow = eventById.get(questionEvent)
        }
        if (!eventRow) eventRow = latestComment.get(uid)
        const parsed = parseNeedsYouContent(
          eventRow ? { id: eventRow.id, data: eventRow.data } : null,
          { title: title, description: description, doneMeans: doneMeans }
        )
        const eventId =
          questionEvent !== null && Number.isFinite(questionEvent)
            ? normalizeEventId(questionEvent)
            : parsed.eventId
        const botName = botNamesById.get(ownerBotId)
        const bot = botName && String(botName).trim() ? String(botName) : ownerBotId || '未知角色'
        items.push({
          number: number,
          bot: bot,
          chatId: chatId,
          chatTitle: chatId ? titleById.get(chatId) || '' : '',
          title: title,
          comment: parsed.comment,
          question: parsed.question,
          options: parsed.options,
          eventId: eventId,
          version: typeof row.version === 'number' ? row.version : null,
          lastActivityAt: Number(row.last_activity_at) || 0
        })
      }
      needsYouItems = items
    } catch (error) {
      needsYouItems = null
    } finally {
      if (itemsDb) { try { itemsDb.close() } catch (error) {} }
    }
  }
  const result = {
    ok: true,
    origins: origins,
    botAvatars: botAvatars,
    hasNeedsYouItems: Array.isArray(needsYouItems)
  }
  if (Array.isArray(needsYouItems)) result.needsYouItems = needsYouItems
  process.stdout.write(JSON.stringify(result))
})().catch((error) => {
  const message = error && error.message ? error.message : String(error)
  process.stdout.write(JSON.stringify({ ok: false, error: message }))
})
`

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error ?? '未知错误')
}

export function isValidRemoteSshHost(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const host = value.trim()
  if (!host || host.startsWith('-')) return false
  return isValidEnvironmentName(host)
}

export function buildRemoteSshArgs(
  sshHost: string,
  timeoutMs: number = REMOTE_SSH_TIMEOUT_MS
): string[] {
  const connectTimeout = Math.max(
    1,
    Math.min(REMOTE_SSH_CONNECT_TIMEOUT_SEC, Math.round(timeoutMs / 1000))
  )
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${connectTimeout}`,
    '-o',
    'StrictHostKeyChecking=yes',
    sshHost,
    'node',
    '-'
  ]
}

const defaultRemoteExecutor: RemoteExecutor = (file, args, options) =>
  new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let child: ReturnType<typeof spawn> | null = null
    const finish = (result: RemoteExecResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try {
        child?.kill('SIGKILL')
      } catch {
      }
      finish({
        stdout,
        stderr,
        code: null,
        timedOut: true,
        error: Object.assign(new Error('remote ssh timeout'), { code: 'ETIMEDOUT' })
      })
    }, Math.max(1, options.timeoutMs))
    timer.unref?.()
    try {
      child = spawn(file, [...args], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: options.env
      })
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < REMOTE_MAX_STDOUT_CHARS) stdout += chunk
      })
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < 4000) stderr += chunk
      })
      child.on('error', (error) => {
        finish({ stdout, stderr, code: null, timedOut: false, error })
      })
      child.on('close', (code) => {
        finish({ stdout, stderr, code, timedOut: false, error: null })
      })
      child.stdin?.on('error', () => {
      })
      child.stdin?.end(options.input, 'utf8')
    } catch (error) {
      finish({
        stdout,
        stderr,
        code: null,
        timedOut: false,
        error: error instanceof Error ? error : new Error(String(error))
      })
    }
  })

function normalizeOrigin(value: unknown): ChatOrigin {
  if (
    value === 'human_started' ||
    value === 'human_joined' ||
    value === 'bot_mail' ||
    value === 'automation' ||
    value === 'other'
  ) {
    return value
  }
  return 'other'
}

function remoteEventId(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') {
    return Number.isFinite(value) ? `e${Math.trunc(value)}` : null
  }
  const text = String(value).trim()
  if (!text) return null
  if (text.startsWith('e')) return text
  if (/^[0-9]+$/.test(text)) return `e${text}`
  return text
}

function remoteComment(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  if (text.length <= REMOTE_MAX_COMMENT_CHARS) return text
  return `${text.slice(0, Math.max(0, REMOTE_MAX_COMMENT_CHARS - 1))}…`
}

function remoteOptions(value: unknown): NeedsYouOption[] {
  if (!Array.isArray(value)) return []
  const options: NeedsYouOption[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const option = raw as Record<string, unknown>
    const label = typeof option.label === 'string' ? option.label.trim() : ''
    if (!label) continue
    options.push({
      label,
      detail: typeof option.detail === 'string' ? option.detail.trim() : '',
      recommended: option.recommended === true
    })
  }
  return options
}

function parseRemoteNeedsYouItem(value: unknown): NeedsYouItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const number = Number(record.number)
  if (!Number.isFinite(number)) return null
  const bot = typeof record.bot === 'string' ? record.bot.trim() : ''
  const chatId = typeof record.chatId === 'string' && record.chatId ? record.chatId : null
  const versionRaw = record.version
  const version =
    typeof versionRaw === 'number' && Number.isFinite(versionRaw) ? versionRaw : null
  const lastActivityRaw = Number(record.lastActivityAt)
  return {
    number,
    bot: bot || '未知角色',
    chatId,
    chatTitle: typeof record.chatTitle === 'string' ? record.chatTitle : '',
    title: typeof record.title === 'string' ? record.title : '',
    comment: remoteComment(record.comment),
    question: typeof record.question === 'string' ? record.question : '',
    options: remoteOptions(record.options),
    eventId: remoteEventId(record.eventId),
    version,
    lastActivityAt: Number.isFinite(lastActivityRaw) && lastActivityRaw > 0 ? lastActivityRaw : 0
  }
}

export function parseRemotePayload(
  stdout: string
): { ok: true; data: RemoteIndexData } | { ok: false; code: 'invalid_output' | 'remote_error'; error: string } {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim()
  if (!text) return { ok: false, code: 'invalid_output', error: '远程只读探测没有输出' }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, code: 'invalid_output', error: '远程只读探测输出不是合法 JSON' }
  }
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'invalid_output', error: '远程只读探测输出格式无效' }
  }
  const record = raw as Record<string, unknown>
  if (record.ok !== true) {
    const message = typeof record.error === 'string' && record.error ? record.error : '远程只读探测返回失败'
    return { ok: false, code: 'remote_error', error: message }
  }
  const origins: Record<string, RemoteOriginEntry> = {}
  const rawOrigins =
    record.origins && typeof record.origins === 'object' && !Array.isArray(record.origins)
      ? (record.origins as Record<string, unknown>)
      : {}
  for (const [id, value] of Object.entries(rawOrigins)) {
    if (!id || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const entry = value as Record<string, unknown>
    if (typeof entry.bot !== 'string' || !entry.bot.trim()) continue
    const updatedRaw = Number(entry.updatedAt)
    const updatedAt = Number.isFinite(updatedRaw) && updatedRaw > 0 ? updatedRaw : 0
    const lastActivityRaw = Number(entry.lastActivityAt)
    const lastActivityAt =
      Number.isFinite(lastActivityRaw) && lastActivityRaw > 0 ? lastActivityRaw : updatedAt
    const lastHumanRaw = Number(entry.lastHumanAt)
    const lastHumanAt = Number.isFinite(lastHumanRaw) && lastHumanRaw > 0 ? lastHumanRaw : 0
    const title = typeof entry.title === 'string' ? entry.title.slice(0, 500) : ''
    const state = typeof entry.state === 'string' ? entry.state : null
    const workspaceId =
      typeof entry.workspaceId === 'string' && entry.workspaceId ? entry.workspaceId : null
    origins[id] = {
      origin: normalizeOrigin(entry.origin),
      updatedAt,
      lastActivityAt,
      lastHumanAt,
      title,
      state,
      bot: entry.bot.trim(),
      workspaceId
    }
  }
  const botAvatars: Record<string, string> = {}
  const rawAvatars =
    record.botAvatars && typeof record.botAvatars === 'object' && !Array.isArray(record.botAvatars)
      ? (record.botAvatars as Record<string, unknown>)
      : {}
  for (const [name, value] of Object.entries(rawAvatars)) {
    if (!name || typeof value !== 'string') continue
    const ref = value.trim()
    if (!ref) continue
    if (ref.startsWith('mascot:')) {
      if (ref.length <= 100) botAvatars[name] = ref
      continue
    }
    if (
      /^data:image\/(png|webp|jpeg|jpg|gif|svg\+xml);base64,/.test(ref) &&
      ref.length <= REMOTE_MAX_AVATAR_DATA_URL_CHARS
    ) {
      botAvatars[name] = ref
    }
  }
  let needsYouItems: NeedsYouItem[] | undefined
  if (record.hasNeedsYouItems !== false && Array.isArray(record.needsYouItems)) {
    needsYouItems = []
    for (const rawItem of record.needsYouItems) {
      const item = parseRemoteNeedsYouItem(rawItem)
      if (item) needsYouItems.push(item)
    }
  }
  const data: RemoteIndexData = {
    origins,
    botAvatars,
    hasNeedsYouItems: needsYouItems !== undefined
  }
  if (needsYouItems !== undefined) data.needsYouItems = needsYouItems
  return { ok: true, data }
}

function interpretRemoteOutcome(
  outcome: RemoteExecResult,
  fetchedAt: number
): RemoteIndexResult {
  if (outcome.timedOut || outcome.error?.code === 'ETIMEDOUT') {
    return { ok: false, code: 'timeout', error: 'SSH 探测超时', fetchedAt }
  }
  if (outcome.error) {
    return {
      ok: false,
      code: 'ssh_failed',
      error: `SSH 执行失败：${outcome.error.message}`,
      fetchedAt
    }
  }
  if (outcome.code !== 0) {
    const lines = outcome.stderr
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const detail = lines.length ? lines[lines.length - 1] : `退出码 ${String(outcome.code)}`
    return { ok: false, code: 'ssh_failed', error: `SSH 执行失败：${detail}`, fetchedAt }
  }
  const parsed = parseRemotePayload(outcome.stdout)
  if (!parsed.ok) {
    return { ok: false, code: parsed.code, error: parsed.error, fetchedAt }
  }
  return { ok: true, fetchedAt, ...parsed.data }
}

const indexCache = new Map<string, { at: number; result: RemoteIndexSuccess }>()
const inflight = new Map<string, Promise<RemoteIndexResult>>()

export function clearRemoteIndexCache(): void {
  indexCache.clear()
  inflight.clear()
}

export async function readRemoteOriginAndAvatarIndex(
  sshHost: string,
  options: ReadRemoteIndexOptions = {}
): Promise<RemoteIndexResult> {
  const host = typeof sshHost === 'string' ? sshHost.trim() : ''
  const now = options.now ?? (() => Date.now())
  if (!isValidRemoteSshHost(host)) {
    return {
      ok: false,
      code: 'invalid_host',
      error: '无效的 SSH 主机名',
      fetchedAt: now()
    }
  }
  const ttlMs = options.ttlMs ?? REMOTE_INDEX_TTL_MS
  const cacheEnabled = options.cache !== false && ttlMs > 0
  const cacheKey = options.cacheKey ?? host
  if (cacheEnabled) {
    const cached = indexCache.get(cacheKey)
    if (cached && now() - cached.at < ttlMs) return cached.result
    const pending = inflight.get(cacheKey)
    if (pending) return pending
  }
  const timeoutMs = options.timeoutMs ?? REMOTE_SSH_TIMEOUT_MS
  const executor = options.executor ?? defaultRemoteExecutor
  const promise = (async (): Promise<RemoteIndexResult> => {
    let outcome: RemoteExecResult
    try {
      outcome = await executor(options.sshBinary ?? 'ssh', buildRemoteSshArgs(host, timeoutMs), {
        input: options.script ?? REMOTE_INDEX_SCRIPT,
        timeoutMs,
        env: options.env
      })
    } catch (error) {
      outcome = {
        stdout: '',
        stderr: '',
        code: null,
        timedOut: false,
        error: error instanceof Error ? error : new Error(errorMessage(error))
      }
    }
    const result = interpretRemoteOutcome(outcome, now())
    if (cacheEnabled && result.ok) indexCache.set(cacheKey, { at: now(), result })
    return result
  })()
  if (cacheEnabled) {
    inflight.set(cacheKey, promise)
    void promise
      .finally(() => {
        if (inflight.get(cacheKey) === promise) inflight.delete(cacheKey)
      })
      .catch(() => undefined)
  }
  return promise
}
