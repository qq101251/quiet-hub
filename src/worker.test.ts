import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import * as net from 'node:net'
import type { BotChatsOpenOptions, OrcaCli } from './cli.ts'
import type { HubBaseData, HubDataLoader } from './session-db.ts'
import type { HubSnapshot, NeedsYouItem } from './protocol.ts'
import type { LanConfig } from './lan-sync.ts'
import {
  tabSignature,
  type FocusTabRequest,
  type FocusTabResult,
  type TabCandidate,
  type TabFocusBridgeLike,
  type TabListResult
} from './tab-focus-bridge.ts'
import * as workerModule from './worker.ts'

const NOW = 1_800_000_000_000

afterEach(() => {
  workerModule.deactivate()
  workerModule.__setWorkerDeps(null)
})

function mockBot(id: string, name: string) {
  return { dirName: id, dirPath: `/virtual/bots/${id}`, id, name, avatar: 'mascot:A1' }
}

function makeItem(overrides: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    number: 42,
    bot: 'Alpha',
    chatId: 'chat-needs',
    chatTitle: '',
    title: '虚构拍板事项',
    comment: '这是纯虚构的评论正文。',
    question: '请选择一个虚构方案？',
    options: [
      { label: '方案甲', detail: '说明甲', recommended: true },
      { label: '方案乙', detail: '说明乙', recommended: false }
    ],
    eventId: 'e777',
    version: 2,
    lastActivityAt: NOW - 1000,
    ...overrides
  }
}

function makeBase(overrides: Partial<HubBaseData> = {}): HubBaseData {
  const chats = [
    {
      id: 'chat-done',
      bot: 'Alpha',
      title: 'Human thread',
      isHome: false,
      origin: 'human_started' as const,
      turnState: 'settled',
      updatedAt: NOW - 5 * 60_000,
      workspaceId: 'folder:alpha'
    },
    {
      id: 'chat-needs',
      bot: 'Beta',
      title: 'Decision thread',
      isHome: false,
      origin: 'human_started' as const,
      turnState: 'settled',
      updatedAt: NOW - 4 * 60_000,
      workspaceId: null
    },
    {
      id: 'chat-work',
      bot: 'Beta',
      title: 'Working thread',
      isHome: true,
      origin: 'human_joined' as const,
      turnState: 'open',
      updatedAt: NOW - 60_000,
      workspaceId: null
    },
    {
      id: 'chat-mail',
      bot: 'Alpha',
      title: 'Mail noise',
      isHome: false,
      origin: 'bot_mail' as const,
      turnState: 'settled',
      updatedAt: NOW - 2 * 60_000,
      workspaceId: null
    },
    {
      id: 'chat-auto',
      bot: 'Beta',
      title: 'Automation noise',
      isHome: false,
      origin: 'automation' as const,
      turnState: 'settled',
      updatedAt: NOW - 3 * 60_000,
      workspaceId: null
    },
    {
      id: 'chat-other',
      bot: 'Beta',
      title: 'Patrol noise',
      isHome: false,
      origin: 'other' as const,
      turnState: 'open',
      updatedAt: NOW - 4 * 60_000,
      workspaceId: null
    }
  ]
  const bots = [mockBot('bot-alpha-id', 'Alpha'), mockBot('bot-beta-id', 'Beta')]
  return {
    sourceMode: 'sqlite+cli',
    bots,
    botLookup: { byDir: new Map(), byId: new Map() },
    chats,
    scannedCount: chats.length,
    scannedIds: new Set(chats.map((chat) => chat.id)),
    needsYouItems: [makeItem()],
    warnings: [],
    ...overrides
  }
}

interface FakeCliState {
  calls: string[]
  botList: (environment?: string) => Promise<unknown>
  worktreePs: (environment?: string) => Promise<unknown>
  itemShow: (number?: number | string, environment?: string) => Promise<unknown>
  agentSend: (input: { sessionId: string; text: string }) => Promise<unknown>
  orchestrationSend: (input: unknown) => Promise<unknown>
  botChatsOpen: (
    chatId: string,
    bot: string,
    environment?: string,
    options?: BotChatsOpenOptions
  ) => Promise<unknown>
  pluginOpen: (pluginKey: string, panel?: string) => Promise<unknown>
}

function makeFakeCli(partial: Partial<FakeCliState> = {}): {
  cli: OrcaCli
  state: FakeCliState
} {
  const state: FakeCliState = {
    calls: [],
    botList: async () => ({ ok: true, result: { bots: [] } }),
    worktreePs: async () => ({ ok: true, result: { worktrees: [] } }),
    itemShow: async () => ({ ok: true, result: { item: buildLiveItem(), events: [] } }),
    agentSend: async (input) => {
      state.calls.push(`agent send ${input.sessionId}`)
      return { ok: true, result: { accepted: true } }
    },
    orchestrationSend: async (input) => {
      state.calls.push(`orchestration send ${JSON.stringify(input)}`)
      return { ok: true, result: { messageId: 'msg-1' } }
    },
    botChatsOpen: async (chatId, bot, environment, options) => {
      state.calls.push(
        `bot chats open ${chatId} ${bot}${environment ? ` ${environment}` : ''}${options?.focus === false ? ' no-focus' : ''}`
      )
      return { ok: true, result: { opened: true } }
    },
    pluginOpen: async (pluginKey, panel) => {
      state.calls.push(`plugin open ${pluginKey} ${panel}`)
      return { ok: true, result: { opened: true } }
    },
    ...partial
  }
  const unused = async (): Promise<never> => {
    throw new Error('unexpected cli call')
  }
  const cli: OrcaCli = {
    run: unused as OrcaCli['run'],
    botList: (environment) => state.botList(environment) as never,
    botChats: unused as OrcaCli['botChats'],
    botChatsOpen: (chatId, bot, environment, options) =>
      state.botChatsOpen(chatId, bot, environment, options) as never,
    botItemList: unused as OrcaCli['botItemList'],
    botItemShow: (number, environment) => state.itemShow(number, environment) as never,
    worktreePs: (environment) => state.worktreePs(environment) as never,
    agentSend: (input) => state.agentSend(input) as never,
    orchestrationSend: (input) => state.orchestrationSend(input) as never,
    pluginList: unused as OrcaCli['pluginList'],
    pluginOpen: (pluginKey, panel) => state.pluginOpen(pluginKey, panel) as never
  }
  return { cli, state }
}

function buildLiveItem(overrides: Record<string, unknown> = {}) {
  return {
    number: 42,
    title: '虚构拍板事项',
    status: 'needs_you',
    owner: { name: 'Alpha' },
    chat: { id: 'chat-1', title: 'Alpha Home' },
    version: 2,
    lastActivityAt: NOW,
    question: { eventId: 'e777', text: '完整评论' },
    ...overrides
  }
}

function makeLoader(base: HubBaseData): { loader: HubDataLoader; getCalls: () => number } {
  let calls = 0
  const loader = {
    loadBase: async () => {
      calls += 1
      return base
    }
  } as unknown as HubDataLoader
  return { loader, getCalls: () => calls }
}

function tabCandidate(overrides: Partial<TabCandidate> = {}): TabCandidate {
  const isHome = overrides.isHome === true
  const title = overrides.title ?? (isHome ? '主聊天' : 'Human thread')
  return {
    name: overrides.name ?? (isHome ? '主聊天, 主聊天：Alpha' : `${title}, 支线聊天：Alpha`),
    closeName: overrides.closeName ?? (isHome ? '' : `关闭选项卡 ${title}`),
    title,
    outerTitle: overrides.outerTitle ?? title,
    normalizedTitle: overrides.normalizedTitle ?? title,
    isHome,
    offscreen: overrides.offscreen === true,
    ...overrides
  }
}

interface FakeTabFocusScript {
  listTabs?: (
    call: number,
    timeoutMs?: number
  ) => Promise<TabListResult | null> | TabListResult | null
  focusTab?: (
    request: FocusTabRequest,
    call: number
  ) => Promise<FocusTabResult | null> | FocusTabResult | null
}

function makeFakeTabFocus(script: FakeTabFocusScript = {}): {
  bridge: TabFocusBridgeLike
  focusCalls: FocusTabRequest[]
  listCalls: number[]
  events: string[]
  disposeCalls: () => number
  cleanupCalls: () => number
} {
  const focusCalls: FocusTabRequest[] = []
  const listCalls: number[] = []
  const events: string[] = []
  let focusIndex = 0
  let listIndex = 0
  let disposed = 0
  let cleanedUp = 0
  const bridge: TabFocusBridgeLike = {
    async listTabs(timeoutMs?: number) {
      listIndex += 1
      listCalls.push(timeoutMs ?? 0)
      const result = script.listTabs
        ? await script.listTabs(listIndex, timeoutMs)
        : {
            ok: true,
            tabs: [tabCandidate({ isHome: true }), tabCandidate()]
          }
      events.push(`list:${result && result.ok ? tabSignature(result.tabs) : 'fail'}`)
      return result
    },
    async focusTab(request: FocusTabRequest) {
      focusIndex += 1
      focusCalls.push(request)
      events.push(`focus:${request.isHome ? 'home' : request.title}`)
      const result = script.focusTab
        ? await script.focusTab(request, focusIndex)
        : {
            ok: true,
            matched: true,
            invoked: true,
            duplicateCount: 1,
            title: request.title,
            isHome: request.isHome
          }
      return result
    },
    dispose() {
      disposed += 1
    },
    async disableAndCleanup() {
      cleanedUp += 1
      disposed += 1
    }
  }
  return {
    bridge,
    focusCalls,
    listCalls,
    events,
    disposeCalls: () => disposed,
    cleanupCalls: () => cleanedUp
  }
}

function installDeps(options: {
  base?: HubBaseData
  cli?: OrcaCli
  avatars?: Record<string, string>
  now?: () => number
  env?: NodeJS.ProcessEnv
  lanConfig?: LanConfig | null
  tabFocusBridge?: TabFocusBridgeLike | null
  tabFocusTiming?: workerModule.TabFocusTiming
}): { loaderCalls: () => number } {
  const base = options.base ?? makeBase()
  const { loader, getCalls } = makeLoader(base)
  workerModule.__setWorkerDeps({
    loader,
    cli: options.cli ?? makeFakeCli().cli,
    avatars: {
      resolveAll: () => options.avatars ?? { Alpha: 'data:image/png;base64,QQ==', Beta: 'data:image/png;base64,Qg==' },
      resolveBot: () => null,
      clear: () => undefined
    } as never,
    now: options.now ?? (() => NOW),
    env: options.env,
    lanConfig: options.lanConfig ?? null,
    tabFocusBridge: options.tabFocusBridge ?? null,
    tabFocusTiming: options.tabFocusTiming
  })
  return { loaderCalls: getCalls }
}

