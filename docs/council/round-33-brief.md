# Council brief: build review, round 33

You are a judge on a review council. **Read-only**: do not edit, create or delete files in the repository, do not commit, do not install packages. You may run the project's own checks (below), which only write to temporary folders.

## What you are reviewing

This repository is a new app, so the change under review is the whole repository at commit `c36cb68`. It is **Med Handoff**, a shared medication-timer web app (installable PWA; Node 22 + built-in SQLite; Preact + htm with no build step) for a family caring for a hospice patient at home in shifts, on mixed iPhone and Android phones. The goal is feature parity with the public feature set of an existing commercial medication-timer app as an original app, plus hospice/shift additions.

Since the previous review round, one commit landed (`c36cb68`; `git show --stat c36cb68` describes it). Judge the app as it is now, not the diff alone.

Start with `README.md` and `docs/PLAN.md` (sections 11 and 12 are the latest decisions and override sections 1–10). Then the code: `src/shared` (time, schedule and dose-limit engines, used by server and phone), `src/server` (HTTP, DB, auth, care actions, scheduler, push, reports, backups, revocations) with API routes by area in `src/server/routes`, `public` (the app), `test`, `scripts`, `Dockerfile`.

Screenshots of the running app at phone size (390×844, 2×) are in `docs/council/screens/` — look at them: `today-light.png`, `today-light-full.png`, `today-after-dose.png`, `today-dark.png`, `today-night-large.png`, `give-sheet.png`, `give-too-soon.png`, `give-offline.png`, `give-order-changed.png` (instructions changed while the sheet was open), `give-claim-failed.png` (the server's "is anyone else giving this?" check failed), `offline-cold-launch.png` (app opened with the server unreachable), `nurse-change.png`, `meds.png`, `med-editor.png`, `log.png`, `readings.png`, `more.png`, `members.png`, `notifications.png`, `settings.png`, `team.png`, `reports.png`, `pickup.png`, `bedside.png`, `bedside-strip-on-log.png` (bedside alarm still on while another screen is open), `switch-unit.png` (switching a medicine with recorded doses to another unit), `report.png` (printed report, desktop width), `welcome.png`. They use an invented demo household.

## Checks you may run

In PowerShell, Node is not on the system PATH; first run:
`$env:Path = "C:\path\to\node;" + $env:Path`
then, from the repository folder:
- `npm run check` — syntax and house-rule checks, then the unit and API tests (node:test). `npm test` runs the tests alone.
- `node --disable-warning=ExperimentalWarning scripts/e2e.js` — two caregivers in headless Chrome: live sync, claims, the too-soon guard, offline record and replay, a temperature chart with °F and °C entries, a caregiver who waited behind another's claim getting their own, instructions changing while Give is open, focus staying in sheets, a save that fails mid-way, caregiver order change, switching a medicine's unit, the phone's Back closing the Give sheet, a failed claim check, bedside mode across screens, offline cold launch, console errors. **Do not pass `--screens`** (that writes into the repo).

## Already decided (do not re-propose; score how well they are done)

- Original name, look and copy; parity with that app's features, not a visual copy.
- An installable web app (PWA), not native store apps; must work on iPhone (16.4+, Home Screen install) and Android.
- Single Node process with SQLite; Preact + htm loaded directly with no build step; offline queue in localStorage (not IndexedDB); the service worker caches only the app shell, never health data.
- No passwords: setup code, single-use expiring invites with admin approval, recovery codes for admins, revocable device sessions. No household PIN (phones have a lock screen).
- Hosting and going live are a later decision by the owner; the app only has to support "this PC behind a tunnel" and "a small cloud host" (Dockerfile provided).
- The real-iPhone check (plan §12 item 2) is a manual step for the owner; don't mark the build down for not having done it, but do judge whether the code makes it likely to pass.
- Scope was not cut: episodes, routines, guest links, CSV, viewer role and the other §11 parity additions stay. Growth charts, NFC, watch, voice and browser extension are deferred.
- Everything is free; there are no accounts beyond the household.
- Decided in round 1:
  - Snooze belongs to the person who tapped it, lasts at most 15 minutes, and never delays anyone else's reminders or escalations.
  - An unrecorded scheduled dose stays on Today as "Missed?" for 7 days; after that it still shows as "not recorded" on the nurse report.
  - Caregivers may put a medicine on hold or resume it (with a reason); stopping or restarting a medicine is admin-only.
  - Revocations (signed-out devices, removed people, role changes, used or cancelled invites, used recovery codes, turned-off guest links) are appended to `data/revocations.jsonl` beside the database and re-applied by `scripts/restore.js`.
  - "Now" doses are stamped with the server's clock; a time the caregiver typed is taken as entered; offline phone-clock times are corrected for measured skew.
  - A new medicine's first instructions start when it is added (no back-filled "Missed?" for earlier today).
  - A guest link is fixed at creation to one person and the last N days; it shows only that person's notes.
  - `TRUST_PROXY` is a count of trusted proxy hops.
- Decided in round 2:
  - If the person who snoozed is the only one on shift (and nobody has "always remind me"), the others still first hear at the overdue stage; the app says so when snoozing instead of waking off-shift people.
  - A medicine's unit can't change once doses or stock are recorded; changing it means stopping the medicine and adding it again.
  - Push is sent only to the browsers' own push services (Google, Apple, Mozilla, Microsoft); `PUSH_HOSTS_EXTRA` adds others.
  - Every role change, up or down, is journalled and re-applied in order on restore. A restore with no journal at all signs every phone out and prints new admin recovery codes.
  - Doses saved on a phone but not yet sent are shown and counted on that phone ("waiting to send"); they are not shown to other phones until they reach the server.
- Decided in round 3:
  - Give waits for the claim answer before it allows saving online; a claim that can't reach the server switches Give to offline mode.
  - Typed times in the repeated hour on the night clocks go back ask which of the two was meant.
  - Bedside mode is one alarm for the whole app: it keeps running and ringing on any screen, rings for doses that turned missed while it was on, and only Stop ends it. After the app restarts it can't ring until someone turns it back on, and the app says so on every screen.
  - A dose twice the usual or more is a strong warning: saving needs the caregiver's own words (8+ characters after any preset reason) and a second "Yes, give …?" confirmation.
  - Phone-side checks (too soon, due, overdue) use the server's clock, measured from `/api/state`.
  - Restore counts the data folder's journal only if it was being kept when the snapshot was taken; a journal started later is treated as missing (everyone signed out, new admin codes). Each revocation is copied to the backup copy folder as it happens.
  - Offline entries the server refuses stay listed on that phone until someone dismisses each one.
- Decided in round 4:
  - Phone times carry their clock: `atSource` is 'typed' (taken as entered), 'server' (already on the server's clock via the measured offset) or 'device' (raw phone clock, from a phone that never measured its offset; the server corrects it for skew).
  - An instruction change leaves live claims open; the giver's save is refused because the claim predates the new instructions.
  - Each sign-out journal has its own encrypted copy named after when it started; restore takes a journal file or the whole copy folder and counts only journals already being kept when the snapshot was taken.
  - The scheduled-medicine double-dose gap can't be set below 15 minutes.
  - Today's glance chips are full 48 px targets, even though they take more height.
- Decided in round 5:
  - A scheduled dose can be given early or as an extra dose; early is a warning kept on the record, and an extra dose within 15 minutes of another is a strong (written-reason) duplicate warning.
  - A dose counts for a dose time only within 12 hours of it: online a farther time is refused (record it on the right dose or as an extra); offline it is kept without a dose time. A corrected time farther than the missed-after window releases the dose time.
  - A dose recorded offline under instructions that have since changed unit stays under the instructions it was read against and is flagged; a 24-hour amount limit that would mix units asks for a reason instead of adding them.
  - Guest links show records up to the moment the link was made, never later ones.
  - The sign-out journal is written (and flushed to disk) before the change; if it can't be written the request fails with 503 and nothing changes.
  - Push keys are backed up (encrypted) with the snapshots and brought back by restore; without them phones set up reminders again by themselves.
  - Behind a proxy, `TRUST_PROXY` must match the real hop count (README says how); the app does not guess.
  - Server errors (5xx) and rate limits (429) are treated like being offline: the entry is queued and sent later.
  - Readings charts draw compatible units (°F/°C, lb/kg, mg/dL and mmol/L) in the newest entry's unit and say so; the list shows each entry as recorded.
- Decided in round 6:
  - A dose keeps the instructions (and unit) it was recorded under; a time correction moves it to other instructions only when they use the same unit. A note-only edit doesn't re-run the dose checks.
  - A guest link serves a copy of the report saved when the link was made.
  - A possible double dose can be cleared only while flagged, and not by the caregiver whose entry raised it (admins may, for a household with nobody else to ask).
  - A failed copy of the sign-out journal shows on the Team page and is retried every minute. A restore from the copies alone signs everyone out if copying was already failing at snapshot time, or when run with `--reset-access`; otherwise it says the copies are only as recent as the last copy that worked. Continuity after the snapshot can't be proven from the copies alone; this is the accepted limit.
  - Each release gets a new service worker (its cache name is a fingerprint of the app's files) that installs the whole shell at once and serves it from one cache; the app offers "Reload" when a new one takes over, rather than reloading mid-dose.
  - The scheduler's stuck-tick guard measures real elapsed time on purpose.
- Decided in round 7:
  - An offline dose stays under the instructions the caregiver read (even in the same unit); a change in strength or ingredient amount since then is flagged for checking.
  - The Give sheet's claim request is named by the phone so it can be released if the sheet closes first. Server findings about time and amount ("too soon", daily limits) apply only to the time and amount the server checked ("now", the usual dose); re-checks are check-only and happen once per change in the phone's own verdict, not on a timer.
  - "Done" replacements that fail for a phone are retried for 30 minutes (the reminder's own lifetime), also across restarts.
  - Signing out in one tab clears the others in the same browser; the app's own cached files (no care data) are kept so the phone still opens offline.
  - A paused person's as-needed medicines show "care paused", never "can give".
- Decided in round 8:
  - An "after the last dose" schedule shows only the next dose after the last one dealt with; a dose recorded for a dose time covers the gap before it even if that earlier dose is later corrected or deleted. Only an extra dose (no dose time) leaves earlier unrecorded times visible as missed.
  - A change to a medicine's instructions carries the version it was made on; if another change was saved since, it is refused and the editor says what changed.
  - A medicine switched to another unit is stopped and added again (same name, linked to the old one), starting now; its dose history and stock stay with the old one, and the old one's recent doses count in the next dose's timing checks. The old one can't be restarted next to its replacement.
  - Snooze on a dose that was already recorded shows who recorded it instead of snoozing. A queued "done" message is dropped if its dose is deleted or moved off its dose time.
  - A service worker refills a missing shell file only while the server still serves its release; otherwise it asks for the new worker.
- Decided in round 9:
  - Switching unit: the new medicine counts "after the last dose" from the old one's last dose; a dose time the old one already dealt with (matched by its time) counts as done; claims on the old one show on the new one; the old doses add to daily limits converted through the strength, and block the total only when no conversion exists. Every amount is emptied and must be typed again and confirmed in the new unit. Someone who started giving the old one before the switch records it there with a reason; anyone else records on the new one.
  - The app has never been deployed, so there is no data from older builds: dose-time names and queued entries from earlier builds need no upgrade path.
  - A dose below the usual range needs a reason, the same as above it.
  - Give switches to "record a dose already given" only after 20 seconds of failed updates (or no network), and back to "give now" with a fresh check when contact returns.
  - Under "Nothing personal", lock-screen messages never name who recorded a dose.
  - A plain boot script reloads the app when a new release takes over before the app could start, and otherwise offers Reload after 8 seconds.
- Decided in round 10:
  - Daily amount limits convert every dose through the strength it was given at (same unit at another strength, or another unit whose strength shares a unit); only doses that can't be converted block the total.
  - A medicine switched to another unit (once or several times) is one medicine: only one entry of the chain can be live. After a switch the old entry shows only its dose times nobody recorded ("Missed?"); a time due at the moment of the switch is left to the new entry's own schedule. Someone who started giving the old entry before the switch records it at its dose time, with a reason. (The rule for a time due at the switch changed in round 11, below.)
  - Pauses of a person's care are kept (from the audit log) like medicine holds: times inside a pause are "held", in Today, reminders and the report.
  - Reminder retries are per phone. A confirmed offline dose stays on the phone until a fresh snapshot includes it.
  - The Give sheet returns to "give now" by itself only if nothing was typed while it was offline; otherwise it offers the switch and keeps the typed time.
- Decided in round 11:
  - An "after the last dose" schedule (medicine or routine) always has one next time: a time that fell in a hold or a care pause comes due when it ended; the pending time stays on Today ("Missed?" / "Not done") until someone answers it, however long ago it fell; given late, it still counts for that dose time. Newer "after the last dose" instructions replace the older version's pending time.
  - At a switch to another unit, the dose due or overdue at that moment (not yet recorded) moves to the new entry: the new entry's instructions start at that dose time, and the editor says so before saving. Doses missed before the switch stay on the old entry, where "Not given" for them can be recorded. Claims, timing and daily limits look across every entry of the medicine in both directions (a restarted old entry included).
  - A dose time not yet given shows and pre-fills the instructions in force now, and says it changed. Typing the previous version's dose within 24 hours of a change is a strong warning (written approval).
  - A dose on its own dose time is "too soon" after the previous one only within half the schedule's spacing (and never more than the household's gap setting); extra doses use the full gap.
  - The nurse report marks a time "not recorded" only once it counts as missed, and counts doses given just before or after the range for it.
  - The phone's Back closes the open sheet; closing a Give sheet any way releases an unused claim. The app's own dialogs replace the browser's confirm/alert.
  - Switching unit with a low-stock level needs the count on hand (0 allowed).
- Decided in round 12:
  - When a medicine's instructions change, a reminder already on the phones is replaced ("instructions changed") and sent again with the new dose if the dose time is still due; this re-rings, on purpose.
- Decided in round 13:
  - This applies whether the new instructions come from the instructions screen or from an admin editing the medicine.
  - A dose kept under an older strength (recorded offline, or corrected later) counts at the strength it was given in for the limits; if the strengths can’t be converted, it is flagged for a person to check.
- Decided in round 14:
  - A new reminder for a dose time supersedes any replacement still waiting to be retried for it.
  - The nurse report’s "not recorded" follows the same rule as Today’s "Missed?".
- Decided in round 15:
  - A dose time opened again (its entry removed or moved) replaces the phones’ "Done" with "Not recorded" and rings again at its current stage.
  - The automatic pickup item stays open while the stock is at or below the warning level, whatever changed it.
- Decided in round 16:
  - A set dose time recorded on any entry of a switched medicine counts for all of them, for reminders and for reopening.
  - An automatic pickup item is closed by recording the refill, not by ticking it while the stock is low.
- Decided in round 17:
  - Whether a dose time is dealt with is one shared rule (any entry of the medicine, for set times), used by Today, the scheduler and every route that changes doses.
- Decided in round 18:
  - A dose counts toward the shared-ingredient group its medicine was in when it was given.
  - Online Give waits until the phone has the instructions the server has in force.
- Decided in round 19:
  - Phones get each medicine’s latest given dose however old, besides the last 8 days.
  - A dose time opened again rings again even if it already counts as missed.
- Decided in round 20:
  - Besides the last 8 days, phones get each medicine’s latest entry of any status and latest given dose; a dose entered for an old time is checked against the given doses either side of it.
- Decided in round 21:
  - Removing the reading that completed a care task opens the task again.
- Decided in round 22:
  - Removed readings are left out of Log (the audit log keeps the removal).
  - A reading taken before a task came due (or before the dose, for a check-in) is refused for that task rather than saved without it.
- Decided in round 23:
  - When a dose time is corrected to after its check-in was answered, the check-in opens again (the reading stays in the log) rather than the correction being refused.
  - When two readings answer the same task or check-in, the newer one is its answer.
- Decided in round 24:
  - The server makes the before-dose pain reading from the dose’s pain score; the phone no longer sends it separately.
- Decided in round 25:
  - The answer to a check-in or task is the reading measured last; on a tie, the one that arrived last.
- Decided in round 26:
  - A reading saved for a task someone skipped meanwhile completes it (the skip is kept and audited) rather than being refused.
- Decided in round 27:
  - Check-ins go to the dose giver plus the people a due reminder reaches.
  - A report range that would list more than 20,000 dose times for one medicine is refused with a message rather than generated in pieces.
- Decided in round 28:
  - The app reports push-service acceptance only; it does not add a receipt acknowledgement from the phone.
- Decided in round 29:
  - A newer dose of the same medicine replaces the older open check-in, on the phones as well as in the list.
- Decided in round 30:
  - "Newer" means given later; a check-in that gave way opens again if the newer dose is removed or turns out to be older.
  - Changing, pausing or removing a care task replaces its reminder on the phones; a turn already more than 30 minutes overdue then stays quiet (it still shows on Today).
- Decided in round 31:
  - A check-in that gave way to a newer dose still moves with its own dose when that dose time is corrected.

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
