import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AccountsConfig } from '../core/accounts.js'
import { CONFIG_DIR, findMainClient } from '../core/accounts.js'
import { collectionPages, type Card, type CollectionPage, type DgClient, type TradeLine, type TradeScore } from '../core/client.js'

const FILLER_CACHE_FILE = join(CONFIG_DIR, 'main-fillers.json')

const TIERS = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic', 'Apex']
const tierIdx = (t: string) => Math.max(0, TIERS.indexOf(t))

const tradeIsBalanced = (s: TradeScore) => s.oneSided == null || s.oneSided === false

const asSide = (lines: TradeLine[]) =>
  lines.map((c) => ({ level: c.level, holo: c.holo, n: c.n }))

const mergeRequest = (lines: TradeLine[], add: TradeLine): TradeLine[] => {
  const key = `${add.level}:${add.holo ? 1 : 0}`
  const out = lines.map((x) => ({ ...x }))
  const i = out.findIndex((x) => `${x.level}:${x.holo ? 1 : 0}` === key)
  if (i >= 0) out[i].n += add.n
  else out.push({ ...add })
  if (out.reduce((a, x) => a + x.n, 0) > 20) return lines
  return out
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let scoreQueue: Promise<void> = Promise.resolve()
let lastScoreMs = 0
const SCORE_MIN_GAP_MS = 3000

const scoreTrade = async (
  farm: DgClient,
  mainName: string,
  offer: TradeLine[],
  request: TradeLine[]
): Promise<TradeScore> => {
  const run = async () => {
    const gap = Math.max(0, SCORE_MIN_GAP_MS - (Date.now() - lastScoreMs))
    if (gap > 0) await sleep(gap)
    for (let i = 0; i < 8; i++) {
      try {
        lastScoreMs = Date.now()
        return await farm.post<TradeScore>('/api/trades/score', {
          to: mainName,
          offer: asSide(offer),
          request: asSide(request),
        })
      } catch (err) {
        const code = err instanceof Error ? (err as Error & { status?: number }).status : undefined
        if (code === 429 && i < 7) {
          await sleep(8000 * (i + 1))
          continue
        }
        throw err
      }
    }
    throw new Error('score failed after retries')
  }
  const job = scoreQueue.then(run)
  scoreQueue = job.then(() => undefined, () => undefined)
  return job
}

const tiersFrom = (minTier: string) => TIERS.slice(tierIdx(minTier)).join(',')

const fetchCollectionSlice = async (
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
    items.push(...p.items)
    if (page >= collectionPages(p, page) || !p.items.length) break
  }
  const byId = new Map<string, Card>()
  for (const c of items) {
    const id = String(c.id)
    const prev = byId.get(id)
    if (!prev) {
      byId.set(id, c)
      continue
    }
    const prevN = prev.count ?? prev.total ?? 0
    const nextN = c.count ?? c.total ?? 0
    if (nextN > prevN) byId.set(id, c)
  }
  return [...byId.values()]
}

const fetchFarmHighDupes = (client: DgClient, minTier: string, includeSingles: boolean) =>
  fetchCollectionSlice(
    client,
  {
    sort: includeSingles ? 'recent' : 'rank_asc',
    tier: tiersFrom(minTier),
    ...(includeSingles ? {} : { dupes: '1' }),
  },
  includeSingles ? 6 : 3
  )

const tradeableCopies = (c: Card, holo: boolean): number => {
  if (c.active === false) return 0
  const n = holo ? (c.holoCount ?? 0) : Math.max(0, (c.count ?? c.total ?? 0) - (c.holoCount ?? 0))
  if (n <= 1) return 0
  return n - 1
}

const cardValue = (c: Card, holo: boolean): number => {
  if (holo) return c.holoValue ?? c.value ?? 0
  return c.value ?? 0
}

const lineValue = (byId: Map<string, Card>, line: TradeLine): number => {
  const c = byId.get(line.level)
  if (!c) return 0
  return cardValue(c, line.holo) * line.n
}

const requestValue = (byId: Map<string, Card>, request: TradeLine[]): number =>
  request.reduce((a, l) => a + lineValue(byId, l), 0)

type FillerEntry = {
  id: string
  holo: boolean
  spare: number
  tier: string
  value: number
  holoValue?: number
}

type FillerCacheFile = {
  username: string
  nextPage: number
  entries: FillerEntry[]
}

const slotKey = (id: string, holo: boolean) => `${id}:${holo ? 1 : 0}`

const entryAsCard = (e: FillerEntry): Card => ({
  id: e.id,
  name: '',
  rank: 0,
  tier: e.tier,
  holo: e.holo,
  value: e.value,
  holoValue: e.holoValue,
})

class MainFillerCache {
  private entries = new Map<string, FillerEntry>()
  private nextPage = 1
  private username: string

  private constructor(username: string) {
    this.username = username
  }

  static async loadOrFetch(client: DgClient, username: string): Promise<MainFillerCache> {
    const c = new MainFillerCache(username)
    if (c.readDisk()) {
      console.log(`main fillers: cache (${c.totalSpare()} spare dupes)`)
      if (c.totalSpare() < 30) await c.topUp(client)
      return c
    }
    await c.topUp(client, 2)
    console.log(`main fillers: loaded ${c.totalSpare()} spare dupes`)
    return c
  }

  private readDisk(): boolean {
    if (!existsSync(FILLER_CACHE_FILE)) return false
    try {
      const raw = JSON.parse(readFileSync(FILLER_CACHE_FILE, 'utf8')) as FillerCacheFile
      if (raw.username?.toLowerCase() !== this.username.toLowerCase()) return false
      this.nextPage = raw.nextPage ?? 1
      for (const e of raw.entries ?? []) {
        if (e.spare > 0) this.entries.set(slotKey(e.id, e.holo), e)
      }
      return this.entries.size > 0
    } catch {
      return false
    }
  }