test('hub.snapshot filters noise, marks unread by baseline and persists prefs across remounts', async () => {
  installDeps({})
  const host = mockHost({ storage: {} })
  let worker = await mountWorker(workerModule, { host })

  const snapshot = await worker.request('hub.snapshot', { force: true })
  assert.equal(snapshot.sourceMode, 'sqlite+cli')
  assert.deepEqual(
    snapshot.myChats.map((chat) => chat.id).sort(),
    ['chat-done', 'chat-needs', 'chat-work']
  )
  assert.deepEqual(
    snapshot.noiseChats.map((chat) => chat.id),
    ['chat-mail', 'chat-auto', 'chat-other']
  )
  const done = snapshot.myChats.find((chat) => chat.id === 'chat-done')!
  const needs = snapshot.myChats.find((chat) => chat.id === 'chat-needs')!
  const work = snapshot.myChats.find((chat) => chat.id === 'chat-work')!
  assert.equal(done.state, 'done')
  assert.equal(done.unread, true)
  assert.equal(needs.state, 'needs_you')
  assert.equal(needs.hasNeedsYou, true)
  assert.equal(needs.unread, false)
  assert.equal(work.state, 'working')
  assert.equal(snapshot.needsYouItems[0].chatTitle, 'Decision thread')
  assert.deepEqual(snapshot.stats, {
    needsYouCount: 1,
    workingCount: 1,
    doneCount: 1,
    noiseFilteredCount: 3,
    totalScanned: 6
  })
  assert.deepEqual(Object.keys(snapshot.avatars).sort(), ['Alpha', 'Beta'])

  const storedFirstSeen = host.data().storage['hub.firstSeen.v1'] as Record<string, number>
  assert.equal(storedFirstSeen['chat-done'], NOW - 5 * 60_000 - 1)
  assert.equal(storedFirstSeen['chat-needs'], NOW - 4 * 60_000 - 1)

  const pinned = await worker.request('hub.togglePin', { chatId: 'chat-mail' })
  assert.deepEqual(pinned.pinnedIds, ['chat-mail'])
  assert.deepEqual(
    (host.data().storage['hub.prefs.v1'] as { pinnedIds: string[] }).pinnedIds,
    ['chat-mail']
  )
  const updatedAfterPin = worker.posts.at(-1)
  assert.equal(updatedAfterPin?.event, 'hub.updated')
  const postedSnap = updatedAfterPin?.payload as HubSnapshot
  assert.equal(
    postedSnap.myChats.some((chat) => chat.id === 'chat-mail'),
    true
  )
  assert.equal(
    postedSnap.noiseChats.some((chat) => chat.id === 'chat-mail'),
    false
  )
  assert.equal(postedSnap.stats.noiseFilteredCount, 2)

  await worker.request('hub.markRead', { chatId: 'chat-done', updatedAt: NOW - 5 * 60_000 })
  const afterRead = await worker.request('hub.snapshot')
  assert.equal(afterRead.myChats.find((chat) => chat.id === 'chat-done')?.unread, false)

  await worker.request('hub.setTimeWindow', { timeWindow: '7d' })
  await worker.request('hub.setTheme', { themeOverride: 'dark' })
  await worker.request('hub.toggleBotCollapse', { bot: 'Alpha', collapsed: true })
  const allCollapsed = await worker.request('hub.setAllBotsCollapsed', {
    bots: ['Alpha', 'Beta'],
    collapsed: true
  })
  assert.deepEqual(allCollapsed.collapsedBots.sort(), ['Alpha', 'Beta'])
  const toggled = await worker.request('hub.toggleBotCollapse', { bot: 'Alpha' })
  assert.deepEqual(toggled.collapsedBots, ['Beta'])

  const stored = host.data().storage['hub.prefs.v1'] as {
    pinnedIds: string[]
    collapsedBots: string[]
    readAtByChat: Record<string, number>
    timeWindow: string
    themeOverride: string
  }
  assert.deepEqual(stored.pinnedIds, ['chat-mail'])
  assert.deepEqual(stored.collapsedBots, ['Beta'])
  assert.equal(stored.timeWindow, '7d')
  assert.equal(stored.themeOverride, 'dark')
  assert.equal(stored.readAtByChat['chat-done'] >= NOW, true)

  await worker.deactivate()
  workerModule.__setWorkerDeps({
    loader: makeLoader(makeBase()).loader,
    cli: makeFakeCli().cli,
    avatars: { resolveAll: () => ({}) } as never,
    now: () => NOW,
    lanConfig: null,
    tabFocusBridge: null
  })
  worker = await mountWorker(workerModule, { host })
  const remounted = await worker.request('hub.snapshot', { force: true })
  assert.deepEqual(remounted.prefs.pinnedIds, ['chat-mail'])
  assert.deepEqual(remounted.prefs.collapsedBots, ['Beta'])
  assert.equal(remounted.prefs.timeWindow, '7d')
  assert.equal(remounted.prefs.themeOverride, 'dark')
  assert.equal(remounted.myChats.find((chat) => chat.id === 'chat-done')?.unread, false)
  assert.equal(remounted.myChats.some((chat) => chat.id === 'chat-mail'), true)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('hub.answer rejects stale optimistic locks and deduplicates submissions serially', async () => {
  const live = buildLiveItem()
  let status = 'needs_you'
  let version = 2
  let eventId = 'e777'
  let agentCalls: Array<{ sessionId: string; text: string }> = []
  let sendDelayMs = 0
  const { cli } = makeFakeCli({
    itemShow: async () => ({
      ok: true,
      result: {
        item: buildLiveItem({
          status,
          version,
          question: { eventId, text: '完整评论' }
        }),
        events: []
      }
    }),
    agentSend: async (input) => {
      agentCalls.push(input)
      if (sendDelayMs) await new Promise((resolve) => setTimeout(resolve, sendDelayMs))
      return { ok: true, result: { accepted: true } }
    }
  })
  installDeps({ cli })
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const baseInput = {
    number: 42,
    bot: 'Alpha',
    chatId: 'chat-needs',
    question: live.question?.text,
    reply: '方案甲'
  }

  const staleVersion = await worker.request('hub.answer', {
    ...baseInput,
    expectedEventId: 'e777',
    expectedVersion: 1
  })
  assert.equal(staleVersion.ok, false)
  assert.match(staleVersion.message, /版本/)
  assert.equal(agentCalls.length, 0)

  const staleEvent = await worker.request('hub.answer', {
    ...baseInput,
    expectedEventId: 'e700',
    expectedVersion: 2
  })
  assert.equal(staleEvent.ok, false)
  assert.match(staleEvent.message, /内容/)
  assert.equal(agentCalls.length, 0)

  status = 'done'
  const notPending = await worker.request('hub.answer', {
    ...baseInput,
    expectedEventId: 'e777',
    expectedVersion: 2
  })
  assert.equal(notPending.ok, false)
  assert.match(notPending.message, /已处理|状态/)
  assert.equal(agentCalls.length, 0)

  status = 'needs_you'
  const ok = await worker.request('hub.answer', {
    ...baseInput,
    expectedEventId: 'e777',
    expectedVersion: 2
  })
  assert.equal(ok.ok, true)
  assert.equal(
    ok.message,
    '已向「Alpha」发送事项 #42 拍板指令，角色接单后自动消卡'
  )
  assert.equal(agentCalls.length, 1)
  assert.equal(agentCalls[0].sessionId, 'chat-1')
  assert.equal(
    agentCalls[0].text,
    workerModule.formatStructuredAnswerMessage({
      number: 42,
      title: '虚构拍板事项',
      question: '完整评论',
      reply: '方案甲'
    })
  )
  assert.match(agentCalls[0].text, /^【通过「我的中枢」拍板回复 · 事项 #42「虚构拍板事项」】/)
  assert.match(agentCalls[0].text, /原问题：完整评论/)
  assert.match(agentCalls[0].text, /我的决定：方案甲/)
  assert.match(
    agentCalls[0].text,
    /请直接按此决定继续推进，并立即将该事项状态从 Needs you 更新为 In progress（勿重复向我发问）。/
  )
  const storedPending = host.data().storage['hub.pendingAnswered.v1'] as Record<string, number>
  assert.equal(storedPending['42'], NOW + workerModule.PENDING_ANSWER_TTL_MS)
  const posted = worker.posts.slice().reverse().find((post) => post.event === 'hub.updated')
  const postedSnapshot = posted?.payload as HubSnapshot
  assert.equal(postedSnapshot.needsYouItems[0].pendingAnswered, true)

  const duplicate = await worker.request('hub.answer', {
    ...baseInput,
    expectedEventId: 'e777',
    expectedVersion: 2
  })
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.message, /请勿重复提交/)
  assert.equal(agentCalls.length, 1)
  await worker.deactivate()

  agentCalls = []
  sendDelayMs = 20
  installDeps({ cli })
  const host2 = mockHost({ storage: {} })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  await worker2.request('hub.snapshot', { force: true })
  const [first, second] = await Promise.all([
    worker2.request('hub.answer', { ...baseInput, expectedEventId: 'e777', expectedVersion: 2 }),
    worker2.request('hub.answer', { ...baseInput, expectedEventId: 'e777', expectedVersion: 2 })
  ])
  assert.equal(first.ok, true)
  assert.equal(second.ok, false)
  assert.match(second.message, /请勿重复提交/)
  assert.equal(agentCalls.length, 1)
  await worker2.deactivate()
})

test('hub.answer falls back to orchestration send without a chat id and reports failures', async () => {
  const orchCalls: unknown[] = []
  let agentCalled = false
  const live = buildLiveItem({ chat: { id: '', title: '' } })
  const { cli } = makeFakeCli({
    itemShow: async () => ({
      ok: true,
      result: { item: live, events: [] }
    }),
    agentSend: async () => {
      agentCalled = true
      return { ok: true }
    },
    orchestrationSend: async (input) => {
      orchCalls.push(input)
      return { ok: true, result: { messageId: 'msg-9' } }
    }
  })
  const item = makeItem({ chatId: null, number: 42 })
  installDeps({
    cli,
    base: makeBase({ needsYouItems: [item] })
  })
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const result = await worker.request('hub.answer', {
    number: 42,
    bot: 'Alpha',
    chatId: null,
    reply: '走回退通道的虚构回复',
    expectedEventId: 'e777',
    expectedVersion: 2
  })
  assert.equal(result.ok, true)
  assert.equal(agentCalled, false)
  assert.equal(orchCalls.length, 1)
  const payload = orchCalls[0] as Record<string, unknown>
  assert.equal(payload.from, 'plugin:quiet-hub')
  assert.equal(payload.to, 'bot:Alpha')
  assert.equal(payload.type, 'status')
  assert.equal(payload.item, 42)
  assert.match(String(payload.subject), /42/)
  assert.equal(
    payload.body,
    workerModule.formatStructuredAnswerMessage({
      number: 42,
      title: '虚构拍板事项',
      question: '完整评论',
      reply: '走回退通道的虚构回复'
    })
  )
  assert.match(String(payload.body), /我的决定：走回退通道的虚构回复/)
  assert.match(result.message, /已向「Alpha」发送事项 #42 拍板指令，角色接单后自动消卡/)
  await worker.deactivate()

  const failing = makeFakeCli({
    itemShow: async () => ({ ok: true, result: { item: buildLiveItem(), events: [] } }),
    agentSend: async () => ({ ok: false, error: { code: 'failed', message: '虚构失败一' } }),
    orchestrationSend: async () => ({
      ok: false,
      error: { code: 'failed', message: '虚构失败二' }
    })
  })
  installDeps({ cli: failing.cli })
  const host2 = mockHost({ storage: {} })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  await worker2.request('hub.snapshot', { force: true })
  const failed = await worker2.request('hub.answer', {
    number: 42,
    bot: 'Alpha',
    chatId: 'chat-needs',
    reply: '失败回复',
    expectedEventId: 'e777',
    expectedVersion: 2
  })
  assert.equal(failed.ok, false)
  assert.match(failed.message, /提交失败/)
  assert.equal(host2.data().storage['hub.pendingAnswered.v1'], undefined)
  await worker2.deactivate()
})

test('hub.jump opens the chat first and falls back to workspace.open', async () => {
  installDeps({})
  const host = mockHost({
    storage: {},
    results: { 'workspace.open': { opened: true } }
  })
  let worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })
  const opened = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(opened, { ok: true })
  const afterJump = await worker.request('hub.snapshot')
  assert.equal(afterJump.activeChatId, 'chat-done')
  assert.equal(host.data().storage['hub.activeChatId.v1'], 'chat-done')
  await worker.deactivate()

  const failingOpen = makeFakeCli({
    botChatsOpen: async () => ({
      ok: false,
      error: { code: 'not_found', message: '虚构会话不可打开' }
    })
  })
  installDeps({ cli: failingOpen.cli })
  const host2 = mockHost({
    storage: {},
    results: { 'workspace.open': { opened: true } }
  })
  worker = await mountWorker(workerModule, { host: host2 })
  const fallback = await worker.request('hub.jump', {
    bot: 'Alpha',
    chatId: 'chat-done',
    workspaceId: 'folder:alpha'
  })
  assert.deepEqual(fallback, { ok: true })
  assert.equal(host2.callsOf('workspace.open').length, 1)
  assert.deepEqual(host2.callsOf('workspace.open')[0], { workspaceId: 'folder:alpha' })

  const noTarget = await worker.request('hub.jump', { bot: 'Alpha', chatId: null })
  assert.equal(noTarget.ok, false)
  assert.equal(typeof noTarget.error, 'string')
  await worker.deactivate()
})

test('commands refresh/open work and every hub.updated post stays strictly under 220 KiB', async () => {
  const bigAvatars: Record<string, string> = {}
  const bots = []
  for (let index = 0; index < 20; index += 1) {
    const name = `Bot-${String(index).padStart(2, '0')}`
    bots.push(mockBot(`bot-${index}`, name))
    bigAvatars[name] = `data:image/webp;base64,${'A'.repeat(20_000 + index)}`
  }
  const chats = []
  for (let index = 0; index < 20; index += 1) {
    chats.push({
      id: `chat-${index}`,
      bot: `Bot-${String(index).padStart(2, '0')}`,
      title: `虚构会话 ${index}`,
      isHome: index === 0,
      origin: 'human_started' as const,
      turnState: 'settled',
      updatedAt: NOW - index * 60_000,
      workspaceId: null
    })
  }
  const items = Array.from({ length: 10 }, (_, index) =>
    makeItem({
      number: 100 + index,
      bot: `Bot-${String(index).padStart(2, '0')}`,
      chatId: `chat-${index}`,
      comment: '长虚构评论'.repeat(300),
      question: '长虚构问题？'.repeat(80)
    })
  )
  const base = makeBase({
    bots,
    chats,
    scannedCount: chats.length,
    scannedIds: new Set(chats.map((chat) => chat.id)),
    needsYouItems: items
  })
  const cli = makeFakeCli()
  installDeps({ base, cli: cli.cli, avatars: bigAvatars })
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  const snapshot = await worker.request('hub.snapshot', { force: true })
  assert.equal(snapshot.avatars && Object.keys(snapshot.avatars).length, 20)
  assert.equal(workerModule.byteLengthJson(snapshot) < workerModule.RESPONSE_BUDGET_BYTES, true)

  const refreshText = await worker.command('refresh')
  assert.equal(typeof refreshText, 'string')
  assert.match(refreshText as string, /已刷新/)
  const openText = await worker.command('open')
  assert.match(openText as string, /已打开|失败/)
  assert.equal(
    cli.state.calls.filter((call) => call.startsWith('plugin open quiet-hub quiet-hub')).length,
    1
  )

  const updatedPosts = worker.posts.filter((post) => post.event === 'hub.updated')
  assert.equal(updatedPosts.length >= 1, true)
  for (const post of updatedPosts) {
    const size = workerModule.byteLengthJson(post.payload)
    assert.equal(size < workerModule.POST_BUDGET_BYTES, true, `post size ${size}`)
  }
  const lastSnapshot = updatedPosts.at(-1)?.payload as HubSnapshot
  assert.equal(lastSnapshot.needsYouItems.length, 10)
  assert.equal(Object.keys(lastSnapshot.avatars).length > 0, true)

  const direct = workerModule.fitSnapshotForBudget(snapshot, workerModule.POST_BUDGET_BYTES)
  assert.equal(workerModule.byteLengthJson(direct) < workerModule.POST_BUDGET_BYTES, true)
  assert.equal(direct.needsYouItems.length, 10)
  assert.equal(direct.myChats.length, 20)

  const huge = {
    ...snapshot,
    warnings: Array.from({ length: 200 }, () => '虚构告警'.repeat(20))
  }
  const shrunk = workerModule.fitSnapshotForBudget(huge, workerModule.POST_BUDGET_BYTES)
  assert.equal(workerModule.byteLengthJson(shrunk) < workerModule.POST_BUDGET_BYTES, true)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker events trigger a debounced refresh', async () => {
  const deps = installDeps({})
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })
  const before = deps.loaderCalls()
  await worker.emit('agent.status.changed', {
    workspaceId: null,
    paneKey: 'pane-1',
    terminalId: 'term-1',
    state: 'blocked',
    receivedAt: NOW
  })
  await new Promise((resolve) => setTimeout(resolve, workerModule.EVENT_DEBOUNCE_MS + 250))
  assert.equal(deps.loaderCalls() > before, true)
  await worker.deactivate()
})

