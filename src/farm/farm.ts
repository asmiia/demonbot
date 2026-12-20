import { clientsFromConfig, loadConfig, syncUsernames } from '../core/accounts.js'
import type { Card, DgClient, PackState } from '../core/client.js'
import { packTotal } from '../core/client.js'
import type { PackPullPayload } from '../notify/discord.js'
import { runBonusClaims } from './quests.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const msUntilNext = (ps: PackState): number => {
  if (!ps.nextPackAt || !ps.serverNow) return 60_000
  return Math.max(500, ps.nextPackAt - ps.serverNow + 500)
}

const describe = (c: Card): string => {
  const parts = [c.tier, c.holo ? 'holo' : '', `#${c.rank}`, c.name].filter(Boolean)
  return parts.join(' ')
}

export const makeReporter =
  (
    accountLabel: string,
    username: string | undefined,
    logDiscord?: (payload: PackPullPayload) => Promise<void>
  ) =>
  async (total: number, cards: Card[]): Promise<void> => {
    const tag = accountLabel ? `[${accountLabel}] ` : ''
    console.log(`${tag}opened ${total} pack${total === 1 ? '' : 's'} → ${cards.length} card${cards.length === 1 ? '' : 's'}`)
    for (const c of cards) console.log(`${tag}  • ${describe(c)}`)
    if (logDiscord) {
      await logDiscord({
        accountLabel: accountLabel || 'default',
        username,
        packCount: total,
        cards,
      })
    }
  }

export const claimAvailablePacks = async (
  client: DgClient,
  report: (total: number, cards: Card[]) => Promise<void>,
  onRaceFail?: () => Promise<void>
): Promise<PackState> => {
  let ps = await client.api<PackState>('/api/packs')
  for (let round = 0; round < 32 && packTotal(ps) > 0; round++) {
    let opened = false
    for (let attempt = 0; attempt < 24; attempt++) {
      ps = await client.api<PackState>('/api/packs')
      const total = packTotal(ps)
      if (total <= 0) return ps
      try {
        const result = await client.openPacks(total)
        const cards = result.cards ?? []
        const openedCount = result.packState ? packTotal(ps) - packTotal(result.packState) : total
        await report(openedCount > 0 ? openedCount : total, cards)
        ps = result.packState ?? (await client.api<PackState>('/api/packs'))
        opened = true
        break
      } catch (err) {
        const code = err instanceof Error ? (err as Error & { status?: number }).status : undefined
        if (code === 409 && err instanceof Error && /no packs/i.test(err.message)) {
          await sleep(250)
          continue
        }
        throw err
      }
    }
    if (!opened) {
      if (onRaceFail) await onRaceFail()
      break
    }
    if (packTotal(ps) <= 0) return ps
    await sleep(300)
  }
  return ps
}

export const watchAccount = async (
  label: string,
  client: DgClient,
  report: (total: number, cards: Card[]) => Promise<void>,
  maxWaitMs: number,
  onRaceFail?: () => Promise<void>
): Promise<void> => {
  for (;;) {
    try {
      await runBonusClaims(client, label)
      const ps = await client.api<PackState>('/api/packs')
      if (packTotal(ps) > 0) await claimAvailablePacks(client, report, onRaceFail)
      const after = await client.api<PackState>('/api/packs')
      const waitLeft = msUntilNext(after)
      const wait =
        packTotal(after) > 0 ? 5_000 : waitLeft <= 30_000 ? 1_000 : Math.min(waitLeft, maxWaitMs)
      await sleep(wait)
    } catch (err) {
      console.error(`[${label}] ${new Date().toISOString()} retry: ${err instanceof Error ? err.message : err}`)
      await sleep(30_000)
    }
  }
}

export const runFarmSupervisor = async (
  maxWaitMs: number,
  buildReporter: (label: string, username: string | undefined) => (total: number, cards: Card[]) => Promise<void>,
  onRaceFail?: (label: string) => (() => Promise<void>) | undefined
): Promise<never> => {
  const started = new Set<string>()
  for (;;) {
    const cfg = await syncUsernames(loadConfig())
    for (const e of clientsFromConfig(cfg)) {
      if (started.has(e.client.cookie)) continue
      started.add(e.client.cookie)
      console.log(`farm worker started: ${e.label} (${e.username ?? '?'})`)
      void watchAccount(
        e.label,
        e.client,
        buildReporter(e.label, e.username),
        maxWaitMs,
        onRaceFail?.(e.label)
      )
    }
    await sleep(60_000)
  }
}