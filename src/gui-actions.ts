import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  clientsFromConfig,
  importTokenLines,
  loadConfig,
  saveConfig,
  syncUsernames,
  relabelAccount,
  removeAccount,
  CONFIG_DIR,
  ACCOUNTS_FILE,
} from './core/accounts.js'
import { loadBranding, saveBranding, type BrandingConfig } from './core/branding.js'
import {
  printCombinedSummary,
  scanCombinedInventory,
  type CombinedInventoryResult,
} from './farm/inventory.js'
import { runLinkAll } from './social/friends.js'
import { runJoinClan } from './social/clans.js'
import {
  acceptIncomingFromFarms,
  consolidateAlts,
  runLadderMythicsToMain,
  sweepFarmEpicsToJunk,
} from './trade/trade.js'
import { actOnTrade, getTradeDetail, listRosterTrades } from './trade/trades-view.js'
import { packTotal, type PackState } from './core/client.js'
import { claimAvailablePacks, makeReporter } from './farm/farm.js'
import { runBonusClaims } from './farm/quests.js'
import { packDiscordHook } from './notify/notify.js'
import { huntOneMissingCard } from './trade/trade-bot.js'

export type LogFn = (line: string) => void

export const captureLogs = async <T>(log: LogFn, fn: () => Promise<T>): Promise<T> => {
  const prev = console.log
  console.log = (...args: unknown[]) => {
    const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    log(line)
    prev(...args)
  }
  try {
    return await fn()
  } finally {
    console.log = prev
  }
}

export type ConsolidateOpts = {
  dryRun?: boolean
  singles?: boolean
  bundle?: boolean
  minTier?: string
  farmUser?: string
  max?: number
}

export const guiGetConfig = async () => {
  const cfg = await syncUsernames(loadConfig())
  const branding = loadBranding()
  return {
    main: cfg.main ?? '',
    minTradeTier: cfg.minTradeTier ?? 'Legendary',
    clanTag: cfg.clanTag ?? '',
    joinClan: !!cfg.joinClan,
    discordWebhook: cfg.discordWebhook ?? '',
    configDir: CONFIG_DIR,
    accountsFile: ACCOUNTS_FILE,
    branding,
    showMissingCards: !!cfg.showMissingCards,
    missingScope: cfg.missingScope === 'main' ? 'main' : 'roster',
    collectionPageSize: cfg.collectionPageSize ?? 24,
    farmPollSec: cfg.farmPollSec ?? 20,
    pullSounds: cfg.pullSounds !== false,
    scanOnOpen: !!cfg.scanOnOpen,
    collapseActivity: !!cfg.collapseActivity,
    desktopAlerts: cfg.desktopAlerts !== false,
    autoUpdate: cfg.autoUpdate !== false,
    accounts: cfg.accounts.map((a) => ({
      label: a.label,
      username: a.username ?? '?',
    })),
  }
}

export const guiGetBranding = (): BrandingConfig => loadBranding()

export const guiSaveBranding = (patch: Partial<BrandingConfig>): BrandingConfig => saveBranding(patch)

export type GuiSettings = {
  discordWebhook?: string
  clanTag?: string
  minTradeTier?: string
  showMissingCards?: boolean
  missingScope?: 'roster' | 'main'
  collectionPageSize?: number
  farmPollSec?: number
  pullSounds?: boolean
  scanOnOpen?: boolean
  collapseActivity?: boolean
  desktopAlerts?: boolean
  autoUpdate?: boolean
  joinClan?: boolean
}

export const guiSaveSettings = async (settings: GuiSettings) => {
  const cfg = loadConfig()
  if (settings.discordWebhook !== undefined) {
    const v = settings.discordWebhook.trim()
    if (v) cfg.discordWebhook = v
    else delete cfg.discordWebhook
  }
  if (settings.clanTag !== undefined) cfg.clanTag = settings.clanTag.trim()
  if (settings.minTradeTier !== undefined) cfg.minTradeTier = settings.minTradeTier.trim() || 'Legendary'
  if (settings.showMissingCards !== undefined) cfg.showMissingCards = !!settings.showMissingCards
  if (settings.missingScope !== undefined) cfg.missingScope = settings.missingScope === 'main' ? 'main' : 'roster'
  if (settings.collectionPageSize !== undefined) {
    const n = Number(settings.collectionPageSize)
    cfg.collectionPageSize = [12, 24, 36, 48].includes(n) ? n : 24
  }
  if (settings.farmPollSec !== undefined) cfg.farmPollSec = Math.max(20, Number(settings.farmPollSec) || 20)
  if (settings.pullSounds !== undefined) cfg.pullSounds = !!settings.pullSounds
  if (settings.scanOnOpen !== undefined) cfg.scanOnOpen = !!settings.scanOnOpen
  if (settings.collapseActivity !== undefined) cfg.collapseActivity = !!settings.collapseActivity
  if (settings.desktopAlerts !== undefined) cfg.desktopAlerts = !!settings.desktopAlerts
  if (settings.autoUpdate !== undefined) cfg.autoUpdate = !!settings.autoUpdate
  if (settings.joinClan !== undefined) cfg.joinClan = !!settings.joinClan
  saveConfig(cfg)
  return guiGetConfig()
}

