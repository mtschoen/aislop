# aislop - Test Report

`2026-12-25T09:50:09Z`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4627 total (4602 passed, 0 failed, 25 skipped), Linux Node 26.11.1 |
| **Git** | `f5753d9` (`fix/322-jb-projects-case`) |
| **Coverage** | 17985/20815 lines (86.4%), 2830 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 88 findings (0 errors, 5 warnings, 83 info), inherited baseline; TypeScript: 0 errors; Biome (`src tests`): 1 warning |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 20303 | 24175 | 83.98% |
| Branches | 12207 | 16131 | 75.67% |
| Functions | 3211 | 3739 | 85.87% |
| Lines | 17985 | 20815 | 86.4% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop | 88 | 0 | 5 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |
| Biome (`src tests`) | 1 | 0 | 1 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm exec biome check src tests
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm gen:schema
git diff --exit-code -- schema/aislop.config.schema.json
pnpm scan
git diff --check
```
