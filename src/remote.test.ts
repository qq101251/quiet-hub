import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  REMOTE_INDEX_SCRIPT,
  clearRemoteIndexCache,
  isValidRemoteSshHost,
  readRemoteOriginAndAvatarIndex,
  type RemoteExecResult,
  type RemoteExecutor
} from './remote.ts'

test('probes remote origins and avatars through SSH and caches with single-flight', async () => {
  clearRemoteIndexCache()
  let calls = 0
  let seenFile = ''
  let seenArgs: string[] = []
  let seenInput = ''
  const payload = {
    ok: true,
    origins: {
      's-1': {
        origin: 'human_started',
        updatedAt: 1000,
        title: '虚构远端会话',
        state: 'open',
        bot: 'Alpha',
        workspaceId: 'folder:alpha'
      },
      's-2': {
        origin: 'bot_mail',
        updatedAt: 900,
        title: '虚构远端邮件',
        state: null,
        bot: 'Beta',
        workspaceId: null
      },
      's-bad': { origin: 'weird', updatedAt: 'nope', title: 5, state: 7, bot: ' ' }
    },
    botAvatars: {
      Alpha: 'mascot:C4',
      Beta: 'data:image/png;base64,QQ==',
      Evil: 'data:text/html;base64,QQ==',
      Upload: 'upload:no-data'
    }
  }
  const result = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    timeoutMs: 6000,
    executor: async (file, args, options) => {
      calls += 1
      seenFile = file
      seenArgs = [...args]
      seenInput = options.input
      return { stdout: JSON.stringify(payload), stderr: '', code: 0 }
    }
  })
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.deepEqual(result.origins['s-1'], {
      origin: 'human_started',
      updatedAt: 1000,
      lastActivityAt: 1000,
      lastHumanAt: 0,
      title: '虚构远端会话',
      state: 'open',
      bot: 'Alpha',
      workspaceId: 'folder:alpha'
    })
    assert.equal(result.origins['s-2'].origin, 'bot_mail')
    assert.equal(result.origins['s-2'].updatedAt, 900)
    assert.equal(result.origins['s-bad'], undefined)
    assert.deepEqual(result.botAvatars, {
      Alpha: 'mascot:C4',
      Beta: 'data:image/png;base64,QQ=='
    })
  }
  assert.equal(seenFile, 'ssh')
  assert.deepEqual(seenArgs.slice(0, 8), [
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=4',
    '-o',
    'StrictHostKeyChecking=yes',
    'peer-a',
    'node'
  ])
  assert.equal(seenArgs[8], '-')
  assert.equal(seenArgs.length, 9)
  assert.match(seenInput, /readOnly: true/)
  assert.match(seenInput, /DatabaseSync/)
  assert.equal(calls, 1)

  clearRemoteIndexCache()
  let sharedCalls = 0
  let releaseExecutor: ((value: RemoteExecResult) => void) | null = null
  const slowExecutor = (): Promise<RemoteExecResult> => {
    sharedCalls += 1
    return new Promise((resolve) => {
      releaseExecutor = resolve
    })
  }
  const first = readRemoteOriginAndAvatarIndex('peer-cache', {
    cacheKey: 'shared-key',
    ttlMs: 15_000,
    now: () => 1000,
    executor: slowExecutor
  })
  const second = readRemoteOriginAndAvatarIndex('peer-cache', {
    cacheKey: 'shared-key',
    ttlMs: 15_000,
    now: () => 1000,
    executor: slowExecutor
  })
  assert.equal(sharedCalls, 1)
  releaseExecutor?.({ stdout: JSON.stringify(payload), stderr: '', code: 0 })
  const [one, two] = await Promise.all([first, second])
  assert.equal(one.ok, true)
  assert.equal(two.ok, true)
  assert.equal(sharedCalls, 1)

  const cached = await readRemoteOriginAndAvatarIndex('peer-cache', {
    cacheKey: 'shared-key',
    ttlMs: 15_000,
    now: () => 1001,
    executor: async () => {
      sharedCalls += 1
      return { stdout: '', stderr: '', code: 0 }
    }
  })
  assert.equal(cached.ok, true)
  assert.equal(sharedCalls, 1)
  clearRemoteIndexCache()
})