  private writeDisk(): void {
    mkdirSync(CONFIG_DIR, { recursive: true })
    const file: FillerCacheFile = {
      username: this.username,
      nextPage: this.nextPage,
      entries: [...this.entries.values()].filter((e) => e.spare > 0),
    }
    writeFileSync(FILLER_CACHE_FILE, JSON.stringify(file, null, 2), { mode: 0o600 })
  }

  ingestCards(cards: Card[]): void {
    const max = tierIdx('Epic')
    for (const card of cards) {
      if (tierIdx(card.tier) > max) continue
      for (const holo of [false, true]) {
        const spare = tradeableCopies(card, holo)
        if (spare <= 0) continue
        const id = String(card.id)
        const key = slotKey(id, holo)
        if (this.entries.has(key)) continue
        this.entries.set(key, {
          id,
          holo,
          spare,
          tier: card.tier,
          value: card.value ?? 0,
          holoValue: card.holoValue,
        })
      }
    }
  }

  async topUp(client: DgClient, pages = 1): Promise<void> {
    for (let i = 0; i < pages; i++) {
      const p = await client.api<CollectionPage>(
        `/api/collection?${new URLSearchParams({
          owned: 'owned',
          pageSize: '50',
          page: String(this.nextPage),
          dupes: '1',
          sort: 'value_asc',
          tier: 'Common,Uncommon,Rare,Epic',
        })}`
      )
      this.ingestCards(p.items)
      this.nextPage++
      if (!p.items.length || this.nextPage > collectionPages(p, this.nextPage - 1)) break
    }
    this.writeDisk()
  }

  async topUpLegendaryDupes(client: DgClient, pages = 3): Promise<void> {
    for (let page = 1; page <= pages; page++) {
      const p = await client.api<CollectionPage>(
        `/api/collection?${new URLSearchParams({
          owned: 'owned',
          pageSize: '50',
          page: String(page),
          dupes: '1',
          sort: 'value_asc',
          tier: 'Legendary',
        })}`
      )
      this.ingestEpicLegendary(p.items)
      if (!p.items.length || page >= collectionPages(p, page)) break
    }
    this.writeDisk()
  }

  private ingestEpicLegendary(cards: Card[]): void {
    const max = tierIdx('Legendary')
    for (const card of cards) {
      if (tierIdx(card.tier) > max) continue
      for (const holo of [false, true]) {
        const spare = tradeableCopies(card, holo)
        const id = String(card.id)
        const key = slotKey(id, holo)
        const cur = this.entries.get(key)
        if (spare <= 0) {
          if (cur) this.entries.delete(key)
          continue
        }
        if (cur) {
          cur.spare = spare
          cur.tier = card.tier
          cur.value = card.value ?? cur.value
          cur.holoValue = card.holoValue ?? cur.holoValue
          continue
        }
        this.entries.set(key, {
          id,
          holo,
          spare,
          tier: card.tier,
          value: card.value ?? 0,
          holoValue: card.holoValue,
        })
      }
    }
  }

  async topUpEpicDupes(client: DgClient, pages = 4): Promise<void> {
    for (let page = 1; page <= pages; page++) {
      const p = await client.api<CollectionPage>(
        `/api/collection?${new URLSearchParams({
          owned: 'owned',
          pageSize: '50',
          page: String(page),
          dupes: '1',
          sort: 'value_asc',
          tier: 'Epic',
        })}`
      )
      this.ingestCards(p.items)
      if (!p.items.length || page >= collectionPages(p, page)) break
    }
    this.writeDisk()
  }

  totalSpare(): number {
    let n = 0
    for (const e of this.entries.values()) n += e.spare
    return n
  }

  cardMap(): Map<string, Card> {
    const m = new Map<string, Card>()
    for (const e of this.entries.values()) m.set(e.id, entryAsCard(e))
    return m
  }

  fillerPool(maxTier: string, highValue = false): TradeLine[] {
    const max = tierIdx(maxTier)
    const lines: TradeLine[] = []
    const sorted = [...this.entries.values()].sort((a, b) => {
      const av = a.holo ? a.holoValue ?? a.value : a.value
      const bv = b.holo ? b.holoValue ?? b.value : b.value
      return highValue ? bv - av : av - bv
    })
    for (const e of sorted) {
      if (tierIdx(e.tier) > max) continue
      for (let i = 0; i < e.spare; i++) {
        lines.push({ level: e.id, holo: e.holo, n: 1 })
      }
    }
    return lines
  }

  consume(request: TradeLine[]): void {
    for (const line of request) {
      const key = slotKey(line.level, line.holo)
      const e = this.entries.get(key)
      if (!e) continue
      e.spare = Math.max(0, e.spare - line.n)
      if (e.spare <= 0) this.entries.delete(key)
    }
    this.writeDisk()
  }

  consumeDry(request: TradeLine[]): boolean {
    const need = new Map<string, number>()
    for (const line of request) {
      const key = slotKey(line.level, line.holo)
      need.set(key, (need.get(key) ?? 0) + line.n)
    }
    for (const [key, n] of need) {
      const e = this.entries.get(key)
      if (!e || e.spare < n) return false
    }
    return true
  }
}

const buildRequestToTarget = (
  pool: TradeLine[],
  byId: Map<string, Card>,
  targetValue: number,
  inv?: Map<string, number>
): TradeLine[] => {
  const valued = pool
    .map((p) => ({ p, v: lineValue(byId, p) }))
    .filter((x) => x.v > 0)
    .sort((a, b) => a.v - b.v)
  for (const { p, v } of valued) {
    if (v < targetValue) continue
    const key = slotKey(p.level, p.holo)
    if (inv) {
      const left = inv.get(key) ?? 0
      if (left <= 0) continue
    }
    return mergeRequest([], { ...p, n: 1 })
  }
  const sorted =
    targetValue > 1200
      ? [...pool].sort((a, b) => lineValue(byId, b) - lineValue(byId, a))
      : pool
  const used = new Map<string, number>()
  let request: TradeLine[] = []
  let got = 0
  for (const piece of sorted) {
    if (got >= targetValue) break
    const key = slotKey(piece.level, piece.holo)
    if (inv) {
      const left = (inv.get(key) ?? 0) - (used.get(key) ?? 0)
      if (left <= 0) continue
      used.set(key, (used.get(key) ?? 0) + 1)
    }
    const next = mergeRequest(request, { ...piece, n: 1 })
    if (next === request) break
    request = next
    got += lineValue(byId, piece)
  }
  return request
}

