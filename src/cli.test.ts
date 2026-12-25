import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  Semaphore,
  applyEnvironmentArgs,
  cleanCallerEnv,
  createOrcaCli,
  detectTargetEnvironment,
  isValidEnvironmentName,
  isWhitelistedArgs,
  parseCliJson,
  readFocusedFlag,
  resolveOrcaBinary,
  toCliResult,
  type BotListRow
} from './cli.ts'

test('whitelists only the documented orca commands', () => {
  const allowed = [
    ['bot', 'list', '--json'],
    ['bot', 'chats', '--bot', 'Alpha', '--json'],
    ['bot', 'chats', 'open', 'chat-1', '--bot', 'Alpha', '--focus', '--json'],
    ['bot', 'item', 'list', '--bot', 'Alpha', '--status', 'needs_you', '--json'],
    ['bot', 'item', 'show', '12', '--json'],
    ['worktree', 'ps', '--json'],
    ['agent', 'send', '--id', 'orca_session_id:chat-1', '--text', 'ok', '--json'],
    ['orchestration', 'send', '--from', 'plugin:quiet-hub', '--to', 'bot:Alpha', '--type', 'status', '--subject', 'x', '--body', 'y', '--json'],
    ['plugin', 'list', '--json'],
    ['plugin', 'open', 'quiet-hub', '--panel', 'quiet-hub', '--json']
  ]
  for (const args of allowed) assert.equal(isWhitelistedArgs(args), true, args.join(' '))

  const rejected = [
    [],
    ['bot'],
    ['bot', 'delete', '--bot', 'Alpha'],
    ['terminal', 'send', '--id', 't1', '--text', 'hi'],
    ['agent', 'wait', 'orca_session_id:chat-1'],
    ['plugin', 'install', 'SomePlugin'],
    ['plugin', 'update', 'quiet-hub']
  ]
  for (const args of rejected) assert.equal(isWhitelistedArgs(args), false, args.join(' '))
})

test('strips caller identity variables without touching unrelated env', () => {
  const cleaned = cleanCallerEnv({
    PATH: '/usr/bin',
    CUSTOM_FLAG: 'keep',
    ORCA_TERMINAL_HANDLE: 'term_123',
    ORCA_SESSION_ID: 'orca_session_id:abc',
    ORCA_BOT_ID: 'bot-1',
    ORCA_BOT_NAME: 'Alpha',
    ORCA_CHAT_ID: 'chat-1',
    ORCA_RUN_ID: 'run-1',
    ORCA_DISPATCH_ID: 'dispatch-1',
    ORCA_TASK_ID: 'task-1'
  })
  assert.equal(cleaned.PATH, '/usr/bin')
  assert.equal(cleaned.CUSTOM_FLAG, 'keep')
  for (const key of [
    'ORCA_TERMINAL_HANDLE',
    'ORCA_SESSION_ID',
    'ORCA_BOT_ID',
    'ORCA_BOT_NAME',
    'ORCA_CHAT_ID',
    'ORCA_RUN_ID',
    'ORCA_DISPATCH_ID',
    'ORCA_TASK_ID'
  ]) {
    assert.equal(cleaned[key], undefined, key)
  }
})

test('parses CLI JSON safely across noise, BOM and invalid output', () => {
  assert.deepEqual(parseCliJson('\uFEFF{"ok":true,"result":{"value":1}}'), {
    ok: true,
    value: { ok: true, result: { value: 1 } }
  })
  const noisy = parseCliJson('warning: something\n{"ok":true,"result":[1,2]}\n')
  assert.equal(noisy.ok, true)
  if (noisy.ok) assert.deepEqual(noisy.value, { ok: true, result: [1, 2] })

  const lineForm = parseCliJson('debug\n{"ok":true,"result":42}')
  assert.equal(lineForm.ok, true)

  const broken = parseCliJson('not json at all')
  assert.equal(broken.ok, false)
})

