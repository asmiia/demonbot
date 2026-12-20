const $ = (id) => document.getElementById(id)
const logEl = $('log')
let busy = false

const consoleStatus = $('consoleStatus')
const consoleDock = $('consoleDock')

const TIER_RANK = {
  Common: 1,
  Uncommon: 2,
  Rare: 3,
  Epic: 4,
  Legendary: 5,
  Mythic: 6,
  Apex: 7,
}

const SOUND_TIERS = new Set(['Legendary', 'Mythic', 'Apex'])
let audioCtx = null
let soundTimer = 0
let pendingSoundTier = ''
let appSettings = {
  showMissingCards: false,
  missingScope: 'roster',
  collectionPageSize: 24,
  farmPollSec: 20,
  pullSounds: true,
  scanOnOpen: false,
  collapseActivity: false,
  desktopAlerts: true,
  autoUpdate: true,
  joinClan: false,
}
let collectionView = 'owned'
let collectionQuery = ''
let collectionTier = ''
let collectionHolo = false
let collectionAccount = ''
let selectedMissingCard = null
let lastPendingCount = -1
let collectionScanned = false
let accountByLabel = {}
let mainUsername = ''
let cacheSaveTimer = 0
let farmAccounts = []
const recentPulls = []
let farmHealthByLabel = {}
let sessionByLabel = {}

const PULL_LINE =
  /^\[([^\]]+)\]\s+•\s+(Common|Uncommon|Rare|Epic|Legendary|Mythic|Apex)(?:\s+(holo))?\s+#(\d+)\s+(.+)$/i

const escapeHtml = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

const detectTier = (line) => {
  const text = String(line)
  for (const tier of ['Apex', 'Mythic', 'Legendary', 'Epic', 'Rare', 'Uncommon', 'Common']) {
    if (new RegExp(`\\b${tier}\\b`, 'i').test(text)) return tier
  }
  if (/\bLeg\b/.test(text)) return 'Legendary'
  return ''
}

const detectPullTier = (line) => {
  const match = String(line).match(/\b(Apex|Mythic|Legendary)\b(?:\s+holo)?\s+#\d+/i)
  if (!match) return ''
  const raw = match[1]
  return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase()
}

const ensureAudio = async () => {
  const Ctx = window.AudioContext || window.webkitAudioContext
  if (!Ctx) return null
  if (!audioCtx) audioCtx = new Ctx()
  if (audioCtx.state === 'suspended') {
    try {
      await audioCtx.resume()
    } catch {
      return audioCtx
    }
  }
  return audioCtx
}

const playTone = (ctx, freq, start, duration, gainValue) => {
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = 'triangle'
  osc.frequency.value = freq
  gain.gain.setValueAtTime(0.0001, start)
  gain.gain.exponentialRampToValueAtTime(gainValue, start + 0.02)
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration)
  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(start)
  osc.stop(start + duration + 0.02)
}

const playPullSound = async (tier) => {
  const ctx = await ensureAudio()
  if (!ctx || ctx.state !== 'running') {
    appendLog('pull sound blocked')
    return
  }
  const now = ctx.currentTime
  if (tier === 'Apex') {
    ;[392, 523, 659, 784, 1046].forEach((freq, i) => playTone(ctx, freq, now + i * 0.09, 0.28, 0.18))
    return
  }
  if (tier === 'Mythic') {
    ;[440, 554, 659, 880].forEach((freq, i) => playTone(ctx, freq, now + i * 0.08, 0.22, 0.16))
    return
  }
  ;[523, 659, 784].forEach((freq, i) => playTone(ctx, freq, now + i * 0.07, 0.2, 0.15))
}

const queuePullSound = (tier) => {
  if (!appSettings.pullSounds) return
  if (!SOUND_TIERS.has(tier)) return
  if (!pendingSoundTier || TIER_RANK[tier] > TIER_RANK[pendingSoundTier]) pendingSoundTier = tier
  window.clearTimeout(soundTimer)
  soundTimer = window.setTimeout(() => {
    const next = pendingSoundTier
    pendingSoundTier = ''
    if (next) playPullSound(next)
  }, 180)
}

const flashActivity = (tier) => {
  if (!SOUND_TIERS.has(tier)) return
  consoleDock.classList.remove('flash-Legendary', 'flash-Mythic', 'flash-Apex')
  consoleDock.classList.add(`flash-${tier}`)
  window.setTimeout(() => {
    consoleDock.classList.remove(`flash-${tier}`)
  }, 1400)
}

const lineKind = (line) => {
  const text = String(line).toLowerCase()
  if (text.includes('error') || text.includes('failed') || text.includes('retry:')) return 'is-error'
  if (text.includes('done') || text.includes('started') || text.includes('saved') || text.includes('accepted')) return 'is-ok'
  if (text.startsWith('---') || text.includes('idle')) return 'is-muted'
  return ''
}

const appendLog = (line) => {
  const t = new Date().toLocaleTimeString()
  const tier = detectTier(line)
  const pullMatch = String(line).match(PULL_LINE)
  const pullTier = pullMatch
    ? pullMatch[2].charAt(0).toUpperCase() + pullMatch[2].slice(1).toLowerCase()
    : detectPullTier(line)
  const kind = lineKind(line)
  const row = document.createElement('div')
  row.className = ['log-line', tier ? `tier-${tier}` : '', kind].filter(Boolean).join(' ')
  row.innerHTML = `<span class="log-time">${escapeHtml(t)}</span><span class="log-text">${escapeHtml(line)}</span>`
  logEl.appendChild(row)
  while (logEl.childElementCount > 400) logEl.removeChild(logEl.firstElementChild)
  logEl.scrollTop = logEl.scrollHeight
  queuePullSound(pullTier)
  flashActivity(pullTier)
  applyActivityPull(line)
  pushRecentPull(line)
  if (appSettings.desktopAlerts && SOUND_TIERS.has(pullTier) && pullMatch) {
    window.dgApp.notify(`${pullTier} pull`, line)
  }
}

const skipBusy = new Set([
  'btnFarmStop',
  'btnTradeBotStop',
  'btnTradesRefresh',
  'btnTradesPending',
  'btnTradesHistory',
  'btnTradeModalClose',
  'btnClearLog',
  'btnConsoleCollapse',
  'btnTradesAll',
  'btnTradesOutside',
  'btnTradesRoster',
  'btnOwnersModalClose',
  'btnWinMin',
  'btnWinMax',
  'btnWinClose',
])

const setBusy = (on) => {
  busy = on
  consoleStatus.textContent = on ? 'working…' : 'idle'
  consoleStatus.classList.toggle('is-busy', on)
  consoleStatus.classList.toggle('is-live', !on && consoleStatus.dataset.farm === '1')
  document.querySelectorAll('.btn').forEach((b) => {
    if (skipBusy.has(b.id) || b.classList.contains('nav-item')) return
    b.disabled = on
  })
  if (on) return
  const farmLive = consoleStatus.dataset.farm === '1'
  $('btnFarmStart').disabled = farmLive
  $('btnFarmStop').disabled = !farmLive
  const botLive = $('tradeBotStatusPill')?.classList.contains('is-live')
  if ($('btnTradeBotStart')) $('btnTradeBotStart').disabled = !!botLive
  if ($('btnTradeBotStop')) $('btnTradeBotStop').disabled = !botLive
}

const syncNavLiquid = () => {}

