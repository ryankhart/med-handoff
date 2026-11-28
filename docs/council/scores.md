# Council scores

Scale 1–10. "no score" = the judge gave none.

## Plan review

| Judge | Plan version | Fit | Completeness | Safety | Technical | Security | Feasibility |
|---|---|---|---|---|---|---|---|
| Claude Opus 5.5 | v1 | 8 | 7 | 6 | 6 | 6 | 6 |
| Codex GPT-6.2 Sol | v1 | 8 | 6 | 4 | 5 | 5 | 6 |
| Claude Fable 5.1 | v1 | no score (usage limit) | | | | | |
| Claude Fable 5.2 (switched from 5.1) | v2 | 8 | 8 | 7 | 7 | 7 | 6 |

Fable 5.2's review arrived after the build had started; its findings were folded into the build before round 1 (see `docs/PLAN.md` §12).

## Build rounds

Categories: Correctness & safety · Feature completeness · UX & accessibility · Reliability · Security & privacy · Code quality.

| Round | Commit | Judge | Safety | Features | UX | Reliability | Security | Code |
|---|---|---|---|---|---|---|---|---|
| 1 | fc99867 | Claude Opus 5.5 | 6 | 8 | 7 | 5 | 7 | 7 |
| 1 | fc99867 | Codex GPT-6.2 Sol | 3 | 6 | 6 | 3 | 5 | 6 |
| 1 | fc99867 | Claude Fable 5.2 | 6 | 8 | 7 | 5 | 7 | 7 |
| 2 | 7a24b87 | Codex GPT-6.2 Sol | 5 | 7 | 7 | 5 | 6 | 7 |
| 2 | 7a24b87 | Claude Opus 5.5 | 7 | 8 | 8 | 7 | 8 | 7 |
| 3 | 462582b | Codex GPT-6.2 Sol | 5 | 7 | 7 | 5 | 6 | 7 |
| 3 | 462582b | Claude Opus 5.5 | 8 | 8 | 8 | 7 | 8 | 7 |
| 4 | af188fb | Codex GPT-6.2 Sol | 5 | 8 | 7 | 6 | 6 | 7 |
| 4 | af188fb | Claude Opus 5.5 | 8 | 8 | 8 | 7 | 8 | 7 |
| 5 | 28c7d13 | Claude Opus 5.5 | 7 | 7 | 8 | 8 | 8 | 7 |
| 5 | 28c7d13 | Codex GPT-6.2 Sol | 5 | 8 | 7 | 5 | 6 | 7 |
| 6 | 98a08ff | Claude Opus 5.5 | 8 | 9 | 8 | 8 | 8 | 7 |
| 6 | 98a08ff | Codex GPT-6.2 Sol | 5 | 8 | 7 | 5 | 5 | 7 |
| 7 | 200f0fc | Codex GPT-6.2 Sol | 5 | 8 | 7 | 5 | 6 | 7 |
| 7 | 200f0fc | Claude Opus 5.5 | 8 | 9 | 8 | 8 | 8 | 7 |
| 8 | df0c01b | Claude Opus 5.5 | 7 | 9 | 8 | 8 | 8 | 7 |
| 8 | df0c01b | Codex GPT-6.2 Sol | 6 | 8 | 7 | 6 | 8 | 7 |
| 9 | ca67b5c | Claude Opus 5.5 | 6 | 9 | 8 | 8 | 8 | 7 |
| 9 | ca67b5c | Codex GPT-6.2 Sol | 5 | 8 | 7 | 6 | 8 | 7 |
| 10 | ad9d937 | Codex GPT-6.2 Sol | 5 | 8 | 7 | 6 | 8 | 7 |
| 10 | ad9d937 | Claude Opus 5.5 | 6 | 9 | 8 | 8 | 8 | 7 |
| 11 | 933ddd7 | Claude Opus 5.5 | 7 | 9 | 8 | 8 | 9 | 8 |
| 11 | 933ddd7 | Codex GPT-6.2 Sol | 5 | 8 | 7 | 6 | 8 | 7 |
| 11 | 933ddd7 | Claude Fable 5.2 | 6 | 8 | 7 | 7 | 8 | 7 |
| 12 | e914f09 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 8 |
| 13 | 4ee3223 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 8 | 8 |
| 14 | 60e3ec5 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 9 |
| 15 | 78b1004 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 9 |
| 16 | dea7e38 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 9 |
| 17 | c2507e1 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 8 |
| 18 | ec06e65 | Codex GPT-6.1 Sol | 7 | 9 | 9 | 8 | 9 | 8 |
| 19 | 4c4b35b | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 9 |
| 20 | fdcfc8f | Codex GPT-6.1 Sol | 7 | 9 | 9 | 7 | 7 | 8 |
| 21 | e2469a9 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8.5 | 9 | 8.5 |
| 22 | d3f1821 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 8 |
| 23 | b1274fc | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 9 |
| 24 | f5d9bad | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 8 |
| 25 | acecb48 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 9 |
| 26 | 895595a | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 9 |
| 27 | 6abdbd0 | Codex GPT-6.1 Sol | 8 | 8 | 9 | 8 | 9 | 9 |
| 28 | de16660 | Codex GPT-6.1 Sol | 9 | 9 | 9 | 8 | 9 | 9 |
| 29 | ec91543 | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 8 |
| 30 | 52133cb | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 8 |
| 31 | d2a60bb | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 8 |
| 32 | e32d94a | Codex GPT-6.1 Sol | 8 | 9 | 8 | 8 | 9 | 8 |
| 33 | 2e61c6b | Codex GPT-6.1 Sol | 8 | 9 | 9 | 8 | 9 | 9 |
| 34 | 797ae71 | Codex GPT-6.1 Sol | 8.5 | 9 | 9 | 8.5 | 9 | 9 |
| 35 | 9643ad9 | Codex GPT-6.1 Sol | 9 | 9 | 9 | 9 | 9 | 9 |