export const guiSetMain = async (username: string) => {
  const name = username.trim()
  if (!name) throw new Error('username required')
  const cfg = loadConfig()
  cfg.main = name
  saveConfig(cfg)
  return name
}

export const guiImportTokens = async (text: string) => importTokenLines(text)

export const guiAddSid = async (sid: string, label?: string) => {
  const token = sid.trim()
  if (!token) throw new Error('sid is required')
  const name = label?.trim()
  const line = name ? `${name}|${token}` : token
  return importTokenLines(line)
}

export const guiRemoveAccount = async (username: string) => {
  removeAccount(username)
  return guiGetConfig()
}

export const guiRelabelAccount = async (username: string, label: string) => {
  relabelAccount(username, label)
  return guiGetConfig()
}

const INVENTORY_CACHE_FILE = join(CONFIG_DIR, 'inventory-cache.json')

export const guiLoadInventoryCache = (): CombinedInventoryResult | null => {
  if (!existsSync(INVENTORY_CACHE_FILE)) return null
  try {
    const raw = JSON.parse(readFileSync(INVENTORY_CACHE_FILE, 'utf8')) as CombinedInventoryResult
    if (!raw?.combined || !Array.isArray(raw.combined)) return null
    return raw
  } catch {
    return null
  }
}

export const guiSaveInventoryCache = (result: CombinedInventoryResult): CombinedInventoryResult => {
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(INVENTORY_CACHE_FILE, JSON.stringify(result), { mode: 0o600 })
  return result
}

export const guiScanInventory = async (log: LogFn): Promise<CombinedInventoryResult> =>
  captureLogs(log, async () => {
    const cfg = loadConfig()
    const result = await scanCombinedInventory(cfg, 'Common', !!cfg.showMissingCards)
    printCombinedSummary(result)
    guiSaveInventoryCache(result)
    return result
  })

export const guiConsolidate = async (opts: ConsolidateOpts, log: LogFn) =>
  captureLogs(log, async () => {
    const cfg = loadConfig()
    if (opts.minTier) cfg.minTradeTier = opts.minTier
    const all = clientsFromConfig(cfg)
    const singles = !!opts.singles
    await consolidateAlts(
      cfg,
      all,
      !!opts.dryRun,
      opts.max ?? 8,
      singles,
      opts.farmUser,
      opts.bundle !== false && singles
    )
  })

export const guiLadder = async (log: LogFn) =>
  captureLogs(log, async () => {
    const cfg = loadConfig()
    const all = clientsFromConfig(cfg)
    await runLadderMythicsToMain(cfg, all, false)
  })

export const guiLadderSweep = async (farmUser: string | undefined, log: LogFn) =>
  captureLogs(log, async () => {
    const cfg = loadConfig()
    const all = clientsFromConfig(cfg)
    await sweepFarmEpicsToJunk(cfg, all, farmUser?.trim() || undefined)
  })

export const guiAcceptTrades = async (log: LogFn) =>
  captureLogs(log, async () => {
    const cfg = await syncUsernames(loadConfig())
    const all = clientsFromConfig(cfg)
    const mainEntry = all.find((a) => a.username?.toLowerCase() === cfg.main?.toLowerCase())
    if (!mainEntry) throw new Error('set main account first')
    const farmNames = new Set(
      all
        .filter((a) => a.username && a.username.toLowerCase() !== cfg.main?.toLowerCase())
        .map((a) => a.username!.toLowerCase())
    )
    await acceptIncomingFromFarms(cfg, mainEntry.client, farmNames)
  })

export const guiFriendsLink = async (log: LogFn) => captureLogs(log, runLinkAll)

export const guiClansJoin = async (tag: string, log: LogFn) =>
  captureLogs(log, async () => {
    const next = tag.trim().toLowerCase()
    if (!next) throw new Error('set a clan tag in Settings first')
    await runJoinClan(next)
  })

export const guiListTrades = async () => listRosterTrades()

export const guiTradeDetail = async (id: number) => getTradeDetail(id)

