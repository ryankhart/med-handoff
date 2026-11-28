# Council brief: build review, round 1

You are a judge on a review council. **Read-only**: do not edit, create or delete files in the repository, do not commit, do not install packages. You may run the project's own checks (below), which only write to temporary folders.

## What you are reviewing

This repository is a new app, so the change under review is the whole repository at commit `fc99867` (two earlier commits build it up; `git log` shows them). It is **Med Handoff**, a shared medication-timer web app (installable PWA; Node 22 + built-in SQLite; Preact + htm with no build step) for a family caring for a hospice patient at home in shifts, on mixed iPhone and Android phones. The goal is feature parity with the public feature set of an existing commercial medication-timer app as an original app, plus hospice/shift additions.

Start with `README.md` and `docs/PLAN.md` (sections 11 and 12 are the latest decisions and override sections 1–10). Then the code: `src/shared` (time, schedule and dose-limit engines, used by server and phone), `src/server` (HTTP, DB, auth, care actions, scheduler, push, reports, backups), `public` (the app), `test`, `scripts`.

Screenshots of the running app at phone size (390×844, 2×) are in `docs/council/screens/` — look at them: `today-light.png`, `today-light-full.png`, `today-after-dose.png`, `today-dark.png`, `today-night-large.png`, `give-sheet.png`, `give-too-soon.png`, `give-offline.png`, `nurse-change.png`, `meds.png`, `med-editor.png`, `log.png`, `readings.png`, `more.png`, `members.png`, `notifications.png`, `settings.png`, `team.png`, `reports.png`, `pickup.png`, `bedside.png`, `report.png` (printed report, desktop width), `welcome.png`. They use an invented demo household.

## Checks you may run

In PowerShell, Node is not on the system PATH; first run:
`$env:Path = "C:\path\to\node;" + $env:Path`
then, from the repository folder:
- `npm test` — unit and API tests (node:test).
- `node --disable-warning=ExperimentalWarning scripts/e2e.js` — two caregivers in headless Chrome: live sync, claims, the too-soon guard, offline record and replay, caregiver order change, console errors. **Do not pass `--screens`** (that writes into the repo).

## Already decided (do not re-propose; score how well they are done)

- Original name, look and copy; parity with that app's features, not a visual copy.
- An installable web app (PWA), not native store apps; must work on iPhone (16.4+, Home Screen install) and Android.
- Single Node process with SQLite; Preact + htm loaded directly with no build step; offline queue in localStorage; the service worker caches only the app shell, never health data.
- No passwords: setup code, single-use expiring invites with admin approval, recovery codes for admins, revocable device sessions. No household PIN (phones have a lock screen).
- Hosting and going live are a later decision by the owner; the app only has to support "this PC behind a tunnel" and "a small cloud host".
- The real-iPhone check (plan §12 item 2) is a manual step for the owner; don't mark the build down for not having done it, but do judge whether the code makes it likely to pass.
- Scope was not cut: episodes, routines, guest links, CSV, viewer role and the other §11 parity additions stay. Growth charts, NFC, watch, voice and browser extension are deferred.
- Everything is free; there are no accounts beyond the household.

## Scoring

**Score only this change** — the app as built — on its own terms. Findings about third-party packages or things outside the repository are out of scope.

Score 1–10 in each category:

1. **Correctness & safety** — medication errors: double doses, early as-needed doses, missed doses, wrong patient, wrong amount, time zone/DST, offline conflicts, order changes.
2. **Feature completeness** — parity list and hospice additions as the plan describes them; anything missing, broken or half-wired.
3. **UX & accessibility** — for tired caregivers at night on phones: clarity, hierarchy, tap targets, contrast, themes, text size, screen readers. Judge from the screenshots and the views' code.
4. **Reliability** — sync, offline queue and replay, push delivery and clearing, scheduler stages and downtime, backups and restore.
5. **Security & privacy** — auth, sessions and cookies, invites, roles, CSRF/CSP, rate limits, guest links, data on the phone and in notifications.
6. **Code quality & maintainability** — structure, clarity, tests, error handling, how easy it is to change safely.

## Output

- A score table (category → score).
- Then findings, most important first. Each: what is wrong (file and line where you can), a concrete failure scenario (what a caregiver does → what goes wrong), and a fix. Mark each **MUST** (a real risk to a patient or to the data, or a broken core feature), **SHOULD**, or **NICE**.
- Under ~1500 words. No preamble.