const switchTab = (name) => {
  document.querySelectorAll('.nav-item').forEach((t) => {
    const on = t.dataset.tab === name
    t.classList.toggle('active', on)
    t.setAttribute('aria-selected', on ? 'true' : 'false')
  })
  document.querySelectorAll('.tab-panel').forEach((p) => {
    const on = p.id === `panel-${name}`
    p.classList.toggle('active', on)
    p.hidden = !on
  })
  requestAnimationFrame(syncNavLiquid)
  if (name === 'activity' && appSettings.scanOnOpen && !collectionScanned && !busy) {
    handleScanInventory()
  }
  if (name === 'trades') loadTrades()
}

const syncScanButtons = () => {
  const cached = collectionScanned || !!(lastInventory?.combined?.length)
  $('btnScanActivity').textContent = cached ? 'Rescan' : 'Scan all accounts'
  $('btnScan').textContent = cached ? 'Rescan combined' : 'Scan combined'
}

document.querySelectorAll('.nav-item').forEach((t) => {
  t.addEventListener('click', () => switchTab(t.dataset.tab))
})
window.addEventListener('resize', syncNavLiquid)

$('btnWinMin').addEventListener('click', () => window.dgApp.winMinimize())
$('btnWinMax').addEventListener('click', () => window.dgApp.winMaximize())
$('btnWinClose').addEventListener('click', () => window.dgApp.winClose())

const run = async (fn) => {
  if (busy) return
  setBusy(true)
  try {
    await fn()
  } finally {
    setBusy(false)
  }
}

const applyBranding = (b) => {
  if (!b) return
  const raw = (b.accent || '').trim().toLowerCase()
  const stale = !raw || raw === '#fff' || raw === '#ffffff' || raw === '#3d8bfd'
  const accent = stale ? '#fbbf24' : b.accent
  const onPrimary = accent.toLowerCase() === '#fbbf24' ? '#1a1204' : '#ffffff'
  document.documentElement.style.setProperty('--accent', accent)
  document.documentElement.style.setProperty('--md-primary', accent)
  document.documentElement.style.setProperty('--md-on-primary', onPrimary)
  $('titlebarBrand').textContent = 'DemonBot'
  document.title = 'DemonBot'
  $('brandAccent').value = accent
}

const applySettingsToForm = (cfg) => {
  applyBranding(cfg.branding)
  $('discordWebhook').value = cfg.discordWebhook || ''
  $('clanTag').value = cfg.clanTag || ''
  $('defaultMinTier').value = cfg.minTradeTier || 'Legendary'
  if (cfg.minTradeTier) $('minTier').value = cfg.minTradeTier
  appSettings = {
    showMissingCards: !!cfg.showMissingCards,
    missingScope: cfg.missingScope === 'main' ? 'main' : 'roster',
    collectionPageSize: Number(cfg.collectionPageSize) || 24,
    farmPollSec: Math.max(20, Number(cfg.farmPollSec) || 20),
    pullSounds: cfg.pullSounds !== false,
    scanOnOpen: !!cfg.scanOnOpen,
    collapseActivity: !!cfg.collapseActivity,
    desktopAlerts: cfg.desktopAlerts !== false,
    autoUpdate: cfg.autoUpdate !== false,
    joinClan: !!cfg.joinClan,
  }
  $('optShowMissing').checked = appSettings.showMissingCards
  $('missingScope').value = appSettings.missingScope
  $('collectionPageSize').value = String(appSettings.collectionPageSize)
  $('defaultPollSec').value = String(appSettings.farmPollSec)
  $('pollSec').value = String(appSettings.farmPollSec)
  $('optPullSounds').checked = appSettings.pullSounds
  $('optScanOnOpen').checked = appSettings.scanOnOpen
  $('optCollapseActivity').checked = appSettings.collapseActivity
  $('optDesktopAlerts').checked = appSettings.desktopAlerts
  $('optAutoUpdate').checked = appSettings.autoUpdate
  $('optJoinClan').checked = appSettings.joinClan
  setActivityCollapsed(appSettings.collapseActivity)
}

const setActivityCollapsed = (collapsed) => {
  consoleDock.classList.toggle('collapsed', collapsed)
  $('btnConsoleCollapse').textContent = collapsed ? 'Show' : 'Hide'
  $('btnConsoleCollapse').setAttribute('aria-expanded', collapsed ? 'false' : 'true')
}

const setFarmStatus = (live) => {
  const pill = $('farmStatusPill')
  if (!pill) return
  pill.textContent = live ? 'Running' : 'Idle'
  pill.classList.toggle('is-live', live)
}

const setTradeBotStatus = (live) => {
  const pill = $('tradeBotStatusPill')
  if (!pill) return
  pill.textContent = live ? 'Running' : 'Idle'
  pill.classList.toggle('is-live', live)
  $('btnTradeBotStart').disabled = live
  $('btnTradeBotStop').disabled = !live
}

const renderFarmStats = () => {
  const root = $('farmStats')
  if (!root) return
  const totals = lastInventory?.totals
  const completion = lastInventory?.completion
  root.innerHTML = ''
  const items = [
    [String(farmAccounts.length || 0), 'Accounts'],
    [totals?.unique ? String(totals.unique) : '—', 'Levels'],
    [completion?.totalLevels ? `${((completion.combinedCompletion || 0) * 100).toFixed(1)}%` : '—', 'Completion'],
  ]
  for (const [value, label] of items) {
    const card = document.createElement('div')
    card.className = 'farm-stat'
    const num = document.createElement('b')
    num.textContent = value
    const cap = document.createElement('span')
    cap.textContent = label
    card.append(num, cap)
    root.appendChild(card)
  }
}

const packWaitLabel = (health) => {
  if (!health?.nextPackAt || !health.serverNow) return 'Waiting'
  const sec = Math.max(0, Math.round((health.nextPackAt - health.serverNow) / 1000))
  if (sec <= 0) return 'Ready'
  if (sec < 60) return `${sec}s`
  return `${Math.round(sec / 60)}m`
}

const renderFarmRoster = () => {
  const root = $('farmRoster')
  if (!root) return
  root.innerHTML = ''
  for (const a of farmAccounts) {
    const li = document.createElement('li')
    const isMain = a.username === mainUsername
    li.className = isMain ? 'main' : ''
    const left = document.createElement('span')
    left.textContent = a.label
    const health = farmHealthByLabel[a.label]
    const right = document.createElement('span')
    right.className = 'farm-health'
    if (!health) {
      right.innerHTML = `<b>${escapeHtml(a.username)}</b><span>Checking packs…</span>`
    } else if (!health.ok) {
      right.classList.add(health.status === 'rate' ? 'is-warn' : 'is-bad')
      right.innerHTML = `<b>${escapeHtml(health.error || 'Session error')}</b><span>${escapeHtml(a.username)}</span>`
    } else {
      right.classList.add('is-ok')
      const bonus = health.holidayReady ? ` · ${health.holidayReady} bonus` : ''
      right.innerHTML = `<b>${health.packs} / ${health.cap} packs</b><span>${escapeHtml(a.username)} · ${escapeHtml(packWaitLabel(health))}${bonus}</span>`
    }
    li.append(left, right)
    root.appendChild(li)
  }
}

const refreshFarmHealth = async () => {
  try {
    const rows = await window.dgApp.farmHealth()
    farmHealthByLabel = {}
    for (const row of rows || []) farmHealthByLabel[row.label] = row
    renderFarmRoster()
  } catch (err) {
    appendLog(`farm health failed: ${err.message || err}`)
  }
}

