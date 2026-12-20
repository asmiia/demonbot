# DemonBot

<p align="center">
  <img src="assets/screenshot.png" alt="DemonBot collection view" width="920" />
</p>

Farm [demongacha.com](https://demongacha.com) on several accounts, watch one combined collection, and move cards toward a main account.

DemonBot is a Windows desktop app plus a `dg` CLI. Sessions stay on your machine. The app does not create site accounts.

Download the latest portable build from [Releases](https://github.com/asmiia/demonbot/releases), or clone [github.com/asmiia/demonbot](https://github.com/asmiia/demonbot).

## Features

| Area | What it does |
| --- | --- |
| Pack farm | Opens packs for every saved account, shows pack counts, next-pack wait, and holiday bonus status |
| Open packs now | Claims and opens ready packs once, without starting the farm loop |
| Collection | Combined roster view with completion progress, missing cards, search, and tier / holo / account filters |
| Missing cards | Owners lookup for a missing level, plus a one-card Hunt trade |
| Roster trades | Consolidate onto main, mythic ladder, epic sweep, accept farm trades |
| Outside trade bot | Reviews incoming offers and hunts missing cards from other players |
| Trade inbox | Pending badge, history, and a card-by-card trade modal |
| Accounts | Session checks, rename, remove, and `tokens.txt` import |
| Clan | Optional clan tag and join. Importing accounts does not join a clan unless you turn that on |
| Alerts | Pull sounds, desktop notifications, optional Discord webhook |
| Updates | Settings can check GitHub releases and install a newer portable build |
| Tray | Close or minimize keeps farm and the trade bot running |

## Requirements

- Windows
- Node.js 20 or newer
- A `sid` cookie from each logged-in demongacha.com account

## Setup

```powershell
npm install
npm run build
```

Copy `tokens.example.txt` to `tokens.txt` and put one account on each line:

```text
main|PASTE_SID_HERE
farm1|PASTE_SID_HERE
```

Import from the Accounts page, or run:

```powershell
node dist/main.js accounts import tokens.txt
```

Keep `tokens.txt` and `%USERPROFILE%\.demonbot\` private. Those files hold session cookies and optional webhook URLs.

## Desktop app

```powershell
npm run gui
```

Rebuild the packaged Windows app and launch it:

```powershell
npm run gui:run
```

Close and minimize hide DemonBot in the tray. Restore it from the tray icon. Quit from the tray to stop farm and the trade bot.

Settings includes Auto-update. On launch it checks the GitHub repo in `package.json` for a newer release. Check now runs the same lookup. Install downloads the release asset and, for the portable exe, replaces it after DemonBot quits.

## CLI

```powershell
node dist/main.js help
node dist/main.js farm
node dist/main.js inventory
node dist/main.js consolidate --dry-run
```

Other commands: `status`, `open`, `watch`, `accounts list`, `accounts set-main`, `ladder`, `ladder-sweep`, `accept-trades`, `friends link`, `clans join`, `clans promote-co`.

## Build a release

```powershell
npm run dist
```

This writes a portable Windows build to `release`. Use `npm run dist:dir` for an unpacked `release\win-unpacked` folder instead. The release does not include accounts, cookies, or webhooks.

Pushing a `v*` tag runs the Release workflow, builds the portable exe, and attaches it to the GitHub Release.

## Config

DemonBot reads `%USERPROFILE%\.demonbot\accounts.json`. If an older `%USERPROFILE%\.demongacha\` folder already exists, that folder is used instead.

That file can also store the main username, optional clan tag, minimum trade tier, Discord webhook, and UI preferences. Clan joining stays off until you enable it in Settings or run `clans join`.

## Site rules

demongacha.com requires trades to be roughly fair. One-sided dumps can fail or get moderated. DemonBot follows the same constraint when it scores and sends trades.

## Contributing

Issues and pull requests are welcome. Keep session cookies, webhook URLs, and account data out of commits.

## License

MIT. See [LICENSE](LICENSE).

## Disclaimer

DemonBot is an unofficial tool and is not affiliated with demongacha.com. You are responsible for how you use it. The authors are not responsible for Terms of Service violations, account restrictions, bans, or any other loss that comes from using this software.
