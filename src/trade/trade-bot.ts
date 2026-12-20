import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_DIR, clientsFromConfig, loadConfig, syncUsernames } from '../core/accounts.js'
import { collectionPages, type Card, type CollectionPage, type DgClient, type TradeLine, type TradeScore } from '../core/client.js'

export type TradeBotOpts = {
  dryRun?: boolean
  minTier?: string
  farmUser?: string
  maxTrades?: number
}

type AccountClient = { label: string; username?: string; client: DgClient; dupes?: Card[] }

type RawTrade = {
  id: number
  status: string
  incoming?: boolean
  from: string
  to: string
  fromGives?: TradeCard[]
  toGives?: TradeCard[]
  score?: TradeScore | null
}

type TradeCard = Card & { youOwn?: number; youOwnHolo?: number }

type MissingCard = {
  id: string
  name: string
  rank: number
  tier: string
  value: number
}

type LevelOwner = {
  username: string
  normal?: number
  holo?: number
  canTrade?: boolean
  you?: boolean
}

const TIERS = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic', 'Apex']
const tierIdx = (t: string) => Math.max(0, TIERS.indexOf(t))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const slotKey = (id: string, holo: boolean) => `${id}:${holo ? 1 : 0}`

const cardValue = (c: { value?: number; holoValue?: number; holo?: boolean }) =>
  c.holo ? c.holoValue ?? c.value ?? 0 : c.value ?? 0

const copiesOf = (c: Card, holo: boolean) =>
  holo ? c.holoCount ?? 0 : Math.max(0, (c.count ?? c.total ?? 0) - (c.holoCount ?? 0))

const fetchPages = async (
  client: DgClient,
  params: Record<string, string>,
  maxPages: number
): Promise<Card[]> => {
  const items: Card[] = []
  for (let page = 1; page <= maxPages; page++) {
    const p = await client.api<CollectionPage>(
      `/api/collection?${new URLSearchParams({
        owned: 'owned',
        pageSize: '50',
        page: String(page),
        ...params,
      })}`
    )
    items.push(...(p.items ?? []))
    if (page >= collectionPages(p, page) || !p.items?.length) break
    await sleep(400)
  }
  return items
}

const incomingGain = (get: TradeCard[], give: TradeCard[]) => {
  let gain = 0
  for (const card of get) {
    const owned = Number(card.holo ? card.youOwnHolo ?? 0 : card.youOwn ?? 0)
    if (owned > 0) continue
    gain += 8 + tierIdx(card.tier) * 6 + (card.holo ? 10 : 0)
  }
  let loss = 0
  for (const card of give) {
    const owned = Number(card.holo ? card.youOwnHolo ?? card.count ?? 0 : card.youOwn ?? card.count ?? 0)
    if (owned <= (card.count || 1) && tierIdx(card.tier) >= tierIdx('Epic')) {
      loss += 10 + tierIdx(card.tier) * 5
    }
  }
  return gain - loss
}

const scoreOk = (score: TradeScore | null | undefined) => {
  if (!score) return true
  if (score.oneSided) return false
  if (typeof score.net === 'number' && score.net < -80) return false
  return true
}

const reviewIncoming = async (
  account: AccountClient,
  roster: Set<string>,
  dryRun: boolean,
  budget: { left: number }
) => {
  const list = await account.client.api<{ pending?: RawTrade[] }>('/api/trades')
  for (const row of list.pending ?? []) {
    if (budget.left <= 0) return
    if (!row.incoming || row.status !== 'pending') continue
    if (roster.has(row.from.toLowerCase())) continue
    const trade = await account.client.api<RawTrade>(`/api/trades/${row.id}`)
    const get = trade.fromGives ?? []
    const give = trade.toGives ?? []
    const gain = incomingGain(get, give)
    const fair = scoreOk(trade.score)
    const label = `[${account.label}] #${trade.id} from ${trade.from}`
    if (!fair || gain <= 0) {
      console.log(`${label} skipped — ${!fair ? 'unfair score' : 'no collection upgrade'}`)
      continue
    }
    const names = get
      .filter((c) => Number((c.holo ? c.youOwnHolo : c.youOwn) ?? 0) <= 0)
      .slice(0, 3)
      .map((c) => `${c.tier}${c.holo ? ' holo' : ''} #${c.rank} ${c.name}`)
      .join(', ')
    console.log(`${label} upgrade +${gain}: ${names || 'better cards'}`)
    if (dryRun) {
      budget.left--
      continue
    }
    await sleep(1200)
    await account.client.post(`/api/trades/${trade.id}/accept`, {})
    console.log(`${label} accepted`)
    budget.left--
  }
}

