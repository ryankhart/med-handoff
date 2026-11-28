# Council brief: plan review (v2)

You are a judge on a review council. Read-only: do not edit any files, do not run servers, do not install anything. Review the plan document only; ignore any source code in the repository.

Read `docs/PLAN.md`. It is a build plan for a shared medication-timer web app (installable PWA, Node 22 + SQLite backend) for a family caring for a hospice patient at home in shifts, on mixed iPhone and Android phones. The target is feature parity with the public feature set of an existing commercial medication-timer app, built as an original app with its own name, design and code, plus hospice/shift additions. Sections 1–10 are the first draft; section 11 records revisions made after earlier review and overrides anything earlier that disagrees. Judge the plan as a whole, as revised.

Already decided (do not re-propose alternatives to these; score how well the plan executes them):
- Original name/branding/look; feature parity with that app is the goal, not a visual copy.
- Must work on iOS and Android; a web app (PWA) is the chosen form, not native store apps.
- Caregivers on different phones share and edit the same data.
- Going live (hosting choice) is a separate later decision by the owner; the plan only needs to keep both "run on owner's PC behind Tailscale Funnel" and "small cloud host" possible.
- Everything is free; no paid tiers.
- The household PIN was dropped in favour of the phone's own lock screen.
- Growth charts, NFC tags, watch app, voice assistant and browser extension are deferred.

Score the plan only, 1–10 in each category, then give findings:

1. **Fit to the use case** (hospice at home, shifts, tired caregivers, mixed phones)
2. **Feature completeness** (parity list + additions; anything missing or not worth building)
3. **Safety** (medication errors: double dosing, early PRN doses, missed doses, wrong patient, wrong amount, time zone/DST)
4. **Technical soundness** (architecture, sync, offline, push on iOS/Android, scheduler, data model)
5. **Security & privacy** (auth without passwords, invites, sessions, public URL exposure, health data)
6. **Feasibility & scope** (can one strong engineer build and test this well; what to cut or defer)

Output format:
- A score table (category → score).
- Then findings, most important first. Each finding: what is wrong or missing, why it matters in this use case, and a concrete fix. Mark each as MUST (blocks a good build), SHOULD, or NICE.
- Keep it under ~1200 words. No preamble.
