const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, Notification } = require('electron')
const path = require('path')
const { fork } = require('child_process')
const { pathToFileURL } = require('url')
const fs = require('fs')
const { checkForUpdate, installUpdate } = require('./updater.cjs')

let mainWindow = null
let tray = null
let farmProc = null
let tradeBotProc = null
let quitting = false
let pendingUpdate = null
const getAppRoot = () => (app.isPackaged ? app.getAppPath() : path.join(__dirname, '..'))
let appRoot = getAppRoot()

const demonBotRoot = () => {
  if (!app.isPackaged) return appRoot
  const unpacked = path.join(process.resourcesPath, 'app.asar.unpacked')
  if (fs.existsSync(path.join(unpacked, 'dist', 'main.js'))) return unpacked
  return path.join(process.resourcesPath, 'app')
}

const farmBootstrapPath = () => {
  if (!app.isPackaged) return path.join(__dirname, 'farm-bootstrap.cjs')
  const unpacked = path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'farm-bootstrap.cjs')
  if (fs.existsSync(unpacked)) return unpacked
  return path.join(__dirname, 'farm-bootstrap.cjs')
}

const tradeBootstrapPath = () => {
  if (!app.isPackaged) return path.join(__dirname, 'trade-bootstrap.cjs')
  const unpacked = path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'trade-bootstrap.cjs')
  if (fs.existsSync(unpacked)) return unpacked
  return path.join(__dirname, 'trade-bootstrap.cjs')
}

const sendLog = (line) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('log', line)
}

const loadGui = async () => {
  const mod = await import(pathToFileURL(path.join(appRoot, 'dist', 'gui-actions.js')).href)
  return mod
}

const iconPath = () => path.join(getAppRoot(), 'ui', 'assets', 'extreme-demon.png')

const showWindow = () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  mainWindow.show()
  mainWindow.setSkipTaskbar(false)
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
}

const hideToTray = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.hide()
  mainWindow.setSkipTaskbar(true)
}

const stopWorkers = () => {
  if (farmProc) farmProc.kill()
  if (tradeBotProc) tradeBotProc.kill()
  farmProc = null
  tradeBotProc = null
}

const quitApp = () => {
  quitting = true
  stopWorkers()
  app.quit()
}

const createTray = () => {
  if (tray) return
  const image = nativeImage.createFromPath(iconPath())
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 16, height: 16 }))
  tray.setToolTip('DemonBot')
  const menu = Menu.buildFromTemplate([
    { label: 'Show DemonBot', click: () => showWindow() },
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp() },
  ])
  tray.setContextMenu(menu)
  tray.on('click', () => showWindow())
}

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 980,
    minHeight: 680,
    frame: false,
    backgroundColor: '#0e0e10',
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  mainWindow.loadFile(path.join(appRoot, 'ui', 'index.html'))
  mainWindow.webContents.once('did-finish-load', () => {
    maybeAutoCheck()
  })
  mainWindow.webContents.on('console-message', (_e, _level, message) => {
    if (message) sendLog(`[renderer] ${message}`)
  })
  mainWindow.on('minimize', (event) => {
    event.preventDefault()
    hideToTray()
  })
  mainWindow.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    hideToTray()
  })
}

const runJob = async (label, fn) => {
  sendLog(`--- ${label} ---`)
  try {
    const gui = await loadGui()
    await fn(gui)
    sendLog(`--- ${label} done ---`)
    return { ok: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    sendLog(`error: ${msg}`)
    return { ok: false, error: msg }
  }
}

ipcMain.handle('config:get', async () => {
  const gui = await loadGui()
  return gui.guiGetConfig()
})

ipcMain.handle('config:set-main', async (_e, username) => {
  const gui = await loadGui()
  await gui.guiSetMain(username)
  return gui.guiGetConfig()
})

ipcMain.handle('config:save-settings', async (_e, settings) => {
  const gui = await loadGui()
  return gui.guiSaveSettings(settings ?? {})
})

ipcMain.handle('branding:get', async () => {
  const gui = await loadGui()
  return gui.guiGetBranding()
})

ipcMain.handle('branding:save', async (_e, patch) => {
  const gui = await loadGui()
  return gui.guiSaveBranding(patch ?? {})
})

ipcMain.handle('accounts:import-file', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    filters: [{ name: 'Text', extensions: ['txt'] }],
    properties: ['openFile'],
  })
  if (r.canceled || !r.filePaths[0]) return { ok: false }
  const text = fs.readFileSync(r.filePaths[0], 'utf8')
  return runJob('import accounts', async (gui) => {
    const n = await gui.guiImportTokens(text)
    sendLog(`imported ${n} account(s)`)
  })
})

