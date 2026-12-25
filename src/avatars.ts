import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveOrcaAssetsDir, resolveOrcaBinary } from './cli.ts'
import type { BotInfo } from './session-db.ts'

export const MAX_UPLOAD_AVATAR_BYTES = 120 * 1024
export const MAX_EXTERNAL_DATA_URL_CHARS = 140 * 1024

const EXTERNAL_DATA_URL_PATTERN = /^data:image\/(png|webp|jpeg|jpg|gif|svg\+xml);base64,/

const UPLOAD_FORMATS: ReadonlyArray<{ ext: string; mime: string }> = [
  { ext: 'png', mime: 'image/png' },
  { ext: 'webp', mime: 'image/webp' },
  { ext: 'jpg', mime: 'image/jpeg' },
  { ext: 'jpeg', mime: 'image/jpeg' },
  { ext: 'gif', mime: 'image/gif' },
  { ext: 'svg', mime: 'image/svg+xml' }
]

export interface AvatarResolverOptions {
  env?: NodeJS.ProcessEnv
  assetsDir?: string | null
  maxUploadBytes?: number
}

interface MascotEntry {
  webp?: string
  svg?: string
}

export class AvatarResolver {
  private readonly env: NodeJS.ProcessEnv
  private readonly maxUploadBytes: number
  private readonly explicitAssetsDir: string | null | undefined
  private assetsDirResolved = false
  private assetsDirValue: string | null = null
  private index: Map<string, MascotEntry> | null = null
  private readonly cache = new Map<string, string>()

  constructor(options: AvatarResolverOptions = {}) {
    this.env = options.env ?? process.env
    this.maxUploadBytes = options.maxUploadBytes ?? MAX_UPLOAD_AVATAR_BYTES
    this.explicitAssetsDir = options.assetsDir
  }

  clear(): void {
    this.cache.clear()
  }

  private assetsDir(): string | null {
    if (!this.assetsDirResolved) {
      this.assetsDirResolved = true
      if (this.explicitAssetsDir !== undefined) {
        this.assetsDirValue = this.explicitAssetsDir
      } else {
        const binary = resolveOrcaBinary(this.env)
        this.assetsDirValue = resolveOrcaAssetsDir(this.env, binary)
      }
    }
    return this.assetsDirValue
  }

  private buildMascotIndex(): Map<string, MascotEntry> {
    if (this.index) return this.index
    const index = new Map<string, MascotEntry>()
    const dir = this.assetsDir()
    if (!dir) {
      this.index = index
      return index
    }
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      this.index = index
      return index
    }
    for (const name of names.slice().sort()) {
      if (name.includes('-cut-') || name.includes('-rim-')) continue
      const lower = name.toLowerCase()
      const isWebp = lower.endsWith('.webp')
      const isSvg = lower.endsWith('.svg')
      if (!isWebp && !isSvg) continue
      const dash = name.indexOf('-')
      if (dash <= 0) continue
      const code = name.slice(0, dash)
      if (!/^[A-Za-z0-9]+$/.test(code)) continue
      let entry = index.get(code)
      if (!entry) {
        entry = {}
        index.set(code, entry)
      }
      const resolved = path.join(dir, name)
      if (isWebp && !entry.webp) entry.webp = resolved
      if (isSvg && !entry.svg) entry.svg = resolved
    }
    this.index = index
    return index
  }

  private readImageDataUrl(filePath: string, mime: string): string | null {
    try {
      const buffer = fs.readFileSync(filePath)
      if (!buffer.length) return null
      return `data:${mime};base64,${buffer.toString('base64')}`
    } catch {
      return null
    }
  }

  private mascotDataUrl(code: string): string | null {
    if (!/^[A-Za-z0-9]+$/.test(code)) return null
    let entry = this.buildMascotIndex().get(code)
    if (!entry) {
      this.index = null
      entry = this.buildMascotIndex().get(code)
    }
    if (!entry) return null
    if (entry.webp) {
      const dataUrl = this.readImageDataUrl(entry.webp, 'image/webp')
      if (dataUrl) return dataUrl
    }
    if (entry.svg) return this.readImageDataUrl(entry.svg, 'image/svg+xml')
    return null
  }

  private uploadDataUrl(bot: BotInfo): string | null {
    for (const format of UPLOAD_FORMATS) {
      const filePath = path.join(bot.dirPath, `avatar.${format.ext}`)
      try {
        const stat = fs.statSync(filePath)
        if (!stat.isFile()) continue
        if (stat.size <= 0 || stat.size > this.maxUploadBytes) continue
        return this.readImageDataUrl(filePath, format.mime)
      } catch {
        continue
      }
    }
    return null
  }

  private externalDataUrl(spec: string): string | null {
    if (spec.length > MAX_EXTERNAL_DATA_URL_CHARS) return null
    if (!EXTERNAL_DATA_URL_PATTERN.test(spec)) return null
    return spec
  }

  resolveRef(spec: string): string | null {
    const cleaned = String(spec ?? '').trim()
    if (!cleaned) return null
    const cacheKey = `ref|${cleaned}`
    const cached = this.cache.get(cacheKey)
    if (cached) return cached
    let dataUrl: string | null = null
    if (cleaned.startsWith('mascot:')) {
      dataUrl = this.mascotDataUrl(cleaned.slice('mascot:'.length).trim())
    } else if (cleaned.startsWith('data:image/')) {
      dataUrl = this.externalDataUrl(cleaned)
    }
    if (dataUrl) this.cache.set(cacheKey, dataUrl)
    return dataUrl
  }

  resolveBot(bot: BotInfo): string | null {
    const spec = String(bot.avatar ?? '').trim()
    if (!spec) return null
    const cacheKey = `${bot.dirPath.toLowerCase()}|${spec}`
    const cached = this.cache.get(cacheKey)
    if (cached) return cached

    let dataUrl: string | null = null
    if (spec.startsWith('mascot:')) {
      dataUrl = this.mascotDataUrl(spec.slice('mascot:'.length).trim())
    } else if (spec.startsWith('data:image/')) {
      dataUrl = this.externalDataUrl(spec)
    } else if (spec.startsWith('upload:')) {
      dataUrl = this.uploadDataUrl(bot)
    }
    if (dataUrl) this.cache.set(cacheKey, dataUrl)
    return dataUrl
  }

  resolveAll(bots: readonly BotInfo[]): Record<string, string> {
    const avatars: Record<string, string> = {}
    const sorted = bots.slice().sort((left, right) => left.name.localeCompare(right.name))
    for (const bot of sorted) {
      const dataUrl = this.resolveBot(bot)
      if (dataUrl) avatars[bot.name] = dataUrl
    }
    return avatars
  }

  resolveExternal(botAvatars: Record<string, string>): Record<string, string> {
    const avatars: Record<string, string> = {}
    if (!botAvatars || typeof botAvatars !== 'object') return avatars
    const names = Object.keys(botAvatars).sort((left, right) => left.localeCompare(right))
    for (const name of names) {
      const spec = botAvatars[name]
      if (typeof spec !== 'string') continue
      const dataUrl = this.resolveRef(spec)
      if (dataUrl) avatars[name] = dataUrl
    }
    return avatars
  }
}

export function resolveBotAvatars(
  bots: readonly BotInfo[],
  options: AvatarResolverOptions = {}
): Record<string, string> {
  return new AvatarResolver(options).resolveAll(bots)
}

export function resolveAvatarRefs(
  botAvatars: Record<string, string>,
  options: AvatarResolverOptions = {}
): Record<string, string> {
  return new AvatarResolver(options).resolveExternal(botAvatars)
}
