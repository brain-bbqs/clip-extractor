// Loaded by `npm run lint` and by the pre-commit eslint hook, which runs the repo's own eslint from
// node_modules (see .pre-commit-config.yaml) so both share one environment. The rules themselves
// are shared by every BBQS app and live in @brain-bbqs/config.
import path from "node:path";
import { createEslintConfig } from "@brain-bbqs/config/eslint";

export default createEslintConfig({
  tsconfigRootDir: path.resolve(import.meta.dirname, ".."),
  extend: [
    {
      // A deprecated API still works today and is gone in some later release of its library, so its
      // replacement is taken up when the deprecation is announced rather than when it breaks.
      // Type-aware, so it runs on the files the shared config's own type-aware rules cover.
      files: ["src/**/*.ts", "configs/**/*.ts"],
      rules: { "@typescript-eslint/no-deprecated": "error" },
    },
    {
      // The integration run measures coverage through the `test` in tests/integration/fixtures.ts. A
      // spec that takes Playwright's own instead still passes, and what it exercises goes uncounted.
      files: ["tests/integration/**/*.spec.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "@playwright/test",
                importNames: ["test"],
                message: "Import test from ./fixtures, which records the coverage of each test.",
              },
            ],
          },
        ],
      },
    },
  ],
});