const renderRecentPulls = () => {
  const root = $('farmRecent')
  if (!root) return
  root.innerHTML = ''
  for (const pull of recentPulls) {
    const row = document.createElement('div')
    row.className = `farm-recent-row${pull.tier ? ` tier-${pull.tier}` : ''}`
    const left = document.createElement('span')
    left.textContent = `${pull.label} · #${pull.rank} ${pull.name}`
    const tier = document.createElement('span')
    tier.className = 'farm-pull-tier'
    tier.textContent = pull.holo ? `${pull.tier} holo` : pull.tier
    row.append(left, tier)
    root.appendChild(row)
  }
}

const pushRecentPull = (line) => {
  const match = String(line).match(PULL_LINE)
  if (!match) return
  recentPulls.unshift({
    label: match[1],
    tier: match[2].charAt(0).toUpperCase() + match[2].slice(1).toLowerCase(),
    holo: !!match[3],
    rank: match[4],
    name: match[5].trim(),
  })
  if (recentPulls.length > 16) recentPulls.length = 16
  renderRecentPulls()
}

const renderConfig = (cfg) => {
  const mainSelect = $('mainSelect')
  const farmFilter = $('farmFilter')
  const tradeAccountFilter = $('tradeAccountFilter')
  const collectionAccountSelect = $('collectionAccount')
  const accountList = $('accountList')
  mainSelect.innerHTML = ''
  farmFilter.innerHTML = '<option value="">All</option>'
  if (tradeAccountFilter) tradeAccountFilter.innerHTML = '<option value="">All accounts</option>'
  if (collectionAccountSelect) collectionAccountSelect.innerHTML = '<option value="">All accounts</option>'
  accountList.innerHTML = ''
  if (collectionAccountSelect) collectionAccountSelect.value = collectionAccount
  applySettingsToForm(cfg)
  accountByLabel = {}
  mainUsername = cfg.main || ''
  farmAccounts = cfg.accounts || []
  renderFarmRoster()
  renderFarmStats()
  for (const a of cfg.accounts) {
    accountByLabel[a.label] = a.username
    const opt = document.createElement('option')
    opt.value = a.username
    opt.textContent = a.username
    if (a.username === cfg.main) opt.selected = true
    mainSelect.appendChild(opt)
    const li = document.createElement('li')
    const name = document.createElement('span')
    name.textContent = `${a.label} · ${a.username}`
    const status = document.createElement('span')
    const session = sessionByLabel[a.label]
    status.className = 'account-status'
    if (!session) status.textContent = ''
    else if (session.ok) {
      status.classList.add('is-ok')
      status.textContent = 'OK'
    } else {
      status.classList.add(session.status === 'rate' ? 'is-warn' : 'is-bad')
      status.textContent = session.error || 'Expired'
    }
    const actions = document.createElement('span')
    actions.className = 'account-actions'
    const relabel = document.createElement('button')
    relabel.type = 'button'
    relabel.className = 'btn ghost btn-tiny'
    relabel.textContent = 'Rename'
    relabel.addEventListener('click', () => handleRelabelAccount(a.username, a.label))
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'btn ghost btn-tiny'
    remove.textContent = 'Remove'
    remove.addEventListener('click', () => handleRemoveAccount(a.username))
    actions.append(status, relabel, remove)
    li.append(name, actions)
    accountList.appendChild(li)
    if (collectionAccountSelect) {
      const co = document.createElement('option')
      co.value = a.username
      co.textContent = a.username === cfg.main ? `${a.username} · main` : a.username
      if (a.username === collectionAccount) co.selected = true
      collectionAccountSelect.appendChild(co)
    }
    if (a.username !== cfg.main) {
      const fo = document.createElement('option')
      fo.value = a.username
      fo.textContent = a.username
      farmFilter.appendChild(fo)
    }
    if (tradeAccountFilter) {
      const to = document.createElement('option')
      to.value = a.username
      to.textContent = a.username === cfg.main ? `${a.username} · main` : a.username
      tradeAccountFilter.appendChild(to)
    }
  }
}

const TIER_CHIP_ORDER = ['Apex', 'Mythic', 'Legendary', 'Epic', 'Rare', 'Uncommon', 'Common']

let lastInventory = null
let collectionPage = 1

const tierSlug = (tier) => String(tier).replace(/\s+/g, '-')

const cardThumbUrl = (thumb) => {
  if (!thumb) return ''
  if (thumb.startsWith('http://') || thumb.startsWith('https://')) return thumb
  const path = thumb.startsWith('/') ? thumb : `/${thumb}`
  return `https://demongacha.com${path}`
}

const pctLabel = (value) => `${((value || 0) * 100).toFixed(1)}%`

const completionStatus = (completion) => {
  if (!completion?.totalLevels) return { text: 'Scan to check completionist', kind: '' }
  if (completion.combinedMissing <= 0) return { text: 'Completionist', kind: 'is-done' }
  if (completion.combinedMissing <= 50 || completion.combinedCompletion >= 0.9) {
    return { text: `Close · ${completion.combinedMissing} missing`, kind: 'is-close' }
  }
  return { text: `${completion.combinedMissing} missing`, kind: '' }
}

const renderCompletion = (completion) => {
  if (!completion?.totalLevels) return null
  const card = document.createElement('section')
  card.className = 'completion-card'
  const status = completionStatus(completion)
  const top = document.createElement('div')
  top.className = 'completion-top'
  const title = document.createElement('h2')
  title.className = 'completion-title'
  title.textContent = 'Completionist'
  const statusEl = document.createElement('span')
  statusEl.className = ['completion-status', status.kind].filter(Boolean).join(' ')
  statusEl.textContent = status.text
  top.append(title, statusEl)

  const bar = document.createElement('div')
  bar.className = 'completion-bar'
  bar.setAttribute('role', 'progressbar')
  bar.setAttribute('aria-valuemin', '0')
  bar.setAttribute('aria-valuemax', '100')
  bar.setAttribute('aria-valuenow', String(Math.round((completion.combinedCompletion || 0) * 100)))
  bar.setAttribute('aria-label', 'Combined collection completion')
  const fill = document.createElement('div')
  fill.className = 'completion-fill'
  fill.style.width = `${Math.min(100, (completion.combinedCompletion || 0) * 100)}%`
  bar.appendChild(fill)

  const meta = document.createElement('div')
  meta.className = 'completion-meta'
  const combined = document.createElement('span')
  combined.innerHTML = `Roster <b>${completion.combinedUnique}</b> / ${completion.totalLevels} · ${pctLabel(completion.combinedCompletion)}`
  const main = document.createElement('span')
  const mainName = completion.mainUsername || 'main'
  main.innerHTML = `${escapeHtml(mainName)} <b>${completion.mainUnique}</b> / ${completion.totalLevels} · ${pctLabel(completion.mainCompletion)}`
  meta.append(combined, main)

  card.append(top, bar, meta)
  return card
}

const missingCards = (data) =>
  appSettings.missingScope === 'main' ? data?.missingMain || [] : data?.missingRoster || []

