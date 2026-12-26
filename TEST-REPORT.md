# aislop - Test Report

`2026-12-25T09:55:55Z`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4537 total (4511 passed, 0 failed, 26 skipped), Linux Node 26.11.1, excluding `tests/cli-ergonomics.test.ts` |
| **Git** | `562cd28` (`fix/321-mac-checkout-updater`) |
| **Coverage** | 17945/20775 lines (86.37%), 2830 uncovered; 0 exclusion annotations |
| **Lint** | aislop scan: 88 findings (0 errors, 5 warnings, 83 info), inherited baseline; TypeScript: 0 errors; Biome (`src tests`): 1 warning |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Branches | 12175 | 16100 | 75.62% |
| Lines | 17945 | 20775 | 86.37% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop scan | 88 | 0 | 5 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |
| Biome (`src tests`) | 1 | 0 | 1 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm exec biome check src tests
pnpm typecheck
pnpm build
pnpm test:coverage --testTimeout=90000 --exclude=tests/cli-ergonomics.test.ts
node dist/cli.js scan .
git diff --check
```
