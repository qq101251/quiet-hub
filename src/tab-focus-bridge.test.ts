import { assert, test } from 'orca/testing'
import { execFile, spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  HELPER_CACHE_DIR_NAME,
  HELPER_DIR_NAME,
  HELPER_FILE_PREFIX,
  TabFocusBridge,
  buildCompileArgs,
  classifyTabNode,
  cleanupCompiledHelpers,
  createTabFocusBridge,
  helperSourceHash,
  isBrowserTabName,
  isCloseButtonName,
  normalizeTabTitle,
  parseTabCandidates,
  resolveHelperDir,
  selectMatchingTab,
  tabSignature,
  type CompileOutcome,
  type CompileRunner,
  type HelperSpawn,
  type HelperSpawnOptions,
  type TabCandidate,
  type TabFocusBridgeOptions
} from './tab-focus-bridge.ts'

const NOW_SOURCE = '// fake helper source v1\n'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function tempWorkspace(source = NOW_SOURCE): {
  root: string
  sourcePath: string
  helperDir: string
  cleanup: () => void
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-tab-focus-'))
  const sourcePath = path.join(root, 'tab-focus-helper.cs')
  fs.writeFileSync(sourcePath, source, 'utf8')
  const helperDir = path.join(root, 'quiet-hub')
  fs.mkdirSync(helperDir, { recursive: true })
  return { root, sourcePath, helperDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function precompileStub(workspace: ReturnType<typeof tempWorkspace>): string {
  const hash = helperSourceHash(fs.readFileSync(workspace.sourcePath))
  const exePath = path.join(workspace.helperDir, `${HELPER_FILE_PREFIX}${hash}.exe`)
  fs.writeFileSync(exePath, 'stub-exe', 'utf8')
  return exePath
}

function makeFakeCompiler(): {
  calls: Array<{ file: string; args: readonly string[]; options: { windowsHide: boolean; timeoutMs: number } }>
  runCompiler: CompileRunner
} {
  const calls: Array<{
    file: string
    args: readonly string[]
    options: { windowsHide: boolean; timeoutMs: number }
  }> = []
  const runCompiler: CompileRunner = async (file, args, options) => {
    calls.push({ file, args: [...args], options })
    const outArg = args.find((entry) => entry.startsWith('/out:'))
    if (!outArg) return { ok: false, code: 1, stdout: '', stderr: 'missing output', error: 'missing output' }
    fs.writeFileSync(outArg.slice('/out:'.length), 'stub-exe', 'utf8')
    return { ok: true, code: 0, stdout: '', stderr: '' }
  }
  return { calls, runCompiler }
}

type FakeLineHandler = (line: Record<string, unknown>, child: FakeHelperChild) => void

class FakeHelperChild extends EventEmitter {
  readonly pid = 4242
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  exitCode: number | null = null
  killed = false
  stdinFinished = false
  received: Record<string, unknown>[] = []
  private buffer = ''

  constructor(handler: FakeLineHandler) {
    super()
    this.stdin.setEncoding('utf8')
    this.stdout.setEncoding('utf8')
    this.stdin.on('data', (chunk: unknown) => {
      this.buffer += String(chunk)
      let newline = this.buffer.indexOf('\n')
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim()
        this.buffer = this.buffer.slice(newline + 1)
        newline = this.buffer.indexOf('\n')
        if (!line) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const record = parsed as Record<string, unknown>
        this.received.push(record)
        handler(record, this)
      }
    })
    this.stdin.on('finish', () => {
      this.stdinFinished = true
    })
    this.stdin.on('end', () => {
      this.stdinFinished = true
    })
  }

  respond(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  respondRaw(text: string): void {
    this.stdout.write(text)
  }

  emitExit(code = 0): void {
    if (this.exitCode !== null) return
    this.exitCode = code
    this.emit('exit', code, null)
    this.emit('close', code, null)
  }

  kill(): boolean {
    this.killed = true
    this.emitExit(1)
    return true
  }

  unref(): void {
  }
}

function makeFakeSpawn(handlerFor: (childIndex: number) => FakeLineHandler): {
  spawnFn: HelperSpawn
  children: FakeHelperChild[]
  files: string[]
  options: HelperSpawnOptions[]
} {
  const children: FakeHelperChild[] = []
  const files: string[] = []
  const options: HelperSpawnOptions[] = []
  const spawnFn: HelperSpawn = (file, args, spawnOptions) => {
    files.push(file)
    options.push({ ...spawnOptions })
    const child = new FakeHelperChild(handlerFor(children.length))
    children.push(child)
    return child as unknown as ChildProcessWithoutNullStreams
  }
  return { spawnFn, children, files, options }
}

function makeBridge(
  workspace: ReturnType<typeof tempWorkspace>,
  spawnFn: HelperSpawn,
  overrides: Partial<TabFocusBridgeOptions> = {}
): TabFocusBridge {
  return new TabFocusBridge({
    platform: 'win32',
    env: { LOCALAPPDATA: workspace.root, SystemRoot: 'C:\\Windows' },
    sourcePath: workspace.sourcePath,
    helperDir: workspace.helperDir,
    cscPath: 'C:\\fake\\v4.0.30319\\csc.exe',
    spawn: spawnFn,
    runCompiler: async () => {
      throw new Error('unexpected compile')
    },
    requestOverheadMs: 40,
    ...overrides
  })
}

test('normalizeTabTitle strips status prefixes and close suffixes without touching real titles', () => {
  assert.equal(normalizeTabTitle('工作中 修复登录'), '修复登录')
  assert.equal(normalizeTabTitle('需要你 等待确认'), '等待确认')
  assert.equal(normalizeTabTitle('已完成 发布 关闭选项卡 发布'), '发布')
  assert.equal(normalizeTabTitle('  Working Fix login  '), 'Fix login')
  assert.equal(normalizeTabTitle('已完成 周报'), '周报')
  assert.equal(normalizeTabTitle('普通标题, 含逗号'), '普通标题, 含逗号')
  assert.equal(normalizeTabTitle('报告 "A" \\ 🚀'), '报告 "A" \\ 🚀')
  assert.equal(normalizeTabTitle(''), '')
})

test('parseTabCandidates classifies home and side tabs and ignores browser and close buttons', () => {
  const rawTabs = [
    {
      name: '主聊天, 主聊天：Alpha',
      closeName: '',
      controlType: 'Button',
      localizedControlType: 'sortable'
    },
    {
      name: 'Home, Home：Beta',
      closeName: '',
      controlType: 'Button',
      localizedControlType: 'sortable'
    },
    {
      name: '修复登录, 支线聊天：Alpha',
      closeName: '关闭选项卡 修复登录',
      controlType: 'Button',
      localizedControlType: 'sortable'
    },
    {
      name: '修复登录页, 支线聊天：Alpha',
      closeName: '关闭选项卡 修复登录页',
      controlType: 'Button',
      localizedControlType: 'sortable'
    },
    {
      name: '工作中 长任务 🚀 关闭选项卡 长任务 🚀',
      closeName: '关闭选项卡 长任务 🚀',
      controlType: 'Button',
      localizedControlType: 'sortable',
      offscreen: true
    },
    {
      name: 'Working Fix bug, Side chat: Alpha',
      closeName: 'Close tab Fix bug',
      controlType: 'Button',
      localizedControlType: 'sortable'
    },
    {
      name: 'Browser 关闭选项卡 某网页',
      closeName: '关闭选项卡 某网页',
      controlType: 'Button',
      localizedControlType: 'sortable'
    },
    {
      name: '某网页, Browser 关闭选项卡 某网页',
      closeName: 'Browser 关闭选项卡 某网页',
      controlType: 'Button',
      localizedControlType: 'sortable'
    },
    {
      name: '关闭选项卡 误入',
      closeName: '',
      controlType: 'Button',
      localizedControlType: 'sortable'
    },
    {
      name: '主聊天, 主聊天：Alpha',
      closeName: '',
      controlType: 'Button',
      localizedControlType: 'button'
    }
  ]
  const parsed = parseTabCandidates(rawTabs)
  assert.deepEqual(
    parsed.map((tab) => `${tab.isHome ? 'home' : 'side'}:${tab.title}`),
    [
      'home:主聊天',
      'home:主聊天',
      'side:修复登录',
      'side:修复登录页',
      'side:长任务 🚀',
      'side:Fix bug'
    ]
  )
  assert.equal(parsed.find((tab) => tab.title === '长任务 🚀')?.offscreen, true)
  assert.equal(parsed.some((tab) => tab.name.includes('Browser')), false)
  assert.equal(parsed.some((tab) => tab.name.startsWith('关闭选项卡')), false)
  assert.equal(isBrowserTabName('Browser 关闭选项卡 某网页'), true)
  assert.equal(isBrowserTabName('修复登录, 支线聊天：Alpha'), false)
  assert.equal(isCloseButtonName('关闭选项卡 修复登录'), true)
  assert.equal(isCloseButtonName('Close tab Fix bug'), true)
  assert.equal(isCloseButtonName('修复登录'), false)
})

test('selectMatchingTab enforces exact matching and home matching without fuzzy hits', () => {
  const parsed = parseTabCandidates([
    { name: '主聊天, 主聊天：Alpha', closeName: '' },
    { name: '主聊天, 支线聊天：Alpha', closeName: '关闭选项卡 主聊天' },
    { name: '修复登录, 支线聊天：Alpha', closeName: '关闭选项卡 修复登录' },
    { name: '修复登录页, 支线聊天：Alpha', closeName: '关闭选项卡 修复登录页' },
    { name: '工作中 长任务 🚀 关闭选项卡 长任务 🚀', closeName: '关闭选项卡 长任务 🚀' },
    { name: 'Working Fix bug, Side chat: Alpha', closeName: 'Close tab Fix bug' }
  ])
  assert.equal(parsed.length, 6)

  const exact = selectMatchingTab(parsed, { title: '修复登录', isHome: false })
  assert.equal(exact.match?.title, '修复登录')
  assert.equal(exact.match?.isHome, false)
  assert.equal(exact.duplicateCount, 1)
  assert.equal(exact.matchKind, 'exact')

  assert.equal(selectMatchingTab(parsed, { title: '修复登录页', isHome: false }).match?.title, '修复登录页')
  assert.equal(selectMatchingTab(parsed, { title: '  修复登录  ', isHome: false }).match?.title, '修复登录')
  assert.equal(selectMatchingTab(parsed, { title: '长任务 🚀', isHome: false }).match?.title, '长任务 🚀')
  assert.equal(selectMatchingTab(parsed, { title: 'Fix bug', isHome: false }).match?.title, 'Fix bug')
  assert.equal(selectMatchingTab(parsed, { title: '修复', isHome: false }).match, null)
  assert.equal(selectMatchingTab(parsed, { title: '修复登', isHome: false }).match, null)

  const normalized = selectMatchingTab(parsed, { title: '工作中 长任务 🚀', isHome: false })
  assert.equal(normalized.match?.title, '长任务 🚀')
  assert.equal(normalized.matchKind, 'normalized')

  const home = selectMatchingTab(parsed, { title: 'Home', isHome: true })
  assert.equal(home.match?.isHome, true)
  assert.equal(home.match?.title, '主聊天')
  assert.equal(home.matchKind, 'home')
  assert.equal(home.duplicateCount, 1)

  const sideNamedHome = selectMatchingTab(parsed, { title: '主聊天', isHome: false })
  assert.equal(sideNamedHome.match?.isHome, false)
  assert.equal(sideNamedHome.match?.title, '主聊天')

  const duplicated = [...parsed, { ...parsed[2] }]
  const dup = selectMatchingTab(duplicated, { title: '修复登录', isHome: false })
  assert.equal(dup.duplicateCount, 2)
  assert.equal(dup.match?.title, '修复登录')

  assert.equal(
    selectMatchingTab(parsed, { title: '修复登录', isHome: false, excludeTitles: ['修复登录'] }).match,
    null
  )
  assert.equal(selectMatchingTab(parsed, { title: 'Home', isHome: true, excludeTitles: ['主聊天'] }).match, null)

  const priority = parseTabCandidates([
    { name: '工作中 报告 关闭选项卡 工作中 报告', closeName: '关闭选项卡 工作中 报告' },
    { name: '报告, 支线聊天：Alpha', closeName: '关闭选项卡 报告' }
  ])
  const exactReport = selectMatchingTab(priority, { title: '报告', isHome: false })
  assert.equal(exactReport.match?.title, '报告')
  assert.equal(exactReport.matchKind, 'exact')
  assert.equal(exactReport.duplicateCount, 1)
  const exactStatusTitle = selectMatchingTab(priority, { title: '工作中 报告', isHome: false })
  assert.equal(exactStatusTitle.match?.title, '工作中 报告')
  assert.equal(exactStatusTitle.matchKind, 'exact')
})

test('tabSignature reflects tab set changes for cross-role sync', () => {
  const first = parseTabCandidates([{ name: '主聊天, 主聊天：Alpha', closeName: '' }])
  const second = parseTabCandidates([
    { name: '主聊天, 主聊天：Beta', closeName: '' },
    { name: '支线, 支线聊天：Beta', closeName: '关闭选项卡 支线' }
  ])
  assert.notEqual(tabSignature(first), tabSignature(second))
  assert.equal(tabSignature(first), tabSignature(parseTabCandidates([{ name: 'Home, Home：Alpha', closeName: '' }])))
})

test('helper binary hash compile reuse, rebuild and stale cleanup', async () => {
  const workspace = tempWorkspace()
  try {
    const compiler = makeFakeCompiler()
    const stale = path.join(workspace.helperDir, `${HELPER_FILE_PREFIX}000000000000.exe`)
    fs.writeFileSync(stale, 'old-version', 'utf8')
    const hash1 = helperSourceHash(fs.readFileSync(workspace.sourcePath))
    assert.equal(/^[0-9a-f]{12}$/.test(hash1), true)
    assert.equal(hash1, helperSourceHash(NOW_SOURCE))
    const expectedExe = path.join(workspace.helperDir, `${HELPER_FILE_PREFIX}${hash1}.exe`)

    const bridge = makeBridge(workspace, makeFakeSpawn(() => () => undefined).spawnFn, {
      runCompiler: compiler.runCompiler
    })
    const exePath = await bridge.ensureHelper()
    assert.equal(exePath, expectedExe)
    assert.equal(fs.existsSync(expectedExe), true)
    assert.equal(compiler.calls.length, 1)
    const args = compiler.calls[0].args
    assert.equal(args.includes('/target:winexe'), true)
    assert.equal(args.includes('/optimize+'), true)
    assert.equal(args.some((entry) => entry.includes('UIAutomationClient.dll')), true)
    assert.equal(args.some((entry) => entry.includes('UIAutomationTypes.dll')), true)
    assert.equal(args.some((entry) => entry.includes('WindowsBase.dll')), true)
    assert.equal(args[args.length - 1], workspace.sourcePath)
    assert.equal(compiler.calls[0].options.windowsHide, true)
    assert.equal(fs.existsSync(stale), false)

    const reuseBridge = makeBridge(workspace, makeFakeSpawn(() => () => undefined).spawnFn, {
      runCompiler: compiler.runCompiler
    })
    assert.equal(await reuseBridge.ensureHelper(), expectedExe)
    assert.equal(compiler.calls.length, 1)

    fs.writeFileSync(workspace.sourcePath, '// fake helper source v2\n', 'utf8')
    const hash2 = helperSourceHash('// fake helper source v2\n')
    assert.notEqual(hash1, hash2)
    const expectedExe2 = path.join(workspace.helperDir, `${HELPER_FILE_PREFIX}${hash2}.exe`)
    const rebuildBridge = makeBridge(workspace, makeFakeSpawn(() => () => undefined).spawnFn, {
      runCompiler: compiler.runCompiler
    })
    assert.equal(await rebuildBridge.ensureHelper(), expectedExe2)
    assert.equal(compiler.calls.length, 2)
    assert.equal(fs.existsSync(expectedExe2), true)
    assert.equal(fs.existsSync(expectedExe), false)

    const compileArgs = buildCompileArgs('C:\\x\\helper.cs', 'C:\\x\\out.exe', 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe')
    assert.equal(compileArgs.includes('/target:winexe'), true)
    assert.equal(compileArgs.includes('/optimize+'), true)
  } finally {
    workspace.cleanup()
  }
})

test('helper binary reports missing compiler and compile failures as unavailable', async () => {
  const workspace = tempWorkspace()
  try {
    const noCompiler = makeBridge(workspace, makeFakeSpawn(() => () => undefined).spawnFn, {
      cscPath: null
    })
    assert.equal(await noCompiler.ensureHelper(), null)
    assert.equal(fs.existsSync(path.join(workspace.helperDir, `${HELPER_FILE_PREFIX}${helperSourceHash(NOW_SOURCE)}.exe`)), false)

    let calls = 0
    const failingRun: CompileRunner = async () => {
      calls += 1
      const outcome: CompileOutcome = { ok: false, code: 1, stdout: '', stderr: 'error CS0001' }
      return outcome
    }
    const failing = makeBridge(workspace, makeFakeSpawn(() => () => undefined).spawnFn, {
      runCompiler: failingRun
    })
    assert.equal(await failing.ensureHelper(), null)
    assert.equal(calls, 1)
    assert.deepEqual(
      fs.readdirSync(workspace.helperDir).filter((name) => name.endsWith('.tmp')),
      []
    )
  } finally {
    workspace.cleanup()
  }
})

test('bridge is disabled on non-windows platforms without touching compiler or spawn', async () => {
  const workspace = tempWorkspace()
  try {
    const fake = makeFakeSpawn(() => () => undefined)
    let compiles = 0
    const bridge = new TabFocusBridge({
      platform: 'darwin',
      env: { LOCALAPPDATA: workspace.root },
      sourcePath: workspace.sourcePath,
      helperDir: workspace.helperDir,
      cscPath: 'C:\\fake\\csc.exe',
      spawn: fake.spawnFn,
      runCompiler: async () => {
        compiles += 1
        return { ok: true, code: 0, stdout: '', stderr: '' }
      }
    })
    assert.equal(bridge.supported, false)
    assert.equal(await bridge.ensureHelper(), null)
    assert.equal(await bridge.ping(), false)
    assert.equal(await bridge.listTabs(), null)
    assert.equal(await bridge.focusTab({ title: 'x', isHome: false }), null)
    assert.equal(compiles, 0)
    assert.equal(fake.files.length, 0)
    bridge.dispose()
    assert.equal(createTabFocusBridge({ platform: 'linux' }), null)
    assert.notEqual(createTabFocusBridge({ platform: 'win32', helperDir: workspace.helperDir }), null)
  } finally {
    workspace.cleanup()
  }
})

test('bridge runs JSON-lines protocol for ping, list_tabs and focus_tab with safe Unicode', async () => {
  const workspace = tempWorkspace()
  try {
    const exePath = precompileStub(workspace)
    const specialTitle = '报告 "A" \\ 🚀'
    const fake = makeFakeSpawn(() => (line, child) => {
      const id = line.id
      if (line.action === 'ping') {
        child.respond({ id, ok: true, pong: true, version: 1 })
        return
      }
      if (line.action === 'list_tabs') {
        child.respond({
          id,
          ok: true,
          source: 'tab-group',
          tabs: [
            { name: '主聊天, 主聊天：Alpha', closeName: '' },
            { name: `工作中 ${specialTitle} 关闭选项卡 ${specialTitle}`, closeName: `关闭选项卡 ${specialTitle}`, offscreen: true },
            { name: 'Browser 关闭选项卡 某网页', closeName: '关闭选项卡 某网页' }
          ]
        })
        return
      }
      if (line.action === 'focus_tab') {
        child.respondRaw('this-is-not-json\n')
        child.respond({
          id,
          ok: true,
          matched: true,
          invoked: true,
          duplicateCount: 2,
          title: line.title,
          isHome: line.isHome,
          matchKind: 'exact',
          source: 'tab-group'
        })
      }
    })
    const bridge = makeBridge(workspace, fake.spawnFn, { requestOverheadMs: 200 })
    assert.equal(await bridge.ping(), true)
    const listed = await bridge.listTabs()
    assert.equal(listed?.ok, true)
    assert.deepEqual(
      listed?.tabs.map((tab) => `${tab.isHome ? 'home' : 'side'}:${tab.title}`),
      ['home:主聊天', `side:${specialTitle}`]
    )
    const focused = await bridge.focusTab({
      title: specialTitle,
      isHome: false,
      timeoutMs: 123,
      excludeTitles: ['旧标签'],
      fresh: true
    })
    assert.deepEqual(focused, {
      ok: true,
      matched: true,
      invoked: true,
      duplicateCount: 2,
      title: specialTitle,
      isHome: false,
      matchKind: 'exact',
      source: 'tab-group'
    })
    assert.equal(fake.files.length, 1)
    assert.equal(fake.files[0], exePath)
    assert.equal(fake.options[0].windowsHide, true)
    assert.deepEqual(fake.options[0].stdio, ['pipe', 'pipe', 'pipe'])
    const sent = fake.children[0].received
    assert.equal(sent.length, 3)
    assert.equal(sent[0].action, 'ping')
    assert.equal(sent[1].action, 'list_tabs')
    assert.equal(sent[2].action, 'focus_tab')
    assert.equal(sent[2].title, specialTitle)
    assert.equal(sent[2].isHome, false)
    assert.equal(sent[2].timeoutMs, 123)
    assert.deepEqual(sent[2].excludeTitles, ['旧标签'])
    assert.equal(sent[2].fresh, true)
    assert.equal(typeof sent[0].id, 'string')
    bridge.dispose()
    await delay(30)
    assert.equal(fake.children[0].stdinFinished, true)
  } finally {
    workspace.cleanup()
  }
})

test('bridge closes stdin on dispose and unregisters process exit hooks', async () => {
  const workspace = tempWorkspace()
  try {
    precompileStub(workspace)
    const beforeExitCount = process.listenerCount('beforeExit')
    const exitCount = process.listenerCount('exit')
    const fake = makeFakeSpawn(() => (line, child) => {
      child.respond({ id: line.id, ok: true, pong: true })
    })
    const bridge = makeBridge(workspace, fake.spawnFn)
    assert.equal(await bridge.ping(), true)
    assert.equal(process.listenerCount('beforeExit'), beforeExitCount + 1)
    assert.equal(process.listenerCount('exit'), exitCount + 1)
    bridge.dispose()
    await delay(20)
    assert.equal(process.listenerCount('beforeExit'), beforeExitCount)
    assert.equal(process.listenerCount('exit'), exitCount)
    assert.equal(fake.children[0].stdinFinished, true)
    assert.equal(await bridge.ping(), false)
    assert.equal(fake.files.length, 1)
  } finally {
    workspace.cleanup()
  }
})

test('bridge enforces request timeouts and kills a hung helper for respawn', async () => {
  const workspace = tempWorkspace()
  try {
    precompileStub(workspace)
    let respondToPing = true
    const fake = makeFakeSpawn((index) => (line, child) => {
      if (line.action === 'ping') {
        if (respondToPing) child.respond({ id: line.id, ok: true, pong: true })
        return
      }
      if (line.action === 'focus_tab') {
        if (index > 0) child.respond({ id: line.id, ok: true, matched: true, invoked: true, duplicateCount: 1, title: line.title, isHome: false })
      }
    })
    const bridge = makeBridge(workspace, fake.spawnFn, { requestOverheadMs: 10 })
    const startedAt = Date.now()
    const timedOut = await bridge.focusTab({ title: '计时', isHome: false, timeoutMs: 0 })
    const elapsed = Date.now() - startedAt
    assert.equal(timedOut, null)
    assert.equal(elapsed < 600, true, `timeout took ${elapsed}ms`)
    assert.equal(fake.children[0].killed, true)

    const recovered = await bridge.focusTab({ title: '重试', isHome: false, timeoutMs: 100 })
    assert.equal(recovered?.ok, true)
    assert.equal(fake.children.length, 2)
    respondToPing = false
    bridge.dispose()
  } finally {
    workspace.cleanup()
  }
})

test('bridge automatically respawns once after an abnormal exit', async () => {
  const workspace = tempWorkspace()
  try {
    precompileStub(workspace)
    const fake = makeFakeSpawn((index) => (line, child) => {
      if (line.action === 'ping') {
        child.respond({ id: line.id, ok: true, pong: true })
        return
      }
      if (index === 0) {
        child.emitExit(1)
        return
      }
      if (line.action === 'focus_tab') {
        child.respond({ id: line.id, ok: true, matched: true, invoked: true, duplicateCount: 1, title: line.title, isHome: false })
      }
    })
    const bridge = makeBridge(workspace, fake.spawnFn)
    assert.equal(await bridge.ping(), true)
    const focused = await bridge.focusTab({ title: '恢复', isHome: false, timeoutMs: 50 })
    assert.equal(focused?.ok, true)
    assert.equal(fake.children.length, 2)
    assert.equal(fake.files[0], fake.files[1])

    const alwaysCrash = makeFakeSpawn(() => (line, child) => {
      if (line.action === 'ping') {
        child.respond({ id: line.id, ok: true, pong: true })
        return
      }
      child.emitExit(2)
    })
    const crashing = makeBridge(workspace, alwaysCrash.spawnFn)
    assert.equal(await crashing.ping(), true)
    const failed = await crashing.focusTab({ title: '崩溃', isHome: false, timeoutMs: 50 })
    assert.equal(failed, null)
    assert.equal(alwaysCrash.children.length, 2)
    crashing.dispose()
    bridge.dispose()
  } finally {
    workspace.cleanup()
  }
})

function runProcess(
  file: string,
  args: readonly string[],
  timeoutMs = 20_000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, [...args], { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
      const code =
        !error
          ? 0
          : typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : null
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

const RULES_HARNESS_SOURCE = `
using System;
using System.Collections.Generic;
using QuietHub.TabFocus;

namespace RulesHarness
{
    public static class Entry
    {
        private static void EmitNormalize(string input)
        {
            Console.WriteLine("{\\"kind\\":\\"normalize\\",\\"input\\":" + Json.Quote(input) + ",\\"output\\":" + Json.Quote(TabRules.NormalizeTabTitle(input)) + "}");
        }
        private static void EmitClassify(string name, string closeName)
        {
            TabInfo info = TabRules.Classify(name, closeName, false);
            Console.WriteLine("{\\"kind\\":\\"classify\\",\\"name\\":" + Json.Quote(name) + ",\\"closeName\\":" + Json.Quote(closeName) + ",\\"isHome\\":" + (info.IsHome ? "true" : "false") + ",\\"isBrowser\\":" + (info.IsBrowser ? "true" : "false") + ",\\"title\\":" + Json.Quote(info.Title) + ",\\"normalized\\":" + Json.Quote(info.NormalizedTitle) + "}");
        }
        private static void EmitBool(string label, bool value)
        {
            Console.WriteLine("{\\"kind\\":\\"bool\\",\\"label\\":" + Json.Quote(label) + ",\\"value\\":" + (value ? "true" : "false") + "}");
        }
        private static void EmitSelect(string label, List<TabInfo> tabs, string title, bool isHome, List<string> excludes)
        {
            int duplicateCount;
            string matchKind;
            TabInfo match = TabRules.SelectMatch(tabs, title, isHome, excludes, out duplicateCount, out matchKind);
            string matched = match == null ? "null" : "{\\"title\\":" + Json.Quote(match.Title) + ",\\"isHome\\":" + (match.IsHome ? "true" : "false") + "}";
            Console.WriteLine("{\\"kind\\":\\"select\\",\\"label\\":" + Json.Quote(label) + ",\\"duplicateCount\\":" + duplicateCount + ",\\"matchKind\\":" + Json.Quote(matchKind ?? "") + ",\\"match\\":" + matched + "}");
        }
        public static int Main()
        {
            Console.OutputEncoding = new System.Text.UTF8Encoding(false);
            EmitNormalize("工作中 修复登录");
            EmitNormalize("需要你 等待确认");
            EmitNormalize("已完成 发布 关闭选项卡 发布");
            EmitNormalize("Working Fix login");
            EmitNormalize("普通标题, 含逗号");
            EmitClassify("主聊天, 主聊天：Alpha", "");
            EmitClassify("Home, Home：Beta", "");
            EmitClassify("修复登录, 支线聊天：Alpha", "关闭选项卡 修复登录");
            EmitClassify("工作中 长任务 🚀 关闭选项卡 长任务 🚀", "关闭选项卡 长任务 🚀");
            EmitClassify("Working Fix bug, Side chat: Alpha", "Close tab Fix bug");
            EmitClassify("Browser 关闭选项卡 某网页", "关闭选项卡 某网页");
            EmitClassify("某网页, Browser 关闭选项卡 某网页", "Browser 关闭选项卡 某网页");
            EmitBool("closeZh", TabRules.IsCloseButtonName("关闭选项卡 误入"));
            EmitBool("closeEn", TabRules.IsCloseButtonName("Close tab Fix"));
            EmitBool("notClose", TabRules.IsCloseButtonName("修复登录"));

            List<TabInfo> tabs = new List<TabInfo>();
            tabs.Add(TabRules.Classify("主聊天, 主聊天：Alpha", "", false));
            tabs.Add(TabRules.Classify("修复登录, 支线聊天：Alpha", "关闭选项卡 修复登录", false));
            tabs.Add(TabRules.Classify("修复登录页, 支线聊天：Alpha", "关闭选项卡 修复登录页", false));
            tabs.Add(TabRules.Classify("工作中 报告 关闭选项卡 工作中 报告", "关闭选项卡 工作中 报告", false));
            tabs.Add(TabRules.Classify("日常, 支线聊天：Alpha", "关闭选项卡 日常", false));
            tabs.Add(TabRules.Classify("日常 2, 支线聊天：Alpha", "关闭选项卡 日常", false));
            EmitSelect("exact", tabs, "修复登录", false, new List<string>());
            EmitSelect("exactPage", tabs, "修复登录页", false, new List<string>());
            EmitSelect("fuzzyMiss", tabs, "修复", false, new List<string>());
            EmitSelect("normalizedStatus", tabs, "报告", false, new List<string>());
            EmitSelect("exactPriority", tabs, "工作中 报告", false, new List<string>());
            EmitSelect("duplicate", tabs, "日常", false, new List<string>());
            EmitSelect("exclude", tabs, "日常", false, new List<string>(new string[] { "日常" }));
            EmitSelect("home", tabs, "Home", true, new List<string>());
            return 0;
        }
    }
}
`

test('real C# helper compiles cleanly, matches TS title rules and answers ping/list_tabs', async () => {
  if (process.platform !== 'win32') return
  const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  if (!fs.existsSync(cscPath)) return
  const sourcePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'native',
    'tab-focus-helper.cs'
  )
  if (!fs.existsSync(sourcePath)) return
  const baseDir = path.join(os.tmpdir(), HELPER_CACHE_DIR_NAME)
  fs.mkdirSync(baseDir, { recursive: true })
  const workDir = fs.mkdtempSync(path.join(baseDir, 'selftest-'))
  try {
    const exePath = path.join(workDir, 'tab-focus-helper-test.exe')
    const compileArgs = buildCompileArgs(sourcePath, exePath, cscPath)
    const compiled = await runProcess(cscPath, compileArgs)
    assert.equal(compiled.code, 0, `csc failed: ${compiled.stdout}\n${compiled.stderr}`)
    assert.equal(compiled.stdout.trim(), '', `csc stdout not clean: ${compiled.stdout}`)
    assert.equal(compiled.stderr.trim(), '', `csc stderr not clean: ${compiled.stderr}`)
    assert.equal(fs.existsSync(exePath), true)

    const harnessPath = path.join(workDir, 'rules-harness.cs')
    fs.writeFileSync(harnessPath, RULES_HARNESS_SOURCE, 'utf8')
    const harnessExe = path.join(workDir, 'rules-harness.exe')
    const wpfDir = path.join(path.dirname(cscPath), 'WPF')
    const harnessArgs = [
      '/nologo',
      '/target:exe',
      '/main:RulesHarness.Entry',
      `/out:${harnessExe}`,
      `/r:${path.join(wpfDir, 'UIAutomationClient.dll')}`,
      `/r:${path.join(wpfDir, 'UIAutomationTypes.dll')}`,
      `/r:${path.join(wpfDir, 'WindowsBase.dll')}`,
      sourcePath,
      harnessPath
    ]
    const harnessCompiled = await runProcess(cscPath, harnessArgs)
    assert.equal(harnessCompiled.code, 0, `harness compile failed: ${harnessCompiled.stdout}\n${harnessCompiled.stderr}`)
    const harness = await runProcess(harnessExe, [])
    assert.equal(harness.code, 0, `harness failed: ${harness.stderr}`)
    const records = harness.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    assert.equal(records.length > 20, true)

    const harnessTabsRaw = [
      { name: '主聊天, 主聊天：Alpha', closeName: '' },
      { name: '修复登录, 支线聊天：Alpha', closeName: '关闭选项卡 修复登录' },
      { name: '修复登录页, 支线聊天：Alpha', closeName: '关闭选项卡 修复登录页' },
      { name: '工作中 报告 关闭选项卡 工作中 报告', closeName: '关闭选项卡 工作中 报告' },
      { name: '日常, 支线聊天：Alpha', closeName: '关闭选项卡 日常' },
      { name: '日常 2, 支线聊天：Alpha', closeName: '关闭选项卡 日常' }
    ]
    const tsTabs = parseTabCandidates(harnessTabsRaw) as TabCandidate[]
    const selectQueries: Record<string, { title: string; isHome: boolean; excludeTitles?: string[] }> = {
      exact: { title: '修复登录', isHome: false },
      exactPage: { title: '修复登录页', isHome: false },
      fuzzyMiss: { title: '修复', isHome: false },
      normalizedStatus: { title: '报告', isHome: false },
      exactPriority: { title: '工作中 报告', isHome: false },
      duplicate: { title: '日常', isHome: false },
      exclude: { title: '日常', isHome: false, excludeTitles: ['日常'] },
      home: { title: 'Home', isHome: true }
    }
    for (const record of records) {
      if (record.kind === 'normalize') {
        assert.equal(record.output, normalizeTabTitle(String(record.input)), `normalize ${String(record.input)}`)
      } else if (record.kind === 'classify') {
        const name = String(record.name)
        const closeName = String(record.closeName)
        const raw = { name, closeName }
        const classified = classifyTabNode(raw)
        if (record.isBrowser === true) {
          assert.equal(classified, null, `browser ${name}`)
          assert.equal(isBrowserTabName(name) || isBrowserTabName(closeName), true, `browser detected ${name}`)
        } else {
          assert.notEqual(classified, null, `classified ${name}`)
          assert.equal(record.isHome, classified!.isHome, `isHome ${name}`)
          assert.equal(record.title, classified!.title, `title ${name}`)
          assert.equal(record.normalized, classified!.normalizedTitle, `normalized ${name}`)
        }
      } else if (record.kind === 'bool') {
        const label = String(record.label)
        if (label === 'closeZh') assert.equal(record.value, isCloseButtonName('关闭选项卡 误入'))
        if (label === 'closeEn') assert.equal(record.value, isCloseButtonName('Close tab Fix'))
        if (label === 'notClose') assert.equal(record.value, isCloseButtonName('修复登录'))
      } else if (record.kind === 'select') {
        const label = String(record.label)
        const query = selectQueries[label]
        assert.notEqual(query, undefined, `unknown select label ${label}`)
        const tsResult = selectMatchingTab(tsTabs, query)
        assert.equal(record.duplicateCount, tsResult.duplicateCount, `duplicateCount ${label}`)
        assert.equal(record.matchKind, tsResult.matchKind, `matchKind ${label}`)
        const csMatch = record.match as { title: string; isHome: boolean } | null
        if (!tsResult.match) {
          assert.equal(csMatch, null, `match ${label}`)
        } else {
          assert.deepEqual(csMatch, { title: tsResult.match.title, isHome: tsResult.match.isHome }, `match ${label}`)
        }
      }
    }

    const child = spawn(exePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    try {
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      const lines: string[] = []
      let stderrText = ''
      let buffer = ''
      child.stdout.on('data', (chunk: unknown) => {
        buffer += String(chunk)
        let newline = buffer.indexOf('\n')
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf('\n')
          if (line) lines.push(line)
        }
      })
      child.stderr.on('data', (chunk: unknown) => {
        stderrText += String(chunk)
      })
      const exited = new Promise<number | null>((resolve) => {
        child.on('exit', (code: number | null) => resolve(code))
      })
      child.stdin.write(`${JSON.stringify({ id: 'p1', action: 'ping' })}\n`)
      child.stdin.write(`${JSON.stringify({ id: 'l1', action: 'list_tabs' })}\n`)
      const waitStart = Date.now()
      while (lines.length < 2 && Date.now() - waitStart < 8000) await delay(20)
      assert.equal(lines.length >= 2, true, `helper produced ${lines.length} lines`)
      const ping = JSON.parse(lines[0]) as Record<string, unknown>
      const listed = JSON.parse(lines[1]) as Record<string, unknown>
      assert.equal(ping.id, 'p1')
      assert.equal(ping.ok, true)
      assert.equal(ping.pong, true)
      assert.equal(listed.id, 'l1')
      assert.equal(typeof listed.ok, 'boolean')
      if (listed.ok === true) assert.equal(Array.isArray(listed.tabs), true)
      child.stdin.end()
      const exitCode = await Promise.race([exited, delay(3000).then(() => 'timeout' as const)])
      assert.equal(exitCode, 0)
      assert.equal(stderrText.trim(), '')
    } finally {
      if (child.exitCode === null) {
        try {
          child.kill()
        } catch {
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('resolveHelperDir prefers Orca plugin data/cache env dirs and avoids LOCALAPPDATA quiet-hub', () => {
  const withCache = resolveHelperDir({
    ORCA_PLUGIN_CACHE_DIR: 'C:\\orca-plugin-cache',
    LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local'
  })
  assert.equal(withCache, path.join('C:\\orca-plugin-cache', HELPER_DIR_NAME))

  const withData = resolveHelperDir({
    ORCA_PLUGIN_DATA_DIR: 'C:\\orca-plugin-data',
    LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local'
  })
  assert.equal(withData, path.join('C:\\orca-plugin-data', HELPER_DIR_NAME))

  const fallback = resolveHelperDir({
    LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local'
  })
  assert.equal(fallback, path.join(os.tmpdir(), HELPER_CACHE_DIR_NAME))
  assert.equal(fallback.toLowerCase().includes(path.join('AppData', 'Local', 'quiet-hub').toLowerCase()), false)
})

test('disableAndCleanup stops running helper and removes compiled executables in current and legacy dirs', async () => {
  const workspace = tempWorkspace()
  const legacyBase = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-legacy-localappdata-'))
  try {
    const legacyDir = path.join(legacyBase, HELPER_DIR_NAME)
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacyExe = path.join(legacyDir, `${HELPER_FILE_PREFIX}abcdef012345.exe`)
    const unrelatedLegacy = path.join(legacyDir, 'keep-me.txt')
    fs.writeFileSync(legacyExe, 'legacy-exe', 'utf8')
    fs.writeFileSync(unrelatedLegacy, 'keep', 'utf8')

    const compiler = makeFakeCompiler()
    const fake = makeFakeSpawn(() => (line, child) => {
      if (line.action === 'ping') child.respond({ id: line.id, ok: true, pong: true })
    })
    const bridge = makeBridge(workspace, fake.spawnFn, {
      env: { LOCALAPPDATA: legacyBase, SystemRoot: 'C:\\Windows' },
      runCompiler: compiler.runCompiler
    })
    const unrelatedCurrent = path.join(workspace.helperDir, 'notes.txt')
    fs.writeFileSync(unrelatedCurrent, 'keep', 'utf8')

    assert.equal(await bridge.ping(), true)
    assert.equal(compiler.calls.length, 1)
    assert.equal(fake.children.length, 1)
    const exeName = `${HELPER_FILE_PREFIX}${helperSourceHash(NOW_SOURCE)}.exe`
    const compiledExe = path.join(workspace.helperDir, exeName)
    assert.equal(fs.existsSync(compiledExe), true)

    await bridge.disableAndCleanup()
    assert.equal(fake.children[0].killed, true)
    assert.equal(fs.existsSync(compiledExe), false)
    assert.equal(fs.existsSync(legacyExe), false)
    assert.equal(fs.existsSync(unrelatedCurrent), true)
    assert.equal(fs.existsSync(unrelatedLegacy), true)
    assert.equal(await bridge.ping(), false)
    assert.equal(compiler.calls.length, 1)

    assert.equal(
      cleanupCompiledHelpers({
        env: { LOCALAPPDATA: legacyBase },
        helperDir: path.join(workspace.root, 'non-existent-dir')
      }),
      0
    )
  } finally {
    workspace.cleanup()
    fs.rmSync(legacyBase, { recursive: true, force: true })
  }
})
