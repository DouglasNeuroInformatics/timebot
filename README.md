# timebot

Approves your timesheet ("Relevé de présence") on the Douglas Research Centre HR portal
(Logibec GCH Espresso, `portailrh-rech.comtl.rtss.qc.ca`), so you don't have to log in every two weeks.

Each run it logs in, opens _Relevé de présence → Relevé de l'employé_, and approves every timesheet that is
still open and not yet approved by you, exactly as you would by hand:

1. clicks **Approuver**
2. answers **Oui** to _"Avez-vous enregistré toutes vos heures de formation et d'orientation ?"_
3. answers **Oui** to _"Voulez-vous approuver ce relevé de présence ?"_
4. confirms with your password

It then re-reads the timesheet list to check the approval registered. If there is nothing to approve, it does
nothing, so it is safe to run every day.

> [!IMPORTANT]
> It approves the timesheet as pre-filled (your regular schedule; statutory holidays fill in automatically).
> Sick days, vacation and training hours are **not** filled in for you: enter those yourself before the bot
> runs, or un-approve, edit and re-approve in the portal.

## Install

Requires Node.js 22+ and Google Chrome.

```sh
git clone https://github.com/DouglasNeuroInformatics/timebot.git
cd timebot
pnpm install
pnpm build
```

Then run `node dist/main.js` (or `pnpm link --global` to get a `dtb` command).

## Usage

Put your portal credentials in a dotenv file and make it readable only by you:

```sh
cp .env.example .env   # then fill in TIMEBOT_USERNAME and TIMEBOT_PASSWORD
chmod 600 .env
```

```sh
dtb --env-file .env --dry-run   # every step except the final password confirmation
dtb --env-file .env             # approve for real
```

Each run prints one line, for example:

```
2026-12-08 12:39 Approved timesheet 2027-19 (2026-11-29 to 2026-12-12)
2026-12-09 09:00 Nothing to approve: timesheet 2027-19 (2026-11-29 to 2026-12-12) is already approved
```

On failure it prints `Error: …` with the path of a screenshot of the page, and exits with code 1.

| Option                     | Env var               | Description                                      |
| -------------------------- | --------------------- | ------------------------------------------------ |
| `-u, --username`           | `TIMEBOT_USERNAME`    | Portal username                                  |
| `-p, --password`           | `TIMEBOT_PASSWORD`    | Portal password (visible in `ps`; prefer env)    |
| `--env-file <path>`        |                       | Read the two variables above from a dotenv file  |
| `--dry-run`                |                       | Stop before the final password confirmation      |
| `--headed`                 |                       | Show the browser window                          |
| `--executable-path <path>` | `TIMEBOT_CHROME_PATH` | Chrome to use (default: installed Google Chrome) |
| `-v, --verbose`            |                       | Log each step to stderr                          |

## Scheduling

Pay periods are two weeks, Sunday to Saturday. A new timesheet usually appears partway through the period, and
you must approve it by Friday 4 p.m. of the second week (earlier around holidays: see the portal's
_Nouvelles_). Running once every weekday morning catches each timesheet soon after it opens and retries
automatically if a run fails.

### macOS (launchd)

launchd runs a missed job when the Mac wakes up, so this works on a laptop that sleeps overnight. Use absolute
paths: launchd does not load your shell profile (`which node` shows the path to use).

`~/Library/LaunchAgents/ca.douglas.timebot.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ca.douglas.timebot</string>
  <key>ProgramArguments</key>
  <array>
    <string>/path/to/node</string>
    <string>/path/to/timebot/dist/main.js</string>
    <string>--env-file</string>
    <string>/path/to/timebot/.env</string>
  </array>
  <key>StartCalendarInterval</key>
  <array>
    <dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Weekday</key><integer>2</integer><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Weekday</key><integer>3</integer><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Weekday</key><integer>4</integer><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
    <dict><key>Weekday</key><integer>5</integer><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
  </array>
  <key>StandardOutPath</key>
  <string>/Users/YOU/Library/Logs/timebot.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/YOU/Library/Logs/timebot.log</string>
</dict>
</plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ca.douglas.timebot.plist
launchctl kickstart gui/$(id -u)/ca.douglas.timebot   # run once now to test
tail ~/Library/Logs/timebot.log
```

### Linux (cron)

```cron
0 9 * * 1-5  /path/to/node /path/to/timebot/dist/main.js --env-file /path/to/timebot/.env >> ~/timebot.log 2>&1
```
