const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')

const root = process.env.DEMONBOT_ROOT || path.join(__dirname, '..')
const dist = path.join(root, 'dist')
const dryRun = process.argv[2] === '1'
const minTier = process.argv[3] || 'Legendary'
const farmUser = process.argv[4] || ''
const maxTrades = Number(process.argv[5]) || 6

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
  const bot = await import(pathToFileURL(path.join(dist, 'trade', 'trade-bot.js')).href)
  await bot.runTradeBot({
    dryRun,
    minTier,
    farmUser: farmUser || undefined,
    maxTrades,
  })
}

run().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