const poolValue = (pool: TradeLine[], cards: Card[]) => {
  const byId = new Map(cards.map((c) => [String(c.id), c]))
  return pool.reduce((sum, piece) => {
    const card = byId.get(piece.level)
    return sum + (card ? cardValue({ ...card, holo: piece.holo }) : 0)
  }, 0)
}

const spareOfferPool = (cards: Card[]): TradeLine[] => {
  const lines: TradeLine[] = []
  for (const card of cards) {
    if (card.active === false) continue
    for (const holo of [false, true]) {
      const n = copiesOf(card, holo)
      const spare = n > 1 ? n - 1 : 0
      for (let i = 0; i < spare; i++) lines.push({ level: String(card.id), holo, n: 1 })
    }
  }
  return lines
}

const pickPayment = (pool: TradeLine[], cards: Card[], target: number): TradeLine[] => {
  const byId = new Map(cards.map((c) => [String(c.id), c]))
  const valued = pool
    .map((piece) => {
      const card = byId.get(piece.level)
      return { piece, value: card ? cardValue({ ...card, holo: piece.holo }) : 0 }
    })
    .sort((a, b) => (target >= 800 ? b.value - a.value : a.value - b.value))
  const offer: TradeLine[] = []
  let got = 0
  for (const row of valued) {
    if (got >= target || offer.reduce((a, x) => a + x.n, 0) >= 16) break
    const key = slotKey(row.piece.level, row.piece.holo)
    const existing = offer.find((x) => slotKey(x.level, x.holo) === key)
    if (existing) existing.n += 1
    else offer.push({ ...row.piece })
    got += row.value
  }
  return offer
}

const sendUpgradeOffer = async (
  account: AccountClient,
  partner: string,
  target: MissingCard,
  dryRun: boolean
) => {
  const profile = await account.client.api<{ canTrade?: boolean; blocked?: boolean }>(
    `/api/users/${encodeURIComponent(partner)}`
  )
  if (profile.blocked || profile.canTrade === false) return false
  const request: TradeLine[] = [{ level: String(target.id), holo: false, n: 1 }]
  const mine = account.dupes ?? (await fetchPages(account.client, { dupes: '1', sort: 'value_desc' }, 4))
  account.dupes = mine
  const pool = spareOfferPool(mine)
  if (!pool.length) return false
  if (poolValue(pool, mine) < Math.max(target.value * 0.7, 40)) return false
  let offer = pickPayment(pool, mine, Math.max(target.value, 40))
  if (!offer.length) return false
  let score = await account.client.post<TradeScore>('/api/trades/score', {
    to: partner,
    offer: offer.map((c) => ({ level: c.level, holo: c.holo, n: c.n })),
    request: request.map((c) => ({ level: c.level, holo: c.holo, n: c.n })),
  })
  if (score.oneSided || (score.value?.need && (score.value.get ?? 0) < score.value.need)) {
    offer = pickPayment(pool, mine, Math.max(score.value?.need ?? 0, target.value * 1.1))
    score = await account.client.post<TradeScore>('/api/trades/score', {
      to: partner,
      offer: offer.map((c) => ({ level: c.level, holo: c.holo, n: c.n })),
      request: request.map((c) => ({ level: c.level, holo: c.holo, n: c.n })),
    })
  }
  if (!scoreOk(score) || !offer.length) {
    console.log(`[${account.label}] could not make a fair offer to ${partner} for #${target.rank} ${target.name}`)
    return false
  }
  console.log(
    `[${account.label}] offer ${partner}: ${offer.reduce((a, x) => a + x.n, 0)} dupes for ${target.tier} #${target.rank} ${target.name}`
  )
  if (dryRun) return true
  await sleep(1500)
  const sent = await account.client.post<{ id: number }>('/api/trades', {
    to: partner,
    offer: offer.map((c) => ({ level: c.level, holo: c.holo, n: c.n })),
    request: request.map((c) => ({ level: c.level, holo: c.holo, n: c.n })),
    message: '',
    confirm: true,
  })
  console.log(`[${account.label}] sent trade #${sent.id} to ${partner}`)
  return true
}

