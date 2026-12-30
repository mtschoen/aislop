# CI / CD

aislop runs the same gate everywhere. `aislop ci` scans, prints JSON, and exits non-zero when the score drops below your threshold, an error-severity diagnostic is present, or attempted C# analysis has an unresolved target failure. The set-and-forget command is `npx --yes aislop@latest ci`: it always runs the latest published CLI, so there is no version to bump.

## Fastest path: `aislop init`

Run `npx aislop init` and answer "yes" to the GitHub Actions workflow prompt. It writes `.aislop/config.yml` and `.github/workflows/aislop.yml` for you. Commit both and your quality gate is live.

`.github/workflows/aislop.yml` is the workflow file (it must live under `.github/workflows/`). `.aislop/config.yml` is the policy file: thresholds, engines, scoring, and telemetry live there.

## GitHub Actions

```yaml
# .github/workflows/aislop.yml
name: aislop

on:
  push:
    branches: [main]
  pull_request:

jobs:
  quality-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npx --yes aislop@latest ci
```

Prefer the Marketplace Action? It wraps `setup-node` and runs the same gate. From v0.18.1, the CLI version it runs follows the ref in `uses:` unless `version` is set. Tags before v0.18.1 run the latest CLI unless `version` is set.

| `uses:` ref | CLI version |
|---|---|
| `@v1`, `@main`, other branches | latest release |
| a release tag, e.g. `@v0.18.1` | `0.18.1` |
| a commit SHA | the `package.json` version at that commit |

Pinning a release tag or SHA gives reproducible builds, and Dependabot's `github-actions` updates bump the Action and the CLI together, so there is no separate version to remember:

```yaml
- uses: actions/checkout@v4
- uses: scanaislop/aislop@v0.18.1   # or @v1 to always run the latest release
```

Set `version` only to run a different CLI than the ref implies. An explicit `version` always wins, so Dependabot bumps to `uses:` no longer change the CLI.

## GitLab CI

```yaml
# .gitlab-ci.yml
aislop:
  image: node:24
  script:
    - npx --yes aislop@latest ci
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == "main"
```

## CircleCI

```yaml
# .circleci/config.yml
version: 2.1
jobs:
  aislop:
    docker:
      - image: cimg/node:24.0
    steps:
      - checkout
      - run: npx --yes aislop@latest ci
workflows:
  quality-gate:
    jobs:
      - aislop
```

## Bitbucket Pipelines

