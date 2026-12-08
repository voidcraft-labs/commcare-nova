// Scratch-only: the repository's Vitest config with a per-file CPU profiler. Removed before the PR heads.
import { mergeConfig } from "vitest/config";
import base from "../../vitest.config.mts";

export default mergeConfig(base, {
	test: { setupFiles: ["./.github/scratch/profile.setup.ts"] },
});
