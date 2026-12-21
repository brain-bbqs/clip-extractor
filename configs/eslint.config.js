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
  ],
});
