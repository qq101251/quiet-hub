import * as fs from 'node:fs'
import { assert, describe, test } from 'orca/testing'
import type { HubChat, HubSnapshot, NeedsYouItem } from '../src/protocol.ts'
import {
  applyOverviewChipAction,
  buildFallbackAvatar,
  computeReorderDropIndex,
  computeViewModel,
  defaultSelectedOptionIndex,
  esc,
  fmtAge,
  fmtTitle,
  isChatUnread,
  matchQuery,
  matchWindow,
  mergeAvatarCache,
  moveItemInArray,
  NEEDS_YOU_DEFAULT_LIMIT,
  nextThemeOverride,
  renderRowTitleHtml,
  resolveAnswerReply,
  resolveAvatar,
  resolveEffectiveTheme,
  resolveJumpSuccessMessage,
  resolveNoiseNote,
  type PanelUiViewState
} from './app.ts'
import { applyPinnedOrder } from '../src/protocol.ts'

const NOW = new Date(2026, 11, 24, 14, 0, 0).getTime()

function makeChat(overrides: Partial<HubChat>): HubChat {
  return {
    id: 'chat-1',
    bot: '示例助手',
    title: '日常同步',
    isHome: false,
    origin: 'human_started',
    state: 'done',
    updatedAt: NOW - 10 * 60_000,
    ageMinutes: 10,
    hasNeedsYou: false,
    unread: false,
    ...overrides
  }
}

function makeNeedsYou(overrides: Partial<NeedsYouItem>): NeedsYouItem {
  return {
    number: 101,
    bot: '角色甲',
    chatId: 'chat-ny-1',
    chatTitle: '示例协作会话',
    title: '确认示例方案选项',
    comment: '已完成示例草稿核对，请确认是否按推荐方案推进。',
    question: '请选择执行方案',
    options: [
      { label: '按推荐方案推进', detail: '按默认示例计划执行', recommended: true },
      { label: '暂缓执行', detail: '进会话补充细节', recommended: false }
    ],
    eventId: 'evt-1',
    version: 3,
    lastActivityAt: NOW - 5 * 60_000,
    ...overrides
  }
}

function makeSnapshot(): HubSnapshot {
  return {
    generatedAt: NOW,
    sourceMode: 'sqlite+cli',
    stats: {
      needsYouCount: 2,
      workingCount: 2,
      doneCount: 3,
      noiseFilteredCount: 42,
      totalScanned: 47
    },
    needsYouItems: [
      makeNeedsYou({ number: 101, bot: '角色甲', title: '确认示例方案选项' }),
      makeNeedsYou({ number: 102, bot: '角色乙', title: '界面主题方案二选一' })
    ],
    myChats: [
      makeChat({
        id: 'c-pin-work',
        bot: '角色丙',
        title: '示例任务联调',
        state: 'working',
        ageMinutes: 0,
        updatedAt: NOW
      }),
      makeChat({
        id: 'c-home',
        bot: '角色丙',
        title: 'Home',
        isHome: true,
        state: 'done',
        unread: true,
        ageMinutes: 2,
        updatedAt: NOW - 2 * 60_000
      }),
      makeChat({
        id: 'c-old-3d',
        bot: '角色丁',
        title: '示例性能优化复盘',
        state: 'done',
        ageMinutes: 2000,
        updatedAt: NOW - 2000 * 60_000
      }),
      makeChat({
        id: 'c-work-2',
        bot: '角色甲',
        title: 'Home',
        isHome: true,
        state: 'working',
        ageMinutes: 0,
        updatedAt: NOW
      })
    ],
    noiseChats: [
      makeChat({
        id: 'c-noise-mail',
        bot: '角色戊',
        title: '示例自动回执',
        origin: 'bot_mail',
        state: 'done',
        ageMinutes: 5,
        updatedAt: NOW - 5 * 60_000
      }),
      makeChat({
        id: 'c-noise-auto',
        bot: '角色丙',
        title: '定时巡检任务',
        origin: 'automation',
        state: 'working',
        ageMinutes: 1,
        updatedAt: NOW - 60_000
      })
    ],
    avatars: {},
    prefs: {
      pinnedIds: ['c-pin-work'],
      hiddenIds: [],
      collapsedBots: [],
      readAtByChat: {},
      timeWindow: '24h',
      themeOverride: 'auto'
    },
    activeChatId: 'c-pin-work',
    warnings: []
  }
}