test('builds worktree indexes for bot home workspaces and chat pane keys', () => {
  const index = workerModule.buildWorktreeIndex({
    worktrees: [
      {
        worktreeId: 'folder:alpha-work',
        bot: 'Alpha',
        botHome: false,
        agents: [{ paneKey: 'pane-a1', orcaSessionId: 'chat-a' }]
      },
      {
        worktreeId: 'folder:alpha-home',
        bot: 'Alpha',
        botHome: true,
        agents: [
          { paneKey: 'pane-a2', address: 'orca_session_id:chat-b' },
          { paneKey: 'pane-no-session' }
        ]
      },
      { worktreeId: 'folder:beta-home', bot: 'Beta', botHome: true, agents: [] }
    ]
  })
  assert.equal(index.botWorkspaces.get('Alpha'), 'folder:alpha-home')
  assert.equal(index.botWorkspaces.get('Beta'), 'folder:beta-home')
  assert.equal(index.chatPaneKeys.get('chat-a'), 'pane-a1')
  assert.equal(index.chatPaneKeys.get('chat-b'), 'pane-a2')
  assert.equal(index.chatPaneKeys.size, 2)
})

test('paired remote hub.jump opens workspace immediately without waiting for botChatsOpen or terminal.focus', async () => {
  const remoteBots = [
    { id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } },
    { id: 'bot-beta-id', name: 'Beta', server: { name: 'PeerA', on: 'PeerA' } }
  ]
  let worktreeCalls = 0
  const opened: Array<{ chatId: string; bot: string; environment?: string }> = []
  const { cli } = makeFakeCli({
    botList: async () => ({ ok: true, result: { bots: remoteBots } }),
    worktreePs: async () => {
      worktreeCalls += 1
      return {
        ok: true,
        result: {
          worktrees: [
            {
              worktreeId: 'folder:alpha-work',
              bot: 'Alpha',
              botHome: false,
              agents: [{ paneKey: 'pane-old', orcaSessionId: 'chat-other' }]
            },
            {
              worktreeId: 'folder:alpha-home',
              bot: 'Alpha',
              botHome: true,
              agents: [{ paneKey: 'pane-chat-done', orcaSessionId: 'chat-done' }]
            },
            { worktreeId: 'folder:beta-home', bot: 'Beta', botHome: true, agents: [] }
          ]
        }
      }
    },
    botChatsOpen: (chatId, bot, environment) => {
      opened.push({ chatId, bot, environment })
      return new Promise(() => undefined)
    }
  })
  installDeps({ cli, env: { MY_HUB_TARGET_ENV: 'PeerA' } })
  const host = mockHost({
    storage: {},
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:beta-home',
        branch: 'main',
        displayName: 'Beta',
        terminals: []
      },
      'terminal.focus': { focused: true },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })
  assert.equal(worktreeCalls, 1)

  const startedAt = Date.now()
  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  const elapsedMs = Date.now() - startedAt

  assert.equal(elapsedMs < 100, true, `hub.jump took ${elapsedMs}ms`)
  assert.equal(worktreeCalls, 1)
  assert.equal(host.callsOf('terminal.focus').length, 0)
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:alpha-home' }])
  assert.deepEqual(jumped, {
    ok: true,
    message: '已切到「Alpha」· 若需子会话请点左侧「Human thread」'
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(opened, [{ chatId: 'chat-done', bot: 'Alpha', environment: 'PeerA' }])
  assert.equal(host.data().storage['hub.activeChatId.v1'], 'chat-done')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('paired remote hub.jump returns accurate same-bot, cross-bot and Home hints', async () => {
  const remoteBots = [
    { id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } },
    { id: 'bot-beta-id', name: 'Beta', server: { name: 'PeerA', on: 'PeerA' } }
  ]
  const { cli } = makeFakeCli({
    botList: async () => ({ ok: true, result: { bots: remoteBots } }),
    worktreePs: async () => ({
      ok: true,
      result: {
        worktrees: [
          { worktreeId: 'folder:alpha-home', bot: 'Alpha', botHome: true, agents: [] },
          { worktreeId: 'folder:beta-home', bot: 'Beta', botHome: true, agents: [] }
        ]
      }
    }),
    botChatsOpen: async () => ({ ok: true, result: { opened: true } })
  })
  const longTitle = '虚构超长会话标题用于验证十八字截断逻辑甲乙丙丁戊己庚辛'
  const base = makeBase()
  base.chats = [
    ...base.chats,
    {
      id: 'chat-long',
      bot: 'Alpha',
      title: longTitle,
      isHome: false,
      origin: 'human_started' as const,
      turnState: 'settled',
      updatedAt: NOW - 2 * 60_000,
      workspaceId: 'folder:alpha-home'
    }
  ]
  installDeps({ cli, base, env: { MY_HUB_TARGET_ENV: 'PeerA' } })
  let currentWs = 'folder:alpha-home'
  let readFails = false
  const host = mockHost({
    storage: {},
    results: {
      'workspace.readContext': () => {
        if (readFails) throw hostError('action_failed', '虚构读取失败')
        return {
          workspaceId: currentWs,
          branch: 'main',
          displayName: '当前工作区',
          terminals: []
        }
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const sameBot = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(sameBot, {
    ok: true,
    message: '已在「Alpha」· 跨机限制请点左侧「Human thread」'
  })

  currentWs = 'folder:beta-home'
  const crossBot = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(crossBot, {
    ok: true,
    message: '已切到「Alpha」· 若需子会话请点左侧「Human thread」'
  })

  currentWs = 'folder:beta-home'
  const sameHome = await worker.request('hub.jump', { bot: 'Beta', chatId: 'chat-work' })
  assert.deepEqual(sameHome, {
    ok: true,
    message: '已在「Beta」· 跨机限制请点左侧「主聊天」'
  })

  currentWs = 'folder:alpha-home'
  const crossHome = await worker.request('hub.jump', { bot: 'Beta', chatId: 'chat-work' })
  assert.deepEqual(crossHome, { ok: true })

  currentWs = 'folder:beta-home'
  const longChat = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-long' })
  assert.deepEqual(longChat, {
    ok: true,
    message: `已切到「Alpha」· 若需子会话请点左侧「${longTitle.slice(0, 17)}…」`
  })

  readFails = true
  const afterReadFailure = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-long' })
  assert.deepEqual(afterReadFailure, {
    ok: true,
    message: `已在「Alpha」· 跨机限制请点左侧「${longTitle.slice(0, 17)}…」`
  })
  await worker.deactivate()
})

test('paired remote hub.jump refreshes worktree index only when workspace id is missing', async () => {
  let worktreeCalls = 0
  const { cli } = makeFakeCli({
    botList: async () => ({
      ok: true,
      result: { bots: [{ id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } }] }
    }),
    worktreePs: async () => {
      worktreeCalls += 1
      if (worktreeCalls === 1) {
        return { ok: false, error: { code: 'failed', message: '虚构索引失败' } }
      }
      return {
        ok: true,
        result: {
          worktrees: [
            { worktreeId: 'folder:alpha-home', bot: 'Alpha', botHome: true, agents: [] }
          ]
        }
      }
    },
    botChatsOpen: async () => ({ ok: true, result: { opened: true } })
  })
  installDeps({ cli, env: { MY_HUB_TARGET_ENV: 'PeerA' } })
  const host = mockHost({
    storage: {},
    results: { 'workspace.readContext': null, 'workspace.open': { opened: true } }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })
  assert.equal(worktreeCalls, 1)

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.equal(worktreeCalls, 2)
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:alpha-home' }])
  assert.deepEqual(jumped, {
    ok: true,
    message: '已切到「Alpha」· 若需子会话请点左侧「Human thread」'
  })

  const explicit = await worker.request('hub.jump', {
    bot: 'Alpha',
    chatId: 'chat-done',
    workspaceId: 'folder:custom'
  })
  assert.equal(worktreeCalls, 2)
  assert.deepEqual(host.callsOf('workspace.open'), [
    { workspaceId: 'folder:alpha-home' },
    { workspaceId: 'folder:custom' }
  ])
  assert.deepEqual(explicit, {
    ok: true,
    message: '已切到「Alpha」· 若需子会话请点左侧「Human thread」'
  })
  await worker.deactivate()
})

function pairedTabFocusFixture(options: {
  title?: string
  isHome?: boolean
  workspaceId?: string
  localBots?: boolean
} = {}) {
  const remoteBots = [
    { id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } },
    { id: 'bot-beta-id', name: 'Beta', server: { name: 'PeerA', on: 'PeerA' } }
  ]
  const localBots = [
    { id: 'bot-alpha-id', name: 'Alpha' },
    { id: 'bot-beta-id', name: 'Beta' }
  ]
  const opened: Array<{
    chatId: string
    bot: string
    environment?: string
    options?: BotChatsOpenOptions
  }> = []
  const { cli } = makeFakeCli({
    botList: async () => ({
      ok: true,
      result: { bots: options.localBots ? localBots : remoteBots }
    }),
    worktreePs: async () => ({
      ok: true,
      result: {
        worktrees: [
          { worktreeId: 'folder:alpha-home', bot: 'Alpha', botHome: true, agents: [] },
          { worktreeId: 'folder:beta-home', bot: 'Beta', botHome: true, agents: [] }
        ]
      }
    }),
    botChatsOpen: async (chatId, bot, environment, openOptions) => {
      opened.push({ chatId, bot, environment, options: openOptions })
      return { ok: true, result: { opened: true } }
    }
  })
  const base = makeBase()
  base.chats = base.chats.map((chat) =>
    chat.id === 'chat-done'
      ? {
          ...chat,
          title: options.title ?? chat.title,
          isHome: options.isHome === true,
          workspaceId: options.workspaceId ?? 'folder:alpha-home'
        }
      : chat
  )
  return { cli, opened, base }
}

const FAST_TAB_TIMING: workerModule.TabFocusTiming = {
  syncWaitMs: 120,
  syncPollMs: 15,
  syncMinSettleMs: 1,
  firstTimeoutMs: 60,
  retryTimeoutMs: 80,
  listTimeoutMs: 50
}

test('paired remote hub.jump invokes the native tab bridge for same-bot side chats', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const fake = makeFakeTabFocus()
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:alpha-home',
        branch: 'main',
        displayName: 'Alpha',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    jumped: true,
    message: '已切到「Human thread」'
  })
  assert.equal(fake.focusCalls.length, 1)
  assert.deepEqual(fake.focusCalls[0], {
    title: 'Human thread',
    isHome: false,
    timeoutMs: FAST_TAB_TIMING.firstTimeoutMs,
    fresh: false
  })
  assert.equal(fake.listCalls.length, 0)
  assert.equal(fixture.opened.length, 0)
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:alpha-home' }])
  assert.equal(host.data().storage['hub.activeChatId.v1'], 'chat-done')
  await worker.deactivate()
  assert.equal(fake.disposeCalls(), 1)
})

