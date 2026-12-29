import { DatabaseSync } from 'node:sqlite'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import type { BotChatRow, BotItemRow, BotListRow, OrcaCli } from './cli.ts'
import type { NeedsYouItem } from './protocol.ts'
import {
  HubDataLoader,
  REMOTE_LAST_GOOD_GRACE_MS,
  REMOTE_STALE_WARNING,
  buildBotLookup,
  classifyOriginFromMessages,
  computeChatState,
  detectJournalPromptColumn,
  initialFirstSeenAt,
  isChatUnread,
  readChatsByIds,
  readRecentBotChats,
  scanBotDirs
} from './session-db.ts'
import {
  clearRemoteLanIndexCache,
  startLanIndexServer,
  type LanClientConfig
} from './lan-sync.ts'

const humanMessage = {
  body: { kind: 'message', role: 'user', blocks: [], typedBy: { by: 'device', deviceId: 'fake' } }
}
const botMailMessage = {
  body: { kind: 'message', role: 'user', blocks: [], from: { kind: 'agent' } }
}
const automationMessage = {
  body: {
    kind: 'message',
    role: 'user',
    blocks: [],
    origin: 'automation-run',
    automationRun: { runId: 'run-1' }
  }
}
const plainMessage = { body: { kind: 'message', role: 'user', blocks: [] } }

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2))
}

interface Fixture {
  root: string
  botsRoot: string
  sessionDbPath: string
  itemsDbPath: string
  promptColumn: boolean
  lookup: ReturnType<typeof buildBotLookup>
  cleanup: () => void
}

