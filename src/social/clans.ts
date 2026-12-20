import { clientsFromConfig, loadConfig, syncUsernames, type AccountsConfig } from '../core/accounts.js'
import type { DgClient } from '../core/client.js'

type MeClan = {
  clan: { tag: string; name: string; role: string } | null
  invites?: { tag: string; name?: string }[]
  requests?: { tag: string }[]
}

type ClanRequest = { username: string }
type ClanMember = { username: string; clanRole?: string }
type ClanView = {
  tag: string
  joinMode?: string
  you?: { role?: string; inClan?: boolean; requested?: boolean }
  requests?: ClanRequest[]
  members?: ClanMember[]
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const meClan = (client: DgClient) => client.api<MeClan>('/api/me/clan')

const leaveCurrentClan = async (label: string, client: DgClient, exceptTag: string): Promise<void> => {
  const mine = await meClan(client)
  const cur = mine.clan?.tag
  if (!cur || cur.toLowerCase() === exceptTag.toLowerCase()) return
  try {
    await client.post(`/api/clans/${encodeURIComponent(cur)}/leave`, {})
    console.log(`[${label}] left ${cur}`)
  } catch (err) {
    console.error(`[${label}] leave ${cur}: ${err instanceof Error ? err.message : err}`)
  }
}

const acceptClanInvite = async (label: string, client: DgClient, tag: string): Promise<boolean> => {
  const mine = await meClan(client)
  if (mine.clan?.tag?.toLowerCase() === tag.toLowerCase()) {
    console.log(`[${label}] already in ${tag}`)
    return true
  }
  const invited = mine.invites?.some((i) => i.tag.toLowerCase() === tag.toLowerCase())
  if (!invited) return false
  try {
    await client.post(`/api/clans/${encodeURIComponent(tag)}/accept`, {})
    console.log(`[${label}] joined ${tag} (invite)`)
    return true
  } catch (err) {
    console.error(`[${label}] accept invite ${tag}: ${err instanceof Error ? err.message : err}`)
    return false
  }
}

const requestJoin = async (label: string, client: DgClient, tag: string, username: string): Promise<void> => {
  const mine = await meClan(client)
  if (mine.clan?.tag?.toLowerCase() === tag.toLowerCase()) {
    console.log(`[${label}] already in ${tag}`)
    return
  }
  if (await acceptClanInvite(label, client, tag)) return
  if (mine.clan) {
    await leaveCurrentClan(label, client, tag)
  }
  const view = await client.api<ClanView>(`/api/clans/${encodeURIComponent(tag)}`)
  if (view.you?.inClan) {
    console.log(`[${label}] already in ${tag}`)
    return
  }
  if (view.you?.requested) {
    console.log(`[${label}] join request already pending for ${tag}`)
    return
  }
  try {
    await client.post(`/api/clans/${encodeURIComponent(tag)}/request`, {})
    console.log(`[${label}] requested join ${tag} (${username})`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/already|pending|member|clan|invite/i.test(msg)) console.log(`[${label}] ${msg}`)
    else console.error(`[${label}] request ${tag}: ${msg}`)
  }
}

const inviteToClan = async (
  leaderLabel: string,
  leader: DgClient,
  tag: string,
  username: string
): Promise<void> => {
  try {
    await leader.post(`/api/clans/${encodeURIComponent(tag)}/invite`, { username })
    console.log(`[${leaderLabel}] invited ${username} → ${tag}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/already|member|invite/i.test(msg)) console.log(`[${leaderLabel}] invite ${username}: ${msg}`)
    else console.error(`[${leaderLabel}] invite ${username}: ${msg}`)
  }
}

const acceptFarmRequests = async (
  leaderLabel: string,
  leader: DgClient,
  tag: string,
  roster: Set<string>
): Promise<number> => {
  const view = await leader.api<ClanView>(`/api/clans/${encodeURIComponent(tag)}`)
  const role = view.you?.role
  if (role !== 'leader' && role !== 'co') {
    console.log(`[${leaderLabel}] not staff on ${tag} (role=${role ?? 'none'}) — cannot accept requests`)
    return 0
  }
  const pending = view.requests ?? []
  let n = 0
  for (const r of pending) {
    if (!roster.has(r.username.toLowerCase())) continue
    try {
      await leader.post(
        `/api/clans/${encodeURIComponent(tag)}/requests/${encodeURIComponent(r.username)}`,
        { accept: true }
      )
      console.log(`[${leaderLabel}] accepted ${r.username} → ${tag}`)
      n++
    } catch (err) {
      console.error(
        `[${leaderLabel}] accept ${r.username}: ${err instanceof Error ? err.message : err}`
      )
    }
    await sleep(800)
  }
  return n
}

export const transferClanLeadership = async (
  leaderLabel: string,
  leader: DgClient,
  tag: string,
  username: string
): Promise<boolean> => {
  try {
    await leader.post(`/api/clans/${encodeURIComponent(tag)}/members/${encodeURIComponent(username)}`, {
      action: 'leader',
    })
    console.log(`[${leaderLabel}] ${username} is now leader of ${tag}`)
    return true
  } catch (err) {
    console.error(
      `[${leaderLabel}] transfer leader → ${username}: ${err instanceof Error ? err.message : err}`
    )
    return false
  }
}

export const promoteMemberToCo = async (
  leaderLabel: string,
  leader: DgClient,
  tag: string,
  username: string
): Promise<boolean> => {
  try {
    await leader.post(`/api/clans/${encodeURIComponent(tag)}/members/${encodeURIComponent(username)}`, {
      action: 'promote',
    })
    console.log(`[${leaderLabel}] promoted ${username} → co on ${tag}`)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/already|co|leader|role/i.test(msg)) console.log(`[${leaderLabel}] ${username}: ${msg}`)
    else console.error(`[${leaderLabel}] promote ${username}: ${msg}`)
    return false
  }
}

export const promoteRosterCoLeaders = async (cfg: AccountsConfig, tag: string): Promise<number> => {
  const t = tag.toLowerCase()
  const entries = clientsFromConfig(cfg)
  const mainName = cfg.main?.toLowerCase()
  const leaderEntry =
    entries.find((e) => e.username?.toLowerCase() === mainName) ??
    entries.find((e) => e.label.toLowerCase() === mainName)
  if (!leaderEntry?.username) throw new Error('set main in accounts.json — leader promotes co-leaders')

  let view: ClanView
  try {
    view = await leaderEntry.client.api<ClanView>(`/api/clans/${encodeURIComponent(t)}`)
  } catch {
    throw new Error(`clan ${t} not found`)
  }
  if (view.you?.role !== 'leader' && view.you?.role !== 'co') {
    throw new Error(`main account is not clan staff on ${t}`)
  }

  const inClan = new Set(
    (view.members ?? []).map((m) => m.username.toLowerCase())
  )
  const roleByUser = new Map(
    (view.members ?? []).map((m) => [m.username.toLowerCase(), (m.clanRole ?? 'member').toLowerCase()])
  )
  let n = 0
  for (const e of entries) {
    const u = e.username ?? (await e.client.me().catch(() => null))?.username
    if (!u || u.toLowerCase() === leaderEntry.username!.toLowerCase()) continue
    if (!inClan.has(u.toLowerCase())) {
      console.log(`[${e.label}] ${u} not in ${t} — skip co promote`)
      continue
    }
    const role = roleByUser.get(u.toLowerCase()) ?? 'member'
    if (role === 'leader' || role === 'co') {
      console.log(`[${e.label}] ${u} already ${role}`)
      continue
    }
    if (await promoteMemberToCo(leaderEntry.label, leaderEntry.client, t, u)) n++
    await sleep(600)
  }
  return n
}

export const runPromoteCoLeaders = async (tag?: string): Promise<void> => {
  const cfg = await syncUsernames(loadConfig())
  const t = (tag ?? cfg.clanTag ?? '').toLowerCase()
  if (!t) throw new Error('clan tag required')
  const n = await promoteRosterCoLeaders(cfg, t)
  console.log(n ? `promoted ${n} account(s) to co on ${t}` : 'no promotions needed')
}

export const joinAllToClan = async (cfg: AccountsConfig, tag: string): Promise<void> => {
  const entries = clientsFromConfig(cfg)
  const roster = new Set<string>()
  for (const e of entries) {
    try {
      const u = e.username ?? (await e.client.me()).username
      roster.add(u.toLowerCase())
    } catch {
      console.error(`[${e.label}] invalid session — remove or replace sid in accounts.json`)
    }
  }

  const mainName = cfg.main?.toLowerCase()
  const leaderEntry =
    entries.find((e) => e.username?.toLowerCase() === mainName) ??
    entries.find((e) => e.label.toLowerCase() === mainName)

  let joinMode = 'open'
  try {
    const probe = await (leaderEntry?.client ?? entries[0]!.client).api<ClanView>(
      `/api/clans/${encodeURIComponent(tag)}`
    )
    joinMode = probe.joinMode ?? 'open'
  } catch {
    console.log(`clan ${tag} not found — create it on the main account first`)
    return
  }

  console.log(`clan ${tag} (${joinMode}): ${entries.length} account(s)`)

  for (const e of entries) {
    try {
      await leaveCurrentClan(e.label, e.client, tag)
      await sleep(500)
    } catch {
    }
  }

  if (joinMode === 'invite' && leaderEntry) {
    for (const e of entries) {
      if (e === leaderEntry) continue
      let u = e.username
      try {
        u = u ?? (await e.client.me()).username
      } catch {
        continue
      }
      if (!u) continue
      await inviteToClan(leaderEntry.label, leaderEntry.client, tag, u)
      await sleep(700)
    }
    await sleep(1000)
    for (const e of entries) {
      if (e === leaderEntry) continue
      try {
        await acceptClanInvite(e.label, e.client, tag)
      } catch {
      }
      await sleep(600)
    }
  } else {
    for (const e of entries) {
      try {
        const u = e.username ?? (await e.client.me()).username
        await requestJoin(e.label, e.client, tag, u)
      } catch {
      }
      await sleep(900)
    }
    if (leaderEntry) {
      await sleep(1200)
      const accepted = await acceptFarmRequests(leaderEntry.label, leaderEntry.client, tag, roster)
      if (accepted) console.log(`accepted ${accepted} request(s)`)
    }
  }
}

export const runJoinClan = async (tag: string): Promise<void> => {
  const cfg = await syncUsernames(loadConfig())
  if (!cfg.accounts.length) throw new Error('no accounts')
  await joinAllToClan(cfg, tag.toLowerCase())
  console.log('done')
}