function makeUi(overrides: Partial<PanelUiViewState> = {}): PanelUiViewState {
  return {
    timeWindow: '24h',
    statusFilter: null,
    query: '',
    showAllNoise: false,
    pinnedIds: new Set(['c-pin-work']),
    collapsedBots: new Set(),
    optimisticAnsweredNy: new Set(),
    localReadAt: new Map(),
    ...overrides
  }
}

describe('panel formatting and theme helpers', () => {
  test('fmtTitle renders Home chats as 主聊天', () => {
    assert.equal(fmtTitle({ isHome: true, title: 'Home' }), '主聊天')
    assert.equal(fmtTitle({ isHome: false, title: 'Home' }), '主聊天')
    assert.equal(fmtTitle({ isHome: false, title: '需求评审' }), '需求评审')
  })

  test('renderRowTitleHtml shows bot name and muted suffix only for pinned home chats', () => {
    assert.equal(
      renderRowTitleHtml({ bot: '角色甲', isHome: true, title: 'Home' }, true),
      '<span class="row-title row-title-pinned-home"><span class="row-title-bot">角色甲</span><span class="row-title-home-suffix"> · 主聊天</span></span>'
    )

    assert.equal(
      renderRowTitleHtml({ bot: '角色辛', isHome: false, title: 'Home' }, true),
      '<span class="row-title row-title-pinned-home"><span class="row-title-bot">角色辛</span><span class="row-title-home-suffix"> · 主聊天</span></span>'
    )

    assert.equal(
      renderRowTitleHtml({ bot: '<img src="x" onerror="alert(1)">&角色', isHome: true, title: 'Home' }, true),
      '<span class="row-title row-title-pinned-home"><span class="row-title-bot">&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;&amp;角色</span><span class="row-title-home-suffix"> · 主聊天</span></span>'
    )

    assert.equal(
      renderRowTitleHtml({ bot: '角色丁', isHome: false, title: '示例长标题显示效果检查' }, true),
      '<span class="row-title">示例长标题显示效果检查</span>'
    )

    assert.equal(
      renderRowTitleHtml({ bot: '角色甲', isHome: true, title: 'Home' }, false),
      '<span class="row-title">主聊天</span>'
    )

    assert.equal(
      renderRowTitleHtml({ bot: '   ', isHome: true, title: 'Home' }, true),
      '<span class="row-title">主聊天</span>'
    )
  })

  test('fmtAge formats minutes, hours and days', () => {
    assert.equal(fmtAge(0), '刚刚')
    assert.equal(fmtAge(1), '刚刚')
    assert.equal(fmtAge(14), '14m')
    assert.equal(fmtAge(90), '1h')
    assert.equal(fmtAge(1500), '1天')
  })

  test('JumpResult.message takes priority over the default jump toast label', () => {
    const hint = '已在「虚构角色」· 跨机限制请点左侧「主聊天」'
    assert.equal(resolveJumpSuccessMessage({ ok: true, message: hint }, '默认提示'), hint)
    assert.equal(resolveJumpSuccessMessage({ ok: true }, '默认提示'), '默认提示')
    assert.equal(resolveJumpSuccessMessage({ ok: true, message: '' }, '默认提示'), '默认提示')
    assert.equal(resolveJumpSuccessMessage({ ok: true, jumped: false }, '默认提示'), null)
    assert.equal(resolveJumpSuccessMessage({ ok: true, jumped: false, message: hint }, '默认提示'), hint)
    assert.equal(resolveJumpSuccessMessage({ ok: true }), null)
    assert.equal(resolveJumpSuccessMessage({ ok: false, error: '虚构失败' }, '默认提示'), null)
  })

  test('theme override cycles auto -> light -> dark -> auto and resolves with host', () => {
    assert.equal(nextThemeOverride('auto'), 'light')
    assert.equal(nextThemeOverride('light'), 'dark')
    assert.equal(nextThemeOverride('dark'), 'auto')
    assert.equal(resolveEffectiveTheme('auto', 'dark'), 'dark')
    assert.equal(resolveEffectiveTheme('auto', 'light'), 'light')
    assert.equal(resolveEffectiveTheme('light', 'dark'), 'light')
    assert.equal(resolveEffectiveTheme('dark', 'light'), 'dark')
  })

  test('esc escapes HTML entities and buildFallbackAvatar returns inline SVG data URI', () => {
    assert.equal(esc('<script>"&"</script>'), '&lt;script&gt;&quot;&amp;&quot;&lt;/script&gt;')
    const uri = buildFallbackAvatar('角色丙')
    assert.ok(uri.startsWith('data:image/svg+xml;charset=utf-8,'))
  })

  test('resolveNoiseNote shows the first warning in the bottom bar and clears title without warnings', () => {
    const snap = makeSnapshot()
    const filtered = resolveNoiseNote(snap, false)
    assert.deepEqual(filtered, {
      text: '已过滤 42 条机器互发与定时',
      title: ''
    })
    const expanded = resolveNoiseNote(snap, true)
    assert.deepEqual(expanded, {
      text: '已展开 2 条机器互发与定时',
      title: ''
    })

    const warned = {
      ...snap,
      warnings: ['远程索引重连中，暂显示最近缓存', '会话只读库不可用，已降级为纯 orca CLI 模式']
    }
    const withWarning = resolveNoiseNote(warned, false)
    assert.equal(withWarning.text, '远程索引重连中，暂显示最近缓存')
    assert.equal(
      withWarning.title,
      '远程索引重连中，暂显示最近缓存；会话只读库不可用，已降级为纯 orca CLI 模式'
    )
    const warnedExpanded = resolveNoiseNote(warned, true)
    assert.equal(warnedExpanded.text, '远程索引重连中，暂显示最近缓存')
    assert.equal(warnedExpanded.title, withWarning.title)
  })

  test('resolvedAvatarCache retains cached real avatars when subsequent hub.updated omits avatars', () => {
    const resolvedCache = new Map<string, string>()
    const fallbackCache = new Map<string, string>()
    const realAvatarA = 'data:image/webp;base64,REAL_AVATAR_A'
    const realAvatarB = 'data:image/webp;base64,REAL_AVATAR_B'
    const updatedAvatarB = 'data:image/webp;base64,UPDATED_AVATAR_B'

    // Initial hub.snapshot delivers full avatars
    const initialAvatars = { 角色丙: realAvatarA, 角色甲: realAvatarB }
    mergeAvatarCache(resolvedCache, initialAvatars)
    assert.equal(resolveAvatar('角色丙', initialAvatars, resolvedCache, fallbackCache), realAvatarA)
    assert.equal(resolveAvatar('角色甲', initialAvatars, resolvedCache, fallbackCache), realAvatarB)

    // Subsequent hub.updated trims avatars to {} (or drops large keys) under 256 KiB cap
    const trimmedAvatars: Record<string, string> = {}
    mergeAvatarCache(resolvedCache, trimmedAvatars)
    assert.equal(resolveAvatar('角色丙', trimmedAvatars, resolvedCache, fallbackCache), realAvatarA)
    assert.equal(resolveAvatar('角色甲', trimmedAvatars, resolvedCache, fallbackCache), realAvatarB)

    // New non-empty avatar updates cache; unknown bot falls back cleanly
    const partialUpdate = { 角色甲: updatedAvatarB, 角色丙: '' }
    mergeAvatarCache(resolvedCache, partialUpdate)
    assert.equal(resolveAvatar('角色丙', partialUpdate, resolvedCache, fallbackCache), realAvatarA)
    assert.equal(resolveAvatar('角色甲', partialUpdate, resolvedCache, fallbackCache), updatedAvatarB)
    assert.ok(
      resolveAvatar('未知角色', partialUpdate, resolvedCache, fallbackCache).startsWith(
        'data:image/svg+xml;charset=utf-8,'
      )
    )
  })
})

