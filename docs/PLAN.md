# Med Handoff — build plan

Working name: **Med Handoff** (can be renamed). A shared medication-timer web app (installable PWA) for a family caring for a hospice patient at home, where several people on different phones (iPhone and Android) take turns in shifts.

Status: v3 (2026-11-20). Section 11 holds the changes after the first plan council (Opus 5.5, GPT-6.2 Sol) and section 12 the changes after Fable 5.2's review, which arrived once the build had started. Sections 1–10 were edited where they contradicted 11 or 12; if anything still disagrees, 12 wins, then 11.

## 1. Goal

Feature parity with the public feature set of an existing commercial medication-timer app, built as an original app: own name, own visual design, own copy and code. Nothing is copied from that app except the idea of the features, which come from its public feature pages. On top of parity, a few additions for the hospice-at-home, shift-based use case.

The test of success: two caregivers on two different phones, one iPhone and one Android, can each see the same timers, log a dose, and the other phone updates within seconds; reminders ring on the phone of whoever is on shift; nobody gives an as-needed dose too early by accident; and the hospice nurse can be handed a clean printed log.

## 2. Already decided (by the owner)

- Original name, branding and look; feature parity is the target, not a visual copy.
- Must work on both iOS and Android; a web app is acceptable.
- Caregivers on different phones share and edit the same data.
- Built and reviewed by a council of models; the judges score; the builder fixes.

## 3. Users and core scenarios

- **Caregivers** (2–6 people, family or hired), often tired, often at night, sometimes not tech-savvy. Phones vary: recent iPhones, mid-range Androids.
- **Patient(s)**: usually one hospice patient; the household may also track others (e.g. a spouse), so multiple care recipients are supported.
- **Hospice nurse**: not a user of the app, but receives printed or exported logs.

Scenarios:
1. Morning shift starts: caregiver opens the app, sees "on shift: you", what was given overnight and by whom, what is due next, and the as-needed timers (e.g. "morphine 0.25 mL: can give again in 1 h 10 min").
2. A scheduled dose comes due: the on-shift caregiver's phone rings/notifies; they tap Give; every other phone clears the reminder.
3. Patient is in pain at 3 am: caregiver opens the as-needed timer, sees it is allowed (or sees "too soon — next allowed at 3:40 am" and the 24-hour count), logs pain score, gives the dose, and gets a follow-up check in 30–60 min to record whether it helped.
4. Nobody responds to a due dose for 15 min: the reminder escalates to everyone in the household.
5. Shift change: the outgoing caregiver ends their shift; the incoming one sees an automatic handoff summary plus any notes.
6. Weekly nurse visit: print or export the log (MAR-style grid and timeline) for the date range.
7. Medicine running low: stock count drops below threshold; it lands on the shared "To pick up" list.

## 4. Feature list

### 4.1 Parity features (from that app's public feature descriptions)

| Area | Feature |
|---|---|
| Household | One household, unlimited care recipients ("people"), unlimited medicines |
| Sharing | Invite caregivers by link, QR code or short code; each caregiver has their own identity; everyone sees the same timers |
| Scheduled routines | Daily at set times; specific weekdays; every N hours; every N days; monthly; custom; "first due" start time; optional end date |
| As-needed (PRN) timers | Per medicine: minimum interval between doses and maximum doses (or amount) per rolling 24 h; live countdown to "next allowed"; early-dose warning |
| Dose logging | Give / skip / refused; amount; time (now or backdated); who logged it; note; edit and undo with history |
| Today view | Due now, overdue, upcoming, as-needed timers, and the last 3 days in detail |
| Shared reminders | Reminder clears on every phone when anyone logs that dose; snooze |
| Ongoing timer | A persistent "next allowed" countdown visible on screen (native apps show it in the notification shade; see 4.4) |
| Readings | Temperature and symptom logging; vitals (pulse, blood pressure, SpO2, breathing rate, glucose); custom readings |
| Routines for readings | Scheduled reminders for readings as well as medicines (e.g. "temperature every 4 h") |
| Health trends | Simple charts of readings over time |
| Reports | Family/caregiver report for a date range; print-friendly; CSV export |
| To pick up | Shared shopping/refill list |
| Daily digest | Optional once-a-day push summary of the "to pick up" list (no email) |
| Accessibility | Large text mode, high-contrast mode, dark mode |
| Multi-device | Phones, tablets and computers (the web app is the same app) |

### 4.2 Hospice/shift additions (beyond parity)

