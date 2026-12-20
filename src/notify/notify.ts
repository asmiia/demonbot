import { notifyPackPull, notifyPlain } from './discord.js'

export const packDiscordHook = (webhook?: string) => {
  const url = webhook?.trim()
  if (!url) return undefined
  return notifyPackPull(url)
}

export const plainDiscordHook = (webhook?: string) => {
  const url = webhook?.trim()
  if (!url) return undefined
  return notifyPlain(url)
}