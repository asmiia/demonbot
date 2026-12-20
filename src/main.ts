import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline/promises'
import process from 'node:process'
import { loginWithCredentials } from './core/login.js'
import {
  ACCOUNTS_FILE,
  CONFIG_DIR,
  clientsFromConfig,
  importTokenLines,
  loadConfig,
  loadDefaultClient,
  saveConfig,
  syncUsernames,
} from './core/accounts.js'
import { packTotal, type PackState } from './core/client.js'
import { packDiscordHook, plainDiscordHook } from './notify/notify.js'
import { claimAvailablePacks, makeReporter, runFarmSupervisor, watchAccount } from './farm/farm.js'
import { runBonusClaims } from './farm/quests.js'
import { runLinkAll } from './social/friends.js'
import { runJoinClan, runPromoteCoLeaders } from './social/clans.js'
import {
  printCombinedInventory,
  scanCombinedInventory,
} from './farm/inventory.js'
import {
  acceptIncomingFromFarms,
  consolidateAlts,
  runLadderMythicsToMain,
  runTradeCycle,
  sweepFarmEpicsToJunk,
} from './trade/trade.js'

const die = (msg: string, err?: unknown): never => {
  console.error(`error: ${msg}${err instanceof Error ? ` (${err.message})` : ''}`)
  process.exit(1)
}

const prompt = async (label: string): Promise<string> => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = (await rl.question(label)).trim()
  rl.close()
  if (!answer) die('cancelled: empty input')
  return answer
}

const login = async (): Promise<void> => {
  const username = await prompt('username: ')
  const password = await prompt('password: ')
  const name = await loginWithCredentials(username, password)
  console.log(`logged in as ${name} — session saved`)
}

const msUntilNext = (ps: PackState): number => {
  if (!ps.nextPackAt || !ps.serverNow) return 60_000
  return Math.max(500, ps.nextPackAt - ps.serverNow + 500)
}

const status = async (): Promise<void> => {
  const client = loadDefaultClient()
  const ps = await client.api<PackState>('/api/packs')
  const bonus = ps.bonus ? ` (+${ps.bonus} bonus)` : ''
  const wait = msUntilNext(ps)
  console.log(`${ps.packs} / ${ps.cap} packs ready${bonus} — next pack in ~${Math.round(wait / 1000)}s`)
}

const openAll = async (): Promise<void> => {
  const client = loadDefaultClient()
  const ps = await client.api<PackState>('/api/packs')
  if (packTotal(ps) <= 0) {
    console.log('no packs to open')
    return
  }
  const cfg = loadConfig()
  const me = await client.me()
  await runBonusClaims(client, 'default')
  const report = makeReporter('default', me.username, packDiscordHook(cfg.discordWebhook))
  await claimAvailablePacks(client, report)
}

const watch = async (intervalMsRaw: number): Promise<void> => {
  const maxWaitMs = Math.max(60_000, intervalMsRaw)
  const cfg = loadConfig()
  const client = loadDefaultClient()
  const me = await client.me()
  const report = makeReporter('', me.username, packDiscordHook(cfg.discordWebhook))
  const warn = plainDiscordHook(cfg.discordWebhook)
  const raceWarn = async () => {
    if (warn) {
      await warn('⚠️ **Pack claim failed** — close demongacha.com in the browser so only the CLI opens packs.')
    }
  }
  console.log('watching for new packs (ctrl+c to stop)')
  await watchAccount('', client, report, maxWaitMs, raceWarn)
}

const farmAll = async (intervalMsRaw: number): Promise<void> => {
  const cfg = loadConfig()
  if (cfg.accounts.length === 0) die('no accounts — dg accounts import <tokens.txt>')
  const hook = packDiscordHook(cfg.discordWebhook)
  const maxWait = Math.max(60_000, intervalMsRaw)
  console.log(`farm supervisor — reloads accounts.json every 60s — ctrl+c to stop`)
  await runFarmSupervisor(maxWait, (label, username) => makeReporter(label, username, hook))
}

const accountsList = async (): Promise<void> => {
  const cfg = await syncUsernames(loadConfig())
  console.log(`config: ${ACCOUNTS_FILE}`)
  console.log(`main: ${cfg.main ?? '(not set — use: dg accounts set-main <username>)'}`)
  console.log(`minTradeTier: ${cfg.minTradeTier ?? 'Legendary'}`)
  for (const a of cfg.accounts) {
    console.log(`  ${a.label}\t${a.username ?? '?'}`)
  }
}

const accountsSetMain = (name: string): void => {
  if (!name) die('usage: dg accounts set-main <username>')
  const cfg = loadConfig()
  cfg.main = name
  saveConfig(cfg)
  console.log(`main set to ${name}`)
}

const accountsImport = async (path: string): Promise<void> => {
  if (!path) die('usage: dg accounts import <tokens.txt>')
  const text = readFileSync(path, 'utf8')
  const n = await importTokenLines(text)
  console.log(`imported ${n} account(s) → ${ACCOUNTS_FILE}`)
}