test('paired remote hub.jump focuses the fixed home tab', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Home', isHome: true })
  const fake = makeFakeTabFocus()
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:alpha-home',
        branch: 'main',
        displayName: 'Alpha',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    jumped: true,
    message: '已切到「主聊天」'
  })
  assert.equal(fake.focusCalls.length, 1)
  assert.equal(fake.focusCalls[0].isHome, true)
  assert.equal(fake.focusCalls[0].title, '主聊天')
  assert.equal(fixture.opened.length, 0)
  await worker.deactivate()
})

test('paired remote hub.jump waits for the new role tab bar before focusing a cross-bot target', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const oldRoleTabs = [tabCandidate({ isHome: true }), tabCandidate({ title: 'Beta thread' })]
  const newRoleTabs = [tabCandidate({ isHome: true }), tabCandidate({ title: 'Human thread' })]
  let listIndex = 0
  const fake = makeFakeTabFocus({
    listTabs: () => {
      listIndex += 1
      return { ok: true, tabs: listIndex === 1 ? oldRoleTabs : newRoleTabs }
    }
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:beta-home',
        branch: 'main',
        displayName: 'Beta',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    jumped: true,
    message: '已切到「Human thread」'
  })
  assert.equal(fake.listCalls.length, 2)
  assert.equal(fake.focusCalls.length, 1)
  assert.equal(fake.focusCalls[0].fresh, true)
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:alpha-home' }])
  assert.equal(fixture.opened.length, 0)
  await worker.deactivate()
})

test('paired remote hub.jump opens the tab without --focus and retries after the first miss', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  let focusIndex = 0
  const fake = makeFakeTabFocus({
    focusTab: (request) => {
      focusIndex += 1
      if (focusIndex === 1) return { ok: false, reason: 'tab_not_found' }
      return {
        ok: true,
        matched: true,
        invoked: true,
        duplicateCount: 1,
        title: request.title,
        isHome: request.isHome
      }
    }
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:alpha-home',
        branch: 'main',
        displayName: 'Alpha',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    jumped: true,
    message: '已切到「Human thread」'
  })
  assert.equal(fake.focusCalls.length, 2)
  assert.equal(fake.focusCalls[0].timeoutMs, FAST_TAB_TIMING.firstTimeoutMs)
  assert.equal(fake.focusCalls[1].timeoutMs, FAST_TAB_TIMING.retryTimeoutMs)
  assert.equal(fake.focusCalls[1].fresh, false)
  assert.equal(fixture.opened.length, 1)
  assert.deepEqual(fixture.opened[0], {
    chatId: 'chat-done',
    bot: 'Alpha',
    environment: 'PeerA',
    options: { focus: false }
  })
  await worker.deactivate()
})

test('paired remote hub.jump settles briefly when tab signatures cannot be read during a cross-bot jump', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const fake = makeFakeTabFocus({
    listTabs: () => null
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:beta-home',
        branch: 'main',
        displayName: 'Beta',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    jumped: true,
    message: '已切到「Human thread」'
  })
  assert.equal(fake.focusCalls.length, 1)
  assert.equal(fake.focusCalls[0].fresh, true)
  assert.equal(fixture.opened.length, 0)
  await worker.deactivate()
})

