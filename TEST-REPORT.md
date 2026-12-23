# aislop - Test Report

`2026-12-23T09:03:33Z`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4557 total (4533 passed, 0 failed, 24 skipped), Linux Node 26.15.0 |
| **Git** | `e9b79e3` (`fix/windows-test-flakes`) |
| **Coverage** | 17904/20734 lines (86.35%), 2830 uncovered; 0 exclusion annotations |
| **Lint** | aislop CI: 89 findings (0 errors, 6 warnings, 83 info), inherited baseline; TypeScript: 0 errors; Biome (`src tests`): 1 warning |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Branches | 12135 | 16061 | 75.55% |
| Lines | 17904 | 20734 | 86.35% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop CI | 89 | 0 | 6 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |
| Biome (`src tests`) | 1 | 0 | 1 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm exec biome check src tests
pnpm typecheck
pnpm build
pnpm gen:schema
git diff --exit-code -- schema/aislop.config.schema.json
pnpm test:coverage --testTimeout=90000
node dist/cli.js ci . --json
git diff --check
```
