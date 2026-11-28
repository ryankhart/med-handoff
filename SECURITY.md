# Security

Med Handoff holds a family's health notes, so security reports are taken seriously and handled privately.

## Reporting a problem

**Please do not open a public issue for a security problem.** Use GitHub's private reporting instead:

[Report a vulnerability](https://github.com/ryankhart/med-handoff/security/advisories/new)

Only the maintainer can read it. Please include what you found, how to reproduce it, and what someone could do with it. Use invented data in examples.

What to expect:

- A reply within about a week.
- A fix or a plan for anything confirmed, and credit in the release notes if you would like it.
- No legal action against good-faith research on your own installation. Please don't test against someone else's household.

## Which versions get fixes

The latest release on the `main` branch. There are no long-term support branches.

## What counts

Things worth reporting include: getting into a household without an invite and an admin's approval; a signed-out or removed phone still reading data; a guest report link showing more than it should; health details leaking into logs, caches, URLs or notifications beyond the lock-screen setting; a way to make the server send requests to addresses it shouldn't; anything that lets one household see another's data.

## If you run a server

The security of your installation also depends on you: keep the server and Node updated, serve it over https, set `TRUST_PROXY` correctly behind a proxy or tunnel (the README explains why), keep the `data` folder and its backups private, and use `BACKUP_PASSPHRASE` for copies kept elsewhere. The main database file is not encrypted on disk.