describe('panel filtering, unread and answer logic', () => {
  test('matchWindow always keeps pinned, working, and needsYou chats', () => {
    const pinned = new Set(['c-old-pin'])
    const oldPinned = makeChat({ id: 'c-old-pin', ageMinutes: 9999, updatedAt: NOW - 9999 * 60_000 })
    const oldWorking = makeChat({ id: 'c-old-work', state: 'working', ageMinutes: 9999 })
    const oldDone = makeChat({ id: 'c-old-done', state: 'done', ageMinutes: 2000, updatedAt: NOW - 2000 * 60_000 })

    assert.equal(matchWindow(oldPinned, '24h', pinned, NOW), true)
    assert.equal(matchWindow(oldWorking, '24h', pinned, NOW), true)
    assert.equal(matchWindow(oldDone, '24h', pinned, NOW), false)
    assert.equal(matchWindow(oldDone, '3d', pinned, NOW), true)
  })

  test('unread unpinned chat penetrates 24h window until marked read locally, and hiddenIds still hides it', () => {
    const twoDaysMs = 2 * 24 * 60 * 60_000
    const oldUnread = makeChat({
      id: 'c-old-unread',
      bot: '角色丁',
      title: '两天前发起已跑完未读',
      state: 'done',
      unread: true,
      ageMinutes: 2880,
      updatedAt: NOW - twoDaysMs,
      lastActivityAt: NOW - twoDaysMs,
      lastHumanAt: NOW - twoDaysMs
    })

    // Direct matchWindow checks (with and without localReadAt)
    assert.equal(matchWindow(oldUnread, '24h', new Set(), NOW), true)
    assert.equal(matchWindow(oldUnread, 'today', new Set(), NOW), true)
    const readMap = new Map([['c-old-unread', oldUnread.updatedAt]])
    assert.equal(matchWindow(oldUnread, '24h', new Set(), NOW, readMap), false)

    // computeViewModel: visible and counted in doneCount while unread
    const snap = makeSnapshot()
    snap.myChats = [oldUnread]
    snap.prefs.pinnedIds = []
    const beforeRead = computeViewModel(snap, makeUi({ pinnedIds: new Set() }))
    assert.equal(beforeRead.regularCount, 1)
    assert.equal(beforeRead.doneCount, 1)
    assert.equal(beforeRead.workingCount, 0)
    assert.equal(beforeRead.hiddenCount, 0)
    assert.deepEqual(
      beforeRead.botGroups.map((g) => g.bot),
      ['角色丁']
    )

    // After marking read via localReadAt, exits 24h window naturally
    const afterRead = computeViewModel(
      snap,
      makeUi({ pinnedIds: new Set(), localReadAt: readMap })
    )
    assert.equal(afterRead.regularCount, 0)
    assert.equal(afterRead.doneCount, 0)
    assert.equal(afterRead.botGroups.length, 0)

    // hiddenIds still hides an unpinned unread chat
    const hidden = computeViewModel(
      snap,
      makeUi({ pinnedIds: new Set(), hiddenIds: new Set(['c-old-unread']) })
    )
    assert.equal(hidden.regularCount, 0)
    assert.equal(hidden.doneCount, 0)
    assert.equal(hidden.hiddenCount, 1)
    assert.equal(hidden.botGroups.length, 0)
  })

  test('isChatUnread clears optimistically after local markRead and re-arms on newer update', () => {
    const chat = makeChat({ id: 'c-home', unread: true, updatedAt: NOW - 10_000 })
    const localRead = new Map<string, number>()
    assert.equal(isChatUnread(chat, localRead), true)

    localRead.set('c-home', NOW - 10_000)
    assert.equal(isChatUnread(chat, localRead), false)

    const newerChat = { ...chat, updatedAt: NOW }
    assert.equal(isChatUnread(newerChat, localRead), true)
  })

  test('resolveAnswerReply prefers custom draft over option and falls back to recommended option', () => {
    const item = makeNeedsYou({})
    assert.equal(defaultSelectedOptionIndex(item), 0)
    assert.equal(resolveAnswerReply(item, undefined, ''), '按推荐方案推进')
    assert.equal(resolveAnswerReply(item, 1, ''), '暂缓执行')
    assert.equal(resolveAnswerReply(item, 0, '  改成明天上午发布  '), '改成明天上午发布')

    const noOptItem = makeNeedsYou({ options: [] })
    assert.equal(defaultSelectedOptionIndex(noOptItem), -1)
    assert.equal(resolveAnswerReply(noOptItem, undefined, '   '), '')
  })

  test('computeViewModel filters by status, search, noise toggle, and hides empty bots', () => {
    const snap = makeSnapshot()
    const base = computeViewModel(snap, makeUi())

    assert.equal(base.allActiveNeedsYouCount, 2)
    assert.equal(base.workingCount, 2)
    assert.equal(base.doneCount, 1)
    assert.equal(base.pinnedChats.length, 1)
    assert.equal(base.regularCount, 2)
    assert.deepEqual(
      base.botGroups.map((g) => g.bot),
      ['角色甲', '角色丙']
    )

    // Working filter hides needsYou section and keeps only working chats
    const workingOnly = computeViewModel(snap, makeUi({ statusFilter: 'working' }))
    assert.equal(workingOnly.showNeedsSection, false)
    assert.equal(workingOnly.pinnedChats.length, 1)
    assert.equal(workingOnly.regularCount, 1)
    assert.deepEqual(
      workingOnly.botGroups.map((g) => g.bot),
      ['角色甲']
    )

    // Noise toggle merges noiseChats
    const withNoise = computeViewModel(snap, makeUi({ showAllNoise: true }))
    assert.equal(withNoise.workingCount, 3)
    assert.ok(withNoise.botGroups.some((g) => g.bot === '角色戊'))

    // Optimistic answered hides the answered item immediately
    const answered = computeViewModel(snap, makeUi({ optimisticAnsweredNy: new Set([101]) }))
    assert.equal(answered.allActiveNeedsYouCount, 1)
    assert.equal(answered.activeNeedsYou[0]?.number, 102)

    // Query matches bot name or title
    assert.equal(matchQuery('角色乙', '界面主题方案二选一', '主题'), true)
    assert.equal(matchQuery('角色乙', '界面主题方案二选一', '角色丙'), false)
  })
})

