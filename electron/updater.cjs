const { app } = require('electron')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const parseRepo = (pkg) => {
  const raw = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
  const text = String(raw || '')
  const match = text.match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?/i)
  if (!match) return null
  return { owner: match[1], repo: match[2] }
}

const parseVersion = (value) =>
  String(value || '')
    .replace(/^v/i, '')
    .split('.')
    .map((part) => parseInt(part, 10) || 0)

const isNewer = (latest, current) => {
  const a = parseVersion(latest)
  const b = parseVersion(current)
  for (let i = 0; i < 3; i++) {
    const left = a[i] || 0
    const right = b[i] || 0
    if (left > right) return true
    if (left < right) return false
  }
  return false
}

const readPackage = () => {
  const root = app.isPackaged ? app.getAppPath() : path.join(__dirname, '..')
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
}

const pickAsset = (assets) => {
  const list = Array.isArray(assets) ? assets : []
  return (
    list.find((asset) => /\.exe$/i.test(asset.name) && /portable|demonbot/i.test(asset.name)) ||
    list.find((asset) => /\.exe$/i.test(asset.name)) ||
    list.find((asset) => /\.zip$/i.test(asset.name)) ||
    null
  )
}

const checkForUpdate = async () => {
  const current = app.getVersion()
  const repo = parseRepo(readPackage())
  if (!repo) {
    return { ok: false, current, error: 'No GitHub repository is set for updates' }
  }
  const res = await fetch(`https://api.github.com/repos/${repo.owner}/${repo.repo}/releases/latest`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'DemonBot',
    },
  })
  if (res.status === 404) {
    const repoRes = await fetch(`https://api.github.com/repos/${repo.owner}/${repo.repo}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'DemonBot',
      },
    })
    if (repoRes.status === 404) {
      return { ok: false, current, error: `GitHub repo ${repo.owner}/${repo.repo} is not published yet` }
    }
    return { ok: true, current, available: false, latest: current, message: 'No GitHub release found yet' }
  }
  if (!res.ok) {
    return { ok: false, current, error: `Update check failed (${res.status})` }
  }
  const data = await res.json()
  const latest = String(data.tag_name || data.name || '').replace(/^v/i, '')
  const asset = pickAsset(data.assets)
  const available = !!latest && isNewer(latest, current)
  return {
    ok: true,
    current,
    latest: latest || current,
    available,
    assetName: asset?.name || '',
    assetUrl: asset?.browser_download_url || '',
    pageUrl: data.html_url || '',
    message: available ? `Version ${latest} is available` : 'DemonBot is up to date',
  }
}

const downloadAsset = async (url, dest) => {
  const res = await fetch(url, { headers: { 'User-Agent': 'DemonBot' } })
  if (!res.ok) throw new Error(`Download failed (${res.status})`)
  const buf = Buffer.from(await res.arrayBuffer())
  fs.writeFileSync(dest, buf)
}

const installPortable = (downloaded, target) => {
  const script = path.join(app.getPath('temp'), 'demonbot-update.ps1')
  const body = [
    `$pidToWait = ${process.pid}`,
    `$src = '${downloaded.replace(/'/g, "''")}'`,
    `$dst = '${target.replace(/'/g, "''")}'`,
    'while (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 400 }',
    'Copy-Item -Force $src $dst',
    'Start-Process $dst',
  ].join('\r\n')
  fs.writeFileSync(script, body)
  spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
    detached: true,
    stdio: 'ignore',
  }).unref()
}

const installUpdate = async (info) => {
  if (!info?.available || !info.assetUrl) throw new Error('No update is ready to install')
  const dest = path.join(app.getPath('temp'), info.assetName || 'DemonBot-update.exe')
  await downloadAsset(info.assetUrl, dest)
  const portableTarget = process.env.PORTABLE_EXECUTABLE_FILE
  if (portableTarget && /\.exe$/i.test(dest)) {
    installPortable(dest, portableTarget)
    return { ok: true, restart: true, path: dest }
  }
  return { ok: true, restart: false, path: dest }
}

module.exports = { checkForUpdate, installUpdate }
