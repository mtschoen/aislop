# aislop - Test Report

`2026-12-09T07:16:44-08:00`

| Field | Value |
|-------|-------|
| **Status** | PASS |
| **Mode** | best-effort |
| **Tests** | 4384 total (4306 passed, 0 failed, 78 skipped), Windows Node 22.19.0 |
| **Git** | Merge of `6a077fe` and `4952847` |
| **Coverage** | 17216/20087 lines (85.70%), 2871 uncovered; 0 exclusion annotations |
| **Lint** | aislop: 89 findings (0 errors, 6 warnings, 83 info), inherited baseline; TypeScript and changed-file Biome: 0 findings |

## Coverage

| Measure | Covered | Total | Percent |
|---------|---------|-------|---------|
| Branches | 11578 | 15513 | 74.63% |
| Lines | 17216 | 20087 | 85.70% |

## Lint

| Tool | Findings | Errors | Warnings | Info |
|------|----------|--------|----------|------|
| aislop full scan | 89 | 0 | 6 | 83 |
| TypeScript | 0 | 0 | 0 | 0 |
| Biome (jb files changed by the PR) | 0 | 0 | 0 | 0 |

The full-scan baseline contains one per-case suppression and no documented
exceptions. The configured V8 coverage include set is `src/**/*.{ts,tsx}`.

## Commands

```bash
pnpm test:coverage --testTimeout=90000 --maxWorkers=10
pnpm typecheck
pnpm build
pnpm exec biome check src/engines/lint/jb-load-errors.ts src/engines/lint/jb-target.ts src/engines/lint/jb.ts tests/lint/jb-cache.test.ts tests/lint/jb-load-errors.test.ts
pnpm gen:schema
git diff --exit-code -- schema/aislop.config.schema.json
node dist/cli.js ci . --json
git diff --check
```