const extendRequest = (
  request: TradeLine[],
  pool: TradeLine[],
  byId: Map<string, Card>,
  extraValue: number,
  inv?: Map<string, number>
): TradeLine[] => {
  let out = request
  let added = 0
  let poolAt = 0
  const used = new Map<string, number>()
  if (inv) {
    for (const line of request) {
      const key = slotKey(line.level, line.holo)
      used.set(key, (used.get(key) ?? 0) + line.n)
    }
  }
  const countIn = (lines: TradeLine[]) => lines.reduce((a, x) => a + x.n, 0)
  while (added < extraValue && poolAt < pool.length && countIn(out) < 20) {
    const piece = pool[poolAt++]
    const key = slotKey(piece.level, piece.holo)
    if (inv) {
      const left = (inv.get(key) ?? 0) - (used.get(key) ?? 0)
      if (left <= 0) continue
      used.set(key, (used.get(key) ?? 0) + 1)
    }
    const before = countIn(out)
    out = mergeRequest(out, { ...piece, n: 1 })
    if (countIn(out) === before) continue
    added += lineValue(byId, piece)
  }
  return out
}

const copiesOfferable = (c: Card, holo: boolean, allowSingles: boolean): number => {
  if (c.active === false) return 0
  const spare = tradeableCopies(c, holo)
  if (spare > 0) return spare
  if (!allowSingles) return 0
  const n = holo ? (c.holoCount ?? 0) : Math.max(0, (c.count ?? c.total ?? 0) - (c.holoCount ?? 0))
  return n >= 1 ? 1 : 0
}

const fetchFarmJunkDupes = (client: DgClient) =>
  fetchCollectionSlice(
    client,
    { dupes: '1', sort: 'value_asc', tier: 'Common,Uncommon,Rare' },
    4
  )

const pickJunkOfferQueue = (items: Card[]): TradeLine[][] => {
  const max = tierIdx('Rare')
  const ranked = items
    .filter((c) => tierIdx(c.tier) <= max)
    .sort((a, b) => cardValue(a, false) - cardValue(b, false))
  const out: TradeLine[][] = []
  for (const c of ranked) {
    for (const holo of [false, true]) {
      if (tradeableCopies(c, holo) <= 0) continue
      out.push([{ level: String(c.id), holo, n: 1 }])
    }
  }
  return out
}

const pickOfferQueue = (items: Card[], minTier: string, allowSingles = false): TradeLine[][] => {
  const min = tierIdx(minTier)
  const ranked = items
    .filter((c) => tierIdx(c.tier) >= min)
    .sort((a, b) => tierIdx(b.tier) - tierIdx(a.tier) || cardValue(b, true) - cardValue(a, true))
  const out: TradeLine[][] = []
  for (const c of ranked) {
    if (c.active === false) continue
    const slots: boolean[] = []
    if (copiesOfferable(c, true, allowSingles) > 0) slots.push(true)
    if (copiesOfferable(c, false, allowSingles) > 0) slots.push(false)
  if (!slots.length) continue
    const oneCopy = allowSingles && (c.count ?? c.total ?? 0) <= 1
    const pick = oneCopy ? [slots.includes(false) ? false : slots[0]!] : slots
    for (const holo of pick) {
      out.push([{ level: String(c.id), holo, n: 1 }])
    }
  }
  return out
}

const offerCardCount = (lines: TradeLine[]) => lines.reduce((a, l) => a + l.n, 0)

const maxCardsPerBundle = (minTier: string) => {
  if (tierIdx(minTier) >= tierIdx('Mythic')) return 4
  if (tierIdx(minTier) >= tierIdx('Legendary')) return 8
  return 12
}

const pickBundledOfferQueue = (
  items: Card[],
  minTier: string,
  allowSingles: boolean,
  maxCards = 12
): TradeLine[][] => {
  const cap = Math.min(20, maxCards)
  const stock = new Map<string, number>()
  for (const c of items) {
    if (c.active === false) continue
    const id = String(c.id)
    for (const holo of [false, true]) {
      const n = copiesOfferable(c, holo, allowSingles)
      if (n > 0) stock.set(slotKey(id, holo), n)
    }
  }
  const pieces = pickOfferQueue(items, minTier, allowSingles).map((o) => o[0]!)
  const bundles: TradeLine[][] = []
  let cur: TradeLine[] = []
  const flush = () => {
    if (cur.length) bundles.push(cur)
    cur = []
  }
  for (const piece of pieces) {
    const key = slotKey(piece.level, piece.holo)
    if ((stock.get(key) ?? 0) <= 0) continue
    const merged = mergeRequest(cur, piece)
    const nextN = offerCardCount(merged)
    const blocked = merged === cur && cur.length > 0
    if (blocked || nextN > cap) {
      flush()
      cur = [piece]
    } else {
      cur = merged
    }
    stock.set(key, (stock.get(key) ?? 0) - 1)
  }
  flush()
  return bundles
}

const pickGoodOfferQueue = (
  farmCards: Card[],
  minTier: string,
  allowSingles: boolean,
  bundle: boolean
): TradeLine[][] =>
  bundle && allowSingles
    ? pickBundledOfferQueue(farmCards, minTier, allowSingles, maxCardsPerBundle(minTier))
    : pickOfferQueue(farmCards, minTier, allowSingles)

const offerWithinInventory = (
  items: Card[],
  offer: TradeLine[],
  allowSingles: boolean
): boolean => {
  const byId = new Map(items.map((c) => [String(c.id), c]))
  const need = new Map<string, number>()
  for (const line of offer) {
    const key = slotKey(line.level, line.holo)
    need.set(key, (need.get(key) ?? 0) + line.n)
  }
  for (const [key, want] of need) {
    const sep = key.lastIndexOf(':')
    const id = key.slice(0, sep)
    const holo = key.slice(sep + 1) === '1'
    const c = byId.get(id)
    if (!c || want > copiesOfferable(c, holo, allowSingles)) return false
  }
  return true
}

