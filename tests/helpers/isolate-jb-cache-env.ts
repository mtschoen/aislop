// Keep this setup file free of src/ imports so Vitest's vi.mock hoisting in test
// files runs before any src/ module is loaded.
export const isolateJbCacheEnv = (environment: NodeJS.ProcessEnv = process.env): void => {
	delete environment.AISLOP_JB_CACHES_HOME;
	delete environment.AISLOP_JB_CACHE_EPOCH;
};

isolateJbCacheEnv();
