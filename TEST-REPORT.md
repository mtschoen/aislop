# aislop - Test Report

`2026-12-26T15:34:59Z`

| Field | Value |
|-------|-------|
| **Status** | FAIL |
| **Mode** | best-effort |
| **Tests** | 4605 total (4570 passed, 6 failed, 29 skipped), macOS Node 26.15.1; failures tracked in #326 |
| **Git** | `4c98a4c` (`fix/dotnet-audit-cache-key-root-independent`, merging `c8d240f`) |
| **Coverage** | 17981/20809 lines (86.40%), 2828 uncovered; 0 exclusion annotations |
| **Lint** | aislop scan: 88 findings (0 errors, 5 warnings, 83 info), inherited baseline; TypeScript: 0 errors; Biome (`src tests`): 1 warning |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 20297 | 24170 | 83.97% |
| Branches | 12183 | 16120 | 75.57% |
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
The six failed tests are confined to #326 on macOS. All 182 focused audit,
cache, and checkout-updater tests passed with and without an ambient cache home.

## Commands

```bash
./node_modules/.bin/biome check src tests
./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/tsc -p tsconfig.test.json
npx -y pnpm@12.14.0 test
npx -y pnpm@12.14.0 test:coverage
npx -y pnpm@12.14.0 gen:schema
git diff --exit-code -- schema/aislop.config.schema.json
npx -y pnpm@12.14.0 scan
./node_modules/.bin/vitest run tests/audit-dotnet-cache-root.test.ts tests/audit-dotnet-cache.test.ts tests/audit-dotnet.test.ts tests/other-auditors-skipped.test.ts tests/honest-dependency-audit.test.ts tests/captured-dependency-audit.test.ts tests/update-local-checkout.test.ts --testTimeout=90000
bash -n scripts/update-local-checkout.sh
shellcheck scripts/update-local-checkout.sh
git diff --check
```