const cmdConsolidate = async (argv: string[]): Promise<void> => {
  const dryRun = argv.includes('--dry-run')
  const one = argv.includes('--one')
  const singles = argv.includes('--singles')
  const bundle = singles && !argv.includes('--no-bundle')
  const tierFlag = argv.indexOf('--min-tier')
  const farmFlag = argv.indexOf('--farm')
  const cfg = loadConfig()
  if (tierFlag >= 0 && argv[tierFlag + 1]) cfg.minTradeTier = argv[tierFlag + 1]
  const farmUser = farmFlag >= 0 ? argv[farmFlag + 1] : undefined
  const maxFlag = argv.indexOf('--max')
  const maxN = maxFlag >= 0 ? Math.max(1, Number(argv[maxFlag + 1]) || 8) : one ? 1 : 8
  const all = clientsFromConfig(cfg)
  await consolidateAlts(cfg, all, dryRun, maxN, singles, farmUser, bundle)
}

const cmdAccept = async (): Promise<void> => {
  const cfg = await syncUsernames(loadConfig())
  const all = clientsFromConfig(cfg)
  const mainEntry = all.find((a) => a.username?.toLowerCase() === cfg.main?.toLowerCase())
  if (!mainEntry) return die('set main with dg accounts set-main <username>')
  const farmNames = new Set(
    all
      .filter((a) => a.username && a.username.toLowerCase() !== cfg.main?.toLowerCase())
      .map((a) => a.username!.toLowerCase())
  )
  const n = await acceptIncomingFromFarms(cfg, mainEntry.client, farmNames)
  console.log(n ? `accepted ${n}` : 'no pending trades from farm accounts')
}

const help = (): void => {
  console.log(`DemonBot CLI

packs (single default / first account):
  dg login
  dg status | open | watch [pollSeconds]

multi-account:
  dg accounts import <tokens.txt>   add accounts from a tokens file
  dg accounts list
  dg accounts set-main <username>  your main to receive cards
  dg farm [pollSeconds]             open packs on every account in parallel
  dg consolidate [--one] [--singles] [--no-bundle] [--min-tier Epic] [--farm user] [--dry-run]
  dg cycle [--dry-run]                 Epic+ → main, then junk dupes → main
  dg ladder                            mythic on alts: leg→epic→junk (3 trades each)
  dg ladder-sweep [--farm USER]        farm epics → main junk payment
  dg accept-trades                    accept incoming trades on main from farm alts
  dg friends link                     add every account in accounts.json as friends
  dg clans join [tag]                 request join clan (default from accounts.json)
  dg clans promote-co [tag]           main promotes every other account in roster to co-leader
  dg inventory [--min-tier Epic]      merged card list across all accounts

accounts.json lives in ${join(homedir(), '.demongacha')}

New accounts: sign-up is Discord-only on the site (30+ day Discord). The CLI cannot create accounts — export sid cookies after each login.

Rules: the site forbids alt farming and one-sided feeding; trades must be ~50% fair or they fail / risk auto-mod.`)
}

const run = async (): Promise<void> => {
  const argv = process.argv.slice(2)
  const cmd = argv[0]
  if (!cmd || cmd === 'help' || cmd === '--help') return help()

  if (cmd === 'login') return login()
  if (cmd === 'status') return status()
  if (cmd === 'open') return openAll()
  if (cmd === 'watch') return watch(Number(argv[1]) * 1000 || 20_000)
  if (cmd === 'farm') return farmAll(Number(argv[1]) * 1000 || 20_000)

  if (cmd === 'accounts') {
    const sub = argv[1]
    if (sub === 'list') return accountsList()
    if (sub === 'set-main') return accountsSetMain(argv[2] ?? '')
    if (sub === 'import') return accountsImport(argv[2] ?? '')
    die('usage: dg accounts list | import <file> | set-main <user>')
  }

  if (cmd === 'consolidate') return cmdConsolidate(argv)
  if (cmd === 'cycle') {
    const cfg = loadConfig()
    const all = clientsFromConfig(cfg)
    return runTradeCycle(cfg, all, argv.includes('--dry-run'))
  }
  if (cmd === 'ladder') {
    const cfg = loadConfig()
    const all = clientsFromConfig(cfg)
    return runLadderMythicsToMain(cfg, all, false)
  }
  if (cmd === 'ladder-sweep') {
    const cfg = loadConfig()
    const all = clientsFromConfig(cfg)
    const farmIdx = argv.indexOf('--farm')
    const farmUser = farmIdx >= 0 ? argv[farmIdx + 1] : undefined
    return sweepFarmEpicsToJunk(cfg, all, farmUser)
  }
  if (cmd === 'inventory' || cmd === 'scan') {
    const tierFlag = argv.indexOf('--min-tier')
    const minTier = tierFlag >= 0 ? argv[tierFlag + 1] ?? 'Epic' : 'Epic'
    const result = await scanCombinedInventory(undefined, minTier)
    return printCombinedInventory(result)
  }
  if (cmd === 'accept-trades') return cmdAccept()
  if (cmd === 'friends' && argv[1] === 'link') return runLinkAll()
  if (cmd === 'clans' && argv[1] === 'join') {
    const tag = (argv[2] ?? loadConfig().clanTag ?? '').trim().toLowerCase()
    if (!tag) die('usage: dg clans join <tag>')
    return runJoinClan(tag)
  }
  if (cmd === 'clans' && (argv[1] === 'promote-co' || argv[1] === 'co-leaders'))
    return runPromoteCoLeaders(argv[2])

  die(`unknown command "${cmd}" — try "dg help"`)
}

run().catch((err) => die('unexpected failure', err))