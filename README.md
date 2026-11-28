# Med Handoff

[![CI](https://github.com/ryankhart/med-handoff/actions/workflows/ci.yml/badge.svg)](https://github.com/ryankhart/med-handoff/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

Shared medicine timers for a family caring for someone at home in shifts. Everyone uses their own phone (iPhone or Android). When one person gives a dose, every other phone sees it within seconds, reminders ring on the phone of whoever is on shift, and as-needed medicines show when the next dose is allowed.

It is a free, open-source web app that installs to the phone's home screen (a PWA), served by a small Node server you run yourself. There are no passwords, ads or tracking, and the data stays on your server.

<p>
  <img src="docs/council/screens/today-light.png" alt="Today: who is on shift, what needs attention, what is due now" width="230">
  <img src="docs/council/screens/give-too-soon.png" alt="Give: a too-soon warning that needs a reason to go ahead" width="230">
  <img src="docs/council/screens/today-dark.png" alt="Today in the dark theme, with a change waiting for an admin to check" width="230">
</p>

> [!IMPORTANT]
> **Med Handoff is a record-keeping tool for families, not medical advice and not a medical device.** It has not been reviewed or approved by any regulator. It does not check drug interactions and cannot tell you what is safe to give: the limits it enforces are the ones you type in from the prescription. Always follow the instructions of the doctor, nurse or hospice team, and call them when in doubt. Reminders depend on your server, your phones and their settings, and any of those can fail, so keep a paper log by the bed (Reports → Print a blank paper log). The software comes with no warranty; see the [license](LICENSE).

## What it does

- **Today**: what's due now, as-needed medicines with "can give at 3:40 am", things that need attention (missed doses, unconfirmed doses, possible double doses, check-ins, low stock), and the last 3 days.
- **Give**: tapping Give tells the other phones "Sam is giving this now" and re-checks every limit (too soon, 24-hour maximum, shared ingredients such as acetaminophen, dose range, held medicine). Going ahead past a limit needs a reason.
- **Offline**: without a connection, Give becomes "Record a dose already given"; it's sent when the phone reconnects and flagged if it overlaps someone else's dose.
- **Reminders**: push notifications to whoever is on shift, then to everyone if no one records the dose. "✓ Ana gave it" replaces the reminder on the other phones. Snoozing quiets only your own phone; the others are still reminded on time. **Bedside mode** keeps a phone awake on its charger and plays an alarm for overnight shifts.
- **Shifts and handoff**, readings (pain, temperature, vitals) with charts, care routines ("turn every 2 h", or "mouth care at 8 am and 8 pm"), versioned dose instructions, stock counts, a shared "to pick up" list, care team contacts, and printable reports for the nurse (with an expiring read-only link).

More screens: [medicines](docs/council/screens/meds.png) · [log](docs/council/screens/log.png) · [readings](docs/council/screens/readings.png) · [report for the nurse](docs/council/screens/report.png) · [bedside mode](docs/council/screens/bedside.png) · [family and helpers](docs/council/screens/members.png). The names in the screenshots are invented demo data.

## Run it

Needs **Node 22.13 or newer** (or Docker, below).

```sh
git clone https://github.com/ryankhart/med-handoff.git
cd med-handoff
npm install
npm start
```

It listens on `http://127.0.0.1:8795`. On first start it prints a **setup code** (also saved in `data/setup-code.txt`). Open the app, choose "Set up a new household", and enter that code. You become the admin and get a **recovery code**: save it, it's the way back in as admin on a new phone.

Then invite the others from More → Family and helpers. Each invite works once and expires after 24 hours; new people wait until an admin approves them.

That is enough to look around on one computer. For real use on phones, the server needs an https address ([Phones need https](#phones-need-https)) and has to stay running ([Keep it running](#keep-it-running)).

### Docker

```sh
docker build -t med-handoff .
docker run -d --name med-handoff --restart unless-stopped -p 8795:8795 -v med-handoff-data:/data med-handoff
docker logs med-handoff        # shows the setup code
```

The database, backups and push keys live in the `med-handoff-data` volume, so they survive updates. Add the settings below with `-e NAME=value`.

### Settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8795` | Port to listen on |
| `HOST` | `127.0.0.1` | Address to listen on (use `0.0.0.0` behind a proxy on another machine) |
| `DATA_DIR` | `./data` | Database, push keys, setup code and backups |
| `PUBLIC_URL` | (none) | The https address phones use, e.g. `https://meds.example.net`. Used in invite links and QR codes; an `https://` value also turns on secure cookies |
| `TRUST_PROXY` | off | Number of reverse proxies in front of the server (usually `1`), so client addresses and https are read from their headers |
| `SECURE_COOKIES` | from `PUBLIC_URL` | Force `1` or `0` |
| `HEARTBEAT_URL` | (none) | Pinged once a minute while reminders run. Point it at an outside monitor (e.g. a free healthchecks.io check) so the admin is alerted if the server stops |
| `BACKUP_COPY_DIR` | (none) | A second folder (another disk or a NAS share) for encrypted backup copies |
| `BACKUP_PASSPHRASE` | (none) | Passphrase for those copies; without it no copies are made |
| `VAPID_SUBJECT` | `PUBLIC_URL` | Contact for push services (`mailto:` or `https:`) |
| `ALLOW_MORE_HOUSEHOLDS` | off | `1` keeps setup open for more households |
| `PUSH_HOSTS_EXTRA` | (none) | Comma-separated push-service host names to allow besides Chrome/Android, Apple, Firefox and Edge (only for an unusual browser) |
| `SOURCE_URL` | this repository | The address behind the "source code" link in More. If you change the code, point it at your own copy (see [License](#license)) |

### Phones need https

Push notifications, and installing to the Home Screen, need an https address reachable from the phones. Options:

1. **This computer plus a tunnel** (for example Tailscale Funnel). Free, but reminders stop whenever the computer sleeps or restarts, so set `HEARTBEAT_URL`. Give the app a host name of its own: browsers share cookies between ports of the same name. Set `TRUST_PROXY=1`: the tunnel passes each visitor's address in `X-Forwarded-For`, and without it every request looks like it comes from this computer, so all visitors share one rate limit (a stranger trying recovery codes would lock the admins out for an hour). The server logs a warning if it sees forwarded requests while `TRUST_PROXY` is off.
2. **A small cloud server** (a few dollars a month). Always on.

Run it behind the proxy or tunnel with `PUBLIC_URL` set to the public address.

### Keep it running

Reminders only ring while the server runs, so make it start on its own after a reboot or crash, and set `HEARTBEAT_URL` so someone hears about it when it stops.

- **Docker** (any always-on machine):
  ```sh
  docker build -t med-handoff .
  docker run -d --name med-handoff --restart unless-stopped -p 8795:8795 \
    -e PUBLIC_URL=https://meds.example.net -e TRUST_PROXY=1 -e HEARTBEAT_URL=https://hc-ping.com/... \
    -v med-handoff-data:/data med-handoff
  ```
  Docker restarts it if it crashes, and marks it unhealthy if it stops answering (`docker ps` shows this).
- **Linux without Docker**: a systemd service with `Restart=always`, `WorkingDirectory=` the app folder, `ExecStart=/usr/bin/npm start` and the settings as `Environment=` lines.
- **Windows**: a Task Scheduler task that runs `npm start` in the app folder "At startup", "Run whether user is logged on or not", with "If the task fails, restart every 1 minute". Turn off sleep for this computer, and note that Windows Update can still restart it overnight: the heartbeat monitor is what tells you.

### iPhone

iPhones only show notifications for web apps added to the Home Screen (iOS 16.4 or later), and the Home Screen app signs in separately from Safari. So on an iPhone, open the invite link in Safari, follow the steps to **Add to Home Screen**, then open the app from the Home Screen and type the invite code there. If someone already joined in Safari, they can get a one-hour sign-in code from Notifications on this phone.

Before relying on it, test once on a real iPhone: a reminder with the screen locked, the "✓ given" replacement, Sleep Focus with the app allowed, and bedside mode.

## Backups and restore

A snapshot is taken every hour into `data/backups` (the newest 48, plus the first of each day for 14 days). With `BACKUP_COPY_DIR` and `BACKUP_PASSPHRASE` set, each snapshot is also written encrypted to that folder.

To restore, stop the server, then:

```sh
node scripts/restore.js data/backups/med-handoff-2026-06-01T08-00-00.sqlite
# or an encrypted copy:
BACKUP_PASSPHRASE=... node scripts/restore.js /mnt/nas/med-handoff-2026-06-01T08-00-00.sqlite.enc
# data folder lost too? add the journal copies from the same folder (every one in it is used):
BACKUP_PASSPHRASE=... node scripts/restore.js /mnt/nas/med-handoff-2026-06-01T08-00-00.sqlite.enc --journal /mnt/nas
# the Team page said the backup copy was failing before the disk was lost? sign everyone out to be safe:
BACKUP_PASSPHRASE=... node scripts/restore.js /mnt/nas/med-handoff-2026-06-01T08-00-00.sqlite.enc --journal /mnt/nas --reset-access
```

The current database is kept beside it, and reminders stay paused until an admin checks recent doses and resumes them in Settings. Access taken away after the snapshot (signed-out phones, removed people, used invites and recovery codes, turned-off guest links) is recorded in `data/revocations.jsonl` and applied again, so a restore can't bring it back. Each change is copied, encrypted, to the backup copy folder as it happens; each journal gets its own copy (`revocations-<when it started>.jsonl.enc`), so a server started again on an empty disk can't overwrite the full one. A journal only counts if it was already being kept when the snapshot was taken. A copy that fails (the folder is unreachable) shows on the Team page and is retried every minute; if it was already failing when the snapshot was taken, a restore from the copies alone signs everyone out. If no such journal can be found, the restore signs every phone out, cancels invites, guest links and recovery codes, and prints a new recovery code for each admin. The push keys (`vapid.json`) are copied, encrypted, to the copy folder with each snapshot, and restore brings them back if the data folder lost them; otherwise each phone sets up reminders again the next time the app is opened (check More › Team before resuming).

## How it was built

Med Handoff was written with AI coding agents under one person's direction, and reviewed the same way: after the first build, a "council" of AI models judged the whole app over 35 rounds, scoring safety, features, UX, reliability, security and code quality from 1 to 10. Each round's findings were fixed, with a test that failed before the fix, until every category reached 9. The briefs the judges were given and every score are in [docs/council](docs/council/README.md), and the design is in [docs/PLAN.md](docs/PLAN.md).

That review is the reason to trust the app more than a weekend project, and also a reason for care: it has had far more machine review than real-world use. If you rely on it, please read the note at the top of this page, and [report anything that looks wrong](https://github.com/ryankhart/med-handoff/issues).

## Support the project

The app is free and will stay free to run yourself. If it helps your family, you can help keep it maintained with a [tip on Ko-fi](https://ko-fi.com/ryankhart) (no account needed).

Telling another caregiving family about it, or [reporting a problem](https://github.com/ryankhart/med-handoff/issues), helps just as much.

## Contributing

Bug reports, ideas and pull requests are welcome, including AI-assisted ones, and questions are welcome in [Discussions](https://github.com/ryankhart/med-handoff/discussions). Start with [CONTRIBUTING.md](CONTRIBUTING.md); it explains the checks every change has to pass and how pull requests are reviewed. Please report security problems privately, as described in [SECURITY.md](SECURITY.md), and never post real names or health details in an issue.

## Development

```sh
npm run check                              # syntax and house-rule checks, then the tests (CI runs this)
npm test                                   # unit and API tests
node scripts/e2e.js --screens docs/council/screens   # two-phone browser check in Chrome, with screenshots
node scripts/make-icons.js                 # regenerate the app icons
```

The browser check uses the installed Chrome (`CHROME_PATH` to override). No build step: the browser loads `public/` and `src/shared/` directly, with Preact and htm from `node_modules`.

Layout: `src/server` (HTTP, database, auth, scheduler, push, reports; API routes by area in `src/server/routes`), `src/shared` (time, schedule and dose-limit engines used by both server and phone), `public` (the app), `test`, `scripts`, `docs` (plan and review notes).

## License

Copyright © 2026 Ryan Hart and contributors.

Med Handoff is free software under the [GNU Affero General Public License, version 3 or later](LICENSE). In short: you may use, change and share it, including running it for other people. If you run a changed version that other people use over a network, you must offer them your changed source code under the same license; the "source code" link in More (set with `SOURCE_URL`) is there for that.
