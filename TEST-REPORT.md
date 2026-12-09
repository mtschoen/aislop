# aislop - Test Report

`2026-12-09T05:49:27-08:00`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4375 total (4351 passed, 0 failed, 24 skipped), Linux Node 26.14.0 |
| **Git** | 8ae9910 plus schoen/main 25a3d25 conflict resolution |
| **Coverage** | 17282/20077 lines (86.07%), 2795 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 89 findings (0 errors, 6 warnings, 83 info), inherited baseline; TypeScript: 0 errors |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 19501 | 23324 | 83.60% |
| Branches | 11631 | 15503 | 75.02% |
| Functions | 3070 | 3594 | 85.42% |
| Lines | 17282 | 20077 | 86.07% |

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