export const guiTradeAct = async (id: number, action: 'accept' | 'reject' | 'cancel') =>
  actOnTrade(id, action)

export type SessionHealth = {
  label: string
  username: string
  ok: boolean
  status: 'ok' | 'expired' | 'rate' | 'error'
  error?: string
}

export type FarmHealth = SessionHealth & {
  packs: number
  cap: number
  nextPackAt: number | null
  serverNow: number
  holidayReady: number
}

type HolidayState = {
  open?: boolean
  ready?: number
}

const sessionError = (err: unknown): Pick<SessionHealth, 'status' | 'error'> => {
  const status = err instanceof Error ? (err as Error & { status?: number }).status : undefined
  const msg = err instanceof Error ? err.message : String(err)
  if (status === 401 || status === 403 || /401|403|unauthor|login|session/i.test(msg)) {
    return { status: 'expired', error: 'Session expired' }
  }
  if (status === 429 || /429/.test(msg)) return { status: 'rate', error: 'Rate limited' }
  return { status: 'error', error: msg }
}

export const guiCheckSessions = async (): Promise<SessionHealth[]> => {
  const cfg = loadConfig()
  const rows: SessionHealth[] = []
  for (const account of clientsFromConfig(cfg)) {
    try {
      const me = await account.client.me()
      rows.push({
        label: account.label,
        username: me.username,
        ok: true,
        status: 'ok',
      })
    } catch (err) {
      rows.push({
        label: account.label,
        username: account.username ?? '?',
        ok: false,
        ...sessionError(err),
      })
    }
  }
  return rows
}

export const guiFarmHealth = async (): Promise<FarmHealth[]> => {
  const cfg = loadConfig()
  const rows: FarmHealth[] = []
  for (const account of clientsFromConfig(cfg)) {
    try {
      const me = await account.client.me()
      const packs = await account.client.api<PackState>('/api/packs')
      const holiday = await account.client.api<HolidayState>('/api/holiday').catch(() => null)
      rows.push({
        label: account.label,
        username: me.username,
        ok: true,
        status: 'ok',
        packs: packTotal(packs),
        cap: packs.cap ?? 0,
        nextPackAt: packs.nextPackAt ?? null,
        serverNow: packs.serverNow ?? Date.now(),
        holidayReady: holiday?.open ? Number(holiday.ready ?? 0) : 0,
      })
    } catch (err) {
      rows.push({
        label: account.label,
        username: account.username ?? '?',
        ok: false,
        packs: 0,
        cap: 0,
        nextPackAt: null,
        serverNow: Date.now(),
        holidayReady: 0,
        ...sessionError(err),
      })
    }
  }
  return rows
}

export const guiOpenPacksNow = async (log: LogFn) =>
  captureLogs(log, async () => {
    const cfg = loadConfig()
    const hook = packDiscordHook(cfg.discordWebhook)
    for (const account of clientsFromConfig(cfg)) {
      await runBonusClaims(account.client, account.label)
      const ps = await account.client.api<PackState>('/api/packs')
      if (packTotal(ps) <= 0) {
        log(`[${account.label}] no packs ready`)
        continue
      }
      const report = makeReporter(account.label, account.username, hook)
      await claimAvailablePacks(account.client, report)
    }
  })

export type LevelOwnerRow = {
  username: string
  normal: number
  holo: number
  canTrade: boolean
  you: boolean
}

export const guiLevelOwners = async (levelId: string) => {
  const id = String(levelId || '').trim()
  if (!id) throw new Error('card id required')
  const cfg = loadConfig()
  const all = clientsFromConfig(cfg)
  const hunter = all.find((a) => a.username?.toLowerCase() === cfg.main?.toLowerCase()) ?? all[0]
  if (!hunter) throw new Error('add an account first')
  const data = await hunter.client.api<{ owners?: LevelOwnerRow[]; total?: number }>(
    `/api/levels/${encodeURIComponent(id)}/owners`
  )
  return {
    total: data.total ?? (data.owners ?? []).length,
    owners: (data.owners ?? []).map((row) => ({
      username: row.username,
      normal: Number(row.normal ?? 0),
      holo: Number(row.holo ?? 0),
      canTrade: row.canTrade !== false,
      you: !!row.you,
    })),
  }
}

export const guiHuntCard = async (
  card: { id: string; name: string; rank: number; tier: string; value: number },
  log: LogFn
) =>
  captureLogs(log, async () => {
    await huntOneMissingCard({
      id: String(card.id),
      name: card.name,
      rank: Number(card.rank) || 0,
      tier: card.tier,
      value: Number(card.value) || 0,
    })
  })