const renderCard = (c, missing = false) => {
  const holo = (c.holoCopies ?? 0) > 0
  const article = document.createElement('article')
  article.className = `gc-card gc-tier-${tierSlug(c.tier)}${holo ? ' is-holo' : ''}${missing ? ' is-missing' : ''}`
  article.setAttribute('role', 'listitem')
  article.title = c.accounts?.join(', ') ?? ''

  const bar = document.createElement('div')
  bar.className = 'gc-card-bar'
  const rank = document.createElement('span')
  rank.className = 'gc-rank'
  rank.textContent = c.rank ? `#${c.rank}` : '—'
  const badge = document.createElement('span')
  badge.className = 'gc-badge'
  badge.textContent = (c.tier || '').toUpperCase()
  bar.append(rank, badge)

  const thumbWrap = document.createElement('div')
  thumbWrap.className = 'gc-thumb-wrap'
  const src = cardThumbUrl(c.thumb)
  if (src) {
    const img = document.createElement('img')
    img.className = 'gc-thumb'
    img.src = src
    img.alt = ''
    img.loading = 'lazy'
    thumbWrap.appendChild(img)
  } else {
    const ph = document.createElement('div')
    ph.className = 'gc-thumb gc-thumb-ph'
    ph.setAttribute('aria-hidden', 'true')
    thumbWrap.appendChild(ph)
  }
  if ((c.copies ?? 0) > 1) {
    const cnt = document.createElement('span')
    cnt.className = 'gc-copy-badge'
    cnt.textContent = `×${c.copies}`
    thumbWrap.appendChild(cnt)
  }
  if (holo) {
    const holoTag = document.createElement('span')
    holoTag.className = 'gc-holo-tag'
    holoTag.textContent = 'HOLO'
    thumbWrap.appendChild(holoTag)
  }
  if (missing) {
    const miss = document.createElement('span')
    miss.className = 'gc-missing-tag'
    miss.textContent = 'MISSING'
    thumbWrap.appendChild(miss)
  }

  const name = document.createElement('h3')
  name.className = 'gc-name'
  name.textContent = c.name

  const who =
    (c.accounts?.length ?? 0) > 2 ? `${c.accounts.length} accounts` : (c.accounts || []).join(', ')
  const meta = document.createElement('p')
  meta.className = 'gc-meta'
  meta.textContent = missing ? `${c.value ?? 0} pts · missing` : `${c.value ?? 0} pts · ${who}`

  const star = document.createElement('span')
  star.className = 'gc-star'
  star.setAttribute('aria-hidden', 'true')
  star.textContent = '★'

  article.append(bar, thumbWrap, name, meta, star)
  if (missing) {
    article.tabIndex = 0
    article.setAttribute('aria-label', `Show owners for ${c.name}`)
    article.addEventListener('click', () => openOwnersModal(c))
    article.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault()
        openOwnersModal(c)
      }
    })
  }
  return article
}

const cardMatchesFilters = (c, missing = false) => {
  const q = collectionQuery.trim().toLowerCase()
  if (q) {
    const rankHit = String(c.rank || '') === q.replace(/^#/, '')
    const nameHit = String(c.name || '')
      .toLowerCase()
      .includes(q)
    if (!rankHit && !nameHit) return false
  }
  if (collectionTier && c.tier !== collectionTier) return false
  if (collectionHolo && !(c.holoCopies > 0) && !c.holo) return false
  if (!missing && collectionAccount && !(c.accounts || []).includes(collectionAccount)) return false
  return true
}

const handleCollectionPage = (nextPage) => {
  collectionPage = nextPage
  renderInventory(lastInventory, false)
  $('inventory').scrollTop = 0
}

const handleCollectionView = (view) => {
  collectionView = view
  collectionPage = 1
  renderInventory(lastInventory, false)
  $('inventory').scrollTop = 0
}

const handleCollectionTier = (tier) => {
  collectionTier = collectionTier === tier ? '' : tier
  collectionPage = 1
  renderInventory(lastInventory, false)
}

const renderPager = (page, pages, total) => {
  const pager = document.createElement('nav')
  pager.className = 'pager'
  pager.setAttribute('aria-label', 'Collection pages')

  const makeBtn = (label, target, disabled) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'page-btn'
    btn.textContent = label
    btn.disabled = disabled
    btn.addEventListener('click', () => handleCollectionPage(target))
    return btn
  }

  const label = document.createElement('span')
  label.className = 'pager-label'
  label.textContent = `Page ${page} / ${pages} · ${total}`

  pager.append(
    makeBtn('First', 1, page <= 1),
    makeBtn('Prev', page - 1, page <= 1),
    label,
    makeBtn('Next', page + 1, page >= pages),
    makeBtn('Last', pages, page >= pages)
  )
  return pager
}

const renderInventory = (payload, resetPage = true) => {
  const root = $('inventory')
  root.innerHTML = ''
  const data = payload?.combined ? payload : { combined: [], perAccount: payload ?? [], totals: {} }
  lastInventory = data
  renderFarmStats()
  if (resetPage) collectionPage = 1
  const { combined, perAccount, totals, tierCounts, completion } = data
  const missing = missingCards(data)
  const showMissing = appSettings.showMissingCards && (missing.length > 0 || data.missingRoster || data.missingMain)
  if (!showMissing) collectionView = 'owned'
  const viewingMissing = showMissing && collectionView === 'missing'

  $('inventoryHint').textContent = totals?.unique
    ? `${totals.unique} levels · ${totals.copies} copies · ${totals.accounts} accounts`
    : ''
  syncScanButtons()

  const completionCard = renderCompletion(completion)
  if (completionCard) root.appendChild(completionCard)

  if (showMissing) {
    const views = document.createElement('div')
    views.className = 'collection-views'
    const ownedBtn = document.createElement('button')
    ownedBtn.type = 'button'
    ownedBtn.className = `view-btn${collectionView === 'owned' ? ' active' : ''}`
    ownedBtn.textContent = `Owned ${combined?.length ?? 0}`
    ownedBtn.addEventListener('click', () => handleCollectionView('owned'))
    const missingBtn = document.createElement('button')
    missingBtn.type = 'button'
    missingBtn.className = `view-btn${collectionView === 'missing' ? ' active' : ''}`
    missingBtn.textContent = `Missing ${missing.length}`
    missingBtn.addEventListener('click', () => handleCollectionView('missing'))
    views.append(ownedBtn, missingBtn)
    root.appendChild(views)
  }

  const chips = document.createElement('div')
  chips.className = 'tier-chips'
  const allChip = document.createElement('button')
  allChip.type = 'button'
  allChip.className = `tier-chip${collectionTier ? '' : ' active'}`
  allChip.textContent = 'All tiers'
  allChip.addEventListener('click', () => handleCollectionTier(''))
  chips.appendChild(allChip)
  for (const t of TIER_CHIP_ORDER) {
    const count = viewingMissing
      ? missing.filter((c) => c.tier === t).length
      : tierCounts?.[t] || 0
    if (!count) continue
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = `tier-chip tier-chip-${tierSlug(t)}${collectionTier === t ? ' active' : ''}`
    chip.textContent = `${t} ${count}`
    chip.addEventListener('click', () => handleCollectionTier(t))
    chips.appendChild(chip)
  }
  root.appendChild(chips)

  const source = (viewingMissing ? missing : combined || []).filter((c) => cardMatchesFilters(c, viewingMissing))
  const sorted = [...source].sort(
    (a, b) => (a.rank || 99999) - (b.rank || 99999) || (b.value ?? 0) - (a.value ?? 0)
  )
  const pageSize = appSettings.collectionPageSize || 24
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize))
  collectionPage = Math.min(Math.max(1, collectionPage), pages)
  const start = (collectionPage - 1) * pageSize
  const pageItems = sorted.slice(start, start + pageSize)

  const grid = document.createElement('div')
  grid.className = 'card-grid'
  grid.setAttribute('role', 'list')
  for (const c of pageItems) grid.appendChild(renderCard(c, viewingMissing))
  root.appendChild(grid)

  if (sorted.length) root.appendChild(renderPager(collectionPage, pages, sorted.length))

  if (perAccount?.length) {
    const details = document.createElement('details')
    details.className = 'inv-accounts-fold'
    const sum = document.createElement('summary')
    sum.textContent = 'Per-account counts'
    details.appendChild(sum)
    const list = document.createElement('div')
    list.className = 'inv-accounts-list'
    for (const r of perAccount) {
      const row = document.createElement('div')
      row.className = `inv-account-row${r.isMain ? ' main' : ''}`
      row.textContent = `${r.username}${r.isMain ? ' · main' : ''} — Apex ${r.apex} · Mythic ${r.mythic} · Leg ${r.legendary} · Epic ${r.epic}`
      list.appendChild(row)
    }
    details.appendChild(list)
    root.appendChild(details)
  }
}

