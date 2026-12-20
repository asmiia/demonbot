import type { DgClient, PackState } from '../core/client.js'

type HolidayState = {
  open?: boolean
  ready?: number
  name?: string
  quests?: { name: string; stages: { done: boolean; claimed: boolean; label: string }[] }[]
}

type HolidayClaimResult = { packs?: number; packState?: PackState }
type GiftCheck = { gift?: { slot: number; until: number } | null }
type GiftClaimResult = { packState?: PackState }

export const claimHolidayQuestPacks = async (client: DgClient, label: string): Promise<number> => {
  const h = await client.api<HolidayState>('/api/holiday').catch(() => null)
  if (!h?.open || !h.ready || h.ready <= 0) return 0
  const r = await client.post<HolidayClaimResult>('/api/holiday/claim', {})
  const n = r.packs ?? h.ready
  console.log(`[${label}] 🎄 claimed ${n} quest bonus pack${n === 1 ? '' : 's'}`)
  return n
}

export const claimHolidayGift = async (client: DgClient, label: string): Promise<boolean> => {
  const res = await client.api<GiftCheck>('/api/holiday/gift').catch(() => null)
  if (!res?.gift) return false
  await client.post<GiftClaimResult>('/api/holiday/gift', {})
  console.log(`[${label}] 🦌 reindeer gift → +1 bonus pack`)
  return true
}

export const runBonusClaims = async (client: DgClient, label: string): Promise<boolean> => {
  let claimed = false
  try {
    if ((await claimHolidayQuestPacks(client, label)) > 0) claimed = true
    if (await claimHolidayGift(client, label)) claimed = true
  } catch (err) {
    const status = err instanceof Error ? (err as Error & { status?: number }).status : undefined
    if (status === 429) return false
    console.error(`[${label}] bonus claim: ${err instanceof Error ? err.message : err}`)
  }
  return claimed
}