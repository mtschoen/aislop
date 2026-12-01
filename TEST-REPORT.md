# aislop - Test Report

`2026-12-01T04:34:16-08:00`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4252 total (4229 passed, 0 failed, 23 skipped), Linux Node 26.13.1 |
| **Git** | d56340c (pr-crew/direct-issue-29570-c43a4172 working tree) |
| **Coverage** | 17033/19836 lines (85.86%), 2803 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 95 findings (0 errors, 6 warnings, 89 info), inherited baseline; TypeScript: 0 errors |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 19237 | 23058 | 83.42% |
| Branches | 11487 | 15336 | 74.90% |
| Functions | 3024 | 3544 | 85.32% |
| Lines | 17033 | 19836 | 85.86% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop full scan | 95 | 0 | 6 | 89 |
| Biome (changed source and test files) | 0 | 0 | 0 | 0 |
| TypeScript | 0 | 0 | 0 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm test
pnpm test:coverage --testTimeout=90000
pnpm typecheck
pnpm scan
pnpm vitest run tests/gitea-coverage-status.test.ts
pnpm exec biome check tests/gitea-coverage-status.test.ts
node dist/cli.js ci .
git diff --check
```