test('maps CLI envelopes, errors and timeouts into CliResult', () => {
  const ok = toCliResult(
    { stdout: '{"ok":true,"result":{"bots":[]}}', stderr: '', error: null },
    false,
    15_000
  )
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.result, { bots: [] })

  const cliError = toCliResult(
    {
      stdout: '{"ok":false,"error":{"code":"invalid_argument","message":"bad bot"}}',
      stderr: '',
      error: Object.assign(new Error('exit 1'), { code: 1 })
    },
    false,
    15_000
  )
  assert.equal(cliError.ok, false)
  assert.equal(cliError.error?.code, 'invalid_argument')
  assert.equal(cliError.error?.message, 'bad bot')

  const timeout = toCliResult(
    { stdout: '', stderr: '', error: Object.assign(new Error('killed'), { killed: true }) },
    true,
    15_000
  )
  assert.equal(timeout.ok, false)
  assert.equal(timeout.error?.code, 'timeout')

  const missingBinary = toCliResult(
    { stdout: '', stderr: '', error: Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' }) },
    false,
    15_000
  )
  assert.equal(missingBinary.ok, false)
  assert.equal(missingBinary.error?.code, 'orca_not_found')
})

test('semaphore never exceeds the configured concurrency', async () => {
  const semaphore = new Semaphore(2)
  let active = 0
  let peak = 0
  const task = async (): Promise<void> => {
    const release = await semaphore.acquire()
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 8))
    active -= 1
    release()
  }
  await Promise.all(Array.from({ length: 8 }, () => task()))
  assert.equal(peak, 2)
  assert.equal(active, 0)
})

test('resolves an explicit binary override and detects cmd kind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-cli-'))
  try {
    const exePath = path.join(dir, process.platform === 'win32' ? 'orca.exe' : 'orca')
    fs.writeFileSync(exePath, 'stub')
    const resolved = resolveOrcaBinary({ MY_HUB_ORCA_BIN: exePath })
    assert.equal(resolved?.path, exePath)
    assert.equal(resolved?.kind, 'exe')

    const cmdPath = path.join(dir, 'orca.cmd')
    fs.writeFileSync(cmdPath, '@echo off\r\n')
    const cmd = resolveOrcaBinary({ MY_HUB_ORCA_BIN: cmdPath })
    assert.equal(cmd?.path, cmdPath)
    assert.equal(cmd?.kind, 'cmd')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('detects paired remote environments from bot list server metadata', () => {
  const localBots: BotListRow[] = [
    { id: 'bot-1', name: 'Alpha' },
    { id: 'bot-2', name: 'Beta' }
  ]
  assert.equal(detectTargetEnvironment(localBots, {}), null)
  assert.equal(detectTargetEnvironment([], {}), null)
  assert.equal(detectTargetEnvironment(undefined, {}), null)

  const remoteBots: BotListRow[] = [
    { id: 'bot-1', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } },
    { id: 'bot-2', name: 'Beta', server: { name: 'PeerA', on: 'PeerA' } }
  ]
  assert.equal(detectTargetEnvironment(remoteBots, {}), 'PeerA')
  assert.equal(detectTargetEnvironment([...localBots, ...remoteBots], {}), null)

  const nameOnly: BotListRow[] = [{ id: 'bot-1', name: 'Alpha', server: { name: 'Office-Mac' } }]
  assert.equal(detectTargetEnvironment(nameOnly, {}), 'Office-Mac')

  const majority: BotListRow[] = [
    { id: 'bot-1', name: 'Alpha', server: { on: 'PeerA' } },
    { id: 'bot-2', name: 'Beta', server: { on: 'PeerB' } },
    { id: 'bot-3', name: 'Gamma', server: { on: 'PeerB' } }
  ]
  assert.equal(detectTargetEnvironment(majority, {}), 'PeerB')
  assert.equal(detectTargetEnvironment([{ id: 'bot-1', name: ' ' }], {}), null)

  assert.equal(detectTargetEnvironment(remoteBots, { MY_HUB_TARGET_ENV: 'PeerC' }), 'PeerC')
  assert.equal(detectTargetEnvironment(localBots, { MY_HUB_TARGET_ENV: 'PeerC' }), 'PeerC')
  assert.equal(
    detectTargetEnvironment(remoteBots, { MY_HUB_TARGET_ENV: 'peer-a;rm -rf /' }),
    null
  )
  assert.equal(
    detectTargetEnvironment(remoteBots, { MY_HUB_TARGET_ENV: 'a'.repeat(65) }),
    null
  )
})