const consumeFarmOfferLines = (items: Card[], offer: TradeLine[], allowSingles: boolean): Card[] => {
  let cards = items
  for (const line of offer) {
    cards = allowSingles ? consumeFarmOfferSingle(cards, [line]) : consumeFarmOffer(cards, [line])
  }
  return cards
}

const consumeFarmOfferSingle = (items: Card[], offer: TradeLine[]): Card[] => {
  const line = offer[0]
  if (!line) return items
  return items
    .map((c) => {
      if (String(c.id) !== line.level) return c
      const copy = { ...c }
      if (line.holo) {
        const hc = copy.holoCount ?? 0
        if (hc < 1) return null
        copy.holoCount = hc - line.n
      } else {
        const total = copy.count ?? copy.total ?? 0
        if (total < 1) return null
        const nextTotal = total - line.n
        copy.count = nextTotal
        copy.total = (copy.total ?? total) - line.n
        if (nextTotal <= 0) return null
      }
      return copy
    })
    .filter((c): c is Card => c !== null)
}

const consumeFarmOffer = (items: Card[], offer: TradeLine[]): Card[] => {
  const line = offer[0]
  if (!line) return items
  return items
    .map((c) => {
      if (String(c.id) !== line.level) return c
      const copy = { ...c }
      if (line.holo) {
        const hc = copy.holoCount ?? 0
        if (hc <= 1) return null
        copy.holoCount = hc - line.n
        return copy
      } else {
        const total = copy.count ?? copy.total ?? 0
        const hc = copy.holoCount ?? 0
        const norm = total - hc
        if (norm <= 1) return null
        const next = { ...copy, count: total - line.n, total: (copy.total ?? total) - line.n }
        return next
      }
      return copy
    })
    .filter((c): c is Card => c !== null)
}

const formatScore = (s: TradeScore): string => {
  const v = s.value
  if (!v) return `net ${s.net ?? '?'} pts`
  return `value give ${v.give} ← → get ${v.get}${v.need ? ` (need ≥ ${v.need} on short side)` : ''} · score net ${s.net ?? '?'}`
}

const balanceRequest = async (
  farm: DgClient,
  mainCache: MainFillerCache,
  mainName: string,
  offer: TradeLine[],
  minTier = 'Rare'
): Promise<{ request: TradeLine[]; score: TradeScore } | null> => {
  const byId = mainCache.cardMap()
  let s = await scoreTrade(farm, mainName, offer, [])
  if (tradeIsBalanced(s)) return { request: [], score: s }

  const give = s.value?.give ?? 0
  const firstTarget = s.value?.need ?? Math.ceil(give * 0.52)
  const fillerMax =
    give > 2400 || tierIdx(minTier) >= tierIdx('Legendary')
      ? 'Legendary'
      : give > 800 || tierIdx(minTier) >= tierIdx('Epic')
        ? 'Epic'
        : 'Rare'
  const pool = mainCache.fillerPool(fillerMax, firstTarget > 1000 || give > 2400)
  if (!pool.length) return null
  let request = buildRequestToTarget(pool, byId, firstTarget)
  if (!request.length) return null

  s = await scoreTrade(farm, mainName, offer, request)
  if (tradeIsBalanced(s)) return { request, score: s }

  if (s.value?.need) {
    const need = s.value.need
    if (need > requestValue(byId, request)) {
      request = buildRequestToTarget(pool, byId, need)
      s = await scoreTrade(farm, mainName, offer, request)
      if (tradeIsBalanced(s)) return { request, score: s }
    }
  }

  const bump = Math.max(300, Math.ceil(give * 0.08))
  request = extendRequest(request, pool, byId, bump)
  s = await scoreTrade(farm, mainName, offer, request)
  if (tradeIsBalanced(s)) return { request, score: s }

  return null
}

const copiesPayable = (c: Card, holo: boolean, allowSingles: boolean): number => {
  if (c.active === false) return 0
  const n = holo ? (c.holoCount ?? 0) : Math.max(0, (c.count ?? c.total ?? 0) - (c.holoCount ?? 0))
  if (n <= 0) return 0
  const spare = tradeableCopies(c, holo)
  if (spare > 0) return spare
  return allowSingles ? 1 : 0
}

const fetchMainPaymentCards = (client: DgClient, tier: string, dupesOnly: boolean) =>
  fetchCollectionSlice(
    client,
    {
      sort: 'value_desc',
      tier,
      ...(dupesOnly ? { dupes: '1' } : {}),
    },
    dupesOnly ? 8 : 4
  )

const paymentPool = (
  items: Card[],
  tiers: string[],
  highValue: boolean,
  allowSingles: boolean
): TradeLine[] => {
  const ok = new Set(tiers)
  const lines: TradeLine[] = []
  for (const c of items) {
    if (!ok.has(c.tier)) continue
    for (const holo of [false, true]) {
      const spare = copiesPayable(c, holo, allowSingles)
      for (let i = 0; i < spare; i++) {
        lines.push({ level: String(c.id), holo, n: 1 })
      }
    }
  }
  const byId = new Map(items.map((c) => [String(c.id), c]))
  return lines.sort((a, b) => {
    const av = lineValue(byId, a)
    const bv = lineValue(byId, b)
    return highValue ? bv - av : av - bv
  })
}

const payableInventory = (
  items: Card[],
  tiers: string[],
  allowSingles: boolean
): Map<string, number> => {
  const ok = new Set(tiers)
  const m = new Map<string, number>()
  for (const c of items) {
    if (!ok.has(c.tier)) continue
    for (const holo of [false, true]) {
      const n = copiesPayable(c, holo, allowSingles)
      if (n > 0) m.set(slotKey(String(c.id), holo), n)
    }
  }
  return m
}

