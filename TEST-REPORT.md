# aislop - Test Report

`2026-12-01T04:03:39-08:00`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4252 total (4174 passed, 0 failed, 78 skipped), Windows Node 22.19.0 |
| **Git** | fada1aa (pr-crew/direct-issue-29514-1333f38b working tree) |
| **Coverage** | 16956/19836 lines (85.48%), 2880 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 95 findings (0 errors, 12 warnings, 83 info), inherited baseline; TypeScript: 0 errors |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 19147 | 23058 | 83.03% |
| Branches | 11416 | 15336 | 74.43% |
| Functions | 3008 | 3544 | 84.87% |
| Lines | 16956 | 19836 | 85.48% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop full scan | 95 | 0 | 12 | 83 |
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
pnpm vitest run tests/knip-scope.test.ts
pnpm exec biome check src/utils/source-file-policy.ts src/utils/discovery-classifiers.ts tests/knip-scope.test.ts
git diff --check
```