Bitbucket clones shallow by default and exposes the PR target branch as `$BITBUCKET_PR_DESTINATION_BRANCH`. Fetch the base, then gate on only the changed files (see [PR-scoped gating](#pr-scoped-gating)):

```yaml
# bitbucket-pipelines.yml
pipelines:
  pull-requests:
    "**":
      - step:
          name: aislop gate
          image: node:24
          clone:
            depth: full   # branch diffs need history
          script:
            - git fetch origin "$BITBUCKET_PR_DESTINATION_BRANCH"
            - npx --yes aislop@latest ci --changes --base FETCH_HEAD
```

Bitbucket's clone has only the source branch, so `git fetch origin <branch>` sets `FETCH_HEAD` without creating `origin/<branch>` - diff against `FETCH_HEAD` directly.

## Pre-commit hook

Scan only staged files to keep commits clean:

```bash
npx aislop scan --staged
```

## PR-scoped gating

A plain `--changes` diffs the working tree against `HEAD`, so in CI (where PR changes are already committed) it sees nothing. Pass `--base <ref>` to diff against the target branch instead. Both `scan` and `ci` accept `--changes` and `--base`, so you can gate a PR on only the files it touches:

```bash
npx aislop ci --changes --base origin/main
```

The base ref must exist in the checkout. With a full clone, `origin/<branch>` works directly; on a shallow or single-branch clone, run `git fetch origin <branch>` and pass `--base FETCH_HEAD` (the fetch sets `FETCH_HEAD` without creating `origin/<branch>`). If an explicit `--base` cannot be resolved, the run fails instead of silently passing an empty scan. The score gate and exit code behave exactly as a full `ci` run.

## Quality gate

Set a minimum score in `.aislop/config.yml`:

```yaml
ci:
  failBelow: 70
  format: json
```

The CI command exits 1 when the score drops below `failBelow`, when any error-severity diagnostic is present, or when a selected C# analyzer target fails without complete successful fallback. Analyzer failure fails the gate even with score 100, `failBelow: 0`, or an accepted baseline.

Incomplete analysis includes `engines.lint.failures` in JSON: an array of `{ "tool": "roslynator", "target": "src/App/App.csproj", "reason": "no report written ..." }` entries. Targets are root-relative forward-slash paths. When jb inspectcode or Roslynator writes no report, or jb rejects a clean report after an unsuccessful exit, the reason states the exit code, then lists up to three distinct lines that explain the failure (MSBuild-format `error` diagnostics, and jb's `[MsBuild] ` build error lines), then the tail of each output stream. Without a recognized error line, it also keeps up to the first 300 characters of each stream. The detail is bounded at 1800 characters. These are execution failures, not source findings: they do not increment `issues` or change the numeric score, and source suppressions cannot erase them. The field is omitted when no target failures remain. Human status reports incomplete analysis instead of zero findings; all formats name the not-run tool and target on stderr. SARIF records unsuccessful invocations with tool-execution notifications. Machine stdout stays valid JSON or SARIF.

Format and lint checks for Python, Go, Rust, Ruby, PHP, C/C++, and C# (with `projectEvaluation`) need their tools (`ruff`, `golangci-lint`, `gofmt`, `clippy`, `cppcheck`, and so on) on `PATH`. When one is missing, those checks do not run and the score does not include them. Tools that only run under certain conditions, such as `clang-format` with a `.clang-format` file or `clang-tidy` with a `compile_commands.json`, are reported only when those conditions hold. The scan output names the missing tools, and `aislop doctor` shows how to install them (`aislop-tools` installs the bundled `ruff` and `golangci-lint`). To fail CI instead of scoring a partial scan, set:

```yaml
ci:
  failOnMissingTools: true
```

`failOnMissingTools` defaults to `false`, but `lint.csharp.projectEvaluation: true` forces it to `true`, overriding even an explicit `false`. This applies to all reported missing tools, not just C# tools. Enabled C# analyzers that are `not-selected` because their tool is missing or there are no solution or restored project targets also produce engine failures. Projects skipped for missing `project.assets.json` restore evidence produce engine failures naming the tool, project, and restore action. This includes an unrestored member of an otherwise restored solution, even when the analyzer writes a successful report. Run `dotnet restore` before the gate. Explicitly disabled analyzers remain disabled; with project evaluation off, optional-tool behavior is unchanged.

## Skipping engines for one run

`--skip-engine <names>` on `aislop ci` and `aislop scan` switches named lint passes off for that run only. It takes comma-separated or repeated names:

| Name | Pass it skips (the setting it overrides) |
|---|---|
| `lint.csharp.jb` | JetBrains `inspectcode` over C# (`lint.csharp.jb`) |
| `lint.cpp.jb` | JetBrains `inspectcode` over C++ (`lint.cpp.jb`) |
| `lint.csharp.roslynator` | Roslynator over C# (`lint.csharp.roslynator`) |

```bash
aislop ci --changes --base origin/main --skip-engine lint.csharp.jb,lint.cpp.jb,lint.csharp.roslynator
```

- There is no config key: the option applies to one invocation and never rewrites `.aislop/config.yml`. Every other engine runs as configured, and a retained engine can still fail the gate.
- An empty occurrence or a name outside the table is a usage error (exit 1, nothing scanned). Nothing is silently ignored.
- The score and the exit code are computed from the passes that ran. A skipped pass contributes no findings, no failures and no missing-tool notice.
- A deliberately partial run is marked in every format. JSON gains a top-level `skippedByRequest` array of the requested names, sorted and de-duplicated (absent when the option is not used), and the same array appears in SARIF as `runs[0].invocations[0].properties.skippedByRequest`. Stderr gets one `aislop: Scan partial by request; skipped ...` line. A requested name is listed even when the project has no such pass (for example `lint.cpp.jb` on a C#-only tree).
- C# passes also carry an execution record with `status` `skipped-by-request` and `reason` `skipped by request (--skip-engine <name>)` (see [C# pass execution record](#c-pass-execution-record)). That is distinct from `not-selected` (the configuration or project never selected the pass) and from `failed` (the pass ran and did not complete).
- The same inputs and the same names give the same report, whatever order the names are given in.

## Baseline: fail only on new findings

Adopting aislop on an existing codebase does not have to block CI until every finding is fixed. A baseline records the findings you accept today, and `aislop ci` then fails only on findings that are not in it.

```bash
aislop baseline write   # record every current finding in .aislop/ci-baseline.json
```

Commit the file and point the config at it:

```yaml
ci:
  baseline: .aislop/ci-baseline.json
```

With a baseline configured, `scan` and `ci` match each finding against it:

- A finding is matched on its rule, its file, and the text of the reported line (whitespace-insensitive), not its line number, so edits elsewhere in the file do not re-raise it. File-level findings such as `complexity/file-too-large` or `security/vulnerable-dependency` match on rule, file, and message, so a different vulnerable package is a new finding. Repeated identical findings are counted, so a second copy of an accepted finding is new. `baseline write` refuses to record a scan where an engine failed or a required tool is missing.
- CI exits 1 when any finding is not in the baseline, whatever its severity, or when the score drops below `failBelow`. Accepted findings alone do not fail CI.
- The score still counts every finding, accepted or not.
- Entries that no longer occur are reported as stale. Run `aislop baseline prune` to remove them; prune never adds entries, so the baseline only shrinks as findings are fixed. Entries for an engine that was skipped or missing a tool are never treated as stale, a line-level entry only becomes stale once its line is gone from the file (or the file is deleted), and a file-level entry from an external tool (formatter, linter, dependency audit, or knip) only becomes stale once its file is deleted. A tool that fails quietly therefore cannot make `prune` drop entries.
- With `--changes` or `--staged`, stale entries are only reported for files in the scanned scope.

This file is separate from `.aislop/baseline.json`, the score snapshot that `aislop hook baseline` writes for agent hooks; `aislop baseline write` refuses to write to that path.

If the configured file is missing or invalid, the run prints a warning and treats every finding as new. In JSON output, matched diagnostics carry `"baselined": true` and a `baseline` object reports `path`, `status`, `accepted`, `new`, and `stale`.

## Persistent jb inspectcode caches (opt-in)

By default every `jb inspectcode` pass uses a fresh `--caches-home` that is deleted afterwards, so each run is cold. Two environment variables change that for CI runners that keep a directory between runs:

| Variable | Effect |
| --- | --- |
| `AISLOP_JB_CACHES_HOME` | Directory that holds the persistent caches. Unset (the default) keeps the fresh-per-run behavior. Applies to C# inspections only; a C++-only pass is never cached. |
| `AISLOP_JB_CACHE_EPOCH` | Any string; part of the cache key. Change it (for example from a repository variable) to force every runner cold. |

Safety rules:

- **Keyed subdirectory.** Caches live in `<AISLOP_JB_CACHES_HOME>/<key>/`. The key hashes the full version reported by `jb inspectcode --version`, the merged `.DotSettings`, every `.editorconfig` and `*.DotSettings` file in the scanned tree (`.git`, `node_modules`, `bin` and `obj` skipped), the severity floor, the `jbProjects` scope, the target, the language set, `lint.csharp.msbuildProperties`, the epoch and the aislop version. jb's own cache survives config edits and tool upgrades, so any change of these inputs starts from an empty directory. If the jb version cannot be determined, key generation fails, or the persistent session cannot be opened, aislop warns and runs the inspection with private temporary caches. Different packages that report the same full version share the same identity; change `AISLOP_JB_CACHE_EPOCH` to force a cold scan in that case.
- **Old keys.** Switching to the full-version key causes one initial cold scan per affected key. Old directories are not migrated or automatically deleted and continue to use disk space. The cache owner can manually remove confirmed unused directories once all jobs that use the cache root are stopped, including older scanner jobs that can still use the old keys.
- **Stable checkout path.** JetBrains needs the solution at the same absolute path across runs to reuse its cached data, even if aislop computes the same key.
- **Degraded-model guard.** When a run restored a non-empty cache and then failed (subprocess error, analyzer-load error, missing or incomplete XML report, clean report after a non-zero exit, or missing project evidence for a requested project), aislop empties that subdirectory (or falls back to a fresh private cache if the wipe fails), says so on stderr and reruns once cold. The second result stands. A cold run that fails is not retried.
- **Never `--no-build`.** A C# pass with a kept cache always builds; `--no-build` stays reserved for C++-only passes, which never use the cache.
- **Escape hatch.** Delete the directory, or change `AISLOP_JB_CACHE_EPOCH`.
- **Concurrent scans.** On Linux, the scanner and its InspectCode process hold a kernel lock through `flock` on a `<key>.lock` sidecar beside the keyed cache. On a host-local volume, even across containers on the same host, the lock releases when the last holder exits or closes its descriptor. For persistent inspections, the scanner defaults to disabling reusable MSBuild nodes and the shared compiler so they do not retain the lock. A project that overrides those defaults or starts a descendant that retains the descriptor can keep the cache locked until that process exits. The sidecar stays after both normal and abnormal exits; do not delete or replace it while scans can run. This does not guarantee coordination over network filesystems. Contention or lock errors (including unavailable `flock`) cause a notice and a scan with private temporary caches. A timed-out Linux persistent inspection reports failure without wiping the cache, since the writer may still be running. Other platforms retain the exclusive-create protocol: an existing sidecar means contention, and an abandoned sidecar can be removed when the cache root is idle. Upgrade or roll back with the affected cache root idle; old and new locking protocols must not use the same root concurrently. For rollback, use a fresh cache root or remove the Linux sidecars while the root is idle, before restarting the old scanner. Reports always go to a private temporary directory.

## Cached .NET dependency audit (opt-in)

By default the .NET dependency audit runs `dotnet list <project.csproj> package --no-restore --vulnerable --include-transitive --format json` on every run. NuGet's own HTTP cache expires after 30 minutes, so CI jobs that run further apart re-query the NuGet service every time. Two environment variables enable a shared per-project result cache:

| Variable | Effect |
| --- | --- |
| `AISLOP_AUDIT_CACHE_HOME` | Directory that holds cached per-project NuGet audit JSON reports (`<sha256>.json`). Unset or empty (the default) keeps live per-run execution with no extra subprocesses, disk I/O, or `dotnetAudit` metadata. |
| `AISLOP_AUDIT_CACHE_TTL_HOURS` | Maximum entry age in hours (default `24`). Must be a positive finite number; an invalid value warns on stderr and falls back to live uncached execution for that run. |

Behavior and safety rules:

- **Cache key.** Each entry is keyed by the SHA-256 of the cache schema version (`"2"`), the `dotnet --version` output in the scan root, the repository-relative POSIX `.csproj` path, and the text of that project's `project.assets.json` (`<projectDir>/obj/project.assets.json` or `<root>/artifacts/obj/<ProjectName>/project.assets.json`). Before hashing, the scan root inside that text is replaced by a fixed marker (also when JSON-escaped, and in any letter case on Windows), so the same project checked out in two folders shares one entry. Any SDK upgrade or resolved package change misses automatically. If `dotnet --version` cannot be determined, aislop warns on stderr and runs live without caching.
- **Expiry and fail-closed lookup.** A cached report is reused only when its age is strictly less than the TTL (`0 <= ageMs < ttlMs`) and its payload passes report validation. On a hit, aislop skips `dotnet list package` and the MSBuild queue wait, parses the stored report, and still evaluates `security.acceptedAdvisories` fresh against the current config and date. An expired, future-dated, or malformed entry is a miss: aislop runs `dotnet list package` live, and if that live run fails, times out, or prints an invalid report, aislop emits `security/dependency-audit-skipped` and never serves the expired entry as fresh. Failed, timed-out, or incomplete runs are never written to the cache.
- **Atomic writes.** Completed live runs write to a unique temporary file in `AISLOP_AUDIT_CACHE_HOME` and rename it into `<key>.json`, so concurrent CI jobs sharing the directory do not corrupt entries. Cache write failures warn on stderr without failing the audit.
- **Visibility.** Every run with caching enabled records per-project status in JSON (`engines.security.dotnetAudit`) and prints a stderr notice naming each cached project and its age whenever a cache hit occurs, so a cached audit is never mistaken for a live one.
- **Escape hatch.** Delete the files in `AISLOP_AUDIT_CACHE_HOME` (or unset the variable) to force fresh live lookups.

Residual limitations:

- Projects with a custom `BaseIntermediateOutputPath` whose `project.assets.json` is neither at `<projectDir>/obj/project.assets.json` nor at `<root>/artifacts/obj/<ProjectName>/project.assets.json` bypass the cache and run live.
- Only paths under the scan root are replaced. A different NuGet package folder, SDK install folder, or user-level `NuGet.Config` path is a miss, and so is a different checkout path when the restore refers to files outside the scan root (for example when scanning a subdirectory that uses a repository-level `NuGet.Config` or sibling project references).
- Expired entries are removed only by a run that writes to the cache, using that run's `AISLOP_AUDIT_CACHE_TTL_HOURS`; jobs that share a directory should use the same value. Other files in the directory are left alone.

## JSON output

Both `aislop ci` and `aislop scan --json` emit structured JSON for parsing in CI. Example shape (values illustrative):

```json
{
  "schemaVersion": "2",
  "cliVersion": "<version>",
  "score": 87,
  "label": "Healthy",
  "engines": {
    "format":       { "issues": 0, "skipped": false, "elapsed": 406 },
    "lint":         { "issues": 0, "skipped": false, "elapsed": 378 },
    "code-quality": { "issues": 1, "skipped": false, "elapsed": 812 },
    "ai-slop":      { "issues": 2, "skipped": false, "elapsed": 455 },
    "security":     { "issues": 0, "skipped": false, "elapsed": 1103 }
  },
  "diagnostics": [ ... ]
}
```

An engine that crashed during the scan also carries `"failed": true`. A `skipped` engine without `failed` was skipped on purpose, and its `skipReason` says why. When a tool needed for a detected language is not installed, the engine lists it in `missingTools`, even if the engine still ran for other languages:

```json
"engines": {
  "format": { "issues": 0, "skipped": true, "elapsed": 0, "skipReason": "missing tools: ruff", "missingTools": ["ruff"] },
  "lint":   { "issues": 3, "skipped": false, "elapsed": 412, "missingTools": ["ruff"] }
}
```

An engine skipped only because the scan has no files it applies to has no `missingTools`.

During `aislop ci`, engine and MSBuild pass start and finish lines go to stderr
in seconds. Engine `elapsed` stays in milliseconds and includes queue time.
Each engine's `timing` object contains `lockWait` (the sum of its passes' queue
times, which can overlap) and `msbuildPasses`. Each pass has a `label`, `lockWait`,
and `elapsed`. Both pass durations are in milliseconds; pass `elapsed` starts
when the lock is acquired and includes any timeout cleanup before release.

When `AISLOP_AUDIT_CACHE_HOME` is enabled and C# projects are audited, `engines.security.dotnetAudit` lists one record per audited `.csproj`: `{ "project": "src/App/App.csproj", "cacheHit": true, "ageMs": 120000 }` for a cache hit (`ageMs` is the entry age in milliseconds), or `{ "project": "src/App/App.csproj", "cacheHit": false }` for a live run. When any project hits the cache, stderr also prints an `aislop: .NET dependency audit used cached result(s): ...` notice with each project's age. The field is omitted when caching is off.

### C# pass execution record

`schemaVersion` 2 adds `engines.lint.executions` whenever the scan detects C#. It holds one record for the JetBrains pass (`jb inspectcode`) and one for the Roslynator pass, produced for successful runs as well as failed and unselected ones, so a clean zero is distinguishable from a pass that never ran:

```json
"lint": {
  "issues": 0, "skipped": false, "elapsed": 9120,
  "executions": [
    {
      "tool": "jb inspectcode",
      "status": "ran",
      "targets": ["App.sln"],
      "analyzedProjects": ["One/One.csproj", "Two/Two.csproj"],
      "excludedProjects": ["Vendor/Vendor.csproj"],
      "elapsed": 8841
    },
    {
      "tool": "roslynator",
      "status": "not-selected",
      "reason": "projectEvaluation disabled",
      "targets": [],
      "analyzedProjects": [],
      "excludedProjects": ["Vendor/Vendor.csproj"],
      "elapsed": 0
    }
  ]
}
```

- `status` is `ran`, `failed` (the pass started and at least one target did not complete or left a solution project unanalyzed; `reason` joins the failure reasons and the same failures appear in `failures`), `skipped-by-request` (the invoker passed `--skip-engine` for this pass; `reason` is `skipped by request (--skip-engine <name>)`), or `not-selected` (`reason` is `projectEvaluation disabled`, `<tool> disabled in lint.csharp config`, `<tool> tool missing`, or `no solution or restored project targets`).
- `targets` are the repository-relative solution or project files handed to the tool. jb and Roslynator each analyze one solution (`.sln`, then `.slnx`) even when a user exclude names one of its projects: the excluded project's findings are filtered out afterwards, and Roslynator also receives `--exclude` with the user globs and the excluded member project paths so those projects are not loaded. Roslynator retries per project only when the solution run fails. Both fall back to per-project targets when the solution declares a gitignored project; a gitignored or excluded .csproj the solution does not declare leaves the solution as the target.
- `analyzedProjects` are repository-relative `.csproj` paths. For solution targets, the expected members come from `dotnet sln list`, restricted by visibility, user excludes, gitignore, and jb's explicit project scope. jb credits a member only on a trimmed stdout line exactly `Inspecting <FileName>.csproj`, not `Analyzing` context lines. Roslynator runs once with `--verbosity detailed` and credits a member only on `Analyze '<ProjectName>'` (the project file name without `.csproj`), unless a `Msbuild failed when processing the file '<path>'` line names that member. XML reports hold findings, not coverage evidence. Successful non-solution targets credit the invocation's project. A project removed by a user exclude is listed only in `excludedProjects`, never in `analyzedProjects`.
- `elapsed` is milliseconds.

Multi-targeted members are credited once per project file: jb repeats `Inspecting Multi.csproj`, while Roslynator prints per-target names such as `Analyze 'Multi(net9.0)' 2/3` and `Analyze 'Multi(net10.0)' 3/3`. Roslynator's trailing parenthesized target is matched against solution members only when it is not ambiguous with a literal parenthesized project file name. Any MSBuild failure naming that project file excludes the whole member, even if another target has analysis evidence.

Console evidence is version-dependent (observed on jb 2026.2 and roslynator 0.13.0). If expected members exist but no per-project evidence lines are parsed, the pass fails naming the tool. Solution members that can emit evidence during the invocation and share a project file name with an expected member (including user-excluded solution members, which jb still inspects) cannot be attributed and fail with an explicit duplicate-name reason. Missing evidence leaves members unanalyzed for the completeness guard. jb inspection coverage does not establish dependency health: a project with unresolved references still counts when jb says it inspected it.

aislop checks coverage itself, so a consumer does not need to. After a pass succeeds against a solution target, aislop asks the .NET SDK for the solution's members (`dotnet sln <solution> list`, which parses both `.sln` and `.slnx`; the call is bounded by a 60 second timeout). Every `.csproj` member that is not user-excluded and not gitignored must appear in `analyzedProjects`; for jb, members outside an explicit `--project` scope are not required. A missing member turns the pass `failed` and adds an `engines.lint.failures` entry naming the tool, the solution, and the missing project paths, so `aislop ci` and `aislop scan` exit non-zero. The score is unaffected, because this is an incomplete analysis rather than a finding. If `dotnet sln list` cannot run, times out, or prints output aislop does not recognize, the pass fails the same way (`analysis completeness unverified`) instead of passing silently. Non-C# members (such as `.vcxproj`) are ignored. A consumer still sees `status` and `analyzedProjects` in the record, but does not have to compare them against the solution. The same records appear in SARIF as `runs[0].invocations[0].properties.analyzerExecutions`.

On non-Windows hosts, with `lint.cpp.jb` off, jb can run on a solution copy without its `.vcxproj` projects and report the skipped paths as an info `jb/vcxproj-skipped` finding. Filtering applies only to `.sln` solutions and fails if a solution-specific MSBuild hook would be omitted. Windows hosts receive the original solution and fail closed if jb cannot load a `.vcxproj`. See [jb and `.vcxproj` projects](rules.md#jb-and-vcxproj-projects) for the limits.
