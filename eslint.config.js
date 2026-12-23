import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "legacy/**", "artifacts/**", "coverage/**"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: { globals: { ...globals.browser, ...globals.node, chrome: "readonly" } },
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "CallExpression[callee.property.name='click']", message: "No programmatic clicks: the click executor (Phase 7) is not in scope; actuation goes through PageActuator (NoopActuator only)." },
        { selector: "CallExpression[callee.property.name='execCommand']", message: "execCommand is forbidden." },
      ],
    },
  },
  {
    files: ["src/tests/**/*.ts"],
    rules: { "no-restricted-syntax": "off", "@typescript-eslint/no-non-null-assertion": "off" },
  },
);