const refreshConfig = async () => {
  const cfg = await window.dgApp.getConfig()
  renderConfig(cfg)
}

window.dgApp.onLog(appendLog)
window.dgApp.onInventory((rows) => {
  collectionScanned = true
  renderInventory(rows)
})
window.dgApp.onFarmStopped(() => {
  $('btnFarmStart').disabled = false
  $('btnFarmStop').disabled = true
  $('btnOpenPacks').disabled = false
  consoleStatus.dataset.farm = '0'
  consoleStatus.textContent = 'farm stopped'
  consoleStatus.classList.remove('is-live', 'is-busy')
  setFarmStatus(false)
})

$('btnFarmStart').addEventListener('click', () =>
  run(async () => {
    const sec = Number($('pollSec').value) || appSettings.farmPollSec || 20
    const r = await window.dgApp.farmStart(sec)
    if (r.ok) {
      $('btnFarmStart').disabled = true
      $('btnFarmStop').disabled = false
      $('btnOpenPacks').disabled = true
      consoleStatus.dataset.farm = '1'
      consoleStatus.textContent = 'farm running'
      consoleStatus.classList.add('is-live')
      consoleStatus.classList.remove('is-busy')
      setFarmStatus(true)
      ensureAudio()
      appendLog('farm started — watch lines below for pack opens')
    } else if (r.error) {
      appendLog(r.error)
    }
  })
)

$('btnClearLog').addEventListener('click', () => {
  logEl.innerHTML = ''
})

$('btnConsoleCollapse').addEventListener('click', () => {
  setActivityCollapsed(!consoleDock.classList.contains('collapsed'))
})

$('optCollapseActivity').addEventListener('change', async () => {
  const collapsed = $('optCollapseActivity').checked
  appSettings.collapseActivity = collapsed
  setActivityCollapsed(collapsed)
  await window.dgApp.saveSettings({
    discordWebhook: $('discordWebhook').value,
    clanTag: $('clanTag').value,
    minTradeTier: $('defaultMinTier').value,
    showMissingCards: $('optShowMissing').checked,
    missingScope: $('missingScope').value,
    collectionPageSize: Number($('collectionPageSize').value) || 24,
    farmPollSec: Number($('defaultPollSec').value) || 20,
    pullSounds: $('optPullSounds').checked,
    scanOnOpen: $('optScanOnOpen').checked,
    collapseActivity: collapsed,
    desktopAlerts: $('optDesktopAlerts').checked,
    autoUpdate: $('optAutoUpdate').checked,
    joinClan: $('optJoinClan').checked,
  })
})