test('paired remote hub.jump keeps waiting for the new role tab bar when the signature never changes', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const staticTabs = [tabCandidate({ isHome: true })]
  const fake = makeFakeTabFocus({
    listTabs: () => ({ ok: true, tabs: staticTabs }),
    focusTab: (request) => ({
      ok: true,
      matched: true,
      invoked: true,
      duplicateCount: 1,
      title: request.title,
      isHome: request.isHome
    })
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:beta-home',
        branch: 'main',
        displayName: 'Beta',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const startedAt = Date.now()
  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  const elapsedMs = Date.now() - startedAt
  assert.deepEqual(jumped, {
    ok: true,
    jumped: true,
    message: '已切到「Human thread」'
  })
  assert.equal(elapsedMs >= FAST_TAB_TIMING.syncWaitMs!, true, `settled too early: ${elapsedMs}ms`)
  assert.equal(fake.listCalls.length >= 2, true)
  assert.equal(fake.focusCalls.length, 1)
  await worker.deactivate()
})

test('paired remote hub.jump focuses the home tab of a freshly synced cross-bot tab bar', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Home', isHome: true })
  const oldRoleTabs = [tabCandidate({ isHome: true }), tabCandidate({ title: 'Beta thread' })]
  const newRoleTabs = [tabCandidate({ isHome: true }), tabCandidate({ title: 'Alpha side' })]
  let listIndex = 0
  const fake = makeFakeTabFocus({
    listTabs: () => {
      listIndex += 1
      return { ok: true, tabs: listIndex === 1 ? oldRoleTabs : newRoleTabs }
    }
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:beta-home',
        branch: 'main',
        displayName: 'Beta',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    jumped: true,
    message: '已切到「主聊天」'
  })
  assert.equal(fake.listCalls.length, 2)
  assert.equal(fake.focusCalls.length, 1)
  assert.equal(fake.focusCalls[0].isHome, true)
  assert.equal(fake.focusCalls[0].fresh, true)
  await worker.deactivate()
})

test('paired remote hub.jump reports duplicate tab names in the success hint', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const fake = makeFakeTabFocus({
    focusTab: (request) => ({
      ok: true,
      matched: true,
      invoked: true,
      duplicateCount: 2,
      title: request.title,
      isHome: request.isHome
    })
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:alpha-home',
        branch: 'main',
        displayName: 'Alpha',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    jumped: true,
    message: '已切到「Human thread」（有同名标签，若不对请点左侧）'
  })
  await worker.deactivate()
})

test('paired remote hub.jump logs slow native tab focus calls above 800ms and keeps <= 800ms quiet', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  let clock = NOW
  let stepMs = 800
  const fake = makeFakeTabFocus({
    focusTab: (request) => {
      clock += stepMs
      return {
        ok: true,
        matched: true,
        invoked: true,
        duplicateCount: 1,
        title: request.title,
        isHome: request.isHome
      }
    }
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING,
    now: () => clock
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:alpha-home',
        branch: 'main',
        displayName: 'Alpha',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  // Exactly 800ms stays quiet
  const logsBeforeBoundary = worker.logs.length
  const boundary = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.equal(boundary.ok, true)
  assert.equal(worker.logs.length, logsBeforeBoundary)

  // > 800ms (801ms) logs slow focus warning
  stepMs = 801
  const slow = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.equal(slow.ok, true)
  assert.equal(
    worker.logs.some(
      (line) => line.includes('my-hub tab focus slow [first]') && line.includes('801ms') && line.includes('hit')
    ),
    true,
    `expected slow focus log, got: ${JSON.stringify(worker.logs)}`
  )

  const logsBeforeFast = worker.logs.length
  stepMs = 0
  const fast = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.equal(fast.ok, true)
  assert.equal(worker.logs.length, logsBeforeFast)
  await worker.deactivate()
})

test('paired remote hub.jump cancels stale jump A when B arrives (last-click-wins)', async () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  // Case 1: A is stuck in first focusTab; B wins and A does not retry or call botChatsOpen
  const fixture1 = pairedTabFocusFixture({ title: 'Alpha thread' })
  fixture1.base.chats = [
    ...fixture1.base.chats,
    {
      id: 'chat-beta-sub',
      bot: 'Beta',
      title: 'Beta thread',
      isHome: false,
      origin: 'human_started' as const,
      turnState: 'settled',
      updatedAt: NOW - 3 * 60_000,
      workspaceId: 'folder:beta-home'
    }
  ]
  const aFirstFocus = deferred<FocusTabResult | null>()
  const fake1 = makeFakeTabFocus({
    focusTab: (request) => {
      if (request.title === 'Alpha thread') return aFirstFocus.promise
      return {
        ok: true,
        matched: true,
        invoked: true,
        duplicateCount: 1,
        title: request.title,
        isHome: request.isHome
      }
    }
  })
  installDeps({
    cli: fixture1.cli,
    base: fixture1.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake1.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host1 = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:alpha-home',
        branch: 'main',
        displayName: 'Alpha',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker1 = await mountWorker(workerModule, { host: host1 })
  await worker1.request('hub.snapshot', { force: true })

  const jumpAPromise1 = worker1.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(fake1.focusCalls.some((c) => c.title === 'Alpha thread'), true)

  const jumpBResult1 = await worker1.request('hub.jump', { bot: 'Beta', chatId: 'chat-beta-sub' })
  assert.deepEqual(jumpBResult1, {
    ok: true,
    jumped: true,
    message: '已切到「Beta thread」'
  })

  // Now A's first focus resolves as miss; A must abort without retry, botChatsOpen, or overwriting activeChatId
  aFirstFocus.resolve({ ok: false, reason: 'tab_not_found' })
  const jumpAResult1 = await jumpAPromise1
  assert.deepEqual(jumpAResult1, { ok: true, jumped: false })
  assert.equal(
    fake1.focusCalls.filter((c) => c.title === 'Alpha thread').length,
    1,
    'stale jump A must not retry focusTab'
  )
  assert.equal(fixture1.opened.length, 0, 'stale jump A must not call botChatsOpen')
  const snap1 = await worker1.request('hub.snapshot')
  assert.equal(snap1.activeChatId, 'chat-beta-sub')
  await worker1.deactivate()

  // Case 2: A is stuck in waitForTabBarSync; B wins and A exits polling without focusing or opening
  const fixture2 = pairedTabFocusFixture({ title: 'Alpha thread' })
  fixture2.base.chats = [
    ...fixture2.base.chats,
    {
      id: 'chat-beta-sub',
      bot: 'Beta',
      title: 'Beta thread',
      isHome: false,
      origin: 'human_started' as const,
      turnState: 'settled',
      updatedAt: NOW - 3 * 60_000,
      workspaceId: 'folder:beta-home'
    }
  ]
  const aSyncList = deferred<TabListResult | null>()
  let listCount = 0
  const fake2 = makeFakeTabFocus({
    listTabs: () => {
      listCount += 1
      if (listCount === 1) {
        return { ok: true, tabs: [tabCandidate({ isHome: true }), tabCandidate({ title: 'Old' })] }
      }
      if (listCount === 2) {
        return aSyncList.promise
      }
      return {
        ok: true,
        tabs: [tabCandidate({ isHome: true }), tabCandidate({ title: 'Beta thread' })]
      }
    }
  })
  installDeps({
    cli: fixture2.cli,
    base: fixture2.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake2.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host2 = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:other-home',
        branch: 'main',
        displayName: 'Other',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  await worker2.request('hub.snapshot', { force: true })

  const jumpAPromise2 = worker2.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(listCount, 2, 'A should be awaiting waitForTabBarSync read')

  const jumpBResult2 = await worker2.request('hub.jump', { bot: 'Beta', chatId: 'chat-beta-sub' })
  assert.deepEqual(jumpBResult2, {
    ok: true,
    jumped: true,
    message: '已切到「Beta thread」'
  })

  aSyncList.resolve({
    ok: true,
    tabs: [tabCandidate({ isHome: true }), tabCandidate({ title: 'Old' })]
  })
  const jumpAResult2 = await jumpAPromise2
  assert.deepEqual(jumpAResult2, { ok: true, jumped: false })
  assert.equal(
    fake2.focusCalls.some((c) => c.title === 'Alpha thread'),
    false,
    'stale jump A must not call focusTab after cancelled sync'
  )
  assert.equal(fixture2.opened.length, 0, 'stale jump A must not call botChatsOpen')
  const snap2 = await worker2.request('hub.snapshot')
  assert.equal(snap2.activeChatId, 'chat-beta-sub')
  await worker2.deactivate()
})

test('paired remote hub.jump falls back to the clear hint when the tab bridge cannot find the tab', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const beforeTabs = [tabCandidate({ isHome: true }), tabCandidate({ title: 'Beta thread' })]
  const afterTabs = [tabCandidate({ isHome: true }), tabCandidate({ title: 'Human thread' })]
  let listIndex = 0
  const fake = makeFakeTabFocus({
    listTabs: () => {
      listIndex += 1
      return { ok: true, tabs: listIndex === 1 ? beforeTabs : afterTabs }
    },
    focusTab: () => ({ ok: false, reason: 'tab_not_found' })
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:beta-home',
        branch: 'main',
        displayName: 'Beta',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    message: '已切到「Alpha」· 若需子会话请点左侧「Human thread」'
  })
  assert.equal(fake.focusCalls.length, 2)
  assert.equal(fixture.opened.length, 1)
  assert.equal(fixture.opened[0].options?.focus, false)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('paired remote hub.jump treats a missing helper process as unavailable without blocking the jump', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const fake = makeFakeTabFocus({
    focusTab: () => null
  })
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:alpha-home',
        branch: 'main',
        displayName: 'Alpha',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, {
    ok: true,
    message: '已在「Alpha」· 跨机限制请点左侧「Human thread」'
  })
  assert.equal(fixture.opened.length, 1)
  assert.equal(fixture.opened[0].options, undefined)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('local hub.jump never touches the native tab bridge', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread', localBots: true })
  const fake = makeFakeTabFocus()
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: {},
    tabFocusBridge: fake.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    settings: { windowsTabFocusHelperEnabled: true },
    results: { 'workspace.open': { opened: true } }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, { ok: true })
  assert.equal(fake.focusCalls.length, 0)
  assert.equal(fake.listCalls.length, 0)
  assert.equal(fixture.opened.length, 1)
  assert.equal(fixture.opened[0].options, undefined)
  await worker.deactivate()
})

test('local hub.jump calls botChatsOpen directly without terminal.focus and falls back to workspace.open', async () => {
  const opened: Array<{ chatId: string; bot: string; environment?: string }> = []
  let failOpen = false
  const { cli } = makeFakeCli({
    worktreePs: async () => ({
      ok: true,
      result: {
        worktrees: [
          {
            worktreeId: 'folder:alpha-home',
            bot: 'Alpha',
            botHome: true,
            agents: [{ paneKey: 'pane-local', orcaSessionId: 'chat-done' }]
          }
        ]
      }
    }),
    botChatsOpen: async (chatId, bot, environment) => {
      opened.push({ chatId, bot, environment })
      if (failOpen) return { ok: false, error: { code: 'not_found', message: '虚构会话不可打开' } }
      return { ok: true, result: { opened: true, focused: false } }
    }
  })
  installDeps({ cli, env: {} })
  const host = mockHost({
    storage: {},
    results: { 'terminal.focus': { focused: false }, 'workspace.open': { opened: true } }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const jumped = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(jumped, { ok: true })
  assert.deepEqual(opened, [{ chatId: 'chat-done', bot: 'Alpha', environment: undefined }])
  assert.equal(host.callsOf('terminal.focus').length, 0)
  assert.equal(host.callsOf('workspace.open').length, 0)
  assert.equal(host.data().storage['hub.activeChatId.v1'], 'chat-done')

  failOpen = true
  const fallback = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(fallback, { ok: true })
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'folder:alpha-home' }])
  assert.equal(host.callsOf('terminal.focus').length, 0)

  const noChat = await worker.request('hub.jump', { bot: 'Alpha', chatId: null })
  assert.deepEqual(noChat, { ok: true })
  assert.deepEqual(host.callsOf('workspace.open'), [
    { workspaceId: 'folder:alpha-home' },
    { workspaceId: 'folder:alpha-home' }
  ])
  await worker.deactivate()
})

test('formatStructuredAnswerMessage includes context, full reply and status update requirement', () => {
  assert.equal(
    workerModule.formatStructuredAnswerMessage({
      number: 42,
      title: '虚构拍板事项',
      question: '请选择一个虚构方案？',
      reply: '方案甲'
    }),
    [
      '【通过「我的中枢」拍板回复 · 事项 #42「虚构拍板事项」】',
      '原问题：请选择一个虚构方案？',
      '我的决定：方案甲',
      '',
      '请直接按此决定继续推进，并立即将该事项状态从 Needs you 更新为 In progress（勿重复向我发问）。'
    ].join('\n')
  )

  const reply = '  采用推荐方案并保留补充说明（保留原样）\n第二行不要丢  '
  const longTitle = '虚'.repeat(100)
  const longQuestion = '问'.repeat(200)
  const full = workerModule.formatStructuredAnswerMessage({
    number: 108,
    title: longTitle,
    question: longQuestion,
    reply
  })
  assert.equal(full.includes(`事项 #108「${'虚'.repeat(79)}…」`), true)
  assert.equal(full.includes(`原问题：${'问'.repeat(159)}…`), true)
  assert.equal(full.includes(`我的决定：${reply}`), true)
  assert.equal(
    full.includes(
      '请直接按此决定继续推进，并立即将该事项状态从 Needs you 更新为 In progress（勿重复向我发问）。'
    ),
    true
  )

  const withoutQuestion = workerModule.formatStructuredAnswerMessage({
    number: 7,
    title: '虚构标题',
    question: '   ',
    reply: '方案乙'
  })
  assert.equal(withoutQuestion.includes('原问题：'), false)
  assert.equal(
    withoutQuestion,
    [
      '【通过「我的中枢」拍板回复 · 事项 #7「虚构标题」】',
      '我的决定：方案乙',
      '',
      '请直接按此决定继续推进，并立即将该事项状态从 Needs you 更新为 In progress（勿重复向我发问）。'
    ].join('\n')
  )
})

test('paired remote hub.answer passes the environment to item lookup and reply sending', async () => {
  const calls: string[] = []
  const { cli } = makeFakeCli({
    botList: async () => ({
      ok: true,
      result: { bots: [{ id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } }] }
    }),
    worktreePs: async () => ({ ok: true, result: { worktrees: [] } }),
    itemShow: async (number, environment) => {
      calls.push(`show ${String(number)} ${String(environment)}`)
      return { ok: true, result: { item: buildLiveItem(), events: [] } }
    },
    agentSend: async (input) => {
      calls.push(`agent ${JSON.stringify(input)}`)
      return { ok: true, result: { accepted: true } }
    },
    orchestrationSend: async (input) => {
      calls.push(`orch ${JSON.stringify(input)}`)
      return { ok: true, result: { messageId: 'msg-remote' } }
    }
  })
  installDeps({ cli, env: { MY_HUB_TARGET_ENV: 'PeerA' } })
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })
  const answered = await worker.request('hub.answer', {
    number: 42,
    bot: 'Alpha',
    chatId: 'chat-needs',
    reply: '方案甲',
    expectedEventId: 'e777',
    expectedVersion: 2
  })
  assert.equal(answered.ok, true)
  assert.equal(calls.includes('show 42 PeerA'), true)
  const structured = workerModule.formatStructuredAnswerMessage({
    number: 42,
    title: '虚构拍板事项',
    question: '完整评论',
    reply: '方案甲'
  })
  assert.equal(
    calls.includes(
      `agent ${JSON.stringify({ sessionId: 'chat-1', text: structured, environment: 'PeerA' })}`
    ),
    true
  )
  await worker.deactivate()

  const fallbackCalls: string[] = []
  const { cli: fallbackCli } = makeFakeCli({
    botList: async () => ({
      ok: true,
      result: { bots: [{ id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } }] }
    }),
    worktreePs: async () => ({ ok: true, result: { worktrees: [] } }),
    itemShow: async () => ({
      ok: true,
      result: { item: buildLiveItem({ chat: { id: '', title: '' } }), events: [] }
    }),
    orchestrationSend: async (input) => {
      fallbackCalls.push(JSON.stringify(input))
      return { ok: true, result: { messageId: 'msg-remote-fallback' } }
    }
  })
  installDeps({ cli: fallbackCli, env: { MY_HUB_TARGET_ENV: 'PeerA' } })
  const host2 = mockHost({ storage: {} })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  await worker2.request('hub.snapshot', { force: true })
  const fallbackAnswered = await worker2.request('hub.answer', {
    number: 42,
    bot: 'Alpha',
    chatId: null,
    reply: '走回退通道的虚构回复',
    expectedEventId: 'e777',
    expectedVersion: 2
  })
  assert.equal(fallbackAnswered.ok, true)
  assert.equal(fallbackCalls.length, 1)
  assert.equal(JSON.parse(fallbackCalls[0]).environment, 'PeerA')
  await worker2.deactivate()
})

