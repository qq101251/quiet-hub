import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { parseRemotePayload, type RemoteIndexData } from './remote.ts'
import {
  LAN_CACHE_CONTROL,
  LAN_INDEX_PATH,
  LAN_MAX_INLINE_AVATAR_BYTES,
  buildLanIndexData,
  clearRemoteLanIndexCache,
  createLanIndexHandler,
  isAllowedLanAddress,
  isAllowedLanEndpoint,
  loadLanConfig,
  parseLanConfig,
  readRemoteLanIndex,
  startLanIndexServer,
  verifyBearerToken,
  type LanClientConfig
} from './lan-sync.ts'

const TEST_TOKEN = 'fictional-lan-token-0123456789abcdef'

function makeIndexData(): RemoteIndexData {
  return {
    origins: {
      's-1': {
        origin: 'human_joined',
        updatedAt: 1234,
        title: 'Home',
        state: 'open',
        bot: 'Alpha',
        workspaceId: 'folder:alpha'
      },
      's-2': {
        origin: 'bot_mail',
        updatedAt: 1000,
        title: '虚构邮件',
        state: null,
        bot: 'Beta',
        workspaceId: null
      }
    },
    botAvatars: {
      Alpha: 'mascot:C4',
      Beta: 'data:image/png;base64,QQ=='
    },
    hasNeedsYouItems: true,
    needsYouItems: [
      {
        number: 7,
        bot: 'Alpha',
        chatId: 's-1',
        chatTitle: 'Home',
        title: '虚构事项',
        comment: '虚构评论',
        question: '选哪个虚构方案？',
        options: [{ label: '方案甲', detail: '说明甲', recommended: true }],
        eventId: 'e7',
        version: 2,
        lastActivityAt: 1100
      }
    ]
  }
}

interface CapturedResponse {
  status: number
  headers: Record<string, string>
  body: string
}

function makeFakeReq(options: {
  method?: string
  url?: string
  authorization?: string
  remoteAddress?: string
}): http.IncomingMessage {
  return {
    method: options.method ?? 'GET',
    url: options.url ?? LAN_INDEX_PATH,
    headers: options.authorization === undefined ? {} : { authorization: options.authorization },
    socket: { remoteAddress: options.remoteAddress }
  } as unknown as http.IncomingMessage
}

function makeFakeRes(): { res: http.ServerResponse; captured: CapturedResponse } {
  const captured: CapturedResponse = { status: 0, headers: {}, body: '' }
  const res = {
    writableEnded: false,
    writeHead(status: number, headers: Record<string, string>) {
      captured.status = status
      captured.headers = headers
    },
    end(body?: string) {
      captured.body = body ?? ''
    }
  } as unknown as http.ServerResponse
  return { res, captured }
}

async function expectFetchRejected(url: string): Promise<void> {
  let lastError: unknown = null
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${TEST_TOKEN}` }
      })
      await response.arrayBuffer()
      lastError = new Error(`unexpected HTTP ${response.status}`)
    } catch {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw lastError ?? new Error('fetch did not fail')
}

test('allows only loopback, RFC1918 and Tailscale addresses', () => {
  const allowed = [
    '127.0.0.1',
    '127.0.0.255',
    '::1',
    '::ffff:127.0.0.1',
    '10.0.0.1',
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.1.10',
    '100.64.0.1',
    '100.64.1.2',
    '100.127.255.254',
    '::ffff:192.168.1.10',
    '::ffff:100.64.1.2'
  ]
  for (const address of allowed) {
    assert.equal(isAllowedLanAddress(address), true, address)
  }
  const denied = [
    '',
    '8.8.8.8',
    '1.1.1.1',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '192.169.0.1',
    '11.0.0.1',
    '::ffff:8.8.8.8',
    '2001:db8::1',
    '::2',
    'localhost',
    'not-an-ip',
    null,
    undefined
  ]
  for (const address of denied) {
    assert.equal(isAllowedLanAddress(address), false, String(address))
  }
})

test('verifies bearer tokens with the exact prefix and timing-safe equality', () => {
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN}`, TEST_TOKEN), true)
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN}x`, TEST_TOKEN), false)
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN.slice(0, -1)}`, TEST_TOKEN), false)
  assert.equal(verifyBearerToken('Bearer wrong-token-of-same-length-000000', TEST_TOKEN), false)
  assert.equal(verifyBearerToken(TEST_TOKEN, TEST_TOKEN), false)
  assert.equal(verifyBearerToken(`bearer ${TEST_TOKEN}`, TEST_TOKEN), false)
  assert.equal(verifyBearerToken(`Bearer  ${TEST_TOKEN}`, TEST_TOKEN), false)
  assert.equal(verifyBearerToken(undefined, TEST_TOKEN), false)
  assert.equal(verifyBearerToken(null, TEST_TOKEN), false)
  assert.equal(verifyBearerToken(`Bearer ${TEST_TOKEN}`, ''), false)
})