let resizeStartY = 0
let resizeStartH = 0
$('consoleResize').addEventListener('mousedown', (e) => {
  resizeStartY = e.clientY
  resizeStartH = consoleDock.offsetHeight
  const onMove = (ev) => {
    const next = Math.min(window.innerHeight * 0.55, Math.max(120, resizeStartH + (resizeStartY - ev.clientY)))
    consoleDock.style.height = `${next}px`
  }
  const onUp = () => {
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
})

window.addEventListener('error', (e) => {
  appendLog(`UI error: ${e.message}`)
})

$('btnSaveBranding').addEventListener('click', () =>
  run(async () => {
    const b = await window.dgApp.saveBranding({
      appName: 'DemonBot',
      accent: $('brandAccent').value,
    })
    applyBranding(b)
    appendLog('appearance saved')
  })
)

$('btnSaveSettings').addEventListener('click', () =>
  run(async () => {
    const cfg = await window.dgApp.saveSettings({
      discordWebhook: $('discordWebhook').value,
      clanTag: $('clanTag').value,
      minTradeTier: $('defaultMinTier').value,
      showMissingCards: $('optShowMissing').checked,
      missingScope: $('missingScope').value,
      collectionPageSize: Number($('collectionPageSize').value) || 24,
      farmPollSec: Number($('defaultPollSec').value) || 20,
      pullSounds: $('optPullSounds').checked,
      scanOnOpen: $('optScanOnOpen').checked,
      collapseActivity: $('optCollapseActivity').checked,
      desktopAlerts: $('optDesktopAlerts').checked,
      autoUpdate: $('optAutoUpdate').checked,
      joinClan: $('optJoinClan').checked,
    })
    applySettingsToForm(cfg)
    $('minTier').value = cfg.minTradeTier || 'Legendary'
    if (lastInventory) renderInventory(lastInventory, false)
    appendLog('settings saved')
  })
)

$('btnSetMain').addEventListener('click', () =>
  run(async () => {
    const username = $('mainSelect').value
    await window.dgApp.setMain(username)
    appendLog(`main set to ${username}`)
    await refreshConfig()
  })
)

$('btnImport').addEventListener('click', () => run(() => window.dgApp.importAccountsFile()))

$('btnOpenConfig').addEventListener('click', () => window.dgApp.openConfigFolder())

$('btnCheckSessions').addEventListener('click', () =>
  run(async () => {
    const rows = await window.dgApp.checkSessions()
    sessionByLabel = {}
    let ok = 0
    for (const row of rows || []) {
      sessionByLabel[row.label] = row
      if (row.ok) ok++
    }
    await refreshConfig()
    appendLog(`sessions checked — ${ok}/${(rows || []).length} ok`)
  })
)

$('optPullSounds').addEventListener('change', async () => {
  appSettings.pullSounds = $('optPullSounds').checked
  if (appSettings.pullSounds) await playPullSound('Legendary')
})

$('optDesktopAlerts').addEventListener('change', () => {
  appSettings.desktopAlerts = $('optDesktopAlerts').checked
})

let lastUpdate = null

const renderUpdate = (info) => {
  lastUpdate = info
  const current = info?.current || '1.1.0'
  if (!info?.ok) {
    $('updateStatus').textContent = info?.error || `Version ${current}`
    $('btnInstallUpdate').hidden = true
    return
  }
  $('updateStatus').textContent = info.available
    ? `Version ${current} · ${info.latest} available`
    : `Version ${current} · ${info.message || 'Up to date'}`
  $('btnInstallUpdate').hidden = !info.available
}

window.dgApp.onUpdate(renderUpdate)

$('optAutoUpdate').addEventListener('change', async () => {
  appSettings.autoUpdate = $('optAutoUpdate').checked
  await window.dgApp.saveSettings({ autoUpdate: appSettings.autoUpdate })
})

$('btnCheckUpdate').addEventListener('click', () =>
  run(async () => {
    $('btnCheckUpdate').disabled = true
    $('updateStatus').textContent = 'Checking for updates…'
    const info = await window.dgApp.checkUpdate()
    renderUpdate(info)
    $('btnCheckUpdate').disabled = false
  })
)

$('btnInstallUpdate').addEventListener('click', () =>
  run(async () => {
    $('btnInstallUpdate').disabled = true
    $('updateStatus').textContent = 'Downloading update…'
    const result = await window.dgApp.installUpdate()
    if (!result?.ok) {
      $('updateStatus').textContent = result?.error || 'Install failed'
      $('btnInstallUpdate').disabled = false
      return
    }
    $('updateStatus').textContent = result.restart
      ? 'Restarting to finish the update'
      : 'Update downloaded'
  })
)

let accountDialogMode = ''
let accountDialogUsername = ''
let accountDialogLabel = ''

const closeAccountDialog = () => {
  $('accountDialog').hidden = true
  accountDialogMode = ''
  accountDialogUsername = ''
  accountDialogLabel = ''
}

const openAccountDialog = (mode, username, currentLabel) => {
  accountDialogMode = mode
  accountDialogUsername = username
  accountDialogLabel = currentLabel
  const rename = mode === 'rename'
  $('accountDialogTitle').textContent = rename ? 'Rename account' : 'Remove account'
  $('accountDialogMeta').textContent = rename
    ? `New label for ${username}`
    : `Remove ${username} from DemonBot?`
  $('accountDialogLabel').hidden = !rename
  $('accountDialogInput').hidden = !rename
  $('accountDialogInput').value = currentLabel
  $('btnAccountDialogConfirm').textContent = rename ? 'Save' : 'Remove'
  $('btnAccountDialogConfirm').className = rename ? 'btn primary' : 'btn danger'
  $('accountDialog').hidden = false
  if (rename) {
    $('accountDialogInput').focus()
    $('accountDialogInput').select()
  }
}

const submitAccountDialog = () =>
  run(async () => {
    const username = accountDialogUsername
    const mode = accountDialogMode
    const currentLabel = accountDialogLabel
    if (mode === 'rename') {
      const next = $('accountDialogInput').value.trim()
      closeAccountDialog()
      if (!next || next === currentLabel) return
      await window.dgApp.relabelAccount(username, next)
      await refreshConfig()
      appendLog(`renamed ${username} to ${next}`)
      return
    }
    if (mode !== 'remove') return
    closeAccountDialog()
    await window.dgApp.removeAccount(username)
    delete sessionByLabel[username]
    await refreshConfig()
    appendLog(`removed ${username}`)
  })

const handleRelabelAccount = (username, currentLabel) => {
  openAccountDialog('rename', username, currentLabel)
}

const handleRemoveAccount = (username) => {
  openAccountDialog('remove', username, '')
}

const closeOwnersModal = () => {
  $('ownersModal').hidden = true
  $('btnOwnersHunt').hidden = true
  selectedMissingCard = null
}

const openOwnersModal = async (card) => {
  selectedMissingCard = card
  $('ownersModalTitle').textContent = `#${card.rank} ${card.name}`
  $('ownersModalMeta').textContent = `${card.tier} · looking up owners…`
  $('ownersModalBody').innerHTML = '<div class="trade-empty">Loading owners…</div>'
  $('ownersModalActions').innerHTML = ''
  $('btnOwnersHunt').hidden = true
  $('ownersModal').hidden = false
  try {
    const data = await window.dgApp.levelOwners(card.id)
    const roster = new Set(Object.values(accountByLabel).map((name) => String(name).toLowerCase()))
    const owners = (data.owners || []).filter((row) => row.username && !row.you)
    $('ownersModalMeta').textContent = `${card.tier} · ${data.total || owners.length} owners`
    if (!owners.length) {
      $('ownersModalBody').innerHTML = '<div class="trade-empty">No owners listed</div>'
    } else {
      const list = document.createElement('div')
      list.className = 'owners-list'
      for (const row of owners.slice(0, 40)) {
        const item = document.createElement('div')
        item.className = 'owners-row'
        const left = document.createElement('b')
        left.textContent = row.username
        const right = document.createElement('span')
        const copies = `${row.normal || 0} normal · ${row.holo || 0} holo`
        const trade = roster.has(row.username.toLowerCase())
          ? 'roster'
          : row.canTrade
            ? 'can trade'
            : 'no trades'
        right.textContent = `${copies} · ${trade}`
        item.append(left, right)
        list.appendChild(item)
      }
      $('ownersModalBody').innerHTML = ''
      $('ownersModalBody').appendChild(list)
    }
    $('btnOwnersHunt').hidden = false
  } catch (err) {
    $('ownersModalBody').innerHTML = '<div class="trade-empty">Could not load owners</div>'
    appendLog(`owners failed: ${err.message || err}`)
  }
}

$('btnOwnersModalClose').addEventListener('click', () => closeOwnersModal())
$('ownersModalBackdrop').addEventListener('click', () => closeOwnersModal())
$('btnOwnersHunt').addEventListener('click', () => {
  const card = selectedMissingCard
  if (!card) return
  run(async () => {
    await window.dgApp.huntCard({
      id: card.id,
      name: card.name,
      rank: card.rank,
      tier: card.tier,
      value: card.value,
    })
  })
})
$('btnAccountDialogCancel').addEventListener('click', () => closeAccountDialog())
$('accountDialogBackdrop').addEventListener('click', () => closeAccountDialog())
$('btnAccountDialogConfirm').addEventListener('click', () => submitAccountDialog())
$('accountDialogInput').addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter') return
  ev.preventDefault()
  submitAccountDialog()
})

$('collectionSearch').addEventListener('input', () => {
  collectionQuery = $('collectionSearch').value
  collectionPage = 1
  if (lastInventory) renderInventory(lastInventory, false)
})
$('collectionAccount').addEventListener('change', () => {
  collectionAccount = $('collectionAccount').value
  collectionPage = 1
  if (lastInventory) renderInventory(lastInventory, false)
})
$('optCollectionHolo').addEventListener('change', () => {
  collectionHolo = $('optCollectionHolo').checked
  collectionPage = 1
  if (lastInventory) renderInventory(lastInventory, false)
})

$('btnAddSid').addEventListener('click', () =>
  run(async () => {
    const r = await window.dgApp.addSid($('sidValue').value, $('sidLabel').value)
    if (r?.ok) {
      $('sidValue').value = ''
      await refreshConfig()
    }
  })
)

$('btnFarmStop').addEventListener('click', () =>
  run(async () => {
    await window.dgApp.farmStop()
    $('btnFarmStart').disabled = false
    $('btnFarmStop').disabled = true
    $('btnOpenPacks').disabled = false
    consoleStatus.dataset.farm = '0'
    consoleStatus.classList.remove('is-live')
    setFarmStatus(false)
  })
)

$('btnOpenPacks').addEventListener('click', () =>
  run(async () => {
    await window.dgApp.openPacksNow()
    await refreshFarmHealth()
  })
)

const persistInventoryCache = () => {
  if (!lastInventory?.combined) return
  window.clearTimeout(cacheSaveTimer)
  cacheSaveTimer = window.setTimeout(() => {
    window.dgApp.saveInventoryCache(lastInventory)
  }, 350)
}

const findByRank = (list, rank) => (list || []).find((c) => Number(c.rank) === rank)

const bumpAccountTier = (row, tier) => {
  if (!row) return
  if (tier === 'Apex') row.apex += 1
  else if (tier === 'Mythic') row.mythic += 1
  else if (tier === 'Legendary') row.legendary += 1
  else if (tier === 'Epic') row.epic += 1
}

const refreshCompletion = (data) => {
  const completion = data.completion
  if (!completion?.totalLevels) return
  if (Array.isArray(data.missingRoster) && data.missingRoster.length + (data.combined?.length || 0) > 0) {
    completion.combinedMissing = data.missingRoster.length
    completion.combinedUnique = Math.max(0, completion.totalLevels - data.missingRoster.length)
  } else {
    completion.combinedUnique = data.combined.length
    completion.combinedMissing = Math.max(0, completion.totalLevels - completion.combinedUnique)
  }
  completion.combinedCompletion = completion.combinedUnique / completion.totalLevels
  if (Array.isArray(data.missingMain) && (data.missingMain.length || completion.mainUsername)) {
    completion.mainMissing = data.missingMain.length
    completion.mainUnique = Math.max(0, completion.totalLevels - data.missingMain.length)
    completion.mainCompletion = completion.mainUnique / completion.totalLevels
  }
}