- **Shifts**: "Start my shift" / "End my shift". Reminders go to on-shift caregivers first; if nobody is on shift they go to everyone. Each caregiver can also choose "always notify me".
- **Escalation**: unlogged due dose → after N minutes (default 15) notify everyone; after 2N, notify again.
- **Handoff summary**: on shift start, show what happened since the person's last shift: doses given (by whom), skipped/refused, readings, notes, and what is due in the next 4 hours.
- **Dose ranges**: hospice orders are often ranges ("0.25–0.5 mL every 2 h as needed"); log the actual amount within the range; warn if outside it.
- **Effectiveness follow-up**: optional per PRN medicine — "recheck in X min" prompt to log pain/agitation score after the dose.
- **Pain / comfort scores**: 0–10 pain, plus agitation, breathing, nausea as quick-tap readings; optionally required before a PRN dose.
- **Stock / count tracking**: remaining quantity per medicine (tablets or mL), auto-decremented per dose; low-stock → To pick up; manual count corrections logged (useful for controlled substances).
- **Care team card**: hospice on-call number, nurse name, pharmacy, prominently one tap away.
- **Duplicate-dose guard**: if a dose of the same medicine was logged by someone else in the last X minutes (or the scheduled slot is already logged), block with a clear "Ana already gave this at 2:05 pm" screen; override requires a reason.

### 4.3 Out of scope (this build)

Apple Watch app, Google Assistant voice logging, Chrome extension, native iOS/Android store apps, pharmacy integrations, drug-interaction checking, AI features, HIPAA certification claims, multi-household accounts for professional agencies, payments/subscriptions (everything is free; there are no paid tiers).

### 4.4 Platform notes

- Web Push works on Android Chrome in a browser tab or installed PWA, and on iOS 16.4+ **only after "Add to Home Screen"**. The app must guide iPhone users through installing it, and detect when push is unavailable.
- A web app cannot place a live countdown in the notification shade, ring like an alarm clock or bypass Do Not Disturb. Mitigations: repeated notifications for overdue doses, escalation to others, an in-app full-screen "due now" view with sound when the app is open, and a clear note in the app that phones on Do Not Disturb will not ring. This limitation is stated honestly in the onboarding.

## 5. Architecture

- **Frontend**: installable PWA, plain ES modules with Preact + htm (vendored from npm, no build step), one stylesheet with design tokens, service worker for offline shell and push.
- **Backend**: Node 22 (`node:http`, built-in `node:sqlite`), single process. Dependencies kept minimal: `web-push` (VAPID), `preact`, `htm`, `qrcode` (QR generation). No framework.
- **Database**: SQLite file (WAL). Tables: `households`, `members`, `sessions`, `invites`, `people`, `medicines`, `schedules`, `dose_events`, `dose_event_revisions`, `readings`, `reading_types`, `shifts`, `notes`, `pickup_items`, `push_subscriptions`, `notifications_sent`, `audit_log`.
- **Time**: all instants stored as UTC epoch ms; schedules interpreted in the household's IANA time zone using `Intl`; a pure `occurrences(schedule, from, to, tz)` function generates due times, including correct behaviour across DST changes (a 2:30 am dose on spring-forward day happens at 3:30 am; "every 4 hours" is elapsed-time based, not wall-clock).
- **Real-time sync**: Server-Sent Events channel per household; every write bumps a household version; clients refetch the changed slice.
- **Offline**: logs made offline are queued in the app's local storage with a client-generated id and the device time; replayed on reconnect; the server is idempotent on client id; conflicts (two people logged the same slot) are surfaced, not silently merged.
- **Scheduler**: in-process loop every 20 s computes due/overdue occurrences for the next/last window, compares against dose events and `notifications_sent` (unique key per occurrence × stage × member) so each reminder is sent once per stage, and sends Web Push.
- **Auth**: no passwords. The household creator becomes admin. Invites are single-use or time-limited tokens (link/QR/8-char code). Joining sets a long-lived httpOnly, Secure, SameSite=Lax session cookie bound to a member; admins can see devices and revoke them. No household PIN (phones already have a lock screen). Over https the cookie is named with the `__Host-` prefix. Rate-limited invite redemption; CSRF protection by requiring a custom header on state-changing requests plus SameSite cookies.
- **Roles**: admin (manage members, medicines, schedules), caregiver (log doses, readings, notes, edit own logs, and record a dose or schedule change a nurse gives by phone, which an admin then checks), viewer (read-only, e.g. a distant relative).
- **Audit**: every edit/delete of a dose or medicine is kept as a revision with who/when; deletes are soft.

## 6. Hosting (needs the owner's decision before going live; not needed to build)