ipcMain.handle('accounts:add-sid', async (_e, { sid, label }) =>
  runJob('add account', async (gui) => {
    const n = await gui.guiAddSid(sid, label)
    sendLog(`added ${n} account(s) from sid`)
  })
)

ipcMain.handle('accounts:remove', async (_e, username) => {
  const gui = await loadGui()
  return gui.guiRemoveAccount(username)
})

ipcMain.handle('accounts:relabel', async (_e, payload) => {
  const gui = await loadGui()
  return gui.guiRelabelAccount(payload?.username, payload?.label)
})

ipcMain.handle('inventory:scan', async () =>
  runJob('inventory scan', async (gui) => {
    const rows = await gui.guiScanInventory(sendLog)
    mainWindow.webContents.send('inventory', rows)
  })
)

ipcMain.handle('inventory:cache-get', async () => {
  const gui = await loadGui()
  return gui.guiLoadInventoryCache()
})

ipcMain.handle('inventory:cache-save', async (_e, result) => {
  const gui = await loadGui()
  return gui.guiSaveInventoryCache(result)
})

ipcMain.handle('inventory:owners', async (_e, levelId) => {
  const gui = await loadGui()
  return gui.guiLevelOwners(levelId)
})

ipcMain.handle('inventory:hunt', async (_e, card) => runJob('hunt card', (gui) => gui.guiHuntCard(card, sendLog)))

ipcMain.handle('trade:consolidate', async (_e, opts) =>
  runJob('consolidate', (gui) => gui.guiConsolidate(opts ?? {}, sendLog))
)

ipcMain.handle('trade:ladder', async () => runJob('ladder', (gui) => gui.guiLadder(sendLog)))

ipcMain.handle('trade:ladder-sweep', async (_e, farmUser) =>
  runJob('ladder sweep', (gui) => gui.guiLadderSweep(farmUser, sendLog))
)

ipcMain.handle('trade:accept', async () => runJob('accept trades', (gui) => gui.guiAcceptTrades(sendLog)))

ipcMain.handle('trades:list', async () => {
  const gui = await loadGui()
  return gui.guiListTrades()
})

ipcMain.handle('trades:detail', async (_e, id) => {
  const gui = await loadGui()
  return gui.guiTradeDetail(Number(id))
})

ipcMain.handle('trades:act', async (_e, payload) =>
  runJob(`trade ${payload?.action || 'action'}`, (gui) =>
    gui.guiTradeAct(Number(payload?.id), payload?.action)
  )
)

ipcMain.handle('tradebot:start', async (_e, opts) => {
  if (tradeBotProc) return { ok: false, error: 'trade bot already running' }
  const bootstrap = tradeBootstrapPath()
  const root = demonBotRoot()
  if (!fs.existsSync(bootstrap)) {
    const msg = `trade bot bootstrap missing at ${bootstrap}`
    sendLog(msg)
    return { ok: false, error: msg }
  }
  const exe = process.execPath
  const dry = opts?.dryRun ? '1' : '0'
  const minTier = String(opts?.minTier || 'Legendary')
  const farmUser = String(opts?.farmUser || '')
  const maxTrades = String(opts?.max || 6)
  try {
    tradeBotProc = fork(bootstrap, [dry, minTier, farmUser, maxTrades], {
      cwd: root,
      execPath: exe,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DEMONBOT_ROOT: root },
      stdio: 'pipe',
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    sendLog(`trade bot start failed: ${msg}`)
    tradeBotProc = null
    return { ok: false, error: msg }
  }
  tradeBotProc.stdout?.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/)) {
      if (line.trim()) sendLog(line)
    }
  })
  tradeBotProc.stderr?.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/)) {
      if (line.trim()) sendLog(line)
    }
  })
  tradeBotProc.on('error', (err) => {
    sendLog(`trade bot process error: ${err.message}`)
    tradeBotProc = null
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tradebot-stopped')
  })
  tradeBotProc.on('exit', (code) => {
    sendLog(`trade bot process exited (${code ?? '?'})`)
    tradeBotProc = null
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tradebot-stopped')
  })
  sendLog('experimental trade bot starting…')
  return { ok: true }
})

ipcMain.handle('tradebot:stop', async () => {
  if (!tradeBotProc) return { ok: true }
  tradeBotProc.kill()
  tradeBotProc = null
  sendLog('trade bot stop requested')
  return { ok: true }
})

ipcMain.handle('tradebot:status', async () => ({ running: !!tradeBotProc }))

ipcMain.handle('social:friends', async () => runJob('friends link', (gui) => gui.guiFriendsLink(sendLog)))

ipcMain.handle('social:clans', async (_e, tag) => runJob('clan join', (gui) => gui.guiClansJoin(tag, sendLog)))

