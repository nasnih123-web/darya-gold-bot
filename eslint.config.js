import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  { ignores: ["dist/**", "dist-e2e/**", "dist-firefox/**", "dist-relay/**", "node_modules/**", "legacy/**", "artifacts/**", "coverage/**", "test-results/**", "playwright-report/**"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: { globals: { ...globals.browser, ...globals.node, chrome: "readonly" } },
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "CallExpression[callee.property.name='click']", message: "No programmatic clicks outside src/extension/content/dom-actuator.ts (the gated demo click executor)." },
        { selector: "CallExpression[callee.property.name='dispatchEvent']", message: "No synthetic events outside src/extension/content/dom-actuator.ts." },
        { selector: "CallExpression[callee.property.name='execCommand']", message: "execCommand is forbidden." },
      ],
    },
  },
  {
    // The ONLY file allowed to click / dispatch: every call there is behind the full re-check (see safety.test.ts).
    files: ["src/extension/content/dom-actuator.ts"],
    rules: { "no-restricted-syntax": ["error", { selector: "CallExpression[callee.property.name='execCommand']", message: "execCommand is forbidden." }] },
  },
  {
    files: ["e2e/**/*.ts", "e2e/**/*.mjs", "scripts/**/*.mjs"],
    rules: { "no-restricted-syntax": "off", "@typescript-eslint/no-non-null-assertion": "off" },
  },
  {
    files: ["src/tests/**/*.ts"],
    rules: { "no-restricted-syntax": "off", "@typescript-eslint/no-non-null-assertion": "off" },
  },
);
