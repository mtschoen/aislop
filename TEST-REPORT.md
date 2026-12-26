# aislop - Test Report

`2026-12-26T14:33:35Z`

| Field | Value |
|-------|-------|
| **Status** | FAIL |
| **Mode** | best-effort |
| **Tests** | 4601 total (4565 passed, 7 failed, 29 skipped), macOS Node 26.15.1; failures tracked in #321 and #326 |
| **Git** | `56f72c6` (`fix/dotnet-audit-cache-key-root-independent`) |
| **Coverage** | 17981/20809 lines (86.40%), 2828 uncovered; 0 exclusion annotations |
| **Lint** | aislop scan: 88 findings (0 errors, 5 warnings, 83 info), inherited baseline; TypeScript: 0 errors; Biome (`src tests`): 1 warning |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 20298 | 24170 | 83.98% |
| Branches | 12187 | 16120 | 75.60% |
| Functions | 3204 | 3731 | 85.87% |
| Lines | 17981 | 20809 | 86.40% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop scan | 88 | 0 | 5 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |
| Biome (`src tests`) | 1 | 0 | 1 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.
The seven failed tests are confined to #321 and #326 on macOS; all 96 focused
.NET audit and cache tests passed with an ambient cache home configured.

## Commands

```bash
npx -y pnpm@12.14.0 exec biome check src tests
npx -y pnpm@12.14.0 typecheck
npx -y pnpm@12.14.0 test
npx -y pnpm@12.14.0 test:coverage
npx -y pnpm@12.14.0 gen:schema
git diff --exit-code -- schema/aislop.config.schema.json
npx -y pnpm@12.14.0 scan
./node_modules/.bin/vitest run tests/audit-dotnet.test.ts tests/other-auditors-skipped.test.ts tests/audit-dotnet-cache.test.ts tests/audit-dotnet-cache-root.test.ts --testTimeout=90000
git diff --check
```