test('paired remote snapshot resolves external avatar refs and fills workspace ids from worktrees', async () => {
  const { cli } = makeFakeCli({
    botList: async () => ({
      ok: true,
      result: {
        bots: [
          { id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } },
          { id: 'bot-beta-id', name: 'Beta', server: { name: 'PeerA', on: 'PeerA' } }
        ]
      }
    }),
    worktreePs: async () => ({
      ok: true,
      result: {
        worktrees: [
          { worktreeId: 'folder:alpha-home', bot: 'Alpha', botHome: true, agents: [] }
        ]
      }
    })
  })
  const baseWithoutWorkspace = makeBase()
  const base = {
    ...baseWithoutWorkspace,
    chats: baseWithoutWorkspace.chats.map((chat) =>
      chat.id === 'chat-done' ? { ...chat, workspaceId: null } : chat
    ),
    avatarRefs: {
      Alpha: 'mascot:C4',
      Beta: 'data:image/png;base64,QQ=='
    }
  }
  const externalCalls: Array<Record<string, string>> = []
  workerModule.__setWorkerDeps({
    loader: makeLoader(base).loader,
    cli,
    avatars: {
      resolveAll: () => ({}),
      resolveExternal: (refs: Record<string, string>) => {
        externalCalls.push(refs)
        return {
          Alpha: 'data:image/webp;base64,AA==',
          Beta: 'data:image/png;base64,QQ=='
        }
      },
      resolveBot: () => null,
      clear: () => undefined
    } as never,
    now: () => NOW,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    lanConfig: null
  })
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  const snapshot = await worker.request('hub.snapshot', { force: true })
  assert.deepEqual(externalCalls[0], {
    Alpha: 'mascot:C4',
    Beta: 'data:image/png;base64,QQ=='
  })
  assert.equal(snapshot.avatars.Alpha, 'data:image/webp;base64,AA==')
  assert.equal(snapshot.avatars.Beta, 'data:image/png;base64,QQ==')
  const doneChat = snapshot.myChats.find((chat) => chat.id === 'chat-done')
  assert.equal(doneChat?.workspaceId, 'folder:alpha-home')
  await worker.deactivate()
})

test('isLikelyFallbackNoise filters only obvious patrol, scheduled and role-prefixed titles', () => {
  const knownBots = new Set(['Alpha', '角色甲'])
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: '普通会话', bot: 'Alpha' }, { knownBots }),
    false
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise(
      { id: 'c1', title: 'Home', bot: 'Alpha', isHome: true },
      { knownBots }
    ),
    false
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise(
      { id: 'c1', title: '巡检', bot: 'Alpha', isHome: true },
      { knownBots }
    ),
    false,
    'main chat is never treated as noise'
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise(
      { id: 'c1', title: '夜间巡检', bot: 'Alpha', hasNeedsYou: true },
      { knownBots }
    ),
    false,
    'needs-you chat is never treated as noise'
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise(
      { id: 'c1', title: 'run 12 patrol', bot: 'Alpha' },
      { knownBots, pinnedIds: new Set(['c1']) }
    ),
    false,
    'pinned chat is never treated as noise'
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: 'run 12 patrol', bot: 'Alpha' }, { knownBots }),
    true
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: 'run12', bot: 'Alpha' }, { knownBots }),
    true
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: '夜间巡检报告', bot: 'Alpha' }, { knownBots }),
    true
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: '自动保洁 03:00', bot: 'Alpha' }, { knownBots }),
    true
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: 'Alphabet：普通标题', bot: 'Beta' }, { knownBots }),
    false,
    'only exact known role names before the colon count'
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: '角色甲: 今日总结', bot: 'Beta' }, { knownBots }),
    true
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: 'Alpha：给 Beta 的回报', bot: 'Alpha' }, { knownBots }),
    true
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: '周报：草稿', bot: 'Alpha' }, { knownBots }),
    false
  )
  assert.equal(
    workerModule.isLikelyFallbackNoise({ id: 'c1', title: 'Alpha 任务', bot: 'Beta' }, { knownBots }),
    false
  )
  assert.equal(workerModule.isLikelyFallbackNoise({ id: 'c1', title: '', bot: 'Alpha' }, { knownBots }), false)
})

