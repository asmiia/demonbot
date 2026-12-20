import { mkdirSync, writeFileSync } from 'node:fs'
import { createClient } from './client.js'
import { CONFIG_DIR, COOKIE_FILE, loadConfig, saveConfig } from './accounts.js'
import { runAccountBootstrap } from '../social/bootstrap.js'

const cookieJar = (): { get(): string; absorb(res: Response): void } => {
  let jar = ''
  return {
    get: () => jar,
    absorb: (res) => {
      const set = res.headers.getSetCookie?.() ?? []
      for (const raw of set) {
        const [pair] = raw.split(';')
        const name = pair.slice(0, pair.indexOf('=')).trim()
        jar = `${jar ? jar.replace(new RegExp(`(?:^|;\\s*)${name}=[^;]*`), '') : ''}${jar ? '; ' : ''}${pair}`
      }
    },
  }
}

export const loginWithCredentials = async (username: string, password: string): Promise<string> => {
  const user = username.trim()
  const pass = password.trim()
  if (!user || !pass) throw new Error('username and password required')
  const jar = cookieJar()
  const postLogin = async (path: string, body: unknown) => {
    const headers: Record<string, string> = {
      'user-agent': 'DemonBot/1.1',
      accept: 'application/json',
      'content-type': 'application/json',
      ...(jar.get() ? { cookie: jar.get() } : {}),
    }
    const res = await fetch(`https://demongacha.com${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    jar.absorb(res)
    const data = await res.json().catch(() => null)
    if (!res.ok) throw new Error((data as { error?: string })?.error ?? `login failed (${res.status})`)
    return data
  }
  await postLogin('/api/login', { username: user, password: pass })
  const cookie = jar.get()
  if (!cookie) throw new Error('login succeeded but no session cookie was returned')
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(COOKIE_FILE, JSON.stringify({ cookie }), { mode: 0o600 })
  const me = await createClient(cookie).me()
  const cfg = loadConfig()
  if (!cfg.accounts.some((a) => a.cookie === cookie)) {
    cfg.accounts.push({ label: me.username, cookie, username: me.username })
    saveConfig(cfg)
    if (cfg.joinClan && cfg.clanTag?.trim()) await runAccountBootstrap(cfg)
  }
  return me.username
}