test('parses remote needs-you items and distinguishes empty from unavailable', async () => {
  clearRemoteIndexCache()
  const makeExecutor = (payload: unknown): RemoteExecutor => async () => ({
    stdout: JSON.stringify(payload),
    stderr: '',
    code: 0
  })
  const longComment = `${'虚构评论'.repeat(400)}结尾`
  const full = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: makeExecutor({
      ok: true,
      origins: {},
      botAvatars: {},
      hasNeedsYouItems: true,
      needsYouItems: [
        {
          number: 12,
          bot: 'Alpha',
          chatId: 's-1',
          chatTitle: '虚构会话',
          title: '虚构待拍板',
          comment: longComment,
          question: '请选择虚构方案？',
          options: [
            { label: '方案甲', detail: '说明甲', recommended: true },
            { label: '  ', detail: '应跳过', recommended: false },
            { label: '方案乙', detail: '说明乙', recommended: false }
          ],
          eventId: 'e900',
          version: 3,
          lastActivityAt: 1234
        },
        { number: 'bad', bot: 'Alpha' }
      ]
    })
  })
  assert.equal(full.ok, true)
  if (full.ok) {
    assert.equal(full.hasNeedsYouItems, true)
    assert.equal(Array.isArray(full.needsYouItems), true)
    assert.equal(full.needsYouItems?.length, 1)
    const item = full.needsYouItems![0]
    assert.equal(item.number, 12)
    assert.equal(item.bot, 'Alpha')
    assert.equal(item.chatId, 's-1')
    assert.equal(item.chatTitle, '虚构会话')
    assert.equal(item.comment.length, 1500)
    assert.equal(item.comment.endsWith('…'), true)
    assert.equal(item.question, '请选择虚构方案？')
    assert.deepEqual(item.options, [
      { label: '方案甲', detail: '说明甲', recommended: true },
      { label: '方案乙', detail: '说明乙', recommended: false }
    ])
    assert.equal(item.eventId, 'e900')
    assert.equal(item.version, 3)
    assert.equal(item.lastActivityAt, 1234)
  }

  const empty = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: makeExecutor({
      ok: true,
      origins: {},
      botAvatars: {},
      hasNeedsYouItems: true,
      needsYouItems: []
    })
  })
  assert.equal(empty.ok, true)
  if (empty.ok) {
    assert.equal(empty.hasNeedsYouItems, true)
    assert.deepEqual(empty.needsYouItems, [])
  }

  const missing = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: makeExecutor({ ok: true, origins: {}, botAvatars: {} })
  })
  assert.equal(missing.ok, true)
  if (missing.ok) {
    assert.equal(missing.hasNeedsYouItems, false)
    assert.equal(missing.needsYouItems, undefined)
  }

  const unavailable = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: makeExecutor({
      ok: true,
      origins: {},
      botAvatars: {},
      hasNeedsYouItems: false
    })
  })
  assert.equal(unavailable.ok, true)
  if (unavailable.ok) {
    assert.equal(unavailable.hasNeedsYouItems, false)
    assert.equal(unavailable.needsYouItems, undefined)
  }
})

test('rejects unsafe SSH host names without invoking the executor', async () => {
  clearRemoteIndexCache()
  assert.equal(isValidRemoteSshHost('peer-a'), true)
  assert.equal(isValidRemoteSshHost('peer_01.local'), true)
  const hosts = [
    '',
    '   ',
    'peer-a;rm -rf /',
    'peer a',
    'peer\na',
    'peer\ta',
    'peer|cat',
    'peer`id`',
    '$(whoami)',
    'a'.repeat(65),
    '-oProxyCommand=whoami',
    '-peer'
  ]
  for (const host of hosts) {
    assert.equal(isValidRemoteSshHost(host), false, host)
    let called = false
    const result = await readRemoteOriginAndAvatarIndex(host, {
      cache: false,
      executor: async () => {
        called = true
        return { stdout: '', stderr: '', code: 0 }
      }
    })
    assert.equal(result.ok, false, host)
    if (!result.ok) assert.equal(result.code, 'invalid_host', host)
    assert.equal(called, false, host)
  }
})