test('passes validated --environment arguments and exposes the focused flag', async () => {
  const calls: string[][] = []
  const cli = createOrcaCli({
    runner: async (args) => {
      calls.push(args)
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return { ok: true, result: { opened: true, focused: false } } as never
      }
      if (args[0] === 'worktree') {
        return { ok: true, result: { worktrees: [] } } as never
      }
      return { ok: true, result: {} } as never
    }
  })

  await cli.botChats('Alpha')
  await cli.botChats('Alpha', false, 'PeerA')
  await cli.botChats('Alpha', true, 'PeerA')
  const opened = await cli.botChatsOpen('chat-1', 'Alpha', 'PeerA')
  await cli.botItemList('Alpha', 'needs_you', 'PeerA')
  await cli.botItemShow(12, 'PeerA')
  await cli.worktreePs('PeerA')
  await cli.agentSend({ sessionId: 'chat-1', text: 'ok', environment: 'PeerA' })
  await cli.orchestrationSend({
    from: 'plugin:quiet-hub',
    to: 'bot:Alpha',
    type: 'status',
    subject: 'x',
    body: 'y',
    environment: 'PeerA'
  })
  await cli.pluginList('PeerA')
  await cli.pluginOpen('quiet-hub', 'quiet-hub', 'PeerA')

  assert.deepEqual(calls[0], ['bot', 'chats', '--bot', 'Alpha', '--json'])
  assert.deepEqual(calls[1], ['bot', 'chats', '--bot', 'Alpha', '--environment', 'PeerA', '--json'])
  assert.deepEqual(calls[2], [
    'bot',
    'chats',
    '--bot',
    'Alpha',
    '--all',
    '--environment',
    'PeerA',
    '--json'
  ])
  assert.deepEqual(calls[3], [
    'bot',
    'chats',
    'open',
    'chat-1',
    '--bot',
    'Alpha',
    '--focus',
    '--environment',
    'PeerA',
    '--json'
  ])
  assert.equal(calls[4].includes('--environment'), true)
  assert.equal(calls[4][calls[4].indexOf('--environment') + 1], 'PeerA')
  assert.equal(calls[5].includes('--environment'), true)
  assert.deepEqual(calls[6], ['worktree', 'ps', '--environment', 'PeerA', '--json'])
  assert.equal(calls[7].includes('--environment'), true)
  assert.equal(calls[8].includes('--environment'), true)
  assert.equal(calls[8].includes('PeerA'), true)
  assert.deepEqual(calls[9], ['plugin', 'list', '--environment', 'PeerA', '--json'])
  assert.deepEqual(calls[10], [
    'plugin',
    'open',
    'quiet-hub',
    '--panel',
    'quiet-hub',
    '--environment',
    'PeerA',
    '--json'
  ])

  assert.equal(opened.ok, true)
  assert.equal(opened.result?.focused, false)
  assert.equal(readFocusedFlag(opened.result), false)

  const rejected = await cli.botChats('Alpha', false, 'PeerA;bad')
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error?.code, 'invalid_environment')
  assert.equal(calls.length, 11)

  assert.equal(isValidEnvironmentName('PeerA'), true)
  assert.equal(isValidEnvironmentName('bad name'), false)
  assert.deepEqual(applyEnvironmentArgs(['bot', 'list', '--json'], 'PeerA'), {
    ok: true,
    args: ['bot', 'list', '--environment', 'PeerA', '--json']
  })
  assert.deepEqual(applyEnvironmentArgs(['bot', 'list', '--json'], undefined), {
    ok: true,
    args: ['bot', 'list', '--json']
  })
})

test('botChatsOpen omits --focus only when explicitly requested', async () => {
  const calls: string[][] = []
  const cli = createOrcaCli({
    runner: async (args) => {
      calls.push(args)
      return { ok: true, result: { opened: true } } as never
    }
  })
  await cli.botChatsOpen('chat-1', 'Alpha', 'PeerA', { focus: false })
  await cli.botChatsOpen('chat-2', 'Alpha', 'PeerA')
  await cli.botChatsOpen('chat-3', 'Alpha', 'PeerA', { focus: true })
  assert.deepEqual(calls[0], [
    'bot',
    'chats',
    'open',
    'chat-1',
    '--bot',
    'Alpha',
    '--environment',
    'PeerA',
    '--json'
  ])
  assert.equal(calls[1].includes('--focus'), true)
  assert.equal(calls[2].includes('--focus'), true)
  assert.equal(isWhitelistedArgs(calls[0]), true)
})
