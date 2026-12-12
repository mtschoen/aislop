# aislop - Test Report

`2026-12-12T03:50:40Z`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4502 total (4478 passed, 0 failed, 24 skipped), Linux Node 26.11.1 |
| **Git** | Merged tree of `580f79e` and `24cdc20` (`schoen/main`) |
| **Coverage** | 17546/20350 lines (86.22%), 2804 uncovered; 0 exclusion annotations |
| **Lint** | aislop CI: 89 findings (0 errors, 6 warnings, 83 info), inherited baseline; TypeScript: 0 errors; Biome (`src tests`): 0 findings |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Branches | 11824 | 15697 | 75.32% |
| Lines | 17546 | 20350 | 86.22% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop CI | 89 | 0 | 6 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |
| Biome (`src tests`) | 0 | 0 | 0 | 0 |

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