test('rejects public endpoints and invalid LAN config shapes', async () => {
  const allowedEndpoints = [
    'http://127.0.0.1:13495/v1/index',
    'http://localhost:13495/v1/index',
    'http://[::1]:13495/v1/index',
    'http://100.64.1.2:13495/v1/index',
    'http://192.168.1.10:13495/v1/index',
    'http://10.0.0.2:13495/v1/index',
    'http://172.16.0.1/v1/index'
  ]
  for (const endpoint of allowedEndpoints) {
    assert.equal(isAllowedLanEndpoint(endpoint), true, endpoint)
  }
  const deniedEndpoints: unknown[] = [
    'https://100.64.1.2:13495/v1/index',
    'http://8.8.8.8/v1/index',
    'http://example.com/v1/index',
    'http://192.168.1.10.evil.com/v1/index',
    'http://user:pass@127.0.0.1/v1/index',
    'ftp://127.0.0.1/v1/index',
    'not-a-url',
    '',
    null,
    undefined,
    123
  ]
  for (const endpoint of deniedEndpoints) {
    assert.equal(isAllowedLanEndpoint(endpoint), false, String(endpoint))
  }

  assert.deepEqual(parseLanConfig({ mode: 'server', port: 13495, token: TEST_TOKEN }), {
    mode: 'server',
    bind: '127.0.0.1',
    port: 13495,
    token: TEST_TOKEN
  })
  assert.deepEqual(parseLanConfig({ mode: 'server', bind: '   ', port: 13495, token: TEST_TOKEN }), {
    mode: 'server',
    bind: '127.0.0.1',
    port: 13495,
    token: TEST_TOKEN
  })
  assert.deepEqual(parseLanConfig({ mode: 'server', bind: '100.64.1.2', port: 13495, token: TEST_TOKEN }), {
    mode: 'server',
    bind: '100.64.1.2',
    port: 13495,
    token: TEST_TOKEN
  })
  assert.deepEqual(parseLanConfig({ mode: 'server', bind: '0.0.0.0', port: 13495, token: TEST_TOKEN }), {
    mode: 'server',
    bind: '0.0.0.0',
    port: 13495,
    token: TEST_TOKEN
  })
  assert.deepEqual(
    parseLanConfig({
      mode: 'client',
      endpoints: ['http://100.64.1.2:13495/v1/index', 'http://8.8.8.8/v1/index'],
      token: TEST_TOKEN
    }),
    {
      mode: 'client',
      endpoints: ['http://100.64.1.2:13495/v1/index'],
      token: TEST_TOKEN
    }
  )
  assert.equal(parseLanConfig({ mode: 'client', endpoints: ['http://8.8.8.8/v1/index'], token: TEST_TOKEN }), null)
  assert.equal(parseLanConfig({ mode: 'server', bind: '0.0.0.0', port: 13495, token: 'short' }), null)
  assert.equal(parseLanConfig({ mode: 'server', bind: '0.0.0.0', port: 70000, token: TEST_TOKEN }), null)
  assert.equal(parseLanConfig({ mode: 'client', endpoints: 'http://127.0.0.1/v1/index', token: TEST_TOKEN }), null)
  assert.equal(parseLanConfig({ mode: 'other', token: TEST_TOKEN }), null)
  assert.equal(parseLanConfig(null), null)

  const invalid = await readRemoteLanIndex(
    { mode: 'client', endpoints: ['http://8.8.8.8/v1/index'], token: TEST_TOKEN },
    { cache: false }
  )
  assert.equal(invalid.ok, false)
  if (!invalid.ok) assert.equal(invalid.code, 'invalid_host')
})

