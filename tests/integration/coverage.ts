import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MCR, type CoverageReportOptions } from "monocart-coverage-reports";

// Coverage of the app's own code as the browser tests run it. The specs drive the built app, so what
// Chromium reports is coverage of the bundle; the source maps the test build emits (see
// configs/playwright.config.ts) carry it back to the files under src/, and the result is written as
// an LCOV file beside the unit tests' own, for Codecov to add together.

/** Where the report is written: `coverage-integration/lcov.info`. Beside `coverage/` rather than
 * inside it, because the unit tests' coverage run empties that directory before it writes. */
const OUTPUT_DIR = fileURLToPath(new URL("../../coverage-integration", import.meta.url));

/** Shared by every worker, which each add what their tests covered (see fixtures.ts), and by the one
 * report generated from all of it below. */
export const COVERAGE_OPTIONS: CoverageReportOptions = {
  name: "Clip Extractor, integration tests",
  outputDir: OUTPUT_DIR,
  reports: ["lcovonly", "console-summary"],
  // Only the app's own bundle: the page's inline scripts and the vendor chunks beside it hold none
  // of src/.
  entryFilter: (entry) => /\/assets\/index-[^/]+\.js$/.test(entry.url),
  // And of what that bundle was built from, only this repository's sources, not its dependencies'.
  sourceFilter: (sourcePath) => sourcePath.startsWith("src/"),
  // The workers share one cache; it is emptied once, before any of them starts, in globalSetup.
  cleanCache: false,
};

/** Clears the last run's report before any worker starts, and hands Playwright the teardown that
 * turns what the workers collected into one report once they have all finished. */
export default function globalSetup(): () => Promise<void> {
  rmSync(OUTPUT_DIR, { recursive: true, force: true });
  return async () => {
    const results = await MCR(COVERAGE_OPTIONS).generate();
    if (!results?.files.length)
      throw new Error("The integration run produced no coverage: check fixtures.ts and the test build's source maps");
  };
}
