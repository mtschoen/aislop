# aislop - Test Report

`2026-12-09T08:33:07-08:00`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4406 total (4382 passed, 0 failed, 24 skipped), Linux Node 26.14.0 |
| **Git** | Merge of `5fc4c66` and `c86d852` |
| **Coverage** | 17364/20159 lines (86.13%), 2795 uncovered; 0 exclusion annotations |
| **Lint** | aislop with Ruff 0.17.1: 91 findings (0 errors, 8 warnings, 83 info); warning baseline unchanged vs. base. TypeScript: 0 errors. |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Statements | 19597 | 23419 | 83.67% |
| Branches | 11704 | 15576 | 75.14% |
| Functions | 3086 | 3610 | 85.48% |
| Lines | 17364 | 20159 | 86.13% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop full scan (including Ruff 0.17.1) | 91 | 0 | 8 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm typecheck
pnpm test --testTimeout=90000
pnpm test:coverage --testTimeout=90000 --coverage.reporter=text-summary --coverage.reporter=json-summary --coverage.reporter=cobertura
pnpm gen:schema
git diff --exit-code -- schema/aislop.config.schema.json
pnpm scan
node dist/cli.js ci . --json
git diff --check
```
