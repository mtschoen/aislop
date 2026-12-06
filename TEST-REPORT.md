# aislop - Test Report

`2026-12-05T23:43:08-08:00`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4287 total (4263 passed, 0 failed, 24 skipped), Linux Node 26.13.1 |
| **Git** | 012e942 plus the incomplete formatter verification fix |
| **Coverage** | 17120/19920 lines (85.94%), 2800 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 89 findings (0 errors, 6 warnings, 83 info), inherited baseline; TypeScript: 0 errors |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 19329 | 23150 | 83.49% |
| Branches | 11555 | 15410 | 74.98% |
| Functions | 3043 | 3566 | 85.33% |
| Lines | 17120 | 19920 | 85.94% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop full scan | 89 | 0 | 6 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm test:coverage
pnpm typecheck
pnpm scan
node dist/cli.js ci . --json
git diff --check
```
