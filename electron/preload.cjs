const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dgApp', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setMain: (username) => ipcRenderer.invoke('config:set-main', username),
  saveSettings: (settings) => ipcRenderer.invoke('config:save-settings', settings),
  getBranding: () => ipcRenderer.invoke('branding:get'),
  saveBranding: (patch) => ipcRenderer.invoke('branding:save', patch),
  importAccountsFile: () => ipcRenderer.invoke('accounts:import-file'),
  addSid: (sid, label) => ipcRenderer.invoke('accounts:add-sid', { sid, label }),
  removeAccount: (username) => ipcRenderer.invoke('accounts:remove', username),
  relabelAccount: (username, label) => ipcRenderer.invoke('accounts:relabel', { username, label }),
  scanInventory: () => ipcRenderer.invoke('inventory:scan'),
  loadInventoryCache: () => ipcRenderer.invoke('inventory:cache-get'),
  saveInventoryCache: (result) => ipcRenderer.invoke('inventory:cache-save', result),
  levelOwners: (levelId) => ipcRenderer.invoke('inventory:owners', levelId),
  huntCard: (card) => ipcRenderer.invoke('inventory:hunt', card),
  consolidate: (opts) => ipcRenderer.invoke('trade:consolidate', opts),
  ladder: () => ipcRenderer.invoke('trade:ladder'),
  ladderSweep: (farmUser) => ipcRenderer.invoke('trade:ladder-sweep', farmUser),
  acceptTrades: () => ipcRenderer.invoke('trade:accept'),
  listTrades: () => ipcRenderer.invoke('trades:list'),
  tradeDetail: (id) => ipcRenderer.invoke('trades:detail', id),
  tradeAct: (id, action) => ipcRenderer.invoke('trades:act', { id, action }),
  tradeBotStart: (opts) => ipcRenderer.invoke('tradebot:start', opts),
  tradeBotStop: () => ipcRenderer.invoke('tradebot:stop'),
  tradeBotStatus: () => ipcRenderer.invoke('tradebot:status'),
  friendsLink: () => ipcRenderer.invoke('social:friends'),
  clansJoin: (tag) => ipcRenderer.invoke('social:clans', tag),
  farmStart: (pollSeconds) => ipcRenderer.invoke('farm:start', pollSeconds),
  farmStop: () => ipcRenderer.invoke('farm:stop'),
  farmStatus: () => ipcRenderer.invoke('farm:status'),
  farmHealth: () => ipcRenderer.invoke('farm:health'),
  openPacksNow: () => ipcRenderer.invoke('farm:open-now'),
  checkSessions: () => ipcRenderer.invoke('accounts:sessions'),
  notify: (title, body) => ipcRenderer.invoke('notify:show', { title, body }),
  getVersion: () => ipcRenderer.invoke('update:version'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdate: (fn) => {
    const handler = (_e, info) => fn(info)
    ipcRenderer.on('update', handler)
    return () => ipcRenderer.removeListener('update', handler)
  },
  openConfigFolder: () => ipcRenderer.invoke('shell:open-config'),
  winMinimize: () => ipcRenderer.invoke('window:minimize'),
  winMaximize: () => ipcRenderer.invoke('window:maximize'),
  winClose: () => ipcRenderer.invoke('window:close'),
  onLog: (fn) => {
    const handler = (_e, line) => fn(line)
    ipcRenderer.on('log', handler)
    return () => ipcRenderer.removeListener('log', handler)
  },
  onInventory: (fn) => {
    const handler = (_e, rows) => fn(rows)
    ipcRenderer.on('inventory', handler)
    return () => ipcRenderer.removeListener('inventory', handler)
  },
  onFarmStopped: (fn) => {
    const handler = () => fn()
    ipcRenderer.on('farm-stopped', handler)
    return () => ipcRenderer.removeListener('farm-stopped', handler)
  },
  onTradeBotStopped: (fn) => {
    const handler = () => fn()
    ipcRenderer.on('tradebot-stopped', handler)
    return () => ipcRenderer.removeListener('tradebot-stopped', handler)
  },
})
