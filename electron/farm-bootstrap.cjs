const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')

const pollSec = Number(process.argv[2]) || 20
const root = process.env.DEMONBOT_ROOT || path.join(__dirname, '..')
const dist = path.join(root, 'dist')

const ensureEsm = () => {
  const rootPkg = path.join(root, 'package.json')
  const distPkg = path.join(dist, 'package.json')
  const esm = JSON.stringify({ type: 'module' }, null, 2) + '\n'
  if (!fs.existsSync(distPkg)) {
    fs.mkdirSync(dist, { recursive: true })
    fs.writeFileSync(distPkg, esm)
  }
  if (!fs.existsSync(rootPkg)) {
    fs.writeFileSync(rootPkg, esm)
  }
}

ensureEsm()

const run = async () => {
  const accounts = await import(pathToFileURL(path.join(dist, 'core', 'accounts.js')).href)
  const farm = await import(pathToFileURL(path.join(dist, 'farm', 'farm.js')).href)
  const notify = await import(pathToFileURL(path.join(dist, 'notify', 'notify.js')).href)
  const cfg = accounts.loadConfig()
  if (!cfg.accounts.length) {
    console.error('no accounts — add sid or import tokens first')
    process.exit(1)
  }
  const hook = notify.packDiscordHook(cfg.discordWebhook)
  const maxWait = Math.max(60_000, pollSec * 1000)
  console.log(`farm supervisor — poll ~${pollSec}s — accounts.json reloads every 60s`)
  await farm.runFarmSupervisor(maxWait, (label, username) => farm.makeReporter(label, username, hook))
}

run().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})