const applyActivityPull = (line) => {
  if (!lastInventory?.combined) return
  const match = String(line).match(PULL_LINE)
  if (!match) return
  const label = match[1]
  const rawTier = match[2]
  const tier = rawTier.charAt(0).toUpperCase() + rawTier.slice(1).toLowerCase()
  const holo = !!match[3]
  const rank = Number(match[4])
  const name = match[5].trim()
  const username = accountByLabel[label] || label
  const data = lastInventory
  const existing = findByRank(data.combined, rank)
  const missingHit = findByRank(data.missingRoster, rank) || findByRank(data.missingMain, rank)
  const accountRow = (data.perAccount || []).find((r) => r.username === username || r.label === label)
  const alreadyOnAccount = existing?.accounts?.some((a) => a === username)

  if (existing) {
    existing.copies = (existing.copies || 0) + 1
    if (holo) existing.holoCopies = (existing.holoCopies || 0) + 1
    if (!alreadyOnAccount) {
      existing.accounts = [...(existing.accounts || []), username]
      bumpAccountTier(accountRow, tier)
    }
  } else {
    const card = {
      id: missingHit?.id || String(rank),
      name: missingHit?.name || name,
      tier: missingHit?.tier || tier,
      rank,
      value: missingHit?.value || 0,
      thumb: missingHit?.thumb,
      copies: 1,
      holoCopies: holo ? 1 : 0,
      accounts: [username],
    }
    data.combined.push(card)
    data.tierCounts = data.tierCounts || {}
    data.tierCounts[card.tier] = (data.tierCounts[card.tier] || 0) + 1
    bumpAccountTier(accountRow, tier)
  }

  if (!existing) data.missingRoster = (data.missingRoster || []).filter((c) => Number(c.rank) !== rank)
  if (username === mainUsername || accountRow?.isMain) {
    data.missingMain = (data.missingMain || []).filter((c) => Number(c.rank) !== rank)
  }

  data.totals = data.totals || { copies: 0, unique: 0, accounts: data.perAccount?.length || 0 }
  data.totals.copies = (data.totals.copies || 0) + 1
  data.totals.unique = data.combined.length
  refreshCompletion(data)
  persistInventoryCache()
  if (!$('panel-activity').hidden) renderInventory(data, false)
}

const loadCachedInventory = async () => {
  const cached = await window.dgApp.loadInventoryCache()
  if (!cached?.combined?.length) {
    syncScanButtons()
    return
  }
  collectionScanned = true
  renderInventory(cached)
}

const handleScanInventory = () =>
  run(async () => {
    switchTab('activity')
    await window.dgApp.scanInventory()
    collectionScanned = true
    collectionView = 'owned'
    syncScanButtons()
  })

$('btnScan').addEventListener('click', handleScanInventory)
$('btnScanActivity').addEventListener('click', handleScanInventory)

$('btnAccept').addEventListener('click', () => run(() => window.dgApp.acceptTrades()))

$('btnFriends').addEventListener('click', () => run(() => window.dgApp.friendsLink()))

$('optJoinClan').addEventListener('change', async () => {
  appSettings.joinClan = $('optJoinClan').checked
  await window.dgApp.saveSettings({
    joinClan: appSettings.joinClan,
    clanTag: $('clanTag').value,
  })
})

$('btnClan').addEventListener('click', () =>
  run(async () => {
    const tag = $('clanTag').value.trim()
    if (!tag) {
      appendLog('set a clan tag in Settings before joining')
      return
    }
    await window.dgApp.clansJoin(tag)
  })
)

$('btnConsolidate').addEventListener('click', () =>
  run(() =>
    window.dgApp.consolidate({
      singles: $('optSingles').checked,
      bundle: $('optBundle').checked,
      dryRun: $('optDryRun').checked,
      minTier: $('minTier').value,
      farmUser: $('farmFilter').value || undefined,
      max: Number($('maxTrades').value) || 8,
    })
  )
)

$('btnLadder').addEventListener('click', () => run(() => window.dgApp.ladder()))

$('btnSweep').addEventListener('click', () =>
  run(() => window.dgApp.ladderSweep($('farmFilter').value || undefined))
)

let tradeBoard = { pending: [], history: [] }
let tradeView = 'pending'
let tradeScope = 'all'
let selectedTradeId = 0

const tradeWhen = (ms) => {
  if (!ms) return ''
  return new Date(ms).toLocaleString()
}

const filteredTrades = () => {
  const user = $('tradeAccountFilter').value
  let rows = tradeBoard[tradeView] || []
  if (tradeScope === 'outside') rows = rows.filter((t) => !t.roster)
  if (tradeScope === 'roster') rows = rows.filter((t) => t.roster)
  if (!user) return rows
  return rows.filter((t) => t.from === user || t.to === user || t.accountUser === user)
}

const updateTradeBadge = () => {
  const badge = $('tradeBadge')
  if (!badge) return
  const n = (tradeBoard.pending || []).length
  badge.hidden = n <= 0
  badge.textContent = n > 99 ? '99+' : String(n)
  if (appSettings.desktopAlerts && lastPendingCount >= 0 && n > lastPendingCount) {
    window.dgApp.notify('Pending trades', `${n} trade${n === 1 ? '' : 's'} waiting`)
  }
  lastPendingCount = n
}

const cardImpact = (card, side) => {
  const owned = Number(card.holo ? card.youOwnHolo ?? 0 : card.youOwn ?? 0)
  if (side === 'get') {
    if (owned <= 0) return { text: card.holo ? 'New holo' : 'New', kind: 'is-new' }
    return { text: 'Owned', kind: 'is-owned' }
  }
  if (owned <= (card.count || 1) && (TIER_RANK[card.tier] || 0) >= TIER_RANK.Epic) {
    return { text: 'Last copy', kind: 'is-last' }
  }
  return { text: owned > 1 ? `Have ${owned}` : 'Have', kind: 'is-owned' }
}

const renderTradeCards = (cards, side) => {
  if (!cards.length) return '<div class="trade-empty">No cards</div>'
  return cards
    .map((card) => {
      const holo = card.holo ? ' holo' : ''
      const count = card.count > 1 ? ` ×${card.count}` : ''
      const thumb = cardThumbUrl(card.thumb)
      const img = thumb ? `<img src="${escapeHtml(thumb)}" alt="" />` : ''
      const impact = cardImpact(card, side)
      return `<div class="trade-card tier-${escapeHtml(card.tier)}">${img}<span class="trade-card-copy"><span>#${card.rank} ${escapeHtml(card.name)}${holo}${count}</span><span class="trade-impact ${impact.kind}">${escapeHtml(impact.text)}</span></span><span class="trade-card-meta"><span>${escapeHtml(card.tier)}</span></span></div>`
    })
    .join('')
}

const closeTradeModal = () => {
  $('tradeModal').hidden = true
  selectedTradeId = 0
  renderTradeList()
}