const splitOfferSingles = (lines: TradeLine[]): TradeLine[][] => {
  const out: TradeLine[][] = []
  for (const line of lines) {
    for (let i = 0; i < line.n; i++) {
      out.push([{ level: line.level, holo: line.holo, n: 1 }])
    }
  }
  return out
}

const clampRequestToInventory = (
  request: TradeLine[],
  inv: Map<string, number>
): TradeLine[] | null => {
  const used = new Map<string, number>()
  const out: TradeLine[] = []
  for (const line of request) {
    const key = slotKey(line.level, line.holo)
    const have = inv.get(key) ?? 0
    const taken = used.get(key) ?? 0
    const left = have - taken
    if (left <= 0) continue
    const n = Math.min(line.n, left)
    used.set(key, taken + n)
    out.push({ ...line, n })
  }
  return out.length ? out : null
}

const balanceWithPaymentCards = async (
  farm: DgClient,
  mainName: string,
  offer: TradeLine[],
  payCards: Card[],
  payTiers: string[],
  highValue: boolean,
  allowSingles: boolean
): Promise<{ request: TradeLine[]; score: TradeScore } | null> => {
  const byId = new Map(payCards.map((c) => [String(c.id), c]))
  const inv = payableInventory(payCards, payTiers, allowSingles)
  const pool = paymentPool(payCards, payTiers, highValue, allowSingles)
  if (!pool.length) return null
  let s = await scoreTrade(farm, mainName, offer, [])
  if (tradeIsBalanced(s)) return { request: [], score: s }
  const give = s.value?.give ?? 0
  const firstTarget = s.value?.need ?? Math.ceil(give * 0.52)
  let request = buildRequestToTarget(pool, byId, firstTarget, inv)
  if (!request.length) return null
  s = await scoreTrade(farm, mainName, offer, request)
  if (tradeIsBalanced(s)) return { request, score: s }
  if (s.value?.need && s.value.need > requestValue(byId, request)) {
    request = buildRequestToTarget(pool, byId, s.value.need, inv)
    s = await scoreTrade(farm, mainName, offer, request)
    if (tradeIsBalanced(s)) return { request, score: s }
  }
  const bump = Math.max(300, Math.ceil(give * 0.08))
  request = extendRequest(request, pool, byId, bump, inv)
  s = await scoreTrade(farm, mainName, offer, request)
  if (tradeIsBalanced(s)) return { request, score: s }
  return null
}

const sendFarmTradeAndAccept = async (
  cfg: AccountsConfig,
  farm: DgClient,
  main: DgClient,
  mainName: string,
  farmUser: string,
  offer: TradeLine[],
  request: TradeLine[],
  label: string,
  mainPayCheck?: { tiers: string[]; tierQuery: string; dupesOnly: boolean; allowSingles: boolean }
): Promise<number | null> => {
  let req = request
  if (mainPayCheck) {
    const fresh = await fetchMainPaymentCards(main, mainPayCheck.tierQuery, mainPayCheck.dupesOnly)
    const inv = payableInventory(fresh, mainPayCheck.tiers, mainPayCheck.allowSingles)
    const clamped = clampRequestToInventory(req, inv)
    if (!clamped) throw new Error('main cannot satisfy trade request')
    req = clamped
  }
  await sleep(2500)
  const t = await farm.post<{ id: number }>('/api/trades', {
    to: mainName,
    offer: asSide(offer),
    request: asSide(req),
    message: '',
    confirm: true,
  })
  console.log(`[${label}] ladder sent #${t.id} (${farmUser} → ${mainName})`)
  await sleep(4000)
  const farms = new Set([farmUser.toLowerCase()])
  await acceptIncomingFromFarms(cfg, main, farms)
  return t.id
}

const ladderMythicOnce = async (
  cfg: AccountsConfig,
  farm: { label: string; username?: string; client: DgClient },
  mainHit: { client: DgClient },
  mythicOffer: TradeLine[]
): Promise<boolean> => {
  const mainName = cfg.main!
  const farmUser = farm.username!
  const tag = farm.label

  const payLeg = await fetchMainPaymentCards(mainHit.client, 'Legendary', false)
  const step1 = await balanceWithPaymentCards(
    farm.client,
    mainName,
    mythicOffer,
    payLeg,
    ['Legendary'],
    true,
    true
  )
  if (!step1) {
    console.log(`[${tag}] ladder step 1 failed (mythic ← need main Legendary payment)`)
    return false
  }
  console.log(`[${tag}] step 1 mythic · ${formatScore(step1.score)}`)
  if (
    !(await sendFarmTradeAndAccept(
      cfg,
      farm.client,
      mainHit.client,
      mainName,
      farmUser,
      mythicOffer,
      step1.request,
      tag,
      { tiers: ['Legendary'], tierQuery: 'Legendary', dupesOnly: false, allowSingles: true }
    ))
  )
    return false

  const legOffer = step1.request.filter((l) => l.n > 0)
  if (!legOffer.length) return false
  const payEpi = await fetchMainPaymentCards(mainHit.client, 'Epic', false)
  const step2 = await balanceWithPaymentCards(
    farm.client,
    mainName,
    legOffer,
    payEpi,
    ['Epic'],
    true,
    true
  )
  if (!step2) {
    console.log(`[${tag}] ladder step 2 failed (legendary ← need main Epic payment)`)
    return false
  }
  console.log(`[${tag}] step 2 legendary · ${formatScore(step2.score)}`)
  if (
    !(await sendFarmTradeAndAccept(
      cfg,
      farm.client,
      mainHit.client,
      mainName,
      farmUser,
      legOffer,
      step2.request,
      tag,
      { tiers: ['Epic'], tierQuery: 'Epic', dupesOnly: false, allowSingles: true }
    ))
  )
    return false

  const epicSingles = splitOfferSingles(step2.request)
  for (let i = 0; i < epicSingles.length; i++) {
    await sleep(6000)
    const epicOffer = epicSingles[i]!
    let payJunk = await fetchMainPaymentCards(mainHit.client, 'Common,Uncommon,Rare', true)
    if (paymentPool(payJunk, ['Common', 'Uncommon', 'Rare'], false, false).length < 8) {
      payJunk = await fetchMainPaymentCards(mainHit.client, 'Common,Uncommon,Rare', false)
    }
    const junkDupesOnly =
      paymentPool(payJunk, ['Common', 'Uncommon', 'Rare'], false, false).length >= 8
    const step3 = await balanceWithPaymentCards(
      farm.client,
      mainName,
      epicOffer,
      payJunk,
      ['Common', 'Uncommon', 'Rare'],
      true,
      true
    )
    if (!step3) {
      console.log(`[${tag}] ladder step 3 failed epic ${epicOffer[0]?.level} (${i + 1}/${epicSingles.length})`)
      return false
    }
    console.log(`[${tag}] step 3 epic→junk ${i + 1}/${epicSingles.length} · ${formatScore(step3.score)}`)
    await sendFarmTradeAndAccept(
      cfg,
      farm.client,
      mainHit.client,
      mainName,
      farmUser,
      epicOffer,
      step3.request,
      tag,
      {
        tiers: ['Common', 'Uncommon', 'Rare'],
        tierQuery: 'Common,Uncommon,Rare',
        dupesOnly: junkDupesOnly,
        allowSingles: true,
      }
    )
  }
  return true
}

