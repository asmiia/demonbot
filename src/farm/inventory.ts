import {
  clientsFromConfig,
  findMainClient,
  loadConfig,
  syncUsernames,
  type AccountsConfig,
} from '../core/accounts.js'
import { collectionPages, type Card, type CollectionPage, type CollectionStats } from '../core/client.js'

const TIERS = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic', 'Apex']
const tierIdx = (t: string) => Math.max(0, TIERS.indexOf(t))

export type AccountInventoryRow = {
  username: string
  label: string
  isMain: boolean
  apex: number
  mythic: number
  legendary: number
  epic: number
  highlights: { name: string; tier: string; value: number }[]
}

export type CombinedCardLine = {
  id: string
  name: string
  tier: string
  rank: number
  value: number
  thumb?: string
  copies: number
  holoCopies: number
  accounts: string[]
}

export type CompletionProgress = {
  totalLevels: number
  combinedUnique: number
  combinedMissing: number
  combinedCompletion: number
  mainUsername: string
  mainUnique: number
  mainMissing: number
  mainCompletion: number
}

export type CombinedInventoryResult = {
  perAccount: AccountInventoryRow[]
  combined: CombinedCardLine[]
  totals: { copies: number; unique: number; accounts: number }
  tierCounts: Record<string, number>
  completion: CompletionProgress
  missingRoster: CombinedCardLine[]
  missingMain: CombinedCardLine[]
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const dedupe = (items: Card[]): Card[] => {
  const m = new Map<string, Card>()
  for (const c of items) {
    const k = String(c.id)
    if (!m.has(k)) m.set(k, c)
  }
  return [...m.values()]
}

const fetchTier = async (
  api: (path: string) => Promise<CollectionPage>,
  tier: string
): Promise<Card[]> => {
  let page = 1
  const out: Card[] = []
  for (;;) {
    const p = await api(
      `/api/collection?owned=owned&pageSize=50&page=${page}&sort=value_desc&tier=${encodeURIComponent(tier)}`
    )
    out.push(...p.items)
    if (!p.items.length || page >= collectionPages(p, page)) break
    page++
    if (page > 40) break
    await sleep(120)
  }
  return dedupe(out)
}

const fetchAllOwned = async (
  api: (path: string) => Promise<CollectionPage>,
  maxPages = 50
): Promise<Card[]> => {
  const out: Card[] = []
  for (let page = 1; page <= maxPages; page++) {
    const p = await api(
      `/api/collection?owned=owned&pageSize=50&page=${page}&sort=tier_desc,value_desc`
    )
    out.push(...p.items)
    if (!p.items.length || page >= collectionPages(p, page)) break
    await sleep(120)
  }
  return dedupe(out)
}

const fetchCatalog = async (
  api: (path: string) => Promise<CollectionPage>,
  maxPages = 50
): Promise<Card[]> => {
  const out: Card[] = []
  for (let page = 1; page <= maxPages; page++) {
    const p = await api(
      `/api/collection?owned=all&pageSize=50&page=${page}&sort=rank_asc`
    )
    out.push(...p.items)
    if (!p.items.length || page >= collectionPages(p, page)) break
    await sleep(120)
  }
  return dedupe(out)
}

const toMissingLine = (c: Card): CombinedCardLine => ({
  id: String(c.id),
  name: c.name,
  tier: c.tier,
  rank: c.rank ?? 0,
  value: c.value ?? 0,
  thumb: c.thumb,
  copies: 0,
  holoCopies: 0,
  accounts: [],
})

const missingFromCatalog = (catalog: Card[], ownedIds: Set<string>): CombinedCardLine[] =>
  catalog
    .filter((c) => c.active !== false && !ownedIds.has(String(c.id)))
    .map(toMissingLine)
    .sort((a, b) => (a.rank || 99999) - (b.rank || 99999) || a.name.localeCompare(b.name))

const mergeCollections = (
  stacks: { username: string; cards: Card[] }[]
): CombinedCardLine[] => {
  const merged = new Map<string, CombinedCardLine>()
  for (const { username, cards } of stacks) {
    for (const c of cards) {
      const id = String(c.id)
      const copies = Math.max(0, c.count ?? c.total ?? 0)
      if (copies <= 0 && (c.holoCount ?? 0) <= 0) continue
      const holoCopies = Math.max(0, c.holoCount ?? 0)
      const prev = merged.get(id)
      if (!prev) {
        merged.set(id, {
          id,
          name: c.name,
          tier: c.tier,
          rank: c.rank ?? 0,
          value: c.value ?? 0,
          thumb: c.thumb,
          copies: copies || (holoCopies > 0 ? holoCopies : 0),
          holoCopies,
          accounts: [username],
        })
        continue
      }
      prev.copies += copies
      prev.holoCopies += holoCopies
      if (!prev.accounts.includes(username)) prev.accounts.push(username)
    }
  }
  return [...merged.values()].sort(
    (a, b) => tierIdx(b.tier) - tierIdx(a.tier) || (b.value ?? 0) - (a.value ?? 0) || a.name.localeCompare(b.name)
  )
}

export const scanCombinedInventory = async (
  cfg?: AccountsConfig,
  minDisplayTier = 'Common',
  includeMissing = false
): Promise<CombinedInventoryResult> => {
  const config = cfg ?? (await syncUsernames(loadConfig()))
  const mainName = config.main?.toLowerCase() ?? ''
  const all = clientsFromConfig(config)
  const perAccount: AccountInventoryRow[] = []
  const stacks: { username: string; cards: Card[] }[] = []
  const min = tierIdx(minDisplayTier)

  for (const a of all) {
    let username = a.username
    try {
      username = username ?? (await a.client.me()).username
    } catch {
      console.error(`[${a.label}] skip — invalid session`)
      continue
    }
    const api = async (path: string) => a.client.api<CollectionPage>(path)
    const cards = await fetchAllOwned(api)
    stacks.push({ username, cards })
    perAccount.push(
      await scanAccountInventory(a.label, username, username.toLowerCase() === mainName, a.client)
    )
  }

  const combined = mergeCollections(stacks).filter((c) => tierIdx(c.tier) >= min)
  const tierCounts: Record<string, number> = {}
  let copies = 0
  for (const c of combined) {
    tierCounts[c.tier] = (tierCounts[c.tier] ?? 0) + 1
    copies += c.copies
  }

  const mainHit = findMainClient(config, all)
  let mainStats: CollectionStats | null = null
  if (mainHit) {
    try {
      const home = await mainHit.client.api<{ stats?: CollectionStats }>('/api/home')
      mainStats = home.stats ?? null
    } catch {
      mainStats = null
    }
  }
  const totalLevels = mainStats?.totalLevels ?? 0
  const mainUnique = mainStats?.activeUnique ?? mainStats?.uniqueLevels ?? 0
  const combinedUnique = combined.length
  const ratio = (owned: number) => (totalLevels > 0 ? owned / totalLevels : 0)
  const completion: CompletionProgress = {
    totalLevels,
    combinedUnique,
    combinedMissing: Math.max(0, totalLevels - combinedUnique),
    combinedCompletion: ratio(combinedUnique),
    mainUsername: config.main ?? '',
    mainUnique,
    mainMissing: Math.max(0, totalLevels - mainUnique),
    mainCompletion: mainStats?.completion ?? ratio(mainUnique),
  }

  let missingRoster: CombinedCardLine[] = []
  let missingMain: CombinedCardLine[] = []
  if (includeMissing && mainHit) {
    try {
      const api = async (path: string) => mainHit.client.api<CollectionPage>(path)
      const catalog = await fetchCatalog(api)
      const rosterIds = new Set(combined.map((c) => c.id))
      const mainStack = stacks.find((s) => s.username.toLowerCase() === mainName)
      const mainIds = new Set((mainStack?.cards ?? []).map((c) => String(c.id)))
      missingRoster = missingFromCatalog(catalog, rosterIds)
      missingMain = missingFromCatalog(catalog, mainIds)
      const catalogTotal = catalog.filter((c) => c.active !== false).length || totalLevels
      completion.totalLevels = catalogTotal
      completion.combinedMissing = missingRoster.length
      completion.combinedUnique = Math.max(0, catalogTotal - missingRoster.length)
      completion.combinedCompletion = ratio(completion.combinedUnique)
      completion.mainMissing = missingMain.length
      completion.mainUnique = Math.max(0, catalogTotal - missingMain.length)
      completion.mainCompletion = ratio(completion.mainUnique)
    } catch {
      missingRoster = []
      missingMain = []
    }
  }

  return {
    perAccount,
    combined,
    totals: { copies, unique: combined.length, accounts: stacks.length },
    tierCounts,
    completion,
    missingRoster,
    missingMain,
  }
}

export const printCombinedSummary = (result: CombinedInventoryResult): void => {
  const { totals, tierCounts, completion } = result
  console.log(
    `combined inventory — ${totals.accounts} account(s), ${totals.unique} unique cards, ${totals.copies} total copies`
  )
  const tiers = TIERS.filter((t) => tierCounts[t])
  console.log(tiers.map((t) => `${t} ${tierCounts[t]}`).join(' · '))
  if (completion.totalLevels) {
    const pct = (completion.combinedCompletion * 100).toFixed(1)
    console.log(
      `completionist — combined ${completion.combinedUnique}/${completion.totalLevels} (${pct}%), ${completion.combinedMissing} missing · main ${completion.mainUnique}/${completion.totalLevels}`
    )
  }
  if (result.missingRoster.length || result.missingMain.length) {
    console.log(
      `missing cards — roster ${result.missingRoster.length} · main ${result.missingMain.length}`
    )
  }
}

export const printCombinedInventory = (result: CombinedInventoryResult): void => {
  const { totals, tierCounts, combined, perAccount } = result
  console.log(
    `combined inventory — ${totals.accounts} account(s), ${totals.unique} unique cards, ${totals.copies} total copies`
  )
  const tiers = TIERS.filter((t) => tierCounts[t])
  console.log(tiers.map((t) => `${t} ${tierCounts[t]}`).join(' · '))
  console.log('')
  let curTier = ''
  for (const c of combined) {
    if (c.tier !== curTier) {
      curTier = c.tier
      console.log(`── ${curTier} ──`)
    }
    const holo = c.holoCopies > 0 ? ` · holo×${c.holoCopies}` : ''
    const who =
      c.accounts.length > 3
        ? `${c.accounts.length} accts`
        : c.accounts.join(', ')
    console.log(`  ${c.name} ×${c.copies}${holo}  (${c.value})  [${who}]`)
  }
  console.log('\nper account (Epic+):')
  for (const r of perAccount) {
    const tag = r.isMain ? 'main' : 'farm'
    console.log(
      ` ${tag} ${r.username}: Apex ${r.apex} Mythic ${r.mythic} Leg ${r.legendary} Epic ${r.epic}`
    )
  }
}

export const scanAccountInventory = async (
  label: string,
  username: string,
  isMain: boolean,
  client: { api: <T>(path: string) => Promise<T> }
): Promise<AccountInventoryRow> => {
  const api = async (path: string) => client.api<CollectionPage>(path)
  const [apex, mythic, legendary, epic] = await Promise.all([
    fetchTier(api, 'Apex'),
    fetchTier(api, 'Mythic'),
    fetchTier(api, 'Legendary'),
    fetchTier(api, 'Epic'),
  ])
  const highlights = [...apex, ...mythic, ...legendary, ...epic]
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0))
    .slice(0, 8)
    .map((c) => ({ name: c.name, tier: c.tier, value: c.value ?? 0 }))
  return {
    username,
    label,
    isMain,
    apex: apex.length,
    mythic: mythic.length,
    legendary: legendary.length,
    epic: epic.length,
    highlights,
  }
}