function buildFixture(options: { promptColumn?: boolean } = {}): Fixture {
  const promptColumn = options.promptColumn === true
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-db-'))
  const botsRoot = path.join(root, 'bots')
  const alphaDir = path.join(botsRoot, 'alpha')
  const betaDir = path.join(botsRoot, 'beta')
  writeJson(path.join(alphaDir, 'bot.json'), {
    id: 'bot-alpha-id',
    name: 'Alpha',
    avatar: 'mascot:A1'
  })
  writeJson(path.join(betaDir, 'bot.json'), {
    id: 'bot-beta-id',
    name: 'Beta',
    avatar: 'mascot:B2'
  })
  fs.mkdirSync(path.join(botsRoot, 'not-a-bot'), { recursive: true })

  const sessionDbPath = path.join(root, 'agent-session-domain.db')
  const db = new DatabaseSync(sessionDbPath)
  db.exec(`
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
    CREATE TABLE journal_chat_state (
      session_id TEXT PRIMARY KEY,
      epoch TEXT,
      last_activity_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE journal_items (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      kind TEXT,
      message_role TEXT,
      payload_json TEXT NOT NULL,
      ${promptColumn ? 'prompt INTEGER NOT NULL DEFAULT 0,' : ''}
      PRIMARY KEY(session_id, epoch, item_id)
    );
  `)
  db.exec('BEGIN')

  const insertRecord = db.prepare(
    'INSERT INTO agent_session_records(session_id, record_json) VALUES (?, ?)'
  )
  const insertState = db.prepare(
    'INSERT INTO journal_chat_state(session_id, epoch, last_activity_at) VALUES (?, ?, ?)'
  )
  const insertItem = promptColumn
    ? db.prepare(
        "INSERT INTO journal_items(session_id, epoch, item_id, ordinal, hidden, kind, message_role, payload_json, prompt) VALUES (?, ?, ?, ?, 0, 'message', 'user', ?, 1)"
      )
    : db.prepare(
        "INSERT INTO journal_items(session_id, epoch, item_id, ordinal, hidden, kind, message_role, payload_json) VALUES (?, ?, ?, ?, 0, 'message', 'user', ?)"
      )

  const addSession = (
    id: string,
    options: {
      launchDirectory: string
      updatedAt: number
      title: string
      turnState?: string
      workspaceId?: string | null
      messages: unknown[]
    }
  ): void => {
    const record = {
      sessionId: id,
      launchDirectory: options.launchDirectory,
      updatedAt: options.updatedAt,
      conversationName: options.title,
      lastTurn: { state: options.turnState ?? 'settled', at: options.updatedAt },
      location: { workspaceId: options.workspaceId ?? null }
    }
    insertRecord.run(id, JSON.stringify(record))
    const epoch = `epoch-${id}`
    insertState.run(id, epoch, options.updatedAt)
    options.messages.forEach((message, index) => {
      insertItem.run(id, epoch, `item-${index}`, index + 1, JSON.stringify(message))
    })
  }

  const worktreeDir = path.join(root, 'worktrees', 'coding-worker')
  addSession('s-human-start', {
    launchDirectory: alphaDir,
    updatedAt: 1000,
    title: 'Alpha direct',
    workspaceId: 'folder:alpha-ws',
    messages: [humanMessage]
  })
  addSession('s-mail', {
    launchDirectory: alphaDir,
    updatedAt: 2000,
    title: 'Mail thread',
    messages: [botMailMessage]
  })
  addSession('s-auto', {
    launchDirectory: betaDir,
    updatedAt: 3000,
    title: 'Nightly patrol',
    messages: [automationMessage]
  })
  addSession('s-joined', {
    launchDirectory: betaDir,
    updatedAt: 4000,
    title: 'Home',
    turnState: 'open',
    messages: [botMailMessage, humanMessage]
  })
  addSession('s-other', {
    launchDirectory: betaDir,
    updatedAt: 500,
    title: 'Look around',
    messages: [plainMessage]
  })
  addSession('s-worktree', {
    launchDirectory: worktreeDir,
    updatedAt: 9000,
    title: 'Temp worker',
    messages: [humanMessage]
  })
  addSession('s-flow', {
    launchDirectory: alphaDir,
    updatedAt: 6000,
    title: 'Alpha Flow',
    messages: [botMailMessage, humanMessage]
  })
  const lateMessages: unknown[] = [
    ...Array.from({ length: 49 }, () => botMailMessage),
    humanMessage
  ]
  addSession('s-first25', {
    launchDirectory: betaDir,
    updatedAt: 7000,
    title: 'Human prompt at message 50',
    messages: lateMessages
  })
  addSession('s-long-mail', {
    launchDirectory: betaDir,
    updatedAt: 450,
    title: 'Long bot mail only',
    messages: Array.from({ length: 60 }, () => botMailMessage)
  })
  addSession('s-long-auto-human', {
    launchDirectory: alphaDir,
    updatedAt: 420,
    title: 'Automation then human at 50',
    messages: [automationMessage, ...Array.from({ length: 48 }, () => botMailMessage), humanMessage]
  })
  addSession('s-long-other-human', {
    launchDirectory: alphaDir,
    updatedAt: 410,
    title: 'Plain start then human at 50',
    messages: [plainMessage, ...Array.from({ length: 48 }, () => botMailMessage), humanMessage]
  })
  db.exec('COMMIT')
  db.close()

  const itemsDbPath = path.join(root, 'bot-items.sqlite')
  const itemsDb = new DatabaseSync(itemsDbPath)
  itemsDb.exec(`
    CREATE TABLE items (
      uid TEXT PRIMARY KEY,
      number INTEGER UNIQUE NOT NULL,
      owner_bot_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      status TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      done_means TEXT,
      question_event INTEGER,
      version INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL
    );
    CREATE TABLE item_events (
      id INTEGER PRIMARY KEY,
      item_uid TEXT NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT,
      data TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)
  const longComment = `${'虚构评论内容'.repeat(300)}结尾`
  itemsDb
    .prepare(
      'INSERT INTO items(uid, number, owner_bot_id, chat_id, status, title, description, done_means, question_event, version, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      'uid-142',
      142,
      'bot-alpha-id',
      's-flow',
      'needs_you',
      '虚构待拍板事项',
      null,
      null,
      900,
      3,
      5000
    )
  itemsDb
    .prepare(
      'INSERT INTO item_events(id, item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(
      900,
      'uid-142',
      'commented',
      '{"kind":"bot"}',
      JSON.stringify({
        text: longComment,
        ask: {
          context: '虚构上下文',
          questions: [
            {
              prompt: '选哪一个虚构方案？',
              recommended: 1,
              options: [
                { label: '方案甲', detail: '甲的说明' },
                { label: '方案乙', detail: '乙的说明' },
                { label: '方案丙' }
              ]
            }
          ]
        }
      }),
      5100
    )
  itemsDb
    .prepare(
      'INSERT INTO items(uid, number, owner_bot_id, chat_id, status, title, description, done_means, question_event, version, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('uid-143', 143, 'bot-alpha-id', 's-flow', 'done', '已处理事项', null, null, null, 1, 100)
  itemsDb.close()

  return {
    root,
    botsRoot,
    sessionDbPath,
    itemsDbPath,
    promptColumn,
    lookup: buildBotLookup(scanBotDirs(botsRoot)),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  }
}

function fakeCli(overrides: Partial<OrcaCli> = {}): OrcaCli {
  const unused = async (): Promise<never> => {
    throw new Error('unexpected cli call')
  }
  return {
    run: unused as OrcaCli['run'],
    botList: unused as OrcaCli['botList'],
    botChats: unused as OrcaCli['botChats'],
    botChatsOpen: unused as OrcaCli['botChatsOpen'],
    botItemList: unused as OrcaCli['botItemList'],
    botItemShow: unused as OrcaCli['botItemShow'],
    worktreePs: unused as OrcaCli['worktreePs'],
    agentSend: unused as OrcaCli['agentSend'],
    orchestrationSend: unused as OrcaCli['orchestrationSend'],
    pluginList: unused as OrcaCli['pluginList'],
    pluginOpen: unused as OrcaCli['pluginOpen'],
    ...overrides
  }
}

test('classifies message origins with the documented precedence', () => {
  assert.equal(classifyOriginFromMessages([humanMessage]), 'human_started')
  assert.equal(classifyOriginFromMessages([botMailMessage, humanMessage]), 'human_joined')
  assert.equal(classifyOriginFromMessages([automationMessage, humanMessage]), 'human_joined')
  assert.equal(classifyOriginFromMessages([automationMessage]), 'automation')
  assert.equal(
    classifyOriginFromMessages([{ body: { kind: 'message', origin: 'automation-run' } }]),
    'automation'
  )
  assert.equal(classifyOriginFromMessages([botMailMessage]), 'bot_mail')
  assert.equal(classifyOriginFromMessages([plainMessage]), 'other')
  assert.equal(classifyOriginFromMessages([]), 'other')
  assert.equal(
    classifyOriginFromMessages([JSON.stringify(humanMessage), JSON.stringify(botMailMessage)]),
    'human_started'
  )
  assert.equal(
    classifyOriginFromMessages([JSON.stringify(botMailMessage), JSON.stringify(humanMessage)]),
    'human_joined'
  )
})

test('computes chat state and unread baseline without marking history unread', () => {
  assert.equal(computeChatState('open', true), 'working')
  assert.equal(computeChatState('settled', true), 'needs_you')
  assert.equal(computeChatState('settled', false), 'done')
  assert.equal(computeChatState(null, false), 'done')

  const now = 10_000_000_000
  const recentUpdatedAt = now - 10 * 60 * 1000
  const oldUpdatedAt = now - 40 * 60 * 1000
  assert.equal(initialFirstSeenAt(recentUpdatedAt, now), recentUpdatedAt - 1)
  assert.equal(initialFirstSeenAt(oldUpdatedAt, now), now)
  assert.equal(initialFirstSeenAt(0, now), now)

  assert.equal(
    isChatUnread({
      state: 'done',
      updatedAt: recentUpdatedAt,
      firstSeenAt: initialFirstSeenAt(recentUpdatedAt, now),
      now
    }),
    true
  )
  assert.equal(
    isChatUnread({
      state: 'done',
      updatedAt: oldUpdatedAt,
      firstSeenAt: initialFirstSeenAt(oldUpdatedAt, now),
      now
    }),
    false
  )
  assert.equal(
    isChatUnread({
      state: 'working',
      updatedAt: recentUpdatedAt,
      firstSeenAt: recentUpdatedAt - 1,
      now
    }),
    false
  )
  assert.equal(
    isChatUnread({
      state: 'needs_you',
      updatedAt: recentUpdatedAt,
      firstSeenAt: recentUpdatedAt - 1,
      now
    }),
    false
  )
  assert.equal(
    isChatUnread({
      state: 'done',
      updatedAt: now - 25 * 60 * 60 * 1000,
      firstSeenAt: 0,
      now
    }),
    false
  )
  assert.equal(
    isChatUnread({
      state: 'done',
      updatedAt: recentUpdatedAt,
      readAt: recentUpdatedAt,
      firstSeenAt: 0,
      now
    }),
    false
  )
})

test('scans only sessions launched from real bot directories and reads whole sessions for human prompts', () => {
  const fixture = buildFixture()
  try {
    const result = readRecentBotChats({
      sessionDbPath: fixture.sessionDbPath,
      lookup: fixture.lookup,
      limit: 20
    })
    const byId = new Map(result.chats.map((chat) => [chat.id, chat]))
    assert.equal(byId.has('s-worktree'), false)
    assert.equal(result.scannedCount, 10)
    assert.equal(byId.get('s-human-start')?.origin, 'human_started')
    assert.equal(byId.get('s-human-start')?.workspaceId, 'folder:alpha-ws')
    assert.equal(byId.get('s-mail')?.origin, 'bot_mail')
    assert.equal(byId.get('s-auto')?.origin, 'automation')
    assert.equal(byId.get('s-joined')?.origin, 'human_joined')
    assert.equal(byId.get('s-joined')?.isHome, true)
    assert.equal(byId.get('s-joined')?.turnState, 'open')
    assert.equal(byId.get('s-other')?.origin, 'other')
    assert.equal(byId.get('s-first25')?.origin, 'human_joined')
    assert.equal(byId.get('s-long-mail')?.origin, 'bot_mail')
    assert.equal(byId.get('s-long-auto-human')?.origin, 'human_joined')
    assert.equal(byId.get('s-long-other-human')?.origin, 'human_joined')
    assert.equal(result.chats[0].id, 's-first25')

    const limited = readRecentBotChats({
      sessionDbPath: fixture.sessionDbPath,
      lookup: fixture.lookup,
      limit: 2
    })
    assert.deepEqual(
      limited.chats.map((chat) => chat.id),
      ['s-first25', 's-flow']
    )

    const byIds = readChatsByIds({
      sessionDbPath: fixture.sessionDbPath,
      ids: ['s-human-start', 's-worktree', 'missing'],
      lookup: fixture.lookup
    })
    assert.deepEqual(
      byIds.map((chat) => chat.id),
      ['s-human-start']
    )
  } finally {
    fixture.cleanup()
  }
})

test('detects human prompts beyond message 25 in both prompt-column and slim schemas', () => {
  for (const promptColumn of [false, true]) {
    const fixture = buildFixture({ promptColumn })
    try {
      const db = new DatabaseSync(fixture.sessionDbPath, { readOnly: true })
      try {
        assert.equal(detectJournalPromptColumn(db), promptColumn)
      } finally {
        db.close()
      }
      const result = readRecentBotChats({
        sessionDbPath: fixture.sessionDbPath,
        lookup: fixture.lookup,
        limit: 20
      })
      const byId = new Map(result.chats.map((chat) => [chat.id, chat]))
      const label = `promptColumn=${String(promptColumn)}`
      assert.equal(byId.get('s-first25')?.origin, 'human_joined', label)
      assert.equal(byId.get('s-long-auto-human')?.origin, 'human_joined', label)
      assert.equal(byId.get('s-long-other-human')?.origin, 'human_joined', label)
      assert.equal(byId.get('s-long-mail')?.origin, 'bot_mail', label)
      assert.equal(byId.get('s-joined')?.origin, 'human_joined', label)
      assert.equal(byId.get('s-human-start')?.origin, 'human_started', label)
      assert.equal(byId.get('s-auto')?.origin, 'automation', label)
      assert.equal(byId.get('s-mail')?.origin, 'bot_mail', label)

      const byIds = readChatsByIds({
        sessionDbPath: fixture.sessionDbPath,
        ids: ['s-first25', 's-long-mail', 's-long-auto-human'],
        lookup: fixture.lookup
      })
      assert.deepEqual(
        byIds.map((chat) => chat.origin),
        ['human_joined', 'bot_mail', 'human_joined'],
        label
      )
    } finally {
      fixture.cleanup()
    }
  }
})

test('loads needs-you items from sqlite with full comment, options, event lock and pending flags', async () => {
  const fixture = buildFixture()
  try {
    const now = 10_000
    const loader = new HubDataLoader({
      botsRoot: fixture.botsRoot,
      sessionDbPath: fixture.sessionDbPath,
      itemsDbPath: fixture.itemsDbPath,
      limit: 3
    })
    const base = await loader.loadBase({
      cli: fakeCli(),
      pinnedIds: ['s-human-start'],
      pendingAnswered: { '142': now + 50_000 },
      now
    })
    assert.equal(base.sourceMode, 'sqlite+cli')
    assert.equal(base.scannedCount, 3)
    assert.equal(
      base.chats.some((chat) => chat.id === 's-human-start'),
      true
    )
    assert.equal(base.needsYouItems.length, 1)
    const item = base.needsYouItems[0]
    assert.equal(item.number, 142)
    assert.equal(item.bot, 'Alpha')
    assert.equal(item.chatId, 's-flow')
    assert.equal(item.chatTitle, 'Alpha Flow')
    assert.equal(item.title, '虚构待拍板事项')
    assert.equal(item.comment.length, 1500)
    assert.equal(item.comment.endsWith('…'), true)
    assert.equal(item.question, '选哪一个虚构方案？')
    assert.equal(item.options.length, 3)
    assert.deepEqual(item.options[0], {
      label: '方案甲',
      detail: '甲的说明',
      recommended: false
    })
    assert.equal(item.options[1].recommended, true)
    assert.equal(item.options[2].detail, '')
    assert.equal(item.eventId, 'e900')
    assert.equal(item.version, 3)
    assert.equal(item.pendingAnswered, true)

    const expired = await loader.loadBase({
      cli: fakeCli(),
      pendingAnswered: { '142': now - 1 },
      now
    })
    assert.equal(expired.needsYouItems[0].pendingAnswered, undefined)
    assert.deepEqual(expired.warnings, [])
  } finally {
    fixture.cleanup()
  }
})

function makeCliFallbackStub(now: number): { cli: OrcaCli; calls: string[] } {
  const calls: string[] = []
  const bots: BotListRow[] = [
    { id: 'bot-alpha-id', name: 'Alpha' },
    { id: 'bot-beta-id', name: 'Beta' }
  ]
  const chatsByBot: Record<string, BotChatRow[]> = {
    Alpha: [
      { id: 'cli-chat-1', title: 'Home', lastActivityAt: now - 1000, home: true, homeOf: 'owner' },
      { id: 'cli-chat-2', title: 'Pinned thread', lastActivityAt: now - 2000, home: false }
    ],
    Beta: [{ id: 'cli-chat-3', title: 'Beta thread', lastActivityAt: now - 3000, home: false }]
  }
  const listItem: BotItemRow = {
    number: 7,
    owner: { name: 'Alpha' },
    title: 'CLI 拍板事项',
    status: 'needs_you',
    chat: { id: 'cli-chat-2', title: 'Pinned thread' },
    version: 5,
    lastActivityAt: now - 500,
    question: {
      eventId: 'e55',
      text: '列表里的简化文本',
      decisions: [{ question: '列表里的问题', replies: [{ label: '列表选项', recommended: false }] }]
    }
  }
  const cli = fakeCli({
    botList: async () => {
      calls.push('bot list')
      return { ok: true, result: { bots } }
    },
    botChats: async (bot) => {
      calls.push(`bot chats ${bot}`)
      return { ok: true, result: { bot, chats: chatsByBot[bot] ?? [] } }
    },
    botItemList: async (bot, status) => {
      calls.push(`bot item list ${bot} ${status}`)
      return {
        ok: true,
        result: { botName: bot, items: bot === 'Alpha' ? [listItem] : [] }
      }
    },
    botItemShow: async (number) => {
      calls.push(`bot item show ${number}`)
      return {
        ok: true,
        result: {
          item: {
            ...listItem,
            question: {
              eventId: 'e55',
              text: '完整评论正文',
              decisions: [
                {
                  question: '要选哪一个方案？',
                  replies: [
                    { label: '方案一', detail: '说明一', recommended: true },
                    { label: '方案二', detail: '说明二', recommended: false }
                  ]
                }
              ]
            }
          },
          events: []
        }
      }
    }
  })
  return { cli, calls }
}

test('falls back cleanly to pure CLI chats and needs-you items when sqlite is absent', async () => {
  const fixture = buildFixture()
  try {
    const now = 20_000
    const { cli, calls } = makeCliFallbackStub(now)
    const loader = new HubDataLoader({
      botsRoot: fixture.botsRoot,
      sessionDbPath: path.join(fixture.root, 'missing-session.db'),
      itemsDbPath: path.join(fixture.root, 'missing-items.sqlite')
    })
    const base = await loader.loadBase({
      cli,
      pinnedIds: ['cli-chat-2'],
      pendingAnswered: { '7': now + 10_000 },
      now
    })
    assert.equal(base.sourceMode, 'cli-fallback')
    assert.equal(base.chats.length, 3)
    assert.equal(base.scannedCount, 3)
    assert.equal(base.chats[0].id, 'cli-chat-1')
    assert.equal(base.chats[0].isHome, true)
    assert.equal(base.chats.every((chat) => chat.origin === 'other'), true)
    assert.equal(
      base.warnings.some((warning) => warning.includes('纯 orca CLI')),
      true
    )
    assert.equal(base.needsYouItems.length, 1)
    const item = base.needsYouItems[0]
    assert.equal(item.number, 7)
    assert.equal(item.bot, 'Alpha')
    assert.equal(item.comment, '完整评论正文')
    assert.equal(item.question, '要选哪一个方案？')
    assert.deepEqual(item.options, [
      { label: '方案一', detail: '说明一', recommended: true },
      { label: '方案二', detail: '说明二', recommended: false }
    ])
    assert.equal(item.eventId, 'e55')
    assert.equal(item.version, 5)
    assert.equal(item.chatTitle, 'Pinned thread')
    assert.equal(item.pendingAnswered, true)
    assert.equal(
      calls.some((call) => call === 'bot item show 7'),
      true
    )
  } finally {
    fixture.cleanup()
  }
})

test('keeps sqlite chat mode and falls back needs-you to CLI when only the items db fails', async () => {
  const fixture = buildFixture()
  try {
    const now = 30_000
    const { cli } = makeCliFallbackStub(now)
    const loader = new HubDataLoader({
      botsRoot: fixture.botsRoot,
      sessionDbPath: fixture.sessionDbPath,
      itemsDbPath: path.join(fixture.root, 'missing-items.sqlite')
    })
    const base = await loader.loadBase({ cli, now })
    assert.equal(base.sourceMode, 'sqlite+cli')
    assert.equal(base.scannedCount, 10)
    assert.equal(
      base.warnings.some((warning) => warning.includes('待拍板事项库不可用')),
      true
    )
    assert.equal(base.needsYouItems.length, 1)
    assert.equal(base.needsYouItems[0].number, 7)
  } finally {
    fixture.cleanup()
  }
})

test('loads paired remote chats from the SSH origin index with environment-aware CLI needs-you', async () => {
  const calls: string[] = []
  const now = 50_000
  const listItem: BotItemRow = {
    number: 7,
    owner: { name: 'Alpha' },
    title: '虚构远端待拍板',
    status: 'needs_you',
    chat: { id: 's-human', title: '虚构远端会话' },
    version: 1,
    lastActivityAt: now - 100,
    question: {
      eventId: 'e88',
      text: '完整虚构评论',
      decisions: [
        {
          question: '选哪个虚构方案？',
          replies: [{ label: '方案甲', detail: '说明甲', recommended: true }]
        }
      ]
    }
  }
  const cli = fakeCli({
    botChats: async (bot, all, environment) => {
      calls.push(`bot chats ${bot} ${String(all)} ${String(environment)}`)
      return { ok: true, result: { bot, chats: [] } }
    },
    botItemList: async (bot, status, environment) => {
      calls.push(`bot item list ${bot} ${String(status)} ${String(environment)}`)
      return { ok: true, result: { botName: bot, items: bot === 'Alpha' ? [listItem] : [] } }
    },
    botItemShow: async (number, environment) => {
      calls.push(`bot item show ${String(number)} ${String(environment)}`)
      return { ok: true, result: { item: listItem, events: [] } }
    }
  })
  const loader = new HubDataLoader({
    botsRoot: path.join(os.tmpdir(), 'my-hub-remote-unused-bots'),
    sessionDbPath: path.join(os.tmpdir(), 'my-hub-remote-unused-session.db'),
    itemsDbPath: path.join(os.tmpdir(), 'my-hub-remote-unused-items.sqlite'),
    limit: 5,
    remoteIndexReader: async (sshHost, options) => {
      calls.push(`remote index ${sshHost} ${String(options?.timeoutMs)}`)
      return {
        ok: true,
        fetchedAt: now,
        origins: {
          's-human': {
            origin: 'human_started',
            updatedAt: 9000,
            title: '虚构远端会话',
            state: 'open',
            bot: 'Alpha',
            workspaceId: 'folder:alpha'
          },
          's-mail': {
            origin: 'bot_mail',
            updatedAt: 8000,
            title: '虚构远端邮件',
            state: null,
            bot: 'Alpha',
            workspaceId: null
          },
          's-beta': {
            origin: 'automation',
            updatedAt: 7000,
            title: 'Home',
            state: 'settled',
            bot: 'Beta',
            workspaceId: null
          },
          's-hidden': {
            origin: 'human_started',
            updatedAt: 9999,
            title: '不在配对角色列表',
            state: null,
            bot: 'HiddenBot',
            workspaceId: null
          }
        },
        botAvatars: {
          Alpha: 'mascot:C4',
          Beta: 'data:image/png;base64,QQ==',
          HiddenBot: 'mascot:Z9'
        }
      }
    }
  })
  const remoteBots: BotListRow[] = [
    { id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } },
    { id: 'bot-beta-id', name: 'Beta', server: { name: 'PeerA', on: 'PeerA' } }
  ]
  const base = await loader.loadBase({
    cli,
    now,
    pinnedIds: [],
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peera' }
  })
  assert.equal(base.sourceMode, 'sqlite+cli')
  assert.deepEqual(
    base.chats.map((chat) => chat.id),
    ['s-human', 's-mail', 's-beta']
  )
  assert.equal(base.chats[0].origin, 'human_started')
  assert.equal(base.chats[0].turnState, 'open')
  assert.equal(base.chats[0].workspaceId, 'folder:alpha')
  assert.equal(base.chats[2].isHome, true)
  assert.equal(base.bots.some((bot) => bot.name === 'HiddenBot'), false)
  assert.deepEqual(base.avatarRefs, {
    Alpha: 'mascot:C4',
    Beta: 'data:image/png;base64,QQ=='
  })
  assert.equal(calls.includes('remote index peera 15000'), true)
  assert.equal(calls.some((call) => call.startsWith('bot chats')), false)
  assert.equal(calls.includes('bot item list Alpha needs_you PeerA'), true)
  assert.equal(calls.includes('bot item show 7 PeerA'), true)
  assert.equal(base.needsYouItems.length, 1)
  assert.equal(base.needsYouItems[0].bot, 'Alpha')
  assert.deepEqual(base.warnings, [])
})

test('uses remote needs-you items directly and skips CLI lookup, including zero items', async () => {
  const calls: string[] = []
  const now = 55_000
  const cli = fakeCli({
    botChats: async (bot) => {
      calls.push(`bot chats ${bot}`)
      return { ok: true, result: { bot, chats: [] } }
    },
    botItemList: async (bot, status, environment) => {
      calls.push(`bot item list ${bot} ${String(status)} ${String(environment)}`)
      return { ok: true, result: { botName: bot, items: [] } }
    },
    botItemShow: async (number, environment) => {
      calls.push(`bot item show ${String(number)} ${String(environment)}`)
      return {
        ok: true,
        result: { item: { number: Number(number), title: '', status: 'needs_you' }, events: [] }
      }
    }
  })
  const remoteBots: BotListRow[] = [{ id: 'bot-alpha-id', name: 'Alpha', server: { on: 'PeerA' } }]
  const makeLoader = (needsYouItems: NeedsYouItem[]) =>
    new HubDataLoader({
      botsRoot: path.join(os.tmpdir(), 'my-hub-remote-items-unused-bots'),
      sessionDbPath: path.join(os.tmpdir(), 'my-hub-remote-items-unused-session.db'),
      itemsDbPath: path.join(os.tmpdir(), 'my-hub-remote-items-unused-items.sqlite'),
      remoteIndexReader: async () => ({
        ok: true,
        fetchedAt: now,
        origins: {},
        botAvatars: {},
        hasNeedsYouItems: true,
        needsYouItems
      })
    })
  const item: NeedsYouItem = {
    number: 7,
    bot: 'Alpha',
    chatId: 'chat-7',
    chatTitle: '虚构待拍板会话',
    title: '虚构远端拍板',
    comment: '虚构评论',
    question: '选哪个虚构方案？',
    options: [{ label: '方案甲', detail: '说明甲', recommended: true }],
    eventId: 'e77',
    version: 2,
    lastActivityAt: now - 100
  }

  const withPending = await makeLoader([item]).loadBase({
    cli,
    now,
    pendingAnswered: { '7': now + 5000 },
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peera' }
  })
  assert.equal(withPending.sourceMode, 'sqlite+cli')
  assert.equal(withPending.needsYouItems.length, 1)
  assert.equal(withPending.needsYouItems[0].pendingAnswered, true)
  assert.equal(withPending.needsYouItems[0].chatTitle, '虚构待拍板会话')
  assert.deepEqual(withPending.needsYouItems[0].options, [
    { label: '方案甲', detail: '说明甲', recommended: true }
  ])
  assert.equal(item.pendingAnswered, undefined)
  assert.deepEqual(calls, [])

  const expired = await makeLoader([item]).loadBase({
    cli,
    now,
    pendingAnswered: { '7': now - 1 },
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peera' }
  })
  assert.equal(expired.needsYouItems[0].pendingAnswered, undefined)
  assert.deepEqual(calls, [])

  const zeroItems = await makeLoader([]).loadBase({
    cli,
    now,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peera' }
  })
  assert.equal(zeroItems.sourceMode, 'sqlite+cli')
  assert.deepEqual(zeroItems.needsYouItems, [])
  assert.deepEqual(calls, [])
})

test('degrades paired mode to environment-aware CLI lists when the remote index fails', async () => {
  const calls: string[] = []
  const now = 60_000
  const cli = fakeCli({
    botChats: async (bot, all, environment) => {
      calls.push(`bot chats ${bot} ${String(all)} ${String(environment)}`)
      return {
        ok: true,
        result: {
          bot,
          chats:
            bot === 'Alpha'
              ? [
                  {
                    id: 'cli-chat-1',
                    title: '虚构 CLI 会话',
                    lastActivityAt: now - 500,
                    home: false
                  }
                ]
              : []
        }
      }
    },
    botItemList: async (bot, status, environment) => {
      calls.push(`bot item list ${bot} ${String(status)} ${String(environment)}`)
      return { ok: true, result: { botName: bot, items: [] } }
    },
    botItemShow: async (number, environment) => {
      calls.push(`bot item show ${String(number)} ${String(environment)}`)
      return { ok: true, result: { item: { number: Number(number), title: '', status: 'needs_you' }, events: [] } }
    }
  })
  const loader = new HubDataLoader({
    botsRoot: path.join(os.tmpdir(), 'my-hub-remote-fallback-bots'),
    sessionDbPath: path.join(os.tmpdir(), 'my-hub-remote-fallback-session.db'),
    itemsDbPath: path.join(os.tmpdir(), 'my-hub-remote-fallback-items.sqlite'),
    remoteIndexReader: async () => ({
      ok: false,
      code: 'timeout',
      error: 'SSH 探测超时',
      fetchedAt: now
    })
  })
  const base = await loader.loadBase({
    cli,
    now,
    remote: {
      environment: 'PeerA',
      bots: [{ id: 'bot-alpha-id', name: 'Alpha', server: { on: 'PeerA' } }],
      sshEnabled: true,
      sshHost: 'peera'
    }
  })
  assert.equal(base.sourceMode, 'cli-fallback')
  assert.equal(base.warnings.includes('远程来源分类暂不可用，已切基础列表模式'), true)
  assert.deepEqual(
    base.chats.map((chat) => ({ id: chat.id, origin: chat.origin })),
    [{ id: 'cli-chat-1', origin: 'other' }]
  )
  assert.deepEqual(base.avatarRefs, {})
  assert.equal(calls.includes('bot chats Alpha true PeerA'), true)
  assert.equal(calls.includes('bot item list Alpha needs_you PeerA'), true)
})

test('keeps the last healthy remote index across transient failures and warns only after 30 seconds', async () => {
  const calls: string[] = []
  const now = 100_000
  const remoteBots: BotListRow[] = [{ id: 'bot-alpha-id', name: 'Alpha', server: { on: 'PeerA' } }]
  const cli = fakeCli({
    botChats: async (bot, all, environment) => {
      calls.push(`bot chats ${bot} ${String(all)} ${String(environment)}`)
      return {
        ok: true,
        result: {
          bot,
          chats: [
            {
              id: 'cli-chat-1',
              title: 'Home',
              lastActivityAt: now - 1000,
              home: true
            }
          ]
        }
      }
    },
    botItemList: async (bot, status, environment) => {
      calls.push(`bot item list ${bot} ${String(status)} ${String(environment)}`)
      return { ok: true, result: { botName: bot, items: [] } }
    },
    botItemShow: async (number, environment) => {
      calls.push(`bot item show ${String(number)} ${String(environment)}`)
      return {
        ok: true,
        result: { item: { number: Number(number), title: '', status: 'needs_you' }, events: [] }
      }
    }
  })
  let fail = false
  const loader = new HubDataLoader({
    botsRoot: path.join(os.tmpdir(), 'my-hub-last-good-bots'),
    sessionDbPath: path.join(os.tmpdir(), 'my-hub-last-good-session.db'),
    itemsDbPath: path.join(os.tmpdir(), 'my-hub-last-good-items.sqlite'),
    remoteIndexReader: async () => {
      if (fail) {
        return { ok: false, code: 'timeout', error: 'SSH 探测超时', fetchedAt: now }
      }
      return {
        ok: true,
        fetchedAt: now,
        origins: {
          's-one': {
            origin: 'human_joined',
            updatedAt: 9000,
            title: 'Home',
            state: 'open',
            bot: 'Alpha',
            workspaceId: 'folder:alpha'
          }
        },
        botAvatars: { Alpha: 'mascot:A1' },
        hasNeedsYouItems: true,
        needsYouItems: []
      }
    }
  })

  const healthy = await loader.loadBase({
    cli,
    now,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peera' }
  })
  assert.equal(healthy.sourceMode, 'sqlite+cli')
  assert.deepEqual(
    healthy.chats.map((chat) => chat.id),
    ['s-one']
  )
  assert.deepEqual(healthy.warnings, [])

  fail = true
  const revalidating = await loader.loadBase({
    cli,
    now: now + 20_000,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peera' }
  })
  assert.equal(revalidating.sourceMode, 'sqlite+cli')
  assert.deepEqual(
    revalidating.chats.map((chat) => chat.id),
    ['s-one']
  )
  assert.equal(revalidating.warnings.includes(REMOTE_STALE_WARNING), false)
  assert.equal(calls.length, 0)

  const stale = await loader.loadBase({
    cli,
    now: now + 31_000,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peera' }
  })
  assert.equal(stale.sourceMode, 'sqlite+cli')
  assert.deepEqual(
    stale.chats.map((chat) => chat.id),
    ['s-one']
  )
  assert.equal(stale.warnings.includes(REMOTE_STALE_WARNING), true)
  assert.equal(calls.length, 0)

  const otherEnvironment = await loader.loadBase({
    cli,
    now: now + 35_000,
    remote: { environment: 'PeerB', bots: remoteBots, sshEnabled: true, sshHost: 'peerb' }
  })
  assert.equal(otherEnvironment.sourceMode, 'cli-fallback')
  assert.equal(
    calls.some((call) => call.endsWith(' PeerB')),
    true
  )

  const expired = await loader.loadBase({
    cli,
    now: now + REMOTE_LAST_GOOD_GRACE_MS + 1,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peera' }
  })
  assert.equal(expired.sourceMode, 'cli-fallback')
  assert.deepEqual(
    expired.chats.map((chat) => chat.id),
    ['cli-chat-1']
  )
})

test('paired mode skips SSH probing by default and immediately falls back to CLI when disabled or host is invalid', async () => {
  const now = 120_000
  const remoteBots: BotListRow[] = [{ id: 'bot-alpha-id', name: 'Alpha', server: { on: 'PeerA' } }]
  const { cli } = makeCliFallbackStub(now)
  let sshCalls = 0
  const loader = new HubDataLoader({
    botsRoot: path.join(os.tmpdir(), 'my-hub-ssh-optin-bots'),
    sessionDbPath: path.join(os.tmpdir(), 'my-hub-ssh-optin-session.db'),
    itemsDbPath: path.join(os.tmpdir(), 'my-hub-ssh-optin-items.sqlite'),
    remoteIndexReader: async (host) => {
      sshCalls += 1
      return {
        ok: true,
        fetchedAt: now,
        origins: {
          [`s-${host}`]: {
            origin: 'human_started',
            updatedAt: now - 10,
            title: 'Opt-in SSH 会话',
            state: 'open',
            bot: 'Alpha',
            workspaceId: 'folder:alpha'
          }
        },
        botAvatars: { Alpha: 'mascot:A1' },
        hasNeedsYouItems: true,
        needsYouItems: []
      }
    }
  })

  const defaultOff = await loader.loadBase({
    cli,
    now,
    remote: { environment: 'PeerA', bots: remoteBots }
  })
  assert.equal(defaultOff.sourceMode, 'cli-fallback')
  assert.equal(sshCalls, 0)
  assert.deepEqual(defaultOff.warnings, [])

  const offEvenWithHost = await loader.loadBase({
    cli,
    now: now + 100,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: false, sshHost: 'peer-a' }
  })
  assert.equal(offEvenWithHost.sourceMode, 'cli-fallback')
  assert.equal(sshCalls, 0)

  const enabledWithoutHost = await loader.loadBase({
    cli,
    now: now + 200,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: '' }
  })
  assert.equal(enabledWithoutHost.sourceMode, 'cli-fallback')
  assert.equal(sshCalls, 0)
  assert.equal(enabledWithoutHost.warnings.some((w) => w.includes('未填写主机名')), true)

  const enabledInvalidHost = await loader.loadBase({
    cli,
    now: now + 300,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: '-oProxyCommand=id' }
  })
  assert.equal(enabledInvalidHost.sourceMode, 'cli-fallback')
  assert.equal(sshCalls, 0)
  assert.equal(enabledInvalidHost.warnings.some((w) => w.includes('主机名无效')), true)

  const optedIn = await loader.loadBase({
    cli,
    now: now + 400,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: true, sshHost: 'peer-a' }
  })
  assert.equal(optedIn.sourceMode, 'sqlite+cli')
  assert.equal(sshCalls, 1)
  assert.deepEqual(
    optedIn.chats.map((chat) => chat.id),
    ['s-peer-a']
  )

  const turnedOff = await loader.loadBase({
    cli,
    now: now + 500,
    remote: { environment: 'PeerA', bots: remoteBots, sshEnabled: false, sshHost: 'peer-a' }
  })
  assert.equal(turnedOff.sourceMode, 'cli-fallback')
  assert.equal(sshCalls, 1)
  assert.deepEqual(
    turnedOff.chats.map((chat) => chat.id),
    ['cli-chat-1', 'cli-chat-2']
  )
})

test('prefers the read-only LAN index over SSH and never calls SSH when the LAN client fails', async () => {
  clearRemoteLanIndexCache()
  const now = 80_000
  const token = 'fictional-lan-token-0123456789abcdef'
  const remoteBots: BotListRow[] = [{ id: 'bot-alpha-id', name: 'Alpha', server: { on: 'PeerA' } }]
  const { cli } = makeCliFallbackStub(now)
  let served = 0
  const handle = startLanIndexServer({
    bind: '127.0.0.1',
    port: 0,
    token,
    getIndex: async () => {
      served += 1
      return {
        origins: {
          's-lan': {
            origin: 'human_joined',
            updatedAt: 9100,
            title: 'Home',
            state: 'open',
            bot: 'Alpha',
            workspaceId: 'folder:alpha'
          }
        },
        botAvatars: { Alpha: 'mascot:A1' },
        hasNeedsYouItems: true,
        needsYouItems: []
      }
    }
  })
  try {
    await handle.ready
    assert.ok(handle.port > 0)
    const lanClientConfig: LanClientConfig = {
      mode: 'client',
      endpoints: [`http://127.0.0.1:${handle.port}/v1/index`],
      token
    }
    let sshCalls = 0
    const loader = new HubDataLoader({
      botsRoot: path.join(os.tmpdir(), 'my-hub-lan-unused-bots'),
      sessionDbPath: path.join(os.tmpdir(), 'my-hub-lan-unused-session.db'),
      itemsDbPath: path.join(os.tmpdir(), 'my-hub-lan-unused-items.sqlite'),
      lanClientConfig,
      remoteIndexReader: async () => {
        sshCalls += 1
        return { ok: false, code: 'ssh_failed', error: '不应调用 SSH', fetchedAt: now }
      }
    })
    const base = await loader.loadBase({
      cli,
      now,
      remote: { environment: 'PeerA', bots: remoteBots }
    })
    assert.equal(base.sourceMode, 'sqlite+cli')
    assert.deepEqual(
      base.chats.map((chat) => ({ id: chat.id, origin: chat.origin, bot: chat.bot })),
      [{ id: 's-lan', origin: 'human_joined', bot: 'Alpha' }]
    )
    assert.deepEqual(base.avatarRefs, { Alpha: 'mascot:A1' })
    assert.equal(sshCalls, 0)
    assert.equal(served, 1)

    const cachedSecond = await loader.loadBase({
      cli,
      now: now + 1000,
      remote: { environment: 'PeerA', bots: remoteBots }
    })
    assert.equal(cachedSecond.sourceMode, 'sqlite+cli')
    assert.equal(served, 1)
    assert.equal(sshCalls, 0)

    await handle.close()
    clearRemoteLanIndexCache()
    const staleAfterClose = await loader.loadBase({
      cli,
      now: now + 10_000,
      remote: { environment: 'PeerA', bots: remoteBots }
    })
    assert.equal(staleAfterClose.sourceMode, 'sqlite+cli')
    assert.deepEqual(
      staleAfterClose.chats.map((chat) => chat.id),
      ['s-lan']
    )
    assert.equal(staleAfterClose.warnings.includes(REMOTE_STALE_WARNING), false)
    assert.equal(sshCalls, 0)

    let failingSshCalls = 0
    const coldLoader = new HubDataLoader({
      botsRoot: path.join(os.tmpdir(), 'my-hub-lan-cold-bots'),
      sessionDbPath: path.join(os.tmpdir(), 'my-hub-lan-cold-session.db'),
      itemsDbPath: path.join(os.tmpdir(), 'my-hub-lan-cold-items.sqlite'),
      lanClientConfig,
      remoteIndexReader: async () => {
        failingSshCalls += 1
        return { ok: false, code: 'ssh_failed', error: '不应调用 SSH', fetchedAt: now }
      }
    })
    clearRemoteLanIndexCache()
    const degraded = await coldLoader.loadBase({
      cli,
      now: now + 20_000,
      remote: { environment: 'PeerA', bots: remoteBots }
    })
    assert.equal(degraded.sourceMode, 'cli-fallback')
    assert.equal(degraded.warnings.includes('远程来源分类暂不可用，已切基础列表模式'), true)
    assert.equal(failingSshCalls, 0)
  } finally {
    await handle.close()
    clearRemoteLanIndexCache()
  }
})