describe('V1.1 NeedsYou cap/collapse and overview chip safety', () => {
  function makeManyNeedsSnapshot(count: number): HubSnapshot {
    const snap = makeSnapshot()
    snap.needsYouItems = Array.from({ length: count }, (_, idx) =>
      makeNeedsYou({
        number: 300 + idx + 1,
        bot: idx % 2 === 0 ? '角色甲' : '角色乙',
        title: `待拍板事项 ${idx + 1}`
      })
    )
    snap.stats.needsYouCount = count
    return snap
  }

  test('defaults to first 3 NeedsYou cards when > 3, expands all when nyExpandedAll=true', () => {
    const snap = makeManyNeedsSnapshot(8)
    assert.equal(NEEDS_YOU_DEFAULT_LIMIT, 3)

    const collapsed = computeViewModel(snap, makeUi({ nyExpandedAll: false }))
    assert.equal(collapsed.activeNeedsYou.length, 8)
    assert.equal(collapsed.visibleNeedsYou.length, 3)
    assert.deepEqual(
      collapsed.visibleNeedsYou.map((it) => it.number),
      [301, 302, 303]
    )
    assert.equal(collapsed.hiddenNeedsYouCount, 5)
    assert.equal(collapsed.canCollapseExtraNeeds, false)

    const expanded = computeViewModel(snap, makeUi({ nyExpandedAll: true }))
    assert.equal(expanded.visibleNeedsYou.length, 8)
    assert.equal(expanded.hiddenNeedsYouCount, 0)
    assert.equal(expanded.canCollapseExtraNeeds, true)
  })

  test('keeps expanded card beyond index 3 and search matches visible without hiding them', () => {
    const snap = makeManyNeedsSnapshot(8)

    // Expanded card #306 (index 5) remains visible even when nyExpandedAll=false
    const withExpanded5 = computeViewModel(
      snap,
      makeUi({ nyExpandedAll: false, expandedNy: new Set([306]) })
    )
    assert.deepEqual(
      withExpanded5.visibleNeedsYou.map((it) => it.number),
      [301, 302, 303, 306]
    )
    assert.equal(withExpanded5.hiddenNeedsYouCount, 4)

    // Search query reveals matching cards beyond index 3 even if section was collapsed
    const searched = computeViewModel(
      snap,
      makeUi({ nySectionCollapsed: true, nyExpandedAll: false, query: '事项 7' })
    )
    assert.equal(searched.nySectionCollapsed, false)
    assert.deepEqual(
      searched.visibleNeedsYou.map((it) => it.number),
      [307]
    )
    assert.equal(searched.hiddenNeedsYouCount, 0)
  })

  test('supports collapsing and expanding the entire NeedsYou section while keeping badge count', () => {
    const snap = makeManyNeedsSnapshot(8)

    const folded = computeViewModel(snap, makeUi({ nySectionCollapsed: true }))
    assert.equal(folded.showNeedsSection, true)
    assert.equal(folded.nySectionCollapsed, true)
    assert.equal(folded.activeNeedsYou.length, 8)
    assert.equal(folded.visibleNeedsYou.length, 0)
    assert.equal(folded.hiddenNeedsYouCount, 0)

    const unfolded = computeViewModel(snap, makeUi({ nySectionCollapsed: false }))
    assert.equal(unfolded.nySectionCollapsed, false)
    assert.equal(unfolded.visibleNeedsYou.length, 3)
    assert.equal(unfolded.hiddenNeedsYouCount, 5)
  })

  test('clicking top NeedsYou chip never hides myChats, auto-expands NeedsYou, and clears active filter', () => {
    const snap = makeManyNeedsSnapshot(8)

    // From collapsed NeedsYou + working filter -> clicking needs_you unfolds NeedsYou & clears filter
    const afterClick = applyOverviewChipAction('needs_you', {
      statusFilter: 'working',
      nySectionCollapsed: true,
      allActiveNeedsYouCount: 8
    })
    assert.equal(afterClick.statusFilter, null)
    assert.equal(afterClick.nySectionCollapsed, false)
    assert.equal(afterClick.scrollToNeeds, true)
    assert.equal(afterClick.emptyNeedsToast, false)

    // Resulting view keeps ALL myChats visible (no hasNeedsYou filtering)
    const vm = computeViewModel(
      snap,
      makeUi({
        statusFilter: afterClick.statusFilter,
        nySectionCollapsed: afterClick.nySectionCollapsed
      })
    )
    assert.equal(vm.showBotsSection, true)
    assert.equal(vm.pinnedChats.length, 1)
    assert.equal(vm.regularCount, 2)
    assert.equal(vm.visibleNeedsYou.length, 3)

    // When there are 0 active NeedsYou items, clicking needs_you emits emptyNeedsToast
    const emptyClick = applyOverviewChipAction('needs_you', {
      statusFilter: 'done',
      nySectionCollapsed: true,
      allActiveNeedsYouCount: 0
    })
    assert.equal(emptyClick.statusFilter, null)
    assert.equal(emptyClick.nySectionCollapsed, false)
    assert.equal(emptyClick.scrollToNeeds, false)
    assert.equal(emptyClick.emptyNeedsToast, true)
  })

  test('working/done filter chips toggle cleanly and clearing filter restores full chat list', () => {
    const snap = makeSnapshot()

    const step1 = applyOverviewChipAction('working', {
      statusFilter: null,
      nySectionCollapsed: false,
      allActiveNeedsYouCount: 2
    })
    assert.equal(step1.statusFilter, 'working')
    const vmWorking = computeViewModel(snap, makeUi({ statusFilter: step1.statusFilter }))
    assert.equal(vmWorking.showNeedsSection, false)
    assert.equal(vmWorking.pinnedChats.length, 1)
    assert.equal(vmWorking.regularCount, 1)

    const step2 = applyOverviewChipAction('done', {
      statusFilter: step1.statusFilter,
      nySectionCollapsed: false,
      allActiveNeedsYouCount: 2
    })
    assert.equal(step2.statusFilter, 'done')
    const vmDone = computeViewModel(snap, makeUi({ statusFilter: step2.statusFilter }))
    assert.equal(vmDone.showNeedsSection, false)
    assert.equal(vmDone.pinnedChats.length, 0)
    assert.equal(vmDone.regularCount, 1)

    // Clicking active 'done' again (or clear pill) resets statusFilter to null and restores all chats
    const step3 = applyOverviewChipAction('done', {
      statusFilter: step2.statusFilter,
      nySectionCollapsed: false,
      allActiveNeedsYouCount: 2
    })
    assert.equal(step3.statusFilter, null)
    const vmAll = computeViewModel(snap, makeUi({ statusFilter: step3.statusFilter }))
    assert.equal(vmAll.showNeedsSection, true)
    assert.equal(vmAll.pinnedChats.length, 1)
    assert.equal(vmAll.regularCount, 2)
  })

  test('pinned order stays strictly static, bot groups float by lastHumanAt, and soft hide excludes unpinned rows only', () => {
    const snap = makeSnapshot()
    snap.myChats = [
      makeChat({
        id: 'pin-older',
        bot: '角色丙',
        title: 'Home',
        isHome: true,
        updatedAt: NOW - 14 * 24 * 60 * 60_000,
        lastActivityAt: NOW - 14 * 24 * 60 * 60_000,
        lastHumanAt: NOW - 14 * 24 * 60 * 60_000,
        ageMinutes: 14 * 1440
      }),
      makeChat({
        id: 'pin-newer',
        bot: '角色甲',
        title: '新消息置顶',
        updatedAt: NOW,
        lastActivityAt: NOW,
        lastHumanAt: NOW,
        ageMinutes: 0
      }),
      makeChat({
        id: 'alpha-old',
        bot: '角色庚',
        title: '示例历史会话',
        updatedAt: NOW, // fake restart batch timestamp
        lastActivityAt: NOW - 14 * 24 * 60 * 60_000,
        lastHumanAt: NOW - 14 * 24 * 60 * 60_000,
        ageMinutes: 14 * 1440
      }),
      makeChat({
        id: 'alpha-recent',
        bot: '角色庚',
        title: '当前对话',
        updatedAt: NOW - 10 * 60_000,
        lastActivityAt: NOW - 5 * 60_000,
        lastHumanAt: NOW - 15 * 60_000,
        ageMinutes: 15
      }),
      makeChat({
        id: 'beta-latest-human',
        bot: '角色己',
        title: '刚发言话题',
        updatedAt: NOW - 2 * 60_000,
        lastActivityAt: NOW - 2 * 60_000,
        lastHumanAt: NOW - 1 * 60_000,
        ageMinutes: 1
      })
    ]

    const vm = computeViewModel(
      snap,
      makeUi({
        pinnedIds: new Set(['pin-older', 'pin-newer']),
        hiddenIds: new Set(['pin-older', 'beta-latest-human'])
      })
    )

    // Pinned section stays strictly in pinnedIds order and ignores hiddenIds
    assert.deepEqual(
      vm.pinnedChats.map((c) => c.id),
      ['pin-older', 'pin-newer']
    )
    assert.equal(fmtAge(vm.pinnedChats[0]?.ageMinutes), '14天')

    // Unpinned old chat with fake updatedAt is excluded from 24h window
    assert.equal(vm.regularCount, 1)
    assert.equal(vm.hiddenCount, 1)
    assert.deepEqual(
      vm.botGroups.map((g) => g.bot),
      ['角色庚']
    )

    // After restoring hiddenIds, 角色己 floats above 角色庚 by lastHumanAt
    const restored = computeViewModel(
      snap,
      makeUi({
        pinnedIds: new Set(['pin-older', 'pin-newer']),
        hiddenIds: new Set()
      })
    )
    assert.equal(restored.hiddenCount, 0)
    assert.deepEqual(
      restored.botGroups.map((g) => g.bot),
      ['角色己', '角色庚']
    )
  })

  test('unread dot reuses the top done emerald token instead of blue', () => {
    const css = fs.readFileSync(new URL('./style.css', import.meta.url), 'utf8')
    const match = css.match(/\.dot-unread\s*\{([^}]*)\}/)
    assert.ok(match, 'expected .dot-unread rule in panel/style.css')
    const body = match[1]
    assert.match(body, /background:\s*var\(--done-emerald\)/)
    assert.match(body, /box-shadow:\s*0 0 0 3px var\(--done-emerald-soft\)/)
    assert.doesNotMatch(body, /--blue/)
    assert.match(css, /\.ov-dot-done\s*\{[^}]*background:\s*var\(--done-emerald\)/)
  })

  test('moveItemInArray and computeReorderDropIndex compute pinned drag order accurately', () => {
    const base = ['a', 'b', 'c', 'd']
    assert.deepEqual(moveItemInArray(base, 0, 2), ['b', 'c', 'a', 'd'])
    assert.deepEqual(moveItemInArray(base, 3, 1), ['a', 'd', 'b', 'c'])
    assert.deepEqual(moveItemInArray(base, 1, 1), ['a', 'b', 'c', 'd'])
    assert.deepEqual(moveItemInArray(base, -1, 2), ['a', 'b', 'c', 'd'])
    assert.deepEqual(moveItemInArray(base, 0, 10), ['a', 'b', 'c', 'd'])
    assert.deepEqual(base, ['a', 'b', 'c', 'd'])

    const rects = [
      { top: 0, height: 35 },
      { top: 36, height: 35 },
      { top: 72, height: 35 }
    ]

    // Single row never changes
    assert.deepEqual(computeReorderDropIndex([{ top: 0, height: 35 }], 20, 0).changed, false)

    // Drag first row (index 0) down past second midpoint -> after row 1 (toIndex 1)
    assert.deepEqual(computeReorderDropIndex(rects, 60, 0), {
      toIndex: 1,
      indicatorIndex: 1,
      position: 'after',
      changed: true
    })
    // Drag first row below last midpoint -> after row 2 (toIndex 2)
    assert.deepEqual(computeReorderDropIndex(rects, 120, 0), {
      toIndex: 2,
      indicatorIndex: 2,
      position: 'after',
      changed: true
    })
    // Drag first row inside own row or upper half of second -> no-op
    assert.equal(computeReorderDropIndex(rects, 10, 0).changed, false)
    assert.equal(computeReorderDropIndex(rects, 45, 0).changed, false)

    // Drag last row (index 2) above first midpoint -> before row 0 (toIndex 0)
    assert.deepEqual(computeReorderDropIndex(rects, 8, 2), {
      toIndex: 0,
      indicatorIndex: 0,
      position: 'before',
      changed: true
    })
    // Drag last row between first and second -> before row 1 (toIndex 1)
    assert.deepEqual(computeReorderDropIndex(rects, 40, 2), {
      toIndex: 1,
      indicatorIndex: 1,
      position: 'before',
      changed: true
    })

    // Filtered subset reorder preserves unmentioned pins via applyPinnedOrder
    assert.deepEqual(
      applyPinnedOrder(['p1', 'p2', 'p3', 'p4'], ['p4', 'p2']),
      ['p4', 'p2', 'p1', 'p3']
    )

    // CSS drag indicator reuses --blue token across themes with zero layout shift
    const css = fs.readFileSync(new URL('./style.css', import.meta.url), 'utf8')
    assert.match(css, /#pinList\s+\.chat-row\.drop-before::before[\s\S]*?background:\s*var\(--blue\)/)
    assert.match(css, /#pinList\s+\.chat-row\.dragging\s*\{[\s\S]*?border-color:\s*var\(--blue\)/)
  })
})