const loadMissingCards = async (client: DgClient, minTier: string): Promise<MissingCard[]> => {
  const cacheFile = join(CONFIG_DIR, 'inventory-cache.json')
  if (existsSync(cacheFile)) {
    try {
      const cache = JSON.parse(readFileSync(cacheFile, 'utf8')) as { missingRoster?: MissingCard[] }
      const rows = (cache.missingRoster ?? []).filter((c) => c.id && tierIdx(c.tier) >= tierIdx(minTier))
      if (rows.length) {
        return rows.sort((a, b) => tierIdx(b.tier) - tierIdx(a.tier) || a.rank - b.rank)
      }
    } catch {
    }
  }
  const owned = new Set((await fetchPages(client, { sort: 'rank_asc' }, 40)).map((c) => String(c.id)))
  const missing: MissingCard[] = []
  for (let page = 1; page <= 40; page++) {
    const p = await client.api<CollectionPage>(
      `/api/collection?${new URLSearchParams({
        owned: 'all',
        pageSize: '50',
        page: String(page),
        sort: 'rank_asc',
      })}`
    )
    for (const card of p.items ?? []) {
      if (card.active === false || owned.has(String(card.id))) continue
      if (tierIdx(card.tier) < tierIdx(minTier)) continue
      missing.push({
        id: String(card.id),
        name: card.name,
        rank: card.rank,
        tier: card.tier,
        value: card.value ?? 0,
      })
    }
    if (page >= collectionPages(p, page) || !p.items?.length) break
    await sleep(350)
  }
  return missing.sort((a, b) => tierIdx(b.tier) - tierIdx(a.tier) || a.rank - b.rank)
}

const huntMissingCards = async (
  accounts: AccountClient[],
  roster: Set<string>,
  minTier: string,
  dryRun: boolean,
  budget: { left: number }
) => {
  const hunter = accounts.find((a) => a.username) ?? accounts[0]
  if (!hunter) return
  const missing = await loadMissingCards(hunter.client, minTier)
  console.log(`hunting ${missing.length} missing ${minTier}+ card${missing.length === 1 ? '' : 's'}`)
  for (const card of missing.slice(0, 6)) {
    if (budget.left <= 0) return
    let owners: LevelOwner[] = []
    try {
      const data = await hunter.client.api<{ owners?: LevelOwner[] }>(
        `/api/levels/${encodeURIComponent(card.id)}/owners`
      )
      owners = data.owners ?? []
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.log(`owners lookup failed for #${card.rank} ${card.name}: ${msg}`)
      continue
    }
    const candidates = owners
      .filter((u) => u.username && !u.you && u.canTrade !== false && !roster.has(u.username.toLowerCase()))
      .sort((a, b) => ((b.normal ?? 0) + (b.holo ?? 0)) - ((a.normal ?? 0) + (a.holo ?? 0)))
      .slice(0, 5)
    if (!candidates.length) {
      console.log(`no outside traders found for ${card.tier} #${card.rank} ${card.name}`)
      await sleep(800)
      continue
    }
    console.log(`hunt ${card.tier} #${card.rank} ${card.name} · ${candidates.length} trader${candidates.length === 1 ? '' : 's'}`)
    let sent = false
    for (const owner of candidates) {
      if (budget.left <= 0) return
      for (const account of accounts) {
        try {
          const ok = await sendUpgradeOffer(account, owner.username, card, dryRun)
          if (!ok) continue
          budget.left--
          sent = true
          break
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.log(`[${account.label}] offer ${owner.username} failed: ${msg}`)
        }
        await sleep(1200)
      }
      if (sent) break
    }
    if (!sent) console.log(`no affordable fair offer yet for ${card.tier} #${card.rank} ${card.name}`)
    await sleep(900)
  }
}

