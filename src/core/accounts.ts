import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient, type DgClient } from './client.js'
import { runAccountBootstrap } from '../social/bootstrap.js'
import { resolveConfigDir } from './branding.js'

export const CONFIG_DIR = resolveConfigDir()
export const COOKIE_FILE = join(CONFIG_DIR, 'session.json')
export const ACCOUNTS_FILE = join(CONFIG_DIR, 'accounts.json')

export type StoredAccount = { label: string; cookie: string; username?: string }

export type MissingScope = 'roster' | 'main'

export type AccountsConfig = {
  main?: string
  clanTag?: string
  minTradeTier?: string
  discordWebhook?: string
  showMissingCards?: boolean
  missingScope?: MissingScope
  collectionPageSize?: number
  farmPollSec?: number
  pullSounds?: boolean
  scanOnOpen?: boolean
  collapseActivity?: boolean
  desktopAlerts?: boolean
  autoUpdate?: boolean
  joinClan?: boolean
  accounts: StoredAccount[]
}

const normalizeCookie = (raw: string): string => {
  const t = raw.trim()
  if (t.startsWith('{')) {
    const j = JSON.parse(t) as { cookie?: string; value?: string; name?: string }
    if (j.cookie) return j.cookie
    if (j.name && j.value) return `${j.name}=${j.value}`
  }
  if (t.includes('=')) return t.startsWith('sid=') ? t : `sid=${t}`
  return `sid=${t}`
}

export const loadConfig = (): AccountsConfig => {
  if (existsSync(ACCOUNTS_FILE)) {
    return JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8')) as AccountsConfig
  }
  if (existsSync(COOKIE_FILE)) {
    const { cookie } = JSON.parse(readFileSync(COOKIE_FILE, 'utf8')) as { cookie: string }
    return { accounts: [{ label: 'default', cookie }] }
  }
  return { accounts: [] }
}

export const saveConfig = (cfg: AccountsConfig): void => {
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(ACCOUNTS_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 })
}

export const importTokenLines = async (text: string): Promise<number> => {
  const cfg = loadConfig()
  let added = 0
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const sep = s.includes('|') ? '|' : s.includes('\t') ? '\t' : null
    const label = sep ? s.slice(0, s.indexOf(sep)).trim() : `farm${cfg.accounts.length + 1}`
    const token = sep ? s.slice(s.indexOf(sep) + 1).trim() : s
    const cookie = normalizeCookie(token)
    if (cfg.accounts.some((a) => a.cookie === cookie)) continue
    const client = createClient(cookie)
    const me = await client.me().catch(() => null)
    if (!me?.username) {
      throw new Error(`invalid or expired sid for "${label}" — log in on demongacha.com and copy sid again`)
    }
    cfg.accounts.push({ label, cookie, username: me.username })
    added++
  }
  saveConfig(cfg)
  if (added > 0 && cfg.joinClan && cfg.clanTag?.trim()) await runAccountBootstrap(cfg)
  return added
}

export const syncUsernames = async (cfg: AccountsConfig): Promise<AccountsConfig> => {
  const next = { ...cfg, accounts: [...cfg.accounts] }
  for (let i = 0; i < next.accounts.length; i++) {
    const a = next.accounts[i]
    try {
      const me = await createClient(a.cookie).me()
      next.accounts[i] = { ...a, username: me.username }
    } catch {
      next.accounts[i] = { ...a, username: a.username ?? '?' }
    }
  }
  saveConfig(next)
  return next
}

export const clientsFromConfig = (cfg: AccountsConfig): { label: string; username?: string; client: DgClient }[] =>
  cfg.accounts.map((a) => ({
    label: a.label,
    username: a.username,
    client: createClient(a.cookie),
  }))

export const removeAccount = (username: string): AccountsConfig => {
  const name = username.trim().toLowerCase()
  if (!name) throw new Error('username required')
  const cfg = loadConfig()
  const next = cfg.accounts.filter((a) => (a.username ?? '').toLowerCase() !== name)
  if (next.length === cfg.accounts.length) throw new Error(`no account named ${username}`)
  cfg.accounts = next
  if (cfg.main?.toLowerCase() === name) cfg.main = next[0]?.username
  saveConfig(cfg)
  return cfg
}

export const relabelAccount = (username: string, label: string): AccountsConfig => {
  const name = username.trim().toLowerCase()
  const nextLabel = label.trim()
  if (!name) throw new Error('username required')
  if (!nextLabel) throw new Error('label required')
  const cfg = loadConfig()
  const hit = cfg.accounts.find((a) => (a.username ?? '').toLowerCase() === name)
  if (!hit) throw new Error(`no account named ${username}`)
  if (cfg.accounts.some((a) => a !== hit && a.label.toLowerCase() === nextLabel.toLowerCase())) {
    throw new Error(`label ${nextLabel} is already used`)
  }
  hit.label = nextLabel
  saveConfig(cfg)
  return cfg
}

export const findMainClient = (
  cfg: AccountsConfig,
  all: { label: string; username?: string; client: DgClient }[]
): { label: string; client: DgClient } | null => {
  if (!cfg.main) return null
  const hit = all.find((a) => a.username?.toLowerCase() === cfg.main!.toLowerCase())
  return hit ? { label: hit.label, client: hit.client } : null
}

export const loadDefaultClient = (): DgClient => {
  const cfg = loadConfig()
  const cookie =
    cfg.accounts[0]?.cookie ??
    (existsSync(COOKIE_FILE)
      ? (JSON.parse(readFileSync(COOKIE_FILE, 'utf8')) as { cookie: string }).cookie
      : '')
  if (!cookie) throw new Error('no session — run "dg login" or "dg accounts import"')
  return createClient(cookie)
}