test('extracts lastHumanAt observedAt and ignores batch-refreshed updatedAt when lastTurn.at exists', () => {
  const fixture = buildFixture({ promptColumn: true })
  try {
    const db = new DatabaseSync(fixture.sessionDbPath)
    const restartStamp = Date.UTC(2026, 11, 25, 4, 10, 5)
    const realTurnAt = Date.UTC(2026, 11, 10, 16, 31, 58)
    const humanFirstAt = Date.UTC(2026, 11, 10, 16, 10, 0)
    const humanLastAt = Date.UTC(2026, 11, 10, 16, 30, 21)
    const botMailAfterAt = Date.UTC(2026, 11, 10, 16, 31, 0)
    const alphaDir = path.join(fixture.botsRoot, 'alpha')
    try {
      db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(
        's-batch-stale',
        JSON.stringify({
          launchDirectory: alphaDir,
          updatedAt: restartStamp,
          conversationName: '示例历史会话',
          lastTurn: { state: 'settled', at: realTurnAt },
          location: { workspaceId: 'folder:alpha' }
        })
      )
      db.prepare(
        'INSERT INTO journal_chat_state (session_id, epoch, last_activity_at) VALUES (?, ?, ?)'
      ).run('s-batch-stale', 'ep-1', restartStamp)
      const insertItem = db.prepare(
        'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, hidden, prompt, kind, message_role, payload_json) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?)'
      )
      insertItem.run(
        's-batch-stale',
        'ep-1',
        'i-1',
        1,
        'message',
        'user',
        JSON.stringify({ observedAt: humanFirstAt, body: { typedBy: { by: 'device', own: true } } })
      )
      insertItem.run(
        's-batch-stale',
        'ep-1',
        'i-2',
        2,
        'message',
        'user',
        JSON.stringify({ observedAt: humanLastAt, body: { typedBy: { by: 'device', own: true } } })
      )
      insertItem.run(
        's-batch-stale',
        'ep-1',
        'i-3',
        3,
        'message',
        'user',
        JSON.stringify({ observedAt: botMailAfterAt, body: { from: { kind: 'agent' } } })
      )
    } finally {
      db.close()
    }

    const result = readRecentBotChats({
      sessionDbPath: fixture.sessionDbPath,
      lookup: fixture.lookup,
      limit: 50
    })
    const stale = result.chats.find((chat) => chat.id === 's-batch-stale')
    assert.ok(stale)
    assert.equal(stale!.origin, 'human_started')
    assert.equal(stale!.lastHumanAt, humanLastAt)
    assert.equal(stale!.lastActivityAt, realTurnAt)
    assert.equal(stale!.updatedAt, realTurnAt)
    assert.notEqual(stale!.updatedAt, restartStamp)
  } finally {
    fixture.cleanup()
  }
})