test('loads LAN config from MY_HUB_LAN_CONFIG and stays silent when missing or invalid', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-lan-config-'))
  try {
    const validServer = path.join(root, 'server.json')
    fs.writeFileSync(
      validServer,
      JSON.stringify({ mode: 'server', bind: '0.0.0.0', port: 13495, token: TEST_TOKEN })
    )
    const serverConfig = loadLanConfig({ MY_HUB_LAN_CONFIG: validServer })
    assert.equal(serverConfig?.mode, 'server')
    if (serverConfig?.mode === 'server') {
      assert.equal(serverConfig.bind, '0.0.0.0')
      assert.equal(serverConfig.port, 13495)
      assert.equal(serverConfig.token, TEST_TOKEN)
    }

    const validClient = path.join(root, 'client.json')
    fs.writeFileSync(
      validClient,
      JSON.stringify({
        mode: 'client',
        endpoints: [
          'http://100.64.1.2:13495/v1/index',
          'http://192.168.1.10:13495/v1/index'
        ],
        token: TEST_TOKEN
      })
    )
    const clientConfig = loadLanConfig({ MY_HUB_LAN_CONFIG: validClient })
    assert.equal(clientConfig?.mode, 'client')
    if (clientConfig?.mode === 'client') {
      assert.deepEqual(clientConfig.endpoints, [
        'http://100.64.1.2:13495/v1/index',
        'http://192.168.1.10:13495/v1/index'
      ])
    }

    assert.equal(loadLanConfig({ MY_HUB_LAN_CONFIG: path.join(root, 'missing.json') }), null)
    const badJson = path.join(root, 'bad.json')
    fs.writeFileSync(badJson, '{not json')
    assert.equal(loadLanConfig({ MY_HUB_LAN_CONFIG: badJson }), null)
    const badShape = path.join(root, 'bad-shape.json')
    fs.writeFileSync(
      badShape,
      JSON.stringify({
        mode: 'client',
        endpoints: ['http://8.8.8.8/v1/index'],
        token: TEST_TOKEN
      })
    )
    assert.equal(loadLanConfig({ MY_HUB_LAN_CONFIG: badShape }), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('maps handler access, auth, path and method failures to 403/401/404/405 with cache headers', async () => {
  const handler = createLanIndexHandler({
    token: TEST_TOKEN,
    getIndex: () => makeIndexData()
  })
  const cases: Array<{
    name: string
    req: http.IncomingMessage
    status: number
  }> = [
    {
      name: 'public ip',
      req: makeFakeReq({ remoteAddress: '8.8.8.8', authorization: `Bearer ${TEST_TOKEN}` }),
      status: 403
    },
    {
      name: 'missing token',
      req: makeFakeReq({ remoteAddress: '127.0.0.1' }),
      status: 401
    },
    {
      name: 'wrong token',
      req: makeFakeReq({
        remoteAddress: '100.64.1.2',
        authorization: 'Bearer wrong-token-of-same-length-000000'
      }),
      status: 401
    },
    {
      name: 'unknown path',
      req: makeFakeReq({
        remoteAddress: '127.0.0.1',
        authorization: `Bearer ${TEST_TOKEN}`,
        url: '/v1/other'
      }),
      status: 404
    },
    {
      name: 'post method',
      req: makeFakeReq({
        remoteAddress: '127.0.0.1',
        authorization: `Bearer ${TEST_TOKEN}`,
        method: 'POST'
      }),
      status: 405
    },
    {
      name: 'delete method',
      req: makeFakeReq({
        remoteAddress: '127.0.0.1',
        authorization: `Bearer ${TEST_TOKEN}`,
        method: 'DELETE'
      }),
      status: 405
    }
  ]
  for (const entry of cases) {
    const { res, captured } = makeFakeRes()
    await handler(entry.req, res)
    assert.equal(captured.status, entry.status, entry.name)
    assert.equal(captured.headers['Cache-Control'], LAN_CACHE_CONTROL, entry.name)
  }

  const allowed = makeFakeRes()
  await handler(
    makeFakeReq({
      remoteAddress: '::ffff:127.0.0.1',
      authorization: `Bearer ${TEST_TOKEN}`
    }),
    allowed.res
  )
  assert.equal(allowed.captured.status, 200)
  assert.equal(allowed.captured.headers['Cache-Control'], LAN_CACHE_CONTROL)
  const payload = JSON.parse(allowed.captured.body) as Record<string, unknown>
  assert.deepEqual(Object.keys(payload).sort(), [
    'botAvatars',
    'hasNeedsYouItems',
    'needsYouItems',
    'ok',
    'origins'
  ])
  assert.equal(payload.ok, true)
  assert.equal(payload.hasNeedsYouItems, true)
})

test('builds a compact read-only index with mascot codes and small inline uploads only', () => {
  const smallPng = Buffer.alloc(1024, 1)
  const largePng = Buffer.alloc(LAN_MAX_INLINE_AVATAR_BYTES + 1, 2)
  const smallUrl = `data:image/png;base64,${smallPng.toString('base64')}`
  const largeUrl = `data:image/png;base64,${largePng.toString('base64')}`
  const index = buildLanIndexData({
    chats: [
      {
        id: 's-1',
        bot: 'Alpha',
        title: 'Home',
        origin: 'human_started',
        turnState: 'open',
        updatedAt: 1234,
        workspaceId: 'folder:alpha'
      }
    ],
    bots: [
      { name: 'Alpha', avatar: 'mascot:C4' },
      { name: 'Beta', avatar: 'upload:small' },
      { name: 'Gamma', avatar: 'upload:large' },
      { name: 'Delta', avatar: 'data:image/png;base64,QQ==' }
    ],
    avatars: {
      Alpha: 'data:image/webp;base64,FULL_MASCOT_SHOULD_NOT_BE_SENT',
      Beta: smallUrl,
      Gamma: largeUrl,
      Delta: 'data:image/png;base64,QQ=='
    },
    needsYouItems: [
      {
        number: 7,
        bot: 'Alpha',
        chatId: 's-1',
        chatTitle: 'Home',
        title: '虚构事项',
        comment: '虚构评论',
        question: '选哪个虚构方案？',
        options: [{ label: '方案甲', detail: '说明甲', recommended: true }],
        eventId: 'e7',
        version: 2,
        lastActivityAt: 1100,
        pendingAnswered: true
      }
    ]
  })
  assert.deepEqual(index.origins, {
    's-1': {
      origin: 'human_started',
      updatedAt: 1234,
      lastActivityAt: 1234,
      lastHumanAt: 0,
      title: 'Home',
      state: 'open',
      bot: 'Alpha',
      workspaceId: 'folder:alpha'
    }
  })
  assert.deepEqual(index.botAvatars, {
    Alpha: 'mascot:C4',
    Beta: smallUrl,
    Delta: 'data:image/png;base64,QQ=='
  })
  assert.equal(index.hasNeedsYouItems, true)
  assert.equal(index.needsYouItems?.length, 1)
  assert.equal(index.needsYouItems?.[0].pendingAnswered, undefined)
  assert.equal('pendingAnswered' in (index.needsYouItems?.[0] ?? {}), false)
})

test('serves the read-only index over loopback and the client caches successes but never failures', async () => {
  clearRemoteLanIndexCache()
  let served = 0
  let fail = false
  const handle = startLanIndexServer({
    bind: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    getIndex: () => {
      served += 1
      if (fail) throw new Error('虚构故障')
      return makeIndexData()
    }
  })
  try {
    await handle.ready
    assert.ok(handle.port > 0)
    const endpoint = `http://127.0.0.1:${handle.port}/v1/index`

    const unauth = await fetch(endpoint)
    assert.equal(unauth.status, 401)
    assert.equal(unauth.headers.get('cache-control'), LAN_CACHE_CONTROL)
    await unauth.arrayBuffer()

    const wrong = await fetch(endpoint, {
      headers: { Authorization: 'Bearer wrong-token-of-same-length-000000' }
    })
    assert.equal(wrong.status, 401)
    await wrong.arrayBuffer()

    const post = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` }
    })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get('cache-control'), LAN_CACHE_CONTROL)
    await post.arrayBuffer()

    const missing = await fetch(`http://127.0.0.1:${handle.port}/v1/nope`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` }
    })
    assert.equal(missing.status, 404)
    assert.equal(missing.headers.get('cache-control'), LAN_CACHE_CONTROL)
    await missing.arrayBuffer()

    const config: LanClientConfig = {
      mode: 'client',
      endpoints: [endpoint],
      token: TEST_TOKEN
    }
    let fakeNow = 10_000
    const first = await readRemoteLanIndex(config, { now: () => fakeNow, timeoutMs: 1000 })
    assert.equal(first.ok, true)
    if (first.ok) {
      assert.deepEqual(first.origins['s-1'], {
        ...makeIndexData().origins['s-1'],
        lastActivityAt: 1234,
        lastHumanAt: 0
      })
      assert.equal(first.botAvatars.Alpha, 'mascot:C4')
      assert.equal(first.needsYouItems?.[0].number, 7)
      assert.equal(first.hasNeedsYouItems, true)
    }
    assert.equal(served, 1)

    fakeNow += 4999
    const cached = await readRemoteLanIndex(config, { now: () => fakeNow, timeoutMs: 1000 })
    assert.equal(cached.ok, true)
    assert.equal(served, 1)

    fakeNow += 2
    fail = true
    const failed = await readRemoteLanIndex(config, { now: () => fakeNow, timeoutMs: 1000 })
    assert.equal(failed.ok, false)
    if (!failed.ok) assert.equal(failed.code, 'lan_failed')
    assert.equal(served, 2)

    fail = false
    fakeNow += 1
    const recovered = await readRemoteLanIndex(config, { now: () => fakeNow, timeoutMs: 1000 })
    assert.equal(recovered.ok, true)
    assert.equal(served, 3)
  } finally {
    await handle.close()
    clearRemoteLanIndexCache()
  }
})

test('switches client endpoints in order and respects per-endpoint timeouts', async () => {
  clearRemoteLanIndexCache()
  let primaryHits = 0
  let backupHits = 0
  const primary = startLanIndexServer({
    bind: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    getIndex: () => {
      primaryHits += 1
      throw new Error('primary down')
    }
  })
  const backup = startLanIndexServer({
    bind: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    getIndex: () => {
      backupHits += 1
      return makeIndexData()
    }
  })
  const hanging = http.createServer(() => {
  })
  hanging.unref()
  await new Promise<void>((resolve) => hanging.listen(0, '127.0.0.1', resolve))
  try {
    await Promise.all([primary.ready, backup.ready])
    const config: LanClientConfig = {
      mode: 'client',
      endpoints: [
        `http://127.0.0.1:${primary.port}/v1/index`,
        `http://127.0.0.1:${backup.port}/v1/index`
      ],
      token: TEST_TOKEN
    }
    const result = await readRemoteLanIndex(config, { cache: false, timeoutMs: 1000 })
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.origins['s-1'].origin, 'human_joined')
    assert.equal(primaryHits, 1)
    assert.equal(backupHits, 1)

    const closed = startLanIndexServer({
      bind: '127.0.0.1',
      port: 0,
      token: TEST_TOKEN,
      getIndex: () => makeIndexData()
    })
    await closed.ready
    const deadPort = closed.port
    await closed.close()
    const deadFirst: LanClientConfig = {
      mode: 'client',
      endpoints: [
        `http://127.0.0.1:${deadPort}/v1/index`,
        `http://127.0.0.1:${backup.port}/v1/index`
      ],
      token: TEST_TOKEN
    }
    const viaBackup = await readRemoteLanIndex(deadFirst, { cache: false, timeoutMs: 500 })
    assert.equal(viaBackup.ok, true)
    assert.equal(backupHits, 2)

    const hangingPort = (hanging.address() as { port: number }).port
    const hangingFirst: LanClientConfig = {
      mode: 'client',
      endpoints: [
        `http://127.0.0.1:${hangingPort}/v1/index`,
        `http://127.0.0.1:${backup.port}/v1/index`
      ],
      token: TEST_TOKEN
    }
    const started = Date.now()
    const viaTimeoutFallback = await readRemoteLanIndex(hangingFirst, {
      cache: false,
      timeoutMs: 80
    })
    assert.equal(viaTimeoutFallback.ok, true)
    assert.ok(Date.now() - started < 2000)
    assert.equal(backupHits, 3)

    const allTimeout: LanClientConfig = {
      mode: 'client',
      endpoints: [`http://127.0.0.1:${hangingPort}/v1/index`],
      token: TEST_TOKEN
    }
    const timedOut = await readRemoteLanIndex(allTimeout, { cache: false, timeoutMs: 60 })
    assert.equal(timedOut.ok, false)
    if (!timedOut.ok) assert.equal(timedOut.code, 'timeout')
  } finally {
    await primary.close()
    await backup.close()
    hanging.closeAllConnections?.()
    await new Promise<void>((resolve) => hanging.close(() => resolve()))
    clearRemoteLanIndexCache()
  }
})

