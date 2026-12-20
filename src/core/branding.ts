import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type BrandingConfig = {
  appName: string
  tagline: string
  accent: string
  configFolder: string
}

export const BRANDING_DEFAULTS: BrandingConfig = {
  appName: 'DemonBot',
  tagline: 'Farm & trade console',
  accent: '#fbbf24',
  configFolder: '.demonbot',
}

const moduleDir = dirname(fileURLToPath(import.meta.url))

const shippedPath = (): string => {
  const candidates = [
    join(moduleDir, '..', '..', 'ui', 'branding.json'),
    join(process.cwd(), 'ui', 'branding.json'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return candidates[0]!
}

export const resolveConfigDir = (): string => {
  const legacy = join(homedir(), '.demongacha')
  const modern = join(homedir(), '.demonbot')
  if (existsSync(legacy) && !existsSync(modern)) return legacy
  return modern
}

const userBrandingPath = (): string => join(resolveConfigDir(), 'branding.json')

const mergeBranding = (raw: Partial<BrandingConfig> | null): BrandingConfig => ({
  appName: raw?.appName?.trim() || BRANDING_DEFAULTS.appName,
  tagline: raw?.tagline?.trim() || BRANDING_DEFAULTS.tagline,
  accent: raw?.accent?.trim() || BRANDING_DEFAULTS.accent,
  configFolder: raw?.configFolder?.trim() || BRANDING_DEFAULTS.configFolder,
})

export const loadBranding = (): BrandingConfig => {
  const userPath = userBrandingPath()
  if (existsSync(userPath)) {
    return mergeBranding(JSON.parse(readFileSync(userPath, 'utf8')) as Partial<BrandingConfig>)
  }
  const shipped = shippedPath()
  if (existsSync(shipped)) {
    return mergeBranding(JSON.parse(readFileSync(shipped, 'utf8')) as Partial<BrandingConfig>)
  }
  return { ...BRANDING_DEFAULTS }
}

export const saveBranding = (patch: Partial<BrandingConfig>): BrandingConfig => {
  const dir = resolveConfigDir()
  mkdirSync(dir, { recursive: true })
  const next = mergeBranding({ ...loadBranding(), ...patch })
  writeFileSync(userBrandingPath(), JSON.stringify(next, null, 2), { mode: 0o600 })
  return next
}