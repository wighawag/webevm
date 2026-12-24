import {defineConfig} from '@playwright/test';

// No browser: the package runs in Node. Playwright is this repository's test runner.
export default defineConfig({
	testDir: './test',
	fullyParallel: false,
	workers: 1,
	reporter: [['list']],
	timeout: 30_000,
});