test('maps SSH timeouts, failures and bad payloads into typed failures', async () => {
  clearRemoteIndexCache()
  const timeout = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: async () => ({ stdout: '', stderr: '', code: null, timedOut: true })
  })
  assert.equal(timeout.ok, false)
  if (!timeout.ok) assert.equal(timeout.code, 'timeout')

  const failed = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: async () => ({
      stdout: '',
      stderr: 'ssh: connect to host peer-a port 22: Connection refused\n',
      code: 255
    })
  })
  assert.equal(failed.ok, false)
  if (!failed.ok) {
    assert.equal(failed.code, 'ssh_failed')
    assert.match(failed.error, /Connection refused/)
  }

  const badJson = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: async () => ({ stdout: 'not json', stderr: '', code: 0 })
  })
  assert.equal(badJson.ok, false)
  if (!badJson.ok) assert.equal(badJson.code, 'invalid_output')

  const remoteError = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: async () => ({
      stdout: JSON.stringify({ ok: false, error: 'remote session database not found' }),
      stderr: '',
      code: 0
    })
  })
  assert.equal(remoteError.ok, false)
  if (!remoteError.ok) {
    assert.equal(remoteError.code, 'remote_error')
    assert.match(remoteError.error, /database/)
  }

  const thrown = await readRemoteOriginAndAvatarIndex('peer-a', {
    cache: false,
    executor: async () => {
      throw new Error('spawn ssh ENOENT')
    }
  })
  assert.equal(thrown.ok, false)
  if (!thrown.ok) assert.equal(thrown.code, 'ssh_failed')
})

