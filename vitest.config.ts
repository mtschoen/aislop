import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
		setupFiles: ["tests/helpers/isolate-jb-cache-env.ts"],
		tags: [{ name: "OsSpecific" }],
		// Matches the CI per-test limit (VITEST_TEST_TIMEOUT_MS in .gitea/workflows/ci.yml):
		// spawn-heavy cases take over 30 s on a loaded Windows host (issue 212).
		testTimeout: 90000,
		// Hooks that spawn git ran past the 10 s default under Windows CI load (run 67031);
		// match the per-test limit so hooks are never stricter than tests.
		hookTimeout: 90000,
		coverage: {
			provider: "v8",
			include: ["src/**/*.{ts,tsx}"],
			reporter: ["text-summary", "cobertura"],
			reportOnFailure: true,
		},
	},
});
