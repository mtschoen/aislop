# aislop - Test Report

`2026-12-10T20:11:26Z`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4480 total (4456 passed, 0 failed, 24 skipped), Linux Node 26.11.1 |
| **Git** | da980cb merged with 3506a28 (`schoen/main`) plus Ruff path fix and Biome check |
| **Coverage** | 17540/20346 lines (86.20%), 2806 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 89 findings (0 errors, 6 warnings, 83 info), inherited baseline; TypeScript: 0 errors; Biome (`src tests`): 0 findings |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Branches | 11822 | 15696 | 75.31% |
| Lines | 17540 | 20346 | 86.20% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop full scan | 89 | 0 | 6 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |
| Biome (`src tests`) | 0 | 0 | 0 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm exec biome check src tests
pnpm typecheck
pnpm build
pnpm test:coverage --testTimeout=90000
node dist/cli.js ci . --json
git diff --check
```
