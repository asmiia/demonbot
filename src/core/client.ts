import { randomUUID } from 'node:crypto'

export const BASE = 'https://demongacha.com'
const UA = 'DemonBot/1.1'

export type PackState = {
  packs: number
  cap: number
  bonus?: number
  serverNow: number
  nextPackAt?: number | null
  intervalMs?: number
}

export type OpenResult = { packState: PackState; cards: Card[] }

export type Me = {
  username: string
  tradePolicy?: string
}

export type TradeLine = { level: string; holo: boolean; n: number }

export type TradeScore = {
  oneSided?: 'you' | 'them' | string | false
  net?: number
  lose?: number
  gain?: number
  value?: { give: number; get: number; need?: number }
}

export type Card = {
  id: string | number
  name: string
  rank: number
  tier: string
  holo: boolean
  thumb?: string
  value?: number
  holoValue?: number
  active?: boolean
  count?: number
  total?: number
  holoCount?: number
  [k: string]: unknown
}

export type TradeSummary = {
  id: number
  status: string
  incoming: boolean
  from: string
  to: string
}

export type TradesList = {
  pending: TradeSummary[]
  history: TradeSummary[]
}

export type CollectionPage = {
  items: Card[]
  page?: number
  pages?: number
  total?: number
  pageSize?: number
  totalPages?: number
  stats?: CollectionStats
}

export type CollectionStats = {
  totalCards: number
  holoCards: number
  uniqueLevels: number
  uniqueHolo: number
  activeUnique: number
  activeHolo: number
  completion: number
  totalLevels: number
  packsOpened: number
}

export const collectionPages = (page: CollectionPage, current: number) =>
  page.pages ?? page.totalPages ?? current

export type ApiError = Error & { status?: number }

export const createClient = (cookie: string) => {
  const api = async <T>(
    path: string,
    opts: { method?: string; body?: unknown } = {}
  ): Promise<T> => {
    const { method = 'GET', body } = opts
    const headers: Record<string, string> = {
      'user-agent': UA,
      accept: 'application/json',
      cookie,
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    let lastErr: ApiError | null = null
    for (let attempt = 0; attempt < 8; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 4000 * attempt))
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null
      if (res.status === 429) {
        lastErr = new Error('request failed (429)') as ApiError
        lastErr.status = 429
        continue
      }
      if (!res.ok) {
        const err = new Error(
          `request failed (${res.status})${data?.error ? `: ${data.error}` : ''}`
        ) as ApiError
        err.status = res.status
        throw err
      }
      return data as T
    }
    throw lastErr ?? new Error('request failed')
  }
  const post = <T>(path: string, body: unknown = {}) => api<T>(path, { method: 'POST', body })
  const me = () => api<Me>('/api/me')
  const openPacks = (count: number) =>
    api<OpenResult>('/api/packs/open', {
      method: 'POST',
      body: { requestId: randomUUID(), count },
    })
  return { cookie, api, post, me, openPacks }
}

export type DgClient = ReturnType<typeof createClient>

export const packTotal = (ps: PackState): number => ps.packs + (ps.bonus ?? 0)