test('cli-fallback keeps main and normal chats in myChats instead of dropping all other-origin chats', async () => {
  const fallbackChats: HubBaseData['chats'] = [
    {
      id: 'fb-home',
      bot: 'Alpha',
      title: 'Home',
      isHome: true,
      origin: 'other',
      turnState: null,
      updatedAt: NOW - 1000,
      workspaceId: null
    },
    {
      id: 'fb-normal',
      bot: 'Alpha',
      title: '前端主聊',
      isHome: false,
      origin: 'other',
      turnState: null,
      updatedAt: NOW - 2000,
      workspaceId: null
    },
    {
      id: 'fb-run',
      bot: 'Beta',
      title: 'run 7 patrol',
      isHome: false,
      origin: 'other',
      turnState: null,
      updatedAt: NOW - 3000,
      workspaceId: null
    },
    {
      id: 'fb-patrol',
      bot: 'Beta',
      title: '夜间巡检',
      isHome: false,
      origin: 'other',
      turnState: null,
      updatedAt: NOW - 4000,
      workspaceId: null
    },
    {
      id: 'fb-clean',
      bot: 'Beta',
      title: '自动保洁任务',
      isHome: false,
      origin: 'other',
      turnState: null,
      updatedAt: NOW - 5000,
      workspaceId: null
    },
    {
      id: 'fb-role',
      bot: 'Alpha',
      title: 'Alpha：给 Beta 的回报',
      isHome: false,
      origin: 'other',
      turnState: null,
      updatedAt: NOW - 6000,
      workspaceId: null
    },
    {
      id: 'fb-needs',
      bot: 'Beta',
      title: '巡检结果待拍板',
      isHome: false,
      origin: 'other',
      turnState: null,
      updatedAt: NOW - 7000,
      workspaceId: null
    }
  ]
  const base = makeBase({
    sourceMode: 'cli-fallback',
    chats: fallbackChats,
    scannedCount: fallbackChats.length,
    scannedIds: new Set(fallbackChats.map((chat) => chat.id)),
    needsYouItems: [makeItem({ number: 43, chatId: 'fb-needs', title: '虚构待拍板事项' })],
    warnings: ['会话只读库不可用，已降级为纯 orca CLI 模式：虚构故障']
  })
  installDeps({ base })
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  const snapshot = await worker.request('hub.snapshot', { force: true })
  assert.equal(snapshot.sourceMode, 'cli-fallback')
  assert.equal(
    snapshot.myChats.map((chat) => chat.id).sort().join(','),
    'fb-home,fb-needs,fb-normal'
  )
  assert.equal(
    snapshot.noiseChats.map((chat) => chat.id).sort().join(','),
    'fb-clean,fb-patrol,fb-role,fb-run'
  )
  assert.equal(snapshot.stats.noiseFilteredCount, 4)
  assert.equal(snapshot.stats.totalScanned, 7)
  assert.equal(snapshot.warnings[0], '会话只读库不可用，已降级为纯 orca CLI 模式：虚构故障')
  await worker.deactivate()
})

async function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function waitForLanResponse(
  url: string,
  token: string,
  timeoutMs = 3000
): Promise<{ status: number; body: string }> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      const body = await response.text()
      return { status: response.status, body }
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
  }
  throw lastError ?? new Error('lan server did not start')
}

async function expectConnectionClosed(url: string, token: string): Promise<void> {
  let lastError: unknown = null
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      await response.arrayBuffer()
      lastError = new Error(`unexpected HTTP ${response.status}`)
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw lastError ?? new Error('lan server kept accepting connections')
}

test('starts the read-only LAN index server in local mode and stops it on deactivate', async () => {
  const token = 'test-lan-token-0123456789abcdefghijklmnop'
  const port = await reserveFreePort()
  installDeps({ lanConfig: { mode: 'server', bind: '127.0.0.1', port, token } })
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  const url = `http://127.0.0.1:${port}/v1/index`
  const response = await waitForLanResponse(url, token)
  assert.equal(response.status, 200)
  const payload = JSON.parse(response.body) as {
    ok: boolean
    origins: Record<string, { origin: string; bot: string }>
    botAvatars: Record<string, string>
    hasNeedsYouItems: boolean
    needsYouItems: unknown[]
  }
  assert.equal(payload.ok, true)
  assert.equal(payload.hasNeedsYouItems, true)
  assert.equal(payload.origins['chat-done'].origin, 'human_started')
  assert.equal(payload.origins['chat-done'].bot, 'Alpha')
  assert.equal(payload.botAvatars.Alpha, 'mascot:A1')
  assert.equal(payload.botAvatars.Beta, 'mascot:A1')
  assert.equal(Array.isArray(payload.needsYouItems), true)
  assert.equal((payload.needsYouItems[0] as { number?: number }).number, 42)

  const unauthorized = await fetch(url)
  assert.equal(unauthorized.status, 401)
  await unauthorized.arrayBuffer()

  await worker.deactivate()
  await expectConnectionClosed(url, token)
})

test('does not expose the LAN index server in paired remote mode', async () => {
  const token = 'test-lan-token-0123456789abcdefghijklmnop'
  const port = await reserveFreePort()
  const { cli } = makeFakeCli({
    botList: async () => ({
      ok: true,
      result: {
        bots: [{ id: 'bot-alpha-id', name: 'Alpha', server: { name: 'PeerA', on: 'PeerA' } }]
      }
    })
  })
  installDeps({
    cli,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    lanConfig: { mode: 'server', bind: '127.0.0.1', port, token }
  })
  const host = mockHost({ storage: {} })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })
  await expectConnectionClosed(`http://127.0.0.1:${port}/v1/index`, token)
  await worker.deactivate()
})

test('hub.toggleHide and hub.restoreHidden persist across remounts, never hide pinned chats, and sort by lastHumanAt', async () => {
  const base = makeBase()
  const staleRestartAt = NOW - 5_000
  const fourteenDaysAgo = NOW - 14 * 24 * 60 * 60_000
  const humanRecent = NOW - 2 * 60_000
  const humanOlder = NOW - 20 * 60_000
  base.chats = [
    {
      id: 'chat-pin-old',
      bot: 'Alpha',
      title: 'Home',
      isHome: true,
      origin: 'human_started',
      turnState: 'settled',
      updatedAt: staleRestartAt,
      lastActivityAt: fourteenDaysAgo,
      lastHumanAt: fourteenDaysAgo,
      workspaceId: 'folder:alpha'
    },
    {
      id: 'chat-pin-new',
      bot: 'Beta',
      title: '最新置顶',
      isHome: false,
      origin: 'human_started',
      turnState: 'open',
      updatedAt: NOW,
      lastActivityAt: NOW,
      lastHumanAt: NOW,
      workspaceId: 'folder:beta'
    },
    {
      id: 'chat-alpha-old',
      bot: 'Alpha',
      title: '示例历史会话',
      isHome: false,
      origin: 'human_started',
      turnState: 'settled',
      updatedAt: staleRestartAt,
      lastActivityAt: fourteenDaysAgo,
      lastHumanAt: fourteenDaysAgo,
      workspaceId: 'folder:alpha'
    },
    {
      id: 'chat-beta-latest',
      bot: 'Beta',
      title: '我刚提问',
      isHome: false,
      origin: 'human_started',
      turnState: 'settled',
      updatedAt: humanRecent,
      lastActivityAt: humanRecent + 10_000,
      lastHumanAt: humanRecent,
      workspaceId: 'folder:beta'
    },
    {
      id: 'chat-alpha-mid',
      bot: 'Alpha',
      title: '较早提问',
      isHome: false,
      origin: 'human_started',
      turnState: 'settled',
      updatedAt: NOW,
      lastActivityAt: NOW,
      lastHumanAt: humanOlder,
      workspaceId: 'folder:alpha'
    }
  ]
  installDeps({ base })
  const host = mockHost({
    storage: {
      'hub.prefs.v1': {
        pinnedIds: ['chat-pin-old', 'chat-pin-new'],
        hiddenIds: [],
        collapsedBots: [],
        readAtByChat: {},
        timeWindow: '24h',
        themeOverride: 'auto'
      }
    }
  })
  let worker = await mountWorker(workerModule, { host })
  const initial = await worker.request('hub.snapshot', { force: true })

  // Pinned order stays strictly pinnedIds order with real ageMinutes
  assert.deepEqual(
    initial.myChats.slice(0, 2).map((chat) => chat.id),
    ['chat-pin-old', 'chat-pin-new']
  )
  assert.equal(initial.myChats[0]?.ageMinutes, 14 * 1440)
  // Unpinned order uses lastHumanAt desc (even when Alpha has newer bot activity)
  assert.deepEqual(
    initial.myChats.slice(2).map((chat) => chat.id),
    ['chat-beta-latest', 'chat-alpha-mid', 'chat-alpha-old']
  )
  assert.equal(initial.myChats.find((chat) => chat.id === 'chat-alpha-old')?.ageMinutes, 14 * 1440)

  // Attempting to hide a pinned chat is ignored
  const afterPinHide = await worker.request('hub.toggleHide', { chatId: 'chat-pin-old', hidden: true })
  assert.deepEqual(afterPinHide.hiddenIds, [])

  // Hide an unpinned chat and confirm persistence across remount
  const afterHide = await worker.request('hub.toggleHide', { chatId: 'chat-beta-latest', hidden: true })
  assert.deepEqual(afterHide.hiddenIds, ['chat-beta-latest'])

  await worker.deactivate()
  installDeps({ base })
  worker = await mountWorker(workerModule, { host })
  const remounted = await worker.request('hub.snapshot', { force: true })
  assert.deepEqual(remounted.prefs.hiddenIds, ['chat-beta-latest'])

  // Restore all hidden chats
  const restored = await worker.request('hub.restoreHidden', {})
  assert.deepEqual(restored.hiddenIds, [])
  assert.deepEqual((host.data().storage['hub.prefs.v1'] as { hiddenIds: string[] }).hiddenIds, [])

  await worker.deactivate()
})

test('applyPinnedOrder handles full, subset, illegal, duplicate, and empty inputs', () => {
  const { applyPinnedOrder } = workerModule
  assert.deepEqual(applyPinnedOrder(['a', 'b', 'c'], ['c', 'a', 'b']), ['c', 'a', 'b'])
  assert.deepEqual(applyPinnedOrder(['a', 'b', 'c', 'd'], ['d', 'b']), ['d', 'b', 'a', 'c'])
  assert.deepEqual(applyPinnedOrder(['a', 'b'], ['evil', 'b', 'ghost', 'a']), ['b', 'a'])
  assert.deepEqual(applyPinnedOrder(['a', 'b', 'c'], ['b', 'b', ' a ', 'a']), ['b', 'a', 'c'])
  assert.deepEqual(applyPinnedOrder(['a', 'b'], []), ['a', 'b'])
  assert.deepEqual(applyPinnedOrder([], ['a', 'b']), [])
  assert.deepEqual(
    applyPinnedOrder(['a', 'a', ' ', 'b', 'c'], ['c', 'unknown', 'b']),
    ['c', 'b', 'a']
  )
})

