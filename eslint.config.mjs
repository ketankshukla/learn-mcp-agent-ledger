import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Rendered mermaid output — a scratch directory, not source.
    "mermaid-check/**",
  ]),
  {
    /**
     * The docs checker is a plain CommonJS script, run with bare `node` rather
     * than through tsx, so that `npm run check:docs` works on a clone before
     * anything is installed. That means `require()`, which the TypeScript
     * ruleset bans everywhere else — correctly, for application code.
     */
    files: ["scripts/*.cjs"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
]);

export default eslintConfig;