const renderTradeDetail = (detail) => {
  const give = detail.incoming ? detail.toGives || [] : detail.fromGives || []
  const get = detail.incoming ? detail.fromGives || [] : detail.toGives || []
  const other = detail.incoming ? detail.from : detail.to
  $('tradeModalTitle').textContent = `Trade #${detail.id}`
  $('tradeModalMeta').textContent = `${detail.status} · ${detail.accountUser} with ${other}`
  const score = detail.score
  const scoreLine = score
    ? `<p class="trade-score">Give ${score.value?.give ?? '—'} · Get ${score.value?.get ?? '—'}${score.net != null ? ` · net ${score.net}` : ''}${score.oneSided ? ' · one-sided' : ''}</p>`
    : ''
  $('tradeModalBody').innerHTML = `
    <div class="trade-sides">
      <div class="trade-side">
        <h3>You give</h3>
        ${renderTradeCards(give, 'give')}
      </div>
      <div class="trade-side">
        <h3>You get</h3>
        ${renderTradeCards(get, 'get')}
      </div>
    </div>
    ${scoreLine}
  `
  const actions = $('tradeModalActions')
  actions.innerHTML = ''
  if (detail.status === 'pending' && detail.incoming) {
    const accept = document.createElement('button')
    accept.type = 'button'
    accept.className = 'btn primary'
    accept.textContent = 'Accept'
    accept.addEventListener('click', () => actOnOpenTrade('accept'))
    const reject = document.createElement('button')
    reject.type = 'button'
    reject.className = 'btn danger'
    reject.textContent = 'Reject'
    reject.addEventListener('click', () => actOnOpenTrade('reject'))
    actions.append(accept, reject)
  }
  if (detail.status === 'pending' && !detail.incoming) {
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'btn danger'
    cancel.textContent = 'Cancel trade'
    cancel.addEventListener('click', () => actOnOpenTrade('cancel'))
    actions.append(cancel)
  }
  $('tradeModal').hidden = false
}

const actOnOpenTrade = (action) =>
  run(async () => {
    if (!selectedTradeId) return
    const r = await window.dgApp.tradeAct(selectedTradeId, action)
    if (r?.ok === false && r.error) {
      appendLog(r.error)
      return
    }
    closeTradeModal()
    await loadTrades()
  })

const renderTradeList = () => {
  const root = $('tradeList')
  const rows = filteredTrades()
  root.innerHTML = ''
  if (!rows.length) {
    root.innerHTML = `<div class="trade-empty">${tradeView === 'pending' ? 'No pending trades' : 'No trade history'}</div>`
    return
  }
  for (const trade of rows) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `trade-row${trade.id === selectedTradeId ? ' active' : ''}`
    btn.innerHTML = `
      <span class="trade-status ${escapeHtml(trade.status)}">${escapeHtml(trade.status)}</span>
      <span>${escapeHtml(trade.from)} → ${escapeHtml(trade.to)}<br /><span class="muted">${escapeHtml(tradeWhen(trade.createdAt))}${trade.roster ? '' : ' · outside roster'}</span></span>
      <span>${trade.fromCount} ↔ ${trade.toCount}</span>
      <span class="muted">${trade.incoming ? 'Incoming' : 'Outgoing'}</span>
    `
    btn.addEventListener('click', () => openTrade(trade.id))
    root.appendChild(btn)
  }
}

const openTrade = async (id) => {
  selectedTradeId = id
  renderTradeList()
  $('tradeModalTitle').textContent = `Trade #${id}`
  $('tradeModalMeta').textContent = 'Loading…'
  $('tradeModalBody').innerHTML = '<div class="trade-empty">Loading trade…</div>'
  $('tradeModalActions').innerHTML = ''
  $('tradeModal').hidden = false
  try {
    const detail = await window.dgApp.tradeDetail(id)
    renderTradeDetail(detail)
  } catch (err) {
    $('tradeModalBody').innerHTML = '<div class="trade-empty">Could not load this trade</div>'
    appendLog(`trade detail failed: ${err.message || err}`)
  }
}

const loadTrades = async () => {
  const root = $('tradeList')
  if (root && !root.childElementCount) root.innerHTML = '<div class="trade-empty">Loading trades…</div>'
  try {
    tradeBoard = await window.dgApp.listTrades()
    updateTradeBadge()
    renderTradeList()
    if (selectedTradeId && !$('tradeModal').hidden) await openTrade(selectedTradeId)
  } catch (err) {
    if (root) root.innerHTML = '<div class="trade-empty">Could not load trades</div>'
    appendLog(`trades failed: ${err.message || err}`)
  }
}

$('btnTradesRefresh').addEventListener('click', () => loadTrades())
$('tradeAccountFilter').addEventListener('change', () => {
  closeTradeModal()
})
$('btnTradesPending').addEventListener('click', () => {
  tradeView = 'pending'
  closeTradeModal()
  $('btnTradesPending').classList.add('active')
  $('btnTradesHistory').classList.remove('active')
  renderTradeList()
})
$('btnTradesHistory').addEventListener('click', () => {
  tradeView = 'history'
  closeTradeModal()
  $('btnTradesHistory').classList.add('active')
  $('btnTradesPending').classList.remove('active')
  renderTradeList()
})
const setTradeScope = (scope) => {
  tradeScope = scope
  closeTradeModal()
  $('btnTradesAll').classList.toggle('active', scope === 'all')
  $('btnTradesOutside').classList.toggle('active', scope === 'outside')
  $('btnTradesRoster').classList.toggle('active', scope === 'roster')
  renderTradeList()
}
$('btnTradesAll').addEventListener('click', () => setTradeScope('all'))
$('btnTradesOutside').addEventListener('click', () => setTradeScope('outside'))
$('btnTradesRoster').addEventListener('click', () => setTradeScope('roster'))
$('btnTradeModalClose').addEventListener('click', () => closeTradeModal())
$('tradeModalBackdrop').addEventListener('click', () => closeTradeModal())
window.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return
  if (!$('accountDialog').hidden) closeAccountDialog()
  else if (!$('ownersModal').hidden) closeOwnersModal()
  else if (!$('tradeModal').hidden) closeTradeModal()
})

$('btnTradeBotStart').addEventListener('click', () =>
  run(async () => {
    const r = await window.dgApp.tradeBotStart({
      dryRun: $('optTradeBotDry').checked,
      minTier: $('minTier').value,
      farmUser: $('farmFilter').value || undefined,
      max: Number($('maxTrades').value) || 6,
    })
    if (r.ok) {
      setTradeBotStatus(true)
      appendLog('experimental trade bot started')
    } else if (r.error) {
      appendLog(r.error)
    }
  })
)

$('btnTradeBotStop').addEventListener('click', async () => {
  await window.dgApp.tradeBotStop()
  setTradeBotStatus(false)
})

window.dgApp.onTradeBotStopped(() => {
  setTradeBotStatus(false)
})

const boot = async () => {
  await refreshConfig()
  const version = await window.dgApp.getVersion()
  if (!lastUpdate) $('updateStatus').textContent = `Version ${version}`
  await loadCachedInventory()
  const bot = await window.dgApp.tradeBotStatus()
  if (bot.running) setTradeBotStatus(true)
  await refreshFarmHealth()
  await loadTrades()
}
boot()
requestAnimationFrame(syncNavLiquid)
window.addEventListener('pointerdown', () => {
  ensureAudio()
})
window.setInterval(() => {
  refreshFarmHealth()
}, 20000)
window.setInterval(() => {
  if (!busy) loadTrades()
}, 30000)

window.dgApp.farmStatus().then((s) => {
  if (s.running) {
    $('btnFarmStart').disabled = true
    $('btnFarmStop').disabled = false
    $('btnOpenPacks').disabled = true
    consoleStatus.dataset.farm = '1'
    consoleStatus.textContent = 'farm running'
    consoleStatus.classList.add('is-live')
    setFarmStatus(true)
  }
})