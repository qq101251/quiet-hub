import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { AvatarResolver, MAX_UPLOAD_AVATAR_BYTES, resolveAvatarRefs } from './avatars.ts'
import type { BotInfo } from './session-db.ts'

function makeBot(dirPath: string, name: string, avatar: string): BotInfo {
  return { dirName: path.basename(dirPath), dirPath, id: `id-${name}`, name, avatar }
}

test('resolves mascot webp, svg fallback, excludes cut/rim and inlines small uploads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-avatars-'))
  const assetsDir = path.join(root, 'assets')
  fs.mkdirSync(assetsDir, { recursive: true })
  const webpBytes = Buffer.from('RIFF-fake-webp-A1')
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  fs.writeFileSync(path.join(assetsDir, 'A1-cut-Fake0001.webp'), 'cut-must-not-win')
  fs.writeFileSync(path.join(assetsDir, 'A1-rim-Fake0002.webp'), 'rim-must-not-win')
  fs.writeFileSync(path.join(assetsDir, 'A1-Real0003.webp'), webpBytes)
  fs.writeFileSync(path.join(assetsDir, 'A1-Other0004.svg'), svgBytes)
  fs.writeFileSync(path.join(assetsDir, 'B2-OnlySvg.svg'), svgBytes)
  fs.writeFileSync(path.join(assetsDir, 'C3-cut-Only.webp'), 'cut-only')
  fs.writeFileSync(path.join(assetsDir, 'C3-rim-Only.webp'), 'rim-only')
  fs.writeFileSync(path.join(assetsDir, 'unrelated-chunk.js'), 'not-an-avatar')

  const botWebp = makeBot(path.join(root, 'bot-webp'), 'Alpha', 'mascot:A1')
  const botSvg = makeBot(path.join(root, 'bot-svg'), 'Beta', 'mascot:B2')
  const botMissing = makeBot(path.join(root, 'bot-missing'), 'Gamma', 'mascot:C3')
  const botUnsafe = makeBot(path.join(root, 'bot-unsafe'), 'Unsafe', 'mascot:../A1')

  const botSmallUpload = makeBot(path.join(root, 'bot-small'), 'SmallUpload', 'upload:abc')
  fs.mkdirSync(botSmallUpload.dirPath, { recursive: true })
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  fs.writeFileSync(path.join(botSmallUpload.dirPath, 'avatar.png'), pngBytes)

  const botLargeUpload = makeBot(path.join(root, 'bot-large'), 'LargeUpload', 'upload:def')
  fs.mkdirSync(botLargeUpload.dirPath, { recursive: true })
  fs.writeFileSync(
    path.join(botLargeUpload.dirPath, 'avatar.webp'),
    Buffer.alloc(MAX_UPLOAD_AVATAR_BYTES + 1, 7)
  )

  try {
    const resolver = new AvatarResolver({ assetsDir })
    const avatars = resolver.resolveAll([
      botWebp,
      botSvg,
      botMissing,
      botUnsafe,
      botSmallUpload,
      botLargeUpload
    ])

    assert.equal(
      avatars.Alpha,
      `data:image/webp;base64,${webpBytes.toString('base64')}`
    )
    assert.equal(
      avatars.Beta,
      `data:image/svg+xml;base64,${svgBytes.toString('base64')}`
    )
    assert.equal(avatars.Gamma, undefined)
    assert.equal(avatars.Unsafe, undefined)
    assert.equal(
      avatars.SmallUpload,
      `data:image/png;base64,${pngBytes.toString('base64')}`
    )
    assert.equal(avatars.LargeUpload, undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('never resolves with a missing assets directory and respects a tighter upload cap', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-avatars-small-'))
  try {
    const bot = makeBot(path.join(root, 'bot'), 'Tiny', 'upload:xyz')
    fs.mkdirSync(bot.dirPath, { recursive: true })
    fs.writeFileSync(path.join(bot.dirPath, 'avatar.png'), Buffer.alloc(32, 1))
    const resolver = new AvatarResolver({ assetsDir: path.join(root, 'nope'), maxUploadBytes: 16 })
    assert.deepEqual(resolver.resolveAll([bot]), {})

    const mascot = makeBot(path.join(root, 'bot2'), 'NoAssets', 'mascot:A1')
    const noAssetsResolver = new AvatarResolver({ assetsDir: null })
    assert.equal(noAssetsResolver.resolveAll([mascot])['NoAssets'], undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('resolves external avatar refs from local mascots and accepts small remote data URIs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'my-hub-avatars-remote-'))
  const assetsDir = path.join(root, 'assets')
  fs.mkdirSync(assetsDir, { recursive: true })
  const webpBytes = Buffer.from('RIFF-fake-remote-webp-A1')
  fs.writeFileSync(path.join(assetsDir, 'A1-RemoteFixture.webp'), webpBytes)
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7])
  const pngDataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`
  const refs: Record<string, string> = {
    Alpha: 'mascot:A1',
    Beta: pngDataUrl,
    Gamma: 'upload:remote-only',
    Unsafe: 'data:text/html;base64,QQ==',
    Huge: `data:image/png;base64,${'A'.repeat(200_000)}`
  }
  try {
    const avatars = resolveAvatarRefs(refs, { assetsDir })
    assert.equal(avatars.Alpha, `data:image/webp;base64,${webpBytes.toString('base64')}`)
    assert.equal(avatars.Beta, pngDataUrl)
    assert.equal(avatars.Gamma, undefined)
    assert.equal(avatars.Unsafe, undefined)
    assert.equal(avatars.Huge, undefined)

    const resolver = new AvatarResolver({ assetsDir })
    const viaClass = resolver.resolveExternal(refs)
    assert.deepEqual(Object.keys(viaClass).sort(), ['Alpha', 'Beta'])
    assert.equal(viaClass.Beta, pngDataUrl)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
