import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
		testTimeout: 30000,
		timeout: 30000,
		// Hooks that spawn git ran past the 10 s default under Windows CI load (run 67031);
		// match the CI per-test limit (VITEST_TEST_TIMEOUT_MS) so hooks are never stricter than tests.
		hookTimeout: 90000,
		coverage: {
			provider: "v8",
			include: ["src/**/*.{ts,tsx}"],
			reporter: ["text-summary", "cobertura"],
			reportOnFailure: true,
		},
	},
});