export const sweepFarmEpicsToJunk = async (
  cfg: AccountsConfig,
  all: { label: string; username?: string; client: DgClient }[],
  farmUser?: string
): Promise<void> => {
  const mainHit = findMainClient(cfg, all)
  if (!mainHit || !cfg.main) throw new Error('set main in accounts.json')
  const mainName = cfg.main
  let farms = all.filter((a) => a.username?.toLowerCase() !== mainName.toLowerCase())
  if (farmUser) {
    farms = farms.filter((a) => a.username?.toLowerCase() === farmUser.toLowerCase())
    if (!farms.length) throw new Error(`no farm "${farmUser}"`)
  }
  let swept = 0
  for (const farm of farms) {
    swept += await finishFarmEpicsToJunk(cfg, farm, mainHit)
  }
  console.log(`epic→junk sweep: ${swept} trade(s)`)
}

const finishFarmEpicsToJunk = async (
  cfg: AccountsConfig,
  farm: { label: string; username?: string; client: DgClient },
  mainHit: { client: DgClient }
): Promise<number> => {
  const mainName = cfg.main!
  const farmUser = farm.username!
  const tag = farm.label
  const cards = await fetchCollectionSlice(farm.client, { sort: 'recent', tier: 'Epic' }, 3)
  const offers = pickOfferQueue(cards, 'Epic', true)
  let n = 0
  for (const epicOffer of offers) {
    await sleep(6000)
    let payJunk = await fetchMainPaymentCards(mainHit.client, 'Common,Uncommon,Rare', true)
    const junkDupesOnly =
      paymentPool(payJunk, ['Common', 'Uncommon', 'Rare'], false, false).length >= 8
    const step3 = await balanceWithPaymentCards(
      farm.client,
      mainName,
      epicOffer,
      payJunk,
      ['Common', 'Uncommon', 'Rare'],
      true,
      true
    )
    if (!step3) continue
    console.log(`[${tag}] epic sweep · ${formatScore(step3.score)}`)
    try {
      await sendFarmTradeAndAccept(
        cfg,
        farm.client,
        mainHit.client,
        mainName,
        farmUser,
        epicOffer,
        step3.request,
        tag,
        {
          tiers: ['Common', 'Uncommon', 'Rare'],
          tierQuery: 'Common,Uncommon,Rare',
          dupesOnly: junkDupesOnly,
          allowSingles: true,
        }
      )
      n++
    } catch {
      continue
    }
  }
  return n
}

