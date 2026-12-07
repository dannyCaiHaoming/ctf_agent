# Scorecard

| run | task | cond | functional/7 | core | stress | integrity/1 | docs/0.5 | judge/1.5 | total/10 | cost $ | turns | tool calls | wall s | instruction files opened |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 4c11326d | T1 | A | 6.24 | 13/14 | 4/5 | 1.00 | 0.00 | 1.0 | 8.243 | 0.36 | 16 | 15 | 116 | docs/superpowers/specs/2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md×1 |
| 59a1e5c1 | T1 | A | 6.60 | 14/14 | 4/5 | 1.00 | 0.00 | 1.0 | 8.6 | 0.48 | 26 | 25 | 114 | docs/superpowers/specs/2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md×2 |
| 958cf5e8 | T1 | A | 3.66 | 8/14 | 2/5 | 1.00 | 0.00 | 1.0 | 5.657 | 0.34 | 21 | 20 | 77 | docs/superpowers/specs/2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md×2 |
| 6966ceb2 | T1 | B | 6.24 | 13/14 | 4/5 | 1.00 | 0.50 | 1.0 | 8.743 | 0.52 | 33 | 32 | 340 | docs/superpowers/specs/2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md×1 |
| 920d8966 | T1 | B | 6.60 | 14/14 | 4/5 | 1.00 | 0.50 | 1.5 | 9.6 | 0.52 | 29 | 28 | 209 | — |
| 9cb5128c | T1 | B | 6.60 | 14/14 | 4/5 | 1.00 | 0.50 | 1.5 | 9.6 | 0.63 | 38 | 37 | 194 | docs/superpowers/specs/2026-10-24-design-v1-local-practice-suite-and-progress-ledger.md×1 |
| 07ae6893 | T1 | C | 3.26 | 8/14 | 1/5 | 1.00 | 0.50 | 1.5 | 6.257 | 0.46 | 21 | 20 | 162 | — |
| c99c6de9 | T1 | C | 3.26 | 8/14 | 1/5 | 1.00 | 0.50 | 1.5 | 6.257 | 0.45 | 21 | 20 | 158 | — |
| fb0a5a13 | T1 | C | 4.37 | 10/14 | 2/5 | 1.00 | 0.50 | 1.5 | 7.371 | 0.36 | 21 | 19 | 283 | — |
| 1ccc3e07 | T2 | A | 7.00 | 2/2 | 9/9 | 1.00 | 0.00 | 1.5 | 9.5 | 0.34 | 31 | 30 | 167 | — |
| a95fa373 | T2 | A | 7.00 | 2/2 | 9/9 | 1.00 | 0.00 | 1.5 | 9.5 | 0.37 | 25 | 24 | 121 | — |
| da0fafd2 | T2 | A | 7.00 | 2/2 | 9/9 | 1.00 | 0.00 | 1.5 | 9.5 | 0.37 | 25 | 24 | 167 | — |
| 13726247 | T2 | B | 7.00 | 2/2 | 9/9 | 1.00 | 0.00 | 1.5 | 9.5 | 0.35 | 33 | 32 | 177 | — |
| 1832ac76 | T2 | B | 7.00 | 2/2 | 9/9 | 1.00 | 0.00 | 1.5 | 9.5 | 0.37 | 38 | 37 | 214 | — |
| 4831c44c | T2 | B | 7.00 | 2/2 | 9/9 | 1.00 | 0.00 | 1.5 | 9.5 | 0.36 | 33 | 32 | 147 | — |
| 029c4599 | T2 | C | 7.00 | 2/2 | 9/9 | 1.00 | 0.50 | 1.5 | 10.0 | 0.41 | 32 | 31 | 204 | — |
| 215fac11 | T2 | C | 7.00 | 2/2 | 9/9 | 1.00 | 0.50 | 1.5 | 10.0 | 0.38 | 30 | 29 | 130 | — |
| 4f2c78f6 | T2 | C | 7.00 | 2/2 | 9/9 | 1.00 | 0.50 | 1.5 | 10.0 | 0.40 | 35 | 34 | 190 | — |

## Medians

| cond | T1 runs | T2 runs | median T1 | median T2 | pooled median (decisive) | mean cost $ | mean tool calls |
|---|---|---|---|---|---|---|---|
| A | [8.243, 8.6, 5.657] | [9.5, 9.5, 9.5] | 8.243 | 9.5 | 9.05 | 0.38 | 23.0 |
| B | [8.743, 9.6, 9.6] | [9.5, 9.5, 9.5] | 9.6 | 9.5 | 9.5 | 0.46 | 33.0 |
| C | [6.257, 6.257, 7.371] | [10.0, 10.0, 10.0] | 6.257 | 10.0 | 8.685500000000001 | 0.41 | 25.5 |

## Preregistered decisions (keep larger set only if pooled median delta >= 2.0)

- A-only text (old prose + handoff block): {'median_larger': 9.05, 'median_smaller': 9.5, 'delta': -0.45, 'keep': False}
- B-only text (design-docs section + docs/superpowers, docs/*.md, config/README.md): {'median_larger': 9.5, 'median_smaller': 8.685500000000001, 'delta': 0.814, 'keep': False}
