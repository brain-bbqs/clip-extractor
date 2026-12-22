import { defineConfig } from "@playwright/test";
import { createPlaywrightConfig } from "@brain-bbqs/config/playwright";

const PORT = 4173;

export default defineConfig(
  createPlaywrightConfig({
    rootDir: new URL("..", import.meta.url),
    testDir: "../tests/integration",
    port: PORT,
    // This run also measures how much of src/ the specs exercise (see tests/integration/coverage.ts),
    // so the app is built for it with source maps, which carry the bundle's coverage back to the
    // sources, and without minification, which would fold several source statements into one and
    // leave most lines uncounted. The minified bundle that is deployed is what the Chromatic run
    // opens instead (see playwright.chromatic.config.ts).
    webServerCommand: `npm run build -- --sourcemap --minify false && npm run preview -- --port ${PORT} --strictPort`,
    globalSetup: "../tests/integration/coverage.ts",
  }),
);
