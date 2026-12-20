import { clientsFromConfig, loadConfig, syncUsernames, type AccountsConfig } from '../core/accounts.js'
import type { DgClient } from '../core/client.js'

type FriendUser = { username: string }
type FriendsState = {
  friends: FriendUser[]
  incoming: FriendUser[]
  outgoing: FriendUser[]
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const names = (list: FriendUser[]) => new Set(list.map((u) => u.username.toLowerCase()))

const linkOne = async (
  label: string,
  client: DgClient,
  self: string,
  roster: string[]
): Promise<void> => {
  const others = roster.filter((u) => u.toLowerCase() !== self.toLowerCase())
  if (!others.length) return

  const state = await client.api<FriendsState>('/api/friends')
  const friends = names(state.friends)
  const incoming = names(state.incoming)
  const outgoing = names(state.outgoing)

  for (const target of others) {
    if (friends.has(target.toLowerCase())) continue
    if (!outgoing.has(target.toLowerCase())) {
      try {
        const r = await client.post<{ status?: string }>('/api/friends/request', { username: target })
        if (r.status === 'friends') friends.add(target.toLowerCase())
        else console.log(`[${label}] friend request → ${target}`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/already|friends|pending/i.test(msg)) console.error(`[${label}] request ${target}: ${msg}`)
      }
      await sleep(800)
    }
  }

  const fresh = await client.api<FriendsState>('/api/friends')
  for (const u of fresh.incoming) {
    if (!roster.some((r) => r.toLowerCase() === u.username.toLowerCase())) continue
    try {
      await client.post(`/api/friends/${encodeURIComponent(u.username)}/accept`, {})
      console.log(`[${label}] accepted ${u.username}`)
    } catch (err) {
      console.error(`[${label}] accept ${u.username}: ${err instanceof Error ? err.message : err}`)
    }
    await sleep(800)
  }
}

export const linkAllFarmFriends = async (cfg: AccountsConfig): Promise<void> => {
  const entries = clientsFromConfig(cfg)
  const roster: string[] = []
  for (const e of entries) {
    const u = e.username ?? (await e.client.me()).username
    roster.push(u)
  }
  const unique = [...new Set(roster.map((u) => u.toLowerCase()))].map(
    (low) => roster.find((u) => u.toLowerCase() === low)!
  )
  console.log(`linking friends: ${unique.join(', ')}`)
  for (const e of entries) {
    const self = e.username ?? (await e.client.me()).username
    await linkOne(e.label, e.client, self, unique)
    await sleep(1000)
  }
}

export const runLinkAll = async (): Promise<void> => {
  const cfg = await syncUsernames(loadConfig())
  await linkAllFarmFriends(cfg)
  console.log('done')
}