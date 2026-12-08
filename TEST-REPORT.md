# aislop - Test Report

`2026-12-08T03:08:14-05:00`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4337 total (4314 passed, 0 failed, 23 skipped), Linux Node 26.13.1 |
| **Git** | 581c39b plus the standalone-temp realpath fix |
| **Coverage** | 17123/19923 lines (85.94%), 2800 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 90 findings (0 errors, 7 warnings, 83 info), inherited baseline; TypeScript: 0 errors |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 19331 | 23154 | 83.48% |
| Branches | 11558 | 15418 | 74.96% |
| Functions | 3046 | 3568 | 85.36% |
| Lines | 17123 | 19923 | 85.94% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop full scan | 90 | 0 | 7 | 83 |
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
