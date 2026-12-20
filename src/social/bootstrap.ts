import { loadConfig, syncUsernames, type AccountsConfig } from '../core/accounts.js'
import { joinAllToClan } from './clans.js'

export const runAccountBootstrap = async (cfg?: AccountsConfig): Promise<void> => {
  const synced = await syncUsernames(cfg ?? loadConfig())
  const tag = synced.clanTag?.trim().toLowerCase()
  if (!synced.joinClan || !tag) return
  console.log(`bootstrap: joining clan "${tag}"`)
  await joinAllToClan(synced, tag)
  console.log('bootstrap done')
}