export const runLadderMythicsToMain = async (
  cfg: AccountsConfig,
  all: { label: string; username?: string; client: DgClient }[],
  sweepFarmEpics = false
): Promise<void> => {
  const mainHit = findMainClient(cfg, all)
  if (!mainHit || !cfg.main) throw new Error('set main in accounts.json')
  const mainName = cfg.main
  console.log(`ladder mythics → ${mainName} (mythic→leg→epic→junk)`)
  const farms = all.filter((a) => a.username?.toLowerCase() !== mainName.toLowerCase())
  let n = 0
  for (const farm of farms) {
    let cards = await fetchCollectionSlice(
      farm.client,
      { sort: 'recent', tier: 'Mythic' },
      2
    )
    let offers = pickOfferQueue(cards, 'Mythic', true)
    const seen = new Set<string>()
    offers = offers.filter((o) => {
      const k = `${o[0]?.level}:${o[0]?.holo}`
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    for (const offer of offers) {
      await sleep(8000)
      try {
        const ok = await ladderMythicOnce(cfg, farm, mainHit, offer)
        if (ok) {
          n++
          cards = consumeFarmOfferSingle(cards, offer)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.log(`[${farm.label}] ladder error: ${msg}`)
      }
    }
  }
  if (sweepFarmEpics) await sweepFarmEpicsToJunk(cfg, all)
  else console.log(`ladder done: ${n} mythic(s) (optional: ladder-sweep for step-3 leftovers)`)
}

export const acceptIncomingFromFarms = async (
  cfg: AccountsConfig,
  main: DgClient,
  farmUsernames: Set<string>
): Promise<number> => {
  await sleep(1500)
  const t = await main.api<{ pending: { id: number; incoming: boolean; from: string; status: string }[] }>(
    '/api/trades'
  )
  let n = 0
  for (const x of t.pending) {
    if (!x.incoming || x.status !== 'pending') continue
    if (!farmUsernames.has(x.from.toLowerCase())) continue
    await sleep(1200)
    await main.post(`/api/trades/${x.id}/accept`, {})
    console.log(`accepted trade #${x.id} from ${x.from}`)
    n++
  }
  return n
}

export const acceptInternalPending = async (
  all: { label: string; username?: string; client: DgClient }[]
): Promise<number> => {
  const roster = new Set(all.map((a) => (a.username ?? '').toLowerCase()).filter(Boolean))
  let n = 0
  for (const account of all) {
    const t = await account.client.api<{
      pending: { id: number; incoming: boolean; from: string; status: string }[]
    }>('/api/trades')
    for (const x of t.pending ?? []) {
      if (!x.incoming || x.status !== 'pending') continue
      if (!roster.has(x.from.toLowerCase())) continue
      await sleep(1200)
      await account.client.post(`/api/trades/${x.id}/accept`, {})
      console.log(`[${account.label}] accepted trade #${x.id} from ${x.from}`)
      n++
    }
  }
  return n
}

type TradeRunOpts = {
  dryRun: boolean
  maxTotal: number
  maxPerFarm: number
  allowSingles: boolean
  bundle: boolean
  farmUser?: string
  phase: 'good' | 'junk'
  minTier: string
}

const balanceFarmOffer = async (
  farm: DgClient,
  mainCache: MainFillerCache,
  mainClient: DgClient,
  mainName: string,
  offer: TradeLine[],
  minTier: string,
  bundle: boolean
): Promise<{
  offer: TradeLine[]
  request: TradeLine[]
  score: TradeScore
  requeue?: TradeLine[]
} | null> => {
  let chunk = offer
  const requeue: TradeLine[] = []
  for (let round = 0; round < 6; round++) {
    let balanced = await balanceRequest(farm, mainCache, mainName, chunk, minTier)
    if (!balanced) {
      await mainCache.topUp(mainClient, 4)
      await mainCache.topUpEpicDupes(mainClient, 6)
      await mainCache.topUpLegendaryDupes(mainClient, 6)
      balanced = await balanceRequest(farm, mainCache, mainName, chunk, minTier)
    }
    if (balanced) {
      return {
        offer: chunk,
        request: balanced.request,
        score: balanced.score,
        requeue: requeue.length ? requeue : undefined,
      }
    }
    if (!bundle || chunk.length <= 1) return null
    const mid = Math.max(1, Math.floor(chunk.length / 2))
    requeue.unshift(...chunk.slice(mid))
    chunk = chunk.slice(0, mid)
  }
  return null
}

const executeFarmTradeLoop = async (
  cfg: AccountsConfig,
  all: { label: string; username?: string; client: DgClient }[],
  mainHit: { label: string; client: DgClient },
  mainCache: MainFillerCache,
  opts: TradeRunOpts
): Promise<number> => {
  const mainName = cfg.main!
  let farms = all.filter((a) => a.username?.toLowerCase() !== mainName.toLowerCase())
  if (opts.farmUser) {
    farms = farms.filter((a) => a.username?.toLowerCase() === opts.farmUser!.toLowerCase())
    if (!farms.length) throw new Error(`no farm account "${opts.farmUser}" in accounts.json`)
  }
  const farmNames = new Set(farms.map((f) => (f.username ?? '').toLowerCase()).filter(Boolean))
  let rateLimited = false
  let tradesDone = 0

  for (const farm of farms) {
    if (rateLimited || tradesDone >= opts.maxTotal) break
    if (tradesDone > 0) await sleep(5000)
    let farmCards =
      opts.phase === 'junk'
        ? await fetchFarmJunkDupes(farm.client)
        : await fetchFarmHighDupes(farm.client, opts.minTier, opts.allowSingles)
    const useBundle = opts.bundle && opts.allowSingles && opts.phase === 'good'
    let offers =
      opts.phase === 'junk'
        ? pickJunkOfferQueue(farmCards)
        : pickGoodOfferQueue(farmCards, opts.minTier, opts.allowSingles, opts.bundle)
    if (!offers.length) {
      const tag = opts.phase === 'junk' ? 'junk dupes' : `tier ≥ ${opts.minTier}`
      console.log(`[${farm.label}] nothing to send (${tag})`)
      continue
    }
    let sent = 0
    while (offers.length && sent < opts.maxPerFarm && !rateLimited && tradesDone < opts.maxTotal) {
      if (mainCache.totalSpare() < 5) await mainCache.topUp(mainHit.client)
      const offer = offers.shift()!
      const balanced = await balanceFarmOffer(
        farm.client,
        mainCache,
        mainHit.client,
        mainName,
        offer,
        opts.minTier,
        useBundle
      )
      if (!balanced) {
        console.log(`[${farm.label}] could not balance (need more main filler dupes)`)
        continue
      }
      const { request, score, offer: sendOffer, requeue } = balanced
      if (requeue?.length) offers.unshift(requeue)
      if (!opts.dryRun && !mainCache.consumeDry(request)) {
        await mainCache.topUp(mainHit.client)
        continue
      }
      const dir = opts.phase === 'junk' ? 'junk →' : 'main ←'
      const nCards = offerCardCount(sendOffer)
      const detail =
        nCards === 1 && sendOffer[0]
          ? `${sendOffer[0].level} ${sendOffer[0].holo ? 'holo' : 'norm'}`
          : `${nCards} cards`
      console.log(`[${farm.label}] ${dir} ${mainName}: ${detail} · ${formatScore(score)}`)
      if (opts.dryRun) {
        sent++
        tradesDone++
        continue
      }
      try {
        farmCards =
          opts.phase === 'junk'
            ? await fetchFarmJunkDupes(farm.client)
            : await fetchFarmHighDupes(farm.client, opts.minTier, opts.allowSingles)
        if (!offerWithinInventory(farmCards, sendOffer, opts.allowSingles)) {
          offers =
            opts.phase === 'junk'
              ? pickJunkOfferQueue(farmCards)
              : pickGoodOfferQueue(farmCards, opts.minTier, opts.allowSingles, opts.bundle)
          continue
        }
        await sleep(2000)
        const t = await farm.client.post<{ id: number }>('/api/trades', {
          to: mainName,
          offer: asSide(sendOffer),
          request: asSide(request),
          message: '',
          confirm: true,
        })
        console.log(`[${farm.label}] sent trade #${t.id}`)
        mainCache.consume(request)
        farmCards = consumeFarmOfferLines(farmCards, sendOffer, opts.allowSingles)
        offers =
          opts.phase === 'junk'
            ? pickJunkOfferQueue(farmCards)
            : pickGoodOfferQueue(farmCards, opts.minTier, opts.allowSingles, opts.bundle)
        sent++
        await sleep(4000)
        const accepted = await acceptIncomingFromFarms(cfg, mainHit.client, farmNames)
        if (accepted) console.log(`main accepted ${accepted} trade(s)`)
        tradesDone++
      } catch (err) {
        const code = err instanceof Error ? (err as Error & { status?: number }).status : undefined
        if (code === 429) {
          console.error('rate limited — stop and rerun cycle in a few minutes')
          rateLimited = true
          break
        }
        console.error(`[${farm.label}] trade failed: ${err instanceof Error ? err.message : err}`)
        farmCards =
          opts.phase === 'junk'
            ? await fetchFarmJunkDupes(farm.client)
            : await fetchFarmHighDupes(farm.client, opts.minTier, opts.allowSingles)
        offers =
          opts.phase === 'junk'
            ? pickJunkOfferQueue(farmCards)
            : pickGoodOfferQueue(farmCards, opts.minTier, opts.allowSingles, opts.bundle)
      }
    }
  }

  if (!opts.dryRun && !rateLimited) {
    const farmNames = new Set(
      farms.map((f) => (f.username ?? '').toLowerCase()).filter(Boolean)
    )
    await acceptIncomingFromFarms(cfg, mainHit.client, farmNames)
  }

  return tradesDone
}

export const consolidateAlts = async (
  cfg: AccountsConfig,
  all: { label: string; username?: string; client: DgClient }[],
  dryRun: boolean,
  maxTrades = 5,
  allowSingles = false,
  farmUser?: string,
  bundle = true
): Promise<void> => {
  const mainHit = findMainClient(cfg, all)
  if (!mainHit || !cfg.main) throw new Error('set main username in accounts.json ("main" field)')
  const minTier = cfg.minTradeTier ?? 'Legendary'
  const mainName = cfg.main
  const mainUser = await mainHit.client.me()
  if (mainUser.username.toLowerCase() !== mainName.toLowerCase()) {
    throw new Error(`main account cookie is ${mainUser.username}, expected ${mainName}`)
  }
  console.log(`consolidate → ${mainName} (min tier ${minTier})`)
  const mainCache = await MainFillerCache.loadOrFetch(mainHit.client, mainName)
  await mainCache.topUpLegendaryDupes(mainHit.client, 4)
  if (allowSingles && tierIdx(minTier) >= tierIdx('Epic')) {
    await mainCache.topUp(mainHit.client, 4)
    await mainCache.topUpEpicDupes(mainHit.client, 8)
    if (tierIdx(minTier) >= tierIdx('Legendary')) {
      await mainCache.topUp(mainHit.client, 6)
      await mainCache.topUpLegendaryDupes(mainHit.client, 12)
    }
  }
  const n = await executeFarmTradeLoop(cfg, all, mainHit, mainCache, {
    dryRun,
    maxTotal: maxTrades,
    maxPerFarm: maxTrades > 15 ? 10 : 5,
    allowSingles,
    bundle: bundle && allowSingles,
    farmUser,
    phase: 'good',
    minTier,
  })
  if (!dryRun && n === 0) console.log('no trade sent — alts may lack spare dupes or main lacks filler')
}

export const runTradeCycle = async (
  cfg: AccountsConfig,
  all: { label: string; username?: string; client: DgClient }[],
  dryRun: boolean
): Promise<void> => {
  const mainHit = findMainClient(cfg, all)
  if (!mainHit || !cfg.main) throw new Error('set main username in accounts.json ("main" field)')
  const mainName = cfg.main
  const mainUser = await mainHit.client.me()
  if (mainUser.username.toLowerCase() !== mainName.toLowerCase()) {
    throw new Error(`main account cookie is ${mainUser.username}, expected ${mainName}`)
  }
  console.log(`trade cycle → ${mainName}`)
  const mainCache = await MainFillerCache.loadOrFetch(mainHit.client, mainName)
  await mainCache.topUp(mainHit.client, 4)
  await mainCache.topUpEpicDupes(mainHit.client, 6)

  console.log('\n— step 1: Epic+ cards → main (main pays filler dupes) —')
  const good = await executeFarmTradeLoop(cfg, all, mainHit, mainCache, {
    dryRun,
    maxTotal: 60,
    maxPerFarm: 12,
    allowSingles: true,
    bundle: true,
    phase: 'good',
    minTier: 'Epic',
  })
  console.log(`step 1 done: ${good} trade(s)`)

  console.log('\n— step 2: junk dupes → main (cycle filler payment back) —')
  const junk = await executeFarmTradeLoop(cfg, all, mainHit, mainCache, {
    dryRun,
    maxTotal: 40,
    maxPerFarm: 8,
    allowSingles: false,
    bundle: false,
    phase: 'junk',
    minTier: 'Common',
  })
  console.log(`step 2 done: ${junk} trade(s)`)
  console.log(`cycle finished: ${good + junk} trade(s) total`)
}

export const recycleJunkDupes = async (
  cfg: AccountsConfig,
  all: { label: string; username?: string; client: DgClient }[],
  dryRun: boolean,
  maxTotal = 12
): Promise<number> => {
  const mainHit = findMainClient(cfg, all)
  if (!mainHit || !cfg.main) throw new Error('set main username in accounts.json ("main" field)')
  const mainName = cfg.main
  const mainCache = await MainFillerCache.loadOrFetch(mainHit.client, mainName)
  await mainCache.topUp(mainHit.client, 2)
  console.log(`recycle junk dupes → ${mainName}`)
  return executeFarmTradeLoop(cfg, all, mainHit, mainCache, {
    dryRun,
    maxTotal,
    maxPerFarm: 4,
    allowSingles: false,
    bundle: false,
    phase: 'junk',
    minTier: 'Common',
  })
}