Phones on the public internet need an HTTPS address; iPhone push needs HTTPS and an installed PWA. Options:
1. **Run on this PC + Tailscale Funnel** (public HTTPS, free, no new accounts). Catch: it only works while this PC is on (a sleeping or rebooting PC means **no reminders**, so set `HEARTBEAT_URL` to an outside monitor that alerts the admin); it exposes a service from this PC to the internet; and it must get a host name of its own (a separate Tailscale node or container), because browsers share cookies across ports of one host name and this PC's name may already serve another site.
2. **Small cloud host** (e.g. Fly.io / Render / a $5 VPS). Catch: needs an account and a few dollars a month; always on.
3. **Tailscale only (no public exposure)**. Catch: every caregiver must install Tailscale and join the tailnet — unrealistic for family members.

Default for the build: develop and test locally; ship with a Dockerfile and a plain `node server.js` start so either 1 or 2 works. Going live is a separate approval.

## 7. UX principles

- Big tap targets (≥ 48 px), one-handed, readable at arm's length at night; a dim night mode.
- The most important question — "what can I give right now, and what's next?" — is answered on the first screen without scrolling.
- Every dose shows who gave it and when, in plain words ("Ana gave 5 mg at 2:05 pm, 1 h 12 min ago").
- Never silently prevent care: warnings are clear and require a deliberate override with a reason, never a dead end.
- Plain language; no medical jargon in the UI except medicine names as written by the household.
- Light, dark and high-contrast themes; respects system text size.

## 8. Quality bar and how it is measured

Programmatic checks (must pass before each council round):
- Unit tests (`node --test`) for the schedule engine (all recurrence types, DST spring/fall, end dates, monthly edge days), PRN math (min interval, rolling 24 h max by count and amount, dose ranges), duplicate guard, escalation staging, stock decrement.
- API integration tests: two members in one household, invite/join/revoke, role permissions, idempotent offline replay, conflict surfacing.
- Browser end-to-end: two browser contexts as two caregivers; one logs a dose, the other updates via SSE within 3 s; offline log then reconnect.
- Push: a real subscription in a local Chrome receives a due-dose push.

Council categories for build rounds (scored 1–10 each): **correctness & safety**, **feature completeness**, **UX & accessibility** (with screenshots, phone size, light/dark), **reliability** (sync, offline, push, scheduler), **security & privacy**, **code quality & maintainability**.

## 9. Milestones

Superseded by the reordered milestones in section 11 and the iPhone gate in section 12. Original list, kept for history:

1. Skeleton: server, DB schema + migrations, auth/invites, SSE, static PWA shell.
2. Schedule engine + PRN engine with full unit tests.
3. Medicines, schedules, dose logging, Today view, timers, history.
4. Notifications: push subscriptions, scheduler, shifts, escalation, snooze, follow-ups.
5. Readings, trends, reports/print/CSV, To pick up, stock, care team card.
6. Offline queue, accessibility themes, onboarding (incl. iPhone install guide), settings.
7. E2E tests, README, Dockerfile, backup script.

## 10. Risks

- **Missed reminders** due to phone settings or iOS PWA limits → escalation, in-app due screen, honest onboarding.
- **Time zone / DST bugs** → pure, heavily tested engine.
- **Two people dose at once** → duplicate guard with server-side check at write time.
- **Data loss** → SQLite WAL, hourly snapshots with optional encrypted copies on another disk, CSV export, printable paper log.
- **Security of a public URL** → no open sign-up; invite-only; revocable sessions; rate limits.

## 11. Changes after the plan council (v2)

Council scores are kept in `docs/council/scores.md`.

### Safety
- **"I'm giving this" claim.** Tapping Give asks the server for a claim on that medicine (and slot). The server re-checks every guard at that moment and refuses a second live claim; other phones show "Ana is giving this now". Confirming turns the claim into a dose; a claim that expires (10 min) without a dose becomes an open item "Ana started giving morphine at 2:05 but did not confirm".
- **Offline is a different action.** When the phone is offline or its data is older than 2 minutes, the Give button turns into "Record a dose already given", eligibility countdowns show "may be out of date", and the screen points to the paper log. Offline entries keep both the reported time and the server receipt time; on replay the server re-runs every guard, keeps the entry (it happened), flags it as a conflict and alerts everyone.
- **Strength and units.** Each medicine has one logging unit (mL, tablet, mg, puff, drop, patch…) and an optional strength ("20 mg per mL"). Both are shown everywhere ("0.5 mL = 10 mg"). Out-of-range amounts, too-early doses, over-limit doses, held medicines and repeat slots all need an override reason; nothing is a dead end.
- **Versioned orders.** Editing a medicine's dose or schedule creates a new order version with an effective time and a change note; every dose points at the version it was given under; the report shows order changes. Medicines can be held, resumed and discontinued.
- **Slot rules.** Each scheduled dose (occurrence) is identified by medicine + local slot (wall-clock kinds) or order version + step (fixed intervals). States: upcoming → due (from 30 min early) → overdue (after 15 min) → missed (after 2 h, or when the next dose is due, whichever is first) → resolved (given / given late / skipped / refused / not given). Missed doses stop reminding and stay as open items until someone resolves them. Interval schedules choose "count from the planned time" or "count from the last dose".
- **Shared-ingredient limits.** A household can define an ingredient group (e.g. acetaminophen, max 3,000 mg per 24 h) and say how much of it each medicine contains per unit; the PRN engine checks the group across all those medicines, scheduled and as-needed.
- **Wrong patient.** Every card, the Give sheet and every notification carry the person's name and colour; with more than one active person, Today can filter to one.
- **Backdating.** Entries more than 5 minutes in the past show "given 1:30, logged 2:10"; caregivers can backdate up to 24 h (admins further); no future times.
- **Clock check.** Each request sends the phone's time; a phone more than 2 minutes off sees a banner.