test('embedded remote script classifies fictional sessions without returning message content', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-remote-script-'))
  try {
    const botsRoot = path.join(root, 'bots')
    const alphaDir = path.join(botsRoot, 'alpha')
    const betaDir = path.join(botsRoot, 'beta')
    fs.mkdirSync(alphaDir, { recursive: true })
    fs.mkdirSync(betaDir, { recursive: true })
    fs.writeFileSync(
      path.join(alphaDir, 'bot.json'),
      JSON.stringify({ id: 'bot-alpha', name: 'Alpha', avatar: 'mascot:C4' })
    )
    fs.writeFileSync(
      path.join(betaDir, 'bot.json'),
      JSON.stringify({ id: 'bot-beta', name: 'Beta', avatar: 'upload:small' })
    )
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    fs.writeFileSync(path.join(betaDir, 'avatar.png'), pngBytes)

    const dbPath = path.join(root, 'agent-session-domain.db')
    const db = new DatabaseSync(dbPath)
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
    const insertItem = db.prepare(
      "INSERT INTO journal_items(session_id, epoch, item_id, ordinal, hidden, kind, message_role, payload_json) VALUES (?, ?, ?, ?, 0, 'message', 'user', ?)"
    )
    const addSession = (
      id: string,
      launchDirectory: string,
      updatedAt: number,
      title: string,
      messages: unknown[]
    ): void => {
      insertRecord.run(
        id,
        JSON.stringify({
          sessionId: id,
          launchDirectory,
          updatedAt,
          conversationName: title,
          lastTurn: { state: 'settled' },
          location: { workspaceId: null }
        })
      )
      const epoch = `epoch-${id}`
      insertState.run(id, epoch, updatedAt)
      messages.forEach((message, index) => {
        insertItem.run(id, epoch, `item-${index}`, index + 1, JSON.stringify(message))
      })
    }
    const privateBody = '绝密虚构聊天正文绝不回传'
    addSession('s-human', alphaDir, 3000, '虚构人类会话', [
      {
        body: {
          kind: 'message',
          role: 'user',
          blocks: [],
          text: privateBody,
          typedBy: { by: 'device', deviceId: 'fake' }
        }
      }
    ])
    addSession('s-mail', alphaDir, 2000, '虚构邮件会话', [
      {
        body: {
          kind: 'message',
          role: 'user',
          blocks: [],
          text: privateBody,
          from: { kind: 'agent' }
        }
      }
    ])
    addSession('s-auto', betaDir, 1000, '虚构自动会话', [
      {
        body: {
          kind: 'message',
          role: 'user',
          blocks: [],
          text: privateBody,
          origin: 'automation-run',
          automationRun: { runId: 'run-1' }
        }
      }
    ])
    addSession('s-worker', path.join(root, 'worktrees', 'worker'), 4000, '虚构工人会话', [
      { body: { kind: 'message', role: 'user', blocks: [], typedBy: { by: 'device' } } }
    ])
    const longMailBody = {
      body: {
        kind: 'message',
        role: 'user',
        blocks: [],
        text: privateBody,
        from: { kind: 'agent' }
      }
    }
    addSession(
      's-late-human',
      alphaDir,
      500,
      '虚构长会话',
      [
        ...Array.from({ length: 50 }, () => longMailBody),
        {
          body: {
            kind: 'message',
            role: 'user',
            blocks: [],
            text: privateBody,
            typedBy: { by: 'device', deviceId: 'fake' }
          }
        }
      ]
    )
    addSession(
      's-late-mail',
      alphaDir,
      400,
      '虚构长邮件会话',
      Array.from({ length: 50 }, () => longMailBody)
    )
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
    const longItemComment = `${'虚构待拍板评论'.repeat(300)}结尾`
    itemsDb
      .prepare(
        'INSERT INTO items(uid, number, owner_bot_id, chat_id, status, title, description, done_means, question_event, version, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('uid-12', 12, 'bot-alpha', 's-human', 'needs_you', '虚构待拍板事项', null, null, 900, 4, 5000)
    itemsDb
      .prepare(
        'INSERT INTO item_events(id, item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        900,
        'uid-12',
        'commented',
        '{"kind":"bot"}',
        JSON.stringify({
          text: longItemComment,
          ask: {
            context: '虚构上下文',
            questions: [
              {
                prompt: '请选择虚构方案？',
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
    const nonNeedsYouSecret = '绝密非待拍板事项标题不应回传'
    itemsDb
      .prepare(
        'INSERT INTO items(uid, number, owner_bot_id, chat_id, status, title, description, done_means, question_event, version, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('uid-13', 13, 'bot-alpha', 's-human', 'done', nonNeedsYouSecret, null, null, null, 1, 100)
    itemsDb.close()

    const spawnEnv = {
      ...process.env,
      APPDATA: path.join(root, 'empty-appdata'),
      HOME: path.join(root, 'empty-home'),
      USERPROFILE: path.join(root, 'empty-home'),
      XDG_CONFIG_HOME: path.join(root, 'empty-xdg'),
      MY_HUB_REMOTE_SESSION_DB: dbPath,
      MY_HUB_REMOTE_BOTS_DIR: botsRoot,
      MY_HUB_REMOTE_ITEMS_DB: ''
    }
    const run = spawnSync(process.execPath, ['-'], {
      input: REMOTE_INDEX_SCRIPT,
      env: spawnEnv,
      encoding: 'utf8',
      timeout: 15_000
    })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout.includes(privateBody), false)
    assert.equal(run.stdout.includes(nonNeedsYouSecret), false)
    const parsed = JSON.parse(run.stdout) as {
      ok: boolean
      hasNeedsYouItems: boolean
      needsYouItems?: Array<Record<string, unknown>>
      origins: Record<string, Record<string, unknown>>
      botAvatars: Record<string, string>
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.origins['s-human'].origin, 'human_started')
    assert.equal(parsed.origins['s-human'].bot, 'Alpha')
    assert.equal(parsed.origins['s-mail'].origin, 'bot_mail')
    assert.equal(parsed.origins['s-auto'].origin, 'automation')
    assert.equal(parsed.origins['s-late-human'].origin, 'human_joined')
    assert.equal(parsed.origins['s-late-mail'].origin, 'bot_mail')
    assert.equal(parsed.origins['s-worker'], undefined)
    assert.equal(parsed.botAvatars.Alpha, 'mascot:C4')
    assert.equal(
      parsed.botAvatars.Beta,
      `data:image/png;base64,${pngBytes.toString('base64')}`
    )
    assert.equal(parsed.hasNeedsYouItems, true)
    assert.equal(Array.isArray(parsed.needsYouItems), true)
    assert.equal(parsed.needsYouItems?.length, 1)
    const item = parsed.needsYouItems![0]
    assert.equal(item.number, 12)
    assert.equal(item.bot, 'Alpha')
    assert.equal(item.chatId, 's-human')
    assert.equal(item.chatTitle, '虚构人类会话')
    assert.equal(item.title, '虚构待拍板事项')
    assert.equal(String(item.comment).length, 1500)
    assert.equal(String(item.comment).endsWith('…'), true)
    assert.equal(item.question, '请选择虚构方案？')
    assert.deepEqual(item.options, [
      { label: '方案甲', detail: '甲的说明', recommended: false },
      { label: '方案乙', detail: '乙的说明', recommended: true },
      { label: '方案丙', detail: '', recommended: false }
    ])
    assert.equal(item.eventId, 'e900')
    assert.equal(item.version, 4)
    assert.equal(item.lastActivityAt, 5000)

    fs.rmSync(itemsDbPath, { force: true })
    const missingRun = spawnSync(process.execPath, ['-'], {
      input: REMOTE_INDEX_SCRIPT,
      env: spawnEnv,
      encoding: 'utf8',
      timeout: 15_000
    })
    assert.equal(missingRun.status, 0, missingRun.stderr)
    const missingParsed = JSON.parse(missingRun.stdout) as {
      ok: boolean
      hasNeedsYouItems?: boolean
      needsYouItems?: unknown
    }
    assert.equal(missingParsed.ok, true)
    assert.equal(missingParsed.hasNeedsYouItems, false)
    assert.equal('needsYouItems' in missingParsed, false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('embedded remote script detects late human prompts with the prompt-column schema', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-remote-prompt-'))
  try {
    const botsRoot = path.join(root, 'bots')
    const alphaDir = path.join(botsRoot, 'alpha')
    fs.mkdirSync(alphaDir, { recursive: true })
    fs.writeFileSync(
      path.join(alphaDir, 'bot.json'),
      JSON.stringify({ id: 'bot-alpha', name: 'Alpha', avatar: 'mascot:A1' })
    )
    const dbPath = path.join(root, 'agent-session-domain.db')
    const db = new DatabaseSync(dbPath)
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
        prompt INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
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
    const insertItem = db.prepare(
      "INSERT INTO journal_items(session_id, epoch, item_id, ordinal, hidden, kind, message_role, prompt, payload_json) VALUES (?, ?, ?, ?, 0, 'message', 'user', 1, ?)"
    )
    const addSession = (id: string, title: string, messages: unknown[]): void => {
      insertRecord.run(
        id,
        JSON.stringify({
          sessionId: id,
          launchDirectory: alphaDir,
          updatedAt: 1000,
          conversationName: title,
          lastTurn: { state: 'settled' },
          location: { workspaceId: null }
        })
      )
      insertState.run(id, `epoch-${id}`, 1000)
      messages.forEach((message, index) => {
        insertItem.run(id, `epoch-${id}`, `item-${index}`, index + 1, JSON.stringify(message))
      })
    }
    const mailMessage = { body: { kind: 'message', role: 'user', blocks: [], from: { kind: 'agent' } } }
    const humanMessage = {
      body: { kind: 'message', role: 'user', blocks: [], typedBy: { by: 'device', deviceId: 'fake' } }
    }
    addSession(
      's-prompt-late-human',
      '虚构长会话',
      [...Array.from({ length: 49 }, () => mailMessage), humanMessage]
    )
    addSession(
      's-prompt-long-mail',
      '虚构长邮件',
      Array.from({ length: 60 }, () => mailMessage)
    )
    db.exec('COMMIT')
    db.close()

    const run = spawnSync(process.execPath, ['-'], {
      input: REMOTE_INDEX_SCRIPT,
      env: {
        ...process.env,
        APPDATA: path.join(root, 'empty-appdata'),
        HOME: path.join(root, 'empty-home'),
        USERPROFILE: path.join(root, 'empty-home'),
        XDG_CONFIG_HOME: path.join(root, 'empty-xdg'),
        MY_HUB_REMOTE_SESSION_DB: dbPath,
        MY_HUB_REMOTE_BOTS_DIR: botsRoot,
        MY_HUB_REMOTE_ITEMS_DB: ''
      },
      encoding: 'utf8',
      timeout: 15_000
    })
    assert.equal(run.status, 0, run.stderr)
    const parsed = JSON.parse(run.stdout) as {
      ok: boolean
      origins: Record<string, { origin: string }>
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.origins['s-prompt-late-human'].origin, 'human_joined')
    assert.equal(parsed.origins['s-prompt-long-mail'].origin, 'bot_mail')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('never caches failed remote probes so the next call recovers immediately', async () => {
  clearRemoteIndexCache()
  let calls = 0
  const now = 1000
  const options = {
    cacheKey: 'failure-not-cached',
    ttlMs: 15_000,
    now: () => now,
    executor: async () => {
      calls += 1
      if (calls === 1) {
        return { stdout: '', stderr: 'ssh: Connection refused', code: 255 }
      }
      return {
        stdout: JSON.stringify({ ok: true, origins: {}, botAvatars: {} }),
        stderr: '',
        code: 0
      }
    }
  }
  const first = await readRemoteOriginAndAvatarIndex('peer-a', options)
  assert.equal(first.ok, false)
  const second = await readRemoteOriginAndAvatarIndex('peer-a', options)
  assert.equal(second.ok, true)
  assert.equal(calls, 2)
  const cached = await readRemoteOriginAndAvatarIndex('peer-a', options)
  assert.equal(cached.ok, true)
  assert.equal(calls, 2)
  clearRemoteIndexCache()
})