test('single-flights concurrent LAN index requests and refreshes after the 5s TTL', async () => {
  clearRemoteLanIndexCache()
  let calls = 0
  let release: () => void = () => undefined
  const handle = startLanIndexServer({
    bind: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    getIndex: async () => {
      calls += 1
      await new Promise<void>((resolve) => {
        release = () => {
          release = () => undefined
          resolve()
        }
      })
      return makeIndexData()
    }
  })
  try {
    await handle.ready
    const config: LanClientConfig = {
      mode: 'client',
      endpoints: [`http://127.0.0.1:${handle.port}/v1/index`],
      token: TEST_TOKEN
    }
    let fakeNow = 20_000
    const first = readRemoteLanIndex(config, { now: () => fakeNow, timeoutMs: 1000 })
    const second = readRemoteLanIndex(config, { now: () => fakeNow, timeoutMs: 1000 })
    const waitFor = async (target: number): Promise<void> => {
      const deadline = Date.now() + 2000
      while (calls < target && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    await waitFor(1)
    assert.equal(calls, 1)
    release()
    const [one, two] = await Promise.all([first, second])
    assert.equal(one.ok, true)
    assert.equal(two.ok, true)
    assert.equal(calls, 1)

    fakeNow += 4999
    const cached = await readRemoteLanIndex(config, { now: () => fakeNow, timeoutMs: 1000 })
    assert.equal(cached.ok, true)
    assert.equal(calls, 1)

    fakeNow += 2
    const third = readRemoteLanIndex(config, { now: () => fakeNow, timeoutMs: 1000 })
    await waitFor(2)
    assert.equal(calls, 2)
    release()
    const refreshed = await third
    assert.equal(refreshed.ok, true)
    assert.equal(calls, 2)
  } finally {
    await handle.close()
    clearRemoteLanIndexCache()
  }
})

test('logs EADDRINUSE without crashing and stops serving after close', async () => {
  const firstLogs: string[] = []
  const first = startLanIndexServer({
    bind: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    getIndex: () => makeIndexData(),
    log: (message) => {
      firstLogs.push(message)
    }
  })
  await first.ready
  assert.deepEqual(firstLogs, [])
  const port = first.port
  const secondLogs: string[] = []
  const second = startLanIndexServer({
    bind: '127.0.0.1',
    port,
    token: TEST_TOKEN,
    retryDelaysMs: [10, 15],
    getIndex: () => makeIndexData(),
    log: (message) => {
      secondLogs.push(message)
    }
  })
  try {
    await second.ready
    assert.equal(secondLogs.length, 1)
    assert.match(secondLogs[0], /EADDRINUSE/)
    assert.match(secondLogs[0], /重试 2 次后仍未释放/)
    const response = await fetch(`http://127.0.0.1:${port}/v1/index`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` }
    })
    assert.equal(response.status, 200)
    await response.arrayBuffer()
  } finally {
    await second.close()
    await second.close()
  }
  await first.close()
  await expectFetchRejected(`http://127.0.0.1:${port}/v1/index`)
})

test('retries EADDRINUSE and takes over the port once the previous server releases it', async () => {
  const first = startLanIndexServer({
    bind: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    getIndex: () => ({
      ...makeIndexData(),
      origins: {
        'old-server': {
          origin: 'human_joined',
          updatedAt: 1,
          title: '旧服务',
          state: 'open',
          bot: 'Alpha',
          workspaceId: null
        }
      }
    })
  })
  await first.ready
  const port = first.port
  const secondLogs: string[] = []
  let releaseTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    releaseTimer = null
    void first.close()
  }, 30)
  const second = startLanIndexServer({
    bind: '127.0.0.1',
    port,
    token: TEST_TOKEN,
    retryDelaysMs: [20, 25, 30, 40, 50],
    getIndex: () => ({
      ...makeIndexData(),
      origins: {
        'new-server': {
          origin: 'human_joined',
          updatedAt: 2,
          title: '新服务',
          state: 'open',
          bot: 'Beta',
          workspaceId: null
        }
      }
    }),
    log: (message) => {
      secondLogs.push(message)
    }
  })
  try {
    await second.ready
    assert.equal(second.port, port)
    assert.equal(secondLogs.length, 1)
    assert.match(secondLogs[0], /重试第 \d+ 次后已就绪/)
    const response = await fetch(`http://127.0.0.1:${port}/v1/index`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` }
    })
    assert.equal(response.status, 200)
    const payload = (await response.json()) as { origins: Record<string, unknown> }
    assert.ok('new-server' in payload.origins)
    assert.ok(!('old-server' in payload.origins))
  } finally {
    if (releaseTimer) clearTimeout(releaseTimer)
    await second.close()
    await first.close()
  }
  await expectFetchRejected(`http://127.0.0.1:${port}/v1/index`)
})

test('cancels pending EADDRINUSE retry immediately when closed during backoff', async () => {
  const first = startLanIndexServer({
    bind: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    getIndex: () => makeIndexData()
  })
  await first.ready
  const port = first.port
  const secondLogs: string[] = []
  const second = startLanIndexServer({
    bind: '127.0.0.1',
    port,
    token: TEST_TOKEN,
    retryDelaysMs: [200, 200, 200],
    getIndex: () => makeIndexData(),
    log: (message) => {
      secondLogs.push(message)
    }
  })
  try {
    await new Promise((resolve) => setTimeout(resolve, 30))
    const startedClose = Date.now()
    await second.close()
    await second.ready
    assert.ok(Date.now() - startedClose < 100)
    await first.close()
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.deepEqual(secondLogs, [])
    await expectFetchRejected(`http://127.0.0.1:${port}/v1/index`)
  } finally {
    await second.close()
    await first.close()
  }
})

test('carries lastHumanAt and real lastActivityAt and stays backward compatible with legacy payloads', () => {
  const index = buildLanIndexData({
    chats: [
      {
        id: 's-real',
        bot: 'Alpha',
        title: '真实时间会话',
        origin: 'human_started',
        turnState: 'settled',
        updatedAt: 999_999,
        lastActivityAt: 20_000,
        lastHumanAt: 19_000,
        workspaceId: 'folder:alpha'
      }
    ],
    bots: [{ name: 'Alpha', avatar: 'mascot:C1' }],
    avatars: {},
    needsYouItems: []
  })
  assert.equal(index.origins['s-real'].updatedAt, 20_000)
  assert.equal(index.origins['s-real'].lastActivityAt, 20_000)
  assert.equal(index.origins['s-real'].lastHumanAt, 19_000)

  const legacyParsed = parseRemotePayload(
    JSON.stringify({
      ok: true,
      origins: {
        's-legacy': {
          origin: 'human_started',
          updatedAt: 5000,
          title: '老版本载荷',
          state: null,
          bot: 'Alpha'
        }
      },
      botAvatars: {}
    })
  )
  assert.equal(legacyParsed.ok, true)
  if (legacyParsed.ok) {
    assert.equal(legacyParsed.data.origins['s-legacy'].updatedAt, 5000)
    assert.equal(legacyParsed.data.origins['s-legacy'].lastActivityAt, 5000)
    assert.equal(legacyParsed.data.origins['s-legacy'].lastHumanAt, 0)
  }
})
