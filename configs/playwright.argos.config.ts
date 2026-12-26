import { defineConfig, devices } from "@playwright/test";
import { createArgosReporterOptions } from "@argos-ci/playwright/reporter";
import { createPlaywrightConfig } from "@brain-bbqs/config/playwright";
import { chromiumLaunchOptions } from "./argosLaunchOptions.ts";

// The one Desktop Chrome project is the shared config's, plus the flags. It is deliberately not joined by phone or tablet
// projects: the viewports each screenshot is taken at are set per test instead. See VIEWPORTS in
// @brain-bbqs/test-utils/playwright.
export default defineConfig(
  createPlaywrightConfig({
    rootDir: new URL("..", import.meta.url),
    testDir: "../tests/chromatic",
    overrides: {
      projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], launchOptions: chromiumLaunchOptions } }],
      reporter: [
        ["list"],
        [
          "@argos-ci/playwright/reporter",
          // Its own build name, so the pages and the stories (vitest.argos.config.ts) are compared
          // and reviewed separately within the one Argos project.
          createArgosReporterOptions({ uploadToArgos: !!process.env.CI, buildName: "playwright" }),
        ],
      ],
    },
  }),
);
