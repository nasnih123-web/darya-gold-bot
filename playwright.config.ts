// Real-Chromium E2E (Playwright): loads the unpacked extension and drives it against a LOCAL FIXTURE
// page served under a test-only host mapping (https://daryagold.com/** → e2e/fixture). Results are
// FIXTURE / real Chromium only; the real DaryaGold demo page is NOT TESTED.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  testMatch: /.*\.spec\.ts/,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [["list"], ["junit", { outputFile: `artifacts/${process.env["E2E_REPORT"] ?? "e2e"}-junit.xml` }], ["json", { outputFile: `artifacts/${process.env["E2E_REPORT"] ?? "e2e"}-results.json` }]],
  outputDir: "test-results",
});
