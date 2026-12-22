import { test as base, expect, type Page } from "@playwright/test";
import { MCR } from "monocart-coverage-reports";
import { COVERAGE_OPTIONS } from "./coverage";

// The `test` every spec here imports: Playwright's own, with the page's JavaScript coverage recorded
// around each test and handed to the shared report (see coverage.ts).

export const test = base.extend<{ recordCoverage: void }>({
  recordCoverage: [
    async ({ page }, use) => {
      // Kept across navigations: a spec that reloads or follows a link is still one test's worth.
      await page.coverage.startJSCoverage({ resetOnNavigation: false });
      try {
        await use();
      } finally {
        // In a finally, so a test that fails still reports what it ran. A test that ends on another
        // site's page (the sign-in redirect) has nothing of the app's left to report.
        const entries = await page.coverage.stopJSCoverage();
        if (entries.length > 0) await MCR(COVERAGE_OPTIONS).add(entries);
      }
    },
    { auto: true },
  ],
});

export { expect, type Page };