export const huntOneMissingCard = async (card: MissingCard, dryRun = false): Promise<boolean> => {
  const cfg = await syncUsernames(loadConfig())
  const all = clientsFromConfig(cfg)
  const roster = new Set(all.map((a) => (a.username ?? '').toLowerCase()).filter(Boolean))
  const accounts = all.filter((a) => a.username)
  const hunter = accounts.find((a) => a.username) ?? accounts[0]
  if (!hunter) throw new Error('no accounts')
  const data = await hunter.client.api<{ owners?: LevelOwner[] }>(
    `/api/levels/${encodeURIComponent(card.id)}/owners`
  )
  const candidates = (data.owners ?? [])
    .filter((u) => u.username && !u.you && u.canTrade !== false && !roster.has(u.username.toLowerCase()))
    .sort((a, b) => ((b.normal ?? 0) + (b.holo ?? 0)) - ((a.normal ?? 0) + (a.holo ?? 0)))
    .slice(0, 5)
  if (!candidates.length) {
    console.log(`no outside traders found for ${card.tier} #${card.rank} ${card.name}`)
    return false
  }
  console.log(`hunt ${card.tier} #${card.rank} ${card.name} · ${candidates.length} trader${candidates.length === 1 ? '' : 's'}`)
  for (const owner of candidates) {
    for (const account of accounts) {
      try {
        const ok = await sendUpgradeOffer(account, owner.username, card, dryRun)
        if (ok) return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.log(`[${account.label}] offer ${owner.username} failed: ${msg}`)
      }
      await sleep(1200)
    }
  }
  console.log(`no affordable fair offer yet for ${card.tier} #${card.rank} ${card.name}`)
  return false
}

export const runTradeBot = async (opts: TradeBotOpts = {}): Promise<void> => {
  const dryRun = !!opts.dryRun
  const minTier = opts.minTier || 'Epic'
  const maxTrades = Math.max(1, Number(opts.maxTrades) || 6)
  let cycle = 0
  console.log(
    `trade bot — hunt missing cards from other players — min ${minTier}${dryRun ? ' — dry run' : ''}`
  )
  while (true) {
    cycle++
    const cfg = cycle === 1 || cycle % 5 === 0 ? await syncUsernames(loadConfig()) : loadConfig()
    const all = clientsFromConfig(cfg)
    const roster = new Set(all.map((a) => (a.username ?? '').toLowerCase()).filter(Boolean))
    let accounts = all.filter((a) => a.username)
    if (opts.farmUser) {
      accounts = accounts.filter((a) => a.username?.toLowerCase() === opts.farmUser!.toLowerCase())
      if (!accounts.length) throw new Error(`no farm account "${opts.farmUser}"`)
    }
    const mainName = (cfg.main ?? '').toLowerCase()
    accounts = [...accounts].sort((a, b) => {
      const am = a.username?.toLowerCase() === mainName ? 0 : 1
      const bm = b.username?.toLowerCase() === mainName ? 0 : 1
      return am - bm
    })
    console.log(`trade bot cycle ${cycle}`)
    const budget = { left: maxTrades }
    try {
      for (const account of accounts) {
        if (budget.left <= 0) break
        await reviewIncoming(account, roster, dryRun, budget)
      }
      if (budget.left > 0) await huntMissingCards(accounts, roster, minTier, dryRun, budget)
      console.log(`cycle ${cycle} done`)
    } catch (err) {
      const code = err instanceof Error ? (err as Error & { status?: number }).status : undefined
      const msg = err instanceof Error ? err.message : String(err)
      if (code === 429 || /429/.test(msg)) {
        console.log('rate limited — waiting 3 minutes')
        await sleep(180_000)
        continue
      }
      console.log(`trade bot cycle error: ${msg}`)
    }
    await sleep(50_000)
  }
}