### Reliability
- **Push health.** Each device shows when a notification last reached it and has a Send test button; 404/410 subscriptions are deleted and the person is told. If nobody on shift has a working device, due reminders go to everyone.
- **Clearing reminders.** Reminders use a notification tag per slot; when someone logs the dose, the other phones get a replacement notification with the same tag ("✓ Ana gave it at 2:05 pm"). iPhones show that replacement (Apple requires a visible notification per push); this is stated in the app and the success test.
- **Downtime.** The scheduler records its last run. After downtime it sends one summary ("Reminders were off 2:10–4:30 am; check these doses") instead of a burst, and never sends a reminder stage more than 30 minutes stale. The client computes due doses itself from its cached data and shows "Not connected since 2:10 am" when it can't reach the server.
- **Fresh data.** The app refetches whenever it returns to the foreground and before any Give; SSE only triggers refetches.
- **Backups.** Hourly `VACUUM INTO` snapshots (newest 48 plus the first of each day for 14 days; see section 12); a tested restore script; after a restore, reminders stay paused until an admin confirms they've checked doses since the snapshot.
- **Driver isolation.** All SQL sits behind `db.js`; Node ≥ 22.13 required.

### Security & privacy
- Creating a household needs a one-time setup code printed in the server log on first start.
- Invites are single-use **and** expire (24 h default). Joining as a new person creates a pending member an admin must approve; an admin-created "add a device for Sam" link is pre-approved.
- At setup the admin gets a recovery code (shown once) to regain admin access on a new phone; households can have several admins.
- Revoking a device ends its session, closes its live stream, deletes its push subscriptions, and makes the phone wipe its cached data on next contact.
- Lock-screen detail: "Full", "Person only" (default: "Dose due for Mom") or "Nothing".
- Strict CSP, no request bodies in logs, health data never in the service-worker cache (only the app shell); the offline copy of data lives in the app's own storage and is wiped on sign-out or revoke.
- Guest report links for the hospice nurse: read-only, expiring, revocable.
- Dropped: the household PIN (phones already have a lock screen).

### Shifts and handoff
- Shifts end automatically after 14 h (setting) with a notice. Overlapping shifts: everyone on shift gets reminders; nobody on shift: everyone does.
- The handoff screen leads with open items (missed, unconfirmed, conflicts, pending checks, low stock), then the last handoff note, then what happened since the person's last shift (capped at 24 h), then the next 4 h.
- Escalation preference per person: first escalation, second only, or never. Reminders stop after the second escalation; the dose then becomes missed.

### Parity checklist additions
Added: care episodes (a named date range with linked notes, e.g. "chest infection"; short courses use an order end date), quick interval presets, follow-up reminders triggered by a logged dose (effectiveness check or "give X 2 h after Y"), day-by-day history paging, refill digest (daily "to pick up" summary), care routines for non-medicine tasks and readings (e.g. "turn every 2 h", "temperature every 4 h"), pause/archive a person with stock disposal records, guest report link.
Deferred (not relevant to a hospice household, or impossible for a PWA): growth charts, NFC tags, travel mode beyond changing the household time zone, watch app, voice assistant, browser extension.

### Milestones (reordered)
1. Core: data model with client ids and both clocks, auth/invites/approval, engines, guards and claims, Today + Give, SSE, offline queue.
2. Notifications: push, scheduler stages, shifts, escalation, push health, downtime summary.
3. Records: history and edits, readings, routines, reports (print, CSV, guest link), stock, to pick up, care team, episodes.
4. Polish: themes and text size, onboarding including the iPhone install guide, settings, backups, README.
5. Tests throughout; real-device checks on the owner's Android phone and an iPhone when available (only the owner can do the iPhone check).

