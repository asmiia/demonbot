import { clientsFromConfig, loadConfig, syncUsernames } from '../core/accounts.js'
import type { DgClient } from '../core/client.js'

export type TradeCardView = {
  id: string
  name: string
  rank: number
  tier: string
  holo: boolean
  thumb?: string
  count: number
  value?: number
  youOwn?: number
  youOwnHolo?: number
}

export type TradeListItem = {
  id: number
  status: string
  from: string
  to: string
  incoming: boolean
  accountLabel: string
  accountUser: string
  fromCount: number
  toCount: number
  createdAt: number
  expiresAt: number | null
  resolvedAt: number | null
  fromConfirmed: boolean
  toConfirmed: boolean
  roster: boolean
}

export type TradeBoard = {
  pending: TradeListItem[]
  history: TradeListItem[]
}

export type TradeScoreView = {
  oneSided?: 'you' | 'them' | string | false | null
  net?: number
  lose?: number
  gain?: number
  value?: { give: number; get: number; need?: number }
}

export type TradeDetail = TradeListItem & {
  fromGives: TradeCardView[]
  toGives: TradeCardView[]
  score?: TradeScoreView | null
  message?: string
}

type RawTrade = {
  id: number
  status: string
  from: string
  to: string
  incoming?: boolean
  fromConfirmed?: boolean
  toConfirmed?: boolean
  createdAt?: number
  expiresAt?: number | null
  resolvedAt?: number | null
  fromGives?: unknown
  toGives?: unknown
  score?: TradeScoreView | null
  message?: string
}

type RawCard = {
  id?: string | number
  name?: string
  rank?: number
  tier?: string
  holo?: boolean
  thumb?: string
  count?: number
  value?: number
  holoValue?: number
  youOwn?: number
  youOwnHolo?: number
}

const sideCount = (side: unknown): number => {
  if (typeof side === 'number') return side
  if (!Array.isArray(side)) return 0
  return side.reduce((sum, card) => sum + (Number((card as RawCard).count) || 1), 0)
}

const asCards = (side: unknown): TradeCardView[] => {
  if (!Array.isArray(side)) return []
  return side.map((raw) => {
    const card = raw as RawCard
    return {
      id: String(card.id ?? ''),
      name: card.name || 'Unknown',
      rank: Number(card.rank) || 0,
      tier: card.tier || 'Common',
      holo: !!card.holo,
      thumb: card.thumb,
      count: Number(card.count) || 1,
      value: card.holo ? card.holoValue ?? card.value : card.value,
      youOwn: card.youOwn,
      youOwnHolo: card.youOwnHolo,
    }
  })
}

const toItem = (
  trade: RawTrade,
  accountLabel: string,
  accountUser: string,
  roster: Set<string>
): TradeListItem => ({
  id: trade.id,
  status: trade.status,
  from: trade.from,
  to: trade.to,
  incoming: !!trade.incoming,
  accountLabel,
  accountUser,
  fromCount: sideCount(trade.fromGives),
  toCount: sideCount(trade.toGives),
  createdAt: Number(trade.createdAt) || 0,
  expiresAt: trade.expiresAt ?? null,
  resolvedAt: trade.resolvedAt ?? null,
  fromConfirmed: !!trade.fromConfirmed,
  toConfirmed: !!trade.toConfirmed,
  roster: roster.has(trade.from.toLowerCase()) && roster.has(trade.to.toLowerCase()),
})

const preferItem = (prev: TradeListItem | undefined, next: TradeListItem, mainName: string) => {
  if (!prev) return next
  if (next.accountUser.toLowerCase() === mainName.toLowerCase()) return next
  if (prev.accountUser.toLowerCase() === mainName.toLowerCase()) return prev
  return prev
}

const sortTrades = (items: TradeListItem[]) =>
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || b.id - a.id)

export const listRosterTrades = async (): Promise<TradeBoard> => {
  const cfg = await syncUsernames(loadConfig())
  const all = clientsFromConfig(cfg)
  const roster = new Set(all.map((a) => (a.username ?? '').toLowerCase()).filter(Boolean))
  const mainName = cfg.main ?? ''
  const pending = new Map<number, TradeListItem>()
  const history = new Map<number, TradeListItem>()
  for (const account of all) {
    const user = account.username ?? account.label
    const list = await account.client.api<{ pending?: RawTrade[]; history?: RawTrade[] }>('/api/trades')
    for (const trade of list.pending ?? []) {
      const item = toItem(trade, account.label, user, roster)
      pending.set(trade.id, preferItem(pending.get(trade.id), item, mainName))
    }
    for (const trade of list.history ?? []) {
      const item = toItem(trade, account.label, user, roster)
      history.set(trade.id, preferItem(history.get(trade.id), item, mainName))
    }
  }
  return {
    pending: sortTrades([...pending.values()]),
    history: sortTrades([...history.values()]),
  }
}

const fetchDetail = async (client: DgClient, id: number) =>
  client.api<RawTrade>(`/api/trades/${id}`)

export const getTradeDetail = async (id: number): Promise<TradeDetail> => {
  const cfg = loadConfig()
  const all = clientsFromConfig(cfg)
  const roster = new Set(all.map((a) => (a.username ?? '').toLowerCase()).filter(Boolean))
  let lastErr: unknown
  let fallback: TradeDetail | null = null
  for (const account of all) {
    try {
      const trade = await fetchDetail(account.client, id)
      const user = (account.username ?? account.label).toLowerCase()
      const item = toItem(trade, account.label, account.username ?? account.label, roster)
      const detail: TradeDetail = {
        ...item,
        fromGives: asCards(trade.fromGives),
        toGives: asCards(trade.toGives),
        score: trade.score ?? null,
        message: trade.message || '',
      }
      if (trade.from.toLowerCase() === user || trade.to.toLowerCase() === user) return detail
      if (!fallback) fallback = detail
    } catch (err) {
      lastErr = err
    }
  }
  if (fallback) return fallback
  throw lastErr instanceof Error ? lastErr : new Error(`trade #${id} not found`)
}

export const actOnTrade = async (id: number, action: 'accept' | 'reject' | 'cancel') => {
  const cfg = loadConfig()
  const all = clientsFromConfig(cfg)
  let lastErr: unknown
  for (const account of all) {
    try {
      const trade = await account.client.api<RawTrade>(`/api/trades/${id}`)
      const user = (account.username ?? account.label).toLowerCase()
      if (trade.from.toLowerCase() !== user && trade.to.toLowerCase() !== user) {
        throw new Error(`trade #${id} not found`)
      }
      if (trade.status !== 'pending') throw new Error(`trade #${id} is ${trade.status}`)
      if (action === 'cancel' && trade.incoming) throw new Error('only outgoing trades can be cancelled')
      if ((action === 'accept' || action === 'reject') && !trade.incoming) {
        throw new Error('only incoming trades can be accepted or rejected')
      }
      const body = action === 'reject' ? { reply: '' } : {}
      return account.client.post<{ status?: string }>(`/api/trades/${id}/${action}`, body)
    } catch (err) {
      lastErr = err
      const msg = err instanceof Error ? err.message : String(err)
      if (/only |is /.test(msg) && !/not found|404|403/i.test(msg)) throw err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`trade #${id} not found`)
}
