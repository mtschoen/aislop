# aislop - Test Report

`2026-12-09T17:12:05Z`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4440 total (4416 passed, 0 failed, 24 skipped), Linux Node 26.14.0 |
| **Git** | fc39f25 merged with 0577ada and this revision's source and test changes |
| **Coverage** | 17482/20279 lines (86.20%), 2797 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 89 findings (0 errors, 6 warnings, 83 info), inherited baseline; TypeScript: 0 errors; Biome (changed TypeScript files): 0 findings |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Branches | 11775 | 15648 | 75.25% |
| Lines | 17482 | 20279 | 86.20% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop full scan | 89 | 0 | 6 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |
| Biome (changed TypeScript files) | 0 | 0 | 0 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm test --testTimeout=90000
pnpm test:coverage --testTimeout=90000
pnpm typecheck
pnpm exec biome check src/engines/lint/jb-vcxproj-skip.ts tests/lint/jb-vcxproj-skip.test.ts
pnpm gen:schema
node dist/cli.js scan . --json
node dist/cli.js ci . --json
git diff --check
```