test('hub.reorderPins persists order across remount, pushes update, and togglePin appends at end', async () => {
  const base = makeBase()
  base.chats = [
    {
      id: 'pin-1',
      bot: 'Alpha',
      title: '置顶一',
      isHome: false,
      origin: 'human_started',
      turnState: 'settled',
      updatedAt: NOW - 10 * 60_000,
      workspaceId: 'folder:alpha'
    },
    {
      id: 'pin-2',
      bot: 'Beta',
      title: '置顶二',
      isHome: false,
      origin: 'human_started',
      turnState: 'settled',
      updatedAt: NOW - 8 * 60_000,
      workspaceId: 'folder:beta'
    },
    {
      id: 'pin-3',
      bot: 'Gamma',
      title: '置顶三',
      isHome: false,
      origin: 'human_started',
      turnState: 'settled',
      updatedAt: NOW - 6 * 60_000,
      workspaceId: 'folder:gamma'
    },
    {
      id: 'pin-4',
      bot: 'Delta',
      title: '置顶四',
      isHome: false,
      origin: 'human_started',
      turnState: 'settled',
      updatedAt: NOW - 4 * 60_000,
      workspaceId: 'folder:delta'
    }
  ]

  installDeps({ base })
  const host = mockHost({
    storage: {
      'hub.prefs.v1': {
        pinnedIds: ['pin-1', 'pin-2', 'pin-3'],
        hiddenIds: [],
        collapsedBots: [],
        readAtByChat: {},
        timeWindow: '24h',
        themeOverride: 'auto'
      }
    }
  })

  let worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  const eventsBefore = worker.posts.filter((post) => post.event === 'hub.updated').length

  // Full reorder ignores illegal/duplicate ids
  const reordered = await worker.request('hub.reorderPins', {
    pinnedIds: ['pin-3', 'illegal-id', 'pin-1', 'pin-3', 'pin-2']
  })
  assert.deepEqual(reordered.pinnedIds, ['pin-3', 'pin-1', 'pin-2'])
  assert.deepEqual(
    (host.data().storage['hub.prefs.v1'] as { pinnedIds: string[] }).pinnedIds,
    ['pin-3', 'pin-1', 'pin-2']
  )

  const eventsAfter = worker.posts.filter((post) => post.event === 'hub.updated')
  assert.equal(eventsAfter.length, eventsBefore + 1)
  const latestPayload = eventsAfter[eventsAfter.length - 1]?.payload as HubSnapshot
  assert.deepEqual(latestPayload.prefs.pinnedIds, ['pin-3', 'pin-1', 'pin-2'])
  assert.deepEqual(
    latestPayload.myChats.slice(0, 3).map((chat) => chat.id),
    ['pin-3', 'pin-1', 'pin-2']
  )

  // Subset reorder keeps unmentioned pins in original relative order at end
  const subset = await worker.request('hub.reorderPins', { pinnedIds: ['pin-2'] })
  assert.deepEqual(subset.pinnedIds, ['pin-2', 'pin-3', 'pin-1'])

  // Toggling a new pin appends to the end without disturbing existing custom order
  const appended = await worker.request('hub.togglePin', { chatId: 'pin-4' })
  assert.deepEqual(appended.pinnedIds, ['pin-2', 'pin-3', 'pin-1', 'pin-4'])

  // Concurrent reorder writes serialize safely and converge to latest order
  await Promise.all([
    worker.request('hub.reorderPins', { pinnedIds: ['pin-4', 'pin-1', 'pin-2', 'pin-3'] }),
    worker.request('hub.reorderPins', { pinnedIds: ['pin-1', 'pin-4', 'pin-3', 'pin-2'] })
  ])
  assert.deepEqual(
    (host.data().storage['hub.prefs.v1'] as { pinnedIds: string[] }).pinnedIds,
    ['pin-1', 'pin-4', 'pin-3', 'pin-2']
  )

  // Order persists across remount
  await worker.deactivate()
  installDeps({ base })
  worker = await mountWorker(workerModule, { host })
  const remounted = await worker.request('hub.snapshot', { force: true })
  assert.deepEqual(remounted.prefs.pinnedIds, ['pin-1', 'pin-4', 'pin-3', 'pin-2'])
  assert.deepEqual(
    remounted.myChats.map((chat) => chat.id),
    ['pin-1', 'pin-4', 'pin-3', 'pin-2']
  )

  await worker.deactivate()
})

function makeDynamicSettingsOrca(initialSettings: Record<string, unknown> = {}) {
  const storage = new Map<string, unknown>()
  const settings = new Map<string, unknown>(Object.entries(initialSettings))
  const handlers = new Map<string, (input: unknown) => Promise<unknown> | unknown>()
  const settingListeners: Array<(event: { key: string }) => void> = []
  const logs: string[] = []
  const posts: Array<{ event: string; payload?: unknown }> = []

  const orca = {
    log(message: string) {
      logs.push(message)
    },
    storage: {
      async get(key: string) {
        return storage.get(key)
      },
      async set(key: string, value: unknown) {
        storage.set(key, value)
      }
    },
    settings: {
      async get(key: string) {
        return settings.get(key)
      },
      onDidChange(listener: (event: { key: string }) => void) {
        settingListeners.push(listener)
        return () => {
          const index = settingListeners.indexOf(listener)
          if (index >= 0) settingListeners.splice(index, 1)
        }
      }
    },
    panels: {
      handle(name: string, fn: (input: unknown) => Promise<unknown> | unknown) {
        handlers.set(name, fn)
        return () => handlers.delete(name)
      },
      post(event: string, payload?: unknown) {
        posts.push({ event, payload })
      }
    },
    commands: {
      register() {
        return () => undefined
      }
    },
    events: {
      on() {
        return () => undefined
      }
    },
    host: {
      async call(method: string) {
        if (method === 'workspace.readContext') {
          return {
            workspaceId: 'folder:alpha-home',
            branch: 'main',
            displayName: 'Alpha',
            terminals: []
          }
        }
        if (method === 'workspace.open') return { opened: true }
        return undefined
      }
    }
  }

  return {
    orca,
    logs,
    posts,
    async request(name: string, input?: unknown) {
      const fn = handlers.get(name)
      if (!fn) throw new Error(`missing handler ${name}`)
      return await fn(input)
    },
    setSetting(key: string, value: unknown) {
      settings.set(key, value)
      for (const listener of [...settingListeners]) {
        listener({ key })
      }
    }
  }
}

test('paired remote hub.jump keeps Windows UIA tab helper off by default and cleans up when disabled', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const fakeOff = makeFakeTabFocus()
  installDeps({
    cli: fixture.cli,
    base: fixture.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fakeOff.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const host = mockHost({
    storage: {},
    results: {
      'workspace.readContext': {
        workspaceId: 'folder:alpha-home',
        branch: 'main',
        displayName: 'Alpha',
        terminals: []
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  await worker.request('hub.snapshot', { force: true })

  // Default off: never touches tabFocusBridge even in paired mode
  const defaultJump = await worker.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(defaultJump, {
    ok: true,
    message: '已在「Alpha」· 跨机限制请点左侧「Human thread」'
  })
  assert.equal(fakeOff.focusCalls.length, 0)
  assert.equal(fakeOff.listCalls.length, 0)
  assert.equal(fixture.opened.length, 1)
  await worker.deactivate()

  // Opt-in enabled -> active -> toggled off -> disableAndCleanup invoked & bridge stops being used
  const fixture2 = pairedTabFocusFixture({ title: 'Human thread' })
  const fakeToggle = makeFakeTabFocus()
  installDeps({
    cli: fixture2.cli,
    base: fixture2.base,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    tabFocusBridge: fakeToggle.bridge,
    tabFocusTiming: FAST_TAB_TIMING
  })
  const dyn = makeDynamicSettingsOrca({ windowsTabFocusHelperEnabled: true })
  workerModule.default(dyn.orca as never)
  await dyn.request('hub.snapshot', { force: true })

  const enabledJump = await dyn.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(enabledJump, {
    ok: true,
    jumped: true,
    message: '已切到「Human thread」'
  })
  assert.equal(fakeToggle.focusCalls.length, 1)
  assert.equal(fakeToggle.cleanupCalls(), 0)

  dyn.setSetting('windowsTabFocusHelperEnabled', false)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fakeToggle.cleanupCalls(), 1)

  const disabledJump = await dyn.request('hub.jump', { bot: 'Alpha', chatId: 'chat-done' })
  assert.deepEqual(disabledJump, {
    ok: true,
    message: '已在「Alpha」· 跨机限制请点左侧「Human thread」'
  })
  assert.equal(fakeToggle.focusCalls.length, 1)
  workerModule.deactivate()
})

test('paired remote SSH probe is opt-in via settings and hot-reloads when toggled off', async () => {
  const fixture = pairedTabFocusFixture({ title: 'Human thread' })
  const seenRemoteCalls: Array<{
    environment?: string
    sshEnabled?: boolean
    sshHost?: string
  }> = []
  let cacheClears = 0
  const spyLoader = {
    loadBase: async (options?: {
      remote?: { environment: string; sshEnabled?: boolean; sshHost?: string }
    }) => {
      seenRemoteCalls.push({
        environment: options?.remote?.environment,
        sshEnabled: options?.remote?.sshEnabled,
        sshHost: options?.remote?.sshHost
      })
      return fixture.base
    },
    clearRemoteIndexCache: () => {
      cacheClears += 1
    }
  } as unknown as HubDataLoader

  // 1) Default off: passes sshEnabled=false and sshHost=undefined
  workerModule.__setWorkerDeps({
    loader: spyLoader,
    cli: fixture.cli,
    avatars: {
      resolveAll: () => ({ Alpha: 'data:image/png;base64,QQ==', Beta: 'data:image/png;base64,Qg==' }),
      resolveBot: () => null,
      clear: () => undefined
    } as never,
    now: () => NOW,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    lanConfig: null,
    tabFocusBridge: null
  })
  const hostDefault = mockHost({ storage: {} })
  const workerDefault = await mountWorker(workerModule, { host: hostDefault })
  await workerDefault.request('hub.snapshot', { force: true })
  assert.equal(seenRemoteCalls.length >= 1, true)
  assert.deepEqual(seenRemoteCalls[seenRemoteCalls.length - 1], {
    environment: 'PeerA',
    sshEnabled: false,
    sshHost: undefined
  })
  await workerDefault.deactivate()

  // 2) Opt-in enabled + hot-toggle off clears cache and refreshes with sshEnabled=false
  seenRemoteCalls.length = 0
  cacheClears = 0
  workerModule.__setWorkerDeps({
    loader: spyLoader,
    cli: fixture.cli,
    avatars: {
      resolveAll: () => ({ Alpha: 'data:image/png;base64,QQ==', Beta: 'data:image/png;base64,Qg==' }),
      resolveBot: () => null,
      clear: () => undefined
    } as never,
    now: () => NOW,
    env: { MY_HUB_TARGET_ENV: 'PeerA' },
    lanConfig: null,
    tabFocusBridge: null
  })
  const dyn = makeDynamicSettingsOrca({
    remoteSshEnabled: true,
    remoteSshHost: 'peer-a'
  })
  workerModule.default(dyn.orca as never)
  await dyn.request('hub.snapshot', { force: true })
  assert.deepEqual(seenRemoteCalls[seenRemoteCalls.length - 1], {
    environment: 'PeerA',
    sshEnabled: true,
    sshHost: 'peer-a'
  })

  const callsBeforeToggle = seenRemoteCalls.length
  dyn.setSetting('remoteSshEnabled', false)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(seenRemoteCalls.length > callsBeforeToggle, true)
  assert.deepEqual(seenRemoteCalls[seenRemoteCalls.length - 1], {
    environment: 'PeerA',
    sshEnabled: false,
    sshHost: undefined
  })
  workerModule.deactivate()
})