ipcMain.handle('farm:start', async (_e, pollSeconds) => {
  if (farmProc) return { ok: false, error: 'farm already running' }
  const bootstrap = farmBootstrapPath()
  const root = demonBotRoot()
  if (!fs.existsSync(bootstrap)) {
    const msg = `farm bootstrap missing at ${bootstrap}`
    sendLog(msg)
    return { ok: false, error: msg }
  }
  const exe = process.execPath
  if (!fs.existsSync(exe)) {
    const msg = `cannot run farm: ${exe}`
    sendLog(msg)
    return { ok: false, error: msg }
  }
  try {
    farmProc = fork(bootstrap, [String(pollSeconds || 20)], {
      cwd: root,
      execPath: exe,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DEMONBOT_ROOT: root },
      stdio: 'pipe',
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    sendLog(`farm start failed: ${msg}`)
    farmProc = null
    return { ok: false, error: msg }
  }
  farmProc.stdout?.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/)) {
      if (line.trim()) sendLog(line)
    }
  })
  farmProc.stderr?.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/)) {
      if (line.trim()) sendLog(line)
    }
  })
  farmProc.on('error', (err) => {
    sendLog(`farm process error: ${err.message}`)
    farmProc = null
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('farm-stopped')
  })
  farmProc.on('exit', (code) => {
    sendLog(`farm process exited (${code ?? '?'})`)
    farmProc = null
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('farm-stopped')
  })
  sendLog('farm supervisor starting…')
  return { ok: true }
})

ipcMain.handle('farm:stop', async () => {
  if (!farmProc) return { ok: true }
  farmProc.kill()
  farmProc = null
  sendLog('farm stop requested')
  return { ok: true }
})

ipcMain.handle('farm:status', async () => ({ running: !!farmProc }))

ipcMain.handle('farm:health', async () => {
  const gui = await loadGui()
  return gui.guiFarmHealth()
})

ipcMain.handle('farm:open-now', async () => runJob('open packs', (gui) => gui.guiOpenPacksNow(sendLog)))

ipcMain.handle('accounts:sessions', async () => {
  const gui = await loadGui()
  return gui.guiCheckSessions()
})

const sendUpdate = (info) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update', info)
}

const maybeAutoCheck = async () => {
  try {
    const gui = await loadGui()
    const cfg = await gui.guiGetConfig()
    if (cfg.autoUpdate === false) return
    const info = await checkForUpdate()
    pendingUpdate = info.available ? info : null
    sendUpdate(info)
    if (!info.available || !Notification.isSupported()) return
    const note = new Notification({
      title: 'DemonBot update',
      body: info.message || `Version ${info.latest} is available`,
      icon: iconPath(),
    })
    note.show()
    note.on('click', () => showWindow())
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    sendLog(`update check: ${msg}`)
  }
}

ipcMain.handle('update:version', async () => app.getVersion())

ipcMain.handle('update:check', async () => {
  try {
    const info = await checkForUpdate()
    pendingUpdate = info.available ? info : null
    sendUpdate(info)
    return info
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, current: app.getVersion(), error: msg }
  }
})

ipcMain.handle('update:install', async () => {
  try {
    const info = pendingUpdate?.available ? pendingUpdate : await checkForUpdate()
    if (!info.available) return { ok: false, error: info.error || info.message || 'No update available' }
    const result = await installUpdate(info)
    if (result.restart) {
      quitting = true
      stopWorkers()
      setTimeout(() => app.quit(), 250)
      return result
    }
    if (result.path) await shell.openPath(result.path)
    return result
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, error: msg }
  }
})

ipcMain.handle('notify:show', async (_e, payload) => {
  if (!Notification.isSupported()) return { ok: false }
  const note = new Notification({
    title: String(payload?.title || 'DemonBot'),
    body: String(payload?.body || ''),
    icon: iconPath(),
  })
  note.show()
  note.on('click', () => showWindow())
  return { ok: true }
})

ipcMain.handle('window:minimize', () => {
  hideToTray()
})

ipcMain.handle('window:maximize', () => {
  if (!mainWindow) return
  if (mainWindow.isMaximized()) mainWindow.unmaximize()
  else mainWindow.maximize()
})

ipcMain.handle('window:close', () => {
  hideToTray()
})

ipcMain.handle('shell:open-config', async () => {
  const { homedir } = await import('os')
  const { join } = await import('path')
  await shell.openPath(join(homedir(), '.demongacha'))
  return { ok: true }
})

app.setAppUserModelId('com.demonbot.app')

app.whenReady().then(() => {
  appRoot = getAppRoot()
  createWindow()
  createTray()
})

app.on('before-quit', () => {
  quitting = true
  stopWorkers()
})

app.on('window-all-closed', () => {
  if (!quitting) return
  if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => {
  showWindow()
})