## 12. Changes after Fable 5.2's review (v3)

Fable 5.2 scored the v2 plan 8 / 8 / 7 / 7 / 7 / 6 (fit, completeness, safety, technical, security, feasibility). Its review came back after the build had started, so its findings were built in before council round 1. What was done, by finding:

1. **iPhone join.** On an iPhone in Safari, an invite link no longer joins. It shows the install steps and the code to type inside the Home Screen app (Safari and the Home Screen app keep separate sign-ins). "Join here in Safari instead" stays available. Someone already signed in in Safari can get a one-hour sign-in code for the Home Screen app (Notifications page). Android joins in Chrome as before.
2. **iPhone gate.** Before any family member relies on the app, the owner runs this script on a real iPhone: install, join, locked-screen reminder, "✓ given" replacement, Sleep Focus with the app allowed, bedside mode left untouched on the charger for 10 minutes (the screen must stay on and a due item must ring; bedside mode now warns if the screen slept or sound was paused), and a reminder 48 hours after joining. It needs a phone only the owner has, so it stays an open step, not something the build can claim.
3. **Order changes at 3 am.** Any caregiver can record a change the nurse gives by phone ("Record a change from the nurse"). It takes effect at once, needs "who ordered it" and "how" (phone, visit, written), can start at most 2 hours back, and puts a "Check this change" item on every admin's Today. Override reasons have one-tap presets (nurse said OK, breakthrough pain, distress or agitation, last dose spat out, correcting the record) plus free text.
4. **Schedule changes on the same day.** Changing a scheduled medicine shows "last given 8:05 am by Ana" next to "first dose under the new instructions: 9:00 pm", and warns when the two are close. The same-medicine guard (block within the "warn if given within" setting, default 60 min) already looks across order versions. The fall-back day is covered by the time engine: a wall-clock slot that occurs twice uses the earlier instant and keeps one slot key, so it fires once (unit tested).
5. **Server down means no reminders.** `HEARTBEAT_URL` makes the server ping an outside monitor (for example a free healthchecks.io check) once a minute, so the admin is alerted when it goes quiet. The Notifications page shows when reminder checks last ran and turns red after 2 minutes.
6. **Do Not Disturb.** The Notifications page has a per-platform checklist (allow the app through Sleep/Focus, sounds on, test with the screen locked). **Bedside mode** keeps the screen awake on the charger (wake lock) and plays a loud alarm when a dose or check-in comes due, until someone taps "I'm on it".
7. **Push delivery.** Already in place: high urgency, 30-minute expiry, the "cleared" replacement goes only to phones that got that reminder and is silent where allowed, and snooze works in the app.
8. **Unsent offline entries.** A red banner says "1 dose not yet sent" until it goes through; the queue retries every 30 seconds and whenever the app comes back to the screen; the app asks the browser to keep its storage. Entries the server refuses stay visible until dismissed. On replay, the dose time is corrected by the phone's measured clock offset (more than 2 minutes) and marked "time adjusted". Reports has "Print a blank paper log" with the current medicines.
9. **Cookies and ports.** Over https the session cookie is `__Host-mh_session` (no other port or subdomain can set or overwrite it); it is stored hashed. Hosting option 1 needs its own host name (section 6).
10. **Edits and stuck claims.** Removing a dose keeps a revision, restores stock, reopens its slot and closes its check-in. A claim can be cancelled by its owner, and someone else can go ahead with a reason, so a dead phone doesn't block a dose.
11. **Backups.** Hourly snapshots (newest 48 plus the first of each day for 14 days). With `BACKUP_COPY_DIR` and `BACKUP_PASSPHRASE`, each snapshot is also written AES-256-GCM encrypted to a second folder (another disk or a NAS). `scripts/restore.js` restores a plain or encrypted snapshot, keeps the old database beside it, and leaves reminders paused until an admin resumes them. Guest report links send no-index and no-referrer headers and keep an access log (opens, places, last opened) shown to admins.
12. **Scope.** Not cut: most of the deferred items were already built when the review arrived. The "safe to use at home" line is: council round 1 passed on safety and reliability, plus the iPhone gate in item 2.
13. **End of care.** Archiving (or pausing) a person closes their check-ins, claims and snoozes in the same transaction and quietly replaces any reminder already showing.
14. **One source of truth.** Sections 1–10 were edited where they contradicted 11 (PIN, email wording, offline storage, backups, milestones); this section is the latest word.