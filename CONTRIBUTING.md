# Contributing to Med Handoff

Thank you for helping. Families use this app to keep track of medicines for someone they are caring for, often at 3 am and often tired, so the bar for changes is "safe and clear" before "clever".

## Ways to help

- **Report a problem.** Open an [issue](https://github.com/ryankhart/med-handoff/issues/new/choose). Say what you did, what you expected and what happened, with your phone and browser. Use invented names and medicines: **never post real health details or real people's names**.
- **Suggest something.** Open a feature request and describe the situation at home that it would help with.
- **Fix or build something.** Small fixes can go straight to a pull request. For anything larger, or anything that changes how doses, limits, reminders or sign-in work, open an issue first so we agree on the behaviour before you write code.
- **Security problems** go to a private report, not an issue: see [SECURITY.md](SECURITY.md).

## Set up

You need Node 22.13 or newer, and Chrome for the browser check.

```sh
git clone https://github.com/ryankhart/med-handoff.git
cd med-handoff
npm install
npm start          # http://127.0.0.1:8795, prints a setup code
```

There is no build step: the browser loads `public/` and `src/shared/` directly. The README's Development section describes the layout.

## What every change must pass

1. **`npm run check`** passes. It runs the house-rule checks and all the tests. CI runs the same command on every pull request.
2. **A change in behaviour comes with a test** that fails without your change and passes with it. Most tests drive the real server through its API with a controllable clock (`test/helpers.js`); copy a nearby test.
3. **A change to the screens also passes the browser check**: `node scripts/e2e.js`. If the look changed on purpose, re-run it with `--screens docs/council/screens` and include the new screenshots.
4. **No new dependencies** without discussing it first. The app has four runtime dependencies on purpose.
5. **Plain words in the app.** No medical jargon beyond medicine names, and nothing that reads as medical advice. Warnings say what happened and what the person can do; they never dead-end someone who needs to give a dose.

A few rules the checks enforce or reviewers will ask about:

- Never block care silently. A limit (too soon, over the daily maximum, on hold) asks for a reason to go ahead; it does not refuse.
- Nothing is deleted for good: doses and instructions keep their history.
- Health data never goes into the service-worker cache, the server log or a URL.
- Use `ask()` from `public/lib/ui.js`, not the browser's `confirm`/`alert`/`prompt`.

## What is out of scope

Drug-interaction checking, dosing advice, AI features inside the app, native app-store apps, integrations with pharmacies or health records, and analytics or tracking of any kind. The app records what a family decides; it does not decide for them.

## How pull requests are reviewed

The project is maintained by one person, with AI agents doing much of the reading. That is how the app was built (see [docs/council](docs/council/README.md)), and pull requests go through the same process:

1. **CI** runs `npm run check`.
2. **An AI review** reads the change against the rest of the code and the rules above, and posts what it found. Its findings are suggestions with reasons, not verdicts; say so if one is wrong.
3. **The maintainer decides.** A person approves every merge. Changes to dose limits, schedules, reminders, sign-in or backups get the closest look and may take longer.

Expect a first reply within about a week. Small, single-purpose pull requests are reviewed fastest.

### AI-assisted contributions

They are welcome; this project would be hypocritical to say otherwise. Three things are asked:

- **Say so** in the pull request (which tool, roughly how much).
- **Understand and run what you submit.** You should be able to explain every line and answer review questions yourself.
- **The same checks apply**: tests that fail before the change, `npm run check`, the browser check for screens.

Pull requests that look generated and unread (sweeping rewrites, invented APIs, no tests) will be closed with a pointer to this page.

## Licensing of contributions

Med Handoff is licensed under the [GNU AGPL, version 3 or later](LICENSE). By submitting a contribution you agree that it is your own work (or that you have the right to submit it) and that it is licensed under the same terms. You keep the copyright on what you write.

The maintainer may one day offer a paid hosted version for families who don't want to run a server. It would run this same open code; self-hosting stays free.

## Conduct

Be kind. Many people who arrive here are in the middle of caring for someone. The [Code of Conduct](CODE_OF_CONDUCT.md) applies everywhere in the project.
